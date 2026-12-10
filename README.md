<div align="center">

<img src="docs/assets/logo.svg" alt="C DISK UTIL: Claude Disk Utility" width="720">

**Find and safely clean up the disk space that AI-assisted coding quietly eats.**

`macOS` · `Electron` · `TypeScript` · `React` · `Claude Agent SDK` · `v0.1.0` · [`Apache-2.0`](LICENSE)

</div>

> [!WARNING]
> **This application deletes items forever and they cannot be recovered.** Use at your own risk and be mindful of what you agree to have it delete.

---

cdiskutil is a macOS desktop app that scans your machine for the two kinds of clutter that build up fastest when you work with Claude Code: **git worktrees** and **Docker** data. It shows the clutter in a radial chart in the style of DaisyDisk. Each item is sorted by how safe it is to remove, and a short plain-English summary from Claude says what each worktree was for. Nothing is deleted until you have seen the exact command and confirmed it.

![Overview](docs/screenshots/overview.png)

---

## Why it exists

Claude Code (and agent workflows in general) are great at spinning up parallel work. That speed has a side effect:

- **Worktrees pile up.** Every parallel task, review or experiment gets its own `git worktree`, each with its own `node_modules`, `.next`, `dist` and caches. Weeks later you have dozens of them. Some are merged, some hold uncommitted work, and you no longer remember which is which.
- **Docker fills up silently.** Dev databases, test containers, dangling images and build cache grow into tens of gigabytes. `docker system prune` is a blunt instrument. It cannot tell your throwaway Postgres from the one holding a week of seed data.

Cleaning this up by hand means running `git status` in every directory, cross-checking branches against `main`, and reading `docker volume ls` output while hoping you pick the right one. cdiskutil does that investigation for you and makes the safe choice the easy one.

## What it does

| Area | What you get |
|---|---|
| **Overview** | A sunburst of where the space went (repos, then worktrees, then build dirs; Docker, then images, volumes, containers and build cache), with four tiles: **Safe now**, **Worth a look**, **Has unsaved work**, **Keep**. |
| **Git worktrees** | Every worktree across your repos, with its git state (merged, uncommitted, unpushed, stale, primary), when it was last touched, its size, a one-line AI summary, and a breakdown of where its space went. |
| **Docker** | Images, containers, volumes and build cache, with in-use detection and database detection (Postgres, MySQL/MariaDB, Mongo, Redis, Supabase). Each gets a Safe / Review / Keep verdict. |
| **Claude chat** | Ask "what can I delete?" or "clean up everything merged in the api repo". Claude reads the scan and proposes a plan. It cannot delete anything itself. |
| **Confirmation sheet** | Every cleanup shows the exact command per item, any overrides needed, and the space you will get back. Nothing runs until you confirm. |
| **24-hour cache** | Scans and summaries are cached for 24 hours, so reopening the app is instant. Summaries are only regenerated when a worktree's HEAD moves. **Rescan** forces a refresh. |

| | |
|---|---|
| ![Worktrees](docs/screenshots/worktrees.png) | ![Docker](docs/screenshots/docker.png) |
| ![Confirm](docs/screenshots/confirm-sheet.png) | ![First run](docs/screenshots/first-run.png) |

## Safety model

Deleting the wrong thing is the one failure that matters, so safety is built in at several levels rather than left to good intentions:

- **Worktrees are removed with `git worktree remove`, never `rm -rf`.** The primary checkout is never removable.
- **Uncommitted or unpushed work** is never "Safe". Removing it needs a deliberate per-item override.
- **Locked worktrees** stay out of "Safe" even when their folder is gone, because a lock is git's way of saying "keep this".
- **Database-looking volumes** default to **Keep** and need a typed confirmation to remove.
- **"Clear build dirs only"** deletes `node_modules`, `.next`, `dist` and the like inside a worktree while leaving the checkout and its git state alone.
- **Re-checked at execution time.** Right before running, each item is checked again against a fresh git or Docker status. If anything changed since you reviewed it (new commits, a container started, a different Docker context), that item is skipped.
- **Single-use confirmation.** Each confirmed plan gets a one-time token tied to exactly what you saw. Only a fixed set of command shapes can run, and every run is recorded in a local audit log.
- **Claude can only plan, never act.** Claude gets read-only tools scoped to the worktree it is summarizing and plan-building tools in chat. Its environment is stripped down, it runs in an empty working directory, and the app checks its tool list at runtime.
- **Unclear means keep.** If git or Docker cannot answer a question (Docker down, volume unmounted, upstream unknown), the item is marked **Keep**.

## Requirements

- **macOS on Apple silicon.** The packaged build is arm64. Running from source also works on Intel.
- **git**, found automatically in the usual Homebrew and system locations.
- **Docker Desktop** *(optional)*. Without it, the Docker views show a "not running" notice and the worktree side works normally.
- **Claude Code CLI** *(optional, for summaries and chat)*, signed in with your Claude subscription. Minimum `2.1.311`; `2.1.337` or newer recommended (`claude update` or `brew upgrade claude-code`). Without it, the app still works and shows git facts instead of summaries.

## Install

### From the disk image

```sh
npm ci
npm run dist          # builds release/cdiskutil-<version>-arm64.dmg
```

Open the `.dmg` and drag **cdiskutil** to Applications. The build is **not code-signed yet**, so the first time you launch it, right-click the app and choose **Open**, or run:

```sh
xattr -dr com.apple.quarantine /Applications/cdiskutil.app
```

### From source

Requires Node **22.13 or newer** (`.nvmrc` pins 22).

```sh
git clone https://github.com/reactiongears/cdiskutil.git
cd cdiskutil
npm ci
npm run dev           # development build with hot reload
```

## How to use it

1. **Accept the disclaimer.** The first time you open the app, a "Before you start" screen explains that deletions are permanent. Tick "I understand" to continue, or quit. You're asked once, and the same warning appears beside the Delete button on every confirmation.

   ![Before you start](docs/screenshots/disclaimer.png)

2. **First run.** A short wizard asks where your code lives. cdiskutil always looks at repos referenced in `~/.claude/projects`, and you can add dev roots (such as `~/code`) and individual paths. These can be changed later in Settings.
3. **Scan.** The first scan walks your repos and asks Docker for its inventory. Later launches use the 24-hour cache. Press **Rescan** to refresh.
4. **Explore.** Click a sunburst segment to zoom in, and press Esc to zoom out. Use the **Worktrees** and **Docker** tabs to filter and sort, and select a row to see its details and Claude's summary.
5. **Queue cleanups.** Add items to the cleanup queue from the tables, the tiles or the detail panel. Choose **Remove worktree + branch** or **Clear build dirs only**.
6. **Or ask Claude.** In the chat panel, try *"what's safe to delete?"* or *"plan a cleanup of everything merged older than two weeks"*. Claude replies with a plan card. Opening it loads the plan into the same confirmation sheet.
7. **Review and confirm.** The sheet lists each item, its exact command, any override or typed confirmation it needs, and the total to be freed. Confirm, then watch each item go from queued to running to done, with the measured space you got back.

"Stale" means untouched for 14 days by default. You can change that in Settings.

## How it works

```
┌──────────────────────────── Electron ────────────────────────────┐
│                                                                  │
│  Renderer (sandboxed React UI)                                   │
│     │  contextBridge IPC only: every call is checked against     │
│     ▼  strict schemas, and the sender is verified                │
│  Main process  ── the only process that deletes or writes ─────┐ │
│     │   • plan registry + one-time confirmation tokens         │ │
│     │   • safety policy (one shared rule set)                  │ │
│     │   • cleanup executor + audit log                         │ │
│     │   • SQLite cache (node:sqlite, 24h TTL)                  │ │
│     ├──► Scanner utility process (read-only)                   │ │
│     │      git worktree list / status / merge-tree, sizes,     │ │
│     │      docker system df -v / inspect                       │ │
│     └──► Agent-host utility process                            │ │
│            Claude Agent SDK → your local `claude` CLI          │ │
│            summaries + chat; read-only and plan-only tools     │ │
└──────────────────────────────────────────────────────────────────┘
```

- **Discovery:** repos from `~/.claude/projects`, your dev roots and added paths, then `git worktree list --porcelain` for each one.
- **Git state:** `git status --porcelain`, ahead/behind against the upstream, and "merged into the default branch" detection. Squash-merges are detected with `git merge-tree`, which writes nothing.
- **Docker:** the CLI only (`docker system df -v`, `docker inspect`), pinned to your current Docker context. Remote contexts are refused.
- **Summaries:** the Agent SDK runs your locally installed, signed-in `claude`, so it uses your existing Claude subscription. No API key is needed and nothing goes anywhere your Claude Code session wouldn't send it.
- **Storage:** everything stays local, in the app's user-data folder: the cache, summaries, settings and audit log. The folder is readable only by you.

## Development

| Command | What it does |
|---|---|
| `npm run dev` | Run the app with hot reload |
| `npm run build` | Production build into `out/` |
| `npm run dist` | Build the `.dmg` into `release/` |
| `npm test` / `npm run test:ci` | Unit and integration tests (Vitest); `test:ci` adds coverage |
| `npm run lint` | ESLint, including a custom import-boundary rule that keeps processes separated |
| `npm run type-check` | Strict TypeScript project build |
| `npm run smoke` | Built app over a disposable fixture (see below) |
| `npm run smoke:selftest` | Automated end-to-end run over the fixture; writes screenshots |
| `npm run probe:agent` | Checks the real Claude Agent SDK and `claude` CLI on this machine |

To try the app against throwaway repos instead of your own:

```sh
export FIXTURE=$(bash scripts/make-smoke-fixture.sh)
export CDU_USER_DATA_DIR=$(mktemp -d)
CDU_DEV_ROOTS=$FIXTURE npm run smoke
```

These `CDU_*` overrides only work in development and smoke builds. Packaged builds ignore them.

### Project layout

```
src/
  main/        Electron main: IPC gateway, scan/plan/cleanup services, cache, summaries, chat
  utility/     scanner and agent-host utility processes
  node/        shared Node helpers: hardened exec, git, docker, fs, RPC, tool locator
  renderer/    React UI: sunburst, tables, chat, confirmation sheet
  shared/      zod contracts shared by every process
  lib/         pure logic: safety policy, formatting, docker DB detection
docs/
  specs/       design spec
  plans/       implementation plan
  mockups/     original design canvas pages
  screenshots/ real-app screenshots
```

Background reading: the full design rationale is in [`docs/specs/2026-12-08-cdu.md`](docs/specs/2026-12-08-cdu.md), and dependency choices are in [`docs/dependencies.md`](docs/dependencies.md).

## Status

Version **0.1.0**: all planned features are built, and 1,686 tests pass. Known gaps:

- The `.dmg` is unsigned and not notarized.
- macOS only.

## License

Licensed under the [Apache License, Version 2.0](LICENSE). Copyright 2026 Reactiongears.

You may use, modify and redistribute this software under the terms of that license. It is provided "as is", without warranties or conditions of any kind. See [`LICENSE`](LICENSE) for the full text.
