# GitSwitch

GitSwitch is a provider-independent Git identity manager for developers who use
multiple Git identities.

## The problem

Developers often have several identities: personal, work, freelance, or
client-specific. Switching between them usually means editing global Git
settings, changing account-level configuration, or remembering to set
`user.name` and `user.email` for every repository.

GitSwitch keeps identity selection scoped to a repository. It stores its own
configuration separately from Git's configuration and is designed to inspect
existing state before changing anything.

GitSwitch deliberately separates two concerns:

- **Git identity** — `user.name` and `user.email`.
- **Authentication** — SSH keys, HTTPS credentials, credential helpers, and
  other authentication mechanisms.

Profiles are user-defined identities, not provider accounts. A "personal"
profile does not imply GitHub, and a "work" profile does not imply GitLab.
GitSwitch is intended to work with GitHub, GitLab, Bitbucket, self-hosted Git
servers, and other Git-compatible hosts.

## Status

GitSwitch is in an early phase. The CLI can create and list Git identity
profiles, inspect the current repository identity, apply a saved profile to
the current repository's local Git configuration with confirmation, dry-run
support, verification, and rollback, restore a previous identity from a
backup, and diagnose its own configuration read-only. Profile editing and
authentication management are not implemented yet.

### Implemented

- Versioned GitSwitch configuration schema validated with Zod.
- XDG-aware configuration path resolution
  (`$XDG_CONFIG_HOME/gitswitch/config.json`, falling back to
  `~/.config/gitswitch/config.json`).
- Atomic configuration writes with restrictive directory (`0700`) and file
  (`0600`) permissions.
- Explicit handling of missing, malformed, and unsupported-version
  configuration.
- Repository detection and repository-root discovery.
- Read-only inspection of Git configuration scopes (local, global, system, and
  worktree).
- Profile creation with validated, trimmed, case-insensitively unique labels.
- Profile listing and exact name/email matching against the current identity.
- Detection of repository-local, inherited, partially local, and unset
  identities.
- Applying a saved profile to repository-local configuration only, with a
  confirmation prompt that defaults to No.
- `--dry-run` previews of the repository, current identity, proposed identity,
  and affected keys.
- Origin- and scope-aware configuration checks that refuse to continue when an
  identity comes from included files, worktree configuration, command-scope
  overrides, or `GIT_CONFIG*` environment redirection.
- Persistent backups under `$XDG_CONFIG_HOME/gitswitch/backups/` before any
  change, recording present and absent values (including multiple values).
- Post-write verification and rollback of only the modified keys on failure.
- A per-repository lock to prevent concurrent GitSwitch operations from
  interleaving.
- Restoring the previous identity from a validated backup with `gitswitch
  undo`, including backup listing, specific backup selection, and dry runs.
- Conflict detection when the identity changed after the backup was created;
  the restore prompt defaults to No.
- A strictly validated, versioned backup record format that rejects malformed,
  corrupted, and unsupported backups.
- A read-only `gitswitch doctor` command that reports Git, configuration,
  identity, and backup health without changing anything.
- `gitswitch add`, `gitswitch list`, `gitswitch current`, `gitswitch use`,
  `gitswitch undo`, `gitswitch doctor`, `gitswitch repo`, and `gitswitch
  config-path` commands.

### Planned

- Editing and deleting profiles.
- Optional authentication guidance for SSH keys and credential helpers.
- Automatic directory- or remote-based profile selection.

## Tech stack

- Node.js 22+
- TypeScript (strict, ESM)
- Commander.js
- `@inquirer/prompts`
- Zod
- Execa
- Picocolors
- Vitest
- tsup
- tsx

## Installation

```bash
git clone <repository-url>
cd gitswitch
npm install
npm run build
npm link        # optional: makes `gitswitch` available on your PATH
```

## Development

```bash
npm run dev          # run the CLI from TypeScript with tsx
npm run build        # build dist/ with tsup
npm test             # run the Vitest suite once
npm run typecheck    # strict TypeScript check without emitting
```

To run the development CLI directly:

```bash
npm run dev -- add
npm run dev -- list
npm run dev -- current
npm run dev -- use work
npm run dev -- use work --dry-run
npm run dev -- undo
npm run dev -- undo --list
npm run dev -- undo --dry-run
npm run dev -- doctor
npm run dev -- repo
npm run dev -- config-path
```

## Available commands

```bash
gitswitch add           # interactively create a Git identity profile
gitswitch list          # list saved profiles
gitswitch current       # inspect the current repository Git identity
gitswitch use <profile> # apply a profile to this repository's local config
gitswitch use <profile> --dry-run  # preview without changing anything
gitswitch undo          # restore the previous identity from the latest backup
gitswitch undo --list   # list backups for this repository
gitswitch undo --backup <backup-id>  # restore a specific backup
gitswitch undo --dry-run  # preview a restore without changing anything
gitswitch doctor        # diagnose GitSwitch and this repository (read-only)
gitswitch repo          # show the root of the current Git repository
gitswitch config-path   # show the GitSwitch configuration file path
gitswitch --help        # list commands
gitswitch --version     # show the version
```

`gitswitch current` compares the effective Git `user.name` and `user.email`
with every saved profile and reports the label of an exact match. It also
reports whether the identity comes from repository-local configuration or is
inherited from another scope.

`gitswitch use <profile>` inspects the effective and repository-local
identity, shows the current and proposed values, and writes only to
repository-local configuration after an explicit confirmation that defaults
to No. If the effective identity already matches the profile, no changes are
needed. `--dry-run` prints the same information plus the keys that would
change and exits without prompting or writing.

`gitswitch undo` finds the backups recorded for the current repository, shows
the current identity and the identity the backup would restore, and writes
only the keys recorded in the backup after a confirmation that defaults to No.
Keys that were absent before the switch are restored as absent, and multiple
previous values are restored in order. If the identity no longer matches the
value the backup recorded as applied (for example, because it was edited
manually), GitSwitch shows the conflict and asks before overwriting it; the
prompt still defaults to No. `--list` shows every backup with its ID, creation
time, repository, profile, and the previous and applied identities. `--backup`
selects a specific backup and validates that it belongs to this repository.
`--dry-run` shows the same plan without prompting, writing, or creating a
backup. Backups are never deleted automatically.

`gitswitch doctor` is read-only. It checks whether Git is installed and the
current directory is a repository, validates the GitSwitch configuration file
and its permissions, reports the effective identity and whether it matches a
saved profile, flags configuration overrides that would prevent safe
switching, and inspects backup files. Problems are reported with suggested
next steps; doctor never repairs anything automatically. It exits with a
non-zero status when an error is found; warnings do not change the status.

`gitswitch current`, `gitswitch use`, `gitswitch undo`, and `gitswitch repo`
exit with a non-zero status and a friendly error when run outside a Git
repository. `gitswitch doctor` still runs outside a repository and reports the
missing repository as a warning, so configuration problems can be diagnosed
anywhere.

## Safety principles

GitSwitch is being built to protect existing developer configuration:

- Only repository-local Git configuration is modified, always with an explicit
  `--local` scope. An unscoped Git write is never used.
- Global and system Git configuration are never modified. Tests verify the
  files are byte-identical after an operation.
- Included configuration files are never modified. If the effective identity
  comes from an include, GitSwitch refuses and explains why.
- Worktree-specific configuration is never modified. An identity that comes
  from a worktree config causes GitSwitch to stop rather than write a value
  that would not take effect.
- `GIT_CONFIG`, `GIT_CONFIG_COUNT`, `GIT_CONFIG_KEY_*`, and
  `GIT_CONFIG_PARAMETERS` overrides are detected and cause a refusal.
- `~/.ssh/config` will never be overwritten.
- Existing SSH keys will never be deleted, copied, or overwritten.
- Private key contents and plaintext access tokens will never be stored.
- Existing remote URLs are preserved.
- Existing configuration is inspected before any change. Only the keys being
  changed are written; unrelated local configuration is left untouched.
- Conflicting values are shown to the user, and confirmation prompts default
  to **No**.
- Declining a prompt or using `--dry-run` leaves the system completely
  unchanged and creates no backup.
- A backup is written to `$XDG_CONFIG_HOME/gitswitch/backups/<repository>/`
  before the first modification, with `0700`/`0600` permissions.
- A per-repository lock prevents concurrent GitSwitch operations.
- The repository config is hashed before writing; if it changed since
  inspection, the operation aborts without writing.
- `undo` reads only backups whose version, schema, repository path, and local
  config path all match. Malformed, corrupted, unsupported, and other
  repositories' backups are rejected rather than guessed at.
- `undo` restores only the keys recorded in the backup, restores absent values
  as absent, and verifies each restored key. If a restore fails, the values
  that were present before the restore are written back and verified.
- `undo` never deletes or rewrites backup files, and a dry run creates no
  backup.
- `doctor` only reads Git configuration, GitSwitch configuration, and backup
  files. It never writes, repairs, or deletes anything.
- After writing, the effective identity is verified. If anything fails, only
  the modified keys are restored, the restore is verified, and GitSwitch
  reports both the original and any rollback failure.

Profile commands only write GitSwitch's own configuration file, and adding a
profile refuses to replace an existing label.

## Transaction and crash consistency

Git has no command that updates several configuration keys in one transaction,
and GitSwitch deliberately does not rewrite `.git/config` itself: doing so
would bypass Git's own lock file, could lose comments or formatting, and could
clobber concurrent writes. `use` therefore performs one atomic `git config
--local --replace-all` per changed key under a GitSwitch lock, with a
persistent backup written first and key-level verification and rollback
afterwards. `undo` uses the same approach in reverse (unset, then add each
recorded value), with an in-memory snapshot used for rollback.

This means the pair of writes is **not** a single filesystem transaction. If
the process or machine crashes between the two `git config` calls, the
repository can be left with one key updated and one unchanged. The backup is
written before the first write, so the original values remain recoverable.

- For a crashed `use`, run `gitswitch undo` (re-running it is safe; keys
  already at their previous values are skipped) or apply the profile again.
- For a crashed `undo`, run `gitswitch undo` again. Keys already restored are
  detected and skipped, so the retry completes the remaining keys without
  reporting a conflict.

Full crash atomicity is not claimed. The two-write window is the reason the
backup is persistent rather than held only in memory.

## Current limitations

- No profile editing or deletion yet.
- No authentication or SSH handling yet.
- No automatic switching based on directory or remote URL.
- `undo` restores local keys only. If the effective identity was inherited
  before the switch and the stored previous values were absent, the inherited
  value becomes effective again after undo, but GitSwitch does not modify
  global or system configuration.
- Undo conflict detection compares repository-local values. Changes to global
  or system configuration after the backup are not treated as conflicts.
- `undo` does not create a new backup record. Its rollback is in memory, and a
  crash in the middle of a restore is recovered by re-running `undo`.
- Stale lock files older than ten minutes are replaced; otherwise a lock must
  be removed manually.
- Windows is not explicitly tested in this phase.

## License

MIT
