import { CliError, EXIT_CODE } from '../../errors/cli-error.ts';
import type { CliContext } from '../context.ts';

type HandledSignal = 'SIGINT' | 'SIGTERM' | 'SIGHUP';

const handledSignals: readonly HandledSignal[] =
  process.platform === 'win32' ? ['SIGINT', 'SIGTERM'] : ['SIGINT', 'SIGTERM', 'SIGHUP'];

let repeatSignalGraceMs = 0;

/** Sets how long after a first SIGINT or SIGTERM a single repeat of it is ignored; 0 ignores none. */
export const setRepeatSignalGrace = (graceMs: number): void => {
  repeatSignalGraceMs = graceMs;
};

/** While cancelling, SIGINT or SIGTERM exits without waiting for `run` to settle, except for one repeat of the first signal within the repeat-signal grace; SIGHUP is ignored. */
export const withSignalHandling = async <T>(
  context: CliContext,
  run: (signal: AbortSignal) => T | Promise<T>
): Promise<T> => {
  const controller = new AbortController();
  let firstSignal: HandledSignal | undefined;
  let firstSignalAt = 0;
  let repeatIgnored = false;

  const ignoreClosedOutput = (error: NodeJS.ErrnoException): void => {
    // Writing to a terminal that has hung up fails with EIO.
    if (error.code !== 'EPIPE' && error.code !== 'EIO') {
      throw error;
    }
  };

  const onSignal = (signal: HandledSignal): void => {
    if (controller.signal.aborted) {
      // Closing a terminal can deliver SIGHUP more than once.
      if (signal === 'SIGHUP') {
        return;
      }

      if (
        !repeatIgnored &&
        signal === firstSignal &&
        performance.now() - firstSignalAt < repeatSignalGraceMs
      ) {
        repeatIgnored = true;

        return;
      }

      context.printer.warn('Force quit: cleanup was skipped.');
      process.exit(EXIT_CODE[signal]);
    }

    firstSignal = signal;
    firstSignalAt = performance.now();
    context.stdout.on('error', ignoreClosedOutput);
    context.stderr.on('error', ignoreClosedOutput);
    context.printer.info('Cancelling run. Press Ctrl-C again to force quit.');
    controller.abort();
  };

  for (const signal of handledSignals) {
    process.on(signal, onSignal);
  }

  try {
    return await run(controller.signal);
  } catch (error) {
    if (controller.signal.aborted) {
      throw new CliError('Operation cancelled by signal.', {
        code: 'CANCELLED',
        exitCode: EXIT_CODE.USAGE,
        cause: error,
      });
    }

    throw error;
  } finally {
    if (!controller.signal.aborted) {
      for (const signal of handledSignals) {
        process.removeListener(signal, onSignal);
      }
    }
  }
};
