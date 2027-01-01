import type { Platform } from '../../platform/index.ts';
import { evalCel } from '../cel.ts';
import type { EngineEmitter, NodeResult } from '../emitter.ts';
import { EngineConfigError, NodeError } from '../errors.ts';
import { buildEntryContext } from '../expression-context.ts';
import type { RetryPolicy } from '../schema.ts';

export type { NodeResult, RetryPolicy };

// These names are part of the expression language's own vocabulary, current or anticipated, so no
// node may claim one as its id. Reserved for every node, not only the scope-introducing ones that
// key the scope chain: the narrower rule read as arbitrary to reviewers. Loosening this later is
// backward-compatible; tightening it would not be.
export const RESERVED_IDS: ReadonlySet<string> = new Set([
  'loop',
  'worktree',
  'switch',
  'each',
  'outer',
  'needs',
  'nodes',
  'prev',
  'item',
  'previtem',
  'self',
  'scopes',
  'inputs',
  'vars',
  'heimdall',
  'try',
  'catch',
  'finally',
  'error',
]);

export interface NodeRunCompleted {
  status: 'completed';
  result: NodeResult;
}

export interface NodeRunExited {
  status: 'exited';
  reason?: string | undefined;
  failure: boolean;
}

export interface NodeRunBreak {
  status: 'break';
}

export interface NodeRunFailed {
  status: 'failed';
  error: unknown;
}

export type NodeRunResult = NodeRunCompleted | NodeRunExited | NodeRunBreak | NodeRunFailed;

// An implementation MUST emit exactly one terminal event — either 'done' or 'error' — over the
// stream's lifetime, including after cancel(). Consumers like AgenticNode await a single terminal
// event to settle their result; emitting none would hang the node, and emitting more than one would
// risk double-settling.
export interface PlatformStream {
  on(event: string, handler: (...args: unknown[]) => void): PlatformStream;
  cancel(): void;
  sessionId(): Promise<string>;
}

// The engine holds an opaque adapter (Record-typed options) to stay decoupled from concrete
// per-platform option types. Concrete adapters like ClaudeCodeAdapter satisfy this structural
// interface via method-parameter bivariance.
export interface PlatformAdapter {
  run(prompt: string, options: Record<string, unknown>, sessionId?: string): PlatformStream;
}

export type AdapterFactory = (platform: Platform, cwd: string) => Promise<PlatformAdapter>;

export interface PlatformRuntime {
  factory: AdapterFactory;
  defaultPlatform: Platform;
  defaultPlatformOptions?: Record<string, unknown> | undefined;
}

// One entry per enclosing scoped node, keyed by node id. Flat keying is unambiguous because node
// ids are unique across the whole workflow.
export interface ScopeEntryBase {
  readonly needs: ReadonlyMap<string, NodeResult>;
}

export interface LoopScopeEntry extends ScopeEntryBase {
  // BigInt so CEL reads the index as an int rather than a double.
  readonly index: bigint;
  readonly prev: ReadonlyMap<string, NodeResult>;
}

export interface WorktreeScopeEntry extends ScopeEntryBase {
  readonly path: string;
  readonly branch: string;
  readonly base_commit: string;
}

/** CEL `error` value; the outermost level is normally the scheduler's wrapper, with the underlying failure down `cause`. */
export interface CaughtError {
  readonly message: string;
  readonly code?: string;
  readonly node_id?: string;
  readonly cause?: CaughtError;
}

export interface CatchScopeEntry extends ScopeEntryBase {
  readonly error: CaughtError;
}

export type ScopeEntry = LoopScopeEntry | WorktreeScopeEntry | CatchScopeEntry | ScopeEntryBase;

export type ScopeChain = ReadonlyMap<string, ScopeEntry>;

// Workflow-scoped runtime values, identical at every scope depth.
// Author-facing CEL surface, hence snake_case.
export interface HeimdallContext {
  readonly run_cwd: string;
  readonly session_dir: string;
}

export interface ExecutionContext {
  readonly inputs: Record<string, string | number | bigint | boolean>;
  readonly vars: Record<string, string | number | bigint | boolean>;
  // Every completed result the scheduler holds; narrowed to declared edges when projected as
  // self.needs.
  readonly needs: ReadonlyMap<string, NodeResult>;
  // Engine-only working directory; not a CEL binding.
  readonly cwd: string;
  readonly heimdall: HeimdallContext;
  readonly scopes: ScopeChain;
}

/** A throw fails an otherwise successful attempt; `extendState` merges fields over a completed run's result. */
export type NodeCleanup = (extendState: (fields: NodeResult) => void) => Promise<void>;

export interface NodeRunOptions {
  ctx: ExecutionContext;
  platform?: PlatformRuntime | undefined;
  emitter: EngineEmitter;
  signal: AbortSignal;
  // Engine-only identity; not CEL bindings.
  runId: string;
  // Enclosing scoped nodes outermost first, then this node: `id`, or `id[iteration]` for a loop.
  instancePath: readonly string[];
  /** Runs `cleanup` after this attempt's run stops or is abandoned, last registered first. Calling this after the run has returned or cleanup has begun throws. */
  registerCleanup: (cleanup: NodeCleanup) => void;
  /** Pass to a scheduler started inside `run()` with this attempt's signal, so the attempt's cleanup waits for it to return. */
  registerScheduler: (returned: Promise<void>) => void;
}

export interface BaseNodeData {
  id: string;
  name?: string | undefined;
  depends_on?: string[] | undefined;
  if?: string | undefined;
  timeout?: number | undefined;
  retries?: RetryPolicy | undefined;
}

export abstract class BaseNode<R extends NodeRunResult = NodeRunResult> {
  public readonly id: string;
  public readonly name: string | undefined;
  public readonly timeout: number | undefined;
  public readonly retries: RetryPolicy | undefined;

  private readonly depends_on: string[];
  private readonly ifExpr: string | undefined;

  public constructor(data: BaseNodeData) {
    this.id = data.id;
    this.name = data.name;
    this.timeout = data.timeout;
    this.retries = data.retries;
    this.depends_on = [...(data.depends_on ?? [])];
    this.ifExpr = data.if;
  }

  public getDependencies(): string[] {
    return [...this.depends_on];
  }

  // Subclasses throw EngineConfigError to reject the workflow before execution starts.
  public validate(): void {
    return;
  }

  // Default true: a skipped node cascades its skip to dependents. Control-flow nodes
  // (break/exit) override to false — they produce no output, so a skipped one settles its ordering
  // edges without forcing its dependents to skip.
  public propagatesSkip(): boolean {
    return true;
  }

  // Ids are unique across the whole workflow, not merely among siblings, so `seen` carries every
  // id already claimed anywhere in the tree. Subclasses that hold child nodes override this to
  // thread the returned set through them.
  public validateIds(seen: Set<string>): Set<string> {
    if (RESERVED_IDS.has(this.id)) {
      throw new EngineConfigError(
        `Node id '${this.id}' is reserved: [${[...RESERVED_IDS].map((id) => `'${id}'`).join(', ')}]`
      );
    }

    if (seen.has(this.id)) {
      throw new EngineConfigError(
        `Duplicate node id: '${this.id}'; node ids must be unique across the entire workflow`
      );
    }

    return new Set(seen).add(this.id);
  }

  public evaluateIf(ctx: ExecutionContext): boolean {
    if (this.ifExpr === undefined) {
      return true;
    }

    const result = evalCel(this.ifExpr, buildEntryContext(ctx, this.depends_on));

    if (typeof result !== 'boolean') {
      throw new NodeError(
        `if expression must evaluate to a boolean, got ${typeof result}`,
        'ENGINE_CEL_ERROR',
        this.id,
        { nodeName: this.name }
      );
    }

    return result;
  }

  public displayName(): string {
    return this.name ?? this.id;
  }

  public abstract run(options: NodeRunOptions): Promise<R>;
}
