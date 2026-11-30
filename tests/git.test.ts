import { mkdir, mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { execa } from 'execa';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import {
  getGitConfigValue,
  getRepositoryRoot,
  isInsideGitRepository,
  listGitConfig,
} from '../src/core/git.js';

let repositoryDirectory: string;
let nonRepositoryDirectory: string;

beforeEach(async () => {
  repositoryDirectory = await mkdtemp(path.join(tmpdir(), 'gitswitch-repo-'));
  nonRepositoryDirectory = await mkdtemp(
    path.join(tmpdir(), 'gitswitch-nonrepo-'),
  );

  await execa('git', ['init', '--quiet'], { cwd: repositoryDirectory });
  await execa('git', ['config', '--local', 'user.name', 'Test User'], {
    cwd: repositoryDirectory,
  });
  await execa(
    'git',
    ['config', '--local', 'user.email', 'test@example.com'],
    { cwd: repositoryDirectory },
  );
});

afterEach(async () => {
  await rm(repositoryDirectory, { recursive: true, force: true });
  await rm(nonRepositoryDirectory, { recursive: true, force: true });
});

describe('repository detection', () => {
  it('detects a Git working tree', async () => {
    await expect(isInsideGitRepository(repositoryDirectory)).resolves.toBe(true);
  });

  it('returns the repository root', async () => {
    const root = await getRepositoryRoot(repositoryDirectory);

    expect(root).not.toBeNull();
    if (root === null) {
      throw new Error('Expected a repository root.');
    }

    expect(await realpath(root)).toBe(await realpath(repositoryDirectory));
  });

  it('detects a repository from a nested directory', async () => {
    const nestedDirectory = path.join(repositoryDirectory, 'src', 'nested');
    await mkdir(nestedDirectory, { recursive: true });

    await expect(isInsideGitRepository(nestedDirectory)).resolves.toBe(true);
    expect(await getRepositoryRoot(nestedDirectory)).not.toBeNull();
  });

  it('reports when the directory is outside a Git repository', async () => {
    await expect(
      isInsideGitRepository(nonRepositoryDirectory),
    ).resolves.toBe(false);
    await expect(getRepositoryRoot(nonRepositoryDirectory)).resolves.toBeNull();
  });
});

describe('Git configuration inspection', () => {
  it('reads repository-local values', async () => {
    await expect(
      getGitConfigValue('user.name', 'local', repositoryDirectory),
    ).resolves.toBe('Test User');
  });

  it('returns null for a missing key', async () => {
    await expect(
      getGitConfigValue('gitswitch.missing', 'local', repositoryDirectory),
    ).resolves.toBeNull();
  });

  it('lists repository-local configuration', async () => {
    const config = await listGitConfig('local', repositoryDirectory);

    expect(config['user.name']).toBe('Test User');
    expect(config['user.email']).toBe('test@example.com');
  });

  it('returns no local configuration outside a repository', async () => {
    await expect(
      getGitConfigValue('user.name', 'local', nonRepositoryDirectory),
    ).resolves.toBeNull();
    await expect(
      listGitConfig('local', nonRepositoryDirectory),
    ).resolves.toEqual({});
  });
});
