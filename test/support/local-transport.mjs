// A FAKE TRANSPORT for the plugin cells: a target on this machine. It lives in the tests, never in
// shipped code.
//
// It counts its calls (one line per call in DVT_TRANSPORT_LOG: `probe NAME` or `run NAME`), copies
// what git would send (tracked files and untracked files that are not ignored; links as links)
// into a fresh run folder under DVT_FAKE_ROOT, runs dvitest's target script there with bash in its
// own process group, with only PATH and HOME from this environment, and removes the run folder at
// the end. A Ctrl-C (the run's signal) stops the whole process group, as a real target does.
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
import { spawn, execFileSync } from 'node:child_process'
import { appendFileSync, cpSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, readlinkSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { dirname, join, relative } from 'node:path'

const log = (line) => {
  if (process.env.DVT_TRANSPORT_LOG) appendFileSync(process.env.DVT_TRANSPORT_LOG, `${line}\n`)
}
const part = (name) => process.env[`DVT_FAKE_${name.toUpperCase().replace(/[^A-Z0-9]/g, '_')}`] ?? 'ok'

function copyTree(top, dest) {
  const out = execFileSync('git', ['-C', top, 'ls-files', '-z', '--cached', '--others', '--exclude-standard'], { encoding: 'utf8' })
  for (const rel of new Set(out.split('\0').filter(Boolean))) {
    const from = join(top, rel)
    const to = join(dest, rel)
    let st
    try {
      st = lstatSync(from)
    } catch {
      continue // a tracked file deleted in the tree
    }
    mkdirSync(dirname(to), { recursive: true })
    if (st.isSymbolicLink()) symlinkSync(readlinkSync(from), to)
    else if (st.isFile()) cpSync(from, to)
  }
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
      const p = part(r.target.name)
      if (p === 'not-ready') {
        r.onStderr(Buffer.from('dvitest: target not ready: the fake says so\n'))
        return { code: 125, stdout: Buffer.alloc(0) }
      }
      mkdirSync(process.env.DVT_FAKE_ROOT, { recursive: true })
      const runDir = join(process.env.DVT_FAKE_ROOT, `run-${r.run}`)
      mkdirSync(runDir)
      copyTree(r.top, runDir)
      const cwd = join(runDir, relative(r.top, r.cwd))
      const child = spawn('bash', ['-c', r.script], {
        cwd,
        env: { PATH: `${dirname(process.execPath)}:${process.env.PATH}`, HOME: process.env.HOME },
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
          setTimeout(() => process.kill(-child.pid, 'SIGKILL'), 200)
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
      if (process.env.DVT_FAKE_KEEP !== '1') rmSync(runDir, { recursive: true, force: true })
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
