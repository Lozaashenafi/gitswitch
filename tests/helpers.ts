import { chmod, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { execa } from 'execa';

import { saveConfig } from '../src/core/config.js';
import { CONFIG_VERSION, type Profile } from '../src/types/config.js';

const ISOLATED_ENV_KEYS = [
  'GIT_CONFIG',
  'GIT_CONFIG_GLOBAL',
  'GIT_CONFIG_SYSTEM',
  'GIT_CONFIG_COUNT',
  'GIT_CONFIG_PARAMETERS',
  'GIT_AUTHOR_NAME',
  'GIT_AUTHOR_EMAIL',
  'GIT_COMMITTER_NAME',
  'GIT_COMMITTER_EMAIL',
  'EMAIL',
  'GIT_DIR',
  'GIT_WORK_TREE',
  'XDG_CONFIG_HOME',
];

export interface TestEnvironment {
  root: string;
  repository: string;
  globalConfigPath: string;
  systemConfigPath: string;
  restore: () => Promise<void>;
}

/**
 * Create a temporary, fully isolated Git repository and GitSwitch config.
 * The developer's real global/system Git configuration is never read or
 * written: Git is pointed at empty files inside the temporary directory.
 */
export async function createTestEnvironment(): Promise<TestEnvironment> {
  const root = await mkdtemp(path.join(tmpdir(), 'gitswitch-use-'));
  const repository = path.join(root, 'repository');
  const globalConfigPath = path.join(root, 'global.gitconfig');
  const systemConfigPath = path.join(root, 'system.gitconfig');

  await mkdir(repository);
  await writeFile(globalConfigPath, '', 'utf8');
  await writeFile(systemConfigPath, '', 'utf8');
  await execa('git', ['init', '--quiet', repository]);

  const dynamicConfigKeys = Object.keys(process.env).filter((key) =>
    /^GIT_CONFIG_(?:KEY|VALUE)_/.test(key),
  );
  const savedEnv = new Map<string, string | undefined>();

  for (const key of [...ISOLATED_ENV_KEYS, ...dynamicConfigKeys]) {
    savedEnv.set(key, process.env[key]);
    delete process.env[key];
  }

  process.env.GIT_CONFIG_GLOBAL = globalConfigPath;
  process.env.GIT_CONFIG_SYSTEM = systemConfigPath;
  process.env.XDG_CONFIG_HOME = path.join(root, 'xdg');

  return {
    root,
    repository,
    globalConfigPath,
    systemConfigPath,
    restore: async () => {
      for (const [key, value] of savedEnv) {
        if (value === undefined) {
          delete process.env[key];
        } else {
          process.env[key] = value;
        }
      }

      await rm(root, { recursive: true, force: true });
    },
  };
}

export async function writeIdentityFile(
  filePath: string,
  name: string,
  email: string,
): Promise<void> {
  await writeFile(
    filePath,
    `[user]\n\tname = ${name}\n\temail = ${email}\n`,
    'utf8',
  );
}

export async function seedProfiles(
  profiles: Profile[],
  options: { overwrite?: boolean } = {},
): Promise<void> {
  await saveConfig(
    { version: CONFIG_VERSION, profiles },
    { overwrite: options.overwrite ?? false },
  );
}

export const workProfile: Profile = {
  label: 'work',
  name: 'Loza Ashenafi',
  email: 'loza@company.com',
};

export const personalProfile: Profile = {
  label: 'personal',
  name: 'Loza Ashenafi',
  email: 'loza@personal.example',
};

export async function setLocalValue(
  repository: string,
  key: string,
  ...values: string[]
): Promise<void> {
  for (const value of values) {
    await execa('git', ['config', '--local', '--add', key, value], {
      cwd: repository,
    });
  }
}

export interface TestSshKey {
  privateKeyPath: string;
  publicKeyPath: string;
}

/** Create a fake, owner-only SSH key pair inside the test environment. */
export async function createSshKey(
  directory: string,
  name = 'id_test',
): Promise<TestSshKey> {
  await mkdir(directory, { recursive: true });

  const privateKeyPath = path.join(directory, name);
  const publicKeyPath = `${privateKeyPath}.pub`;

  await writeFile(privateKeyPath, 'FAKE PRIVATE KEY\n', {
    encoding: 'utf8',
    mode: 0o600,
  });
  await chmod(privateKeyPath, 0o600);
  await writeFile(publicKeyPath, 'ssh-ed25519 FAKE\n', 'utf8');

  return { privateKeyPath, publicKeyPath };
}

/** Simulate a manual edit that replaces any existing values for a key. */
export async function replaceLocalValue(
  repository: string,
  key: string,
  value: string,
): Promise<void> {
  await execa('git', ['config', '--local', '--replace-all', key, value], {
    cwd: repository,
  });
}
