// The options of remote runs, checked when the config loads, and the environment a target run
// gets.
//
// THE ENVIRONMENT IS AN ALLOWLIST: a fixed base list (BASE_ENV), the names the project lists in
// `env`, and a target's own fixed values. Nothing else of this machine's environment travels. A
// name that LOOKS LIKE A CREDENTIAL is refused even when it is listed: the config fails to load,
// and the message names the name, never a value. The values travel in the script the target runs
// (the transport hands it over as an argument), so a value must never be a secret; the name check
// is what keeps one out.
//
// CI IS THE LAPTOP'S: a config may pick its files from `CI` (and vitest itself acts on it), so the
// target's `CI` is this machine's value, or unset when it is unset here, whatever the target's own
// environment says (rtest's server sets CI=true). vitest reads CI through std-env's `isCI`, which is
// also true when a CI PROVIDER's variable is set (BUILDKITE, JENKINS_URL, GITHUB_ACTIONS, ...): each
// provider variable that is not set here is unset there too (CI_PROVIDER_VARS, std-env's own list,
// pinned by a census), and what vitest derives from isCI (allowOnly, the snapshot update mode) is
// passed from here explicitly (script.ts).
//
// THE USER'S SSH WORDS ARE AN ALLOWLIST (`sshWordProblem`), read the way ssh reads them (getopt: an
// option letter may carry its value in the same word or take the next one, and letters may be
// bundled): `-p`, `-l`, `-i`, `-F` and `-o` with a key from `SSH_KEYS`; nothing else. OpenSSH keeps
// the FIRST value of an option, so dvitest's own options, which come first on every ssh line, win
// over a user's `-o` and over every config file (`-F`, `~/.ssh/config`: read after the whole command
// line). But `-S` (a control path) and `-M` (a master) set their field each time they appear, so
// with them a user's word wins, and a call shares a master that has no keepalive: a run on a target
// that freezes then never ends. A jump host (`-J`, `ProxyJump`) is refused too: its own connection
// gets none of dvitest's options.
//
// NO CONTENT FOLDER IN THE QUEUE FOLDER: the queue folder may be shared on purpose (one budget for a
// machine), so a target's run folder (`dir`) or history folder (`gitDir`) inside the target's queue
// folder is refused (here, the same rule is part of the supported shape: shape.ts).
import { isAbsolute, posix } from 'node:path'
import { isLimit, MAX_IN_FLIGHT } from '../queue/record.js'
import type { RemoteOptions, Target } from './types.js'

/** The most leaseMaxMin may be: a day. */
const LEASE_CAP_MIN = 1440

export const BASE_ENV: readonly string[] = ['TZ', 'LANG', 'LC_ALL', 'NO_COLOR', 'FORCE_COLOR', 'TERM']
/** The variables std-env (4.3) reads to name a CI provider; any one set makes its `isCI` true (a
 *  few make it false: they name a provider that is not CI). A census pins this list to the installed
 *  std-env (remote-round7.test.ts). */
export const CI_PROVIDER_VARS: readonly string[] = [
  'APPVEYOR', 'AWS_APP_ID', 'SYSTEM_TEAMFOUNDATIONCOLLECTIONURI', 'INPUT_AZURE_STATIC_WEB_APPS_API_TOKEN', 'AC_APPCIRCLE', 'bamboo_planKey',
  'BITBUCKET_COMMIT', 'BITRISE_IO', 'BUDDY_WORKSPACE_ID', 'BUILDKITE', 'CIRCLECI', 'CIRRUS_CI', 'CF_PAGES', 'WORKERS_CI', 'K_SERVICE',
  'CLOUD_RUN_JOB', 'CODEBUILD_BUILD_ARN', 'CF_BUILD_ID', 'DRONE', 'DRONE_BUILD_EVENT', 'DSARI', 'GITHUB_ACTIONS', 'GITLAB_CI',
  'CI_MERGE_REQUEST_ID', 'GO_PIPELINE_LABEL', 'LAYERCI', 'JENKINS_URL', 'HUDSON_URL', 'MAGNUM', 'NETLIFY', 'NETLIFY_LOCAL', 'NEVERCODE',
  'RENDER', 'SAILCI', 'SEMAPHORE', 'SCREWDRIVER', 'SHIPPABLE', 'TDDIUM', 'STRIDER', 'TEAMCITY_VERSION', 'TRAVIS', 'NOW_BUILDER', 'VERCEL',
  'VERCEL_ENV', 'APPCENTER_BUILD_ID', 'CODESANDBOX_SSE', 'CODESANDBOX_HOST', 'STACKBLITZ', 'STORMKIT', 'CLEAVR', 'ZEABUR',
  'CODESPHERE_APP_ID', 'RAILWAY_PROJECT_ID', 'RAILWAY_SERVICE_ID', 'DENO_DEPLOY', 'DENO_DEPLOYMENT_ID', 'FIREBASE_APP_HOSTING', 'EO_PAGES_CI',
]

/** The CI provider variables that are not set here: the target script unsets each of them. */
export const providersNotSet = (env: Record<string, string | undefined>): string[] => CI_PROVIDER_VARS.filter((n) => env[n] === undefined)

export const CREDENTIAL_NAME = /TOKEN|KEY|SECRET|PASSW|CREDENTIAL|AUTH|COOKIE|SESSION/i
const NAME = /^[A-Za-z_][A-Za-z0-9_]*$/
const TARGET_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]*$/
const TRANSPORTS = new Set(['rtest', 'ssh'])
/** Every key a target may have; another one is a typo or an option of a newer dvitest. */
export const TARGET_KEYS: readonly string[] = ['name', 'transport', 'host', 'ssh', 'traits', 'env', 'gitDir', 'dir', 'history', 'rtest', 'maxFiles', 'preferFiles', 'slot', 'wrap', 'paused', 'maxInFlight']
const TARGET_KEY = new Set(TARGET_KEYS)

/** The longest target name that takes a limit: a limited target's ticket is
 *  `<runId: 20>.<target>+<12 hex>.json`, and a file name holds at most 255 bytes. */
export const LIMIT_NAME_MAX = 255 - (20 + 1 + 1 + 12 + '.json'.length)

/** Where the options come from: a project's config, or the machine file (remote/machine.ts). A
 *  target's `maxInFlight` counts the runs THIS COMPUTER sends, so only the machine file has it. */
export type OptionsFrom = 'project' | 'machine'

const fail = (what: string): never => {
  throw new Error(`dvitest: ${what}`)
}

/** The target's own: never copied from here, never set by the project (a target's own fixed
 *  `env` may set them; `pathPrepend` adds to its PATH). */
const TARGET_OWN = new Set(['HOME', 'PATH'])

/** A pathPrepend entry's problem, or null: `~/<rel>` or `<rel>`, relative, no `:` and no control
 *  character (it is one PATH entry). */
function prependProblem(e: unknown): string | null {
  if (typeof e !== 'string' || e === '') return 'is not a folder'
  if ([...e].some((c) => c === ':' || c.charCodeAt(0) < 0x20 || c.charCodeAt(0) === 0x7f)) return 'holds a ":" or a control character'
  const rel = e.startsWith('~/') ? e.slice(2) : e
  if (rel === '' || rel.startsWith('~') || isAbsolute(rel)) return 'must be ~/<folder> (under the target\'s HOME) or <folder> (under the top of the sent tree)'
  return null
}

const isWords = (v: unknown): boolean => Array.isArray(v) && v.every((w) => typeof w === 'string')

function checkName(name: unknown, where: string): void {
  if (typeof name !== 'string' || !NAME.test(name)) fail(`${where}: "${String(name)}" is not a variable name`)
  if (CREDENTIAL_NAME.test(name as string)) {
    fail(`${where}: "${name as string}" looks like a credential, and a credential never goes to a target. Remove it from the list.`)
  }
}

/** The `-o` keys a user's ssh words may set: none of them can share a connection, change the
 *  keepalive or the connect bound, or add a hop. */
export const SSH_KEYS: readonly string[] = ['Port', 'User', 'IdentityFile', 'IdentitiesOnly', 'HostKeyAlias', 'StrictHostKeyChecking', 'UserKnownHostsFile', 'LogLevel']
const SSH_KEY = new Set(SSH_KEYS.map((k) => k.toLowerCase()))
/** The option letters a user's ssh words may use; each takes a value. */
const SSH_FLAGS = new Set(['p', 'l', 'i', 'F', 'o'])

/** The first of the user's ssh words (after the program) that is outside the allowlist, with why,
 *  or null. Read as ssh's getopt reads them. */
export function sshWordProblem(words: readonly string[]): string | null {
  for (let i = 0; i < words.length; i++) {
    const w = words[i]!
    if (!w.startsWith('-') || w === '-' || w.startsWith('--')) return `ssh word "${w}" is not an option dvitest allows (ssh would read it as the host, or the end of the options)`
    const flag = w[1]!
    if (!SSH_FLAGS.has(flag)) return `ssh word "${w}" sets -${flag}, which dvitest does not allow (allowed: -p, -l, -i, -F, and -o with ${SSH_KEYS.join(', ')})`
    let value = w.slice(2)
    // the word a refusal names: the value's own word, or this one when the value is bundled in it
    let named = w
    if (value === '') {
      if (i + 1 >= words.length) return `ssh word "${w}" has no value`
      value = words[++i]!
      named = value
    }
    if (flag === 'o') {
      const m = /^([A-Za-z]+)=(.+)$/.exec(value)
      if (m === null || !SSH_KEY.has(m[1]!.toLowerCase())) {
        return `ssh word "${named}" sets an option dvitest does not allow (allowed with -o: ${SSH_KEYS.join(', ')}; written Key=value)`
      }
    }
  }
  return null
}

/** Where the folder `p` of a target is, in one of two spaces: absolute, or under the home folder
 *  (`~/x`, or a relative `x`); normalised. */
function placeOf(p: string): { abs: boolean; path: string } {
  if (isAbsolute(p)) return { abs: true, path: posix.normalize(p) }
  return { abs: false, path: posix.normalize(p.replace(/^~(\/|$)/, '')) }
}

/** Is the folder `p` the folder `dir` or inside it? Only when both are in the same space. */
function inside(p: string, dir: string): boolean {
  const a = placeOf(p)
  const b = placeOf(dir)
  if (a.abs !== b.abs) return false
  const rel = posix.relative(b.path, a.path)
  return rel === '' || (!rel.startsWith('..') && !posix.isAbsolute(rel))
}

const SLOT_KEYS = ['socket', 'cpus', 'memoryMiB']

/** A target's `slot` problem, or null: an object of an absolute socket path (no control character)
 *  and integer cpus and memoryMiB of 1 or more, and no other key. */
function slotProblem(s: unknown): string | null {
  if (s === null || typeof s !== 'object' || Array.isArray(s)) return 'slot must be an object of socket, cpus and memoryMiB'
  const o = s as Record<string, unknown>
  const unknown = Object.keys(o).find((k) => !SLOT_KEYS.includes(k))
  if (unknown !== undefined) return `slot: unknown key "${unknown}" (a slot has: ${SLOT_KEYS.join(', ')})`
  const sock = o.socket
  if (typeof sock !== 'string' || !sock.startsWith('/') || [...sock].some((c) => c.charCodeAt(0) < 0x20 || c.charCodeAt(0) === 0x7f)) return 'slot.socket must be an absolute path'
  for (const k of ['cpus', 'memoryMiB'] as const) {
    const n = o[k]
    if (typeof n !== 'number' || !Number.isInteger(n) || n < 1) return `slot.${k} must be an integer of 1 or more, not ${JSON.stringify(n) ?? String(n)}`
  }
  return null
}

/** Throws a config error for options that cannot work; names, never values. `from`: whose options
 *  they are (the machine file's targets, or a project's config, which may hold the merged list). */
export function checkRemoteOptions(o: RemoteOptions, from: OptionsFrom = 'project'): void {
  if (o.route !== undefined && o.route !== 'manual' && o.route !== 'auto' && o.route !== 'local') {
    fail(`route "${String(o.route)}" is not one of manual, auto, local`)
  }
  for (const n of o.env ?? []) {
    checkName(n, 'env')
    if (TARGET_OWN.has(n)) fail(`env: "${n}" is the target's own, and is never copied from here (pathPrepend adds folders to the target's PATH)`)
  }
  if (o.targetEnv !== undefined) {
    if (o.targetEnv === null || typeof o.targetEnv !== 'object' || Array.isArray(o.targetEnv)) fail('targetEnv must be an object of NAME: "value"')
    for (const [n, v] of Object.entries(o.targetEnv)) {
      checkName(n, 'targetEnv')
      if (TARGET_OWN.has(n)) fail(`targetEnv: "${n}" is the target's own (pathPrepend adds folders to the target's PATH)`)
      if (typeof v !== 'string') fail(`targetEnv: "${n}" must have a string value`)
    }
  }
  if (o.pathPrepend !== undefined) {
    if (!Array.isArray(o.pathPrepend)) fail('pathPrepend must be a list of folders')
    for (const e of o.pathPrepend) {
      const why = prependProblem(e)
      if (why !== null) fail(`pathPrepend: ${JSON.stringify(e) ?? String(e)} ${why}`)
    }
  }
  if (o.machineTargets !== undefined && typeof o.machineTargets !== 'boolean') fail('machineTargets must be true or false')
  for (const k of ['rerouteEveryMs', 'parkMs'] as const) {
    const v: unknown = o.health?.[k]
    if (v !== undefined && (typeof v !== 'number' || !Number.isFinite(v) || v < 100)) fail(`health.${k} must be a number of 100 (ms) or more, not ${JSON.stringify(v) ?? String(v)}`)
  }
  // null is not set, as 0.2.1 read it (env, traits, history and requires.traits)
  if (o.requires?.traits != null && !isWords(o.requires.traits)) fail('requires.traits must be a list of words')
  for (const k of ['traitsFor', 'localOnly', 'neverLocal'] as const) {
    if (o[k] !== undefined && typeof o[k] !== 'function') fail(`${k} must be a function of the run's test files`)
  }
  for (const k of ['leaseMaxMin', 'neverLocalMaxMin'] as const) {
    const v: unknown = o[k]
    if (v !== undefined && (typeof v !== 'number' || !Number.isFinite(v) || v <= 0)) fail(`${k} must be a number of minutes above 0, not ${JSON.stringify(v) ?? String(v)}`)
  }
  // a lease bound of over a day is a typo, and its timer would overflow
  if (typeof o.leaseMaxMin === 'number' && o.leaseMaxMin > LEASE_CAP_MIN) fail(`leaseMaxMin must be a number of minutes above 0, at most ${LEASE_CAP_MIN}, not ${o.leaseMaxMin}`)
  const seen = new Set<string>()
  for (const t of o.targets ?? []) {
    if (typeof t?.name !== 'string' || !TARGET_NAME.test(t.name)) fail(`a target needs a name of letters, digits, dot, dash or underscore`)
    if (seen.has(t.name)) fail(`two targets are named "${t.name}"`)
    seen.add(t.name)
    const unknown = Object.keys(t).find((k) => !TARGET_KEY.has(k))
    if (unknown !== undefined) fail(`target "${t.name}": unknown key "${unknown}" (a target has: ${TARGET_KEYS.join(', ')})`)
    for (const k of ['maxFiles', 'preferFiles'] as const) {
      const n: unknown = t[k]
      if (n !== undefined && (typeof n !== 'number' || !Number.isInteger(n) || n < 1)) fail(`target "${t.name}": ${k} must be an integer of 1 or more, not ${JSON.stringify(n) ?? String(n)}`)
    }
    // THE KEY, not its value: a project target with `maxInFlight: undefined` has it too
    if (Object.hasOwn(t, 'maxInFlight')) {
      if (from !== 'machine') fail(`target "${t.name}": maxInFlight belongs in the machine file (it limits the runs this computer sends), not in a project's config`)
      if (!isLimit(t.maxInFlight)) fail(`target "${t.name}": maxInFlight must be an integer from 1 to ${MAX_IN_FLIGHT}, not ${JSON.stringify(t.maxInFlight) ?? String(t.maxInFlight)}`)
      if (t.preferFiles !== undefined) fail(`target "${t.name}": a target with preferFiles takes no maxInFlight (remove one of them)`)
      // a ticket name is the target's name escaped (ascii names are their own escape)
      if (Buffer.byteLength(encodeURIComponent(t.name)) > LIMIT_NAME_MAX) fail(`target "${t.name}": its name is too long for maxInFlight (at most ${LIMIT_NAME_MAX} characters: its ticket's file name must fit)`)
    }
    if (t.paused !== undefined && typeof t.paused !== 'boolean') fail(`target "${t.name}": paused must be true or false`)
    if (t.slot !== undefined) {
      const why = slotProblem(t.slot)
      if (why !== null) fail(`target "${t.name}": ${why}`)
    }
    // FAILS CLOSED: the install and the tests of a slot run go through the target owner's sandbox line
    if (t.slot !== undefined && (t.wrap === undefined || (Array.isArray(t.wrap) && t.wrap.length === 0))) fail(`target "${t.name}": a slot target needs a wrap line (the sandbox its install and tests run in)`)
    if (t.wrap !== undefined && (!Array.isArray(t.wrap) || t.wrap.length === 0 || t.wrap.some((w) => typeof w !== 'string' || w === ''))) fail(`target "${t.name}": wrap must be a list of words, none empty`)
    // EACH KEY ITS TYPE: a value of another type is read wrong later (a string's includes() matches
    // a part of a trait) or throws out of the route
    if (t.traits != null && !isWords(t.traits)) fail(`target "${t.name}": traits must be a list of words`)
    for (const k of ['dir', 'gitDir'] as const) {
      if (t[k] !== undefined && typeof t[k] !== 'string') fail(`target "${t.name}": ${k} must be a folder`)
    }
    if (t.rtest !== undefined && typeof t.rtest !== 'string') fail(`target "${t.name}": rtest must be a program`)
    if (t.history != null && typeof t.history !== 'boolean') fail(`target "${t.name}": history must be true or false`)
    if (t.env != null && (typeof t.env !== 'object' || Array.isArray(t.env))) fail(`target "${t.name}": env must be an object of NAME: "value"`)
    // the values first: the queue-folder check below reads one as a folder
    for (const [n, v] of Object.entries(t.env ?? {})) {
      checkName(n, `target "${t.name}" env`)
      if (typeof v !== 'string') fail(`target "${t.name}" env: "${n}" must have a string value`)
    }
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
    const words = sshWordProblem((t.ssh ?? ['ssh']).slice(1))
    if (words !== null) fail(`target "${t.name}": ${words}`)
    const queue = t.env?.DVITEST_QUEUE_DIR ?? '.dvitest/queue'
    for (const [field, p] of [['dir', t.dir], ['gitDir', t.gitDir]] as const) {
      if (typeof p === 'string' && inside(p, queue)) fail(`target "${t.name}": ${field} is inside the target's queue folder, which may be shared; a copy of the tree is never put there. Use another folder.`)
    }
  }
}

/** The NAME=VALUE pairs a run on target `t` gets: the base list and `env` names that are set
 *  here, then the project's `targetEnv`, then the target's own fixed values (it wins). A
 *  credential-like name never passes. */
export function targetEnv(o: RemoteOptions, t: Target, env: Record<string, string | undefined>): [string, string][] {
  const out = new Map<string, string>()
  for (const n of [...BASE_ENV, ...(o.env ?? [])]) {
    if (!NAME.test(n) || CREDENTIAL_NAME.test(n) || TARGET_OWN.has(n)) continue
    const v = env[n]
    if (v !== undefined) out.set(n, v)
  }
  // the project's fixed values, then the machine's own: a machine knows itself
  for (const [n, v] of Object.entries(o.targetEnv ?? {})) {
    if (!NAME.test(n) || CREDENTIAL_NAME.test(n) || TARGET_OWN.has(n) || typeof v !== 'string') continue
    out.set(n, v)
  }
  for (const [n, v] of Object.entries(t.env ?? {})) {
    if (!NAME.test(n) || CREDENTIAL_NAME.test(n) || typeof v !== 'string') continue
    out.set(n, v)
  }
  // CI is this machine's, whatever the target's own values say (the script unsets it when absent),
  // and so is every CI provider variable that is not set here
  out.delete('CI')
  if (env.CI !== undefined) out.set('CI', env.CI)
  for (const n of providersNotSet(env)) out.delete(n)
  return [...out]
}
