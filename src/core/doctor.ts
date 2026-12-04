import { stat } from 'node:fs/promises';
import path from 'node:path';

import {
  backupBelongsToRepository,
  getBackupDirectory,
  listBackupEntries,
} from './backups.js';
import { configExists, loadConfig } from './config.js';
import { getGitVersion, getRepositoryRoot } from './git.js';
import { findMatchingProfile } from './profiles.js';
import {
  buildSshCommand,
  extractSshKeyPath,
  inspectSshKey,
} from './ssh.js';
import {
  inspectRepository,
  type RepositoryInspection,
} from './repository.js';
import type { Config } from '../types/config.js';
import { getConfigPath } from '../utils/paths.js';

export type DoctorStatus = 'ok' | 'warning' | 'error';

export interface DoctorCheck {
  status: DoctorStatus;
  label: string;
  detail?: string;
}

export interface DoctorSection {
  title: string;
  checks: DoctorCheck[];
}

export interface DoctorReport {
  sections: DoctorSection[];
  errors: number;
  warnings: number;
}

function ok(label: string, detail?: string): DoctorCheck {
  return detail === undefined
    ? { status: 'ok', label }
    : { status: 'ok', label, detail };
}

function warning(label: string, detail?: string): DoctorCheck {
  return detail === undefined
    ? { status: 'warning', label }
    : { status: 'warning', label, detail };
}

function error(label: string, detail?: string): DoctorCheck {
  return detail === undefined
    ? { status: 'error', label }
    : { status: 'error', label, detail };
}

function messageOf(value: unknown): string {
  return value instanceof Error ? value.message : String(value);
}

function isErrno(value: unknown, code: string): boolean {
  return (
    value instanceof Error &&
    'code' in value &&
    (value as NodeJS.ErrnoException).code === code
  );
}

function formatIdentity(name: string | null, email: string | null): string {
  return `${name ?? '(not set)'} <${email ?? '(not set)'}>`;
}

interface ConfigurationResult {
  checks: DoctorCheck[];
  config: Config | null;
  configPath: string;
}

async function inspectConfiguration(): Promise<ConfigurationResult> {
  const checks: DoctorCheck[] = [];
  const configPath = getConfigPath();
  let config: Config | null = null;
  let exists = false;

  try {
    exists = await configExists(configPath);
  } catch (caught) {
    checks.push(
      error('Unable to inspect the GitSwitch configuration.', messageOf(caught)),
    );
    return { checks, config, configPath };
  }

  if (!exists) {
    checks.push(
      warning(
        'No GitSwitch configuration file found.',
        `${configPath} does not exist. Create a profile with "gitswitch add".`,
      ),
    );
    return { checks, config, configPath };
  }

  checks.push(ok('Configuration file found.', configPath));

  try {
    config = await loadConfig(configPath);
    checks.push(ok('Configuration schema valid.'));
  } catch (caught) {
    checks.push(
      error('Configuration is not valid.', messageOf(caught)),
    );
  }

  try {
    const fileStats = await stat(configPath);
    const mode = fileStats.mode & 0o777;

    if ((mode & 0o077) !== 0) {
      checks.push(
        warning(
          'Configuration file permissions allow group or other access.',
          `mode ${mode.toString(8)}; run "chmod 600 ${configPath}".`,
        ),
      );
    } else {
      checks.push(ok('Configuration file permissions are restrictive.'));
    }

    const directoryStats = await stat(path.dirname(configPath));
    const directoryMode = directoryStats.mode & 0o777;

    if ((directoryMode & 0o077) !== 0) {
      checks.push(
        warning(
          'Configuration directory permissions allow group or other access.',
          `mode ${directoryMode.toString(8)}; run "chmod 700 ${path.dirname(configPath)}".`,
        ),
      );
    }
  } catch (caught) {
    checks.push(
      warning(
        'Unable to check configuration file permissions.',
        messageOf(caught),
      ),
    );
  }

  if (config === null) {
    return { checks, config, configPath };
  }

  const profiles = config.profiles;

  if (profiles.length === 0) {
    checks.push(
      warning(
        'No profiles are saved.',
        'Create one with "gitswitch add".',
      ),
    );
  } else {
    checks.push(
      ok(
        `${profiles.length} profile${profiles.length === 1 ? '' : 's'} available.`,
      ),
    );
  }

  const labels = new Map<string, number>();

  for (const profile of profiles) {
    const normalized = profile.label.trim().toLowerCase();
    labels.set(normalized, (labels.get(normalized) ?? 0) + 1);
  }

  const duplicates = [...labels.entries()]
    .filter(([, count]) => count > 1)
    .map(([label]) => label);

  if (duplicates.length > 0) {
    checks.push(
      error(
        'Profile labels are not unique.',
        `Duplicate labels: ${duplicates.join(', ')}.`,
      ),
    );
  } else if (profiles.length > 0) {
    checks.push(ok('Profile labels are unique.'));
  }

  // loadConfig validates every profile, so reaching this point means names and
  // emails already satisfy the schema.
  if (profiles.length > 0) {
    checks.push(ok('Profile names and emails are valid.'));
  }

  for (const profile of profiles) {
    if (profile.sshKey === undefined) {
      continue;
    }

    const key = await inspectSshKey(profile.sshKey);

    if (!key.exists) {
      checks.push(
        warning(
          `Profile "${profile.label}" references a missing SSH key.`,
          key.path,
        ),
      );
    } else if (!key.isFile) {
      checks.push(
        error(
          `Profile "${profile.label}" SSH key path is not a file.`,
          key.path,
        ),
      );
    } else {
      checks.push(
        ok(`Profile "${profile.label}" SSH key found.`, key.path),
      );

      if (!key.permissionsRestrictive) {
        checks.push(
          warning(
            `Profile "${profile.label}" SSH key permissions are too open.`,
            `mode ${key.mode?.toString(8)}; run "chmod 600 ${key.path}".`,
          ),
        );
      }
    }
  }

  return { checks, config, configPath };
}

interface GitResult {
  checks: DoctorCheck[];
  inspection: RepositoryInspection | null;
}

async function inspectGit(
  cwd: string,
): Promise<GitResult> {
  const checks: DoctorCheck[] = [];
  const version = await getGitVersion();

  if (version === null) {
    checks.push(
      error(
        'Git is not installed or not available on PATH.',
        'Install Git and make sure "git --version" works, then run doctor again.',
      ),
    );
    checks.push(
      warning('Repository checks were skipped because Git is unavailable.'),
    );
    return { checks, inspection: null };
  }

  checks.push(ok('Git installed.', version));

  let root: string | null = null;

  try {
    root = await getRepositoryRoot(cwd);
  } catch (caught) {
    checks.push(
      error('Unable to determine the repository root.', messageOf(caught)),
    );
  }

  if (root === null) {
    if (!checks.some((check) => check.status === 'error')) {
      checks.push(
        warning(
          `No Git repository detected in ${cwd}.`,
          'Repository and backup checks were skipped.',
        ),
      );
    }
    return { checks, inspection: null };
  }

  checks.push(ok('Repository detected.', root));

  try {
    const inspection = await inspectRepository(cwd);
    checks.push(ok('Git configuration inspected without errors.'));
    return { checks, inspection };
  } catch (caught) {
    checks.push(
      error('Unable to inspect Git configuration.', messageOf(caught)),
    );
    return { checks, inspection: null };
  }
}

function inspectIdentity(
  inspection: RepositoryInspection,
  config: Config | null,
): DoctorCheck[] {
  const checks: DoctorCheck[] = [];
  const name = inspection.name.effective?.value ?? null;
  const email = inspection.email.effective?.value ?? null;

  if (name === null && email === null) {
    checks.push(
      warning(
        'No Git identity is configured for this repository.',
        'Apply a profile with "gitswitch use <profile>".',
      ),
    );
  } else if (name === null || email === null) {
    checks.push(
      warning(
        'The Git identity is incomplete.',
        formatIdentity(name, email),
      ),
    );
  } else {
    checks.push(ok('Identity configured.', formatIdentity(name, email)));
  }

  if (name !== null && email !== null) {
    const profiles = config?.profiles ?? [];
    const matchingProfile = findMatchingProfile({ name, email }, profiles);

    if (matchingProfile !== null) {
      checks.push(ok(`Matching profile: ${matchingProfile.label}.`));
    } else if (profiles.length === 0) {
      checks.push(
        warning(
          'The identity cannot match a profile because none are saved.',
          'Create one with "gitswitch add".',
        ),
      );
    } else {
      checks.push(
        warning(
          'The identity does not match any saved profile.',
          `Profiles: ${profiles.map((profile) => profile.label).join(', ')}.`,
        ),
      );
    }
  }

  const scopes = [inspection.name.effective?.scope, inspection.email.effective?.scope];

  if (scopes.every((scope) => scope === null)) {
    checks.push(warning('No identity source to report.'));
  } else if (scopes.every((scope) => scope === 'local')) {
    checks.push(ok('Identity comes from repository-local configuration.'));
  } else {
    const origins = [
      inspection.name.effective?.origin,
      inspection.email.effective?.origin,
    ].filter((origin): origin is string => origin !== undefined);

    checks.push(
      ok(
        'Identity is inherited from another configuration scope.',
        origins.join(', '),
      ),
    );
  }

  if (inspection.blockingIssues.length > 0) {
    for (const issue of inspection.blockingIssues) {
      checks.push(error('A configuration override prevents safe switching.', issue));
    }
  } else {
    checks.push(ok('No configuration overrides prevent safe switching.'));
  }

  for (const item of inspection.warnings) {
    checks.push(warning(item));
  }

  return checks;
}

async function inspectSsh(
  inspection: RepositoryInspection,
  config: Config | null,
): Promise<DoctorCheck[]> {
  const checks: DoctorCheck[] = [];
  const command = inspection.ssh.effective?.value ?? null;

  if (command === null) {
    checks.push(
      ok(
        'No repository SSH command configured.',
        'Git uses your SSH defaults. Profiles with an SSH key will set one.',
      ),
    );
    return checks;
  }

  const keyPath = extractSshKeyPath(command);

  if (keyPath === null) {
    checks.push(
      warning(
        'The repository SSH command does not select a key with -i.',
        command,
      ),
    );
  } else {
    const key = await inspectSshKey(keyPath);

    if (!key.exists) {
      checks.push(
        error(
          'The SSH key selected by the repository configuration is missing.',
          `${key.path} (from ${command})`,
        ),
      );
    } else if (!key.isFile) {
      checks.push(
        error(
          'The SSH key path selected by the repository configuration is not a file.',
          key.path,
        ),
      );
    } else {
      checks.push(ok('Repository SSH key found.', key.path));

      if (!key.permissionsRestrictive) {
        checks.push(
          warning(
            'Repository SSH key permissions are too open.',
            `mode ${key.mode?.toString(8)}; run "chmod 600 ${key.path}".`,
          ),
        );
      }

      if (!key.publicKeyExists) {
        checks.push(
          ok(
            'No public key file found next to the private key.',
            `${key.publicKeyPath} does not exist; ssh-agent or an agent-managed key may still work.`,
          ),
        );
      }
    }
  }

  const scope = inspection.ssh.effective?.scope ?? 'unknown';

  checks.push(
    ok(
      scope === 'local'
        ? 'SSH command comes from repository-local configuration.'
        : `SSH command is inherited from ${scope} configuration.`,
      inspection.ssh.effective?.origin,
    ),
  );

  const name = inspection.name.effective?.value ?? null;
  const email = inspection.email.effective?.value ?? null;
  const matchingProfile =
    name === null || email === null
      ? null
      : findMatchingProfile({ name, email }, config?.profiles ?? []);

  if (matchingProfile?.sshKey !== undefined) {
    const expected = buildSshCommand(matchingProfile.sshKey);

    if (command === expected) {
      checks.push(
        ok(`SSH command matches profile: ${matchingProfile.label}.`),
      );
    } else {
      checks.push(
        warning(
          `The SSH command does not match profile "${matchingProfile.label}".`,
          `Expected ${expected}.`,
        ),
      );
    }
  }

  return checks;
}

async function inspectBackups(
  inspection: RepositoryInspection,
): Promise<DoctorCheck[]> {
  const checks: DoctorCheck[] = [];
  const directory = getBackupDirectory(inspection.context.commonGitDir);

  try {
    const directoryStats = await stat(directory);

    if (!directoryStats.isDirectory()) {
      checks.push(error('Backup path is not a directory.', directory));
    } else {
      checks.push(ok('Backup directory accessible.', directory));
    }
  } catch (caught) {
    if (isErrno(caught, 'ENOENT')) {
      checks.push(
        warning(
          'No backup directory exists yet.',
          'No GitSwitch backups have been created for this repository.',
        ),
      );
    } else {
      checks.push(
        error('Unable to access the backup directory.', messageOf(caught)),
      );
    }
  }

  try {
    const entries = await listBackupEntries(inspection.context.commonGitDir);
    const usable = entries.filter((entry) => entry.record !== null);
    const invalid = entries.filter((entry) => entry.record === null);
    const foreign = usable.filter(
      (entry) =>
        entry.record !== null &&
        !backupBelongsToRepository(entry.record, inspection.context),
    );

    if (entries.length === 0) {
      checks.push(warning('No backups found for this repository.'));
    } else if (usable.length > 0) {
      checks.push(
        ok(
          `${usable.length} valid backup${usable.length === 1 ? '' : 's'} found.`,
        ),
      );
    }

    if (invalid.length > 0) {
      checks.push(
        warning(
          `${invalid.length} backup file${invalid.length === 1 ? '' : 's'} could not be read.`,
          invalid.map((entry) => entry.id).join(', '),
        ),
      );
    }

    if (foreign.length > 0) {
      checks.push(
        warning(
          `${foreign.length} backup${foreign.length === 1 ? '' : 's'} belong${foreign.length === 1 ? 's' : ''} to a different repository path.`,
          foreign
            .map((entry) => `${entry.id} (${entry.record?.repositoryRoot ?? 'unknown'})`)
            .join(', '),
        ),
      );
    }
  } catch (caught) {
    checks.push(error('Unable to inspect backups.', messageOf(caught)));
  }

  return checks;
}

/**
 * Inspect GitSwitch and the current repository without changing anything.
 * Every expected problem is reported as a check instead of being thrown, so
 * one failure does not hide the remaining diagnostics.
 */
export async function runDoctor(
  cwd: string = process.cwd(),
): Promise<DoctorReport> {
  const configuration = await inspectConfiguration();
  const git = await inspectGit(cwd);

  const sections: DoctorSection[] = [
    { title: 'Git', checks: git.checks },
    { title: 'Configuration', checks: configuration.checks },
    {
      title: 'Repository Identity',
      checks:
        git.inspection === null
          ? [
              warning(
                'Repository identity checks were skipped because no repository could be inspected.',
              ),
            ]
          : [
              ...inspectIdentity(git.inspection, configuration.config),
              ...(await inspectSsh(git.inspection, configuration.config)),
            ],
    },
    {
      title: 'Backups',
      checks:
        git.inspection === null
          ? [
              warning(
                'Backup checks were skipped because no repository could be inspected.',
              ),
            ]
          : await inspectBackups(git.inspection),
    },
  ];

  const checks = sections.flatMap((section) => section.checks);

  return {
    sections,
    errors: checks.filter((check) => check.status === 'error').length,
    warnings: checks.filter((check) => check.status === 'warning').length,
  };
}

