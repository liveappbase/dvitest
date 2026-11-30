import { appendFileSync } from 'node:fs'

// A setup file that makes each test worker SLOW TO EXIT: on vitest's SIGTERM it waits
// DVT_SLOW_EXIT ms, appends "<pid> <epoch ms>" to DVT_EXIT, and only then exits. The stamp is
// written just before the exit, so the worker's real exit is not earlier than it. Keep the delay
// under vitest's own SIGKILL timeout for a worker that ignores SIGTERM (500 ms in vitest 5.1), or
// the worker is killed before it writes its stamp.
if (process.env.DVT_SLOW_EXIT) {
  process.on('SIGTERM', () => {
    setTimeout(() => {
      if (process.env.DVT_EXIT) appendFileSync(process.env.DVT_EXIT, `${process.pid} ${Date.now()}\n`)
      process.exit(0)
    }, Number(process.env.DVT_SLOW_EXIT))
  })
}
