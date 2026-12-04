import { z } from 'zod';

export const CONFIG_VERSION = 1;

/**
 * A Git identity profile. Profiles are user-defined: they are not tied to a
 * hosting provider (GitHub, GitLab, etc.).
 */
export const ProfileSchema = z.object({
  label: z.string().trim().min(1, 'Profile label cannot be empty.'),
  name: z.string().trim().min(1, 'Author name cannot be empty.'),
  email: z
    .string()
    .trim()
    .min(1, 'Author email cannot be empty.')
    .email('Enter a valid email address.'),
  /**
   * Optional path to an SSH private key. Profiles without a key keep working
   * and leave any repository SSH configuration untouched.
   */
  sshKey: z
    .string()
    .trim()
    .min(1, 'SSH key path cannot be empty.')
    .optional(),
});

export type Profile = z.infer<typeof ProfileSchema>;

/**
 * Versioned on-disk configuration. Versioning is intentional so future
 * releases can migrate old files instead of guessing their shape.
 */
export const ConfigSchema = z.object({
  version: z.literal(CONFIG_VERSION),
  profiles: z.array(ProfileSchema).default([]),
});

export type Config = z.infer<typeof ConfigSchema>;

export const DEFAULT_CONFIG: Config = {
  version: CONFIG_VERSION,
  profiles: [],
};
