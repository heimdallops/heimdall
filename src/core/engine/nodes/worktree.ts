import { createHash } from 'node:crypto';
import { basename, dirname, join, resolve } from 'node:path';

import { evalCel, interpolate } from '../cel.ts';
import { topologicalSort, validateDependencyReferences } from '../dag-utils.ts';
import { heimdallDataDir } from '../data-dir.ts';
import type { EngineEmitter, NodeResult, WorktreePreservationReason } from '../emitter.ts';
import { EngineError, NodeError } from '../errors.ts';
import type { CelContext } from '../expression-context.ts';
import {
  buildActiveContext,
  buildCheckpointContext,
  buildEntryContext,
  extendScope,
  selectDeclaredNeeds,
} from '../expression-context.ts';
import {
  createWorktree,
  isGitRepository,
  isWorktreeDirty,
  removeWorktree,
  repoCommonDir,
  resolveRef,
  unlockWorktree,
  worktreeHead,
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
  cleanup?: boolean | string | undefined;
  forceCleanup?: boolean | string | undefined;
  cleanupOnFailure?: boolean | string | undefined;
  outputs?: Record<string, string> | undefined;
  bodyNodes: BaseNode[];
}

interface WorktreeAttributes {
  readonly path: string;
  readonly branch: string;
  readonly base_commit: string;
}

interface CleanupTarget {
  readonly emitter: EngineEmitter;
  readonly cwd: string;
  readonly token: string;
  readonly attributes: WorktreeAttributes;
  readonly evalCtx: CelContext;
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
  private readonly cleanup: boolean | string | undefined;
  private readonly forceCleanup: boolean | string | undefined;
  private readonly cleanupOnFailure: boolean | string | undefined;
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
      cleanup: data.worktree.cleanup,
      forceCleanup: data.worktree.force_cleanup,
      cleanupOnFailure: data.worktree.cleanup_on_failure,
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
    this.cleanup = data.cleanup;
    this.forceCleanup = data.forceCleanup;
    this.cleanupOnFailure = data.cleanupOnFailure;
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
      this.emitPreserved(emitter, attributes, 'aborted');

      return {
        status: 'failed',
        error: this.error('Worktree node cancelled', 'ENGINE_NODE_CANCELLED'),
      };
    }

    const dependencies = this.getDependencies();

    if (!body.success) {
      await this.cleanUpAfterFailure({
        emitter,
        cwd: ctx.cwd,
        token,
        attributes,
        evalCtx: buildActiveContext(ctx, dependencies, attributes),
      });

      return body.outcome === 'exited'
        ? { status: 'exited', reason: body.exitReason, failure: true }
        : {
            status: 'failed',
            error: this.error('Worktree body failed', 'ENGINE_WORKTREE_BODY_FAILED'),
          };
    }

    const target: CleanupTarget = {
      emitter,
      cwd: ctx.cwd,
      token,
      attributes,
      evalCtx: buildCheckpointContext(ctx, dependencies, body.nodeResults, attributes),
    };

    if (body.outcome === 'exited') {
      await this.cleanUpAfterSuccess(target);

      return { status: 'exited', reason: body.exitReason, failure: false };
    }

    let output: Record<string, unknown>;
    let head: string;
    try {
      output = this.evaluateOutputs(target.evalCtx);
      head = await worktreeHead(ctx.cwd, path, token);
    } catch (err) {
      this.emitPreserved(emitter, attributes, 'failure');

      throw err;
    }

    const removed = await this.cleanUpAfterSuccess(target);
    const result: NodeResult = { branch, head, path: removed ? '' : path, removed, output };

    return { status: 'completed', result };
  }

  // Returns whether the worktree was removed. Only a failing cleanup expression fails the node.
  private async cleanUpAfterSuccess(target: CleanupTarget): Promise<boolean> {
    try {
      if (!this.evaluateFlag('cleanup', this.cleanup, true, target.evalCtx)) {
        return await this.unlockAndReportPreserved(target, 'requested');
      }

      if ((await isWorktreeDirty(target.attributes.path)) && !this.forcesCleanup(target)) {
        return await this.unlockAndReportPreserved(target, 'dirty');
      }

      return await this.remove(target);
    } catch (err) {
      if (err instanceof NodeError) {
        this.emitPreserved(target.emitter, target.attributes, 'failure');

        throw err;
      }

      this.emitCleanupFailed(target, err);

      return false;
    }
  }

  private async cleanUpAfterFailure(target: CleanupTarget): Promise<void> {
    const { emitter, attributes, evalCtx } = target;

    try {
      if (!this.evaluateFlag('cleanup_on_failure', this.cleanupOnFailure, false, evalCtx)) {
        this.emitPreserved(emitter, attributes, 'failure');
      } else if ((await isWorktreeDirty(attributes.path)) && !this.forcesCleanup(target)) {
        this.emitPreserved(emitter, attributes, 'dirty');
      } else {
        await this.remove(target);
      }
    } catch (err) {
      this.emitCleanupFailed(target, err);
    }
  }

  private forcesCleanup(target: CleanupTarget): boolean {
    return this.evaluateFlag('force_cleanup', this.forceCleanup, false, target.evalCtx);
  }

  private async remove(target: CleanupTarget): Promise<true> {
    await removeWorktree(target.cwd, target.attributes.path, target.token);
    target.emitter.emit('worktree_removed', this.eventPayload(target.attributes));

    return true;
  }

  private async unlockAndReportPreserved(
    target: CleanupTarget,
    reason: WorktreePreservationReason
  ): Promise<false> {
    await unlockWorktree(target.cwd, target.attributes.path, target.token);
    this.emitPreserved(target.emitter, target.attributes, reason);

    return false;
  }

  // An unset or empty flag takes its default.
  private evaluateFlag(
    field: string,
    flag: boolean | string | undefined,
    defaultValue: boolean,
    evalCtx: CelContext
  ): boolean {
    if (flag === undefined || flag === '') {
      return defaultValue;
    }

    if (typeof flag === 'boolean') {
      return flag;
    }

    let value: unknown;
    try {
      value = evalCel(flag, evalCtx);
    } catch (err) {
      throw this.error(`Failed to evaluate worktree ${field}`, 'ENGINE_CEL_ERROR', err);
    }

    if (typeof value !== 'boolean') {
      throw this.error(
        `worktree ${field} must evaluate to a boolean, got ${typeof value}`,
        'ENGINE_CEL_ERROR'
      );
    }

    return value;
  }

  private eventPayload(attributes: WorktreeAttributes): {
    nodeId: string;
    nodeName: string;
    path: string;
    branch: string;
  } {
    return {
      nodeId: this.id,
      nodeName: this.displayName(),
      path: attributes.path,
      branch: attributes.branch,
    };
  }

  private emitPreserved(
    emitter: EngineEmitter,
    attributes: WorktreeAttributes,
    reason: WorktreePreservationReason
  ): void {
    emitter.emit('worktree_preserved', { ...this.eventPayload(attributes), reason });
  }

  private emitCleanupFailed(target: CleanupTarget, error: unknown): void {
    target.emitter.emit('worktree_cleanup_failed', {
      ...this.eventPayload(target.attributes),
      error,
    });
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

  private evaluateOutputs(evalCtx: CelContext): Record<string, unknown> {
    const output: Record<string, unknown> = {};
    for (const [key, expr] of Object.entries(this.outputs ?? {})) {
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
