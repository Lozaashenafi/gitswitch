import os from 'node:os';
import path from 'node:path';

/**
 * Resolve the base directory for user configuration. Respects
 * XDG_CONFIG_HOME and falls back to ~/.config.
 */
export function getConfigHome(env: NodeJS.ProcessEnv = process.env): string {
  const xdgConfigHome = env.XDG_CONFIG_HOME?.trim();
  if (xdgConfigHome) {
    return xdgConfigHome;
  }

  return path.join(os.homedir(), '.config');
}

export function getConfigDir(env: NodeJS.ProcessEnv = process.env): string {
  return path.join(getConfigHome(env), 'gitswitch');
}

export function getConfigPath(env: NodeJS.ProcessEnv = process.env): string {
  return path.join(getConfigDir(env), 'config.json');
}
