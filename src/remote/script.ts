// The bash script a target runs, from the place in its copy of the tree that matches the folder
// vitest was started from here. It is built here, so every transport runs the same steps:
//
// 1. All its own output goes to stderr; stdout is kept for ONE thing, the result tar at the end.
// 2. THE ENV ALLOWLIST is exported first, so a target's own values (a PATH) apply to every step.
//    `CI` is this machine's, and is unset when it is unset here; so is every CI provider variable
//    std-env reads (config.ts). What vitest derives from CI is this machine's too: the snapshot
//    update mode resolved here is exported, and allowOnly is on the command line.
// 3. PREFLIGHT: the Node.js major version and the tools the project requires. A target that does
//    not have them is NOT READY: exit 125 with one line, before the run starts, so the run moves.
// 4. HISTORY: `.git` is rebuilt from the pushed history (a transport never sends `.git`): HEAD is
//    the run's SNAPSHOT (the tree as sent, one commit on top of the remote branch's history), on
//    the same branch name (detached when HEAD is detached here); the default branch is
//    origin/<name> at the real remote sha; the index is from HEAD, so the tree shows as clean. The run's refs are deleted at the end, and refs of
//    runs older than a day at every start.
// 5. THE TREE CHECK (`TREE_CHECK`, with the target's node): the target's copy of the tree must be
//    the tree that was sent, file for file, as the list of what was sent says (`SENT_FILE`: the
//    path, mode and raw blob id of every sent file, written next to them, sendcheck.ts): a sent file
//    missing (a transport that leaves a file out, as rtest did for a `.rtestignore` of the tree) or
//    changed (a mirror that kept an older copy), or any file that was not sent (an ignored file a
//    mirror kept from an earlier run, a generated module), is NOT READY: 125, with one line naming
//    up to three paths, so the run moves. Not walked for files that were not sent: node_modules at
//    any depth (what the install makes; a mirror may keep it; a TRACKED file in it is still compared,
//    and the install, after the check, may change it), and at the top only `.git` (the history,
//    step 4) and `.dvitest-run` (this run's own folder). The raw bytes are compared, never git's stored form, so a filter or
//    an eol rule (a Git LFS file) does not need the same git setup on the target.
// 6. The project's INSTALL command (not ready, 125, when it fails).
// 7. The run itself in the TARGET ROLE (DVITEST_ROLE=target: it never
//    routes again), with vitest's default reporter (on stderr, live) and the blob reporter.
// 8. The result folder (exit code, the target's root, the blob named after the run, and the list
//    of modules the run loaded, with the run's id: modules.ts) as a tar on stdout. Nothing in it is
//    deleted: a report or a list another run left there is not this run's (result.ts).
// Everything it writes stays under the run's folder: the tree's `.dvitest-run`, and the run's TMPDIR
// beside the tree (`TMP_NAME`), a fresh folder that goes with the run folder.

export interface ScriptParts {
  run: string
  /** From the start folder up to the top of the tree: `.`, `..`, `../..`. */
  up: string
  history: null | {
    gitDir: string
    /** The branch HEAD is on here, or null when HEAD is detached. */
    branch: string | null
    head: string
    base: { name: string; sha: string } | null
  }
  requires: { node?: string; tools?: string[] }
  install: string | undefined
  env: [string, string][]
  /** The top of the tree here: an argument that names a path in it names the target's copy. */
  localTop: string
  /** The command, from `node` on: each word may hold `localTop`. */
  command: string[]
  /** Folders put first on the PATH (`~/<rel>`: the target's HOME; `<rel>`: the top of the tree),
   *  after the env exports and before the preflight and the install. */
  pathPrepend?: readonly string[]
  /** Check the target's tree against the list of what was sent (`SENT_FILE`) before the install. */
  treeCheck?: boolean
  /** What vitest derives from CI, as resolved here, so the target's environment cannot change it:
   *  allowOnly (on the command line), the snapshot update mode (UPDATE_SNAPSHOT), and the CI
   *  provider variables that are not set here (unset there). */
  ci?: { allowOnly?: boolean; updateSnapshot?: 'new' | 'none'; unset?: readonly string[] }
}

/** Quote for a POSIX shell. */
export function shellQuote(s: string): string {
  if (s === '') return "''"
  if (/^[A-Za-z0-9@%+=:,./_-]+$/.test(s)) return s
  return `'${s.replace(/'/g, `'\\''`)}'`
}

/** Quote a word, with each `localTop` in it turned into the target's top ("$T"). */
export function mapWord(word: string, localTop: string): string {
  if (!word.includes(localTop)) return shellQuote(word)
  return word
    .split(localTop)
    .map((part) => (part === '' ? '' : shellQuote(part)))
    .join('"$T"')
}

const SHA = /^[0-9a-f]{40,64}$/

/** THE RUN'S OWN TEMP FOLDER on the target, BESIDE its copy of the tree in the run's own folder (a
 *  transport puts the tree at `<run folder>/<the top's name>`, and removes the run folder at the
 *  end): the run's TMPDIR. Not in the tree, so no include glob, tree check or module net sees what a
 *  test writes there as part of the tree; the module net leaves out a module in it (modules.ts).
 *  A PLAIN NAME (dvitest#20): a test sees it in every temp path, so no leading "." (a git ref part
 *  may not start with one) and no "test" (a suite may refuse a path that holds it). */
export const TMP_NAME = 'run-tmp'

/** The list of what was sent, from the top of the tree (written there by sendcheck.ts's
 *  `writeSent`; in the run's own folder, which the check does not compare). */
export const SENT_FILE = '.dvitest-run/sent.json'

/** THE TREE CHECK, node code run on the target as `node -e TREE_CHECK <top>` (CommonJS: no file of
 *  its own on the target). Exit 0: the tree is the tree that was sent; 125 with one line: it is not,
 *  or it could not be checked. */
export const TREE_CHECK = `
const fs = require('fs'), path = require('path'), crypto = require('crypto')
const say = (why) => { process.stderr.write('dvitest: target not ready: ' + why + '\\n'); process.exit(125) }
try {
  const top = process.argv[1]
  const sent = JSON.parse(fs.readFileSync(path.join(top, ${JSON.stringify(SENT_FILE)}), 'utf8'))
  const want = new Map(sent.files.map((f) => [f[0], f[1] + ' ' + f[2]]))
  const bad = []
  const fileId = (file, size) => {
    const h = crypto.createHash(sent.format).update('blob ' + size + '\\0')
    const fd = fs.openSync(file, 'r'), buf = Buffer.alloc(1 << 20)
    let n, read = 0
    try { while ((n = fs.readSync(fd, buf, 0, buf.length, null)) > 0) { h.update(buf.subarray(0, n)); read += n } } finally { fs.closeSync(fd) }
    return read === size ? h.digest('hex') : ''
  }
  for (const [rel, mode] of want) {
    const file = path.join(top, rel)
    let st
    try { st = fs.lstatSync(file) } catch { bad.push(rel + ' (missing)'); continue }
    let got = ''
    if (st.isSymbolicLink()) { const t = fs.readlinkSync(file, { encoding: 'buffer' }); got = '120000 ' + crypto.createHash(sent.format).update('blob ' + t.length + '\\0').update(t).digest('hex') }
    else if (st.isFile()) got = ((st.mode & 0o111) !== 0 ? '100755' : '100644') + ' ' + fileId(file, st.size)
    if (got !== mode) bad.push(rel + ' (changed)')
  }
  const walk = (rel) => {
    for (const d of fs.readdirSync(path.join(top, rel), { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))) {
      if (rel === '' && (d.name === '.git' || d.name === '.dvitest-run')) continue
      if (d.name === 'node_modules') continue
      const r = rel === '' ? d.name : rel + '/' + d.name
      if (d.isDirectory()) walk(r)
      else if (!want.has(r)) bad.push(r + ' (not sent)')
    }
  }
  walk('')
  if (bad.length > 0) say('its copy of the tree is not the tree that was sent: ' + bad.slice(0, 3).join(', ') + (bad.length > 3 ? ' and ' + (bad.length - 3) + ' more' : '') + '. A file it kept from an earlier run, or one its transport left out')
} catch (e) {
  say('the tree could not be checked (' + String(e && e.message || e).split('\\n')[0] + ')')
}
`

export function targetScript(p: ScriptParts): string {
  const q = shellQuote
  const lines: string[] = [
    'set -u',
    // stdout is the result channel: everything else goes to stderr
    'exec 3>&1 1>&2',
    `RUN=${q(p.run)}`,
    `notready() { printf 'dvitest: target not ready: %s\\n' "$*" >&2; exit 125; }`,
    `T=$(cd ${q(p.up)} && pwd -P) || notready 'the tree is not there'`,
    'O="$T/.dvitest-run"',
    '( umask 077 && mkdir -p "$O/blob" ) || notready "cannot write in the run folder"',
  ]
  // the environment first: a target's own values (a PATH, a queue folder) apply to every step
  for (const [n, v] of p.env) lines.push(`export ${n}=${q(v)}`)
  // THE PROJECT'S PATH FOLDERS, after the env (a target's own PATH) and before the preflight and
  // the install: ONE line, $HOME and $T expanded by the shell, each folder single-quoted (no `~` is
  // ever written)
  const prepend = p.pathPrepend ?? []
  if (prepend.length > 0) {
    const sq = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`
    if (prepend.some((e) => e.startsWith('~/'))) lines.push(`[ -n "\${HOME:-}" ] || notready 'HOME is not set on the target'`)
    const parts = prepend.map((e) => (e.startsWith('~/') ? `"$HOME"/${sq(e.slice(2))}` : `"$T"/${sq(e)}`))
    lines.push(`export PATH=${parts.join(':')}:"$PATH"`)
  }
  // CI is this machine's (config.ts): unset when it is not set here, whatever the target set
  if (!p.env.some(([n]) => n === 'CI')) lines.push('unset CI')
  const NAME = /^[A-Za-z_][A-Za-z0-9_]*$/
  const unset = (p.ci?.unset ?? []).filter((n) => NAME.test(n))
  if (unset.length > 0) lines.push(`unset ${unset.join(' ')}`)
  if (p.ci?.updateSnapshot !== undefined) lines.push(`export UPDATE_SNAPSHOT=${q(p.ci.updateSnapshot)}`)
  // THE RUN'S TEMP FOLDER, fresh, beside the tree (TMP_NAME); after the allowlist, so it is this one
  lines.push(
    `P=$(cd "$T/.." && pwd -P) || notready 'the run folder is not there'`,
    `[ "\${T##*/}" != ${q(TMP_NAME)} ] || notready "the project's folder is named ${TMP_NAME}, the name of the run's temp folder"`,
    `( umask 077 && mkdir "$P/${TMP_NAME}" ) || notready "cannot make the run's temp folder"`,
    `export TMPDIR="$P/${TMP_NAME}"`,
  )
  if (p.requires.node !== undefined) {
    const want = q(String(p.requires.node))
    lines.push(
      `v=$(node -p 'process.versions.node.split(".")[0]' 2>/dev/null)`,
      `[ "$v" = ${want} ] || notready "Node.js "${want}" is required, the target has \${v:-none}"`,
    )
  }
  for (const t of p.requires.tools ?? []) lines.push(`command -v ${q(t)} >/dev/null 2>&1 || notready ${q(`${t} is not on the PATH`)}`)
  const h = p.history
  if (h !== null) {
    // a branch name is any name git allows (`fix/#12`, `a+b`): it is quoted like every word, never
    // checked against a narrower set. A sha is checked: it goes in unquoted.
    if (!SHA.test(h.head) || (h.base !== null && !SHA.test(h.base.sha))) throw new Error('dvitest: a sha that cannot be passed on')
    lines.push(
      `G=${q(h.gitDir)}`,
      'case $G in /*) ;; *) G="$HOME/$G" ;; esac',
      '[ -d "$G/objects" ] || notready "the history is not on the target"',
      // the run's refs go at the end; refs of runs older than a day at every start
      `trap 'git --git-dir="$G" update-ref -d "refs/dvitest/$RUN/head" >/dev/null 2>&1; git --git-dir="$G" update-ref -d "refs/dvitest/$RUN/base" >/dev/null 2>&1' EXIT`,
      `old=$(( $(date +%s) - 86400 ))`,
      `git --git-dir="$G" for-each-ref --format='%(refname)' refs/dvitest/ 2>/dev/null | while read -r ref; do s=\${ref#refs/dvitest/}; s=\${s%%-*}; case $s in *[!0-9]*|'') continue ;; esac; [ "$((s / 1000))" -lt "$old" ] && git --git-dir="$G" update-ref -d "$ref" >/dev/null 2>&1; done`,
      [
        // `.git` is private, whatever the umask
        // in the history's object format (a sha256 snapshot needs a sha256 repository)
        `(umask 077 && cd "$T" && git -c init.defaultBranch=dvitest init -q${h.head.length === 64 ? ' --object-format=sha256' : ''}`,
        `printf '%s\\n' "$G/objects" > .git/objects/info/alternates`,
        // on a branch: HEAD names it, and the branch is the snapshot. DETACHED (CI checks out a sha):
        // `git init` made HEAD point at a branch, so HEAD is written itself, not dereferenced
        ...(h.branch === null ? [`git update-ref --no-deref HEAD ${h.head}`] : [`git symbolic-ref HEAD ${q(`refs/heads/${h.branch}`)}`, `git update-ref HEAD ${h.head}`]),
        ...(h.base === null ? [] : [`git update-ref ${q(`refs/remotes/origin/${h.base.name}`)} ${h.base.sha}`]),
        'git reset -q) || notready "the history could not be set up"',
      ].join(' && '),
    )
  }
  if (p.treeCheck === true) {
    // the check prints its own line and ends with 125; any other failure (no node) is not ready too
    lines.push(`node -e ${q(TREE_CHECK)} "$T"; c=$?`, `[ "$c" = 0 ] || { [ "$c" = 125 ] || notready "the tree could not be checked (exit $c)"; exit 125; }`)
  }
  if (p.install !== undefined && p.install.trim() !== '') lines.push(`( ${p.install}\n) || notready 'the install command failed'`)
  lines.push('export DVITEST_ROLE=target DVITEST_RUN="$RUN" DVITEST_MODULES="$O/modules"')
  const only = p.ci?.allowOnly === undefined ? '' : p.ci.allowOnly ? ' --allowOnly' : ' --no-allowOnly'
  lines.push(`${p.command.map((w) => mapWord(w, p.localTop)).join(' ')}${only} --reporter=default --reporter=blob --outputFile.blob="$O/blob/$RUN.json"`)
  lines.push(
    'rc=$?',
    `printf '%s\\n' "$rc" > "$O/rc"`,
    `printf '%s\\n' "$T" > "$O/top"`,
    // the module list (modules.ts) when the run wrote one: a result without it is not whole
    'm=; [ -f "$O/modules" ] && m=modules',
    'tar -C "$O" -cf - rc top blob $m >&3',
    'exit "$rc"',
  )
  return `${lines.join('\n')}\n`
}

/** Options whose output stays here: the target runs the blob reporter only. */
const LOCAL_ONLY_OPTS = /^--(reporter|reporters|outputFile)(\.|=|$)/
/** allowOnly as given here: the script passes the value resolved here (one word, no value word). */
const ALLOW_ONLY = /^--(no-)?allow-?[Oo]nly(=.*)?$/

/**
 * The words after `node` for the target: the vitest (or dvitest) entry and the arguments this
 * process got, minus the reporter and outputFile options (the user's reporters run here, on the
 * merge) and allowOnly (the script passes the value resolved here). A bare `vitest` with no TTY ran in run mode, and gets `run` there.
 */
export function targetCommand(argv: readonly string[]): string[] {
  const [entry, ...rest] = argv.slice(1)
  const out: string[] = [entry ?? 'vitest']
  let i = 0
  if (rest[0] !== 'run') out.push('run')
  while (i < rest.length) {
    const a = rest[i]!
    if (ALLOW_ONLY.test(a)) {
      i++
      continue
    }
    if (LOCAL_ONLY_OPTS.test(a)) {
      // `--reporter x`: its value goes too
      if (!a.includes('=') && i + 1 < rest.length && !rest[i + 1]!.startsWith('-')) i++
      i++
      continue
    }
    out.push(a)
    i++
  }
  return out
}
