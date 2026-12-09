# Dependencies

Every version is an exact pin (`.npmrc` sets `save-exact=true`) and `package-lock.json` is committed.
After CDU001, only CDU023 (conditional `better-sqlite3`) and CDU037 (packaging) edit `package.json`.

Runtime: Node >= 22.13 for tests and tooling (`engines.node`, `.nvmrc` = 22). Electron 45 bundles Node 24, which satisfies the same floor for `node:sqlite`.

## Runtime dependencies

| Package                           | Version | Why                                                                                                                         |
| --------------------------------- | ------- | --------------------------------------------------------------------------------------------------------------------------- |
| `react`                           | 19.3.1  | Renderer UI library.                                                                                                        |
| `react-dom`                       | 19.3.1  | Renders React into the Electron renderer window.                                                                            |
| `zod`                             | 4.6.7   | Contract schemas and IPC validation; major 4 is fixed by the Agent SDK (see below).                                         |
| `zustand`                         | 5.1.0   | Small renderer state stores (scan, selection, queue, chat) with no provider boilerplate.                                    |
| `d3-hierarchy`                    | 3.1.3   | Tree and treemap layout for the size-breakdown view.                                                                        |
| `d3-shape`                        | 3.2.1   | Arc and path generators for the size charts; no full `d3` bundle needed.                                                    |
| `@anthropic-ai/claude-agent-sdk`  | 0.3.337 | Hosts the Claude summaries and chat in the agent-host utility process; its `tool()` helper fixes the zod major.             |
| `react-markdown`                  | 10.1.0  | Renders Claude's markdown replies without `dangerouslySetInnerHTML`.                                                        |
| `rehype-sanitize`                 | 6.0.0   | Sanitizes the rendered markdown tree so model output cannot inject HTML or links we did not allow.                          |
| `@fontsource-variable/inter`      | 5.3.1   | Bundled UI font, so the sandboxed renderer needs no network or system font assumptions.                                     |
| `@fontsource-variable/jetbrains-mono` | 5.3.1 | Bundled monospace font for paths, branch names and command text.                                                          |
| `@tanstack/react-virtual`         | 3.14.32 | Virtualized rows for large worktree and Docker lists.                                                                       |

### Agent SDK constraints

- **zod major used by the SDK's `tool()`: 4.** `@anthropic-ai/claude-agent-sdk@0.3.337` declares the peer dependency `zod ^4.0.0`, so `src/shared/contracts` uses zod 4 (installed: 4.6.7). Do not downgrade to zod 3.
- **Minimum `claude` CLI version for this SDK pin: 2.1.337.** The SDK package reports `claudeCodeVersion: 2.1.337`; `ToolLocator` compares the user's installed `claude` against this value and treats anything older as incompatible.
- **Peer dependencies resolved automatically (not listed in `package.json`):** `@anthropic-ai/sdk` (>= 0.93.0) and `@modelcontextprotocol/sdk` (^1.29.0). npm installs them from the SDK's peer ranges and `package-lock.json` pins the resolved versions. The platform binary package `@anthropic-ai/claude-agent-sdk-darwin-arm64` is an optional dependency of the SDK and also comes from the lockfile.

## Development dependencies

| Package                                                           | Version | Why                                                                                      |
| ----------------------------------------------------------------- | ------- | ---------------------------------------------------------------------------------------- |
| `electron`                                                        | 45.6.2  | Desktop shell (Node 24 inside).                                                          |
| `electron-vite`                                                   | 6.0.0   | One build config for main, preload, renderer and `?modulePath` utility entries.          |
| `vite`                                                            | 8.4.2   | Bundler and dev server used by electron-vite and `dev:renderer`.                         |
| `@vitejs/plugin-react`                                            | 6.3.1   | JSX transform and fast refresh.                                                          |
| `typescript`                                                      | 6.0.3   | Strict type checking; held below 6.1 because `typescript-eslint` 8.75 supports `<6.1.0`. |
| `@types/node`, `@types/react`, `@types/react-dom`, `@types/d3-*`  | pinned  | Type declarations.                                                                       |
| `vitest`, `@vitest/coverage-v8`                                   | 5.1.2   | Test runner (node and jsdom projects) and coverage.                                      |
| `jsdom`                                                           | 31.0.1  | DOM for renderer tests.                                                                  |
| `@testing-library/react`, `dom`, `jest-dom`, `user-event`         | pinned  | Renderer component tests.                                                                |
| `eslint`, `@eslint/js`, `typescript-eslint`, `globals`            | pinned  | Linting; the local `eslint-rules/import-boundaries.js` rule enforces the import matrix.  |
| `eslint-plugin-react-hooks`                                       | 7.1.1   | Rules of hooks in the renderer.                                                          |
| `prettier`                                                        | 3.10.2  | Formatting (2 spaces, semicolons).                                                       |

## Import allow-matrix

Enforced by `eslint.config.js` (rule in `eslint-rules/import-boundaries.js`) and proven by `tests/lint/boundaries.test.ts`.

| Layer (folder)                      | May import                                          |
| ----------------------------------- | --------------------------------------------------- |
| shared (`src/shared`)               | nothing internal; no `node:*`, no `electron`        |
| lib (`src/lib`)                     | shared; no `node:*`, no `electron`                  |
| node (`src/node`)                   | shared, lib, `node:*`; no `electron`                |
| main (`src/main`)                   | shared, lib, node, `electron`, `node:*`             |
| scanner, agent-host (`src/utility`) | shared, lib, node, `node:*`; never each other, main or `electron` |
| renderer (`src/renderer`)           | shared, lib                                         |
| preload (`src/preload`)             | `electron` and `src/shared/contracts` only          |

Exemptions and extra rules:

- Only `src/main/utility/entries.ts` may import `src/utility/**` (with `?modulePath`).
- Nothing outside `src/main/cleanup/**` may import that folder's mutation gate modules (`exec-mutating*`, `run-mutating*`, `*permit*`). They arrive with CDU017.
- Test files (`__tests__/`, `*.test.*`) and `tests/` are not subject to the matrix.
- Cross-layer aliases: `@shared/*`, `@lib/*`, `@node/*` (tsconfig `paths`, Vite and Vitest aliases).
