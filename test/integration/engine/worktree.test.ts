import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';

import { execa } from 'execa';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { NodeResult } from '../../../src/core/engine/emitter.ts';
import type {
  WorktreeCleanupFailedEvent,
  WorktreePreservedEvent,
  WorktreeRemovedEvent,
} from '../../../src/core/engine/emitter.ts';
import { createEngineEmitter } from '../../../src/core/engine/emitter.ts';
import { EngineError } from '../../../src/core/engine/errors.ts';
import type { PlatformAdapter, PlatformStream } from '../../../src/core/engine/nodes/base.ts';
import type { WorkflowResult, WorkflowRunOptions } from '../../../src/core/engine/workflow.ts';
import { Workflow } from '../../../src/core/engine/workflow.ts';

// Runs whole workflows against real temp git repos; git and bash are never mocked.

let tempDirs: string[] = [];

const makeTempDir = async (prefix: string): Promise<string> => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), prefix)));
  tempDirs.push(dir);

  return dir;
};

const git = async (cwd: string, ...args: string[]): Promise<string> =>
  (await execa('git', args, { cwd })).stdout.trim();

/** Initializes a temp repo with one commit that ignores the developer's global git config. */
const initRepo = async (): Promise<string> => {
  const repo = await makeTempDir('heimdall-worktree-test-repo-');

  await git(repo, 'init', '--quiet', '--initial-branch=trunk');
  await git(repo, 'config', 'user.name', 'Heimdall Test');
  await git(repo, 'config', 'user.email', 'heimdall-test@example.com');
  await git(repo, 'config', 'commit.gpgsign', 'false');
  await git(repo, 'config', 'tag.gpgSign', 'false');
  await writeFile(join(repo, 'tracked.txt'), 'original\n');
  await git(repo, 'add', '-A');
  await git(repo, 'commit', '--quiet', '-m', 'init');

  return repo;
};

const commitFile = async (repo: string, filename: string, content: string): Promise<string> => {
  await writeFile(join(repo, filename), content);
  await git(repo, 'add', '-A');
  await git(repo, 'commit', '--quiet', '-m', `add ${filename}`);

  return git(repo, 'rev-parse', 'HEAD');
};

/** Where worktrees of `repo` are placed by default. */
const worktreesDir = (repo: string): string => {
  const hash = createHash('sha256').update(join(repo, '.git')).digest('hex').slice(0, 8);

  return join(process.env['XDG_DATA_HOME']!, 'heimdall', 'worktrees', `${basename(repo)}-${hash}`);
};

const branches = async (repo: string): Promise<string[]> =>
  (await git(repo, 'branch', '--format=%(refname:short)')).split('\n').filter(Boolean);

const registeredWorktrees = async (repo: string): Promise<string[]> =>
  (await git(repo, 'worktree', 'list', '--porcelain'))
    .split('\n')
    .filter((line) => line.startsWith('worktree '))
    .map((line) => line.slice('worktree '.length))
    .filter((path) => path !== repo);

const isLocked = async (repo: string, worktreePath: string): Promise<boolean> => {
  const records = (await git(repo, 'worktree', 'list', '--porcelain')).split('\n\n');
  const record = records.find((r) => r.split('\n').includes(`worktree ${worktreePath}`));

  return record?.split('\n').some((line) => line.startsWith('locked')) ?? false;
};

interface RunOutcome {
  result: WorkflowResult;
  completed: Map<string, NodeResult>;
  failed: Map<string, unknown>;
  started: string[];
  removed: WorktreeRemovedEvent[];
  preserved: WorktreePreservedEvent[];
  cleanupFailed: WorktreeCleanupFailedEvent[];
}

const runWorkflow = async (
  yaml: string,
  cwd: string,
  options: Partial<WorkflowRunOptions> = {}
): Promise<RunOutcome> => {
  const emitter = createEngineEmitter();
  const completed = new Map<string, NodeResult>();
  const failed = new Map<string, unknown>();
  const started: string[] = [];
  const removed: WorktreeRemovedEvent[] = [];
  const preserved: WorktreePreservedEvent[] = [];
  const cleanupFailed: WorktreeCleanupFailedEvent[] = [];

  emitter.on('node_started', (event) => started.push(event.nodeId));
  emitter.on('node_completed', (event) => completed.set(event.nodeId, event.result));
  emitter.on('node_failed', (event) => failed.set(event.nodeId, event.error));
  emitter.on('worktree_removed', (event) => removed.push(event));
  emitter.on('worktree_preserved', (event) => preserved.push(event));
  emitter.on('worktree_cleanup_failed', (event) => cleanupFailed.push(event));

  const workflow = await Workflow.from(yaml);
  const result = await workflow.run({ inputs: {}, cwd, emitter, ...options });

  return { result, completed, failed, started, removed, preserved, cleanupFailed };
};

/** Every engine error code along an error's cause chain, outermost first. */
const errorCodes = (error: unknown): string[] => {
  const codes: string[] = [];

  for (let current = error; current instanceof Error; current = current.cause) {
    if (current instanceof EngineError) {
      codes.push(current.code);
    }
  }

  return codes;
};

/** One label per worktree event fired, so a test also proves no other event fired. */
const worktreeEvents = (outcome: RunOutcome): string[] => [
  ...outcome.removed.map(() => 'removed'),
  ...outcome.preserved.map((event) => `preserved:${event.reason}`),
  ...outcome.cleanupFailed.map(() => 'cleanup_failed'),
];

const outputOf = (outcome: RunOutcome, nodeId: string): unknown =>
  outcome.completed.get(nodeId)?.['output'];

/** An adapter whose every run finishes immediately, recording the prompts it was given. */
const recordingAdapter = (prompts: string[]): PlatformAdapter => ({
  run: (prompt: string): PlatformStream => {
    prompts.push(prompt);

    const stream: PlatformStream = {
      on: (event, handler) => {
        if (event === 'done') {
          setImmediate(() => {
            handler(undefined);
          });
        }

        return stream;
      },
      cancel: () => undefined,
      sessionId: () => Promise.resolve('session-1'),
    };

    return stream;
  },
});

describe('worktree node (integration)', () => {
  beforeEach(async () => {
    tempDirs = [];

    // The developer's git config and a calling git hook's repo-location variables must not reach
    // the temp repos.
    vi.stubEnv('GIT_CONFIG_GLOBAL', '/dev/null');
    vi.stubEnv('GIT_CONFIG_SYSTEM', '/dev/null');
    for (const name of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE']) {
      vi.stubEnv(name, undefined);
    }

    vi.stubEnv('XDG_DATA_HOME', await makeTempDir('heimdall-worktree-test-xdg-'));
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
  });

  describe('isolation', () => {
    it('lands a file the body writes inside the worktree and leaves the main tree untouched', async () => {
      const repo = await initRepo();
      const yaml = `
name: isolation
nodes:
  - id: wt
    worktree:
      branch: feature/isolated
      nodes:
        - id: write
          bash: |
            echo body > made.txt
            echo changed > tracked.txt
`;

      const outcome = await runWorkflow(yaml, repo);

      expect(outcome.result.success).toBe(true);
      const worktreePath = outcome.completed.get('wt')?.['path'] as string;
      expect(await readFile(join(worktreePath, 'made.txt'), 'utf8')).toBe('body\n');
      expect(await readFile(join(repo, 'tracked.txt'), 'utf8')).toBe('original\n');
      expect(await readdir(repo)).not.toContain('made.txt');
      expect(await git(repo, 'status', '--porcelain')).toBe('');
    });

    it("creates the worktree in the repository's directory under the data home, on the named branch at HEAD", async () => {
      const repo = await initRepo();
      const head = await git(repo, 'rev-parse', 'HEAD');
      await mkdir(join(repo, 'nested'));
      const yaml = `
name: placement
nodes:
  - id: wt
    worktree:
      branch: feature/placed
      cleanup: false
      nodes:
        - id: noop
          bash: 'true'
`;

      const outcome = await runWorkflow(yaml, join(repo, 'nested'));

      const worktreePath = outcome.completed.get('wt')?.['path'] as string;
      expect(worktreePath).toMatch(
        new RegExp(
          `^${join(process.env['XDG_DATA_HOME']!, 'heimdall', 'worktrees')}/${basename(repo)}-[0-9a-f]{8}/wt-[0-9a-f]{12}$`
        )
      );
      expect(await git(worktreePath, 'symbolic-ref', '--short', 'HEAD')).toBe('feature/placed');
      expect(await git(repo, 'rev-parse', 'feature/placed')).toBe(head);
    });

    it('creates no worktree and runs no body node when the node is skipped by its if', async () => {
      const repo = await initRepo();
      const yaml = `
name: skipped
nodes:
  - id: wt
    if: 'false'
    worktree:
      branch: feature/never
      nodes:
        - id: body
          bash: 'true'
`;

      const outcome = await runWorkflow(yaml, repo);

      expect(outcome.result.success).toBe(true);
      expect(outcome.started).not.toContain('body');
      expect(await registeredWorktrees(repo)).toEqual([]);
      expect(await branches(repo)).toEqual(['trunk']);
    });
  });

  describe('body working directory', () => {
    it('runs a bash body node with the worktree root as its working directory', async () => {
      const repo = await initRepo();
      const yaml = `
name: bash-cwd
nodes:
  - id: wt
    worktree:
      branch: feature/cwd
      cleanup: false
      nodes:
        - id: where
          bash: printf '%s' "$(pwd -P)" > "$HEIMDALL_OUTPUT"
`;

      const outcome = await runWorkflow(yaml, repo);

      expect(outputOf(outcome, 'where')).toBe(outcome.completed.get('wt')?.['path']);
    });

    it('runs a loop nested in the body inside the same worktree', async () => {
      const repo = await initRepo();
      const yaml = `
name: nested-loop-cwd
nodes:
  - id: wt
    worktree:
      branch: feature/loop
      cleanup: false
      nodes:
        - id: repeat
          loop:
            max_iterations: 2
            nodes:
              - id: where
                bash: printf '%s' "$(pwd -P)" > "$HEIMDALL_OUTPUT"
            outputs:
              cwd: self.nodes.where.output
      outputs:
        loop_cwd: self.nodes.repeat.output.cwd
`;

      const outcome = await runWorkflow(yaml, repo);

      const wt = outcome.completed.get('wt');
      expect((wt?.['output'] as Record<string, unknown>)['loop_cwd']).toBe(wt?.['path']);
    });

    it('roots an agentic body node at the worktree and resolves its prompt_file there', async () => {
      const repo = await initRepo();
      const prompts: string[] = [];
      const sessionRoots: string[] = [];
      const yaml = `
name: agentic-cwd
nodes:
  - id: wt
    worktree:
      branch: feature/agentic
      nodes:
        - id: write_prompt
          bash: echo 'only in the worktree' > prompt.md
        - id: ask
          depends_on: [write_prompt]
          prompt_file: prompt.md
`;

      const outcome = await runWorkflow(yaml, repo, {
        adapterFactory: (_platform, cwd) => {
          sessionRoots.push(cwd);

          return Promise.resolve(recordingAdapter(prompts));
        },
      });

      expect(outcome.result.success).toBe(true);
      expect(sessionRoots).toEqual([outcome.completed.get('wt')?.['path']]);
      expect(prompts).toEqual(['only in the worktree\n']);
    });
  });

  describe('expression surface', () => {
    it("exposes the worktree's path, branch and base commit to its body under scopes.<id>", async () => {
      const repo = await initRepo();
      const head = await git(repo, 'rev-parse', 'HEAD');
      const yaml = `
name: scope-entry
nodes:
  - id: wt
    worktree:
      branch: feature/scoped
      cleanup: false
      nodes:
        - id: read
          bash: printf '%s' "\${{ scopes.wt.path }}|\${{ scopes.wt.branch }}|\${{ scopes.wt.base_commit }}" > "$HEIMDALL_OUTPUT"
`;

      const outcome = await runWorkflow(yaml, repo);

      const worktreePath = outcome.completed.get('wt')?.['path'] as string;
      expect(outputOf(outcome, 'read')).toBe(`${worktreePath}|feature/scoped|${head}`);
    });

    it("lets body nodes read siblings through self.needs and the worktree's own dependencies through scopes.<id>.needs", async () => {
      const repo = await initRepo();
      const yaml = `
name: needs
nodes:
  - id: setup
    bash: printf 'from-setup' > "$HEIMDALL_OUTPUT"
  - id: wt
    depends_on: [setup]
    worktree:
      branch: feature/needs
      nodes:
        - id: first
          bash: printf 'from-first' > "$HEIMDALL_OUTPUT"
        - id: second
          depends_on: [first]
          bash: printf '%s' "\${{ self.needs.first.output }}+\${{ scopes.wt.needs.setup.output }}" > "$HEIMDALL_OUTPUT"
`;

      const outcome = await runWorkflow(yaml, repo);

      expect(outputOf(outcome, 'second')).toBe('from-first+from-setup');
    });

    it('keeps heimdall.run_cwd at the original working directory inside the body', async () => {
      const repo = await initRepo();
      const yaml = `
name: run-cwd
nodes:
  - id: wt
    worktree:
      branch: feature/run-cwd
      nodes:
        - id: read
          bash: printf '%s' "\${{ heimdall.run_cwd }}" > "$HEIMDALL_OUTPUT"
`;

      const outcome = await runWorkflow(yaml, repo);

      expect(outputOf(outcome, 'read')).toBe(repo);
    });
  });

  describe('result', () => {
    it('exposes declared outputs, branch, final HEAD, path and removed to a dependent', async () => {
      const repo = await initRepo();
      const base = await git(repo, 'rev-parse', 'HEAD');
      const yaml = `
name: result
nodes:
  - id: wt
    worktree:
      branch: feature/result
      cleanup: false
      outputs:
        report: self.nodes.commit.output
        base: self.base_commit
      nodes:
        - id: commit
          bash: |
            echo work > work.txt
            git add -A
            git commit --quiet -m work
            printf 'committed' > "$HEIMDALL_OUTPUT"
  - id: after
    depends_on: [wt]
    bash: printf '%s' "\${{ self.needs.wt.output.report }}|\${{ self.needs.wt.branch }}|\${{ self.needs.wt.removed }}" > "$HEIMDALL_OUTPUT"
`;

      const outcome = await runWorkflow(yaml, repo);

      const wt = outcome.completed.get('wt');
      const branchTip = await git(repo, 'rev-parse', 'feature/result');
      expect(wt).toEqual({
        branch: 'feature/result',
        head: branchTip,
        path: wt?.['path'],
        removed: false,
        output: { report: 'committed', base },
      });
      expect(branchTip).not.toBe(base);
      expect(outputOf(outcome, 'after')).toBe('committed|feature/result|false');
    });

    it('fails the node with ENGINE_CEL_ERROR and keeps the worktree locked when an output expression fails', async () => {
      const repo = await initRepo();
      const yaml = `
name: bad-output
nodes:
  - id: wt
    worktree:
      branch: feature/bad-output
      name: bad-output
      outputs:
        missing: self.nodes.never_ran.output
      nodes:
        - id: body
          bash: 'true'
`;

      const outcome = await runWorkflow(yaml, repo);

      expect(outcome.result.success).toBe(false);
      expect(errorCodes(outcome.failed.get('wt'))).toContain('ENGINE_CEL_ERROR');
      expect(await isLocked(repo, join(worktreesDir(repo), 'bad-output'))).toBe(true);
    });

    it('ends the body at a break, evaluating outputs over only the nodes that completed before it', async () => {
      const repo = await initRepo();
      const yaml = `
name: body-break
nodes:
  - id: wt
    worktree:
      branch: feature/break
      outputs:
        ran_first: has(self.nodes.first)
        ran_last: has(self.nodes.last)
      nodes:
        - id: first
          bash: 'true'
        - id: stop
          depends_on: [first]
          break:
        - id: last
          depends_on: [stop]
          bash: 'true'
  - id: after
    depends_on: [wt]
    bash: 'true'
`;

      const outcome = await runWorkflow(yaml, repo);

      expect(outcome.result.success).toBe(true);
      expect(outcome.started).not.toContain('last');
      expect(outcome.completed.get('wt')?.['output']).toEqual({ ran_first: true, ran_last: false });
      expect(outcome.completed.has('after')).toBe(true);
    });
  });

  describe('base ref', () => {
    it('starts the worktree and its branch at the commit an explicit base_ref resolves to', async () => {
      const repo = await initRepo();
      const tagged = await git(repo, 'rev-parse', 'HEAD');
      await git(repo, 'tag', 'v1');
      await commitFile(repo, 'later.txt', 'later');
      const yaml = `
name: explicit-ref
nodes:
  - id: wt
    worktree:
      branch: feature/from-tag
      cleanup: false
      base_ref: v1
      nodes:
        - id: read
          bash: printf '%s' "\${{ scopes.wt.base_commit }}" > "$HEIMDALL_OUTPUT"
`;

      const outcome = await runWorkflow(yaml, repo);

      const worktreePath = outcome.completed.get('wt')?.['path'] as string;
      expect(outputOf(outcome, 'read')).toBe(tagged);
      expect(await git(repo, 'rev-parse', 'feature/from-tag')).toBe(tagged);
      expect(await readdir(worktreePath)).not.toContain('later.txt');
    });

    it('fails the node with ENGINE_WORKTREE_REF_ERROR and creates nothing when the base ref does not resolve', async () => {
      const repo = await initRepo();
      const yaml = `
name: bad-ref
nodes:
  - id: wt
    worktree:
      branch: feature/bad-ref
      base_ref: no-such-ref
      nodes:
        - id: body
          bash: 'true'
`;

      const outcome = await runWorkflow(yaml, repo);

      expect(outcome.result.success).toBe(false);
      expect(errorCodes(outcome.failed.get('wt'))).toContain('ENGINE_WORKTREE_REF_ERROR');
      expect(await registeredWorktrees(repo)).toEqual([]);
      expect(await branches(repo)).toEqual(['trunk']);
    });
  });

  describe('branch', () => {
    it('fails the node with ENGINE_WORKTREE_BRANCH_EXISTS and leaves an existing branch untouched', async () => {
      const repo = await initRepo();
      const first = await git(repo, 'rev-parse', 'HEAD');
      await git(repo, 'branch', 'taken');
      await commitFile(repo, 'later.txt', 'later');
      const yaml = `
name: branch-exists
nodes:
  - id: wt
    worktree:
      branch: taken
      nodes:
        - id: body
          bash: 'true'
`;

      const outcome = await runWorkflow(yaml, repo);

      expect(errorCodes(outcome.failed.get('wt'))).toContain('ENGINE_WORKTREE_BRANCH_EXISTS');
      expect(outcome.started).not.toContain('body');
      expect(await git(repo, 'rev-parse', 'taken')).toBe(first);
      expect(await registeredWorktrees(repo)).toEqual([]);
    });

    it('creates the branch under its interpolated name', async () => {
      const repo = await initRepo();
      const yaml = `
name: interpolated-branch
vars:
  ticket: abc-123
nodes:
  - id: wt
    worktree:
      branch: feature/\${{ vars.ticket }}
      nodes:
        - id: body
          bash: 'true'
`;

      const outcome = await runWorkflow(yaml, repo);

      expect(outcome.completed.get('wt')?.['branch']).toBe('feature/abc-123');
      expect(await branches(repo)).toContain('feature/abc-123');
    });
  });

  describe('placement overrides', () => {
    it('creates the worktree at an explicit name within the base directory', async () => {
      const repo = await initRepo();
      const yaml = `
name: explicit-name
vars:
  ticket: abc
nodes:
  - id: wt
    worktree:
      branch: feature/named
      cleanup: false
      name: build-\${{ vars.ticket }}
      nodes:
        - id: body
          bash: 'true'
`;

      const outcome = await runWorkflow(yaml, repo);

      expect(outcome.completed.get('wt')?.['path']).toBe(join(worktreesDir(repo), 'build-abc'));
    });

    it('fails the node with ENGINE_WORKTREE_CREATE_ERROR when the named path holds a non-empty directory, leaving it and the branch namespace untouched', async () => {
      const repo = await initRepo();
      const occupied = join(worktreesDir(repo), 'occupied');
      await mkdir(occupied, { recursive: true });
      await writeFile(join(occupied, 'keep.txt'), 'keep');
      const yaml = `
name: name-collision
nodes:
  - id: wt
    worktree:
      branch: feature/collides
      name: occupied
      nodes:
        - id: body
          bash: 'true'
`;

      const outcome = await runWorkflow(yaml, repo);

      expect(errorCodes(outcome.failed.get('wt'))).toContain('ENGINE_WORKTREE_CREATE_ERROR');
      expect(await readFile(join(occupied, 'keep.txt'), 'utf8')).toBe('keep');
      expect(await branches(repo)).toEqual(['trunk']);
    });

    it('reuses a pre-existing empty directory at the named path', async () => {
      const repo = await initRepo();
      const empty = join(worktreesDir(repo), 'empty');
      await mkdir(empty, { recursive: true });
      const yaml = `
name: name-reuse
nodes:
  - id: wt
    worktree:
      branch: feature/reuse
      name: empty
      nodes:
        - id: body
          bash: echo here > made.txt
`;

      const outcome = await runWorkflow(yaml, repo);

      expect(outcome.result.success).toBe(true);
      expect(await readFile(join(empty, 'made.txt'), 'utf8')).toBe('here\n');
    });

    it("resolves a relative dir override against the node's working directory", async () => {
      const repo = await initRepo();
      await mkdir(join(repo, 'nested'));
      const yaml = `
name: dir-override
nodes:
  - id: wt
    worktree:
      branch: feature/dir-override
      cleanup: false
      dir: ../elsewhere
      name: leaf
      nodes:
        - id: body
          bash: 'true'
`;

      const outcome = await runWorkflow(yaml, join(repo, 'nested'));

      expect(outcome.completed.get('wt')?.['path']).toBe(join(repo, 'elsewhere', 'leaf'));
    });

    it('creates the worktree under an absolute dir override', async () => {
      const repo = await initRepo();
      const base = await makeTempDir('heimdall-worktree-test-base-');
      const yaml = `
name: absolute-dir
nodes:
  - id: wt
    worktree:
      branch: feature/absolute-dir
      cleanup: false
      dir: ${base}
      name: leaf
      nodes:
        - id: body
          bash: 'true'
`;

      const outcome = await runWorkflow(yaml, repo);

      expect(outcome.completed.get('wt')?.['path']).toBe(join(base, 'leaf'));
    });

    it('gives each iteration of a loop its own generated path', async () => {
      const repo = await initRepo();
      const yaml = `
name: per-iteration-paths
nodes:
  - id: repeat
    loop:
      max_iterations: 2
      nodes:
        - id: wt
          worktree:
            branch: feature/iteration-\${{ scopes.repeat.index }}
            cleanup: false
            nodes:
              - id: body
                bash: 'true'
`;

      const outcome = await runWorkflow(yaml, repo);

      expect(outcome.result.success).toBe(true);
      expect(new Set(await registeredWorktrees(repo)).size).toBe(2);
    });

    it('gives the same node a different generated path on each run', async () => {
      const repo = await initRepo();
      const yaml = (branch: string): string => `
name: per-run-paths
nodes:
  - id: wt
    worktree:
      branch: ${branch}
      cleanup: false
      nodes:
        - id: body
          bash: 'true'
`;

      const first = await runWorkflow(yaml('feature/run-one'), repo);
      const second = await runWorkflow(yaml('feature/run-two'), repo);

      expect(second.completed.get('wt')?.['path']).not.toBe(first.completed.get('wt')?.['path']);
      expect(new Set(await registeredWorktrees(repo)).size).toBe(2);
    });
  });

  describe('outside a git repository', () => {
    it('fails the node with ENGINE_WORKTREE_NOT_A_REPO', async () => {
      const notARepo = await makeTempDir('heimdall-worktree-test-plain-');
      const yaml = `
name: no-repo
nodes:
  - id: wt
    worktree:
      branch: feature/no-repo
      nodes:
        - id: body
          bash: 'true'
`;

      const outcome = await runWorkflow(yaml, notARepo);

      expect(outcome.result.success).toBe(false);
      expect(errorCodes(outcome.failed.get('wt'))).toContain('ENGINE_WORKTREE_NOT_A_REPO');
      expect(outcome.started).not.toContain('body');
    });
  });

  describe('ownership lock', () => {
    it('holds the worktree locked while the body runs and hands it over unlocked on success', async () => {
      const repo = await initRepo();
      const yaml = `
name: unlocked
nodes:
  - id: wt
    worktree:
      branch: feature/unlocked
      nodes:
        - id: count_locks
          bash: git worktree list --porcelain | grep -c '^locked' > "$HEIMDALL_OUTPUT"
`;

      const outcome = await runWorkflow(yaml, repo);

      const worktreePath = outcome.completed.get('wt')?.['path'] as string;
      expect(outputOf(outcome, 'count_locks')).toBe('1');
      expect(await isLocked(repo, worktreePath)).toBe(false);
    });

    it('fails the node and the workflow, keeping the worktree locked, when a body node fails', async () => {
      const repo = await initRepo();
      const yaml = `
name: body-failure
nodes:
  - id: wt
    worktree:
      branch: feature/failed
      name: failed
      nodes:
        - id: boom
          bash: |
            echo partial > partial.txt
            exit 1
  - id: after
    depends_on: [wt]
    bash: 'true'
`;

      const outcome = await runWorkflow(yaml, repo);

      const worktreePath = join(worktreesDir(repo), 'failed');
      expect(outcome.result.success).toBe(false);
      expect(errorCodes(outcome.failed.get('wt'))).toContain('ENGINE_WORKTREE_BODY_FAILED');
      expect(outcome.started).not.toContain('after');
      expect(await readFile(join(worktreePath, 'partial.txt'), 'utf8')).toBe('partial\n');
      expect(await isLocked(repo, worktreePath)).toBe(true);
    });
  });

  describe('exit inside the body', () => {
    it('ends the workflow successfully, without evaluating outputs, and hands the worktree over unlocked when the exit is not a failure', async () => {
      const repo = await initRepo();
      const yaml = `
name: clean-exit
nodes:
  - id: wt
    worktree:
      branch: feature/clean-exit
      name: clean-exit
      outputs:
        never: self.nodes.missing.output
      nodes:
        - id: done
          exit:
            reason: nothing to do
            failure: false
  - id: after
    depends_on: [wt]
    bash: 'true'
`;

      const outcome = await runWorkflow(yaml, repo);

      expect(outcome.result).toEqual({ success: true, exitReason: 'nothing to do' });
      expect(outcome.failed.size).toBe(0);
      expect(outcome.started).not.toContain('after');
      expect(await isLocked(repo, join(worktreesDir(repo), 'clean-exit'))).toBe(false);
    });

    it('ends the workflow as failed and keeps the worktree locked when the exit is a failure', async () => {
      const repo = await initRepo();
      const yaml = `
name: failing-exit
nodes:
  - id: wt
    worktree:
      branch: feature/failing-exit
      name: failing-exit
      nodes:
        - id: give_up
          exit:
            reason: cannot continue
            failure: true
`;

      const outcome = await runWorkflow(yaml, repo);

      expect(outcome.result).toEqual({ success: false, exitReason: 'cannot continue' });
      expect(await isLocked(repo, join(worktreesDir(repo), 'failing-exit'))).toBe(true);
    });
  });

  describe('cleanup', () => {
    const cleanupPath = (repo: string): string => join(worktreesDir(repo), 'cleanup');

    describe('on success', () => {
      it('removes a clean worktree by default, keeps its branch and commits, and reports an empty path', async () => {
        const repo = await initRepo();
        const base = await git(repo, 'rev-parse', 'HEAD');
        const yaml = `
name: cleanup
nodes:
  - id: wt
    worktree:
      branch: feature/cleanup
      name: cleanup
      outputs:
        report: self.nodes.body.output
      nodes:
        - id: body
          bash: |
            echo work > work.txt
            git add -A
            git commit --quiet -m work
            printf 'done' > "$HEIMDALL_OUTPUT"
  - id: after
    depends_on: [wt]
    bash: printf '%s' "\${{ self.needs.wt.removed }}|\${{ self.needs.wt.path }}|\${{ self.needs.wt.output.report }}" > "$HEIMDALL_OUTPUT"
`;

        const outcome = await runWorkflow(yaml, repo);

        const branchTip = await git(repo, 'rev-parse', 'feature/cleanup');
        expect(outcome.completed.get('wt')).toEqual({
          branch: 'feature/cleanup',
          head: branchTip,
          path: '',
          removed: true,
          output: { report: 'done' },
        });
        expect(branchTip).not.toBe(base);
        expect(await git(repo, 'show', 'feature/cleanup:work.txt')).toBe('work');
        expect(await registeredWorktrees(repo)).toEqual([]);
        await expect(readdir(cleanupPath(repo))).rejects.toMatchObject({ code: 'ENOENT' });
        expect(outputOf(outcome, 'after')).toBe('true||done');
        expect(outcome.removed).toMatchObject([
          { nodeId: 'wt', path: cleanupPath(repo), branch: 'feature/cleanup' },
        ]);
        expect(worktreeEvents(outcome)).toEqual(['removed']);
      });

      it('keeps the worktree, unlocked and with its path, when cleanup is false', async () => {
        const repo = await initRepo();
        const yaml = `
name: cleanup
nodes:
  - id: wt
    worktree:
      branch: feature/cleanup
      name: cleanup
      cleanup: false
      nodes:
        - id: body
          bash: echo work > work.txt
`;

        const outcome = await runWorkflow(yaml, repo);

        expect(outcome.result.success).toBe(true);
        expect(outcome.completed.get('wt')).toMatchObject({
          path: cleanupPath(repo),
          removed: false,
        });
        expect(await readFile(join(cleanupPath(repo), 'work.txt'), 'utf8')).toBe('work\n');
        expect(await isLocked(repo, cleanupPath(repo))).toBe(false);
        expect(outcome.preserved).toMatchObject([
          { nodeId: 'wt', path: cleanupPath(repo), branch: 'feature/cleanup' },
        ]);
        expect(worktreeEvents(outcome)).toEqual(['preserved:requested']);
      });

      it.each([
        ['remove', ['removed'], false],
        ['keep', ['preserved:requested'], true],
      ])(
        'decides from a cleanup expression over the body results when the body outputs %s',
        async (verdict, events, kept) => {
          const repo = await initRepo();
          const yaml = `
name: cleanup
nodes:
  - id: wt
    worktree:
      branch: feature/cleanup
      name: cleanup
      cleanup: "self.nodes.body.output == 'remove'"
      nodes:
        - id: body
          bash: printf '${verdict}' > "$HEIMDALL_OUTPUT"
`;

          const outcome = await runWorkflow(yaml, repo);

          expect(outcome.result.success).toBe(true);
          expect(worktreeEvents(outcome)).toEqual(events);
          expect(await registeredWorktrees(repo)).toEqual(kept ? [cleanupPath(repo)] : []);
        }
      );

      it.each([
        ['a modified tracked file', 'echo changed > tracked.txt', 'tracked.txt'],
        ['an untracked file', 'echo new > new.txt', 'new.txt'],
      ])(
        'keeps the worktree unlocked, with reason dirty, when the body leaves %s',
        async (_label, bash, filename) => {
          const repo = await initRepo();
          const yaml = `
name: cleanup
nodes:
  - id: wt
    worktree:
      branch: feature/cleanup
      name: cleanup
      nodes:
        - id: body
          bash: ${bash}
`;

          const outcome = await runWorkflow(yaml, repo);

          expect(outcome.result.success).toBe(true);
          expect(outcome.completed.get('wt')).toMatchObject({
            path: cleanupPath(repo),
            removed: false,
          });
          expect(await readdir(cleanupPath(repo))).toContain(filename);
          expect(await isLocked(repo, cleanupPath(repo))).toBe(false);
          expect(worktreeEvents(outcome)).toEqual(['preserved:dirty']);
        }
      );

      it('treats an ignored file as clean and removes the worktree', async () => {
        const repo = await initRepo();
        await commitFile(repo, '.gitignore', '*.log\n');
        const yaml = `
name: cleanup
nodes:
  - id: wt
    worktree:
      branch: feature/cleanup
      name: cleanup
      nodes:
        - id: body
          bash: echo noise > build.log
`;

        const outcome = await runWorkflow(yaml, repo);

        expect(outcome.completed.get('wt')).toMatchObject({ path: '', removed: true });
        expect(await registeredWorktrees(repo)).toEqual([]);
        expect(worktreeEvents(outcome)).toEqual(['removed']);
      });

      it.each([
        ['true', 'true'],
        ['a CEL expression that is true', '"1 == 1"'],
      ])('removes a dirty worktree when force_cleanup is %s', async (_label, forceCleanup) => {
        const repo = await initRepo();
        const yaml = `
name: cleanup
nodes:
  - id: wt
    worktree:
      branch: feature/cleanup
      name: cleanup
      force_cleanup: ${forceCleanup}
      nodes:
        - id: body
          bash: echo new > new.txt
`;

        const outcome = await runWorkflow(yaml, repo);

        expect(outcome.completed.get('wt')).toMatchObject({ path: '', removed: true });
        expect(await registeredWorktrees(repo)).toEqual([]);
        expect(worktreeEvents(outcome)).toEqual(['removed']);
      });

      it.each([
        ['with force_cleanup false', 'false'],
        ['with an unusable force_cleanup expression', '"self.nodes.missing.output"'],
      ])(
        'keeps a dirty worktree with reason requested, not dirty, when cleanup is false %s',
        async (_label, forceCleanup) => {
          const repo = await initRepo();
          const yaml = `
name: cleanup
nodes:
  - id: wt
    worktree:
      branch: feature/cleanup
      name: cleanup
      cleanup: false
      force_cleanup: ${forceCleanup}
      nodes:
        - id: body
          bash: echo new > new.txt
`;

          const outcome = await runWorkflow(yaml, repo);

          expect(outcome.result.success).toBe(true);
          expect(outcome.completed.get('wt')).toMatchObject({ removed: false });
          expect(await isLocked(repo, cleanupPath(repo))).toBe(false);
          expect(worktreeEvents(outcome)).toEqual(['preserved:requested']);
        }
      );

      it('removes a clean worktree without reading an unusable force_cleanup expression', async () => {
        const repo = await initRepo();
        const yaml = `
name: cleanup
nodes:
  - id: wt
    worktree:
      branch: feature/cleanup
      name: cleanup
      force_cleanup: "self.nodes.missing.output"
      nodes:
        - id: body
          bash: echo ok
`;

        const outcome = await runWorkflow(yaml, repo);

        expect(outcome.result.success).toBe(true);
        expect(outcome.completed.get('wt')).toMatchObject({ path: '', removed: true });
        expect(await registeredWorktrees(repo)).toEqual([]);
        expect(worktreeEvents(outcome)).toEqual(['removed']);
      });

      it('keeps a dirty worktree when a force_cleanup expression is false', async () => {
        const repo = await initRepo();
        const yaml = `
name: cleanup
nodes:
  - id: wt
    worktree:
      branch: feature/cleanup
      name: cleanup
      force_cleanup: "1 == 2"
      nodes:
        - id: body
          bash: echo new > new.txt
`;

        const outcome = await runWorkflow(yaml, repo);

        expect(outcome.completed.get('wt')).toMatchObject({ removed: false });
        expect(worktreeEvents(outcome)).toEqual(['preserved:dirty']);
      });

      it('removes the worktree when the body ends with a break', async () => {
        const repo = await initRepo();
        const yaml = `
name: cleanup
nodes:
  - id: wt
    worktree:
      branch: feature/cleanup
      name: cleanup
      nodes:
        - id: stop
          break:
`;

        const outcome = await runWorkflow(yaml, repo);

        expect(outcome.result.success).toBe(true);
        expect(outcome.completed.get('wt')).toMatchObject({ path: '', removed: true });
        expect(worktreeEvents(outcome)).toEqual(['removed']);
      });

      it('removes the worktree and ends the workflow successfully when the body exits without failure', async () => {
        const repo = await initRepo();
        const yaml = `
name: cleanup
nodes:
  - id: wt
    worktree:
      branch: feature/cleanup
      name: cleanup
      nodes:
        - id: done
          exit:
            reason: nothing to do
            failure: false
`;

        const outcome = await runWorkflow(yaml, repo);

        expect(outcome.result).toEqual({ success: true, exitReason: 'nothing to do' });
        expect(await registeredWorktrees(repo)).toEqual([]);
        expect(worktreeEvents(outcome)).toEqual(['removed']);
      });

      it('keeps a non-failing exit worktree unlocked when cleanup is false', async () => {
        const repo = await initRepo();
        const yaml = `
name: cleanup
nodes:
  - id: wt
    worktree:
      branch: feature/cleanup
      name: cleanup
      cleanup: false
      nodes:
        - id: done
          exit:
            reason: nothing to do
            failure: false
`;

        const outcome = await runWorkflow(yaml, repo);

        expect(outcome.result).toEqual({ success: true, exitReason: 'nothing to do' });
        expect(await isLocked(repo, cleanupPath(repo))).toBe(false);
        expect(worktreeEvents(outcome)).toEqual(['preserved:requested']);
      });

      it('counts a worktree directory the body deleted as clean, deregisters it, and reports the branch tip as head', async () => {
        const repo = await initRepo();
        const yaml = `
name: cleanup
nodes:
  - id: wt
    worktree:
      branch: feature/cleanup
      name: cleanup
      nodes:
        - id: body
          bash: |
            echo work > work.txt
            git add -A
            git commit --quiet -m work
            root="$(pwd -P)"
            cd /
            rm -rf "$root"
`;

        const outcome = await runWorkflow(yaml, repo);

        expect(outcome.result.success).toBe(true);
        expect(outcome.completed.get('wt')).toEqual({
          branch: 'feature/cleanup',
          head: await git(repo, 'rev-parse', 'feature/cleanup'),
          path: '',
          removed: true,
          output: {},
        });
        expect(await registeredWorktrees(repo)).toEqual([]);
        expect(worktreeEvents(outcome)).toEqual(['removed']);
      });

      it.each([
        ['cleanup', '"self.nodes.missing.output"', 'echo ok'],
        ['cleanup', `"'yes'"`, 'echo ok'],
        ['force_cleanup', '"self.nodes.missing.output"', 'echo new > new.txt'],
        ['force_cleanup', `"'yes'"`, 'echo new > new.txt'],
      ])(
        'fails the node with ENGINE_CEL_ERROR and keeps the worktree locked when a %s expression is unusable',
        async (field, expression, bash) => {
          const repo = await initRepo();
          const yaml = `
name: cleanup
nodes:
  - id: wt
    worktree:
      branch: feature/cleanup
      name: cleanup
      ${field}: ${expression}
      nodes:
        - id: body
          bash: ${bash}
`;

          const outcome = await runWorkflow(yaml, repo);

          expect(outcome.result.success).toBe(false);
          expect(errorCodes(outcome.failed.get('wt'))).toContain('ENGINE_CEL_ERROR');
          expect(await isLocked(repo, cleanupPath(repo))).toBe(true);
          expect(worktreeEvents(outcome)).toEqual(['preserved:failure']);
        }
      );

      it('keeps the worktree locked and emits preserved with reason failure when an outputs expression fails', async () => {
        const repo = await initRepo();
        const yaml = `
name: cleanup
nodes:
  - id: wt
    worktree:
      branch: feature/cleanup
      name: cleanup
      outputs:
        missing: self.nodes.never_ran.output
      nodes:
        - id: body
          bash: 'true'
`;

        const outcome = await runWorkflow(yaml, repo);

        expect(errorCodes(outcome.failed.get('wt'))).toContain('ENGINE_CEL_ERROR');
        expect(await isLocked(repo, cleanupPath(repo))).toBe(true);
        expect(worktreeEvents(outcome)).toEqual(['preserved:failure']);
      });
    });

    describe('on failure', () => {
      it('keeps the worktree locked with reason failure by default when a body node fails', async () => {
        const repo = await initRepo();
        const yaml = `
name: cleanup
nodes:
  - id: wt
    worktree:
      branch: feature/cleanup
      name: cleanup
      nodes:
        - id: body
          bash: |
            echo partial > partial.txt
            exit 1
`;

        const outcome = await runWorkflow(yaml, repo);

        expect(outcome.result.success).toBe(false);
        expect(errorCodes(outcome.failed.get('wt'))).toContain('ENGINE_WORKTREE_BODY_FAILED');
        expect(await registeredWorktrees(repo)).toEqual([cleanupPath(repo)]);
        expect(await isLocked(repo, cleanupPath(repo))).toBe(true);
        expect(worktreeEvents(outcome)).toEqual(['preserved:failure']);
      });

      it('keeps the worktree locked with reason failure by default when the body exits with failure', async () => {
        const repo = await initRepo();
        const yaml = `
name: cleanup
nodes:
  - id: wt
    worktree:
      branch: feature/cleanup
      name: cleanup
      nodes:
        - id: give_up
          exit:
            reason: cannot continue
            failure: true
`;

        const outcome = await runWorkflow(yaml, repo);

        expect(outcome.result).toEqual({ success: false, exitReason: 'cannot continue' });
        expect(await registeredWorktrees(repo)).toEqual([cleanupPath(repo)]);
        expect(await isLocked(repo, cleanupPath(repo))).toBe(true);
        expect(worktreeEvents(outcome)).toEqual(['preserved:failure']);
      });

      it('keeps the worktree on failure even when cleanup is true', async () => {
        const repo = await initRepo();
        const yaml = `
name: cleanup
nodes:
  - id: wt
    worktree:
      branch: feature/cleanup
      name: cleanup
      cleanup: true
      nodes:
        - id: body
          bash: exit 1
`;

        const outcome = await runWorkflow(yaml, repo);

        expect(outcome.result.success).toBe(false);
        expect(await isLocked(repo, cleanupPath(repo))).toBe(true);
        expect(worktreeEvents(outcome)).toEqual(['preserved:failure']);
      });

      it('removes a clean worktree after a body failure when cleanup_on_failure is true, leaving the failure and the branch', async () => {
        const repo = await initRepo();
        const yaml = `
name: cleanup
nodes:
  - id: wt
    worktree:
      branch: feature/cleanup
      name: cleanup
      cleanup_on_failure: true
      nodes:
        - id: body
          bash: exit 1
`;

        const outcome = await runWorkflow(yaml, repo);

        expect(outcome.result.success).toBe(false);
        expect(errorCodes(outcome.failed.get('wt'))).toContain('ENGINE_WORKTREE_BODY_FAILED');
        expect(await registeredWorktrees(repo)).toEqual([]);
        expect(await branches(repo)).toContain('feature/cleanup');
        expect(worktreeEvents(outcome)).toEqual(['removed']);
      });

      it('removes the worktree on failure when cleanup_on_failure is true even if cleanup is false', async () => {
        const repo = await initRepo();
        const yaml = `
name: cleanup
nodes:
  - id: wt
    worktree:
      branch: feature/cleanup
      name: cleanup
      cleanup: false
      cleanup_on_failure: true
      nodes:
        - id: body
          bash: exit 1
`;

        const outcome = await runWorkflow(yaml, repo);

        expect(outcome.result.success).toBe(false);
        expect(await registeredWorktrees(repo)).toEqual([]);
        expect(worktreeEvents(outcome)).toEqual(['removed']);
      });

      it.each([
        ['1 == 1', ['removed']],
        ['1 == 2', ['preserved:failure']],
      ])('decides from the cleanup_on_failure expression %s', async (expression, events) => {
        const repo = await initRepo();
        const yaml = `
name: cleanup
nodes:
  - id: wt
    worktree:
      branch: feature/cleanup
      name: cleanup
      cleanup_on_failure: "${expression}"
      nodes:
        - id: body
          bash: exit 1
`;

        const outcome = await runWorkflow(yaml, repo);

        expect(outcome.result.success).toBe(false);
        expect(worktreeEvents(outcome)).toEqual(events);
      });

      it('keeps a dirty worktree locked with reason dirty when cleanup_on_failure is true without force_cleanup', async () => {
        const repo = await initRepo();
        const yaml = `
name: cleanup
nodes:
  - id: wt
    worktree:
      branch: feature/cleanup
      name: cleanup
      cleanup_on_failure: true
      nodes:
        - id: body
          bash: |
            echo partial > partial.txt
            exit 1
`;

        const outcome = await runWorkflow(yaml, repo);

        expect(outcome.result.success).toBe(false);
        expect(await readFile(join(cleanupPath(repo), 'partial.txt'), 'utf8')).toBe('partial\n');
        expect(await isLocked(repo, cleanupPath(repo))).toBe(true);
        expect(worktreeEvents(outcome)).toEqual(['preserved:dirty']);
      });

      it('removes a dirty worktree after failure when cleanup_on_failure and force_cleanup are both true', async () => {
        const repo = await initRepo();
        const yaml = `
name: cleanup
nodes:
  - id: wt
    worktree:
      branch: feature/cleanup
      name: cleanup
      cleanup_on_failure: true
      force_cleanup: true
      nodes:
        - id: body
          bash: |
            echo partial > partial.txt
            exit 1
`;

        const outcome = await runWorkflow(yaml, repo);

        expect(outcome.result.success).toBe(false);
        expect(await registeredWorktrees(repo)).toEqual([]);
        expect(worktreeEvents(outcome)).toEqual(['removed']);
      });

      it('removes the worktree when a cleanup_on_failure expression reads a worktree attribute', async () => {
        const repo = await initRepo();
        const yaml = `
name: cleanup
nodes:
  - id: wt
    worktree:
      branch: feature/cleanup
      name: cleanup
      cleanup_on_failure: "self.branch == 'feature/cleanup'"
      nodes:
        - id: body
          bash: exit 1
`;

        const outcome = await runWorkflow(yaml, repo);

        expect(outcome.result.success).toBe(false);
        expect(await registeredWorktrees(repo)).toEqual([]);
        expect(worktreeEvents(outcome)).toEqual(['removed']);
      });

      it.each([
        ['a node that never ran', 'self.nodes.missing.output'],
        ['a body node that ran', 'self.nodes.body.output == ""'],
      ])(
        'reports cleanup_failed and keeps the worktree locked, with the node failure unchanged, when a cleanup_on_failure expression reads %s',
        async (_label, expression) => {
          const repo = await initRepo();
          const yaml = `
name: cleanup
nodes:
  - id: wt
    worktree:
      branch: feature/cleanup
      name: cleanup
      cleanup_on_failure: '${expression}'
      nodes:
        - id: body
          bash: exit 1
`;

          const outcome = await runWorkflow(yaml, repo);

          expect(outcome.result.success).toBe(false);
          expect(errorCodes(outcome.failed.get('wt'))).toEqual([
            'ENGINE_NODE_FAILED',
            'ENGINE_WORKTREE_BODY_FAILED',
          ]);
          expect(await isLocked(repo, cleanupPath(repo))).toBe(true);
          expect(worktreeEvents(outcome)).toEqual(['cleanup_failed']);
        }
      );

      it('reports cleanup_failed when a force_cleanup expression is unusable on the failure path', async () => {
        const repo = await initRepo();
        const yaml = `
name: cleanup
nodes:
  - id: wt
    worktree:
      branch: feature/cleanup
      name: cleanup
      cleanup_on_failure: true
      force_cleanup: "self.nodes.missing.output"
      nodes:
        - id: body
          bash: |
            echo partial > partial.txt
            exit 1
`;

        const outcome = await runWorkflow(yaml, repo);

        expect(errorCodes(outcome.failed.get('wt'))).toEqual([
          'ENGINE_NODE_FAILED',
          'ENGINE_WORKTREE_BODY_FAILED',
        ]);
        expect(await isLocked(repo, cleanupPath(repo))).toBe(true);
        expect(worktreeEvents(outcome)).toEqual(['cleanup_failed']);
      });
    });

    describe('on cancellation', () => {
      const waitForFile = async (path: string): Promise<void> => {
        await vi.waitFor(async () => {
          await readFile(path);
        });
      };

      it('keeps the worktree locked with reason aborted when the run signal fires during the body', async () => {
        const repo = await initRepo();
        const marker = join(await makeTempDir('heimdall-worktree-test-marker-'), 'started');
        const controller = new AbortController();
        const yaml = `
name: cleanup
nodes:
  - id: wt
    worktree:
      branch: feature/cleanup
      name: cleanup
      cleanup: true
      cleanup_on_failure: true
      force_cleanup: true
      nodes:
        - id: body
          bash: |
            touch '${marker}'
            sleep 30
`;

        const running = runWorkflow(yaml, repo, { signal: controller.signal });
        await waitForFile(marker);
        controller.abort();
        const outcome = await running;

        expect(outcome.result.success).toBe(false);
        expect(await registeredWorktrees(repo)).toEqual([cleanupPath(repo)]);
        expect(await isLocked(repo, cleanupPath(repo))).toBe(true);
        expect(worktreeEvents(outcome)).toEqual(['preserved:aborted']);
      });

      it('keeps the worktree locked with reason aborted when the node times out during the body', async () => {
        const repo = await initRepo();
        const yaml = `
name: cleanup
nodes:
  - id: wt
    timeout: 1000
    worktree:
      branch: feature/cleanup
      name: cleanup
      nodes:
        - id: body
          bash: sleep 30.123
`;

        const outcome = await runWorkflow(yaml, repo);
        await vi.waitFor(() => {
          expect(worktreeEvents(outcome)).toHaveLength(1);
        });

        expect(outcome.result.success).toBe(false);
        expect(worktreeEvents(outcome)).toEqual(['preserved:aborted']);
        expect(await isLocked(repo, cleanupPath(repo))).toBe(true);
      });
    });
  });
});
