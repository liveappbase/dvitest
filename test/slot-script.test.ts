// Pins THE SLOT ON THE TARGET: the run script of a target with a `slot`, run with bash on this machine
// against a stub slot broker (a Unix socket server in this process) and fake systemd-run and
// systemctl first on the PATH (support/fake-systemd.ts: a scope is a process group there), so the
// cells run without systemd. THE LEASE IS THE POPULATED SCOPE: the broker frees the slot when the
// run's scope is empty. After the state folder and BEFORE anything of the project:
// - the rest of the run goes in a scope, `systemd-run --user --scope --unit dvt-<id>` with
//   CPUQuota=<cpus*100>% and MemoryMax=<memoryMiB>M set at its creation, BEFORE the claim; the claim
//   helper (node, a process of the scope) sends `claim <id>`, reads the answer and closes; `granted`
//   -> the install and the tests run in the scope; `busy <word>` (each of the broker's words) -> exit
//   125, not ready, the word printed, nothing installed or run; an answer over 256 bytes (even one
//   that trims to `granted`) -> 125, no answer.
// - THE SCOPE ENDS WITH THE RUN: on every path the script stops it (`systemctl --user stop
//   dvt-<id>.scope`) until its cgroup says `populated 0` (or is gone): a leaked `sleep 1000 &` -> the scope is empty within 10 s of the end (the slot
//   frees); CONTROL: the stop seam off -> the scope stays populated (the slot stays held); CONTROL: no
//   leaked child -> stopped and empty as well. The script killed (TERM to its group) -> the scope is
//   stopped and empty; a TERM to the script alone -> stopped and empty within 5 s; every systemctl
//   call failing (no bus) -> one line, never clean; a stop that leaves the unit deactivating 1.5 s
//   -> the script waits until it is empty, no line.
// - THE LEASE BOUND (leaseMaxMin, here in ms) is the scope's own RuntimeMaxSec, set at its creation:
//   the fake systemd ends the scope at the bound (Result=timeout) -> `slot-over-time`; the script
//   group SIGKILLed while a test hangs -> the scope is empty after the bound (CONTROL: RuntimeMaxSec
//   ignored -> it stays); a scope made late -> the bound counts from the scope. CONTROL: a run under
//   the bound -> its real exit code, no mark. A stop that fails once is retried and the scope is gone;
//   CONTROL: the stop seam off -> at most ten tries, then one line.
// - an OOM kill in the scope (systemctl says Result=oom-kill, or `oom_kill 1` in its memory.events
//   while the result says success) -> `slot-oom` with the slot's MiB; an OOM
//   or the bound in the INSTALL -> the mark goes back (not 125); CONTROL: an install that fails on its
//   own -> 125, no mark.
// - maxWorkers = the slot's cpus unless the run asks fewer; no systemd-run -> not ready; no `slot`
//   key -> the script is byte for byte the one without it.
// - WRAP (a target key: the target owner's sandbox line, such as bwrap): the install and the tests
//   go through it (with a slot, and without), with the run's env as `env` words; the claim helper
//   never does. CONTROL: no wrap -> the commands are as before.
// - FAILS CLOSED: a slot with no wrap line -> 125, no claim. Before anything of the project the wall
//   check runs THROUGH the wrap line with a random proof: the broker socket and the script's state
//   folder must not be there, the user runtime folder must show nothing (`systemd/private` with no
//   `bus` -> 125; CONTROL: an empty one -> claim) and the run's own cgroup folder must not be
//   writable, directly or through /proc/<pid>/root of a process it sees; a wrap that passes
//   everything through, one that hides the socket but shares the pid namespace (SIMULATED: a stub
//   proc tree, pid 4242 whose root shows the paths; macOS has no /proc), a proc it cannot list, or one
//   that ignores its words and exits 0 (no proof) -> 125, no claim; CONTROL: a wrap that hides them
//   -> claim. The run's cgroup path is read in the scope, outside the wrap: a cgroup namespace inside
//   (it says `/`) over a writable real scope folder -> 125. With history the git cache must not be
//   writable either -> 125.
// - THE RULE (only these outside the wrap: the programs, the state folder, the cache's refs, the
//   scope): the scope runs a FILE (systemd expands `$` in its command line; the fake does too): the
//   bytes run keep every `$`. The run's folders, its fresh .git, the tree check, the preflight, the
//   install, the tests and the result tar run in the wrap (the log: wall, prep, install, tests, tar).
//   A hook planted in the git cache never runs, the run's refs and a day-old ref go (CONTROL); a ref of
//   a run named by the id maker for now stays, one for two days ago goes (with no wrap line too); a
//   .git already in the tree with a core.fsmonitor -> 125, the monitor never runs; the generated
//   script's every git call has hooks and fsmonitor off; the README binds the cache read-only and
//   {run} writable. The result folder swapped for a link to a host folder -> nothing of it comes back
//   (CONTROL: the report comes back). A PATH entry that links into the tree, with node and readlink
//   in it -> 125, neither runs; git, tar and the rest planted first on the PATH -> never run outside
//   (CONTROL: by bare name they run). `{run}` in a wrap word -> the run folder, one word with a space
//   and a quote in it.
// - THE SCRIPT'S OWN FILES are outside the tree: rc -> /dev/urandom, top -> a canary, FIFOs at the old
//   mark names, a fake slot-oom or notready -> a canary, planted in the run folder (slot and wrap-only
//   targets) -> the script ends, the canary is unchanged, the real rc, no fake mark.
// - OUTSIDE THE SANDBOX, NOTHING THE RUN CAN WRITE STEERS A PROGRAM: node, systemctl, systemd-run and
//   bash planted in pathPrepend folders are never run by the script (CONTROL: called by bare name
//   they leave their marks); env DVT_NODE=<plant>, NODE_OPTIONS=--require <plant> and BASH_ENV=<plant>
//   reach no outside program (CONTROL: the wrapped commands get them); a PATH with an empty entry and
//   git, tar and sh in the start folder -> 125, no plant runs (CONTROL: by bare name they run); a
//   PATH folder in the tree -> 125, no claim. The generated script: no bare program name outside the
//   wrap; the wall check runs sh by its path.
// - THE ORDER: a wall-negative wrap with requires.node and a node in a pathPrepend folder -> 125, the
//   node never ran, no claim; CONTROL: a hiding wrap -> the node runs inside, after the claim.
// - THE SLOT'S ID is [a-z0-9-]{1,64} and the same string in the unit and the claim: a run id that
//   would not match is lower-cased, cleaned and bounded; CONTROL: a normal id passes as it is.
// - ROUND 3: every mount at or under the git cache must be read-only (the wrap's own mount table, a
//   stub here): a writable mount at its refs, a second writable view of the cache, or no mount table
//   -> 125, no claim (CONTROL: the whole cache read-only -> claim). A program is checked by its real
//   path and RUN by the path it was found at: node and sh links to a shim that needs its own name ->
//   the run works (CONTROL: a link whose real file is in the tree -> 125, the plant never runs). A
//   scope that cannot be shown empty (a leaked child, no bus) -> `slot-unstopped` in the result, rc
//   kept. The scope is made with TimeoutStopSec=10s: a TERM-ignoring child at the lease bound -> empty
//   within the bound + 10 s + a margin (CONTROL: no TimeoutStopSec -> still populated then). A TERM
//   to the script while the scope is late, its script already open -> no claim ever (CONTROL: no TERM
//   -> claim). A wrapped command on a wrap-only target gets no fd 3 (a tar written there changes
//   nothing). A not-ready before the state folder is used leaves no state folder. The run's own tar
//   is bounded by the result reader's entry bound. The README names the code's cache paths.
// - THE BROKER'S 120 s: the wall check runs under `timeout -k 5 <bound>` -> a check that never
//   answers gives 125 within the bound, no claim, one line; THE ORDER: between the scope's script
//   starting and the claim, only the wall check runs in the wrap and no systemd call is made.
// - ROUND 4: every program outside the wrap runs in `/`: a node shim on the PATH that notes its
//   working folder runs once outside (the claim), never in the run's folders, and a planted
//   .tool-versions never reaches it; no node makes the proof (CONTROL: the install starts in the
//   folder the run started in). A PATH folder in another run's folder -> 125, no claim. From the
//   mount table OUTSIDE: the cache's `objects` on a second device, writable elsewhere in the wrap ->
//   125 (CONTROL: read-only there too -> claim); an unreadable outside table -> 125. Node's found
//   folder, or its real folder, writable in the wrap -> 125, naming it. The scope counts as stopped
//   only once SEEN empty: a cgroup folder it cannot read -> the line and the mark (CONTROL: one that
//   is gone -> neither); a TERM in the stop loop, and a second one in the clean-up on exit, do not cut
//   it short (CONTROL: a scope that stops late is empty when the script ends); a TERM inside a stop
//   call whose output goes nowhere (under a bash 4 or newer) still gets the line, and a wrapped run
//   has no fd 9 (the script's copy of its stderr for that); systemd-run failing
//   after the scope was made, a stray holding it, no bus -> 125 with the mark (CONTROL: a working
//   stop -> no mark). The scope is stopped BEFORE the run's refs are removed. The fake timeout exits
//   137 after its KILL (CONTROL: 124 after a TERM that ends it).
// - ROUND 5: a wrap that shows the folder of the runs (another run's folder, a script beside it) ->
//   125 naming it (CONTROL: only the run's own folder there -> claim). A PATH folder spelled outside
//   whose real path is in another run's folder -> 125 (CONTROL: a link to a trusted folder -> claim).
//   A closed stderr, a scope that will not stop and a TERM: the run's refs still go, and the state
//   folder. DVT_LAUNCH set -> the wall line proves it hidden (CONTROL: unset -> no such item).
//   THROUGH THE REAL ssh TRANSPORT (the fake ssh, a wrapped target): a session rc that puts `.` on the
//   PATH, a `bash` planted in the tree and BASH_ENV into the tree -> neither runs; CONTROL: the run
//   works, its tests in the tree. The script is read from a launch folder outside the folder of the
//   runs, named in the wall line, gone at the end; an install that rewrites the old script path (beside
//   the run folder) with a line far past bash's place -> it never runs; each launcher cell also checks
//   the run reached its step and passed.
// - ROUND 6: under a login shell that is not POSIX (test/support/strict-shell.sh) the setup, rsync, the
//   launcher and the run work, wrapped and plain; a session that plants a BASH_ENV and a PATH folder of its own
//   -> none of it runs. The wrapped command has no bus address and no runtime folder; CONTROL: systemd-run and
//   systemctl got the bus. stderr closed before a not-ready -> 125, refs and state folder gone; CONTROL: the
//   wrapped command dies of SIGPIPE (141) as by default.
// - ROUND 7: a hard link in a run folder (wrapped, plain, the janitor's) to a file outside of mode 0444 -> the
//   file keeps 0444, the folder goes. A launcher whose stderr is a closed pipe and whose run folder stays -> its
//   pid file, script and launch folder still go; CONTROL: its run gets the default SIGPIPE (141).
// - ROUND 9, S1 (the clean-up is `rm -rf` alone): a run (wrapped, plain) that leaves a folder of mode 000 holding
//   a file and a link to a file outside -> the run folder stays and is named, the file outside keeps its mode and
//   content; CONTROL: a link to a file outside alone -> the folder goes, the file unchanged. The janitor: a live
//   launcher's folder stays, a dead one's goes; an empty pid file beside a fresh folder stays, beside one over an
//   hour old goes; one rm cannot remove stays, named; a pid file with no folder whose content is not a pid goes;
//   a temp pid file (`.pid.<pid>`) goes once that pid is dead, and stays while it lives; the pid file is written whole (a temp file, then mv). S2: after a Ctrl-C, an ssh that ignores TERM -> the client
//   returns at the KILL (2 s) and half a second; an ssh that exits by itself while a child holds its output ->
//   within 2.5 s; the launcher (wrapped, plain) KILLs a TERM-ignoring process of the run within its bound, also
//   on a slow host whose stop loop outlasts the client's KILL of ssh (the fake ssh, as a real one, never passes
//   the client's signals to the far side). S3:
//   the run (wrapped, plain) has no fd 4.
// - ROUND 10: a Ctrl-C while the install runs -> the transport reached the launch step (`launched`); CONTROL: a
//   Ctrl-C while rsync sends the tree -> not.
import { execFileSync, spawn, spawnSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import { afterAll, afterEach, describe, expect, it } from 'vitest'
import { MAX_ENTRY_BYTES, resultFiles } from '../src/remote/result.js'
import { sshSeams, sshTransport } from '../src/remote/transports.js'
import type { TransportRun } from '../src/remote/types.js'
import { SYSTEM_PATH, TREE_CHECK, WALL_CHECK, targetScript, type ScriptParts } from '../src/remote/script.js'
import { hostSystem } from './support/host-tools.js'
import { SLOT_CLAIM, slotWorkers } from '../src/remote/slot.js'
import { stubBroker, type StubBroker } from './support/broker.js'
import { fakeSystemd, type FakeSystemd } from './support/fake-systemd.js'
import { fakeSsh, strictShell, withFakeEnv } from './support/fake-tools.js'
import { cleanupFixtures, tempDir } from './support/fixture.js'
import { sleep, waitFor } from './support/queue.js'

afterAll(cleanupFixtures)

const brokers: StubBroker[] = []
const leaks: number[] = []
const groups: number[] = []
const fakes: FakeSystemd[] = []
afterEach(async () => {
  for (const f of fakes.splice(0)) f.killAll()
  for (const b of brokers.splice(0)) await b.stop()
  for (const g of groups.splice(0)) {
    try {
      process.kill(-g, 'SIGKILL')
    } catch {
      /* gone */
    }
  }
  for (const pid of leaks.splice(0)) {
    try {
      process.kill(pid, 'SIGKILL')
    } catch {
      /* gone */
    }
  }
})

/** The fake test command: it notes its words, may leak `sleep 1000 &`, waits for `go` (unless
 *  NOWAIT; 20 s at most, so a red cell never leaves it looping), notes `done`, and ends with RC. */
const COMMAND = `echo "$0 $*" > "$O/argv"; if [ -n "\${PIPEOUT:-}" ]; then bash -c 'yes | head -n 1 >/dev/null; echo "\${PIPESTATUS[0]}"' > "$PIPEOUT"; fi; if [ -n "\${BUSOUT:-}" ]; then printf '%s|%s' "\${DBUS_SESSION_BUS_ADDRESS-none}" "\${XDG_RUNTIME_DIR-none}" > "$BUSOUT"; fi; printf '%s' "\${NODE_OPTIONS:-}" > "$O/nodeopts"; if [ -n "\${SLEEP:-}" ]; then sleep "$SLEEP"; fi; if [ -n "\${LEAK:-}" ]; then sleep 1000 & echo $! > "$O/leak.pid"; fi; if [ -n "\${HARDLEAK:-}" ]; then ( trap '' TERM; while :; do sleep 0.2; done ) & echo $! > "$O/leak.pid"; fi; if [ -z "\${NOWAIT:-}" ]; then n=0; while [ ! -f "$O/go" ] && [ "$n" -lt 400 ]; do sleep 0.05; n=$((n+1)); done; fi; : > "$O/done"; [ -d "$O/blob" ] && printf report > "$O/blob/$DVITEST_RUN.json"; if [ -n "\${SWAP:-}" ]; then mv "$O" "$O.real" && ln -s "$SWAP" "$O"; fi; exit "\${RC:-0}"`

interface Cell {
  O: string
  b: StubBroker
  sd: FakeSystemd
  /** Start the script; `done` resolves with its status, its result tar's files and its stderr. */
  start: () => { pid: number; done: Promise<{ code: number; files: Map<string, Buffer>; stderr: string }>; closeErr: () => void }
  go: () => void
  /** The scope's unit, from the claim the stub got. */
  unit: () => string
}

/** A stub wrapper (a sandbox's place): it notes the words it wraps, one line per call, then runs
 *  them with DVT_STUB_INSIDE=1 (what runs "inside" can say so). A word `--dvt-word=<w>` is not
 *  passed on: `<w>` goes to `words`, one line each (how the wrap program got it). For the wall check
 *  (`<sh> -c WALL_CHECK dvitest-wall <nonce> <proc> <kind>:<what>:<path>...`) it plays a sandbox and
 *  runs the REAL check with its own view: `hide` moves every path out of sight (an `e:` path to a
 *  place that is not there, a `d:` folder to an empty one, a `w:` path to a read-only empty folder),
 *  has a pid namespace of its own (a proc tree with only itself, pid 1, whose root is empty);
 *  `sharepid` is that but sees an outside process (pid 4242) whose root shows each `e:` path;
 *  `cgwritable` and `cgns` are `hide` with the run's cgroup folder as it is (writable; `cgns` also
 *  has a cgroup namespace: its /proc/self/cgroup says `/`, over a read-only cgroupfs root);
 *  `cachewritable` is `hide` with the git cache as it is; `exposeprivate` is `hide` with the runtime
 *  folder showing `systemd/private` (and no `bus`); `nolist` is `hide` with a proc tree it cannot
 *  list; `ignore` answers the check with nothing (exit 0); `hang` never answers it; `pass` runs
 *  everything as it is. Its
 *  mount table (`<proc>/self/mountinfo`) has a tmpfs root, the run's folder writable (the same
 *  device as the cache, another folder) and, for each `m:` path, that path mounted read-only;
 *  `cachenested` adds a writable mount at its `refs`, `cachesecond` a writable view of the same
 *  folder elsewhere, `cacheobjects` its `objects` read-only from a second device (8:2, root
 *  /objs) that is writable at /elsewhere (`cacheobjectsro`: read-only there too), `nodewritable` is
 *  `hide` with node's folders as they are (with `keepPath`, only that one), `runsvisible` is `hide` with
 *  the folder of the runs as it is (an `o:` item: elsewhere the wrap shows only the run's own folder
 *  there), and `nomountinfo` has no mount table. A `v:` item (a view
 *  of the cache, from outside) is passed on as it is. (An
 *  older script's cgroupfs word, after <proc>, is read too: the same stub runs it.) */
type WrapKind = 'hide' | 'runsvisible' | 'pass' | 'sharepid' | 'cgwritable' | 'cgns' | 'cachewritable' | 'cachenested' | 'cachesecond' | 'cacheobjects' | 'cacheobjectsro' | 'nodewritable' | 'nomountinfo' | 'exposeprivate' | 'nolist' | 'ignore' | 'hang'
function stubWrapper(kind: WrapKind = 'hide', keepPath?: string): { words: string[]; log: string; wordsFile: string } {
  const dir = tempDir()
  const bin = join(dir, 'wrap')
  const log = join(dir, 'wrapped')
  const wordsFile = join(dir, 'words')
  const H = '/nonexistent-dvt-hidden'
  let wall = ''
  if (kind === 'ignore') wall = 'if [ "$2" = -c ] && [ "$4" = dvitest-wall ]; then exit 0; fi\n'
  else if (kind === 'hang') wall = 'if [ "$2" = -c ] && [ "$4" = dvitest-wall ]; then exec sleep 1000; fi\n'
  else if (kind !== 'pass') {
    const proc = join(dir, 'proc')
    mkdirSync(join(proc, 'self'), { recursive: true })
    writeFileSync(join(proc, 'self', 'cgroup'), kind === 'cgns' ? '0::/\n' : '0::/user.slice/dvt-stub.scope\n')
    mkdirSync(join(dir, 'empty-root'))
    mkdirSync(join(proc, '1'))
    symlinkSync(join(dir, 'empty-root'), join(proc, '1', 'root'))
    const out = join(dir, 'outside-root')
    mkdirSync(out)
    if (kind === 'sharepid') {
      mkdirSync(join(proc, '4242'))
      symlinkSync(out, join(proc, '4242', 'root'))
    }
    const rt = join(dir, 'runtime')
    mkdirSync(rt)
    if (kind === 'exposeprivate') {
      mkdirSync(join(rt, 'systemd'))
      writeFileSync(join(rt, 'systemd', 'private'), '')
    }
    const ro = join(dir, 'read-only')
    mkdirSync(ro)
    chmodSync(ro, 0o555)
    // an older script's cgroupfs word: its own view of the run's cgroup folder
    const cgfs = join(dir, 'cgroupfs')
    mkdirSync(join(cgfs, 'user.slice', 'dvt-stub.scope'), { recursive: true })
    if (kind !== 'cgwritable') chmodSync(join(cgfs, 'user.slice', 'dvt-stub.scope'), 0o555)
    let procArg = proc
    if (kind === 'nolist') {
      procArg = join(dir, 'proc-unlistable')
      mkdirSync(procArg)
      chmodSync(procArg, 0o000)
    }
    // the folder of the runs as the wrap shows it: only the run's own folder (`runsvisible`: as it is)
    const runsView = join(dir, 'runs-view')
    mkdirSync(runsView)
    const keep = kind === 'cgwritable' || kind === 'cgns' ? 'cgroup' : kind === 'cachewritable' ? 'cache' : kind === 'nodewritable' ? 'node' : '-'
    wall = [
      'if [ "$2" = -c ] && [ "$4" = dvitest-wall ]; then',
      '  sh=$1 body=$3 nonce=$5; shift 6',
      '  old=()',
      `  if [ $# -gt 0 ] && [ "\${1#*:}" = "$1" ]; then if [ "$1" = - ]; then old=(-); else old=('${cgfs}'); fi; shift; fi`,
      '  new=()',
      `  mi='${proc}/self/mountinfo'`,
      kind === 'nomountinfo' ? '  rm -f "$mi"' : `  printf '%s\\n' '1 0 0:50 / / rw,nosuid - tmpfs tmpfs rw' '2 1 8:1 /home/example/dv-runs/r1 /home/example/dv-runs/r1 rw,relatime - ext4 /dev/sda1 rw' > "$mi"`,
      '  for a in "$@"; do',
      '    k=${a%%:*}; r=${a#*:}; w=${r%%:*}; p=${r#*:}',
      `    case $k in e) new+=("e:$w:${H}$p"); mkdir -p "${out}${H}\${p%/*}" && : > "${out}${H}$p" ;; d) new+=("d:$w:${rt}") ;; w) if [ "$w" = ${keep} ]${keepPath === undefined ? '' : ` && [ "$p" = '${keepPath}' ]`}; then new+=("$a"); else new+=("w:$w:${ro}"); fi ;; m) new+=("$a"); [ -f "$mi" ] && printf '3 1 8:1 %s %s ro,relatime - ext4 /dev/sda1 rw\\n' "$p" "$p" >> "$mi"${kind === 'cachenested' ? `; printf '4 3 8:1 %s/refs %s/refs rw,relatime - ext4 /dev/sda1 rw\\n' "$p" "$p" >> "$mi"` : ''}${kind === 'cachesecond' ? `; printf '5 1 8:1 %s /elsewhere rw,relatime - ext4 /dev/sda1 rw\\n' "$p" >> "$mi"` : ''}${kind === 'cacheobjects' || kind === 'cacheobjectsro' ? `; printf '6 3 8:2 /objs %s/objects ro,relatime - ext4 /dev/sdb1 rw\\n7 1 8:2 /objs /elsewhere ${kind === 'cacheobjects' ? 'rw' : 'ro'},relatime - ext4 /dev/sdb1 rw\\n' "$p" >> "$mi"` : ''} ;; v) new+=("$a") ;; o) ${kind === 'runsvisible' ? 'new+=("$a")' : `new+=("o:$w:${runsView}/\${p##*/}"); mkdir -p "${runsView}/\${p##*/}"`} ;; esac`,
      '  done',
      `  exec "$sh" -c "$body" dvitest-wall "$nonce" '${procArg}' "\${old[@]}" "\${new[@]}"`,
      'fi',
      '',
    ].join('\n')
  }
  writeFileSync(
    bin,
    `#!/bin/bash\nl="$*"; printf '%s\\n' "\${l//$'\\n'/ }" >> ${JSON.stringify(log)}\n[ "$1" = --stub ] && shift\nargs=(); for a in "$@"; do case $a in --dvt-word=*) printf '%s\\n' "\${a#--dvt-word=}" >> ${JSON.stringify(wordsFile)} ;; *) args+=("$a") ;; esac; done; set -- "\${args[@]}"\nexport DVT_STUB_INSIDE=1\n${wall}exec "$@"\n`,
  )
  chmodSync(bin, 0o755)
  return { words: [bin, '--stub'], log, wordsFile }
}

/** A git cache as the transport leaves it (a bare store with the run's refs, and one ref of a run
 *  over a day old), and the commit the run's history names. A planted `reference-transaction` hook
 *  writes `canary` when any git runs it. */
function gitCache(run: string, more: readonly string[] = []): { G: string; sha: string; canary: string } {
  const dir = tempDir()
  const G = join(dir, 'cache.git')
  const env = { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' }
  const git = (...a: string[]) => execFileSync('git', a, { env, encoding: 'utf8' }).trim()
  git('init', '-q', '--bare', G)
  const w = join(dir, 'work')
  git('init', '-q', w)
  writeFileSync(join(w, 'a.txt'), 'a\n')
  git('-C', w, 'add', '.')
  git('-C', w, '-c', 'user.email=dev@example.com', '-c', 'user.name=dev', 'commit', '-qm', 'x')
  const sha = git('-C', w, 'rev-parse', 'HEAD')
  git('-C', w, 'push', '-q', G, `HEAD:refs/dvitest/${run}/head`, 'HEAD:refs/dvitest/1000-old/head', ...more.map((m) => `HEAD:refs/dvitest/${m}/head`))
  const canary = join(dir, 'canary')
  writeFileSync(join(G, 'hooks', 'reference-transaction'), `#!/bin/sh\necho "$@" >> '${canary}'\n`)
  chmodSync(join(G, 'hooks', 'reference-transaction'), 0o755)
  return { G, sha, canary }
}
const cacheRefs = (G: string) => execFileSync('git', ['--git-dir', G, 'for-each-ref', '--format=%(refname)', 'refs/dvitest/'], { encoding: 'utf8', env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null' } }).split('\n').filter(Boolean)

async function cell(o: { env?: [string, string][]; slot?: Partial<NonNullable<ScriptParts['slot']>> | null; broker?: Partial<StubBroker['answers']>; install?: string; path?: string; noStop?: boolean; run?: string; wrap?: string[] | null; pathPrepend?: string[]; treeBinFirst?: boolean; requires?: ScriptParts['requires']; fake?: Record<string, string>; history?: { G: string; sha: string; base?: boolean }; runDir?: string; sysFirst?: string; wallBoundS?: number; sub?: string; mountInfo?: string; envFor?: (root: string) => [string, string][]; bash?: string } = {}): Promise<Cell> {
  const root = tempDir()
  const T = join(root, o.runDir ?? 'run', 'tree')
  mkdirSync(T, { recursive: true })
  // the folder the script starts in: the tree, or a folder in it (`sub`)
  const start0 = o.sub === undefined ? T : join(T, o.sub)
  mkdirSync(start0, { recursive: true })
  // THE MOUNT TABLE OUTSIDE (ScriptParts.mountInfo): by default one root file system that holds the cache
  let mountInfo = o.mountInfo
  if (mountInfo === undefined) {
    mountInfo = join(tempDir(), 'mountinfo')
    writeFileSync(mountInfo, '1 0 8:1 / / rw,relatime - ext4 /dev/sda1 rw\n')
  }
  const O = join(T, '.dvitest-run')
  const b = await stubBroker(join(root, 'b.sock'), o.broker)
  brokers.push(b)
  // the fakes are in the system's folders: never under the folder of the runs
  const sd = fakeSystemd(tempDir())
  fakes.push(sd)
  const script = targetScript({
    run: o.run ?? 'r1',
    up: o.sub === undefined ? '.' : o.sub.split('/').map(() => '..').join('/'),
    mountInfo,
    history: o.history === undefined ? null : { gitDir: o.history.G, branch: 'main', head: o.history.sha, base: o.history.base === true ? { name: 'main', sha: o.history.sha } : null },
    requires: o.requires ?? {},
    install: o.install,
    env: [...(o.env ?? []), ...(o.envFor?.(root) ?? [])],
    localTop: '/local/top',
    command: ['bash', '-c', COMMAND],
    ...(o.pathPrepend === undefined ? {} : { pathPrepend: o.pathPrepend }),
    // the system's folders, where systemd-run and systemctl are found: here the fakes'
    ...(o.wallBoundS === undefined ? {} : { wallBoundS: o.wallBoundS }),
    systemPath: (o.sysFirst === undefined ? '' : `${o.sysFirst}:`) + (o.path ?? `${sd.bin}:/usr/bin:/bin`),
    // the scope's cgroup: the fake's
    selfCgroup: sd.selfCgroup,
    cgroupFs: sd.cgroupFs,
    ...(o.slot === null ? {} : { slot: { socket: b.path, cpus: 2, memoryMiB: 1024, leaseMaxMs: 60_000, ...o.slot } }),
    // a slot run needs a wrap line: by default one that hides what the wall check asks
    ...(o.wrap === null ? {} : { wrap: o.wrap ?? stubWrapper().words }),
  })
  const start = () => {
    const child = spawn(o.bash ?? 'bash', ['-c', script], {
      cwd: start0,
      env: { PATH: (o.treeBinFirst === true ? `${T}/bin:` : '') + (o.path ?? `${sd.bin}:${dirname(process.execPath)}:/usr/bin:/bin`), HOME: process.env.HOME, DVT_FAKE_SYSTEMD: sd.dir, ...(o.noStop === true ? { DVT_FAKE_NOSTOP: '1' } : {}), ...o.fake },
      detached: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    groups.push(child.pid!)
    const out: Buffer[] = []
    let err = ''
    child.stdout.on('data', (c: Buffer) => out.push(c))
    child.stderr.on('data', (c: Buffer) => (err += c.toString()))
    // the script's end and its result (stdout: only the script has it), not its stderr, which a
    // leaked child may keep open
    const exited = new Promise<number>((resolve) => child.on('exit', (code, sig) => resolve(code ?? (sig === 'SIGTERM' ? 143 : 137))))
    const ended = new Promise<void>((resolve) => child.stdout.on('end', () => resolve()))
    const done = Promise.all([exited, ended]).then(([code]) => {
      const files = resultFiles(Buffer.concat(out))
      if (typeof files === 'string') throw new Error(`the result is refused: ${files}`)
      return { code, files, stderr: err }
    })
    return { pid: child.pid!, done, closeErr: () => child.stderr.destroy() }
  }
  const unit = () => `dvt-${claims(b)[0]!.line.slice('claim '.length)}`
  return { O, b, sd, start, go: () => writeFileSync(join(O, 'go'), ''), unit }
}

/** A bash 4 or newer (as a target has) when this machine has one, else `bash`. */
const newBash = (): string => {
  for (const b of [execFileSync('/bin/sh', ['-c', 'command -v bash || true'], { encoding: 'utf8' }).trim(), '/opt/homebrew/bin/bash', '/usr/local/bin/bash', '/usr/bin/bash', '/bin/bash']) {
    if (b === '' || !existsSync(b)) continue
    if (Number(execFileSync(b, ['-c', 'echo "${BASH_VERSINFO[0]}"'], { encoding: 'utf8' }).trim()) >= 4) return b
  }
  return 'bash'
}

const claims = (b: StubBroker) => b.requests.filter((r) => r.line.startsWith('claim'))
const stops = (sd: FakeSystemd) => sd.calls().filter((c) => c.line.startsWith('stop '))
const alive = (pid: number) => {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

describe('the claim, in the run scope', () => {
  it('granted: the scope is made with its limits BEFORE the claim; the tests run in it; it is stopped at the end', async () => {
    const c = await cell()
    const r = c.start()
    await waitFor(() => existsSync(join(c.O, 'argv')))
    expect(claims(c.b).map((x) => x.line)).toEqual([expect.stringMatching(/^claim r1-\d+$/)])
    const made = c.sd.calls().find((x) => x.line.startsWith('run '))!
    expect(made.line).toBe(`run --user --scope --quiet --unit ${c.unit()} -p CPUQuota=200% -p MemoryMax=1024M -p RuntimeMaxSec=60000ms -p TimeoutStopSec=10s`)
    expect(made.at, 'the scope and its limits came before the claim').toBeLessThanOrEqual(claims(c.b)[0]!.at)
    expect(c.sd.populated(c.unit()), 'the tests run in the scope').toBe(true)
    c.go()
    const res = await r.done
    expect(res.code).toBe(0)
    expect(res.files.get('rc')?.toString()).toBe('0\n')
    expect(stops(c.sd).map((x) => x.line)).toContain(`stop ${c.unit()}`)
  })

  for (const word of ['full', 'ci-waiting', 'off', 'no-scope', 'no-limits', 'held', 'draining', 'starting', 'unknown']) {
    it(`busy ${word}: exit 125, not ready, the word printed, nothing installed or run`, async () => {
      const c = await cell({ broker: { claim: `busy ${word}` }, install: `: > "$O/installed"` })
      const res = await c.start().done
      expect(res.code).toBe(125)
      expect(res.stderr).toContain(`dvitest: target not ready: the slot broker says busy ${word}`)
      expect(existsSync(join(c.O, 'installed')), 'no install').toBe(false)
      expect(existsSync(join(c.O, 'argv')), 'no test run').toBe(false)
    })
  }

  it('a claim answer over 256 bytes, even one that trims to granted: 125, not ready, nothing run', async () => {
    const c = await cell({ broker: { claim: `granted${' '.repeat(300)}` }, install: `: > "$O/installed"` })
    const res = await c.start().done
    expect(res.code).toBe(125)
    expect(res.stderr).toContain('dvitest: target not ready: the slot broker did not answer (an answer over 256 bytes)')
    expect(existsSync(join(c.O, 'installed'))).toBe(false)
  })
  it('a claim answer that cannot be read: 125, not ready, says so (not "did not answer"), nothing run', async () => {
    const c = await cell({ broker: { claim: 'refused v2' }, install: `: > "$O/installed"` })
    const res = await c.start().done
    expect(res.code).toBe(125)
    expect(res.stderr).toContain("dvitest: target not ready: the slot broker's answer cannot be read (refused v2)")
    expect(existsSync(join(c.O, 'installed'))).toBe(false)
  })
  it('a busy answer: the scope is stopped before the script ends', async () => {
    const c = await cell({ broker: { claim: 'busy full' } })
    const r = c.start()
    const res = await r.done
    expect(res.code).toBe(125)
    expect(stops(c.sd).map((x) => x.line)).toContain(`stop ${c.unit()}`)
  })
  it('CONTROL: granted: no stop while the tests run; the stop comes at the end', async () => {
    const c = await cell()
    const r = c.start()
    await waitFor(() => existsSync(join(c.O, 'argv')), 15_000, 'the tests run')
    expect(stops(c.sd), 'no early stop').toEqual([])
    c.go()
    expect((await r.done).code).toBe(0)
    expect(stops(c.sd).map((x) => x.line)).toContain(`stop ${c.unit()}`)
  })
  it('CONTROL: granted runs the install, then the tests', async () => {
    const c = await cell({ install: `: > "$O/installed"`, env: [['NOWAIT', '1']] })
    expect((await c.start().done).code).toBe(0)
    expect(existsSync(join(c.O, 'installed'))).toBe(true)
    expect(existsSync(join(c.O, 'done'))).toBe(true)
  })

  it('no broker on the socket: exit 125, not ready, says the broker did not answer', async () => {
    const c = await cell()
    await c.b.stop()
    const res = await c.start().done
    expect(res.code).toBe(125)
    expect(res.stderr).toMatch(/dvitest: target not ready: the slot broker did not answer \((ENOENT|ECONNREFUSED)/)
  })

  it("no systemd-run in the system's folders: exit 125, not ready, no claim", async () => {
    // node, and this machine's programs but systemd-run and systemctl (a host may have real ones)
    const node = join(tempDir(), 'node')
    mkdirSync(node)
    symlinkSync(process.execPath, join(node, 'node'))
    const c = await cell({ path: `${node}:${hostSystem()}` })
    const res = await c.start().done
    expect(res.code).toBe(125)
    expect(res.stderr).toContain("dvitest: target not ready: systemd-run is not in the system's folders (a slot needs systemd)")
    expect(claims(c.b)).toEqual([])
  })
})

describe('the scope ends with the run (the lease is the populated scope)', () => {
  it('a leaked `sleep 1000 &`: the scope is stopped, and is empty within 10 s of the end (the slot frees)', async () => {
    const c = await cell({ env: [['LEAK', '1'], ['NOWAIT', '1']] })
    const res = await c.start().done
    const end = Date.now()
    expect(res.code).toBe(0)
    leaks.push(Number(readFileSync(join(c.O, 'leak.pid'), 'utf8')))
    expect(stops(c.sd).map((x) => x.line)).toContain(`stop ${c.unit()}`)
    await waitFor(() => !c.sd.populated(c.unit()), 10_000, 'the scope to be empty')
    expect(Date.now() - end).toBeLessThan(10_000)
    expect(alive(leaks[0]!)).toBe(false)
  })
  it('CONTROL: the stop seam off: the leaked child keeps the scope populated (the slot stays held)', async () => {
    const c = await cell({ env: [['LEAK', '1'], ['NOWAIT', '1']], noStop: true })
    expect((await c.start().done).code).toBe(0)
    leaks.push(Number(readFileSync(join(c.O, 'leak.pid'), 'utf8')))
    await sleep(1500)
    expect(c.sd.populated(c.unit())).toBe(true)
  })
  it('CONTROL: no leaked child: stopped and empty as well', async () => {
    const c = await cell({ env: [['NOWAIT', '1']] })
    expect((await c.start().done).code).toBe(0)
    expect(stops(c.sd).map((x) => x.line)).toContain(`stop ${c.unit()}`)
    await waitFor(() => !c.sd.populated(c.unit()), 10_000, 'the scope to be empty')
  })
  it('the script killed (TERM to its group) while the tests run: the scope is stopped and empty', async () => {
    const c = await cell()
    const r = c.start()
    await waitFor(() => existsSync(join(c.O, 'argv')))
    process.kill(-r.pid, 'SIGTERM')
    await r.done
    await waitFor(() => stops(c.sd).length >= 1, 5000, 'the stop')
    await waitFor(() => !c.sd.populated(c.unit()), 10_000, 'the scope to be empty')
  })
})

describe('the lease bound (leaseMaxMin)', () => {
  it('the bound reached: `slot-over-time`, the scope stopped, the tests did not finish', async () => {
    const c = await cell({ slot: { leaseMaxMs: 1500, leaseMaxMin: 90 } })
    const res = await c.start().done
    expect(res.files.get('slot-over-time')?.toString()).toBe('90\n')
    expect(existsSync(join(c.O, 'done'))).toBe(false)
    expect(stops(c.sd).length).toBeGreaterThanOrEqual(1)
    expect(res.stderr).toContain('dvitest: the run held its slot past the bound (90 min): systemd stopped its scope')
  })
  it('CONTROL: a run under the bound: its real exit code, no mark', async () => {
    const c = await cell({ slot: { leaseMaxMs: 60_000 }, env: [['NOWAIT', '1'], ['RC', '1']] })
    const res = await c.start().done
    expect(res.code).toBe(1)
    expect(res.files.get('rc')?.toString()).toBe('1\n')
    expect(res.files.has('slot-over-time')).toBe(false)
  })
})

describe('memory, workers, and no slot', () => {
  it('an OOM kill in the scope (Result=oom-kill): `slot-oom` names the slot MiB', async () => {
    const c = await cell({ env: [['NOWAIT', '1'], ['RC', '137']] })
    writeFileSync(join(c.sd.dir, 'result'), 'oom-kill\n')
    const res = await c.start().done
    expect(res.files.get('slot-oom')?.toString()).toBe('1024\n')
  })
  it('CONTROL: no OOM: no `slot-oom`', async () => {
    const c = await cell({ env: [['NOWAIT', '1']] })
    expect((await c.start().done).files.has('slot-oom')).toBe(false)
  })
  it('maxWorkers = the slot cpus unless the run asks fewer', () => {
    expect(slotWorkers(['node', 'vitest', 'run'], 8)).toEqual(['node', 'vitest', 'run', '--maxWorkers=8'])
    expect(slotWorkers(['node', 'vitest', 'run', '--maxWorkers=3'], 8)).toEqual(['node', 'vitest', 'run', '--maxWorkers=3'])
    expect(slotWorkers(['node', 'vitest', 'run', '--maxWorkers=12'], 8)).toEqual(['node', 'vitest', 'run', '--maxWorkers=8'])
    expect(slotWorkers(['node', 'vitest', 'run', '--maxWorkers', '12', 'a.test.ts'], 8)).toEqual(['node', 'vitest', 'run', 'a.test.ts', '--maxWorkers=8'])
    expect(slotWorkers(['node', 'vitest', 'run', '--max-workers=2'], 8)).toEqual(['node', 'vitest', 'run', '--max-workers=2'])
    expect(slotWorkers(['node', 'vitest', 'run', '--maxWorkers=50%'], 8)).toEqual(['node', 'vitest', 'run', '--maxWorkers=8'])
  })
  it('the run gets --maxWorkers=<cpus>', async () => {
    const c = await cell({ env: [['NOWAIT', '1']] })
    await c.start().done
    expect(readFileSync(join(c.O, 'argv'), 'utf8')).toContain('--maxWorkers=2')
  })
  it('no slot key: the script is the one without it, byte for byte, and calls no systemd', () => {
    const parts: ScriptParts = { run: 'r1', up: '.', history: null, requires: {}, install: 'npm ci', env: [], localTop: '/l', command: ['node', 'x'] }
    const plain = targetScript(parts)
    expect(targetScript({ ...parts, slot: undefined })).toBe(plain)
    expect(plain).not.toMatch(/systemd|systemctl|maxWorkers/)
  })
})

const wrapped = (log: string) => (existsSync(log) ? readFileSync(log, 'utf8').split('\n').filter(Boolean) : [])

describe('wrap: the target owner\'s sandbox line, in front of the install and the tests', () => {
  it('with a slot: the install and the tests go through it; the claim helper does not', async () => {
    const w = stubWrapper()
    const c = await cell({ wrap: w.words, install: `: > "$O/installed"`, env: [['NOWAIT', '1']] })
    const res = await c.start().done
    expect(res.code).toBe(0)
    const lines = wrapped(w.log)
    // the wall check, the run's folders, the install, the tests, the result tar
    expect(lines).toHaveLength(5)
    expect(lines[0]).toMatch(/^--stub \/\S+ -c .* dvitest-wall [0-9a-f]{32} \/proc e:broker:\S+b\.sock d:runtime:\/run\/user\/\d+ w:cgroup:\/\S+ e:state:\/\S+ w:node:\/\S+ w:node:\/\S+ o:runs:\/\S+$/)
    expect(lines[1]).toMatch(/^--stub env .*PATH=\S+ \/\S+ -c umask 077; .* dvitest-prep$/)
    // the install and the tests start in the folder the run started in (the script itself is in `/`)
    expect(lines[2]).toMatch(/^--stub env .*PATH=\S+ \/\S+ -c cd "\$1" \|\| exit 125; shift; exec "\$@" dvitest-cwd \/\S+ bash -c : > "\$O\/installed"$/)
    expect(lines[3]).toMatch(/^--stub env .*PATH=\S+ DVITEST_ROLE=target \S+ \S+ \/\S+ -c cd "\$1" \|\| exit 125; shift; exec "\$@" dvitest-cwd \/\S+ bash -c echo "\$0 \$\*" > "\$O\/argv";/)
    expect(lines[4]).toMatch(/^--stub env .*PATH=\S+ \/\S+ -c .*exec tar -cf - blob \$m dvitest-tar$/)
    expect(existsSync(join(c.O, 'installed'))).toBe(true)
    expect(existsSync(join(c.O, 'done'))).toBe(true)
    // CONTROL: the claim helper is node, never through the wrapper
    expect(lines.some((l) => /^--stub (env PATH=\S+ )?node /.test(l) || l.includes('createConnection') || l.includes('slot-over-time'))).toBe(false)
    expect(claims(c.b)).toHaveLength(1)
  })
  it('with no slot: the install and the tests go through it too', async () => {
    const w = stubWrapper()
    const c = await cell({ slot: null, wrap: w.words, install: `: > "$O/installed"`, env: [['NOWAIT', '1']] })
    expect((await c.start().done).code).toBe(0)
    // the wall check (the run's state folder only), the run's folders, the install, the tests, the tar
    expect(wrapped(w.log)).toHaveLength(5)
    expect(wrapped(w.log)[0]).toMatch(/ dvitest-wall [0-9a-f]{32} \/proc e:state:\/\S+ w:node:\/\S+ w:node:\/\S+ o:runs:\/\S+$/)
    expect(claims(c.b)).toEqual([])
  })
  it('CONTROL: no slot and no wrap: the commands are as before', async () => {
    const c = await cell({ slot: null, wrap: null, install: `: > "$O/installed"`, env: [['NOWAIT', '1']] })
    expect((await c.start().done).code).toBe(0)
    expect(existsSync(join(c.O, 'installed'))).toBe(true)
    const parts: ScriptParts = { run: 'r1', up: '.', history: null, requires: {}, install: 'npm ci', env: [], localTop: '/l', command: ['node', 'x'] }
    expect(targetScript({ ...parts, wrap: undefined })).toBe(targetScript(parts))
  })
})

describe('FAILS CLOSED: the wrap line must hide the slot broker, the user bus and the cgroup tree', () => {
  it('a slot with no wrap line: 125, not ready, no claim, nothing installed', async () => {
    const c = await cell({ wrap: null, install: `: > "$O/installed"` })
    const res = await c.start().done
    expect(res.code).toBe(125)
    expect(res.stderr).toContain('dvitest: target not ready: a slot target needs a wrap line')
    expect(claims(c.b)).toEqual([])
    expect(existsSync(join(c.O, 'installed'))).toBe(false)
  })
  it('a wrap that passes everything through (`env`), the socket there: 125, no claim', async () => {
    const c = await cell({ wrap: ['env'], install: `: > "$O/installed"` })
    const res = await c.start().done
    expect(res.code).toBe(125)
    expect(res.stderr).toContain(`dvitest: target not ready: the wrap line does not hide the slot broker (${c.b.path})`)
    expect(claims(c.b)).toEqual([])
    expect(existsSync(join(c.O, 'installed'))).toBe(false)
  })
  it('a wrap that does not start: 125, no claim', async () => {
    const c = await cell({ wrap: ['/nonexistent/wrap-line'] })
    expect((await c.start().done).code).toBe(125)
    expect(claims(c.b)).toEqual([])
  })
  it('CONTROL: a wrap that hides them: the claim is sent, the run runs', async () => {
    const w = stubWrapper('hide')
    const c = await cell({ wrap: w.words, env: [['NOWAIT', '1']] })
    expect((await c.start().done).code).toBe(0)
    expect(claims(c.b)).toHaveLength(1)
  })
  it('a wrap that hides the socket at its path but shares the pid namespace (an outside root shows it): 125, no claim', async () => {
    const w = stubWrapper('sharepid')
    const c = await cell({ wrap: w.words, install: `: > "$O/installed"` })
    const res = await c.start().done
    expect(res.code).toBe(125)
    expect(res.stderr).toMatch(/dvitest: target not ready: the wrap line does not hide the slot broker \(\S+\/4242\/root\/nonexistent-dvt-hidden\S+\/b\.sock\)/)
    expect(claims(c.b)).toEqual([])
    expect(existsSync(join(c.O, 'installed'))).toBe(false)
  })
  it("the check runs through the wrap line, with the target's own socket path", async () => {
    const w = stubWrapper('pass')
    const c = await cell({ wrap: w.words, env: [['NOWAIT', '1']], slot: { socket: '/nonexistent/broker.sock' } })
    await c.start().done
    expect(wrapped(w.log)[0]).toMatch(/ dvitest-wall [0-9a-f]{32} \/proc e:broker:\/nonexistent\/broker\.sock d:runtime:\/run\/user\/\d+ w:cgroup:\/\S+ e:state:/)
  })
  it("the socket and bus hidden but the run's own cgroup folder writable inside the wrap: 125, no claim", async () => {
    const w = stubWrapper('cgwritable')
    const c = await cell({ wrap: w.words, install: `: > "$O/installed"` })
    const res = await c.start().done
    expect(res.code).toBe(125)
    expect(res.stderr).toMatch(/dvitest: target not ready: the wrap line does not hide the cgroup folder of the run \(\S+\/cgroupfs\/dvt-r1-\d+\.scope\)/)
    expect(claims(c.b)).toEqual([])
    expect(existsSync(join(c.O, 'installed'))).toBe(false)
  })
  it('CONTROL: the same view with the cgroupfs read-only: claim', async () => {
    const w = stubWrapper('hide')
    const c = await cell({ wrap: w.words, env: [['NOWAIT', '1']] })
    expect((await c.start().done).code).toBe(0)
    expect(claims(c.b)).toHaveLength(1)
  })
})

describe("the slot's id: [a-z0-9-]{1,64}, the same string in the unit and the claim", () => {
  it('a run id that would not match is lower-cased, cleaned and bounded', async () => {
    const c = await cell({ run: `R_1.X-${'a'.repeat(80)}`, env: [['NOWAIT', '1']] })
    expect((await c.start().done).code).toBe(0)
    const id = claims(c.b)[0]!.line.slice('claim '.length)
    expect(id).toMatch(/^[a-z0-9-]{1,64}$/)
    expect(id.startsWith('r-1-x-aaa')).toBe(true)
    expect(c.sd.calls().find((x) => x.line.startsWith('run '))!.line).toContain(`--unit dvt-${id} `)
  })
  it('CONTROL: a normal id passes as it is, with the script pid', async () => {
    const c = await cell({ env: [['NOWAIT', '1']] })
    await c.start().done
    expect(claims(c.b)[0]!.line).toMatch(/^claim r1-\d+$/)
  })
})

/** A planted program: it leaves a mark named after itself in `marks` (a line of its first words),
 *  then runs the real one. */
function plant(dir: string, name: string, real: string, marks: string): void {
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, name), `#!/bin/sh\nprintf '%s\\n' "$1 $2" >> '${marks}/${name}'\nexec '${real}' "$@"\n`)
  chmodSync(join(dir, name), 0o755)
}

describe('OUTSIDE THE SANDBOX, no program comes from a folder the run can write', () => {
  async function planted() {
    const marks = tempDir()
    const stage = tempDir()
    const c = await cell({ pathPrepend: ['plant', 'late'], install: `mkdir -p "$T/late" && cp '${stage}/systemctl' "$T/late/"`, env: [['NOWAIT', '1']] })
    const T = dirname(c.O)
    // left by an earlier run's install, in a pathPrepend folder of the tree
    plant(join(T, 'plant'), 'node', process.execPath, marks)
    plant(join(T, 'plant'), 'systemctl', join(c.sd.bin, 'systemctl'), marks)
    plant(join(T, 'plant'), 'systemd-run', join(c.sd.bin, 'systemd-run'), marks)
    plant(join(T, 'plant'), 'bash', '/bin/bash', marks)
    // and one this run's install writes
    plant(stage, 'systemctl', join(c.sd.bin, 'systemctl'), marks)
    return { c, T, marks }
  }
  it('a node, systemctl, systemd-run and bash planted in pathPrepend folders: the outside commands use the real ones', async () => {
    const { c, marks } = await planted()
    const res = await c.start().done
    expect(res.code).toBe(0)
    expect(claims(c.b)).toHaveLength(1)
    expect(stops(c.sd).length).toBeGreaterThan(0)
    for (const name of ['node', 'systemctl', 'systemd-run']) expect(existsSync(join(marks, name)), `no ${name} mark`).toBe(false)
    // the planted bash runs INSIDE the wrap (the install and the tests: allowed), never as the scope's shell
    expect(readFileSync(join(marks, 'bash'), 'utf8')).not.toContain('exec 3>&-')
  })
  it('CONTROL: the same systemctl and node written by hand and called outside the sandbox by bare name -> the marker appears', async () => {
    const { c, T, marks } = await planted()
    await c.start().done
    const r = spawnSync('/bin/sh', ['-c', 'systemctl --version >/dev/null; node -e 0'], { env: { PATH: `${T}/plant:${T}/late:/usr/bin:/bin` } })
    expect(r.status).toBe(0)
    expect(existsSync(join(marks, 'systemctl'))).toBe(true)
    expect(existsSync(join(marks, 'node'))).toBe(true)
  })
  it('the node on the PATH inside the tree: exit 125, not ready, no claim, the plant never run', async () => {
    const marks = tempDir()
    const c = await cell({ treeBinFirst: true })
    plant(join(dirname(c.O), 'bin'), 'node', process.execPath, marks)
    const res = await c.start().done
    expect(res.code).toBe(125)
    expect(res.stderr).toContain("dvitest: target not ready: the PATH has a folder of the run's tree or temp folder")
    expect(claims(c.b)).toEqual([])
    expect(existsSync(join(marks, 'node'))).toBe(false)
  })
  it('the generated script: after the pathPrepend line, no line outside the wrap calls a program by its bare name; the wall check runs sh by its path', () => {
    const script = targetScript({
      run: 'r1', up: '.', requires: { node: '22', tools: ['pnpm'] }, install: 'pnpm i', env: [], localTop: '/l',
      command: ['node', 'vitest'], treeCheck: true, pathPrepend: ['node_modules/.bin'],
      history: { gitDir: '.dvitest-git', branch: 'main', head: 'a'.repeat(40), base: { name: 'main', sha: 'b'.repeat(40) } },
      slot: { socket: '/run/b.sock', cpus: 2, memoryMiB: 1024, leaseMaxMs: 60_000 }, wrap: ['/usr/bin/sandbox', '--ro'],
    })
    const lines = script.split('\n')
    const at = lines.findIndex((l) => l.includes(`'node_modules/.bin'`))
    expect(at).toBeGreaterThan(0)
    // what follows the wrap line's program on a line runs inside the wrap; the lines of the node and sh
    // programs the script passes (its quoting taken off) are their code, not commands
    const plain = (l: string) => l.replace(/['\\]/g, '')
    const code = new Set([SLOT_CLAIM, TREE_CHECK, WALL_CHECK].flatMap((b) => b.split('\n').map(plain)))
    const bare = lines
      .slice(at + 1)
      .filter((l) => !code.has(plain(l)))
      .map((l) => l.replace(/"\$DVT_WRAP".*$/, ''))
      .filter((l) => /(^|[\s;&|(`])(node|systemctl|systemd-run|bash|sh|git|tar|cat|id|sed|mkdir|mktemp|date|sleep|rm|rmdir|readlink|env)(\s|$)/.test(l))
    expect(bare).toEqual([])
    expect(script).toMatch(/"\$DVT_WRAP" --ro "\$DVT_SH" -c /)
  })
})

/** A planted script: it notes `outside` or `inside` (DVT_STUB_INSIDE) in `marks/<name>`, then runs
 *  `real`. */
function marker(path: string, name: string, marks: string, real?: string): string {
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, `#!/bin/sh\nif [ -n "\${DVT_STUB_INSIDE:-}" ]; then w=inside; else w=outside; fi\nprintf '%s\\n' "$w" >> '${marks}/${name}'\n${real === undefined ? '' : `exec '${real}' "$@"\n`}`)
  chmodSync(path, 0o755)
  return path
}
const marksOf = (marks: string, name: string) => (existsSync(join(marks, name)) ? readFileSync(join(marks, name), 'utf8').split('\n').filter(Boolean) : [])
/** `done` within `ms`, or a timeout. */
const within = <T,>(p: Promise<T>, ms: number): Promise<T | 'timeout'> => Promise.race([p, sleep(ms).then(() => 'timeout' as const)])

for (const withSlot of [true, false]) {
  const kind = withSlot ? 'a slot target' : 'a wrap-only target'
  describe(`THE SCRIPT'S OWN FILES live outside the tree (${kind}): plants in the run's folder change nothing`, () => {
    it('rc -> /dev/urandom, top -> a canary, a FIFO at scope-ran and at the marks: ends in time, canary unchanged, the real rc', async () => {
      const canary = join(tempDir(), 'canary')
      writeFileSync(canary, 'canary\n')
      const c = await cell({ slot: withSlot ? {} : null, env: [['NOWAIT', '1']] })
      mkdirSync(c.O, { recursive: true })
      symlinkSync('/dev/urandom', join(c.O, 'rc'))
      symlinkSync(canary, join(c.O, 'top'))
      for (const f of ['scope-ran', 'slot-over-time', 'notready']) spawnSync('mkfifo', [join(c.O, f)])
      const res = await within(c.start().done, 20_000)
      expect(res, 'the script ended').not.toBe('timeout')
      if (res === 'timeout') return
      expect(res.code).toBe(0)
      expect(res.files.get('rc')?.toString()).toBe('0\n')
      expect(readFileSync(canary, 'utf8')).toBe('canary\n')
    })
    it('a fake slot-oom and slot-over-time in the run folder: no mark in the result', async () => {
      const c = await cell({ slot: withSlot ? {} : null, env: [['NOWAIT', '1']] })
      mkdirSync(c.O, { recursive: true })
      writeFileSync(join(c.O, 'slot-oom'), '1024\n')
      writeFileSync(join(c.O, 'slot-over-time'), '90\n')
      const res = await c.start().done
      expect(res.code).toBe(0)
      expect(res.files.has('slot-oom')).toBe(false)
      expect(res.files.has('slot-over-time')).toBe(false)
    })
    it('notready -> a canary, and the install fails: the canary unchanged, not ready', async () => {
      const canary = join(tempDir(), 'canary')
      writeFileSync(canary, 'canary\n')
      const c = await cell({ slot: withSlot ? {} : null, install: 'exit 3' })
      mkdirSync(c.O, { recursive: true })
      symlinkSync(canary, join(c.O, 'notready'))
      const res = await within(c.start().done, 20_000)
      expect(res).not.toBe('timeout')
      if (res === 'timeout') return
      expect(res.code).toBe(125)
      expect(readFileSync(canary, 'utf8')).toBe('canary\n')
    })
  })
}

describe('THE WALL CHECK covers the whole runtime folder, and proves it ran', () => {
  it('the runtime folder shows systemd/private (no bus): 125, no claim', async () => {
    const c = await cell({ wrap: stubWrapper('exposeprivate').words, install: `: > "$O/installed"` })
    const res = await c.start().done
    expect(res.code).toBe(125)
    expect(res.stderr).toMatch(/dvitest: target not ready: the wrap line does not hide the user runtime folder \(\S+\/systemd\)/)
    expect(claims(c.b)).toEqual([])
    expect(existsSync(join(c.O, 'installed'))).toBe(false)
  })
  it('CONTROL: the runtime folder there but empty: claim', async () => {
    const c = await cell({ wrap: stubWrapper('hide').words, env: [['NOWAIT', '1']] })
    expect((await c.start().done).code).toBe(0)
    expect(claims(c.b)).toHaveLength(1)
  })
  it('a wrap that ignores its words and exits 0 (no proof): 125, no claim', async () => {
    const c = await cell({ wrap: stubWrapper('ignore').words })
    const res = await c.start().done
    expect(res.code).toBe(125)
    expect(res.stderr).toContain('dvitest: target not ready: the wall check did not run in the wrap line (no proof came back)')
    expect(claims(c.b)).toEqual([])
  })
  it('a proc tree that cannot be listed: 125, no claim', async () => {
    const w = stubWrapper('nolist')
    const c = await cell({ wrap: w.words })
    const res = await c.start().done
    // the clean-up can remove it again
    chmodSync(join(dirname(w.words[0]!), 'proc-unlistable'), 0o755)
    expect(res.code).toBe(125)
    expect(res.stderr).toMatch(/dvitest: target not ready: the wrap line does not hide .*cannot be listed/)
    expect(claims(c.b)).toEqual([])
  })
})

describe('OUTSIDE THE SANDBOX, the run cannot steer a program by its environment or its PATH', () => {
  it('env DVT_NODE=<plant>: the outside node is the real one; the plant runs only inside, if at all', async () => {
    const marks = tempDir()
    const fake = marker(join(tempDir(), 'node'), 'node', marks, process.execPath)
    const c = await cell({ env: [['DVT_NODE', fake], ['NOWAIT', '1']] })
    const res = await c.start().done
    expect(res.code).toBe(0)
    expect(claims(c.b)).toHaveLength(1)
    expect(marksOf(marks, 'node')).not.toContain('outside')
  })
  it('env NODE_OPTIONS=--require <plant>: no outside node loads it; the tests get the variable (CONTROL)', async () => {
    const marks = tempDir()
    const js = join(tempDir(), 'plant.cjs')
    writeFileSync(js, `require('fs').appendFileSync(${JSON.stringify(join(marks, 'require'))}, (process.env.DVT_STUB_INSIDE ? 'inside' : 'outside') + '\\n')\n`)
    const c = await cell({ env: [['NODE_OPTIONS', `--require ${js}`], ['NOWAIT', '1']] })
    const res = await c.start().done
    expect(res.code).toBe(0)
    expect(marksOf(marks, 'require')).not.toContain('outside')
    expect(readFileSync(join(c.O, 'nodeopts'), 'utf8'), 'the wrapped tests get it').toBe(`--require ${js}`)
  })
  it("the session's own NODE_OPTIONS=--require <plant>: no outside node loads it", async () => {
    const marks = tempDir()
    const js = join(tempDir(), 'plant.cjs')
    writeFileSync(js, `require('fs').appendFileSync(${JSON.stringify(join(marks, 'require'))}, (process.env.DVT_STUB_INSIDE ? 'inside' : 'outside') + '\\n')\n`)
    const c = await cell({ env: [['NOWAIT', '1']], fake: { NODE_OPTIONS: `--require ${js}` } })
    const res = await c.start().done
    expect(res.code).toBe(0)
    expect(claims(c.b)).toHaveLength(1)
    expect(marksOf(marks, 'require')).not.toContain('outside')
  })
  it('env BASH_ENV=<plant>: no outside bash reads it', async () => {
    const marks = tempDir()
    const sh = join(tempDir(), 'plant.sh')
    writeFileSync(sh, `if [ -n "\${DVT_STUB_INSIDE:-}" ]; then echo inside; else echo outside; fi >> '${marks}/bashenv'\n`)
    const c = await cell({ env: [['BASH_ENV', sh], ['NOWAIT', '1']] })
    const res = await c.start().done
    expect(res.code).toBe(0)
    expect(marksOf(marks, 'bashenv')).not.toContain('outside')
    expect(marksOf(marks, 'bashenv'), 'CONTROL: the wrapped install and tests read it').toContain('inside')
  })
  for (const withSlot of [true, false]) {
    it(`a PATH with an empty entry and git, tar and sh in the start folder (${withSlot ? 'slot' : 'wrap only'}): 125, no plant runs`, async () => {
      const marks = tempDir()
      const c = await cell({ slot: withSlot ? {} : null, env: [['PATH', `:${dirname(process.execPath)}:/usr/bin:/bin`], ['NOWAIT', '1']] })
      const T = dirname(c.O)
      for (const n of ['git', 'tar', 'sh']) marker(join(T, n), n, marks)
      const res = await c.start().done
      expect(res.code).toBe(125)
      expect(res.stderr).toContain('dvitest: target not ready: the PATH has an empty entry')
      for (const n of ['git', 'tar', 'sh']) expect(marksOf(marks, n), n).toEqual([])
      expect(claims(c.b)).toEqual([])
      // CONTROL: the same names by bare name with that PATH, from the start folder, run the plants
      spawnSync('/bin/bash', ['-c', 'tar --version; git --version'], { cwd: T, env: { PATH: `:/usr/bin:/bin` } })
      expect(marksOf(marks, 'tar')).toEqual(['outside'])
    })
  }
})

describe('THE ORDER: the scope, the wall check, the claim, then anything of the project', () => {
  it('a wrap that fails the wall check, with requires.node and a node in a pathPrepend folder: 125, the node never ran, no claim', async () => {
    const marks = tempDir()
    const c = await cell({ wrap: stubWrapper('pass').words, requires: { node: '22' }, pathPrepend: ['plant'], install: `: > "$O/installed"` })
    marker(join(dirname(c.O), 'plant', 'node'), 'node', marks, process.execPath)
    const res = await c.start().done
    expect(res.code).toBe(125)
    expect(res.stderr).toContain('the wrap line does not hide the slot broker')
    expect(marksOf(marks, 'node')).toEqual([])
    expect(claims(c.b)).toEqual([])
    expect(existsSync(join(c.O, 'installed'))).toBe(false)
  })
  it('CONTROL: a hiding wrap with the same: the preflight runs the node (inside), after the claim', async () => {
    const marks = tempDir()
    const major = process.versions.node.split('.')[0]!
    const c = await cell({ requires: { node: major }, pathPrepend: ['plant'], env: [['NOWAIT', '1']] })
    marker(join(dirname(c.O), 'plant', 'node'), 'node', marks, process.execPath)
    const res = await c.start().done
    expect(res.code).toBe(0)
    expect(marksOf(marks, 'node')).toEqual(['inside'])
    expect(claims(c.b)).toHaveLength(1)
  })
})

describe('THE LEASE BOUND is the scope\'s own (RuntimeMaxSec): systemd ends it without the script', () => {
  it('the script group SIGKILLed while a test hangs: the scope is empty after the bound', async () => {
    const c = await cell({ slot: { leaseMaxMs: 2000, leaseMaxMin: 90 } })
    const r = c.start()
    await waitFor(() => existsSync(join(c.O, 'argv')), 15_000, 'the tests run')
    process.kill(-r.pid, 'SIGKILL')
    expect(c.sd.populated(c.unit()), 'held at the kill').toBe(true)
    await waitFor(() => !c.sd.populated(c.unit()), 10_000, 'the scope empty after the bound')
  })
  it('CONTROL: the same with RuntimeMaxSec ignored: the scope stays populated', async () => {
    const c = await cell({ slot: { leaseMaxMs: 2000, leaseMaxMin: 90 }, fake: { DVT_FAKE_NORUNTIMEMAX: '1' } })
    const r = c.start()
    await waitFor(() => existsSync(join(c.O, 'argv')), 15_000, 'the tests run')
    process.kill(-r.pid, 'SIGKILL')
    await sleep(4000)
    expect(c.sd.populated(c.unit())).toBe(true)
  })
  it('a stop that fails once: retried, and the scope is gone at the end', async () => {
    const c = await cell({ env: [['LEAK', '1'], ['NOWAIT', '1']], fake: { DVT_FAKE_STOPFAIL: '1' } })
    const res = await c.start().done
    expect(res.code).toBe(0)
    leaks.push(Number(readFileSync(join(c.O, 'leak.pid'), 'utf8')))
    expect(stops(c.sd).length).toBeGreaterThanOrEqual(2)
    expect(c.sd.populated(c.unit())).toBe(false)
  })
  it('CONTROL: the stop seam off: retried a bounded number of times, then one line', async () => {
    const c = await cell({ env: [['LEAK', '1'], ['NOWAIT', '1']], noStop: true })
    const res = await c.start().done
    leaks.push(Number(readFileSync(join(c.O, 'leak.pid'), 'utf8')))
    expect(res.code).toBe(0)
    expect(res.stderr).toContain(`dvitest: the run's scope ${c.unit()}.scope could not be stopped`)
    expect(stops(c.sd).length).toBeLessThanOrEqual(11)
  })
  it('a scope made late: the bound counts from the scope, not from the script', async () => {
    const c = await cell({ slot: { leaseMaxMs: 5000, leaseMaxMin: 90 }, env: [['NOWAIT', '1'], ['SLEEP', '2']], fake: { DVT_FAKE_DELAY_MS: '4000' } })
    const res = await c.start().done
    expect(res.code).toBe(0)
    expect(res.files.has('slot-over-time')).toBe(false)
  })
})

describe('MARKS OF THE INSTALL: a memory kill or the bound in the install still reports', () => {
  it('the install killed for memory: not 125, the result carries slot-oom', async () => {
    const c = await cell({ install: 'exit 137' })
    writeFileSync(join(c.sd.dir, 'result'), 'oom-kill\n')
    const res = await c.start().done
    expect(res.code).not.toBe(125)
    expect(res.files.get('slot-oom')?.toString()).toBe('1024\n')
  })
  it('the bound in the install: not 125, the result carries slot-over-time', async () => {
    const c = await cell({ slot: { leaseMaxMs: 1500, leaseMaxMin: 90 }, install: 'sleep 30' })
    const res = await c.start().done
    expect(res.code).not.toBe(125)
    expect(res.files.get('slot-over-time')?.toString()).toBe('90\n')
  })
  it('CONTROL: an install that fails on its own: 125, no mark', async () => {
    const c = await cell({ install: 'exit 3' })
    const res = await c.start().done
    expect(res.code).toBe(125)
    expect(res.files.size).toBe(0)
  })
})

describe('R1: THE SCOPE RUNS A FILE, never shell text on the systemd-run line (systemd expands `$` there)', () => {
  it('with expansion on: the bytes the scope runs keep every `$`, and the run works', async () => {
    const c = await cell({ env: [['NOWAIT', '1']] })
    const res = await c.start().done
    expect(res.code).toBe(0)
    expect(claims(c.b)).toHaveLength(1)
    const cmd = c.sd.calls().find((x) => x.line.startsWith('cmd '))!.line
    expect(cmd).toMatch(/^cmd \/\S*bash \/\S+\/inner\.sh$/)
    expect(cmd).not.toContain('$')
    const ran = readFileSync(join(c.sd.dir, 'cmd-file'), 'utf8')
    expect(ran).toContain('case $w in "ok $DVT_NONCE")')
  })
})

describe('R2/G1: THE GIT CACHE is written only outside the wrap, with hooks and fsmonitor off; the run\'s .git is fresh', () => {
  it("a hook planted in the cache never runs; the run's refs and a day-old ref go (CONTROL: the clean-up ran)", async () => {
    const g = gitCache('r1')
    const c = await cell({ env: [['NOWAIT', '1']], history: g })
    const res = await c.start().done
    expect(res.code, res.stderr).toBe(0)
    expect(existsSync(g.canary), 'the hook ran').toBe(false)
    expect(cacheRefs(g.G)).toEqual([])
    expect(readFileSync(join(dirname(c.O), '.git', 'objects', 'info', 'alternates'), 'utf8')).toBe(`${g.G}/objects\n`)
  })
  // the run id's leading number is epoch MILLISECONDS (an older release's sweep reads it so): a ref of a run
  // named by the id maker for now stays, one named for two days ago goes, in both sweeps
  for (const kind of ['plain', 'wrapped'] as const) {
    it(`${kind}: a ref of a run named by the id maker for now stays; one named for two days ago goes`, async () => {
      const { runId } = await import('../src/remote/start.js')
      const now = runId(Date.now())
      const old = runId(Date.now() - 2 * 86_400_000)
      const g = gitCache('r1', [now, old])
      const c = await cell({ env: [['NOWAIT', '1']], history: g, ...(kind === 'plain' ? { slot: null, wrap: null } : {}) })
      const res = await c.start().done
      expect(res.code, res.stderr).toBe(0)
      expect(cacheRefs(g.G)).toEqual([`refs/dvitest/${now}/head`])
    })
  }
  for (const kind of ['plain', 'wrapped'] as const) {
    it(`${kind}: the run's refs go and its base is kept, for the next push to build on; no hook ran`, async () => {
      const g = gitCache('r1')
      const c = await cell({ env: [['NOWAIT', '1']], history: { ...g, base: true }, ...(kind === 'plain' ? { slot: null, wrap: null } : {}) })
      const res = await c.start().done
      expect(res.code, res.stderr).toBe(0)
      expect(cacheRefs(g.G)).toEqual([])
      expect(execFileSync('git', ['--git-dir', g.G, 'rev-parse', 'refs/dvitest-base/main'], { encoding: 'utf8' }).trim()).toBe(g.sha)
      if (kind === 'wrapped') expect(existsSync(g.canary), 'the hook ran').toBe(false)
    })
  }
  it('a cache the wrap line does not show: 125, and the reason names it', async () => {
    const g = gitCache('r1')
    const w = stubWrapper()
    // the stub line, with the cache's objects out of sight for the wrapped commands
    const hide = join(tempDir(), 'hide')
    writeFileSync(hide, `#!/bin/bash\nmv '${g.G}/objects' '${g.G}/objects.away' 2>/dev/null\n"$@"\nrc=$?\nmv '${g.G}/objects.away' '${g.G}/objects' 2>/dev/null\nexit $rc\n`)
    chmodSync(hide, 0o755)
    const c = await cell({ env: [['NOWAIT', '1']], history: g, wrap: [hide, ...w.words] })
    const res = await c.start().done
    expect(res.code).toBe(125)
    expect(res.stderr).toContain(`the wrap line does not show the history copy (`)
    expect(res.stderr).toContain(g.G)
  })
  it('a .git already in the tree (a core.fsmonitor planted in its config): 125, the fsmonitor never runs, nothing installed', async () => {
    const g = gitCache('r1')
    const c = await cell({ env: [['NOWAIT', '1']], history: g, install: `: > "$O/installed"` })
    const T = dirname(c.O)
    const canary = join(tempDir(), 'fsmonitor-ran')
    const mon = join(tempDir(), 'mon.sh')
    writeFileSync(mon, `#!/bin/sh\n: > '${canary}'\n`)
    chmodSync(mon, 0o755)
    execFileSync('git', ['init', '-q', T], { env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null' } })
    execFileSync('git', ['-C', T, 'config', 'core.fsmonitor', mon])
    const res = await c.start().done
    expect(res.code).toBe(125)
    expect(res.stderr).toContain('dvitest: target not ready: the tree already has a .git')
    expect(existsSync(canary)).toBe(false)
    expect(existsSync(join(c.O, 'installed'))).toBe(false)
  })
  it('a wrap that leaves the git cache writable: 125, no claim', async () => {
    const g = gitCache('r1')
    const c = await cell({ wrap: stubWrapper('cachewritable').words, history: g })
    const res = await c.start().done
    expect(res.code).toBe(125)
    expect(res.stderr).toContain(`dvitest: target not ready: the wrap line does not hide the git cache of the target (${g.G}`)
    expect(claims(c.b)).toEqual([])
  })
  it('the generated script: every git call, outside the wrap and in it, has hooks and fsmonitor off', () => {
    const script = targetScript({
      run: 'r1', up: '.', requires: {}, install: undefined, env: [], localTop: '/l', command: ['node', 'vitest'], wrap: ['/usr/bin/bwrap'],
      slot: { socket: '/run/example/b.sock', cpus: 2, memoryMiB: 1024, leaseMaxMs: 60_000 },
      history: { gitDir: '.dvitest-git', branch: 'main', head: 'a'.repeat(40), base: { name: 'main', sha: 'b'.repeat(40) } },
    })
    // a git in a command's place: the start of a line, after `;`, `&&`, `||`, `{`, `(` or a variable
    const calls = script.match(/(^|; |&& |\|\| |\{ |\( |=\S+ )(git|"\$DVT_GIT") \S+ \S+ \S+ \S+/gm) ?? []
    expect(calls.length).toBeGreaterThan(5)
    for (const c of calls) expect(c).toMatch(/(git|"\$DVT_GIT") -c core\.hooksPath=\/dev\/null -c core\.fsmonitor=false$/)
  })
  it('the README example binds the git cache read-only and the run folder ({run}) writable', () => {
    const readme = readFileSync(join(import.meta.dirname, '..', 'README.md'), 'utf8')
    expect(readme).toMatch(/"--ro-bind", "<the git cache>", "<the git cache>"/)
    expect(readme).toMatch(/"--bind", "\{run\}", "\{run\}"/)
  })
})

describe('R3: THE RESULT TAR IS BUILT INSIDE THE WRAP; the outside reads only its state folder', () => {
  it('the result folder swapped for a link at the end of the tests: no file from the link comes back', async () => {
    const host = tempDir()
    mkdirSync(join(host, 'blob'))
    writeFileSync(join(host, 'blob', 'r1.json'), 'HOSTONLY')
    const c = await cell({ env: [['NOWAIT', '1'], ['SWAP', host]] })
    const res = await c.start().done
    expect([...res.files.values()].map(String)).not.toContain('HOSTONLY')
  })
  it('CONTROL: the report the run wrote comes back', async () => {
    const c = await cell({ env: [['NOWAIT', '1']] })
    const res = await c.start().done
    expect(res.files.get('blob/r1.json')?.toString()).toBe('report')
    expect(res.files.get('rc')?.toString()).toBe('0\n')
  })
})

describe('R4: THE OUTSIDE HELPERS come from the system folders; node from the PATH, by its real path', () => {
  it('a PATH entry that is a link into the tree, with a node and a readlink in it: 125, neither runs', async () => {
    const marks = tempDir()
    const link = join(tempDir(), 'linked-bin')
    const c = await cell({ env: [['NOWAIT', '1'], ['PATH', `${link}:${dirname(process.execPath)}:/usr/bin:/bin`]] })
    const T = dirname(c.O)
    marker(join(T, 'bin', 'node'), 'node', marks, process.execPath)
    marker(join(T, 'bin', 'readlink'), 'readlink', marks, '/usr/bin/readlink')
    symlinkSync(join(T, 'bin'), link)
    const res = await c.start().done
    expect(res.code).toBe(125)
    // (round 5: the PATH folder's REAL path is refused first, before node is looked for)
    expect(res.stderr).toMatch(/dvitest: target not ready: the PATH has a folder in the folder of the runs, the git cache or the state folder \(\S+\/linked-bin is /)
    expect(marksOf(marks, 'node')).toEqual([])
    expect(marksOf(marks, 'readlink')).toEqual([])
    expect(claims(c.b)).toEqual([])
  })
  it('git, tar, mkdir, mktemp, head, sleep, rm and readlink first on the PATH (not in the tree): never run outside; the run works', async () => {
    const marks = tempDir()
    const plant = join(tempDir(), 'bin')
    for (const n of ['git', 'tar', 'mkdir', 'mktemp', 'head', 'sleep', 'rm', 'rmdir', 'readlink', 'date']) {
      const real = execFileSync('/bin/sh', ['-c', `PATH=/usr/bin:/bin command -v ${n}`], { encoding: 'utf8' }).trim()
      marker(join(plant, n), n, marks, real)
    }
    const c = await cell({ env: [['NOWAIT', '1'], ['PATH', `${plant}:${dirname(process.execPath)}:/usr/bin:/bin`]], history: gitCache('r1') })
    const res = await c.start().done
    expect(res.code, res.stderr).toBe(0)
    for (const n of ['git', 'tar', 'mkdir', 'mktemp', 'head', 'sleep', 'rm', 'rmdir', 'readlink', 'date']) expect(marksOf(marks, n), n).not.toContain('outside')
    // CONTROL: called by its bare name with that PATH, the plant runs
    spawnSync('/bin/sh', ['-c', 'tar --version'], { env: { PATH: `${plant}:/usr/bin:/bin` } })
    expect(marksOf(marks, 'tar')).toContain('outside')
  })
})

describe("R5: THE RUN'S REAL CGROUP is read outside the wrap and proved not writable inside", () => {
  it('a cgroup namespace (inside, /proc/self/cgroup says `/`) with the real scope folder writable: 125, no claim', async () => {
    const c = await cell({ wrap: stubWrapper('cgns').words })
    const res = await c.start().done
    expect(res.code).toBe(125)
    expect(res.stderr).toMatch(/dvitest: target not ready: the wrap line does not hide the cgroup folder of the run \(\S+\/cgroupfs\/dvt-r1-\d+\.scope/)
    expect(claims(c.b)).toEqual([])
  })
})

describe('R6: THE SCOPE IS STOPPED UNTIL ITS CGROUP IS EMPTY', () => {
  it('a TERM to the script alone (not its group) while a test hangs: the scope is stopped and empty within 5 s', async () => {
    const c = await cell()
    const r = c.start()
    await waitFor(() => existsSync(join(c.O, 'argv')), 15_000, 'the tests run')
    const t0 = Date.now()
    process.kill(r.pid, 'SIGTERM')
    await waitFor(() => !c.sd.populated(c.unit()), 5000, 'the scope to be empty')
    expect(Date.now() - t0).toBeLessThan(5000)
    expect(stops(c.sd).length).toBeGreaterThanOrEqual(1)
  })
  it('no bus (every systemctl call fails) and a leaked child: not reported clean, one line', async () => {
    const c = await cell({ env: [['LEAK', '1'], ['NOWAIT', '1']], fake: { DVT_FAKE_BUSERR: '1' } })
    const res = await c.start().done
    leaks.push(Number(readFileSync(join(c.O, 'leak.pid'), 'utf8')))
    expect(res.stderr).toContain(`dvitest: the run's scope ${c.unit()}.scope could not be stopped`)
  })
  it('a stop that leaves the scope deactivating for 1.5 s: the script waits until it is empty, no line', async () => {
    const c = await cell({ env: [['LEAK', '1'], ['NOWAIT', '1']], fake: { DVT_FAKE_STOPDELAY_MS: '1500' } })
    const res = await c.start().done
    leaks.push(Number(readFileSync(join(c.O, 'leak.pid'), 'utf8')))
    expect(c.sd.populated(c.unit()), 'empty when the script ends').toBe(false)
    expect(res.stderr).not.toContain('could not be stopped')
  })
})

describe('R7: A MEMORY KILL is read from the cgroup (memory.events), whatever the unit result says', () => {
  it('oom_kill 1 with the result success, and the install fails: not 125, the result carries slot-oom', async () => {
    const c = await cell({ install: 'exit 137', fake: { DVT_FAKE_OOMKILL: '1' } })
    const res = await c.start().done
    expect(res.code).not.toBe(125)
    expect(res.files.get('slot-oom')?.toString()).toBe('1024\n')
  })
})

describe('R8: {run} IN A WRAP WORD is the run folder', () => {
  it("the word reaches the wrap program as the run folder's path; a folder with a space and a quote stays one word", async () => {
    const w = stubWrapper()
    const c = await cell({ wrap: [...w.words, '--dvt-word={run}', '--dvt-word=--bind={run}/x'], env: [['NOWAIT', '1']], runDir: "a b'c" })
    const res = await c.start().done
    expect(res.code, res.stderr).toBe(0)
    const P = dirname(dirname(c.O))
    const got = readFileSync(w.wordsFile, 'utf8').split('\n').filter(Boolean)
    expect(got.length).toBeGreaterThanOrEqual(4)
    for (let i = 0; i < got.length; i += 2) {
      expect(got[i]).toBe(realpathSync(P))
      expect(got[i + 1]).toBe(`--bind=${realpathSync(P)}/x`)
    }
  })
})

describe('round 3, P1-A: EVERY MOUNT of the git cache is read-only in the wrap (its mount table)', () => {
  it('the cache read-only, a writable mount at its refs: 125, no claim', async () => {
    const g = gitCache('r1')
    const c = await cell({ wrap: stubWrapper('cachenested').words, history: g })
    const res = await c.start().done
    expect(res.code).toBe(125)
    expect(res.stderr).toContain(`dvitest: target not ready: the wrap line does not hide the git cache of the target (${g.G}: a writable mount at ${g.G}/refs)`)
    expect(claims(c.b)).toEqual([])
  })
  it('a second, writable view of the cache folder elsewhere: 125, no claim', async () => {
    const g = gitCache('r1')
    const c = await cell({ wrap: stubWrapper('cachesecond').words, history: g })
    const res = await c.start().done
    expect(res.code).toBe(125)
    expect(res.stderr).toContain(`dvitest: target not ready: the wrap line does not hide the git cache of the target (${g.G}: a writable mount at /elsewhere)`)
    expect(claims(c.b)).toEqual([])
  })
  it('no mount table in the wrap: 125, no claim', async () => {
    const c = await cell({ wrap: stubWrapper('nomountinfo').words, history: gitCache('r1') })
    const res = await c.start().done
    expect(res.code).toBe(125)
    expect(res.stderr).toMatch(/dvitest: target not ready: the wrap line does not hide the git cache of the target \(the mount table \S+ cannot be read\)/)
    expect(claims(c.b)).toEqual([])
  })
  it('CONTROL: the whole cache read-only (the run folder writable, on the same device): claim, the run works', async () => {
    const c = await cell({ env: [['NOWAIT', '1']], history: gitCache('r1') })
    const res = await c.start().done
    expect(res.code, res.stderr).toBe(0)
    expect(claims(c.b)).toHaveLength(1)
  })
})

/** A program that works only when it is called by the name `name` (a version manager's shim, a
 *  multi-call binary): `<dir>/multi`, with `<dir>/<name>` a link to it. It runs `real`. */
function shim(name: string, real: string): string {
  const dir = tempDir()
  writeFileSync(join(dir, 'multi'), `#!/bin/bash\n[ "\${0##*/}" = ${name} ] || { echo "called as $0" >&2; exit 99; }\nexec '${real}' "$@"\n`)
  chmodSync(join(dir, 'multi'), 0o755)
  symlinkSync(join(dir, 'multi'), join(dir, name))
  return dir
}

describe('round 3, P2-1: a program runs by the path it was found at; its real path is checked', () => {
  it('node on the PATH is a link to a shim that needs its name: the claim and the tests run', async () => {
    const dir = shim('node', process.execPath)
    const c = await cell({ env: [['NOWAIT', '1'], ['PATH', `${dir}:/usr/bin:/bin`]] })
    const res = await c.start().done
    expect(res.code, res.stderr).toBe(0)
    expect(claims(c.b)).toHaveLength(1)
    expect(existsSync(join(c.O, 'done'))).toBe(true)
  })
  it('CONTROL: node on the PATH is a link whose real file is in the tree: 125, the plant never runs', async () => {
    const marks = tempDir()
    const dir = tempDir()
    const c = await cell({ env: [['NOWAIT', '1'], ['PATH', `${dir}:/usr/bin:/bin`]] })
    marker(join(dirname(c.O), 'bin', 'realnode'), 'node', marks, process.execPath)
    symlinkSync(join(dirname(c.O), 'bin', 'realnode'), join(dir, 'node'))
    const res = await c.start().done
    expect(res.code).toBe(125)
    expect(res.stderr).toMatch(/dvitest: target not ready: node is in the run's folders/)
    expect(marksOf(marks, 'node')).toEqual([])
  })
  it("sh in the system's folders is a link to a multi-call program that needs its name: the run works", async () => {
    const c = await cell({ env: [['NOWAIT', '1']], sysFirst: shim('sh', '/bin/sh') })
    const res = await c.start().done
    expect(res.code, res.stderr).toBe(0)
    expect(claims(c.b)).toHaveLength(1)
  })
  it("CONTROL: sh in the system's folders is a link whose real file is in the tree: 125, the plant never runs", async () => {
    const marks = tempDir()
    const dir = tempDir()
    const c = await cell({ env: [['NOWAIT', '1']], sysFirst: dir })
    marker(join(dirname(c.O), 'bin', 'realsh'), 'sh', marks, '/bin/sh')
    symlinkSync(join(dirname(c.O), 'bin', 'realsh'), join(dir, 'sh'))
    const res = await c.start().done
    expect(res.code).toBe(125)
    expect(res.stderr).toMatch(/dvitest: target not ready: sh is in the run's folders/)
    expect(marksOf(marks, 'sh')).toEqual([])
  })
})

describe('round 3, P2-2: a scope that cannot be shown empty is a mark (the target is parked there)', () => {
  it('a leaked child and no bus: one line and `slot-unstopped` in the result; the run keeps its exit code', async () => {
    const c = await cell({ env: [['LEAK', '1'], ['NOWAIT', '1'], ['RC', '3']], fake: { DVT_FAKE_BUSERR: '1' } })
    const res = await c.start().done
    leaks.push(Number(readFileSync(join(c.O, 'leak.pid'), 'utf8')))
    expect(res.stderr).toContain(`dvitest: the run's scope ${c.unit()}.scope could not be stopped`)
    expect(res.files.get('slot-unstopped')?.toString()).toBe(`${c.unit()}.scope\n`)
    expect(res.files.get('rc')?.toString()).toBe('3\n')
  })
  it('CONTROL: a clean stop: no mark', async () => {
    const c = await cell({ env: [['LEAK', '1'], ['NOWAIT', '1']] })
    const res = await c.start().done
    expect(res.files.has('slot-unstopped')).toBe(false)
  })
})

describe('round 3, P2-3: a child that ignores TERM is killed TimeoutStopSec after the stop', () => {
  it('the lease bound with a TERM-ignoring child: the scope is empty within the bound + 10 s + 4 s', async () => {
    const c = await cell({ slot: { leaseMaxMs: 2000 }, env: [['HARDLEAK', '1']] })
    const t0 = Date.now()
    c.start()
    await waitFor(() => existsSync(join(c.O, 'leak.pid')), 15_000, 'the child starts')
    leaks.push(Number(readFileSync(join(c.O, 'leak.pid'), 'utf8')))
    await waitFor(() => !c.sd.populated(c.unit()), 16_000, 'the scope to be empty')
    expect(Date.now() - t0).toBeLessThan(16_000)
  }, 40_000)
  it('CONTROL: TimeoutStopSec ignored (the default 90 s): the scope is still populated then', async () => {
    const c = await cell({ slot: { leaseMaxMs: 2000 }, env: [['HARDLEAK', '1']], fake: { DVT_FAKE_NOTIMEOUTSTOP: '1' } })
    const t0 = Date.now()
    c.start()
    await waitFor(() => existsSync(join(c.O, 'leak.pid')), 15_000, 'the child starts')
    leaks.push(Number(readFileSync(join(c.O, 'leak.pid'), 'utf8')))
    await sleep(16_000 - (Date.now() - t0))
    expect(c.sd.populated(c.unit())).toBe(true)
    c.sd.killAll()
  }, 40_000)
})

describe('round 3, P2-6: a TERM while systemd-run is still making the scope never leaves a late claim', () => {
  it('TERM to the script alone while the scope is late (its script already open): no claim ever', async () => {
    const c = await cell({ env: [['NOWAIT', '1']], fake: { DVT_FAKE_DELAY_MS: '2500', DVT_FAKE_EARLYOPEN: '1' } })
    const r = c.start()
    // THE STATE, not a time: systemd-run has started and holds the scope's script
    await waitFor(() => existsSync(join(c.sd.dir, 'early-open')), 10_000, 'systemd-run started')
    expect(c.sd.calls().some((x) => x.line.startsWith('run ')), 'the scope is not made yet').toBe(false)
    process.kill(r.pid, 'SIGTERM')
    await r.done
    // the late scope IS made, its script runs, and the scope ends with no claim
    await waitFor(() => c.sd.calls().some((x) => x.line.startsWith('run ')), 10_000, 'the late scope')
    const unit = /--unit (\S+)/.exec(c.sd.calls().find((x) => x.line.startsWith('run '))!.line)![1]!
    await waitFor(() => existsSync(join(c.sd.dir, `${unit}.pgid`)) && !c.sd.populated(unit), 10_000, 'the late scope ends')
    expect(claims(c.b)).toEqual([])
  }, 30_000)
  it('CONTROL: no TERM: the late scope claims', async () => {
    const c = await cell({ env: [['NOWAIT', '1']], fake: { DVT_FAKE_DELAY_MS: '2500', DVT_FAKE_EARLYOPEN: '1' } })
    const res = await c.start().done
    expect(res.code, res.stderr).toBe(0)
    expect(claims(c.b)).toHaveLength(1)
  }, 20_000)
})

describe('round 3, P3', () => {
  it('a wrap-only target: an install that writes a tar to fd 3 does not change rc or top', async () => {
    const fake = tempDir()
    writeFileSync(join(fake, 'rc'), '0\n')
    writeFileSync(join(fake, 'top'), '/canary\n')
    const c = await cell({ slot: null, env: [['NOWAIT', '1'], ['RC', '3']], install: `tar -cf - -C '${fake}' rc top >&3; true` })
    const res = await c.start().done
    expect(res.files.get('rc')?.toString()).toBe('3\n')
    expect(res.files.get('top')?.toString()).not.toBe('/canary\n')
  })
  it('a not-ready that comes before the scope (a PATH with an empty entry): no state folder is left', async () => {
    const tmp = tempDir()
    const c = await cell({ env: [['PATH', '/usr/bin::/bin']], fake: { TMPDIR: tmp } })
    const res = await c.start().done
    expect(res.code).toBe(125)
    expect(readdirSync(tmp)).toEqual([])
  })
  it("the run's own tar is bounded by the client's entry bound (one constant)", () => {
    const script = targetScript({ run: 'r1', up: '.', history: null, requires: {}, install: undefined, env: [], localTop: '/l', command: ['node', 'vitest'], wrap: ['/usr/bin/bwrap'] })
    expect(script).toContain(`-c ${MAX_ENTRY_BYTES} `)
  })
  it("the README's git cache paths are the code's", () => {
    const readme = readFileSync(join(import.meta.dirname, '..', 'README.md'), 'utf8')
    expect(readme).toContain('`~/.dvitest/git/<key>.git`')
    expect(readme).toContain('`/work/caches/dvitest/git/<key>.git`')
    expect(readme).not.toContain('.dvitest-git')
  })
})

describe("round 3, the broker's 120 s: nothing but the cgroup read and a bounded wall check between the scope and the claim", () => {
  it('a wall check that never answers: 125 within its bound (2 s, then 5 s to kill), no claim, one line', async () => {
    const c = await cell({ wrap: stubWrapper('hang').words, wallBoundS: 2 })
    const t0 = Date.now()
    const res = await c.start().done
    expect(res.code).toBe(125)
    expect(Date.now() - t0).toBeLessThan(9000)
    expect(res.stderr).toContain('dvitest: target not ready: the wall check did not answer in 2 s')
    expect(claims(c.b)).toEqual([])
  }, 30_000)
  it('the order: when the claim is sent, the wall check is the only thing that ran in the wrap, and no systemd call came after the scope', async () => {
    const w = stubWrapper()
    const c = await cell({ wrap: w.words, broker: { claim: 'busy full' }, install: ': > "$O/installed"', requires: { node: process.versions.node.split('.')[0]! } })
    const res = await c.start().done
    expect(res.code).toBe(125)
    expect(claims(c.b)).toHaveLength(1)
    expect(wrapped(w.log)).toHaveLength(1)
    expect(wrapped(w.log)[0]).toMatch(/ dvitest-wall /)
    const calls = c.sd.calls()
    const made = calls.findIndex((x) => x.line.startsWith('cmd '))
    expect(calls.slice(made + 1).filter((x) => x.at <= claims(c.b)[0]!.at)).toEqual([])
  })
  it("CONTROL: granted: the claim is sent, and the run's steps follow it in the wrap", async () => {
    const w = stubWrapper()
    const c = await cell({ wrap: w.words, env: [['NOWAIT', '1']] })
    expect((await c.start().done).code).toBe(0)
    expect(claims(c.b)).toHaveLength(1)
    expect(wrapped(w.log).length).toBeGreaterThan(1)
  })
  it('the wall check runs under `timeout -k 5 <bound>` from the fixed PATH (60 s by default)', () => {
    const script = targetScript({ run: 'r1', up: '.', history: null, requires: {}, install: undefined, env: [], localTop: '/l', command: ['node', 'vitest'], wrap: ['/usr/bin/bwrap'], slot: { socket: '/run/example/b.sock', cpus: 2, memoryMiB: 1024, leaseMaxMs: 60_000 } })
    // (round 6: through DVT_DFL, which gives what it starts the default SIGPIPE)
    expect(script).toMatch(/w=\$\(set -f; DVT_DFL "\$DVT_TIMEOUT" -k 5 60 /)
  })
})

/** A node of the target's PATH that notes, per call, whether it ran in the wrap, its working folder
 *  and the first `.tool-versions` it finds from there up (as a version manager's shim reads it). */
function cwdNode(): { dir: string; log: string } {
  const dir = tempDir()
  const log = join(dir, 'calls')
  writeFileSync(
    join(dir, 'node'),
    `#!/bin/bash\nd=$(pwd -P); x=$d; tv=\nwhile :; do if [ -f "$x/.tool-versions" ]; then tv=$(cat "$x/.tool-versions"); break; fi; [ -z "$x" ] || [ "$x" = / ] && break; x=\${x%/*}; done\nprintf '%s|%s|%s\\n' "\${DVT_STUB_INSIDE:-0}" "$d" "$tv" >> ${JSON.stringify(log)}\nexec ${JSON.stringify(process.execPath)} "$@"\n`,
  )
  chmodSync(join(dir, 'node'), 0o755)
  return { dir, log }
}
const nodeCalls = (log: string) => (existsSync(log) ? readFileSync(log, 'utf8').split('\n').filter(Boolean).map((l) => { const [inside, cwd, tv] = l.split('|'); return { inside: inside === '1', cwd: cwd!, tv: tv ?? '' } }) : [])

describe('round 4, P1-1: every program outside the wrap runs in a folder the run cannot write', () => {
  it("node outside the wrap (the claim) runs in `/`, never in the run's folders, and a planted .tool-versions never reaches it; no node makes the proof", async () => {
    const n = cwdNode()
    const c = await cell({ env: [['PATH', `${n.dir}:/usr/bin:/bin`], ['NOWAIT', '1']], sub: 'pkg' })
    const T = dirname(c.O)
    writeFileSync(join(T, '.tool-versions'), 'nodejs 0.0.1-planted\n')
    writeFileSync(join(T, 'pkg', '.tool-versions'), 'nodejs 0.0.2-planted\n')
    const res = await c.start().done
    expect(res.code, res.stderr).toBe(0)
    expect(claims(c.b)).toHaveLength(1)
    const outside = nodeCalls(n.log).filter((x) => !x.inside)
    // the claim helper only: the proof is made without node
    expect(outside).toHaveLength(1)
    const runsRoot = dirname(dirname(T))
    for (const x of outside) {
      expect(`${x.cwd}/`.startsWith(`${runsRoot}/`), x.cwd).toBe(false)
      expect(x.tv).not.toMatch(/planted/)
    }
  })
  it('CONTROL: the install and the tests still run in the folder the run started in ($T/<rel>), in the wrap', async () => {
    const c = await cell({ env: [['NOWAIT', '1']], sub: 'pkg', install: 'pwd -P > "$O/install-cwd"' })
    const res = await c.start().done
    expect(res.code, res.stderr).toBe(0)
    expect(readFileSync(join(c.O, 'install-cwd'), 'utf8').trim()).toBe(join(dirname(c.O), 'pkg'))
  })
})

describe('round 4, P1-2 (the same rule in the script): no PATH folder in the folder of the runs', () => {
  it("a PATH folder in another run's folder, with a node that links to a trusted one: 125, no claim", async () => {
    const c = await cell({
      env: [['NOWAIT', '1']],
      envFor: (root) => {
        mkdirSync(join(root, 'other-run', 'bin'), { recursive: true })
        symlinkSync(process.execPath, join(root, 'other-run', 'bin', 'node'))
        return [['PATH', `${join(root, 'other-run', 'bin')}:/usr/bin:/bin`]]
      },
    })
    const res = await c.start().done
    expect(res.code).toBe(125)
    expect(res.stderr).toContain('the folder of the runs')
    expect(claims(c.b)).toEqual([])
  })
})

describe('round 4, P1-3: every view of the cache, from the outside mount table, is read-only in the wrap; so are the folders of node', () => {
  const objectsTable = (G: string) => {
    const f = join(tempDir(), 'mountinfo')
    writeFileSync(f, `1 0 8:1 / / rw,relatime - ext4 /dev/sda1 rw\n9 1 8:2 /objs ${G}/objects rw,relatime - ext4 /dev/sdb1 rw\n`)
    return f
  }
  it("the cache's objects on a second device, read-only at their place but writable at another path in the wrap: 125, no claim", async () => {
    const cache = gitCache('r1')
    const c = await cell({ history: cache, wrap: stubWrapper('cacheobjects').words, mountInfo: objectsTable(cache.G), env: [['NOWAIT', '1']] })
    const res = await c.start().done
    expect(res.code, res.stderr).toBe(125)
    expect(res.stderr).toContain('/elsewhere')
    expect(claims(c.b)).toEqual([])
  })
  it('CONTROL: every view of that device read-only: claim', async () => {
    const cache = gitCache('r1')
    const c = await cell({ history: cache, wrap: stubWrapper('cacheobjectsro').words, mountInfo: objectsTable(cache.G), env: [['NOWAIT', '1']] })
    const res = await c.start().done
    expect(res.code, res.stderr).toBe(0)
    expect(claims(c.b)).toHaveLength(1)
  })
  it('an outside mount table it cannot read: 125, no claim', async () => {
    const cache = gitCache('r1')
    const c = await cell({ history: cache, mountInfo: join(tempDir(), 'none'), env: [['NOWAIT', '1']] })
    const res = await c.start().done
    expect(res.code).toBe(125)
    expect(res.stderr).toContain('the mount table')
    expect(claims(c.b)).toEqual([])
  })
  it("node's folder writable in the wrap: 125, no claim (CONTROL: the other cells, where the wrap hides it)", async () => {
    const shim = tempDir()
    symlinkSync(process.execPath, join(shim, 'node'))
    const c = await cell({ wrap: stubWrapper('nodewritable').words, env: [['PATH', `${shim}:/usr/bin:/bin`], ['NOWAIT', '1']] })
    const res = await c.start().done
    expect(res.code).toBe(125)
    expect(res.stderr).toContain('the folder of node')
    expect(claims(c.b)).toEqual([])
  })
  it("only the folder node was FOUND in writable (a link to node elsewhere): 125, it names that folder", async () => {
    const shim = realpathSync(tempDir())
    symlinkSync(process.execPath, join(shim, 'node'))
    const c = await cell({ wrap: stubWrapper('nodewritable', shim).words, env: [['PATH', `${shim}:/usr/bin:/bin`], ['NOWAIT', '1']] })
    const res = await c.start().done
    expect(res.code).toBe(125)
    expect(res.stderr).toContain(`the folder of node (${shim}`)
    expect(claims(c.b)).toEqual([])
  })
  it("only node's REAL folder writable (the found one is a link elsewhere): 125, it names that folder", async () => {
    const shim = realpathSync(tempDir())
    symlinkSync(process.execPath, join(shim, 'node'))
    const real = dirname(realpathSync(process.execPath))
    const c = await cell({ wrap: stubWrapper('nodewritable', real).words, env: [['PATH', `${shim}:/usr/bin:/bin`], ['NOWAIT', '1']] })
    const res = await c.start().done
    expect(res.code).toBe(125)
    expect(res.stderr).toContain(`the folder of node (${real}`)
    expect(claims(c.b)).toEqual([])
  })
})

describe('round 4, P2-3: the scope counts as stopped only once its cgroup is SEEN empty', () => {
  it("a cgroup folder it cannot read counts as not empty: the line and the mark", async () => {
    const c = await cell({ noStop: true })
    const r = c.start()
    await waitFor(() => existsSync(join(c.O, 'argv')), 10_000, 'the tests')
    const cg = join(c.sd.cgroupFs, `${c.unit()}.scope`)
    chmodSync(cg, 0o000)
    try {
      c.go()
      const res = await r.done
      expect(res.stderr).toContain('could not be stopped')
      expect(res.files.get('slot-unstopped')?.toString()).toBe(`${c.unit()}.scope\n`)
    } finally {
      chmodSync(cg, 0o755)
    }
  }, 30_000)
  it('CONTROL: a cgroup folder that is gone (its parent lists it no more) counts as empty: no line, no mark', async () => {
    const c = await cell({})
    const r = c.start()
    await waitFor(() => existsSync(join(c.O, 'argv')), 10_000, 'the tests')
    const cg = join(c.sd.cgroupFs, `${c.unit()}.scope`)
    renameSync(cg, `${cg}.gone`)
    c.go()
    const res = await r.done
    expect(res.stderr).not.toContain('could not be stopped')
    expect(res.files.has('slot-unstopped')).toBe(false)
  }, 30_000)
  it('a TERM during the stop loop does not skip its checks: the scope that will not stop still gets its line', async () => {
    const c = await cell({ noStop: true, env: [['LEAK', '1']] })
    const r = c.start()
    await waitFor(() => existsSync(join(c.O, 'argv')), 10_000, 'the tests')
    c.go()
    await waitFor(() => stops(c.sd).length >= 1, 10_000, 'the first stop')
    process.kill(r.pid, 'SIGTERM')
    const res = await r.done
    expect(res.stderr).toContain('could not be stopped')
  }, 40_000)
  // bash 4 and newer (a target's; not macOS's 3.2) apply a FUNCTION CALL's redirection in the script
  // itself: a TERM whose trap exits inside `sctl stop … >/dev/null 2>&1` starts the clean-up on exit
  // with that redirection still in place
  it('a TERM while a stop call runs (its output sent nowhere): the clean-up on exit still says the scope could not be stopped', async () => {
    const c = await cell({ noStop: true, env: [['LEAK', '1']], fake: { DVT_FAKE_STOPHOLD_MS: '1500' }, bash: newBash() })
    const r = c.start()
    await waitFor(() => existsSync(join(c.O, 'argv')), 10_000, 'the tests')
    c.go()
    await waitFor(() => stops(c.sd).length >= 1, 10_000, 'the first stop')
    process.kill(r.pid, 'SIGTERM')
    const res = await r.done
    expect(res.stderr).toContain('could not be stopped')
  }, 40_000)
  it('a second TERM, during the clean-up on exit, does not cut that short either', async () => {
    const c = await cell({ noStop: true, env: [['LEAK', '1']] })
    const r = c.start()
    await waitFor(() => existsSync(join(c.O, 'argv')), 10_000, 'the tests')
    c.go()
    await waitFor(() => stops(c.sd).length >= 1, 10_000, 'the first stop')
    process.kill(r.pid, 'SIGTERM')
    // the clean-up on exit runs its own stop loop: a TERM in it
    const at = stops(c.sd).length
    await waitFor(() => stops(c.sd).length >= at + 2, 10_000, 'the stop loop on exit')
    process.kill(r.pid, 'SIGTERM')
    const res = await r.done
    expect(res.stderr).toContain('could not be stopped')
  }, 40_000)
  it('CONTROL: a TERM during the stop loop of a scope that stops late: the script waits until it is empty', async () => {
    const c = await cell({ env: [['LEAK', '1']], fake: { DVT_FAKE_STOPDELAY_MS: '2500' } })
    const r = c.start()
    await waitFor(() => existsSync(join(c.O, 'argv')), 10_000, 'the tests')
    const unit = c.unit()
    c.go()
    await waitFor(() => stops(c.sd).length >= 1, 10_000, 'the first stop')
    process.kill(r.pid, 'SIGTERM')
    // the script's own end (its output may stay open in the fake's systemd-run until the group goes)
    await waitFor(() => !alive(r.pid), 20_000, 'the script ends')
    expect(c.sd.populated(unit), 'empty when the script ended').toBe(false)
    const res = await r.done
    expect(res.stderr).not.toContain('could not be stopped')
  }, 40_000)
  it('systemd-run fails after the scope was made, and a stray process holds it with no bus: 125, and the mark still comes back', async () => {
    const c = await cell({ fake: { DVT_FAKE_NOEXEC: '1', DVT_FAKE_BUSERR: '1' } })
    const res = await c.start().done
    expect(res.code).toBe(125)
    expect(res.stderr).toContain('could not be stopped')
    expect(res.files.get('slot-unstopped')?.toString()).toMatch(/^dvt-r1-\d+\.scope\n$/)
  }, 40_000)
  it('CONTROL: the same with a working stop: 125, no mark', async () => {
    const c = await cell({ fake: { DVT_FAKE_NOEXEC: '1' } })
    const res = await c.start().done
    expect(res.code).toBe(125)
    expect(res.files.has('slot-unstopped')).toBe(false)
  }, 40_000)
})

describe('round 4, the cleanup order and the fake timeout', () => {
  /** A git of the system's folders that notes each call in the fake's log, then runs the real git. */
  const gitShim = () => {
    const dir = tempDir()
    const real = execFileSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).trim()
    writeFileSync(join(dir, 'git'), `#!/bin/bash\nprintf '%s000 git %s\\n' "$(date +%s)" "$*" >> "$DVT_FAKE_SYSTEMD/log"\nexec ${JSON.stringify(real)} "$@"\n`)
    chmodSync(join(dir, 'git'), 0o755)
    return dir
  }
  it("a TERM while the tests run: the scope is stopped BEFORE the run's refs are removed", async () => {
    const cache = gitCache('r1')
    const c = await cell({ history: cache, sysFirst: gitShim() })
    const r = c.start()
    await waitFor(() => existsSync(join(c.O, 'argv')), 10_000, 'the tests')
    process.kill(r.pid, 'SIGTERM')
    await r.done
    const lines = c.sd.calls().map((x) => x.line)
    const stop = lines.findIndex((l) => l.startsWith('stop '))
    const refs = lines.findIndex((l) => l.startsWith('git ') && l.includes('update-ref -d refs/dvitest/r1/head'))
    expect(stop, lines.join('\n')).toBeGreaterThanOrEqual(0)
    expect(refs, lines.join('\n')).toBeGreaterThan(stop)
  }, 30_000)
  it("the fake timeout exits 137 when its -k KILL ends the command, as GNU timeout does", () => {
    const sd = fakeSystemd(tempDir())
    const r = spawnSync(join(sd.bin, 'timeout'), ['-k', '1', '1', 'bash', '-c', 'trap "" TERM; sleep 5'], { encoding: 'utf8' })
    expect(r.status).toBe(137)
  }, 15_000)
  it('CONTROL: a command that ends at the TERM: 124', () => {
    const sd = fakeSystemd(tempDir())
    const r = spawnSync(join(sd.bin, 'timeout'), ['-k', '1', '1', 'sleep', '5'], { encoding: 'utf8' })
    expect(r.status).toBe(124)
  }, 15_000)
})

describe('round 5, P1-2 (b): nothing of the folder of the runs but the run\'s own folder is seen in the wrap', () => {
  const others = (root: string): [string, string][] => {
    mkdirSync(join(root, 'other-run'))
    writeFileSync(join(root, 'r0.sh'), 'echo other\n')
    return []
  }
  it('a wrap that shows the folder of the runs (another run, a script beside it): 125, no claim, the line names that folder', async () => {
    const c = await cell({ wrap: stubWrapper('runsvisible').words, env: [['NOWAIT', '1']], envFor: others })
    const res = await c.start().done
    expect(res.code).toBe(125)
    expect(res.stderr).toContain(`the wrap line does not hide the folder of the runs (${realpathSync(dirname(dirname(dirname(c.O))))}/`)
    expect(claims(c.b)).toEqual([])
  })
  it('CONTROL: a wrap that shows only the run\'s own folder there: claim', async () => {
    const c = await cell({ wrap: stubWrapper('hide').words, env: [['NOWAIT', '1']], envFor: others })
    expect((await c.start().done).code).toBe(0)
    expect(claims(c.b)).toHaveLength(1)
  })
})

describe('round 5, P1-3: a PATH folder whose REAL path is in the folder of the runs', () => {
  it('a PATH folder spelled outside, a link into another run\'s folder, whose node links to a trusted node: 125, no claim', async () => {
    const c = await cell({
      env: [['NOWAIT', '1']],
      envFor: (root) => {
        mkdirSync(join(root, 'other-run', 'bin'), { recursive: true })
        symlinkSync(process.execPath, join(root, 'other-run', 'bin', 'node'))
        const link = join(tempDir(), 'bin')
        symlinkSync(join(root, 'other-run', 'bin'), link)
        return [['PATH', `${link}:/usr/bin:/bin`]]
      },
    })
    const res = await c.start().done
    expect(res.code).toBe(125)
    expect(res.stderr).toContain('the folder of the runs')
    expect(claims(c.b)).toEqual([])
  })
  it('CONTROL: a PATH folder that is a link to a trusted folder: claim', async () => {
    const real = tempDir()
    symlinkSync(process.execPath, join(real, 'node'))
    const link = join(tempDir(), 'bin')
    symlinkSync(real, link)
    const c = await cell({ env: [['NOWAIT', '1'], ['PATH', `${link}:/usr/bin:/bin`]] })
    expect((await c.start().done).code).toBe(0)
    expect(claims(c.b)).toHaveLength(1)
  })
})

describe('round 5, P3: the clean-up on exit survives a closed stderr', () => {
  it('stderr closed, a scope that will not stop, a TERM: the run\'s refs are still removed and the state folder goes', async () => {
    const cache = gitCache('r1')
    const c = await cell({ history: cache, noStop: true, env: [['LEAK', '1']] })
    const r = c.start()
    await waitFor(() => existsSync(join(c.O, 'argv')), 10_000, 'the tests')
    const cmd = c.sd.calls().find((x) => x.line.startsWith('cmd '))!.line
    const S = dirname(cmd.split(' ').pop()!)
    expect(existsSync(S)).toBe(true)
    r.closeErr()
    process.kill(r.pid, 'SIGTERM')
    await waitFor(() => !alive(r.pid), 30_000, 'the script ends')
    expect(cacheRefs(cache.G)).not.toContain('refs/dvitest/r1/head')
    expect(existsSync(S), 'the state folder').toBe(false)
  }, 45_000)
})

describe('round 5, P1-2 (a): the launch folder the launcher names is in the wall check', () => {
  it('DVT_LAUNCH set: the wall line proves it hidden (`e:launch:<folder>`)', async () => {
    const launch = tempDir()
    const w = stubWrapper()
    const c = await cell({ wrap: w.words, env: [['NOWAIT', '1']], fake: { DVT_LAUNCH: launch } })
    expect((await c.start().done).code).toBe(0)
    expect(wrapped(w.log)[0]).toContain(` e:launch:${launch} `)
  })
  it('CONTROL: none set (a target whose launcher has none): no such item', async () => {
    const w = stubWrapper()
    const c = await cell({ wrap: w.words, env: [['NOWAIT', '1']] })
    expect((await c.start().done).code).toBe(0)
    expect(wrapped(w.log)[0]).not.toContain('e:launch:')
  })
})

describe('round 5, P1-1 and P1-2 (a): the ssh launcher of a wrapped run', () => {
  /** A run through the real ssh transport and the fake ssh: a stage with `files`, a run whose tests
   *  note their folder in `marks` (or run `command`), wrapped unless `plain`; the session's own rc
   *  file (`rc`, sourced by the fake's login shell before it runs the command), more FAKE_* `vars`,
   *  `before(home)` to plant files in the target's home first, and `abort(marks)`: a Ctrl-C once it
   *  says yes. */
  const viaSsh = async (
    o: {
      files?: Record<string, string>
      rc?: (tree: string) => string
      install?: string
      plain?: boolean
      vars?: Record<string, string>
      command?: string
      before?: (home: string) => void
      /** A Ctrl-C once it says yes (it sees the marks folder and the stderr so far). */
      abort?: (marks: string, err: string) => boolean
      ssh?: string[]
      /** Started before the run (the paths it will use); what it returns is awaited after it. */
      side?: (p: { home: string; tree: string; runDir: string; marks: string }) => () => Promise<void>
    } = {},
  ) => {
    const home = tempDir()
    const marks = tempDir()
    o.before?.(home)
    const stage = join(tempDir(), 'proj')
    mkdirSync(stage)
    writeFileSync(join(stage, 'a.txt'), 'a\n')
    for (const [name, body] of Object.entries(o.files ?? {})) {
      writeFileSync(join(stage, name), body)
      chmodSync(join(stage, name), 0o755)
    }
    const run = `${Date.now()}-1-wrapssh`
    const tree = join(home, 'dv-runs', run, 'proj')
    const w = stubWrapper()
    const command = (o.command ?? `pwd -P > '${marks}/cwd'`).replace(/MARKS/g, marks)
    const script = targetScript({ run, up: '.', history: null, requires: {}, install: o.install?.replace(/MARKS/g, marks), env: [['PATH', `${dirname(process.execPath)}:/usr/bin:/bin`]], localTop: '/local/top', command: ['bash', '-c', command], ...(o.plain === true ? {} : { wrap: w.words }), systemPath: hostSystem() })
    const rcFile = join(tempDir(), 'rc')
    writeFileSync(rcFile, o.rc?.(tree) ?? '')
    let err = ''
    const ctl = new AbortController()
    let abortedAt = 0
    const watch = o.abort === undefined ? undefined : setInterval(() => !ctl.signal.aborted && o.abort!(marks, err) && ((abortedAt = Date.now()), ctl.abort()), 20)
    const t0 = Date.now()
    const ended = o.side?.({ home, tree, runDir: join(home, 'dv-runs', run), marks })
    try {
      const r = await withFakeEnv({ FAKE_HOME: home, ...(o.rc === undefined ? {} : { FAKE_SSH_RC: rcFile }), ...o.vars }, () =>
        sshTransport().run({
          target: { name: 'box', transport: 'ssh', host: 'h', ssh: o.ssh ?? [fakeSsh()], ...(o.plain === true ? {} : { wrap: w.words }) },
          run,
          top: stage,
          cwd: stage,
          script,
          history: null,
          gitDir: '.dvitest/git/k.git',
          signal: ctl.signal,
          onStderr: (b: Buffer) => (err += b.toString()),
          answerMs: 30_000,
          send: { dir: stage, files: ['a.txt', ...Object.keys(o.files ?? {})] },
        } as TransportRun),
      )
      return { code: r.code, launched: r.launched, err, marks, tree, home, run, runDir: join(home, 'dv-runs', run), ms: Date.now() - t0, afterAbort: abortedAt === 0 ? -1 : Date.now() - abortedAt, wall: wrapped(w.log)[0] ?? '' }
    } finally {
      clearInterval(watch)
      await ended?.()
      // a folder of mode 000 left behind must not stop the fixtures' clean-up
      try {
        execFileSync('chmod', ['-R', 'u+rwx', home], { stdio: 'ignore' })
      } catch {
        /* nothing left */
      }
    }
  }
  const planted = (marks: string, name: string) => `#!/bin/sh\n: > '${marks}/${name}'\n`
  const inTree = (r: { home: string; tree: string }) => realpathSync(r.home) + r.tree.slice(r.home.length)
  it('a relative PATH entry with a `bash` planted in the tree, and BASH_ENV pointing into the tree: neither runs; the run reached its tests and passed', async () => {
    const marks0 = tempDir()
    const r = await viaSsh({
      files: { bash: `${planted(marks0, 'bash')}exec /bin/bash "$@"\n`, '.benv': planted(marks0, 'benv') },
      rc: (tree) => `export PATH=".:$PATH"\nexport BASH_ENV='${tree}/.benv'\ncd '${tree}' 2>/dev/null || true\n`,
    })
    expect(readdirSync(marks0), r.err).toEqual([])
    expect(r.code, r.err).toBe(0)
    expect(readFileSync(join(r.marks, 'cwd'), 'utf8').trim()).toBe(inTree(r))
  }, 60_000)
  it('CONTROL: the run works through the launcher, and the tests run in the tree', async () => {
    const r = await viaSsh()
    expect(r.code, r.err).toBe(0)
    expect(readFileSync(join(r.marks, 'cwd'), 'utf8').trim()).toBe(inTree(r))
  }, 60_000)
  it('the script is read from a launch folder outside the folder of the runs, which the wall check proves hidden, and goes at the end', async () => {
    const r = await viaSsh()
    expect(r.code, r.err).toBe(0)
    const m = / e:launch:(\S+) /.exec(r.wall)
    expect(m, r.wall).not.toBeNull()
    expect(m![1]!.startsWith(join(r.home, 'dv-runs'))).toBe(false)
    expect(existsSync(m![1]!), 'the launch folder goes').toBe(false)
  }, 60_000)
  it('the install writes the old script path (beside the run folder) with a line far past where bash reads: it never runs outside; the install ran and the run passed', async () => {
    const r = await viaSsh({ install: `{ head -c 2000000 /dev/zero | tr '\\0' '\\n'; echo ": > 'MARKS/outside'"; } > "$(cd "$O/../.." && pwd -P).sh" && : > 'MARKS/installed'` })
    expect(existsSync(join(r.marks, 'outside')), r.err).toBe(false)
    expect(existsSync(join(r.marks, 'installed')), 'the install reached the write').toBe(true)
    expect(r.code, r.err).toBe(0)
    expect(readFileSync(join(r.marks, 'cwd'), 'utf8').trim()).toBe(inTree(r))
  }, 60_000)

  // ROUND 6 (round 9: the clean-up is `rm -rf` only)
  const outsideFile = (mode: number) => {
    const f = join(tempDir(), 'outside')
    writeFileSync(f, 'k\n')
    chmodSync(f, mode)
    return f
  }
  for (const plain of [false, true]) {
    it(`round 9, S1: ${plain ? 'a plain run' : 'a wrapped run'} leaves a folder of mode 000 with a file and a link to a file outside in it: the run folder stays and is named, and the file outside keeps its mode and content`, async () => {
      const outside = outsideFile(0o600)
      const r = await viaSsh({ plain, install: `mkdir "$T/z" && : > "$T/z/f" && ln -s '${outside}' "$T/z/link" && chmod 000 "$T/z" && : > 'MARKS/locked'` })
      expect(existsSync(join(r.marks, 'locked')), r.err).toBe(true)
      expect(r.code, r.err).toBe(0)
      expect(existsSync(r.runDir), 'the run folder stays').toBe(true)
      expect(r.err).toContain(`dvitest: the run folder ${realpathSync(r.runDir)} could not be removed`)
      expect(statSync(outside).mode & 0o7777).toBe(0o600)
      expect(readFileSync(outside, 'utf8')).toBe('k\n')
    }, 60_000)
    it(`round 9, S1: ${plain ? 'a plain run' : 'a wrapped run'} leaves a link to a file outside: the file keeps its mode and content, and the run folder goes`, async () => {
      const outside = outsideFile(0o600)
      const r = await viaSsh({ plain, install: `ln -s '${outside}' "$T/link" && : > 'MARKS/linked'` })
      expect(existsSync(join(r.marks, 'linked')), r.err).toBe(true)
      expect(existsSync(r.runDir), 'the run folder').toBe(false)
      expect(statSync(outside).mode & 0o7777).toBe(0o600)
      expect(readFileSync(outside, 'utf8')).toBe('k\n')
    }, 60_000)
  }
  it('round 9, S1: the janitor: a run folder whose launcher lives stays; a dead launcher\'s goes; an empty pid file beside a fresh folder stays (the age rule), and beside one over an hour old goes; one rm cannot remove stays, named', async () => {
    let runs = ''
    const fresh = `${Date.now()}-9-fresh`
    const folder = (name: string, pid: string) => {
      mkdirSync(join(runs, name, 'proj'), { recursive: true })
      writeFileSync(join(runs, `${name}.pid`), pid)
    }
    const r = await viaSsh({
      before: (home) => {
        runs = join(home, 'dv-runs')
        mkdirSync(runs)
        writeFileSync(join(runs, '.dvitest-runs'), '')
        folder('1000-1-live', `${process.pid}\n`)
        folder('1000-2-dead', '2147483000\n')
        folder(fresh, '')
        folder('1000-4-old-empty', '')
        mkdirSync(join(runs, '1000-5-locked', 'z'), { recursive: true })
        writeFileSync(join(runs, '1000-5-locked', 'z', 'f'), 'f\n')
        chmodSync(join(runs, '1000-5-locked', 'z'), 0)
        // residue: a pid file with no folder whose content is not a pid; a launcher's temp pid file, its launcher dead or alive
        writeFileSync(join(runs, '1000-6-orphan.pid'), '-1\n')
        writeFileSync(join(runs, '1000-7-x.pid.2147483000'), '2147483000\n')
        writeFileSync(join(runs, `1000-8-x.pid.${process.pid}`), `${process.pid}\n`)
      },
    })
    expect(r.code, r.err).toBe(0)
    const left = readdirSync(runs)
    expect(left).toContain('1000-1-live')
    expect(left).not.toContain('1000-2-dead')
    expect(left).toContain(fresh)
    expect(left).toContain(`${fresh}.pid`)
    expect(left).not.toContain('1000-4-old-empty')
    expect(left).not.toContain('1000-4-old-empty.pid')
    expect(left).toContain('1000-5-locked')
    expect(left, 'a pid file with no folder and no pid in it').not.toContain('1000-6-orphan.pid')
    expect(left, 'a temp pid file whose launcher is dead').not.toContain('1000-7-x.pid.2147483000')
    expect(left, 'a temp pid file whose launcher lives').toContain(`1000-8-x.pid.${process.pid}`)
    expect(r.err).toContain(`dvitest: the run folder ${realpathSync(runs)}/1000-5-locked could not be removed`)
  }, 60_000)

  it('round 9, S1: the launcher writes its pid file whole: a temp file beside it, then a rename onto it', async () => {
    const bin = tempDir()
    const log = join(tempDir(), 'mv.log')
    writeFileSync(join(bin, 'mv'), `#!/bin/sh\necho "$*" >> '${log}'\nexec /bin/mv "$@"\n`)
    chmodSync(join(bin, 'mv'), 0o755)
    const r = await withSystemPath(`${bin}:${SYSTEM_PATH}`, () => viaSsh())
    expect(r.code, r.err).toBe(0)
    const pid = `${realpathSync(join(r.home, 'dv-runs'))}/${r.run}.pid`
    expect(readFileSync(log, 'utf8')).toMatch(new RegExp(`^-f ${pid.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&')}\\.\\d+ ${pid.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&')}$`, 'm'))
  }, 60_000)
  it('P3(a): under a login shell that is not POSIX (fish, tcsh): the setup, the tree, the launcher and the run all work, wrapped and plain', async () => {
    for (const plain of [false, true]) {
      const r = await viaSsh({ plain, vars: { FAKE_SSH_SHELL: strictShell() } })
      expect(r.code, `${plain ? 'plain' : 'wrapped'}: ${r.err}`).toBe(0)
      expect(readFileSync(join(r.marks, 'cwd'), 'utf8').trim()).toBe(inTree(r))
    }
  }, 60_000)
  it('P3(a): a BASH_ENV and a PATH folder outside the system folders, set by the session: the setup, the tree and the launcher run nothing of them', async () => {
    const marks0 = tempDir()
    const planted0 = tempDir()
    for (const name of ['bash', 'sh', 'cat', 'mkdir', 'rm', 'chmod', 'printf', 'head', 'wc', 'date', 'kill', 'git', 'readlink', 'ls', 'env', 'rsync', 'mktemp', 'tr', 'od', 'sleep', 'true', 'mv']) {
      writeFileSync(join(planted0, name), `#!/bin/sh\n: > '${marks0}/${name}'\nexit 1\n`)
      chmodSync(join(planted0, name), 0o755)
    }
    writeFileSync(join(planted0, 'benv'), `: > '${marks0}/benv'\n`)
    const r = await viaSsh({ rc: () => `export PATH='${planted0}':"$PATH"\nexport BASH_ENV='${planted0}/benv'\n` })
    expect(readdirSync(marks0), r.err).toEqual([])
    expect(r.code, r.err).toBe(0)
  }, 60_000)

  // ROUND 7
  for (const plain of [false, true]) {
    it(`round 7, P2-1: ${plain ? 'a plain run' : 'a wrapped run'} leaves a hard link to a file outside (mode 0444): the file keeps its mode, and the run folder goes`, async () => {
      const outside = outsideFile(0o444)
      const r = await viaSsh({ plain, install: `ln '${outside}' "$T/hard" && : > 'MARKS/linked'` })
      expect(existsSync(join(r.marks, 'linked')), r.err).toBe(true)
      expect(r.code, r.err).toBe(0)
      expect(existsSync(r.runDir), 'the run folder').toBe(false)
      expect(statSync(outside).mode & 0o7777).toBe(0o444)
    }, 60_000)
  }
  it('round 7, P2-1: the janitor, on an old run folder with a hard link to a file outside (0444): the file keeps its mode, the folder goes', async () => {
    const outside = outsideFile(0o444)
    let old = ''
    const r = await viaSsh({
      before: (home) => {
        const runs = join(home, 'dv-runs')
        old = join(runs, '1000-1-old')
        mkdirSync(join(old, 'proj'), { recursive: true })
        execFileSync('ln', [outside, join(old, 'proj', 'hard')])
        writeFileSync(join(runs, '.dvitest-runs'), '')
      },
    })
    expect(r.code, r.err).toBe(0)
    expect(existsSync(old), 'the old run folder').toBe(false)
    expect(statSync(outside).mode & 0o7777).toBe(0o444)
  }, 60_000)

  /** An ssh in front of the fake one for the launcher's call only (`body` gets FAKE as the fake ssh and
   *  PIDFILE as a file for its pid); every other call goes through as it is. */
  const sshFront = (body: string) => {
    const f = join(tempDir(), 'front-ssh')
    const pidFile = join(tempDir(), 'pid')
    writeFileSync(f, `#!/bin/bash\nFAKE='${fakeSsh()}'\nPIDFILE='${pidFile}'\ncase "$*" in *'trap cleanup EXIT'*) ;; *) exec "$FAKE" "$@" ;; esac\n${body}\n`)
    chmodSync(f, 0o755)
    return { ssh: [f], pidFile }
  }
  // ROUND 9, S2: a Ctrl-C closes the run's input and ends ssh (TERM, KILL 2 s later, half a second for
  // the last bytes); nothing is waited for from the far side
  it('round 9, S2: an ssh that ignores TERM, whose far side never ends: the client returns within 2 s (the KILL) and half a second', async () => {
    const f = sshFront(`trap '' TERM\n{ cat; sleep 12; } | "$FAKE" "$@" >/dev/null\nwait`)
    // a run that is not ready never writes cwd: the Ctrl-C comes then too, and the cell fails with why
    const r = await viaSsh({ ssh: f.ssh, command: `pwd -P > 'MARKS/cwd'; sleep 20`, abort: (m, err) => existsSync(join(m, 'cwd')) || err.includes('target not ready') })
    expect(existsSync(join(r.marks, 'cwd')), `the run reached its tests (${r.code}: ${r.err})`).toBe(true)
    expect(r.afterAbort, `the run reached its tests and was stopped (${r.code}: ${r.err})`).toBeGreaterThanOrEqual(0)
    expect(r.afterAbort, `ended ${r.afterAbort} ms after the Ctrl-C`).toBeGreaterThanOrEqual(1900)
    expect(r.afterAbort, `ended ${r.afterAbort} ms after the Ctrl-C`).toBeLessThan(3000)
  }, 60_000)
  it('round 9, S2: an ssh that exits by itself at once on the stop, while something it started holds its output open: the client returns within the bound', async () => {
    const f = sshFront(`echo $$ > "$PIDFILE"\ntrap 'exit 0' TERM\n( sleep 20 ) &\ncat >/dev/null &\nwait`)
    const r = await viaSsh({ ssh: f.ssh, abort: () => existsSync(f.pidFile) })
    expect(r.afterAbort, `${r.code}: ${r.err}`).toBeGreaterThanOrEqual(0)
    expect(r.afterAbort, `ended ${r.afterAbort} ms after the Ctrl-C`).toBeLessThan(2500)
  }, 60_000)
  it('round 10: a Ctrl-C while the install runs (before vitest starts): the transport says it reached the launch step', async () => {
    const r = await viaSsh({ install: `: > 'MARKS/installing'; sleep 20`, abort: (m) => existsSync(join(m, 'installing')) })
    expect(r.afterAbort, `${r.code}: ${r.err}`).toBeGreaterThanOrEqual(0)
    expect(r.launched).toBe(true)
  }, 60_000)
  it('round 10: a Ctrl-C while rsync sends the tree: the launch step was not reached', async () => {
    const f = join(tempDir(), 'slow-rsync-ssh')
    const at = join(tempDir(), 'at')
    writeFileSync(f, `#!/bin/bash\ncase "$*" in *'--server'*) : > '${at}'; sleep 10 ;; esac\nexec '${fakeSsh()}' "$@"\n`)
    chmodSync(f, 0o755)
    const r = await viaSsh({ ssh: [f], abort: () => existsSync(at) })
    expect(r.afterAbort, `${r.code}: ${r.err}`).toBeGreaterThanOrEqual(0)
    expect(r.launched).not.toBe(true)
    expect(r.code).toBe(130)
  }, 60_000)
  /** A process of the run that ignores TERM, its output elsewhere (it holds none of the run's channels). */
  const STRAY = `( for f in /dev/fd/*; do f=\${f##*/}; [ "$f" -gt 2 ] 2>/dev/null && eval "exec $f>&-"; done 2>/dev/null; trap '' TERM; exec sleep 30 ) </dev/null >/dev/null 2>&1 & echo $! > 'MARKS/stray'`
  for (const plain of [false, true]) {
    it(`round 9, S2: ${plain ? 'the plain launcher' : 'the wrapped launcher'}, after a Ctrl-C, ends the run's process group within its bound: a process of the run that ignores TERM gets KILL`, async () => {
      const r = await withStopGrace(1, () => viaSsh({ plain, command: `${STRAY}; pwd -P > 'MARKS/cwd'; sleep 20`, abort: (m) => existsSync(join(m, 'cwd')) }))
      const stray = Number(readFileSync(join(r.marks, 'stray'), 'utf8'))
      try {
        expect(r.afterAbort, `${r.code}: ${r.err}`).toBeGreaterThanOrEqual(0)
        await waitFor(() => !alive(stray), 4000, 'the stray process is killed (1 s and a margin)')
      } finally {
        if (alive(stray)) process.kill(stray, 'SIGKILL')
      }
    }, 60_000)
  }

  // A SLOW HOST, made without load: the session's `sleep` takes 0.3 s for each 0.1 s of the stop loop, so
  // the launcher's stop outlasts the client's own TERM-then-KILL of ssh (2 s). A real ssh client that is
  // killed signals nothing on the far side: the launcher still ends the group
  for (const plain of [false, true]) {
    it(`a slow host: ${plain ? 'the plain launcher' : 'the wrapped launcher'}'s stop outlasts the client's KILL of ssh, and the process that ignores TERM still gets KILL`, async () => {
      const shim = tempDir()
      writeFileSync(join(shim, 'sleep'), `#!/bin/sh\nif [ "$1" = 0.1 ]; then exec /bin/sleep 0.3; fi\nexec /bin/sleep "$@"\n`)
      chmodSync(join(shim, 'sleep'), 0o755)
      const t0 = Date.now()
      // the plain launcher takes sleep from the session's PATH, the wrapped one from the system's folders
      const r = await withStopGrace(1, () => withSystemPath(`${shim}:${SYSTEM_PATH}`, () => viaSsh({ plain, rc: () => `export PATH='${shim}':"$PATH"\n`, command: `${STRAY}; pwd -P > 'MARKS/cwd'; sleep 20`, abort: (m) => existsSync(join(m, 'cwd')) })))
      const stray = Number(readFileSync(join(r.marks, 'stray'), 'utf8'))
      try {
        expect(r.afterAbort, `${r.code}: ${r.err}`).toBeGreaterThanOrEqual(0)
        // ten slow rounds of the loop (3 s), then the KILL
        await waitFor(() => !alive(stray), 8000, `the stray process is killed (${Date.now() - t0} ms since the start)`)
      } finally {
        if (alive(stray)) process.kill(stray, 'SIGKILL')
      }
    }, 60_000)
  }

  // ROUND 9, S3: the run gets no handle on the session's input (the launcher's fd 4 is the watcher's)
  for (const plain of [false, true]) {
    it(`round 9, S3: ${plain ? 'a plain run' : 'a wrapped run'} has no fd 4 (the launcher's copy of the session's input)`, async () => {
      const r = await viaSsh({ plain, command: `if [ -e /dev/fd/4 ]; then echo open; else echo closed; fi > 'MARKS/fd4'` })
      expect(r.code, r.err).toBe(0)
      expect(readFileSync(join(r.marks, 'fd4'), 'utf8').trim(), r.err).toBe('closed')
    }, 60_000)
  }

  it("a wrapped run has no fd 9 (the script's copy of its stderr, for its exit traps)", async () => {
    const r = await viaSsh({ command: `if [ -e /dev/fd/9 ]; then echo open; else echo closed; fi > 'MARKS/fd9'` })
    expect(r.code, r.err).toBe(0)
    expect(readFileSync(join(r.marks, 'fd9'), 'utf8').trim(), r.err).toBe('closed')
  }, 60_000)

  for (const plain of [false, true]) {
    it(`round 7, P3(c) CONTROL: ${plain ? 'the plain launcher' : 'the wrapped launcher'} gives its run the default SIGPIPE (a writer to a closed pipe dies of it: 141)`, async () => {
      const r = await viaSsh({ plain, command: `yes | head -c 1 >/dev/null; echo "\${PIPESTATUS[0]}" > 'MARKS/pipe'` })
      expect(r.code, r.err).toBe(0)
      expect(readFileSync(join(r.marks, 'pipe'), 'utf8').trim()).toBe('141')
    }, 60_000)
  }

  /** P3(c): an `rm` first on the PATH that cannot remove the run folder (it leaves the rest to rm), and a launcher
   *  whose stderr is a pipe nobody reads: the launcher's line that the folder stayed meets a closed pipe. */
  const stuckRm = (run: () => string) => {
    const bin = tempDir()
    writeFileSync(join(bin, 'rm'), `#!/bin/sh\nfor a; do case $a in */"$(cat '${join(bin, 'run')}')") exit 1 ;; esac; done\nexec /bin/rm "$@"\n`)
    chmodSync(join(bin, 'rm'), 0o755)
    return { bin, name: () => writeFileSync(join(bin, 'run'), run()) }
  }
  for (const plain of [false, true]) {
    it(`round 7, P3(c): ${plain ? 'the plain launcher' : 'the wrapped launcher'} with its stderr a closed pipe, and a run folder that stays: the pid file, the script and the launch folder still go`, async () => {
      const f = sshFront(`exec "$FAKE" "$@" 2> >(:)`)
      let runDir = ''
      const rm = stuckRm(() => basename(runDir))
      const go = () =>
        viaSsh({
          plain,
          ssh: f.ssh,
          ...(plain ? { rc: () => `export PATH='${rm.bin}':"$PATH"\n` } : {}),
          side: (p) => ((runDir = p.runDir), rm.name(), async () => {}),
        })
      const r = plain ? await go() : await withSystemPath(`${rm.bin}:${SYSTEM_PATH}`, go)
      expect(existsSync(r.runDir), 'the run folder stayed (the rm that cannot)').toBe(true)
      expect(existsSync(`${r.runDir}.pid`), 'the pid file').toBe(false)
      expect(existsSync(`${r.runDir}.sh`), 'the script').toBe(false)
      if (!plain) {
        const m = / e:launch:(\S+) /.exec(r.wall)
        expect(m, r.wall).not.toBeNull()
        expect(existsSync(m![1]!), 'the launch folder').toBe(false)
      }
    }, 60_000)
  }
})

describe('round 6, P3(b): the user bus reaches only the systemd calls outside the wrap', () => {
  it('the wrapped command has no bus address and no runtime folder; systemd-run and systemctl got the bus', async () => {
    const out = join(tempDir(), 'bus')
    const c = await cell({ env: [['NOWAIT', '1'], ['BUSOUT', out]], fake: { DBUS_SESSION_BUS_ADDRESS: 'unix:path=/run/example-bus', XDG_RUNTIME_DIR: '/run/example-rt', DVT_FAKE_LOGBUS: '1' } })
    const res = await c.start().done
    expect(res.code, res.stderr).toBe(0)
    expect(readFileSync(out, 'utf8')).toBe('none|none')
    const bus = c.sd.calls().filter((x) => x.line.startsWith('bus '))
    expect(bus.length, 'systemd-run and systemctl were called').toBeGreaterThan(1)
    expect(bus.every((x) => x.line === 'bus unix:path=/run/example-bus'), bus.map((x) => x.line).join(', ')).toBe(true)
  })
})

describe('round 6, P3(c): a closed stderr before a not-ready', () => {
  it('systemd-run fails with stderr closed: the script still says not ready (125), and the run\'s refs and the state folder go', async () => {
    const cache = gitCache('r1')
    const c = await cell({ history: cache, fake: { DVT_FAKE_NOEXEC: '1' } })
    const r = c.start()
    r.closeErr()
    const dn = await r.done
    await waitFor(() => !alive(r.pid), 30_000, 'the script ends')
    expect(dn.code, 'not ready (125), not a death by SIGPIPE').toBe(125)
    const cmd = c.sd.calls().find((x) => x.line.startsWith('cmd '))
    expect(cmd, 'systemd-run was called').toBeDefined()
    const S = dirname(cmd!.line.split(' ').pop()!)
    expect(cacheRefs(cache.G)).not.toContain('refs/dvitest/r1/head')
    expect(existsSync(S), 'the state folder').toBe(false)
  }, 45_000)
  it('CONTROL: the wrapped command gets the default SIGPIPE (a writer to a closed pipe dies of it: 141)', async () => {
    const out = join(tempDir(), 'pipe')
    const c = await cell({ env: [['NOWAIT', '1'], ['PIPEOUT', out]] })
    const res = await c.start().done
    expect(res.code, res.stderr).toBe(0)
    expect(readFileSync(out, 'utf8').trim()).toBe('141')
  })
})

/** Run `fn` with the ssh launchers' stop bound (TERM, then KILL this many seconds later) set to `s`. */
async function withStopGrace<T>(s: number, fn: () => Promise<T>): Promise<T> {
  const old = sshSeams.stopGraceS
  sshSeams.stopGraceS = s
  try {
    return await fn()
  } finally {
    sshSeams.stopGraceS = old
  }
}

/** Run `fn` with the ssh construction's system PATH set to `path` (a folder of shims first). */
async function withSystemPath<T>(path: string, fn: () => Promise<T>): Promise<T> {
  const old = sshSeams.systemPath
  sshSeams.systemPath = path
  try {
    return await fn()
  } finally {
    sshSeams.systemPath = old
  }
}
