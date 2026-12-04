import { chmod, readFile, rm, stat } from 'node:fs/promises';
import path from 'node:path';

import { Command } from 'commander';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createCurrentCommand } from '../src/commands/current.js';
import { listBackupEntries, writeBackupRecord } from '../src/core/backups.js';
import { runDoctor } from '../src/core/doctor.js';
import { getGitConfigEntries, getGitConfigValue } from '../src/core/git.js';
import { inspectRepository, type RepositoryInspection } from '../src/core/repository.js';
import {
  buildSshCommand,
  expandHomePath,
  extractSshKeyPath,
} from '../src/core/ssh.js';
import {
  applyIdentityChanges,
  getBackupDirectory,
  planIdentityChanges,
  type SwitchBackupRecord,
} from '../src/core/switch.js';
import { applyUndo, planUndo } from '../src/core/undo.js';
import type { Profile } from '../src/types/config.js';
import { SwitchError } from '../src/utils/errors.js';
import {
  createSshKey,
  createTestEnvironment,
  personalProfile,
  replaceLocalValue,
  seedProfiles,
  setLocalValue,
  workProfile,
  type TestEnvironment,
} from './helpers.js';

let environment: TestEnvironment;
let workSshProfile: Profile;
let personalSshProfile: Profile;

beforeEach(async () => {
  environment = await createTestEnvironment();

  const workKey = await createSshKey(
    path.join(environment.root, 'ssh'),
    'id_work',
  );
  const personalKey = await createSshKey(
    path.join(environment.root, 'ssh'),
    'id_personal',
  );

  workSshProfile = { ...workProfile, label: 'work-ssh', sshKey: workKey.privateKeyPath };
  personalSshProfile = {
    ...personalProfile,
    label: 'personal-ssh',
    sshKey: personalKey.privateKeyPath,
  };

  await seedProfiles([workSshProfile, personalSshProfile]);
});

afterEach(async () => {
  process.exitCode = undefined;
  vi.restoreAllMocks();
  await environment.restore();
});

async function inspect(): Promise<RepositoryInspection> {
  const inspection = await inspectRepository(environment.repository);

  if (inspection === null) {
    throw new Error('Expected a Git repository.');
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

async function useProfile(profile: Profile): Promise<void> {
  const inspection = await inspect();
  await applyIdentityChanges(
    inspection,
    profile,
    planIdentityChanges(inspection, profile),
  );
}

async function latestBackup(): Promise<SwitchBackupRecord> {
  const inspection = await inspect();
  const entries = await listBackupEntries(inspection.context.commonGitDir);
  const record = entries[0]?.record;

  if (record === undefined || record === null) {
    throw new Error('Expected a backup record.');
  }

  return record;
}

describe('SSH command helpers', () => {
  it('builds a repository-scoped command with identities only', () => {
    expect(buildSshCommand('/home/user/.ssh/id work')).toBe(
      'ssh -i "/home/user/.ssh/id work" -o IdentitiesOnly=yes',
    );
  });

  it('expands a leading home directory', () => {
    expect(expandHomePath('~/.ssh/id_work')).not.toContain('~');
  });

  it('extracts a quoted or unquoted key path', () => {
    expect(
      extractSshKeyPath('ssh -i "/tmp/my key" -o IdentitiesOnly=yes'),
    ).toBe('/tmp/my key');
    expect(extractSshKeyPath("ssh -i '/tmp/key'")).toBe('/tmp/key');
    expect(extractSshKeyPath('ssh -i /tmp/key -o IdentitiesOnly=yes')).toBe(
      '/tmp/key',
    );
    expect(extractSshKeyPath('ssh -o IdentitiesOnly=yes')).toBeNull();
    expect(extractSshKeyPath(null)).toBeNull();
  });
});

describe('gitswitch use with SSH', () => {
  it('writes the identity and the selected SSH key to repository configuration', async () => {
    await useProfile(workSshProfile);

    await expect(localValues('user.name')).resolves.toEqual([workProfile.name]);
    await expect(localValues('user.email')).resolves.toEqual([workProfile.email]);
    await expect(localValues('core.sshCommand')).resolves.toEqual([
      buildSshCommand(workSshProfile.sshKey!),
    ]);
    await expect(
      getGitConfigValue('core.sshCommand', 'global', environment.repository),
    ).resolves.toBeNull();

    const record = await latestBackup();
    expect(record.keys['core.sshCommand']).toEqual({
      present: false,
      values: [],
    });
    expect(record.applied['core.sshCommand']).toBe(
      buildSshCommand(workSshProfile.sshKey!),
    );
  });

  it('switches between work and personal SSH identities', async () => {
    await useProfile(workSshProfile);
    await useProfile(personalSshProfile);

    await expect(localValues('user.email')).resolves.toEqual([
      personalProfile.email,
    ]);
    await expect(localValues('core.sshCommand')).resolves.toEqual([
      buildSshCommand(personalSshProfile.sshKey!),
    ]);

    const record = await latestBackup();
    expect(record.keys['core.sshCommand']?.values).toEqual([
      buildSshCommand(workSshProfile.sshKey!),
    ]);
  });

  it('leaves SSH configuration untouched for profiles without a key', async () => {
    await setLocalValue(
      environment.repository,
      'core.sshCommand',
      buildSshCommand(workSshProfile.sshKey!),
    );

    await useProfile(personalProfile);

    await expect(localValues('core.sshCommand')).resolves.toEqual([
      buildSshCommand(workSshProfile.sshKey!),
    ]);

    const record = await latestBackup();
    expect(record.keys['core.sshCommand']).toBeUndefined();
    expect(record.applied['core.sshCommand']).toBeUndefined();
  });

  it('refuses a missing SSH key before writing anything', async () => {
    const missingProfile: Profile = {
      ...workProfile,
      label: 'missing-key',
      sshKey: path.join(environment.root, 'ssh', 'does-not-exist'),
    };

    const inspection = await inspect();
    const changes = planIdentityChanges(inspection, missingProfile);
    const error = await applyIdentityChanges(
      inspection,
      missingProfile,
      changes,
    ).catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(SwitchError);
    expect((error as SwitchError).code).toBe('unsafe_configuration');
    expect((error as SwitchError).message).toContain('does not exist');
    await expect(localValues('core.sshCommand')).resolves.toEqual([]);
    await expect(localValues('user.name')).resolves.toEqual([]);
    await expect(
      stat(getBackupDirectory(inspection.context.commonGitDir)),
    ).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('reports no changes when identity and SSH already match', async () => {
    await useProfile(workSshProfile);
    const inspection = await inspect();

    expect(planIdentityChanges(inspection, workSshProfile)).toEqual([]);
  });

  it('keeps reading backups created before SSH support', async () => {
    const inspection = await inspect();
    const legacy: SwitchBackupRecord = {
      version: 1,
      operation: 'use',
      createdAt: new Date().toISOString(),
      profile: 'legacy',
      repositoryRoot: inspection.context.root,
      gitDir: inspection.context.gitDir,
      localConfigPath: inspection.context.localConfigPath,
      keys: { 'user.name': { present: true, values: ['Old Name'] } },
      applied: { 'user.name': workProfile.name },
    };

    await writeBackupRecord(legacy, inspection.context.commonGitDir);
    const entries = await listBackupEntries(inspection.context.commonGitDir);

    expect(entries[0]?.record).toEqual(legacy);
  });
});

describe('gitswitch undo with SSH', () => {
  it('restores the previous SSH command', async () => {
    await setLocalValue(environment.repository, 'user.name', 'Old Name');
    await setLocalValue(environment.repository, 'user.email', 'old@example.com');
    await setLocalValue(
      environment.repository,
      'core.sshCommand',
      buildSshCommand(personalSshProfile.sshKey!),
    );
    await useProfile(workSshProfile);

    const inspection = await inspect();
    await applyUndo(inspection, await planUndo(inspection, await latestBackup()));

    await expect(localValues('user.name')).resolves.toEqual(['Old Name']);
    await expect(localValues('core.sshCommand')).resolves.toEqual([
      buildSshCommand(personalSshProfile.sshKey!),
    ]);
  });

  it('removes the SSH command when none existed before', async () => {
    await useProfile(workSshProfile);

    const inspection = await inspect();
    await applyUndo(inspection, await planUndo(inspection, await latestBackup()));

    await expect(localValues('core.sshCommand')).resolves.toEqual([]);
    await expect(localValues('user.name')).resolves.toEqual([]);
  });

  it('detects a manually changed SSH command as a conflict', async () => {
    await useProfile(workSshProfile);
    await replaceLocalValue(
      environment.repository,
      'core.sshCommand',
      buildSshCommand(personalSshProfile.sshKey!),
    );

    const inspection = await inspect();
    const plan = await planUndo(inspection, await latestBackup());

    expect(plan.conflicts.map((change) => change.key)).toEqual([
      'core.sshCommand',
    ]);
  });
});

describe('gitswitch current with SSH', () => {
  it('displays the active SSH key from repository configuration', async () => {
    await useProfile(workSshProfile);

    const lines: string[] = [];
    const log = vi
      .spyOn(console, 'log')
      .mockImplementation((...args: unknown[]) => {
        lines.push(args.map(String).join(' '));
      });

    try {
      const program = new Command();
      program.addCommand(
        createCurrentCommand({ cwd: environment.repository }),
      );
      await program.parseAsync(['current'], { from: 'user' });
    } finally {
      log.mockRestore();
    }

    const text = lines.join('\n');
    expect(text).toContain('SSH identity:');
    expect(text).toContain(workSshProfile.sshKey!);
    expect(text).toContain('repository-local configuration');
  });
});

describe('gitswitch doctor with SSH', () => {
  it('validates the configured SSH key and profile association', async () => {
    await useProfile(workSshProfile);

    const report = await runDoctor(environment.repository);
    const labels = report.sections
      .flatMap((section) => section.checks)
      .map((check) => check.label)
      .join('\n');

    expect(labels).toContain('Repository SSH key found.');
    expect(labels).toContain('SSH command comes from repository-local configuration.');
    expect(labels).toContain('SSH command matches profile: work-ssh.');
    expect(report.errors).toBe(0);
  });

  it('reports a configured SSH key that disappeared', async () => {
    await useProfile(workSshProfile);
    await rm(workSshProfile.sshKey!);

    const report = await runDoctor(environment.repository);
    const labels = report.sections
      .flatMap((section) => section.checks)
      .map((check) => check.label)
      .join('\n');

    expect(labels).toContain(
      'The SSH key selected by the repository configuration is missing.',
    );
    expect(report.errors).toBeGreaterThan(0);
  });

  it('warns about a profile that references a missing SSH key', async () => {
    await seedProfiles(
      [
        {
          ...workProfile,
          label: 'stale',
          sshKey: path.join(environment.root, 'ssh', 'gone'),
        },
      ],
      { overwrite: true },
    );

    const report = await runDoctor(environment.repository);
    const labels = report.sections
      .flatMap((section) => section.checks)
      .map((check) => check.label)
      .join('\n');

    expect(labels).toContain('references a missing SSH key');
    expect(report.errors).toBe(0);
    expect(report.warnings).toBeGreaterThan(0);
  });

  it('warns when the SSH key permissions are too open', async () => {
    await useProfile(workSshProfile);
    const keyPath = workSshProfile.sshKey!;
    await rm(`${keyPath}.pub`);
    await chmod(keyPath, 0o644);

    const report = await runDoctor(environment.repository);
    const labels = report.sections
      .flatMap((section) => section.checks)
      .map((check) => check.label)
      .join('\n');

    expect(labels).toContain('Repository SSH key permissions are too open.');
    expect(report.errors).toBe(0);
  });
});

describe('SSH backup records', () => {
  it('records the previous SSH command in the backup file', async () => {
    await setLocalValue(
      environment.repository,
      'core.sshCommand',
      'ssh -i /tmp/old-key',
    );
    await useProfile(workSshProfile);

    const inspection = await inspect();
    const entries = await listBackupEntries(inspection.context.commonGitDir);
    const backupPath = entries[0]!.path;
    const record = JSON.parse(
      await readFile(backupPath, 'utf8'),
    ) as SwitchBackupRecord;

    expect(record.keys['core.sshCommand']).toEqual({
      present: true,
      values: ['ssh -i /tmp/old-key'],
    });
    expect(record.applied['core.sshCommand']).toBe(
      buildSshCommand(workSshProfile.sshKey!),
    );
  });
});
