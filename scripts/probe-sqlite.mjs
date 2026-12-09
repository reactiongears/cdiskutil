// Picks the SQLite driver for the cache store (spec 4). Exits 0 only when node:sqlite is usable
// everywhere the app needs it; otherwise exits 1 and the fallback (better-sqlite3 + @electron/rebuild)
// documented in docs/dependencies.md applies.
//
// Checks, cheapest first (fail-fast):
//   1. process.versions.node >= 22.13 (node:sqlite unflagged)
//   2. node:sqlite imports under the Node that runs Vitest and runs a query
//   3. the electron-vite build keeps node:sqlite external (not bundled, prefix not stripped)
//   4. node:sqlite loads inside the real pinned Electron
//
// CDU_PROBE_SIMULATE_FAIL=<node-version|import|bundle|electron> forces that check to fail (tests).
import { spawnSync } from 'node:child_process';
import { mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const simulate = process.env.CDU_PROBE_SIMULATE_FAIL ?? '';
const results = [];

function fail(check, detail) {
  console.error(`probe:sqlite FAIL [${check}] ${detail}`);
  console.error(
    'probe:sqlite no usable node:sqlite: use better-sqlite3 + @electron/rebuild (docs/dependencies.md)',
  );
  process.exit(1);
}

function pass(check, detail) {
  results.push(check);
  console.log(`probe:sqlite ok   [${check}] ${detail}`);
}

function compareVersions(a, b) {
  const pa = a.split('.').map(Number);
  const pb = b.split('.').map(Number);
  for (let i = 0; i < 3; i++) {
    const d = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (d !== 0) return d;
  }
  return 0;
}

function* walk(dir) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) yield* walk(full);
    else if (/\.(c|m)?js$/.test(entry.name)) yield full;
  }
}

// node:sqlite must stay an external import. A bundler that strips the `node:` prefix emits a bare
// "sqlite" specifier, which is not resolvable at runtime. A bundled copy would contain the class.
function inspectBundle(dir) {
  let external = 0;
  for (const file of walk(dir)) {
    const code = readFileSync(file, 'utf8');
    if (/(?:from|import|require\()\s*\(?\s*["']sqlite["']/.test(code)) {
      return { ok: false, detail: `${file} imports bare "sqlite" (node: prefix stripped)` };
    }
    if (/class\s+DatabaseSync\b/.test(code)) {
      return { ok: false, detail: `${file} bundles a DatabaseSync implementation` };
    }
    if (/["']node:sqlite["']/.test(code)) external += 1;
  }
  return { ok: true, external };
}

// 1. Node version
const nodeVersion = simulate === 'node-version' ? '22.12.0' : process.versions.node;
if (compareVersions(nodeVersion, '22.13.0') < 0) {
  fail('node-version', `node ${nodeVersion} < 22.13 (node:sqlite is flagged below 22.13)`);
}
pass('node-version', `node ${nodeVersion}`);

// 2. node:sqlite under Vitest's Node
try {
  if (simulate === 'import') throw new Error('simulated import failure');
  const { DatabaseSync } = await import('node:sqlite');
  const db = new DatabaseSync(':memory:');
  const row = db.prepare('SELECT sqlite_version() AS v').get();
  db.close();
  pass('node-import', `sqlite ${row.v}`);
} catch (err) {
  fail('node-import', err instanceof Error ? err.message : String(err));
}

// 3. Build output keeps node:sqlite external
try {
  if (simulate === 'bundle') throw new Error('simulated bundling failure');
  const npm = process.platform === 'win32' ? 'npm.cmd' : 'npm';
  const build = spawnSync(npm, ['run', 'build'], { cwd: root, encoding: 'utf8' });
  if (build.status !== 0) throw new Error(`npm run build failed\n${build.stdout}\n${build.stderr}`);
  const real = inspectBundle(join(root, 'out/main'));
  if (!real.ok) throw new Error(real.detail);

  // Fixture build: the cache store itself, so the check bites before main imports it.
  const probeDir = join(root, 'out/.probe-sqlite');
  rmSync(probeDir, { recursive: true, force: true });
  mkdirSync(probeDir, { recursive: true });
  const configPath = join(probeDir, 'electron.vite.config.mjs');
  writeFileSync(
    configPath,
    `import { resolve } from 'node:path';
import { defineConfig } from 'electron-vite';
const root = ${JSON.stringify(root)};
export default defineConfig({
  main: {
    resolve: { alias: { '@shared': resolve(root, 'src/shared'), '@lib': resolve(root, 'src/lib'), '@node': resolve(root, 'src/node') } },
    build: {
      outDir: ${JSON.stringify(join(probeDir, 'main'))},
      emptyOutDir: true,
      rollupOptions: { input: { index: resolve(root, 'src/main/cache/cache-store.ts') } },
    },
  },
});
`,
  );
  const fixture = spawnSync(
    join(root, 'node_modules/.bin/electron-vite'),
    ['build', root, '--config', configPath],
    { cwd: root, encoding: 'utf8' },
  );
  if (fixture.status !== 0)
    throw new Error(`fixture build failed\n${fixture.stdout}\n${fixture.stderr}`);
  const fx = inspectBundle(join(probeDir, 'main'));
  if (!fx.ok) throw new Error(fx.detail);
  if (fx.external === 0)
    throw new Error('fixture bundle never references node:sqlite as an external');
  rmSync(probeDir, { recursive: true, force: true });
  pass(
    'build-external',
    `out/main clean; cache-store bundle keeps node:sqlite external (${fx.external} ref)`,
  );
} catch (err) {
  fail('build-external', err instanceof Error ? err.message : String(err));
}

// 4. The real pinned Electron
try {
  if (simulate === 'electron') throw new Error('simulated electron failure');
  const scratch = join(root, 'out/.probe-sqlite-electron');
  mkdirSync(scratch, { recursive: true });
  const mainFile = join(scratch, 'main.cjs');
  writeFileSync(
    mainFile,
    `const { app } = require('electron');
app.whenReady().then(() => {
  try {
    const { DatabaseSync } = require('node:sqlite');
    const db = new DatabaseSync(':memory:');
    const v = db.prepare('SELECT sqlite_version() AS v').get().v;
    db.close();
    console.log('CDU_PROBE ' + JSON.stringify({ electron: process.versions.electron, node: process.versions.node, sqlite: v }));
    app.exit(0);
  } catch (err) {
    console.error('CDU_PROBE_ERROR ' + (err && err.message));
    app.exit(1);
  }
});
`,
  );
  const electronBin = join(root, 'node_modules/.bin/electron');
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  const run = spawnSync(electronBin, [mainFile], {
    cwd: root,
    encoding: 'utf8',
    env,
    timeout: 60_000,
  });
  rmSync(scratch, { recursive: true, force: true });
  const line = (run.stdout ?? '').split('\n').find((l) => l.startsWith('CDU_PROBE '));
  if (run.status !== 0 || !line)
    throw new Error(`electron exited ${run.status}\n${run.stdout}\n${run.stderr}`);
  const info = JSON.parse(line.slice('CDU_PROBE '.length));
  if (compareVersions(info.node, '22.13.0') < 0)
    throw new Error(`electron node ${info.node} < 22.13`);
  pass('electron-load', `electron ${info.electron} (node ${info.node}, sqlite ${info.sqlite})`);
} catch (err) {
  fail('electron-load', err instanceof Error ? err.message : String(err));
}

console.log(`probe:sqlite driver=node:sqlite (${results.length}/4 checks passed)`);
