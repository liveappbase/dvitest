// The fake ssh and rtest clients (fake-ssh.sh, fake-rtest.sh) as a transport starts them: with NO
// variable of this process but a fixed few (transports.ts, `childEnv`). So their settings (FAKE_*)
// cannot come through the environment: `withFakeEnv` writes them into a file of this test file's
// own, and each wrapper sources that file first. A wrapper also records the NAMES of the variables
// it was started with (never a value) when FAKE_ENV_NAMES names a file.
import { chmodSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tempDir } from './fixture.js'

const SUPPORT = join(import.meta.dirname)
let folder: string | null = null
const own = (): string => (folder ??= tempDir())
const varsFile = (): string => join(own(), 'fake.env')

const q = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`

/** Write every FAKE_* variable of this process into the file the wrappers source. */
function syncVars(): void {
  const lines = Object.entries(process.env)
    .filter(([k, v]) => k.startsWith('FAKE_') && v !== undefined)
    .map(([k, v]) => `export ${k}=${q(v!)}`)
  writeFileSync(varsFile(), `${lines.join('\n')}\n`)
}

function wrapper(name: string, program: string): string {
  const path = join(own(), name)
  syncVars()
  writeFileSync(
    path,
    [
      '#!/bin/bash',
      // the names it was started with, before the settings are read
      '__names=$(compgen -e | tr "\\n" " ")',
      `. ${q(varsFile())}`,
      '[ -n "${FAKE_ENV_NAMES:-}" ] && printf "%s %s\\n" ' + q(name) + ' "$__names" >> "$FAKE_ENV_NAMES"',
      `exec ${q(join(SUPPORT, program))} "$@"`,
      '',
    ].join('\n'),
  )
  chmodSync(path, 0o755)
  return path
}

/** The fake ssh, as a transport's `ssh` program. */
export const fakeSsh = (): string => wrapper('fake-ssh', 'fake-ssh.sh')
/** The fake rtest client, as a target's `rtest`. */
export const fakeRtest = (): string => wrapper('fake-rtest', 'fake-rtest.sh')
/** A login shell that is not POSIX (fish and tcsh rules), as FAKE_SSH_SHELL. */
export const strictShell = (): string => join(import.meta.dirname, 'strict-shell.sh')

/** Run `fn` with these variables set in this process, and the FAKE_* ones handed to the wrappers. */
export async function withFakeEnv<T>(vars: Record<string, string>, fn: () => Promise<T>): Promise<T> {
  const old = Object.fromEntries(Object.keys(vars).map((k) => [k, process.env[k]]))
  Object.assign(process.env, vars)
  syncVars()
  try {
    return await fn()
  } finally {
    for (const [k, v] of Object.entries(old)) {
      if (v === undefined) delete process.env[k]
      else process.env[k] = v
    }
    syncVars()
  }
}
