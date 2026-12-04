import { confirm } from '@inquirer/prompts';
import { Command } from 'commander';
import pc from 'picocolors';

import { findProfileByLabel, listProfiles } from '../core/profiles.js';
import {
  inspectRepository,
  type RepositoryInspection,
} from '../core/repository.js';
import { inspectSshKey, validateSshKeyPath } from '../core/ssh.js';
import {
  applyIdentityChanges,
  planIdentityChanges,
  proposedValue,
  SSH_COMMAND_KEY,
  type IdentityChange,
} from '../core/switch.js';
import type { Profile } from '../types/config.js';
import { isPromptCancellation, reportError } from '../utils/cli.js';

export interface ConfirmOptions {
  message: string;
  default?: boolean;
}

export interface UseCommandDependencies {
  cwd?: string;
  confirm?: (options: ConfirmOptions) => Promise<boolean>;
}

function formatValue(value: string | null): string {
  return value === null ? pc.dim('(not set)') : value;
}

function describeSource(inspection: RepositoryInspection): string {
  const scopes = [
    inspection.name.effective?.scope ?? null,
    inspection.email.effective?.scope ?? null,
  ];

  if (scopes.every((scope) => scope === null)) {
    return 'not configured';
  }

  const localScopes = scopes.filter(
    (scope) => scope === 'local' || scope === 'worktree',
  ).length;

  if (localScopes === 2) {
    return 'repository-local configuration';
  }

  if (localScopes === 1) {
    return 'partially repository-local';
  }

  return 'inherited from global or system configuration';
}

function printIdentity(
  inspection: RepositoryInspection,
  profile: Profile,
  changes: readonly IdentityChange[],
): void {
  console.log(pc.bold('Repository:'), inspection.context.root);
  console.log();
  console.log(pc.bold('Current identity:'));
  console.log(
    `  ${pc.bold('Name:')} ${formatValue(inspection.name.effective?.value ?? null)}`,
  );
  console.log(
    `  ${pc.bold('Email:')} ${formatValue(inspection.email.effective?.value ?? null)}`,
  );

  if (inspection.ssh.effective !== null) {
    console.log(
      `  ${pc.bold('SSH:')} ${inspection.ssh.effective.value} ${pc.dim(`(${inspection.ssh.effective.scope})`)}`,
    );
  }

  console.log(`  ${pc.bold('Source:')} ${describeSource(inspection)}`);
  console.log();
  console.log(pc.bold(`Proposed identity (${profile.label}):`));
  console.log(`  ${pc.bold('Name:')} ${profile.name}`);
  console.log(`  ${pc.bold('Email:')} ${profile.email}`);

  if (profile.sshKey !== undefined) {
    console.log(`  ${pc.bold('SSH key:')} ${profile.sshKey}`);
  }

  if (changes.length > 0) {
    console.log();
    console.log(pc.bold('Changes:'));

    for (const change of changes) {
      console.log(
        `  ${change.key}: ${formatValue(change.currentEffective)} -> ${change.proposed}`,
      );

      if (change.currentLocal.length > 1) {
        console.log(
          pc.dim(
            `    (${change.currentLocal.length} existing local values will be replaced with one)`,
          ),
        );
      }
    }
  }
}

export function createUseCommand(
  dependencies: UseCommandDependencies = {},
): Command {
  const confirmPrompt = dependencies.confirm ?? confirm;

  return new Command('use')
    .description('Apply a saved identity to the current repository')
    .argument('<profile>', 'Label of the profile to apply')
    .option('--dry-run', 'Show what would change without modifying anything')
    .action(async (label: string, options: { dryRun?: boolean }) => {
      try {
        const cwd = dependencies.cwd ?? process.cwd();
        const inspection = await inspectRepository(cwd);

        if (inspection === null) {
          console.error(pc.red('Not inside a Git repository.'));
          process.exitCode = 1;
          return;
        }

        const profiles = await listProfiles();
        const profile = findProfileByLabel(label, profiles);

        if (profile === null) {
          console.error(pc.red(`Profile "${label}" was not found.`));
          console.error(
            profiles.length === 0
              ? `No profiles are saved yet. Create one with ${pc.cyan('gitswitch add')}.`
              : `Available profiles: ${profiles.map((item) => item.label).join(', ')}.`,
          );
          process.exitCode = 1;
          return;
        }

        const changes = planIdentityChanges(inspection, profile);
        const writesSsh = changes.some(
          (change) => change.key === SSH_COMMAND_KEY,
        );

        if (profile.sshKey !== undefined && writesSsh) {
          const sshIssue = await validateSshKeyPath(profile.sshKey);

          if (sshIssue !== null) {
            console.error(pc.red(sshIssue));
            console.error('No changes were made.');
            process.exitCode = 1;
            return;
          }
        }
        const hasLocalIdentity =
          inspection.name.local.length > 0 ||
          inspection.email.local.length > 0 ||
          inspection.ssh.local.length > 0;

        console.log(pc.bold('GitSwitch'));
        console.log();

        if (hasLocalIdentity && changes.length > 0) {
          console.log(pc.bold('Existing Git identity detected.'));
          console.log();
        }

        printIdentity(inspection, profile, changes);

        if (profile.sshKey !== undefined && writesSsh) {
          const key = await inspectSshKey(profile.sshKey);

          if (!key.permissionsRestrictive) {
            console.log();
            console.log(
              pc.yellow(
                `Note: ${key.path} is readable by group or others (mode ${key.mode?.toString(8)}). Run "chmod 600 ${key.path}".`,
              ),
            );
          }
        }

        for (const warning of inspection.warnings) {
          console.log();
          console.log(pc.yellow(`Note: ${warning}`));
        }

        if (changes.length === 0) {
          console.log();
          console.log(
            `This repository already uses the ${pc.bold(`"${profile.label}"`)} identity.`,
          );
          console.log('No changes are needed.');
          return;
        }

        if (inspection.blockingIssues.length > 0) {
          console.log();
          console.error(
            pc.red('GitSwitch cannot safely modify this repository:'),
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
            'Confirmation required: yes (GitSwitch would ask before writing).',
          );
          console.log(pc.yellow('Dry run: no changes were made.'));
          return;
        }

        let approved: boolean;

        try {
          approved = await confirmPrompt({
            message: hasLocalIdentity
              ? 'Do you want to replace the existing repository identity?'
              : 'Apply this identity to this repository?',
            default: false,
          });
        } catch (error) {
          if (isPromptCancellation(error)) {
            console.log();
            console.log(pc.yellow('Identity switch cancelled.'));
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

        const { backupPath } = await applyIdentityChanges(
          inspection,
          profile,
          changes,
        );

        console.log();
        console.log(
          `${pc.green('✓')} Applied profile ${pc.bold(`"${profile.label}"`)} to this repository.`,
        );

        for (const change of changes) {
          console.log(
            `  ${pc.bold(change.key)} = ${proposedValue(profile, change.key)}`,
          );
        }

        console.log(`  ${pc.bold('Backup:')} ${pc.dim(backupPath)}`);
      } catch (error) {
        reportError(error);
      }
    });
}
