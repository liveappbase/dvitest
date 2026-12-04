# Changelog

## Unreleased

## 0.2.1

Two queue fixes for a caller that keeps its own queue folder.

### Queue

- A waiting run names a status command that reads the queue folder it waits in. For a folder that is not the default one, the long-wait, overflow and "nothing left" lines now name `DVITEST_QUEUE_DIR=<folder> dvitest status`, not a plain `dvitest status` (which reads the default folder and showed an idle queue). A new option, `queue.statusCommand` (and `statusCommand` in `admit()`), names a command of the caller's own instead. The default folder keeps the text it had.
- A fast lane that cannot be created or opened for want of permission (a `slots` folder made in advance that the run cannot write, a read-only file system) is skipped: the small run waits for a normal slot like a big run, and takes the overflow slot at the bound. Before, it ran unqueued with no cap. A normal slot that cannot be opened is still a bypass, as before. With remote targets, such a small run with every normal slot busy now counts as having no local slot, so it can be sent to a target. A full disk (ENOSPC) when the fast lane is created is still a bypass: it is loud on purpose.

## 0.2.0

Remote runs: a whole run can go to another machine (a target) and its result comes back to your own reporters.

- `plugins: [dvitest({ targets })]` with an `rtest` or `ssh` transport. `DVITEST_TARGET=<name>` sends a run (`route: 'manual'`, the default); `route: 'auto'` sends a run when every local slot is held, or whatever the queue when the run needs a trait this machine lacks. `requires` (traits, Node.js version, tools) picks a target. Watch mode, coverage, `-u`, `--ui`, browser and typecheck modes, nested runs and `DVITEST_LOCAL=1` always stay here.
- Before anything leaves, a send check scans every byte that is not on the remote branch yet (unpushed commits, staged, changed and untracked files) and every argument, script and setting given to the transport. A match keeps the run here, and one line names the part, never the value. A git filter other than LFS, a partial or shallow clone, and other shapes the target could not reproduce keep the run here with one line.
- The target gets a snapshot of the tree plus the history it needs, a fresh `TMPDIR`, and from here only the listed environment variables (the target keeps its own environment). The run is admitted in the target's own queue; here it writes one journal row (`remote: "<target>"`).
- A run whose test files differ between here and the target is red. A target that does not answer is parked for 10 minutes and the run moves to the next target, or stays here when none is left; a target that stops answering after the run has started makes the run red.
- Not yet: `vitest related`, `--changed` and `--last-failed` on a target, and a run split across targets.

### Queue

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
