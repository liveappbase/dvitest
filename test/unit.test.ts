// Pins dvitest()'s own contract, at function level: what it returns with and without the
// recursion marker (cell 4), and that it refuses the vm pools (cell 7).
import { afterEach, describe, expect, it } from 'vitest'
import { dvitest } from '../src/index.js'

const saved = process.env.DVITEST_CHILD
afterEach(() => {
  if (saved === undefined) delete process.env.DVITEST_CHILD
  else process.env.DVITEST_CHILD = saved
})

describe('cell 4: the recursion marker', () => {
  it('under DVITEST_CHILD=1 returns the built-in pool name for the worker, and no dvitest pool', () => {
    process.env.DVITEST_CHILD = '1'
    expect(dvitest()).toBe('forks')
    expect(dvitest({ worker: 'forks' })).toBe('forks')
    expect(dvitest({ worker: 'threads' })).toBe('threads')
  })

  it('CONTROL: without the marker returns a pool named dvitest that creates workers', () => {
    delete process.env.DVITEST_CHILD
    const pool = dvitest()
    expect(typeof pool).toBe('object')
    if (typeof pool === 'string') throw new Error('unreachable')
    expect(pool.name).toBe('dvitest')
    expect(typeof pool.createPoolWorker).toBe('function')
  })

  it('a marker value other than 1 is not the marker', () => {
    process.env.DVITEST_CHILD = '0'
    expect(typeof dvitest()).toBe('object')
  })
})

describe('cell 7: vm pools are refused', () => {
  for (const worker of ['vmForks', 'vmThreads']) {
    it(`dvitest({ worker: "${worker}" }) throws and says why`, () => {
      delete process.env.DVITEST_CHILD
      expect(() => dvitest({ worker: worker as never })).toThrow(/vmForks.*vmThreads|pool name/)
      expect(() => dvitest({ worker: worker as never })).toThrow(new RegExp(worker))
    })
  }

  it('an unknown worker is refused too', () => {
    expect(() => dvitest({ worker: 'nope' as never })).toThrow(/nope/)
  })

  it('CONTROL: forks and threads are accepted', () => {
    delete process.env.DVITEST_CHILD
    expect(() => dvitest({ worker: 'forks' })).not.toThrow()
    expect(() => dvitest({ worker: 'threads' })).not.toThrow()
  })
})
