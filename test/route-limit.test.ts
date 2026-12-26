// Pins THE HINT of a target's limit in the route's walk (chooseRoute's `full`: why a limited target
// counts as full for this run, from start.ts's count), at function level with no transport:
// - [first full, second free] -> the second, and the full one is not in the list at all;
// - [all full] -> the wait choice (`no healthy target`), with every full target in `fit`, and the
//   reason names the count; CONTROL: a target freed -> it takes the run;
// - a full target AFTER the taker is not in the fallback list; a full slot target in a group of
//   slot targets asked together is not in the list while its sibling takes the run;
// - the preferFiles refusal walk (a preferred target the policy refuses) skips a full target;
// - THE MANUAL ROUTE never asks the hint (CONTROL); a slot target with a limit needs both its broker
//   free and the hint null.
import { describe, expect, it } from 'vitest'
import { chooseRoute, type RouteDeps, type RunShape } from '../src/remote/route.js'
import type { RemoteOptions, Target } from '../src/remote/types.js'

const shape: RunShape = { watch: false, ui: false, update: false, coverage: false, mergeReports: false, standalone: false, browser: false, blobReporter: false, command: 'run' }
const files = (n: number): string[] => Array.from({ length: n }, (_, i) => `/top/tests/f${i}.test.ts`)

const A: Target = { name: 'box-a', transport: 'ssh', host: 'box-a.example' }
const B: Target = { name: 'box-b', transport: 'ssh', host: 'box-b.example' }
const C: Target = { name: 'box-c', transport: 'ssh', host: 'box-c.example' }
const SLOT = { slot: { socket: '/run/slot.sock', cpus: 2, memoryMiB: 1024 }, wrap: ['/usr/local/bin/sandbox'] }

/** Every local slot held, 3 files; `full` names the targets that count as full. */
const deps = (full: string[], o: Partial<RouteDeps> = {}): RouteDeps => ({
  env: {},
  localTraits: ['linux', 'x64'],
  localSlotFree: async () => false,
  isParked: () => false,
  files: async () => files(3),
  full: (t) => (full.includes(t.name) ? '1 of 1 runs of this machine in flight' : null),
  ...o,
})
const auto = (targets: Target[], o: Partial<RemoteOptions> = {}): RemoteOptions => ({ route: 'auto', targets, ...o })
const names = (c: Awaited<ReturnType<typeof chooseRoute>>) => (c.kind === 'remote' ? c.targets.map((t) => t.name) : c.kind)

describe('the walk', () => {
  it('[box-a full, box-b free] -> box-b only', async () => {
    expect(names(await chooseRoute(auto([A, B]), shape, deps(['box-a'])))).toEqual(['box-b'])
  })
  it('[all full] -> the wait, with both in fit, and the reason names the count', async () => {
    const c = await chooseRoute(auto([A, B]), shape, deps(['box-a', 'box-b']))
    expect(c).toMatchObject({ kind: 'local', stay: 'no healthy target' })
    if (c.kind !== 'local') throw new Error('not local')
    expect(c.fit?.map((t) => t.name)).toEqual(['box-a', 'box-b'])
    // a limit is no slot: its reason says "full" and "its limit" (round 3), and names one reason once
    // for every target it holds for (round 4: one unreadable folder is not said per target)
    expect(c.reason).toBe('no target has room under its limit (box-a, box-b: full (1 of 1 runs of this machine in flight))')
  })
  it('CONTROL: none full -> box-a, then box-b', async () => {
    expect(names(await chooseRoute(auto([A, B]), shape, deps([])))).toEqual(['box-a', 'box-b'])
  })
  it('a full target after the taker is not in the fallback list', async () => {
    expect(names(await chooseRoute(auto([A, B, C]), shape, deps(['box-b'])))).toEqual(['box-a', 'box-c'])
  })
  it('a full slot target in a group asked together is not in the list while its sibling takes the run', async () => {
    const sa: Target = { ...A, ...SLOT }
    const sb: Target = { ...B, ...SLOT }
    expect(names(await chooseRoute(auto([sa, sb]), shape, deps(['box-b'], { admit: async () => null })))).toEqual(['box-a'])
  })
  it('a slot target with a limit needs both: broker free + full -> box-b; broker busy + not full -> box-b', async () => {
    const sa: Target = { ...A, ...SLOT }
    expect(names(await chooseRoute(auto([sa, B]), shape, deps(['box-a'], { admit: async () => null })))).toEqual(['box-b'])
    expect(names(await chooseRoute(auto([sa, B]), shape, deps([], { admit: async () => 'every slot is in use (2 of 2)' })))).toEqual(['box-b'])
  })
  it('the preferFiles refusal walk skips a full target', async () => {
    const p: Target = { ...C, preferFiles: 2 }
    const o = auto([p, A, B])
    const d = deps(['box-a'], { localSlotFree: async () => true, claim: () => true, refuse: async (t) => (t.name === 'box-c' ? 'not this one' : null) })
    const c = await chooseRoute(o, shape, d)
    expect(c).toMatchObject({ kind: 'remote', routedBy: 'preferFiles' })
    expect(names(c)).toEqual(['box-b'])
  })
})

describe('the manual route', () => {
  it('CONTROL: DVITEST_TARGET names a full target -> it is sent there, the hint never asked', async () => {
    let asked = 0
    const c = await chooseRoute({ targets: [A, B] }, shape, deps(['box-a'], { env: { DVITEST_TARGET: 'box-a' }, full: () => (asked++, 'full') }))
    expect(names(c)).toEqual(['box-a'])
    expect(asked).toBe(0)
  })
})
