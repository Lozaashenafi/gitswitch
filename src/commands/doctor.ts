import { Command } from 'commander';
import pc from 'picocolors';

import { runDoctor } from '../core/doctor.js';
import { reportError } from '../utils/cli.js';

export interface DoctorCommandDependencies {
  cwd?: string;
}

const icons = {
  ok: pc.green('✓'),
  warning: pc.yellow('!'),
  error: pc.red('✗'),
} as const;

export function createDoctorCommand(
  dependencies: DoctorCommandDependencies = {},
): Command {
  return new Command('doctor')
    .description(
      'Diagnose GitSwitch configuration and repository identity without changing anything',
    )
    .action(async () => {
      try {
        const report = await runDoctor(dependencies.cwd ?? process.cwd());

        console.log(pc.bold('GitSwitch Doctor'));

        for (const section of report.sections) {
          console.log();
          console.log(pc.bold(section.title));

          for (const check of section.checks) {
            console.log(`  ${icons[check.status]} ${check.label}`);

            if (check.detail !== undefined) {
              console.log(pc.dim(`      ${check.detail}`));
            }
          }
        }

        console.log();

        if (report.errors > 0) {
          console.log(
            pc.red(
              `Result: ${report.errors} error${report.errors === 1 ? '' : 's'} detected.`,
            ),
          );
          console.log(
            pc.dim('Nothing was changed. Fix the errors above and run doctor again.'),
          );
          process.exitCode = 1;
        } else if (report.warnings > 0) {
          console.log(
            pc.yellow(
              `Result: No errors detected, but ${report.warnings} warning${report.warnings === 1 ? '' : 's'} need attention.`,
            ),
          );
        } else {
          console.log(pc.green('Result: No problems detected.'));
        }
      } catch (error) {
        reportError(error);
      }
    });
}
