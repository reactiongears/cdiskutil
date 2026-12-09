import { ESLint } from 'eslint';
import { describe, expect, it } from 'vitest';

const root = process.cwd();
const eslint = new ESLint({ cwd: root });

/** Lints `code` as if it lived at the repo-relative `filePath`; returns the rule messages. */
async function lint(filePath: string, code: string): Promise<string[]> {
  const [result] = await eslint.lintText(code, { filePath: `${root}/${filePath}` });
  return (result?.messages ?? [])
    .filter((m) => m.ruleId === 'cdu/import-boundaries')
    .map((m) => m.message);
}

type Case = [from: string, spec: string];

const ALLOWED: Case[] = [
  // shared: nothing internal beyond itself
  ['src/shared/contracts/index.ts', './scan'],
  ['src/shared/contracts/index.ts', 'zod'],
  // lib: shared (and itself)
  ['src/lib/format.ts', '@shared/contracts'],
  ['src/lib/format.ts', '../shared/contracts'],
  ['src/lib/a/b.ts', '../c'],
  // node: shared, lib, node builtins
  ['src/node/fs/walk.ts', '@shared/contracts'],
  ['src/node/fs/walk.ts', '@lib/format'],
  ['src/node/fs/walk.ts', 'node:fs/promises'],
  ['src/node/fs/walk.ts', 'fs'],
  ['src/node/fs/walk.ts', '../exec/run-command'],
  // main: shared, lib, node, electron
  ['src/main/index.ts', 'electron'],
  ['src/main/index.ts', '@shared/contracts'],
  ['src/main/index.ts', '@lib/format'],
  ['src/main/index.ts', '@node/exec/run-command'],
  ['src/main/index.ts', '../node/exec/run-command'],
  ['src/main/index.ts', 'node:path'],
  ['src/main/ipc/gateway.ts', '../cache/store'],
  // exemption: entries.ts is the only importer of src/utility/**
  ['src/main/utility/entries.ts', '../../utility/scanner/index?modulePath'],
  ['src/main/utility/entries.ts', '../../utility/agent-host/index?modulePath'],
  // scanner and agent-host: shared, lib, node (and themselves)
  ['src/utility/scanner/pipeline.ts', '@shared/contracts'],
  ['src/utility/scanner/pipeline.ts', '@lib/format'],
  ['src/utility/scanner/pipeline.ts', '@node/exec/run-command'],
  ['src/utility/scanner/pipeline.ts', 'node:fs'],
  ['src/utility/scanner/pipeline.ts', './git-state'],
  ['src/utility/agent-host/index.ts', '@shared/contracts'],
  ['src/utility/agent-host/index.ts', '@node/rpc/port-rpc'],
  ['src/utility/agent-host/index.ts', '@anthropic-ai/claude-agent-sdk'],
  // renderer: shared, lib, third-party
  ['src/renderer/app.tsx', '@shared/contracts'],
  ['src/renderer/app.tsx', '@lib/format'],
  ['src/renderer/app.tsx', '../shared/contracts'],
  ['src/renderer/app.tsx', 'react'],
  ['src/renderer/features/list.tsx', '../components/row'],
  // preload: electron and src/shared/contracts only
  ['src/preload/index.ts', 'electron'],
  ['src/preload/index.ts', '@shared/contracts'],
  ['src/preload/index.ts', '../shared/contracts/index'],
  ['src/preload/index.ts', '../shared/contracts/channels'],
  ['src/preload/bridge.ts', './channels'],
  // mutation gate: inside src/main/cleanup/** is fine (execution-permit: see named-import tests)
  ['src/main/cleanup/executor.ts', './run-mutating'],
  ['src/main/cleanup/executor.ts', './exec-mutating'],
  // exec-core: only its three importers; node:child_process only in exec-core
  ['src/node/exec/exec-core.ts', 'node:child_process'],
  ['src/node/exec/run-command.ts', './exec-core'],
  ['src/node/tool-locator.ts', './exec/exec-core'],
  ['src/main/cleanup/run-mutating.ts', '@node/exec/exec-core'],
  ['src/main/cleanup/run-mutating.ts', '../../node/exec/exec-core'],
  // chat/summary may use read services
  ['src/main/chat/session.ts', '@node/exec/run-command'],
  ['src/main/summary/service.ts', '../plan/registry'],
  // tests are not subject to the matrix
  ['src/lib/__tests__/format.test.ts', 'node:fs'],
];

const FORBIDDEN: Case[] = [
  // renderer must not reach main, node, utility, electron or node:*
  ['src/renderer/app.tsx', '../main/index'],
  ['src/renderer/app.tsx', '../node/exec/run-command'],
  ['src/renderer/app.tsx', '@node/exec/run-command'],
  ['src/renderer/app.tsx', '../utility/scanner/index'],
  ['src/renderer/app.tsx', '../preload/index'],
  ['src/renderer/app.tsx', 'electron'],
  ['src/renderer/app.tsx', 'node:fs'],
  ['src/renderer/app.tsx', 'path'],
  // preload: anything but electron and src/shared/contracts
  ['src/preload/index.ts', '../main/index'],
  ['src/preload/index.ts', '../node/exec/run-command'],
  ['src/preload/index.ts', '../lib/format'],
  ['src/preload/index.ts', '@lib/format'],
  ['src/preload/index.ts', '../renderer/app'],
  ['src/preload/index.ts', '../shared/format'],
  ['src/preload/index.ts', '@shared/format'],
  ['src/preload/index.ts', 'zod'],
  ['src/preload/index.ts', 'node:path'],
  // scanner and agent-host: never each other, main, electron, renderer or preload
  ['src/utility/scanner/pipeline.ts', '../agent-host/index'],
  ['src/utility/agent-host/index.ts', '../scanner/index'],
  ['src/utility/scanner/pipeline.ts', '../../main/index'],
  ['src/utility/agent-host/index.ts', '../../main/index'],
  ['src/utility/scanner/pipeline.ts', 'electron'],
  ['src/utility/agent-host/index.ts', 'electron'],
  ['src/utility/scanner/pipeline.ts', '../../renderer/app'],
  ['src/utility/agent-host/index.ts', '../../preload/index'],
  // lib: no node:*, no electron, no node/main
  ['src/lib/format.ts', 'node:fs'],
  ['src/lib/format.ts', 'node:path'],
  ['src/lib/format.ts', 'os'],
  ['src/lib/format.ts', 'electron'],
  ['src/lib/format.ts', '../node/exec/run-command'],
  ['src/lib/format.ts', '@node/exec/run-command'],
  ['src/lib/format.ts', '../main/index'],
  ['src/lib/format.ts', '../renderer/app'],
  // node: no electron, no main
  ['src/node/fs/walk.ts', 'electron'],
  ['src/node/fs/walk.ts', '../../main/index'],
  ['src/node/fs/walk.ts', '../../utility/scanner/index'],
  ['src/node/fs/walk.ts', '../../renderer/app'],
  // shared: no other internal folder, no node:*, no electron
  ['src/shared/contracts/index.ts', '../../lib/format'],
  ['src/shared/contracts/index.ts', '@lib/format'],
  ['src/shared/contracts/index.ts', '../../node/exec/run-command'],
  ['src/shared/contracts/index.ts', '../../main/index'],
  ['src/shared/contracts/index.ts', '../../renderer/app'],
  ['src/shared/contracts/index.ts', '../../preload/index'],
  ['src/shared/contracts/index.ts', 'node:fs'],
  ['src/shared/contracts/index.ts', 'electron'],
  // main: renderer and preload are off limits; utility only through entries.ts
  ['src/main/index.ts', '../renderer/app'],
  ['src/main/index.ts', '../preload/index'],
  ['src/main/index.ts', '../utility/scanner/index'],
  ['src/main/index.ts', '../utility/agent-host/index?modulePath'],
  ['src/main/utility/utility-host.ts', '../../utility/scanner/index'],
  ['src/main/utility/utility-host.ts', '../../utility/agent-host/index?modulePath'],
  ['src/main/utility/entries.ts', '../../renderer/app'],
  // mutation gate: only src/main/cleanup/** may import the gate modules
  ['src/main/index.ts', './cleanup/exec-mutating'],
  ['src/main/index.ts', './cleanup/run-mutating'],
  ['src/main/index.ts', './cleanup/execution-permit'],
  ['src/main/ipc/gateway.ts', '../cleanup/execution-permit'],
  ['src/main/ipc/gateway.ts', '../cleanup/run-mutating'],
  ['src/main/scan/scan-service.ts', '../cleanup/exec-mutating-helpers'],
  ['src/main/utility/entries.ts', '../cleanup/execution-permit'],
  ['src/main/plan/confirmation.ts', '../cleanup/run-mutating'],
  ['src/main/plan/registry.ts', '../cleanup/execution-permit'],
  // exec-core: nobody but run-command, tool-locator and run-mutating
  ['src/node/fs/walk.ts', '../exec/exec-core'],
  ['src/node/exec/index.ts', './exec-core'],
  ['src/main/index.ts', '@node/exec/exec-core'],
  ['src/main/cleanup/executor.ts', '../../node/exec/exec-core'],
  ['src/utility/scanner/pipeline.ts', '@node/exec/exec-core'],
  // node:child_process: only src/node/exec/exec-core.ts
  ['src/node/fs/walk.ts', 'node:child_process'],
  ['src/node/exec/run-command.ts', 'node:child_process'],
  ['src/node/tool-locator.ts', 'child_process'],
  ['src/main/index.ts', 'node:child_process'],
  ['src/main/cleanup/run-mutating.ts', 'node:child_process'],
  ['src/utility/scanner/pipeline.ts', 'node:child_process'],
  // chat and summary never reach cleanup or confirmation
  ['src/main/chat/session.ts', '../cleanup/executor'],
  ['src/main/chat/session.ts', '../cleanup/build-dirs'],
  ['src/main/chat/tools/plan-tool.ts', '../../cleanup/run-mutating'],
  ['src/main/chat/session.ts', '../plan/confirmation'],
  ['src/main/summary/service.ts', '../cleanup/executor'],
  ['src/main/summary/service.ts', '../plan/confirmation'],
];

describe('import allow-matrix (ESLint cdu/import-boundaries)', () => {
  it.each(ALLOWED)('%s may import %s', async (from, spec) => {
    expect(await lint(from, `import x from '${spec}';\nexport default x;\n`)).toEqual([]);
  });

  it.each(FORBIDDEN)('%s must not import %s', async (from, spec) => {
    const messages = await lint(from, `import x from '${spec}';\nexport default x;\n`);
    expect(messages).toHaveLength(1);
  });

  it('applies to export-from, dynamic import, require and type imports as well', async () => {
    expect(await lint('src/renderer/app.tsx', `export * from '../main/index';\n`)).toHaveLength(1);
    expect(await lint('src/renderer/app.tsx', `export { a } from 'node:fs';\n`)).toHaveLength(1);
    expect(
      await lint('src/renderer/app.tsx', `export const m = import('../main/index');\n`),
    ).toHaveLength(1);
    expect(
      await lint('src/lib/format.ts', `const fs = require('node:fs');\nexport { fs };\n`),
    ).toHaveLength(1);
    expect(
      await lint(
        'src/preload/index.ts',
        `import type { X } from '../main/index';\nexport type Y = X;\n`,
      ),
    ).toHaveLength(1);
  });

  it('applies the child_process ban to every way of loading the module', async () => {
    const from = 'src/node/fs/walk.ts';
    for (const code of [
      `export * from 'node:child_process';\n`,
      `export { execFile } from 'child_process';\n`,
      `export const m = import('node:child_process');\n`,
      `const cp = require('node:child_process');\nexport { cp };\n`,
      `export const cp = process.getBuiltinModule('node:child_process');\n`,
      `import { createRequire } from 'node:module';\nexport const cp = createRequire(import.meta.url)('child_process');\n`,
      `import type { ChildProcess } from 'node:child_process';\nexport type C = ChildProcess;\n`,
    ]) {
      expect(await lint(from, code), code).toHaveLength(1);
    }
    expect(
      await lint(
        'src/node/exec/exec-core.ts',
        `import { execFile } from 'node:child_process';\nexport { execFile };\n`,
      ),
    ).toEqual([]);
  });

  describe('execution-permit named-import gate', () => {
    const named = (names: string) => `import { ${names} } from './execution-permit';\nexport {};\n`;

    it('allows the permitted named imports', async () => {
      expect(
        await lint('src/main/cleanup/executor.ts', named('createExecutionPermit, revokePermit')),
      ).toEqual([]);
      expect(await lint('src/main/cleanup/run-mutating.ts', named('assertPermit'))).toEqual([]);
      expect(
        await lint(
          'src/main/cleanup/run-mutating.ts',
          `import { type ExecutionPermit } from './execution-permit';\nexport {};\n`,
        ),
      ).toEqual([]);
      expect(
        await lint(
          'src/main/plan/confirmation.ts',
          `import { registerGrant } from '../cleanup/execution-permit';\nexport {};\n`,
        ),
      ).toEqual([]);
    });

    it('rejects createExecutionPermit outside src/main/cleanup/executor.ts', async () => {
      expect(
        await lint('src/main/cleanup/run-mutating.ts', named('createExecutionPermit')),
      ).toHaveLength(1);
      expect(
        await lint(
          'src/main/cleanup/batch.ts',
          named('assertPermit, createExecutionPermit as mint'),
        ),
      ).toHaveLength(1);
      expect(
        await lint(
          'src/main/plan/confirmation.ts',
          `import { createExecutionPermit } from '../cleanup/execution-permit';\nexport {};\n`,
        ),
      ).toHaveLength(1);
      expect(
        await lint(
          'src/main/ipc/gateway.ts',
          `import { createExecutionPermit } from '../cleanup/execution-permit';\nexport {};\n`,
        ),
      ).toHaveLength(1);
    });

    it('rejects registerGrant outside src/main/plan/confirmation.ts', async () => {
      expect(await lint('src/main/cleanup/executor.ts', named('registerGrant'))).toHaveLength(1);
      expect(
        await lint(
          'src/main/plan/registry.ts',
          `import { registerGrant } from '../cleanup/execution-permit';\nexport {};\n`,
        ),
      ).toHaveLength(1);
      expect(
        await lint(
          'src/main/plan/confirmation.ts',
          `import { assertPermit } from '../cleanup/execution-permit';\nexport {};\n`,
        ),
      ).toHaveLength(1);
    });

    it('rejects namespace, default, dynamic and re-export forms', async () => {
      const from = 'src/main/cleanup/executor.ts';
      for (const code of [
        `import * as permits from './execution-permit';\nexport { permits };\n`,
        `import permits from './execution-permit';\nexport { permits };\n`,
        `export const m = import('./execution-permit');\n`,
        `export * from './execution-permit';\n`,
        `export { assertPermit } from './execution-permit';\n`,
      ]) {
        expect(await lint(from, code), code).toHaveLength(1);
      }
    });
  });

  it('is switched on by the repo ESLint config for src files', async () => {
    const config = (await eslint.calculateConfigForFile(`${root}/src/main/index.ts`)) as {
      rules?: Record<string, unknown>;
    };
    expect(config.rules?.['cdu/import-boundaries']).toBeDefined();
  });
});
