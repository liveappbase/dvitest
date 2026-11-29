import { appendFileSync } from 'node:fs'
import { isMainThread } from 'node:worker_threads'

// Runs once per test file, in the worker. It records what the test helper needs to check
// which worker ran the file: the pool name vitest gave the worker, the PID, and whether it
// is a thread or a child process.
if (process.env.DVT_SF) {
  const ctx = globalThis.__vitest_worker__?.ctx
  appendFileSync(process.env.DVT_SF, JSON.stringify({
    pid: process.pid,
    pool: ctx?.pool ?? null,
    thread: !isMainThread,
    childProcess: typeof process.send === 'function',
  }) + '\n')
}
globalThis.__fromSetup = 42

// DVT_SLEEP keeps every file's worker busy, so the Ctrl-C cells can signal a run in progress.
if (process.env.DVT_SLEEP) await new Promise((r) => setTimeout(r, Number(process.env.DVT_SLEEP)))
