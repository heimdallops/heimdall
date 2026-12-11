import { randomUUID } from 'node:crypto';
import { access, realpath } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';

import { execa } from 'execa';

import { EngineError } from './errors.ts';

// Requires git >= 2.36 for `worktree list --porcelain -z`.

export interface GitOptions {
  /** Terminates the git subprocess when aborted. */
  readonly signal?: AbortSignal | undefined;
}

export interface CreateWorktreeOptions extends GitOptions {
  /** A path inside the repository the new worktree registers against. */
  readonly cwd: string;
  /** Target directory of the new worktree. */
  readonly path: string;
  /** Commit-ish the worktree — and its branch, when branch-backed — is created from. */
  readonly base: string;
  /** Branch to create at `base`; omitting it provisions a detached worktree. */
  readonly branch?: string | undefined;
}

interface GitResult {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
}

const runGit = async (
  cwd: string,
  args: readonly string[],
  signal?: AbortSignal
): Promise<GitResult> => {
  const result = await execa('git', args, {
    cwd,
    reject: false,
    ...(signal !== undefined ? { cancelSignal: signal } : {}),
  });

  // An exiting subprocess can beat execa's abort listener, so an exit code outranks isCanceled.
  if (result.exitCode !== undefined) {
    return { exitCode: result.exitCode, stdout: result.stdout, stderr: result.stderr };
  }

  if (result.isCanceled) {
    throw new EngineError(`git ${args.join(' ')} was cancelled`, 'ENGINE_GIT_CANCELLED');
  }

  throw new EngineError(`Failed to run git: ${result.shortMessage}`, 'ENGINE_GIT_EXEC_FAILED');
};

const failureDetail = (result: GitResult): string =>
  result.stderr.trim() === '' ? `git exited with code ${result.exitCode}` : result.stderr.trim();

const pathExists = (path: string): Promise<boolean> =>
  access(path).then(
    () => true,
    () => false
  );

/** True when `cwd` is inside a git working tree. */
export const isGitRepository = async (cwd: string, options: GitOptions = {}): Promise<boolean> => {
  const result = await runGit(cwd, ['rev-parse', '--show-toplevel'], options.signal);

  return result.exitCode === 0;
};

/**
 * Absolute path of the git directory shared by every worktree of the repository containing `cwd`.
 *
 * @throws EngineError `ENGINE_GIT_NOT_A_REPOSITORY` when `cwd` is not inside a repository.
 */
export const repoCommonDir = async (cwd: string, options: GitOptions = {}): Promise<string> => {
  const result = await runGit(
    cwd,
    ['rev-parse', '--path-format=absolute', '--git-common-dir'],
    options.signal
  );

  if (result.exitCode !== 0) {
    throw new EngineError(
      `Not a git repository: '${cwd}': ${failureDetail(result)}`,
      'ENGINE_GIT_NOT_A_REPOSITORY'
    );
  }

  return result.stdout.trim();
};

/**
 * Root of the working tree containing `cwd`.
 *
 * @throws EngineError `ENGINE_GIT_NOT_A_REPOSITORY` when `cwd` is not inside a repository.
 */
export const repoToplevel = async (cwd: string, options: GitOptions = {}): Promise<string> => {
  const result = await runGit(cwd, ['rev-parse', '--show-toplevel'], options.signal);

  if (result.exitCode !== 0) {
    throw new EngineError(
      `Not a git repository: '${cwd}': ${failureDetail(result)}`,
      'ENGINE_GIT_NOT_A_REPOSITORY'
    );
  }

  return result.stdout.trim();
};

/**
 * Resolves a commit-ish to its commit SHA using only the local repository.
 *
 * @throws EngineError `ENGINE_GIT_REF_UNRESOLVED` when the ref does not resolve locally.
 */
export const resolveRef = async (
  cwd: string,
  ref: string,
  options: GitOptions = {}
): Promise<string> => {
  const result = await runGit(
    cwd,
    ['rev-parse', '--verify', '--quiet', '--end-of-options', `${ref}^{commit}`],
    options.signal
  );

  if (result.exitCode !== 0) {
    throw new EngineError(
      `Ref '${ref}' does not resolve in the local repository`,
      'ENGINE_GIT_REF_UNRESOLVED'
    );
  }

  return result.stdout.trim();
};

/** True when a local branch of this name exists. */
export const branchExists = async (
  cwd: string,
  branch: string,
  options: GitOptions = {}
): Promise<boolean> => {
  const result = await runGit(
    cwd,
    ['show-ref', '--verify', '--quiet', '--', `refs/heads/${branch}`],
    options.signal
  );

  return result.exitCode === 0;
};

const WORKTREE_FIELD_PREFIX = 'worktree ';
const HEAD_FIELD_PREFIX = 'HEAD ';

interface WorktreeRecord {
  readonly path: string;
  readonly head: string;
}

/**
 * The worktree locked with `reason` in a `worktree list --porcelain -z` listing. Without `-z` git
 * leaves paths unescaped, so a path containing a newline can forge a record.
 */
const lockedWorktree = (listing: string, reason: string): WorktreeRecord | undefined => {
  let path: string | undefined;
  let head = '';

  for (const field of listing.split('\0')) {
    if (field === '') {
      path = undefined;
      head = '';
    } else if (field.startsWith(WORKTREE_FIELD_PREFIX)) {
      path = field.slice(WORKTREE_FIELD_PREFIX.length);
    } else if (field.startsWith(HEAD_FIELD_PREFIX)) {
      head = field.slice(HEAD_FIELD_PREFIX.length);
    } else if (field === `locked ${reason}` && path !== undefined) {
      return { path, head };
    }
  }

  return undefined;
};

interface CleanupFailedWorktreeOpts {
  readonly cwd: string;
  readonly lockReason: string;
  readonly createdBranch: string | undefined;
}

/**
 * Removes the worktree and branch a failed creation made, returning a message for each one it
 * could not remove.
 */
const cleanupFailedWorktree = async ({
  cwd,
  lockReason,
  createdBranch,
}: CleanupFailedWorktreeOpts): Promise<string[]> => {
  const remaining: string[] = [];
  const listing = await runGit(cwd, ['worktree', 'list', '--porcelain', '-z']);

  // git refuses to delete a branch checked out in a registered worktree.
  if (listing.exitCode !== 0) {
    remaining.push(
      `git could not list worktrees to locate the created one (${failureDetail(listing)})`
    );
  } else {
    const createdPath = lockedWorktree(listing.stdout, lockReason)?.path;

    if (createdPath !== undefined) {
      const removal = await runGit(cwd, [
        'worktree',
        'remove',
        '--force',
        '--force',
        '--',
        createdPath,
      ]);

      if (removal.exitCode !== 0) {
        remaining.push(`worktree '${createdPath}' remains: ${failureDetail(removal)}`);
      }
    }
  }

  if (createdBranch !== undefined) {
    const removal = await runGit(cwd, ['branch', '-D', '--', createdBranch]);

    if (removal.exitCode !== 0 && (await branchExists(cwd, createdBranch))) {
      remaining.push(`branch '${createdBranch}' remains: ${failureDetail(removal)}`);
    }
  }

  return remaining;
};

/**
 * Creates a worktree at `path` — on a new `branch` when one is given, detached otherwise — and
 * returns the token it is locked under. `removeWorktree` and `unlockWorktree` require that token.
 *
 * A failed creation removes what it created, never a pre-existing branch or another worktree.
 *
 * @throws EngineError `ENGINE_GIT_BRANCH_EXISTS` when the branch is already present.
 * @throws EngineError `ENGINE_GIT_BRANCH_CREATE_FAILED` when git refuses to create the branch.
 * @throws EngineError `ENGINE_GIT_WORKTREE_ADD_FAILED` when git refuses to create the worktree.
 * @throws EngineError `ENGINE_GIT_WORKTREE_COMPENSATION_FAILED`, with the creation failure as its
 * cause, when a failed creation could not remove what it created.
 */
export const createWorktree = async (options: CreateWorktreeOptions): Promise<string> => {
  const { cwd, path, base, branch, signal } = options;

  let createdBranch: string | undefined;

  // git creates a ref atomically, so a zero exit proves this call made the branch.
  if (branch !== undefined) {
    const creation = await runGit(cwd, ['branch', '--', branch, base]);

    if (creation.exitCode !== 0) {
      if (await branchExists(cwd, branch, { signal })) {
        throw new EngineError(`Branch '${branch}' already exists`, 'ENGINE_GIT_BRANCH_EXISTS');
      }

      throw new EngineError(
        `Failed to create branch '${branch}' at '${base}': ${failureDetail(creation)}`,
        'ENGINE_GIT_BRANCH_CREATE_FAILED'
      );
    }

    createdBranch = branch;
  }

  const lockReason = `heimdall-${randomUUID()}`;
  const args =
    branch !== undefined
      ? ['worktree', 'add', '--lock', '--reason', lockReason, '--', path, branch]
      : ['worktree', 'add', '--detach', '--lock', '--reason', lockReason, '--', path, base];

  try {
    const creation = await runGit(cwd, args, signal);
    if (creation.exitCode !== 0) {
      throw new EngineError(
        `Failed to create worktree at '${path}': ${failureDetail(creation)}`,
        'ENGINE_GIT_WORKTREE_ADD_FAILED'
      );
    }
  } catch (creationFailure) {
    const remaining = await cleanupFailedWorktree({ cwd, lockReason, createdBranch });

    if (remaining.length > 0) {
      throw new EngineError(
        `Failed to clean up after a failed worktree creation; ${remaining.join(' and ')}`,
        'ENGINE_GIT_WORKTREE_COMPENSATION_FAILED',
        { cause: creationFailure }
      );
    }

    throw creationFailure;
  }

  return lockReason;
};

/** Symlink-free form of `path`, as git registers it. The leaf directory may be missing. */
const canonicalPath = async (cwd: string, path: string): Promise<string> => {
  const absolute = resolve(cwd, path);

  if (await pathExists(absolute)) {
    return realpath(absolute);
  }

  const parent = dirname(absolute);

  return (await pathExists(parent)) ? join(await realpath(parent), basename(absolute)) : absolute;
};

/**
 * Path of the worktree locked under `token`, or undefined when no registration carries it.
 *
 * @throws EngineError `ENGINE_GIT_WORKTREE_LIST_FAILED` when git cannot list worktrees.
 * @throws EngineError `ENGINE_GIT_WORKTREE_NOT_OWNED` when `token` locks a worktree somewhere
 * other than `worktreePath`.
 */
const findOwnedWorktree = async (
  cwd: string,
  worktreePath: string,
  token: string,
  signal: AbortSignal | undefined
): Promise<WorktreeRecord | undefined> => {
  const listing = await runGit(cwd, ['worktree', 'list', '--porcelain', '-z'], signal);

  if (listing.exitCode !== 0) {
    throw new EngineError(
      `Failed to list worktrees: ${failureDetail(listing)}`,
      'ENGINE_GIT_WORKTREE_LIST_FAILED'
    );
  }

  const owned = lockedWorktree(listing.stdout, token);

  if (owned !== undefined && owned.path !== (await canonicalPath(cwd, worktreePath))) {
    throw new EngineError(
      `The given token locks the worktree at '${owned.path}', not '${worktreePath}'`,
      'ENGINE_GIT_WORKTREE_NOT_OWNED'
    );
  }

  return owned;
};

/**
 * Commit the worktree's HEAD is at. Still answers after the worktree's directory has been deleted.
 *
 * @throws EngineError `ENGINE_GIT_WORKTREE_NOT_OWNED` when `token` does not lock the worktree at
 * `worktreePath`.
 */
export const worktreeHead = async (
  cwd: string,
  worktreePath: string,
  token: string,
  options: GitOptions = {}
): Promise<string> => {
  const owned = await findOwnedWorktree(cwd, worktreePath, token, options.signal);

  if (owned === undefined) {
    throw new EngineError(
      `Worktree at '${worktreePath}' is not locked under the given token`,
      'ENGINE_GIT_WORKTREE_NOT_OWNED'
    );
  }

  return owned.head;
};

/**
 * Releases the lock `createWorktree` left on the worktree.
 *
 * @throws EngineError `ENGINE_GIT_WORKTREE_NOT_OWNED` when `token` does not lock the worktree at
 * `worktreePath`.
 * @throws EngineError `ENGINE_GIT_WORKTREE_UNLOCK_FAILED` when git could not release the lock.
 */
export const unlockWorktree = async (
  cwd: string,
  worktreePath: string,
  token: string,
  options: GitOptions = {}
): Promise<void> => {
  const { signal } = options;
  const ownedPath = (await findOwnedWorktree(cwd, worktreePath, token, signal))?.path;

  if (ownedPath === undefined) {
    throw new EngineError(
      `Worktree at '${worktreePath}' is not locked under the given token`,
      'ENGINE_GIT_WORKTREE_NOT_OWNED'
    );
  }

  const release = await runGit(cwd, ['worktree', 'unlock', '--', ownedPath], signal);

  if (release.exitCode !== 0) {
    throw new EngineError(
      `Failed to unlock worktree at '${ownedPath}': ${failureDetail(release)}`,
      'ENGINE_GIT_WORKTREE_UNLOCK_FAILED'
    );
  }
};

/**
 * True when the worktree holds uncommitted tracked changes or untracked files. Ignored files
 * never count as dirty, and neither does a worktree whose directory no longer exists.
 *
 * @throws EngineError `ENGINE_GIT_STATUS_FAILED` when the status read fails.
 */
export const isWorktreeDirty = async (
  worktreePath: string,
  options: GitOptions = {}
): Promise<boolean> => {
  if (!(await pathExists(worktreePath))) {
    return false;
  }

  const result = await runGit(worktreePath, ['status', '--porcelain'], options.signal);

  if (result.exitCode !== 0) {
    throw new EngineError(
      `Failed to read git status in '${worktreePath}': ${failureDetail(result)}`,
      'ENGINE_GIT_STATUS_FAILED'
    );
  }

  return result.stdout.trim() !== '';
};

/**
 * Removes the worktree locked under `token` and its registration, discarding uncommitted state.
 * A worktree that is already gone — registration and directory both — counts as removed.
 *
 * @throws EngineError `ENGINE_GIT_WORKTREE_NOT_OWNED` when `token` locks a worktree at another
 * path, or locks nothing while something still exists at `worktreePath`. Nothing is removed.
 * @throws EngineError `ENGINE_GIT_WORKTREE_REMOVE_FAILED` when git could not remove the worktree.
 */
export const removeWorktree = async (
  cwd: string,
  worktreePath: string,
  token: string,
  options: GitOptions = {}
): Promise<void> => {
  const { signal } = options;
  const ownedPath = (await findOwnedWorktree(cwd, worktreePath, token, signal))?.path;

  if (ownedPath === undefined) {
    if (await pathExists(worktreePath)) {
      throw new EngineError(
        `Refusing to remove '${worktreePath}': it is not locked under the given token`,
        'ENGINE_GIT_WORKTREE_NOT_OWNED'
      );
    }

    return;
  }

  // git removes a locked worktree only when --force is given twice.
  const removal = await runGit(
    cwd,
    ['worktree', 'remove', '--force', '--force', '--', ownedPath],
    signal
  );

  if (removal.exitCode !== 0) {
    throw new EngineError(
      `Failed to remove worktree at '${ownedPath}': ${failureDetail(removal)}`,
      'ENGINE_GIT_WORKTREE_REMOVE_FAILED'
    );
  }
};

/**
 * Deletes a local branch, unmerged commits included. A branch that is already gone counts as
 * deleted.
 *
 * @throws EngineError `ENGINE_GIT_BRANCH_DELETE_FAILED` when the branch still exists afterwards.
 */
export const deleteBranch = async (
  cwd: string,
  branch: string,
  options: GitOptions = {}
): Promise<void> => {
  const { signal } = options;
  const result = await runGit(cwd, ['branch', '-D', '--', branch], signal);

  if (result.exitCode === 0) {
    return;
  }

  if (await branchExists(cwd, branch, { signal })) {
    throw new EngineError(
      `Failed to delete branch '${branch}': ${failureDetail(result)}`,
      'ENGINE_GIT_BRANCH_DELETE_FAILED'
    );
  }
};
