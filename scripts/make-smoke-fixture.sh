#!/usr/bin/env bash
# Builds the smoke fixture of docs/plans/2026-12-08-cdu-impl.md section 6 and prints its dev root.
#
# Everything lives under one fresh mktemp directory (cdu-smoke-XXXXXX); the script never touches
# the user's real repositories and never deletes anything outside that directory. Layout:
#
#   <base>/origins/alpha.git   bare origin of alpha
#   <base>/dev/                the dev root to scan (printed on stdout, the only stdout line)
#     alpha/                   primary checkout (main), bare origin, five linked worktrees
#     wt-merged/               merged into main and pushed; has node_modules/ and dist/
#     wt-squash/               squash-merged into main
#     wt-dirty/                modified tracked file plus an untracked file
#     wt-unpushed/             a local commit on a branch with no upstream
#     wt-build/                tracked src/; untracked, ignored node_modules/ and .next/
#     beta/                    repo with no remote
#     wt-beta/                 linked worktree of beta (the unsaved tile: no remote to compare to)
#
# Usage:  FIXTURE=$(bash scripts/make-smoke-fixture.sh)
set -euo pipefail

TMP_ROOT="${TMPDIR:-/tmp}"
BASE="$(mktemp -d "${TMP_ROOT%/}/cdu-smoke-XXXXXX")"
BASE="$(cd "$BASE" && pwd -P)"

# On failure, remove the half-built fixture: only ever the directory created above.
cleanup_on_error() {
  case "$BASE" in
    */cdu-smoke-??????) rm -rf -- "$BASE" ;;
  esac
}
trap 'status=$?; if [ "$status" -ne 0 ]; then cleanup_on_error; fi' EXIT

# Isolated git: no system or global config, a private HOME, fixed identity, no prompts.
export HOME="$BASE/home"
mkdir -p "$HOME"
export GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL=/dev/null GIT_TERMINAL_PROMPT=0
export GIT_AUTHOR_NAME="CDU Smoke" GIT_AUTHOR_EMAIL="smoke@example.invalid"
export GIT_COMMITTER_NAME="CDU Smoke" GIT_COMMITTER_EMAIL="smoke@example.invalid"
export LANG=C

DEV="$BASE/dev"
ORIGINS="$BASE/origins"
mkdir -p "$DEV" "$ORIGINS"

# git with its chatter captured; the log is shown only when a command fails.
g() {
  git "$@" >/dev/null 2>>"$BASE/git.log" || {
    cat "$BASE/git.log" >&2
    return 1
  }
}

# commit_file <repo> <relative path> <content> <message>
commit_file() {
  local repo="$1" rel="$2" content="$3" message="$4"
  mkdir -p "$(dirname "$repo/$rel")"
  printf '%s\n' "$content" >"$repo/$rel"
  g -C "$repo" add -- "$rel"
  g -C "$repo" commit -m "$message"
}

# fill_dir <dir> <file name> <kilobytes>: an untracked build output of a known size.
fill_dir() {
  mkdir -p "$1"
  head -c "$(($3 * 1024))" /dev/zero >"$1/$2"
}

# ---- alpha: bare origin, primary checkout, five linked worktrees ----------------------------
ALPHA="$DEV/alpha"
mkdir -p "$ALPHA"
g -C "$ALPHA" init -b main
commit_file "$ALPHA" README.md "# alpha" "initial"
commit_file "$ALPHA" .gitignore $'node_modules/\ndist/\n.next/' "ignore build output"
g init --bare -b main "$ORIGINS/alpha.git"
g -C "$ALPHA" remote add origin "$ORIGINS/alpha.git"
g -C "$ALPHA" push -u origin main
g -C "$ALPHA" remote set-head origin main

# wt-merged: a real merge into main, pushed; carries untracked, ignored build output.
g -C "$ALPHA" worktree add -b merged "$DEV/wt-merged"
commit_file "$DEV/wt-merged" merged.txt "merged" "merged work"
g -C "$ALPHA" merge --no-ff -m "merge merged" merged
fill_dir "$DEV/wt-merged/node_modules/pkg" index.js 256
fill_dir "$DEV/wt-merged/dist" bundle.js 64

# wt-squash: squash-merged into main; the branch itself was pushed too.
g -C "$ALPHA" worktree add -b squash "$DEV/wt-squash"
commit_file "$DEV/wt-squash" squash.txt "one" "squash one"
commit_file "$DEV/wt-squash" squash.txt "two" "squash two"
g -C "$DEV/wt-squash" push origin squash
g -C "$ALPHA" merge --squash squash
g -C "$ALPHA" commit -m "squash merge"
g -C "$ALPHA" push origin main

# wt-dirty: one modified tracked file and one untracked file.
g -C "$ALPHA" worktree add -b dirty "$DEV/wt-dirty" main
printf 'changed\n' >"$DEV/wt-dirty/README.md"
printf 'new\n' >"$DEV/wt-dirty/new-file.txt"

# wt-unpushed: a local commit on a branch with no upstream.
g -C "$ALPHA" worktree add -b unpushed "$DEV/wt-unpushed" main
commit_file "$DEV/wt-unpushed" local.txt "local" "local only"

# wt-build: tracked src/, untracked and ignored node_modules/ and .next/.
g -C "$ALPHA" worktree add -b build "$DEV/wt-build" main
commit_file "$DEV/wt-build" src/app.js "export const app = 1;" "build sources"
g -C "$DEV/wt-build" push -u origin build
fill_dir "$DEV/wt-build/node_modules/pkg" index.js 512
fill_dir "$DEV/wt-build/.next/cache" chunk.js 128

# ---- beta: no remote, one linked worktree ---------------------------------------------------
BETA="$DEV/beta"
mkdir -p "$BETA"
g -C "$BETA" init -b main
commit_file "$BETA" README.md "# beta" "initial"
g -C "$BETA" worktree add -b feature "$DEV/wt-beta"
commit_file "$DEV/wt-beta" feature.txt "feature" "feature work"

printf '%s\n' "$DEV"
