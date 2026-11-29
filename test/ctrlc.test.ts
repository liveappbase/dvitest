// Pins cell 5, CTRL-C: a SIGINT to the vitest parent alone, and separately to its whole
// process group (what a terminal Ctrl-C sends), leaves no process of the run behind.
//
// In C1 this is a REGRESSION CHECK ON VITEST'S OWN WORKER CLEANUP: dvitest hands every file
// to vitest's worker, and vitest stops it. #4 starts processes of its own and needs this
// check to stay red-capable, so the LEAK CONTROL starts a detached process on purpose
// (from the setupFile, PID recorded) and the same check must report it alive.
// Worker PIDs come from the fixture's setupFile, never from a private field. CONTROL: each
// recorded PID was alive before the signal.
import { setTimeout as sleep } from 'node:timers/promises'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import { cleanupFixtures, freshFixture, spawnRun, type SetupRecord } from './support/fixture.js'

afterAll(cleanupFixtures)

const alive = (pid: number) => {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

async function waitFor(check: () => boolean, ms: number): Promise<boolean> {
  const end = Date.now() + ms
  while (Date.now() < end) {
    if (check()) return true
    await sleep(50)
  }
  return check()
}

const readPids = (file: string) =>
  existsSync(file) ? readFileSync(file, 'utf8').split('\n').filter(Boolean).map(Number) : []

/** Ctrl-C a run in progress; returns which recorded PIDs are still alive 5 s later. */
async function ctrlC(mode: 'pid' | 'group', leak = false) {
  const dir = freshFixture({ dvitest: {}, test: { maxWorkers: 3 } })
  const leakFile = join(dir, 'out.leak')
  const env: Record<string, string> = { DVT_SLEEP: '30000', ...(leak ? { DVT_LEAK: leakFile } : {}) }
  const child = spawnRun(dir, { cli: 'vitest', env }, true)
  child.stdout!.resume()
  child.stderr!.resume()
  let exited = false
  child.on('exit', () => { exited = true })
  const sf = join(dir, 'out.setupfile')
  const records = () =>
    existsSync(sf) ? readFileSync(sf, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l) as SetupRecord) : []
  const pids: number[] = []
  const leaked: number[] = []
  try {
    // the setupFile keeps each of the three workers busy for 30 s
    expect(await waitFor(() => records().length >= 3, 30_000), 'all three files started').toBe(true)
    await sleep(300)
    pids.push(...records().map((r) => r.pid))
    leaked.push(...readPids(leakFile))
    const busy = [...new Set(pids)]
    expect(busy.length).toBe(3)
    expect(leaked.length, 'leak control: one detached process per file').toBe(leak ? 3 : 0)
    const watched = [...busy, ...leaked]
    expect(watched.filter(alive), 'CONTROL: every recorded PID alive before the signal').toEqual(watched)
    for (const r of records()) expect(r.pool).toBe('dvitest')
    expect(exited, 'CONTROL: the parent was running before the signal').toBe(false)
    process.kill(mode === 'group' ? -child.pid! : child.pid!, 'SIGINT')
    await waitFor(() => exited && watched.every((p) => !alive(p)), 5_000)
    return { exited, aliveAfter: watched.filter(alive), leaked }
  } finally {
    // clean up by recorded PID only
    for (const p of [...pids, ...leaked]) if (alive(p)) process.kill(p, 'SIGKILL')
    if (!exited) child.kill('SIGKILL')
  }
}

describe('cell 5: CTRL-C (a regression check on vitest\'s own worker cleanup)', () => {
  for (const mode of ['pid', 'group'] as const) {
    const target = mode === 'pid' ? 'the parent PID' : 'the process group'
    it(`SIGINT to ${target}: every worker is gone within 5 s`, async () => {
      expect(await ctrlC(mode)).toEqual({ exited: true, aliveAfter: [], leaked: [] })
    })

    it(`LEAK CONTROL, SIGINT to ${target}: the check reports a process left behind on purpose`, async () => {
      const r = await ctrlC(mode, true)
      expect(r.exited).toBe(true)
      expect(r.leaked.length).toBe(3)
      expect(r.aliveAfter.sort()).toEqual([...r.leaked].sort())
    })
  }
})
