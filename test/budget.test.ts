// Pins the budget (cell 7): how many runs may hold a normal slot at once comes from the
// EFFECTIVE cpus (the affinity count and a cgroup CPU quota, the smaller of the two), one run
// per eight, at least 1 and at most 4; an option or DVITEST_QUEUE_SLOTS sets it instead.
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import { effectiveCpus, queueConfig, slotBudget } from '../src/queue/index.js'
import { cleanupFixtures, tempDir } from './support/fixture.js'

afterAll(cleanupFixtures)

function cgroup(files: Record<string, string>): string {
  const root = tempDir()
  for (const [name, text] of Object.entries(files)) {
    mkdirSync(join(root, name, '..'), { recursive: true })
    writeFileSync(join(root, name), text)
  }
  return root
}

describe('cell 7: budget', () => {
  it('effective cpus: the affinity count when there is no quota', () => {
    expect(effectiveCpus({ parallelism: 16, cgroupRoot: cgroup({}) })).toBe(16)
    expect(effectiveCpus({ parallelism: 16, cgroupRoot: cgroup({ 'cpu.max': 'max 100000\n' }) })).toBe(16)
  })

  it('effective cpus: a cgroup v2 quota below the affinity count binds, rounded down', () => {
    expect(effectiveCpus({ parallelism: 16, cgroupRoot: cgroup({ 'cpu.max': '450000 100000\n' }) })).toBe(4)
    expect(effectiveCpus({ parallelism: 2, cgroupRoot: cgroup({ 'cpu.max': '450000 100000\n' }) })).toBe(2)
    expect(effectiveCpus({ parallelism: 16, cgroupRoot: cgroup({ 'cpu.max': '50000 100000\n' }) })).toBe(1)
  })

  it('effective cpus: a cgroup v1 quota binds; -1 is no quota', () => {
    const v1 = (q: string) => cgroup({ 'cpu/cpu.cfs_quota_us': q, 'cpu/cpu.cfs_period_us': '100000' })
    expect(effectiveCpus({ parallelism: 16, cgroupRoot: v1('800000') })).toBe(8)
    expect(effectiveCpus({ parallelism: 16, cgroupRoot: v1('-1') })).toBe(16)
  })

  it('an unreadable or garbage quota is no quota, never a zero', () => {
    expect(effectiveCpus({ parallelism: 16, cgroupRoot: cgroup({ 'cpu.max': 'garbage\n' }) })).toBe(16)
    expect(effectiveCpus({ parallelism: Number.NaN, cgroupRoot: cgroup({}) })).toBe(1)
  })

  it('one run per eight effective cpus, from 1 to 4', () => {
    expect(slotBudget(16)).toBe(2)
    expect(slotBudget(15)).toBe(1)
    expect(slotBudget(8)).toBe(1)
    expect(slotBudget(4)).toBe(1)
    expect(slotBudget(32)).toBe(4)
    expect(slotBudget(64)).toBe(4)
    expect(slotBudget(Number.NaN)).toBe(1)
    expect(slotBudget(0)).toBe(1)
  })

  it('queueConfig: derived from the cpus it is given', () => {
    expect(queueConfig({}, { HOME: '/h' }, 16)).toMatchObject({ budget: 2, budgetSource: 'derived', cpus: 16 })
    expect(queueConfig({}, { HOME: '/h' }, 8)).toMatchObject({ budget: 1, budgetSource: 'derived' })
  })

  it('queueConfig: DVITEST_QUEUE_SLOTS sets it; the option outranks the env; both clamp to 1..4 and floor', () => {
    expect(queueConfig({}, { HOME: '/h', DVITEST_QUEUE_SLOTS: '3' }, 8)).toMatchObject({ budget: 3, budgetSource: 'env' })
    expect(queueConfig({ budget: 2 }, { HOME: '/h', DVITEST_QUEUE_SLOTS: '3' }, 8)).toMatchObject({ budget: 2, budgetSource: 'option' })
    expect(queueConfig({ budget: 9 }, { HOME: '/h' }, 8).budget).toBe(4)
    expect(queueConfig({ budget: 1.5 }, { HOME: '/h' }, 64).budget).toBe(1)
    // a value that is not a positive number is not a setting: the derived budget applies
    expect(queueConfig({}, { HOME: '/h', DVITEST_QUEUE_SLOTS: '0' }, 16)).toMatchObject({ budget: 2, budgetSource: 'derived' })
    expect(queueConfig({}, { HOME: '/h', DVITEST_QUEUE_SLOTS: 'x' }, 16)).toMatchObject({ budget: 2, budgetSource: 'derived' })
  })

  it('queueConfig: the dir is the option, else DVITEST_QUEUE_DIR, else under HOME; a relative dir switches the queue off', () => {
    expect(queueConfig({}, { HOME: '/h' }, 8)).toMatchObject({ enabled: true, dir: join('/h', '.dvitest', 'queue') })
    expect(queueConfig({}, { HOME: '/h', DVITEST_QUEUE_DIR: '/q' }, 8).dir).toBe('/q')
    expect(queueConfig({ dir: '/o' }, { HOME: '/h', DVITEST_QUEUE_DIR: '/q' }, 8).dir).toBe('/o')
    const off = queueConfig({}, { HOME: '/h', DVITEST_QUEUE_DIR: 'rel' }, 8)
    expect(off.enabled).toBe(false)
    expect(off.offReason).toMatch(/not an absolute path/)
  })

  it('queueConfig: DVITEST_QUEUE_HELD=1 means an ancestor holds a slot; an empty value does not', () => {
    expect(queueConfig({}, { HOME: '/h', DVITEST_QUEUE_HELD: '1' }, 8).inherited).toBe(true)
    expect(queueConfig({}, { HOME: '/h', DVITEST_QUEUE_HELD: '' }, 8).inherited).toBe(false)
    expect(queueConfig({}, { HOME: '/h' }, 8).inherited).toBe(false)
  })

  it('queueConfig: a nested run is capped unless the marker says a NORMAL slot is held (round 5, P2)', () => {
    const cap = (env: Record<string, string>) => queueConfig({}, { HOME: '/h', ...env }, 8).nestedCap
    expect(cap({ DVITEST_QUEUE_HELD: 'fast' })).toBe(true)
    // a value it does not know, the old `1` too: capped, the safe side
    expect(cap({ DVITEST_QUEUE_HELD: '1' })).toBe(true)
    expect(cap({ DVITEST_QUEUE_HELD: 'other' })).toBe(true)
    // CONTROL
    expect(cap({ DVITEST_QUEUE_HELD: 'normal' })).toBe(false)
    expect(cap({})).toBe(false)
    expect(cap({ DVITEST_QUEUE_HELD: '' })).toBe(false)
    expect(cap({ DVITEST_CHILD: '1' }), 'a dvitest child with no holder above it').toBe(false)
  })
})
