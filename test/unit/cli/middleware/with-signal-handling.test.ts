import type { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import type { CliContext } from '../../../../src/cli/context.ts';
import { withSignalHandling } from '../../../../src/cli/middleware/with-signal-handling.ts';
import { createPrinter } from '../../../../src/output/printer.ts';

const SIGNALS = ['SIGINT', 'SIGTERM', 'SIGHUP'] as const;

// The plain emitter type avoids the per-signal overloads of `process.listeners`.
const signals: EventEmitter = process;

describe('withSignalHandling', () => {
  let before: Map<string, unknown[]>;

  beforeEach(() => {
    before = new Map(SIGNALS.map((signal) => [signal, signals.listeners(signal)]));
  });

  // A cancelled run deliberately keeps its signal listeners, so remove them here.
  afterEach(() => {
    for (const signal of SIGNALS) {
      for (const listener of signals.listeners(signal)) {
        if (!before.get(signal)?.includes(listener)) {
          signals.removeListener(signal, listener as () => void);
        }
      }
    }
  });

  const cancelRun = async (): Promise<PassThrough[]> => {
    const stdout = new PassThrough();
    const stderr = new PassThrough();
    const printer = createPrinter({
      stdout,
      stderr,
      verbose: false,
      debug: false,
      quiet: false,
    });
    const context = { stdout, stderr, printer } as unknown as CliContext;

    await withSignalHandling(context, () => {
      process.emit('SIGINT', 'SIGINT');
    });

    return [stdout, stderr];
  };

  const outputError = (code: string): Error => Object.assign(new Error(code), { code });

  it.each(['EPIPE', 'EIO'])(
    'tolerates an %s error on either output stream after cancellation',
    async (code) => {
      for (const stream of await cancelRun()) {
        expect(() => stream.emit('error', outputError(code))).not.toThrow();
      }
    }
  );

  it('still throws any other output error after cancellation', async () => {
    for (const stream of await cancelRun()) {
      expect(() => stream.emit('error', outputError('ENOSPC'))).toThrow('ENOSPC');
    }
  });
});
