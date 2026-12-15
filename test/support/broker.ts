// A STUB SLOT BROKER for the slot cells: a Unix socket server in the test's own process that speaks
// dvitest's slot broker protocol (README, "The slot broker protocol"). One request line per
// connection: `state` gets `state` (a line the cell sets), `claim <run>` gets `claim` and
// `reattach <run>` gets the next of `reattach` (the last one repeats). An answer of '' closes the
// connection with no answer; '(hang)' never answers; '(after <ms>) <line>' answers <line> that late. A granted connection stays
// open: that is the lease. It logs every request, every close of a granted connection and the end of every read, and can
// drop every open connection (`dropAll`), stop answering (`stop`) and answer again (`start`).
import { existsSync, unlinkSync } from 'node:fs'
import { createServer, type Server, type Socket } from 'node:net'

export interface StubBroker {
  path: string
  /** Each request, in order: `state`, `claim r1`, `reattach r1`, with the time it came. */
  requests: { at: number; line: string }[]
  /** Each close of a granted (held) connection, with its time. */
  closes: { at: number; line: string }[]
  /** Each close of any connection that sent a request, with its time (the end of a read). */
  ends: { at: number; line: string }[]
  /** How many granted connections are open now. */
  held: () => number
  answers: { state: string; claim: string; reattach: string[] }
  dropAll: () => void
  stop: () => Promise<void>
  start: () => Promise<void>
}

export async function stubBroker(path: string, answers: Partial<StubBroker['answers']> = {}): Promise<StubBroker> {
  const open = new Set<Socket>()
  const held = new Set<Socket>()
  let server: Server | null = null
  let reattaches = 0
  const b: StubBroker = {
    path,
    requests: [],
    closes: [],
    ends: [],
    held: () => held.size,
    answers: { state: 'in_use=1 waiters=0 dvitest_in_use=0 limit=3', claim: 'granted', reattach: ['granted'], ...answers },
    dropAll: () => {
      for (const s of open) s.destroy()
    },
    stop: () =>
      new Promise<void>((resolve) => {
        const s = server
        server = null
        b.dropAll()
        if (s === null) return resolve()
        s.close(() => resolve())
      }),
    start: () =>
      new Promise<void>((resolve, reject) => {
        if (existsSync(path)) unlinkSync(path)
        const s = createServer((c) => {
          open.add(c)
          let buf = ''
          let line: string | null = null
          c.setEncoding('utf8')
          c.on('data', (d: string) => {
            if (line !== null) return
            buf += d
            const i = buf.indexOf('\n')
            if (i < 0) return
            line = buf.slice(0, i)
            b.requests.push({ at: Date.now(), line })
            const word = line.split(' ')[0]
            let answer: string
            if (word === 'state') answer = b.answers.state
            else if (word === 'claim') answer = b.answers.claim
            else if (word === 'reattach') answer = b.answers.reattach[Math.min(reattaches++, b.answers.reattach.length - 1)]!
            else answer = 'busy unknown'
            // '' closes with no answer; '(hang)' never answers
            if (answer === '(hang)') return
            if (answer === '') return c.destroy()
            const late = /^\(after (\d+)\) (.*)$/.exec(answer)
            const send = (a: string) => {
              c.write(`${a}\n`)
              if (a === 'granted') held.add(c)
              else c.end()
            }
            if (late !== null) setTimeout(() => send(late[2]!), Number(late[1]))
            else send(answer)
          })
          c.on('error', () => {})
          c.on('close', () => {
            open.delete(c)
            if (held.delete(c)) b.closes.push({ at: Date.now(), line: line ?? '' })
            if (line !== null) b.ends.push({ at: Date.now(), line })
          })
        })
        s.once('error', reject)
        s.listen(path, () => {
          server = s
          resolve()
        })
      }),
  }
  await b.start()
  return b
}
