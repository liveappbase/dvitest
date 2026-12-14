// Pins two route rules at function level (chooseRoute, checkRemoteOptions, the machine file), with
// no transport:
// - preferFiles (a target key, AUTO route only): a run of >= preferFiles globbed files that fits the
//   target goes to it BEFORE the local-slot check, when the target is not parked and this machine
//   has no run in flight on it (the route CLAIMS it: `claim`); the choice is the preferred target
//   first, then the other healthy targets the run fits, in order (a failure or a refusal of the
//   first moves on), with `routedBy: 'preferFiles'`. CONTROL: 10 files with preferFiles 11 -> the
//   free local slot. A target not claimed (a run of ours in flight there) -> the local slot; no
//   claim answer counts as not claimed. Parked -> the local slot. A target the run
//   does not fit (paused, maxFiles, traits, localOnly) is never preferred. The first qualifying
//   target in order wins. The manual route ignores it.
// - neverLocal (a project option): a reason means the run never runs here. The route skips the
//   local-slot stay (a free slot and a healthy target -> the target, `routedBy: 'neverLocal: <r>'`);
//   CONTROL: neverLocal returning nothing -> the free local slot. A run no target takes comes back
//   local with `never` set (the start then fails it: route-slot.test.ts), never quiet; a parked
//   target gives the wait choice with `fitsHere: false`. A throw in neverLocal rejects with its
//   message. localOnly and neverLocal both giving a reason -> local with `never`. A run that needs
//   this machine (watch mode) is not asked, nor is a run of no test file.
// - checkRemoteOptions refuses a preferFiles that is not an integer >= 1 and a neverLocal that is not
//   a function; the machine file accepts preferFiles like maxFiles. CONTROL: 1 and 11 pass.
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import { checkRemoteOptions } from '../src/remote/config.js'
import { readMachineFile } from '../src/remote/machine.js'
import { chooseRoute, type RouteDeps, type RunShape } from '../src/remote/route.js'
import type { RemoteOptions, Target } from '../src/remote/types.js'
import { cleanupFixtures, tempDir } from './support/fixture.js'

afterAll(cleanupFixtures)

const shape: RunShape = { watch: false, ui: false, update: false, coverage: false, mergeReports: false, standalone: false, browser: false, blobReporter: false, command: 'run' }

const files = (n: number): string[] => Array.from({ length: n }, (_, i) => `/top/tests/f${i}.test.ts`)

const BIG: Target = { name: 'big', transport: 'ssh', host: 'example-host', traits: ['linux', 'x64'], preferFiles: 11 }
const SMALL: Target = { name: 'small', transport: 'ssh', host: 'example-host-2', traits: ['linux', 'x64'], maxFiles: 10 }

/** A linux machine with a FREE local slot, `n` spec files, no target parked, nothing in flight. */
const deps = (n: number, o: Partial<RouteDeps> = {}): RouteDeps => ({
  env: {},
  localTraits: ['linux', 'x64'],
  localSlotFree: async () => true,
  isParked: () => false,
  claim: () => true,
  files: async () => files(n),
  ...o,
})

const auto = (o: Partial<RemoteOptions> = {}): RemoteOptions => ({ route: 'auto', targets: [SMALL, BIG], ...o })

describe('preferFiles: a big run goes to a quiet target before the local-slot check', () => {
  it('11 files + a free local slot + a quiet preferred target -> the target', async () => {
    expect(await chooseRoute(auto(), shape, deps(11))).toEqual({ kind: 'remote', targets: [BIG], routedBy: 'preferFiles' })
  })
  it('CONTROL: 10 files -> the free local slot (today)', async () => {
    expect(await chooseRoute(auto(), shape, deps(10))).toMatchObject({ kind: 'local', stay: 'local slot free' })
  })
  it('a run of ours in flight there -> the local slot', async () => {
    const seen: string[] = []
    const c = await chooseRoute(auto(), shape, deps(11, { claim: (name) => (seen.push(name), name !== 'big') }))
    expect(c).toMatchObject({ kind: 'local', stay: 'local slot free' })
    expect(seen).toContain('big')
  })
  it('no claim answer (it cannot be told) -> the local slot', async () => {
    const { claim: _, ...rest } = deps(11)
    expect(await chooseRoute(auto(), shape, rest)).toMatchObject({ kind: 'local', stay: 'local slot free' })
  })
  it('parked -> the local slot', async () => {
    expect(await chooseRoute(auto(), shape, deps(11, { isParked: (n) => n === 'big' }))).toMatchObject({ kind: 'local', stay: 'local slot free' })
  })
  it('the manual route ignores it: no DVITEST_TARGET -> here', async () => {
    expect(await chooseRoute({ targets: [SMALL, BIG] }, shape, deps(11))).toMatchObject({ kind: 'local', reason: 'no DVITEST_TARGET' })
  })
  it('the manual route ignores it: DVITEST_TARGET names the target -> sent, with no routedBy', async () => {
    expect(await chooseRoute({ targets: [SMALL, BIG] }, shape, deps(11, { env: { DVITEST_TARGET: 'big' } }))).toEqual({ kind: 'remote', targets: [BIG] })
  })
  it('the first qualifying target in order wins', async () => {
    const a: Target = { ...BIG, name: 'a', preferFiles: 20 }
    const b: Target = { ...BIG, name: 'b', preferFiles: 5 }
    const c: Target = { ...BIG, name: 'c', preferFiles: 5 }
    expect(await chooseRoute(auto({ targets: [a, b, c] }), shape, deps(11))).toEqual({ kind: 'remote', targets: [b, a, c], routedBy: 'preferFiles' })
    expect(await chooseRoute(auto({ targets: [a, b, c] }), shape, deps(11, { claim: (n) => n !== 'b' }))).toEqual({ kind: 'remote', targets: [c, a, b], routedBy: 'preferFiles' })
  })
  it('the other healthy targets the run fits come after the preferred one, in order (a fallback)', async () => {
    const other: Target = { ...SMALL, name: 'other', maxFiles: undefined }
    const parked: Target = { ...SMALL, name: 'parked', maxFiles: undefined }
    const o = auto({ targets: [other, BIG, parked, SMALL] })
    expect(await chooseRoute(o, shape, deps(11, { isParked: (n) => n === 'parked' }))).toEqual({ kind: 'remote', targets: [BIG, other], routedBy: 'preferFiles' })
  })
  it('a target the run does not fit is never preferred (paused, maxFiles, traits, localOnly)', async () => {
    const cases: [string, RemoteOptions][] = [
      ['paused', auto({ targets: [{ ...BIG, paused: true }] })],
      ['maxFiles', auto({ targets: [{ ...BIG, maxFiles: 10 }] })],
      ['traits', auto({ targets: [BIG], requires: { traits: ['gpu'] } })],
      ['localOnly', auto({ targets: [BIG], localOnly: () => 'needs the local docker' })],
    ]
    for (const [what, o] of cases) {
      const c = await chooseRoute(o, shape, deps(11, { localTraits: ['linux', 'x64', 'gpu'] }))
      expect(c.kind, what).toBe('local')
    }
  })
})

describe('neverLocal: a run that never runs here', () => {
  const never = () => 'the whole suite'
  it('a free local slot + a healthy target -> the target, and the choice says neverLocal decided', async () => {
    expect(await chooseRoute(auto({ targets: [SMALL], neverLocal: never }), shape, deps(3))).toEqual({ kind: 'remote', targets: [SMALL], never: 'the whole suite', routedBy: 'neverLocal: the whole suite' })
  })
  it('CONTROL: neverLocal returning nothing -> the free local slot', async () => {
    for (const r of [undefined, null, '']) {
      expect(await chooseRoute(auto({ targets: [SMALL], neverLocal: async () => r }), shape, deps(3))).toMatchObject({ kind: 'local', stay: 'local slot free' })
    }
  })
  it('it gets the run\'s files', async () => {
    let seen: readonly string[] = []
    await chooseRoute(auto({ targets: [SMALL], neverLocal: (f) => ((seen = f), null) }), shape, deps(3))
    expect(seen).toEqual(files(3))
  })
  it('every target paused -> local with never set, not quiet', async () => {
    const c = await chooseRoute(auto({ targets: [{ ...SMALL, paused: true }], neverLocal: never }), shape, deps(3))
    expect(c).toMatchObject({ kind: 'local', quiet: false, never: 'the whole suite', reason: 'every target is paused' })
  })
  it('a parked target -> the wait choice, with fitsHere false', async () => {
    const c = await chooseRoute(auto({ targets: [SMALL], neverLocal: never }), shape, deps(3, { isParked: () => true }))
    expect(c).toMatchObject({ kind: 'local', stay: 'no healthy target', fitsHere: false, never: 'the whole suite', fit: [SMALL] })
  })
  it('a throw in neverLocal rejects with its message', async () => {
    const o = auto({ targets: [SMALL], neverLocal: () => {
      throw new Error('cannot count the files\nsecond line')
    } })
    await expect(chooseRoute(o, shape, deps(3))).rejects.toThrow(/^dvitest: neverLocal failed \(cannot count the files\)$/)
  })
  it('localOnly and neverLocal both give a reason -> local with never, the reason naming localOnly', async () => {
    const c = await chooseRoute(auto({ targets: [SMALL], neverLocal: never, localOnly: () => 'needs the local docker' }), shape, deps(3))
    expect(c).toMatchObject({ kind: 'local', never: 'the whole suite', reason: 'localOnly: needs the local docker' })
  })
  it('the manual route with no DVITEST_TARGET -> local with never', async () => {
    expect(await chooseRoute({ targets: [SMALL], neverLocal: never }, shape, deps(3))).toMatchObject({ kind: 'local', never: 'the whole suite', reason: 'no DVITEST_TARGET' })
  })
  it('the manual route with DVITEST_TARGET -> the target', async () => {
    expect(await chooseRoute({ targets: [SMALL], neverLocal: never }, shape, deps(3, { env: { DVITEST_TARGET: 'small' } }))).toMatchObject({ kind: 'remote', targets: [SMALL], never: 'the whole suite' })
  })
  it('a run that needs this machine (watch mode) is not asked', async () => {
    const boom = () => {
      throw new Error('neverLocal was asked')
    }
    expect(await chooseRoute(auto({ neverLocal: boom }), { ...shape, watch: true }, deps(3))).toMatchObject({ kind: 'local', reason: 'watch mode runs here' })
  })
  it('with preferFiles too, the preferred target is named first', async () => {
    expect(await chooseRoute(auto({ neverLocal: never }), shape, deps(11))).toEqual({ kind: 'remote', targets: [BIG], never: 'the whole suite', routedBy: 'preferFiles' })
  })
  it('a run of no test file is not asked (it is not a run that could leave)', async () => {
    const boom = () => {
      throw new Error('neverLocal was asked')
    }
    const c = await chooseRoute(auto({ targets: [{ ...SMALL, maxFiles: undefined }], neverLocal: boom }), shape, deps(0))
    expect(c).toMatchObject({ kind: 'local' })
    if (c.kind === 'local') expect(c.never).toBeUndefined()
  })
})

describe('checkRemoteOptions and the machine file: preferFiles and neverLocal', () => {
  const t = (extra: Record<string, unknown>) => ({ targets: [{ ...SMALL, ...extra } as Target] })
  for (const bad of [0, -1, 1.5, '11', Number.NaN, null]) {
    it(`preferFiles ${String(bad)} is refused, naming the option`, () => {
      expect(() => checkRemoteOptions(t({ preferFiles: bad }))).toThrow(/target "small": preferFiles must be an integer of 1 or more/)
    })
  }
  it('neverLocal that is not a function is refused', () => {
    expect(() => checkRemoteOptions({ neverLocal: 'yes' as never })).toThrow(/neverLocal must be a function of the run's test files/)
  })
  it('CONTROL: preferFiles 1 and 11, and a neverLocal function, pass', () => {
    expect(() => checkRemoteOptions(t({ preferFiles: 1 }))).not.toThrow()
    expect(() => checkRemoteOptions({ ...t({ preferFiles: 11 }), neverLocal: () => null })).not.toThrow()
  })
  it('the machine file accepts preferFiles; a bad one breaks the file', () => {
    const f = join(tempDir(), 'targets.json')
    writeFileSync(f, JSON.stringify({ targets: [{ name: 'big', transport: 'ssh', host: 'example-host', preferFiles: 11 }] }), { mode: 0o600 })
    const r = readMachineFile({ DVITEST_TARGETS_FILE: f }, null)
    expect(r.problem).toBeNull()
    expect(r.targets.map((x) => x.preferFiles)).toEqual([11])
    writeFileSync(f, JSON.stringify({ targets: [{ name: 'big', transport: 'ssh', host: 'example-host', preferFiles: 0 }] }), { mode: 0o600 })
    expect(readMachineFile({ DVITEST_TARGETS_FILE: f }, null).problem).toMatch(/target "big": preferFiles/)
  })
})
