import { input } from '@inquirer/prompts';
import { Command } from 'commander';
import pc from 'picocolors';

import {
  addProfile,
  listProfiles,
  validateAuthorEmail,
  validateAuthorName,
  validateProfileLabel,
} from '../core/profiles.js';
import { validateSshKeyPath } from '../core/ssh.js';
import { isPromptCancellation, reportError } from '../utils/cli.js';

export function createAddCommand(): Command {
  return new Command('add')
    .description('Create a new Git identity profile')
    .action(async () => {
      try {
        const profiles = await listProfiles();

        console.log(pc.bold('Create a new Git identity profile'));
        console.log();

        const label = await input({
          message: 'Profile label',
          validate: (value) =>
            validateProfileLabel(value, profiles) ?? true,
        });

        const name = await input({
          message: 'Author name',
          validate: (value) => validateAuthorName(value) ?? true,
        });

        const email = await input({
          message: 'Author email',
          validate: (value) => validateAuthorEmail(value) ?? true,
        });

        const sshInput = await input({
          message: 'SSH private key path (optional)',
          default: '',
          validate: async (value) => {
            const trimmed = value.trim();

            if (trimmed.length === 0) {
              return true;
            }

            return (await validateSshKeyPath(trimmed)) ?? true;
          },
        });

        const sshKey = sshInput.trim();
        const profile = await addProfile({
          label,
          name,
          email,
          ...(sshKey.length === 0 ? {} : { sshKey }),
        });

        console.log();
        console.log(
          `${pc.green('✓')} Profile ${pc.bold(`"${profile.label}"`)} created successfully.`,
        );
      } catch (error) {
        if (isPromptCancellation(error)) {
          console.log();
          console.log(pc.yellow('Profile creation cancelled.'));
          process.exitCode = 130;
          return;
        }

        reportError(error);
      }
    });
}
