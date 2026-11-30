import { Command } from 'commander';

import { getConfigPath } from '../utils/paths.js';

export function createConfigPathCommand(): Command {
  return new Command('config-path')
    .description('Show the location of the GitSwitch configuration file')
    .action(() => {
      console.log(getConfigPath());
    });
}
