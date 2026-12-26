// ONE REMOTE RUN IN A PROCESS OF ITS OWN, for the cells of a target's limit (limits.ts `runner`): the
// project opts in to the machine file the cell wrote (its targets with their maxInFlight), and the run goes
// through dvitest's own remoteRun (dist) with a fake transport that says what it is doing on stdout:
//   probe <t>        the probe of target t began
//   in-probe <t>     the probe of t waits for `resume` (part probe: pause)
//   counted <t>      the count for t was made, and the run waits for `resume` before its ticket
//   lock-busy <t>    the short lock of t is held by another process (said once per target)
//   run <t>          the transport of t began (part run: hold waits for `finish`)
//   out <line>       a line the run printed
//   done <json>      the outcome: kind, target, reason, and the limit facts of the send (it then
//                    stays alive until it is killed)
// It reads words on stdin: `resume`, `finish`, `abort` (the run's Ctrl-C).
// `{"count": {queueDir, target}}` instead: print what listInFlight lists for the target, and exit.
import { readFileSync } from 'node:fs'

const spec = JSON.parse(process.argv[2])
const say = (l) => process.stdout.write(`${l}\n`)

if (spec.count !== undefined) {
  const { listInFlight } = await import('../../dist/src/queue/inflight.js')
  const l = listInFlight(spec.count.queueDir)
  say(JSON.stringify({ live: l.runs.filter((r) => r.target === spec.count.target).length, unreadable: l.unreadable }))
  process.exit(0)
}

const { mergeMachineTargets } = await import('../../dist/src/remote/machine.js')
const { remoteRun } = await import('../../dist/src/remote/run.js')

const waiting = new Map()
let buf = ''
process.stdin.on('data', (d) => {
  buf += d
  let nl
  while ((nl = buf.indexOf('\n')) >= 0) {
    const w = buf.slice(0, nl).trim()
    buf = buf.slice(nl + 1)
    const q = waiting.get(w)
    if (q !== undefined && q.length > 0) q.shift()()
    else if (w === 'abort') ctl.abort()
    else early[w] = (early[w] ?? 0) + 1
  }
})
const early = {}
/** Wait for the word `w` on stdin (one said before counts once). */
const next = (w) =>
  new Promise((r) => {
    if ((early[w] ?? 0) > 0) {
      early[w] -= 1
      return r()
    }
    const q = waiting.get(w) ?? []
    q.push(r)
    waiting.set(w, q)
  })

const ctl = new AbortController()
const parts = spec.parts ?? {}
const part = (name) => parts[name] ?? {}
const busySaid = new Set()
globalThis[Symbol.for('dvitest.test.limitCounted')] = async (target) => {
  if ((spec.pauseAfterCount ?? []).includes(target)) {
    say(`counted ${target}`)
    await next('resume')
  }
}
globalThis[Symbol.for('dvitest.test.limitLockBusy')] = (target) => {
  if (busySaid.has(target)) return
  busySaid.add(target)
  say(`lock-busy ${target}`)
}

const { opts } = mergeMachineTargets({ machineTargets: true, route: spec.route ?? 'auto' }, { DVITEST_TARGETS_FILE: spec.targetsFile }, () => {})
const targets = spec.targets.map((n) => opts.targets.find((t) => t.name === n))
const VERSION = '5.1.2'
const transport = {
  name: 'fake',
  async probe(t, o) {
    say(`probe ${t.name}`)
    const p = part(t.name).probe ?? 'ok'
    if (p === 'silent') await new Promise((r) => setTimeout(r, o.answerMs * 4))
    if (p === 'pause') {
      say(`in-probe ${t.name}`)
      await next('resume')
    }
  },
  async run(r) {
    say(`run ${r.target.name}`)
    if ((part(r.target.name).run ?? 'ok') === 'hold') await next('finish')
    r.onStderr(Buffer.from(`dvitest: started ${r.run}\n`))
    return { code: 0, stdout: readFileSync(spec.result) }
  },
}
let out
try {
  out = await remoteRun(
    {
      opts: { ...opts, health: { answerMs: spec.answerMs ?? 5000, parkMs: 60_000 } },
      targets,
      top: '/local/top',
      cwd: '/local/top',
      run: spec.run,
      script: () => 'true',
      expected: [],
      history: null,
      gitDir: () => '/g',
      localVersion: VERSION,
      into: spec.into,
      send: { dir: '/local/stage', files: [] },
      queueDir: spec.queueDir,
      route: spec.route ?? 'auto',
    },
    {
      out: (l) => say(`out ${l}`),
      stderr: () => {},
      transportFor: (t) => {
        if (part(t.name).transportFor === 'throw') throw new Error('no transport for this target')
        return transport
      },
      isParked: () => false,
      park: () => {},
      now: Date.now,
      signal: ctl.signal,
      ask: async () => ({ fields: {} }),
      // a slow host never turns a wait on the short lock into a skip (the 2 s default has its own cell)
      limitLockMs: 60_000,
    },
  )
} catch (e) {
  out = { kind: 'threw', reason: e instanceof Error ? e.message : String(e) }
}
say(`done ${JSON.stringify({ kind: out.kind, target: out.target, reason: out.reason, limit: out.limit })}`)
// alive until it is killed: a cell counts what it left while it lives (a lock dies with it)
setInterval(() => {}, 1000)
