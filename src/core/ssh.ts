import { stat } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

/**
 * SSH support is deliberately repository-scoped: GitSwitch writes
 * `core.sshCommand` in repository-local configuration and never edits
 * `~/.ssh/config` or global Git configuration.
 */
export const SSH_COMMAND_OPTIONS = '-o IdentitiesOnly=yes';

/** Expand a leading `~` because a shell does not expand it inside quotes. */
export function expandHomePath(filePath: string): string {
  if (filePath === '~') {
    return os.homedir();
  }

  if (filePath.startsWith('~/') || filePath.startsWith('~\\')) {
    return path.join(os.homedir(), filePath.slice(2));
  }

  return filePath;
}

/**
 * Quote a path for the shell Git uses to run `core.sshCommand`. Double quotes
 * keep spaces working while escaping the characters a shell would otherwise
 * expand inside double quotes.
 */
function quoteForShell(value: string): string {
  return `"${value.replace(/(["\\$`])/g, '\\$1')}"`;
}

export function buildSshCommand(keyPath: string): string {
  return `ssh -i ${quoteForShell(expandHomePath(keyPath))} ${SSH_COMMAND_OPTIONS}`;
}

const KEY_OPTION_PATTERN =
  /(?:^|\s)-i(?:\s+|=)(?:"((?:[^"\\]|\\.)*)"|'([^']*)'|(\S+))/;

/**
 * Extract the private key path from an SSH command. Returns null when the
 * command does not select a key with `-i`, for example a custom wrapper
 * script that GitSwitch cannot attribute to a file.
 */
export function extractSshKeyPath(command: string | null | undefined): string | null {
  if (command === null || command === undefined) {
    return null;
  }

  const match = KEY_OPTION_PATTERN.exec(command);

  if (match === null) {
    return null;
  }

  const raw = match[1] ?? match[2] ?? match[3];

  if (raw === undefined) {
    return null;
  }

  const value = raw.replace(/\\(.)/g, '$1');
  return value.length > 0 ? value : null;
}

export interface SshKeyInspection {
  /** Expanded absolute path, or the original value when it is not absolute. */
  path: string;
  publicKeyPath: string;
  exists: boolean;
  isFile: boolean;
  mode: number | null;
  /** True when only the owner can read or write the key. */
  permissionsRestrictive: boolean;
  publicKeyExists: boolean;
}

function permissionsAreRestrictive(mode: number | null): boolean {
  // Windows does not report POSIX permission bits meaningfully.
  if (mode === null || process.platform === 'win32') {
    return true;
  }

  return (mode & 0o077) === 0;
}

export async function inspectSshKey(keyPath: string): Promise<SshKeyInspection> {
  const expanded = expandHomePath(keyPath);
  const publicKeyPath = `${expanded}.pub`;

  let exists = false;
  let isFile = false;
  let mode: number | null = null;

  try {
    const stats = await stat(expanded);
    exists = true;
    isFile = stats.isFile();
    mode = stats.mode & 0o777;
  } catch {
    // Missing keys are reported through `exists`.
  }

  let publicKeyExists = false;

  try {
    publicKeyExists = (await stat(publicKeyPath)).isFile();
  } catch {
    // A missing public key is not an error; ssh-agent may hold it instead.
  }

  return {
    path: expanded,
    publicKeyPath,
    exists,
    isFile,
    mode,
    permissionsRestrictive: permissionsAreRestrictive(mode),
    publicKeyExists,
  };
}

/**
 * Validation message for an SSH key path, or null when it is usable.
 * Existence and file type are required; permissions are reported separately
 * so `use` can warn without refusing a working key.
 */
export async function validateSshKeyPath(keyPath: string): Promise<string | null> {
  const inspection = await inspectSshKey(keyPath);

  if (!inspection.exists) {
    return `No SSH key exists at ${inspection.path}.`;
  }

  if (!inspection.isFile) {
    return `${inspection.path} is not a file.`;
  }

  return null;
}
