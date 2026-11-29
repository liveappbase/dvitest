// The POOL-RAN WITNESS for the cells. It wraps a pool that dvitest() returned and appends
// one line to the file named by DVT_CALLS on every createPoolWorker call. It lives in the
// tests, never in shipped code: shipped code writes no files.
import { appendFileSync } from 'node:fs'
import { dvitest } from '../../dist/src/index.js'

export function wrap(pool) {
  if (typeof pool === 'string') return pool
  return {
    name: pool.name,
    createPoolWorker(options) {
      if (process.env.DVT_CALLS) appendFileSync(process.env.DVT_CALLS, 'createPoolWorker\n')
      return pool.createPoolWorker(options)
    },
  }
}

export function witness(opts) {
  return wrap(dvitest(opts))
}
