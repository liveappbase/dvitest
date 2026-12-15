// Pins THE CELLS' TEMP FOLDERS GO (support/fixture.ts, cleanupFixtures): it tries EVERY registered
// folder, keeps one it could not remove registered (a later call tries it again) and throws once it
// has tried them all; before it removes anything it runs each registered stop (the fake systemd's:
// its detached monitors and scopes), so nothing writes into a folder while it goes. CONTROL: a folder
// it can remove goes on the first call.
// And THE CENSUS: every test file that makes a temp folder (tempDir, or a support helper that calls
// it) registers the clean-up in an `afterAll` (or an `afterEach`). CONTROL: the census finds the helpers it must, and a
// file of its own makers.
import { spawn } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import { fakeSystemd } from './support/fake-systemd.js'
import { cleanupFixtures, tempDir } from './support/fixture.js'
import { waitFor } from './support/queue.js'

afterAll(cleanupFixtures)

const alive = (pid: number) => {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

describe('cleanupFixtures', () => {
  it('a folder it cannot remove does not stop the others: each is tried, and the failed one stays registered', () => {
    const a = tempDir()
    const locked = join(a, 'locked')
    mkdirSync(locked)
    writeFileSync(join(locked, 'f'), 'x')
    chmodSync(locked, 0o555)
    const b = tempDir()
    let threw = false
    try {
      cleanupFixtures()
    } catch {
      threw = true
    }
    expect(threw, 'it says a folder stayed').toBe(true)
    expect(existsSync(b), 'the next folder was tried').toBe(false)
    expect(existsSync(a)).toBe(true)
    chmodSync(locked, 0o755)
    cleanupFixtures()
    expect(existsSync(a), 'a later call tries it again').toBe(false)
  })
  it('CONTROL: a folder it can remove goes on the first call', () => {
    const a = tempDir()
    writeFileSync(join(a, 'f'), 'x')
    cleanupFixtures()
    expect(existsSync(a)).toBe(false)
  })
  it("the fake systemd's detached monitor is stopped before its folder goes", async () => {
    const sd = fakeSystemd(tempDir())
    const run = spawn(join(sd.bin, 'systemd-run'), ['--user', '--scope', '--unit', 'dvt-c1', process.execPath, '-e', 'setTimeout(() => {}, 1e6)'], { env: { ...process.env, DVT_FAKE_SYSTEMD: sd.dir }, detached: true, stdio: 'ignore' })
    run.unref()
    await waitFor(() => existsSync(join(sd.dir, 'dvt-c1.monitor')), 10_000, 'the monitor')
    const mon = Number(readFileSync(join(sd.dir, 'dvt-c1.monitor'), 'utf8'))
    const group = Number(readFileSync(join(sd.dir, 'dvt-c1.pgid'), 'utf8'))
    try {
      cleanupFixtures()
      await waitFor(() => !alive(mon), 5000, 'the monitor stops').catch(() => {})
      expect(alive(mon), 'the monitor').toBe(false)
    } finally {
      for (const [pid, g] of [[mon, false], [group, true]] as const) {
        try {
          process.kill(g ? -pid : pid, 'SIGKILL')
        } catch {
          /* gone */
        }
      }
    }
  })
})

/** The support helpers that make a temp folder: those that call tempDir or registerTemp, and those
 *  that call one of them (to a fixed point). */
function makers(): Set<string> {
  const dir = join(import.meta.dirname, 'support')
  const parts: [string, string][] = []
  for (const f of readdirSync(dir).filter((x) => x.endsWith('.ts'))) {
    const text = readFileSync(join(dir, f), 'utf8')
    const re = /^export (?:async )?function (\w+)|^export const (\w+) =/gm
    const at: [string, number][] = []
    for (let m = re.exec(text); m !== null; m = re.exec(text)) at.push([m[1] ?? m[2]!, m.index])
    at.forEach(([name, i], k) => parts.push([name, text.slice(i, at[k + 1]?.[1] ?? text.length)]))
  }
  const found = new Set(['tempDir', 'registerTemp'])
  for (let grew = true; grew; ) {
    grew = false
    for (const [name, body] of parts) {
      if (found.has(name)) continue
      if ([...found].some((m) => new RegExp(`\\b${m}\\(`).test(body.slice(body.indexOf('{'))))) {
        found.add(name)
        grew = true
      }
    }
  }
  return found
}

describe('THE CENSUS: every test file that makes a temp folder removes it', () => {
  it('CONTROL: the census finds the helpers it must', () => {
    const m = makers()
    for (const name of ['tempDir', 'freshRemote', 'freshFixture', 'queueDir', 'tarOf', 'outsideRoot']) expect(m.has(name), name).toBe(true)
  })
  it('every such file registers afterAll (or afterEach) with cleanupFixtures', () => {
    const m = makers()
    const calls = new RegExp(`\\b(?:${[...m].join('|')})\\(`)
    const missing: string[] = []
    for (const f of readdirSync(import.meta.dirname).filter((x) => x.endsWith('.test.ts')).sort()) {
      const text = readFileSync(join(import.meta.dirname, f), 'utf8')
      if (!calls.test(text)) continue
      if (!/after(?:All|Each)\(cleanupFixtures\)|after(?:All|Each)\([^]*?cleanupFixtures\(\)/.test(text)) missing.push(f)
    }
    expect(missing).toEqual([])
  })
})
