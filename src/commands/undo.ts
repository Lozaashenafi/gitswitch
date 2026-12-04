import { confirm } from '@inquirer/prompts';
import { Command } from 'commander';
import pc from 'picocolors';

import {
  listBackupEntries,
  selectBackup,
  type BackupEntry,
} from '../core/backups.js';
import { inspectRepository, type RepositoryInspection } from '../core/repository.js';
import {
  applyUndo,
  planUndo,
  type UndoChange,
  type UndoPlan,
} from '../core/undo.js';
import {
  MANAGED_KEYS,
  SSH_COMMAND_KEY,
  type BackupRecord,
  type ManagedKey,
} from '../types/backups.js';
import { UndoError } from '../utils/errors.js';
import { isPromptCancellation, reportError } from '../utils/cli.js';

export interface UndoCommandDependencies {
  cwd?: string;
  confirm?: (options: {
    message: string;
    default?: boolean;
  }) => Promise<boolean>;
}

interface UndoCommandOptions {
  backup?: string;
  dryRun?: boolean;
  list?: boolean;
}

function formatValues(values: readonly string[]): string {
  return values.length === 0 ? pc.dim('(not set)') : values.join(', ');
}

function stateForKey(
  inspection: RepositoryInspection,
  key: ManagedKey,
): RepositoryInspection['name'] {
  if (key === 'user.name') {
    return inspection.name;
  }

  if (key === 'user.email') {
    return inspection.email;
  }

  return inspection.ssh;
}

function effectiveValue(
  inspection: RepositoryInspection,
  key: ManagedKey,
): string | null {
  return stateForKey(inspection, key).effective?.value ?? null;
}

function recordedValues(record: BackupRecord, key: ManagedKey): string[] | null {
  const state = record.keys[key];
  return state === undefined ? null : state.values;
}

function labelFor(key: ManagedKey): string {
  if (key === 'user.name') {
    return 'Name';
  }

  if (key === 'user.email') {
    return 'Email';
  }

  return 'SSH command';
}

function printCurrentIdentity(inspection: RepositoryInspection): void {
  console.log(pc.bold('Current identity:'));
  console.log(
    `  ${pc.bold('Name:')} ${effectiveValue(inspection, 'user.name') ?? pc.dim('(not set)')}`,
  );
  console.log(
    `  ${pc.bold('Email:')} ${effectiveValue(inspection, 'user.email') ?? pc.dim('(not set)')}`,
  );
  console.log(
    `  ${pc.bold('SSH:')} ${effectiveValue(inspection, SSH_COMMAND_KEY) ?? pc.dim('(not set)')}`,
  );
}

function printPreviousIdentity(
  inspection: RepositoryInspection,
  record: BackupRecord,
): void {
  console.log(pc.bold(`Restore previous identity (backup ${record.profile}):`));

  for (const key of MANAGED_KEYS) {
    const label = labelFor(key);
    const values = recordedValues(record, key);

    if (values === null) {
      const current = effectiveValue(inspection, key) ?? pc.dim('(not set)');
      console.log(`  ${pc.bold(`${label}:`)} ${current} ${pc.dim('(unchanged)')}`);
      continue;
    }

    console.log(`  ${pc.bold(`${label}:`)} ${formatValues(values)}`);
  }
}

function printChanges(changes: readonly UndoChange[]): void {
  console.log();
  console.log(pc.bold('Changes:'));

  for (const change of changes) {
    console.log(
      `  ${change.key}: ${formatValues(change.current)} -> ${formatValues(change.restore)}`,
    );
  }
}

function printConflicts(plan: UndoPlan): void {
  console.log();
  console.log(
    pc.yellow(
      'Conflict: the repository identity changed after this backup was created.',
    ),
  );

  for (const conflict of plan.conflicts) {
    const current = conflict.current.length === 0
      ? 'unset'
      : conflict.current.map((value) => `"${value}"`).join(', ');
    const expected =
      conflict.expectedApplied === null
        ? 'unknown'
        : `"${conflict.expectedApplied}"`;

    console.log(
      `  ${conflict.key}: expected ${expected} after the switch, but found ${current}.`,
    );
  }

  console.log(
    pc.dim(
      `  The backup would restore ${plan.changes
        .map((change) => change.key)
        .join(' and ')} regardless of these manual changes.`,
    ),
  );
}

function describeBackupEntry(
  entry: BackupEntry,
  inspection: RepositoryInspection,
): void {
  console.log(`${pc.bold('ID:')} ${entry.id}`);

  if (entry.record === null) {
    console.log(`  ${pc.red('Invalid:')} ${entry.error ?? 'unusable backup.'}`);
    console.log();
    return;
  }

  const record = entry.record;
  const name = recordedValues(record, 'user.name');
  const email = recordedValues(record, 'user.email');
  const appliedName = record.applied['user.name'];
  const appliedEmail = record.applied['user.email'];

  console.log(`  ${pc.bold('Created:')} ${record.createdAt}`);
  console.log(`  ${pc.bold('Repository:')} ${record.repositoryRoot}`);
  console.log(`  ${pc.bold('Profile:')} ${record.profile}`);
  console.log(
    `  ${pc.bold('Previous:')} ${name === null ? '(unchanged)' : formatValues(name)} <${email === null ? 'unchanged' : formatValues(email)}>`,
  );
  console.log(
    `  ${pc.bold('Applied:')} ${appliedName ?? '(unchanged)'} <${appliedEmail ?? 'unchanged'}>`,
  );

  const ssh = recordedValues(record, SSH_COMMAND_KEY);
  const appliedSsh = record.applied[SSH_COMMAND_KEY];

  if (ssh !== null || appliedSsh !== undefined) {
    console.log(
      `  ${pc.bold('SSH:')} ${ssh === null ? '(unchanged)' : formatValues(ssh)}${appliedSsh === undefined ? '' : ` -> ${appliedSsh}`}`,
    );
  }

  if (
    record.repositoryRoot !== inspection.context.root ||
    record.localConfigPath !== inspection.context.localConfigPath
  ) {
    console.log(
      `  ${pc.yellow('Note:')} recorded for a different repository path. It cannot be restored here.`,
    );
  }

  console.log();
}

function printBackupList(
  entries: readonly BackupEntry[],
  inspection: RepositoryInspection,
): void {
  if (entries.length === 0) {
    console.log('No backups were found for this repository.');
    return;
  }

  for (const entry of entries) {
    describeBackupEntry(entry, inspection);
  }

  console.log(pc.dim('No backups were deleted or modified.'));
}

export function createUndoCommand(
  dependencies: UndoCommandDependencies = {},
): Command {
  const confirmPrompt = dependencies.confirm ?? confirm;

  return new Command('undo')
    .description('Restore the identity recorded in a GitSwitch backup')
    .option('--list', 'List available backups without restoring anything')
    .option('--backup <backup-id>', 'Restore a specific backup instead of the latest')
    .option('--dry-run', 'Show what would be restored without modifying anything')
    .action(async (options: UndoCommandOptions) => {
      try {
        const cwd = dependencies.cwd ?? process.cwd();
        const inspection = await inspectRepository(cwd);

        if (inspection === null) {
          console.error(pc.red('Not inside a Git repository.'));
          process.exitCode = 1;
          return;
        }

        const entries = await listBackupEntries(
          inspection.context.commonGitDir,
        );

        console.log(pc.bold('GitSwitch Undo'));
        console.log();
        console.log(`${pc.bold('Repository:')} ${inspection.context.root}`);
        console.log();

        if (options.list === true) {
          printBackupList(entries, inspection);
          return;
        }

        const entry = selectBackup(entries, inspection.context, options.backup);
        const record = entry.record;

        if (record === null) {
          throw new UndoError(
            'backup_invalid',
            entry.error ?? `Backup "${entry.id}" is not usable.`,
          );
        }

        const invalidCount = entries.filter(
          (candidate) => candidate.record === null,
        ).length;

        if (invalidCount > 0) {
          console.log(
            pc.yellow(
              `Note: ${invalidCount} backup file${invalidCount === 1 ? '' : 's'} could not be used. Run "gitswitch undo --list" for details.`,
            ),
          );
          console.log();
        }

        printCurrentIdentity(inspection);
        console.log();
        printPreviousIdentity(inspection, record);

        let plan: UndoPlan;

        try {
          plan = await planUndo(inspection, record);
        } catch (error) {
          if (error instanceof UndoError && error.code === 'nothing_to_restore') {
            console.log();
            console.log(pc.green(error.message));
            return;
          }

          throw error;
        }

        printChanges(plan.changes);

        if (plan.conflicts.length > 0) {
          printConflicts(plan);
        }

        for (const warning of inspection.warnings) {
          console.log();
          console.log(pc.yellow(`Note: ${warning}`));
        }

        if (inspection.blockingIssues.length > 0) {
          console.log();
          console.error(
            pc.red('GitSwitch cannot safely restore this repository:'),
          );

          for (const issue of inspection.blockingIssues) {
            console.error(`  ${pc.red('-')} ${issue}`);
          }

          console.error();
          console.error('No changes were made.');
          process.exitCode = 1;
          return;
        }

        console.log();

        if (options.dryRun === true) {
          console.log(
            plan.conflicts.length > 0
              ? 'Confirmation required: yes (GitSwitch would ask before restoring over the conflicting values).'
              : 'Confirmation required: yes (GitSwitch would ask before restoring).',
          );
          console.log(pc.yellow('Dry run: no changes were made.'));
          return;
        }

        let approved: boolean;

        try {
          approved = await confirmPrompt({
            message:
              plan.conflicts.length > 0
                ? 'Restore this backup anyway? The identity has changed since it was created.'
                : 'Restore this backup?',
            default: false,
          });
        } catch (error) {
          if (isPromptCancellation(error)) {
            console.log();
            console.log(pc.yellow('Restore cancelled.'));
            process.exitCode = 130;
            return;
          }

          throw error;
        }

        if (!approved) {
          console.log();
          console.log(pc.yellow('No changes were made.'));
          return;
        }

        await applyUndo(inspection, plan, {
          allowConflicts: plan.conflicts.length > 0 && approved,
        });

        console.log();
        console.log(
          `${pc.green('✓')} Restored ${plan.changes.length} key${plan.changes.length === 1 ? '' : 's'} from backup ${pc.bold(`"${entry.id}"`)}.`,
        );

        for (const change of plan.changes) {
          console.log(
            `  ${pc.bold(change.key)} = ${change.restore.length === 0 ? pc.dim('(removed)') : change.restore.join(', ')}`,
          );
        }
      } catch (error) {
        reportError(error);
      }
    });
}
