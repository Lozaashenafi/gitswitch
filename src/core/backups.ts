import { createHash, randomBytes } from 'node:crypto';
import { chmod, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';

import type { RepositoryContext } from './repository.js';
import {
  BACKUP_VERSION,
  BackupRecordSchema,
  describeBackupIssues,
  type BackupRecord,
} from '../types/backups.js';
import { SwitchError, UndoError } from '../utils/errors.js';
import { getConfigDir } from '../utils/paths.js';
import { ensureConfigDir } from './config.js';

export interface BackupEntry {
  /** Filename without the `.json` suffix. */
  id: string;
  path: string;
  /** Parsed and validated record, or null when the file is unusable. */
  record: BackupRecord | null;
  /** Why the file could not be used, when `record` is null. */
  error: string | null;
}

function isErrno(error: unknown, code: string): boolean {
  return (
    error instanceof Error &&
    'code' in error &&
    (error as NodeJS.ErrnoException).code === code
  );
}

/**
 * Stable, non-reversible identifier for a repository. Used to keep backups and
 * locks separate per repository without embedding the repository path.
 */
export function getRepositoryStorageId(commonGitDir: string): string {
  return createHash('sha256').update(commonGitDir).digest('hex').slice(0, 16);
}

/**
 * Dedicated, private directory for GitSwitch backups, one per repository.
 * Nothing here is ever written into the repository itself.
 */
export function getBackupDirectory(commonGitDir: string): string {
  return path.join(
    getConfigDir(),
    'backups',
    getRepositoryStorageId(commonGitDir),
  );
}

export async function writeBackupRecord(
  record: BackupRecord,
  commonGitDir: string,
): Promise<string> {
  const directory = getBackupDirectory(commonGitDir);
  await ensureConfigDir(directory);

  const filename = `${record.createdAt.replace(/[:.]/g, '-')}-${randomBytes(4).toString('hex')}.json`;
  const backupPath = path.join(directory, filename);
  const temporaryPath = `${backupPath}.tmp`;

  try {
    await writeFile(
      temporaryPath,
      `${JSON.stringify(record, null, 2)}\n`,
      { encoding: 'utf8', flag: 'wx', mode: 0o600 },
    );
    await chmod(temporaryPath, 0o600);
    await rename(temporaryPath, backupPath);
    await chmod(backupPath, 0o600);
  } catch (error) {
    await rm(temporaryPath, { force: true }).catch(() => undefined);

    throw new SwitchError(
      'unsafe_configuration',
      `Unable to write a backup before changing Git configuration. No Git configuration was changed. Backup path: ${backupPath}.`,
      { cause: error },
    );
  }

  return backupPath;
}

function parseBackup(contents: string, id: string): BackupRecord {
  let parsed: unknown;

  try {
    parsed = JSON.parse(contents);
  } catch {
    throw new UndoError(
      'backup_invalid',
      `Backup "${id}" is not valid JSON. It was left untouched.`,
    );
  }

  if (typeof parsed === 'object' && parsed !== null && 'version' in parsed) {
    const version = (parsed as { version: unknown }).version;

    if (version !== BACKUP_VERSION) {
      throw new UndoError(
        'backup_invalid',
        `Backup "${id}" uses unsupported version ${String(version)}. This version of GitSwitch supports version ${BACKUP_VERSION}.`,
      );
    }
  }

  const result = BackupRecordSchema.safeParse(parsed);

  if (!result.success) {
    throw new UndoError(
      'backup_invalid',
      `Backup "${id}" is invalid: ${describeBackupIssues(result.error)}`,
    );
  }

  return result.data;
}

/**
 * List every backup file for a repository, newest first. Unreadable or invalid
 * files are returned with an explanation instead of being skipped silently, so
 * callers can report them. Nothing is modified or deleted.
 */
export async function listBackupEntries(
  commonGitDir: string,
): Promise<BackupEntry[]> {
  const directory = getBackupDirectory(commonGitDir);

  let filenames: string[];

  try {
    filenames = await readdir(directory);
  } catch (error) {
    if (isErrno(error, 'ENOENT')) {
      return [];
    }

    throw new UndoError(
      'backup_invalid',
      `Unable to read the GitSwitch backup directory at ${directory}.`,
      { cause: error },
    );
  }

  const entries = await Promise.all(
    filenames
      .filter((filename) => filename.endsWith('.json'))
      .map(async (filename): Promise<BackupEntry> => {
        const id = filename.slice(0, -'.json'.length);
        const backupPath = path.join(directory, filename);

        try {
          const contents = await readFile(backupPath, 'utf8');
          return {
            id,
            path: backupPath,
            record: parseBackup(contents, id),
            error: null,
          };
        } catch (error) {
          return {
            id,
            path: backupPath,
            record: null,
            error:
              error instanceof UndoError
                ? error.message
                : `Backup "${id}" could not be read: ${error instanceof Error ? error.message : String(error)}.`,
          };
        }
      }),
  );

  return entries.sort((left, right) => {
    const leftTime = left.record === null ? 0 : Date.parse(left.record.createdAt);
    const rightTime =
      right.record === null ? 0 : Date.parse(right.record.createdAt);

    return rightTime - leftTime || right.id.localeCompare(left.id);
  });
}

export function backupBelongsToRepository(
  record: BackupRecord,
  context: RepositoryContext,
): boolean {
  return (
    path.resolve(record.repositoryRoot) === path.resolve(context.root) &&
    path.resolve(record.localConfigPath) ===
      path.resolve(context.localConfigPath)
  );
}

function normalizeBackupId(id: string): string {
  return id.endsWith('.json') ? id.slice(0, -'.json'.length) : id;
}

function assertSafeBackupId(id: string): void {
  if (
    id.length === 0 ||
    id.includes('/') ||
    id.includes('\\') ||
    id.includes('..') ||
    !/^[A-Za-z0-9._-]+$/.test(id)
  ) {
    throw new UndoError(
      'backup_not_found',
      `"${id}" is not a valid backup ID. Run "gitswitch undo --list" to see available backups.`,
    );
  }
}

/**
 * Resolve the backup to restore: an explicit ID, or the most recent usable
 * backup for this repository. Files that fail validation or belong to another
 * repository are never selected.
 */
export function selectBackup(
  entries: readonly BackupEntry[],
  context: RepositoryContext,
  id?: string,
): BackupEntry {
  if (id !== undefined) {
    const normalizedId = normalizeBackupId(id.trim());
    assertSafeBackupId(normalizedId);

    const entry = entries.find((candidate) => candidate.id === normalizedId);

    if (entry === undefined) {
      throw new UndoError(
        'backup_not_found',
        `No backup with ID "${normalizedId}" was found for this repository. Run "gitswitch undo --list" to see available backups.`,
      );
    }

    if (entry.record === null) {
      throw new UndoError(
        'backup_invalid',
        entry.error ?? `Backup "${normalizedId}" is not usable.`,
      );
    }

    if (!backupBelongsToRepository(entry.record, context)) {
      throw new UndoError(
        'backup_repository_mismatch',
        `Backup "${normalizedId}" was created for ${entry.record.repositoryRoot}, not for ${context.root}. It was not used.`,
      );
    }

    return entry;
  }

  const usable = entries.filter(
    (entry) =>
      entry.record !== null && backupBelongsToRepository(entry.record, context),
  );

  if (usable.length === 0) {
    const invalidCount = entries.filter((entry) => entry.record === null).length;
    const otherRepositoryCount = entries.length - invalidCount;

    if (entries.length === 0) {
      throw new UndoError(
        'backup_not_found',
        'No GitSwitch backups exist for this repository. Run "gitswitch use <profile>" to create one.',
      );
    }

    throw new UndoError(
      'backup_not_found',
      `No usable backup exists for this repository. ${entries.length} backup file${entries.length === 1 ? '' : 's'} found${invalidCount > 0 ? `, ${invalidCount} invalid` : ''}${otherRepositoryCount > 0 ? `, ${otherRepositoryCount} for a different repository path` : ''}. Run "gitswitch undo --list" for details.`,
    );
  }

  return usable[0]!;
}
