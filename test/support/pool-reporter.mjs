// A reporter that appends the pool name vitest stored on each test file (file.pool) to the
// file named by DVT_FILEPOOL, one line per file.
import { appendFileSync } from 'node:fs'

export default class PoolReporter {
  onTestRunEnd(testModules) {
    if (!process.env.DVT_FILEPOOL) return
    for (const m of testModules) appendFileSync(process.env.DVT_FILEPOOL, `${m.task.pool ?? 'none'}\n`)
  }
}
