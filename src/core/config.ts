import { randomBytes } from 'node:crypto';
import { chmod, mkdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';

import {
  CONFIG_VERSION,
  ConfigSchema,
  type Config,
} from '../types/config.js';
import { ConfigError, isNodeError } from '../utils/errors.js';
import { getConfigDir, getConfigPath } from '../utils/paths.js';

const DIRECTORY_MODE = 0o700;
const FILE_MODE = 0o600;

export interface SaveConfigOptions {
  /**
   * Refuse to replace an existing configuration by default. Callers that have
   * deliberately read and modified the current config may opt in.
   */
  overwrite?: boolean;
  configPath?: string;
}

function describeIssues(error: { issues: ReadonlyArray<{ path: PropertyKey[]; message: string }> }): string {
  return error.issues
    .map((issue) => {
      const location = issue.path.length > 0 ? issue.path.join('.') : 'config';
      return `${location}: ${issue.message}`;
    })
    .join('; ');
}

export async function ensureConfigDir(directory: string = getConfigDir()): Promise<void> {
  try {
    await mkdir(directory, { recursive: true, mode: DIRECTORY_MODE });
  } catch (error) {
    throw new ConfigError(
      'io',
      `Unable to create the GitSwitch configuration directory at ${directory}.`,
      { cause: error },
    );
  }
}

export async function configExists(configPath: string = getConfigPath()): Promise<boolean> {
  try {
    await stat(configPath);
    return true;
  } catch (error) {
    if (isNodeError(error) && error.code === 'ENOENT') {
      return false;
    }

    throw new ConfigError(
      'io',
      `Unable to inspect the GitSwitch configuration at ${configPath}.`,
      { cause: error },
    );
  }
}

/**
 * Read and validate the configuration. Returns null when no configuration
 * exists yet. Malformed files and unknown versions raise ConfigError so
 * callers never operate on a configuration they do not understand.
 */
export async function loadConfig(configPath: string = getConfigPath()): Promise<Config | null> {
  let raw: string;

  try {
    raw = await readFile(configPath, 'utf8');
  } catch (error) {
    if (isNodeError(error) && error.code === 'ENOENT') {
      return null;
    }

    throw new ConfigError(
      'io',
      `Unable to read the GitSwitch configuration at ${configPath}.`,
      { cause: error },
    );
  }

  let parsed: unknown;

  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    throw new ConfigError(
      'malformed',
      `The GitSwitch configuration at ${configPath} is not valid JSON.`,
      { cause: error },
    );
  }

  const version =
    typeof parsed === 'object' && parsed !== null && 'version' in parsed
      ? (parsed as { version: unknown }).version
      : undefined;

  if (version === undefined) {
    throw new ConfigError(
      'malformed',
      `The GitSwitch configuration at ${configPath} is missing a version field.`,
    );
  }

  if (version !== CONFIG_VERSION) {
    throw new ConfigError(
      'unsupported_version',
      `The GitSwitch configuration at ${configPath} uses unsupported version ${String(version)}. This version of GitSwitch supports version ${CONFIG_VERSION}.`,
    );
  }

  const result = ConfigSchema.safeParse(parsed);

  if (!result.success) {
    throw new ConfigError(
      'malformed',
      `The GitSwitch configuration at ${configPath} is invalid: ${describeIssues(result.error)}`,
    );
  }

  return result.data;
}

/**
 * Persist configuration atomically: write a private temporary file in the
 * destination directory, then rename it into place.
 */
export async function saveConfig(
  config: Config,
  options: SaveConfigOptions = {},
): Promise<void> {
  const configPath = options.configPath ?? getConfigPath();
  const result = ConfigSchema.safeParse(config);

  if (!result.success) {
    throw new ConfigError(
      'malformed',
      `Refusing to write an invalid GitSwitch configuration: ${describeIssues(result.error)}`,
    );
  }

  if (!options.overwrite && (await configExists(configPath))) {
    throw new ConfigError(
      'exists',
      `A GitSwitch configuration already exists at ${configPath}.`,
    );
  }

  const directory = path.dirname(configPath);
  await ensureConfigDir(directory);

  const temporaryPath = path.join(
    directory,
    `.config.${process.pid}.${randomBytes(6).toString('hex')}.tmp`,
  );
  const contents = `${JSON.stringify(result.data, null, 2)}\n`;

  try {
    await writeFile(temporaryPath, contents, {
      encoding: 'utf8',
      flag: 'wx',
      mode: FILE_MODE,
    });
    await chmod(temporaryPath, FILE_MODE);
    await rename(temporaryPath, configPath);
    await chmod(configPath, FILE_MODE);
  } catch (error) {
    await rm(temporaryPath, { force: true }).catch(() => undefined);

    throw new ConfigError(
      'io',
      `Unable to write the GitSwitch configuration at ${configPath}.`,
      { cause: error },
    );
  }
}
