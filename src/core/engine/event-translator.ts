import type { EngineEmitter } from './emitter.ts';
import { IsolatedEventEmitter } from './emitter.ts';
import type { HeimdallEvent } from './events.ts';
import { getRootErrorMessage, serializeError } from './serialize-error.ts';

export type HeimdallEventListener = (event: HeimdallEvent) => void;

/** The event stream of one workflow run. */
export interface WorkflowEvents {
  /**
   * Subscribe before calling `run()` to receive every event. A listener that throws only warns.
   * Node results can hold BigInts, so pass `bigintReplacer` when serializing events to JSON.
   */
  subscribe(listener: HeimdallEventListener): void;
}

interface RunDetails {
  runId: string;
  workflow: string;
  cwd: string;
  runDirectory: string;
}

// Distributes over the union so each event type keeps its own `data`.
type WithoutEnvelope<E> = E extends unknown
  ? Omit<E, 'version' | 'sequence' | 'timestamp' | 'runId'>
  : never;

/** Translates the engine's internal events into the public {@link HeimdallEvent} format. */
export class EventTranslator extends IsolatedEventEmitter implements WorkflowEvents {
  private runId = '';
  private sequence = 0;
  private completed = false;

  public constructor() {
    super((err) => {
      process.emitWarning(
        `Workflow event listener threw: ${getRootErrorMessage(err)}`,
        'HeimdallWarning'
      );
    });
  }

  public subscribe(listener: HeimdallEventListener): void {
    this.on('event', listener);
  }

  /** Publishes `run.started`, then everything the engine emits on `emitter`. */
  public attach(emitter: EngineEmitter, { runId, ...details }: RunDetails): void {
    this.runId = runId;
    this.publish({ type: 'run.started', data: details });

    emitter.on('node_started', ({ nodeId, nodeName }) => {
      this.publish({ type: 'node.started', node: { id: nodeId, name: nodeName }, data: {} });
    });

    emitter.on('node_completed', ({ nodeId, nodeName, result }) => {
      this.publish({
        type: 'node.completed',
        node: { id: nodeId, name: nodeName },
        data: { result },
      });
    });

    emitter.on('node_failed', ({ nodeId, nodeName, error }) => {
      this.publish({
        type: 'node.failed',
        node: { id: nodeId, name: nodeName },
        data: { error: serializeError(error) },
      });
    });

    emitter.on('node_skipped', ({ nodeId, nodeName }) => {
      this.publish({ type: 'node.skipped', node: { id: nodeId, name: nodeName }, data: {} });
    });

    emitter.on('node_cancelled', ({ nodeId, nodeName }) => {
      this.publish({ type: 'node.cancelled', node: { id: nodeId, name: nodeName }, data: {} });
    });

    emitter.on('workflow_exited', ({ reason, failure }) => {
      this.publish({
        type: 'run.exited',
        data: { ...(reason !== undefined ? { reason } : {}), failure },
      });
    });

    emitter.on('workflow_completed', ({ success }) => {
      this.publish({ type: 'run.completed', data: { success } });
    });

    // approval_requested is left out: the approval node takes any listener as someone who will
    // answer, so listening here would hang a run that has nobody to ask.
  }

  private publish(event: WithoutEnvelope<HeimdallEvent>): void {
    // A node abandoned after the cancellation grace period can still emit once the run is over.
    if (this.completed) {
      return;
    }

    this.completed = event.type === 'run.completed';
    this.sequence += 1;
    this.emit('event', {
      version: 1,
      sequence: this.sequence,
      timestamp: new Date().toISOString(),
      runId: this.runId,
      ...event,
    });
  }
}
