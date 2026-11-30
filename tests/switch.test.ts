import { readdir, readFile, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';

import { execa } from 'execa';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { getGitConfigEntries, getGitConfigValue, setLocalGitConfigValue } from '../src/core/git.js';
import { inspectRepository, type RepositoryInspection } from '../src/core/repository.js';
import {
  applyIdentityChanges,
  getBackupDirectory,
  planIdentityChanges,
  type SwitchBackupRecord,
} from '../src/core/switch.js';
import { SwitchError } from '../src/utils/errors.js';
import {
  createTestEnvironment,
  personalProfile,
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

describe('inspectRepository', () => {
  it('returns null outside a Git repository', async () => {
    await expect(inspectRepository(environment.root)).resolves.toBeNull();
  });

  it('reports a globally inherited identity without blocking', async () => {
    await writeIdentityFile(
      environment.globalConfigPath,
      'Personal User',
      'personal@example.com',
    );

    const inspection = await inspect();

    expect(inspection.blockingIssues).toEqual([]);
    expect(inspection.name.effective?.scope).toBe('global');
    expect(inspection.name.effective?.value).toBe('Personal User');
    expect(inspection.name.local).toEqual([]);
    expect(inspection.email.effective?.value).toBe('personal@example.com');
    expect(inspection.email.local).toEqual([]);
  });
});

describe('applyIdentityChanges', () => {
  it('writes repository-local identity when none exists and leaves global/system untouched', async () => {
    await writeIdentityFile(
      environment.globalConfigPath,
      'Personal User',
      'personal@example.com',
    );
    await writeIdentityFile(
      environment.systemConfigPath,
      'System User',
      'system@example.com',
    );

    const globalBefore = await readFile(environment.globalConfigPath, 'utf8');
    const systemBefore = await readFile(environment.systemConfigPath, 'utf8');
    const inspection = await inspect();
    const changes = planIdentityChanges(inspection, workProfile);

    expect(changes.map((change) => change.key)).toEqual([
      'user.name',
      'user.email',
    ]);
    expect(changes[0]?.currentEffective).toBe('Personal User');

    const { backupPath } = await applyIdentityChanges(
      inspection,
      workProfile,
      changes,
    );

    await expect(localValues('user.name')).resolves.toEqual([workProfile.name]);
    await expect(localValues('user.email')).resolves.toEqual([
      workProfile.email,
    ]);
    await expect(
      readFile(environment.globalConfigPath, 'utf8'),
    ).resolves.toBe(globalBefore);
    await expect(
      readFile(environment.systemConfigPath, 'utf8'),
    ).resolves.toBe(systemBefore);

    const record = JSON.parse(
      await readFile(backupPath, 'utf8'),
    ) as SwitchBackupRecord;

    expect(record.operation).toBe('use');
    expect(record.profile).toBe('work');
    expect(record.repositoryRoot).toBe(inspection.context.root);
    expect(record.keys).toEqual({
      'user.name': { present: false, values: [] },
      'user.email': { present: false, values: [] },
    });
    expect(record.applied).toEqual({
      'user.name': workProfile.name,
      'user.email': workProfile.email,
    });
  });

  it('replaces an existing repository-local identity', async () => {
    await setLocalValue(environment.repository, 'user.name', 'Old Name');
    await setLocalValue(
      environment.repository,
      'user.email',
      'old@example.com',
    );

    const inspection = await inspect();
    const changes = planIdentityChanges(inspection, workProfile);

    expect(changes[0]?.currentLocal).toEqual(['Old Name']);

    const { backupPath } = await applyIdentityChanges(
      inspection,
      workProfile,
      changes,
    );

    await expect(localValues('user.name')).resolves.toEqual([workProfile.name]);
    await expect(localValues('user.email')).resolves.toEqual([
      workProfile.email,
    ]);

    const record = JSON.parse(
      await readFile(backupPath, 'utf8'),
    ) as SwitchBackupRecord;

    expect(record.keys['user.name']).toEqual({
      present: true,
      values: ['Old Name'],
    });
    expect(record.keys['user.email']).toEqual({
      present: true,
      values: ['old@example.com'],
    });
  });

  it('handles multiple existing local values and records all of them', async () => {
    await setLocalValue(
      environment.repository,
      'user.name',
      'First Name',
      'Second Name',
    );
    await setLocalValue(
      environment.repository,
      'user.email',
      workProfile.email,
    );

    const inspection = await inspect();
    const changes = planIdentityChanges(inspection, workProfile);

    expect(changes.map((change) => change.key)).toEqual(['user.name']);
    expect(changes[0]?.currentLocal).toEqual(['First Name', 'Second Name']);

    const { backupPath } = await applyIdentityChanges(
      inspection,
      workProfile,
      changes,
    );

    await expect(localValues('user.name')).resolves.toEqual([workProfile.name]);

    const record = JSON.parse(
      await readFile(backupPath, 'utf8'),
    ) as SwitchBackupRecord;

    expect(record.keys['user.name']?.values).toEqual([
      'First Name',
      'Second Name',
    ]);
    expect(record.keys['user.email']).toBeUndefined();
  });

  it('preserves unrelated repository-local configuration', async () => {
    await execa('git', ['config', '--local', 'alias.st', 'status'], {
      cwd: environment.repository,
    });
    await execa(
      'git',
      ['config', '--local', 'remote.origin.url', 'git@example.com:repo.git'],
      { cwd: environment.repository },
    );
    await setLocalValue(
      environment.repository,
      'user.email',
      'old@example.com',
    );

    const inspection = await inspect();
    const changes = planIdentityChanges(inspection, workProfile);
    await applyIdentityChanges(inspection, workProfile, changes);

    await expect(
      getGitConfigValue('alias.st', 'local', environment.repository),
    ).resolves.toBe('status');
    await expect(
      getGitConfigValue('remote.origin.url', 'local', environment.repository),
    ).resolves.toBe('git@example.com:repo.git');
    await expect(localValues('user.email')).resolves.toEqual([
      workProfile.email,
    ]);
  });

  it('refuses to write when the repository configuration changed after inspection', async () => {
    await setLocalValue(
      environment.repository,
      'user.name',
      'Original Name',
    );

    const inspection = await inspect();
    const changes = planIdentityChanges(inspection, workProfile);

    await execa('git', ['config', '--local', 'alias.st', 'status'], {
      cwd: environment.repository,
    });

    const error = await applyIdentityChanges(
      inspection,
      workProfile,
      changes,
    ).catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(SwitchError);
    expect((error as SwitchError).code).toBe('config_changed');
    await expect(localValues('user.name')).resolves.toEqual(['Original Name']);
    await expect(localValues('user.email')).resolves.toEqual([]);

    const backupDirectory = getBackupDirectory(
      inspection.context.commonGitDir,
    );
    await expect(stat(backupDirectory)).rejects.toMatchObject({
      code: 'ENOENT',
    });
  });

  it('rolls back modified keys after a simulated write failure', async () => {
    await setLocalValue(environment.repository, 'user.name', 'Original Name');
    await setLocalValue(
      environment.repository,
      'user.email',
      'original@example.com',
    );
    await execa('git', ['config', '--local', 'alias.st', 'status'], {
      cwd: environment.repository,
    });

    const inspection = await inspect();
    const changes = planIdentityChanges(inspection, workProfile);

    const error = await applyIdentityChanges(inspection, workProfile, changes, {
      writeValue: async (key, value, cwd) => {
        if (key === 'user.email') {
          throw new Error('simulated write failure');
        }

        await setLocalGitConfigValue(key, value, cwd);
      },
    }).catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(SwitchError);
    expect((error as SwitchError).code).toBe('apply_failed');
    expect((error as SwitchError).message).toContain('was restored');

    await expect(localValues('user.name')).resolves.toEqual(['Original Name']);
    await expect(localValues('user.email')).resolves.toEqual([
      'original@example.com',
    ]);
    await expect(
      getGitConfigValue('alias.st', 'local', environment.repository),
    ).resolves.toBe('status');

    const backupDirectory = getBackupDirectory(
      inspection.context.commonGitDir,
    );
    const backupFiles = await readdir(backupDirectory);
    expect(backupFiles).toHaveLength(1);

    const record = JSON.parse(
      await readFile(path.join(backupDirectory, backupFiles[0]!), 'utf8'),
    ) as SwitchBackupRecord;

    expect(record.keys['user.name']).toEqual({
      present: true,
      values: ['Original Name'],
    });
    expect(record.keys['user.email']).toEqual({
      present: true,
      values: ['original@example.com'],
    });
  });
});

describe('unsafe configuration origins', () => {
  it('refuses when the effective identity comes from an included file', async () => {
    const includedPath = path.join(
      environment.repository,
      '.git',
      'included.gitconfig',
    );

    await writeFile(
      includedPath,
      '[user]\n\temail = included@example.com\n',
      'utf8',
    );
    await writeFile(
      path.join(environment.repository, '.git', 'config'),
      `[include]\n\tpath = ${includedPath}\n`,
      { encoding: 'utf8', flag: 'a' },
    );

    const inspection = await inspect();

    expect(
      inspection.blockingIssues.some((issue) =>
        issue.includes('included configuration'),
      ),
    ).toBe(true);
  });

  it('refuses when worktree-specific configuration overrides the identity', async () => {
    await execa(
      'git',
      ['config', '--local', 'extensions.worktreeConfig', 'true'],
      { cwd: environment.repository },
    );
    await execa(
      'git',
      ['config', '--worktree', 'user.name', 'Worktree User'],
      { cwd: environment.repository },
    );

    const inspection = await inspect();

    expect(inspection.name.effective?.scope).toBe('worktree');
    expect(
      inspection.blockingIssues.some((issue) =>
        issue.includes('worktree-specific configuration'),
      ),
    ).toBe(true);
  });

  it('refuses command-scope environment overrides', async () => {
    process.env.GIT_CONFIG_COUNT = '1';
    process.env.GIT_CONFIG_KEY_0 = 'user.name';
    process.env.GIT_CONFIG_VALUE_0 = 'Environment User';

    try {
      const inspection = await inspect();

      expect(
        inspection.blockingIssues.some((issue) =>
          issue.includes('GIT_CONFIG_COUNT'),
        ),
      ).toBe(true);
    } finally {
      delete process.env.GIT_CONFIG_COUNT;
      delete process.env.GIT_CONFIG_KEY_0;
      delete process.env.GIT_CONFIG_VALUE_0;
    }
  });

  it('refuses GIT_CONFIG redirection', async () => {
    process.env.GIT_CONFIG = path.join(environment.root, 'redirected.gitconfig');

    try {
      const inspection = await inspect();

      expect(
        inspection.blockingIssues.some((issue) =>
          issue.includes('GIT_CONFIG environment variable'),
        ),
      ).toBe(true);
    } finally {
      delete process.env.GIT_CONFIG;
    }
  });
});
