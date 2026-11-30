import { Command } from 'commander';
import pc from 'picocolors';

import { getRepositoryRoot } from '../core/git.js';
import { getRepositoryIdentity } from '../core/identity.js';
import { findMatchingProfile, listProfiles } from '../core/profiles.js';
import { reportError } from '../utils/cli.js';

function formatValue(value: string | null): string {
  return value ?? pc.dim('(not set)');
}

export function createCurrentCommand(): Command {
  return new Command('current')
    .description('Inspect the current repository Git identity')
    .action(async () => {
      try {
        const root = await getRepositoryRoot();

        if (root === null) {
          console.error(pc.red('Not inside a Git repository.'));
          process.exitCode = 1;
          return;
        }

        const identity = await getRepositoryIdentity();
        const profiles = await listProfiles();
        const matchingProfile = findMatchingProfile(identity, profiles);

        console.log(pc.bold('Current Repository'));
        console.log();
        console.log(`${pc.bold('Repository:')} ${root}`);
        console.log();
        console.log(pc.bold('Git identity:'));
        console.log(`  ${pc.bold('Name:')} ${formatValue(identity.name)}`);
        console.log(`  ${pc.bold('Email:')} ${formatValue(identity.email)}`);

        if (identity.source === 'local') {
          console.log(
            `  ${pc.bold('Source:')} repository-local configuration`,
          );
        } else if (identity.source === 'inherited') {
          console.log(
            `  ${pc.bold('Source:')} inherited from another configuration scope`,
          );
        } else if (identity.source === 'partial') {
          console.log(
            `  ${pc.bold('Source:')} partially repository-local`,
          );
        } else {
          console.log(`  ${pc.bold('Source:')} not configured`);
        }

        if (identity.source === 'inherited') {
          console.log();
          console.log(
            pc.dim(
              'No repository-local identity is set. Git may be inheriting these values from global, system, or included configuration.',
            ),
          );
        } else if (identity.source === 'partial') {
          console.log();
          console.log(
            pc.dim(
              'Only part of this identity is set locally; the remaining value is inherited from another configuration scope.',
            ),
          );
        } else if (identity.source === 'unset') {
          console.log();
          console.log(
            pc.yellow(
              'Git does not report a user.name or user.email for this repository.',
            ),
          );
        }

        if (identity.name === null || identity.email === null) {
          console.log();
          console.log(
            pc.yellow(
              'The current Git identity is incomplete, so it cannot match a saved profile.',
            ),
          );
        } else if (matchingProfile !== null) {
          console.log();
          console.log(
            `${pc.bold('Matching profile:')} ${pc.green(matchingProfile.label)}`,
          );
        } else if (profiles.length === 0) {
          console.log();
          console.log(
            pc.yellow(
              `No saved profiles exist yet. Create one with ${pc.cyan('gitswitch add')}.`,
            ),
          );
        } else {
          console.log();
          console.log(
            pc.yellow(
              'The current identity is not associated with a saved GitSwitch profile.',
            ),
          );
        }
      } catch (error) {
        reportError(error);
      }
    });
}
