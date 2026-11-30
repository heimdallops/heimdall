// Run events: the record of one workflow run, one object per line of events.jsonl. The format is
// documented for outside consumers in schemas/events/event.yaml — keep the two in sync by hand.

export type OutputStream = 'stdout' | 'stderr' | 'agent' | 'tool';

/** Identifies one instance of a node: loop bodies run once per iteration, and a node may retry. */
export interface NodeRef {
  readonly id: string;
  /** The node's display name (name, falling back to id). */
  readonly name: string;
  /** The node type's YAML key: 'bash', 'agent', 'prompt', 'prompt_file', 'loop', 'approval', 'exit', 'break'. */
  readonly type: string;
  /** Node ids and 0-based loop iteration indexes from the root, e.g. ['retry_loop', 1, 'fix']. */
  readonly path: readonly (string | number)[];
  /** 1-based attempt number; 0 when the node was never dispatched (skipped, `if` error). */
  readonly attempt: number;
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
  | EventBase<'run.completed', { success: boolean; exitReason?: string; error?: SerializedError }>;

type NodeEvent =
  | NodeEventBase<'node.started', Record<string, never>>
  | NodeEventBase<'node.output', { stream: OutputStream; text: string }>
  | NodeEventBase<'node.retrying', { error: SerializedError; delayMs: number }>
  | NodeEventBase<'node.completed', { result: unknown; control?: 'exit' | 'break' }>
  | NodeEventBase<'node.failed', { error: SerializedError }>
  | NodeEventBase<'node.skipped', { reason: 'if' | 'dependency_skipped' | 'halted' }>
  | NodeEventBase<'node.cancelled', Record<string, never>>
  | NodeEventBase<'approval.requested', { message: string; enableFeedback: boolean }>
  | NodeEventBase<'approval.resolved', { approved: boolean; feedback?: string }>;

export type HeimdallEvent = RunEvent | NodeEvent;
export type RunEventType = RunEvent['type'];
export type NodeEventType = NodeEvent['type'];
export type EventData<T extends HeimdallEvent['type']> = Extract<
  HeimdallEvent,
  { type: T }
>['data'];
