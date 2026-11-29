// Pins cell 5, CTRL-C: a SIGINT to the vitest parent alone, and separately to its whole
// process group (what a terminal Ctrl-C sends), leaves no dvitest worker behind. Worker
// PIDs come from the fixture's setupFile, never from a private field. CONTROL: each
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

async function ctrlC(mode: 'pid' | 'group') {
  const dir = freshFixture({ dvitest: {}, test: { maxWorkers: 3 } })
  const child = spawnRun(dir, { cli: 'vitest', env: { DVT_SLEEP: '30000' } }, true)
  child.stdout!.resume()
  child.stderr!.resume()
  let exited = false
  child.on('exit', () => { exited = true })
  const sf = join(dir, 'out.setupfile')
  const records = () =>
    existsSync(sf) ? readFileSync(sf, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l) as SetupRecord) : []
  const pids: number[] = []
  try {
    // the setupFile keeps each of the three workers busy for 30 s
    expect(await waitFor(() => records().length >= 3, 30_000), 'all three files started').toBe(true)
    await sleep(300)
    pids.push(...records().map((r) => r.pid))
    const busy = [...new Set(pids)]
    expect(busy.length).toBe(3)
    expect(busy.filter(alive), 'CONTROL: every worker PID alive before the signal').toEqual(busy)
    for (const r of records()) expect(r.pool).toBe('dvitest')
    expect(exited, 'CONTROL: the parent was running before the signal').toBe(false)
    process.kill(mode === 'group' ? -child.pid! : child.pid!, 'SIGINT')
    const gone = await waitFor(() => exited && busy.every((p) => !alive(p)), 5_000)
    expect({ exited, aliveAfter: busy.filter(alive) }).toEqual({ exited: true, aliveAfter: [] })
    expect(gone).toBe(true)
  } finally {
    // clean up by recorded PID only
    for (const p of pids) if (alive(p)) process.kill(p, 'SIGKILL')
    if (!exited) child.kill('SIGKILL')
  }
}

describe('cell 5: CTRL-C', () => {
  it('SIGINT to the parent PID: every worker is gone within 5 s', async () => {
    await ctrlC('pid')
  })

  it('SIGINT to the process group: every worker is gone within 5 s', async () => {
    await ctrlC('group')
  })
})
