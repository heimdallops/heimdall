import {
  access,
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';

import { execa } from 'execa';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { EngineError } from '../../../src/core/engine/errors.ts';
import {
  branchExists,
  createWorktree,
  deleteBranch,
  isGitRepository,
  isWorktreeDirty,
  removeWorktree,
  repoCommonDir,
  repoToplevel,
  resolveRef,
  unlockWorktree,
  worktreeHead,
} from '../../../src/core/engine/git.ts';

// Runs against real temp git repos; git and execa are never mocked.

let tempDirs: string[] = [];

beforeEach(() => {
  tempDirs = [];

  // The developer's git config (hooks path, signing) and a calling git hook's repo-location
  // variables must not reach the temp repos.
  vi.stubEnv('GIT_CONFIG_GLOBAL', '/dev/null');
  vi.stubEnv('GIT_CONFIG_SYSTEM', '/dev/null');
  for (const name of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE']) {
    vi.stubEnv(name, undefined);
  }
});

afterEach(async () => {
  vi.unstubAllEnvs();
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

const makeTempDir = async (prefix: string): Promise<string> => {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(dir);

  return dir;
};

const runGitCommand = async (cwd: string, args: readonly string[]): Promise<string> => {
  const result = await execa('git', args, { cwd });

  return result.stdout;
};

/** Initializes a temp repo that ignores the developer's global git identity and signing config. */
const initRepo = async (): Promise<string> => {
  const dir = await makeTempDir('heimdall-git-test-repo-');

  await runGitCommand(dir, ['init', '--quiet', '--initial-branch=trunk']);
  await runGitCommand(dir, ['config', 'user.name', 'Heimdall Test']);
  await runGitCommand(dir, ['config', 'user.email', 'heimdall-test@example.com']);
  await runGitCommand(dir, ['config', 'commit.gpgsign', 'false']);
  await runGitCommand(dir, ['config', 'tag.gpgSign', 'false']);

  return dir;
};

/** Writes `filename` with `content` and commits it, returning the new commit SHA. */
const writeAndCommit = async (
  repo: string,
  filename: string,
  content: string,
  message: string
): Promise<string> => {
  await writeFile(join(repo, filename), content, 'utf8');
  await runGitCommand(repo, ['add', '-A']);
  await runGitCommand(repo, ['commit', '--quiet', '-m', message]);

  return (await runGitCommand(repo, ['rev-parse', 'HEAD'])).trim();
};

const pathExists = (path: string): Promise<boolean> =>
  access(path).then(
    () => true,
    () => false
  );

/** Installs a hook that always fails. `post-checkout` runs after git has created the branch and worktree. */
const installFailingHook = async (repo: string, hookName: string): Promise<void> => {
  await writeFile(join(repo, '.git', 'hooks', hookName), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
};

const worktreeListPaths = async (repo: string): Promise<string[]> => {
  const output = await runGitCommand(repo, ['worktree', 'list', '--porcelain']);

  return output
    .split('\n')
    .filter((line) => line.startsWith('worktree '))
    .map((line) => line.slice('worktree '.length));
};

/** `worktreeListPaths` for paths containing a newline, which plain `--porcelain` cannot represent. */
const worktreeListPathsZ = async (repo: string): Promise<string[]> => {
  const output = await runGitCommand(repo, ['worktree', 'list', '--porcelain', '-z']);

  return output
    .split('\0')
    .filter((field) => field.startsWith('worktree '))
    .map((field) => field.slice('worktree '.length));
};

/** Git registers a worktree under its realpath, which differs from the given path where the temp dir is a symlink (macOS). */
const canonicalWorktreePath = async (parent: string, leaf: string): Promise<string> =>
  join(await realpath(parent), leaf);

/** Resolves once `path` exists; rejects if it never appears. */
const waitForFile = (path: string): Promise<void> =>
  vi.waitFor(() => access(path), { timeout: 3000, interval: 10 });

/**
 * Puts a `git` shim on `PATH` that fails only `git worktree <verb>`. Call `restore` before any
 * further real git call.
 */
const installGitWorktreeFailureShim = async (
  verb: 'list' | 'remove' | 'unlock'
): Promise<{ restore: () => void }> => {
  const realGit = (await execa('which', ['git'])).stdout.trim();
  const shimDir = await makeTempDir('heimdall-git-test-shim-');
  await writeFile(
    join(shimDir, 'git'),
    `#!/bin/sh\nif [ "$1" = "worktree" ] && [ "$2" = "${verb}" ]; then\n  exit 1\nfi\nexec "${realGit}" "$@"\n`,
    { mode: 0o755 }
  );
  const originalPath = process.env['PATH'];
  vi.stubEnv('PATH', `${shimDir}${delimiter}${originalPath}`);

  return {
    restore: (): void => {
      vi.stubEnv('PATH', originalPath);
    },
  };
};

const catchRejection = async (promise: Promise<unknown>): Promise<unknown> => {
  try {
    await promise;
  } catch (err) {
    return err;
  }

  throw new Error('Expected promise to reject but it resolved');
};

describe('isGitRepository', () => {
  it('returns true for a path inside an initialized repository', async () => {
    const repo = await initRepo();

    await expect(isGitRepository(repo)).resolves.toBe(true);
  });

  it('returns false for a path outside any git repository', async () => {
    const plainDir = await makeTempDir('heimdall-git-test-plain-');

    await expect(isGitRepository(plainDir)).resolves.toBe(false);
  });
});

describe('repoToplevel', () => {
  it('resolves to the repository root from a nested subdirectory', async () => {
    const repo = await initRepo();
    await writeAndCommit(repo, 'file.txt', 'hello', 'init');
    const nested = join(repo, 'nested', 'dir');
    await mkdir(nested, { recursive: true });
    const expectedRoot = await realpath(repo);

    await expect(repoToplevel(nested)).resolves.toBe(expectedRoot);
  });

  it('rejects with ENGINE_GIT_NOT_A_REPOSITORY for a path outside any repository', async () => {
    const plainDir = await makeTempDir('heimdall-git-test-plain-');

    const err = await catchRejection(repoToplevel(plainDir));

    expect(err).toMatchObject({ name: 'EngineError', code: 'ENGINE_GIT_NOT_A_REPOSITORY' });
    expect((err as Error).message).toContain(plainDir);
  });
});

describe('repoCommonDir', () => {
  it("resolves to the main repository's git directory from inside one of its worktrees", async () => {
    const repo = await initRepo();
    await writeAndCommit(repo, 'file.txt', 'hello', 'init');
    const parent = await makeTempDir('heimdall-git-test-wt-');
    const worktreePath = join(parent, 'wt');
    await createWorktree({ cwd: repo, path: worktreePath, base: 'trunk', branch: 'feature-a' });

    expect(await repoCommonDir(worktreePath)).toBe(join(await realpath(repo), '.git'));
  });

  it('rejects with ENGINE_GIT_NOT_A_REPOSITORY for a path outside any repository', async () => {
    const dir = await makeTempDir('heimdall-git-test-plain-');

    await expect(repoCommonDir(dir)).rejects.toMatchObject({
      code: 'ENGINE_GIT_NOT_A_REPOSITORY',
    });
  });
});

describe('resolveRef', () => {
  it('resolves a branch name to its commit SHA', async () => {
    const repo = await initRepo();
    const sha = await writeAndCommit(repo, 'file.txt', 'hello', 'init');

    await expect(resolveRef(repo, 'trunk')).resolves.toBe(sha);
  });

  it('resolves an annotated tag to the commit it points at, not the tag object', async () => {
    const repo = await initRepo();
    const sha = await writeAndCommit(repo, 'file.txt', 'hello', 'init');
    await runGitCommand(repo, ['tag', '-a', 'v1.0.0', '-m', 'release']);
    // Without peeling, rev-parse on an annotated tag returns the tag object's SHA, not the
    // commit's.
    const tagObjectSha = (await runGitCommand(repo, ['rev-parse', 'v1.0.0'])).trim();

    expect(tagObjectSha).not.toBe(sha);

    await expect(resolveRef(repo, 'v1.0.0')).resolves.toBe(sha);
  });

  it('resolves a remote-tracking ref to the fetched commit SHA without network access', async () => {
    const origin = await initRepo();
    const originSha = await writeAndCommit(origin, 'file.txt', 'hello', 'init');
    const clone = await initRepo();
    // Fetch over a plain file path — exercises remote-tracking resolution with no network I/O.
    await runGitCommand(clone, ['remote', 'add', 'origin', origin]);
    await runGitCommand(clone, ['fetch', '--quiet', 'origin']);

    await expect(resolveRef(clone, 'origin/trunk')).resolves.toBe(originSha);
  });

  it('resolves a full commit SHA to itself', async () => {
    const repo = await initRepo();
    const sha = await writeAndCommit(repo, 'file.txt', 'hello', 'init');

    await expect(resolveRef(repo, sha)).resolves.toBe(sha);
  });

  it('rejects with ENGINE_GIT_REF_UNRESOLVED for a ref that does not resolve locally', async () => {
    const repo = await initRepo();
    await writeAndCommit(repo, 'file.txt', 'hello', 'init');

    const err = await catchRejection(resolveRef(repo, 'no-such-ref'));

    expect(err).toMatchObject({ name: 'EngineError', code: 'ENGINE_GIT_REF_UNRESOLVED' });
    expect((err as Error).message).toContain('no-such-ref');
  });
});

describe('branchExists', () => {
  it('returns true for an existing local branch', async () => {
    const repo = await initRepo();
    await writeAndCommit(repo, 'file.txt', 'hello', 'init');
    await runGitCommand(repo, ['branch', 'feature-x']);

    await expect(branchExists(repo, 'feature-x')).resolves.toBe(true);
  });

  it('returns false for a branch that was never created', async () => {
    const repo = await initRepo();
    await writeAndCommit(repo, 'file.txt', 'hello', 'init');

    await expect(branchExists(repo, 'never-created')).resolves.toBe(false);
  });
});

describe('createWorktree', () => {
  it('returns a different token for each worktree it creates', async () => {
    const repo = await initRepo();
    await writeAndCommit(repo, 'file.txt', 'hello', 'init');
    const parent = await makeTempDir('heimdall-git-test-wt-');

    const first = await createWorktree({ cwd: repo, path: join(parent, 'a'), base: 'trunk' });
    const second = await createWorktree({ cwd: repo, path: join(parent, 'b'), base: 'trunk' });

    expect(first).not.toBe(second);
  });

  describe('branch-backed', () => {
    it('checks out the base commit on a new branch at the target path', async () => {
      const repo = await initRepo();
      const baseSha = await writeAndCommit(repo, 'file.txt', 'hello', 'init');
      const parent = await makeTempDir('heimdall-git-test-wt-');
      const worktreePath = join(parent, 'wt');

      await createWorktree({ cwd: repo, path: worktreePath, base: 'trunk', branch: 'feature-a' });

      expect(await pathExists(join(worktreePath, 'file.txt'))).toBe(true);
      expect(await branchExists(repo, 'feature-a')).toBe(true);
      expect(await resolveRef(worktreePath, 'HEAD')).toBe(baseSha);
      const symbolicRef = await execa('git', ['symbolic-ref', '--quiet', 'HEAD'], {
        cwd: worktreePath,
        reject: false,
      });

      expect(symbolicRef.stdout.trim()).toBe('refs/heads/feature-a');
    });

    it('leaves the new worktree locked under the token it returns', async () => {
      const repo = await initRepo();
      await writeAndCommit(repo, 'file.txt', 'hello', 'init');
      const parent = await makeTempDir('heimdall-git-test-wt-');
      const worktreePath = join(parent, 'wt');

      const token = await createWorktree({
        cwd: repo,
        path: worktreePath,
        base: 'trunk',
        branch: 'feature-b',
      });

      const list = await runGitCommand(repo, ['worktree', 'list', '--porcelain']);

      expect(list.split('\n')).toContain(`locked ${token}`);
    });

    it('rejects with ENGINE_GIT_BRANCH_EXISTS and leaves the existing branch and target path untouched', async () => {
      const repo = await initRepo();
      await writeAndCommit(repo, 'file.txt', 'hello', 'init');
      await runGitCommand(repo, ['branch', 'preexisting']);
      const branchShaBefore = (await runGitCommand(repo, ['rev-parse', 'preexisting'])).trim();
      const parent = await makeTempDir('heimdall-git-test-wt-');
      const worktreePath = join(parent, 'wt');
      const canonicalPath = await canonicalWorktreePath(parent, 'wt');

      await expect(
        createWorktree({ cwd: repo, path: worktreePath, base: 'trunk', branch: 'preexisting' })
      ).rejects.toMatchObject({ code: 'ENGINE_GIT_BRANCH_EXISTS' });

      expect(await pathExists(worktreePath)).toBe(false);
      expect((await runGitCommand(repo, ['rev-parse', 'preexisting'])).trim()).toBe(
        branchShaBefore
      );
      expect(await worktreeListPaths(repo)).not.toContain(canonicalPath);
    });

    it('rejects with ENGINE_GIT_BRANCH_CREATE_FAILED and creates neither a branch nor a worktree when the base ref does not resolve', async () => {
      const repo = await initRepo();
      await writeAndCommit(repo, 'file.txt', 'hello', 'init');
      const parent = await makeTempDir('heimdall-git-test-wt-');
      const worktreePath = join(parent, 'wt');

      await expect(
        createWorktree({
          cwd: repo,
          path: worktreePath,
          base: 'no-such-base-ref',
          branch: 'new-branch',
        })
      ).rejects.toMatchObject({ code: 'ENGINE_GIT_BRANCH_CREATE_FAILED' });

      expect(await branchExists(repo, 'new-branch')).toBe(false);
      expect(await pathExists(worktreePath)).toBe(false);
    });
  });

  describe('detached', () => {
    it('checks out the base commit with a detached HEAD and creates no branch', async () => {
      const repo = await initRepo();
      const baseSha = await writeAndCommit(repo, 'file.txt', 'hello', 'init');
      const parent = await makeTempDir('heimdall-git-test-wt-');
      const worktreePath = join(parent, 'wt');

      await createWorktree({ cwd: repo, path: worktreePath, base: 'trunk' });

      expect(await pathExists(join(worktreePath, 'file.txt'))).toBe(true);
      expect(await resolveRef(worktreePath, 'HEAD')).toBe(baseSha);
      const symbolicRef = await execa('git', ['symbolic-ref', '--quiet', 'HEAD'], {
        cwd: worktreePath,
        reject: false,
      });

      // A detached HEAD has no symbolic ref to resolve.
      expect(symbolicRef.exitCode).not.toBe(0);
      const branchesAfter = (
        await runGitCommand(repo, ['branch', '--format=%(refname:short)'])
      ).trim();

      expect(branchesAfter).toBe('trunk');
    });
  });

  describe('compensation on partial failure', () => {
    it('deletes the branch git created before failing on a pre-existing non-empty target, leaving the directory untouched', async () => {
      const repo = await initRepo();
      await writeAndCommit(repo, 'file.txt', 'hello', 'init');
      const parent = await makeTempDir('heimdall-git-test-wt-');
      const worktreePath = join(parent, 'occupied');
      const canonicalPath = await canonicalWorktreePath(parent, 'occupied');
      await mkdir(worktreePath);
      await writeFile(join(worktreePath, 'occupant.txt'), 'do not touch');

      await expect(
        createWorktree({ cwd: repo, path: worktreePath, base: 'trunk', branch: 'partial-branch' })
      ).rejects.toMatchObject({ code: 'ENGINE_GIT_WORKTREE_ADD_FAILED' });

      // git creates the branch before discovering the target is unusable.
      expect(await branchExists(repo, 'partial-branch')).toBe(false);
      expect(await readFile(join(worktreePath, 'occupant.txt'), 'utf8')).toBe('do not touch');
      expect(await worktreeListPaths(repo)).not.toContain(canonicalPath);
    });

    it('removes both the created branch and worktree directory when checkout fails after full creation, leaving other branches untouched', async () => {
      const repo = await initRepo();
      await writeAndCommit(repo, 'file.txt', 'hello', 'init');
      await runGitCommand(repo, ['branch', 'decoy']);
      const decoyShaBefore = (await runGitCommand(repo, ['rev-parse', 'decoy'])).trim();
      await installFailingHook(repo, 'post-checkout');
      const parent = await makeTempDir('heimdall-git-test-wt-');
      const worktreePath = join(parent, 'wt');
      const canonicalPath = await canonicalWorktreePath(parent, 'wt');

      await expect(
        createWorktree({ cwd: repo, path: worktreePath, base: 'trunk', branch: 'doomed' })
      ).rejects.toMatchObject({ code: 'ENGINE_GIT_WORKTREE_ADD_FAILED' });

      expect(await pathExists(worktreePath)).toBe(false);
      expect(await branchExists(repo, 'doomed')).toBe(false);
      expect((await runGitCommand(repo, ['rev-parse', 'decoy'])).trim()).toBe(decoyShaBefore);
      expect(await worktreeListPaths(repo)).not.toContain(canonicalPath);
    });

    it('removes a detached worktree whose checkout hook fails after full creation, since the lock token proves this call created it', async () => {
      const repo = await initRepo();
      await writeAndCommit(repo, 'file.txt', 'hello', 'init');
      await installFailingHook(repo, 'post-checkout');
      const parent = await makeTempDir('heimdall-git-test-wt-');
      const worktreePath = join(parent, 'wt');
      const canonicalPath = await canonicalWorktreePath(parent, 'wt');

      await expect(
        createWorktree({ cwd: repo, path: worktreePath, base: 'trunk' })
      ).rejects.toMatchObject({ code: 'ENGINE_GIT_WORKTREE_ADD_FAILED' });

      expect(await pathExists(worktreePath)).toBe(false);
      expect(await worktreeListPaths(repo)).not.toContain(canonicalPath);
    });

    it('removes a worktree registered into a pre-existing empty directory when checkout fails', async () => {
      const repo = await initRepo();
      await writeAndCommit(repo, 'file.txt', 'hello', 'init');
      await installFailingHook(repo, 'post-checkout');
      const parent = await makeTempDir('heimdall-git-test-wt-');
      const worktreePath = join(parent, 'wt');
      const canonicalPath = await canonicalWorktreePath(parent, 'wt');
      await mkdir(worktreePath); // pre-existing but empty — git adopts it, then registers it in place

      await expect(
        createWorktree({ cwd: repo, path: worktreePath, base: 'trunk', branch: 'doomed' })
      ).rejects.toMatchObject({ code: 'ENGINE_GIT_WORKTREE_ADD_FAILED' });

      // The hook runs after `add` has registered the worktree in the pre-existing directory.
      expect(await pathExists(worktreePath)).toBe(false);
      expect(await branchExists(repo, 'doomed')).toBe(false);
      expect(await worktreeListPaths(repo)).not.toContain(canonicalPath);
    });

    it('does not remove an unrelated, already-registered worktree at the same target path when a second creation targeting it fails', async () => {
      const repo = await initRepo();
      await writeAndCommit(repo, 'file.txt', 'hello', 'init');
      const parent = await makeTempDir('heimdall-git-test-wt-');
      const worktreePath = join(parent, 'wt');
      const canonicalPath = await canonicalWorktreePath(parent, 'wt');

      // Worktree A: a fully successful, unrelated creation already registered at `worktreePath`.
      await createWorktree({ cwd: repo, path: worktreePath, base: 'trunk', branch: 'owner' });
      await writeFile(join(worktreePath, 'owned.txt'), 'do not touch');

      // A second call at the same path: its branch step succeeds but `add` refuses.
      await expect(
        createWorktree({ cwd: repo, path: worktreePath, base: 'trunk', branch: 'intruder' })
      ).rejects.toMatchObject({ code: 'ENGINE_GIT_WORKTREE_ADD_FAILED' });

      // The intruding call's own branch is cleaned up...
      expect(await branchExists(repo, 'intruder')).toBe(false);
      // ...but worktree A — its branch, registration, directory, and uncommitted file — survive.
      expect(await branchExists(repo, 'owner')).toBe(true);
      expect(await worktreeListPaths(repo)).toContain(canonicalPath);
      expect(await readFile(join(worktreePath, 'owned.txt'), 'utf8')).toBe('do not touch');
    });

    it('removes only the registration whose lock token matches this call, leaving a worktree locked under a different token untouched', async () => {
      const repo = await initRepo();
      await writeAndCommit(repo, 'file.txt', 'hello', 'init');
      const parent = await makeTempDir('heimdall-git-test-wt-');
      // A leftover registration from another in-flight creation, locked under a different token.
      const decoyPath = join(parent, 'decoy');
      const canonicalDecoyPath = await canonicalWorktreePath(parent, 'decoy');
      await createWorktree({ cwd: repo, path: decoyPath, base: 'trunk' });
      await writeFile(join(decoyPath, 'decoy.txt'), 'do not touch');

      await installFailingHook(repo, 'post-checkout');
      const worktreePath = join(parent, 'wt');

      await expect(
        createWorktree({ cwd: repo, path: worktreePath, base: 'trunk', branch: 'doomed' })
      ).rejects.toMatchObject({ code: 'ENGINE_GIT_WORKTREE_ADD_FAILED' });

      // This call's own artifacts are cleaned up...
      expect(await pathExists(worktreePath)).toBe(false);
      expect(await branchExists(repo, 'doomed')).toBe(false);
      // ...but the decoy, locked under a token this call never issued, is left alone.
      expect(await worktreeListPaths(repo)).toContain(canonicalDecoyPath);
      expect(await readFile(join(decoyPath, 'decoy.txt'), 'utf8')).toBe('do not touch');
    });

    it('finds and removes its own worktree through the ownership lookup when its path itself contains a newline shaped like a forged registration record', async () => {
      const repo = await initRepo();
      await writeAndCommit(repo, 'file.txt', 'hello', 'init');
      await installFailingHook(repo, 'post-checkout');
      const parent = await makeTempDir('heimdall-git-test-wt-');
      // The path contains a newline followed by text shaped like another worktree's lock record.
      const forgedLeaf = 'forged\nlocked heimdall-forged-reason';
      const forgedPath = join(parent, forgedLeaf);
      const canonicalForgedPath = await canonicalWorktreePath(parent, forgedLeaf);

      await expect(
        createWorktree({ cwd: repo, path: forgedPath, base: 'trunk', branch: 'forged-branch' })
      ).rejects.toMatchObject({ code: 'ENGINE_GIT_WORKTREE_ADD_FAILED' });

      expect(await pathExists(forgedPath)).toBe(false);
      expect(await branchExists(repo, 'forged-branch')).toBe(false);
      expect(await worktreeListPathsZ(repo)).not.toContain(canonicalForgedPath);
    });
  });

  describe("a second creation reusing an existing worktree's branch and path", () => {
    it('rejects with ENGINE_GIT_BRANCH_EXISTS, leaving the first worktree, its branch, and its files untouched', async () => {
      const repo = await initRepo();
      await writeAndCommit(repo, 'file.txt', 'hello', 'init');
      const parent = await makeTempDir('heimdall-git-test-wt-');
      const worktreePath = join(parent, 'wt');
      const canonicalPath = await canonicalWorktreePath(parent, 'wt');

      await createWorktree({ cwd: repo, path: worktreePath, base: 'trunk', branch: 'race' });
      await writeFile(join(worktreePath, 'owned.txt'), 'do not touch');

      await expect(
        createWorktree({ cwd: repo, path: worktreePath, base: 'trunk', branch: 'race' })
      ).rejects.toMatchObject({ code: 'ENGINE_GIT_BRANCH_EXISTS' });

      expect(await branchExists(repo, 'race')).toBe(true);
      expect(await worktreeListPaths(repo)).toContain(canonicalPath);
      expect(await readFile(join(worktreePath, 'owned.txt'), 'utf8')).toBe('do not touch');
    });
  });

  describe('when compensation itself cannot fully clean up', () => {
    it('rejects with ENGINE_GIT_WORKTREE_COMPENSATION_FAILED naming the leftover branch, with the original failure as cause, when a stale ref lock blocks branch deletion', async () => {
      const repo = await initRepo();
      await writeAndCommit(repo, 'file.txt', 'hello', 'init');
      // A stale lock file on the branch's ref, as an interrupted git operation leaves, blocks its deletion.
      await writeFile(
        join(repo, '.git', 'hooks', 'post-checkout'),
        '#!/bin/sh\ntouch "$(git rev-parse --git-common-dir)/refs/heads/doomed.lock"\nexit 1\n',
        { mode: 0o755 }
      );
      const parent = await makeTempDir('heimdall-git-test-wt-');
      const worktreePath = join(parent, 'wt');
      const canonicalPath = await canonicalWorktreePath(parent, 'wt');

      const err = await catchRejection(
        createWorktree({ cwd: repo, path: worktreePath, base: 'trunk', branch: 'doomed' })
      );

      expect(err).toMatchObject({
        name: 'EngineError',
        code: 'ENGINE_GIT_WORKTREE_COMPENSATION_FAILED',
        effectiveCode: 'ENGINE_GIT_WORKTREE_ADD_FAILED',
        cause: { name: 'EngineError', code: 'ENGINE_GIT_WORKTREE_ADD_FAILED' },
      });
      expect((err as EngineError).message).toContain(`branch 'doomed'`);
      expect((err as EngineError).message).not.toContain(`worktree '`);

      expect(await pathExists(worktreePath)).toBe(false);
      expect(await worktreeListPaths(repo)).not.toContain(canonicalPath);
      expect(await branchExists(repo, 'doomed')).toBe(true);
    });

    it('rejects with ENGINE_GIT_WORKTREE_COMPENSATION_FAILED, with the creation failure as cause, when the worktree listing compensation depends on to find what to remove itself fails', async () => {
      const repo = await initRepo();
      await writeAndCommit(repo, 'file.txt', 'hello', 'init');
      await installFailingHook(repo, 'post-checkout');
      const parent = await makeTempDir('heimdall-git-test-wt-');
      const worktreePath = join(parent, 'wt');

      const shim = await installGitWorktreeFailureShim('list');
      const err = await catchRejection(
        createWorktree({ cwd: repo, path: worktreePath, base: 'trunk', branch: 'doomed' })
      );

      shim.restore();

      expect(err).toMatchObject({
        name: 'EngineError',
        code: 'ENGINE_GIT_WORKTREE_COMPENSATION_FAILED',
        cause: { name: 'EngineError', code: 'ENGINE_GIT_WORKTREE_ADD_FAILED' },
      });
      expect((err as EngineError).message).toContain('could not list worktrees');
      // git will not delete a branch checked out in a worktree, so this refusal proves the deletion ran.
      expect(await branchExists(repo, 'doomed')).toBe(true);
      expect(await pathExists(worktreePath)).toBe(true);
      expect((err as EngineError).message).toContain(`branch 'doomed' remains`);
    });
  });
});

describe('worktreeHead', () => {
  it('follows the commits made in the worktree, on whatever it has checked out', async () => {
    const repo = await initRepo();
    await writeAndCommit(repo, 'file.txt', 'hello', 'init');
    const parent = await makeTempDir('heimdall-git-test-wt-');
    const worktreePath = join(parent, 'wt');
    const token = await createWorktree({
      cwd: repo,
      path: worktreePath,
      base: 'trunk',
      branch: 'feature-a',
    });
    await runGitCommand(worktreePath, ['checkout', '--quiet', '--detach']);
    const committed = await writeAndCommit(worktreePath, 'new.txt', 'new', 'in worktree');

    await expect(worktreeHead(repo, worktreePath, token)).resolves.toBe(committed);
  });

  it('reports each worktree its own HEAD when several are locked', async () => {
    const repo = await initRepo();
    await writeAndCommit(repo, 'file.txt', 'hello', 'init');
    const parent = await makeTempDir('heimdall-git-test-wt-');
    const firstPath = join(parent, 'first');
    const secondPath = join(parent, 'second');
    const firstToken = await createWorktree({
      cwd: repo,
      path: firstPath,
      base: 'trunk',
      branch: 'feature-a',
    });
    const secondToken = await createWorktree({
      cwd: repo,
      path: secondPath,
      base: 'trunk',
      branch: 'feature-b',
    });
    const firstHead = await writeAndCommit(firstPath, 'a.txt', 'a', 'in first');
    const secondHead = await writeAndCommit(secondPath, 'b.txt', 'b', 'in second');

    await expect(worktreeHead(repo, firstPath, firstToken)).resolves.toBe(firstHead);
    await expect(worktreeHead(repo, secondPath, secondToken)).resolves.toBe(secondHead);
  });

  it("still reports the HEAD after the worktree's directory has been deleted", async () => {
    const repo = await initRepo();
    await writeAndCommit(repo, 'file.txt', 'hello', 'init');
    const parent = await makeTempDir('heimdall-git-test-wt-');
    const worktreePath = join(parent, 'wt');
    const token = await createWorktree({
      cwd: repo,
      path: worktreePath,
      base: 'trunk',
      branch: 'feature-a',
    });
    const committed = await writeAndCommit(worktreePath, 'new.txt', 'new', 'in worktree');
    await rm(worktreePath, { recursive: true, force: true });

    await expect(worktreeHead(repo, worktreePath, token)).resolves.toBe(committed);
  });

  it('rejects with ENGINE_GIT_WORKTREE_NOT_OWNED for a token that locks no worktree', async () => {
    const repo = await initRepo();
    await writeAndCommit(repo, 'file.txt', 'hello', 'init');

    await expect(worktreeHead(repo, repo, 'heimdall-unknown')).rejects.toMatchObject({
      code: 'ENGINE_GIT_WORKTREE_NOT_OWNED',
    });
  });
});

describe('isWorktreeDirty', () => {
  it('returns false for a worktree whose directory has been deleted', async () => {
    const repo = await initRepo();
    await writeAndCommit(repo, 'file.txt', 'hello', 'init');
    const parent = await makeTempDir('heimdall-git-test-wt-');
    const worktreePath = join(parent, 'wt');
    await createWorktree({ cwd: repo, path: worktreePath, base: 'trunk', branch: 'feature-a' });
    await rm(worktreePath, { recursive: true, force: true });

    await expect(isWorktreeDirty(worktreePath)).resolves.toBe(false);
  });

  it('returns true when a new file is staged but not committed', async () => {
    const repo = await initRepo();
    await writeAndCommit(repo, 'file.txt', 'hello', 'init');
    await writeFile(join(repo, 'staged.txt'), 'staged');
    await runGitCommand(repo, ['add', 'staged.txt']);

    await expect(isWorktreeDirty(repo)).resolves.toBe(true);
  });

  it('returns false for a freshly committed clean working tree', async () => {
    const repo = await initRepo();
    await writeAndCommit(repo, 'file.txt', 'hello', 'init');

    await expect(isWorktreeDirty(repo)).resolves.toBe(false);
  });

  it('returns true when there is an untracked file', async () => {
    const repo = await initRepo();
    await writeAndCommit(repo, 'file.txt', 'hello', 'init');
    await writeFile(join(repo, 'untracked.txt'), 'new');

    await expect(isWorktreeDirty(repo)).resolves.toBe(true);
  });

  it('returns true when a tracked file has uncommitted modifications', async () => {
    const repo = await initRepo();
    await writeAndCommit(repo, 'file.txt', 'hello', 'init');
    await writeFile(join(repo, 'file.txt'), 'modified');

    await expect(isWorktreeDirty(repo)).resolves.toBe(true);
  });

  it('returns false when the only changes are files covered by .gitignore', async () => {
    const repo = await initRepo();
    await writeAndCommit(repo, '.gitignore', '*.ignored\n', 'init');
    await writeFile(join(repo, 'scratch.ignored'), 'disposable');

    await expect(isWorktreeDirty(repo)).resolves.toBe(false);
  });

  it('rejects with ENGINE_GIT_STATUS_FAILED for a path that is not a git working tree', async () => {
    const plainDir = await makeTempDir('heimdall-git-test-plain-');

    const err = await catchRejection(isWorktreeDirty(plainDir));

    expect(err).toMatchObject({ name: 'EngineError', code: 'ENGINE_GIT_STATUS_FAILED' });
    expect((err as Error).message).toContain(plainDir);
  });
});

describe('removeWorktree', () => {
  it('rejects with ENGINE_GIT_WORKTREE_REMOVE_FAILED and leaves the worktree in place when git cannot remove it', async () => {
    const repo = await initRepo();
    await writeAndCommit(repo, 'file.txt', 'hello', 'init');
    const parent = await makeTempDir('heimdall-git-test-wt-');
    const worktreePath = join(parent, 'wt');
    const token = await createWorktree({ cwd: repo, path: worktreePath, base: 'trunk' });
    const shim = await installGitWorktreeFailureShim('remove');

    const rejection = await catchRejection(removeWorktree(repo, worktreePath, token));
    shim.restore();

    expect((rejection as EngineError).code).toBe('ENGINE_GIT_WORKTREE_REMOVE_FAILED');
    expect(await pathExists(worktreePath)).toBe(true);
  });

  it('removes the worktree directory and its registration', async () => {
    const repo = await initRepo();
    await writeAndCommit(repo, 'file.txt', 'hello', 'init');
    const parent = await makeTempDir('heimdall-git-test-wt-');
    const worktreePath = join(parent, 'wt');
    const canonicalPath = await canonicalWorktreePath(parent, 'wt');
    const token = await createWorktree({ cwd: repo, path: worktreePath, base: 'trunk' });

    await removeWorktree(repo, worktreePath, token);

    expect(await pathExists(worktreePath)).toBe(false);
    expect(await worktreeListPaths(repo)).not.toContain(canonicalPath);
  });

  it('removes a worktree holding uncommitted changes', async () => {
    const repo = await initRepo();
    await writeAndCommit(repo, 'file.txt', 'hello', 'init');
    const parent = await makeTempDir('heimdall-git-test-wt-');
    const worktreePath = join(parent, 'wt');
    const token = await createWorktree({ cwd: repo, path: worktreePath, base: 'trunk' });
    await writeFile(join(worktreePath, 'scratch.txt'), 'uncommitted');

    await removeWorktree(repo, worktreePath, token);

    expect(await pathExists(worktreePath)).toBe(false);
  });

  it('clears the stale registration of a worktree whose directory was deleted', async () => {
    const repo = await initRepo();
    await writeAndCommit(repo, 'file.txt', 'hello', 'init');
    const parent = await makeTempDir('heimdall-git-test-wt-');
    const worktreePath = join(parent, 'wt');
    const canonicalPath = await canonicalWorktreePath(parent, 'wt');
    const token = await createWorktree({ cwd: repo, path: worktreePath, base: 'trunk' });
    await rm(worktreePath, { recursive: true, force: true });

    await expect(removeWorktree(repo, worktreePath, token)).resolves.toBeUndefined();
    expect(await worktreeListPaths(repo)).not.toContain(canonicalPath);
  });

  it('treats a worktree already removed out-of-band, registration and directory both, as removed', async () => {
    const repo = await initRepo();
    await writeAndCommit(repo, 'file.txt', 'hello', 'init');
    const parent = await makeTempDir('heimdall-git-test-wt-');
    const worktreePath = join(parent, 'wt');
    const token = await createWorktree({ cwd: repo, path: worktreePath, base: 'trunk' });
    await runGitCommand(repo, ['worktree', 'remove', '--force', '--force', '--', worktreePath]);

    await expect(removeWorktree(repo, worktreePath, token)).resolves.toBeUndefined();
  });

  it('leaves an unrelated worktree registered when removing one whose directory is also missing', async () => {
    const repo = await initRepo();
    await writeAndCommit(repo, 'file.txt', 'hello', 'init');
    const parent = await makeTempDir('heimdall-git-test-wt-');
    const oursPath = join(parent, 'ours');
    const canonicalOursPath = await canonicalWorktreePath(parent, 'ours');
    const bystanderPath = join(parent, 'bystander');
    const canonicalBystanderPath = await canonicalWorktreePath(parent, 'bystander');
    const token = await createWorktree({ cwd: repo, path: oursPath, base: 'trunk' });
    await createWorktree({ cwd: repo, path: bystanderPath, base: 'trunk' });
    // Both directories are gone, so a repo-wide `git worktree prune` would take the bystander too.
    await rm(oursPath, { recursive: true, force: true });
    await rm(bystanderPath, { recursive: true, force: true });

    await expect(removeWorktree(repo, oursPath, token)).resolves.toBeUndefined();

    expect(await worktreeListPaths(repo)).not.toContain(canonicalOursPath);
    expect(await worktreeListPaths(repo)).toContain(canonicalBystanderPath);
  });

  it('rejects with ENGINE_GIT_WORKTREE_NOT_OWNED and leaves a different worktree that now occupies the path untouched', async () => {
    const repo = await initRepo();
    await writeAndCommit(repo, 'file.txt', 'hello', 'init');
    const parent = await makeTempDir('heimdall-git-test-wt-');
    const worktreePath = join(parent, 'wt');
    const canonicalPath = await canonicalWorktreePath(parent, 'wt');
    const staleToken = await createWorktree({ cwd: repo, path: worktreePath, base: 'trunk' });
    // The original is removed out-of-band and someone else provisions the same path.
    await runGitCommand(repo, ['worktree', 'remove', '--force', '--force', '--', worktreePath]);
    await createWorktree({ cwd: repo, path: worktreePath, base: 'trunk' });
    await writeFile(join(worktreePath, 'theirs.txt'), 'do not touch');

    await expect(removeWorktree(repo, worktreePath, staleToken)).rejects.toMatchObject({
      code: 'ENGINE_GIT_WORKTREE_NOT_OWNED',
    });

    expect(await worktreeListPaths(repo)).toContain(canonicalPath);
    expect(await readFile(join(worktreePath, 'theirs.txt'), 'utf8')).toBe('do not touch');
  });

  it('rejects with ENGINE_GIT_WORKTREE_NOT_OWNED and leaves a worktree whose lock was released untouched', async () => {
    const repo = await initRepo();
    await writeAndCommit(repo, 'file.txt', 'hello', 'init');
    const parent = await makeTempDir('heimdall-git-test-wt-');
    const worktreePath = join(parent, 'wt');
    const canonicalPath = await canonicalWorktreePath(parent, 'wt');
    const token = await createWorktree({ cwd: repo, path: worktreePath, base: 'trunk' });
    await unlockWorktree(repo, worktreePath, token);

    await expect(removeWorktree(repo, worktreePath, token)).rejects.toMatchObject({
      code: 'ENGINE_GIT_WORKTREE_NOT_OWNED',
    });

    expect(await worktreeListPaths(repo)).toContain(canonicalPath);
  });

  it('rejects with ENGINE_GIT_WORKTREE_NOT_OWNED and leaves a plain directory at the path untouched', async () => {
    const repo = await initRepo();
    await writeAndCommit(repo, 'file.txt', 'hello', 'init');
    const plainDir = await makeTempDir('heimdall-git-test-plain-');
    await writeFile(join(plainDir, 'f.txt'), 'x');

    await expect(removeWorktree(repo, plainDir, 'heimdall-never-issued')).rejects.toMatchObject({
      code: 'ENGINE_GIT_WORKTREE_NOT_OWNED',
    });

    expect(await readFile(join(plainDir, 'f.txt'), 'utf8')).toBe('x');
  });

  it('rejects with ENGINE_GIT_WORKTREE_NOT_OWNED and removes neither worktree when the token belongs to a worktree at a different path', async () => {
    const repo = await initRepo();
    await writeAndCommit(repo, 'file.txt', 'hello', 'init');
    const parent = await makeTempDir('heimdall-git-test-wt-');
    const tokenOwnerPath = join(parent, 'token-owner');
    const namedPath = join(parent, 'named');
    const token = await createWorktree({ cwd: repo, path: tokenOwnerPath, base: 'trunk' });
    await createWorktree({ cwd: repo, path: namedPath, base: 'trunk' });

    await expect(removeWorktree(repo, namedPath, token)).rejects.toMatchObject({
      code: 'ENGINE_GIT_WORKTREE_NOT_OWNED',
    });

    expect(await pathExists(tokenOwnerPath)).toBe(true);
    expect(await pathExists(namedPath)).toBe(true);
  });

  it('removes the worktree when it is named through a symlinked path', async () => {
    const repo = await initRepo();
    await writeAndCommit(repo, 'file.txt', 'hello', 'init');
    const parent = await makeTempDir('heimdall-git-test-wt-');
    const linkedParent = join(await makeTempDir('heimdall-git-test-link-'), 'link');
    await symlink(parent, linkedParent);
    const token = await createWorktree({ cwd: repo, path: join(parent, 'wt'), base: 'trunk' });

    await removeWorktree(repo, join(linkedParent, 'wt'), token);

    expect(await pathExists(join(parent, 'wt'))).toBe(false);
  });

  it('rejects with ENGINE_GIT_WORKTREE_LIST_FAILED and removes nothing when the ownership lookup fails', async () => {
    const repo = await initRepo();
    await writeAndCommit(repo, 'file.txt', 'hello', 'init');
    const parent = await makeTempDir('heimdall-git-test-wt-');
    const worktreePath = join(parent, 'wt');
    const token = await createWorktree({ cwd: repo, path: worktreePath, base: 'trunk' });
    const shim = await installGitWorktreeFailureShim('list');

    const rejection = await catchRejection(removeWorktree(repo, worktreePath, token));
    shim.restore();

    expect((rejection as EngineError).code).toBe('ENGINE_GIT_WORKTREE_LIST_FAILED');
    expect(await pathExists(worktreePath)).toBe(true);
  });
});

describe('unlockWorktree', () => {
  it('rejects with ENGINE_GIT_WORKTREE_LIST_FAILED and leaves the worktree locked when the ownership lookup fails', async () => {
    const repo = await initRepo();
    await writeAndCommit(repo, 'file.txt', 'hello', 'init');
    const parent = await makeTempDir('heimdall-git-test-wt-');
    const worktreePath = join(parent, 'wt');
    const token = await createWorktree({ cwd: repo, path: worktreePath, base: 'trunk' });
    const shim = await installGitWorktreeFailureShim('list');

    const rejection = await catchRejection(unlockWorktree(repo, worktreePath, token));
    shim.restore();

    expect((rejection as EngineError).code).toBe('ENGINE_GIT_WORKTREE_LIST_FAILED');
    const list = await runGitCommand(repo, ['worktree', 'list', '--porcelain']);
    expect(list.split('\n')).toContain(`locked ${token}`);
  });

  it('rejects with ENGINE_GIT_WORKTREE_UNLOCK_FAILED when git cannot release the lock', async () => {
    const repo = await initRepo();
    await writeAndCommit(repo, 'file.txt', 'hello', 'init');
    const parent = await makeTempDir('heimdall-git-test-wt-');
    const worktreePath = join(parent, 'wt');
    const token = await createWorktree({ cwd: repo, path: worktreePath, base: 'trunk' });
    const shim = await installGitWorktreeFailureShim('unlock');

    const rejection = await catchRejection(unlockWorktree(repo, worktreePath, token));
    shim.restore();

    expect((rejection as EngineError).code).toBe('ENGINE_GIT_WORKTREE_UNLOCK_FAILED');
  });

  it('releases the lock so plain git can remove the worktree', async () => {
    const repo = await initRepo();
    await writeAndCommit(repo, 'file.txt', 'hello', 'init');
    const parent = await makeTempDir('heimdall-git-test-wt-');
    const worktreePath = join(parent, 'wt');
    const token = await createWorktree({ cwd: repo, path: worktreePath, base: 'trunk' });

    await unlockWorktree(repo, worktreePath, token);

    // Without the lock a plain, unforced removal succeeds; git refuses it on a locked worktree.
    await runGitCommand(repo, ['worktree', 'remove', '--', worktreePath]);
    expect(await pathExists(worktreePath)).toBe(false);
  });

  it('rejects with ENGINE_GIT_WORKTREE_NOT_OWNED and unlocks nothing when the token belongs to a worktree at a different path', async () => {
    const repo = await initRepo();
    await writeAndCommit(repo, 'file.txt', 'hello', 'init');
    const parent = await makeTempDir('heimdall-git-test-wt-');
    const tokenOwnerPath = join(parent, 'token-owner');
    const namedPath = join(parent, 'named');
    const token = await createWorktree({ cwd: repo, path: tokenOwnerPath, base: 'trunk' });
    const namedToken = await createWorktree({ cwd: repo, path: namedPath, base: 'trunk' });

    await expect(unlockWorktree(repo, namedPath, token)).rejects.toMatchObject({
      code: 'ENGINE_GIT_WORKTREE_NOT_OWNED',
    });

    const list = (await runGitCommand(repo, ['worktree', 'list', '--porcelain'])).split('\n');
    expect(list).toContain(`locked ${token}`);
    expect(list).toContain(`locked ${namedToken}`);
  });

  it('rejects with ENGINE_GIT_WORKTREE_NOT_OWNED and leaves a worktree locked under another token locked', async () => {
    const repo = await initRepo();
    await writeAndCommit(repo, 'file.txt', 'hello', 'init');
    const parent = await makeTempDir('heimdall-git-test-wt-');
    const worktreePath = join(parent, 'wt');
    const token = await createWorktree({ cwd: repo, path: worktreePath, base: 'trunk' });

    await expect(unlockWorktree(repo, worktreePath, 'heimdall-never-issued')).rejects.toMatchObject(
      { code: 'ENGINE_GIT_WORKTREE_NOT_OWNED' }
    );

    const list = await runGitCommand(repo, ['worktree', 'list', '--porcelain']);
    expect(list.split('\n')).toContain(`locked ${token}`);
  });
});

describe('deleteBranch', () => {
  it('deletes an existing local branch', async () => {
    const repo = await initRepo();
    await writeAndCommit(repo, 'file.txt', 'hello', 'init');
    await runGitCommand(repo, ['branch', 'to-delete']);

    await deleteBranch(repo, 'to-delete');

    expect(await branchExists(repo, 'to-delete')).toBe(false);
  });

  it('treats an already-deleted branch as deleted', async () => {
    const repo = await initRepo();
    await writeAndCommit(repo, 'file.txt', 'hello', 'init');
    await runGitCommand(repo, ['branch', 'twice-deleted']);
    await deleteBranch(repo, 'twice-deleted');

    await expect(deleteBranch(repo, 'twice-deleted')).resolves.toBeUndefined();
  });

  it('rejects with ENGINE_GIT_BRANCH_DELETE_FAILED when deletion fails and the branch still exists', async () => {
    const repo = await initRepo();
    await writeAndCommit(repo, 'file.txt', 'hello', 'init');
    // git refuses to delete a branch that is checked out in a worktree.
    await runGitCommand(repo, ['checkout', '-q', '-b', 'checked-out']);

    await expect(deleteBranch(repo, 'checked-out')).rejects.toMatchObject({
      code: 'ENGINE_GIT_BRANCH_DELETE_FAILED',
    });
    expect(await branchExists(repo, 'checked-out')).toBe(true);
  });
});

describe('cancellation', () => {
  it('rejects with ENGINE_GIT_CANCELLED, and still cleans up what it created, when the kill lands after checkout has fully finished', async () => {
    const repo = await initRepo();
    await writeAndCommit(repo, 'file.txt', 'hello', 'init');
    const parent = await makeTempDir('heimdall-git-test-wt-');
    const worktreePath = join(parent, 'wt');
    const canonicalPath = await canonicalWorktreePath(parent, 'wt');
    // `post-checkout` runs after checkout completes, so the marker proves the worktree is fully created.
    const marker = join(repo, '.git', 'post-checkout-started');
    await writeFile(
      join(repo, '.git', 'hooks', 'post-checkout'),
      `#!/bin/sh\ntouch '${marker}'\nsleep 1\nexit 0\n`,
      { mode: 0o755 }
    );
    const controller = new AbortController();

    const pending = createWorktree({
      cwd: repo,
      path: worktreePath,
      base: 'trunk',
      signal: controller.signal,
    });
    await waitForFile(marker);
    controller.abort();
    const err = await catchRejection(pending);

    expect(err).toMatchObject({ name: 'EngineError', code: 'ENGINE_GIT_CANCELLED' });
    expect(await pathExists(worktreePath)).toBe(false);
    expect(await worktreeListPaths(repo)).not.toContain(canonicalPath);
  });

  it('createWorktree leaves no orphaned branch or worktree registration behind when the signal is already aborted', async () => {
    const repo = await initRepo();
    await writeAndCommit(repo, 'file.txt', 'hello', 'init');
    const parent = await makeTempDir('heimdall-git-test-wt-');
    const worktreePath = join(parent, 'wt');
    const canonicalPath = await canonicalWorktreePath(parent, 'wt');

    // Only `worktree add` takes the signal, so an already-aborted one cancels deterministically.
    const err = await catchRejection(
      createWorktree({
        cwd: repo,
        path: worktreePath,
        base: 'trunk',
        branch: 'cancelled-branch',
        signal: AbortSignal.abort(),
      })
    );

    expect(err).toMatchObject({ name: 'EngineError', code: 'ENGINE_GIT_CANCELLED' });
    expect(await branchExists(repo, 'cancelled-branch')).toBe(false);
    // The kill can land before or after the registration is written; no registration remains either way.
    expect(await worktreeListPaths(repo)).not.toContain(canonicalPath);
  });
});

describe('when git is not installed', () => {
  it('rejects with ENGINE_GIT_EXEC_FAILED', async () => {
    const repo = await initRepo();
    vi.stubEnv('PATH', await makeTempDir('heimdall-git-test-empty-path-'));

    await expect(isGitRepository(repo)).rejects.toMatchObject({ code: 'ENGINE_GIT_EXEC_FAILED' });
  });
});
