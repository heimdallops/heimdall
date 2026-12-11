import { createHash } from 'node:crypto';
import { basename, dirname, join, resolve } from 'node:path';

import { evalCel, interpolate } from '../cel.ts';
import { topologicalSort, validateDependencyReferences } from '../dag-utils.ts';
import { heimdallDataDir } from '../data-dir.ts';
import type { NodeResult } from '../emitter.ts';
import { EngineError, NodeError } from '../errors.ts';
import type { CelContext } from '../expression-context.ts';
import {
  buildCheckpointContext,
  buildEntryContext,
  extendScope,
  selectDeclaredNeeds,
} from '../expression-context.ts';
import {
  createWorktree,
  isGitRepository,
  repoCommonDir,
  resolveRef,
  unlockWorktree,
} from '../git.ts';
import { runScheduler } from '../scheduler.ts';
import { WorktreeNodeSchema } from '../schema.ts';
import type {
  BaseNodeData,
  ExecutionContext,
  NodeRunCompleted,
  NodeRunExited,
  NodeRunFailed,
  NodeRunOptions,
  WorktreeScopeEntry,
} from './base.ts';
import { BaseNode } from './base.ts';
import { nodeRegistry } from './registry.ts';

interface WorktreeNodeData extends BaseNodeData {
  branch: string;
  baseRef?: string | undefined;
  worktreeName?: string | undefined;
  dir?: string | undefined;
  outputs?: Record<string, string> | undefined;
  bodyNodes: BaseNode[];
}

interface WorktreeAttributes {
  readonly path: string;
  readonly branch: string;
  readonly base_commit: string;
}

const shortHash = (value: string, length: number): string =>
  createHash('sha256').update(value).digest('hex').slice(0, length);

// One directory per repository, shared by every worktree of it, outside any working tree.
const defaultBaseDir = (commonDir: string): string => {
  const repoName =
    basename(commonDir) === '.git' ? basename(dirname(commonDir)) : basename(commonDir);

  return join(heimdallDataDir(), 'worktrees', `${repoName}-${shortHash(commonDir, 8)}`);
};

const isSinglePathSegment = (value: string): boolean =>
  value !== '' && value !== '.' && value !== '..' && !/[/\\]/.test(value);

export class WorktreeNode extends BaseNode<NodeRunCompleted | NodeRunExited | NodeRunFailed> {
  private readonly branch: string;
  private readonly baseRef: string | undefined;
  private readonly worktreeName: string | undefined;
  private readonly dir: string | undefined;
  private readonly outputs: Record<string, string> | undefined;
  private readonly bodyNodes: BaseNode[];

  public static matches(raw: Record<string, unknown>): boolean {
    return 'worktree' in raw;
  }

  public static parse(raw: Record<string, unknown>): WorktreeNode {
    const data = WorktreeNodeSchema.parse(raw);
    const bodyNodes = data.worktree.nodes.map((node) => nodeRegistry.parseNode(node));

    return new WorktreeNode({
      id: data.id,
      ...(data.name !== undefined ? { name: data.name } : {}),
      ...(data.depends_on !== undefined ? { depends_on: data.depends_on } : {}),
      ...(data.if !== undefined ? { if: data.if } : {}),
      ...(data.timeout !== undefined ? { timeout: data.timeout } : {}),
      ...(data.retries !== undefined ? { retries: data.retries } : {}),
      branch: data.worktree.branch,
      baseRef: data.worktree.base_ref,
      worktreeName: data.worktree.name,
      dir: data.worktree.dir,
      outputs: data.worktree.outputs,
      bodyNodes,
    });
  }

  public constructor(data: WorktreeNodeData) {
    super(data);
    this.branch = data.branch;
    this.baseRef = data.baseRef;
    this.worktreeName = data.worktreeName;
    this.dir = data.dir;
    this.outputs = data.outputs;
    this.bodyNodes = data.bodyNodes;
  }

  public override validate(): void {
    validateDependencyReferences(this.bodyNodes);
    topologicalSort(this.bodyNodes);

    for (const node of this.bodyNodes) {
      node.validate();
    }
  }

  public override validateIds(seen: Set<string>): Set<string> {
    let claimed = super.validateIds(seen);

    for (const node of this.bodyNodes) {
      claimed = node.validateIds(claimed);
    }

    return claimed;
  }

  public override async run(
    options: NodeRunOptions
  ): Promise<NodeRunCompleted | NodeRunExited | NodeRunFailed> {
    const { ctx, platform, emitter, signal, runId, instancePath } = options;
    const entryCtx = buildEntryContext(ctx, this.getDependencies());

    const branch = this.resolveBranch(entryCtx);
    const leaf =
      this.resolveName(entryCtx) ??
      `${this.id}-${shortHash(`${runId}:${instancePath.join('/')}`, 12)}`;
    const baseRef = this.interpolateField('base_ref', this.baseRef, entryCtx) ?? 'HEAD';
    const dir = this.interpolateField('dir', this.dir, entryCtx);

    if (!(await isGitRepository(ctx.cwd, { signal }))) {
      throw this.error(`'${ctx.cwd}' is not inside a git repository`, 'ENGINE_WORKTREE_NOT_A_REPO');
    }

    const baseCommit = await this.resolveBase(ctx.cwd, baseRef, signal);
    const baseDir =
      dir !== undefined
        ? resolve(ctx.cwd, dir)
        : defaultBaseDir(await repoCommonDir(ctx.cwd, { signal }));
    const path = join(baseDir, leaf);

    const token = await this.provision({ cwd: ctx.cwd, path, base: baseCommit, branch, signal });

    const attributes: WorktreeAttributes = { path, branch, base_commit: baseCommit };

    const bodyCtx: ExecutionContext = {
      inputs: ctx.inputs,
      vars: ctx.vars,
      needs: new Map(),
      cwd: path,
      heimdall: ctx.heimdall,
      scopes: extendScope(ctx.scopes, this.id, {
        needs: selectDeclaredNeeds(ctx.needs, this.getDependencies()),
        ...attributes,
      } satisfies WorktreeScopeEntry),
    };

    const body = await runScheduler(this.bodyNodes, bodyCtx, {
      platform,
      emitter,
      signal,
      runId,
      scopePath: instancePath,
    });

    if (signal.aborted) {
      return {
        status: 'failed',
        error: this.error('Worktree node cancelled', 'ENGINE_NODE_CANCELLED'),
      };
    }

    if (!body.success) {
      return body.outcome === 'exited'
        ? { status: 'exited', reason: body.exitReason, failure: true }
        : {
            status: 'failed',
            error: this.error('Worktree body failed', 'ENGINE_WORKTREE_BODY_FAILED'),
          };
    }

    if (body.outcome === 'exited') {
      await unlockWorktree(ctx.cwd, path, token);

      return { status: 'exited', reason: body.exitReason, failure: false };
    }

    const output = this.evaluateOutputs(ctx, body.nodeResults, attributes);
    const head = await resolveRef(path, 'HEAD');

    await unlockWorktree(ctx.cwd, path, token);

    const result: NodeResult = { branch, head, path, removed: false, output };

    return { status: 'completed', result };
  }

  private resolveBranch(entryCtx: CelContext): string {
    const branch = this.interpolate('branch', this.branch, entryCtx).trim();

    if (branch === '') {
      throw this.error(
        'worktree branch resolved to an empty value',
        'ENGINE_WORKTREE_BRANCH_ERROR'
      );
    }

    return branch;
  }

  private resolveName(entryCtx: CelContext): string | undefined {
    if (this.worktreeName === undefined) {
      return undefined;
    }

    const name = this.interpolate('name', this.worktreeName, entryCtx);

    if (!isSinglePathSegment(name)) {
      throw this.error(
        `worktree name must be a single path segment, got '${name}'`,
        'ENGINE_WORKTREE_NAME_ERROR'
      );
    }

    return name;
  }

  // An empty (trimmed) value counts as unset.
  private interpolateField(
    field: string,
    template: string | undefined,
    entryCtx: CelContext
  ): string | undefined {
    if (template === undefined) {
      return undefined;
    }

    const value = this.interpolate(field, template, entryCtx).trim();

    return value === '' ? undefined : value;
  }

  private interpolate(field: string, template: string, entryCtx: CelContext): string {
    try {
      return interpolate(template, entryCtx);
    } catch (err) {
      throw this.error(`Failed to interpolate worktree ${field}`, 'ENGINE_CEL_ERROR', err);
    }
  }

  private async resolveBase(cwd: string, baseRef: string, signal: AbortSignal): Promise<string> {
    try {
      return await resolveRef(cwd, baseRef, { signal });
    } catch (err) {
      if (err instanceof EngineError && err.code === 'ENGINE_GIT_REF_UNRESOLVED') {
        throw this.error(
          `worktree base_ref '${baseRef}' does not resolve in the local repository`,
          'ENGINE_WORKTREE_REF_ERROR',
          err
        );
      }

      throw err;
    }
  }

  private async provision(options: Parameters<typeof createWorktree>[0]): Promise<string> {
    try {
      return await createWorktree(options);
    } catch (err) {
      if (!(err instanceof EngineError) || err.code === 'ENGINE_GIT_CANCELLED') {
        throw err;
      }

      if (err.code === 'ENGINE_GIT_BRANCH_EXISTS') {
        throw this.error(err.message, 'ENGINE_WORKTREE_BRANCH_EXISTS', err);
      }

      throw this.error(
        `Failed to create worktree at '${options.path}'`,
        'ENGINE_WORKTREE_CREATE_ERROR',
        err
      );
    }
  }

  private evaluateOutputs(
    ctx: ExecutionContext,
    bodyResults: ReadonlyMap<string, NodeResult>,
    attributes: WorktreeAttributes
  ): Record<string, unknown> {
    if (this.outputs === undefined) {
      return {};
    }

    const evalCtx = buildCheckpointContext(ctx, this.getDependencies(), bodyResults, attributes);

    const output: Record<string, unknown> = {};
    for (const [key, expr] of Object.entries(this.outputs)) {
      try {
        output[key] = evalCel(expr, evalCtx);
      } catch (err) {
        throw this.error(`Failed to evaluate output '${key}'`, 'ENGINE_CEL_ERROR', err);
      }
    }

    return output;
  }

  private error(message: string, code: string, cause?: unknown): NodeError {
    return new NodeError(message, code, this.id, { nodeName: this.name, cause });
  }
}

nodeRegistry.register(WorktreeNode);
