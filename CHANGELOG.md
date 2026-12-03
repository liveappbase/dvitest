# Changelog

## Unreleased

- `admit()` (from `@liveapp/dvitest/queue`) now returns `ts`, the `ts` of the row it wrote to `admits.jsonl`, so a consumer can name an admission the way the journal does; null when no row was written (an aborted wait, or a journal that could not be written). `ts` is a new required field of `Admission`: code that builds its own `Admission` must add it. `recordAdmit()` also returns `written`, whether its row landed.

## 0.1.0

First release, published as `@liveapp/dvitest` (npm refuses the unscoped name `dvitest`). The command, the pool name and the `DVITEST_*` settings are `dvitest`.

- `plugins: [dvitest()]` in a vitest 5 config: every `vitest run` on a machine waits for a slot in one queue the machine shares, so runs take turns instead of starving each other.
- The budget is one run per 8 effective CPUs (affinity and cgroup quota), from 1 to 4; config can set it.
- A fast lane: one extra slot for small runs (10 test files or fewer, counted from the resolved specs), capped at 2 workers.
- A run that waited past a bound takes the one overflow slot, so no run waits forever.
- A dead run's slot is free at once (a kernel lock, no timeouts).
- Watch mode takes no slot: it runs with at most 2 workers and writes one journal row per run.
- A project policy (`dvitest({ policy })`) can refuse a run; `annotate` adds fields to the journal rows.
- Journals (`admits.jsonl`, `holds.jsonl`) record every admission, hold, refusal and watch run, so a project can measure its queue; `dvitest status` shows the queue.
- `pool: dvitest()` alone stays a pass-through pool with no queue.
