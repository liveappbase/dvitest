// Pins THE LIMITS FILE (`limits.json` beside the effective machine file, remote/machine.ts), read
// through the real merge (mergeMachineTargets) and seen in what a remote run does (remoteRun, a fake
// transport) with one live ticket of another run for the limited target in a real queue folder:
// - WHERE IT IS: beside DVITEST_TARGETS_FILE, else $XDG_CONFIG_HOME/dvitest/, else ~/.config/dvitest/:
//   a limit of 1 there gives zero sends to the target and a send to the next one.
// - WHAT IT LIMITS: only targets that came from the machine file. A project target of the same name
//   (it shadows the machine one) is not limited (CONTROL); a project that does not opt in never reads
//   the file (CONTROL). A target with preferFiles is not limited (CONTROL).
// - A BAD ENTRY is ignored and the others apply, and so is a key of a newer dvitest; A BROKEN FILE (not JSON, not ours, writable by
//   others) gives no limits (CONTROL: the run sends) and never breaks the machine file: the merged
//   targets are the same as with no limits file (CONTROL).
// - `dvitest targets` (and `--json`) shows the file, its limits, and what it ignored (each bad entry,
//   a name the machine file lacks, a preferFiles target, a broken file); with no limits file its
//   output is as before (CONTROL, machine-cli.test.ts).
// - THE FILE ACTUALLY OPENED decides where limits.json is: a machine file path through a symlink and
//   `..` (the OS opens the file beside the link's target's parent) has its limits read from there,
//   by the run and by `targets --json`, never from the lexical parent.
// - A limits.json that is a FIFO with no writer never blocks: the run's merge and `dvitest targets`
//   return at once, the machine targets stay usable, and `targets` says the file is not used.
// - ONE REAL LOCATION: a symlink switched between the read of targets.json and the read of
//   limits.json cannot mix two folders: the limits come from the folder the targets came from.
// - A LIMIT THAT CANNOT BE HELD: on a target whose new ticket name cannot fit 255 bytes it is refused
//   and named by `dvitest targets`; a value past 1000 is ignored, and 1000 applies (one bound for the
//   file, the route and the journal).
// - REMOTE_FEATURES names maxInFlight.
// CONTROLS are base-green by design: they pin what must not change.
import { execFileSync, spawnSync } from 'node:child_process'
import { chmodSync, mkdirSync, realpathSync, renameSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterAll, afterEach, describe, expect, it } from 'vitest'
import { REMOTE_FEATURES } from '../src/index.js'
import { mergeMachineTargets } from '../src/remote/machine.js'
import type { RemoteOptions, Target } from '../src/remote/types.js'
import { cleanupFixtures, REPO, tempDir } from './support/fixture.js'
import { dispatch, heldTicket, labelFor, limitFiles, machineTarget, mergedOpts, ranOn, releaseTickets } from './support/limits.js'

afterEach(releaseTickets)
afterAll(cleanupFixtures)

const TWO = [machineTarget('box-a'), machineTarget('box-b')]

/** A queue folder where another run holds a place on box-a (an old-shape ticket, as an older dvitest writes). */
function busyQueue(): string {
  const q = tempDir()
  heldTicket(q, 'r0.box-a.json', labelFor('r0', 'box-a'))
  return q
}

describe('where the limits file is', () => {
  it('beside DVITEST_TARGETS_FILE: a limit of 1 and one live run -> zero sends to box-a, the run goes to box-b', async () => {
    const f = limitFiles(TWO, { maxInFlight: { 'box-a': 1 } })
    const d = await dispatch(mergedOpts(f), busyQueue())
    expect(ranOn(d), d.lines.join('\n')).toEqual(['box-b'])
    expect(d.calls).not.toContain('probe box-a')
  })
  it('in $XDG_CONFIG_HOME/dvitest/', async () => {
    const xdg = tempDir()
    mkdirSync(join(xdg, 'dvitest'))
    writeFileSync(join(xdg, 'dvitest', 'targets.json'), JSON.stringify({ targets: TWO }), { mode: 0o600 })
    writeFileSync(join(xdg, 'dvitest', 'limits.json'), JSON.stringify({ maxInFlight: { 'box-a': 1 } }), { mode: 0o600 })
    const opts = mergeMachineTargets({ machineTargets: true, route: 'auto' } as RemoteOptions, { XDG_CONFIG_HOME: xdg }, () => {}).opts
    expect(ranOn(await dispatch(opts, busyQueue()))).toEqual(['box-b'])
  })
  it('in ~/.config/dvitest/', async () => {
    const home = tempDir()
    mkdirSync(join(home, '.config', 'dvitest'), { recursive: true })
    writeFileSync(join(home, '.config', 'dvitest', 'targets.json'), JSON.stringify({ targets: TWO }), { mode: 0o600 })
    writeFileSync(join(home, '.config', 'dvitest', 'limits.json'), JSON.stringify({ maxInFlight: { 'box-a': 1 } }), { mode: 0o600 })
    const opts = mergeMachineTargets({ machineTargets: true, route: 'auto' } as RemoteOptions, { HOME: home }, () => {}).opts
    expect(ranOn(await dispatch(opts, busyQueue()))).toEqual(['box-b'])
  })
  it('CONTROL: no limits file -> box-a takes the run', async () => {
    expect(ranOn(await dispatch(mergedOpts(limitFiles(TWO, null)), busyQueue()))).toEqual(['box-a'])
  })
})

describe('what it limits', () => {
  it('CONTROL: a project target of the same name (it shadows the machine one) is not limited', async () => {
    const f = limitFiles(TWO, { maxInFlight: { 'box-a': 1 } })
    const own: Target = { name: 'box-a', transport: 'ssh', host: 'own.example' }
    const opts = mergedOpts(f, { targets: [own] })
    expect(ranOn(await dispatch(opts, busyQueue()))).toEqual(['box-a'])
  })
  it('CONTROL: a project that does not opt in never reads it', async () => {
    const f = limitFiles(TWO, { maxInFlight: { 'box-a': 1 } })
    const own: Target = { name: 'box-a', transport: 'ssh', host: 'own.example' }
    const opts = mergeMachineTargets({ route: 'auto', targets: [own] } as RemoteOptions, f.env, () => {}).opts
    expect(ranOn(await dispatch(opts, busyQueue()))).toEqual(['box-a'])
  })
  it('CONTROL: a target with preferFiles is not limited', async () => {
    const f = limitFiles([machineTarget('box-a', { preferFiles: 20 }), machineTarget('box-b')], { maxInFlight: { 'box-a': 1 } })
    expect(ranOn(await dispatch(mergedOpts(f), busyQueue()))).toEqual(['box-a'])
  })
})

describe('a bad entry, a broken file', () => {
  it('one bad entry is ignored, the good one applies', async () => {
    const f = limitFiles([machineTarget('box-a'), machineTarget('box-b'), machineTarget('box-c')], { maxInFlight: { 'box-b': 0, 'box-c': '2', 'box-a': 1 } })
    const q = busyQueue()
    heldTicket(q, 'r0.box-b.json', labelFor('r0', 'box-b'))
    expect(ranOn(await dispatch(mergedOpts(f), q))).toEqual(['box-b'])
  })
  for (const [what, write] of [
    ['not JSON', (p: string) => writeFileSync(p, '{ nope')],
    ['writable by others', (p: string) => (writeFileSync(p, JSON.stringify({ maxInFlight: { 'box-a': 1 } })), chmodSync(p, 0o666))],
  ] as const) {
    it(`CONTROL: a broken file (${what}) gives no limits, and the machine file loads as with none`, async () => {
      const f = limitFiles(TWO, null)
      const none = mergedOpts(f).targets
      write(f.limitsFile)
      expect(mergedOpts(f).targets).toEqual(none)
      expect(ranOn(await dispatch(mergedOpts(f), busyQueue()))).toEqual(['box-a'])
    })
  }
  it('a key of a newer dvitest is ignored (never a broken file): its maxInFlight applies', async () => {
    const f = limitFiles(TWO, { maxInFlight: { 'box-a': 1 }, newer: { x: 1 } })
    expect(ranOn(await dispatch(mergedOpts(f), busyQueue()))).toEqual(['box-b'])
  })
  it('CONTROL: an older-shape merge is the same with a limits file beside it', () => {
    const f = limitFiles(TWO, null)
    const before = mergeMachineTargets({ machineTargets: true } as RemoteOptions, f.env, () => {})
    writeFileSync(f.limitsFile, JSON.stringify({ maxInFlight: { 'box-a': 2 } }), { mode: 0o600 })
    const after = mergeMachineTargets({ machineTargets: true } as RemoteOptions, f.env, () => {})
    expect(after.opts.targets).toEqual(before.opts.targets)
    expect(after.fromMachine).toEqual(before.fromMachine)
  })
})

const BIN = join(REPO, 'dist', 'bin', 'dvitest.js')
const cli = (args: string[], env: Record<string, string>) => spawnSync(process.execPath, [BIN, ...args], { encoding: 'utf8', env: { PATH: process.env.PATH, ...env } })

describe('dvitest targets shows the limits file', () => {
  it('its path, each limit, and what it ignored (a bad entry, a name the machine file lacks, a preferFiles target)', () => {
    const f = limitFiles([machineTarget('box-a'), machineTarget('box-b', { preferFiles: 20 })], { maxInFlight: { 'box-a': 2, 'box-b': 1, 'box-x': 1, 'box-c': 0 } })
    const r = cli(['targets'], { DVITEST_TARGETS_FILE: f.targetsFile })
    expect(r.status, r.stderr).toBe(0)
    expect(r.stdout).toContain(`limits file: ${f.limitsFile}`)
    expect(r.stdout).toMatch(/ {2}box-a: ssh to box-a\.example, no traits, maxFiles any, maxInFlight 2\n/)
    expect(r.stdout).not.toMatch(/box-b: .*maxInFlight/)
    expect(r.stdout).toMatch(/ignored: "box-b": .*preferFiles/)
    expect(r.stdout).toMatch(/ignored: "box-x": .*not in the machine file/)
    expect(r.stdout).toMatch(/ignored: "box-c": .*integer from 1 to 1000/)
    const j = JSON.parse(cli(['targets', '--json'], { DVITEST_TARGETS_FILE: f.targetsFile }).stdout)
    expect(j.limits).toMatchObject({ file: f.limitsFile, problem: null, maxInFlight: { 'box-a': 2 } })
    expect(j.limits.ignored).toHaveLength(3)
    expect(j.targets.map((t: { name: string; maxInFlight: number | null }) => [t.name, t.maxInFlight])).toEqual([['box-a', 2], ['box-b', null]])
  })
  it('a broken limits file: says why, the machine targets stay, exit 0', () => {
    const f = limitFiles(TWO, '{ nope')
    const r = cli(['targets'], { DVITEST_TARGETS_FILE: f.targetsFile })
    expect(r.status).toBe(0)
    expect(r.stdout).toContain(`limits file: ${f.limitsFile} is not used (it is not JSON) — no limits`)
    expect(r.stdout).toContain('  box-a: ssh to box-a.example')
  })
})

describe('the file actually opened, and a file that would block', () => {
  /** <base>/config/link -> <base>/other/subdir; the machine file is named <base>/config/link/../targets.json,
   *  which the OS opens as <base>/other/targets.json. A decoy limits.json in <base>/config limits nothing. */
  function throughLink() {
    const base = tempDir()
    mkdirSync(join(base, 'config'))
    mkdirSync(join(base, 'other', 'subdir'), { recursive: true })
    symlinkSync(join(base, 'other', 'subdir'), join(base, 'config', 'link'))
    writeFileSync(join(base, 'other', 'targets.json'), JSON.stringify({ targets: TWO }), { mode: 0o600 })
    writeFileSync(join(base, 'other', 'limits.json'), JSON.stringify({ maxInFlight: { 'box-a': 1 } }), { mode: 0o600 })
    writeFileSync(join(base, 'config', 'limits.json'), JSON.stringify({ maxInFlight: { 'box-a': 5 } }), { mode: 0o600 })
    // a string, not join(): join would take the .. away before the OS sees the link
    return { path: `${join(base, 'config', 'link')}/../targets.json`, real: realpathSync(join(base, 'other', 'limits.json')) }
  }
  it('a machine file named through a symlink and ..: the run reads the limits beside the file it opened', async () => {
    const l = throughLink()
    const opts = mergeMachineTargets({ machineTargets: true, route: 'auto' } as RemoteOptions, { DVITEST_TARGETS_FILE: l.path }, () => {}).opts
    const d = await dispatch(opts, busyQueue())
    expect(ranOn(d), d.lines.join('\n') + JSON.stringify(opts.targets)).toEqual(['box-b'])
  })
  it('the same machine file: targets --json names the limits file beside the file it opened, and its limit', () => {
    const l = throughLink()
    const r = cli(['targets', '--json'], { DVITEST_TARGETS_FILE: l.path })
    expect(r.status, r.stderr).toBe(0)
    const j = JSON.parse(r.stdout)
    expect(j.limits).toMatchObject({ file: l.real, maxInFlight: { 'box-a': 1 } })
  })
  /** A machine file with a FIFO (no writer) as its limits.json. */
  function fifoLimits() {
    const f = limitFiles(TWO, null)
    execFileSync('mkfifo', [f.limitsFile])
    return f
  }
  it('a limits.json that is a FIFO: the run\'s merge returns at once, with the machine targets', () => {
    const f = fifoLimits()
    const code = `const m = await import(${JSON.stringify(join(REPO, 'dist', 'src', 'remote', 'machine.js'))}); const r = m.mergeMachineTargets({ machineTargets: true, route: 'auto' }, process.env, () => {}); process.stdout.write(JSON.stringify(r.opts.targets.map((t) => t.name)))`
    const r = spawnSync(process.execPath, ['--input-type=module', '-e', code], { encoding: 'utf8', timeout: 60_000, env: { PATH: process.env.PATH, DVITEST_TARGETS_FILE: f.targetsFile } })
    expect(r.signal, 'it did not block on the FIFO').toBeNull()
    expect(r.status, r.stderr).toBe(0)
    expect(JSON.parse(r.stdout)).toEqual(['box-a', 'box-b'])
  })
  it('a limits.json that is a FIFO: dvitest targets returns at once and says the file is not used', () => {
    const f = fifoLimits()
    const r = spawnSync(process.execPath, [BIN, 'targets'], { encoding: 'utf8', timeout: 60_000, env: { PATH: process.env.PATH, DVITEST_TARGETS_FILE: f.targetsFile } })
    expect(r.signal, 'it did not block on the FIFO').toBeNull()
    expect(r.status, r.stderr).toBe(0)
    expect(r.stdout).toContain(`limits file: ${f.limitsFile} is not used (it is not a file) — no limits`)
    expect(r.stdout).toContain('  box-a: ssh to box-a.example')
  })
})

const AFTER_MACHINE_READ = Symbol.for('dvitest.test.afterMachineRead')

describe('round 2', () => {
  it('a symlink switched between the two reads cannot mix two folders: the limits come from where the targets came from', async () => {
    const base = tempDir()
    for (const [d, n] of [['a', 1], ['b', 50]] as const) {
      mkdirSync(join(base, d))
      writeFileSync(join(base, d, 'targets.json'), JSON.stringify({ targets: TWO }), { mode: 0o600 })
      writeFileSync(join(base, d, 'limits.json'), JSON.stringify({ maxInFlight: { 'box-a': n } }), { mode: 0o600 })
    }
    symlinkSync(join(base, 'a'), join(base, 'cur'))
    // the switch, atomic: a new link renamed over the old one, after the machine file was read
    ;(globalThis as Record<symbol, unknown>)[AFTER_MACHINE_READ] = () => {
      symlinkSync(join(base, 'b'), join(base, 'next'))
      renameSync(join(base, 'next'), join(base, 'cur'))
    }
    let opts
    try {
      opts = mergeMachineTargets({ machineTargets: true, route: 'auto' } as RemoteOptions, { DVITEST_TARGETS_FILE: `${join(base, 'cur')}/targets.json` }, () => {}).opts
    } finally {
      delete (globalThis as Record<symbol, unknown>)[AFTER_MACHINE_READ]
    }
    expect(ranOn(await dispatch(opts, busyQueue()))).toEqual(['box-b'])
  })
  const LONG = 'x'.repeat(220)
  it('a limit on a target whose new ticket name cannot fit 255 bytes is refused, named by dvitest targets, and never applied', async () => {
    const f = limitFiles([machineTarget(LONG), machineTarget('box-b')], { maxInFlight: { [LONG]: 1 } })
    const r = cli(['targets'], { DVITEST_TARGETS_FILE: f.targetsFile })
    expect(r.status, r.stderr).toBe(0)
    expect(r.stdout).toMatch(new RegExp(`ignored: "${LONG}": .*too long`))
    expect(JSON.parse(cli(['targets', '--json'], { DVITEST_TARGETS_FILE: f.targetsFile }).stdout).limits.maxInFlight).toEqual({})
    const d = await dispatch(mergedOpts(f), tempDir())
    expect((d.outcome as { limit?: unknown }).limit, 'not limited').toBeUndefined()
  })
  it('a limit past 1000 (2^53) is ignored: the target is not limited, and dvitest targets names it', async () => {
    const f = limitFiles(TWO, { maxInFlight: { 'box-a': 9007199254740992 } })
    const d = await dispatch(mergedOpts(f), busyQueue())
    expect(ranOn(d)).toEqual(['box-a'])
    expect((d.outcome as { limit?: unknown }).limit, 'not limited').toBeUndefined()
    expect(cli(['targets'], { DVITEST_TARGETS_FILE: f.targetsFile }).stdout).toMatch(/ignored: "box-a": maxInFlight must be an integer from 1 to 1000/)
  })
  it('CONTROL: a limit of 1000 applies, and its send carries it', async () => {
    const d = await dispatch(mergedOpts(limitFiles(TWO, { maxInFlight: { 'box-a': 1000 } })), busyQueue())
    expect(d.outcome).toMatchObject({ kind: 'merged', target: 'box-a', limit: { maxInFlight: 1000, inFlightAtSend: 1 } })
  })
})

describe('round 4', () => {
  it('an explicit "maxInFlight": null is reported, in text and --json; a run goes on with no limit and no line', async () => {
    const f = limitFiles(TWO, { maxInFlight: null })
    const r = cli(['targets'], { DVITEST_TARGETS_FILE: f.targetsFile })
    expect(r.status, r.stderr).toBe(0)
    expect(r.stdout).toContain(`limits file: ${f.limitsFile} is not used (maxInFlight must be an object of "<target>": N) — no limits`)
    expect(JSON.parse(cli(['targets', '--json'], { DVITEST_TARGETS_FILE: f.targetsFile }).stdout).limits.problem).toMatch(/maxInFlight must be an object/)
    const d = await dispatch(mergedOpts(f), busyQueue())
    expect(ranOn(d)).toEqual(['box-a'])
    expect((d.outcome as { limit?: unknown }).limit).toBeUndefined()
    expect(d.lines.filter((l) => /limits|maxInFlight/.test(l))).toEqual([])
  })
  it('CONTROL: a file with no maxInFlight key is no problem', () => {
    const f = limitFiles(TWO, {})
    expect(JSON.parse(cli(['targets', '--json'], { DVITEST_TARGETS_FILE: f.targetsFile }).stdout).limits.problem).toBeNull()
  })
})

describe('round 5', () => {
  it('no machine file and a broken limits.json: text and --json both name the broken file and no machine targets', () => {
    const dir = tempDir()
    writeFileSync(join(dir, 'limits.json'), '{ nope', { mode: 0o600 })
    const env = { DVITEST_TARGETS_FILE: join(dir, 'targets.json') }
    const r = cli(['targets'], env)
    expect(r.stdout).toContain('not there: no machine targets')
    expect(r.stdout).toContain(`limits file: ${join(dir, 'limits.json')} is not used (it is not JSON) — no limits`)
    const j = JSON.parse(cli(['targets', '--json'], env).stdout)
    expect(j.targets).toEqual([])
    expect(j.limits.problem).toBe('it is not JSON')
  })
})

describe('REMOTE_FEATURES', () => {
  it('names maxInFlight', () => {
    expect(REMOTE_FEATURES).toContain('maxInFlight')
  })
})
