import {
  getEffectiveGitConfigValue,
  getGitConfigValue,
} from './git.js';

export type IdentitySource = 'inherited' | 'local' | 'partial' | 'unset';

export interface RepositoryIdentity {
  /** Effective values Git would use for commits in this repository. */
  name: string | null;
  email: string | null;
  /** Effective `core.sshCommand`, or null when SSH uses Git's defaults. */
  sshCommand: string | null;
  /** Values explicitly set in the repository-local configuration. */
  localName: string | null;
  localEmail: string | null;
  localSshCommand: string | null;
  source: IdentitySource;
}

export async function getRepositoryIdentity(
  cwd: string = process.cwd(),
): Promise<RepositoryIdentity> {
  const [name, email, sshCommand, localName, localEmail, localSshCommand] =
    await Promise.all([
      getEffectiveGitConfigValue('user.name', cwd),
      getEffectiveGitConfigValue('user.email', cwd),
      getEffectiveGitConfigValue('core.sshCommand', cwd),
      getGitConfigValue('user.name', 'local', cwd),
      getGitConfigValue('user.email', 'local', cwd),
      getGitConfigValue('core.sshCommand', 'local', cwd),
    ]);

  let source: IdentitySource;

  if (name === null && email === null) {
    source = 'unset';
  } else if (localName !== null && localEmail !== null) {
    source = 'local';
  } else if (localName === null && localEmail === null) {
    source = 'inherited';
  } else {
    source = 'partial';
  }

  return {
    name,
    email,
    sshCommand,
    localName,
    localEmail,
    localSshCommand,
    source,
  };
}
