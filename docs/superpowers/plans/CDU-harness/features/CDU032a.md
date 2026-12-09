# CDU032a — Composition root, app handlers (dialog, external links, privacy settings, tools) and headless scanner-fork test

**Category:** composition_root_hardening
**Complexity:** moderate
**Recommended model:** sonnet
**Depends on:** CDU025, CDU026, CDU028, CDU030, CDU031

## Description

src/main/index.ts composes:
- the dev-only overrides CDU_USER_DATA_DIR and CDU_DEV_ROOTS, read only inside an import.meta.env.DEV || import.meta.env.MODE === 'smoke' block and never when app.isPackaged, so production bundles dead-strip them;
- a single-instance lock and the hardened window;
- cache, ToolLocator (scanned roots excluded), scan service and plan registry (subscribed to scan completion);
- the executor with installQuitGuard, and the summary and chat services (the empty agent cwd under userData is created here with mode 0700);
- registration of every channel through the gateway, exactly once.
app-handlers.ts registers dialog:pickDirectory, shell:openExternal and system:openPrivacySettings (delegating to external-links.ts), and tools:status (ToolLocator results with resolved paths, versions and claude compatibility). src/main/__tests__/scanner-fork.test.ts forks the built scanner entry through Node process IPC, runs a real scan over a git-fixture repo, and checks the protocol round trip and scratch-dir cleanup.

## Acceptance steps

- [ ] composition.test.ts: every channel in the contracts map has exactly one registered handler.
- [ ] With a fake app.isPackaged true and both CDU_USER_DATA_DIR and CDU_DEV_ROOTS set, both are ignored; after npm run build, a grep finds no CDU_USER_DATA_DIR anywhere in out/.
- [ ] dialog:pickDirectory returns null on cancel; shell:openExternal and system:openPrivacySettings delegate to external-links.ts; tools:status returns resolved paths, versions and the claude compatibility flag.
- [ ] The scanner fork test scans a real fixture repo through the forked process and leaves no cdu-mt-* dir behind.
- [ ] before-quit is blocked while a cleanup run is active.
- [ ] One shared behaviour suite (stale after rescan, expired token, reused token, BUSY mid-scan, wrong typed name) runs against both `createFakeClient` and in-process main and passes for both.

## Verification

- `npm test -- src/main`
- `npm run build`
- `bash -c '! grep -rq CDU_USER_DATA_DIR out'`
- `npm run lint`
- `lfg-tsgo -- npm run type-check`

## Files

**Create:**
- `src/main/ipc/app-handlers.ts`
- `src/main/ipc/__tests__/app-handlers.test.ts`
- `src/main/__tests__/composition.test.ts`
- `src/main/__tests__/scanner-fork.test.ts`
- `tests/contract/plan-behaviour.suite.ts`
- `src/main/__tests__/plan-behaviour.test.ts`

**Modify:**
- `src/main/index.ts`

**Reference (don't modify):**
- `src/shared/contracts/ipc.ts`
- `src/main/ipc/gateway.ts`
- `src/main/external-links.ts`
- `src/main/ipc/scan-handlers.ts`
- `src/main/ipc/details-handlers.ts`
- `src/main/ipc/plan-handlers.ts`
- `src/main/ipc/cleanup-handlers.ts`
- `src/main/ipc/summary-handlers.ts`
- `src/main/ipc/chat-handlers.ts`
- `src/main/utility/entries.ts`
- `tests/fixtures/git-fixture.ts`
