# dvitest

A drop-in pool for [vitest](https://vitest.dev) 5.

Status: early. It hands every test file to vitest's own `forks` or `threads` worker, so results
are the same as with vitest's default pool. On top of that it has a machine-wide run queue with
a fast lane for small runs, and it can send a whole run to another machine (remote runs, below).
Split runs are planned. On npm it is `@liveapp/dvitest` (npm refuses the name `dvitest` as too
close to `vitest`); the command is still `dvitest`.

## Install

```sh
npm install --save-dev @liveapp/dvitest
```

Needs vitest `~5.1` and Node.js `^22.12.0 || ^24 || >=26` (the same as vitest 5).

## Use

Add one line to your vitest config:

```js
// vitest.config.mjs
import { defineConfig } from 'vitest/config'
import { dvitest } from '@liveapp/dvitest'

export default defineConfig({
  plugins: [dvitest()],
})
```

The plugin sets the pool to dvitest and adds the run queue (below). It runs vitest's `forks`
worker, or the worker your config names with `pool: 'forks'` or `pool: 'threads'`. To choose it
in the plugin:

```js
plugins: [dvitest({ worker: 'threads' })],
```

Any other `pool` in the config is refused with a message.

To use the pool WITHOUT the queue, give it as the pool instead:

```js
test: { pool: dvitest() },
```

vitest refuses a pool given as the string `'dvitest'`.

Or leave the config as it is and run:

```sh
npx dvitest run [vitest options] [filters]
```

`dvitest run` adds the run queue too. It takes the same options as `vitest run`, and refuses
an unknown option as `vitest run` does. It runs every project in dvitest, also a project with
its own config file.
The inner worker of each project is the one `vitest run` with the same arguments would use:
`--pool forks|threads` if you give it, else the pool that project sets, else `forks`. A project
that already sets `pool: dvitest()` keeps its own dvitest pool.

## The run queue

Many vitest runs at once on one machine (several terminals, several checkouts, agents) each
size their workers as if they were alone, and every run gets slower. The queue lets a fixed
number of runs use the machine at full speed and makes the next run wait.

- A run takes a SLOT before any test code runs, and gives it back when the run has ended. A
  slot is a kernel lock on a file in the queue folder, so a run that dies (Ctrl-C, a crash,
  SIGKILL) frees its slot at once. There is no timeout.
- The budget is one run per 8 effective CPUs (the CPUs this process may use, after an affinity
  mask and a cgroup CPU quota), from 1 to 4.
- A run that must wait says so on stderr at once, and again every 30 s. A run that does not
  wait prints nothing.
- Past a bounded wait (2 hours) a run takes the ONE overflow slot, so the machine runs at most
  budget + 1 runs. A run never takes a slot from a live run: a run that hangs keeps its slot
  until you end it. `dvitest status` names it.
- THE FAST LANE: a small run (1 to 10 test files, counted from the files vitest resolved) takes
  a free slot, or else its own fast-lane slot, so it does not wait behind big runs. A run on the
  fast lane gets at most 2 workers. A run that is not small never takes the fast lane. A fast
  lane that this run may not create or open (a `slots` folder made in advance that it cannot
  write, a read-only file system) is skipped: the small run waits for a normal slot, as a big
  run does, and never runs unqueued.
- WATCH MODE IS NOT QUEUED. A watch run takes no slot and starts at once. It gets at most 2
  workers on every run, also after a config edit restarts vitest, and it says so in one line.
  Each watch run writes one `admits.jsonl` row when it ends: `watch: true, unqueued: true`, its
  file count (`specs`) and how long it ran (`durationS`), so you can add up the machine time of
  watch runs. A watch run never asks the policy (below), and its row says `policy: "skipped"`.
  A bare `vitest` with no TTY (how an agent or CI starts it) runs in run mode, and is queued.
- ACCEPTED: a session that types `vitest --watch` (or sets `watch: true` in its config) is not
  refused by a policy. It runs with at most 2 workers and no slot, and each run is journaled.
- A run of no test file (`vitest run --changed` with nothing changed, `vitest related` with
  nothing related, `--passWithNoTests` with no match) takes no slot and does not wait. It writes
  one `admits.jsonl` row, `unqueued: true` with `specs: 0`.
- A run that cannot use the queue (for example, a queue folder it cannot write) goes on, and
  says so once.
- A test run started by an admitted run takes no slot of its own: `DVITEST_QUEUE_HELD` tells it
  that an ancestor holds one, and which kind: `normal`, or `fast` for the fast lane. Each nested
  run under `fast` is capped at 2 workers, as the fast-lane run is (so one fast-lane run whose 2
  workers each start vitest uses about 6 workers); so is a nested run under a value it does not
  know (`1`, set by an earlier dvitest, too). Under `normal` it keeps its own worker count, and a
  later run of the same vitest that is not capped gets its own count back. This holds for a
  child process (a test that runs vitest) and for a second vitest instance in the same process (a
  globalSetup that calls `startVitest`): while one vitest instance of a process holds a slot,
  another one that starts there is nested.
- A CHOSEN TRADE: a vitest instance that you start through the API, in a process where another
  instance holds a slot, is nested too, even when it is unrelated: nothing tells it from an
  instance a globalSetup started. It runs unqueued, with the cap of the holder's kind of slot,
  and it writes an `inherited` row, not a slot row. This concerns API callers only.
- A project with its own config file is admitted with the run, but the plugin's pool does not
  reach it: the 2-worker cap of the fast lane and of watch mode is not tested on it. Not yet run
  with the queue: the threads worker in watch mode, browser mode, typecheck mode and
  `vitest related`.

Settings, each as an option or an environment variable (the option wins):

| option | environment | default |
|---|---|---|
| `queue.dir` | `DVITEST_QUEUE_DIR` | `~/.dvitest/queue` |
| `queue.budget` | `DVITEST_QUEUE_SLOTS` | one per 8 effective CPUs, 1 to 4 |
| `queue.maxWaitMs` | | 2 hours |
| `queue.heartbeatMs` | | 30 s |
| `queue.statusCommand` | | `dvitest status`, with `DVITEST_QUEUE_DIR` set when the folder is not the default |

```js
plugins: [dvitest({ queue: { budget: 2 } })],
```

Every run on the machine that should share one budget must use the same queue folder.

A run that waits long names a command that shows the queue. For the default folder that is
`dvitest status`; for any other folder it is `DVITEST_QUEUE_DIR=<folder> dvitest status`, so it
reads the folder the run waits in. A tool that keeps its own queue folder and has its own status
command can name it with `queue.statusCommand` (or `statusCommand` in `admit()`).

See what the queue holds now, who waits, and the last 24 hours of waits:

```sh
npx dvitest status
```

A holder's pid is shown as `alive` when a process with that pid exists. Status does not check
that it is the same process: a pid can be reused.

For a tool, `--json` prints the same state as one JSON object, and `--queue-dir DIR` reads
another folder:

```sh
npx dvitest status --json --queue-dir /path/to/queue
npx dvitest targets --json --queue-dir /path/to/queue
```

`status --json` gives `{ schema: 1, enabled, offReason?, dir, slots, waiting }`. Each slot is
`{ name, kind, state, what, holder? }`: `state` is `free`, `held` or `not-measured` (the slot
could not be looked at, for example a FIFO at its path; never read as free), and a held slot
has `holder: { pid, alive, since, label }` (`pid` 0 when its stamp cannot be read). `waiting` is
`{ runs, unreadable }`. Each waiting run is `{ pid, since, what, kind, tree, files?, local?,
targets? }`: `files` is how many test files it has, `local` whether it may run on this machine and
`targets` the names of the targets it waits for, all as known when its wait began (a target the
policy refuses later is still named). A run in the queue (`admit()`) may run only here:
`local: true, targets: []`. A missing field is unknown (an older dvitest writes none, and
`admit()` without `files` writes no `files`). `targets` holds at most 64 names of at most 255
bytes each; a longer list is not written at all, never cut. A waiting file is at most 4096 bytes:
when the rest does not fit, `targets` is left out and `what` is cut (it ends in `…`). With the queue off, `slots` and
`waiting` are null and `offReason` says why. `--queue-dir` also works without `--json`.

`targets --json` gives `{ schema: 1, file, problem, queue: { enabled, offReason?, dir },
unreadable, targets }`. Each target is `{ name, transport, host, traits, maxFiles,
maxInFlight, paused, park, health, inFlight }`, and `inFlight` lists the runs this machine has in flight on it. `park` is null when
the target is not parked, `{ until }` (epoch ms) while it is, and `"unknown"` when the park file
(in `DVITEST_CACHE_DIR`, else `$XDG_CACHE_HOME/dvitest`, else `~/.cache/dvitest`) is there but
cannot be read or is not a JSON object: never "not parked". It reads this process's cache folder:
a run with another `DVITEST_CACHE_DIR` parks elsewhere, and a project target with the same name as
a machine-file target may be parked under another key. The text form says `, parked (N min
left)` or `, parked: unknown`. `health` says whether the target could take a run when a run last tried it (a status read tries
nothing): `{ ok: true, at }` once a run started there (a probe that answers is not enough), or `{
ok: false, at, since, reason }` when it did not answer or could not start the run (`since`: when
this series of failures began; `reason`: a fixed text such as `no answer in 30 s`, `not ready`,
`the slot broker did not answer` (at any read of its state), `the slot broker's answer cannot be read`,
`the transport failed`, `the transport timed out`, `the connection was lost`, `killed for memory
before the run started` or `held its slot past the bound before the run started`, never the
transport's own words, so no host or address), or `"unknown"`: no try is recorded, or the file
(`health.json`, next to the park file, by the same key) cannot be read. "unknown" is never ok.
Nothing is recorded for a slot broker that says busy, a read or a run that dvitest itself stopped,
or the project's own failure: how the run went (a failed test, a bad report, a memory kill after
the run started) or an exit before the run started that is not the transport's (a config that
throws there). A park
ends after 10 minutes, so a target that keeps failing is parked only part of the time; `health`
says it is still failing. The text form says `, not answering since <time> (<reason>)` for a
target that did not answer, and `, not usable since <time> (<reason>)` for one that answered and
could not take the run. With the queue off, `inFlight` and `unreadable` are null and the
reason is in `queue.offReason`. It covers only the machine file's targets: a run on a target that
only a project config names is in `listInFlight`, not in this output. `targetStates(targets, env,
now)` from `@liveapp/dvitest/targets` gives `{ name, paused, park, health }` for any list of targets,
from the same file and the same keys as the route.

`schema` goes up on a breaking change: refuse a schema you do not know.

The queue folder keeps two journals, one JSON line per row: `admits.jsonl` (when each run got
its slot, how long it waited, which slot) and `holds.jsonl` (how long it held it). A run that
was killed writes no `holds.jsonl` row. A run that a policy refused writes one `admits.jsonl` row
with `refused: true` and the message in `refusal`, and no `holds.jsonl` row. A watch run writes
one `admits.jsonl` row (see above) and no `holds.jsonl` row; `dvitest status` counts watch runs
and their time on a line of their own.

A `holds.jsonl` row says how the run ended, in one object of the journal's own: `dvitest: {
result }`, where `result` is `passed`, `failed` or `interrupted`. The slot goes back when vitest
closes; the row is written once vitest has closed, or when the process exits if that comes first,
so the result agrees with the final exit code: a failed coverage threshold, an unhandled error or a
globalSetup teardown that throws is `failed`. A process killed after its slot went back and before
the row was written writes no row, as a killed run never does.

When a result is recorded:

- a run ended under the slot: its end (`passed`, `failed`, or `interrupted` for a run vitest
  cancelled, `--bail`), the worst of them when one slot is shared by several runs of one start
  (`failed` over `interrupted` over `passed`);
- a run still going when the slot went back: `interrupted`;
- an exit status that is not 0, also when no run ended: a signal's (Ctrl-C in `vitest run` exits
  130 and calls no run end) is `interrupted`; any other is `failed`, except the 1 vitest sets for
  an interrupted run, which keeps it `interrupted`.

When it is absent: no run ended under the slot, none was still going and the exit status was 0
(the fast lane given back for a normal slot while its run goes on under the normal one; a run
stopped before it started); a row of an older dvitest; an `admit()` caller that gave no result.
A row with no result is unknown, never passed. A remote run's row has the same object (below). The
name `dvitest` is the journal's own only on a row that carries the object: there an `annotate`
field named `dvitest` is dropped; on any other row it is kept when it is a plain value. An
`annotate` field `dvitest` that is an object (a JavaScript caller; the type allows only plain
values) is dropped on every row, so a reader takes `dvitest` as the facts when it is an object, and
as the user's own value otherwise (the TypeScript type is that union).

The same object records each test file of the runs and vitest's observed state for it at the run
end. The row records what vitest observed; it does not say why a file failed or which file made a
run red (`result` says whether the run was red):

- `files`: a map from each test file (its path from the vitest root, with `/`) to its state:
  `passed`, `failed`, `skipped` (every test in it skipped), `pending` (collected, with no result: for example a
  worker killed in a test body, or a type checker that gave no result), `queued` (not started, or held while its import had not finished:
  the files a `--bail` never started, or a worker killed while it imported the file). A file with
  two different states in the runs of one slot (or in two projects of one run, or in the runtime and
  the typecheck run of one file) is `mixed`. A file
  a `--bail` cut short can be `passed`.
- `errorFiles`: the files of the run that an unhandled error names (vitest's `VITEST_TEST_PATH`:
  the file the worker was running when the error came, which is not always its cause), sorted, at
  most 20. `errorFilesMore`: how many errors name no file of the run (a crashed worker, a
  globalSetup, a file not in the run), plus the names past the 20. Each is written only when it has
  something to say, so a row can have `errorFiles` alone or `errorFilesMore` alone. They are
  written whenever a run had unhandled errors, whatever its `result`.
  `dangerouslyIgnoreUnhandledErrors` only removes the errors' effect on the result: a run that
  otherwise passed stays `passed`, with the named error still recorded, and a run with a failed
  file is still `failed`.

`files` is written only when it is complete: every test file a run started with is in the run's
end (the runtime and the typecheck run of one file each count; they are one name; when vitest
gives the two the same task id, which a hash collision can do, there is no `files`), each can be
named inside the project, and the slot's runs have at most 20 files. Otherwise there is no `files`
for the whole slot (a globalSetup that throws ends the run with no file; a worker that never
started leaves its file out). OVERLAPPING RUNS GIVE NO FILE FACTS: when a run starts while another
run of the same vitest is still starting or going (a start counts from the moment vitest starts it,
before `annotate` or the `policy` answer; only the API or the UI does that, never `vitest run`), no
end of those runs can be told apart, so every slot they end under has no `files`, and their errors
add nothing to `errorFiles` or `errorFilesMore`; a start that is then refused still makes the facts
of the run that was open unknown. NO `files` UNDER `experimental.preParse` OR BROWSER MODE (in any
project): vitest then registers the test files before any worker runs them, so a run that never
ran a file (a globalSetup that throws, a page that does not open) still ends with it, as `pending`
or `queued`. Their errors are recorded as usual. The rule reads THIS machine's config: on a remote
row it is the sending machine's, so a config that turns these on only on a target is not supported. The names are the project's own spelling of the file: a test file that is a link inside
the project is named by its link path, and no path outside the project is ever written. A run
whose own admission held no slot (its admission was bypassed, even while the fast lane was held
for another run) gives its files to no row. None of the three keys is written when no
run ended under the slot (Ctrl-C in `vitest run`, the fast lane given back while its run goes on),
or when a run was still going when the slot went back for the last time; the fast lane given back
for a normal slot records the runs that ended under it, and a run still going moves on to the
normal slot's row. Absent means unknown. Through the API or the UI's rerun button, vitest can in
rare cases hand a later run an earlier run's file that was not part of it; that file is then
recorded with the later run.

A vitest start holds at most one slot. Through the API or the UI's rerun button, a run can start
while another runs or waits: a run that starts during a wait joins that wait, and a run that
starts while a slot is held shares it. A run of more than 10 files never runs on the fast lane:
if the fast lane is the slot held, it waits for a normal slot, and the fast lane is given back.
The slot goes back when vitest closes. A config edit or `vitest.close()` during a wait stops the
wait.

### A project's own rules

Two optional functions get the test files of each run before it is admitted:

```js
plugins: [dvitest({
  // extra fields for both journal rows of the run
  annotate: (specs, { files, small, inherited }) => ({ team: 'web' }),
  // admit the run, or refuse it with a message: a refused run does not run
  policy: (specs, { small, inherited }) => (small || inherited ? 'admit' : { refuse: 'run the whole suite in CI' }),
})],
```

Either one may return a promise. The queue waits for each at most 5 s. If one of them throws or
does not answer in time, the run is admitted and the journal row names the kind of error
(`annotateError` or `policyError`; `TimeoutError` when it did not answer). A policy that did not
answer also prints one line.

In run mode the policy runs FIRST for every run of the plugin, whatever the queue's state: before
the queue's settings are read, for a nested run (`DVITEST_QUEUE_HELD` or `DVITEST_CHILD=1`), when
the queue folder is not usable, and when the queue cannot load. So no setting gets a run past a
refusal. A refusal is journaled when there is a queue folder to write to: a folder that is
given (`queue.dir` or `DVITEST_QUEUE_DIR`) is used also with no `HOME`. With no `HOME`, a user
with no home folder (so the system cannot name one) and no folder given, the queue is off and
says so; the run is still refused, but no row is written. `inherited` is `true` for a nested run: it takes no slot
of its own, and a policy that refuses big runs can let it in, so a test that starts vitest is not
failed by its own project's policy.

The policy is never asked in watch mode (`vitest` in a terminal, `vitest watch`, `--watch`,
`--standalone`, or `watch: true` in the config): a watch run is not refused. It runs unqueued
with at most 2 workers, and its row says `policy: "skipped"`. `annotate` still runs for each
watch run.

The queue itself is also exported, for a tool that wants to hold a slot around other work:
`import { admit, queueConfig } from '@liveapp/dvitest/queue'`.
`admit()` resolves an `Admission`: the slot it holds (`slot`, `index`, `fd`), `release()` (give it
`{ result }`, one of `passed`, `failed`, `interrupted`, when you know how your work ended: it goes
on the hold row), `releaseSlot()` (the slot goes back now; it returns the function that writes the
hold row, for when you learn the result later), and
`ts`, the `ts` of the row it wrote to `admits.jsonl` (that row's `pid` is `process.pid`). `ts` is
null when no row was written: the wait was aborted, or the journal could not be written (the
admission is otherwise the same). `<pid>@<ts>` is not unique: two admissions by one process in the
same millisecond have the same `ts`. `admit({ files })` puts the file count on the waiting file.
`release()` and the row writer also take the per-file facts: `fileStates` (written as the row's
`files`, the map above; `files` is the count `admit()` takes, so an end that carries a count
writes no map), `errorFiles` and `errorFilesMore`. Each name is checked again (a path from the
project's root with `/`: not empty, no NUL, no empty part, so no leading or trailing `/` and no
`//`, no `.` or `..` part, no `\`, no drive prefix such as `C:`, at most 1024 UTF-8 bytes): a bad
name drops the whole map, and a bad error name is counted in `errorFilesMore`. `recordHold()` checks
a row's `dvitest` object the same way. A row whose `result` is `error` has none of the three.
The entry also exports the slot lock
(`acquireSlot`, `slotHolders`, `FAST_SLOT`), the budget (`slotBudget`, `effectiveCpus`,
`CEILING`), the journals (`recordAdmit`, `readAdmits`, `readHolds`, `statsReport`), the waiters
(`listWaiters`), the remote runs in flight (`listInFlight`), `statusReport`, `queueState` (what
`status --json` prints), and `defaultQueueDir`, the folder a plain `dvitest status` reads.

`listInFlight(dir)` returns `{ runs: [{ runId, target, since, files, tree? }], unreadable }`
(`tree`: the folder name of the tree the run came from, never a path; absent from an older
dvitest). Each remote
attempt holds a kernel lock on its own file in `<queue folder>/remote/` while the transport runs
(send, install, run), so a run that dies is not listed; the next attempt removes its file. A file
that cannot be read is counted in `unreadable`, never dropped. With the queue off no file is
written. A file that cannot be written never changes the run.

## Remote runs

A whole run can go to another machine, a TARGET, and its result comes back to your own
reporters. A target is reached through a transport: `rtest`
([github.com/tomMoulard/rtest](https://github.com/tomMoulard/rtest)) or plain `ssh` with rsync.

```js
plugins: [dvitest({
  targets: [
    { name: 'box', transport: 'rtest', host: 'rtest', traits: ['linux'] },
    { name: 'other', transport: 'ssh', host: 'runner@build.example', traits: ['darwin'] },
  ],
  install: 'npm ci',          // run on the target before the tests
  env: ['LOG_LEVEL'],         // more variables a target run gets
  requires: { node: '24', tools: ['git'] },
})],
```

Then send a run:

```sh
DVITEST_TARGET=box npx vitest run tests/a.test.ts
```

The machines THIS computer may send runs to can also live outside every project, in its machine
file (`~/.config/dvitest/targets.json`), for a project that opts in with `machineTargets: true`.
`npx dvitest targets` shows the file and its targets: the one place to look. See "Where a run
goes", below.

Targets need the PLUGIN form, `plugins: [dvitest({ targets })]`. As a pool, `test: { pool:
dvitest({ targets }) }`, vitest calls no plugin hook, so the run fails at its first test file with
one line that says so. In a config with `test.projects`, put the plugin with its targets in each
project's config (or use inline projects with `extends: true`): vitest calls the root config's
plugin for a project only when the project extends the root config. Targets in the root config
alone keep the run here, and one line says why. So do targets in only some project configs when a
project whose dvitest() has no targets comes first: give each project the same
`dvitest({ targets })`.

### Where a run goes

- `route: 'manual'` (the default): a run goes to the target that `DVITEST_TARGET` names. Without
  it, the run is local and nothing is said.
- `route: 'auto'`: a run goes to the first healthy target ONLY when every local slot of the queue
  is held. With a free local slot it stays here, because a small local run with a free slot ends
  sooner than the fixed cost of a remote run. The slot the route finds free is the slot the run
  keeps: no other run can take it before this run starts, and its journal row says it waited 0 s.
- A run that fits a target, has no free local slot and finds no healthy target (each one parked)
  waits, and one line says so. While it waits it looks again every 15 s (`health: {
  rerouteEveryMs }`): a local slot that frees is kept for the run, and a target that is no longer
  parked takes it (one line says so). When both happen at once, the local slot wins. What one look
  asks of the targets (their policy, their broker's state) is cut at one such interval, the local
  slot is looked at again when it ends, and the next look comes one interval after it: a silent
  broker is never asked back to back, and never holds back a local slot that frees. The run holds
  no local slot while it is sent. The wait shows as the queue's does: a "still waiting" line every
  `queue.heartbeatMs`, and an entry in `dvitest status` (and `status --json`) whose label ends in
  "(waits for a local slot or a target)", gone as soon as the wait ends. Ctrl-C ends the wait
  (exit code 130, no journal row). The queue's bound (`queue.maxWaitMs`) counts from the start of
  this wait (after the send check's first part), also when a send after it fails and the run falls
  back here, and when the run gives back a fast lane it got in the wait because it is not small:
  past it, the run takes the overflow slot here, as a run that waits in the queue does. The journal row's `waitedS` is
  the wait up to the moment the run got its slot (0 for a slot the route found free), and on a
  remote run's row, the wait before it was sent (0 when it was sent at once).
- A run that needs a trait this machine lacks waits for a target only: it takes no local slot
  while it waits. Past the queue's bound it runs here, as before.
- The send check's first part (the tree, the variables, the supported shape, the run folder) runs
  before the wait: a run it would keep here does not wait. When a target comes back, the test
  files are globbed again; if they changed while the run waited, it stays here, with one line.
  The whole send check runs again at the send, on the tree as it is then.
  With the queue off, nothing waits.
- Only this stay waits. A run that stays for any other reason (its size, its traits, `localOnly`,
  a variable, the manual route) goes to the queue at once, and so does a run of no test file and
  a run the send check would keep here anyway (`--changed`, `--last-failed`, `vitest related`).
- `health.rerouteEveryMs` and `health.parkMs` must be numbers of 100 (ms) or more; anything else
  fails the config load.
- `requires.traits`: a run goes only to a target that has all of them. Under `auto`, a run that
  needs a trait this machine lacks goes to a target whatever the queue. This machine's traits are
  its platform and its CPU type, as Node.js names them (for example `darwin` and `arm64`).
- `traitsFor(files)`: the traits a run needs from its own test files (absolute module ids), on top
  of `requires.traits`. For example, a run that holds a test of this platform's behaviour needs
  this machine's platform, so it may go to a target of the same platform and never to another one.
- `localOnly(files)`: a reason (a string) keeps the run here, with one line that gives it; nothing
  (`undefined`) lets it go. For test files that must not leave this machine yet.
- A target's `maxFiles` (an integer of 1 or more): the target takes a run only when vitest globs 1
  to `maxFiles` test files for it. The count is the test files vitest resolves from the command
  line's filters (one per file and project), not the number of filters: `vitest run tests/` is one
  filter and may be hundreds of files, and a `-t` pattern alone counts every file. A run of no file
  goes nowhere. For now `maxFiles` is per machine; what a run costs on a machine depends on the
  project too.
- A target with `paused: true` is in no run's pool.
- A target's `preferFiles` (an integer of 1 or more; `auto` only): a run of at least `preferFiles`
  test files (counted as for `maxFiles`) goes to that target BEFORE the queue is asked, even with a
  local slot free, when the run fits the target (paused, `maxFiles`, the traits, `localOnly`), the
  target is not parked, and this machine has no run in flight on it (the runs `dvitest status`
  lists as in flight; with the queue off, or a list that cannot be read, it counts as busy).
  Otherwise the usual order. With several such targets, the first one in order that qualifies wins.
  The run tries it first, then the other healthy targets it fits, in order: a target that fails
  before the run starts, or that the policy refuses, moves the run on. The target is claimed at the
  decision and held until the run there ends (or moves on to another target), so two big runs that start at once never both take
  it: the second one keeps the usual order. The manual route ignores it. For a big run that is
  better on a quiet machine than in a local slot.
- `neverLocal(files)`: a reason (a string) means the run never runs on this machine; nothing
  (`undefined`, `null`, `''`) lets the usual rules decide. With a reason, the route skips the local
  slot (as for a run that needs a trait this machine lacks); a run that fits a parked target waits
  for a target only, and takes no local slot while it waits. Where the run would stay here (no target
  takes it, the wait's bound, the send check, a target that cannot start it), the start FAILS with
  one line, `dvitest: this run never runs here (<reason>), and no target takes it (<why>)`, and holds
  no slot: never the overflow slot. A throw in `neverLocal` fails the start with its message. It is
  asked for a run that could leave, under `manual` too, where a run with no `DVITEST_TARGET` fails.
  It holds with no target as well: no targets configured, a broken machine file that leaves none
  (the line names the file's own line), or `route: 'local'` fail such a run (`no targets: <why>`).
  It is not asked for a run that always runs here (watch mode, `--ui`, `-u`, coverage, a command
  that is not a run, and the rest of the ALWAYS LOCAL list), nor for a run of no test file (it runs
  nothing): such a run runs here. In a project-based run, `neverLocal` holds when it is set in the
  root config and the projects do not extend it, or in only some project configs: the start fails
  with the same line, which says how to fix the config.
  `DVITEST_LOCAL=1` is a person's escape: the run runs here, and one line says so,
  `dvitest: this run runs here despite neverLocal (<reason>), because DVITEST_LOCAL=1` (or, when
  `neverLocal` throws, a line that names the failure).
  `neverLocal` may also return `{ reason, cpuSeconds }`, the run's cpu time in seconds (the sum of
  its files' times), for the whole-suite estimate on a slot target (below, "A target that shares
  its slots with CI"). A plain reason has no estimate.
- THE ORDER, under `auto`: first the run is fitted to the targets (paused, `maxFiles`, the traits,
  `localOnly`); a run that fits none stays here, quietly (a `localOnly` reason, and a trait this
  machine lacks, are said). Then `preferFiles`: a big run goes to a quiet preferred target. Then the
  queue: a free local slot keeps it here (not with a `neverLocal` reason). Only then does a run
  with no healthy target say so.
- Under `manual`, the same rules keep a `DVITEST_TARGET` run here, with one line: a paused target,
  a run of more files than its `maxFiles`, a trait it lacks, a `localOnly` reason.
- The journal row of a run that could have gone and stayed says why, in `stayedHere`: `maxFiles`,
  `traits: <missing>`, `localOnly: <reason>`, `paused`, `local slot free` or `no healthy target`.
- The row of a run that a route rule sent says which, in `routedBy`: `preferFiles`, or
  `neverLocal: <reason>`. A start that `neverLocal` failed writes one `refused` row with the line in
  `refusal` and `routedBy: "neverLocal: <reason>"`.

#### The machine file

Which machines a computer may send runs to is a fact of the computer, not of a project. It lives
in ONE file: `$XDG_CONFIG_HOME/dvitest/targets.json`, by default
`~/.config/dvitest/targets.json`; `DVITEST_TARGETS_FILE` names another. No file: no machine
targets.

```json
{
  "targets": [
    { "name": "box", "transport": "ssh", "host": "runner@build.example", "traits": ["linux", "x64"], "maxFiles": 10 }
  ]
}
```

A project uses it only when its config says so:

```js
plugins: [dvitest({
  machineTargets: true,       // add this computer's machine targets
  route: 'auto',
  install: 'npm ci',
  targetEnv: { MY_TOOL_SLOTS: '1' },
  pathPrepend: ['~/.local/bin', 'node_modules/.bin'],
})],
```

A project without `machineTargets: true` never reads the file: it routes exactly as before, and a
`DVITEST_TARGET` that names a target of the file runs here, silently. With it, the file's targets
come after the project's own `targets`; a name in both keeps the project's, and one line says the
file's was dropped.

Each field has one home:

| field | home | why |
|---|---|---|
| `name`, `transport`, `host`, `ssh`, `rtest`, `traits`, `dir`, `gitDir`, `history`, `maxFiles`, `preferFiles`, `slot`, `wrap`, `paused` | machine file | facts of the machine, and of this computer's access to it |
| a target's `maxInFlight` | machine file only (a project's config with it is refused) | it counts the runs THIS computer sends |
| a target's `env` (fixed values) | machine file | a value that is the machine's own (rare) |
| `install`, `requires`, `env` (names copied from here), `localOnly`, `neverLocal`, `neverLocalMaxMin`, `leaseMaxMin`, `traitsFor` | project config | how the project runs anywhere |
| `targetEnv` (fixed values) | project config | a project value for every target |
| `pathPrepend` (folders) | project config | `~/<folder>` is under the target's HOME, `<folder>` under the top of the sent tree |

The file holds `targets` and nothing else, and each target only the keys a target has. A broken
file (not JSON, an unknown key, a bad value, anything the config check refuses), a file you do not
own, or one others may write (world-writable, or group-writable with a group that is not your own
primary group) gives no machine targets and ONE line that names the file and why: the run never
fails for it, it stays here (so does a run whose `DVITEST_TARGET` names a target the project does
not have: it may be one of the file's). The owner and the mode are read from the open file.

`npx dvitest targets` prints the file's path and each target with its transport, host, traits,
`maxFiles`, its `maxInFlight` when it has one, and whether it is paused (exit 1 when the file is there and not used). A tool that is
not a vitest run reads the file through this package's `./targets` export (`readMachineFile()`),
which loads no vitest.

#### A limit of runs in flight (`maxInFlight`)

A machine that runs one test run well and slows down with three is given a limit: the key
`maxInFlight` on its target in the machine file, an integer from 1 to 1000.

```json
{
  "targets": [
    { "name": "box", "transport": "ssh", "host": "runner@build.example", "maxInFlight": 2 }
  ]
}
```

This computer then sends at most 2 AUTO-routed runs at once to `box`. Before an auto run probes a
limited target, it takes a short lock for that target, counts the runs this computer has in flight
there (its in-flight tickets, by their file names), and writes its own ticket only when the count is
under the limit; then the lock goes back. Two auto runs of this dvitest can never both take the
last place (a manual run and an older dvitest do not take the lock: their tickets count once they
are there, but one written during an auto run's count can make one more than the limit). A target
at its limit is skipped as a busy slot target is: one line (`target "box" is full (2 of 2 runs of
this machine in flight) — trying "next"`), and the run tries the next target. The route, the
preferFiles walk and the wait read the same count as a hint, so a full target is not picked while
another can take the run; the send decides. When every target the run was sent to was full at the
send (another run took the last place after this one read the hint), the run goes back into the wait
while the queue's bound allows (a local slot that frees can still take it, as in any wait); with
the bound spent it runs here, or fails as a run that never runs here. Only a target that was full
sends the run back: one counted as full because its lock could not be taken, its ticket could not
be written or a ticket could not be read does not (the run then runs here, or fails as a run that
never runs here). A target that was parked or refused by the policy at the send is no reason to
stay here, and a refused one is not waited for. The place goes back when the
attempt ends, however it ends (a probe with no answer, Ctrl-C, a failure, a move to the next target).

- UPDATE FIRST: an older dvitest refuses the whole machine file for a key it does not know, so a
  project on it loses every machine target, with one line that names the file and the key. Its
  project's own targets can still take a run; a run none of them takes runs here, and a run that
  `neverLocal` keeps off this machine fails its start. So update every dvitest that
  reads the file (every project on this computer that opts in) before you write the key.
- The scope is ONE queue folder and ONE target name: it counts the runs of this computer that use
  the same queue folder. Runs from other computers, and runs of a project with another queue
  folder, are not counted. A target that serves several computers needs a limit on each of them,
  or a slot broker.
- It limits only the targets that come from the machine file, for a project that opts in with
  `machineTargets: true`. A project target of the same name is not limited. A project's own target
  with `maxInFlight` is refused (the config fails to load, and the line says the key belongs in the
  machine file).
- The lock governs AUTO sends only. The manual route (`route: 'manual'`, the default, with
  `DVITEST_TARGET`) is not limited: you asked for that target, and it can take the count past the
  limit. Its run still holds a ticket, so it counts against the auto runs. Under `route: 'auto'`,
  `DVITEST_TARGET` must still name a configured target, and the limit applies.
- A run on a target that has a limit writes its ticket as `<run>.<target>+<12 hex>.json` (a new
  name for each attempt), on every route, a manual run too; a run on any other target writes
  `<run>.<target>.json`, as an older dvitest does.
  Both count as a run in flight.
- A ticket that cannot be read (not a file, a label that cannot be read or that names another
  target) counts as a run in flight for the target its file name names; the run says so in one
  line, and `dvitest status` names the file. The target is also counted as full when its short lock
  cannot be taken in 2 s or a ticket cannot be written; the line says which.
- With the queue off (no queue folder), or when the lock module cannot be loaded, a limited target
  cannot be counted at all: it is left out of the run at once, and the run goes to the next target,
  or runs here, or fails as a run that never runs here. One line says so, unless the route keeps
  the run here quietly for a reason of its own (for example, a local slot is free) and another
  target is left.
- The ticket goes back when this side's transport ends. After a Ctrl-C, or a lost connection, the
  target may still be ending the run for a short time (the stop line says how long), so a new
  run sent there then can make one more than the limit for that time.
- `dvitest targets --json` lists each target's runs in flight (`inFlight`) by the labels in the
  tickets; the limit counts them by their file names, so a ticket whose label names another target
  is listed under that target there and counted for the one its name names.
- A bad value breaks the machine file as any bad value does (no machine targets, and one line that
  says why), and so does a target with both `maxInFlight` and `preferFiles`, or a limited target
  whose name is too long for the new ticket name (over 216 characters). `npx dvitest targets` shows
  each limit (`maxInFlight N`; `targets --json`: each target's `maxInFlight`, null when it has
  none). `dvitest status` shows a held short lock (under `limits:`) and a ticket it cannot read
  (under `in-flight files:`).
- Each journal row of the run says what happened, in its `dvitest` object: `maxInFlight`,
  `inFlightAtSend` (the runs counted before its own), `sentAt` and `leftAt` (epoch ms: when its
  ticket was written, after the count, and when it went back, before its removal), `limitPick`
  (the limited target the route or the wait picked) and `limitNotes` (each distinct
  `{ target, why, at }` the run saw; `why` is `full`, `unreadable`, `lock` or `no-ticket`, `at`
  is `route`, `wait` or `dispatch`). A check of the limit from the journal reads the intervals as
  half-open, [sentAt, leftAt): a run that takes the place another gave back in the same
  millisecond is a hand-off. The stamps are whole milliseconds, so an overlap shorter than a
  millisecond can be missed that way; it cannot make a run wait.

`REMOTE_FEATURES` (from the main export) names the remote options this dvitest has
(`machineTargets`, `maxFiles`, `traitsFor`, `localOnly`, `pathPrepend`, `targetEnv`, `preferFiles`,
`neverLocal`, `slot`, `wrap`, `leaseMaxMin`, `neverLocalMaxMin`) and the machine-file key it reads
(`maxInFlight`, which a config cannot set), so a config can use an option, and a machine file can
hold the key, only when the installed dvitest has it. `readResolved(plugin)` is the supported read of
what a `dvitest()` resolved: its route, each target's `name`, `maxFiles`, `paused` and `from`
(`project` or `machine`), the machine file, and whether `install`, `traitsFor` and `localOnly` are
set; null for an object `dvitest()` did not make.
- ALWAYS LOCAL: watch mode, `--ui`, `-u`, coverage, `--merge-reports`, `--standalone`, browser
  mode, typecheck mode, a `blob` reporter given here, any command that is not a run (`vitest
  list`, `vitest bench`), a run that a test starts (a nested run), `DVITEST_LOCAL=1`, and every
  run when no target is configured or `route: 'local'`.

### The supported shape

A run goes to a target only in ONE shape, checked once before anything is copied, packed or sent.
Anything else stays here, and one line names the first item that failed:

1. A full clone: not shallow, not partial (`--filter=blob:none`), no grafts file
   (`.git/info/grafts`), no replace refs. Each of these makes the history here differ from the
   objects that would be sent.
2. No file with a `filter` attribute other than `lfs`, and no nested repository or submodule that
   git does not ignore (more in "What a target gets" and "The send check").
3. Every test file vitest finds here is in the list that is sent: a test file git ignores, or one
   outside the git work tree (`--dir`, `--root` above it), would run here and not there. A file is
   the path vitest found, read part by part: every link on it (the file, or a folder above it) must
   be sent and keep to the link rule below, and so must the file it reaches. A link git ignores is
   not sent, even when the file it points to is.
4. Every sent link, on a test file's path or not, keeps to THE LINK RULE: (1) no backslash in its
   path or its text; (2) its text is relative; (3) its text, joined to the link's own folder and
   read as text alone (`..` taken off by name), stays inside the tree; (4) every folder that text
   walks through holds a sent file, and it ends at a sent file or at such a folder; (5) none of
   those places, and no folder above the link, is itself a link. With (5), the system's reading of
   the link and a reading of its text (vitest and node take `..` off by name) are the same path; with
   (3) and (4), the target has that path. So a chain of links, a link through another link and a
   detour through a folder that is not sent all keep the run here: a test that imports a helper
   through such a link could import, on the target, whatever the target has at that place.
5. Every config file vitest loaded (the root's, each project's, an inline project's `extends`
   file, and each container config file, one that declares `projects` of its own) is inside the
   tree and sent: `--config ../shared/vitest.config.mjs`, or a config git ignores, would be the
   target's own file at that place, or none. A config file is the path vitest resolved, read part
   by part as in item 3: a link git ignores is not sent, even when the file it points to is (vite's
   own lookup may find an ignored `vitest.config.js` link before the `vitest.config.mjs` the target
   has). A relative `--config` value is resolved by vitest to its real path (links followed)
   before this check sees it, so a link on that path is not seen here; the target does not have
   it, so the config load fails there and the run fails loud. (vite's native config loader, `--configLoader native`, leaves the config file out of what
   the module net below can see, so this is checked here, before anything is sent.)
6. No package comes from a folder outside the tree. (a) No package in a `node_modules` folder of
   the tree (at the top, or next to a sent file; `node_modules/@scope/<name>` too) is a link to a
   folder outside the tree that is in no `node_modules` folder. (b) A project with dependencies
   sends its lockfile: a sent `package.json`, `package.yaml` or `package.json5` that declares a
   dependency keeps the run here unless a `pnpm-lock.yaml`, `package-lock.json`,
   `npm-shrinkwrap.json` or `yarn.lock` is sent in its folder or a folder above it (another
   lockfile, such as `bun.lock`, is not read). A manifest can name a folder in more ways than a
   check can list, and the lockfile is where the package manager has already written each such
   package in its own form, which this check reads. A yarn 1 workspace stays here: yarn 1 does not
   check workspace members against its lockfile, even with `--frozen-lockfile`, so a `yarn.lock`
   that is not yarn berry's, beside a `package.json` that declares `workspaces` (or does not parse),
   keeps the run here; run here, or move to yarn 2+, npm or pnpm. (c) No sent lockfile resolves or links a
   package to a folder outside the tree, at any depth, and no sent `package.json` (its dependency
   fields, `overrides`, `resolutions`, `pnpm.overrides`, `pnpm.packageExtensions`) or
   `pnpm-workspace.yaml` (`overrides`, `packageExtensions`) declares one: an install that copies
   the folder, or links it deep in pnpm's store, leaves no link at the top to see. No workspace
   member is outside the tree either: a `pnpm-lock.yaml` importer, a `pnpm-workspace.yaml`
   `packages` entry, or a `package.json` or `package.yaml` `workspaces` entry (a glob by its fixed
   part; a `!` entry is not read), since the install runs that folder's own scripts. Make your
   `install` command a frozen install (`npm ci`, `pnpm install --frozen-lockfile`,
   `yarn install --frozen-lockfile` or `--immutable`): a lockfile that no longer matches its
   manifests then fails the install on the target, instead of being resolved anew there. (d) No
   sent file can change what the install resolves by code,
   which cannot be read for what it adds: a pnpmfile (`.pnpmfile.cjs`, `.pnpmfile.mjs`), a
   `pnpmfile` or `global-pnpmfile` setting in a `.npmrc` (`pnpmfile` or `globalPnpmfile` in a
   `pnpm-workspace.yaml`), a pnpm config-dependency plugin, or `packageExtensions` or `plugins` in
   a `.yarnrc.yml`.
   vite leaves every package import to node, so the module net never sees such a package, from a
   config or from a test, and the target would install or load its own copy, or none. Move the
   package into the repository, or run here. A local spec on a folder inside the tree, a
   link to a folder inside the tree (a workspace package) and a link into a `node_modules` folder
   (pnpm's store) go. A package from outside the tree by a form beyond what the lockfile names is an
   accepted gap (below).
7. The `ssh` words of each target are only `-p`, `-l`, `-i`, `-F`, and `-o` with `Port`, `User`,
   `IdentityFile`, `IdentitiesOnly`, `HostKeyAlias`, `StrictHostKeyChecking`,
   `UserKnownHostsFile` or `LogLevel`. Any other word is refused when the config loads, and the
   message names it: `-S` and `-M` would share a connection that has no keepalive (a run on a
   target that freezes would never end), and a jump host (`-J`, `ProxyJump`) gets none of
   dvitest's options. Put a jump host in your ssh config instead.
8. No project sets an `allowOnly` of its own that differs from the root's: the root's value goes
   on the target's command line (see "What a target gets"), and vitest gives it to every project
   there.
9. No file selection from this checkout: `--changed` (any form), `--last-failed`, `vitest related`
   pick files from this checkout's changes and results, which a target does not have (its tree is
   clean at the snapshot).
10. No content folder in the queue folder: the cache folder (`DVITEST_CACHE_DIR`) and the temp
    folder are not the queue folder (`DVITEST_QUEUE_DIR`) or inside it, because the queue folder
    may be shared. On a target, `dir` and `gitDir` inside its queue folder are refused when the
    config loads.

THE TREE CHECK, before the install: the target compares its copy of the tree with the list of what
was sent (the path, mode and blob id of every sent file, sent with them). A sent file that is
missing (a transport left it out), a sent file
whose content differs (a mirror that kept an older copy), or a file that was not sent (an ignored or
generated file a mirror kept from an earlier run) makes the target not ready: the run moves to the
next target, and after the last one it runs here, and the line names up to three paths. Files
that were not sent are not looked for in `node_modules` (at any depth: what the install makes),
nor in the history (`.git`) and the run's own folder (`.dvitest-run/`: a sent file there keeps the
run here) at the top of the tree. A sent (tracked) file in `node_modules` is still compared, but
the install, which runs after the check, may change it. The
time of every sent file is made from its content, so rsync's quick check (same size, same time)
never keeps an old copy of a changed file.

THE MODULE NET, after the run: the target lists every module vite transformed for the run (from
vitest's main process, so a worker that crashed cannot hide one), each config file and the config
file's own imports as vite reports them (the bundle loader lists every file it bundles into the
config; the native loader, `--configLoader native`, lists only the config's static relative
imports: a dynamic `import()` or an absolute or URL import in a native config is node's own
loading, which the net does not see), by its real path there, when vitest closes (after the global
teardown, which can import too), and sends the list back with the result. A module outside the target's tree that has no `node_modules` part
of its path, is not vitest's or dvitest's own code, and is not in the run's own temp folder (a module
a test wrote to `os.tmpdir()` during the run; the target's temp folder as a whole still counts) makes the run RED; the line names up to three
of them, as paths from the top of the tree. Move the file into the repository, or run here with
`DVITEST_LOCAL=1`. It does not see a module vite leaves to node (vitest externalizes dependencies in
`node_modules`), node's own loading of a dependency, or a plain file read.

Gaps this does not close, both directions:

- AN ENVIRONMENT VARIABLE SET ON ONE SIDE ONLY: one set here and not listed in `env`, one the
  target's own environment sets and this machine does not, or one from an ignored local env file
  that vite loads (for example `.env.local`, which is not sent), that changes which tests run. The same
  files run (that is checked), but a test that skips on one side (`it.skipIf(process.env.X)`, a
  `describe.runIf`) does not run, and the verdict can differ. List the variable in `env`, or run
  here (`DVITEST_LOCAL=1`).
- A FILE READ OUTSIDE THE TREE BY A PLAIN PATH: `fs.readFileSync('../../shared/data.json')`, or a
  module that vitest leaves to node (externalized) required from outside the tree. The target
  reads its own file at that place, or none, and the module net does not see it. Move the file
  into the repository, or run here.
- A PACKAGE FROM OUTSIDE THE TREE, BY A FORM BEYOND WHAT THE LOCKFILE NAMES: an unusual package
  manager setting, a brace set that spans a `/`, or a rare spec form. Item 6 reads the lockfile and
  the manifests for the forms the package managers write, not every form they accept.
- NODE FLAGS GIVEN BEFORE THE VITEST ENTRY (`node --expose-gc node_modules/.bin/vitest`) are not
  passed: the target runs `node` with the vitest entry and the arguments after it.
- A FILE GIT IGNORES BECAUSE IT IS GENERATED (built JavaScript, generated code): a test that
  imports it runs on the target against the target's own build of it, made by your `install`
  command, which can differ from yours. For a project that generates files, a run here and a run
  there of the same commit (a parity run) is the proof.

### What a target gets

- The tree as it is now, as ONE list that git makes: the tracked files that are in the tree
  (uncommitted changes included; a deleted file is not sent) and the untracked files git does not
  ignore. Never an ignored file, never `.git`. The list is copied into a folder of its own, that
  copy is what the send check reads, and that copy is what the transport sends: nothing else of
  the tree. A link is sent as a link, and one that breaks the link rule keeps the run here (item 4
  of the supported shape): what a link points to outside the tree is never sent. A link that
  changed between that check and the copy keeps the run here too.
- A NESTED git repository or a SUBMODULE that git does not ignore keeps the run here (this
  version sends none; one line names its path). One inside an ignored folder is not sent and does
  not stop the run.
- The git history, as far as it is shared already, and ONE snapshot commit: the history that is
  on the default branch's remote ref, plus one commit made from the scanned copy (its tree is the
  tree that is sent), on top of the merge base of HEAD and that ref. Both are pushed (`git push`
  over the same ssh) into a repository dvitest keeps on the target, and `.git` is rebuilt from
  it. The push goes from a repository dvitest owns in its cache folder (the remote ref's history
  is packed into it from your repository by your own git, by sha, with no tags; the snapshot is
  made there, only after the send check passed: a refused run leaves nothing in it), never
  from your repository. The packing step (`git pack-objects`, run in your repository as your git)
  reads your repository's config, as every git command there does; it runs no hook. Apart from that step: your hooks, tags, notes, `push.*`, `remote.*` and `url.*` settings and your
  global git config play no part in what is pushed, and nothing is written into your `.git`.
  On the target: HEAD is the snapshot, on the same branch name (detached, when HEAD is detached here); the default branch is `origin/<name>` at the
  real remote sha, so `git diff origin/main...HEAD` names the same files as here. No commit that
  is not pushed leaves this machine, so a secret in one (committed and then removed) does not
  either. What tests see differs from here:
  - commits that are not pushed are ONE commit: a test that reads their messages, or their
    authors, sees the snapshot's message and its fixed identity, `dvitest <dvitest@localhost>`,
    as author and committer;
  - the tree is clean: uncommitted and untracked files are in the snapshot, so `git status`
    shows nothing;
  - with no remote ref (or no history in common with it), there is no history at all: the
    snapshot has no parent;
  - the time of every file is made up: it is derived from the file's content (its blob id), not
    the time here, so a test that reads a file's modification time sees another time.
  The tree is in the run's folder on the target under the same folder name as here (vitest names
  a project that has no name after its folder), and the run's TMPDIR is a fresh folder beside it
  (`tmp`), which goes with the run folder. The folders dvitest names for a run have plain
  names (no leading dot, no "test"), because a test sees them in every temp path: a git ref built
  from a temp path, or a suite that refuses a path that holds "test", is not broken by a part dvitest
  added (the target's own folders, such as its home, are the target's).
  A project whose folder is named `tmp` is not ready on a target, and runs here.
  The list of what was sent travels in `.dvitest-run/` at the top of the tree: on an `rtest`
  target, a repository whose ignore rules match `.dvitest-run/` is not ready (rtest would leave the
  list out), so the run moves, and runs here.
  A clean tree that is on the remote branch already is sent as that commit, with no snapshot.
  ONE COPY PER REPOSITORY, here and on a target: every worktree of a clone uses the same one. On a
  target its name is the repository's name, a hash of its origin URL (without a user or password;
  with no origin, of the clone's git folder) and the layout's number. The base of the last run stays
  there as a ref (`refs/dvitest-base/<default branch>`), so the next push sends only what is new. A
  copy no run used for 14 days is removed at the start of a later run, at most 5 per run: here in
  dvitest's cache folder, by its name, and on a target in the default folder only (never where the
  target sets `gitDir`), by its name and layout file. A clone that is behind the one that ran last on
  a target may send the whole history: it does not have the commit that is kept there.
  The repository on the target belongs to dvitest: one made by an older dvitest (which pushed
  HEAD with all its history) is removed and made again, and so is one of the other object format
  (a sha256 checkout gets sha256 repositories there). Set `history: false` on a target to
  skip the history.
- An environment made ONLY from an allowlist: `TZ`, `LANG`, `LC_ALL`, `NO_COLOR`, `FORCE_COLOR`,
  `TERM`, the names in `env`, the project's fixed `targetEnv` values, and a target's own fixed
  `env` values (a target's value wins over `targetEnv` for the same name). A value is written as it
  is: a `$` in it stays a `$`. `HOME` and `PATH` are the target's own: they are refused in `env`
  and in `targetEnv` (a target's own `env` may still set them). `pathPrepend` puts folders first
  on the target's PATH, after these variables and before the tool check and the install:
  `~/<folder>` is under the target's HOME (a target with no HOME is then not ready), `<folder>`
  under the top of the sent tree. A name that looks like a
  credential (`TOKEN`, `KEY`, `SECRET`, `PASSW`, `CREDENTIAL`, `AUTH`, `COOKIE`, `SESSION`) is
  refused, also when it is listed: the config fails to load and names it, never its value. Each
  VALUE goes through the same content scan as the files: a value that looks like a credential (a
  password in a URL, a token) keeps the run here, and the line and the journal row name the
  variable and the rule, never the value. A transport may add its own (rtest sets its cache
  folders). `CI` is always this machine's: set to the same value, or unset when it is unset here
  (also when the target sets it, as rtest's server does), because a config may pick its files from
  it, and vitest acts on it too. vitest also counts a CI provider's variable as CI (`BUILDKITE`,
  `JENKINS_URL`, `GITHUB_ACTIONS`, ...): each one that is not set here is unset on the target, and
  what vitest derives from CI is passed from here: `allowOnly` (a `.only` passes or fails as here)
  and the snapshot update mode (a new snapshot is written or fails as here).
- Nothing else of this machine's environment travels: `ssh`, `rsync`, the history push and the
  rtest client are started with only `PATH`, `HOME`, `USER`, `LOGNAME`, `TMPDIR`, `SSH_AUTH_SOCK`
  and `XDG_RUNTIME_DIR`, so an ssh config that sends variables (the stock `SendEnv LANG LC_*`)
  has none to send. An `IdentityAgent` in your ssh config still works.
- Values can still be seen by other users of either machine: rtest passes the script (and so the
  values) as a command-line argument, which `ps` shows here and on the target. The ssh transport
  sends the script over the connection into a file only the user can read, so on the target it is
  not in an argument list. Never list a variable whose value is a secret.
- The project's `install` command, run in the folder vitest was started from.

### The send check

Before anything is sent, dvitest scans every file of the copy whose BYTES are NOT on the remote
branch yet: the bytes of each copy, the bytes that are sent, are compared with the file at the
same path in the merge base of HEAD and the default branch's remote ref, so a commit that is not
pushed yet, what is staged or changed, files git is told not to look at (`assume-unchanged`,
`skip-worktree`) and every untracked file are scanned, as they were copied. A checkout that differs
from what git stores (CRLF line ends, a clean filter) is scanned too, and the strings it shares with
the remote ref do not count (below). The one exception: a file whose blob on the remote branch is a
Git LFS pointer to exactly its bytes (the pointer's sha256 and size are theirs) is the remote's own
object, and is not scanned. When a filter changes the bytes, the stored form (the snapshot's blob)
is scanned too. A file that is on the remote branch already is shared already, and is not scanned.
With no remote ref, or no history in common with it, EVERY file is scanned, committed ones too, and
one line says so. A file in UTF-16 is read as UTF-16 too.

A file with a `filter` attribute other than `lfs` (git-crypt, a redacting filter) keeps the run
here, whatever it holds: its plain text is what would be sent, and a secret in a form no pattern
knows would leave in clear. One line names the file and the attribute.

A PARTIAL clone (`--filter=blob:none` and the like) keeps the run here, and one line says so: the
check needs every blob of the remote ref's history to know what is shared already. Use a full clone.
Every git command dvitest runs in your repository ignores grafts and replace refs, and the merge
base must be an ancestor of the remote sha by its real parents, or the run stays here. It gets no
`GIT_*` variable of the process that started vitest but your own: `GIT_CONFIG_GLOBAL`,
`GIT_CONFIG_SYSTEM` and `GIT_CONFIG_NOSYSTEM` (which files hold your config), and
`GIT_CEILING_DIRECTORIES` and `GIT_DISCOVERY_ACROSS_FILESYSTEM` (where git looks for a repository).
Config an outer `git -c` puts in the environment (`GIT_CONFIG_PARAMETERS`, `GIT_CONFIG_COUNT`) does
not apply. It reads attributes from the work
tree (`GIT_ATTR_SOURCE` and `attr.tree` do not apply), so a run started from a git hook sees your
repository as git does, and no setting can hide a filter attribute.
A repository another user owns runs remotely when your git trusts it (`safe.directory`); when it
does not, the line says that git refuses it.

A scanned file with a credential-like NAME (`.env`, `.env.*`, `*.pem`, `*.key`, `*.p12`, `*.pfx`,
`id_rsa*`, `id_ed25519*`, `id_ecdsa*`, `.npmrc`, `.netrc`, `.pgpass`, `credentials*`,
`*secret*`, `*token*`) keeps the run here, and its bytes get no pattern scan. The rules read the
file's own name only: a folder's name does not count. A doc file is the one exception, for the
three wildcard names only: a `docs/secrets.md` or a `token-rotation.rst` is not stopped by its
name, and gets the pattern scan below. A doc file here is a regular file (a link keeps every name
rule, and is scanned by its own text only) whose name has one extension, a doc one (`.md`, `.mdx`,
`.rst`, `.adoc`, in any case), that no other name rule meets in any case, and whose bytes are
valid UTF-8 and hold no NUL byte. So `credentials.json.md`, `secrets.env.md`, `ID_RSA-token.MD`, and
a doc whose bytes are not valid UTF-8 or hold a NUL byte (most UTF-16 and binary files) are still
stopped by their names, and so is `.env.md` (it meets `.env.*`). A doc over the size limit (below)
is a finding before its bytes are read. The risk this takes: a secret in a shape no pattern knows
(in backticks, in a table cell) in a doc named like `token-rotation.md` now leaves, as it does from
a doc with any other name. A source file on the merge base is the second exception, for the same
three wildcard names: when the merge base holds `src/secret-store.ts` or `test/token-cache.test.ts`
at that path as a regular file (not a link, not a Git LFS pointer), a changed copy is not stopped by
its name, and gets the pattern scan below: the remote's history has that name already. A source file
here is one whose last extension is a source one (`.ts`, `.tsx`, `.mts`, `.cts`, `.js`, `.jsx`,
`.mjs`, `.cjs`, `.py`, `.go`, `.rs`, `.rb`, `.java`, `.kt`, `.swift`, `.c`, `.h`, `.cc`, `.cpp`,
`.cs`, `.php`, in any case), with no data or config extension before it (`secrets.json.ts` is not
one), that no other name rule meets in any case, and whose bytes are valid UTF-8 with no NUL byte.
A NEW file (one the merge base does not hold at that path, a file on a commit you have not pushed
included), a link, and a data or config file (`config/secrets.yml`, `credentials.json`, `token.txt`)
are still stopped by their names: a filled-in template is what the name rule is for. The risk this
takes: a secret in a shape no pattern knows, in such a source file, now leaves, as it does from a
source file with any other name. An env template on the merge base is the third exception: when
the merge base holds `.env.example`, `.env.sample`, `.env.template` or `.env.dist` (any case) at
that path as a regular file, a changed copy whose bytes are text is not stopped by the `.env.*` rule.
It gets the pattern scan, and one more check: a line that the merge base's copy does not have and
that sets a value of 16 or more characters (`NAME=value`, `export NAME="value"`, `NAME: value`; the
quotes of a value quoted whole, or the trailing `# comment` of an unquoted one, are not counted),
whatever the name, or that is no setting and no comment and has 16 or more characters (a line of a
value over many lines), keeps the run here (`content: template value`). So a real `.env` copied over the template stays. A new template, a
link, and `.env.local` or any other `.env.*` name keep the rule. In a source file (the same source
extensions, anywhere, as text), an assigned secret that is code is not a credential: its key is a
code name (`token`, `apiToken`, not `API_TOKEN`), nothing before it on its line is a comment mark or
a quote, and its value has no quotes and is names joined by dots (`token = said.value.replace(...)`,
`api_token = settings.github.name`) or one name followed by `(`, with no part that looks random (13
or more characters of upper case, lower case and digits) or starts like a JSON web token. A quoted
value, an env-style key, and a `NAME=value` on a line in a comment or a string are still found. The
risk this takes: such a line inside a string or a comment that began on an earlier line (a
template literal, a docstring) is read as code. The CONTENT of every other scanned file is read whole, and every string
in it that looks like a credential (a private key block, a GitHub, GitLab, Slack, npm, Stripe or Google
token, an AWS key id, a JSON web token, a password in a URL, an assigned secret) is checked: a
string that is somewhere in the history of the remote ref already (a fake token in a test
fixture, also one copied into a new file) is shared already, and does not count; a NEW one keeps
the run here. With no remote ref, every one counts. One line names the file and the rule, never
the value. The strings of the remote ref are kept as sha256 hashes, never as values, in a file
only you can read in dvitest's cache folder; the first run that needs it reads the whole history
once, later runs read only what the remote ref gained. A cache file that cannot be read or
written, or that others could change, makes every string count, and the line says why. Ignore
the file in `.gitignore`, or move it out of the tree. A file over 8 MB is not scanned, and keeps
the run here too. rtest is given the folder that holds the copy (and nothing else), so it reads no
`.rtestignore` of the tree. Before rtest is called, dvitest asks git in that folder, the way rtest
asks it, which files it ignores: an ignore file that git ignores
itself is not sent, and can un-ignore a file here that the copy then ignores. Anything listed
keeps the run off an rtest target, and the line names the files; track that ignore file, or run
here.

EVERYTHING ELSE THAT GOES TO A TARGET is scanned the same way, before any call to a target: the
whole script it runs (the install command, the command-line arguments, the branch name, the
`requires` values, the allowed variables), the list of the sent paths, and the target's own
settings a transport passes on (host, folders, ssh words). And every program a built-in transport
starts (ssh, rsync, git push, the rtest client) is scanned as it would be started: its whole
command line (the top's folder name and the folder you start in are in it), what is written to its
stdin, the folder it starts in, and the variables set for it. The whole run is checked that way
before its first call, so a match starts nothing. A match keeps the run here, and the line names
the part and the rule, never the value.

rtest keeps a mirror of what it was sent on its server after the run, so this check is the only
wall against what is sent; the tree check (above) is the wall against what the mirror keeps.

The content scan is exported for a check of your own (a lint of your test files, for example):
`secretMatchHashes(bytes)` (from the main export) takes a file's bytes as a `Buffer` and returns
the hashes of every string in it that the send check reads as a credential, every pattern and every
reading (UTF-16 too), sorted, each once; no match gives an empty list. It returns hashes only, never
a value. Each is the lowercase hex sha256 of the UTF-8 encoding of the matched string as it was
decoded (latin1 or UTF-16), not of the file's raw bytes: compare it only with another
`secretMatchHashes` result. They are the hashes the send check compares with those of the remote
ref's history. Give the file's path as the second argument to read it as the send check reads that
file: for a source file (its file name decides, and its bytes must be text), an assigned secret
that is code is left out.
With no path, every match is in the list, as the send check reads the remote ref's history; the list
with a path is always part of the list with none.

```js
import { readFileSync } from 'node:fs'
import { secretMatchHashes } from '@liveapp/dvitest'

const path = 'test/fixtures/auth.test.ts'
const hashes = secretMatchHashes(readFileSync(path), path)
```

### The slot and the journal

A remote run takes ONE slot, in the target's own queue (the run on the target is admitted there,
with its own spec count), and none here: this machine only merges the result into your reporters
(vitest's `--merge-reports`, started by the plugin), so no globalSetup and no test worker runs
here. A run on a target never goes on to another target.

Every remote run writes ONE row here, `remote: "<target>"`, with its file count (`specs`), your
`annotate` fields, `resultS` (from the route decision to the result here) and `targetWaitS` (from
the hand-off to the transport until the target prints its `started` line: the send, the install and
the wait in the target's queue), and no hold row. How it ended is in `dvitest: { result,
targetRunS }`: `result` is `passed`, `failed`, `interrupted`, or `error` for a run that is RED with
no usable report (`remoteFailed` says why); a target exit code that is not 0 with a passed report,
or a final exit code here that is not 0 (a coverage merge that throws after the merge), is
`failed`, but a final exit 130 here (Ctrl-C) makes it `interrupted`; on a `redirectFailed` row it is this machine's run; a merge that never reached its end
has none. The row also has `files`, `errorFiles` and `errorFilesMore`, as on a hold row (above),
from the merge's end, named from this machine's vitest root. A merge replays the target's run: a
`--bail` there gives `failed` here, with the files it never started `queued`. On a
`redirectFailed` row they are this machine's run; a row with `error`, or a merge that never reached
its end, has none of the three keys. The row is written once vitest has closed. `targetRunS` is the run's own time
on the target: from its `started` line to its `ended` line (the target prints
`dvitest: ended <run>` after its run gave its slot back there), both as this machine received
them, on a monotonic clock. It is display data: the lines are on stderr, which a test can also
write, so a fake early `ended` line is overridden by the real one, but a run that dies before it
ends leaves the fake one standing. A transport that buffers stderr (a third-party one; the built-in
ones stream it) gives a wrong time, and a target on an older dvitest, or one whose last line was
lost at exit, gives none: unknown.
Your `policy` is asked for EACH target before anything is sent to it, with `ctx.target` set. A
target it refuses gets nothing, and the next target is asked; when every target is refused, the run
is refused (one `refused` row), and nothing leaves. On the target, the policy is asked again, as
for a local run there (`DVITEST_ROLE=target` is set). The file count the route and the policy see
is counted before the plugins after dvitest() have run.

A run whose test files differ between here and the target is RED: the files the target ran (its
report) must be the files vitest resolved here, after the filters and `--shard`, and one line names
up to three files each way. A config that picks its files from a variable the target does not get
does this (list the variable in `env`, or run here with `DVITEST_LOCAL=1`), and so does a plugin
after dvitest() that changes which files run.

If a vitest version ran the run here although the plugin redirected it into the merge, the row
says `redirectFailed: true` and one line says so.

### A target that shares its slots with CI

A target can be a CI runner host whose slots CI jobs and dvitest runs share: ONE slot pool per
host, through a **slot broker**, a program on the target that listens on a Unix socket and speaks
the protocol below. The target says so with `slot`:

```json
{ "name": "box", "transport": "ssh", "host": "runner@build.example", "traits": ["linux", "x64"],
  "slot": { "socket": "/run/example/broker.sock", "cpus": 8, "memoryMiB": 12288 },
  "wrap": ["/usr/bin/bwrap", "--unshare-pid", "--proc", "/proc", "--die-with-parent", "--new-session", "..."] }
```

`socket` is the broker's socket on the target (an absolute path), `cpus` and `memoryMiB` the size
of one slot there (integers of 1 or more). They are checked like `maxFiles`, in the project config
and in the machine file. A target without `slot` is used as before. The target needs `node` on the
PATH of a plain ssh command (or in its `env`'s `PATH`), and systemd's user instance
(`systemd-run --user`, `systemctl --user`, found in the system's folders:
`/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin`). The host's session bus and user
manager must use path sockets (the default on systemd hosts); the sandbox shares the network, so a
control socket in the abstract namespace is reachable from inside.

- THE SANDBOX LINE, `wrap` (a list of words: a program and its arguments, none empty; in the
  project config or the machine file): the target owner's sandbox, such as a `bwrap` command line.
  dvitest makes no sandbox itself; the target owner writes the line. A slot target needs one: with
  no `wrap` (or an empty one) the config refuses the target, naming it, and its script never runs
  the project plain. A `wrap` works on a target without `slot` too. In a word, `{run}` is the run's
  folder on the target (the folder the tree is in, an absolute path; one word however it is spelled).
  The line's program is a path, or a name found in the system's folders above.
- THE RULE: OUTSIDE the wrap line, the script on the target does only this:
  - it finds its programs: each in the system's folders above, but `node` (the claim helper), which
    comes from the target's PATH (its `env` PATH, else the session's). Each is run by the path it was
    found at (a version manager's shim or a multi-call program reads its name), and the target is
    not ready when its real path is in the run's folder, the folder of the runs, the git cache or the
    state folder; a PATH with an empty or relative entry, or a folder in any of these (as spelled,
    or as its real path), makes the target not ready too. The script leaves the run's tree at once: every program it runs outside
    the line runs in `/` (a version manager's shim reads its working folder: `.tool-versions`,
    `package.json`), and only the `requires` check, the install and the tests, inside the line,
    start in the folder the run started in. The wall check's proof is 16 random bytes read with the
    system's `head` and `od`;
  - on an ssh target, the launcher starts the script in `/` with only the session's `HOME`, `USER`,
    `LOGNAME`, `LANG`, `LC_ALL`, `TMPDIR`, `XDG_RUNTIME_DIR` and `DBUS_SESSION_BUS_ADDRESS` (the
    last two reach only `systemd-run` and `systemctl`, never a program in the wrap; the session's
    PATH only for the script's own checks), bash and its helpers from the system's folders, and no
    `BASH_ENV` or `ENV`. The script is kept in a private launch folder outside the folder of the runs
    (`/run/user/<uid>` when it can write there, else the temp folder), which the wall check proves
    hidden: bash reads it while the run goes on. It goes at the end. The script ignores SIGPIPE all
    its life (a closed connection never ends it half-way: it still cleans up and says not ready);
    what it starts in the wrap gets the default back;
  - it makes its own state folder (0700, in `/run/user/<uid>` when it can write there, else the temp
    folder) and reads and writes files only there;
  - with history: the git cache's refs (the run's two, the kept base, and refs of runs over a day old), with git's
    hooks and fsmonitor off and no config but the cache's own. The push into the cache (from this
    computer, over ssh) and its set-up run git the same way: `receive-pack` with hooks and fsmonitor
    off and no system or global config, so no hook planted in the cache ever runs;
  - on a slot target: it makes the scope, runs the claim in it, reads the scope's cgroup
    (`cgroup.events`, `memory.events`), stops the scope and checks it is empty. Every `systemctl`
    call is bounded (`timeout -k 5 10`).
  EVERYTHING ELSE runs INSIDE the wrap line, with the run's env: the run's folders and its fresh
  `.git` (from the git cache's objects; a `.git` already in the tree makes the target not ready), the
  tree check, the `requires` check, the install, the tests, and the run's result (a tar of the
  report, on the wrap's output, at most 256 MiB, the client's own bound for an entry). The script
  never reads, runs or parses a file of the run's folder; the client reads that tar as untrusted
  (above), and the script's own output is closed to every command in the wrap. The script unsets
  `NODE_OPTIONS`, `NODE_PATH`, `BASH_ENV`, `ENV`, `CDPATH`, `GLOBIGNORE`, `LD_*` and `DYLD_*` for
  itself, and removes its state folder on every path, a not-ready before the scope too.
- WHAT THE LINE MUST BIND (bwrap words; `<the git cache>` is the target's `gitDir` as an absolute
  path: by default `~/.dvitest/git/<key>.git` on an ssh target and `/work/caches/dvitest/git/<key>.git`
  on an rtest target, `<key>` naming the repository and changing with the layout; a path with a
  space, a tab, a newline or a backslash is not ready). SET `gitDir` ON A TARGET WITH A WRAP LINE, one
  folder per repository, so the line and dvitest name the same folder in every version: the folder
  may be there and empty. A line that does not show the cache is not ready, and the reason names it. THE LINE IS HOST CONFIG, WRITTEN TO A WHITELIST: bind only these:
  `/usr`, `/etc` (read-only), the cgroup tree (read-only), a tmpfs `/tmp`, the git cache
  (read-only), the folder `node` is installed in when it is not under `/usr` (read-only), the run
  folder `{run}` (writable), and what your container setup needs. Bind nothing else: no part of the
  home folder, `/run/user`, the folder of the runs or another run's folder. dvitest checks each item
  it names below; a line that mounts something this list forbids is a misconfiguration, not a
  dvitest defect. In detail: a pid namespace and a proc of its own, ending with dvitest's run
  (`--unshare-pid --proc /proc --die-with-parent --new-session`); the run's folder writable and the
  git cache READ-ONLY, every mount of it (no writable bind at or under it, and no writable view of
  the same folder anywhere else, nor of a mount under it, such as its `objects` on another disk);
  the folder `node` is in, as found on the PATH and as its real path, read-only; the system's
  folders read-only; its own `/tmp`; and NOTHING of `/run/user/<uid>`, the broker's socket, the
  folder of the runs (but `{run}`) or the home folder outside these. For example:

  ```json
  "wrap": ["/usr/bin/bwrap", "--unshare-pid", "--proc", "/proc", "--dev", "/dev", "--die-with-parent", "--new-session",
           "--ro-bind", "/usr", "/usr", "--ro-bind", "/etc", "/etc", "--symlink", "usr/bin", "/bin", "--symlink", "usr/lib", "/lib",
           "--ro-bind", "/sys/fs/cgroup", "/sys/fs/cgroup", "--tmpfs", "/tmp",
           "--ro-bind", "<the git cache>", "<the git cache>", "--bind", "{run}", "{run}"]
  ```

  (and a read-only bind of the folder `node` is in, when it is not under `/usr`). The git cache is
  SHARED by the target's runs: only the script, outside the line, writes it. Two runs at once do not
  harm it: each writes only its own refs (`refs/dvitest/<run>/…`) and the kept base
  (`refs/dvitest-base/<default branch>`), git locks each ref while it writes it, and a ref a run could not delete goes with the next run's pass over refs a day old.
- THE WALL CHECK: before anything of the project runs (and, on a slot target, before the claim), a
  small check runs THROUGH the wrap line, with the system's `sh`. On every target with a wrap, the
  script's state folder must not be there, and with history the git cache must not be writable,
  and in the line's mount table (`/proc/self/mountinfo`; one it cannot read fails) every mount
  that holds it, sits at or under it, or shows the same folder elsewhere must be read-only. The
  script also reads the mount table OUTSIDE the line first (one it cannot read is not ready): for
  the mount that holds the git cache and each mount under it (a disk and a folder of it), no
  writable mount in the line may show that folder of that disk, or one over or under it. The
  folder `node` is in (as found, and its real path) must not be writable. The folder of the runs
  must show nothing but the run's own folder (no other run's folder, no script or pid file beside
  it; one it cannot list fails), and the launch folder the script is read from (below) must not be
  there. On
  a slot target also: the broker's socket must not be there, the user's runtime folder
  (`/run/user/<uid>`) must show nothing at all (one that cannot be listed fails), and the run's own
  cgroup folder (its path read in the scope, outside the line) must not be writable. Each directly
  and through `/proc/<pid>/root` of any process the wrap can see; a `/proc` that cannot be listed,
  or lists no process, fails. The check must answer with a random proof the script passes it: a
  line that runs something else and exits 0 fails. Any of these: the target is not ready, with one
  line naming what was reached, and nothing of the project runs. The check proves these paths are
  out of reach at that moment; it cannot prove the line is a sandbox. The target owner's line must
  be one, and the host's own isolation check proves it there. The check is BOUNDED (`timeout -k 5
  60`): one that does not answer in 60 s is not ready, and no claim is sent. On a slot target
  nothing but the read of the scope's cgroup and this check runs between the scope's start and the
  claim (the broker refuses a claim from a scope older than 120 s), and a script stopped meanwhile
  leaves no claim (the scope checks a file the script removes first, before and after the claim).
- `pathPrepend` reaches only the install and the tests, through the wrap line.
- THE ORDER on the target: the programs, the state folder, the old refs, the scope (a slot target),
  the wall check, the claim (a slot target), and only then, in the wrap: the run's folders and its
  history, the tree check, the `requires` check, the install, the tests and the result.

- ADMISSION, here: before a run goes to the target, dvitest asks the broker `state` over the
  target's transport (a small node client run there, as the script runs node: in `/`, with the
  system's programs for its own use, and `node` from the target's PATH by the path it was found
  at; a PATH with an empty or relative entry, or a folder in the folder of the runs or the git
  cache, or a `node` whose real path is in one, runs nothing and the target is busy; on an rtest
  target the probe checks only the git cache: the transport does not know rtest's runs folder). Waiters, no free slot, `off`, an answer that
  cannot be read, or none: the target is busy for this run, exactly as a parked one is (another
  target, the local queue, the wait, which asks again at each re-check, or a `neverLocal` failure).
  Under `manual`, a busy `DVITEST_TARGET` runs here with one line. The state is a hint; the claim
  is the decision. AT THE SEND the state is read again: a slot out of CAPACITY there (waiters, or
  no free slot), or at the claim (`busy full`, `ci-waiting`, `held` or `starting`), counts as FULL,
  exactly as a limited target at its limit does: when every target the run was sent to was full,
  the run goes back into the wait while the queue's bound allows, and a target whose slot frees
  takes it (`target "box" has a free slot — this run goes there`). Waiting does not change the
  other answers, so they are not full and the run runs here: the state's `off`, the claim's other busy words
  (`off`, `draining`, `no-scope`, `no-limits`, `unknown`, and any word this dvitest does not
  know), a broker that does not answer, an answer that cannot be read, or a transport that cannot
  ask. The route takes the targets IN ORDER and stops at the first that takes the run:
  a later target is asked nothing (it is asked only when the ones before it fail before the run
  starts). The `policy` is asked once for each target in a run, before anything is asked of the
  target; a target it refuses is LEFT OUT of the route (neither free nor busy: never asked over its
  transport, never waited for), and the run goes on to the next target; when it refuses every
  target the run would go to, the run is refused. Slot targets next to each other in the list are
  asked together, so several silent brokers cost one `answerMs`. A preferred target it refuses is never claimed:
  the run goes to the other targets it fits, or waits for them when they are busy. In the wait, a
  target it refuses (one that was parked when the route was chosen) leaves the wait; with none left
  the run is refused at once. A policy that has not answered when the wait's bound ends, or at a
  Ctrl-C, does not hold the wait. A run that runs here anyway (a `--changed` selection, no test
  file) asks nothing: not the policy, not a target's state.
- THE CLAIM, on the target: after the state folder, the rest of the run (the wall check, the claim
  and the steps in the wrap) runs in `systemd-run --user --scope --unit dvt-<id>` with
  `CPUQuota=<cpus x 100>%`, `MemoryMax=<memoryMiB>M`, `RuntimeMaxSec=<leaseMaxMin x 60 s>` and
  `TimeoutStopSec=10s` (a process that ignores the stop is killed 10 s later), set when the scope
  is made, before the claim. `<id>` is the run's id, lower-cased, other characters as dashes, cut to 56, and the
  script's pid: the same string in the unit and the claim. After the wall check, a small helper in
  the scope sends `claim <id>`, reads the answer and closes. `granted`: the install and the tests
  run, with `--maxWorkers=<cpus>` unless the run asks fewer. `busy <word>`, no answer, or a failed
  wall check: the scope is stopped at once, the target is not ready (the word is printed), and the
  run moves on as from any target that is not ready.
- THE LEASE IS THE SCOPE: the broker frees the slot when the scope is empty. So when the run ends,
  on every path (its end, a failure, a stop, Ctrl-C here, a TERM to the script alone), dvitest
  stops `dvt-<id>.scope` until its cgroup is empty (`populated 0` in `cgroup.events`, or the cgroup
  gone; ten tries half a second apart, each systemd call bounded, then one line): a child the tests
  leaked cannot hold the slot. A scope that cannot be shown empty (it stays populated, or systemd
  and the cgroup cannot be read) says so in one line and PARKS the target on this computer, so no
  new run goes there for `parkMs`; the run keeps the verdict its tests reported. Nothing stops a
  granted run for a CI job.
- THE LEASE BOUND, `leaseMaxMin` (a project option, default 90, at most 1440): a run that holds its
  slot longer is treated as hung: systemd stops the scope itself (its `RuntimeMaxSec`, counted from
  the scope's start), so the bound holds even when the script on the target is killed. Here the run
  is "not run: held a slot past 90 min" (the real number), and it is admitted once more (the targets
  in order again); not run twice, no target ran it, and it runs here (or a `neverLocal` run fails).
  The same holds for a stop in the install. A report that came back whole keeps its own verdict, and
  a test failure reported before the stop is RED even with no report (the target prints
  `dvitest: failed <run>` when a test, a suite or a file fails, an import error too). A run that ends in time is never touched. A run whose connection was lost
  (ssh's 255) or whose transport timed out is never admitted again: started, it is RED; not started,
  it moves on. A result tar the client refuses supplies no mark at all.
- MEMORY: a scope the kernel killed a process of for its memory (`oom_kill` above 0 in the scope's
  `memory.events`, or the scope's result `oom-kill`) makes the run RED, in the install too, with one
  line: "the run was killed for memory (the scope's result is oom-kill; its limit was N MiB)".
- EVERY ATTEMPT reads the state first: a fallback target or a retry that reports waiters (or no free
  slot) gets nothing sent.
- THE WHOLE-SUITE ESTIMATE: when `neverLocal` returns `{ reason, cpuSeconds }`, each fitting slot
  target gets an estimate, `cpuSeconds / cpus` plus its setup (the median `targetWaitS` of its runs
  in the journal of the last 14 days, else 120 s). A target over `neverLocalMaxMin` (a project
  option, default 60) does not take the run; with none left the start fails with the never-runs-here
  line, which ends `run the whole suite in CI (push the branch)`. A target without `slot` has no
  estimate and takes the run. With no `cpuSeconds` there is no bound, and one line says so.
- NOT COVERED: what the install and the tests can do inside the wrap line is the line's job, not
  dvitest's: for example, an install that appends to `~/.bashrc` or another dotfile is stopped only
  by a line that keeps the home folder read-only (but for the run's own folder). The wall check
  looks once, before the project runs.

#### The slot broker protocol

One request line per connection, one answer line; at most 256 bytes each, the request within 5 s
of the connect. A `state` answer with a field twice, a field not below, or over 256 bytes is read as
busy; a `claim` answer over 256 bytes is no answer. A Ctrl-C here ends a `state` read at once. A broker may limit how many connections are open.

| request | answer |
|---|---|
| `state` | `in_use=N waiters=N dvitest_in_use=N limit=N` (or the four numbers in that order), or `off` |
| `claim <id>` | `granted`, or `busy <word>` |

`<id>` matches `[a-z0-9-]{1,64}`; the claim comes from a process in the scope `dvt-<id>.scope`,
with the same id. The busy words are `full`, `ci-waiting`, `off`, `no-scope` (the claim is not from
the run's scope), `no-limits` (the scope's cpu or memory limit is unset or above the slot), `held`
(a lease for that id still holds a slot), `draining`, `starting` (the broker has just started and
has not yet read CI's demand) and `unknown`; each makes the target not ready, and only `full`,
`ci-waiting`, `held` and `starting` count as a full target at the send (the slot admission,
above). A granted lease lasts while the scope `dvt-<id>.scope` has a process: the broker frees the
slot when it is empty, never on a timer.

### Failures

- A target that does not answer within 30 s is parked for 10 minutes (`health: { answerMs,
  parkMs }`). The park list is a file in `DVITEST_CACHE_DIR`, else `$XDG_CACHE_HOME/dvitest`,
  else `~/.cache/dvitest`, shared by every project; a target is parked by its destination (its
  transport, `host` and `ssh` words), so another project's target of the same name on another
  machine, or one whose host changed, is not parked with it.
- A run moves to the next target, and then runs here, ONLY BEFORE IT STARTED on a target: not
  reachable, not ready (a missing tool or Node.js version from `requires`), the history or the
  install failed. Each move says why in one line. The run has started once the target's queue
  admitted it.
- Once it started there is no automatic retry, on any target: a retry hides flaky tests.
- A target that stops answering after the run started (it froze, the network went) ends the run
  RED: every ssh connection sends a keepalive every `answerMs / 3` (at least 1 s) and gives up
  after three missed, so the run ends within `4 × answerMs / 3` of the last answer (40 s with the
  default 30 s), and the target is parked. Every connection is a new one, with
  `ControlMaster=no` and `ControlPath=none`: a connection shared by your ssh config
  (`ControlMaster auto`, `ControlPersist`) keeps the keepalive of the call that made it, or none,
  and would wait for a frozen target forever. Its connect is bounded by `answerMs` too. These options
  come first on every ssh line, before your own `ssh` words and before any config file: OpenSSH
  takes the first value of an option, so your ssh config (`ControlMaster`, `ControlPath`,
  `ServerAliveInterval 0`) cannot undo them. `-S` and `-M` are the exception (they set their value
  each time), so they are not allowed in `ssh` (the supported shape, item 7). In the same way,
  `ForwardAgent=no` and `ClearAllForwardings=yes` come first: your agent and your ports are never
  forwarded to a target, whatever your ssh config says (a shared target could use your agent
  while a run is there).
- A run whose exit code or report does not come back (no report, a report that does not parse,
  a report of another vitest version, a lost connection) is RED and names the target. A target
  that exits non-zero with a report that has no failure is RED too.
- What comes back is read here as untrusted, never by a tar program: a result with an entry that
  could reach outside its folder (a `..` part, a leading `/`, a link, a device or FIFO), an entry
  over 256 MiB, or more than 4096 entries is refused whole, and the run is RED.
- The transport's own status counts, also when a whole report came back: a lost connection (ssh's
  255; the target is parked) or a timeout is RED, and so is any other non-zero status when the
  run's own exit code is 0. A transport that fails with an error moves the run before it started,
  and makes it RED (naming the target) after.
- On an ssh target the run folder is removed (`rm -rf`) when the run ends. At the next start, the
  ssh transport removes a run folder whose launcher is gone, and one with no readable pid file (the
  connection was lost after the sync) once it is an hour old. On an rtest target the folders are
  rtest's: dvitest does not remove them.
- Here, the staged copy and the temp folders are removed on every path: a result, a red result,
  an error, Ctrl-C.
- Every folder dvitest makes is private (mode 0700, whatever the umask), here and on the target:
  here the staged copy, the history repository and the other files in its cache folder, and its
  temp folders; on the target the runs folder (ssh), the run folder, its temp folder, the run's `.git` and result folder, and the
  history repository (made with `--shared=0600`, so the folders a push adds are private too). A
  copied file keeps its own mode inside them. One made by an older dvitest is closed again, or
  made again (the history repository on a target). The queue folder is not: it may be shared on
  purpose (one budget for every run on the machine), and holds no copy of your files.
- Ctrl-C closes the run's input on the target and ends the connection; this process does not wait
  for the target to report back, says what it did in one line, and exits with 130.

### Transports

- `rtest`: the `rtest` client (or `rtest: '/path/to/rtest'`) syncs the staged copy and runs the
  run behind the server's own queue. `host` is its `-H` destination; `ssh: ['ssh', '-p', '2222']`
  becomes its `RTEST_SSH`, with the keepalive options added and rtest's connection sharing off
  (`RTEST_NO_MUX=1`). rtest splits `RTEST_SSH` on spaces, so no word of `ssh` may hold one (the
  config check refuses it). The staged copy is at the same path from run to run (one per run at once),
  so the server keeps one mirror per such path. The history goes to `/work/caches/dvitest/git/`
  on the server.
- `ssh`: rsync sends the staged copy into `dir` (default `~/dv-runs`) and the run runs there. dvitest
  uses the default only when it made it (it holds dvitest's mark) or a listing shows it empty: one that
  holds other files, one it cannot list, or a link, is not ready, and dvitest changes nothing in it. Its janitor removes
  a run folder there whose run is gone
  in a process group of its own. A run folder goes at the end of its run, and through the janitor,
  by `rm -rf` alone (on its own file system where `rm` can): dvitest changes no mode and follows no
  link, so nothing outside the folder changes. What the run left that `rm` cannot remove (a folder of
  mode 000, a read-only folder) stays, one line names the run folder, and the janitor tries again on
  a later run. The target needs bash, git, rsync and tar, and Node.js: on the session's PATH,
  or, for a target with a `wrap`, in the system's folders.
  The run's TMPDIR there is `<dir>/<run id>/tmp`, where `dir` is its physical absolute path (a
  relative `dir` is under the home folder) and the run id is 20 characters: `len(dir) + 25`
  characters in all. A Unix socket path must fit in 103 characters, so a test that opens a socket
  under TMPDIR has `103 - (len(dir) + 25)` characters for its own part: keep `dir` short. With
  `dir` set to `/srv/dv` (7 characters), TMPDIR is 32 characters, and a test has 71 for its own
  part. Each run makes a fresh run folder: one already there under its id is not ready, so two runs
  never share one.
  On an `rtest` target the folder above the run's tree is rtest's own; only the `tmp` part is
  dvitest's.
- EVERY COMMAND dvitest gives ssh (the state probe, the history's set-up and push, the run's
  launcher; on a target with a `wrap`, rsync's far side too) has one shape:
  `/bin/sh -c '<script>' dvitest-sh`, one quoted word that a login shell reads as a POSIX shell
  does, fish and tcsh too. On a target with a `wrap` it goes to `/` and reads no `BASH_ENV` or
  `ENV`; on any other target it starts in the login folder with the session as before (a relative
  PATH entry still reads from there).
- WHERE THE PROGRAMS COME FROM: a target with no `wrap` (an ssh or an rtest target) runs bash, git,
  rsync and the rest from the login session's PATH, as before. A target with a `wrap` (every slot
  target has one) runs them only from the system's folders (`/usr/local/sbin`, `/usr/local/bin`,
  `/usr/sbin`, `/usr/bin`, `/sbin`, `/bin`); the session's PATH is used there only to find `node`.
  When git or rsync is not in those folders, the target is not ready, and the line names them. Its
  rsync's far side is a small launcher the set-up writes into the folder of the runs
  (`.dvitest-rsync`): one rsync splits `--rsync-path` into words, the other does not, and a plain
  path reads the same to both. So on such a target `dir` must be a plain path that the set-up, rsync
  and the launcher all read the same: an absolute path, or one relative to the home folder, of
  letters, digits and `_ . / , : + @ -` (not starting with `, : + @ -`), with no `..` part. One with
  `~`, `=`, a space or a quote is not ready before anything is set up, and the line names it.
- A CTRL-C closes the run's input, and ssh gets TERM (KILL 2 s later; once it has ended, half a
  second more for its last bytes). On the target the launcher then gives the run's process group
  TERM, and KILL 15 s later if anything of it is left (on a slot target the run's script stops its
  scope, which systemd ends within 10 s); then it removes the run folder. The run gets no handle on
  that input. No answer is waited for: once the run started there, the line says `dvitest: stopped
  here; the server ends the run on target "<name>" within 15 s` (on an rtest target, that its server
  was asked to end the run); before the launch (during the history push, or an ssh target's sync),
  that nothing had started there. The install counts as started. On an rtest target the launch is the
  hand-off to the rtest client, which does the sync itself: from then on the server was asked to end
  the run. The
  launcher ignores SIGPIPE, so a closed connection never cuts its clean-up short; the run gets the
  default.
- WHAT THE INSTALL AND THE TESTS GET: on a wrapped ssh target, the session's `HOME`, `USER`,
  `LOGNAME`, `LANG`, `LC_ALL` and `TMPDIR` (never its bus), the target's `env`, `T`, `O`, `P`,
  `TMPDIR` (the run's own temp folder), `G` (with history), the run's PATH and, for the tests,
  `DVITEST_ROLE`, `DVITEST_RUN` and `DVITEST_MODULES`; on a slot target also the script's own names,
  which hold only paths and ids (`R`, `C`, `RUN`, `SID`, `S`, `SP`, `DVT_*`). On an ssh target with
  no `wrap`, and on rtest, as before: the environment of the target's session, with the target's
  `env` on top.
- An object with `probe(target, { answerMs, signal })` and `run(request)` is a transport too (see
  `Transport` in the types).

Not yet: `dvitest targets --check`, a remote run from `dvitest run` without the plugin in the
config, `vitest related`, `--changed` and `--last-failed` on a target (the selection made here would
have to go with the run), a shallow or partial clone, and a run split across targets.

## Known differences from the default pool

- Tests, reporters and blob reports see the pool name `dvitest` (for example `file.pool`), not
  `forks` or `threads`.
- The default reporter's performance hints for `forks` and `threads` do not show.
- A worker error says `Worker dvitest emitted error`.
- The plugin adds a globalSetup of its own, first in the list. It only marks that globalSetup
  has started, so the queue can check that it admitted the run before any globalSetup.
- Without `--pool`, `dvitest run` resolves your config one extra time before the run starts,
  to find the pool of each project. So the config files, and the `config` and
  `configResolved` hooks of your plugins, run twice.

## Not supported

- `vmForks` and `vmThreads`: vitest's runtime changes its behaviour for these by the pool name,
  so `dvitest({ worker: 'vmForks' })` throws. Use `pool: 'vmForks'` without dvitest.
- A custom pool other than dvitest: `dvitest run` refuses a config or project that sets one.
- A project that a plugin adds during the run (`injectTestProjects`): without `--pool`,
  `dvitest run` does not know its pool, so that project's files fail with a message that
  names the project. Give `--pool`, or set `pool: dvitest()` in the config.

## Recursion marker

In a process with `DVITEST_CHILD=1`, `dvitest()` returns a pool named as the built-in worker
(`'forks'` or `'threads'`). vitest runs its own worker for that name, so a vitest process that
dvitest starts never loads dvitest's pool again. In `plugins: [...]` it changes no pool and adds
the queue in its nested form: the run takes no slot of its own and is journaled as inherited,
and a policy still runs for it.

## Releasing (maintainers)

1. Merge the release PR: the new `version` in `package.json` and a `## <version>` heading in
   `CHANGELOG.md`.
2. `npm run release`: a dry run. It fetches and releases `origin/main`, never your working tree
   or branch. It refuses when the registry already has the version, the changelog has no heading
   for it, the tag `v<version>` is on another commit, a check run on the commit is not green
   (read with `gh` when it is installed), or `npm whoami` fails. Then it builds in a fresh temp
   folder from `git archive` and checks the tarball: `dist/` plus README.md, LICENSE and
   package.json, with `dist/bin/dvitest.js`.
3. `npm run release -- --publish`: the same, then it asks for a yes, runs `npm publish` in that
   folder (npm asks for your one-time password there), pushes the tag `v<version>` and waits
   until the registry lists the version with its `dvitest` bin and the same shasum.

The temp folder is not deleted; its path is printed. To rehearse a release before the PR is
merged, `RELEASE_REF=<branch> npm run release` builds that branch instead; CI is not enforced
there, and `--publish` refuses any commit that is not `origin/main`. It also refuses a
prerelease version.

If a release stopped halfway (the registry has the version, but the tag `v<version>` is not on
origin), run `npm run release` again. It builds `origin/main` and, only when that packs to the
bytes the registry holds, prints the `git tag` and `git push` lines for it;
`npm run release -- --publish` pushes the tag after a yes.

## Licence

MIT
