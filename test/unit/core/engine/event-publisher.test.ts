import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { EngineEmitter } from '../../../../src/core/engine/emitter.ts';
import { createEngineEmitter } from '../../../../src/core/engine/emitter.ts';
import type { EventPublisher } from '../../../../src/core/engine/event-publisher.ts';
import { createEventPublisher } from '../../../../src/core/engine/event-publisher.ts';
import type { HeimdallEvent } from '../../../../src/core/engine/events.ts';

const identity = {
  nodeId: 'build',
  nodeName: 'Build',
  nodeType: 'bash',
  path: ['lp[0]', 'build'],
  attempt: 2,
};
const node = { id: 'build', name: 'Build', type: 'bash', path: ['lp[0]', 'build'], attempt: 2 };

const setup = (): {
  emitter: EngineEmitter;
  publisher: EventPublisher;
  events: HeimdallEvent[];
} => {
  const emitter = createEngineEmitter();
  const publisher = createEventPublisher();
  const events: HeimdallEvent[] = [];
  publisher.subscribe((event) => events.push(event));
  publisher.attach(emitter, 'run-1');

  return { emitter, publisher, events };
};

describe('createEventPublisher', () => {
  beforeEach(() => {
    vi.useFakeTimers({ now: new Date('2026-01-02T03:04:05.678Z') });
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('wraps an engine event in the run envelope', () => {
    const { emitter, events } = setup();

    emitter.emit('workflow_started', { workflow: 'w', cwd: '/c', runDirectory: '/r' });

    expect(events).toStrictEqual([
      {
        version: 1,
        sequence: 1,
        timestamp: '2026-01-02T03:04:05.678Z',
        runId: 'run-1',
        type: 'run.started',
        data: { workflow: 'w', cwd: '/c', runDirectory: '/r' },
      },
    ]);
  });

  it('translates each engine event, numbering them without gaps', () => {
    const { emitter, events } = setup();

    emitter.emit('node_started', identity);
    emitter.emit('node_completed', { ...identity, result: { output: 'x' } });
    emitter.emit('node_skipped', { ...identity, reason: 'if' });
    emitter.emit('node_cancelled', identity);
    emitter.emit('workflow_exited', { reason: 'done', failure: false });
    emitter.emit('workflow_completed', { success: true, exitReason: 'done' });

    expect(events.map((event) => event.sequence)).toEqual([1, 2, 3, 4, 5, 6]);
    expect(
      events.map(({ type, data, ...rest }) => ({
        type,
        data,
        ...('node' in rest ? { node: rest.node } : {}),
      }))
    ).toStrictEqual([
      { type: 'node.started', node, data: {} },
      { type: 'node.completed', node, data: { result: { output: 'x' } } },
      { type: 'node.skipped', node, data: { reason: 'if' } },
      { type: 'node.cancelled', node, data: {} },
      { type: 'run.exited', data: { reason: 'done', failure: false } },
      { type: 'run.completed', data: { success: true, reason: 'done' } },
    ]);
  });

  it('serializes errors from failed nodes and thrown runs', () => {
    const { emitter, events } = setup();

    emitter.emit('node_failed', { ...identity, error: new Error('node broke') });
    emitter.emit('workflow_completed', { success: false, error: new Error('run broke') });

    expect(events).toMatchObject([
      { type: 'node.failed', node, data: { error: { name: 'Error', message: 'node broke' } } },
      { type: 'run.completed', data: { success: false, error: { message: 'run broke' } } },
    ]);
  });

  it('does not listen for approval_requested, which would pass for someone able to answer', () => {
    const { emitter } = setup();

    expect(emitter.listenerCount('approval_requested')).toBe(0);
  });

  it('publishes nothing after run.completed', () => {
    const { emitter, events } = setup();

    emitter.emit('workflow_completed', { success: true });
    emitter.emit('node_cancelled', identity);

    expect(events.map((event) => event.type)).toEqual(['run.completed']);
  });

  it('warns about a throwing listener without affecting the engine or later listeners', () => {
    const emitWarning = vi.spyOn(process, 'emitWarning').mockImplementation(() => undefined);
    const { emitter, publisher } = setup();
    const later = vi.fn();
    publisher.subscribe(() => {
      throw new Error('listener broke');
    });
    publisher.subscribe(later);

    emitter.emit('node_started', identity);

    expect(later).toHaveBeenCalledTimes(1);
    expect(emitWarning).toHaveBeenCalledWith(
      'Listener for node.started threw: listener broke',
      'HeimdallWarning'
    );
  });
});
