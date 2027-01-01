import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createEngineEmitter } from '../../../src/core/engine/emitter.ts';
import type { NodeRunResult } from '../../../src/core/engine/nodes/base.ts';
import { BashNode } from '../../../src/core/engine/nodes/bash.ts';

const isAlive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);

    return true;
  } catch {
    return false;
  }
};

const skip = process.platform === 'win32';

describe('bash node process group (integration)', { skip, timeout: 20_000 }, () => {
  let workDir: string;

  beforeEach(async () => {
    workDir = await mkdtemp(join(tmpdir(), 'heimdall-bash-group-test-'));
  });

  afterEach(async () => {
    await rm(workDir, { recursive: true, force: true });
  });

  const waitForFile = (name: string): Promise<string> =>
    vi.waitFor(
      async () => {
        const written = await readFile(join(workDir, name), 'utf8');
        expect(written).toMatch(/\n$/);

        return written;
      },
      { timeout: 10_000 }
    );

  const readPids = async (name: string): Promise<number[]> =>
    (await waitForFile(name)).trim().split(' ').map(Number);

  describe('cancellation of child processes', () => {
    let controller: AbortController;
    let childPids: number[];

    beforeEach(() => {
      controller = new AbortController();
      childPids = [];
    });

    afterEach(() => {
      vi.useRealTimers();
      controller.abort();
      for (const pid of childPids.filter(isAlive)) {
        process.kill(pid, 'SIGKILL');
      }
    });

    const start = (bash: string): Promise<NodeRunResult> =>
      BashNode.parse({ id: 'n1', bash }).run({
        ctx: {
          inputs: {},
          vars: {},
          needs: new Map(),
          cwd: workDir,
          heimdall: { run_cwd: workDir, session_dir: workDir },
          scopes: new Map(),
        },
        runId: 'run-1',
        instancePath: ['n1'],
        emitter: createEngineEmitter(),
        signal: controller.signal,
        registerCleanup: () => undefined,
        registerScheduler: () => undefined,
      });

    /** Runs `bash`, which must write its children's pids to `child.pid`, and resolves once it has. */
    const startWithChild = async (bash: string): Promise<{ settled: Promise<NodeRunResult> }> => {
      const settled = start(bash);

      childPids = await readPids('child.pid');

      return { settled };
    };

    it("stops a script's own background child", async () => {
      const { settled } = await startWithChild('sleep 30 & echo $! > child.pid; wait');

      controller.abort();

      expect((await settled).status).toBe('failed');
      // The child can outlive bash briefly.
      await vi.waitFor(() => {
        expect(childPids.filter(isAlive)).toEqual([]);
      });
    });

    it("lets a child's SIGTERM handler finish after bash has exited", async () => {
      const { settled } = await startWithChild(`
        (sh -c 'echo $PPID' > subshell.pid; trap 'sleep 0.3; printf terminated > marker; exit' TERM; sleep 30 & echo "$(cat subshell.pid) $!" > child.pid; wait) &
        wait
      `);

      controller.abort();
      await settled;

      await vi.waitFor(async () => {
        await expect(readFile(join(workDir, 'marker'), 'utf8')).resolves.toBe('terminated');
      });
    });

    it('fails an aborted step even when its script exits 0 on SIGTERM', async () => {
      const settled = start(
        `trap 'exit 0' TERM; echo > ready; while [ -e ready ]; do sleep 0.05; done`
      );
      await waitForFile('ready');

      controller.abort();

      expect((await settled).status).toBe('failed');
    });

    it('SIGKILLs bash and its child, 5 seconds after an abort they ignore', async () => {
      // The child inherits the ignored SIGTERM.
      const { settled } = await startWithChild(
        `trap '' TERM; sleep 30 & echo "$$ $!" > child.pid; wait`
      );

      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });

      controller.abort();
      await vi.advanceTimersByTimeAsync(4999);
      // A killed process stays visible until reaped, so allow a wrongly killed one time to go.
      await delay(200);

      expect(childPids.filter(isAlive)).toEqual(childPids);
      await vi.advanceTimersByTimeAsync(1);
      expect((await settled).status).toBe('failed');
      vi.useRealTimers();
      // A killed process stays visible until it is reaped.
      await vi.waitFor(() => {
        expect(childPids.filter(isAlive)).toEqual([]);
      });
    });

    it('leaves a child that outlives bash alone once the 5 seconds pass', async () => {
      // Only the child keeps SIGTERM ignored, so bash exits on the abort.
      const { settled } = await startWithChild(
        `trap '' TERM; sleep 30 & echo $! > child.pid; trap - TERM; wait`
      );
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });

      controller.abort();
      await settled;
      await vi.advanceTimersByTimeAsync(5000);
      vi.useRealTimers();
      // A killed process stays visible until reaped, so allow a wrongly killed child time to go.
      await delay(200);

      expect(childPids.filter(isAlive)).toEqual(childPids);
    });

    it('delivers SIGTERM to the script exactly once', async () => {
      // Blocking after each abort listener keeps two sends from merging, so a second reruns the trap.
      const addListener = controller.signal.addEventListener.bind(controller.signal);
      let blocks = 0;
      controller.signal.addEventListener = (
        type: string,
        listener: Parameters<typeof addListener>[1],
        options?: Parameters<typeof addListener>[2]
      ): void => {
        addListener(
          type,
          (event) => {
            if (typeof listener === 'function') {
              listener(event);
            } else {
              listener.handleEvent(event);
            }

            Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 100);
            blocks += 1;
          },
          options
        );
      };
      const settled = start(
        `trap 'echo term >> terms; sleep 0.5; exit' TERM; echo > ready; while [ -e ready ]; do sleep 0.05; done`
      );
      await waitForFile('ready');

      controller.abort();
      await settled;

      expect(blocks).toBeGreaterThan(0);
      await expect(readFile(join(workDir, 'terms'), 'utf8')).resolves.toBe('term\n');
    });

    it("holds one process 'exit' listener while any step runs, and none afterwards", async () => {
      const before = process.listenerCount('exit');
      const waitFor = (name: string): string =>
        `echo > ${name}.ready; while [ -e ${name}.ready ] && [ ! -e ${name}.go ]; do sleep 0.05; done`;
      const first = start(waitFor('first'));
      const second = start(waitFor('second'));
      await waitForFile('first.ready');
      await waitForFile('second.ready');

      await writeFile(join(workDir, 'first.go'), '');
      await first;

      expect(process.listenerCount('exit')).toBe(before + 1);

      await writeFile(join(workDir, 'second.go'), '');
      await second;

      expect(process.listenerCount('exit')).toBe(before);
    });

    it('leaves the background child of a finished step alone on a later abort', async () => {
      await start('sleep 30 >/dev/null 2>&1 & echo $! > child.pid');
      childPids = await readPids('child.pid');

      controller.abort();
      // Nothing signals that a child was left alone, so allow a wrongly sent SIGTERM time to land.
      await delay(200);

      expect(childPids.filter(isAlive)).toEqual(childPids);
    });
  });
});
