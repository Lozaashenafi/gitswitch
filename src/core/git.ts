import { execa } from 'execa';

import { GitError } from '../utils/errors.js';

export type GitConfigScope = 'local' | 'global' | 'system' | 'worktree';

interface RunGitOptions {
  cwd?: string;
}

/**
 * A single Git configuration entry together with the scope and file it came
 * from. `origin` is Git's raw origin string (for example `file:.git/config`
 * or `command line:`).
 */
export interface GitConfigEntry {
  key: string;
  value: string;
  scope: string;
  origin: string;
}

export interface GitConfigQueryOptions {
  cwd?: string;
  scope?: GitConfigScope;
}

async function runGit(args: string[], options: RunGitOptions = {}) {
  try {
    return await execa('git', args, {
      cwd: options.cwd ?? process.cwd(),
      reject: false,
      stripFinalNewline: true,
    });
  } catch (error) {
    throw new GitError(
      'Unable to execute Git. Make sure Git is installed and available on your PATH.',
      { cause: error },
    );
  }
}

/**
 * Installed Git version, or null when Git cannot be executed. Doctor uses
 * this to distinguish a missing Git installation from a repository problem.
 */
export async function getGitVersion(): Promise<string | null> {
  try {
    const result = await runGit(['--version']);

    if (result.exitCode !== 0) {
      return null;
    }

    const version = result.stdout.trim();
    return version.length > 0 ? version : null;
  } catch {
    return null;
  }
}

/**
 * True when cwd is inside a Git working tree. Bare repositories are not
 * considered working trees here.
 */
export async function isInsideGitRepository(cwd: string = process.cwd()): Promise<boolean> {
  const result = await runGit(['rev-parse', '--is-inside-work-tree'], { cwd });
  return result.exitCode === 0 && result.stdout.trim() === 'true';
}

/**
 * Return the absolute repository root, or null when cwd is not inside a
 * working tree.
 */
export async function getRepositoryRoot(cwd: string = process.cwd()): Promise<string | null> {
  const result = await runGit(['rev-parse', '--show-toplevel'], { cwd });

  if (result.exitCode !== 0) {
    return null;
  }

  const root = result.stdout.trim();
  return root.length > 0 ? root : null;
}

/**
 * Read one value from a specific Git configuration scope. Missing keys are
 * represented as null. This module only reads configuration; writes are
 * intentionally left to a later, safety-reviewed phase.
 */
export async function getGitConfigValue(
  key: string,
  scope: GitConfigScope = 'local',
  cwd: string = process.cwd(),
): Promise<string | null> {
  const result = await runGit(['config', `--${scope}`, '--get', key], { cwd });

  if (result.exitCode !== 0) {
    return null;
  }

  const value = result.stdout.trim();
  return value.length > 0 ? value : null;
}

/**
 * Read the effective value Git would use, considering worktree, local,
 * global, and system scopes in Git's normal precedence order.
 */
export async function getEffectiveGitConfigValue(
  key: string,
  cwd: string = process.cwd(),
): Promise<string | null> {
  const result = await runGit(['config', '--get', key], { cwd });

  if (result.exitCode !== 0) {
    return null;
  }

  const value = result.stdout.trim();
  return value.length > 0 ? value : null;
}

/**
 * Read every value for a key together with its scope and origin. Values can
 * be multi-valued, so callers must decide which entry Git would use (the last
 * one) instead of assuming a single value exists.
 *
 * When a scope is supplied, Git reads only that configuration file; in
 * particular `--local` does not follow include directives. Querying without a
 * scope applies Git's normal precedence, including includes and command-line
 * overrides.
 */
export async function getGitConfigEntries(
  key: string,
  options: GitConfigQueryOptions = {},
): Promise<GitConfigEntry[]> {
  const args = [
    'config',
    ...(options.scope === undefined ? [] : [`--${options.scope}`]),
    '--show-origin',
    '--show-scope',
    '--null',
    '--get-all',
    key,
  ];

  const result = await runGit(
    args,
    options.cwd === undefined ? {} : { cwd: options.cwd },
  );

  if (result.exitCode !== 0) {
    return [];
  }

  // Output is a flat NUL-delimited stream of scope, origin, value triples.
  const fields = result.stdout.split('\0');
  if (fields.at(-1) === '') {
    fields.pop();
  }

  const entries: GitConfigEntry[] = [];

  for (let index = 0; index + 2 < fields.length; index += 3) {
    const scope = fields[index];
    const origin = fields[index + 1];
    const value = fields[index + 2];

    if (scope === undefined || origin === undefined || value === undefined) {
      break;
    }

    entries.push({ key, scope, origin, value });
  }

  return entries;
}

/**
 * Path of the repository-local configuration file Git would write for `cwd`.
 * For linked worktrees this is the shared repository config, not the
 * worktree-specific file.
 */
export async function getLocalConfigPath(
  cwd: string = process.cwd(),
): Promise<string> {
  return runGitForPath(
    ['rev-parse', '--path-format=absolute', '--git-path', 'config'],
    cwd,
  );
}

export async function getAbsoluteGitDir(
  cwd: string = process.cwd(),
): Promise<string> {
  return runGitForPath(['rev-parse', '--absolute-git-dir'], cwd);
}

export async function getCommonGitDir(
  cwd: string = process.cwd(),
): Promise<string> {
  return runGitForPath(
    ['rev-parse', '--path-format=absolute', '--git-common-dir'],
    cwd,
  );
}

async function runGitForPath(args: string[], cwd: string): Promise<string> {
  const result = await runGit(args, { cwd });

  if (result.exitCode !== 0) {
    throw new GitError(
      `Unable to resolve a Git repository path for ${cwd}.${result.stderr ? ` ${result.stderr.trim()}` : ''}`,
    );
  }

  return result.stdout.trim();
}

/**
 * Replace every repository-local value for a key with a single value.
 * `--local` makes the scope explicit: global and system configuration are
 * never touched. Git performs the file update through its own lock file.
 */
export async function setLocalGitConfigValue(
  key: string,
  value: string,
  cwd: string = process.cwd(),
): Promise<void> {
  const result = await runGit(['config', '--local', '--replace-all', key, value], {
    cwd,
  });

  if (result.exitCode !== 0) {
    throw new GitError(
      `Git refused to update ${key} in the repository configuration.${result.stderr ? ` ${result.stderr.trim()}` : ''}`,
    );
  }
}

/**
 * Remove every repository-local value for a key. A missing key is not an
 * error (Git exits with status 5 in that case).
 */
export async function unsetLocalGitConfigValue(
  key: string,
  cwd: string = process.cwd(),
): Promise<void> {
  const result = await runGit(['config', '--local', '--unset-all', key], { cwd });

  if (result.exitCode !== 0 && result.exitCode !== 5) {
    throw new GitError(
      `Git refused to remove ${key} from the repository configuration.${result.stderr ? ` ${result.stderr.trim()}` : ''}`,
    );
  }
}

/**
 * Append a repository-local value for a key. Used when restoring a key that
 * previously had multiple values.
 */
export async function addLocalGitConfigValue(
  key: string,
  value: string,
  cwd: string = process.cwd(),
): Promise<void> {
  const result = await runGit(['config', '--local', '--add', key, value], { cwd });

  if (result.exitCode !== 0) {
    throw new GitError(
      `Git refused to add ${key} to the repository configuration.${result.stderr ? ` ${result.stderr.trim()}` : ''}`,
    );
  }
}

/**
 * List every entry in a Git configuration scope. Values are returned as
 * strings because Git configuration itself is string-based.
 */
export async function listGitConfig(
  scope: GitConfigScope = 'local',
  cwd: string = process.cwd(),
): Promise<Record<string, string>> {
  const result = await runGit(['config', `--${scope}`, '--list', '--null'], { cwd });

  if (result.exitCode !== 0) {
    return {};
  }

  const entries: Record<string, string> = {};

  for (const record of result.stdout.split('\0')) {
    if (record.length === 0) {
      continue;
    }

    const separator = record.indexOf('\n');
    if (separator === -1) {
      entries[record] = '';
      continue;
    }

    const key = record.slice(0, separator);
    entries[key] = record.slice(separator + 1);
  }

  return entries;
}
