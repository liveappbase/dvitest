# Changelog

## 0.2.14

### Remote

- A source file that the merge base already holds at the same path is no longer stopped by its name alone. The three wildcard name rules (`credentials*`, `*secret*`, `*token*`) stopped every change to files such as `token-census.ts` or `credentials.ts`, whatever the change held. Such a file now gets the full content scan instead, as a doc file does since 0.2.13. A source file is a regular file with one source extension at the end (`.ts`, `.tsx`, `.mts`, `.cts`, `.js`, `.jsx`, `.mjs`, `.cjs`, `.py`, `.go`, `.rs`, `.rb`, `.java`, `.kt`, `.swift`, `.c`, `.h`, `.cc`, `.cpp`, `.cs`, `.php`, any case), no data extension before it (so `config.json.ts` is not one), and a name that no other name rule meets in any case.
- "On the merge base" means that the merge base's entry at that path is a regular file, not a link and not a Git LFS pointer of any form: there the remote had only the link's text or the pointer. A file that is only tracked on this branch, or that the merge base has at another path, keeps every name rule. With no remote branch to compare with, every name rule applies.
- Every exact rule, and the wildcard rules on a data or config file (`.json`, `.yml`, `.toml`, `.env`, `.tf`, `.tfvars`, no extension, and the rest), are unchanged.

## 0.2.13

### Remote

- A doc file named like a secret is no longer stopped by its name alone. The three wildcard name rules (`credentials*`, `*secret*`, `*token*`) stopped every doc about secrets or tokens, whatever it held. A doc file now gets the full content scan instead, as any file with no name hit. A doc file is a regular file whose name has one extension, a doc one (`.md`, `.mdx`, `.rst`, `.adoc`, any case), that no other name rule meets in any case, and whose bytes are valid UTF-8 with no NUL byte. So `credentials.json.md`, `secrets.env.md`, `.env.md`, a UTF-16 or binary doc and a link named like a doc are still stopped by their names. Every exact rule and every other extension are unchanged.
- The risk this takes: a secret in a shape no pattern knows (in backticks, in a table cell) in a doc named like `token-rotation.md` now leaves, as it does from a doc with any other name.
- `secretMatchHashes(bytes)`, from the main export, gives the hashes of every string in a file that the send check reads as a credential, sorted and each once, for a check of your own (a lint of your test files, for example). It returns hashes only, never a value: the lowercase hex sha256 of the UTF-8 of each matched string as it was decoded. Compare it only with another `secretMatchHashes` result.

## 0.2.12

### Remote

- One history copy per repository, not one per worktree, here (dvitest's cache folder) and on a target's default folder. A target with a `gitDir` keeps it. The first run after the update makes the new copy and sends the whole history once. An `rtest` server makes one new mirror per checkout too, because the staged copy's folder has the new name.
- ACTION for a target with a `wrap` line and no `gitDir`: the default folder's name changed (`<repository>-<hash>-v3.git`), so a line that binds the old one is not ready (the reason names the new path). Set `gitDir` to a folder of your own and bind that, or bind the new path.
- A push to a target sends only what is new since the last run there (a clone that is behind that run may still send all of it). Until now nothing was left on the target for a push to build on, so most runs sent the whole history again.
- A history copy no run used for 14 days is removed, at most 5 at the start of a run: here, and in a target's default folder. This removes the copies per worktree that older versions left. A set `gitDir` is never cleaned.
- Two runs that make the same copy at the same moment both work. Until now one of them could fail and run here instead.
- The copy here is collected by git in the background when it holds many packs.
- A run sent to slot targets that were all busy at the send (the route read a slot free, another run took it before this one's attempt or claim) now goes back into the wait while the queue's bound allows, as a run that found every limited target full does, instead of running here. A slot out of capacity counts as full: waiters or no free slot at the attempt's state read, or a claim answered `busy full`, `busy ci-waiting`, `busy held` or `busy starting`. Waiting does not change the other answers, so they do not count, and the run runs here as before: `off`, the claim's other busy words (`draining`, `no-scope`, `no-limits`, `unknown`, and any word this dvitest does not know), a broker that does not answer, an answer that cannot be read and a transport that cannot ask. The last target's line says "no target is left to try", and a slot target the wait then takes says `has a free slot` (was `is no longer parked`, or for a limited target `has room under its limit`).

## 0.2.11

### Remote

- A machine target can have a limit on how many runs this machine has there at once: the target key `maxInFlight` in the machine file, an integer from 1 to 1000 (`{ "targets": [ { "name": "box-a", ..., "maxInFlight": 2 } ] }`). It is a machine-file key only: a project's config whose target has the key is refused, whatever its value. A bad value, `preferFiles` together with `maxInFlight`, or a limited target name too long for its ticket file breaks the machine file, as any other bad value does.
- Update first: an older dvitest refuses the whole machine file for a key it does not know, so its project loses every machine target (one line names the file and the key). Update every dvitest that reads the file before you write the key.
- An auto run takes a place under a short per-target lock: it counts the live in-flight tickets for the target and writes its own in the same step, before the probe, so two runs of this dvitest never take the last place. A target at its limit is skipped; when every target was skipped only because it was full, the run goes back into the wait while its bound allows, instead of running here. The route, the wait and `preferFiles` use the same count as a hint. The manual route is not limited, but its ticket counts. A target that cannot be counted (queue off, no lock module, a ticket that cannot be written) counts as full, with one line.
- A limited target's ticket has a name of its own on every route (`<run id>.<target>+<12 hex>.json`); an unlimited target keeps the old name.
- Each run row records `maxInFlight`, `inFlightAtSend`, `sentAt`, `leftAt`, `limitPick` and `limitNotes`, so a later read can check that the limit held. A report that cannot be read after the run started is a RED row (`error`), not a crash.
- `dvitest targets` shows each target's `maxInFlight` (`--json`: on each target, `null` when none); `dvitest status` shows the short locks held and in-flight files it cannot read. `REMOTE_FEATURES` names `maxInFlight`.
- The machine file is opened non-blocking, so a FIFO in its place never blocks the read.

## 0.2.10

### Remote

- A run's TMPDIR on a target is shorter, so a test that opens a Unix socket under it fits: on an `ssh` target it is `<dir>/<run id>/tmp`, `len(dir) + 25` characters, with `dir` as its physical absolute path (was `<dir>/<run id>/run-tmp`, 10 characters longer). The run id is `<epoch ms>-<6 hex>` (20 characters; was 26), and its leading number is still epoch milliseconds, so an older release's janitor on the same target ages a new run's folder and refs the same way. The temp folder's name is `tmp` (was `run-tmp`): a project whose folder is named `tmp` is not ready on a target, and runs here.
- An `ssh` target makes a fresh run folder for each run: one already there under the run's id is not ready, so two runs never share one folder.

## 0.2.9

### Queue

- A hold row's `dvitest` object records each test file of the runs and vitest's state for it at the run end: `files` maps the file's path from the vitest root to `passed`, `failed`, `skipped`, `pending` or `queued` (`mixed` when the runs of one slot, two projects of one run, or the runtime and the typecheck run of one file give it two states). `errorFiles` names the files of the run that an unhandled error names (at most 20, sorted), and `errorFilesMore` counts the errors that name none, plus the distinct names past the 20, written whatever the result (`dangerouslyIgnoreUnhandledErrors` only removes the errors' effect on the result: an otherwise passing run stays `passed` with the named error still recorded, and a run with a failed file is still `failed`); each is written only when it has something to say, so either can be alone. `files` is written only when it is complete (every file each run started with is in its end, the runtime and the typecheck run of a file each counted, by distinct modules, so a task id the two share leaves `files` absent, each can be named inside the project, at most 20 files); a run whose own admission was bypassed gives its files to no row, and runs that overlap (a run started while another is still starting or going, counted from the moment vitest starts it, which only the API or the UI does) give no file facts at all: no `files`, and their errors add nothing to `errorFiles` or `errorFilesMore` (a start that is then refused still makes the open run's facts unknown). A run under `experimental.preParse` or browser mode (in any project) has no `files`, its errors recorded as usual: vitest then registers the test files before any worker runs them, so a file that never ran still ends as `pending` or `queued`. None of the three keys is written when no run ended under the slot or a run was still going when the slot went back for the last time; the fast lane given back for a normal slot records the runs that ended under it. `release()` and the row writer of `admit()` take the same facts as `fileStates` (the row's `files`: `files` stays the count `admit()` takes), `errorFiles` and `errorFilesMore`, and check each name again: only a path inside the project is ever written. `recordHold()` checks a row's facts the same way. `recordHold()` and `recordAdmit()` never throw: a row they cannot read (a getter that throws) is not written.
- An `annotate` field `dvitest` that is an object (a JavaScript caller; the type allows only plain values) is dropped on every row, so it is never read as the row's facts. A plain value is kept where it was.

### Remote

- A remote run's row has the same `files`, `errorFiles` and `errorFilesMore`, from the merge's end, named from this machine's vitest root (on a `redirectFailed` row, this machine's run; none of the three keys on an `error` row, even when a caller of `recordAdmit()` gives them, or a merge that never reached its end).

## 0.2.8

### Queue

- Each hold row in `holds.jsonl` says how the run ended, in a `dvitest` object: `dvitest.result` is `passed`, `failed` or `interrupted`. The slot still goes back when vitest closes, but the row is written once vitest has closed (or at exit, if that comes first), so the result agrees with the final exit code: a failed coverage threshold, an unhandled error or a globalSetup teardown that throws is `failed`. `interrupted` is a run cancelled by `--bail`, a run still going when the slot went back, or an exit by a signal (Ctrl-C in `vitest run` exits 130 and calls no run end; the exit status records it). A slot shared by several runs of one start keeps the worst. The result is absent only when no run ended, none was going and the exit status was 0, or for a caller of `admit()` that gave none. `admit()`'s `release()` takes `{ result }`, and `releaseSlot()` gives the slot back at once and returns the row's writer. A reader's `dvitest` is typed as the facts or an `annotate` value: an object is the facts.
- A waiting run's file (and `status --json`'s waiting runs) says how many test files it has (`files`) and where it may run: `local` (this machine) and `targets` (the target names it waits for, at the start of the wait; at most 64 names of 255 bytes, else none). A run in the local queue has `local: true, targets: []`. `admit()` takes `files`. A waiting file always fits the reader's 4096 bytes: a long label is cut.

### Remote

- A remote run's row says how it ended: `dvitest.result` is `passed`, `failed`, `interrupted`, or `error` for a run that is RED with no usable report (`remoteFailed` says why). A final exit code here that is not 0 makes a passed merge `failed` (a coverage merge that throws: 1), and 130 (Ctrl-C) makes it `interrupted`. On a `redirectFailed` row it is this machine's run. The row is written once vitest has closed. `dvitest.targetRunS` is the run's own time on the target: from its `started` line to its new `ended` line, as this machine received them (a monotonic clock).
- A target prints `dvitest: ended <run>` after its run gave its slot back.
- An in-flight file (and `targets --json`'s `inFlight`) names the run's tree (a folder name, never a path).
- Each attempt records in `health.json`, next to the park file, whether its target could take the run: ok once the run started there; a failure when it did not answer or could not start the run (not ready, a slot broker that did not answer, or answered what cannot be read (its own reason, "not usable"), at the route, in the wait or before the attempt; the transport failed or timed out; the connection was lost; killed for memory or held past the lease bound before the run started), with since when and a fixed reason (no host or address). One function decides it for every outcome. Nothing is recorded for a busy slot broker, a read or run that dvitest stopped, or the project's own failure (the run's own result, or an exit before the run started that is not the transport's). `targetStates()` and `targets --json` give it as `health` (`"unknown"` when nothing can be read, never ok), and `dvitest targets` says `not answering since <time>` or `not usable since <time>`. A status read checks nothing.
- `targetStates()` in `@liveapp/dvitest/targets`, and `park` in `targets --json` (and `, parked` in `dvitest targets`): which targets are parked and until when, or `"unknown"` when the park file cannot be read.

### Changed

- `dvitest` is a journal field on a row that carries run facts: on such a row an `annotate` field named `dvitest` is dropped. On other rows it is kept, and no other `annotate` name changes.

## 0.2.7

### Remote

- A target's `slot: { socket, cpus, memoryMiB }` (in the project config or the machine file): the target is a CI runner host that shares one slot pool with CI through a slot broker on a Unix socket there (the protocol is in the README). Before a run goes there, dvitest reads the broker's `state` over the transport; waiters, no free slot, `off` or no answer make the target busy for this run, as a parked one is. On the target the install and the tests run in a slot-sized `systemd-run --user --scope` (its limits set before the claim), which claims the slot (`busy <word>` is not ready, and the run moves); maxWorkers is the slot's cpus unless the run asks fewer. The scope is stopped when the run ends, on every path, so a leaked child cannot hold the slot. A target without `slot` is used as before.
- `leaseMaxMin` (default 90, at most 1440): a slot run held longer is stopped by systemd (the scope's `RuntimeMaxSec`, so the bound holds when the script on the target dies) and is "not run: held a slot past N min", admitted once more, in the install too. A test failure reported before the stop is RED. A scope killed for its memory is RED, in the install too: "the run was killed for memory (the scope's result is oom-kill; its limit was N MiB)". Every attempt on a slot target (a fallback, a retry) reads the state first.
- `neverLocal` may return `{ reason, cpuSeconds }`: a slot target whose estimate (cpuSeconds / cpus + its setup) is over `neverLocalMaxMin` (default 60) does not take the run; with none left the start fails and says to run the whole suite in CI. With no `cpuSeconds` there is no bound, and one line says so.
- A target's `wrap` (a list of words, none empty; project config or machine file): the target owner's sandbox line, such as a bwrap command line, put in front of the install and of the tests, never in front of dvitest's own helpers. dvitest makes no sandbox itself. A slot target needs one: without it the config refuses the target. Before anything of the project runs, a check runs through the line and must answer with a random proof: dvitest's state folder must not be there and, on a slot target, the broker's socket must not be there, the user's runtime folder must show nothing and the run's own cgroup folder must not be writable, directly or through `/proc/<pid>/root`; otherwise the target is not ready, no claim is sent, and one line names what was reached. A busy answer, no answer or a failed check stops the run's scope at once.
- With a `wrap`, the script on the target does only this outside the sandbox: it finds its programs (all in the system's folders, but `node` from the PATH, by its real path, never in the run's folders), makes a private state folder and reads and writes only there, writes the git cache's refs (git hooks and fsmonitor off), and, on a slot target, makes, reads and stops the scope. Everything else runs inside the line: the run's folders and its fresh `.git` (a `.git` already in the tree is not ready), the tree check, the `requires` check, the install, the tests and the result's tar. The check through the line also proves the git cache is not writable there; the README names what the line must bind (the run's folder, `{run}` in a word, writable; the git cache read-only). The scope's script is a file, not text on systemd-run's line. The scope is stopped until its cgroup is empty, also after a TERM to the script alone; a memory kill is read from the scope's `memory.events`.
- The check through the line also reads the line's mount table: every mount of the git cache (at it, under it, or a view of the same folder elsewhere) must be read-only, and a table it cannot read is not ready. The check is bounded (`timeout -k 5 60`), and on a slot target nothing but it and the read of the scope's cgroup runs between the scope's start and the claim; a script stopped meanwhile leaves no claim. The push into the target's git cache and the cache's set-up run git with hooks and fsmonitor off and no system or global config (`--receive-pack`), so no hook planted in the cache runs. Each program the script runs outside the line runs by the path it was found at (a version manager's shim, a multi-call `sh`), and is refused when its real path is in the run's folders. The scope gets `TimeoutStopSec=10s`, and every `systemctl` call is bounded. A scope that cannot be shown empty parks the target here (the run keeps its verdict). A result tar with no end-of-archive is refused, and a refused tar supplies no mark; a lost connection or a timed-out transport is never admitted again. A target the `policy` refuses gets no state read. The state client prints no line over 256 bytes.
- A slot broker's `state` answer with a field twice, an unknown field (`constructor` too) or over 256 bytes is busy; a `claim` answer over 256 bytes is no answer; the asks of a wait stay within its bound and end at a close, and an attempt's own ask ends at a Ctrl-C. The target says `dvitest: failed <run>` for a failed file or suite too (an import error, a beforeAll that throws).
- The slot id is the run id lower-cased, other characters as dashes, cut to 56, then the script's pid: it matches `[a-z0-9-]{1,64}`, the same in the unit and the claim. The busy word `starting` is in the protocol.
- A target's result with an entry that could reach outside its folder (a `..` part, a leading `/`, a link, a device or FIFO), an entry over 256 MiB, or more than 4096 entries is refused whole (RED). Before, such entries were skipped.
- Every program the script on the target runs outside the line runs in `/` (a version manager's shim reads `.tool-versions` or `package.json` in its working folder); the `requires` check, the install and the tests start, inside the line, in the folder the run started in. The wall check's proof is made with the system's `head` and `od`, not with node. A PATH folder in the folder of the runs, the git cache or the state folder makes the target not ready. The check through the line also proves the folder `node` is in (as found and as its real path) is not writable, and, from the mount table read outside, that no writable mount in the line shows the git cache's disk and folder, or a mount under the cache (such as `objects` on another disk). The state probe runs node the same way (in `/`, by the path found, never from the folder of the runs or the git cache).
- The route and the wait take the targets in order and stop at the first that takes the run, so a later target is asked nothing (slot targets next to each other are asked together). A target the `policy` refuses is left out: it is neither free nor busy, nothing is asked over its transport and the wait never waits for it; with every target refused, the run is refused. The policy is asked once per target per run, and one that has not answered does not hold the wait past its bound or a Ctrl-C.
- A result whose run tar is refused gives no mark (memory, overtime, an unstopped scope). The scope counts as stopped only once its cgroup is seen empty (a `cgroup.events` it cannot read is not empty), a TERM in the stop loop does not cut it short, and a run that fails after its scope was made still reports a scope that could not be stopped.
- The README states the wrap line as a whitelist: bind only `/usr`, `/etc`, the cgroup tree and the git cache read-only, a tmpfs `/tmp`, node's install folder read-only, `{run}` writable, and what the container setup needs; nothing of the home folder, `/run/user`, the folder of the runs or another run's folder. The wall check now also proves that the folder of the runs shows nothing but the run's own folder.
- On an ssh target with a wrap, the launcher starts the run script in `/` with a fixed few variables, bash and its helpers from the system's folders, and no `BASH_ENV` or `ENV`; the script is read from a private launch folder outside the folder of the runs, which the wall check proves hidden. A PATH folder whose real path is in the folder of the runs, the git cache or the state folder is refused by the script and by the state probe.
- A preferred target the policy refuses no longer sends the run to a busy target: it waits for it. A target refused in the wait leaves it, and with none left the run is refused at once. A `--changed` run (it runs here anyway) asks no policy and no target's state.
- A result tar (or the run's tar inside it) that ends with only one zero block is refused. The script's clean-up on exit survives a closed stderr.
- Every command dvitest gives ssh has one shape, `/bin/sh -c '<script>' dvitest-sh`, that works under fish and tcsh login shells too: it goes to `/` and reads no `BASH_ENV` or `ENV`. A target with no `wrap` (ssh or rtest) still runs bash, git and rsync from the session's PATH, as in 0.2.6. Only a target with a `wrap` runs them from the system's folders; when git or rsync is not there, it is not ready, and the line names them. Its rsync's far side is a launcher the set-up writes into the folder of the runs (`.dvitest-rsync`).
- A run folder goes at the end of its run, and through the janitor, by `rm -rf` alone (on one file system where `rm` can): no mode is changed and no link followed. What the run left that `rm` cannot remove (a folder of mode 000, a read-only folder) stays, one line names the run folder, and the janitor tries `rm` again later. The janitor skips a folder whose launcher lives; with a pid file that is empty or cannot be read, it waits until the run id is an hour old. The pid file is written whole (a temp file, then a rename); the janitor removes a temp one whose launcher is dead, and a pid file with no folder that holds no pid.
- On a wrapped target the user bus (`DBUS_SESSION_BUS_ADDRESS`, `XDG_RUNTIME_DIR`) reaches only `systemd-run` and `systemctl`, never the install or the tests. The script ignores SIGPIPE all its life (a closed connection no longer ends it half-way); the install and the tests get the default. The README lists what the install and the tests get on each transport, and says the host's bus must use path sockets.
- When the preferred target is refused, each other target's policy is asked before its state. A policy that hangs in the wait is cut at one re-check, so a local slot that frees is taken. A long stderr line without a newline no longer grows the client's memory.
- A Ctrl-C closes the run's input and gives ssh TERM at once (KILL 2 s later; half a second for its last bytes once it has ended, also when something it started still holds its output). No answer is waited for, and one line says what was done: `dvitest: stopped here; the server ends the run on target "<name>" within 15 s` (an rtest target: its server was asked to end the run). Before the launch (the history push, an ssh target's sync), the line says that nothing had started; from the launch on (the install too), it gives the bound. On an rtest target the launch is the hand-off to the rtest client, which syncs itself, so from then on the line says the server was asked to end the run. The ssh launcher gives the run's process group TERM, and KILL 15 s later if anything is left; the run gets no handle on the session's input. The launcher ignores SIGPIPE, so its clean-up always ends; the run gets the default.
- On a target with a `wrap`, `dir` must be an absolute path, or one relative to the home folder, of letters, digits and `_ . / , : + @ -` with no `..` part; any other (`~/runs`, `pool=runner`, a space) is not ready before the set-up, named.
- In the wait, a local slot that frees while the targets are read (a slot broker is asked, or time passes) wins over a target. A target without `wrap` starts its ssh commands in the login folder with the session as in 0.2.6 (a relative PATH entry reads from there).
- In the wait, each round walks the targets in order to the first that takes the run, reads each one's policy once, and asks a slot target's state only when that read said yes: a policy that answers late, with a refusal, gets no state read, no probe and no run. A round's reads are cut at one re-check interval, the local slot is looked at again when they end, and the next round comes one interval later.
- `REMOTE_FEATURES` names `slot`, `wrap`, `leaseMaxMin` and `neverLocalMaxMin`.

## 0.2.6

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
