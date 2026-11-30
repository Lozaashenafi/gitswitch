import { Command } from 'commander';
import pc from 'picocolors';

import { getRepositoryRoot } from '../core/git.js';

export function createRepoCommand(): Command {
  return new Command('repo')
    .description('Show the root of the current Git repository')
    .action(async () => {
      try {
        const root = await getRepositoryRoot();

        if (root === null) {
          console.error(pc.red('Not inside a Git repository.'));
          process.exitCode = 1;
          return;
        }

        console.log(`${pc.bold('Repository root:')} ${root}`);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        console.error(pc.red(message));
        process.exitCode = 1;
      }
    });
}
