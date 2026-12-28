// The shapes of remote runs: a target, the options of the plugin, and the transport seam.
//
// A TARGET is another machine a whole run can go to, reached through a TRANSPORT: `rtest`
// (github.com/tomMoulard/rtest: its client syncs the tree, its server runs the command) or `ssh`
// (plain ssh and rsync). A transport may also be an object (the Transport interface below), for a
// project that reaches its machines another way.

/** The layout of the history repository on a target: one written by an older dvitest (no
 *  layout file, or an older one) may hold commits that were never scanned, and is rebuilt. */
export const HISTORY_LAYOUT = '3'

/** What a run needs from a target before it starts there. */
export interface Requires {
  /** The Node.js major version the target must have, for example "24". */
  node?: string
  /** Programs that must be on the target's PATH, for example ["git"]. */
  tools?: string[]
  /** Traits the machine must have, for example ["darwin"]. A run goes only to a target that has
   *  them all; the local machine has its platform and its CPU type (process.platform, process.arch). */
  traits?: string[]
}

export interface Target {
  /** The name `DVITEST_TARGET` picks, and the name every line and journal row gives. */
  name: string
  /** How the run gets there. */
  transport: 'rtest' | 'ssh' | Transport
  /** The ssh destination, for example `runner@host` or an ssh config alias. */
  host?: string
  /** The ssh command and its options, one word each (default: `["ssh"]`). rtest gets it as
   *  RTEST_SSH, so no word may hold a space. */
  ssh?: string[]
  /** What this machine has, for `requires.traits`. */
  traits?: string[]
  /** Fixed variables for every run on this target. Names that look like a credential are
   *  refused, as in `env`. */
  env?: Record<string, string>
  /** Where the pushed git history is kept on the target (default: a folder per project under
   *  /work/caches/dvitest for rtest, ~/.dvitest/git for ssh). dvitest owns this folder: one made by
   *  an older dvitest is removed and made again. */
  gitDir?: string
  /** ssh transport: the folder the run folders go in (default ~/dv-runs). */
  dir?: string
  /** Push the run's snapshot (the scanned tree, as one commit on top of the remote branch's own
   *  history) and the default branch to the target (default true). */
  history?: boolean
  /** The rtest client (default: `rtest` on the PATH). */
  rtest?: string
  /** The most test files a run may have to go to this target: a run goes here only when the
   *  test files vitest globs for it number 1 to maxFiles (an integer >= 1). Default: any. */
  maxFiles?: number
  /** The AUTO route sends a run of at least this many test files (as vitest globs them; an integer
   *  >= 1) to this target BEFORE it asks for a local slot, when the run fits the target (paused,
   *  maxFiles, traits, localOnly), the target is not parked, and this machine has no run in flight
   *  on it. Else the usual order. The first such target in order wins. The manual route ignores it. */
  preferFiles?: number
  /** MACHINE FILE ONLY: this computer sends at most this many AUTO-routed runs at once to the
   *  target (an integer from 1 to 1000; not with preferFiles). A project's config with it is
   *  refused. */
  maxInFlight?: number
  /** A CI RUNNER HOST that shares ONE slot pool with CI jobs through a slot broker (README, "The
   *  slot broker protocol"): `socket` is the broker's Unix socket on the target, `cpus` and
   *  `memoryMiB` the size of one slot there (the run's scope gets that size, and maxWorkers = cpus
   *  unless the run asks fewer). Without it a target is used as before. */
  slot?: SlotSpec
  /** The target owner's sandbox line (a program and its words, such as a bwrap command line), put in
   *  front of the install and of the tests on the target; never in front of dvitest's own slot
   *  helpers. dvitest makes no sandbox itself. The line is ENTERED from `/` (the script on the
   *  target leaves the tree first); the wrapped command then starts in the folder the run started
   *  in (its place in the tree), with `T` (the top of the tree), `O` (the run's result folder) and
   *  `TMPDIR` in its environment. Bind only what the README's whitelist names. */
  wrap?: string[]
  /** A paused target is in no run's pool: an auto run never goes to it, and a DVITEST_TARGET run
   *  that names it stays here with one line. */
  paused?: boolean
}

/** One slot of a target that shares its slot pool with CI (Target.slot). */
export interface SlotSpec {
  /** The slot broker's Unix socket on the target: an absolute path. */
  socket: string
  /** The cpus of one slot (an integer >= 1): the scope's CPUQuota, and the run's maxWorkers. */
  cpus: number
  /** The memory of one slot in MiB (an integer >= 1): the scope's MemoryMax. */
  memoryMiB: number
}

/** What neverLocal may return for the whole-suite estimate: its reason, and the run's cpu time in
 *  seconds (the sum of its files' times). */
export interface NeverLocalAnswer {
  reason: string
  cpuSeconds?: number
}

/** Where a run goes. */
export type Route = 'manual' | 'auto' | 'local'

export interface HealthOptions {
  /** A target that does not answer in this time is parked. Default: 30 s. */
  answerMs?: number
  /** How long a parked target is left out. Default: 10 minutes. */
  parkMs?: number
  /** A run that waits here because no target is healthy looks again this often. Default: 15 s. */
  rerouteEveryMs?: number
}

export interface RemoteOptions {
  /** The machines a run can go to. With none, every run is local. */
  targets?: Target[]
  /** Add the targets of this computer's machine file (`DVITEST_TARGETS_FILE`, else
   *  `~/.config/dvitest/targets.json`) after `targets`. Off by default: a project that does not
   *  say so never reads the file. */
  machineTargets?: boolean
  /**
   * `manual` (the default): a run goes to the target named by DVITEST_TARGET, and else runs
   * here. `auto`: a run goes to the first healthy target ONLY when every local slot is held (or
   * when it needs a trait the local machine lacks). `local`: never.
   */
  route?: Route
  /** The project's install command, run on the target in the folder vitest was started from. */
  install?: string
  /** The names of more variables a target run gets, on top of the base list. A name that looks
   *  like a credential is refused, even when it is listed. `HOME` and `PATH` are refused: they
   *  are the target's own (see `pathPrepend`). */
  env?: string[]
  /** Fixed variables (a literal value each) for every run on every target. A target's own `env`
   *  value of the same name wins. A credential-like name, `HOME` and `PATH` are refused. */
  targetEnv?: Record<string, string>
  /** Folders put first on the target's PATH, before the preflight and the install: `~/<rel>` is
   *  under the target's HOME, `<rel>` under the top of the sent tree. */
  pathPrepend?: string[]
  requires?: Requires
  health?: HealthOptions
  /** The traits a run needs from its test files (absolute module ids), on top of
   *  `requires.traits`: a run goes only to a target that has them all. */
  traitsFor?: (files: readonly string[]) => readonly string[] | Promise<readonly string[]>
  /** A reason to keep a run here, from its test files (absolute module ids), or nothing: files
   *  that must not leave this machine yet. */
  localOnly?: (files: readonly string[]) => string | null | undefined | Promise<string | null | undefined>
  /** A reason why a run never runs on THIS machine, from its test files (absolute module ids), or
   *  nothing. With a reason the run goes to a target or fails: it never takes a local slot (in the
   *  route, in the wait for a parked target, or at the wait's bound), and a run no target takes
   *  fails its start with one line. Asked for a run that could leave (like traitsFor and localOnly);
   *  a throw fails the start. `{ reason, cpuSeconds }` adds the run's cpu time, for the whole-suite
   *  estimate on a slot target (neverLocalMaxMin); a plain reason has no estimate. */
  neverLocal?: (files: readonly string[]) => string | NeverLocalAnswer | null | undefined | Promise<string | NeverLocalAnswer | null | undefined>
  /** A run that never runs here does not go to a slot target whose estimate (neverLocal's
   *  cpuSeconds / the slot's cpus + the target's setup) is over this many minutes. Default 60. */
  neverLocalMaxMin?: number
  /** The longest a run may hold a target's slot, in minutes: at this bound the run on the target is
   *  stopped and is "not run". Default 90. */
  leaseMaxMin?: number
}

/** One run on a target, as a transport gets it. */
export interface TransportRun {
  target: Target
  /** The run's id: letters, digits and dashes. */
  run: string
  /** The top of the git work tree, on this machine. */
  top: string
  /** The folder vitest was started from, inside `top`. */
  cwd: string
  /** The bash script the target runs, from `cwd`'s place in its copy of the tree. */
  script: string
  /** What to push first (skipped when `target.history` is false): `head` is the run's snapshot
   *  commit (never this tree's HEAD), `base` the default branch's remote ref, both in `repo`: the
   *  history store dvitest owns (store.ts). The push goes FROM `repo`, never from the user's
   *  repository. */
  history: { head: string; base: { name: string; sha: string } | null; repo: string } | null
  /** Where the history goes on the target. */
  gitDir: string
  /** THE ONE LIST (sendcheck.ts): the files the target gets, staged in `dir` (a link as a link).
   *  A transport sends that folder and nothing else; nothing else of the tree. On the target it
   *  puts it in a run folder of the run's own, under `dir`'s own name (the top's name here), and
   *  removes that run folder at the end: the script makes the run's TMPDIR beside the tree
   *  (script.ts). `dir`'s parent folder holds `dir` and nothing else. */
  send: { dir: string; files: readonly string[] }
  /** The health bound (`health.answerMs`): a transport's connection that gets no answer for about
   *  this long ends (the ssh keepalive: one probe a third of it apart, three missed). */
  answerMs: number
  /** Every chunk of the target's stderr, as it comes. */
  onStderr: (chunk: Buffer) => void
  /** Aborted on Ctrl-C: the transport stops the run on the target and resolves. */
  signal: AbortSignal
}

export interface TransportResult {
  /** The exit code of the run on the target, or of the transport when it failed. 125: the
   *  target was not ready (before the run started); 255: the connection failed. */
  code: number
  /** The target's stdout: a tar of the result folder, and nothing else. */
  stdout: Buffer
  /** The transport reached its LAUNCH STEP (after the push and the sync it started the run's command on the
   *  target, or handed it to rtest): from here a stop has something to end there, the install too. */
  launched?: boolean
}

/** How a run gets to a target and back. */
export interface Transport {
  readonly name: string
  /** After a Ctrl-C (the run's input closed), the far side ends the run within this many seconds;
   *  absent when the transport cannot say. Nothing is waited for: the line says so (start.ts). */
  readonly stopWithinS?: number
  /** Resolves when the target answers; rejects when it does not, or after `answerMs`. */
  probe(target: Target, o: { answerMs: number; signal: AbortSignal }): Promise<void>
  run(r: TransportRun): Promise<TransportResult>
  /** A target with a `slot`: ask its slot broker for its `state` (one line), and resolve with the
   *  answer line; reject when there is none. A transport without it never sends a slot target a run. */
  slotState?(target: Target, o: { socket: string; answerMs: number; signal: AbortSignal }): Promise<string>
}
