# CDU032b — Real client switch, smoke fixture, automated cleanup smoke test and preview smoke run

**Category:** renderer_integration_smoke
**Complexity:** moderate
**Recommended model:** sonnet
**Depends on:** CDU032a, CDU010, CDU012, CDU013, CDU014, CDU015, CDU016

## Description

Renderer main.tsx provides the real window.cdu client in Electron and the fake only when VITE_FAKE_IPC is set, so production renderer bundles contain no fake-client code. scripts/make-smoke-fixture.sh builds the plan's section 6 fixture (alpha with a bare origin and the merged, squash, dirty, unpushed and build worktrees; beta with no remote and a linked worktree wt-beta for the unsaved tile) and prints its path. src/main/__tests__/smoke-e2e.test.ts runs the main services in-process (real git against the script's fixture, a fake docker runner) and asserts the cleanup smoke steps: the plan shows git -C <alpha common dir> worktree remove -- <wt-merged path>; wt-dirty stays excluded without its override; confirm and execute remove wt-merged; git worktree list no longer lists it; wt-dirty is unchanged; audit_log has started and final rows; clear_build_dirs on wt-build removes node_modules and .next while git status stays clean. The GUI smoke steps are manual and run with npm run smoke (electron-vite preview --mode smoke: the built bundle over app:// with the real CSP, never the dev server).

## Acceptance steps

- [ ] smoke-e2e.test.ts passes against the fixture from scripts/make-smoke-fixture.sh and asserts every cleanup step listed in the description.
- [ ] A production renderer build contains no fake-client code (grep for a marker string).
- [ ] Manual: npm run smoke opens the app over app:// with no CSP violations, and GUI steps 4–10 of section 6 pass.
- [ ] A smoke-run log contains no env values, tokens or file contents (grep).
- [ ] Self-test extended: with CDU_DEV_ROOTS pointing at the smoke fixture, the real app scans, the renderer DOM contains the `wt-merged` worktree row and the sunburst has > 0 paths, and `capturePage` PNGs of Overview, Worktrees, Docker and the confirmation sheet are written to `docs/screenshots/` for comparison with the canvas; `npm run smoke:selftest` exits 0.
- [ ] Manual GUI smoke steps are moved out of acceptance into a "User handoff checklist" section in docs/plans (not gating).

## Verification

- `npm run test:ci`
- `npm run lint`
- `lfg-tsgo -- npm run type-check`
- `npm run build`
- `bash scripts/make-smoke-fixture.sh`
- `npm run smoke:selftest`

## Files

**Create:**
- `scripts/make-smoke-fixture.sh`
- `src/main/__tests__/smoke-e2e.test.ts`

**Modify:**
- `src/renderer/main.tsx`
- `src/main/selftest.ts`

**Reference (don't modify):**
- `src/renderer/ipc/client.ts`
- `src/main/index.ts`
- `tests/fixtures/git-fixture.ts`
- `docs/plans/2026-12-08-cdu-impl.md`
