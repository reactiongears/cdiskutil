// Source invariants (spec 5.6): greps the non-test, non-fixture sources under src/main, src/node
// and src/utility. These hold regardless of what the import-boundary lint rule allows:
//   - the only worktree-removal argv is built in src/main/plan/argv.ts (and `branch -D` is never
//     built anywhere);
//   - fs.rm, rmSync and rimraf appear only in src/main/cleanup/build-dirs.ts and
//     src/node/fs/scratch-dir.ts;
//   - runMutating is imported (and called) only by src/main/cleanup/executor.ts, and
//     createExecutionPermit is used only there;
//   - node:child_process is imported only by src/node/exec/exec-core.ts.
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

const ROOT = process.cwd();
const SCAN_DIRS = ['src/main', 'src/node', 'src/utility'];

function isSourceFile(rel: string): boolean {
  if (!/\.(ts|tsx|js|mjs|cjs)$/.test(rel)) return false;
  if (/\.test\.[a-z]+$/.test(rel) || /\.d\.ts$/.test(rel)) return false;
  const parts = rel.split('/');
  return !parts.some((p) => p === '__tests__' || p === 'fixtures' || /fixture/i.test(p));
}

function listSources(): Map<string, string> {
  const out = new Map<string, string>();
  const walk = (relDir: string): void => {
    for (const entry of readdirSync(path.join(ROOT, relDir), { withFileTypes: true })) {
      const rel = `${relDir}/${entry.name}`;
      if (entry.isDirectory()) {
        if (entry.name !== 'node_modules') walk(rel);
      } else if (entry.isFile() && isSourceFile(rel)) {
        out.set(rel, readFileSync(path.join(ROOT, rel), 'utf8'));
      }
    }
  };
  for (const dir of SCAN_DIRS) walk(dir);
  return out;
}

const sources = listSources();

function filesMatching(...patterns: RegExp[]): string[] {
  return [...sources]
    .filter(([, text]) => patterns.some((re) => re.test(text)))
    .map(([rel]) => rel)
    .sort();
}

const Q = `['"\`]`;

describe('source invariants', () => {
  it('scans a real tree', () => {
    expect(sources.size).toBeGreaterThan(30);
    expect(sources.has('src/main/plan/argv.ts')).toBe(true);
    expect(sources.has('src/main/cleanup/executor.ts')).toBe(true);
    expect([...sources.keys()].some((f) => f.includes('__tests__'))).toBe(false);
  });

  it('builds the worktree-removal argv only in argv.ts, and never `branch -D`', () => {
    const removal = new RegExp(`${Q}worktree${Q}\\s*,\\s*${Q}remove${Q}`);
    expect(filesMatching(removal)).toEqual(['src/main/plan/argv.ts']);
    expect(filesMatching(new RegExp(`${Q}branch${Q}\\s*,\\s*${Q}-D${Q}`))).toEqual([]);
  });

  it('uses fs.rm, rmSync and rimraf only in build-dirs.ts and scratch-dir.ts', () => {
    const fsModule = `${Q}(?:node:)?fs(?:/promises)?${Q}`;
    const hits = filesMatching(
      /\brmSync\b/,
      /\brimraf\b/,
      // rm imported by name from fs or fs/promises
      new RegExp(`import\\s*(?:type\\s*)?\\{[^}]*\\brm\\b[^}]*\\}\\s*from\\s*${fsModule}`),
      // fs.rm(...), fsp.rm(...), promises.rm(...), require('fs').rm(...)
      /\.rm\s*\(/,
    );
    // Pre-existing violation (CDU029) tracked for removal: the probe removes its own mkdtemp
    // scratch dir and should use src/node/fs/scratch-dir.ts. This list may only shrink.
    const KNOWN_EXCEPTIONS = ['src/utility/agent-host/probe-agent.ts'];
    const allowed = ['src/main/cleanup/build-dirs.ts', 'src/node/fs/scratch-dir.ts'];
    expect(hits.filter((f) => !allowed.includes(f) && !KNOWN_EXCEPTIONS.includes(f))).toEqual([]);
    expect(hits).toEqual(expect.arrayContaining(allowed));
    // A fixed exception must be removed from the list.
    for (const f of KNOWN_EXCEPTIONS) expect(hits).toContain(f);
  });

  it('imports and calls runMutating only from executor.ts', () => {
    const importers = filesMatching(
      new RegExp(`from\\s*${Q}[^'"\`]*run-mutating${Q}`),
      new RegExp(`(?:import|require)\\s*\\(\\s*${Q}[^'"\`]*run-mutating${Q}`),
    );
    expect(importers).toEqual(['src/main/cleanup/executor.ts']);
    expect(filesMatching(/\brunMutating\b/)).toEqual([
      'src/main/cleanup/executor.ts',
      'src/main/cleanup/run-mutating.ts',
    ]);
    // One call site.
    const calls = (sources.get('src/main/cleanup/executor.ts') ?? '').match(/\brunMutating\s*\(/g);
    expect(calls).toHaveLength(1);
  });

  it('mints execution permits only in executor.ts', () => {
    expect(filesMatching(/\bcreateExecutionPermit\b/)).toEqual([
      'src/main/cleanup/execution-permit.ts',
      'src/main/cleanup/executor.ts',
    ]);
  });

  it('imports node:child_process only in exec-core.ts', () => {
    expect(filesMatching(new RegExp(`${Q}(?:node:)?child_process${Q}`))).toEqual([
      'src/node/exec/exec-core.ts',
    ]);
  });
});
