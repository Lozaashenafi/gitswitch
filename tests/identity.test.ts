import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { execa } from 'execa';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { getRepositoryIdentity } from '../src/core/identity.js';

let repositoryDirectory: string;
let temporaryDirectory: string;
let globalConfigPath: string;
let systemConfigPath: string;
let originalGlobalConfig: string | undefined;
let originalSystemConfig: string | undefined;

async function writeGlobalIdentity(name: string, email: string): Promise<void> {
  await writeFile(
    globalConfigPath,
    `[user]\n\tname = ${name}\n\temail = ${email}\n`,
    'utf8',
  );
}

beforeEach(async () => {
  temporaryDirectory = await mkdtemp(path.join(tmpdir(), 'gitswitch-identity-'));
  repositoryDirectory = path.join(temporaryDirectory, 'repository');
  globalConfigPath = path.join(temporaryDirectory, 'global.gitconfig');
  systemConfigPath = path.join(temporaryDirectory, 'system.gitconfig');

  await execa('git', ['init', '--quiet', repositoryDirectory]);
  await writeFile(globalConfigPath, '', 'utf8');
  await writeFile(systemConfigPath, '', 'utf8');

  originalGlobalConfig = process.env.GIT_CONFIG_GLOBAL;
  originalSystemConfig = process.env.GIT_CONFIG_SYSTEM;
  process.env.GIT_CONFIG_GLOBAL = globalConfigPath;
  process.env.GIT_CONFIG_SYSTEM = systemConfigPath;
});

afterEach(async () => {
  if (originalGlobalConfig === undefined) {
    delete process.env.GIT_CONFIG_GLOBAL;
  } else {
    process.env.GIT_CONFIG_GLOBAL = originalGlobalConfig;
  }

  if (originalSystemConfig === undefined) {
    delete process.env.GIT_CONFIG_SYSTEM;
  } else {
    process.env.GIT_CONFIG_SYSTEM = originalSystemConfig;
  }

  await rm(temporaryDirectory, { recursive: true, force: true });
});

describe('getRepositoryIdentity', () => {
  it('reports an explicit repository-local identity', async () => {
    await execa('git', ['config', '--local', 'user.name', 'Local User'], {
      cwd: repositoryDirectory,
    });
    await execa(
      'git',
      ['config', '--local', 'user.email', 'local@example.com'],
      { cwd: repositoryDirectory },
    );

    await expect(getRepositoryIdentity(repositoryDirectory)).resolves.toEqual({
      name: 'Local User',
      email: 'local@example.com',
      sshCommand: null,
      localName: 'Local User',
      localEmail: 'local@example.com',
      localSshCommand: null,
      source: 'local',
    });
  });

  it('reports an inherited identity when nothing is set locally', async () => {
    await writeGlobalIdentity('Inherited User', 'inherited@example.com');

    await expect(getRepositoryIdentity(repositoryDirectory)).resolves.toEqual({
      name: 'Inherited User',
      email: 'inherited@example.com',
      sshCommand: null,
      localName: null,
      localEmail: null,
      localSshCommand: null,
      source: 'inherited',
    });
  });

  it('reports a partially local identity when only one value is local', async () => {
    await writeGlobalIdentity('Inherited User', 'inherited@example.com');
    await execa('git', ['config', '--local', 'user.name', 'Local User'], {
      cwd: repositoryDirectory,
    });

    await expect(getRepositoryIdentity(repositoryDirectory)).resolves.toEqual({
      name: 'Local User',
      email: 'inherited@example.com',
      sshCommand: null,
      localName: 'Local User',
      localEmail: null,
      localSshCommand: null,
      source: 'partial',
    });
  });

  it('reports an unset identity when no scope defines one', async () => {
    await expect(getRepositoryIdentity(repositoryDirectory)).resolves.toEqual({
      name: null,
      email: null,
      sshCommand: null,
      localName: null,
      localEmail: null,
      localSshCommand: null,
      source: 'unset',
    });
  });
});
