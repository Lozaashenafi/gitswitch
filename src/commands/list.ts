import { Command } from 'commander';
import pc from 'picocolors';

import { listProfiles } from '../core/profiles.js';
import { reportError } from '../utils/cli.js';

export function createListCommand(): Command {
  return new Command('list')
    .description('List saved Git identity profiles')
    .action(async () => {
      try {
        const profiles = await listProfiles();

        console.log(pc.bold('GitSwitch Profiles'));
        console.log();

        if (profiles.length === 0) {
          console.log('No GitSwitch profiles found.');
          console.log();
          console.log(
            `Create one with ${pc.cyan('gitswitch add')}.`,
          );
          return;
        }

        profiles.forEach((profile, index) => {
          if (index > 0) {
            console.log();
          }

          console.log(pc.bold(pc.cyan(profile.label.toUpperCase())));
          console.log(`  ${pc.bold('Name:')} ${profile.name}`);
          console.log(`  ${pc.bold('Email:')} ${profile.email}`);
          console.log(
            `  ${pc.bold('SSH key:')} ${profile.sshKey ?? pc.dim('(not set)')}`,
          );
        });

        console.log();
        console.log(
          `${profiles.length} profile${profiles.length === 1 ? '' : 's'} found.`,
        );
      } catch (error) {
        reportError(error);
      }
    });
}
