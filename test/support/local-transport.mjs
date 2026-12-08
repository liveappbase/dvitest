// A FAKE TRANSPORT for the plugin cells: a target on this machine. It lives in the tests, never in
// shipped code.
//
// It counts its calls (one line per call in DVT_TRANSPORT_LOG: `probe NAME` or `run NAME`), copies
// EXACTLY what a real transport sends (the run's `send`: the files of the one list, from the folder
// they were staged in; links as links) into a fresh run folder under DVT_FAKE_ROOT (the tree in it
// under the top's own name, as the real transports put it), runs dvitest's
// target script there with bash in its own process group, with only PATH and HOME from this
// environment, and removes the run folder at the end. A Ctrl-C (the run's signal) stops the whole
// process group, as a real target does. A build whose run has no `send` (before the one list) is
// copied the way its real transports sent: the whole folder, minus `.git` and what git ignores.
// The history goes as the real transports push it (`pushHistory`): from the run's history store
// into the target's own repository (`gitDir`, by default `target-git/` of the fixture).
//
// DVT_FAKE_<NAME> (NAME = the target's name, upper case) plays a part:
//   hang         the probe never answers
//   refuse       the probe fails at once
//   not-ready    the run ends with 125 before it starts
//   die-after    the run is killed, and the transport ends with 255, after `started`
//   no-blob      the result comes back without its report
//   garble       the report comes back cut in half
//   version      the report says another vitest version
//   rc1-green    the target says exit code 1 with a report that has no failure
//   drop-file    one of the report's test files is dropped (a report that lost a file)
//   throw        the transport throws before it calls the target
// DVT_FAKE_CI=<value>: the target's own environment sets CI to it, as rtest's server sets CI=true.
// DVT_FAKE_ENV=<JSON object>: more variables of the target's own environment (a CI provider's, ...).
// DVT_FAKE_TREE_<NAME>=<JSON {drop?: [path], write?: {path: text}}>: after the copy, the run folder of
// that target loses the files `drop` names and gets the files `write` names (a mirror that kept an
// old copy, a file its transport left out, an ignored file from an earlier run).
// A `target-beside/` folder next to DVT_FAKE_ROOT: its files are put in the run folder, beside the
// tree (a target that has its own file at `../x` from its top).
// DVT_FAKE_INFLIGHT=<JSON {out, dirs: {name: folder}}>: when a run starts, one JSON line in `out`: for
// each named queue folder, what `listInFlight` lists there (what a status reader sees mid-run).
// DVT_FAKE_STALL_MS=<ms>: after `die-after` set its kill, this process's event loop is blocked for
// that long, as on a busy host: the run on the target may end before the kill is due.
import { spawn, execFileSync } from 'node:child_process'
import { appendFileSync, cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, readlinkSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { basename, dirname, join, relative } from 'node:path'

const log = (line) => {
  if (process.env.DVT_TRANSPORT_LOG) appendFileSync(process.env.DVT_TRANSPORT_LOG, `${line}\n`)
}
const part = (name) => process.env[`DVT_FAKE_${name.toUpperCase().replace(/[^A-Z0-9]/g, '_')}`] ?? 'ok'

function copyFile(from, to) {
  let st
  try {
    st = lstatSync(from)
  } catch {
    return
  }
  mkdirSync(dirname(to), { recursive: true })
  if (st.isSymbolicLink()) symlinkSync(readlinkSync(from), to)
  else if (st.isFile()) cpSync(from, to)
}

/** What the transport was given: the files of the list, from the folder they were staged in. */
function copySent(send, dest) {
  for (const rel of send.files) copyFile(join(send.dir, rel), join(dest, rel))
}

/** A build with no `send`: the whole folder, minus `.git` (at any depth) and what git ignores
 *  (as the rsync excludes of that build did). */
function copyWhole(top, dest) {
  const ignored = new Set(execFileSync('git', ['-C', top, 'ls-files', '-z', '--others', '--ignored', '--exclude-standard', '--directory'], { encoding: 'utf8' }).split('\0').filter(Boolean))
  const walk = (rel) => {
    for (const name of readdirSync(join(top, rel))) {
      if (name === '.git') continue
      const r = rel === '' ? name : `${rel}/${name}`
      const st = lstatSync(join(top, r))
      if (ignored.has(st.isDirectory() ? `${r}/` : r)) continue
      if (st.isDirectory() && !st.isSymbolicLink()) walk(r)
      else copyFile(join(top, r), join(dest, r))
    }
  }
  walk('')
}

function rewrite(tar, fn) {
  const dir = mkdtempSync(join(process.env.DVT_FAKE_ROOT, 'tar-'))
  try {
    execFileSync('tar', ['-C', dir, '-xf', '-'], { input: tar })
    fn(dir)
    return execFileSync('tar', ['-C', dir, '-cf', '-', '.'], { maxBuffer: 256 * 1024 * 1024 })
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

/** The history, as the real transports push it: from the history store dvitest owns (a build
 *  before the store: the tree's own `.git`) into the target's repository, by explicit refspecs. */
function pushHistory(r) {
  if (r.history === null || r.history === undefined) return
  const g = r.gitDir
  const env = { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' }
  for (const k of Object.keys(env)) if (k.startsWith('GIT_') && !k.startsWith('GIT_CONFIG')) delete env[k]
  try {
    execFileSync('git', ['--git-dir', g, 'rev-parse', '--git-dir'], { env, stdio: 'ignore' })
  } catch {
    execFileSync('git', ['init', '-q', '--bare', g], { env, stdio: 'ignore' })
  }
  const from = r.history.repo ?? join(r.top, '.git')
  const refs = [`+${r.history.head}:refs/dvitest/${r.run}/head`, ...(r.history.base ? [`+${r.history.base.sha}:refs/dvitest/${r.run}/base`] : [])]
  execFileSync('git', ['--git-dir', from, '-c', 'core.hooksPath=/dev/null', 'push', '-q', '--no-verify', '--no-follow-tags', g, ...refs], { env, stdio: 'ignore' })
}

const blobFiles = (dir) => readdirSync(join(dir, 'blob')).map((f) => join(dir, 'blob', f))

export function localTransport() {
  return {
    name: 'local-fake',
    async probe(t, o) {
      log(`probe ${t.name}`)
      const p = part(t.name)
      if (p === 'hang') await new Promise((resolve) => o.signal.addEventListener('abort', resolve, { once: true }))
      if (p === 'refuse') throw new Error('connection refused')
    },
    async run(r) {
      log(`run ${r.target.name}`)
      if (process.env.DVT_FAKE_INFLIGHT) {
        const { out, dirs } = JSON.parse(process.env.DVT_FAKE_INFLIGHT)
        const { listInFlight } = await import('../../dist/src/queue/index.js')
        appendFileSync(out, `${JSON.stringify(Object.fromEntries(Object.entries(dirs).map(([k, d]) => [k, listInFlight(d)])))}\n`)
      }
      const p = part(r.target.name)
      if (p === 'not-ready') {
        r.onStderr(Buffer.from('dvitest: target not ready: the fake says so\n'))
        return { code: 125, stdout: Buffer.alloc(0) }
      }
      if (p === 'throw') throw new Error('the fake transport throws')
      mkdirSync(process.env.DVT_FAKE_ROOT, { recursive: true })
      // the run folder holds the tree under the top's own name, as the real transports put it (the
      // run's TMPDIR goes beside it), and goes at the end
      const runFolder = join(process.env.DVT_FAKE_ROOT, `run-${r.run}`)
      mkdirSync(runFolder)
      const runDir = join(runFolder, basename(r.send?.dir ?? r.top))
      mkdirSync(runDir)
      // a target that has its own files beside the tree (`../x` from its top): the files of the
      // fixture's `target-beside/` folder, when there is one
      const beside = join(dirname(process.env.DVT_FAKE_ROOT), 'target-beside')
      if (existsSync(beside)) cpSync(beside, runFolder, { recursive: true })
      if (r.send !== undefined) copySent(r.send, runDir)
      else copyWhole(r.top, runDir)
      const tree = JSON.parse(process.env[`DVT_FAKE_TREE_${r.target.name.toUpperCase().replace(/[^A-Z0-9]/g, '_')}`] ?? '{}')
      for (const rel of tree.drop ?? []) rmSync(join(runDir, rel), { force: true })
      for (const [rel, text] of Object.entries(tree.write ?? {})) {
        mkdirSync(dirname(join(runDir, rel)), { recursive: true })
        writeFileSync(join(runDir, rel), text)
      }
      pushHistory(r)
      const cwd = join(runDir, relative(r.top, r.cwd))
      mkdirSync(cwd, { recursive: true })
      const child = spawn('bash', ['-c', r.script], {
        cwd,
        env: { PATH: `${dirname(process.execPath)}:${process.env.PATH}`, HOME: process.env.HOME, ...(process.env.DVT_FAKE_CI ? { CI: process.env.DVT_FAKE_CI } : {}), ...JSON.parse(process.env.DVT_FAKE_ENV ?? '{}') },
        detached: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      })
      const chunks = []
      let died = false
      child.stdout.on('data', (c) => chunks.push(c))
      child.stderr.on('data', (c) => {
        r.onStderr(c)
        if (p === 'die-after' && !died && c.toString().includes(`dvitest: started ${r.run}`)) {
          died = true
          setTimeout(() => {
            // the run may have ended by itself before the kill was due (a late event loop here): a
            // group of only an unreaped leader then refuses the kill (EPERM on macOS), and an
            // error thrown from this timer would end the run's process before its cleanup
            try {
              process.kill(-child.pid, 'SIGKILL')
            } catch {
              /* gone already */
            }
          }, 200)
          const stall = Number(process.env.DVT_FAKE_STALL_MS ?? 0)
          if (stall > 0) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, stall)
        }
      })
      const stop = () => {
        try {
          process.kill(-child.pid, 'SIGTERM')
        } catch {}
      }
      r.signal.addEventListener('abort', stop, { once: true })
      const code = await new Promise((resolve) => child.on('close', (c, s) => resolve(c ?? 128 + (s === 'SIGKILL' ? 9 : 15))))
      r.signal.removeEventListener('abort', stop)
      if (process.env.DVT_FAKE_KEEP !== '1') rmSync(runFolder, { recursive: true, force: true })
      if (died) return { code: 255, stdout: Buffer.alloc(0) }
      let stdout = Buffer.concat(chunks)
      if (p === 'no-blob') stdout = rewrite(stdout, (d) => rmSync(join(d, 'blob'), { recursive: true, force: true }))
      if (p === 'garble') stdout = rewrite(stdout, (d) => blobFiles(d).forEach((f) => writeFileSync(f, readFileSync(f, 'utf8').slice(0, 200))))
      if (p === 'version') stdout = rewrite(stdout, (d) => blobFiles(d).forEach((f) => writeFileSync(f, readFileSync(f, 'utf8').replace(/"\d+\.\d+\.\d+"/, '"0.0.1"'))))
      if (p === 'rc1-green') stdout = rewrite(stdout, (d) => writeFileSync(join(d, 'rc'), '1\n'))
      if (p === 'drop-file') {
        stdout = rewrite(stdout, (d) => blobFiles(d).forEach((f) => {
          // the blob's file list is its third element: an array of references; drop the last one
          const v = JSON.parse(readFileSync(f, 'utf8'))
          const files = v[Number(v[0][1])]
          if (Array.isArray(files)) files.pop()
          writeFileSync(f, JSON.stringify(v))
        }))
      }
      return { code, stdout }
    },
  }
}
