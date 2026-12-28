// THE SHARED SLOT: a target that is a CI runner host shares ONE slot pool with its CI jobs, through
// a SLOT BROKER that listens on a Unix socket on the target (Target.slot). dvitest's side of the
// slot broker protocol (README, "The slot broker protocol"): one request line per connection, one
// answer line, at most 256 bytes each.
//
//   state           -> `in_use=N waiters=N dvitest_in_use=N limit=N` (or the four numbers in that
//                      order), or `off`
//   claim <run>     -> `granted` (THE LEASE IS THE POPULATED SCOPE `dvt-<run>.scope`: the claimer
//                      is in it, and the slot frees when it is empty) or `busy <word>`: full,
//                      ci-waiting, off, no-scope, no-limits, held, draining, starting, unknown
//
// ADMISSION, on this machine: the route asks `state` over the target's transport (the state client
// below, run on the target). Waiters, no free slot, `off`, an answer that cannot be read or none: the
// target is BUSY for this run, as a parked one is. The state is a hint; the claim on the target is the
// decision (script.ts).
import type { SlotSpec } from './types.js'

export interface SlotState {
  inUse: number
  waiters: number
  dvitestInUse: number
  limit: number
}

const KEYS = { in_use: 'inUse', waiters: 'waiters', dvitest_in_use: 'dvitestInUse', limit: 'limit' } as const
const COUNT = /^\d{1,9}$/

/** The broker's `state` answer, `off`, or null when it cannot be read. */
export function parseSlotState(line: string): SlotState | 'off' | null {
  // the protocol's bound is in bytes; a field twice, or one it does not have, is not its answer
  if (Buffer.byteLength(line.replace(/\r?\n$/, ''), 'utf8') > 256) return null
  const words = line.trim().split(/\s+/)
  if (words.length === 1 && words[0] === 'off') return 'off'
  if (words.length === 4 && words.every((w) => COUNT.test(w))) {
    const [inUse, waiters, dvitestInUse, limit] = words.map(Number) as [number, number, number, number]
    return { inUse, waiters, dvitestInUse, limit }
  }
  const got: Partial<SlotState> = {}
  for (const w of words) {
    const m = /^([a-z_]+)=(.*)$/.exec(w)
    if (m === null) return null
    // only the protocol's own names (never a name every object has, such as `constructor`)
    if (!Object.hasOwn(KEYS, m[1]!)) return null
    const key = KEYS[m[1] as keyof typeof KEYS]
    if (got[key] !== undefined) return null
    if (!COUNT.test(m[2]!)) return null
    got[key] = Number(m[2])
  }
  if (got.inUse === undefined || got.waiters === undefined || got.dvitestInUse === undefined || got.limit === undefined) return null
  return got as SlotState
}

/** A broker's state answer, read: free (a claim may be made), busy (with the busy word the claim
 *  would answer: `full`, `ci-waiting` or `off`), none, or one that cannot be read, with why (for the
 *  line). */
export type SlotAnswer = { state: 'free' } | { state: 'busy'; why: string; word: string } | { state: 'silent' | 'unreadable'; why: string }

/** THE BROKER'S BUSY WORDS THAT ARE CAPACITY: a slot that frees by itself (a run or a CI job ends, a
 *  lease ends, the broker reads CI's demand), so a run may wait for it. Every other word (`off`,
 *  `draining`, `no-scope`, `no-limits`, `unknown`, and any word a newer broker adds) is a host or a
 *  setup that waiting does not change. The one reading of a busy word, at the state read and the claim. */
const CAPACITY_WORDS: ReadonlySet<string> = new Set(['full', 'ci-waiting', 'held', 'starting'])
export const busyIsCapacity = (word: string): boolean => CAPACITY_WORDS.has(word)

/** The busy word of a claim's answer as the script prints it (`busy <word>`), or null. */
export const claimBusyWord = (answer: string): string | null => /^busy (\S+)/.exec(answer.trim())?.[1] ?? null

export function slotAnswer(answer: string | null): SlotAnswer {
  if (answer === null) return { state: 'silent', why: 'the slot broker did not answer' }
  const s = parseSlotState(answer)
  if (s === 'off') return { state: 'busy', why: 'the slot broker takes no dvitest run now (off)', word: 'off' }
  if (s === null) return { state: 'unreadable', why: `the slot broker's answer cannot be read (${JSON.stringify(answer.trim().slice(0, 40))})` }
  if (s.waiters > 0) return { state: 'busy', why: `${s.waiters} CI job${s.waiters === 1 ? '' : 's'} wait${s.waiters === 1 ? 's' : ''} for a slot`, word: 'ci-waiting' }
  if (s.inUse >= s.limit) return { state: 'busy', why: `every slot is in use (${s.inUse} of ${s.limit})`, word: 'full' }
  return { state: 'free' }
}

/** Why a slot target is busy for this run, from its broker's answer (null: there was none), or null
 *  when a claim may be made. */
export function slotBusy(answer: string | null): string | null {
  const a = slotAnswer(answer)
  return a.state === 'free' ? null : a.why
}

/** THE STATE CLIENT, node code run on the target as `node -e SLOT_STATE_CLIENT <socket> <ms>`
 *  (CommonJS: no file of its own there). It sends `state` and prints the answer line; no answer in
 *  `ms`, an error, or a line over 256 bytes (with its newline or not): exit 1 with why on stderr,
 *  and nothing printed. */
export const SLOT_STATE_CLIENT = `
const net = require('net')
const sock = process.argv[1], ms = Number(process.argv[2]) || 5000
const fail = (why) => { process.stderr.write(String(why) + '\\n'); process.exit(1) }
const timer = setTimeout(() => fail('no answer in ' + ms + ' ms'), ms)
let buf = ''
const c = net.createConnection(sock)
c.setEncoding('utf8')
c.on('connect', () => c.write('state\\n'))
c.on('data', (d) => {
  buf += d
  const i = buf.indexOf('\\n')
  if (Buffer.byteLength(i < 0 ? buf : buf.slice(0, i), 'utf8') > 256) fail('an answer over 256 bytes')
  if (i < 0) return
  clearTimeout(timer)
  process.stdout.write(buf.slice(0, i) + '\\n', () => process.exit(0))
})
c.on('error', (e) => fail(e.code || e.message))
c.on('end', () => { if (buf.indexOf('\\n') < 0) fail('the connection closed with no answer') })
`

/** A target's setup when its journal has none: 120 s. */
export const DEFAULT_SETUP_S = 120
/** neverLocalMaxMin's default. */
export const NEVER_LOCAL_MAX_MIN = 60
/** leaseMaxMin's default: CI's own job limit. */
export const LEASE_MAX_MIN = 90

/** The minutes a whole suite of `cpuSeconds` takes in `slot`: cpuSeconds / its cpus, plus the
 *  target's setup (`setupS`). */
export const estimateMin = (cpuSeconds: number, slot: SlotSpec, setupS: number): number => (cpuSeconds / slot.cpus + setupS) / 60


/** THE CLAIM HELPER, node code run on the target as `node -e SLOT_CLAIM <socket> <id>`, IN THE RUN'S
 *  SCOPE (the broker checks that the claiming process is in `dvt-<id>.scope`, with its limits): it
 *  sends `claim <id>`, prints the answer line (`granted`, `busy <word>`), or `error <why>`, and
 *  closes. THE LEASE IS THE POPULATED SCOPE, not this connection: the broker frees the slot when the
 *  scope is empty. */
export const SLOT_CLAIM = `
const net = require('net')
const sock = process.argv[1], id = process.argv[2]
let done = false
const end = (line) => { if (done) return; done = true; process.stdout.write(line + '\\n', () => process.exit(0)) }
const timer = setTimeout(() => end('error no answer in 10 s'), 10000)
let buf = ''
const c = net.createConnection(sock)
c.setEncoding('utf8')
c.on('connect', () => c.write('claim ' + id + '\\n'))
c.on('data', (d) => {
  buf += d
  const i = buf.indexOf('\\n')
  const over = Buffer.byteLength(i < 0 ? buf : buf.slice(0, i), 'utf8') > 256
  if (over) { clearTimeout(timer); c.destroy(); end('error an answer over 256 bytes'); return }
  if (i < 0) return
  clearTimeout(timer)
  c.destroy()
  end(buf.slice(0, i).trim())
})
c.on('error', (e) => { clearTimeout(timer); end('error ' + (e.code || e.message)) })
c.on('end', () => { clearTimeout(timer); end('error the connection closed with no answer') })
`

/** What the run's result may say about its slot (script.ts; from its state folder): systemd stopped
 *  it at the lease bound (the minutes), the scope was killed for its memory (the slot's MiB). */
export const SLOT_OVER_TIME = 'slot-over-time'
export const SLOT_OOM = 'slot-oom'
/** The run's scope could not be shown empty after its stop (the unit's name): the target is parked
 *  here, and the run keeps its verdict. */
export const SLOT_UNSTOPPED = 'slot-unstopped'

const WORKERS = /^--max-?[Ww]orkers(=(.*))?$/

/** The run's words with maxWorkers at most the slot's `cpus`: a run that asks fewer (a whole number)
 *  keeps its own; any other value, or none, becomes `--maxWorkers=<cpus>` at the end. */
export function slotWorkers(words: readonly string[], cpus: number): string[] {
  const out: string[] = []
  let asked: string | null = null
  let flag = '--maxWorkers'
  for (let i = 0; i < words.length; i++) {
    const m = WORKERS.exec(words[i]!)
    if (m === null) {
      out.push(words[i]!)
      continue
    }
    flag = words[i]!.split('=')[0]!
    if (m[1] !== undefined) asked = m[2]!
    else asked = words[++i] ?? ''
  }
  if (asked !== null && /^\d+$/.test(asked) && Number(asked) >= 1 && Number(asked) <= cpus) return [...out, `${flag}=${asked}`]
  return [...out, `--maxWorkers=${cpus}`]
}
