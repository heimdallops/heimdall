import { CliError, EXIT_CODE } from '../../errors/cli-error.ts';
import type { CliContext } from '../context.ts';

let repeatSignalGraceMs = 0;

/** Sets how long after the first signal a single repeat of it is ignored; 0 ignores none. */
export const setRepeatSignalGrace = (graceMs: number): void => {
  repeatSignalGraceMs = graceMs;
};

/** A second signal exits the process without waiting for `run` to settle, except for one repeat of the first within the repeat-signal grace. */
export const withSignalHandling = async <T>(
  context: CliContext,
  run: (signal: AbortSignal) => T | Promise<T>
): Promise<T> => {
  const controller = new AbortController();
  let firstSignal: NodeJS.Signals | undefined;
  let firstSignalAt = 0;
  let repeatIgnored = false;

  const ignoreBrokenPipe = (error: NodeJS.ErrnoException): void => {
    if (error.code !== 'EPIPE') {
      throw error;
    }
  };

  const onSignal = (signal: NodeJS.Signals): void => {
    if (controller.signal.aborted) {
      if (
        !repeatIgnored &&
        signal === firstSignal &&
        performance.now() - firstSignalAt < repeatSignalGraceMs
      ) {
        repeatIgnored = true;

        return;
      }

      context.printer.warn('Force quit: cleanup was skipped.');
      process.exit(signal === 'SIGINT' ? EXIT_CODE.SIGINT : EXIT_CODE.SIGTERM);
    }

    firstSignal = signal;
    firstSignalAt = performance.now();
    context.stdout.on('error', ignoreBrokenPipe);
    context.stderr.on('error', ignoreBrokenPipe);
    context.printer.info('Cancelling run. Press Ctrl-C again to force quit.');
    controller.abort();
  };

  process.on('SIGINT', onSignal);
  process.on('SIGTERM', onSignal);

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
      process.removeListener('SIGINT', onSignal);
      process.removeListener('SIGTERM', onSignal);
    }
  }
};
