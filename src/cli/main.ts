import { loadConfig } from '../config/load-config.ts';
import { createPrinter } from '../output/printer.ts';
import { withErrorBoundary } from './middleware/with-error-boundary.ts';
import { createProgram } from './program.ts';
import { registerCommands } from './register-commands.ts';

const run = (): Promise<number> => {
  const program = createProgram();
  registerCommands(program);

  const bootstrapPrinter = createPrinter({
    stdout: process.stdout,
    stderr: process.stderr,
    verbose: false,
    debug: false,
    quiet: false,
  });

  program.action(async () => {
    await loadConfig(program.opts(), process.cwd());
  });

  return withErrorBoundary(bootstrapPrinter, async (): Promise<void> => {
    await program.parseAsync(process.argv);
  });
};

export const main = async (): Promise<void> => {
  const exitCode = await run();
  process.exitCode = exitCode;
};
