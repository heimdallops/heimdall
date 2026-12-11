import { afterEach, describe, expect, it, vi } from 'vitest';

import type { EngineEmitter } from '../../../../src/core/engine/emitter.ts';
import { createEngineEmitter } from '../../../../src/core/engine/emitter.ts';
import {
  createEventPublisher,
  subscribeToEvents,
} from '../../../../src/core/engine/event-publisher.ts';
import type { HeimdallEvent, NodeRef } from '../../../../src/core/engine/events.ts';

const FIXED_DATE = new Date('2026-01-02T03:04:05.678Z');

const ref: NodeRef = { id: 'build', name: 'Build', type: 'bash', path: ['build'], attempt: 1 };

const setup = (): {
  emitter: EngineEmitter;
  publisher: ReturnType<typeof createEventPublisher>;
  events: HeimdallEvent[];
} => {
  const emitter = createEngineEmitter();
  const publisher = createEventPublisher({ runId: 'run-1', emitter, now: () => FIXED_DATE });
  const events: HeimdallEvent[] = [];
  emitter.on('event', (event) => events.push(event));

  return { emitter, publisher, events };
};

afterEach(() => {
  vi.restoreAllMocks();
});

describe('createEventPublisher', () => {
  it('numbers events 1, 2, 3 across run and node events', () => {
    const { publisher, events } = setup();

    publisher.publishRunEvent('run.started', { workflow: 'w', cwd: '/c', runDirectory: '/r' });
    publisher.publishNodeEvent(ref, 'node.started', {});
    publisher.publishRunEvent('run.completed', { success: true });

    expect(events.map((e) => e.sequence)).toEqual([1, 2, 3]);
  });

  it('stamps version, runId and the injected timestamp', () => {
    const { publisher, events } = setup();

    publisher.publishRunEvent('run.started', { workflow: 'w', cwd: '/c', runDirectory: '/r' });

    expect(events[0]).toEqual({
      version: 1,
      sequence: 1,
      timestamp: '2026-01-02T03:04:05.678Z',
      runId: 'run-1',
      type: 'run.started',
      data: { workflow: 'w', cwd: '/c', runDirectory: '/r' },
    });
    expect(publisher.runId).toBe('run-1');
  });

  it('attaches the NodeRef to node events and omits node from run events', () => {
    const { publisher, events } = setup();

    publisher.publishNodeEvent(ref, 'node.output', { stream: 'stdout', text: 'hello' });
    publisher.publishRunEvent('run.exited', { reason: 'done', failure: false });

    expect(events[0]).toMatchObject({ type: 'node.output', node: ref });
    expect(events[1]).not.toHaveProperty('node');
  });

  it('publishes without any listener', () => {
    const publisher = createEventPublisher({ runId: 'r', emitter: createEngineEmitter() });

    expect(() => {
      publisher.publishRunEvent('run.completed', { success: true });
    }).not.toThrow();
  });

  it('warns instead of throwing when a listener added directly to the emitter throws', () => {
    const emitWarning = vi.spyOn(process, 'emitWarning').mockImplementation(() => undefined);
    const { emitter, publisher, events } = setup();
    emitter.on('event', () => {
      throw new Error('listener broke');
    });

    publisher.publishNodeEvent(ref, 'node.started', {});
    publisher.publishNodeEvent(ref, 'node.completed', { result: { output: '' } });

    expect(events.map((e) => e.sequence)).toEqual([1, 2]);
    expect(emitWarning).toHaveBeenCalledWith(
      'Listener for node.started threw: listener broke',
      'HeimdallWarning'
    );
  });
});

describe('subscribeToEvents', () => {
  it('calls listeners in subscription order', () => {
    const { emitter, publisher } = setup();
    const calls: string[] = [];
    for (const name of ['a', 'b', 'c']) {
      subscribeToEvents(emitter, () => calls.push(name), vi.fn());
    }

    publisher.publishNodeEvent(ref, 'node.started', {});

    expect(calls).toEqual(['a', 'b', 'c']);
  });

  it('stops calling a listener after it unsubscribes', () => {
    const { emitter, publisher } = setup();
    const listener = vi.fn();
    const unsubscribe = subscribeToEvents(emitter, listener, vi.fn());

    publisher.publishNodeEvent(ref, 'node.started', {});
    unsubscribe();
    publisher.publishNodeEvent(ref, 'node.cancelled', {});

    expect(listener).toHaveBeenCalledTimes(1);
  });

  it('delivers the current event to every listener when one unsubscribes during delivery', () => {
    const { emitter, publisher } = setup();
    const calls: string[] = [];
    const unsubscribeA = subscribeToEvents(
      emitter,
      () => {
        calls.push('a');
        unsubscribeA();
      },
      vi.fn()
    );
    subscribeToEvents(emitter, () => calls.push('b'), vi.fn());

    publisher.publishNodeEvent(ref, 'node.started', {});
    publisher.publishNodeEvent(ref, 'node.cancelled', {});

    expect(calls).toEqual(['a', 'b', 'b']);
  });

  it('reports a throwing listener to onError and still calls the later ones', () => {
    const { emitter, publisher } = setup();
    const failure = new Error('listener broke');
    const onError = vi.fn();
    const later = vi.fn();
    subscribeToEvents(
      emitter,
      () => {
        throw failure;
      },
      onError
    );
    subscribeToEvents(emitter, later, vi.fn());

    publisher.publishNodeEvent(ref, 'node.started', {});

    expect(later).toHaveBeenCalledTimes(1);
    expect(onError).toHaveBeenCalledWith(failure, later.mock.calls[0]?.[0]);
  });

  it('still calls later listeners when onError throws', () => {
    const { emitter, publisher } = setup();
    const later = vi.fn();
    subscribeToEvents(
      emitter,
      () => {
        throw new Error('x');
      },
      () => {
        throw new Error('reporter broke');
      }
    );
    subscribeToEvents(emitter, later, vi.fn());

    publisher.publishNodeEvent(ref, 'node.started', {});

    expect(later).toHaveBeenCalledTimes(1);
  });
});
