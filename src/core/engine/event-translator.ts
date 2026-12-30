import { EventEmitter } from 'node:events';

import type { EngineEmitter, NodeEventIdentity } from './emitter.ts';
import type { HeimdallEvent, NodeRef } from './events.ts';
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

export interface EventTranslator extends WorkflowEvents {
  /** Publishes everything the engine emits on `emitter` as events of run `runId`. */
  attach(emitter: EngineEmitter, runId: string): void;
}

// Distributes over the union so each event type keeps its own `data`.
type WithoutEnvelope<E> = E extends unknown
  ? Omit<E, 'version' | 'sequence' | 'timestamp' | 'runId'>
  : never;

const toNodeRef = (event: NodeEventIdentity): NodeRef => ({
  id: event.nodeId,
  name: event.nodeName,
  type: event.nodeType,
  path: event.path,
  attempt: event.attempt,
});

/** Translates the engine's internal events into the public {@link HeimdallEvent} format. */
export const createEventTranslator = (): EventTranslator => {
  const events = new EventEmitter<{ event: [HeimdallEvent] }>();

  return {
    subscribe(listener): void {
      events.on('event', (event) => {
        try {
          listener(event);
        } catch (err) {
          process.emitWarning(
            `Listener for ${event.type} threw: ${getRootErrorMessage(err)}`,
            'HeimdallWarning'
          );
        }
      });
    },

    attach(emitter, runId): void {
      let sequence = 0;
      let completed = false;

      const publish = (event: WithoutEnvelope<HeimdallEvent>): void => {
        // A node abandoned after the cancellation grace period can still emit once the run is over.
        if (completed) {
          return;
        }

        completed = event.type === 'run.completed';
        sequence += 1;
        events.emit('event', {
          version: 1,
          sequence,
          timestamp: new Date().toISOString(),
          runId,
          ...event,
        });
      };

      emitter.on('workflow_started', ({ workflow, cwd, runDirectory }) => {
        publish({ type: 'run.started', data: { workflow, cwd, runDirectory } });
      });

      emitter.on('workflow_exited', ({ reason, failure }) => {
        publish({
          type: 'run.exited',
          data: { ...(reason !== undefined ? { reason } : {}), failure },
        });
      });

      emitter.on('workflow_completed', ({ success, exitReason, error }) => {
        publish({
          type: 'run.completed',
          data: {
            success,
            ...(exitReason !== undefined ? { reason: exitReason } : {}),
            ...(error !== undefined ? { error: serializeError(error) } : {}),
          },
        });
      });

      emitter.on('node_started', (event) => {
        publish({ type: 'node.started', node: toNodeRef(event), data: {} });
      });

      emitter.on('node_completed', (event) => {
        publish({ type: 'node.completed', node: toNodeRef(event), data: { result: event.result } });
      });

      emitter.on('node_failed', (event) => {
        publish({
          type: 'node.failed',
          node: toNodeRef(event),
          data: { error: serializeError(event.error) },
        });
      });

      emitter.on('node_skipped', (event) => {
        publish({ type: 'node.skipped', node: toNodeRef(event), data: { reason: event.reason } });
      });

      emitter.on('node_cancelled', (event) => {
        publish({ type: 'node.cancelled', node: toNodeRef(event), data: {} });
      });

      // approval_requested is left out: the approval node takes any listener as someone who will
      // answer, so listening here would hang a run that has nobody to ask.
    },
  };
};
