// Pins the route rules that read a run's own files, at function level (chooseRoute,
// checkRemoteOptions), with no transport:
// - maxFiles: a target is in a run's pool only when the run's GLOBBED spec count is 1..maxFiles
//   (10 -> target, 11 -> here, 0 -> here); CONTROL: a target with no maxFiles takes any run.
// - traitsFor: the traits a run needs from its files, on top of requires.traits; a darwin run goes
//   to a darwin target, never a linux one; with no darwin target it stays here and says which
//   trait; CONTROL: traitsFor returning nothing -> any target.
// - localOnly: a reason keeps the run here, with the reason; CONTROL: nothing -> target.
// - THE ORDER: paused/size/traits/localOnly first; "no healthy target" only for a run that fits a
//   target and has no free local slot (parked + 11 specs -> silent; parked + free slot -> silent;
//   parked + fits + no slot -> the line).
// - Each stay carries the journal's reason (`stay`): maxFiles, traits: <missing>, localOnly:
//   <reason>, paused, local slot free, no healthy target.
// - traitsFor is asked only for a run a target may take: with every target paused, or none taking
//   the run's size, it is never called (a throwing traitsFor gives the quiet paused/maxFiles stay);
//   on the manual route it is asked after paused and maxFiles. CONTROL: a run a target takes asks it.
// - THE MANUAL ROUTE: maxFiles, traitsFor, localOnly and paused keep a DVITEST_TARGET run here with
//   one line; CONTROL: a run that fits goes.
// - checkRemoteOptions refuses an unknown target key, a maxFiles that is not an integer >= 1, and
//   a target key whose value is of another type (traits, dir, gitDir, rtest, history, an env value;
//   and requires.traits), naming the option; a project config with one fails its load (queuePlugin
//   throws); CONTROL: 1 and 10, and every key with a value of its type, pass. An env
//   DVITEST_QUEUE_DIR that is not a string is that config error, never a TypeError from the
//   queue-folder check; CONTROL: a string one that holds `dir` is refused for the queue folder.
import { describe, expect, it } from 'vitest'
import { queuePlugin } from '../src/plugin.js'
import { checkRemoteOptions } from '../src/remote/config.js'
import { chooseRoute, type RouteDeps, type RunShape } from '../src/remote/route.js'
import type { RemoteOptions, Target } from '../src/remote/types.js'

const shape: RunShape = { watch: false, ui: false, update: false, coverage: false, mergeReports: false, standalone: false, browser: false, blobReporter: false, command: 'run' }

const files = (n: number): string[] => Array.from({ length: n }, (_, i) => `/top/tests/f${i}.test.ts`)

const LINUX: Target = { name: 'lin', transport: 'ssh', host: 'example-host', traits: ['linux', 'x64'] }
const DARWIN: Target = { name: 'mac', transport: 'ssh', host: 'example-host-2', traits: ['darwin', 'arm64'] }

/** A darwin machine with every local slot held, `n` spec files, no target parked. */
const deps = (n: number, o: Partial<RouteDeps> = {}): RouteDeps => ({
  env: {},
  localTraits: ['darwin', 'arm64'],
  localSlotFree: async () => false,
  isParked: () => false,
  files: async () => files(n),
  ...o,
})

const auto = (o: Partial<RemoteOptions> = {}): RemoteOptions => ({ route: 'auto', targets: [LINUX, DARWIN], ...o })

describe('maxFiles: the globbed spec count picks the pool', () => {
  const box: Target = { ...LINUX, maxFiles: 10 }
  it('10 specs -> the target', async () => {
    expect(await chooseRoute(auto({ targets: [box] }), shape, deps(10))).toMatchObject({ kind: 'remote', targets: [{ name: 'lin' }] })
  })
  it('11 specs -> here, quietly, and the journal says maxFiles', async () => {
    expect(await chooseRoute(auto({ targets: [box] }), shape, deps(11))).toMatchObject({ kind: 'local', quiet: true, stay: 'maxFiles' })
  })
  it('0 specs -> here', async () => {
    expect(await chooseRoute(auto({ targets: [box] }), shape, deps(0))).toMatchObject({ kind: 'local', stay: 'maxFiles' })
  })
  it('CONTROL: a target with no maxFiles takes 11 specs', async () => {
    expect(await chooseRoute(auto({ targets: [LINUX] }), shape, deps(11))).toMatchObject({ kind: 'remote', targets: [{ name: 'lin' }] })
  })
  it('only the targets that take the size are in the pool', async () => {
    const small: Target = { ...DARWIN, maxFiles: 2 }
    expect(await chooseRoute(auto({ targets: [small, LINUX] }), shape, deps(5))).toMatchObject({ kind: 'remote', targets: [{ name: 'lin' }] })
  })
})

describe('traitsFor: the traits a run needs from its files', () => {
  it('a darwin run goes to the darwin target, never the linux one', async () => {
    let seen: readonly string[] = []
    const o = auto({ traitsFor: (f) => ((seen = f), ['darwin']) })
    const c = await chooseRoute(o, shape, deps(3))
    expect(c).toMatchObject({ kind: 'remote' })
    if (c.kind === 'remote') expect(c.targets.map((t) => t.name)).toEqual(['mac'])
    expect(seen).toEqual(files(3))
  })
  it('the run needs requires.traits AND traitsFor', async () => {
    const both: Target = { ...DARWIN, name: 'both', traits: ['darwin', 'x64'] }
    const o = auto({ targets: [LINUX, DARWIN, both], requires: { traits: ['x64'] }, traitsFor: () => ['darwin'] })
    const c = await chooseRoute(o, shape, deps(3))
    if (c.kind !== 'remote') throw new Error(`stayed: ${c.reason}`)
    expect(c.targets.map((t) => t.name)).toEqual(['both'])
  })
  it('no darwin target -> here, with the trait as the reason', async () => {
    const c = await chooseRoute(auto({ targets: [LINUX], traitsFor: async () => ['darwin'] }), shape, deps(3))
    expect(c).toMatchObject({ kind: 'local', stay: 'traits: darwin' })
    if (c.kind === 'local') expect(c.reason).toMatch(/darwin/)
  })
  it('CONTROL: traitsFor returns nothing -> any target', async () => {
    const c = await chooseRoute(auto({ traitsFor: () => [] }), shape, deps(3))
    if (c.kind !== 'remote') throw new Error(`stayed: ${c.reason}`)
    expect(c.targets.map((t) => t.name)).toEqual(['lin', 'mac'])
  })
})

describe('localOnly: files that must not leave yet', () => {
  it('a reason -> here, with the reason', async () => {
    let seen: readonly string[] = []
    const c = await chooseRoute(auto({ localOnly: (f) => ((seen = f), 'needs the local docker') }), shape, deps(2))
    expect(c).toMatchObject({ kind: 'local', stay: 'localOnly: needs the local docker' })
    if (c.kind === 'local') expect(c.reason).toContain('needs the local docker')
    expect(seen).toEqual(files(2))
  })
  it('CONTROL: nothing -> the target', async () => {
    expect(await chooseRoute(auto({ localOnly: () => undefined }), shape, deps(2))).toMatchObject({ kind: 'remote' })
  })
})

describe('the order: the run is fitted first, then "no healthy target"', () => {
  const box: Target = { ...LINUX, maxFiles: 10 }
  const parked = { isParked: () => true }
  it('parked + 11 specs -> here, silent', async () => {
    expect(await chooseRoute(auto({ targets: [box] }), shape, deps(11, parked))).toMatchObject({ kind: 'local', quiet: true, stay: 'maxFiles' })
  })
  it('parked + a free local slot -> here, silent', async () => {
    const c = await chooseRoute(auto({ targets: [box] }), shape, deps(3, { ...parked, localSlotFree: async () => true }))
    expect(c).toMatchObject({ kind: 'local', quiet: true, stay: 'local slot free' })
  })
  it('parked + fits + no free slot -> the line', async () => {
    expect(await chooseRoute(auto({ targets: [box] }), shape, deps(3, parked))).toMatchObject({ kind: 'local', quiet: false, reason: 'no healthy target', stay: 'no healthy target' })
  })
  it('paused -> in no pool: here, silent', async () => {
    expect(await chooseRoute(auto({ targets: [{ ...box, paused: true }] }), shape, deps(3))).toMatchObject({ kind: 'local', quiet: true, stay: 'paused' })
  })
  it('CONTROL: the same target not paused, not parked -> the target', async () => {
    expect(await chooseRoute(auto({ targets: [{ ...box, paused: false }] }), shape, deps(3))).toMatchObject({ kind: 'remote' })
  })
})

describe('the manual route (DVITEST_TARGET) keeps the same rules, with one line', () => {
  const env = { DVITEST_TARGET: 'lin' }
  const manual = (o: Partial<RemoteOptions> = {}, t: Partial<Target> = {}): RemoteOptions => ({ targets: [{ ...LINUX, ...t }, DARWIN], ...o })
  const cases: [string, RemoteOptions, number, string][] = [
    ['maxFiles', manual({}, { maxFiles: 2 }), 3, 'maxFiles'],
    ['traitsFor', manual({ traitsFor: () => ['darwin'] }), 1, 'traits: darwin'],
    ['localOnly', manual({ localOnly: () => 'not yet' }), 1, 'localOnly: not yet'],
    ['paused', manual({}, { paused: true }), 1, 'paused'],
  ]
  for (const [what, o, n, stay] of cases) {
    it(`${what} -> here, with a line`, async () => {
      expect(await chooseRoute(o, shape, deps(n, { env }))).toMatchObject({ kind: 'local', quiet: false, stay })
    })
  }
  it('CONTROL: a run that fits -> the named target', async () => {
    const o = manual({ traitsFor: () => ['linux'], localOnly: () => null }, { maxFiles: 2, paused: false })
    expect(await chooseRoute(o, shape, deps(2, { env }))).toMatchObject({ kind: 'remote', targets: [{ name: 'lin' }] })
  })
})

describe('traitsFor is asked only for a run a target may take', () => {
  const boom = () => {
    throw new Error('traitsFor was called')
  }
  it('every target paused: the quiet paused stay, traitsFor never called', async () => {
    const o = auto({ traitsFor: boom, targets: [{ ...LINUX, paused: true }] })
    expect(await chooseRoute(o, shape, deps(3))).toMatchObject({ kind: 'local', quiet: true, stay: 'paused' })
  })
  it('no target takes the size: the quiet maxFiles stay, traitsFor never called', async () => {
    const o = auto({ traitsFor: boom, targets: [{ ...LINUX, maxFiles: 2 }] })
    expect(await chooseRoute(o, shape, deps(3))).toMatchObject({ kind: 'local', quiet: true, stay: 'maxFiles' })
  })
  it('the manual route: a paused target is said before traitsFor is asked', async () => {
    const o: RemoteOptions = { traitsFor: boom, targets: [{ ...LINUX, paused: true }] }
    expect(await chooseRoute(o, shape, deps(3, { env: { DVITEST_TARGET: 'lin' } }))).toMatchObject({ kind: 'local', quiet: false, stay: 'paused' })
  })
  it('the manual route: a run of the wrong size is said before traitsFor is asked', async () => {
    const o: RemoteOptions = { traitsFor: boom, targets: [{ ...LINUX, maxFiles: 2 }] }
    expect(await chooseRoute(o, shape, deps(3, { env: { DVITEST_TARGET: 'lin' } }))).toMatchObject({ kind: 'local', quiet: false, stay: 'maxFiles' })
  })
  it('CONTROL: a run a target takes asks traitsFor (its failure is said)', async () => {
    const o = auto({ traitsFor: boom, targets: [LINUX] })
    expect(await chooseRoute(o, shape, deps(3))).toMatchObject({ kind: 'local', quiet: false, stay: 'traits: traitsFor failed (traitsFor was called)' })
  })
})

describe('checkRemoteOptions: target keys and maxFiles', () => {
  const t = (extra: Record<string, unknown>) => ({ targets: [{ ...LINUX, ...extra } as Target] })
  it('an unknown target key is refused, naming it', () => {
    expect(() => checkRemoteOptions(t({ hostname: 'x' }))).toThrow(/target "lin".*"hostname"/)
  })
  for (const bad of [0, -1, 1.5, '10', Number.NaN, null]) {
    it(`maxFiles ${String(bad)} is refused, naming the option`, () => {
      expect(() => checkRemoteOptions(t({ maxFiles: bad }))).toThrow(/target "lin": maxFiles/)
    })
  }
  it('paused that is not true or false is refused', () => {
    expect(() => checkRemoteOptions(t({ paused: 'yes' }))).toThrow(/target "lin": paused/)
  })
  const types: [string, Record<string, unknown>, RegExp][] = [
    ['traits a number', { traits: 5 }, /target "lin": traits must be a list of words/],
    ['traits a string', { traits: 'darwin-ish' }, /target "lin": traits must be a list of words/],
    ['dir a number', { dir: 5 }, /target "lin": dir must be a folder/],
    ['gitDir a list', { gitDir: [] }, /target "lin": gitDir must be a folder/],
    ['rtest a number', { rtest: 7 }, /target "lin": rtest must be a program/],
    ['history a string', { history: 'yes' }, /target "lin": history must be true or false/],
    ['an env value a number', { env: { A: 5 } }, /target "lin" env: "A" must have a string value/],
  ]
  for (const [what, extra, why] of types) {
    it(`a project target with ${what} fails the config load, as a config error`, () => {
      expect(() => checkRemoteOptions(t(extra))).toThrow(why)
      expect(() => queuePlugin(t(extra))).toThrow(why)
    })
  }
  it('an env DVITEST_QUEUE_DIR that is not a string is a config error, not a TypeError (the value check runs first)', () => {
    const o = { targets: [{ name: 'a', transport: 'ssh', host: 'h', dir: '~/x', env: { DVITEST_QUEUE_DIR: 5 } } as unknown as Target] }
    expect(() => checkRemoteOptions(o)).toThrow(/^dvitest: target "a" env: "DVITEST_QUEUE_DIR" must have a string value/)
  })
  it('CONTROL: a string DVITEST_QUEUE_DIR that holds dir is still refused for the queue folder', () => {
    const o = { targets: [{ name: 'a', transport: 'ssh', host: 'h', dir: '~/q/runs', env: { DVITEST_QUEUE_DIR: '~/q' } } as Target] }
    expect(() => checkRemoteOptions(o)).toThrow(/^dvitest: target "a": dir is inside the target's queue folder/)
  })
  it('requires.traits that is not a list of words fails the config load', () => {
    expect(() => checkRemoteOptions({ targets: [LINUX], requires: { traits: 'darwin' as never } })).toThrow(/requires\.traits must be a list of words/)
  })
  it('CONTROL: maxFiles 1 and 10, and paused, pass; so does every key with a value of its type', () => {
    expect(() => checkRemoteOptions(t({ traits: ['linux'], dir: '~/r', gitDir: '~/g', rtest: 'rtest', history: true, env: { A: 'x' } }))).not.toThrow()
    expect(() => checkRemoteOptions({ targets: [LINUX], requires: { traits: ['linux'] } })).not.toThrow()
    expect(() => checkRemoteOptions(t({ maxFiles: 1 }))).not.toThrow()
    expect(() => checkRemoteOptions(t({ maxFiles: 10, paused: true }))).not.toThrow()
  })
})
