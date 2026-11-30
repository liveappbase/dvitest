// Every test file of the queue fixture calls work(). It records, for the cells:
// DVT_STARTED one line per file, when its test starts
// DVT_IV       one line per file: the worker PID, and when the test started and ended (epoch ms)
// DVT_HELDENV  the value of DVITEST_QUEUE_HELD the worker saw
// DVT_KIND     "thread" or "fork": what kind of worker ran the file
// DVT_SLEEP    keeps the test busy this many ms, so a cell can look at the queue during a run
// DVT_LOADED   one line per test file that LOADED (this module is imported), before any test runs
import { appendFileSync } from 'node:fs'
import { isMainThread } from 'node:worker_threads'

if (process.env.DVT_LOADED) appendFileSync(process.env.DVT_LOADED, `${process.pid}\n`)

export async function work() {
  const start = Date.now()
  if (process.env.DVT_STARTED) appendFileSync(process.env.DVT_STARTED, `${process.pid}\n`)
  if (process.env.DVT_SLEEP) await new Promise((r) => setTimeout(r, Number(process.env.DVT_SLEEP)))
  if (process.env.DVT_IV) appendFileSync(process.env.DVT_IV, `${process.pid} ${start} ${Date.now()}\n`)
  if (process.env.DVT_KIND) appendFileSync(process.env.DVT_KIND, `${isMainThread ? 'fork' : 'thread'}\n`)
  if (process.env.DVT_HELDENV) appendFileSync(process.env.DVT_HELDENV, `${process.env.DVITEST_QUEUE_HELD ?? 'unset'}\n`)
}
