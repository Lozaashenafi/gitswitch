import {
  CONFIG_VERSION,
  ProfileSchema,
  type Config,
  type Profile,
} from '../types/config.js';
import {
  ProfileError,
  type ProfileErrorCode,
} from '../utils/errors.js';
import { getConfigPath } from '../utils/paths.js';
import { loadConfig, saveConfig } from './config.js';

export interface ProfileInput {
  label: string;
  name: string;
  email: string;
  /** Optional; an empty string is stored as no SSH key. */
  sshKey?: string;
}

export interface ProfileOptions {
  configPath?: string;
}

export interface MatchableIdentity {
  name: string | null;
  email: string | null;
}

function errorCodeForField(field: PropertyKey | undefined): ProfileErrorCode {
  if (field === 'label') {
    return 'invalid_label';
  }

  if (field === 'name') {
    return 'invalid_name';
  }

  if (field === 'sshKey') {
    return 'invalid_ssh_key';
  }

  return 'invalid_email';
}

function resolveConfigPath(options: ProfileOptions): string {
  return options.configPath ?? getConfigPath();
}

function isDuplicateLabel(
  label: string,
  existingProfiles: readonly Profile[],
): boolean {
  const normalizedLabel = label.trim().toLowerCase();
  return existingProfiles.some(
    (profile) => profile.label.toLowerCase() === normalizedLabel,
  );
}

export function validateProfileLabel(
  label: string,
  existingProfiles: readonly Profile[],
): string | null {
  const result = ProfileSchema.shape.label.safeParse(label);

  if (!result.success) {
    return result.error.issues[0]?.message ?? 'Invalid profile label.';
  }

  if (isDuplicateLabel(result.data, existingProfiles)) {
    return `A profile labelled "${result.data}" already exists.`;
  }

  return null;
}

export function validateAuthorName(name: string): string | null {
  const result = ProfileSchema.shape.name.safeParse(name);
  return result.success
    ? null
    : (result.error.issues[0]?.message ?? 'Invalid author name.');
}

export function validateAuthorEmail(email: string): string | null {
  const result = ProfileSchema.shape.email.safeParse(email);
  return result.success
    ? null
    : (result.error.issues[0]?.message ?? 'Invalid author email.');
}

/**
 * Validate and normalize a complete profile. Duplicate labels are compared
 * case-insensitively after trimming.
 */
export function validateProfile(
  input: ProfileInput,
  existingProfiles: readonly Profile[],
): Profile {
  const sshKey = input.sshKey?.trim();
  const result = ProfileSchema.safeParse({
    label: input.label,
    name: input.name,
    email: input.email,
    ...(sshKey === undefined || sshKey.length === 0 ? {} : { sshKey }),
  });

  if (!result.success) {
    const issue = result.error.issues[0];
    throw new ProfileError(
      errorCodeForField(issue?.path[0]),
      issue?.message ?? 'Invalid profile.',
    );
  }

  if (isDuplicateLabel(result.data.label, existingProfiles)) {
    throw new ProfileError(
      'duplicate_label',
      `A profile labelled "${result.data.label}" already exists.`,
    );
  }

  return result.data;
}

export async function listProfiles(
  options: ProfileOptions = {},
): Promise<Profile[]> {
  const config = await loadConfig(resolveConfigPath(options));
  return config?.profiles ?? [];
}

/**
 * Append a profile without replacing existing configuration or profiles.
 */
export async function addProfile(
  input: ProfileInput,
  options: ProfileOptions = {},
): Promise<Profile> {
  const configPath = resolveConfigPath(options);
  const config = await loadConfig(configPath);
  const existingProfiles = config?.profiles ?? [];
  const profile = validateProfile(input, existingProfiles);

  const updatedConfig: Config = {
    version: config?.version ?? CONFIG_VERSION,
    profiles: [...existingProfiles, profile],
  };

  await saveConfig(updatedConfig, { configPath, overwrite: true });
  return profile;
}

export function findProfileByLabel(
  label: string,
  profiles: readonly Profile[],
): Profile | null {
  const normalizedLabel = label.trim().toLowerCase();

  return (
    profiles.find(
      (profile) => profile.label.trim().toLowerCase() === normalizedLabel,
    ) ?? null
  );
}

/**
 * Match using the exact name and email pair. A profile is not tied to a
 * provider or authentication method, so only the commit identity is compared.
 */
export function findMatchingProfile(
  identity: MatchableIdentity,
  profiles: readonly Profile[],
): Profile | null {
  if (identity.name === null || identity.email === null) {
    return null;
  }

  const name = identity.name.trim();
  const email = identity.email.trim();

  if (name.length === 0 || email.length === 0) {
    return null;
  }

  return (
    profiles.find(
      (profile) => profile.name === name && profile.email === email,
    ) ?? null
  );
}
