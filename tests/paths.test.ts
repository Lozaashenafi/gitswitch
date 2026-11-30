import os from 'node:os';
import path from 'node:path';

import { describe, expect, it } from 'vitest';

import { getConfigDir, getConfigPath } from '../src/utils/paths.js';

describe('configuration path resolution', () => {
  it('respects XDG_CONFIG_HOME', () => {
    const env = { XDG_CONFIG_HOME: '/custom/config' };

    expect(getConfigPath(env)).toBe(
      path.join('/custom/config', 'gitswitch', 'config.json'),
    );
  });

  it('falls back to ~/.config when XDG_CONFIG_HOME is unset', () => {
    expect(getConfigPath({})).toBe(
      path.join(os.homedir(), '.config', 'gitswitch', 'config.json'),
    );
  });

  it('ignores an empty XDG_CONFIG_HOME', () => {
    expect(getConfigDir({ XDG_CONFIG_HOME: '   ' })).toBe(
      path.join(os.homedir(), '.config', 'gitswitch'),
    );
  });
});
