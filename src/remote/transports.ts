// The two built-in transports. Both use the user's own `ssh` (its config, agent and jump hosts
// apply) and push the history the same way; they differ in how the tree gets there and how the
// script runs.
//
// RTEST (github.com/tomMoulard/rtest): its client syncs the tree to the server's mirror of this
// checkout (ignored files and `.git` are never sent), copies it into a private run folder, runs the
// script there behind the server's own queue, and deletes the run folder at the end. The mirror
// STAYS on the server for the next run: that is why the send check runs before any call.
//
// SSH: rsync sends the tree (ignored files and `.git` excluded, as rtest does) into a fresh run
// folder under `dir` (default ~/.dvitest/runs), the script runs there in its own process group,
// and the folder is deleted at the end. A run folder whose run is gone is deleted at the next start.
//
// CTRL-C: the run's signal makes the transport stop the run on the target and wait for it: rtest
// closes the session's stdin and the server stops the run's process group; the ssh transport's
// wrapper does the same when its stdin closes.
//
// THE HISTORY: HEAD and the default branch are pushed with `git push` over the same ssh, into a
// bare repository on the target (made on first use), as refs/dvitest/<run>/head and .../base.
import { spawn } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { shellQuote } from './script.js'
import type { Target, Transport, TransportResult, TransportRun } from './types.js'

const sshWords = (t: Target): string[] => t.ssh ?? ['ssh']

interface Done {
  code: number
  stdout: Buffer
  stderr: string
}

/** Run a child; stderr goes to `onStderr` (or is kept), stdout is kept. The signal stops it. */
function exec(
  cmd: string,
  args: string[],
  o: { cwd?: string; env?: NodeJS.ProcessEnv; signal?: AbortSignal; onStderr?: (c: Buffer) => void; keepStdin?: boolean },
): Promise<Done> {
  return new Promise((resolve) => {
    let child: ReturnType<typeof spawn>
    try {
      child = spawn(cmd, args, { cwd: o.cwd, env: o.env ?? process.env, stdio: [o.keepStdin ? 'pipe' : 'ignore', 'pipe', 'pipe'] })
    } catch (e) {
      resolve({ code: 127, stdout: Buffer.alloc(0), stderr: String(e) })
      return
    }
    const out: Buffer[] = []
    let err = ''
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
  const [cmd, ...pre] = sshWords(t)
  const secs = Math.max(1, Math.ceil(o.answerMs / 1000))
  const r = await exec(cmd!, [...pre, '-o', 'BatchMode=yes', '-o', `ConnectTimeout=${secs}`, t.host!, 'true'], { signal: o.signal })
  if (o.signal.aborted) throw new Error(`no answer in ${secs} s`)
  if (r.code !== 0) throw new Error(r.stderr.trim().split('\n').pop() || `ssh exited with ${r.code}`)
}

/** One command on the target over ssh; its stderr is kept for the reason line. */
function sshRun(t: Target, script: string, signal: AbortSignal): Promise<Done> {
  const [cmd, ...pre] = sshWords(t)
  return exec(cmd!, [...pre, '-o', 'BatchMode=yes', t.host!, `bash -c ${shellQuote(script)}`], { signal })
}

const notReady = (r: TransportRun, why: string, code = 125): TransportResult => {
  r.onStderr(Buffer.from(`dvitest: target not ready: ${why}\n`))
  return { code, stdout: Buffer.alloc(0) }
}

/** Make the bare repository on the target (first use) and push HEAD and the default branch. */
async function pushHistory(r: TransportRun, prepare = ''): Promise<TransportResult | null> {
  const t = r.target
  const g = shellQuote(r.gitDir)
  const made = await sshRun(t, `${prepare}G=${g}; case $G in /*) ;; *) G="$HOME/$G" ;; esac; [ -d "$G/objects" ] || { mkdir -p "$G" && git init -q --bare "$G"; }`, r.signal)
  if (r.signal.aborted) return { code: 130, stdout: Buffer.alloc(0) }
  if (made.code !== 0) return notReady(r, `the target could not keep the history (${made.stderr.trim().split('\n').pop() ?? made.code})`, made.code === 255 ? 255 : 125)
  if (r.history === null) return null
  const refs = [`+${r.history.head}:refs/dvitest/${r.run}/head`, ...(r.history.base === null ? [] : [`+${r.history.base.sha}:refs/dvitest/${r.run}/base`])]
  const env = { ...process.env, GIT_SSH_COMMAND: sshWords(t).map(shellQuote).join(' ') + ' -o BatchMode=yes' }
  const pushed = await exec('git', ['-C', r.top, 'push', '-q', '--no-verify', `${t.host!}:${r.gitDir}`, ...refs], { env, signal: r.signal })
  if (r.signal.aborted) return { code: 130, stdout: Buffer.alloc(0) }
  if (pushed.code !== 0) return notReady(r, `the history push failed (${pushed.stderr.trim().split('\n').pop() ?? pushed.code})`)
  return null
}

export function rtestTransport(): Transport {
  return {
    name: 'rtest',
    probe: sshProbe,
    async run(r) {
      const t = r.target
      const early = await pushHistory(r)
      if (early !== null) return early
      const env: NodeJS.ProcessEnv = { ...process.env }
      if (t.ssh !== undefined) env.RTEST_SSH = t.ssh.join(' ')
      // the client keeps the session's stdin open while it runs: no TTY, so the server stops the
      // run when it closes (a Ctrl-C here)
      const res = await exec(t.rtest ?? 'rtest', ['-H', t.host!, '-C', r.top, '--', r.script], { cwd: r.cwd, env, signal: r.signal, onStderr: r.onStderr, keepStdin: true })
      return { code: res.code, stdout: res.stdout }
    },
  }
}

/** rsync's patterns for what git ignores, and `.git`: what rtest leaves out too. */
async function excludes(top: string): Promise<string[]> {
  const r = await exec('git', ['-C', top, 'ls-files', '-z', '--others', '--ignored', '--exclude-standard', '--directory'], {})
  if (r.code !== 0) throw new Error('git ls-files failed')
  const esc = (p: string) => p.replace(/[[\]*?\\]/g, (c) => `\\${c}`)
  return ['.git', ...r.stdout.toString('utf8').split('\0').filter(Boolean).map((p) => `/${esc(p)}`)]
}

export function sshTransport(): Transport {
  return {
    name: 'ssh',
    probe: sshProbe,
    async run(r) {
      const t = r.target
      const base = t.dir ?? '.dvitest/runs'
      const rel = r.cwd === r.top ? '.' : r.cwd.slice(r.top.length + 1)
      const D = `"$R"/${shellQuote(r.run)}`
      // the runs folder, and the JANITOR: a run folder whose run is gone goes
      const prepare = `R=${shellQuote(base)}; case $R in /*) ;; *) R="$HOME/$R" ;; esac; mkdir -p "$R" || exit 125; for p in "$R"/*.pid; do [ -e "$p" ] || continue; pid=$(cat "$p" 2>/dev/null); if [ -z "$pid" ] || ! kill -0 "$pid" 2>/dev/null; then rm -rf "\${p%.pid}" "$p"; fi; done; `
      const early = await pushHistory(r, prepare)
      if (early !== null) return early
      let tmp: string | null = null
      try {
        tmp = mkdtempSync(join(tmpdir(), 'dvitest-rsync-'))
        const list = join(tmp, 'exclude')
        writeFileSync(list, `${(await excludes(r.top)).join('\n')}\n`)
        const [cmd, ...pre] = sshWords(t)
        const dest = `${t.host!}:${base}/${r.run}/`
        const sync = await exec('rsync', ['-rlpt', '--delete', `--exclude-from=${list}`, '-e', [cmd!, ...pre, '-o', 'BatchMode=yes'].map(shellQuote).join(' '), `${r.top}/`, dest], { signal: r.signal })
        if (r.signal.aborted) return { code: 130, stdout: Buffer.alloc(0) }
        if (sync.code !== 0) return notReady(r, `the tree could not be sent (${sync.stderr.trim().split('\n').pop() ?? sync.code})`, 255)
      } finally {
        if (tmp !== null) rmSync(tmp, { recursive: true, force: true })
      }
      // the wrapper: the run in its own process group; when this session's stdin closes (a
      // Ctrl-C here, a lost connection), the group is stopped; the run folder goes at the end
      const wrapper = [
        `R=${shellQuote(base)}; case $R in /*) ;; *) R="$HOME/$R" ;; esac`,
        `D=${D}`,
        `[ -d "$D" ] || { echo 'dvitest: target not ready: the tree did not arrive' >&2; exit 125; }`,
        'echo $$ > "$D.pid"',
        `child=''; watcher=''`,
        `cleanup() { [ -n "$watcher" ] && kill "$watcher" 2>/dev/null; [ -n "$child" ] && kill -TERM -- "-$child" 2>/dev/null; rm -rf "$D" "$D.pid"; }`,
        'trap cleanup EXIT',
        `trap 'exit 130' INT TERM HUP`,
        // the session's stdin, kept for the watcher: a background job without job control reads
        // /dev/null instead
        'exec 4<&0',
        `cd "$D"/${shellQuote(rel)} || exit 125`,
        // job control only while the run starts, so it gets a process group of its own; off again
        // at once, so bash prints no job lines (they would show the script)
        'set -m',
        `bash -c ${shellQuote(r.script)} </dev/null &`,
        'child=$!',
        'set +m',
        `{ cat >/dev/null; kill -TERM -- "-$child" 2>/dev/null; } <&4 &`,
        'watcher=$!',
        'wait "$child"; rc=$?',
        'exit "$rc"',
      ].join('\n')
      const [cmd, ...pre] = sshWords(t)
      const res = await exec(cmd!, [...pre, '-o', 'BatchMode=yes', t.host!, `bash -c ${shellQuote(wrapper)}`], { signal: r.signal, onStderr: r.onStderr, keepStdin: true })
      return { code: res.code, stdout: res.stdout }
    },
  }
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
