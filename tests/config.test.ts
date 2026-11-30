import { mkdir, mkdtemp, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import {
  configExists,
  loadConfig,
  saveConfig,
} from '../src/core/config.js';
import {
  CONFIG_VERSION,
  ConfigSchema,
  DEFAULT_CONFIG,
} from '../src/types/config.js';
import { getConfigPath } from '../src/utils/paths.js';

let temporaryDirectory: string;
let originalXdgConfigHome: string | undefined;

beforeEach(async () => {
  temporaryDirectory = await mkdtemp(path.join(tmpdir(), 'gitswitch-config-'));
  originalXdgConfigHome = process.env.XDG_CONFIG_HOME;
  process.env.XDG_CONFIG_HOME = temporaryDirectory;
});

afterEach(async () => {
  if (originalXdgConfigHome === undefined) {
    delete process.env.XDG_CONFIG_HOME;
  } else {
    process.env.XDG_CONFIG_HOME = originalXdgConfigHome;
  }

  await rm(temporaryDirectory, { recursive: true, force: true });
});

async function writeRawConfig(contents: string): Promise<void> {
  const configPath = getConfigPath();
  await mkdir(path.dirname(configPath), { recursive: true });
  await writeFile(configPath, contents, 'utf8');
}

describe('ConfigSchema', () => {
  it('accepts a valid versioned configuration', () => {
    const result = ConfigSchema.safeParse({
      version: CONFIG_VERSION,
      profiles: [
        {
          label: 'personal',
          name: 'Personal',
          email: 'personal@example.com',
        },
      ],
    });

    expect(result.success).toBe(true);
  });

  it('rejects an unsupported configuration version', () => {
    const result = ConfigSchema.safeParse({
      version: CONFIG_VERSION + 1,
      profiles: [],
    });

    expect(result.success).toBe(false);
  });

  it('rejects a profile with an invalid email address', () => {
    const result = ConfigSchema.safeParse({
      version: CONFIG_VERSION,
      profiles: [
        {
          label: 'work',
          name: 'Work',
          email: 'not-an-email',
        },
      ],
    });

    expect(result.success).toBe(false);
  });
});

describe('loadConfig', () => {
  it('returns null when no configuration exists', async () => {
    await expect(loadConfig()).resolves.toBeNull();
  });

  it('reports malformed JSON', async () => {
    await writeRawConfig('{ this is not json');

    await expect(loadConfig()).rejects.toMatchObject({ code: 'malformed' });
  });

  it('reports a configuration without a version', async () => {
    await writeRawConfig(JSON.stringify({ profiles: [] }));

    await expect(loadConfig()).rejects.toMatchObject({ code: 'malformed' });
  });

  it('reports an unsupported configuration version', async () => {
    await writeRawConfig(
      JSON.stringify({ version: CONFIG_VERSION + 1, profiles: [] }),
    );

    await expect(loadConfig()).rejects.toMatchObject({
      code: 'unsupported_version',
    });
  });

  it('loads and validates an existing configuration', async () => {
    await saveConfig(DEFAULT_CONFIG);

    await expect(loadConfig()).resolves.toEqual(DEFAULT_CONFIG);
  });
});

describe('saveConfig', () => {
  it('writes the configuration atomically with restrictive permissions', async () => {
    await saveConfig(DEFAULT_CONFIG);

    expect(await configExists()).toBe(true);
    await expect(loadConfig()).resolves.toEqual(DEFAULT_CONFIG);

    const configPath = getConfigPath();
    const fileMode = (await stat(configPath)).mode & 0o777;
    const directoryMode = (await stat(path.dirname(configPath))).mode & 0o777;

    expect(fileMode).toBe(0o600);
    expect(directoryMode).toBe(0o700);
  });

  it('refuses to overwrite an existing configuration by default', async () => {
    await saveConfig(DEFAULT_CONFIG);

    await expect(saveConfig(DEFAULT_CONFIG)).rejects.toMatchObject({
      code: 'exists',
    });
  });

  it('allows an explicit overwrite', async () => {
    await saveConfig(DEFAULT_CONFIG);
    const updated = {
      ...DEFAULT_CONFIG,
      profiles: [
        {
          label: 'work',
          name: 'Work',
          email: 'work@example.com',
        },
      ],
    };

    await saveConfig(updated, { overwrite: true });

    await expect(loadConfig()).resolves.toEqual(updated);
  });
});
