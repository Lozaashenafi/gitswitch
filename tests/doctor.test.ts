import { mkdir, readFile, readdir, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';

import { Command } from 'commander';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createDoctorCommand } from '../src/commands/doctor.js';
import { inspectRepository } from '../src/core/repository.js';
import {
  applyIdentityChanges,
  getBackupDirectory,
  planIdentityChanges,
} from '../src/core/switch.js';
import type { Profile } from '../src/types/config.js';
import { getConfigPath } from '../src/utils/paths.js';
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

async function runDoctor(cwd: string = environment.repository): Promise<string> {
  const lines: string[] = [];
  const log = vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => {
    lines.push(args.map(String).join(' '));
  });
  const error = vi
    .spyOn(console, 'error')
    .mockImplementation((...args: unknown[]) => {
      lines.push(args.map(String).join(' '));
    });

  const program = new Command();
  program.addCommand(createDoctorCommand({ cwd }));

  try {
    await program.parseAsync(['doctor'], { from: 'user' });
  } finally {
    log.mockRestore();
    error.mockRestore();
  }

  return lines.join('\n');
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
}

async function backupDirectory(): Promise<string> {
  const inspection = await inspectRepository(environment.repository);

  if (inspection === null) {
    throw new Error('Expected a Git repository.');
  }

  return getBackupDirectory(inspection.context.commonGitDir);
}

describe('gitswitch doctor', () => {
  it('reports a healthy environment without problems', async () => {
    await setLocalValue(environment.repository, 'user.name', 'Old Name');
    await useProfile(workProfile);

    const text = await runDoctor();

    expect(text).toContain('GitSwitch Doctor');
    expect(text).toContain('Git installed.');
    expect(text).toContain('Repository detected.');
    expect(text).toContain('Configuration schema valid.');
    expect(text).toContain('2 profiles available.');
    expect(text).toContain('Profile labels are unique.');
    expect(text).toContain('Matching profile: work');
    expect(text).toContain('valid backup');
    expect(text).toContain('Result: No problems detected.');
    expect(process.exitCode).toBeUndefined();
  });

  it('reports a missing Git installation', async () => {
    const emptyPath = path.join(environment.root, 'empty-bin');
    await mkdir(emptyPath);
    const originalPath = process.env.PATH;

    try {
      process.env.PATH = emptyPath;
      const text = await runDoctor();

      expect(text).toContain('Git is not installed or not available on PATH.');
      expect(text).toContain('skipped because Git is unavailable');
      expect(text).toContain('error detected.');
      expect(process.exitCode).toBe(1);
    } finally {
      process.env.PATH = originalPath;
    }
  });

  it('warns when run outside a Git repository', async () => {
    const text = await runDoctor(environment.root);

    expect(text).toContain('No Git repository detected');
    expect(text).toContain('Repository identity checks were skipped');
    expect(text).toContain('Backup checks were skipped');
    expect(process.exitCode).toBeUndefined();
  });

  it('reports invalid configuration JSON', async () => {
    await writeFile(getConfigPath(), '{', 'utf8');

    const text = await runDoctor();

    expect(text).toContain('Configuration is not valid.');
    expect(text).toContain('not valid JSON');
    expect(process.exitCode).toBe(1);
  });

  it('reports invalid profile data', async () => {
    await writeFile(
      getConfigPath(),
      JSON.stringify({
        version: 1,
        profiles: [
          { label: 'work', name: 'Loza', email: 'not-an-email' },
        ],
      }),
      'utf8',
    );

    const text = await runDoctor();

    expect(text).toContain('Configuration is not valid.');
    expect(process.exitCode).toBe(1);
  });

  it('warns when no backup directory exists yet', async () => {
    const text = await runDoctor();

    expect(text).toContain('No backup directory exists yet.');
    expect(text).toContain('No backups found for this repository.');
    expect(process.exitCode).toBeUndefined();
  });

  it('warns about corrupted backup files', async () => {
    await useProfile(workProfile);
    const directory = await backupDirectory();
    await writeFile(path.join(directory, 'broken.json'), 'not json', 'utf8');

    const text = await runDoctor();

    expect(text).toContain('backup file could not be read');
    expect(text).toContain('broken');
    expect(text).toContain('1 valid backup found.');
    expect(process.exitCode).toBeUndefined();
  });

  it('warns when the identity does not match a saved profile', async () => {
    await setLocalValue(environment.repository, 'user.name', 'Someone Else');
    await setLocalValue(environment.repository, 'user.email', 'someone@example.com');

    const text = await runDoctor();

    expect(text).toContain('Identity configured.');
    expect(text).toContain('does not match any saved profile');
    expect(process.exitCode).toBeUndefined();
  });

  it('reports included configuration that prevents safe switching', async () => {
    const includedPath = path.join(
      environment.repository,
      '.git',
      'included.gitconfig',
    );
    await writeFile(
      includedPath,
      `[user]\n\tname = Included User\n\temail = included@example.com\n`,
      'utf8',
    );
    await writeFile(
      path.join(environment.repository, '.git', 'config'),
      `[include]\n\tpath = ${includedPath}\n`,
      { encoding: 'utf8', flag: 'a' },
    );

    const text = await runDoctor();

    expect(text).toContain('prevents safe switching');
    expect(text).toContain('included configuration');
    expect(process.exitCode).toBe(1);
  });

  it('never modifies Git or GitSwitch configuration', async () => {
    await setLocalValue(environment.repository, 'user.name', 'Old Name');
    await useProfile(workProfile);

    const paths = [
      path.join(environment.repository, '.git', 'config'),
      environment.globalConfigPath,
      environment.systemConfigPath,
      getConfigPath(),
    ];
    const before = await Promise.all(
      paths.map(async (filePath) => ({
        filePath,
        contents: await readFile(filePath, 'utf8'),
        mode: (await stat(filePath)).mode,
      })),
    );
    const backupsBefore = await readdir(await backupDirectory());

    await runDoctor();

    for (const snapshot of before) {
      await expect(readFile(snapshot.filePath, 'utf8')).resolves.toBe(
        snapshot.contents,
      );
      await expect(stat(snapshot.filePath)).resolves.toMatchObject({
        mode: snapshot.mode,
      });
    }

    await expect(readdir(await backupDirectory())).resolves.toEqual(backupsBefore);
  });
});
