import { PlatformError } from '../../platform/index.ts';
import { evalCel } from '../cel.ts';
import { validateBody, validateBodyIds, validateNoNodeTypes } from '../dag-utils.ts';
import type { NodeResult } from '../emitter.ts';
import { EngineError, NodeError } from '../errors.ts';
import { buildCheckpointContext, extendScope, selectDeclaredNeeds } from '../expression-context.ts';
import type { SchedulerOptions, SchedulerResult } from '../scheduler.ts';
import { runScheduler } from '../scheduler.ts';
import { TryNodeSchema } from '../schema.ts';
import type {
  BaseNodeData,
  CatchScopeEntry,
  CaughtError,
  ExecutionContext,
  NodeRunCompleted,
  NodeRunExited,
  NodeRunFailed,
  NodeRunOptions,
  ScopeEntryBase,
} from './base.ts';
import { BaseNode } from './base.ts';
import { BreakNode } from './break.ts';
import { ExitNode } from './exit.ts';
import { nodeRegistry } from './registry.ts';

interface TryNodeData extends BaseNodeData {
  tryNodes: BaseNode[];
  catchNodes: BaseNode[] | undefined;
  finallyNodes: BaseNode[] | undefined;
  outputs: Readonly<Record<string, string>>;
}

type TryOutcome = { caught: false } | { caught: true; error: CaughtError };

type TryResult = TryOutcome & { output: Record<string, unknown> };

type BodyOptions = Pick<NodeRunOptions, 'ctx' | 'platform' | 'emitter' | 'runId' | 'instancePath'> &
  Pick<SchedulerOptions, 'signal' | 'registerScheduler'>;

const toCaughtError = (error: unknown, visited = new Set<unknown>()): CaughtError => {
  if (!(error instanceof Error)) {
    return { message: String(error) };
  }

  visited.add(error);

  return {
    message: error.message,
    ...(error instanceof EngineError || error instanceof PlatformError ? { code: error.code } : {}),
    ...(error instanceof NodeError ? { node_id: error.nodeId } : {}),
    ...(error.cause !== undefined && !visited.has(error.cause)
      ? { cause: toCaughtError(error.cause, visited) }
      : {}),
  };
};

export class TryNode extends BaseNode<NodeRunCompleted | NodeRunExited | NodeRunFailed> {
  private readonly tryNodes: BaseNode[];
  private readonly catchNodes: BaseNode[] | undefined;
  private readonly finallyNodes: BaseNode[] | undefined;
  private readonly outputs: Readonly<Record<string, string>>;

  public static matches(raw: Record<string, unknown>): boolean {
    return 'try' in raw;
  }

  public static parse(raw: Record<string, unknown>): TryNode {
    const data = TryNodeSchema.parse(raw);

    return new TryNode({
      id: data.id,
      ...(data.name !== undefined ? { name: data.name } : {}),
      ...(data.depends_on !== undefined ? { depends_on: data.depends_on } : {}),
      ...(data.if !== undefined ? { if: data.if } : {}),
      ...(data.timeout !== undefined ? { timeout: data.timeout } : {}),
      tryNodes: data.try.map((node) => nodeRegistry.parseNode(node)),
      catchNodes: data.catch?.map((node) => nodeRegistry.parseNode(node)),
      finallyNodes: data.finally?.map((node) => nodeRegistry.parseNode(node)),
      outputs: data.outputs ?? {},
    });
  }

  public constructor(data: TryNodeData) {
    super(data);
    this.tryNodes = data.tryNodes;
    this.catchNodes = data.catchNodes;
    this.finallyNodes = data.finallyNodes;
    this.outputs = data.outputs;
  }

  public override validate(): void {
    validateNoNodeTypes(this.finallyNodes ?? [], [ExitNode, BreakNode]);

    for (const bodyNodes of this.bodies()) {
      validateBody(bodyNodes);
    }
  }

  public override validateIds(seen: Set<string>): Set<string> {
    let claimed = super.validateIds(seen);

    for (const bodyNodes of this.bodies()) {
      claimed = validateBodyIds(claimed, bodyNodes);
    }

    return claimed;
  }

  public override async run(
    options: NodeRunOptions
  ): Promise<NodeRunCompleted | NodeRunExited | NodeRunFailed> {
    const { ctx, emitter, signal, registerCleanup } = options;
    const { catchNodes, finallyNodes } = this;

    if (signal.aborted) {
      return this.cancelled();
    }

    if (finallyNodes !== undefined) {
      registerCleanup(() => this.runFinally(finallyNodes, options));
    }

    const tryBody = await this.runBody('try', this.tryNodes, options);
    const tryInterruption = this.interruption(tryBody, signal);

    if (tryInterruption !== undefined) {
      return tryInterruption;
    }

    if (tryBody.failure === undefined) {
      return this.completed(ctx, tryBody.nodeResults, { caught: false });
    }

    if (catchNodes === undefined) {
      return {
        status: 'failed',
        error: this.error('Try body failed', 'ENGINE_TRY_BODY_FAILED', tryBody.failure),
      };
    }

    const error = toCaughtError(tryBody.failure);
    emitter.emit('try_caught', {
      nodeId: this.id,
      nodeName: this.displayName(),
      error: tryBody.failure,
    });

    const catchBody = await this.runBody('catch', catchNodes, options, error);
    const catchInterruption = this.interruption(catchBody, signal);

    if (catchInterruption !== undefined) {
      return catchInterruption;
    }

    if (catchBody.failure !== undefined) {
      return {
        status: 'failed',
        error: this.error('Catch body failed', 'ENGINE_TRY_CATCH_FAILED', catchBody.failure),
      };
    }

    return this.completed(ctx, new Map([...tryBody.nodeResults, ...catchBody.nodeResults]), {
      caught: true,
      error,
    });
  }

  private bodies(): BaseNode[][] {
    return [this.tryNodes, this.catchNodes ?? [], this.finallyNodes ?? []];
  }

  private runBody(
    segment: 'try' | 'catch' | 'finally',
    bodyNodes: BaseNode[],
    options: BodyOptions,
    error?: CaughtError
  ): Promise<SchedulerResult> {
    const { ctx, platform, emitter, signal, runId, instancePath, registerScheduler } = options;
    const needs = selectDeclaredNeeds(ctx.needs, this.getDependencies());
    const scopeEntry: ScopeEntryBase | CatchScopeEntry =
      error === undefined ? { needs } : { needs, error };

    const bodyCtx: ExecutionContext = {
      inputs: ctx.inputs,
      vars: ctx.vars,
      needs: new Map(),
      cwd: ctx.cwd,
      heimdall: ctx.heimdall,
      scopes: extendScope(ctx.scopes, this.id, scopeEntry),
    };

    return runScheduler(bodyNodes, bodyCtx, {
      platform,
      emitter,
      signal,
      runId,
      scopePath: [...instancePath.slice(0, -1), `${this.id}[${segment}]`],
      registerScheduler,
    });
  }

  private async runFinally(finallyNodes: BaseNode[], options: NodeRunOptions): Promise<void> {
    const body = await this.runBody('finally', finallyNodes, {
      ...options,
      // A scheduler stops dispatching once its signal aborts.
      signal: undefined,
    });

    if (body.outcome === 'exited') {
      const reason = body.exitReason ? ` (${body.exitReason})` : '';

      throw this.error(`Finally body exited${reason}`, 'ENGINE_TRY_FINALLY_FAILED', body.failure);
    }

    if (body.outcome !== 'completed' || !body.success) {
      throw this.error('Finally body failed', 'ENGINE_TRY_FINALLY_FAILED', body.failure);
    }
  }

  private interruption(
    body: SchedulerResult,
    signal: AbortSignal
  ): NodeRunExited | NodeRunFailed | undefined {
    if (signal.aborted) {
      return this.cancelled();
    }

    if (body.outcome === 'exited') {
      return { status: 'exited', reason: body.exitReason, failure: !body.success };
    }

    return undefined;
  }

  private completed(
    ctx: ExecutionContext,
    nodes: ReadonlyMap<string, NodeResult>,
    outcome: TryOutcome
  ): NodeRunCompleted {
    const evalCtx = buildCheckpointContext<TryOutcome>(ctx, this.getDependencies(), nodes, outcome);
    const output: Record<string, unknown> = {};

    for (const [key, expr] of Object.entries(this.outputs)) {
      try {
        output[key] = evalCel(expr, evalCtx);
      } catch (err) {
        throw this.error(`Failed to evaluate output '${key}'`, 'ENGINE_CEL_ERROR', err);
      }
    }

    return { status: 'completed', result: { ...outcome, output } satisfies TryResult };
  }

  private cancelled(): NodeRunFailed {
    return {
      status: 'failed',
      error: this.error('Try node cancelled', 'ENGINE_NODE_CANCELLED'),
    };
  }

  private error(message: string, code: string, cause?: unknown): NodeError {
    return new NodeError(message, code, this.id, { nodeName: this.name, cause });
  }
}

nodeRegistry.register(TryNode);
