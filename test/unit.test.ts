// Pins dvitest()'s own contract, at function level: what it returns with and without the
// recursion marker (cell 4: under it a pool named as the built-in worker, which still adds the
// queue as a plugin so a policy runs; review round 2, P2-2), and that it refuses the vm pools (cell 7).
import { afterEach, describe, expect, it } from 'vitest'
import { dvitest } from '../src/index.js'

const saved = process.env.DVITEST_CHILD
afterEach(() => {
  if (saved === undefined) delete process.env.DVITEST_CHILD
  else process.env.DVITEST_CHILD = saved
})

describe('cell 4: the recursion marker', () => {
  it('under DVITEST_CHILD=1 returns a pool NAMED as the built-in worker (vitest runs its own worker for that name), and no dvitest pool', () => {
    process.env.DVITEST_CHILD = '1'
    for (const [o, name] of [[{}, 'forks'], [{ worker: 'forks' }, 'forks'], [{ worker: 'threads' }, 'threads']] as const) {
      const p = dvitest(o)
      if (typeof p === 'string') throw new Error('a plugin is needed: the policy runs in a nested run too')
      expect(p.name).toBe(name)
      // as a plugin it still adds the queue (in its nested form), so a policy still runs
      expect(typeof p.configureVitest).toBe('function')
      // and it does not set the pool to dvitest
      const config: { test?: Record<string, unknown> } = { test: { pool: 'threads' } }
      p.config(config)
      expect(config.test!.pool).toBe('threads')
    }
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
