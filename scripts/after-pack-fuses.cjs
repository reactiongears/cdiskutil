'use strict';
/* eslint-disable no-undef, @typescript-eslint/no-require-imports -- CommonJS file required by electron-builder */
// electron-builder afterPack hook (electron-builder.yml: afterPack). Flips the Electron fuses of the
// packaged app. Runs before electron-builder's own signing step, so with `identity: null` the
// hook is also responsible for the ad-hoc signature Apple Silicon needs after the binary changes.
//
// FUSE_SETTINGS is the single source of truth; tests/packaging/fuses-config.test.ts asserts it.
//
//   RunAsNode off                              ELECTRON_RUN_AS_NODE cannot turn the app into plain node
//   EnableNodeCliInspectArguments off          --inspect and friends are ignored
//   EnableNodeOptionsEnvironmentVariable off   NODE_OPTIONS is ignored
//   OnlyLoadAppFromAsar on                     no loose app/ folder next to the asar
//   EnableEmbeddedAsarIntegrityValidation on   a tampered app.asar refuses to load
//   GrantFileProtocolExtraPrivileges off       file:// pages get no extra privileges (the app uses app://)

const { execFileSync } = require('node:child_process');
const path = require('node:path');

/** Fuse name (a FuseV1Options key of @electron/fuses) -> wanted state. */
const FUSE_SETTINGS = Object.freeze({
  RunAsNode: false,
  EnableNodeCliInspectArguments: false,
  EnableNodeOptionsEnvironmentVariable: false,
  OnlyLoadAppFromAsar: true,
  EnableEmbeddedAsarIntegrityValidation: true,
  GrantFileProtocolExtraPrivileges: false,
});

/** Path of the Electron executable inside the packed app for a platform. */
function electronBinaryPath(context) {
  const { appOutDir, packager } = context;
  const platform = packager.platform.name;
  if (platform === 'mac') {
    return path.join(
      appOutDir,
      `${packager.appInfo.productFilename}.app`,
      'Contents',
      'MacOS',
      packager.appInfo.productFilename,
    );
  }
  if (platform === 'windows') {
    return path.join(appOutDir, `${packager.appInfo.productFilename}.exe`);
  }
  return path.join(appOutDir, packager.executableName);
}

/** @param {import('electron-builder').AfterPackContext} context */
async function afterPack(context) {
  // @electron/fuses is ESM only.
  const { flipFuses, FuseVersion, FuseV1Options } = await import('@electron/fuses');
  const config = { version: FuseVersion.V1, resetAdHocDarwinSignature: true };
  for (const [name, enabled] of Object.entries(FUSE_SETTINGS)) {
    if (!(name in FuseV1Options)) throw new Error(`Unknown Electron fuse: ${name}`);
    config[FuseV1Options[name]] = enabled;
  }
  const binary = electronBinaryPath(context);
  if (context.packager.platform.name === 'mac') {
    // Folders synced by a file provider (iCloud Drive, ~/Documents) gain Finder/fileprovider extended
    // attributes, which make codesign refuse the bundle ("detritus not allowed").
    execFileSync('xattr', [
      '-cr',
      path.join(context.appOutDir, `${context.packager.appInfo.productFilename}.app`),
    ]);
  }
  await flipFuses(binary, config);
}

module.exports = afterPack;
module.exports.FUSE_SETTINGS = FUSE_SETTINGS;
module.exports.electronBinaryPath = electronBinaryPath;
