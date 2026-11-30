import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { loadConfig } from '../src/core/config.js';
import {
  addProfile,
  findMatchingProfile,
  listProfiles,
  validateAuthorEmail,
  validateProfileLabel,
} from '../src/core/profiles.js';
import type { Profile } from '../src/types/config.js';

let temporaryDirectory: string;
let originalXdgConfigHome: string | undefined;

beforeEach(async () => {
  temporaryDirectory = await mkdtemp(path.join(tmpdir(), 'gitswitch-profiles-'));
  originalXdgConfigHome = process.env.XDG_CONFIG_HOME;
  process.env.XDG_CONFIG_HOME = temporaryDirectory;
});

afterEach(async () => {
  if (originalXdgConfigHome === undefined) {
    delete process.env.XDG_CONFIG_HOME;
  } else {
    process.env.XDG_CONFIG_HOME = originalXdgConfigHome;
  }

  await rm(temporaryDirectory, { recursive: true, force: true });
});

describe('addProfile', () => {
  it('creates and persists a valid profile', async () => {
    const profile = await addProfile({
      label: '  work  ',
      name: '  Loza Ashenafi  ',
      email: '  loza@company.com  ',
    });

    expect(profile).toEqual({
      label: 'work',
      name: 'Loza Ashenafi',
      email: 'loza@company.com',
    });

    const config = await loadConfig();
    expect(config?.profiles).toEqual([profile]);
  });

  it('rejects an invalid email address without saving anything', async () => {
    await expect(
      addProfile({
        label: 'work',
        name: 'Loza Ashenafi',
        email: 'not-an-email',
      }),
    ).rejects.toMatchObject({ code: 'invalid_email' });

    await expect(listProfiles()).resolves.toEqual([]);
  });

  it('rejects an empty profile label', async () => {
    await expect(
      addProfile({
        label: '   ',
        name: 'Loza Ashenafi',
        email: 'loza@company.com',
      }),
    ).rejects.toMatchObject({ code: 'invalid_label' });
  });

  it('rejects a duplicate label', async () => {
    await addProfile({
      label: 'work',
      name: 'Loza Ashenafi',
      email: 'loza@company.com',
    });

    await expect(
      addProfile({
        label: 'work',
        name: 'Someone Else',
        email: 'someone@example.com',
      }),
    ).rejects.toMatchObject({ code: 'duplicate_label' });
  });

  it('rejects a duplicate label case-insensitively', async () => {
    await addProfile({
      label: 'Work',
      name: 'Loza Ashenafi',
      email: 'loza@company.com',
    });

    await expect(
      addProfile({
        label: 'work',
        name: 'Loza Ashenafi',
        email: 'loza@personal.example',
      }),
    ).rejects.toMatchObject({ code: 'duplicate_label' });

    const config = await loadConfig();
    expect(config?.profiles).toHaveLength(1);
  });

  it('preserves existing profiles when adding another one', async () => {
    await addProfile({
      label: 'personal',
      name: 'Loza Ashenafi',
      email: 'loza@personal.example',
    });
    await addProfile({
      label: 'work',
      name: 'Loza Ashenafi',
      email: 'loza@company.com',
    });

    const config = await loadConfig();
    expect(config?.profiles.map((profile) => profile.label)).toEqual([
      'personal',
      'work',
    ]);
  });
});

describe('profile validation helpers', () => {
  it('reports an invalid email address', () => {
    expect(validateAuthorEmail('not-an-email')).toBe(
      'Enter a valid email address.',
    );
  });

  it('reports a duplicate label case-insensitively', () => {
    const profiles: Profile[] = [
      { label: 'Work', name: 'Loza', email: 'loza@company.com' },
    ];

    expect(validateProfileLabel(' WORK ', profiles)).toBe(
      'A profile labelled "WORK" already exists.',
    );
  });
});

describe('listProfiles', () => {
  it('returns an empty collection when nothing is saved', async () => {
    await expect(listProfiles()).resolves.toEqual([]);
  });

  it('lists multiple saved profiles in insertion order', async () => {
    await addProfile({
      label: 'personal',
      name: 'Loza Ashenafi',
      email: 'loza@personal.example',
    });
    await addProfile({
      label: 'work',
      name: 'Loza Ashenafi',
      email: 'loza@company.com',
    });

    await expect(listProfiles()).resolves.toEqual([
      {
        label: 'personal',
        name: 'Loza Ashenafi',
        email: 'loza@personal.example',
      },
      {
        label: 'work',
        name: 'Loza Ashenafi',
        email: 'loza@company.com',
      },
    ]);
  });
});

describe('findMatchingProfile', () => {
  const profiles: Profile[] = [
    {
      label: 'personal',
      name: 'Loza Ashenafi',
      email: 'loza@personal.example',
    },
    {
      label: 'work',
      name: 'Loza Ashenafi',
      email: 'loza@company.com',
    },
  ];

  it('matches an exact name and email pair', () => {
    expect(
      findMatchingProfile(
        { name: 'Loza Ashenafi', email: 'loza@company.com' },
        profiles,
      )?.label,
    ).toBe('work');
  });

  it('returns null for an unmatched identity', () => {
    expect(
      findMatchingProfile(
        { name: 'Loza Ashenafi', email: 'other@example.com' },
        profiles,
      ),
    ).toBeNull();
  });

  it('returns null when the identity is incomplete', () => {
    expect(
      findMatchingProfile({ name: 'Loza Ashenafi', email: null }, profiles),
    ).toBeNull();
    expect(
      findMatchingProfile({ name: null, email: 'loza@company.com' }, profiles),
    ).toBeNull();
  });
});
