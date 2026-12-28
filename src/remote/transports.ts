// The two built-in transports. Both use the user's own `ssh` (its config, agent and jump hosts
// apply) and push the history the same way; they differ in how the tree gets there and how the
// script runs.
//
// WHAT IS SENT: exactly the run's `send` (sendcheck.ts): the one list, staged in a folder of its
// own. Neither transport looks at the tree itself.
//
// RTEST (github.com/tomMoulard/rtest): its client syncs the folder that holds the staged folder (and
// nothing else: start.ts) to the server's mirror of that folder, so the tree is
// `<run folder>/<the top's name>` there too, copies it into a private run folder, runs the script there behind the server's own
// queue, and deletes the run folder at the end. The mirror STAYS on the server for the next run:
// that is why the send check runs before any call. rtest asks git what to leave out; its git sees
// the folder it is given (GIT_WORK_TREE = the folder that holds the staged folder) with the user's
// config and ignore files as the send list read them (`userConfigEnv`): with no git, rtest reads
// `.gitignore` files itself, and would drop a tracked file that a pattern matches. GIT_DIR is the
// run's history store, with an index of the run's snapshot read in under the tree's name, so every
// sent file is tracked there; with no history (`history: false`) it is the tree's own git, whose
// index does not line up with that folder. So before rtest is called, the same question is asked
// there with rtest's environment, and a non-empty answer keeps the run off the target. What rtest leaves out it also
// deletes from the mirror (`--delete-excluded`), so a file it ignored is MISSING there, never an old
// copy.
//
// SSH: rsync sends the staged folder into a fresh run folder under `dir` (default ~/dv-runs: a plain
// name, as the run's temp folder's (script.ts TMP_NAME), since a test sees it in its temp paths),
// as `<run folder>/<the top's name>`: the target's top has this machine's folder name (vitest names
// a project with no name after it), and the run's TMPDIR is beside it (script.ts).
// The run script goes over the session's stdin into a file only the user can read, next to the
// folder (so no variable value is in an argument list on the target, and a shell's job line can
// name only that file), and runs in its own process group; the folder and the script go at the
// end. THE JANITOR, at every start: a run folder whose run is gone (its pid is dead) goes; one with
// no pid (the connection was lost between the sync and the run) goes once its run id is an hour
// old.
//
// THE WALL: every program a transport starts (ssh, rsync, git push, the rtest client) is started
// through one function (`exec`), which scans its command line, its stdin, its folder and the
// variables set for it first, and starts nothing on a match; the start rehearses the whole run that
// way before its first call (`rehearseOutbound`), so a match starts nothing at all.
//
// KEEPALIVE: every ssh this starts (the probe, the history push, the sync, the run; and rtest's own
// ssh, through RTEST_SSH) sends a keepalive a third of `answerMs` apart and gives up after three
// are missed: a target that freezes ends its connection within four of those periods (ssh exits
// 255). Its connect is bounded by `answerMs` too. And it NEVER SHARES A CONNECTION: a master made by
// the user's own config (ControlMaster, ControlPersist) has its own keepalive, or none, and a call
// through it ignores this one's, so every call says ControlMaster=no and ControlPath=none (rtest's
// own sharing is off as well, RTEST_NO_MUX).
//
// THE ENVIRONMENT OF EVERY CHILD (`childEnv`): ssh, rsync, the history push and rtest are started
// with a FIXED list of this machine's variables (CHILD_ENV), never with this process's whole
// environment: ssh sends what its config names (the stock client config has `SendEnv LANG LC_*`,
// and a stock sshd takes them), and an option on the command line cannot take that back, since the
// config adds its SendEnv after. With the variables not there, there is nothing to send. What a run
// on the target gets is the script's own allowlist (config.ts), set there.
//
// CTRL-C: the run's signal closes the session's stdin, which is what tells the far side to stop
// (rtest's server; the ssh transport's launcher, which then gives the run's process group TERM, and
// KILL `stopWithinS` later), and the child gets TERM at once, KILL 2 s later. This side waits for
// nothing more: no answer comes back, and the line says only what was done (start.ts).
//
// THE HISTORY: the run's snapshot (sendcheck.ts: the scanned tree on top of the remote branch's own
// history, never HEAD) and the default branch's remote ref are pushed with `git push` over the
// same ssh, into a bare repository on the target (made on first use), as refs/dvitest/<run>/head
// and .../base: no commit that is not pushed, and no blob the scan did not read, is in what goes.
// The push goes FROM THE HISTORY STORE dvitest owns (store.ts), never from the user's repository,
// with the user's global and system config shut out, no hook, explicit refspecs, no tags followed,
// no signing and no push options: nothing the user's repository or config says decides what goes.
// A repository of an OLDER LAYOUT (no `dvitest-layout` file, or an older one) is removed and made
// again: an older dvitest pushed HEAD with its whole history (layout 1), or made it with the umask's
// modes (layout 2). PRIVATE FOLDERS: the history repository and the ssh transport's runs folder
// are 0700 whatever the umask, and the repository is made with `--shared=0600`, so every folder a
// later push adds is 0700 too (a run folder gets the staged folder's 0700 through rsync).
import { AsyncLocalStorage } from 'node:async_hooks'
import { execFileSync, spawn } from 'node:child_process'
import { mkdirSync, unlinkSync } from 'node:fs'
import { basename, dirname, join, relative } from 'node:path'
import { SYSTEM_PATH, shellQuote, stateProbe } from './script.js'
import { scanOutbound } from './sendcheck.js'
import { OWN_CONFIG, ownEnv, UNUSED_DAYS, UNUSED_PER_RUN, USER_GIT, USER_GIT_ENV, userConfigEnv, userEnv } from './store.js'
import { HISTORY_LAYOUT, type Target, type Transport, type TransportResult, type TransportRun } from './types.js'

const sshWords = (t: Target): string[] => t.ssh ?? ['ssh']

/** The variables of this machine every child of a transport gets: where its programs, home and temp
 *  folder are, who the user is, and how to reach the ssh agent (XDG_RUNTIME_DIR: an `IdentityAgent`
 *  in the ssh config may name a socket under it). Never LANG or LC_*: the target script sets those
 *  from its own allowlist. */
export const CHILD_ENV: readonly string[] = ['PATH', 'HOME', 'USER', 'LOGNAME', 'TMPDIR', 'SSH_AUTH_SOCK', 'XDG_RUNTIME_DIR']

/** The environment of a child of a transport: the fixed list as it is here, then `extra`. */
export function childEnv(extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {}
  for (const k of CHILD_ENV) if (process.env[k] !== undefined) env[k] = process.env[k]
  return { ...env, ...extra }
}

/** One keepalive period for `answerMs`: a third of it, at least 1 s. */
const period = (answerMs: number) => Math.max(1, Math.ceil(answerMs / 3000))

/** The keepalive options of `answerMs`: one probe a period apart, three missed end the connection. */
export function keepalive(answerMs: number): string[] {
  return ['-o', `ServerAliveInterval=${period(answerMs)}`, '-o', 'ServerAliveCountMax=3']
}

/** The longest a frozen target keeps a connection open: four keepalive periods. */
export const keepaliveBoundMs = (answerMs: number): number => 4 * period(answerMs) * 1000

/** The connect bound of `answerMs`, in whole seconds (at least 1). */
const connectSecs = (answerMs: number) => Math.max(1, Math.ceil(answerMs / 1000))

/** The ssh command and its options for every call: no prompt, the keepalive, a bounded connect,
 *  and NO SHARED CONNECTION: a master the user's config made (ControlMaster, ControlPersist) keeps
 *  its own keepalive, or none, and a call through it ignores this one's. OpenSSH takes the FIRST
 *  value of an option, so these come right after the program, BEFORE the user's own words: a
 *  user's `-o ServerAliveInterval=0` or `-o ControlPath=...` cannot undo them (and they come before
 *  the host, so they win over the user's config file too). NO FORWARDING: the agent is never
 *  forwarded and no port is, whatever the user's config says, so a shared target cannot use this
 *  machine's agent during a run (rtest uses no forwarding). Every ssh dvitest starts gets this line:
 *  the probe, the history push, rsync's, the run, and rtest's own (RTEST_SSH). */
export const sshLine = (t: Target, answerMs: number): string[] => {
  const [program, ...words] = sshWords(t)
  return [program!, ...mandatory(answerMs), ...words]
}

const mandatory = (answerMs: number): string[] => [
  '-o',
  'BatchMode=yes',
  ...keepalive(answerMs),
  '-o',
  `ConnectTimeout=${connectSecs(answerMs)}`,
  '-o',
  'ControlMaster=no',
  '-o',
  'ControlPath=none',
  '-o',
  'ForwardAgent=no',
  '-o',
  'ClearAllForwardings=yes',
]

interface Done {
  code: number
  stdout: Buffer
  stderr: string
}

/** A part of a start that looks like a credential: the part's name and the rule, never the value. */
export interface OutboundHit {
  part: string
  rule: string
}

/** A start that the scan refused: nothing was started. */
class OutboundRefused extends Error {
  constructor(readonly hit: OutboundHit) {
    super(`the ${hit.part} that would go to the target looks like a credential (${hit.rule})`)
  }
}

/** Set while a run is REHEARSED (`rehearseOutbound`): every start is scanned and none is made. */
const REHEARSAL = new AsyncLocalStorage<true>()

/** THE SCAN OF ONE START, the one wall in front of every program a transport starts: its whole
 *  command line, the bytes written to its stdin, the folder it starts in (rtest sends its place in
 *  the tree) and the variables set for it (rtest's and git's ssh line) besides the fixed ones
 *  passed on from here. Never the tree's files, which the send check scans. */
function scanStart(what: string, cmd: string, args: readonly string[], o: { cwd?: string; env?: NodeJS.ProcessEnv; input?: Buffer }): OutboundHit | null {
  const own = Object.entries(o.env ?? {}).filter(([k]) => !CHILD_ENV.includes(k))
  const parts: [string, string][] = [
    [`${what} command line`, [cmd, ...args].join('\n')],
    // the script inside the one ssh construction, as it runs (it travels encoded)
    [`${what} command line`, args.map(sshScriptOf).filter((x): x is string => x !== null).join('\n')],
    ['script sent on stdin', o.input?.toString('latin1') ?? ''],
    [`${what} working folder`, o.cwd ?? ''],
    [`${what} environment`, own.map(([, v]) => v ?? '').join('\n')],
  ]
  return scanOutbound(
    parts.map(([, text]) => text),
    parts,
  )
}

/** Run a child; stderr goes to `onStderr` (or is kept), stdout is kept. The signal stops it.
 *  `input` is written to its stdin, which then stays open (`keepStdin`). EVERY program a transport
 *  starts goes through here (`what` names it in a refusal), and is scanned first (`scanStart`): a
 *  match starts nothing and rejects. In a rehearsal nothing is started, and every start succeeds. */
function exec(
  what: string,
  cmd: string,
  args: string[],
  o: { cwd?: string; env?: NodeJS.ProcessEnv; signal?: AbortSignal; onStderr?: (c: Buffer) => void; keepStdin?: boolean; input?: Buffer },
): Promise<Done> {
  const hit = scanStart(what, cmd, args, o)
  if (hit !== null) return Promise.reject(new OutboundRefused(hit))
  if (REHEARSAL.getStore() === true) return Promise.resolve({ code: 0, stdout: Buffer.alloc(0), stderr: '' })
  return new Promise((resolve) => {
    let child: ReturnType<typeof spawn>
    try {
      child = spawn(cmd, args, { cwd: o.cwd, env: o.env ?? childEnv(), stdio: [o.keepStdin ? 'pipe' : 'ignore', 'pipe', 'pipe'] })
    } catch (e) {
      resolve({ code: 127, stdout: Buffer.alloc(0), stderr: String(e) })
      return
    }
    const out: Buffer[] = []
    let err = ''
    if (o.input !== undefined) {
      child.stdin?.on('error', () => {})
      child.stdin?.write(o.input)
    }
    child.stdout!.on('data', (c: Buffer) => out.push(c))
    child.stderr!.on('data', (c: Buffer) => {
      if (o.onStderr) o.onStderr(c)
      else err += c.toString('utf8')
    })
    // A STOP: stdin closes (the far side's cue), the child gets TERM, and KILL 2 s later. A child that
    // exits after a stop (killed or by itself) may leave its pipes held by what it started: it counts
    // as ended at its exit, half a second for its last bytes
    let asked = false
    let exited: [number | null, NodeJS.Signals | null] | null = null
    let hard: ReturnType<typeof setTimeout> | undefined
    let drain: ReturnType<typeof setTimeout> | undefined
    let done = false
    const finish = (code: number | null, sig: NodeJS.Signals | null) => {
      if (done) return
      done = true
      o.signal?.removeEventListener('abort', stop)
      clearTimeout(hard)
      clearTimeout(drain)
      resolve({ code: code ?? (sig === 'SIGKILL' ? 137 : 143), stdout: Buffer.concat(out), stderr: err })
    }
    const drainAfterExit = () => {
      if (exited === null || drain !== undefined) return
      const [code, sig] = exited
      drain = setTimeout(() => {
        child.stdout?.destroy()
        child.stderr?.destroy()
        finish(code, sig)
      }, 500)
    }
    const stop = () => {
      // closing stdin is what tells the far side to stop; then the child itself
      child.stdin?.end()
      asked = true
      if (exited !== null) return drainAfterExit()
      child.kill('SIGTERM')
      hard = setTimeout(() => child.kill('SIGKILL'), 2000)
    }
    if (o.signal?.aborted) stop()
    o.signal?.addEventListener('abort', stop, { once: true })
    child.on('error', (e) => {
      err += String(e)
    })
    child.on('exit', (code, sig) => {
      exited = [code, sig]
      if (asked) drainAfterExit()
    })
    child.on('close', (code, sig) => finish(code, sig))
  })
}

/** Does the target answer? `ssh HOST true`, bounded by the caller. */
async function sshProbe(t: Target, o: { answerMs: number; signal: AbortSignal }): Promise<void> {
  const [cmd, ...pre] = sshLine(t, o.answerMs)
  const secs = connectSecs(o.answerMs)
  const r = await exec('ssh', cmd!, [...pre, t.host!, 'true'], { signal: o.signal })
  if (o.signal.aborted) throw new Error(`no answer in ${secs} s`)
  if (r.code !== 0) throw new Error(r.stderr.trim().split('\n').pop() || `ssh exited with ${r.code}`)
}

/** A slot target's broker state (slot.ts): the state client, run on the target over ssh by the
 *  probe (script.ts stateProbe), with the target's own PATH when its env sets one, and node kept out
 *  of the folder of the runs (ssh) and the git cache. The answer line, or a rejection with why. */
async function sshSlotState(t: Target, o: { socket: string; answerMs: number; signal: AbortSignal }): Promise<string> {
  const [cmd, ...pre] = sshLine(t, o.answerMs)
  const roots = t.transport === 'rtest' ? [t.gitDir ?? RTEST_GIT_ROOT] : [t.dir ?? SSH_RUNS, t.gitDir ?? SSH_GIT_ROOT]
  const probe = stateProbe({ ...(t.env?.PATH === undefined ? {} : { path: t.env.PATH }), roots, socket: o.socket, ms: o.answerMs })
  const r = await exec('ssh', cmd!, [...pre, t.host!, sshCommand(probe, walled(t))], { signal: o.signal })
  if (o.signal.aborted) throw new Error('stopped')
  if (r.code !== 0) throw new Error(r.stderr.trim().split('\n').pop() || `ssh exited with ${r.code}`)
  return r.stdout.toString('utf8')
}

/** One command on the target over ssh; its stderr is kept for the reason line. */
function sshRun(r: TransportRun, script: string): Promise<Done> {
  const [cmd, ...pre] = sshLine(r.target, r.answerMs)
  return exec('ssh', cmd!, [...pre, r.target.host!, sshCommand(script, walled(r.target))], { signal: r.signal })
}

const notReady = (r: TransportRun, why: string, code = 125): TransportResult => {
  r.onStderr(Buffer.from(`dvitest: target not ready: ${why}\n`))
  return { code, stdout: Buffer.alloc(0) }
}

export { HISTORY_LAYOUT }

/** The system's folders the one ssh construction sets as PATH. Only this package's tests change it
 *  (a cell puts a folder of its own first); it is no setting. */
export const sshSeams = { systemPath: SYSTEM_PATH, stopGraceS: 15 }

/** A WALLED target, one with a wrap line (every slot target has one; a slot target counts as walled even without, so a
 *  target the config check did not see fails closed): its programs outside the wrap come only from the system's folders.
 *  One that is not walled keeps the login session's PATH, as it always did. */
const walled = (t: Target): boolean => t.wrap !== undefined || t.slot !== undefined

/** THE ONE SHAPE OF EVERY COMMAND dvitest gives ssh (the state probe, the history setup, the push's
 *  receive-pack, the run's launcher; rsync's far side on a walled target): `/bin/sh -c '<prelude>'
 *  dvitest-sh`, ONE quoted word that fish and tcsh read as a POSIX shell does (no newline, no
 *  backslash before a quote or a backslash, nothing outside the quotes but words). The prelude keeps
 *  the session's PATH as DVT_SESSION_PATH. On a WALLED target (`walled`) it also goes to `/`, unsets
 *  BASH_ENV and ENV and sets PATH to the system's folders, and bash runs with `--noprofile --norc`; on
 *  any other target nothing else changes from 0.2.6 (the login folder, the session's PATH, a relative
 *  entry of it read from there, its bash and git). Then bash runs `script`; words after it (git's
 *  path) are its `$1`... The script travels as octal escapes for `printf`: the characters a
 *  shell or a login shell could read otherwise never appear. */
export function sshCommand(script: string, walled: boolean): string {
  const run = `exec bash${walled ? ' --noprofile --norc' : ''} -c "$(printf "${printfOctal(script)}")" dvitest "$@"`
  if (!walled) return `/bin/sh -c 'DVT_SESSION_PATH=$PATH; export DVT_SESSION_PATH; ${run}' dvitest-sh`
  return `/bin/sh -c 'cd / || exit 125; unset BASH_ENV ENV; DVT_SESSION_PATH=$PATH; export DVT_SESSION_PATH; PATH=${sshSeams.systemPath}; export PATH; ${run}' dvitest-sh`
}

/** `s` for a `printf` format in double quotes: letters, digits and ` _.,:/=+@-` as they are (never
 *  the first character), every other byte as `\NNN`. */
function printfOctal(s: string): string {
  const b = Buffer.from(s, 'utf8')
  let out = ''
  for (let i = 0; i < b.length; i++) {
    const ch = String.fromCharCode(b[i]!)
    out += i > 0 && /[A-Za-z0-9 _.,:/=+@-]/.test(ch) ? ch : `\\${b[i]!.toString(8).padStart(3, '0')}`
  }
  return out
}

/** The script inside an sshCommand line, or null. */
export function sshScriptOf(line: string): string | null {
  const m = /printf "((?:\\[0-7]{3}|[A-Za-z0-9 _.,:/=+@-])*)"/.exec(line)
  if (m === null) return null
  return Buffer.from(m[1]!.replace(/\\([0-7]{3})|([^\\])/g, (_x, o: string | undefined, c: string | undefined) => (o !== undefined ? String.fromCharCode(parseInt(o, 8)) : c!)), 'latin1').toString('utf8')
}

/** RUN FOLDERS GO by `rm -rf` alone: rm follows no link and changes no mode, so nothing outside the
 *  folder changes (on one file system where `rm` can say so). What a run left that rm cannot remove (a
 *  folder of mode 000, a read-only folder) stays, and one line names the folder; the janitor tries rm
 *  again on a later run. */
const RM_RUN = `rmrun() { [ -e "$1" ] || [ -L "$1" ] || return 0; local x=; if rm --one-file-system -rf -- /nonexistent-dvitest-rm 2>/dev/null; then x=--one-file-system; elif rm -x -rf -- /nonexistent-dvitest-rm 2>/dev/null; then x=-x; fi; rm -rf $x -- "$1" 2>/dev/null; { [ -e "$1" ] || [ -L "$1" ]; } || return 0; echo "dvitest: the run folder $1 could not be removed" >&2; return 1; }`

/** THE PID FILE of a run folder (`<folder>.pid`, the launcher's pid), written whole: a reader sees
 *  the old file or the new one, never a part. */
const PID_WRITE = 'echo $$ > "$D.pid.$$" && mv -f "$D.pid.$$" "$D.pid"'

/** The line `rmrun` says. */
const RM_RUN_SAYS = 'dvitest: the run folder '

/** THE TARGET'S GIT, outside any wrap (the cache's set-up, and receive-pack for the push): no hook
 *  and no fsmonitor of the cache runs, and no system or global config is read. */
const TARGET_GIT = 'GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL=/dev/null git -c core.hooksPath=/dev/null -c core.fsmonitor=false'

/** The push's receive-pack on a target (its ssh command line holds this text), walled or not: the one
 *  ssh construction; git adds the repository's path (`$1`; under HOME when it is relative). */
export const targetReceivePack = (walled: boolean): string => sshCommand(`case $1 in /*) ;; *) set -- "$HOME/$1" ;; esac; ${TARGET_GIT} receive-pack "$1"`, walled)

/** RSYNC'S FAR SIDE ON A WALLED TARGET: a launcher the setup (the one ssh construction) writes into
 *  the folder of the runs, which rsync's `--rsync-path` names as ONE plain word. Not the construction
 *  itself: openrsync splits `--rsync-path` into words as a shell would (its quotes are lost), GNU
 *  rsync does not; a plain path reads the same to both, and to every login shell. It does what the
 *  construction does: no BASH_ENV or ENV, the system's folders as PATH, rsync's paths relative to
 *  HOME. A target that is not walled runs the session's `rsync`, as before. */
const RSYNC_LAUNCHER = '.dvitest-rsync'
const rsyncBody = (): string => `cd "$HOME" || exit 125; unset BASH_ENV ENV; PATH=${sshSeams.systemPath}; export PATH; exec rsync "$@"`

/** The start of the line the setup says when a walled target's system folders lack a program. */
const NO_SYSTEM_TOOL = 'dvitest-no-system-tool: '

/** THE UNUSED COPIES GO, in the default folder of the history copies only (a `gitDir` is the user's
 *  choice): a folder with a name and a layout file of dvitest's own, with no use for UNUSED_DAYS. Each
 *  run makes the times of three folders new (the copy, its refs, the runs' refs; older releases the
 *  last two), and EVERY one there must be old: a time that cannot be read keeps the copy. A few per
 *  run, each renamed first, so no run finds half a copy; what a cut clean-up left goes with the next, and what a killed set-up left
 *  goes when it is as old. */
const HEX12 = '[0-9a-f]'.repeat(12)
const UNUSED_GO = [
  `i=0; for d in "\${G%/*}"/*-${HEX12}.git "\${G%/*}"/*-${HEX12}-v*.git; do [ -d "$d" ] && [ ! -L "$d" ] && [ "$d" != "$G" ] && [ -f "$d/dvitest-layout" ] || continue`,
  `w=2; set -- "$d" "$d/refs"; [ -d "$d/refs/dvitest" ] && { w=3; set -- "$@" "$d/refs/dvitest"; }`,
  `[ "$(( $(find "$@" -prune -type d -mtime +${UNUSED_DAYS - 1} 2>/dev/null | wc -l) ))" = "$w" ] || continue`,
  `mv "$d" "$d.gone.$$" 2>/dev/null && rm -rf "$d.gone.$$"; i=$((i+1)); [ "$i" -lt ${UNUSED_PER_RUN} ] || break; done`,
  `for d in "\${G%/*}"/*-${HEX12}.git.gone.* "\${G%/*}"/*-${HEX12}-v*.git.gone.*; do [ -d "$d" ] && [ ! -L "$d" ] && rm -rf "$d"; done`,
  `for d in "\${G%/*}"/*-${HEX12}-v*.git.new.*; do [ -d "$d" ] && [ ! -L "$d" ] && [ -n "$(find "$d" -prune -type d -mtime +${UNUSED_DAYS - 1} 2>/dev/null)" ] && rm -rf "$d"; done`,
].join('; ')

/** What a push from the store never does, whatever a config says: follow tags, sign, send push
 *  options, or push submodules. */
const PUSH_CONFIG = ['-c', 'push.followTags=false', '-c', 'push.gpgSign=false', '-c', 'push.pushOption=', '-c', 'push.recurseSubmodules=no']

/** Make the bare repository on the target (first use; rebuilt when its layout is older) and push
 *  the run's snapshot and the default branch. `tools`: the programs the transport runs on the target
 *  outside the wrap; a walled target that lacks one in its system's folders is not ready, by name. */
async function pushHistory(r: TransportRun, tools: string[], prepare = ''): Promise<TransportResult | null> {
  const t = r.target
  const check = walled(t) ? `m=; for p in ${tools.join(' ')}; do command -v "$p" >/dev/null 2>&1 || m="$m, $p"; done; [ -z "$m" ] || { echo "${NO_SYSTEM_TOOL}\${m#, }" >&2; exit 125; }; ` : ''
  const g = shellQuote(r.gitDir.replace(/(?<=.)\/+$/, ''))
  // THE OBJECT FORMAT of the history (a sha256 checkout pushes sha256 objects): the repository on
  // the target is made in it, and one of the other format is made again
  const sha256 = r.history !== null && r.history.head.length === 64
  const made = await sshRun(
    r,
    [
      `${check}${prepare}G=${g}; case $G in /*) ;; *) G="$HOME/$G" ;; esac`,
      // an older layout: its objects may hold what no scan read; a bare repository only
      `if [ -f "$G/HEAD" ] && [ -d "$G/objects" ] && [ "$(cat "$G/dvitest-layout" 2>/dev/null)" != ${HISTORY_LAYOUT} ]; then rm -rf "$G" || exit 125; fi`,
      // the other object format (an old git that cannot say counts as sha1)
      ...(r.history === null
        ? []
        : [`if [ -d "$G/objects" ] && [ "$(${TARGET_GIT} --git-dir="$G" rev-parse --show-object-format 2>/dev/null)" ${sha256 ? '!=' : '='} sha256 ]; then rm -rf "$G" || exit 125; fi`]),
      // MADE WHOLE BESIDE IT, then moved in: two runs may make the same copy at once (git cannot make one
      // folder twice at the same time), and one that comes meanwhile never sees half of it. The one that comes
      // second finds the folder there: its own (`mv` put it inside) goes. A FOLDER THAT IS THERE with no
      // repository in it (the owner made it, a mount, a set-up that was killed) is filled in place: a
      // run that loses to another one there tries again, and does nothing once the other's is there. The
      // layout file comes by a rename: a run that read an empty one would take the copy for an old one
      // TWICE: a run of another repository may take a copy away as unused until the touch below
      // (the touch: the time of its last use, which that clean-up reads)
      // PRIVATE, whatever the umask: the folders up to it 0700, and `--shared=0600` makes every
      // folder a later push adds 0700 too
      `copy() { [ -d "$G/objects" ] || e=$( { umask 077; mk() { printf '%s\\n' ${HISTORY_LAYOUT} > "$1/dvitest-layout.$$" && mv -f "$1/dvitest-layout.$$" "$1/dvitest-layout" && ${TARGET_GIT} init -q --bare --shared=0600${sha256 ? ' --object-format=sha256' : ''} "$1"; }; if [ -d "$G" ]; then k=0; until [ -d "$G/objects" ] || mk "$G"; do k=$((k+1)); [ "$k" -lt 5 ] || break; sleep 1; done; else N="$G.new.$$"; mkdir -p "$N" && mk "$N" && { [ -d "$G" ] || mv "$N" "$G"; }; rm -rf "$N" "$G/\${N##*/}"; fi; [ -d "$G/objects" ]; } 2>&1 ) || { printf '%s\\n' "\${e:-$G could not be made}" >&2; exit 125; }; touch -c "$G" 2>/dev/null; }; copy; copy`,
      ...(t.gitDir === undefined ? [UNUSED_GO] : []),
      ':',
    ].join('; '),
  )
  if (r.signal.aborted) return { code: 130, stdout: Buffer.alloc(0) }
  // what the janitor could not remove is said
  for (const l of made.stderr.split('\n')) if (l.startsWith(RM_RUN_SAYS)) r.onStderr(Buffer.from(`${l}\n`))
  const lacks = made.stderr.split('\n').find((l) => l.startsWith(NO_SYSTEM_TOOL))
  if (lacks !== undefined) return notReady(r, `${lacks.slice(NO_SYSTEM_TOOL.length)}: not in the system's folders (a target with a wrap line takes them only from there)`)
  if (made.code !== 0) return notReady(r, `the target could not make the run folder or keep the history (${made.stderr.trim().split('\n').pop() ?? made.code})`, made.code === 255 ? 255 : 125)
  if (r.history === null) return null
  const refs = [`+${r.history.head}:refs/dvitest/${r.run}/head`, ...(r.history.base === null ? [] : [`+${r.history.base.sha}:refs/dvitest/${r.run}/base`])]
  // FROM THE STORE, never the user's repository; nothing of the user's config decides what goes
  const env = ownEnv({ GIT_SSH_COMMAND: sshLine(t, r.answerMs).map(shellQuote).join(' ') }, childEnv())
  const pushed = await exec('git push', 'git', ['--git-dir', r.history.repo, ...OWN_CONFIG, ...PUSH_CONFIG, 'push', '-q', '--no-verify', '--no-follow-tags', '--no-signed', `--receive-pack=${targetReceivePack(walled(t))}`, `${t.host!}:${r.gitDir}`, ...refs], {
    env,
    signal: r.signal,
  })
  if (r.signal.aborted) return { code: 130, stdout: Buffer.alloc(0) }
  if (pushed.code !== 0) return notReady(r, `the history push failed (${pushed.stderr.trim().split('\n').pop() ?? pushed.code})`, pushed.code === 255 ? 255 : 125)
  return null
}

export function rtestTransport(): Transport {
  return {
    name: 'rtest',
    probe: sshProbe,
    slotState: sshSlotState,
    async run(r) {
      const t = r.target
      // rtest sends the folder that holds the staged tree (and nothing else): its run folder then
      // holds the tree under the top's own name, with room beside it for the run's TMPDIR (script.ts)
      const root = dirname(r.send.dir)
      // RTEST'S GIT sees that folder with an index of the run's snapshot (the tree as sent) under the
      // tree's name, so every sent file is tracked there and no ignore rule drops one (a file added
      // with -f); from the history store, which is bare, so it is read as a work tree. With no
      // history (`history: false`): the tree's own git, whose index does not line up with the folder
      const index = `${root}.rtest-index`
      let git: Record<string, string>
      if (r.history !== null) {
        try {
          unlinkSync(index)
        } catch {
          // none left by an earlier run
        }
        try {
          execFileSync('git', ['--git-dir', r.history.repo, ...OWN_CONFIG, '-c', 'core.bare=false', '--work-tree', root, 'read-tree', `--prefix=${basename(r.send.dir)}/`, r.history.head], {
            env: ownEnv({ GIT_INDEX_FILE: index }, childEnv()),
            stdio: ['ignore', 'ignore', 'ignore'],
          })
        } catch {
          return notReady(r, "the index for rtest's git could not be made")
        }
        git = { GIT_DIR: r.history.repo, GIT_INDEX_FILE: index, GIT_WORK_TREE: root, GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'core.bare', GIT_CONFIG_VALUE_0: 'false' }
      } else {
        try {
          git = { GIT_DIR: execFileSync('git', ['-C', r.top, ...USER_GIT, 'rev-parse', '--absolute-git-dir'], { env: userEnv(), encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim(), GIT_WORK_TREE: root }
        } catch {
          return notReady(r, 'the git folder of the tree could not be found')
        }
      }
      const env: NodeJS.ProcessEnv = {
        ...childEnv(),
        // rtest's own git reads the user's config and ignore files as the send list did (store.ts)
        ...userConfigEnv(),
        ...USER_GIT_ENV,
        ...git,
        RTEST_SSH: sshLine(t, r.answerMs).join(' '),
        RTEST_NO_MUX: '1',
      }
      try {
        return await rtestWith(r, root, env)
      } finally {
        try {
          unlinkSync(index)
        } catch {
          // there was none
        }
      }
    },
  }
}

/** The rtest client's run, with its environment `env`, of the folder `root`. */
async function rtestWith(r: TransportRun, root: string, env: NodeJS.ProcessEnv): Promise<TransportResult> {
  const t = r.target
  // WHAT RTEST WOULD LEAVE OUT, asked as rtest asks it, in the staged folder, with its own
  // environment: an ignore file that is ignored itself (and so not sent) can un-ignore a file
  // here, and in the staged folder the same file is ignored. Anything listed keeps the run off
  // this target, before anything is pushed or synced
  let ignored: string[]
  try {
    ignored = execFileSync('git', ['-C', root, 'ls-files', '-z', '--others', '--ignored', '--exclude-standard', '--directory'], { env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] })
      .split('\0')
      .filter((p) => p !== '')
  } catch {
    return notReady(r, "rtest's git could not list the staged copy")
  }
  if (ignored.length > 0) {
    const list = ignored.length <= 3 ? ignored.join(', ') : `${ignored.slice(0, 3).join(', ')} and ${ignored.length - 3} more`
    return notReady(r, `rtest's git ignores a sent file in the staged copy (an ignore file that is not sent un-ignores it here), so rtest would leave it out: ${list}. Track that ignore file, or run here`)
  }
  const early = await pushHistory(r, ['git'])
  if (early !== null) return early
  // rtest sends the folder it is given (the staged list), and runs the script from the same
  // place in it as the folder it is started from
  const cwd = join(r.send.dir, relative(r.top, r.cwd))
  mkdirSync(cwd, { recursive: true })
  // the client keeps the session's stdin open while it runs: no TTY, so the server stops the
  // run when it closes (a Ctrl-C here)
  // THE LAUNCH STEP: the run is handed to rtest (unless a Ctrl-C came first)
  const launched = !r.signal.aborted
  const res = await exec('rtest', t.rtest ?? 'rtest', ['-H', t.host!, '-C', root, '--', r.script], { cwd, env, signal: r.signal, onStderr: r.onStderr, keepStdin: true })
  return { code: res.code, stdout: res.stdout, ...(launched ? { launched } : {}) }
}

/** A runs folder a walled target's set-up, rsync (`--rsync-path`, one word to every rsync and remote
 *  shell) and launcher all read the same: absolute, or relative to HOME, of letters, digits and
 *  _ . / , : + @ - (not starting with one of , : + @ -), with no `..` part. No `~`, `=`, `$`, space or
 *  quote: a shell could expand or split it. */
const PLAIN_DIR = /^\/?[A-Za-z0-9_.][A-Za-z0-9_./,:+@-]*$/
const plainDir = (d: string): boolean => PLAIN_DIR.test(d) && !d.split('/').includes('..')

/** The file that marks the default ssh runs folder as dvitest's (sshTransport). */
const OWN_MARK = '.dvitest-runs'

export function sshTransport(): Transport {
  return {
    name: 'ssh',
    probe: sshProbe,
    slotState: sshSlotState,
    async run(r) {
      const t = r.target
      const base = t.dir ?? SSH_RUNS
      const rel = r.cwd === r.top ? '.' : relative(r.top, r.cwd)
      // A WALLED TARGET'S rsync gets the runs folder in `--rsync-path`, which one rsync splits into words
      // as a shell would and the other does not: only a plain path reads the same to both
      if (walled(t) && !plainDir(base)) return notReady(r, `the runs folder (dir) ${JSON.stringify(base)} is not a plain path: on a target with a wrap line it is an absolute path, or one relative to the home folder, of letters, digits and _ . / , : + @ - with no .. part`)
      // the runs folder, and THE JANITOR: a run folder whose run is gone goes (its pid is dead; or
      // it has no pid and its run id is over an hour old: the connection was lost after the sync)
      const prepare = [
        `R=${shellQuote(base)}; case $R in /*) ;; *) R="$HOME/$R" ;; esac`,
        // THE DEFAULT IS DVITEST'S ONLY BY ITS MARK: ~/dv-runs is a plain name in the user's home, so the chmod and the
        // janitor below touch it only when it holds OWN_MARK as a plain file (dvitest made it), or a listing that worked
        // shows it empty; a link there, one it cannot list, or one that holds other files is not ready and stays as it
        // is. The mark is read AFTER the listing: another run's mark, written between the two, still counts (that run
        // writes it before its run folder). A set `dir` is the user's choice, used as it is
        ...(t.dir === undefined
          ? [
              `M="$R/${OWN_MARK}"`,
              `if [ -L "$R" ]; then echo '~/dv-runs is a link; remove it, or set dir' >&2; exit 125; fi`,
              `if [ -d "$R" ]; then l=$(ls -A "$R") || l='?'; if [ -n "$l" ] && ! { [ -f "$M" ] && [ ! -L "$M" ]; }; then if [ "$l" = '?' ]; then echo '~/dv-runs cannot be read; fix its mode, or set dir' >&2; else echo '~/dv-runs holds files dvitest did not make; move them, or set dir' >&2; fi; exit 125; fi; fi`,
            ]
          : []),
        // the runs folder is private, whatever the umask (one an older dvitest made is closed again)
        `( umask 077 && mkdir -p "$R" ) && chmod 700 "$R" || exit 125`,
        ...(t.dir === undefined ? [`: > "$R/${OWN_MARK}" || exit 125`] : []),
        ...(walled(t) ? [`( umask 077 && printf '%s\\n' '#!/bin/sh' ${shellQuote(rsyncBody())} > "$R/${RSYNC_LAUNCHER}.$$" && chmod 700 "$R/${RSYNC_LAUNCHER}.$$" && mv -f "$R/${RSYNC_LAUNCHER}.$$" "$R/${RSYNC_LAUNCHER}" ) || exit 125`] : []),
        'old=$(( $(date +%s) - 3600 ))',
        RM_RUN,
        // a run folder goes when its launcher is dead (its pid file names it); with no pid, or one that cannot be read,
        // when its run id is over an hour old (the connection was lost after the sync)
        `for d in "$R"/*; do [ -d "$d" ] || continue; pid=; [ -e "$d.pid" ] && pid=$(cat "$d.pid" 2>/dev/null); case $pid in ''|0*|*[!0-9]*) pid= ;; esac; if [ -n "$pid" ]; then kill -0 "$pid" 2>/dev/null && continue; else s=\${d##*/}; s=\${s%%-*}; case $s in ''|*[!0-9]*) continue ;; esac; [ "$((s / 1000))" -lt "$old" ] || continue; fi; rmrun "$d"; rm -f "$d.pid" "$d.sh"; done`,
        `for p in "$R"/*.pid; do [ -e "$p" ] || continue; [ -d "\${p%.pid}" ] && continue; pid=$(cat "$p" 2>/dev/null); case $pid in ''|0*|*[!0-9]*) pid= ;; esac; if [ -z "$pid" ] || ! kill -0 "$pid" 2>/dev/null; then rm -f "$p" "\${p%.pid}.sh"; fi; done`,
        // a launcher's temp pid file (PID_WRITE: `<folder>.pid.<its pid>`) goes once that pid is dead
        `for p in "$R"/*.pid.*; do [ -f "$p" ] || continue; pid=\${p##*.pid.}; case $pid in ''|0*|*[!0-9]*) continue ;; esac; kill -0 "$pid" 2>/dev/null || rm -f "$p"; done`,
        // THE RUN FOLDER, private: the tree goes in it under the top's own name, and the run's
        // TMPDIR beside it (script.ts); both go with it at the end. A FRESH one (no -p): a folder that is
        // there already (another run's, under the same id) is not ready, so two runs never share one
        `( umask 077 && mkdir "$R"/${shellQuote(r.run)} ) || exit 125; `,
      ].join('; ')
      const early = await pushHistory(r, ['git', 'rsync'], prepare)
      if (early !== null) return early
      const [cmd, ...pre] = sshLine(t, r.answerMs)
      // EXACTLY THE STAGED LIST: the folder holds it and nothing else; a link stays a link (no -L)
      const name = basename(r.send.dir)
      const dest = `${t.host!}:${base}/${r.run}/${name}/`
      const sync = await exec('rsync', 'rsync', ['-rlpt', '--delete', '-e', [cmd!, ...pre].map(shellQuote).join(' '), ...(walled(t) ? [`--rsync-path=${base}/${RSYNC_LAUNCHER}`] : []), `${r.send.dir}/`, dest], { signal: r.signal })
      if (r.signal.aborted) return { code: 130, stdout: Buffer.alloc(0) }
      if (sync.code !== 0) return notReady(r, `the tree could not be sent (${sync.stderr.trim().split('\n').pop() ?? sync.code})`, 255)
      // the wrapper: the script arrives on stdin, into a file only the user can read; the run in
      // its own process group; when this session's stdin closes (a Ctrl-C here, a lost
      // connection), the group is stopped; the run folder and the script go at the end
      const wrapper = [
        `R=${shellQuote(base)}; case $R in /*) ;; *) R="$HOME/$R" ;; esac`,
        `D="$R"/${shellQuote(r.run)}`,
        `[ -d "$D"/${shellQuote(name)} ] || { echo 'dvitest: target not ready: the tree did not arrive' >&2; exit 125; }`,
        // A CLOSED CONNECTION never cuts the clean-up short: SIGPIPE is ignored here (the run gets the default)
        LAUNCH_PIPE,
        PID_WRITE,
        LAUNCH_VARS,
        RM_RUN,
        launchStop(),
        `cleanup() { [ -n "$watcher" ] && kill "$watcher" 2>/dev/null; stopgroup; rmrun "$D"; rm -f "$D.pid" "$D.sh"; }`,
        'trap cleanup EXIT',
        `trap 'exit 130' INT TERM HUP`,
        // the script: its length in bytes, a newline, then the script
        LAUNCH_HEAD,
        'mask=$(umask); umask 077; head -c "$n" > "$D.sh"; umask "$mask"',
        `[ "$(( $(wc -c < "$D.sh") ))" = "$n" ] || { echo 'dvitest: target not ready: the run script did not arrive' >&2; exit 125; }`,
        // the session's stdin, kept for the watcher: a background job without job control reads
        // /dev/null instead
        'exec 4<&0',
        `cd "$D"/${shellQuote(name)}/${shellQuote(rel)} || exit 125`,
        // job control only while the run starts, so it gets a process group of its own; off again
        // at once, so bash prints no job lines
        'set -m',
        // A PLAIN RUN keeps the session's PATH (its bash too), as before: nothing of it is walled
        // (the run gets no handle on the session's input: fd 4 is the watcher's alone)
        '( trap - PIPE; exec env PATH="$DVT_SESSION_PATH" bash "$D.sh" ) </dev/null 4<&- &',
        'child=$!',
        'set +m',
        LAUNCH_WATCH,
        'watcher=$!',
        'wait "$child"; rc=$?',
        'exit "$rc"',
      ].join('\n')
      const input = Buffer.concat([Buffer.from(`${Buffer.byteLength(r.script)}\n`), Buffer.from(r.script)])
      const remote = sshCommand(walled(t) ? wrapLauncher(base, r.run, name, rel) : wrapper, walled(t))
      // THE LAUNCH STEP: the launcher starts on the target (unless a Ctrl-C came first)
      const launched = !r.signal.aborted
      const res = await exec('ssh', cmd!, [...pre, t.host!, remote], { signal: r.signal, onStderr: r.onStderr, keepStdin: true, input })
      return { code: res.code, stdout: res.stdout, ...(launched ? { launched } : {}) }
    },
    get stopWithinS() {
      return sshSeams.stopGraceS
    },
  }
}

/** The variables the run script of a WRAPPED target gets from the session (the launcher starts it
 *  with nothing else): who and where the user is, the language, the temp folder, and the user's
 *  runtime folder and bus (systemd's `--user`). The session's PATH comes as DVT_SESSION_PATH. */
const LAUNCH_ENV = ['HOME', 'USER', 'LOGNAME', 'LANG', 'LC_ALL', 'TMPDIR', 'XDG_RUNTIME_DIR', 'DBUS_SESSION_BUS_ADDRESS']

/** THE LAUNCHER OF A WRAPPED TARGET's run (ssh): the script the one ssh construction runs. Nothing of the session steers a
 *  program it starts: its bash and every helper come from the system's folders (the session's PATH
 *  is kept only as DVT_SESSION_PATH, for the script's own checks), no BASH_ENV or ENV is read, and
 *  the script runs in `/` with only LAUNCH_ENV (its one argument is the folder the run starts in).
 *  The script is kept in a private LAUNCH FOLDER outside the folder of the runs (`/run/user/<uid>`
 *  when it can write there, else the temp folder), which the script's wall check proves hidden in
 *  the wrap: bash reads it while the run goes on, so nothing the run can write may hold it. The
 *  launch folder, the run folder and its pid file go at the end, as the plain launcher's do. */
function wrapLauncher(base: string, run: string, name: string, rel: string): string {
  const q = shellQuote
  const wrapper = [
    `R=${q(base)}; case $R in /*) ;; *) R="$HOME/$R" ;; esac`,
    `D="$R"/${q(run)}`,
    `[ -d "$D"/${q(name)} ] || { echo 'dvitest: target not ready: the tree did not arrive' >&2; exit 125; }`,
    LAUNCH_PIPE,
    PID_WRITE,
    LAUNCH_VARS,
    "L=''",
    RM_RUN,
    launchStop(),
    `cleanup() { [ -n "$watcher" ] && kill "$watcher" 2>/dev/null; stopgroup; rmrun "$D"; rm -f "$D.pid"; [ -n "$L" ] && rm -rf "$L"; }`,
    'trap cleanup EXIT',
    `trap 'exit 130' INT TERM HUP`,
    'B=$(command -v bash) && case $B in /*) ;; *) false ;; esac || { echo "dvitest: target not ready: bash is not in the system\'s folders" >&2; exit 125; }',
    'LR=/run/user/$UID; { [ -d "$LR" ] && [ -w "$LR" ]; } || LR=${TMPDIR:-/tmp}',
    `L=$(umask 077 && mktemp -d "$LR/dvitest-launch.XXXXXX") || { L=''; echo 'dvitest: target not ready: cannot make the launch folder' >&2; exit 125; }`,
    // the script: its length in bytes, a newline, then the script
    LAUNCH_HEAD,
    'head -c "$n" > "$L/run.sh"',
    `[ "$(( $(wc -c < "$L/run.sh") ))" = "$n" ] || { echo 'dvitest: target not ready: the run script did not arrive' >&2; exit 125; }`,
    `keep=(); for v in ${LAUNCH_ENV.join(' ')}; do [ -n "\${!v+x}" ] && keep+=("$v=\${!v}"); done`,
    'exec 4<&0',
    'cd / || exit 125',
    'set -m',
    // the run gets no handle on the session's input (fd 4 is the watcher's alone)
    `( trap - PIPE; exec /usr/bin/env -i "\${keep[@]}" DVT_SESSION_PATH="$DVT_SESSION_PATH" DVT_LAUNCH="$L" PATH=${q(SYSTEM_PATH)} "$B" --noprofile --norc "$L/run.sh" "$D"/${q(name)}/${q(rel)} ) </dev/null 4<&- &`,
    'child=$!',
    'set +m',
    LAUNCH_WATCH,
    'watcher=$!',
    'wait "$child"; rc=$?',
    'exit "$rc"',
  ].join('\n')
  // the one ssh construction runs it: the session's PATH is kept aside, BASH_ENV and ENV are not read
  return wrapper
}

/** THE LAUNCHERS' SHARED LINES. SIGPIPE is ignored for the launcher's whole life (a closed connection
 *  never cuts its clean-up short); its run gets the default back (`trap - PIPE` in the subshell that
 *  execs it). */
const LAUNCH_PIPE = "trap '' PIPE"
/** Every variable the launchers read, set before anything else (none comes from the session). */
const LAUNCH_VARS = `child=''; watcher=''`
/** The first line on stdin: the script's length in bytes. */
const LAUNCH_HEAD = `IFS= read -r n || exit 125; case $n in ''|*[!0-9]*) exit 125 ;; esac`
/** THE STOP of the run's process group (`stopgroup`): TERM, then KILL once `sshSeams.stopGraceS` have
 *  passed with the group not yet empty. On a slot target the run's script stops its scope on the TERM
 *  (systemd KILLs what is left in it after 10 s, within this bound). */
const launchStop = (): string =>
  `stopgroup() { [ -n "$child" ] || return 0; kill -TERM -- "-$child" 2>/dev/null || return 0; local i=0; while [ "$i" -lt ${Math.round(sshSeams.stopGraceS * 10)} ]; do kill -0 -- "-$child" 2>/dev/null || return 0; sleep 0.1; i=$((i + 1)); done; kill -KILL -- "-$child" 2>/dev/null; return 0; }`
/** The watcher: the end of the session's stdin (a Ctrl-C there, a lost connection) stops the run's group. */
const LAUNCH_WATCH = `{ cat >/dev/null; stopgroup; } <&4 &`

/** THE REHEARSAL of a built-in transport's run of `r`, before its first start: the probe and the
 *  run, with every start scanned (`exec`) and none made, so a part that looks like a credential is
 *  found before anything is started, not halfway through. The first such part, or null (also for a
 *  transport of the user's own, which starts nothing here). Its local steps (rtest's index and its
 *  ignore check) run as in the run itself. */
export async function rehearseOutbound(r: TransportRun): Promise<OutboundHit | null> {
  if (typeof r.target.transport === 'object') return null
  const tr = transportFor(r.target)
  try {
    await REHEARSAL.run(true, async () => {
      await tr.probe(r.target, { answerMs: r.answerMs, signal: r.signal })
      await tr.run({ ...r, onStderr: () => {} })
    })
  } catch (e) {
    if (e instanceof OutboundRefused) return e.hit
    // any other failure is the run's own, and the run meets it again
  }
  return null
}

/** The transport of a target. */
export function transportFor(t: Target): Transport {
  if (typeof t.transport === 'object') return t.transport
  return t.transport === 'rtest' ? rtestTransport() : sshTransport()
}

/** The ssh transport's default runs folder (under HOME), and the folders the git caches are in by
 *  default: under HOME on an ssh target, and rtest's cache folder. */
const SSH_RUNS = 'dv-runs'
const SSH_GIT_ROOT = '.dvitest/git'
const RTEST_GIT_ROOT = '/work/caches/dvitest/git'

/** Where the history of project `key` lives on target `t`. */
export function defaultGitDir(t: Target, key: string): string {
  if (t.gitDir !== undefined) return t.gitDir
  return `${t.transport === 'rtest' ? RTEST_GIT_ROOT : SSH_GIT_ROOT}/${key}.git`
}
