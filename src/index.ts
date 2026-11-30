#!/usr/bin/env node

import { Command } from 'commander';
import pc from 'picocolors';

import { createAddCommand } from './commands/add.js';
import { createConfigPathCommand } from './commands/config-path.js';
import { createCurrentCommand } from './commands/current.js';
import { createDoctorCommand } from './commands/doctor.js';
import { createListCommand } from './commands/list.js';
import { createRepoCommand } from './commands/repo.js';
import { createUndoCommand } from './commands/undo.js';
import { createUseCommand } from './commands/use.js';

async function main(): Promise<void> {
  const program = new Command();

  program
    .name('gitswitch')
    .description('Provider-independent Git identity manager')
    .version('0.1.0');

  program.addCommand(createAddCommand());
  program.addCommand(createListCommand());
  program.addCommand(createCurrentCommand());
  program.addCommand(createUseCommand());
  program.addCommand(createUndoCommand());
  program.addCommand(createDoctorCommand());
  program.addCommand(createRepoCommand());
  program.addCommand(createConfigPathCommand());

  await program.parseAsync(process.argv);
}

main().catch((error: unknown) => {
  const message = error instanceof Error ? error.message : String(error);
  console.error(pc.red(`GitSwitch failed: ${message}`));
  process.exitCode = 1;
});
