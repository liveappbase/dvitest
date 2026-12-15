// FAKE systemd-run, systemctl AND timeout for the slot cells: the run script finds them in its
// system folders (a cell names their folder), so the cells run on any machine (no systemd, no user
// bus). They live in the tests, never in shipped code; each runs this node by its path (the script
// runs its helpers with the system's folders as its PATH).
//
// `systemd-run [options] COMMAND...` logs its options (`run <options>`) and the command (`cmd
// <words>`) when it makes the scope. Like current systemd it EXPANDS `$NAME` and `${NAME}` in the
// command's words from its environment (DVT_FAKE_NOEXPAND=1: it does not). It copies a command word
// that names a file to `<dir>/cmd-file` (the bytes the command runs). It starts COMMAND in a process
// group of its own (the "scope"; its group id in `<dir>/<unit>.pgid`), writes the scope's cgroup:
// `<dir>/self-cgroup` (`0::/<unit>.scope`: what /proc/self/cgroup says in the scope) and
// `<dir>/cgroupfs/<unit>.scope/` with `cgroup.events` (`populated 1`, then `populated 0` once the
// group is empty) and `memory.events` (`oom_kill 0`; DVT_FAKE_OOMKILL=1: `oom_kill 1`). It passes on
// a TERM, INT or HUP to that group, and ends with COMMAND's status. `-p RuntimeMaxSec=<N>ms` (or
// `<N>s`, `<N>`) is honoured as systemd does, WITHOUT the caller: a detached monitor sends the group
// a TERM N after the scope was made, a KILL `TimeoutStopSec` later, and leaves `timeout` in
// `<dir>/<unit>.result`. `-p TimeoutStopSec=<N>ms|<N>s|<N>` sets that wait (default 90 s, as
// systemd's), kept in `<dir>/<unit>.stopms`.
// `systemctl --user stop <unit>.scope` logs `stop <unit>`, sends the group a TERM, a KILL after the
// unit's TimeoutStopSec, and returns once the group is empty. `systemctl --user
// show -p Result --value <unit>.scope` prints `<dir>/<unit>.result`, else `<dir>/result` (a cell
// writes `oom-kill` there), else nothing; `-p ControlGroup` prints `/<unit>.scope` while the unit is
// known. `is-active` exits 0 while the group has a process, else 3 (`deactivating` while a delayed
// stop is under way).
// `timeout [-k <k>] <s> COMMAND...` runs COMMAND, sends it a TERM after <s> seconds and, with
// `-k`, a KILL <k> seconds later; it exits 124 when the bound fired, 137 when the KILL ended it.
// Knobs (env): DVT_FAKE_NOSTOP=1: a stop is logged and does nothing. DVT_FAKE_STOPFAIL=1: the FIRST
// stop fails (exit 1, nothing killed). DVT_FAKE_STOPHOLD_MS=<n>: the FIRST stop call takes n ms more
// (after its log line). DVT_FAKE_STOPDELAY_MS=<n>: a stop says yes at once and kills
// the group n ms later (the unit is deactivating meanwhile). DVT_FAKE_BUSERR=1: every systemctl call
// fails as with no bus (exit 1, nothing done). DVT_FAKE_NORUNTIMEMAX=1: RuntimeMaxSec is ignored.
// DVT_FAKE_LOGBUS=1: every call also logs `bus <DBUS_SESSION_BUS_ADDRESS, or ->`.
// DVT_FAKE_DELAY_MS=<n>: the scope is made n ms late. DVT_FAKE_NOTIMEOUTSTOP=1: TimeoutStopSec is
// ignored (the 90 s default holds). DVT_FAKE_EARLYOPEN=1: a command word that names a file is copied
// BEFORE the delay and the copy runs (a bash that opened its script before the caller removed it),
// then writes `<dir>/early-open` (a cell waits for it). DVT_FAKE_NOEXEC=1: the scope is made (a
// stray process holds it) and systemd-run fails without running COMMAND. Each detached monitor's pid
// is in `<dir>/<unit>.monitor`; killAll (registered with the fixtures' clean-up) ends the monitors,
// then the groups.
// Every call is one line of `<dir>/log`, with its time.
import { chmodSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { onCleanup } from './fixture.js'

const MONITOR = `
const fs = require('fs'), path = require('path')
const [dir, unit, pgid, ms, stopMs] = process.argv.slice(1)
const t0 = Date.now()
const alive = () => { try { process.kill(-Number(pgid), 0); return true } catch { return false } }
let fired = false
const tick = () => {
  if (!alive()) {
    fs.writeFileSync(path.join(dir, 'cgroupfs', unit + '.scope', 'cgroup.events'), 'populated 0\\nfrozen 0\\n')
    process.exit(0)
  }
  if (!fired && ms !== 'none' && Date.now() - t0 >= Number(ms)) {
    fired = true
    fs.writeFileSync(path.join(dir, unit + '.result'), 'timeout\\n')
    fs.appendFileSync(path.join(dir, 'log'), Date.now() + ' runtime-max ' + unit + '\\n')
    try { process.kill(-Number(pgid), 'SIGTERM') } catch {}
    setTimeout(() => { try { process.kill(-Number(pgid), 'SIGKILL') } catch {} }, Number(stopMs))
  }
  setTimeout(tick, 50)
}
tick()
`

const RUN = `#!${process.execPath}
const { spawn } = require('child_process'), fs = require('fs'), path = require('path')
const dir = process.env.DVT_FAKE_SYSTEMD
const args = process.argv.slice(2)
let i = 0, unit = '', maxMs = null, stopMs = 90000
while (i < args.length && args[i].startsWith('-')) {
  if (args[i] === '--unit') { unit = args[i + 1]; i += 2 }
  else if (args[i] === '-p') {
    const m = /^RuntimeMaxSec=(\\d+)(ms|s)?$/.exec(args[i + 1])
    if (m) maxMs = Number(m[1]) * (m[2] === 'ms' ? 1 : 1000)
    const t = /^TimeoutStopSec=(\\d+)(ms|s)?$/.exec(args[i + 1])
    if (t && process.env.DVT_FAKE_NOTIMEOUTSTOP !== '1') stopMs = Number(t[1]) * (t[2] === 'ms' ? 1 : 1000)
    i += 2
  }
  else { if (args[i].startsWith('--unit=')) unit = args[i].slice(7); i += 1 }
}
const expand = (w) => process.env.DVT_FAKE_NOEXPAND === '1' ? w : w.replace(/\\$\\{(\\w+)\\}|\\$(\\w+)/g, (_, a, b) => process.env[a ?? b] ?? '')
const cmd = args.slice(i).map(expand)
// the command's file read NOW, before the scope is made: a bash that opened its script before the
// caller removed it
if (process.env.DVT_FAKE_EARLYOPEN === '1') {
  for (let k = 1; k < cmd.length; k++) { try { if (fs.statSync(cmd[k]).isFile()) { const own = path.join(dir, 'early-' + k); fs.copyFileSync(cmd[k], own); cmd[k] = own } } catch {} }
  // the checkpoint a cell waits for: systemd-run has started and holds the script
  fs.writeFileSync(path.join(dir, 'early-open'), '')
}
const monitor = (pgid) => {
  const ms = maxMs !== null && process.env.DVT_FAKE_NORUNTIMEMAX !== '1' ? String(maxMs) : 'none'
  const m = spawn(process.execPath, ['-e', ${JSON.stringify(MONITOR)}, dir, unit, String(pgid), ms, String(stopMs)], { detached: true, stdio: 'ignore' })
  fs.writeFileSync(path.join(dir, unit + '.monitor'), String(m.pid))
  m.unref()
}
const make = () => {
  const log = (l) => fs.appendFileSync(path.join(dir, 'log'), Date.now() + ' ' + l + '\\n')
  log('run ' + args.slice(0, i).join(' '))
  log('cmd ' + args.slice(i).join(' '))
  if (process.env.DVT_FAKE_LOGBUS === '1') log('bus ' + (process.env.DBUS_SESSION_BUS_ADDRESS ?? '-'))
  for (const w of cmd.slice(1)) { try { if (fs.statSync(w).isFile()) fs.copyFileSync(w, path.join(dir, 'cmd-file')) } catch {} }
  const cg = path.join(dir, 'cgroupfs', unit + '.scope')
  fs.mkdirSync(cg, { recursive: true })
  fs.writeFileSync(path.join(cg, 'cgroup.events'), 'populated 1\\nfrozen 0\\n')
  fs.writeFileSync(path.join(cg, 'memory.events'), 'low 0\\nhigh 0\\nmax 0\\noom 0\\noom_kill ' + (process.env.DVT_FAKE_OOMKILL === '1' ? 1 : 0) + '\\n')
  fs.writeFileSync(path.join(dir, 'self-cgroup'), '0::/' + unit + '.scope\\n')
  // the scope is made, but its command never starts: a stray process holds it, and systemd-run fails
  if (process.env.DVT_FAKE_NOEXEC === '1') {
    const stray = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 1e6)'], { detached: true, stdio: 'ignore' })
    fs.writeFileSync(path.join(dir, unit + '.pgid'), String(stray.pid))
    fs.writeFileSync(path.join(dir, unit + '.stopms'), String(stopMs))
    monitor(stray.pid)
    stray.unref()
    process.stderr.write('Failed to start the command\\n')
    process.exit(1)
  }
  const child = spawn(cmd[0], cmd.slice(1), { detached: true, stdio: 'inherit' })
  fs.writeFileSync(path.join(dir, unit + '.pgid'), String(child.pid))
  fs.writeFileSync(path.join(dir, unit + '.stopms'), String(stopMs))
  monitor(child.pid)
  for (const sig of ['SIGTERM', 'SIGINT', 'SIGHUP']) process.on(sig, () => { try { process.kill(-child.pid, sig) } catch {} })
  child.on('exit', (code, sig) => process.exit(code ?? 128 + (sig === 'SIGKILL' ? 9 : sig === 'SIGINT' ? 2 : 15)))
}
setTimeout(make, Number(process.env.DVT_FAKE_DELAY_MS || 0))
`

const CTL = `#!${process.execPath}
const fs = require('fs'), path = require('path'), { spawn } = require('child_process')
const dir = process.env.DVT_FAKE_SYSTEMD
const args = process.argv.slice(2).filter((a) => a !== '--user' && a !== '--quiet')
const unit = (args[args.length - 1] || '').replace(/\\.scope$/, '')
fs.appendFileSync(path.join(dir, 'log'), Date.now() + ' ' + args[0] + ' ' + unit + '\\n')
if (process.env.DVT_FAKE_LOGBUS === '1') fs.appendFileSync(path.join(dir, 'log'), Date.now() + ' bus ' + (process.env.DBUS_SESSION_BUS_ADDRESS ?? '-') + '\\n')
if (process.env.DVT_FAKE_BUSERR === '1') { process.stderr.write('Failed to connect to bus: No such file or directory\\n'); process.exit(1) }
const pgid = () => { try { return Number(fs.readFileSync(path.join(dir, unit + '.pgid'), 'utf8')) } catch { return 0 } }
const alive = () => { const g = pgid(); if (!g) return false; try { process.kill(-g, 0); return true } catch { return false } }
const stopping = path.join(dir, unit + '.stopping')
// the first stop call is held open (its log line is written): a TERM to the caller lands in the call
if (args[0] === 'stop' && Number(process.env.DVT_FAKE_STOPHOLD_MS || 0) > 0 && !fs.existsSync(path.join(dir, 'stop-held-once'))) {
  fs.writeFileSync(path.join(dir, 'stop-held-once'), '')
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, Number(process.env.DVT_FAKE_STOPHOLD_MS))
}
if (args[0] === 'stop' && process.env.DVT_FAKE_NOSTOP !== '1') {
  const once = path.join(dir, 'stop-failed-once')
  if (process.env.DVT_FAKE_STOPFAIL === '1' && !fs.existsSync(once)) { fs.writeFileSync(once, ''); process.exit(1) }
  const delay = Number(process.env.DVT_FAKE_STOPDELAY_MS || 0)
  if (delay > 0) {
    if (!fs.existsSync(stopping)) {
      fs.writeFileSync(stopping, '')
      spawn(process.execPath, ['-e', 'setTimeout(() => { try { process.kill(-Number(process.argv[1]), "SIGKILL") } catch {} }, Number(process.argv[2]))', String(pgid()), String(delay)], { detached: true, stdio: 'ignore' }).unref()
    }
  } else if (pgid()) {
    let stopMs = 90000
    try { stopMs = Number(fs.readFileSync(path.join(dir, unit + '.stopms'), 'utf8')) } catch {}
    try { process.kill(-pgid(), 'SIGTERM') } catch {}
    const t0 = Date.now()
    let killed = false
    const wait = () => {
      if (!alive()) process.exit(0)
      if (!killed && Date.now() - t0 >= stopMs) { killed = true; try { process.kill(-pgid(), 'SIGKILL') } catch {} }
      setTimeout(wait, 50)
    }
    return wait()
  }
}
if (args[0] === 'is-active') {
  if (alive() && fs.existsSync(stopping)) { process.stdout.write('deactivating\\n'); process.exit(3) }
  process.exit(alive() ? 0 : 3)
}
if (args[0] === 'show') {
  if (args.includes('ControlGroup')) { if (pgid()) process.stdout.write('/' + unit + '.scope\\n') }
  else for (const f of [unit + '.result', 'result']) { try { process.stdout.write(fs.readFileSync(path.join(dir, f), 'utf8')); break } catch {} }
}
`

const TIMEOUT = `#!${process.execPath}
const { spawn } = require('child_process')
let a = process.argv.slice(2), k = null
if (a[0] === '-k') { k = Number(a[1]); a = a.slice(2) }
const [s, ...cmd] = a
const child = spawn(cmd[0], cmd.slice(1), { stdio: 'inherit' })
let fired = false
const t = setTimeout(() => { fired = true; child.kill('SIGTERM'); if (k !== null) setTimeout(() => child.kill('SIGKILL'), k * 1000) }, Number(s) * 1000)
// as GNU timeout: 124 when the bound fired, 137 when its -k KILL ended the command
child.on('exit', (code, sig) => { clearTimeout(t); process.exit(fired ? (sig === 'SIGKILL' ? 137 : 124) : code ?? 128 + (sig === 'SIGKILL' ? 9 : 15)) })
child.on('error', () => process.exit(127))
`

export interface FakeSystemd {
  /** The folder of the programs: the script's system folders. */
  bin: string
  /** The folder of the log and the scope files: DVT_FAKE_SYSTEMD. */
  dir: string
  /** What the scope's processes read as /proc/self/cgroup (ScriptParts.selfCgroup). */
  selfCgroup: string
  /** The scopes' cgroup tree (ScriptParts.cgroupFs). */
  cgroupFs: string
  /** The calls, in order: `run <options>`, `cmd <words>`, `stop <unit>`, `is-active <unit>`, `show
   *  <unit>`, `reset-failed <unit>`, and the monitor's `runtime-max <unit>`. */
  calls: () => { at: number; line: string }[]
  /** Does the scope `unit` (`dvt-<id>`) still have a process (the broker's slot stays held)? */
  populated: (unit: string) => boolean
  /** Kill every scope it made (a cell's clean-up). */
  killAll: () => void
}

/** Write the fake `timeout` into `bin` (with what makes it CommonJS there). */
export function writeFakeTimeout(bin: string): void {
  writeFileSync(join(bin, 'package.json'), '{"type":"commonjs"}')
  writeFileSync(join(bin, 'timeout'), TIMEOUT)
  chmodSync(join(bin, 'timeout'), 0o755)
}

export function fakeSystemd(root: string): FakeSystemd {
  const bin = join(root, 'bin')
  const dir = join(root, 'state')
  mkdirSync(bin, { recursive: true })
  mkdirSync(join(dir, 'cgroupfs'), { recursive: true })
  // CommonJS whatever package.json is above the folder (an extensionless file under `"type": "module"`
  // is an ES module)
  writeFileSync(join(bin, 'package.json'), '{"type":"commonjs"}')
  for (const [name, text] of [['systemd-run', RUN], ['systemctl', CTL], ['timeout', TIMEOUT]] as const) {
    writeFileSync(join(bin, name), text)
    chmodSync(join(bin, name), 0o755)
  }
  const calls = () => {
    let text = ''
    try {
      text = readFileSync(join(dir, 'log'), 'utf8')
    } catch {
      return []
    }
    return text
      .split('\n')
      .filter(Boolean)
      .map((l) => ({ at: Number(l.slice(0, l.indexOf(' '))), line: l.slice(l.indexOf(' ') + 1) }))
  }
  const populated = (unit: string) => {
    try {
      process.kill(-Number(readFileSync(join(dir, `${unit}.pgid`), 'utf8')), 0)
      return true
    } catch {
      return false
    }
  }
  const killAll = () => {
    // the monitors first: one that outlives its group writes into the folder while it goes
    let names: string[] = []
    try {
      names = readdirSync(dir)
    } catch {
      return
    }
    for (const f of names.filter((x) => x.endsWith('.monitor') || x.endsWith('.pgid'))) {
      try {
        const pid = Number(readFileSync(join(dir, f), 'utf8'))
        process.kill(f.endsWith('.monitor') ? pid : -pid, 'SIGKILL')
      } catch {
        /* gone */
      }
    }
  }
  // its monitors and scopes end before the cells' folders go
  onCleanup(killAll)
  return { bin, dir, selfCgroup: join(dir, 'self-cgroup'), cgroupFs: join(dir, 'cgroupfs'), calls, populated, killAll }
}
