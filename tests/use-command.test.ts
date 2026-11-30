import { readFile, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';

import { Command } from 'commander';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createUseCommand } from '../src/commands/use.js';
import { getGitConfigEntries } from '../src/core/git.js';
import { inspectRepository } from '../src/core/repository.js';
import { getBackupDirectory } from '../src/core/switch.js';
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

async function runUse(
  args: string[],
  confirm: (options: { message: string; default?: boolean }) => Promise<boolean> = async () => false,
): Promise<void> {
  const program = new Command();
  program.addCommand(
    createUseCommand({ cwd: environment.repository, confirm }),
  );
  await program.parseAsync(['use', ...args], { from: 'user' });
}

async function localValues(key: string): Promise<string[]> {
  const entries = await getGitConfigEntries(key, {
    cwd: environment.repository,
    scope: 'local',
  });

  return entries.map((entry) => entry.value);
}

describe('gitswitch use', () => {
  it('applies the selected profile after confirmation', async () => {
    await writeIdentityFile(
      environment.globalConfigPath,
      'Personal User',
      'personal@example.com',
    );

    const confirm = vi.fn(async () => true);
    const output = captureOutput();

    await runUse(['work'], confirm);
    const text = output.text();
    output.restore();

    expect(confirm).toHaveBeenCalledWith(
      expect.objectContaining({ default: false }),
    );
    expect(text).toContain('Current identity:');
    expect(text).toContain('Proposed identity (work):');
    expect(text).toContain('Applied profile');
    await expect(localValues('user.name')).resolves.toEqual([workProfile.name]);
    await expect(localValues('user.email')).resolves.toEqual([
      workProfile.email,
    ]);
  });

  it('changes nothing when confirmation is declined', async () => {
    await setLocalValue(environment.repository, 'user.name', 'Old Name');
    await setLocalValue(
      environment.repository,
      'user.email',
      'old@example.com',
    );

    const configPath = path.join(environment.repository, '.git', 'config');
    const before = await readFile(configPath, 'utf8');
    const inspection = await inspectRepository(environment.repository);
    const confirm = vi.fn(async () => false);
    const output = captureOutput();

    await runUse(['work'], confirm);
    const text = output.text();
    output.restore();

    expect(confirm).toHaveBeenCalledTimes(1);
    expect(text).toContain('No changes were made.');
    await expect(readFile(configPath, 'utf8')).resolves.toBe(before);
    await expect(localValues('user.name')).resolves.toEqual(['Old Name']);
    await expect(localValues('user.email')).resolves.toEqual([
      'old@example.com',
    ]);

    await expect(
      stat(getBackupDirectory(inspection!.context.commonGitDir)),
    ).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('does not modify configuration during a dry run', async () => {
    await setLocalValue(environment.repository, 'user.name', 'Old Name');

    const configPath = path.join(environment.repository, '.git', 'config');
    const before = await readFile(configPath, 'utf8');
    const inspection = await inspectRepository(environment.repository);
    const confirm = vi.fn(async () => true);
    const output = captureOutput();

    await runUse(['work', '--dry-run'], confirm);
    const text = output.text();
    output.restore();

    expect(confirm).not.toHaveBeenCalled();
    expect(text).toContain('Changes:');
    expect(text).toContain('Confirmation required: yes');
    expect(text).toContain('Dry run: no changes were made.');
    await expect(readFile(configPath, 'utf8')).resolves.toBe(before);
    await expect(localValues('user.name')).resolves.toEqual(['Old Name']);

    await expect(
      stat(getBackupDirectory(inspection!.context.commonGitDir)),
    ).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('reports that no changes are needed when the identity already matches', async () => {
    await setLocalValue(environment.repository, 'user.name', workProfile.name);
    await setLocalValue(environment.repository, 'user.email', workProfile.email);

    const confirm = vi.fn(async () => true);
    const output = captureOutput();

    await runUse(['work'], confirm);
    const text = output.text();
    output.restore();

    expect(confirm).not.toHaveBeenCalled();
    expect(text).toContain('already uses the');
    expect(text).toContain('No changes are needed.');
    await expect(localValues('user.name')).resolves.toEqual([workProfile.name]);
  });

  it('treats a matching inherited identity as already applied', async () => {
    await writeIdentityFile(
      environment.globalConfigPath,
      workProfile.name,
      workProfile.email,
    );

    const confirm = vi.fn(async () => true);
    const output = captureOutput();

    await runUse(['work'], confirm);
    const text = output.text();
    output.restore();

    expect(confirm).not.toHaveBeenCalled();
    expect(text).toContain('No changes are needed.');
    await expect(localValues('user.name')).resolves.toEqual([]);
    await expect(localValues('user.email')).resolves.toEqual([]);
  });

  it('rejects an unknown profile and lists available profiles', async () => {
    const output = captureOutput();

    await runUse(['missing']);

    const text = output.text();
    output.restore();

    expect(process.exitCode).toBe(1);
    expect(text).toContain('Profile "missing" was not found.');
    expect(text).toContain('Available profiles: personal, work.');
    await expect(localValues('user.name')).resolves.toEqual([]);
  });

  it('rejects a directory outside a Git repository', async () => {
    const program = new Command();
    const output = captureOutput();

    program.addCommand(
      createUseCommand({ cwd: environment.root, confirm: async () => true }),
    );
    await program.parseAsync(['use', 'work'], { from: 'user' });

    const text = output.text();
    output.restore();

    expect(process.exitCode).toBe(1);
    expect(text).toContain('Not inside a Git repository.');
  });

  it('reports no changes needed when a matching identity comes from an include', async () => {
    const includedPath = path.join(
      environment.repository,
      '.git',
      'included.gitconfig',
    );

    await writeIdentityFile(
      environment.globalConfigPath,
      workProfile.name,
      'personal@example.com',
    );
    await writeFile(
      includedPath,
      `[user]\n\temail = ${workProfile.email}\n`,
      'utf8',
    );
    await writeFile(
      path.join(environment.repository, '.git', 'config'),
      `[include]\n\tpath = ${includedPath}\n`,
      { encoding: 'utf8', flag: 'a' },
    );

    const confirm = vi.fn(async () => true);
    const output = captureOutput();

    await runUse(['work'], confirm);

    const text = output.text();
    output.restore();

    expect(process.exitCode).toBeUndefined();
    expect(confirm).not.toHaveBeenCalled();
    expect(text).toContain('No changes are needed.');
    expect(text).not.toContain('cannot safely modify');
  });

  it('refuses ambiguous included configuration before prompting', async () => {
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

    const confirm = vi.fn(async () => true);
    const output = captureOutput();

    await runUse(['work'], confirm);

    const text = output.text();
    output.restore();

    expect(process.exitCode).toBe(1);
    expect(confirm).not.toHaveBeenCalled();
    expect(text).toContain('cannot safely modify this repository');
    expect(text).toContain('included configuration');
    expect(text).toContain('No changes were made.');
    await expect(localValues('user.name')).resolves.toEqual([]);
  });
});
