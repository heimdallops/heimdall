import { describe, expect, it, vi } from 'vitest';

import { createEngineEmitter } from '../../../../src/core/engine/emitter.ts';

describe('createEngineEmitter', () => {
  const event = { nodeId: 'worker', nodeName: 'Worker' };

  const failingListener = (): never => {
    throw new Error('listener boom');
  };

  it('calls the remaining listeners, and does not throw, when a listener throws', () => {
    const emitter = createEngineEmitter();
    const before = vi.fn();
    const after = vi.fn();
    emitter.on('node_started', before);
    emitter.on('node_started', failingListener);
    emitter.on('node_started', after);

    expect(() => emitter.emit('node_started', event)).not.toThrow();
    expect(before).toHaveBeenCalledExactlyOnceWith(event);
    expect(after).toHaveBeenCalledExactlyOnceWith(event);
  });

  it('passes each listener error to the callback and still calls the remaining listeners', () => {
    const onListenerError = vi.fn<(error: unknown) => void>();
    const emitter = createEngineEmitter(onListenerError);
    const first = new Error('first');
    const second = new Error('second');
    const after = vi.fn();
    emitter.on('node_started', () => {
      throw first;
    });
    emitter.on('node_started', () => {
      throw second;
    });
    emitter.on('node_started', after);

    emitter.emit('node_started', event);

    expect(onListenerError.mock.calls).toEqual([[first], [second]]);
    expect(after).toHaveBeenCalledExactlyOnceWith(event);
  });

  it('does not let a throwing callback escape emit or stop the remaining listeners', () => {
    const emitter = createEngineEmitter(() => {
      throw new Error('callback boom');
    });
    const after = vi.fn();
    emitter.on('node_started', failingListener);
    emitter.on('node_started', after);

    expect(() => emitter.emit('node_started', event)).not.toThrow();
    expect(after).toHaveBeenCalledExactlyOnceWith(event);
  });

  it('removes a once listener that throws after its first call', () => {
    const emitter = createEngineEmitter();
    const listener = vi.fn(failingListener);
    emitter.once('node_started', listener);

    emitter.emit('node_started', event);
    emitter.emit('node_started', event);

    expect(listener).toHaveBeenCalledTimes(1);
    expect(emitter.listenerCount('node_started')).toBe(0);
  });

  it.each<[string, (() => void)[], boolean]>([
    ['no listeners', [], false],
    ['a listener', [(): void => undefined], true],
    ['a throwing listener', [failingListener], true],
  ])('returns whether the event had listeners, given %s', (_, listeners, expected) => {
    const emitter = createEngineEmitter();
    for (const listener of listeners) {
      emitter.on('node_started', listener);
    }

    expect(emitter.emit('node_started', event)).toBe(expected);
  });
});
