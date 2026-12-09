# Dependencies

Every version is an exact pin (`.npmrc` sets `save-exact=true`) and `package-lock.json` is committed.
After CDU001, only CDU023 (adds `probe:sqlite`; `better-sqlite3` only if the probe forces the fallback) and CDU037 (packaging) edit `package.json`.

Runtime: Node >= 22.13 for tests and tooling (`engines.node`, `.nvmrc` = 22). Electron 45 bundles Node 24, which satisfies the same floor for `node:sqlite`.

## SQLite driver decision (CDU023)

**Decision: `node:sqlite`.** No SQLite package is added to `package.json`; `package-lock.json` is unchanged.

`npm run probe:sqlite` (`scripts/probe-sqlite.mjs`) made the call and re-runs it on demand. It exits 0 only when every check passes and exits 1 when no driver loads:

1. `process.versions.node >= 22.13` (below that `node:sqlite` needs a flag).
2. `node:sqlite` imports under the Node that runs Vitest and answers a query.
3. `npm run build` leaves `out/main` free of a bare `"sqlite"` specifier (the `node:` prefix must not be stripped) and of a bundled `DatabaseSync`. A fixture build of `src/main/cache/cache-store.ts` proves `node:sqlite` stays an external import even before `src/main/index.ts` imports the store.
4. `node:sqlite` loads inside the pinned Electron's main process.

Recorded result: Node 22.22.2 (tests and tooling), Electron 45.6.2 (Node 24.23.0, SQLite 3.54.1). `node:sqlite` still prints an `ExperimentalWarning` and may change; the store is the only importer, behind the `CacheStore` interface in `src/main/cache`.

**ABI handling: none needed.** `node:sqlite` is compiled into Node and Electron, so there is no native addon, no `@electron/rebuild` step and no Node-versus-Electron ABI mismatch between `npm test` and `npm run dev`/`build`/`dist`.

**Fallback if the probe ever fails** (for example an Electron upgrade that drops or flags the module):

- Add `better-sqlite3` (exact pin) and `@electron/rebuild`, and implement `CacheStore` over it; the interface, schema and migrations do not change.
- Tests need a Node-ABI build and the app needs an Electron-ABI build of the same addon: `pretest` runs `npm rebuild better-sqlite3` for Node; `dev`, `build` and `dist` run `electron-rebuild -f -w better-sqlite3` first.
- Keep `better-sqlite3` external in the main bundle (`externalizeDeps`) and unpack it from asar in packaging (CDU037).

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
- **`claude` CLI version floor: 2.1.311 (tested minimum). Recommended: 2.1.337 (the SDK pin).** The hard floor (`CLAUDE_MIN_VERSION` in `src/node/tool-locator.ts`) is the oldest `claude` the real agent probe (`npm run probe:agent`) has actually passed with, 2.1.311. Below it `ToolLocator` reports `compatible: false` and the agent host is not started (`TOOL_MISSING`, "too old"). The SDK package reports `claudeCodeVersion: 2.1.337`; that is kept as `RECOMMENDED_CLAUDE_VERSION` and is non-blocking: a `claude` between 2.1.311 and 2.1.337 works, and Settings shows an "older than recommended" note. `tools:status` exposes `requiredVersion` and `recommendedVersion` for `claude` so the UI can word both cases. Raise the floor only after re-running the probe on a newer minimum.
- **Peer dependencies resolved automatically (not listed in `package.json`):** `@anthropic-ai/sdk` (>= 0.93.0) and `@modelcontextprotocol/sdk` (^1.29.0). npm installs them from the SDK's peer ranges and `package-lock.json` pins the resolved versions. The platform binary package `@anthropic-ai/claude-agent-sdk-darwin-arm64` is an optional dependency of the SDK and also comes from the lockfile.

### Agent probe (CDU029)

`npm run probe:agent` builds the app, then `scripts/probe-agent.mjs` finds the built agent-host bundle in `out/main/chunks` (the chunk that holds the `--cdu-probe-agent` literal) and runs it with plain `node` and no IPC channel. That runs `src/utility/agent-host/probe-agent.ts`: ToolLocator finds `claude`, the SDK reports the auth state (`accountInfo()` on an idle session, no model call), and, when signed in, one single-turn summary-type query runs through `buildHardenedOptions` over a temp worktree holding one README. It passes when the init message's tool list equals the session allowlist and a result message arrives. It prints `signed_out` and exits 0 when Claude is not signed in.

Recorded outcome (2026-12-09): **pass.**

- SDK `@anthropic-ai/claude-agent-sdk` 0.3.337.
- `claude` located by ToolLocator: `/opt/homebrew/bin/claude` -> `/opt/homebrew/Caskroom/claude-code/2.1.311/claude`, version **2.1.311**. This is the tested minimum: it is the version the hard floor is set to. It is below the recommended 2.1.337, so Settings shows the non-blocking "older than recommended" note. The probe passed with it. A newer `~/.local/bin/claude` (2.1.330) was on the machine too, but ToolLocator checks `/opt/homebrew/bin` first.
- init: `tools` = `mcp__cdu_read__git_log`, `mcp__cdu_read__grep`, `mcp__cdu_read__read_file` (no built-ins), `mcp_servers` = `cdu_read` (source `sdk`, connected), `permissionMode` = `default`. Result: `success`, and the output parsed as `{one_line, full}`.

Live check through the app's own services (2026-12-09): **summary pass; chat answered but produced no plan event.**

Driven against the built app (smoke-mode build, Electron, `CDU_DEV_ROOTS` = the smoke fixture, `CDU_USER_DATA_DIR` = a scratch dir, `HOME` = an empty scratch dir) through `window.cdu` over the Chrome DevTools protocol, so every call went renderer -> preload -> main-process services -> agent-host utility process -> the real Claude login. The throwaway driver lived outside the repo; no credential file was read or copied.

- `claude` 2.1.311 (ToolLocator: `/opt/homebrew/Caskroom/claude-code/2.1.311/claude`), `compatible: true`, `requiredVersion` 2.1.311, `recommendedVersion` 2.1.337. `auth:status` = `signed_in`.
- Worktree summary of the fixture's `wt-merged`: `ready`, `oneLine` and `full` both non-empty, and the text matched the fixture (branch `merged` of alpha, clean, only `node_modules`/`dist` left).
- One chat message, "What can I delete safely?": `message_start`, `tool_use`, `tool_result`, about 100 `text_delta`, `done`; no error. The answer named the Safe items from the scan. **No `plan` event (no planId) arrived**: the model listed items with `list_items` and answered in prose without calling `plan_cleanup`. Treat the plan-event step as unverified until a prompt that asks for a plan is tried.
- No cleanup ran: no plan was created, nothing was confirmed, and the fixture directories were intact afterwards.
- Finding: with an empty `HOME` the CLI reported signed out (`auth:status` = `signed_out`, summaries `auth_required`, chat `AUTH_REQUIRED`). The macOS login keychain is found through `$HOME/Library` as well as `$USER`. The check passed once the empty `HOME` held a symlink `Library` -> the real `~/Library` (the scan stayed on the empty home, so no repos were discovered from Claude project logs). A packaged app uses the real `HOME`, so this only matters for isolated test runs.

Live re-check of the chat plan flow (2026-12-09, after the chat system prompt and `plan_cleanup` description were rewritten to say the assistant turns removal requests into a plan): **pass.**

Same setup as above (smoke build, fixture from `scripts/make-smoke-fixture.sh`, `CDU_DEV_ROOTS`, empty `HOME` holding a `Library` symlink, driven over CDP through `window.cdu`). Exactly one chat message: "Clean up the worktrees that are safe to remove."

- Events: `message_start`, `tool_use` (`list_items`), `tool_result` (ok), `tool_use` (`plan_cleanup`), **`plan`** (planId `244277a0-85b4-4efd-84c3-cb9139cd349f`), `tool_result` (ok), text deltas, `done`; no error.
- `plan:get` returned two items, both `removable: true`, verdict Safe, no override or typed confirm: `alpha · merged` (`wt-merged`) and `alpha · squash` (`wt-squash`), each with a single `git worktree remove` argv. The dirty, unpushed, build and beta worktrees and the main worktrees were not in the plan.
- The reply summarised the plan (2 worktrees, about 356 KB), said "Nothing has been deleted yet. Review the plan in the app and confirm it there", and named the excluded Review and Keep items.
- Nothing ran: `plan:confirm` and `cleanup:execute` were not called. Afterwards every fixture directory (`wt-merged`, `wt-squash`, `wt-dirty`, `wt-unpushed`, `wt-build`, `wt-beta`, `alpha`, `beta`) was still present and `git worktree list` for alpha still showed all six entries.

Findings recorded by the probe:

- **The agent env needs `USER`.** When the env holds only `PATH` and `HOME`, the CLI cannot find the macOS keychain login, because it looks the item up by `$USER`. `accountInfo()` then returns `{tokenSource: "none"}`, so a signed-in user reads as signed out. The hardened env is therefore exactly `PATH` (ToolLocator), `HOME` and `USER` (`os.userInfo().username`). It never holds an API key or token.
- The SDK emits a `CLAUDE_SDK_CAN_USE_TOOL_SHADOWED` process warning. Bare `allowedTools` entries (our three read tools) are approved without asking `canUseTool`. This is intended: `canUseTool` default-denies everything that is not on the allowlist.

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
| `electron-builder`                                                | 26.18.0 | Packs the unsigned macOS dmg with an asar (`npm run dist`, `electron-builder.yml`).       |
| `@electron/fuses`                                                 | 2.1.3   | Flips the Electron fuses (RunAsNode off and five more) in the afterPack hook.            |

## Packaging (CDU037)

`npm run dist` runs `electron-vite build`, then `electron-builder --mac dmg` (config: `electron-builder.yml`). Output: `release/cdiskutil-<version>-<arch>.dmg` (gitignored). The build is for the machine's own architecture.

- **asar:** the app ships as `app.asar`. `files` packs `out/**` (main, preload, renderer with the bundled font files, and the utility entries under `out/main/chunks`) plus the production `node_modules`.
- **Fuses:** `scripts/after-pack-fuses.cjs` (`@electron/fuses`) turns RunAsNode, EnableNodeCliInspectArguments, EnableNodeOptionsEnvironmentVariable and GrantFileProtocolExtraPrivileges off, and OnlyLoadAppFromAsar and EnableEmbeddedAsarIntegrityValidation on. `tests/packaging/fuses-config.test.ts` asserts the six values. Check a build with `npx @electron/fuses read --app release/mac-arm64/cdiskutil.app`.
- **SQLite:** nothing to package (`node:sqlite`, see the CDU023 decision), so `npmRebuild: false`.
- **Agent SDK binary:** `@anthropic-ai/claude-agent-sdk-darwin-*` (about 390 MB) is excluded from the app. The agent host always passes `pathToClaudeCodeExecutable`, the `claude` that ToolLocator finds on the user's machine.
- **No signing or notarization (spec section 7):** `mac.identity: null`. The fuse hook leaves an ad-hoc signature (needed on Apple Silicon after the binary changes). The first launch needs right-click, then Open, because Gatekeeper does not know the developer.
- **Synced folders:** the hook strips extended attributes (`xattr -cr`) before flipping the fuses. A checkout under iCloud Drive or `~/Documents` gains Finder/file-provider attributes that make `codesign` fail with "detritus not allowed". The attributes can reappear on the built `.app` in such a folder, so verify a copy made with `ditto --noextattr`.
- **Packaged runs ignore the dev overrides:** `CDU_USER_DATA_DIR` and `CDU_DEV_ROOTS` are dropped from the production bundle and `readDevOverrides` refuses to read them when `app.isPackaged`.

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
