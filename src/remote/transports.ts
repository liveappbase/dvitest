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
// CTRL-C: the run's signal makes the transport stop the run on the target and wait for it: rtest
// closes the session's stdin and the server stops the run's process group; the ssh transport's
// wrapper does the same when its stdin closes.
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
import { shellQuote } from './script.js'
import { scanOutbound } from './sendcheck.js'
import { OWN_CONFIG, ownEnv, USER_GIT, USER_GIT_ENV, userConfigEnv, userEnv } from './store.js'
import type { Target, Transport, TransportResult, TransportRun } from './types.js'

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
    const stop = () => {
      // closing stdin is what tells the far side to stop; then the child itself
      child.stdin?.end()
      child.kill('SIGTERM')
    }
    if (o.signal?.aborted) stop()
    o.signal?.addEventListener('abort', stop, { once: true })
    child.on('error', (e) => {
      err += String(e)
    })
    child.on('close', (code, sig) => {
      o.signal?.removeEventListener('abort', stop)
      resolve({ code: code ?? (sig === 'SIGKILL' ? 137 : 143), stdout: Buffer.concat(out), stderr: err })
    })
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

/** One command on the target over ssh; its stderr is kept for the reason line. */
function sshRun(r: TransportRun, script: string): Promise<Done> {
  const [cmd, ...pre] = sshLine(r.target, r.answerMs)
  return exec('ssh', cmd!, [...pre, r.target.host!, `bash -c ${shellQuote(script)}`], { signal: r.signal })
}

const notReady = (r: TransportRun, why: string, code = 125): TransportResult => {
  r.onStderr(Buffer.from(`dvitest: target not ready: ${why}\n`))
  return { code, stdout: Buffer.alloc(0) }
}

/** The layout of the history repository on a target: one written by an older dvitest (no
 *  layout file, or an older one) may hold commits that were never scanned, and is rebuilt. */
export const HISTORY_LAYOUT = '3'

/** What a push from the store never does, whatever a config says: follow tags, sign, send push
 *  options, or push submodules. */
const PUSH_CONFIG = ['-c', 'push.followTags=false', '-c', 'push.gpgSign=false', '-c', 'push.pushOption=', '-c', 'push.recurseSubmodules=no']

/** Make the bare repository on the target (first use; rebuilt when its layout is older) and push
 *  the run's snapshot and the default branch. */
async function pushHistory(r: TransportRun, prepare = ''): Promise<TransportResult | null> {
  const t = r.target
  const g = shellQuote(r.gitDir)
  // THE OBJECT FORMAT of the history (a sha256 checkout pushes sha256 objects): the repository on
  // the target is made in it, and one of the other format is made again
  const sha256 = r.history !== null && r.history.head.length === 64
  const made = await sshRun(
    r,
    [
      `${prepare}G=${g}; case $G in /*) ;; *) G="$HOME/$G" ;; esac`,
      // an older layout: its objects may hold what no scan read; a bare repository only
      `if [ -f "$G/HEAD" ] && [ -d "$G/objects" ] && [ "$(cat "$G/dvitest-layout" 2>/dev/null)" != ${HISTORY_LAYOUT} ]; then rm -rf "$G" || exit 125; fi`,
      // the other object format (an old git that cannot say counts as sha1)
      ...(r.history === null
        ? []
        : [`if [ -d "$G/objects" ] && [ "$(git --git-dir="$G" rev-parse --show-object-format 2>/dev/null)" ${sha256 ? '!=' : '='} sha256 ]; then rm -rf "$G" || exit 125; fi`]),
      // the layout file first: a run that comes at the same time never sees a repository without it
      // PRIVATE, whatever the umask: the folders up to it 0700, and `--shared=0600` makes every
      // folder a later push adds 0700 too
      `[ -d "$G/objects" ] || ( umask 077 && mkdir -p "$G" && printf '%s\\n' ${HISTORY_LAYOUT} > "$G/dvitest-layout" && git init -q --bare --shared=0600${sha256 ? ' --object-format=sha256' : ''} "$G" )`,
    ].join('; '),
  )
  if (r.signal.aborted) return { code: 130, stdout: Buffer.alloc(0) }
  if (made.code !== 0) return notReady(r, `the target could not make the run folder or keep the history (${made.stderr.trim().split('\n').pop() ?? made.code})`, made.code === 255 ? 255 : 125)
  if (r.history === null) return null
  const refs = [`+${r.history.head}:refs/dvitest/${r.run}/head`, ...(r.history.base === null ? [] : [`+${r.history.base.sha}:refs/dvitest/${r.run}/base`])]
  // FROM THE STORE, never the user's repository; nothing of the user's config decides what goes
  const env = ownEnv({ GIT_SSH_COMMAND: sshLine(t, r.answerMs).map(shellQuote).join(' ') }, childEnv())
  const pushed = await exec('git push', 'git', ['--git-dir', r.history.repo, ...OWN_CONFIG, ...PUSH_CONFIG, 'push', '-q', '--no-verify', '--no-follow-tags', '--no-signed', `${t.host!}:${r.gitDir}`, ...refs], {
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
  const early = await pushHistory(r)
  if (early !== null) return early
  // rtest sends the folder it is given (the staged list), and runs the script from the same
  // place in it as the folder it is started from
  const cwd = join(r.send.dir, relative(r.top, r.cwd))
  mkdirSync(cwd, { recursive: true })
  // the client keeps the session's stdin open while it runs: no TTY, so the server stops the
  // run when it closes (a Ctrl-C here)
  const res = await exec('rtest', t.rtest ?? 'rtest', ['-H', t.host!, '-C', root, '--', r.script], { cwd, env, signal: r.signal, onStderr: r.onStderr, keepStdin: true })
  return { code: res.code, stdout: res.stdout }
}

/** The file that marks the default ssh runs folder as dvitest's (sshTransport). */
const OWN_MARK = '.dvitest-runs'

export function sshTransport(): Transport {
  return {
    name: 'ssh',
    probe: sshProbe,
    async run(r) {
      const t = r.target
      const base = t.dir ?? 'dv-runs'
      const rel = r.cwd === r.top ? '.' : relative(r.top, r.cwd)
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
        'old=$(( $(date +%s) - 3600 ))',
        `for d in "$R"/*; do [ -d "$d" ] || continue; if [ -e "$d.pid" ]; then pid=$(cat "$d.pid" 2>/dev/null); if [ -n "$pid" ] && kill -0 "$pid" 2>/dev/null; then continue; fi; else s=\${d##*/}; s=\${s%%-*}; case $s in ''|*[!0-9]*) continue ;; esac; [ "$((s / 1000))" -lt "$old" ] || continue; fi; rm -rf "$d" "$d.pid" "$d.sh"; done`,
        `for p in "$R"/*.pid; do [ -e "$p" ] || continue; [ -d "\${p%.pid}" ] && continue; pid=$(cat "$p" 2>/dev/null); if [ -z "$pid" ] || ! kill -0 "$pid" 2>/dev/null; then rm -f "$p" "\${p%.pid}.sh"; fi; done`,
        // THE RUN FOLDER, private: the tree goes in it under the top's own name, and the run's
        // TMPDIR beside it (script.ts); both go with it at the end
        `( umask 077 && mkdir -p "$R"/${shellQuote(r.run)} ) || exit 125; `,
      ].join('; ')
      const early = await pushHistory(r, prepare)
      if (early !== null) return early
      const [cmd, ...pre] = sshLine(t, r.answerMs)
      // EXACTLY THE STAGED LIST: the folder holds it and nothing else; a link stays a link (no -L)
      const name = basename(r.send.dir)
      const dest = `${t.host!}:${base}/${r.run}/${name}/`
      const sync = await exec('rsync', 'rsync', ['-rlpt', '--delete', '-e', [cmd!, ...pre].map(shellQuote).join(' '), `${r.send.dir}/`, dest], { signal: r.signal })
      if (r.signal.aborted) return { code: 130, stdout: Buffer.alloc(0) }
      if (sync.code !== 0) return notReady(r, `the tree could not be sent (${sync.stderr.trim().split('\n').pop() ?? sync.code})`, 255)
      // the wrapper: the script arrives on stdin, into a file only the user can read; the run in
      // its own process group; when this session's stdin closes (a Ctrl-C here, a lost
      // connection), the group is stopped; the run folder and the script go at the end
      const wrapper = [
        `R=${shellQuote(base)}; case $R in /*) ;; *) R="$HOME/$R" ;; esac`,
        `D="$R"/${shellQuote(r.run)}`,
        `[ -d "$D"/${shellQuote(name)} ] || { echo 'dvitest: target not ready: the tree did not arrive' >&2; exit 125; }`,
        'echo $$ > "$D.pid"',
        `child=''; watcher=''`,
        `cleanup() { [ -n "$watcher" ] && kill "$watcher" 2>/dev/null; [ -n "$child" ] && kill -TERM -- "-$child" 2>/dev/null; rm -rf "$D" "$D.pid" "$D.sh"; }`,
        'trap cleanup EXIT',
        `trap 'exit 130' INT TERM HUP`,
        // the script: its length in bytes, a newline, then the script
        'IFS= read -r n || exit 125',
        `case $n in ''|*[!0-9]*) exit 125 ;; esac`,
        'mask=$(umask); umask 077; head -c "$n" > "$D.sh"; umask "$mask"',
        `[ "$(( $(wc -c < "$D.sh") ))" = "$n" ] || { echo 'dvitest: target not ready: the run script did not arrive' >&2; exit 125; }`,
        // the session's stdin, kept for the watcher: a background job without job control reads
        // /dev/null instead
        'exec 4<&0',
        `cd "$D"/${shellQuote(name)}/${shellQuote(rel)} || exit 125`,
        // job control only while the run starts, so it gets a process group of its own; off again
        // at once, so bash prints no job lines
        'set -m',
        'bash "$D.sh" </dev/null &',
        'child=$!',
        'set +m',
        `{ cat >/dev/null; kill -TERM -- "-$child" 2>/dev/null; } <&4 &`,
        'watcher=$!',
        'wait "$child"; rc=$?',
        'exit "$rc"',
      ].join('\n')
      const input = Buffer.concat([Buffer.from(`${Buffer.byteLength(r.script)}\n`), Buffer.from(r.script)])
      const res = await exec('ssh', cmd!, [...pre, t.host!, `bash -c ${shellQuote(wrapper)}`], { signal: r.signal, onStderr: r.onStderr, keepStdin: true, input })
      return { code: res.code, stdout: res.stdout }
    },
  }
}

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

/** Where the history of project `key` lives on target `t`. */
export function defaultGitDir(t: Target, key: string): string {
  if (t.gitDir !== undefined) return t.gitDir
  return t.transport === 'rtest' ? `/work/caches/dvitest/git/${key}.git` : `.dvitest/git/${key}.git`
}
