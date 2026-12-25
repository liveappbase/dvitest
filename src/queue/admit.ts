// Waiting for a slot, in the open.
//
// THE WAIT IS VISIBLE. A run that waits prints a line at once ("waiting for a slot"), before its
// first sleep, then one every `heartbeatMs`. A reader that sees nothing treats a quiet process
// as hung, so an invisible queue decays into no queue. A run that does not wait prints nothing.
//
// SLOT EXCLUSION IS THE WHOLE MECHANISM: there is no load check. Two failures remain, with two
// answers:
//
//     a slot held by a live holder   -> wait; past the bound, take the ONE overflow slot
//     the queue itself is broken     -> go on at once, unqueued, and SAY so
//
// THE BOUNDED WAIT. Past `maxWaitMs` a waiter takes the overflow slot, `slots/slot-<budget>`.
// The bound is the slot COUNT: six waiters that age out together still find only one overflow
// slot between them, so the machine holds at budget + 1 (+ the fast lane) and the rest pass
// through the overflow slot one by one. A waiter never takes a slot from a live holder; the
// kernel gives a lock back on death alone. So CONCURRENCY is bounded, always; PROGRESS is not:
// a wedged holder keeps its slot until a person ends it (`dvitest status` names it).
//
// THE FAST LANE. A SMALL run (the caller says so) tries every normal slot and then
// `slots/fast-0`, so it does not wait behind big runs. A run that is not small never tries
// fast-0. The machine bound is budget + 1 overflow + 1 fast, by design.
//
// NO FIFO. An earlier design ordered waiters with ticket files, and a ticket that could not be
// read sat at the head of the queue for ever. The trade: a waiter can be overtaken. The goal is
// per-run latency, holds are minutes, and the journal records every wait, so starvation would
// show as a fact.
import { loadavg } from 'node:os'
import { resolve } from 'node:path'
import { DEFAULT_MAX_WAIT_MS, DIR_ENV, defaultQueueDir } from './config.js'
import { acquireSlot, FAST_SLOT, type Slot, type SlotKind } from './lock.js'
import { extraFields, recordAdmit, recordHold, runFacts, treeName, withFacts, type Fields, type FileState, type LimitFacts, type RunResult } from './record.js'
import { enterWaiting, type WaiterTicket } from './waiters.js'

export interface AdmitOptions {
  dir: string
  budget: number
  /** How long to wait before the overflow slot is taken. Default: config.ts's 2 hours. */
  maxWaitMs?: number
  heartbeatMs: number
  /** How often to try again. Default: 1 s. */
  pollMs?: number
  /** Where a waiting line goes. */
  onLine: (line: string) => void
  /** The journal's `kind`. Default: `vitest`. */
  kind?: string
  /** What the slot is held for, so `dvitest status` can name the run. A label, never an identity. */
  label?: string
  /** A small run: it may take the fast lane. */
  small?: boolean
  /** How many test files the run has, for the waiting file (`dvitest status`). Absent: unknown. */
  files?: number
  /**
   * The command the waiting lines name to show the queue. Default: `dvitest status` when `dir` is
   * the default folder, else that command with DVITEST_QUEUE_DIR set to `dir`, quoted for a shell.
   */
  statusCommand?: string
  /** Extra fields for both journal rows. They never replace a field of the queue's own. */
  fields?: Fields
  /** The limit facts of the run, for the admission row (record.ts). */
  limit?: LimitFacts
  now?: () => number
  /** The poll wait; it should end early on an abort of `signal`. */
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>
  /** Stops the wait: admit() then RESOLVES `{ aborted: true }`, holds nothing and journals nothing. */
  signal?: AbortSignal
  /** A slot the caller already holds (the route's probe or its wait), and how long the caller
   *  waited for it: admitted at once, with that wait. */
  held?: { slot: Slot; waitedMs: number }
  /** When this run's wait began, if before this call (the route's wait). Default: now. */
  since?: number
  /** How a slot is taken; injected only so a test can see the forced call's options. */
  acquire?: typeof acquireSlot
  probeLoad?: () => number
}

export interface Admission {
  /** The queue could not be used and the run goes on unqueued. The caller has been told. */
  bypassed: boolean
  /** The caller's `signal` ended the wait. Nothing is held; the caller must not run. */
  aborted: boolean
  waitedMs: number
  /** Which slot is held; null when none is. */
  slot: SlotKind | null
  /** The normal or overflow slot index; -1 for the fast lane or when none is held. */
  index: number
  /** The locked descriptor; -1 when none is held. */
  fd: number
  /**
   * The `ts` of the row this admission wrote to admits.jsonl, byte for byte; null when no row
   * landed (an abort, or a journal that could not be written: the admission itself is unchanged).
   * That row's `pid` is this process's `process.pid`. Millisecond resolution: two admissions by
   * one process in the same millisecond share it.
   */
  ts: string | null
  /**
   * Gives the slot back, then writes ONE hold row. The slot goes first: a slow or failing write
   * must never keep a slot that every waiter is behind. A second call writes no second row.
   * `result`, when the caller knows how its run ended, goes on the hold row (`dvitest.result`), and
   * so do the per-file facts it gives (`fileStates`, written as the row's `files`, `errorFiles`,
   * `errorFilesMore`: names from the vitest root, each checked again here: record.ts, runFacts).
   */
  release: (end?: RunEnd) => void
  /**
   * Gives the slot back NOW, and returns the function that writes the hold row (once, shared with
   * `release`): for a caller that learns how its work ended only after the slot must be free. The
   * row's time and `heldS` are those of the slot's return.
   */
  releaseSlot: () => (end?: RunEnd) => void
}

/** How the work of a hold ended, for its row: the result and the per-file facts (all optional).
 *  The states map is `fileStates` here and `files` on the row: `files` is a count on admit(), and
 *  an end that carries one is not a map. */
export interface RunEnd {
  result?: RunResult
  fileStates?: Record<string, FileState>
  errorFiles?: string[]
  errorFilesMore?: number
}

const POLL_MS = 1000
/** After this, the wait no longer looks normal, and the line says how to find the holder. */
const ESCAPE_AFTER_MS = 60_000

/** The poll wait, ended early by an abort. It never rejects. */
const realSleep = (ms: number, signal?: AbortSignal): Promise<void> =>
  new Promise((resolve) => {
    if (signal?.aborted === true) {
      resolve()
      return
    }
    const onAbort = (): void => {
      clearTimeout(timer)
      resolve()
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    signal?.addEventListener('abort', onAbort, { once: true })
  })

const secs = (ms: number): string => `${Math.round(ms / 1000)}s`
/** For the bound, which is hours: "7620s" is easy to misread by an order of magnitude. */
const dur = (ms: number): string => {
  const total = Math.round(ms / 60_000)
  if (total < 2) return secs(ms)
  const h = Math.floor(total / 60)
  const m = total % 60
  return h === 0 ? `${m}m` : m === 0 ? `${h}h` : `${h}h${m}m`
}

/** A word a POSIX shell reads as itself; anything else is single-quoted. */
const shellWord = (s: string): string => (/^[A-Za-z0-9_@%+=:,./-]+$/.test(s) ? s : `'${s.replaceAll("'", `'\\''`)}'`)

/**
 * The command the lines name, in backticks. A plain `dvitest status` reads the DEFAULT folder, so
 * for a queue kept anywhere else it would show an idle queue while this run waits.
 */
function statusCommand(dir: string, given: string | undefined): string {
  if (typeof given === 'string' && given.trim() !== '') return `\`${given}\``
  const home = defaultQueueDir(process.env)
  if (home !== '' && resolve(dir) === resolve(home)) return '`dvitest status`'
  return `\`${DIR_ENV}=${shellWord(dir)} dvitest status\``
}

/**
 * Wait until this process may run, then return a handle that gives the slot back.
 *
 * It never throws for a reason on the queue's side: every failure of the mechanism gives a
 * BYPASSED admission. This is a resource governor on a developer's machine, not a safety wall.
 */
export async function admit(opts: AdmitOptions): Promise<Admission> {
  const now = opts.now ?? Date.now
  const sleep = opts.sleep ?? realSleep
  const probeLoad = opts.probeLoad ?? (() => loadavg()[0] ?? Number.NaN)
  const started = opts.since ?? now()
  const kind = opts.kind ?? 'vitest'
  const maxWaitMs = opts.maxWaitMs ?? DEFAULT_MAX_WAIT_MS
  const pollMs = opts.pollMs ?? POLL_MS
  const acquire = opts.acquire ?? acquireSlot
  let kept = opts.held?.slot ?? null
  const take: typeof acquireSlot = (dir, o) => {
    const k = kept
    kept = null
    return k ?? acquire(dir, o)
  }
  const small = opts.small === true
  const tree = treeName(process.cwd())
  const label = (opts.label ?? kind).slice(0, 120)
  const extra = extraFields(opts.fields)
  const STATUS = statusCommand(opts.dir, opts.statusCommand)

  const cancelled = (): boolean => opts.signal?.aborted === true
  // a caller's callback that aborts and then throws has still said "stop"
  const guarded = <T>(fn: () => T, onAbort: T): T => {
    try {
      return fn()
    } catch (e) {
      if (cancelled()) return onAbort
      throw e
    }
  }
  const say = (line: string): void => guarded(() => opts.onLine(line), undefined)
  const aborted = (): Admission => ({ bypassed: false, aborted: true, waitedMs: now() - started, slot: null, index: -1, fd: -1, ts: null, release: () => {}, releaseSlot: () => () => {} })

  // THE LAST WORD ON AN ABORT comes after every callback that can still abort, and before the
  // row. Returns the row's time when it was written; the hold row joins on its `ts`.
  const journal = (bypassed: boolean, waitedMs: number, slot: SlotKind | null, forced?: 'wait'): { ts: string; at: number; written: boolean } | null => {
    const load1 = guarded(probeLoad, Number.NaN)
    if (cancelled()) return null
    return recordAdmit(opts.dir, {
      at: now(),
      waitedMs,
      budget: opts.budget,
      load1,
      kind,
      bypassed,
      ...(slot === null ? {} : { slot }),
      ...(forced === undefined ? {} : { forced }),
      ...(opts.limit === undefined ? {} : { limit: opts.limit }),
      fields: opts.fields,
    })
  }

  // ONE LINE PER BYPASSED RUN; when a slot FILE is the cause it names the file and the fix.
  const bypass = (cause: string, waitedMs: number, fix?: string): Admission => {
    say(`dvitest: admission bypassed (${cause}) — running unqueued${fix === undefined ? '' : `. ${fix}`}`)
    const row = journal(true, waitedMs, null)
    if (row === null) return aborted()
    return { bypassed: true, aborted: false, waitedMs, slot: null, index: -1, fd: -1, ts: row.written ? row.ts : null, release: () => {}, releaseSlot: () => () => {} }
  }

  let announced = false
  let lastBeat = started
  let saidEscape = false
  let slot: Slot | null = null
  let forcedAfter: number | null = null
  /** The bound passed AND the overflow slot was held too: the state the bounded wait cannot fix. */
  let overflowAlsoHeld = false
  let ticket: WaiterTicket | null = null
  try {
    for (;;) {
      const waited = now() - started
      try {
        slot = take(opts.dir, { budget: opts.budget, label, fast: small })
        if (slot === null && waited >= maxWaitMs) {
          // PAST THE BOUND: ask again with ONE MORE SLOT than the budget, and ONLY that one
          // (`from`). The two calls are two walks, so a normal slot freeing in between would
          // otherwise be taken and reported as an overflow admission.
          slot = take(opts.dir, { budget: opts.budget + 1, from: opts.budget, label: `FORCED after ${secs(waited)}: ${label}` })
          // ONLY if it took the overflow slot
          if (slot !== null && slot.bypassed !== true) forcedAfter = waited
          if (slot === null) overflowAlsoHeld = true
        }
      } catch {
        if (cancelled()) return aborted()
        return bypass('queue error', now() - started)
      }
      // An abort is read AFTER the walk: a slot this walk won after the abort goes back at once.
      if (cancelled()) {
        slot?.release()
        return aborted()
      }
      if (slot?.bypassed === true) return bypass(slot.cause?.reason ?? 'queue state unusable', now() - started, slot.cause?.fix)
      if (slot !== null) break

      // the heartbeat: the FIRST line before any sleep
      if (!announced) {
        say('dvitest: waiting for a slot — all slots busy, waited 0s')
        announced = true
        lastBeat = now()
        // admit() gives a local slot or none: a run that waits here may run only on this machine
        ticket = enterWaiting(opts.dir, { since: started, what: label, kind, tree, ...(Number.isSafeInteger(opts.files) && opts.files! >= 0 ? { files: opts.files } : {}), local: true, targets: [] })
      } else if (now() - lastBeat >= opts.heartbeatMs) {
        say(`dvitest: still waiting — all slots busy, waited ${secs(waited)}`)
        // the promise is CONDITIONAL: it is false when the overflow slot is held too
        if (waited >= ESCAPE_AFTER_MS && !saidEscape && !overflowAlsoHeld) {
          say(`dvitest: this is a long wait. ${STATUS} names the holder. Past ${dur(maxWaitMs)} this run takes an extra slot, IF one is free by then.`)
          saidEscape = true
        }
        // and RETRACTED, on every heartbeat, once it is not true
        if (overflowAlsoHeld) {
          say(
            `dvitest: PAST THE ${dur(maxWaitMs)} BOUND AND STILL WAITING — the extra slot is held too, so there is nothing ` +
              `left for this run to take. Nothing here can free a wedged holder: ${STATUS} names each one, and a person has to end it.`,
          )
        }
        lastBeat = now()
      }
      try {
        await sleep(pollMs, opts.signal)
      } catch {
        if (cancelled()) return aborted()
        return bypass('the poll wait failed', now() - started)
      }
    }
  } finally {
    ticket?.leave()
  }

  const won = slot
  const kindOf: SlotKind = forcedAfter !== null ? 'overflow' : won.name === FAST_SLOT ? 'fast' : 'normal'
  // a slot the caller held comes with the wait it measured: no second reading of a clock
  const waitedMs = opts.held !== undefined ? opts.held.waitedMs : now() - started
  let journaled: { ts: string; at: number; written: boolean } | null
  try {
    if (forcedAfter !== null) {
      // say what it does NOT mean: the queue did not give up; the machine is still bounded
      say(
        `dvitest: waited ${secs(waitedMs)} for a slot and took the overflow slot — the machine is still bounded at ` +
          `${opts.budget + 1} runs. ${STATUS} names what is holding the rest.`,
      )
    } else if (announced) {
      say(kindOf === 'fast' ? `dvitest: admitted — the fast lane, waited ${secs(waitedMs)}` : `dvitest: admitted — slot ${won.index + 1} of ${opts.budget}, waited ${secs(waitedMs)}`)
    }
    journaled = journal(false, waitedMs, kindOf, forcedAfter === null ? undefined : 'wait')
  } catch (e) {
    // a callback that threw with no abort: the caller's own failure, but the slot goes back first
    won.release()
    throw e
  }
  if (journaled === null) {
    won.release()
    return aborted()
  }
  const admitted = journaled
  let heldRowWritten = false
  /** The slot goes back first: a slow or failing write must never keep a slot every waiter is behind. */
  // THE HOLD ENDS AT THE FIRST UNLOCK: a later release writes the row with that time
  let unlocked: { at: number; load1: number } | null = null
  const releaseSlot = (): ((end?: RunEnd) => void) => {
    won.release()
    if (unlocked === null) {
      // the clock first: the load sample is not part of the hold
      const at = now()
      let load1 = Number.NaN
      try {
        load1 = probeLoad()
      } catch {
        /* NaN */
      }
      unlocked = { at, load1 }
    }
    const { at, load1 } = unlocked
    return (end?: RunEnd) => {
      if (heldRowWritten) return
      heldRowWritten = true
      recordHold(opts.dir, {
        ts: new Date(at).toISOString(),
        admitted: admitted.ts,
        heldS: Math.round((at - admitted.at) / 100) / 10,
        kind,
        tree,
        pid: process.pid,
        load1,
        slot: kindOf,
        // only the hold's own facts: never a remote run's time
        ...withFacts(extra, runFacts({ result: end?.result, files: end?.fileStates, errorFiles: end?.errorFiles, errorFilesMore: end?.errorFilesMore })),
      })
    }
  }
  return {
    bypassed: false,
    aborted: false,
    waitedMs,
    slot: kindOf,
    index: won.index,
    fd: won.fd,
    ts: admitted.written ? admitted.ts : null,
    release: (end?: RunEnd) => releaseSlot()(end),
    releaseSlot,
  }
}
