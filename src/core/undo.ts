import {
  IDENTITY_KEYS,
  type BackupRecord,
  type IdentityKey,
} from '../types/backups.js';
import { UndoError } from '../utils/errors.js';
import { getGitConfigEntries } from './git.js';
import {
  readConfigSnapshot,
  type RepositoryInspection,
} from './repository.js';
import { writeLocalKeyValues, withRepositoryLock } from './switch.js';

export interface UndoChange {
  key: IdentityKey;
  /** Current repository-local values. */
  current: string[];
  /** Values recorded in the backup, restored exactly (empty means absent). */
  restore: string[];
  /** The value the original operation applied, used to detect drift. */
  expectedApplied: string | null;
  /** True when the current values are neither the applied nor restored ones. */
  conflict: boolean;
}

export interface UndoPlan {
  /** Keys that need a write, including conflicting ones. */
  changes: UndoChange[];
  /** Recorded keys that already match the backup and need no write. */
  unchanged: IdentityKey[];
  /** Subset of `changes` where the repository drifted from the backup. */
  conflicts: UndoChange[];
}

function sameValues(left: readonly string[], right: readonly string[]): boolean {
  return (
    left.length === right.length &&
    left.every((value, index) => value === right[index])
  );
}

export async function readLocalValues(
  key: IdentityKey,
  cwd: string,
): Promise<string[]> {
  const entries = await getGitConfigEntries(key, { cwd, scope: 'local' });
  return entries.map((entry) => entry.value);
}

/**
 * Compare the current repository-local identity with a backup.
 *
 * A key is skipped when it already holds the recorded previous values, which
 * also makes a retried undo after a crash idempotent. It is a conflict only
 * when the current values are neither the post-switch value nor the value the
 * backup would restore.
 */
export async function planUndo(
  inspection: RepositoryInspection,
  record: BackupRecord,
): Promise<UndoPlan> {
  const changes: UndoChange[] = [];
  const unchanged: IdentityKey[] = [];

  for (const key of IDENTITY_KEYS) {
    const state = record.keys[key];

    if (state === undefined) {
      continue;
    }

    const current = await readLocalValues(key, inspection.context.root);
    const restore = [...state.values];
    const expectedApplied = record.applied[key] ?? null;

    if (sameValues(current, restore)) {
      unchanged.push(key);
      continue;
    }

    const matchesApplied =
      expectedApplied !== null &&
      current.length === 1 &&
      current[0] === expectedApplied;

    changes.push({
      key,
      current,
      restore,
      expectedApplied,
      conflict: !matchesApplied,
    });
  }

  if (changes.length === 0) {
    throw new UndoError(
      'nothing_to_restore',
      unchanged.length > 0
        ? 'This repository already matches the selected backup. Nothing to restore.'
        : 'This backup does not record any identity keys. Nothing to restore.',
    );
  }

  return {
    changes,
    unchanged,
    conflicts: changes.filter((change) => change.conflict),
  };
}

export interface ApplyUndoOptions {
  /** Restore even when the repository drifted since the backup was created. */
  allowConflicts?: boolean;
  /** Injection point for tests; defaults to `git config --local` writes. */
  restoreKey?: (
    key: IdentityKey,
    values: readonly string[],
    cwd: string,
  ) => Promise<void>;
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function describeValues(values: readonly string[]): string {
  return values.length === 0
    ? 'unset'
    : values.map((value) => `"${value}"`).join(', ');
}

async function verifyLocalValues(
  inspection: RepositoryInspection,
  expectedByKey: ReadonlyMap<IdentityKey, readonly string[]>,
): Promise<void> {
  for (const [key, expected] of expectedByKey) {
    const actual = await readLocalValues(key, inspection.context.root);

    if (!sameValues(actual, expected)) {
      throw new Error(
        `${key} is ${describeValues(actual)} instead of ${describeValues(expected)}.`,
      );
    }
  }
}

/**
 * Restore exactly the keys recorded in a backup.
 *
 * Safety properties:
 * - refuses when the repository config changed between inspection and apply;
 * - refuses unacknowledged drift from the backup's applied identity;
 * - writes only the recorded keys, so unrelated configuration is untouched;
 * - restores absent keys as absent and multiple values in order;
 * - verifies every restored key;
 * - if a restore fails, writes back the pre-undo values and verifies them.
 */
export async function applyUndo(
  inspection: RepositoryInspection,
  plan: UndoPlan,
  options: ApplyUndoOptions = {},
): Promise<void> {
  if (plan.changes.length === 0) {
    throw new UndoError(
      'nothing_to_restore',
      'This repository already matches the selected backup. Nothing to restore.',
    );
  }

  if (plan.conflicts.length > 0 && options.allowConflicts !== true) {
    throw new UndoError(
      'conflict',
      'The repository identity changed after this backup was created. No changes were made.',
    );
  }

  const { context } = inspection;
  const restoreKey = options.restoreKey ?? writeLocalKeyValues;

  return withRepositoryLock(context.commonGitDir, async () => {
    const snapshot = await readConfigSnapshot(context.localConfigPath);

    if (
      snapshot.exists !== inspection.configSnapshot.exists ||
      snapshot.hash !== inspection.configSnapshot.hash
    ) {
      throw new UndoError(
        'config_changed',
        'The repository configuration changed while GitSwitch was preparing the restore. No changes were made. Run the command again to review the new state.',
      );
    }

    // The config hash is unchanged, so the values captured by the plan are
    // still accurate. Keep them for rollback before writing anything.
    const previousByKey = new Map<IdentityKey, readonly string[]>(
      plan.changes.map((change) => [change.key, change.current]),
    );
    const restoreByKey = new Map<IdentityKey, readonly string[]>(
      plan.changes.map((change) => [change.key, change.restore]),
    );

    let failure: unknown;

    try {
      for (const change of plan.changes) {
        await restoreKey(change.key, change.restore, context.root);
      }

      await verifyLocalValues(inspection, restoreByKey);
    } catch (error) {
      failure = error;
    }

    if (failure === undefined) {
      return;
    }

    try {
      for (const change of plan.changes) {
        await writeLocalKeyValues(
          change.key,
          previousByKey.get(change.key) ?? [],
          context.root,
        );
      }

      await verifyLocalValues(inspection, previousByKey);
    } catch (rollbackError) {
      throw new UndoError(
        'rollback_failed',
        `Failed to restore the backup: ${messageOf(failure)}. Putting the previous identity back also failed: ${messageOf(rollbackError)}. The backup file was not modified and still records the identity to restore.`,
        { cause: failure },
      );
    }

    throw new UndoError(
      'restore_failed',
      `Failed to restore the backup: ${messageOf(failure)}. The previous repository identity was restored.`,
      { cause: failure },
    );
  });
}

