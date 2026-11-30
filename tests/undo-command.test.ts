import { readdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';

import { Command } from 'commander';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createUndoCommand } from '../src/commands/undo.js';
import { listBackupEntries } from '../src/core/backups.js';
import { getGitConfigEntries } from '../src/core/git.js';
import { inspectRepository } from '../src/core/repository.js';
import {
  applyIdentityChanges,
  getBackupDirectory,
  planIdentityChanges,
} from '../src/core/switch.js';
import type { Profile } from '../src/types/config.js';
import {
  createTestEnvironment,
  personalProfile,
  replaceLocalValue,
  seedProfiles,
  setLocalValue,
  workProfile,
  type TestEnvironment,
} from './helpers.js';

let environment: TestEnvironment;

beforeEach(async () => {
  environment = await createTestEnvironment();
  await seedProfiles([personalProfile, workProfile]);
});

afterEach(async () => {
  process.exitCode = undefined;
  vi.restoreAllMocks();
  await environment.restore();
});

function captureOutput(): {
  text: () => string;
  restore: () => void;
} {
  const lines: string[] = [];

  const log = vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => {
    lines.push(args.map(String).join(' '));
  });
  const error = vi
    .spyOn(console, 'error')
    .mockImplementation((...args: unknown[]) => {
      lines.push(args.map(String).join(' '));
    });

  return {
    text: () => lines.join('\n'),
    restore: () => {
      log.mockRestore();
      error.mockRestore();
    },
  };
}

async function runUndo(
  args: string[],
  confirm: (options: { message: string; default?: boolean }) => Promise<boolean> = async () => false,
): Promise<string> {
  const program = new Command();
  program.addCommand(
    createUndoCommand({ cwd: environment.repository, confirm }),
  );

  const output = captureOutput();
  await program.parseAsync(['undo', ...args], { from: 'user' });
  const text = output.text();
  output.restore();

  return text;
}

async function localValues(key: string): Promise<string[]> {
  const entries = await getGitConfigEntries(key, {
    cwd: environment.repository,
    scope: 'local',
  });

  return entries.map((entry) => entry.value);
}

async function useProfile(profile: Profile): Promise<void> {
  const inspection = await inspectRepository(environment.repository);

  if (inspection === null) {
    throw new Error('Expected a Git repository.');
  }

  await applyIdentityChanges(
    inspection,
    profile,
    planIdentityChanges(inspection, profile),
  );
  await new Promise((resolve) => setTimeout(resolve, 10));
}

async function backupIds(): Promise<string[]> {
  const inspection = await inspectRepository(environment.repository);
  const entries = await listBackupEntries(inspection!.context.commonGitDir);
  return entries.map((entry) => entry.id);
}

const configPath = (): string =>
  path.join(environment.repository, '.git', 'config');

describe('gitswitch undo', () => {
  it('restores the latest backup after confirmation', async () => {
    await setLocalValue(environment.repository, 'user.name', 'Old Name');
    await setLocalValue(environment.repository, 'user.email', 'old@example.com');
    await useProfile(workProfile);

    const confirm = vi.fn(async () => true);
    const text = await runUndo([], confirm);

    expect(confirm).toHaveBeenCalledWith(
      expect.objectContaining({ default: false }),
    );
    expect(text).toContain('Current identity:');
    expect(text).toContain('Restore previous identity');
    expect(text).toContain('user.email:');
    expect(text).toContain('Restored 2 keys');
    await expect(localValues('user.name')).resolves.toEqual(['Old Name']);
    await expect(localValues('user.email')).resolves.toEqual(['old@example.com']);
  });

  it('changes nothing when confirmation is declined', async () => {
    await setLocalValue(environment.repository, 'user.name', 'Old Name');
    await setLocalValue(environment.repository, 'user.email', 'old@example.com');
    await useProfile(workProfile);

    const before = await readFile(configPath(), 'utf8');
    const confirm = vi.fn(async () => false);
    const text = await runUndo([], confirm);

    expect(confirm).toHaveBeenCalledTimes(1);
    expect(text).toContain('No changes were made.');
    await expect(readFile(configPath(), 'utf8')).resolves.toBe(before);
    await expect(localValues('user.email')).resolves.toEqual([workProfile.email]);
  });

  it('does not modify anything or prompt during a dry run', async () => {
    await setLocalValue(environment.repository, 'user.name', 'Old Name');
    await setLocalValue(environment.repository, 'user.email', 'old@example.com');
    await useProfile(workProfile);

    const inspection = await inspectRepository(environment.repository);
    const backupDirectory = getBackupDirectory(inspection!.context.commonGitDir);
    const before = await readFile(configPath(), 'utf8');
    const backupsBefore = await readdir(backupDirectory);
    const confirm = vi.fn(async () => true);

    const text = await runUndo(['--dry-run'], confirm);

    expect(confirm).not.toHaveBeenCalled();
    expect(text).toContain('Changes:');
    expect(text).toContain('Confirmation required: yes');
    expect(text).toContain('Dry run: no changes were made.');
    await expect(readFile(configPath(), 'utf8')).resolves.toBe(before);
    await expect(readdir(backupDirectory)).resolves.toEqual(backupsBefore);
  });

  it('lists available backups including their identities', async () => {
    await setLocalValue(environment.repository, 'user.name', 'Old Name');
    await setLocalValue(environment.repository, 'user.email', 'old@example.com');
    await useProfile(personalProfile);
    await useProfile(workProfile);

    const ids = await backupIds();
    const confirm = vi.fn(async () => true);
    const text = await runUndo(['--list'], confirm);

    expect(confirm).not.toHaveBeenCalled();
    expect(text).toContain('GitSwitch Undo');

    for (const id of ids) {
      expect(text).toContain(id);
    }

    expect(text).toContain('Created:');
    expect(text).toContain('Repository:');
    expect(text).toContain('Profile: work');
    expect(text).toContain('Previous:');
    expect(text).toContain('Applied:');
    expect(text).toContain('No backups were deleted or modified.');
    await expect(localValues('user.email')).resolves.toEqual([workProfile.email]);
  });

  it('restores a specific older backup by ID', async () => {
    await setLocalValue(environment.repository, 'user.name', 'Old Name');
    await setLocalValue(environment.repository, 'user.email', 'old@example.com');
    await useProfile(personalProfile);
    await useProfile(workProfile);

    const ids = await backupIds();
    expect(ids).toHaveLength(2);

    const text = await runUndo(['--backup', ids[1]!], async () => true);

    expect(text).toContain(`from backup "${ids[1]}"`);
    await expect(localValues('user.name')).resolves.toEqual(['Old Name']);
    await expect(localValues('user.email')).resolves.toEqual(['old@example.com']);
  });

  it('rejects an unknown backup ID', async () => {
    await useProfile(workProfile);

    const text = await runUndo(['--backup', 'does-not-exist']);

    expect(process.exitCode).toBe(1);
    expect(text).toContain('No backup with ID "does-not-exist" was found');
    await expect(localValues('user.email')).resolves.toEqual([workProfile.email]);
  });

  it('shows the conflict and defaults to No when the identity changed', async () => {
    await setLocalValue(environment.repository, 'user.name', 'Old Name');
    await setLocalValue(environment.repository, 'user.email', 'old@example.com');
    await useProfile(workProfile);
    await replaceLocalValue(
      environment.repository,
      'user.email',
      'manual@example.com',
    );

    const confirm = vi.fn(async () => false);
    const text = await runUndo([], confirm);

    expect(confirm).toHaveBeenCalledWith(
      expect.objectContaining({
        message: expect.stringContaining('changed since it was created'),
        default: false,
      }),
    );
    expect(text).toContain('Conflict:');
    expect(text).toContain('manual@example.com');
    expect(text).toContain('No changes were made.');
    await expect(localValues('user.email')).resolves.toEqual([
      'manual@example.com',
    ]);
  });

  it('restores over a conflict when the user confirms', async () => {
    await setLocalValue(environment.repository, 'user.name', 'Old Name');
    await setLocalValue(environment.repository, 'user.email', 'old@example.com');
    await useProfile(workProfile);
    await replaceLocalValue(
      environment.repository,
      'user.email',
      'manual@example.com',
    );

    const text = await runUndo([], async () => true);

    expect(text).toContain('Restored 2 keys');
    await expect(localValues('user.email')).resolves.toEqual(['old@example.com']);
  });

  it('reports that the repository already matches the backup', async () => {
    await setLocalValue(environment.repository, 'user.name', 'Old Name');
    await setLocalValue(environment.repository, 'user.email', 'old@example.com');
    await useProfile(workProfile);
    await replaceLocalValue(environment.repository, 'user.name', 'Old Name');
    await replaceLocalValue(
      environment.repository,
      'user.email',
      'old@example.com',
    );

    const confirm = vi.fn(async () => true);
    const text = await runUndo([], confirm);

    expect(confirm).not.toHaveBeenCalled();
    expect(text).toContain('already matches the selected backup');
    await expect(localValues('user.email')).resolves.toEqual(['old@example.com']);
  });

  it('rejects a directory outside a Git repository', async () => {
    const program = new Command();
    const output = captureOutput();
    program.addCommand(
      createUndoCommand({
        cwd: environment.root,
        confirm: async () => true,
      }),
    );

    await program.parseAsync(['undo'], { from: 'user' });

    const text = output.text();
    output.restore();

    expect(process.exitCode).toBe(1);
    expect(text).toContain('Not inside a Git repository.');
  });

  it('lists corrupted backups instead of crashing', async () => {
    await useProfile(workProfile);

    const inspection = await inspectRepository(environment.repository);
    const entry = (await listBackupEntries(inspection!.context.commonGitDir))[0]!;
    await writeFile(path.join(path.dirname(entry.path), 'broken.json'), '{');

    const ids = await backupIds();
    const text = await runUndo(['--list']);

    expect(text).toContain('broken');
    expect(text).toContain('Invalid:');
    expect(ids).toHaveLength(2);
  });
});
