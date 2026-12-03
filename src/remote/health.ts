// A target that does not answer is PARKED: left out of the pool for a while (10 minutes by
// default), so every run in that time does not wait for it again. The park list is one small JSON
// file in the user's cache folder, shared by every run of this user on this machine. A file that
// cannot be read or written parks nothing: health is an optimisation, never a gate.
//
// A TARGET IS PARKED BY ITS DESTINATION (`parkKey`), never by its name alone: a name is local to
// one project's config, and the park file is shared by every project, so project A's `box` must
// not park project B's `box` on another machine, nor a `box` whose host changed.
import { createHash } from 'node:crypto'
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import type { Target } from './types.js'

export const ANSWER_MS = 30_000
export const PARK_MS = 10 * 60_000

/** DVITEST_CACHE_DIR, else $XDG_CACHE_HOME/dvitest, else ~/.cache/dvitest. */
export function cacheDir(env: Record<string, string | undefined>): string {
  if (env.DVITEST_CACHE_DIR) return env.DVITEST_CACHE_DIR
  if (env.XDG_CACHE_HOME) return join(env.XDG_CACHE_HOME, 'dvitest')
  let home = env.HOME
  if (home === undefined || home === '') {
    try {
      home = homedir()
    } catch {
      home = ''
    }
  }
  return join(home, '.cache', 'dvitest')
}

const file = (dir: string) => join(dir, 'parked.json')

/** The key a target is parked under: a hash of its destination: the transport, the host and the
 *  ssh words (a port, a user, a config file, a jump host). A transport object with no host is
 *  known only by its name and the target's name. */
export function parkKey(t: Target): string {
  const kind = typeof t.transport === 'object' ? `object:${t.transport.name}` : t.transport
  const id = t.host === undefined ? { kind, name: t.name } : { kind, host: t.host, ssh: t.ssh ?? ['ssh'] }
  return createHash('sha256').update(JSON.stringify(id)).digest('hex').slice(0, 24)
}

function read(dir: string): Record<string, number> {
  try {
    const v = JSON.parse(readFileSync(file(dir), 'utf8')) as unknown
    return v !== null && typeof v === 'object' ? (v as Record<string, number>) : {}
  } catch {
    return {}
  }
}

/** Until when the target of park key `key` is parked (epoch ms), or null when it is not. */
export function parkedUntil(dir: string, key: string, now: number): number | null {
  const until = read(dir)[key]
  return typeof until === 'number' && until > now ? until : null
}

export function park(dir: string, key: string, until: number): void {
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 })
    const all = read(dir)
    all[key] = until
    const tmp = `${file(dir)}.${process.pid}`
    writeFileSync(tmp, `${JSON.stringify(all)}\n`, { mode: 0o600 })
    renameSync(tmp, file(dir))
  } catch {
    /* parks nothing */
  }
}
