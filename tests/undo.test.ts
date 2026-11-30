import { mkdir, readdir, writeFile } from 'node:fs/promises';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { listBackupEntries, selectBackup, writeBackupRecord } from '../src/core/backups.js';
import {
  getEffectiveGitConfigValue,
  getGitConfigEntries,
  getGitConfigValue,
} from '../src/core/git.js';
import {
  inspectRepository,
  type RepositoryInspection,
} from '../src/core/repository.js';
import {
  applyIdentityChanges,
  getBackupDirectory,
  planIdentityChanges,
  writeLocalKeyValues,
} from '../src/core/switch.js';
import { applyUndo, planUndo } from '../src/core/undo.js';
import type { BackupRecord } from '../src/types/backups.js';
import { UndoError } from '../src/utils/errors.js';
import {
  createTestEnvironment,
  personalProfile,
  replaceLocalValue,
  seedProfiles,
  setLocalValue,
  workProfile,
  writeIdentityFile,
  type TestEnvironment,
} from './helpers.js';

let environment: TestEnvironment;

beforeEach(async () => {
  environment = await createTestEnvironment();
  await seedProfiles([personalProfile, workProfile]);
});

afterEach(async () => {
  await environment.restore();
});

async function inspect(): Promise<RepositoryInspection> {
  const inspection = await inspectRepository(environment.repository);

  if (inspection === null) {
    throw new Error('Expected the test directory to be a Git repository.');
  }

  return inspection;
}

async function localValues(key: string): Promise<string[]> {
  const entries = await getGitConfigEntries(key, {
    cwd: environment.repository,
    scope: 'local',
  });

  return entries.map((entry) => entry.value);
}

async function useProfile(profile: typeof workProfile): Promise<void> {
  const inspection = await inspect();
  const changes = planIdentityChanges(inspection, profile);
  await applyIdentityChanges(inspection, profile, changes);
}

async function latestRecord(): Promise<BackupRecord> {
  const inspection = await inspect();
  const entries = await listBackupEntries(inspection.context.commonGitDir);
  const record = entries[0]?.record;

  if (record === undefined || record === null) {
    throw new Error('Expected a backup record to exist.');
  }

  return record;
}

async function errorOf(
  action: () => Promise<unknown> | unknown,
): Promise<UndoError> {
  try {
    await action();
  } catch (caught) {
    expect(caught).toBeInstanceOf(UndoError);
    return caught as UndoError;
  }

  throw new Error('Expected the operation to fail with an UndoError.');
}

describe('planUndo and applyUndo', () => {
  it('restores a previous repository-local identity', async () => {
    await setLocalValue(environment.repository, 'user.name', 'Old Name');
    await setLocalValue(environment.repository, 'user.email', 'old@example.com');
    await useProfile(workProfile);

    const inspection = await inspect();
    const plan = await planUndo(inspection, await latestRecord());

    expect(plan.conflicts).toEqual([]);
    expect(plan.changes.map((change) => change.key)).toEqual([
      'user.name',
      'user.email',
    ]);

    await applyUndo(inspection, plan);

    await expect(localValues('user.name')).resolves.toEqual(['Old Name']);
    await expect(localValues('user.email')).resolves.toEqual(['old@example.com']);
  });

  it('restores previously absent keys as absent', async () => {
    await writeIdentityFile(
      environment.globalConfigPath,
      personalProfile.name,
      personalProfile.email,
    );
    await useProfile(workProfile);

    const inspection = await inspect();
    const plan = await planUndo(inspection, await latestRecord());

    expect(plan.changes[0]?.restore).toEqual([]);

    await applyUndo(inspection, plan);

    await expect(localValues('user.name')).resolves.toEqual([]);
    await expect(localValues('user.email')).resolves.toEqual([]);
    await expect(
      getEffectiveGitConfigValue('user.email', environment.repository),
    ).resolves.toBe(personalProfile.email);
  });

  it('restores multiple previous values in order', async () => {
    await setLocalValue(
      environment.repository,
      'user.name',
      'First Name',
      'Second Name',
    );
    await setLocalValue(environment.repository, 'user.email', 'old@example.com');
    await useProfile(workProfile);

    const inspection = await inspect();
    const plan = await planUndo(inspection, await latestRecord());
    await applyUndo(inspection, plan);

    await expect(localValues('user.name')).resolves.toEqual([
      'First Name',
      'Second Name',
    ]);
    await expect(localValues('user.email')).resolves.toEqual(['old@example.com']);
  });

  it('preserves unrelated repository-local configuration', async () => {
    await setLocalValue(environment.repository, 'user.name', 'Old Name');
    await setLocalValue(environment.repository, 'user.email', 'old@example.com');
    await setLocalValue(environment.repository, 'alias.st', 'status');
    await setLocalValue(
      environment.repository,
      'remote.origin.url',
      'git@example.com:repo.git',
    );
    await useProfile(workProfile);

    const inspection = await inspect();
    await applyUndo(inspection, await planUndo(inspection, await latestRecord()));

    await expect(
      getGitConfigValue('alias.st', 'local', environment.repository),
    ).resolves.toBe('status');
    await expect(
      getGitConfigValue('remote.origin.url', 'local', environment.repository),
    ).resolves.toBe('git@example.com:repo.git');
    await expect(localValues('user.email')).resolves.toEqual(['old@example.com']);
  });

  it('detects configuration changed after the backup and refuses by default', async () => {
    await setLocalValue(environment.repository, 'user.name', 'Old Name');
    await setLocalValue(environment.repository, 'user.email', 'old@example.com');
    await useProfile(workProfile);
    await replaceLocalValue(
      environment.repository,
      'user.email',
      'manual@example.com',
    );

    const inspection = await inspect();
    const plan = await planUndo(inspection, await latestRecord());

    expect(plan.conflicts.map((conflict) => conflict.key)).toEqual(['user.email']);

    const error = await errorOf(() => applyUndo(inspection, plan));

    expect(error.code).toBe('conflict');
    await expect(localValues('user.name')).resolves.toEqual([workProfile.name]);
    await expect(localValues('user.email')).resolves.toEqual(['manual@example.com']);
  });

  it('restores over conflicting changes only when explicitly allowed', async () => {
    await setLocalValue(environment.repository, 'user.name', 'Old Name');
    await setLocalValue(environment.repository, 'user.email', 'old@example.com');
    await useProfile(workProfile);
    await replaceLocalValue(
      environment.repository,
      'user.email',
      'manual@example.com',
    );

    const inspection = await inspect();
    const plan = await planUndo(inspection, await latestRecord());

    await applyUndo(inspection, plan, { allowConflicts: true });

    await expect(localValues('user.name')).resolves.toEqual(['Old Name']);
    await expect(localValues('user.email')).resolves.toEqual(['old@example.com']);
  });

  it('rolls back every restored key when a restore fails', async () => {
    await setLocalValue(environment.repository, 'user.name', 'Old Name');
    await setLocalValue(environment.repository, 'user.email', 'old@example.com');
    await setLocalValue(environment.repository, 'alias.st', 'status');
    await useProfile(workProfile);

    const inspection = await inspect();
    const plan = await planUndo(inspection, await latestRecord());

    const error = await errorOf(
      () =>
        applyUndo(inspection, plan, {
          restoreKey: async (key, values, cwd) => {
            if (key === 'user.email') {
              throw new Error('simulated restore failure');
            }

            await writeLocalKeyValues(key, values, cwd);
          },
        }),
    );

    expect(error.code).toBe('restore_failed');
    expect(error.message).toContain('previous repository identity was restored');
    await expect(localValues('user.name')).resolves.toEqual([workProfile.name]);
    await expect(localValues('user.email')).resolves.toEqual([workProfile.email]);
    await expect(
      getGitConfigValue('alias.st', 'local', environment.repository),
    ).resolves.toBe('status');
  });

  it('does nothing when the repository already matches the backup', async () => {
    await setLocalValue(environment.repository, 'user.name', 'Old Name');
    await setLocalValue(environment.repository, 'user.email', 'old@example.com');
    await useProfile(workProfile);
    await replaceLocalValue(environment.repository, 'user.name', 'Old Name');
    await replaceLocalValue(
      environment.repository,
      'user.email',
      'old@example.com',
    );

    const inspection = await inspect();
    const record = await latestRecord();
    const error = await errorOf(() => planUndo(inspection, record));

    expect(error.code).toBe('nothing_to_restore');
  });
});

describe('backup selection', () => {
  it('rejects a backup created for another repository', async () => {
    await setLocalValue(environment.repository, 'user.name', 'Old Name');
    await useProfile(workProfile);

    const inspection = await inspect();
    const entries = await listBackupEntries(inspection.context.commonGitDir);
    const original = entries[0]!;
    const foreign: BackupRecord = {
      ...original.record!,
      repositoryRoot: '/somewhere/else',
    };

    await writeBackupRecord(foreign, inspection.context.commonGitDir);

    const updated = await listBackupEntries(inspection.context.commonGitDir);
    const foreignEntry = updated.find(
      (entry) => entry.record?.repositoryRoot === '/somewhere/else',
    );

    expect(foreignEntry).toBeDefined();

    const error = await errorOf(() =>
      selectBackup(updated, inspection.context, foreignEntry!.id),
    );

    expect(error.code).toBe('backup_repository_mismatch');
  });

  it('rejects corrupted backup files when selected explicitly', async () => {
    const inspection = await inspect();
    const directory = getBackupDirectory(inspection.context.commonGitDir);
    await mkdir(directory, { recursive: true });
    await writeFile(path.join(directory, 'broken.json'), 'not json', 'utf8');

    const entries = await listBackupEntries(inspection.context.commonGitDir);

    expect(entries[0]?.record).toBeNull();
    expect(entries[0]?.error).toContain('not valid JSON');

    const error = await errorOf(() =>
      selectBackup(entries, inspection.context, 'broken'),
    );

    expect(error.code).toBe('backup_invalid');
  });

  it('rejects backups with an unsupported version', async () => {
    const inspection = await inspect();
    const directory = getBackupDirectory(inspection.context.commonGitDir);
    await mkdir(directory, { recursive: true });
    await writeFile(
      path.join(directory, 'future.json'),
      JSON.stringify({ version: 2 }),
      'utf8',
    );

    const entries = await listBackupEntries(inspection.context.commonGitDir);

    expect(entries[0]?.error).toContain('unsupported version 2');
  });

  it('ignores unreadable files when selecting the latest backup', async () => {
    await setLocalValue(environment.repository, 'user.name', 'Old Name');
    await useProfile(workProfile);

    const inspection = await inspect();
    const directory = getBackupDirectory(inspection.context.commonGitDir);
    await writeFile(path.join(directory, 'broken.json'), '{', 'utf8');

    const entries = await listBackupEntries(inspection.context.commonGitDir);
    const selected = selectBackup(entries, inspection.context);

    expect(selected.record?.profile).toBe('work');
    await expect(readdir(directory)).resolves.toEqual(
      expect.arrayContaining(['broken.json']),
    );
  });
});
