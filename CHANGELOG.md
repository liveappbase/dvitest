# Changelog

## Unreleased

### Remote

- A target's `preferFiles` (an integer of 1 or more, in the project config or the machine file): under `auto`, a run of at least that many test files goes to the target before the queue is asked, even with a local slot free, when the run fits the target, the target is not parked, and this machine has no run in flight on it. With several such targets the first one in order that qualifies wins; the run then tries the other healthy targets it fits, in order, when that one fails before the run starts or the policy refuses it. The target is claimed at the decision and held until the run there ends or moves on to another target, so two big runs that start at once never both take it. The manual route ignores it.
- `neverLocal(files)`: a reason means the run never runs on this machine. The route skips the local slot; a run that waits for a parked target takes no local slot. Where the run would stay here (no target takes it, the wait's bound, the send check, a target that cannot start it), the start fails with one line, `dvitest: this run never runs here (<reason>), and no target takes it (<why>)`, holding no slot (never the overflow slot), and one `refused` row. A throw in `neverLocal` fails the start with its message. This holds with no target too (none configured, a broken machine file that leaves none, or `route: 'local'`): such a run fails with `no targets: <why>`. A run that always runs here (watch mode, coverage, a command that is not a run, ...) and a run of no test file are not asked. In a project-based run, a `neverLocal` in the root config (projects that do not extend it) or in only some project configs fails the start the same way. `DVITEST_LOCAL=1` still runs the run here, and one line says it runs here despite neverLocal (or names neverLocal's failure, when it throws). The refused row has the annotate fields and `stayedHere`, as other refused rows.
- The journal row of a run that `preferFiles` or `neverLocal` sent says so, in `routedBy` (`preferFiles`, `neverLocal: <reason>`).
- `REMOTE_FEATURES` names `preferFiles` and `neverLocal`.

## 0.2.5

### Remote

- The folders dvitest names for a run on a target have plain names: the run's temp folder (its `TMPDIR`) is `run-tmp`, not `.dvitest-tmp`, and the ssh transport's default runs folder is `~/dv-runs`, not `~/.dvitest/runs`. A test sees both in its temp paths: a leading dot broke a git ref built from one, and "test" in the path broke a suite that refuses that word. Both now work there as they do here.
- On an ssh target that used the default folder, a new client no longer uses `~/.dvitest/runs` or cleans it: once no older client runs there, remove it by hand. dvitest uses `~/dv-runs` only when it made it, or it is new or empty: a `~/dv-runs` that holds other files, cannot be listed, or is a link, is not ready, and dvitest changes nothing in it.
- A project whose folder is named `run-tmp` is not ready on a target (the line says why): the run tries the next target, then runs here.

## 0.2.4

### Remote

- The plugin loads again when the native lock module cannot load (a missing prebuild); 0.2.3 needed it at load since `listInFlight`.

## 0.2.3

dvitest says what it holds, as data, for a tool that shows a machine's test load. A run also keeps a local slot that the route found free for it, and a run that waits looks at the targets again.

### Remote

- A run that stays here because a local slot is free keeps that slot. Before, the route gave the slot back and the run asked the queue again when it started, so another run could take the slot first and this run waited here although a target was free.
- A run that fits a target but finds every target parked, and has no free local slot, now waits in the route instead of in the queue. Every 15 s (`health.rerouteEveryMs`) it looks again: a local slot that frees is kept for it; a target that is no longer parked takes it. Before, it waited in the queue and never looked at the targets again. The wait shows as the queue's does: a "still waiting" line every `queue.heartbeatMs`, and an entry in `dvitest status` and `status --json` (the JSON schema is unchanged; the entry's `what` ends in "(waits for a local slot or a target)"). Ctrl-C ends the wait with exit code 130 and no journal row. The queue's bound (`queue.maxWaitMs`) counts from the start of this wait (after the send check's first part), also when a send after it fails and the run falls back here, and when the run gives back a fast lane it got in the wait because it is not small. The journal row's `waitedS` is the wait up to the moment the run got its slot (0 for a slot the route found free); a remote run's row has the wait before it was sent (0 when sent at once).
- A run that needs a trait this machine lacks waits for a target only, and takes no local slot while it waits; past the queue's bound it runs here, as before. A run of no test file, and a `--changed`, `--last-failed` or `vitest related` run, does not wait in the route.
- Before the wait, the send check's first part runs: a run it would keep here does not wait. The whole send check runs again at the send, on the tree as it is then. A run whose test files changed while it waited stays here, with one line. With the queue off, nothing waits. The wait re-checks only every `health.rerouteEveryMs`; a heartbeat only prints. The bound is checked before the targets on every round.
- A kept fast-lane slot under a run that turns out not to be small is given back at once: the run waits for a normal slot, and the journal has one admission row, not a fast one too.
- BREAKING for a config with a bad value: `health.rerouteEveryMs` and `health.parkMs` below 100, or not a finite number, now fail the config load, naming the option.

### Queue

- `listInFlight(dir)` (from `@liveapp/dvitest/queue`): the remote runs this machine has in flight now, `{ runs: [{ runId, target, since, files }], unreadable }`. Each attempt on a target holds a kernel lock on its own file, `<queue folder>/remote/<runId>.<target>.json`, for the whole transport run; a move to the next target is a new file. A file whose lock nobody holds is not listed, and the next attempt removes it. A file that cannot be read is counted in `unreadable`. With the queue off, no file is written. A file that cannot be made, locked or written changes nothing: the route, the outcome and the journal row are the same.
- `dvitest status --json [--queue-dir DIR]`: the slots (`free`, `held` or `not-measured`; a held slot names its holder) and the waiting runs, as one JSON object with `schema: 1`. A slot that could not be looked at is `not-measured`, never `free`; with the queue off, `slots` and `waiting` are null. `--queue-dir` also works without `--json`.
- `dvitest targets --json [--queue-dir DIR]`: the machine file's targets, each with `inFlight`, what this machine has in flight there (null when the queue is off). The plain output of both commands is unchanged.

## 0.2.2

Which runs go to which machine: a machine file per computer, and rules that read a run's own files.

### Remote

- THE MACHINE FILE: `~/.config/dvitest/targets.json` (`$XDG_CONFIG_HOME/dvitest/targets.json`; `DVITEST_TARGETS_FILE` names another) lists the machines this computer may send runs to. A project uses it only with `machineTargets: true`; a project without it never reads the file and behaves as in 0.2.1. A name in both keeps the project's target. A broken file, one you do not own, or one others may write gives no machine targets and one line; the run never fails for it. `npx dvitest targets` prints the file and its targets. The `./targets` export reads the file with no vitest import.
- A target's `maxFiles`: it takes a run only when vitest globs 1 to `maxFiles` test files for it (the files, not the filters). A target's `paused: true` puts it in no pool.
- `traitsFor(files)` adds the traits a run needs from its test files; `localOnly(files)` keeps a run here with a reason. Both, and `maxFiles` and `paused`, apply to a `DVITEST_TARGET` run too: it stays here with one line.
- The auto route fits the run to the targets first, and says "no healthy target" only for a run that fits a target and has no free local slot (before, a parked target was said for a run that would have stayed here anyway).
- `targetEnv` gives every target fixed values (a target's own `env` of the same name wins). `pathPrepend` puts folders first on the target's PATH, before the tool check and the install: `~/<folder>` under the target's HOME, `<folder>` under the sent tree. `HOME` and `PATH` are refused in `env` and `targetEnv`.
- The journal: a run that could have gone and stayed says why (`stayedHere`: `maxFiles`, `traits: <missing>`, `localOnly: <reason>`, `paused`, `local slot free`, `no healthy target`); a remote run's row has `targetWaitS`, from the hand-off to its start on the target.
- `REMOTE_FEATURES` names these options; `readResolved(plugin)` reads what a `dvitest()` resolved (route, targets, machine file, which hooks are set).
- The "only some project configs" line counts the run's files: a run no target takes says nothing.
- BREAKING for a config with a typo: a target key dvitest does not know, a `maxFiles` that is not an integer of 1 or more, and a target key with a value of the wrong type (`traits`, `dir`, `gitDir`, `rtest`, `history`, an `env` value; also `requires.traits`) now fail the config load, naming it; `null` for `env`, `traits`, `history` and `requires.traits` is still read as not set. `HOME` and `PATH` are now refused in `env` (the names list) and in `targetEnv`: they are the target's own (`pathPrepend` adds folders to its PATH).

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
