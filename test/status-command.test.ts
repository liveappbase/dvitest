// Pins the status command that a waiting run names. Three of admit()'s lines send the reader to a
// command that shows the queue: the long-wait line, the overflow line and the line that says the
// overflow slot is held too. A caller that keeps its own queue folder must not be sent to a plain
// `dvitest status`, which reads the default folder and shows an idle queue while the run waits.
//
//   (a) `statusCommand` given: every one of the three lines names it, and none names `dvitest status`.
//   (b) a folder of its own and no `statusCommand`: each line names a command that reads THAT folder.
//       Run as printed, by a shell, from another folder, with a HOME whose default queue is empty,
//       it lists the real holder (a process of its own) of that folder.
//   (c) CONTROL: the default folder and no option: the three lines are today's text, word for word.
//   (d) the plugin's `queue.statusCommand` reaches admit(); CONTROL: none given, none passed.
//
// The clock is the caller's (`now`, `sleep`), so a two-hour bound takes no real time; the slots
// and their holders are real kernel locks.
import { spawnSync } from 'node:child_process'
import { chmodSync, mkdirSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { afterAll, afterEach, beforeEach, describe, expect, it } from 'vitest'
import { QueueRun, type RunHost } from '../src/plugin.js'
import * as queue from '../src/queue/index.js'
import { acquireSlot, admit, HELD_ENV, type AdmitOptions, type Slot } from '../src/queue/index.js'
import { cleanupFixtures, REPO, tempDir } from './support/fixture.js'
import { holder, killChildren } from './support/queue.js'
import { tidyQueueDir } from './support/tidy.js'

const made: string[] = []
const held: Slot[] = []
afterEach(() => {
  for (const s of held.splice(0)) s.release()
  killChildren()
})
afterAll(() => {
  for (const d of made.splice(0).reverse()) tidyQueueDir(d)
})
afterAll(cleanupFixtures)

let savedHome: string | undefined
beforeEach(() => {
  savedHome = process.env.HOME
})
afterEach(() => {
  if (savedHome === undefined) delete process.env.HOME
  else process.env.HOME = savedHome
  delete process.env[HELD_ENV]
})

/** A fresh folder under the repo's ignored .tmp, or `name` inside `parent`; removed after the file. */
function folder(parent?: string, name?: string): string {
  const d = parent === undefined || name === undefined ? tempDir() : join(parent, name)
  mkdirSync(d, { recursive: true })
  made.push(d)
  return d
}

function hold(dir: string, o: { budget: number; from?: number }): void {
  const s = acquireSlot(dir, { ...o, label: 'another run' })
  if (s === null || s.bypassed) throw new Error('the cell could not take its slot')
  held.push(s)
}

/** A clock that moves 30 s on every poll. */
function clock() {
  let t = 1_000_000
  return { now: () => t, sleep: async () => void (t += 30_000) }
}

type Extra = Partial<Pick<AdmitOptions, 'statusCommand'>>

/**
 * The three lines that name the status command, from two waits on `dir` at budget 1:
 * slot-0 held, so past 60 s the long-wait line, and past the 120 s bound the overflow slot is
 * taken (the overflow line); then slot-1 held too, so past the bound the line that says nothing
 * is left. slot-0 must already be held by the caller.
 */
async function threeLines(dir: string, o: Extra = {}): Promise<{ longWait: string; overflow: string; nothingLeft: string }> {
  const lines: string[] = []
  const c1 = clock()
  const a = await admit({ dir, budget: 1, heartbeatMs: 1000, maxWaitMs: 120_000, pollMs: 1, now: c1.now, sleep: c1.sleep, onLine: (l) => lines.push(l), ...o })
  expect(a.slot, 'the first wait ends on the overflow slot').toBe('overflow')
  a.release()

  hold(dir, { budget: 2, from: 1 })
  const stop = new AbortController()
  const c2 = clock()
  const b = await admit({
    dir,
    budget: 1,
    heartbeatMs: 1000,
    maxWaitMs: 30_000,
    pollMs: 1,
    now: c2.now,
    sleep: c2.sleep,
    signal: stop.signal,
    onLine: (l) => {
      lines.push(l)
      if (l.includes('PAST THE')) stop.abort()
    },
    ...o,
  })
  expect(b.aborted, 'the second wait is ended by the cell').toBe(true)

  const one = (re: RegExp): string => {
    const found = lines.filter((l) => re.test(l))
    expect(found, `exactly one line matches ${re}`).toHaveLength(1)
    return found[0]!
  }
  return { longWait: one(/this is a long wait/), overflow: one(/took the overflow slot/), nothingLeft: one(/PAST THE/) }
}

/** The command a line names: the text between its backticks. */
const named = (line: string): string => /`([^`]+)`/.exec(line)?.[1] ?? ''

describe('(a) a caller-chosen status command', () => {
  it('every one of the three lines names it, and none names `dvitest status`', async () => {
    const dir = folder()
    hold(dir, { budget: 1 })
    const ls = await threeLines(dir, { statusCommand: 'make queue-status' })
    for (const [which, line] of Object.entries(ls)) {
      expect(line, which).toContain('`make queue-status`')
      expect(line, which).not.toContain('dvitest status')
    }
  })
})

describe('(b) a queue folder of its own, no status command', () => {
  it('the printed command, run as printed from another folder, lists the real holder of that folder', async () => {
    // a space and a quote in the path: the printed command must quote it for the shell
    const dir = folder(folder(), "it's a queue")
    const h = await holder('dvitest', dir, { budget: 1, label: 'the real holder' })
    expect(h.answer).toMatchObject({ held: true, index: 0 })

    const ls = await threeLines(dir)
    const cmds = Object.values(ls).map(named)
    expect(new Set(cmds).size, 'the three lines name one command').toBe(1)
    const cmd = cmds[0]!

    // `dvitest` on PATH, as an installed package puts it
    const bin = folder()
    const shim = join(bin, 'dvitest')
    writeFileSync(shim, `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(join(REPO, 'dist', 'bin', 'dvitest.js'))} "$@"\n`)
    chmodSync(shim, 0o755)
    // another folder, and a HOME whose default queue is empty: only the command can point it at `dir`
    const elsewhere = folder()
    const home = folder()
    const r = spawnSync('/bin/sh', ['-c', cmd], {
      cwd: elsewhere,
      env: { PATH: `${bin}:${dirname(process.execPath)}:/usr/bin:/bin`, HOME: home },
      encoding: 'utf8',
      timeout: 30_000,
    })
    expect(r.status, `${cmd}\n${r.stderr}`).toBe(0)
    expect(r.stdout).toContain(`queue: ${dir}`)
    expect(r.stdout).toContain(`pid ${h.pid} alive`)
    expect(r.stdout).toContain('the real holder')
  })
})

describe('(c) CONTROL: the default folder and no option', () => {
  it("the three lines are today's text, word for word", async () => {
    const home = folder()
    process.env.HOME = home
    const dir = join(home, '.dvitest', 'queue')
    mkdirSync(dir, { recursive: true })
    hold(dir, { budget: 1 })
    const ls = await threeLines(dir)
    expect(ls.longWait).toBe('dvitest: this is a long wait. `dvitest status` names the holder. Past 2m this run takes an extra slot, IF one is free by then.')
    expect(ls.overflow).toBe('dvitest: waited 120s for a slot and took the overflow slot — the machine is still bounded at 2 runs. `dvitest status` names what is holding the rest.')
    expect(ls.nothingLeft).toBe(
      'dvitest: PAST THE 30s BOUND AND STILL WAITING — the extra slot is held too, so there is nothing left for this run to take. Nothing here can free a wedged holder: `dvitest status` names each one, and a person has to end it.',
    )
    // the cell's own folder is removed with the HOME it made
    made.push(join(home, '.dvitest'), dir)
  })
})

describe("(d) the plugin's queue options reach admit()", () => {
  const host: RunHost = { config: { watch: false } as RunHost['config'] }
  const spec = (n: number) => Array.from({ length: n }, (_, i) => ({ moduleId: `/x/f${i}.test.mjs`, project: { config: { maxWorkers: 4 } } })) as never[]

  async function seen(statusCommand: string | undefined): Promise<AdmitOptions> {
    const dir = folder()
    let got: AdmitOptions | undefined
    const mod = {
      ...queue,
      admit: (o: AdmitOptions) => {
        got = o
        return queue.admit(o)
      },
    }
    const run = new QueueRun(host, { queue: { dir, budget: 1, pollMs: 50, ...(statusCommand === undefined ? {} : { statusCommand }) } }, {
      tracker: { started: 0 },
      globalSetupRan: () => false,
      out: () => {},
      loadQueue: async () => mod,
    })
    try {
      await run.onTestRunStart(spec(2))
    } finally {
      run.close()
    }
    expect(got, 'admit() was called').toBeDefined()
    return got!
  }

  it('queue.statusCommand is passed to admit()', async () => {
    expect((await seen('make queue-status')).statusCommand).toBe('make queue-status')
  })

  it('CONTROL: with none given, none is passed', async () => {
    expect((await seen(undefined)).statusCommand).toBeUndefined()
  })
})
