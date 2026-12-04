import { z } from 'zod';

export const BACKUP_VERSION = 1;

export const IDENTITY_KEYS = ['user.name', 'user.email'] as const;

export type IdentityKey = (typeof IDENTITY_KEYS)[number];

/**
 * Repository-local key that selects the SSH identity for this repository.
 * `identitiesOnly` is encoded in the generated command, not here.
 */
export const SSH_COMMAND_KEY = 'core.sshCommand' as const;

/** Every key GitSwitch can back up, change, and restore. */
export const MANAGED_KEYS = [
  'user.name',
  'user.email',
  SSH_COMMAND_KEY,
] as const;

export type ManagedKey = (typeof MANAGED_KEYS)[number];

/** Repository-local values for one key before a GitSwitch operation. */
export const BackupKeyStateSchema = z
  .object({
    present: z.boolean(),
    values: z.array(z.string()),
  })
  .strict();

export type BackupKeyState = z.infer<typeof BackupKeyStateSchema>;

const BackupKeysSchema = z
  .object({
    'user.name': BackupKeyStateSchema.optional(),
    'user.email': BackupKeyStateSchema.optional(),
    'core.sshCommand': BackupKeyStateSchema.optional(),
  })
  .strict();

const AppliedSchema = z
  .object({
    'user.name': z.string().optional(),
    'user.email': z.string().optional(),
    'core.sshCommand': z.string().optional(),
  })
  .strict();

/**
 * Persistent record of one `gitswitch use` operation.
 *
 * The format is versioned and strictly validated: `undo` must never act on a
 * record it does not fully understand. Unknown fields, unknown keys, and
 * inconsistent values are rejected rather than guessed at.
 */
export const BackupRecordSchema = z
  .object({
    version: z.literal(BACKUP_VERSION),
    operation: z.literal('use'),
    createdAt: z.string(),
    profile: z.string().min(1),
    repositoryRoot: z.string().min(1),
    gitDir: z.string().min(1),
    localConfigPath: z.string().min(1),
    keys: BackupKeysSchema,
    applied: AppliedSchema,
  })
  .strict()
  .superRefine((record, context) => {
    if (Number.isNaN(Date.parse(record.createdAt))) {
      context.addIssue({
        code: 'custom',
        path: ['createdAt'],
        message: 'createdAt is not a valid date.',
      });
    }

    const recordedKeys = Object.keys(record.keys) as ManagedKey[];

    if (recordedKeys.length === 0) {
      context.addIssue({
        code: 'custom',
        path: ['keys'],
        message: 'The backup does not record any identity keys.',
      });
    }

    for (const key of recordedKeys) {
      const state = record.keys[key];

      if (state === undefined) {
        continue;
      }

      if (state.present && state.values.length === 0) {
        context.addIssue({
          code: 'custom',
          path: ['keys', key],
          message: 'A present value must record at least one value.',
        });
      }

      if (!state.present && state.values.length > 0) {
        context.addIssue({
          code: 'custom',
          path: ['keys', key],
          message: 'An absent value must not record any values.',
        });
      }

      if (record.applied[key] === undefined) {
        context.addIssue({
          code: 'custom',
          path: ['applied', key],
          message: 'The backup is missing the value this operation applied.',
        });
      }
    }

    for (const key of Object.keys(record.applied)) {
      if (!(key in record.keys)) {
        context.addIssue({
          code: 'custom',
          path: ['applied', key],
          message: 'The backup applies a key it did not record a previous value for.',
        });
      }
    }
  });

export type BackupRecord = z.infer<typeof BackupRecordSchema>;

export function describeBackupIssues(
  error: z.ZodError,
): string {
  return error.issues
    .map((issue) => {
      const location = issue.path.length > 0 ? issue.path.join('.') : 'backup';
      return `${location}: ${issue.message}`;
    })
    .join('; ');
}
