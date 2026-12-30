import { describe, expect, it, vi } from 'vitest';

import { createEngineEmitter } from '../../../../src/core/engine/emitter.ts';

const event = { nodeId: 'a', nodeName: 'A' };

describe('createEngineEmitter', () => {
  it('reports a throwing listener and still calls the remaining ones', () => {
    const failure = new Error('listener broke');
    const onListenerError = vi.fn();
    const later = vi.fn();
    const emitter = createEngineEmitter(onListenerError);
    emitter.on('node_started', () => {
      throw failure;
    });
    emitter.on('node_started', later);

    expect(emitter.emit('node_started', event)).toBe(true);

    expect(onListenerError).toHaveBeenCalledExactlyOnceWith(failure);
    expect(later).toHaveBeenCalledExactlyOnceWith(event);
  });

  it('does not throw when there is no error handler or the handler itself throws', () => {
    const throwing = (): never => {
      throw new Error('broke');
    };

    for (const emitter of [createEngineEmitter(), createEngineEmitter(throwing)]) {
      emitter.on('node_started', throwing);

      expect(() => emitter.emit('node_started', event)).not.toThrow();
    }
  });

  it('calls a once listener a single time and reports when nobody is listening', () => {
    const emitter = createEngineEmitter();
    const listener = vi.fn();
    emitter.once('node_started', listener);

    expect(emitter.emit('node_started', event)).toBe(true);
    expect(emitter.emit('node_started', event)).toBe(false);
    expect(listener).toHaveBeenCalledTimes(1);
  });
});
