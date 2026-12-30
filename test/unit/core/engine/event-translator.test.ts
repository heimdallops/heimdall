import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { EngineEmitter } from '../../../../src/core/engine/emitter.ts';
import { createEngineEmitter } from '../../../../src/core/engine/emitter.ts';
import { EventTranslator } from '../../../../src/core/engine/event-translator.ts';
import type { HeimdallEvent } from '../../../../src/core/engine/events.ts';

const details = { workflow: 'w', cwd: '/c', runDirectory: '/r' };
const source = { nodeId: 'build', nodeName: 'Build' };
const node = { id: 'build', name: 'Build' };

const setup = (): {
  emitter: EngineEmitter;
  translator: EventTranslator;
  events: HeimdallEvent[];
} => {
  const emitter = createEngineEmitter();
  const translator = new EventTranslator();
  const events: HeimdallEvent[] = [];
  translator.subscribe((event) => events.push(event));
  translator.attach(emitter, { runId: 'run-1', ...details });

  return { emitter, translator, events };
};

describe('EventTranslator', () => {
  beforeEach(() => {
    vi.useFakeTimers({ now: new Date('2026-01-02T03:04:05.678Z') });
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('publishes run.started in the run envelope when attached', () => {
    const { events } = setup();

    expect(events).toStrictEqual([
      {
        version: 1,
        sequence: 1,
        timestamp: '2026-01-02T03:04:05.678Z',
        runId: 'run-1',
        type: 'run.started',
        data: details,
      },
    ]);
  });

  it('translates each engine event, numbering them without gaps', () => {
    const { emitter, events } = setup();

    emitter.emit('node_started', source);
    emitter.emit('node_completed', { ...source, result: { output: 'x' } });
    emitter.emit('node_failed', { ...source, error: new Error('node broke') });
    emitter.emit('node_skipped', source);
    emitter.emit('node_cancelled', source);
    emitter.emit('workflow_exited', { reason: 'done', failure: false });
    emitter.emit('workflow_completed', { success: true });

    expect(events.map((event) => event.sequence)).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
    expect(events.slice(1)).toMatchObject([
      { type: 'node.started', node, data: {} },
      { type: 'node.completed', node, data: { result: { output: 'x' } } },
      { type: 'node.failed', node, data: { error: { name: 'Error', message: 'node broke' } } },
      { type: 'node.skipped', node, data: {} },
      { type: 'node.cancelled', node, data: {} },
      { type: 'run.exited', data: { reason: 'done', failure: false } },
      { type: 'run.completed', data: { success: true } },
    ]);
  });

  it('does not listen for approval_requested, which would pass for someone able to answer', () => {
    const { emitter } = setup();

    expect(emitter.listenerCount('approval_requested')).toBe(0);
  });

  it('publishes nothing after run.completed', () => {
    const { emitter, events } = setup();

    emitter.emit('workflow_completed', { success: true });
    emitter.emit('node_cancelled', source);

    expect(events.at(-1)!.type).toBe('run.completed');
  });

  it('warns about a throwing listener and still calls the later ones', () => {
    const emitWarning = vi.spyOn(process, 'emitWarning').mockImplementation(() => undefined);
    const { emitter, translator } = setup();
    const later = vi.fn();
    translator.subscribe(() => {
      throw new Error('listener broke');
    });
    translator.subscribe(later);

    emitter.emit('node_started', source);

    expect(later).toHaveBeenCalledTimes(1);
    expect(emitWarning).toHaveBeenCalledWith(
      'Workflow event listener threw: listener broke',
      'HeimdallWarning'
    );
  });
});
