import { once } from 'node:events';
import { existsSync, readFileSync } from 'node:fs';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

import { execa } from 'execa';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

/**
 * A minimal single-node workflow that always succeeds.
 * Uses a bash node with `true` so the engine has nothing real to execute.
 */
const VALID_SINGLE_NODE_YAML = `
name: integration-test-workflow
nodes:
  - id: step1
    bash: "true"
`.trimStart();

/**
 * A workflow that declares a required input with no default.
 */
const WORKFLOW_WITH_REQUIRED_INPUT_YAML = `
name: needs-input
inputs:
  token:
    type: string
nodes:
  - id: step1
    bash: "true"
`.trimStart();

/**
 * A workflow that declares an integer input with no default.
 */
const WORKFLOW_WITH_INTEGER_INPUT_YAML = `
name: needs-count
inputs:
  count:
    type: integer
nodes:
  - id: step1
    bash: "true"
`.trimStart();

/**
 * A workflow whose single node exits with code 1 (failure).
 */
const FAILING_WORKFLOW_YAML = `
name: failing-workflow
nodes:
  - id: fail_step
    bash: "exit 1"
`.trimStart();

/**
 * Text that is not valid YAML.
 */
const INVALID_YAML = `name: [unclosed bracket`;

/**
 * Valid YAML that is not a valid workflow schema (missing required nodes field).
 */
const EMPTY_FILE_YAML = ``;

// ---------------------------------------------------------------------------
// Suite setup
// ---------------------------------------------------------------------------

describe('heimdall run — integration', () => {
  const cliPath = resolve(process.cwd(), 'dist/index.js');

  let tmpDir: string;

  beforeEach(async () => {
    tmpDir = await mkdtemp(join(tmpdir(), 'heimdall-run-test-'));
  });

  afterEach(async () => {
    await rm(tmpDir, { recursive: true, force: true });
  });

  const writeWorkflow = async (filename: string, content: string): Promise<string> => {
    const filePath = join(tmpDir, filename);
    await writeFile(filePath, content, 'utf8');

    return filePath;
  };

  // -------------------------------------------------------------------------
  // SC-001: Valid single-node workflow
  // -------------------------------------------------------------------------

  describe('SC-001: valid single-node workflow', () => {
    it('exits 0 on a valid workflow with a single bash node', async () => {
      const filePath = await writeWorkflow('workflow.yaml', VALID_SINGLE_NODE_YAML);

      const result = await execa('node', [cliPath, 'run', filePath], { reject: false });

      expect(result.exitCode).toBe(0);
    });

    it('reports node started in stderr output', async () => {
      const filePath = await writeWorkflow('workflow.yaml', VALID_SINGLE_NODE_YAML);

      const result = await execa('node', [cliPath, 'run', filePath], { reject: false });

      expect(result.stderr).toMatch(/step1/i);
    });

    it('reports node completed in stderr output', async () => {
      const filePath = await writeWorkflow('workflow.yaml', VALID_SINGLE_NODE_YAML);

      const result = await execa('node', [cliPath, 'run', filePath], { reject: false });

      // node_completed fires → printer.success("Node completed: step1")
      expect(result.stderr).toMatch(/complet/i);
    });
  });

  // -------------------------------------------------------------------------
  // SC-002: Missing required input
  // -------------------------------------------------------------------------

  describe('SC-002: missing required input', () => {
    it('exits 2 when a required input is not provided', async () => {
      const filePath = await writeWorkflow('workflow.yaml', WORKFLOW_WITH_REQUIRED_INPUT_YAML);

      const result = await execa('node', [cliPath, 'run', filePath], { reject: false });

      expect(result.exitCode).toBe(2);
    });

    it('names the missing input in the error output', async () => {
      const filePath = await writeWorkflow('workflow.yaml', WORKFLOW_WITH_REQUIRED_INPUT_YAML);

      const result = await execa('node', [cliPath, 'run', filePath], { reject: false });

      expect(result.stderr).toContain('token');
    });

    it('reports the error before any node executes (no node-started output)', async () => {
      const filePath = await writeWorkflow('workflow.yaml', WORKFLOW_WITH_REQUIRED_INPUT_YAML);

      const result = await execa('node', [cliPath, 'run', filePath], { reject: false });

      // The missing-input check runs before workflow.run() so no node_started fires
      expect(result.stderr).not.toMatch(/node started/i);
    });
  });

  // -------------------------------------------------------------------------
  // SC-003: Invalid YAML file
  // -------------------------------------------------------------------------

  describe('SC-003: invalid YAML file', () => {
    it('exits 2 on a syntactically invalid YAML file', async () => {
      const filePath = await writeWorkflow('bad.yaml', INVALID_YAML);

      const result = await execa('node', [cliPath, 'run', filePath], { reject: false });

      expect(result.exitCode).toBe(2);
    });

    it('reports an error message without a stack trace on stderr', async () => {
      const filePath = await writeWorkflow('bad.yaml', INVALID_YAML);

      const result = await execa('node', [cliPath, 'run', filePath], { reject: false });

      expect(result.stderr.length).toBeGreaterThan(0);
      // No raw stack trace should leak to the user
      expect(result.stderr).not.toMatch(/^\s+at /m);
    });

    it('does not produce output on stdout for a bad YAML file', async () => {
      const filePath = await writeWorkflow('bad.yaml', INVALID_YAML);

      const result = await execa('node', [cliPath, 'run', filePath], { reject: false });

      expect(result.stdout).toBe('');
    });
  });

  // -------------------------------------------------------------------------
  // SC-004: --json flag on successful workflow
  // -------------------------------------------------------------------------

  describe('SC-004: --json flag on valid workflow', () => {
    it('exits 0 with --json on a valid workflow', async () => {
      const filePath = await writeWorkflow('workflow.yaml', VALID_SINGLE_NODE_YAML);

      const result = await execa('node', [cliPath, 'run', '--json', filePath], { reject: false });

      expect(result.exitCode).toBe(0);
    });

    it('writes exactly one JSON line to stdout with success:true', async () => {
      const filePath = await writeWorkflow('workflow.yaml', VALID_SINGLE_NODE_YAML);

      const result = await execa('node', [cliPath, 'run', '--json', filePath], { reject: false });

      const lines = result.stdout.trim().split('\n').filter(Boolean);
      expect(lines).toHaveLength(1);
      const parsed = JSON.parse(lines[0]!) as Record<string, unknown>;
      expect(parsed['success']).toBe(true);
    });

    it('produces no other lines on stdout in --json mode', async () => {
      const filePath = await writeWorkflow('workflow.yaml', VALID_SINGLE_NODE_YAML);

      const result = await execa('node', [cliPath, 'run', '--json', filePath], { reject: false });

      // All human-readable progress goes to stderr, not stdout
      const nonJsonLines = result.stdout
        .split('\n')
        .filter(Boolean)
        .filter((line) => {
          try {
            JSON.parse(line);

            return false;
          } catch {
            return true;
          }
        });
      expect(nonJsonLines).toHaveLength(0);
    });
  });

  // -------------------------------------------------------------------------
  // SC-005: File not found
  // -------------------------------------------------------------------------

  describe('SC-005: file not found', () => {
    it('exits 2 when the workflow file does not exist', async () => {
      const result = await execa('node', [cliPath, 'run', '/nonexistent/path/workflow.yaml'], {
        reject: false,
      });

      expect(result.exitCode).toBe(2);
    });

    it('reports an error on stderr when the file is not found', async () => {
      const result = await execa('node', [cliPath, 'run', '/nonexistent/path/workflow.yaml'], {
        reject: false,
      });

      expect(result.stderr.length).toBeGreaterThan(0);
    });
  });

  // -------------------------------------------------------------------------
  // SC-006: Unknown --input key
  // -------------------------------------------------------------------------

  describe('SC-006: unknown --input key', () => {
    it('exits 2 when an unknown --input key is provided', async () => {
      const filePath = await writeWorkflow('workflow.yaml', VALID_SINGLE_NODE_YAML);

      const result = await execa('node', [cliPath, 'run', '--input', 'ghost=value', filePath], {
        reject: false,
      });

      expect(result.exitCode).toBe(2);
    });

    it('names the unknown key in the error output', async () => {
      const filePath = await writeWorkflow('workflow.yaml', VALID_SINGLE_NODE_YAML);

      const result = await execa('node', [cliPath, 'run', '--input', 'ghost=value', filePath], {
        reject: false,
      });

      expect(result.stderr).toContain('ghost');
    });
  });

  // -------------------------------------------------------------------------
  // SC-007: --json flag on a failing workflow
  // -------------------------------------------------------------------------

  describe('SC-007: --json flag on a failing workflow', () => {
    it('exits 6 when the workflow fails in --json mode', async () => {
      const filePath = await writeWorkflow('workflow.yaml', FAILING_WORKFLOW_YAML);

      const result = await execa('node', [cliPath, 'run', '--json', filePath], { reject: false });

      expect(result.exitCode).toBe(6);
    });

    it('writes a JSON line containing success:false to stdout when the workflow fails', async () => {
      const filePath = await writeWorkflow('workflow.yaml', FAILING_WORKFLOW_YAML);

      const result = await execa('node', [cliPath, 'run', '--json', filePath], { reject: false });

      const lines = result.stdout.trim().split('\n').filter(Boolean);
      const resultLine = lines.find((l) => {
        try {
          const parsed = JSON.parse(l) as Record<string, unknown>;

          return 'success' in parsed;
        } catch {
          return false;
        }
      });
      expect(resultLine).toBeDefined();
      const parsed = JSON.parse(resultLine!) as Record<string, unknown>;
      expect(parsed['success']).toBe(false);
    });
  });

  // -------------------------------------------------------------------------
  // Additional edge cases
  // -------------------------------------------------------------------------

  describe('empty / schema-invalid YAML', () => {
    it('exits 2 for an empty file', async () => {
      const filePath = await writeWorkflow('empty.yaml', EMPTY_FILE_YAML);

      const result = await execa('node', [cliPath, 'run', filePath], { reject: false });

      expect(result.exitCode).toBe(2);
    });

    it('exits 2 naming the node and the key for an unknown key on a node', async () => {
      const filePath = await writeWorkflow(
        'typo.yaml',
        `
name: typo
nodes:
  - id: step1
    bash: "true"
    enviroment: {}
`
      );

      const result = await execa('node', [cliPath, 'run', filePath], { reject: false });

      expect(result.exitCode).toBe(2);
      expect(result.stderr).toContain('WORKFLOW_INVALID');
      expect(result.stderr).toContain('step1');
      expect(result.stderr).toContain('enviroment');
    });
  });

  describe('--input with = in the value', () => {
    it('accepts an --input value that contains "=" characters', async () => {
      const yaml = `
name: url-workflow
inputs:
  url:
    type: string
nodes:
  - id: step1
    bash: "true"
`.trimStart();
      const filePath = await writeWorkflow('workflow.yaml', yaml);

      const result = await execa(
        'node',
        [cliPath, 'run', '--input', 'url=https://example.com?a=1&b=2', filePath],
        { reject: false }
      );

      // The value after the first = must be preserved intact; the command should succeed
      expect(result.exitCode).toBe(0);
    });
  });

  describe('typed --input coercion', () => {
    it('accepts a valid integer value for an integer input', async () => {
      const filePath = await writeWorkflow('workflow.yaml', WORKFLOW_WITH_INTEGER_INPUT_YAML);

      const result = await execa('node', [cliPath, 'run', '--input', 'count=3', filePath], {
        reject: false,
      });

      expect(result.exitCode).toBe(0);
    });

    it('exits 2 when an integer input receives a non-integer value', async () => {
      const filePath = await writeWorkflow('workflow.yaml', WORKFLOW_WITH_INTEGER_INPUT_YAML);

      const result = await execa('node', [cliPath, 'run', '--input', 'count=abc', filePath], {
        reject: false,
      });

      expect(result.exitCode).toBe(2);
    });

    it('names the offending input in the error output', async () => {
      const filePath = await writeWorkflow('workflow.yaml', WORKFLOW_WITH_INTEGER_INPUT_YAML);

      const result = await execa('node', [cliPath, 'run', '--input', 'count=abc', filePath], {
        reject: false,
      });

      expect(result.stderr).toContain('count');
    });
  });

  describe('missing file argument', () => {
    it('exits with a non-zero code when no file argument is provided', async () => {
      const result = await execa('node', [cliPath, 'run'], { reject: false });

      expect(result.exitCode).not.toBe(0);
    });
  });

  // -------------------------------------------------------------------------
  // SIGINT / SIGTERM / SIGHUP
  // -------------------------------------------------------------------------

  describe('signals during a running bash node', { timeout: 20_000 }, () => {
    interface StartedRun {
      readonly send: (signal: NodeJS.Signals) => void;
      readonly sendToGroup: (signal: NodeJS.Signals) => void;
      readonly closeReader: (stream: 'stdout' | 'stderr') => void;
      readonly exited: Promise<unknown[]>;
      readonly result: Promise<{
        readonly exitCode: number | undefined;
        readonly signal: string | undefined;
        readonly stderr: string;
      }>;
      readonly readyPath: string;
      readonly waitForStderr: (text: string) => Promise<void>;
    }

    let kill: (() => void) | undefined;

    afterEach(() => {
      kill?.();
    });

    // Each node creates its readyPath once it is set up, so a signal cannot arrive too early.
    const startRun = async (
      script: (readyPath: string) => string,
      {
        entryPath = cliPath,
        flags = [] as string[],
        detached = false,
        secondScript = undefined as ((readyPath: string) => string) | undefined,
      } = {}
    ): Promise<StartedRun> => {
      const readyPath = join(tmpDir, 'ready');
      const steps = [{ id: 'long_step', script, readyPath }];

      if (secondScript) {
        steps.push({
          id: 'second_step',
          script: secondScript,
          readyPath: join(tmpDir, 'second-ready'),
        });
      }

      const nodes = steps.map(
        (step) => `  - id: ${step.id}
    bash: |
      ${step.script(step.readyPath)}
`
      );
      const filePath = await writeWorkflow(
        'workflow.yaml',
        `
name: signalled-workflow
nodes:
${nodes.join('')}`.trimStart()
      );

      const subprocess = execa('node', [entryPath, 'run', ...flags, filePath], {
        cwd: tmpDir,
        detached,
        reject: false,
      });
      kill = (): void => {
        subprocess.kill('SIGKILL');
      };

      let stderr = '';
      subprocess.stderr.on('data', (chunk: Buffer) => {
        stderr += chunk.toString();
      });

      await vi.waitFor(
        () => {
          expect(steps.filter((step) => !existsSync(step.readyPath))).toEqual([]);
        },
        { timeout: 10_000 }
      );

      const waitForStderr = async (text: string): Promise<void> => {
        await vi.waitFor(
          () => {
            expect(stderr).toContain(text);
          },
          { timeout: 10_000 }
        );
      };

      return {
        send: (signal): void => {
          subprocess.kill(signal);
        },
        // Needs `detached`, which makes the CLI the leader of its own group.
        sendToGroup: (signal): void => {
          process.kill(-subprocess.pid!, signal);
        },
        closeReader: (stream): void => {
          subprocess[stream].destroy();
        },
        exited: once(subprocess, 'exit'),
        result: subprocess.then((done) => ({
          exitCode: done.exitCode,
          signal: done.signal,
          stderr: done.stderr,
        })),
        readyPath,
        waitForStderr,
      };
    };

    it.each(['SIGINT', 'SIGTERM', 'SIGHUP'] as const)(
      'reports the run as cancelled and exits 2 on the first %s',
      async (first) => {
        const started = await startRun((ready) => `touch '${ready}'; exec sleep 30`);

        started.send(first);
        const result = await started.result;

        expect(result.signal).toBeUndefined();
        expect(result.exitCode).toBe(2);
        expect(result.stderr).toContain('Press Ctrl-C again to force quit.');
        expect(result.stderr).toContain('Operation cancelled by signal.');
      }
    );

    // The node shares heimdall's output pipes, so it discards its own to survive a closed reader.
    const slowCleanupScript =
      (cleanedUpPath: string) =>
      (ready: string): string =>
        `exec >/dev/null 2>&1; trap "sleep 0.5; touch '${cleanedUpPath}'; exit" TERM; touch '${ready}'; while [ -e '${ready}' ]; do sleep 0.1; done`;

    // Only --json writes to stdout when a run is cancelled.
    it.each([
      { stream: 'stderr', flags: [] },
      { stream: 'stdout', flags: ['--json'] },
    ] as const)(
      'lets the node finish its cleanup and exits 2 when the $stream reader is gone',
      async ({ stream, flags }) => {
        const cleanedUpPath = join(tmpDir, 'cleaned-up');
        const started = await startRun(slowCleanupScript(cleanedUpPath), { flags: [...flags] });

        started.closeReader(stream);
        started.send('SIGINT');
        const [exitCode] = await started.exited;

        expect(exitCode).toBe(2);
        expect(existsSync(cleanedUpPath)).toBe(true);
      }
    );

    // Ignores SIGTERM, so the run stays unsettled until bash is sent SIGKILL 5 s after the abort.
    const unstoppableScript = (ready: string): string =>
      `trap '' TERM; touch '${ready}'; while [ -e '${ready}' ]; do sleep 0.1; done`;

    it.each([
      { second: 'SIGINT', exitCode: 130 },
      { second: 'SIGTERM', exitCode: 143 },
    ] as const)(
      'force quits at once with exit $exitCode when the second signal is $second',
      async ({ second, exitCode }) => {
        const started = await startRun(unstoppableScript);

        started.send('SIGINT');
        await delay(20);
        started.send(second);
        await started.exited;
        const result = await started.result;

        expect(result.exitCode).toBe(exitCode);
        expect(result.stderr).toContain('Force quit: cleanup was skipped.');
      }
    );

    describe('process groups', { skip: process.platform === 'win32' }, () => {
      let stepPids: number[];

      const isAlive = (pid: number): boolean => {
        try {
          process.kill(pid, 0);

          return true;
        } catch {
          return false;
        }
      };

      beforeEach(() => {
        stepPids = [];
      });

      afterEach(() => {
        for (const pid of stepPids.filter(isAlive)) {
          process.kill(pid, 'SIGKILL');
        }
      });

      it("does not deliver a signal sent to the CLI's process group to a running step", async () => {
        const interruptedPath = join(tmpDir, 'interrupted');
        const terminatedPath = join(tmpDir, 'terminated');
        const started = await startRun(
          (ready) =>
            `trap "touch '${interruptedPath}'" INT; trap "touch '${terminatedPath}'; exit" TERM; touch '${ready}'; while [ -e '${ready}' ]; do sleep 0.1; done`,
          { detached: true }
        );

        started.sendToGroup('SIGINT');
        const result = await started.result;

        expect(result.exitCode).toBe(2);
        expect(existsSync(interruptedPath)).toBe(false);
        expect(existsSync(terminatedPath)).toBe(true);
      });

      it("kills every running step's bash and background child on force quit", async () => {
        const pidsPaths = [join(tmpDir, 'pids'), join(tmpDir, 'second-pids')] as const;
        // The child inherits the ignored SIGTERM, so only SIGKILL stops it.
        const script =
          (pidsPath: string) =>
          (ready: string): string =>
            `trap '' TERM; sleep 30 >/dev/null 2>&1 & echo "$$ $!" > '${pidsPath}'; touch '${ready}'; wait`;
        const started = await startRun(script(pidsPaths[0]), {
          secondScript: script(pidsPaths[1]),
        });
        stepPids = pidsPaths.flatMap((path) =>
          readFileSync(path, 'utf8').trim().split(' ').map(Number)
        );

        started.send('SIGINT');
        await started.waitForStderr('Press Ctrl-C again to force quit.');
        started.send('SIGINT');
        const [exitCode] = await started.exited;

        expect(exitCode).toBe(130);
        // A killed process stays visible until it is reaped.
        await vi.waitFor(() => {
          expect(stepPids.filter(isAlive)).toEqual([]);
        });
      });
    });

    it.each(['SIGHUP', 'SIGINT'] as const)(
      'lets cleanup finish when SIGHUP arrives while cancelling after %s',
      async (first) => {
        const cleanedUpPath = join(tmpDir, 'cleaned-up');
        const started = await startRun(slowCleanupScript(cleanedUpPath));

        started.send(first);
        await started.waitForStderr('Press Ctrl-C again to force quit.');
        started.send('SIGHUP');
        const result = await started.result;

        expect(result.exitCode).toBe(2);
        expect(result.stderr).not.toContain('Force quit');
        expect(existsSync(cleanedUpPath)).toBe(true);
      }
    );

    it('force quits with exit 130 on SIGINT after SIGHUP', async () => {
      const started = await startRun(unstoppableScript);

      started.send('SIGHUP');
      await started.waitForStderr('Press Ctrl-C again to force quit.');
      started.send('SIGINT');
      const [exitCode] = await started.exited;

      expect(exitCode).toBe(130);
    });

    describe('through the npm entry', () => {
      const { bin } = JSON.parse(readFileSync(resolve(process.cwd(), 'package.json'), 'utf8')) as {
        bin: { heimdall: string };
      };
      const npmEntryPath = resolve(process.cwd(), bin.heimdall);

      it('ignores one repeat of the same signal', async () => {
        const cleanedUpPath = join(tmpDir, 'cleaned-up');
        const started = await startRun(slowCleanupScript(cleanedUpPath), {
          entryPath: npmEntryPath,
        });

        started.send('SIGINT');
        // Lets the first be delivered, so the repeat is not merged with it.
        await delay(20);
        started.send('SIGINT');
        const result = await started.result;

        expect(result.exitCode).toBe(2);
        expect(result.stderr).not.toContain('Force quit');
        expect(existsSync(cleanedUpPath)).toBe(true);
      });

      it('force quits on a second signal after the repeat window', async () => {
        const started = await startRun(unstoppableScript, { entryPath: npmEntryPath });

        started.send('SIGINT');
        await started.waitForStderr('Press Ctrl-C again to force quit.');
        await delay(150);
        started.send('SIGINT');
        const [exitCode] = await started.exited;

        expect(exitCode).toBe(130);
      });

      it('force quits on a third signal inside the repeat window', async () => {
        const started = await startRun(unstoppableScript, { entryPath: npmEntryPath });

        started.send('SIGINT');
        // Lets each be delivered, so the next is not merged with it.
        await delay(20);
        started.send('SIGINT');
        await delay(20);
        started.send('SIGINT');
        const [exitCode] = await started.exited;

        expect(exitCode).toBe(130);
      });

      it('force quits on a different second signal inside the repeat window', async () => {
        const started = await startRun(unstoppableScript, { entryPath: npmEntryPath });

        started.send('SIGINT');
        await delay(20);
        started.send('SIGTERM');
        const [exitCode] = await started.exited;
        const result = await started.result;

        expect(exitCode).toBe(143);
        expect(result.stderr).toContain('Force quit: cleanup was skipped.');
      });
    });
  });
});
