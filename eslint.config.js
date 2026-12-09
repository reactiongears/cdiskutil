import js from '@eslint/js';
import reactHooks from 'eslint-plugin-react-hooks';
import globals from 'globals';
import tseslint from 'typescript-eslint';
import boundaries from './eslint-rules/import-boundaries.js';

// Import allow-matrix (enforced by eslint-rules/import-boundaries.js, proven by tests/lint/boundaries.test.ts):
//   shared      imports nothing internal (no node:*, no electron)
//   lib         imports shared (no node:*, no electron)
//   node        imports shared, lib (node:* ok, no electron)
//   main        imports shared, lib, node, electron
//   scanner and agent-host import shared, lib, node only; never each other, main or electron
//   renderer    imports shared, lib (no node:*, no electron)
//   preload     imports electron and src/shared/contracts only
// Exemption: only src/main/utility/entries.ts may import src/utility/** (via ?modulePath).
// Mutation gate (CDU017):
//   - nothing outside src/main/cleanup/** may import its exec-mutating* / run-mutating* / permit
//     modules, except src/main/plan/confirmation.ts importing registerGrant;
//   - execution-permit is imported by name only: createExecutionPermit only in
//     src/main/cleanup/executor.ts, registerGrant only in src/main/plan/confirmation.ts;
//   - src/node/exec/exec-core is imported only by run-command.ts, tool-locator.ts and
//     src/main/cleanup/run-mutating.ts; node:child_process only by exec-core.ts (non-test src);
//   - src/main/chat/** and src/main/summary/** never import src/main/cleanup/** or
//     src/main/plan/confirmation.ts.
export default tseslint.config(
  { ignores: ['node_modules/**', 'out/**', 'dist/**', 'release/**', 'coverage/**', 'docs/**'] },
  js.configs.recommended,
  ...tseslint.configs.recommended,
  {
    files: ['src/**/*.{ts,tsx}'],
    plugins: { cdu: boundaries },
    rules: { 'cdu/import-boundaries': 'error' },
  },
  {
    files: ['src/renderer/**/*.{ts,tsx}'],
    plugins: { 'react-hooks': reactHooks },
    languageOptions: { globals: globals.browser },
    rules: {
      'react-hooks/rules-of-hooks': 'error',
      'react-hooks/exhaustive-deps': 'warn',
    },
  },
  {
    files: [
      'src/{main,node,utility}/**/*.ts',
      'tests/**/*.ts',
      '*.config.{js,ts}',
      'vite.aliases.ts',
      'eslint-rules/**/*.js',
      'scripts/**/*.mjs',
    ],
    languageOptions: { globals: globals.node },
  },
);
