// THE SYSTEM FOLDERS OF A CELL: links to this machine's programs, so a cell never takes a program
// from the real system folders by chance (a systemd-run that is there on one host and not on
// another; a `timeout` that macOS lacks).
import { mkdirSync, readdirSync, symlinkSync } from 'node:fs'
import { join } from 'node:path'
import { SYSTEM_PATH } from '../../src/remote/script.js'
import { writeFakeTimeout } from './fake-systemd.js'
import { tempDir } from './fixture.js'

/** Link each program of `dirs` into `into`, each name once (the first folder's, as a PATH lookup
 *  finds it), but the names `leave` says. Returns `into`. A name counts as taken by its entry, never
 *  by what a link leads to: on a usr-merged host each name is in /bin and /usr/bin, and a link
 *  there that leads nowhere is still a name. */
export function linkPrograms(dirs: readonly string[], into: string, leave: (name: string) => boolean = () => false): string {
  mkdirSync(into, { recursive: true })
  const taken = new Set(readdirSync(into))
  for (const d of dirs) {
    let names: string[] = []
    try {
      names = readdirSync(d)
    } catch {
      continue
    }
    for (const n of names) {
      if (leave(n) || taken.has(n)) continue
      taken.add(n)
      symlinkSync(join(d, n), join(into, n))
    }
  }
  return into
}

const OWN = new Set(['systemd-run', 'systemctl', 'timeout'])
let host: string | undefined

/** One folder for this test file: this machine's programs from the system folders, but systemd-run
 *  and systemctl (a cell that needs them puts its fakes first), and the fake `timeout` in place of
 *  this machine's (or of none). */
export function hostSystem(): string {
  if (host !== undefined) return host
  const into = linkPrograms(SYSTEM_PATH.split(':'), join(tempDir(), 'sys'), (n) => OWN.has(n))
  writeFakeTimeout(into)
  host = into
  return host
}
