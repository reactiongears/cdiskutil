import path from 'node:path';

// Dev-only environment overrides. index.ts calls readDevOverrides only inside an
// `import.meta.env.DEV || import.meta.env.MODE === 'smoke'` block, so a production build removes
// this function (and the variable names in it) together with the call. It also refuses to read
// anything when the app is packaged, so even a smoke-mode bundle ignores them once installed.
//
//   CDU_USER_DATA_DIR  absolute directory used instead of Electron's userData
//   CDU_DEV_ROOTS      absolute directories (path-delimiter separated) scanned instead of the
//                      settings' dev roots
//   CDU_SELFTEST=1     run the self-test (`npm run smoke:selftest`): hidden window, no
//                      single-instance lock, then exit. Never honoured by a packaged app.

export interface DevOverrides {
  userDataDir?: string;
  devRoots?: string[];
  selftest?: true;
}

export function readDevOverrides(
  env: Readonly<Record<string, string | undefined>>,
  opts: { isPackaged: boolean },
): DevOverrides {
  if (opts.isPackaged) return {};
  const out: DevOverrides = {};
  const userData = env['CDU_USER_DATA_DIR'];
  if (userData !== undefined && path.isAbsolute(userData) && !userData.includes('\0')) {
    out.userDataDir = userData;
  }
  const roots = (env['CDU_DEV_ROOTS'] ?? '')
    .split(path.delimiter)
    .filter((root) => root !== '' && path.isAbsolute(root) && !root.includes('\0'));
  if (roots.length > 0) out.devRoots = roots;
  if (env['CDU_SELFTEST'] === '1') out.selftest = true;
  return out;
}
