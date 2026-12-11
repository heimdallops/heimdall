import '../../../../../src/core/engine/nodes/bash.ts';
import '../../../../../src/core/engine/nodes/break.ts';

import { describe, expect, it } from 'vitest';
import { ZodError } from 'zod';

import { validateNodeIds } from '../../../../../src/core/engine/dag-utils.ts';
import { createEngineEmitter } from '../../../../../src/core/engine/emitter.ts';
import { EngineConfigError } from '../../../../../src/core/engine/errors.ts';
import type { ExecutionContext } from '../../../../../src/core/engine/nodes/base.ts';
import { BashNode } from '../../../../../src/core/engine/nodes/bash.ts';
import { WorktreeNode } from '../../../../../src/core/engine/nodes/worktree.ts';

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
    it.each([
      ['no branch', { nodes: body }],
      ['an empty body', { branch: 'feature/x', nodes: [] }],
      ['no body', { branch: 'feature/x' }],
    ])('rejects a node that declares %s', (_label, worktree) => {
      expect(() => WorktreeNode.parse({ id: 'wt', worktree })).toThrow(ZodError);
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
});
