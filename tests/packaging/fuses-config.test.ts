// Packaging config (CDU037): the afterPack hook must flip exactly the six hardening fuses of the
// spec, electron-builder must run that hook, and the dmg must stay unsigned.
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

const ROOT = process.cwd();
const require = createRequire(import.meta.url);
const hook = require(path.join(ROOT, 'scripts/after-pack-fuses.cjs')) as {
  FUSE_SETTINGS: Record<string, boolean>;
};
const builderYml = readFileSync(path.join(ROOT, 'electron-builder.yml'), 'utf8');

describe('afterPack fuse config', () => {
  it('sets exactly the six hardening fuses to the wanted values', () => {
    expect(hook.FUSE_SETTINGS).toEqual({
      RunAsNode: false,
      EnableNodeCliInspectArguments: false,
      EnableNodeOptionsEnvironmentVariable: false,
      OnlyLoadAppFromAsar: true,
      EnableEmbeddedAsarIntegrityValidation: true,
      GrantFileProtocolExtraPrivileges: false,
    });
  });

  it('names only fuses that exist in the installed @electron/fuses', async () => {
    const { FuseV1Options } = await import('@electron/fuses');
    for (const name of Object.keys(hook.FUSE_SETTINGS)) {
      expect(Object.keys(FuseV1Options), name).toContain(name);
    }
  });
});

describe('electron-builder.yml', () => {
  it('runs the fuse hook and packs into an asar', () => {
    expect(builderYml).toMatch(/^afterPack:\s*scripts\/after-pack-fuses\.cjs\s*$/m);
    expect(builderYml).toMatch(/^asar:\s*true\s*$/m);
  });

  it('builds an unsigned dmg into the gitignored release directory', () => {
    expect(builderYml).toMatch(/^\s+identity:\s*null\s*$/m);
    expect(builderYml).toMatch(/target:\s*dmg/);
    expect(builderYml).toMatch(/^\s+output:\s*release\s*$/m);
    expect(readFileSync(path.join(ROOT, '.gitignore'), 'utf8')).toMatch(/^release\/$/m);
  });

  it('packages the electron-vite output (utility entries and fonts live under out/)', () => {
    expect(builderYml).toMatch(/^\s+- out\/\*\*\/\*\s*$/m);
  });
});
