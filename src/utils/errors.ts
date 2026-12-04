export type ConfigErrorCode =
  | 'exists'
  | 'io'
  | 'malformed'
  | 'unsupported_version';

export class ConfigError extends Error {
  readonly code: ConfigErrorCode;

  constructor(
    code: ConfigErrorCode,
    message: string,
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.name = 'ConfigError';
    this.code = code;
  }
}

export type ProfileErrorCode =
  | 'duplicate_label'
  | 'invalid_email'
  | 'invalid_label'
  | 'invalid_name'
  | 'invalid_ssh_key';

export class ProfileError extends Error {
  readonly code: ProfileErrorCode;

  constructor(
    code: ProfileErrorCode,
    message: string,
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.name = 'ProfileError';
    this.code = code;
  }
}

export class GitError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'GitError';
  }
}

export type SwitchErrorCode =
  | 'apply_failed'
  | 'config_changed'
  | 'lock_failed'
  | 'rollback_failed'
  | 'unsafe_configuration'
  | 'verification_failed';

/**
 * Raised when applying an identity would be unsafe or fails after changes
 * have started. Callers can rely on `code` to distinguish a refused operation
 * (nothing was written) from a failed one that may have been rolled back.
 */
export class SwitchError extends Error {
  readonly code: SwitchErrorCode;

  constructor(
    code: SwitchErrorCode,
    message: string,
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.name = 'SwitchError';
    this.code = code;
  }
}

export type UndoErrorCode =
  | 'backup_invalid'
  | 'backup_not_found'
  | 'backup_repository_mismatch'
  | 'config_changed'
  | 'conflict'
  | 'nothing_to_restore'
  | 'restore_failed'
  | 'rollback_failed';

/**
 * Raised when a backup cannot be read or restored safely. A refused operation
 * has not written anything; a failed one is either rolled back or reports a
 * rollback failure explicitly.
 */
export class UndoError extends Error {
  readonly code: UndoErrorCode;

  constructor(
    code: UndoErrorCode,
    message: string,
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.name = 'UndoError';
    this.code = code;
  }
}

export function isNodeError(error: unknown): error is NodeJS.ErrnoException {
  return error instanceof Error && 'code' in error;
}
