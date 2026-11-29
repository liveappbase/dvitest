import { spawn } from 'node:child_process'
import { appendFileSync } from 'node:fs'
import { basename } from 'node:path'
import { isMainThread } from 'node:worker_threads'

// Runs once per test file, in the worker. It records what the test helper needs to check
// which worker ran the file: the pool name vitest gave the worker, the PID, whether it is a
// thread or a child process, the project and the file.
if (process.env.DVT_SF) {
  const ctx = globalThis.__vitest_worker__?.ctx
  appendFileSync(process.env.DVT_SF, JSON.stringify({
    pid: process.pid,
    pool: ctx?.pool ?? null,
    thread: !isMainThread,
    childProcess: typeof process.send === 'function',
    project: ctx?.projectName ?? null,
    file: ctx?.files?.[0]?.filepath ? basename(ctx.files[0].filepath) : null,
  }) + '\n')
}
globalThis.__fromSetup = 42

// DVT_LEAK starts a detached process ON PURPOSE and records its PID, so the Ctrl-C cells can
// prove their check reports a process that is left behind.
if (process.env.DVT_LEAK) {
  const leak = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { detached: true, stdio: 'ignore' })
  leak.unref()
  appendFileSync(process.env.DVT_LEAK, `${leak.pid}\n`)
}

// DVT_SLEEP keeps every file's worker busy, so the Ctrl-C cells can signal a run in progress.
if (process.env.DVT_SLEEP) await new Promise((r) => setTimeout(r, Number(process.env.DVT_SLEEP)))
