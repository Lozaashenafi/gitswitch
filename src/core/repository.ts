import { createHash } from 'node:crypto';
import { readFile, realpath } from 'node:fs/promises';
import path from 'node:path';

import { GitError } from '../utils/errors.js';
import {
  getAbsoluteGitDir,
  getCommonGitDir,
  getGitConfigEntries,
  getGitConfigValue,
  getLocalConfigPath,
  getRepositoryRoot,
  type GitConfigEntry,
} from './git.js';

export interface RepositoryContext {
  root: string;
  /** The git directory for this working tree (may be worktree-specific). */
  gitDir: string;
  /** Shared git directory; differs from `gitDir` in a linked worktree. */
  commonGitDir: string;
  /** The file `git config --local` reads and writes. */
  localConfigPath: string;
  isLinkedWorktree: boolean;
  worktreeConfigEnabled: boolean;
}

export interface ConfigSnapshot {
  exists: boolean;
  hash: string | null;
}

export interface IdentityValue {
  /** The entry Git would use, or null when the key is not configured. */
  effective: GitConfigEntry | null;
  /** Every value explicitly present in repository-local configuration. */
  local: GitConfigEntry[];
}

export interface RepositoryInspection {
  context: RepositoryContext;
  name: IdentityValue;
  email: IdentityValue;
  /** Effective and repository-local `core.sshCommand` values. */
  ssh: IdentityValue;
  configSnapshot: ConfigSnapshot;
  /** Reasons a safe local write cannot be guaranteed. Non-empty means stop. */
  blockingIssues: string[];
  warnings: string[];
}

const KNOWN_SCOPES = new Set(['system', 'global', 'local', 'worktree', 'command']);

async function canonicalPath(target: string): Promise<string> {
  try {
    return await realpath(target);
  } catch {
    return path.resolve(target);
  }
}

/**
 * Resolve Git's origin string to an absolute path. Origins that do not point
 * at a regular file (for example `command line:`) return null.
 */
function resolveOriginPath(origin: string, cwd: string): string | null {
  if (!origin.startsWith('file:')) {
    return null;
  }

  return path.resolve(cwd, origin.slice('file:'.length));
}

export async function readConfigSnapshot(
  localConfigPath: string,
): Promise<ConfigSnapshot> {
  let contents: Buffer;

  try {
    contents = await readFile(localConfigPath);
  } catch (error) {
    if (
      error instanceof Error &&
      'code' in error &&
      (error as NodeJS.ErrnoException).code === 'ENOENT'
    ) {
      return { exists: false, hash: null };
    }

    throw new GitError(
      `Unable to read the repository configuration at ${localConfigPath}.`,
      { cause: error },
    );
  }

  return {
    exists: true,
    hash: createHash('sha256').update(contents).digest('hex'),
  };
}

function environmentIssues(env: NodeJS.ProcessEnv): {
  blocking: string[];
  warnings: string[];
} {
  const blocking: string[] = [];
  const warnings: string[] = [];

  if (env.GIT_CONFIG !== undefined) {
    blocking.push(
      'The GIT_CONFIG environment variable is set, so Git reads a different configuration file. Unset it before using GitSwitch.',
    );
  }

  if (env.GIT_CONFIG_PARAMETERS !== undefined) {
    blocking.push(
      'GIT_CONFIG_PARAMETERS is set and injects configuration values that override repository configuration. Unset it before using GitSwitch.',
    );
  }

  if (
    env.GIT_CONFIG_COUNT !== undefined ||
    Object.keys(env).some(
      (key) => key.startsWith('GIT_CONFIG_KEY_') || key.startsWith('GIT_CONFIG_VALUE_'),
    )
  ) {
    blocking.push(
      'The GIT_CONFIG_COUNT/GIT_CONFIG_KEY_* environment variables are set and inject configuration values that override repository configuration. Unset them before using GitSwitch.',
    );
  }

  const identityEnvironment = [
    'GIT_AUTHOR_NAME',
    'GIT_AUTHOR_EMAIL',
    'GIT_COMMITTER_NAME',
    'GIT_COMMITTER_EMAIL',
    'EMAIL',
  ].filter((key) => env[key] !== undefined);

  if (identityEnvironment.length > 0) {
    warnings.push(
      `${identityEnvironment.join(', ')} ${identityEnvironment.length === 1 ? 'is' : 'are'} set in the environment. Git may use these values for commits even after the repository configuration is updated.`,
    );
  }

  if (env.GIT_DIR !== undefined || env.GIT_WORK_TREE !== undefined) {
    warnings.push(
      'GIT_DIR or GIT_WORK_TREE is set. GitSwitch resolved the repository using the current directory and this environment.',
    );
  }

  return { blocking, warnings };
}

function inspectEffectiveEntry(
  entry: GitConfigEntry | null,
  key: string,
  canonicalLocalConfig: string,
  cwd: string,
  blocking: string[],
): void {
  if (entry === null) {
    return;
  }

  if (!KNOWN_SCOPES.has(entry.scope)) {
    blocking.push(
      `The effective ${key} value comes from an unrecognized Git configuration scope (${entry.scope}). GitSwitch cannot verify a safe local update.`,
    );
    return;
  }

  if (entry.scope === 'command') {
    blocking.push(
      `The effective ${key} value comes from a Git command-line or environment override (${entry.origin}). Repository configuration cannot safely override it.`,
    );
    return;
  }

  if (entry.scope === 'worktree') {
    blocking.push(
      `The effective ${key} value comes from worktree-specific configuration (${entry.origin}). GitSwitch only modifies repository-local configuration and will not change worktree configuration.`,
    );
    return;
  }

  if (entry.scope !== 'local') {
    // system and global values are inherited; a local value safely overrides
    // them, so no blocking issue.
    return;
  }

  const originPath = resolveOriginPath(entry.origin, cwd);

  if (originPath === null || originPath !== canonicalLocalConfig) {
    blocking.push(
      `The effective ${key} value comes from included configuration (${entry.origin}) rather than the repository configuration. GitSwitch will not modify included files, and a local value would not take effect.`,
    );
  }
}

function inspectLocalEntries(
  entries: GitConfigEntry[],
  key: string,
  canonicalLocalConfig: string,
  cwd: string,
  blocking: string[],
): void {
  for (const entry of entries) {
    const originPath = resolveOriginPath(entry.origin, cwd);

    if (originPath === null || originPath !== canonicalLocalConfig) {
      blocking.push(
        `The repository-local ${key} value has an unexpected origin (${entry.origin}). GitSwitch will not modify configuration it cannot identify.`,
      );
      return;
    }
  }
}

/**
 * Inspect the repository's effective and local identity without changing
 * anything. Returns null when `cwd` is not inside a Git working tree.
 *
 * The inspection deliberately refuses to continue when writes could be
 * ineffective or could target a file other than the repository config:
 * included configuration, worktree configuration, command-scope overrides,
 * and GIT_CONFIG* environment redirection.
 */
export async function inspectRepository(
  cwd: string = process.cwd(),
): Promise<RepositoryInspection | null> {
  const root = await getRepositoryRoot(cwd);

  if (root === null) {
    return null;
  }

  const [gitDir, commonGitDir, localConfigPath] = await Promise.all([
    getAbsoluteGitDir(root),
    getCommonGitDir(root),
    getLocalConfigPath(root),
  ]);

  const [canonicalLocalConfig, canonicalRoot] = await Promise.all([
    canonicalPath(localConfigPath),
    canonicalPath(root),
  ]);

  const worktreeConfigEnabled =
    (await getGitConfigValue('extensions.worktreeConfig', 'local', root)) ===
    'true';

  const [
    effectiveNameEntries,
    effectiveEmailEntries,
    effectiveSshEntries,
    localNameEntries,
    localEmailEntries,
    localSshEntries,
    configSnapshot,
  ] = await Promise.all([
    getGitConfigEntries('user.name', { cwd: canonicalRoot }),
    getGitConfigEntries('user.email', { cwd: canonicalRoot }),
    getGitConfigEntries('core.sshCommand', { cwd: canonicalRoot }),
    getGitConfigEntries('user.name', { cwd: canonicalRoot, scope: 'local' }),
    getGitConfigEntries('user.email', { cwd: canonicalRoot, scope: 'local' }),
    getGitConfigEntries('core.sshCommand', { cwd: canonicalRoot, scope: 'local' }),
    readConfigSnapshot(canonicalLocalConfig),
  ]);

  const blockingIssues: string[] = [];
  const warnings: string[] = [];

  inspectEffectiveEntry(
    effectiveNameEntries.at(-1) ?? null,
    'user.name',
    canonicalLocalConfig,
    canonicalRoot,
    blockingIssues,
  );
  inspectEffectiveEntry(
    effectiveEmailEntries.at(-1) ?? null,
    'user.email',
    canonicalLocalConfig,
    canonicalRoot,
    blockingIssues,
  );
  inspectEffectiveEntry(
    effectiveSshEntries.at(-1) ?? null,
    'core.sshCommand',
    canonicalLocalConfig,
    canonicalRoot,
    blockingIssues,
  );

  inspectLocalEntries(
    localNameEntries,
    'user.name',
    canonicalLocalConfig,
    canonicalRoot,
    blockingIssues,
  );
  inspectLocalEntries(
    localEmailEntries,
    'user.email',
    canonicalLocalConfig,
    canonicalRoot,
    blockingIssues,
  );
  inspectLocalEntries(
    localSshEntries,
    'core.sshCommand',
    canonicalLocalConfig,
    canonicalRoot,
    blockingIssues,
  );

  const environment = environmentIssues(process.env);
  blockingIssues.push(...environment.blocking);
  warnings.push(...environment.warnings);

  if (gitDir !== commonGitDir) {
    warnings.push(
      'This is a linked worktree. Repository-local configuration is shared with the main repository.',
    );
  }

  if (worktreeConfigEnabled) {
    warnings.push(
      'extensions.worktreeConfig is enabled. Worktree-specific identity values take precedence over repository-local values.',
    );
  }

  return {
    context: {
      root: canonicalRoot,
      gitDir,
      commonGitDir,
      localConfigPath: canonicalLocalConfig,
      isLinkedWorktree: gitDir !== commonGitDir,
      worktreeConfigEnabled,
    },
    name: {
      effective: effectiveNameEntries.at(-1) ?? null,
      local: localNameEntries,
    },
    email: {
      effective: effectiveEmailEntries.at(-1) ?? null,
      local: localEmailEntries,
    },
    ssh: {
      effective: effectiveSshEntries.at(-1) ?? null,
      local: localSshEntries,
    },
    configSnapshot,
    blockingIssues,
    warnings,
  };
}
