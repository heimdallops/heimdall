// Heimdall events: the record of one workflow run, one object per line of events.jsonl. The format
// is documented for consumers in schemas/events/event.yaml.

export interface NodeRef {
  readonly id: string;
  /** The node's display name (name, falling back to id). */
  readonly name: string;
}

export interface SerializedError {
  readonly name: string;
  readonly message: string;
  readonly code?: string;
  readonly exitCode?: number;
  readonly signal?: string;
  readonly stack?: string;
  readonly cause?: SerializedError;
}

// Readonly by type only: event data is shared with the engine, not copied or frozen.
interface EventBase<T extends string, D> {
  readonly version: 1;
  /** Monotonic per run, starting at 1, with no gaps. */
  readonly sequence: number;
  /** ISO 8601. */
  readonly timestamp: string;
  readonly runId: string;
  readonly type: T;
  readonly data: Readonly<D>;
}

interface NodeEventBase<T extends string, D> extends EventBase<T, D> {
  readonly node: NodeRef;
}

type RunEvent =
  | EventBase<'run.started', { workflow: string; cwd: string; runDirectory: string }>
  | EventBase<'run.exited', { reason?: string; failure: boolean }>
  | EventBase<'run.completed', { success: boolean }>;

type NodeEvent =
  | NodeEventBase<'node.started', Record<string, never>>
  | NodeEventBase<'node.completed', { result: unknown }>
  | NodeEventBase<'node.failed', { error: SerializedError }>
  | NodeEventBase<'node.skipped', Record<string, never>>
  | NodeEventBase<'node.cancelled', Record<string, never>>;

export type HeimdallEvent = RunEvent | NodeEvent;
