# cdiskutil harness — agent protocol

This harness is driven by the /LFG orchestrator. The orchestrator owns all state reads
and writes. Subagents (builders, verifiers) receive everything they need IN THEIR PROMPT.

## What you (orchestrator) do at session start

1. `git log --oneline -10` — recent commits.
2. Read `feature_index.json` ONCE. Cache it in your context.
3. Read `progress.md` ONCE. Cache it.
4. Pick the next batch (see the batch table in docs/plans/2026-12-08-cdu-impl.md). Dispatch builders. Do not re-read state until the batch completes and `lfg-state-curator` has written.

## What subagents do

Subagents (lfg-builder, lfg-builder-light, lfg-builder-complex, lfg-builder-local, lfg-verifier) receive the feature blob,
the relevant spec excerpt, and the repo conventions snippet IN THEIR PROMPT. They MUST
NOT read `progress.md`, `feature_index.json`, or `events.jsonl`.

## What lfg-state-curator does

The curator is the ONLY agent that writes to `progress.md`, `feature_index.json`, or
`events.jsonl`. It reads each state file at most once per invocation.

## Hard rules

- Never read `feature_index.json` more than once per batch.
- Never read `progress.md` outside of session-start.
- Never read `events.jsonl` from any agent — it's user-facing history only.
- Builders must read every file in `files_modify` before editing it.
- Builders must NOT touch state files. Curator only.
- TypeScript checks run through the queue: `lfg-tsgo -- npm run type-check`.
