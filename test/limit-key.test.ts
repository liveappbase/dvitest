// Pins A TARGET'S LIMIT AS A KEY OF THE MACHINE FILE (`maxInFlight` on a target in targets.json,
// remote/config.ts and remote/machine.ts), read through the real merge (mergeMachineTargets) and seen
// in what a remote run does (remoteRun, a fake transport) with one live ticket of another run for the
// limited target in a real queue folder:
// - THE KEY IS READ: an integer from 1 to 1000 (CONTROLS: 1, 1000). A BAD VALUE BREAKS THE FILE as
//   every bad value does (0, 1001, 2^53, 1.5, "2", null, true): no machine targets, one reason that
//   names the target and the bound, and the merge's one line.
// - A TARGET WITH preferFiles AND maxInFlight breaks the file (CONTROL: preferFiles alone is read).
// - A LIMIT THAT CANNOT BE HELD: a target whose new ticket name cannot fit 255 bytes breaks the file
//   when it has maxInFlight (CONTROL: the same name with no limit is read).
// - A PROJECT CONFIG's target with maxInFlight is refused, by the check and by dvitest(), with a line
//   that says it belongs in the machine file, for any value: a bad one, and undefined (the key is
//   there) (CONTROL: the same target with no key is accepted; a
//   project that opts in to a machine file whose target has the key is accepted, and the machine
//   target is in what it resolved).
// - THE RUN TAKES THE LIMIT FROM THE KEY: a limit of 1 and one live run -> zero sends to box-a, the run
//   goes to box-b (CONTROL: no key -> box-a); 1000 applies and its send carries it. Only machine
//   targets are limited: a project target of the same name (it shadows the machine one) is not
//   (CONTROL), and a project that does not opt in never reads the file (CONTROL).
// - limits.json IS NOT READ: one beside the machine file, with no key in targets.json, gives no limit
//   to the run, and `dvitest targets` (text and --json) shows none and names no limits file.
// - `dvitest targets` shows the key: `maxInFlight N` on the target's line, and each target's
//   `maxInFlight` in --json (null when it has none).
// - THE CELLS' OWN FOLDERS: `dvitest targets` runs with a HOME, a park cache and a queue folder of the
//   cells' own, never the user's (a broken park file in the cells' cache reads as unknown; CONTROL:
//   with none, not parked).
// Needs a build (`npm run build`) for the `dvitest targets` cells: the command runs dist/.
import { spawnSync } from 'node:child_process'
import { unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest'
import { dvitest, readResolved } from '../src/index.js'
import { checkRemoteOptions } from '../src/remote/config.js'
import { mergeMachineTargets, readMachineFile } from '../src/remote/machine.js'
import type { RemoteOptions, Target } from '../src/remote/types.js'
import { cleanupFixtures, REPO, tempDir } from './support/fixture.js'
import { dispatch, heldTicket, labelFor, machineFiles, machineTarget, mergedOpts, ranOn, releaseTickets } from './support/limits.js'

afterEach(releaseTickets)
afterEach(() => vi.unstubAllEnvs())
afterAll(cleanupFixtures)

const TWO = [machineTarget('box-a'), machineTarget('box-b')]

/** A queue folder where another run holds a place on box-a (an old-shape ticket, as an older dvitest writes). */
function busyQueue(): string {
  const q = tempDir()
  heldTicket(q, 'r0.box-a.json', labelFor('r0', 'box-a'))
  return q
}

const read = (f: { env: Record<string, string | undefined> }) => readMachineFile(f.env)

describe('the key in the machine file', () => {
  for (const n of [1, 2, 1000]) {
    it(`maxInFlight ${n} is read, and kept on the target`, () => {
      const r = read(machineFiles(TWO, { 'box-a': n }))
      expect(r.problem).toBeNull()
      expect(r.targets.map((t) => [t.name, (t as { maxInFlight?: number }).maxInFlight])).toEqual([['box-a', n], ['box-b', undefined]])
    })
  }
  for (const bad of [0, 1001, 9007199254740992, 1.5, '2', null, true]) {
    it(`a bad value (${JSON.stringify(bad)}) breaks the file: no machine targets, one reason`, () => {
      const r = read(machineFiles(TWO, { 'box-a': bad }))
      expect(r.targets).toEqual([])
      expect(r.problem).toBe(`target "box-a": maxInFlight must be an integer from 1 to 1000, not ${JSON.stringify(bad)}`)
    })
  }
  it('a bad value: the merge gives no machine targets and one line naming the file and why', () => {
    const f = machineFiles(TWO, { 'box-a': 0 })
    const lines: string[] = []
    const m = mergeMachineTargets({ machineTargets: true } as RemoteOptions, f.env, (l) => lines.push(l))
    expect(m.opts.targets ?? []).toEqual([])
    expect([...m.fromMachine]).toEqual([])
    expect(lines.filter((l) => l.includes(f.targetsFile) && l.includes('maxInFlight must be an integer from 1 to 1000'))).toHaveLength(1)
  })
  it('a target with preferFiles and maxInFlight breaks the file', () => {
    const r = read(machineFiles([machineTarget('box-a', { preferFiles: 20 }), machineTarget('box-b')], { 'box-a': 1 }))
    expect(r.targets).toEqual([])
    expect(r.problem).toBe('target "box-a": a target with preferFiles takes no maxInFlight (remove one of them)')
  })
  it('CONTROL: a target with preferFiles, beside a limited one, is read', () => {
    expect(read(machineFiles([machineTarget('box-a', { preferFiles: 20 }), machineTarget('box-b')], { 'box-b': 1 })).problem).toBeNull()
  })
  const LONG = 'x'.repeat(220)
  it('a target whose new ticket name cannot fit 255 bytes breaks the file when it has maxInFlight', () => {
    const r = read(machineFiles([machineTarget(LONG), machineTarget('box-b')], { [LONG]: 1 }))
    expect(r.targets).toEqual([])
    expect(r.problem).toMatch(new RegExp(`^target "${LONG}": its name is too long for maxInFlight \\(at most 216 characters`))
  })
  it('CONTROL: the same long name with no limit is read', () => {
    expect(read(machineFiles([machineTarget(LONG), machineTarget('box-b')])).problem).toBeNull()
  })
})

describe('a project config', () => {
  const own = (extra: Record<string, unknown> = {}) => ({ name: 'own', transport: 'ssh', host: 'own.example', ...extra }) as Target
  const SAYS = /^dvitest: target "own": maxInFlight belongs in the machine file \(it limits the runs this computer sends\), not in a project's config$/
  it('a target with maxInFlight is refused by the check, with a line that says it belongs in the machine file', () => {
    expect(() => checkRemoteOptions({ targets: [own({ maxInFlight: 2 })] })).toThrow(SAYS)
  })
  it('and by dvitest()', () => {
    vi.stubEnv('DVITEST_TARGETS_FILE', join(tempDir(), 'none.json'))
    expect(() => dvitest({ targets: [own({ maxInFlight: 2 })] })).toThrow(SAYS)
  })
  it('a bad value too: it is refused for where it is, not for its value', () => {
    expect(() => checkRemoteOptions({ targets: [own({ maxInFlight: 0 })] })).toThrow(SAYS)
  })
  it('the key with the value undefined is refused too: the key is there, whatever its value', () => {
    expect(() => checkRemoteOptions({ targets: [own({ maxInFlight: undefined })] })).toThrow(SAYS)
    vi.stubEnv('DVITEST_TARGETS_FILE', join(tempDir(), 'none.json'))
    expect(() => dvitest({ targets: [own({ maxInFlight: undefined })] })).toThrow(SAYS)
  })
  it('CONTROL: the same target with no key is accepted', () => {
    expect(() => checkRemoteOptions({ targets: [own()] })).not.toThrow()
    expect(Object.hasOwn(own(), 'maxInFlight')).toBe(false)
  })
  it('CONTROL: a project that opts in to a machine file whose target has the key is accepted, with that target', () => {
    const f = machineFiles(TWO, { 'box-a': 2 })
    vi.stubEnv('DVITEST_TARGETS_FILE', f.targetsFile)
    const p = dvitest({ machineTargets: true, route: 'auto', targets: [own()] })
    expect(readResolved(p)?.targets.map((t) => [t.name, t.from])).toEqual([['own', 'project'], ['box-a', 'machine'], ['box-b', 'machine']])
  })
})

describe('the run takes the limit from the key', () => {
  it('a limit of 1 and one live run -> zero sends to box-a, the run goes to box-b', async () => {
    const d = await dispatch(mergedOpts(machineFiles(TWO, { 'box-a': 1 })), busyQueue())
    expect(ranOn(d), d.lines.join('\n')).toEqual(['box-b'])
    expect(d.calls).not.toContain('probe box-a')
  })
  it('CONTROL: no key -> box-a takes the run', async () => {
    expect(ranOn(await dispatch(mergedOpts(machineFiles(TWO)), busyQueue()))).toEqual(['box-a'])
  })
  it('a limit of 1000 applies, and its send carries it', async () => {
    const d = await dispatch(mergedOpts(machineFiles(TWO, { 'box-a': 1000 })), busyQueue())
    expect(d.outcome).toMatchObject({ kind: 'merged', target: 'box-a', limit: { maxInFlight: 1000, inFlightAtSend: 1 } })
  })
  it('CONTROL: a project target of the same name (it shadows the machine one) is not limited', async () => {
    const own: Target = { name: 'box-a', transport: 'ssh', host: 'own.example' }
    const opts = mergedOpts(machineFiles(TWO, { 'box-a': 1 }), { targets: [own] })
    expect(ranOn(await dispatch(opts, busyQueue()))).toEqual(['box-a'])
  })
  it('CONTROL: a project that does not opt in never reads it', async () => {
    const f = machineFiles(TWO, { 'box-a': 1 })
    const own: Target = { name: 'box-a', transport: 'ssh', host: 'own.example' }
    const opts = mergeMachineTargets({ route: 'auto', targets: [own] } as RemoteOptions, f.env, () => {}).opts
    expect(ranOn(await dispatch(opts, busyQueue()))).toEqual(['box-a'])
  })
})

const BIN = join(REPO, 'dist', 'bin', 'dvitest.js')
/** The cells' own HOME, park cache and queue folder: `dvitest targets` never reads the user's. */
let own: { HOME: string; DVITEST_CACHE_DIR: string; DVITEST_QUEUE_DIR: string } | undefined
const ownDirs = () => (own ??= { HOME: tempDir(), DVITEST_CACHE_DIR: tempDir(), DVITEST_QUEUE_DIR: tempDir() })
const cli = (args: string[], env: Record<string, string>) => spawnSync(process.execPath, [BIN, ...args], { encoding: 'utf8', env: { PATH: process.env.PATH, ...ownDirs(), ...env } })

describe('the cells run dvitest targets on folders of their own', () => {
  it('the queue folder is the cells\' own, and so is the park cache: a broken park file there reads as unknown', () => {
    const f = machineFiles(TWO)
    const park = join(ownDirs().DVITEST_CACHE_DIR, 'parked.json')
    // CONTROL: no park file in the cells' cache -> not parked
    const before = JSON.parse(cli(['targets', '--json'], { DVITEST_TARGETS_FILE: f.targetsFile }).stdout)
    expect(before.queue.dir).toBe(ownDirs().DVITEST_QUEUE_DIR)
    expect(before.targets.map((t: { park: unknown }) => t.park)).toEqual([null, null])
    writeFileSync(park, '{ nope', { mode: 0o600 })
    try {
      const j = JSON.parse(cli(['targets', '--json'], { DVITEST_TARGETS_FILE: f.targetsFile }).stdout)
      expect(j.targets.map((t: { park: unknown }) => t.park)).toEqual(['unknown', 'unknown'])
    } finally {
      unlinkSync(park)
    }
  })
})

describe('limits.json is not read', () => {
  /** A machine file with no key, and a limits.json beside it that limits box-a to 1. */
  function beside() {
    const f = machineFiles(TWO)
    writeFileSync(join(f.dir, 'limits.json'), JSON.stringify({ maxInFlight: { 'box-a': 1 } }), { mode: 0o600 })
    return f
  }
  it('a limits.json beside the machine file, no key in targets.json: no limit, box-a takes the run', async () => {
    const d = await dispatch(mergedOpts(beside()), busyQueue())
    expect(ranOn(d)).toEqual(['box-a'])
    expect((d.outcome as { limit?: unknown }).limit, 'not limited').toBeUndefined()
  })
  it('dvitest targets (text and --json) shows no limit and names no limits file', () => {
    const f = beside()
    const r = cli(['targets'], { DVITEST_TARGETS_FILE: f.targetsFile })
    expect(r.status, r.stderr).toBe(0)
    expect(r.stdout).not.toMatch(/limits|maxInFlight|ignored/)
    const j = JSON.parse(cli(['targets', '--json'], { DVITEST_TARGETS_FILE: f.targetsFile }).stdout)
    expect(j).not.toHaveProperty('limits')
    expect(j.targets.map((t: { maxInFlight: unknown }) => t.maxInFlight)).toEqual([null, null])
  })
})

describe('dvitest targets shows the key', () => {
  it('`maxInFlight N` on the target\'s line, and each target\'s maxInFlight in --json (null: none)', () => {
    const f = machineFiles(TWO, { 'box-a': 2 })
    const r = cli(['targets'], { DVITEST_TARGETS_FILE: f.targetsFile })
    expect(r.status, r.stderr).toBe(0)
    expect(r.stdout).toMatch(/ {2}box-a: ssh to box-a\.example, no traits, maxFiles any, maxInFlight 2\n/)
    expect(r.stdout).toMatch(/ {2}box-b: ssh to box-b\.example, no traits, maxFiles any\n/)
    expect(r.stdout).not.toMatch(/limits file|ignored/)
    const j = JSON.parse(cli(['targets', '--json'], { DVITEST_TARGETS_FILE: f.targetsFile }).stdout)
    expect(j).not.toHaveProperty('limits')
    expect(j.targets.map((t: { name: string; maxInFlight: number | null }) => [t.name, t.maxInFlight])).toEqual([['box-a', 2], ['box-b', null]])
  })
})
