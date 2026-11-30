// The options of remote runs, checked when the config loads, and the environment a target run
// gets.
//
// THE ENVIRONMENT IS AN ALLOWLIST: a fixed base list (BASE_ENV), the names the project lists in
// `env`, and a target's own fixed values. Nothing else of this machine's environment travels. A
// name that LOOKS LIKE A CREDENTIAL is refused even when it is listed: the config fails to load,
// and the message names the name, never a value. The values travel in the script the target runs
// (the transport hands it over as an argument), so a value must never be a secret; the name check
// is what keeps one out.
import type { RemoteOptions, Target } from './types.js'

export const BASE_ENV: readonly string[] = ['TZ', 'LANG', 'LC_ALL', 'NO_COLOR', 'FORCE_COLOR', 'TERM']
export const CREDENTIAL_NAME = /TOKEN|KEY|SECRET|PASSW|CREDENTIAL|AUTH|COOKIE|SESSION/i
const NAME = /^[A-Za-z_][A-Za-z0-9_]*$/
const TARGET_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]*$/
const TRANSPORTS = new Set(['rtest', 'ssh'])

const fail = (what: string): never => {
  throw new Error(`dvitest: ${what}`)
}

function checkName(name: unknown, where: string): void {
  if (typeof name !== 'string' || !NAME.test(name)) fail(`${where}: "${String(name)}" is not a variable name`)
  if (CREDENTIAL_NAME.test(name as string)) {
    fail(`${where}: "${name as string}" looks like a credential, and a credential never goes to a target. Remove it from the list.`)
  }
}

/** Throws a config error for options that cannot work; names, never values. */
export function checkRemoteOptions(o: RemoteOptions): void {
  if (o.route !== undefined && o.route !== 'manual' && o.route !== 'auto' && o.route !== 'local') {
    fail(`route "${String(o.route)}" is not one of manual, auto, local`)
  }
  for (const n of o.env ?? []) checkName(n, 'env')
  const seen = new Set<string>()
  for (const t of o.targets ?? []) {
    if (typeof t?.name !== 'string' || !TARGET_NAME.test(t.name)) fail(`a target needs a name of letters, digits, dot, dash or underscore`)
    if (seen.has(t.name)) fail(`two targets are named "${t.name}"`)
    seen.add(t.name)
    const tr = t.transport
    if (typeof tr === 'string') {
      if (!TRANSPORTS.has(tr)) fail(`target "${t.name}": transport "${tr}" is not rtest or ssh`)
      if (typeof t.host !== 'string' || t.host === '' || t.host.startsWith('-')) fail(`target "${t.name}": the ${tr} transport needs a host`)
    } else if (tr === null || typeof tr !== 'object' || typeof tr.run !== 'function' || typeof tr.probe !== 'function') {
      fail(`target "${t.name}": transport must be rtest, ssh or an object with probe() and run()`)
    }
    // rtest gets the words as one line (RTEST_SSH) and splits it on what Go counts as a space:
    // JavaScript's \s, and U+0085
    if (t.ssh !== undefined && (!Array.isArray(t.ssh) || t.ssh.length === 0 || t.ssh.some((w) => typeof w !== 'string' || w === '' || /[\s\u0085]/.test(w)))) {
      fail(`target "${t.name}": ssh must be a list of words, none with a space (rtest gets them as one line, split on spaces)`)
    }
    for (const n of Object.keys(t.env ?? {})) checkName(n, `target "${t.name}" env`)
  }
}

/** The NAME=VALUE pairs a run on target `t` gets: the base list and `env` names that are set
 *  here, then the target's fixed values. A credential-like name never passes. */
export function targetEnv(o: RemoteOptions, t: Target, env: Record<string, string | undefined>): [string, string][] {
  const out = new Map<string, string>()
  for (const n of [...BASE_ENV, ...(o.env ?? [])]) {
    if (!NAME.test(n) || CREDENTIAL_NAME.test(n)) continue
    const v = env[n]
    if (v !== undefined) out.set(n, v)
  }
  for (const [n, v] of Object.entries(t.env ?? {})) {
    if (!NAME.test(n) || CREDENTIAL_NAME.test(n) || typeof v !== 'string') continue
    out.set(n, v)
  }
  return [...out]
}
