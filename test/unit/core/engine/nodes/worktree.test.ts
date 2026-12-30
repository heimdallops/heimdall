import '../../../../../src/core/engine/nodes/bash.ts';
import '../../../../../src/core/engine/nodes/break.ts';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ZodError } from 'zod';

import { validateNodeIds } from '../../../../../src/core/engine/dag-utils.ts';
import type { WorktreeCleanupFailedEvent } from '../../../../../src/core/engine/emitter.ts';
import { createEngineEmitter } from '../../../../../src/core/engine/emitter.ts';
import { EngineConfigError, NodeError } from '../../../../../src/core/engine/errors.ts';
import {
  createWorktree,
  isGitRepository,
  isWorktreeDirty,
  removeWorktree,
  resolveRef,
  unlockWorktree,
  worktreeHead,
} from '../../../../../src/core/engine/git.ts';
import type {
  ExecutionContext,
  NodeRunOptions,
} from '../../../../../src/core/engine/nodes/base.ts';
import { BashNode } from '../../../../../src/core/engine/nodes/bash.ts';
import { WorktreeNode } from '../../../../../src/core/engine/nodes/worktree.ts';
import { runScheduler } from '../../../../../src/core/engine/scheduler.ts';

vi.mock('../../../../../src/core/engine/git.ts');
vi.mock('../../../../../src/core/engine/scheduler.ts');

const body = [{ id: 'step', bash: 'true' }];

const makeCtx = (inputs: ExecutionContext['inputs'] = {}): ExecutionContext => ({
  inputs,
  vars: {},
  needs: new Map(),
  cwd: '/tmp/work',
  heimdall: { run_cwd: '/tmp/work', session_dir: '/tmp/session' },
  scopes: new Map(),
});

// Every case run through this fails while the node resolves its own fields, before any git call.
const run = (
  worktree: Record<string, unknown>,
  inputs: ExecutionContext['inputs'] = {}
): Promise<unknown> =>
  WorktreeNode.parse({ id: 'wt', worktree: { nodes: body, ...worktree } }).run({
    ctx: makeCtx(inputs),
    emitter: createEngineEmitter(),
    signal: new AbortController().signal,
    registerCleanup: () => undefined,
    registerScheduler: () => undefined,
    runId: 'run-1',
    instancePath: ['wt'],
  });

describe('WorktreeNode', () => {
  describe('matches', () => {
    it('returns true when the raw node has a worktree key', () => {
      expect(
        WorktreeNode.matches({ id: 'wt', worktree: { branch: 'feature/x', nodes: body } })
      ).toBe(true);
    });

    it('returns false when the raw node has no worktree key', () => {
      expect(WorktreeNode.matches({ id: 'wt', bash: 'true' })).toBe(false);
    });
  });

  describe('parse', () => {
    it('rejects a worktree that declares retries, pointing the author at the nodes inside it', () => {
      expect(() =>
        WorktreeNode.parse({
          id: 'wt',
          retries: { max_attempts: 1 },
          worktree: { branch: 'feature/x', nodes: body },
        })
      ).toThrow('retries is not supported on a worktree node; set retries on the nodes inside it');
    });

    it.each([
      ['no branch', { nodes: body }],
      ['an empty body', { branch: 'feature/x', nodes: [] }],
      ['no body', { branch: 'feature/x' }],
    ])('rejects a node that declares %s', (_label, worktree) => {
      expect(() => WorktreeNode.parse({ id: 'wt', worktree })).toThrow(ZodError);
    });

    describe.each(['cleanup', 'force_cleanup', 'cleanup_on_failure'])('%s', (flag) => {
      it.each([
        ['a boolean', false],
        ['a CEL string', 'self.nodes.step.output == "ok"'],
      ])('accepts %s', (_label, value) => {
        expect(() =>
          WorktreeNode.parse({
            id: 'wt',
            worktree: { branch: 'feature/x', nodes: body, [flag]: value },
          })
        ).not.toThrow();
      });

      it.each([
        ['a number', 1],
        ['a list', [true]],
        ['an object', { value: true }],
      ])('rejects %s', (_label, value) => {
        expect(() =>
          WorktreeNode.parse({
            id: 'wt',
            worktree: { branch: 'feature/x', nodes: body, [flag]: value },
          })
        ).toThrow(ZodError);
      });
    });
  });

  describe('validate', () => {
    it('rejects a body node that depends on a node outside the body', () => {
      const node = WorktreeNode.parse({
        id: 'wt',
        worktree: {
          branch: 'feature/x',
          nodes: [{ id: 'step', depends_on: ['outside'], bash: 'true' }],
        },
      });

      expect(() => {
        node.validate();
      }).toThrow(EngineConfigError);
    });

    it('rejects a dependency cycle among body nodes', () => {
      const node = WorktreeNode.parse({
        id: 'wt',
        worktree: {
          branch: 'feature/x',
          nodes: [
            { id: 'a', depends_on: ['b'], bash: 'true' },
            { id: 'b', depends_on: ['a'], bash: 'true' },
          ],
        },
      });

      expect(() => {
        node.validate();
      }).toThrow('Cycle detected');
    });

    it('accepts a break as a direct member of the body', () => {
      const node = WorktreeNode.parse({
        id: 'wt',
        worktree: {
          branch: 'feature/x',
          nodes: [
            { id: 'step', bash: 'true' },
            { id: 'stop', depends_on: ['step'], break: null },
          ],
        },
      });

      expect(() => {
        node.validate();
      }).not.toThrow();
    });

    it('rejects an invalid body nested inside an inner worktree', () => {
      const node = WorktreeNode.parse({
        id: 'outer',
        worktree: {
          branch: 'feature/x',
          nodes: [
            {
              id: 'inner',
              worktree: {
                branch: 'feature/x',
                nodes: [{ id: 'step', depends_on: ['missing'], bash: 'true' }],
              },
            },
          ],
        },
      });

      expect(() => {
        node.validate();
      }).toThrow(EngineConfigError);
    });
  });

  describe('validateIds', () => {
    it('rejects a body node whose id is reserved', () => {
      const reserved = BashNode.parse({ id: 'prev', bash: 'true' });
      const node = new WorktreeNode({ id: 'wt', branch: 'feature/x', bodyNodes: [reserved] });

      expect(() => {
        validateNodeIds([node]);
      }).toThrow("Node id 'prev' is reserved");
    });

    it('rejects a body node whose id is already used outside the worktree', () => {
      const outside = BashNode.parse({ id: 'step', bash: 'true' });
      const node = WorktreeNode.parse({
        id: 'wt',
        worktree: { branch: 'feature/x', nodes: [{ id: 'step', bash: 'true' }] },
      });

      expect(() => {
        validateNodeIds([outside, node]);
      }).toThrow("Duplicate node id: 'step'");
    });
  });

  describe('worktree name', () => {
    it.each([
      ['an empty value', "${{ '' }}"],
      ['the current directory', '.'],
      ['the parent directory', '..'],
      ['a nested path', 'a/b'],
      ['a parent traversal', '../x'],
      ['a backslash-separated path', 'a\\b'],
    ])(
      'fails with ENGINE_WORKTREE_NAME_ERROR when the name resolves to %s',
      async (_label, name) => {
        await expect(run({ branch: 'feature/x', name })).rejects.toMatchObject({
          code: 'ENGINE_WORKTREE_NAME_ERROR',
        });
      }
    );
  });

  describe('branch', () => {
    it.each([
      ['an empty literal', '', {}],
      ['a blank interpolated value', '${{ inputs.name }}', { name: '  ' }],
    ])(
      'fails with ENGINE_WORKTREE_BRANCH_ERROR when the branch is %s',
      async (_label, branch, inputs) => {
        await expect(run({ branch }, inputs)).rejects.toMatchObject({
          code: 'ENGINE_WORKTREE_BRANCH_ERROR',
        });
      }
    );

    it('fails with ENGINE_CEL_ERROR when the branch expression cannot be evaluated', async () => {
      await expect(run({ branch: '${{ inputs.missing }}' })).rejects.toMatchObject({
        code: 'ENGINE_CEL_ERROR',
      });
    });
  });

  describe('when the signal is already aborted', () => {
    afterEach(() => {
      vi.resetAllMocks();
    });

    it('reports cancellation without resolving fields, creating a worktree, running the body or emitting events', async () => {
      const emitter = createEngineEmitter();
      const events: string[] = [];
      emitter.on('worktree_removed', () => events.push('removed'));
      emitter.on('worktree_preserved', () => events.push('preserved'));
      emitter.on('worktree_cleanup_failed', () => events.push('cleanup_failed'));

      const outcome = await WorktreeNode.parse({
        id: 'wt',
        worktree: { branch: '${{ inputs.missing }}', dir: '/tmp/worktrees', nodes: body },
      }).run({
        ctx: makeCtx(),
        emitter,
        signal: AbortSignal.abort(),
        registerCleanup: () => undefined,
        registerScheduler: () => undefined,
        runId: 'run-1',
        instancePath: ['wt'],
      });

      expect(outcome).toMatchObject({ status: 'failed', error: { code: 'ENGINE_NODE_CANCELLED' } });
      expect((outcome as { error: Error }).error.message).toContain('Worktree node cancelled');
      expect(isGitRepository).not.toHaveBeenCalled();
      expect(resolveRef).not.toHaveBeenCalled();
      expect(createWorktree).not.toHaveBeenCalled();
      expect(removeWorktree).not.toHaveBeenCalled();
      expect(runScheduler).not.toHaveBeenCalled();
      expect(events).toEqual([]);
    });
  });

  describe('once the worktree is provisioned', () => {
    const worktreePath = '/tmp/worktrees/cleanup';

    /** Runs the node past provisioning and its body, recording the worktree events it fires. */
    const runProvisioned = async (
      flags: Record<string, unknown> = {},
      registerScheduler: NodeRunOptions['registerScheduler'] = () => undefined
    ): Promise<{
      outcome: unknown;
      events: string[];
      cleanupFailed: WorktreeCleanupFailedEvent[];
    }> => {
      const emitter = createEngineEmitter();
      const events: string[] = [];
      const cleanupFailed: WorktreeCleanupFailedEvent[] = [];
      emitter.on('worktree_removed', () => events.push('removed'));
      emitter.on('worktree_preserved', (event) => events.push(`preserved:${event.reason}`));
      emitter.on('worktree_cleanup_failed', (event) => {
        events.push('cleanup_failed');
        cleanupFailed.push(event);
      });

      const outcome = await WorktreeNode.parse({
        id: 'wt',
        name: 'Isolated build',
        worktree: {
          branch: 'feature/cleanup',
          dir: '/tmp/worktrees',
          name: 'cleanup',
          nodes: body,
          ...flags,
        },
      }).run({
        ctx: makeCtx(),
        emitter,
        signal: new AbortController().signal,
        registerCleanup: () => undefined,
        registerScheduler,
        runId: 'run-1',
        instancePath: ['wt'],
      });

      return { outcome, events, cleanupFailed };
    };

    beforeEach(() => {
      vi.mocked(isGitRepository).mockResolvedValue(true);
      vi.mocked(resolveRef).mockResolvedValue('base-sha');
      vi.mocked(createWorktree).mockResolvedValue('token');
      vi.mocked(worktreeHead).mockResolvedValue('head-sha');
      vi.mocked(isWorktreeDirty).mockResolvedValue(false);
      vi.mocked(runScheduler).mockResolvedValue({
        outcome: 'completed',
        success: true,
        nodeResults: new Map(),
      });
    });

    afterEach(() => {
      vi.resetAllMocks();
    });

    it('passes its scheduler registrar to the body scheduler', async () => {
      const registerScheduler = vi.fn<NodeRunOptions['registerScheduler']>();

      await runProvisioned({}, registerScheduler);

      expect(vi.mocked(runScheduler).mock.calls[0]?.[2].registerScheduler).toBe(registerScheduler);
    });

    describe('after the body succeeds', () => {
      it('reports cleanup_failed with the git error and completes with the worktree kept when removal fails', async () => {
        const gitError = new Error('remove failed');
        vi.mocked(removeWorktree).mockRejectedValue(gitError);

        const { outcome, events, cleanupFailed } = await runProvisioned();

        expect(outcome).toMatchObject({
          status: 'completed',
          result: { path: worktreePath, removed: false },
        });
        expect(events).toEqual(['cleanup_failed']);
        expect(cleanupFailed).toEqual([
          {
            nodeId: 'wt',
            nodeName: 'Isolated build',
            path: worktreePath,
            branch: 'feature/cleanup',
            error: gitError,
          },
        ]);
        expect(unlockWorktree).not.toHaveBeenCalled();
      });

      it('reports cleanup_failed and completes when unlocking a worktree kept by cleanup false fails', async () => {
        const gitError = new Error('unlock failed');
        vi.mocked(unlockWorktree).mockRejectedValue(gitError);

        const { outcome, events, cleanupFailed } = await runProvisioned({ cleanup: false });

        expect(outcome).toMatchObject({
          status: 'completed',
          result: { path: worktreePath, removed: false },
        });
        expect(events).toEqual(['cleanup_failed']);
        expect(cleanupFailed[0]?.error).toBe(gitError);
      });

      it('reports cleanup_failed and completes when unlocking a worktree kept for its uncommitted changes fails', async () => {
        const gitError = new Error('unlock failed');
        vi.mocked(isWorktreeDirty).mockResolvedValue(true);
        vi.mocked(unlockWorktree).mockRejectedValue(gitError);

        const { outcome, events, cleanupFailed } = await runProvisioned();

        expect(outcome).toMatchObject({
          status: 'completed',
          result: { path: worktreePath, removed: false },
        });
        expect(events).toEqual(['cleanup_failed']);
        expect(cleanupFailed[0]?.error).toBe(gitError);
        expect(removeWorktree).not.toHaveBeenCalled();
      });

      it('reports cleanup_failed and completes with the worktree untouched when reading its status fails', async () => {
        const gitError = new Error('status failed');
        vi.mocked(isWorktreeDirty).mockRejectedValue(gitError);

        const { outcome, events, cleanupFailed } = await runProvisioned();

        expect(outcome).toMatchObject({
          status: 'completed',
          result: { path: worktreePath, removed: false },
        });
        expect(events).toEqual(['cleanup_failed']);
        expect(cleanupFailed[0]?.error).toBe(gitError);
        expect(removeWorktree).not.toHaveBeenCalled();
        expect(unlockWorktree).not.toHaveBeenCalled();
      });
    });

    describe('after the body exits the workflow successfully', () => {
      it('reports cleanup_failed and still exits with the body reason when removal fails', async () => {
        const gitError = new Error('remove failed');
        vi.mocked(runScheduler).mockResolvedValue({
          outcome: 'exited',
          success: true,
          exitReason: 'nothing to do',
          nodeResults: new Map(),
        });
        vi.mocked(removeWorktree).mockRejectedValue(gitError);

        const { outcome, events, cleanupFailed } = await runProvisioned();

        expect(outcome).toEqual({ status: 'exited', reason: 'nothing to do', failure: false });
        expect(events).toEqual(['cleanup_failed']);
        expect(cleanupFailed[0]?.error).toBe(gitError);
      });
    });

    describe('after the body fails', () => {
      beforeEach(() => {
        vi.mocked(runScheduler).mockResolvedValue({
          outcome: 'completed',
          success: false,
          nodeResults: new Map(),
        });
      });

      it('carries the scheduler failure as the cause of the body failure', async () => {
        const failure = new NodeError('Node failed', 'ENGINE_NODE_FAILED', 'inner');
        vi.mocked(runScheduler).mockResolvedValue({
          outcome: 'completed',
          success: false,
          failure,
          nodeResults: new Map(),
        });

        const { outcome } = await runProvisioned();

        expect(outcome).toMatchObject({
          status: 'failed',
          error: { code: 'ENGINE_WORKTREE_BODY_FAILED', cause: failure },
        });
      });

      it('keeps the body failure unchanged when removal fails', async () => {
        const gitError = new Error('remove failed');
        vi.mocked(removeWorktree).mockRejectedValue(gitError);

        const { outcome, events, cleanupFailed } = await runProvisioned({
          cleanup_on_failure: true,
        });

        expect(outcome).toMatchObject({
          status: 'failed',
          error: { code: 'ENGINE_WORKTREE_BODY_FAILED' },
        });
        expect(events).toEqual(['cleanup_failed']);
        expect(cleanupFailed[0]?.error).toBe(gitError);
      });

      it('keeps the body failure unchanged and the worktree untouched when reading its status fails', async () => {
        const gitError = new Error('status failed');
        vi.mocked(isWorktreeDirty).mockRejectedValue(gitError);

        const { outcome, events, cleanupFailed } = await runProvisioned({
          cleanup_on_failure: true,
        });

        expect(outcome).toMatchObject({
          status: 'failed',
          error: { code: 'ENGINE_WORKTREE_BODY_FAILED' },
        });
        expect(events).toEqual(['cleanup_failed']);
        expect(cleanupFailed[0]?.error).toBe(gitError);
        expect(removeWorktree).not.toHaveBeenCalled();
      });
    });
  });
});
