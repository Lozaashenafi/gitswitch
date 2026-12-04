import { open, rm, stat } from 'node:fs/promises';
import path from 'node:path';

import type { Profile } from '../types/config.js';
import {
  IDENTITY_KEYS,
  MANAGED_KEYS,
  SSH_COMMAND_KEY,
  type BackupKeyState,
  type BackupRecord,
  type IdentityKey,
  type ManagedKey,
} from '../types/backups.js';
import {
  getBackupDirectory,
  getRepositoryStorageId,
  writeBackupRecord,
} from './backups.js';
import { ensureConfigDir } from './config.js';
import {
  addLocalGitConfigValue,
  getGitConfigEntries,
  setLocalGitConfigValue,
  unsetLocalGitConfigValue,
} from './git.js';
import {
  readConfigSnapshot,
  type RepositoryInspection,
} from './repository.js';
import { buildSshCommand, extractSshKeyPath, inspectSshKey } from './ssh.js';
import { SwitchError } from '../utils/errors.js';
import { getConfigDir } from '../utils/paths.js';

export { IDENTITY_KEYS, MANAGED_KEYS, SSH_COMMAND_KEY };
export { getBackupDirectory, getRepositoryStorageId };
export type { BackupKeyState, IdentityKey, ManagedKey };
export type SwitchBackupRecord = BackupRecord;

export interface ManagedChange {
  key: ManagedKey;
  /** Effective value before the change, or null when unset. */
  currentEffective: string | null;
  /** Every repository-local value before the change. */
  currentLocal: string[];
  proposed: string;
}

/** @deprecated Use `ManagedChange`; retained for existing imports. */
export type IdentityChange = ManagedChange;

export interface ApplyIdentityOptions {
  /**
   * Injection point for tests and future alternative backends. Defaults to
   * `git config --local --replace-all`.
   */
  writeValue?: (
    key: ManagedKey,
    value: string,
    cwd: string,
  ) => Promise<void>;
}

/**
 * Value a profile writes for a key. SSH is optional: profiles without a key
 * never touch `core.sshCommand`, so existing profiles keep their previous
 * behaviour.
 */
export function proposedValue(profile: Profile, key: ManagedKey): string {
  if (key === 'user.name') {
    return profile.name;
  }

  if (key === 'user.email') {
    return profile.email;
  }

  if (profile.sshKey === undefined) {
    throw new SwitchError(
      'unsafe_configuration',
      `Profile "${profile.label}" has no SSH key, so it cannot manage ${SSH_COMMAND_KEY}.`,
    );
  }

  return buildSshCommand(profile.sshKey);
}

function stateForKey(
  inspection: RepositoryInspection,
  key: ManagedKey,
): RepositoryInspection['name'] {
  if (key === 'user.name') {
    return inspection.name;
  }

  if (key === 'user.email') {
    return inspection.email;
  }

  return inspection.ssh;
}

/**
 * Decide which repository-local keys need a write. A key is left alone when
 * the effective value already matches and at most one local value exists.
 * Duplicate local values are cleaned up so the resulting state is unambiguous.
 *
 * SSH is only planned when the selected profile has an `sshKey`. This keeps
 * profiles created before SSH support working exactly as before.
 */
export function planIdentityChanges(
  inspection: RepositoryInspection,
  profile: Profile,
): ManagedChange[] {
  const changes: ManagedChange[] = [];

  for (const key of MANAGED_KEYS) {
    if (key === SSH_COMMAND_KEY && profile.sshKey === undefined) {
      continue;
    }

    const state = stateForKey(inspection, key);
    const proposed = proposedValue(profile, key);
    const currentEffective = state.effective?.value ?? null;
    const currentLocal = state.local.map((entry) => entry.value);

    if (currentEffective !== proposed || currentLocal.length > 1) {
      changes.push({ key, currentEffective, currentLocal, proposed });
    }
  }

  return changes;
}

const LOCK_STALE_MS = 10 * 60 * 1000;

function isErrno(error: unknown, code: string): boolean {
  return (
    error instanceof Error &&
    'code' in error &&
    (error as NodeJS.ErrnoException).code === code
  );
}

/**
 * Serialize GitSwitch writes for one repository. Git serializes each
 * individual config write itself; this lock protects the multi-step operation
 * (snapshot check, backup, writes, rollback) from a concurrent GitSwitch run.
 */
export async function withRepositoryLock<T>(
  commonGitDir: string,
  operation: () => Promise<T>,
): Promise<T> {
  const lockDirectory = path.join(getConfigDir(), 'locks');
  await ensureConfigDir(lockDirectory);

  const lockPath = path.join(
    lockDirectory,
    `${getRepositoryStorageId(commonGitDir)}.lock`,
  );

  let handle: Awaited<ReturnType<typeof open>> | null = null;

  for (let attempt = 0; attempt < 2 && handle === null; attempt += 1) {
    try {
      handle = await open(lockPath, 'wx', 0o600);
      await handle.writeFile(
        JSON.stringify({ pid: process.pid, createdAt: new Date().toISOString() }),
        'utf8',
      );
    } catch (error) {
      if (!isErrno(error, 'EEXIST')) {
        throw new SwitchError(
          'lock_failed',
          `Unable to create a GitSwitch lock at ${lockPath}. No Git configuration was changed.`,
          { cause: error },
        );
      }

      let age: number;
      try {
        age = Date.now() - (await stat(lockPath)).mtimeMs;
      } catch {
        continue;
      }

      if (age > LOCK_STALE_MS) {
        await rm(lockPath, { force: true }).catch(() => undefined);
        continue;
      }

      throw new SwitchError(
        'lock_failed',
        `Another GitSwitch operation is already running for this repository. If that is not the case, remove the stale lock file at ${lockPath}. No Git configuration was changed.`,
      );
    }
  }

  if (handle === null) {
    throw new SwitchError(
      'lock_failed',
      `Unable to acquire a GitSwitch lock at ${lockPath}. No Git configuration was changed.`,
    );
  }

  try {
    return await operation();
  } finally {
    await handle.close().catch(() => undefined);
    await rm(lockPath, { force: true }).catch(() => undefined);
  }
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

async function readEffectiveValue(
  key: ManagedKey,
  cwd: string,
): Promise<string | null> {
  const entries = await getGitConfigEntries(key, { cwd });
  return entries.at(-1)?.value ?? null;
}

async function readLocalValues(
  key: ManagedKey,
  cwd: string,
): Promise<string[]> {
  const entries = await getGitConfigEntries(key, { cwd, scope: 'local' });
  return entries.map((entry) => entry.value);
}

async function verifyEffectiveChanges(
  inspection: RepositoryInspection,
  changes: readonly ManagedChange[],
): Promise<void> {
  for (const change of changes) {
    const actual = await readEffectiveValue(
      change.key,
      inspection.context.root,
    );

    if (actual !== change.proposed) {
      throw new SwitchError(
        'verification_failed',
        `Git still reports ${change.key} as ${actual === null ? 'unset' : `"${actual}"`} after the update. Expected "${change.proposed}".`,
      );
    }
  }
}

/**
 * Refuse to apply an SSH profile whose private key cannot be used. Existence
 * and file type are hard requirements; permissive file modes are surfaced by
 * the command layer as a warning instead of a refusal, matching ssh itself.
 */
export async function assertSshKeyUsable(keyPath: string): Promise<void> {
  const inspection = await inspectSshKey(keyPath);

  if (!inspection.exists) {
    throw new SwitchError(
      'unsafe_configuration',
      `The SSH key ${inspection.path} does not exist. No Git configuration was changed.`,
    );
  }

  if (!inspection.isFile) {
    throw new SwitchError(
      'unsafe_configuration',
      `The SSH key path ${inspection.path} is not a file. No Git configuration was changed.`,
    );
  }
}

/**
 * Replace every repository-local value for a key with exactly `values`.
 * An empty array removes the key rather than writing an empty string.
 * Shared by rollback and `undo`.
 */
export async function writeLocalKeyValues(
  key: ManagedKey,
  values: readonly string[],
  cwd: string,
): Promise<void> {
  await unsetLocalGitConfigValue(key, cwd);

  for (const value of values) {
    await addLocalGitConfigValue(key, value, cwd);
  }
}

async function verifyRestoredKeys(
  inspection: RepositoryInspection,
  changes: readonly ManagedChange[],
  keys: Partial<Record<ManagedKey, BackupKeyState>>,
): Promise<void> {
  for (const change of changes) {
    const expected = keys[change.key]?.values ?? [];
    const actual = await readLocalValues(change.key, inspection.context.root);

    if (
      actual.length !== expected.length ||
      actual.some((value, index) => value !== expected[index])
    ) {
      throw new Error(
        `${change.key} is ${actual.length === 0 ? 'unset' : `set to ${actual.map((value) => `"${value}"`).join(', ')}`} instead of the original ${expected.length === 0 ? 'absent value' : expected.map((value) => `"${value}"`).join(', ')}.`,
      );
    }
  }
}

/**
 * Apply planned changes to repository-local configuration only.
 *
 * Git has no multi-key configuration transaction. Keys could only be updated
 * together by rewriting the config file, which would bypass Git's lock file
 * and could lose comments, includes, or concurrent writes. The persistent
 * backup plus verified key-level rollback is therefore the strongest
 * crash-safe strategy available without replacing the file.
 *
 * Safety properties:
 * - refuses when the repository config changed since inspection;
 * - refuses an unusable SSH key before writing anything;
 * - writes a persistent backup before the first modification;
 * - updates only the keys in `changes`;
 * - verifies the effective values afterwards;
 * - restores exactly those keys if anything fails, and verifies the restore.
 */
export async function applyIdentityChanges(
  inspection: RepositoryInspection,
  profile: Profile,
  changes: readonly ManagedChange[],
  options: ApplyIdentityOptions = {},
): Promise<{ backupPath: string }> {
  if (changes.length === 0) {
    throw new SwitchError(
      'unsafe_configuration',
      'No identity changes were planned, so nothing was written.',
    );
  }

  const sshChange = changes.find((change) => change.key === SSH_COMMAND_KEY);

  if (sshChange !== undefined) {
    const keyPath = extractSshKeyPath(sshChange.proposed);

    if (keyPath === null) {
      throw new SwitchError(
        'unsafe_configuration',
        `The planned SSH command does not select a key with -i: ${sshChange.proposed}. No Git configuration was changed.`,
      );
    }

    await assertSshKeyUsable(keyPath);
  }

  const { context } = inspection;
  const writeValue = options.writeValue ?? setLocalGitConfigValue;

  return withRepositoryLock(context.commonGitDir, async () => {
    const snapshot = await readConfigSnapshot(context.localConfigPath);

    if (
      snapshot.exists !== inspection.configSnapshot.exists ||
      snapshot.hash !== inspection.configSnapshot.hash
    ) {
      throw new SwitchError(
        'config_changed',
        'The repository configuration changed while GitSwitch was preparing the update. No changes were made. Run the command again to review the new state.',
      );
    }

    const keys: Partial<Record<ManagedKey, BackupKeyState>> = {};
    const applied: Partial<Record<ManagedKey, string>> = {};

    for (const change of changes) {
      keys[change.key] = {
        present: change.currentLocal.length > 0,
        values: [...change.currentLocal],
      };
      applied[change.key] = change.proposed;
    }

    const backupPath = await writeBackupRecord(
      {
        version: 1,
        operation: 'use',
        createdAt: new Date().toISOString(),
        profile: profile.label,
        repositoryRoot: context.root,
        gitDir: context.gitDir,
        localConfigPath: context.localConfigPath,
        keys,
        applied,
      },
      context.commonGitDir,
    );

    let failure: unknown;

    try {
      for (const change of changes) {
        await writeValue(change.key, change.proposed, context.root);
      }

      await verifyEffectiveChanges(inspection, changes);
    } catch (error) {
      failure = error;
    }

    if (failure === undefined) {
      return { backupPath };
    }

    try {
      for (const change of changes) {
        const state = keys[change.key];

        if (state === undefined) {
          throw new Error(`No backup state exists for ${change.key}.`);
        }

        await writeLocalKeyValues(change.key, state.values, context.root);
      }

      await verifyRestoredKeys(inspection, changes, keys);
    } catch (rollbackError) {
      throw new SwitchError(
        'rollback_failed',
        `Failed to apply profile "${profile.label}": ${messageOf(failure)}. Restoring the original configuration also failed: ${messageOf(rollbackError)}. The original values are recorded in the backup at ${backupPath}.`,
        { cause: failure },
      );
    }

    throw new SwitchError(
      'apply_failed',
      `Failed to apply profile "${profile.label}": ${messageOf(failure)}. The original repository configuration was restored.`,
      { cause: failure },
    );
  });
}
