import type { EngineEmitter } from './emitter.ts';
import type {
  EventData,
  HeimdallEvent,
  NodeEventType,
  NodeRef,
  OutputStream,
  RunEventType,
} from './events.ts';

export type EventListener = (event: HeimdallEvent) => void;

/** Publishes a node event for a NodeRef fixed in advance. */
export type NodeEventPublish = <T extends NodeEventType>(type: T, data: EventData<T>) => void;

/** Publishes one line of node output as `node.output`. */
export type NodeOutput = (stream: OutputStream, text: string) => void;

/**
 * Stamps events with the run's envelope (version, sequence, timestamp, runId) and emits them on the
 * engine emitter's `event` channel.
 */
export interface EventPublisher {
  readonly runId: string;
  publishRunEvent<T extends RunEventType>(type: T, data: EventData<T>): void;
  publishNodeEvent<T extends NodeEventType>(ref: NodeRef, type: T, data: EventData<T>): void;
}

export interface EventPublisherOptions {
  runId: string;
  emitter: EngineEmitter;
  now?: () => Date;
}

const errorText = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

/**
 * Adds an `event` listener whose errors go to `onError` instead of reaching the emitter, where they
 * would stop the listeners after it. Returns a function that removes it.
 */
export const subscribeToEvents = (
  emitter: EngineEmitter,
  listener: EventListener,
  onError: (error: unknown, event: HeimdallEvent) => void
): (() => void) => {
  const safeListener = (event: HeimdallEvent): void => {
    try {
      listener(event);
    } catch (error) {
      try {
        onError(error, event);
      } catch {
        // Reporting failed too; nothing left to tell.
      }
    }
  };

  emitter.on('event', safeListener);

  return (): void => {
    emitter.off('event', safeListener);
  };
};

export const createEventPublisher = (options: EventPublisherOptions): EventPublisher => {
  const { runId, emitter } = options;
  const now = options.now ?? ((): Date => new Date());
  let sequence = 0;

  const createEnvelope = (): { version: 1; sequence: number; timestamp: string; runId: string } => {
    sequence += 1;

    return { version: 1, sequence, timestamp: now().toISOString(), runId };
  };

  // A listener added directly with emitter.on() can throw; it must not stop the run.
  const emitEvent = (event: HeimdallEvent): void => {
    try {
      emitter.emit('event', event);
    } catch (error) {
      process.emitWarning(
        `Listener for ${event.type} threw: ${errorText(error)}`,
        'HeimdallWarning'
      );
    }
  };

  return {
    runId,
    publishRunEvent(type, data): void {
      emitEvent({ ...createEnvelope(), type, data } as HeimdallEvent);
    },
    publishNodeEvent(ref, type, data): void {
      emitEvent({ ...createEnvelope(), type, node: ref, data } as HeimdallEvent);
    },
  };
};

/** Binds node event publishing to one node attempt, so the node never builds its own NodeRef. */
export const bindNodeEvents = (
  publisher: EventPublisher,
  ref: NodeRef
): { publish: NodeEventPublish; output: NodeOutput } => ({
  publish: (type, data): void => {
    publisher.publishNodeEvent(ref, type, data);
  },
  output: (stream, text): void => {
    publisher.publishNodeEvent(ref, 'node.output', { stream, text });
  },
});
