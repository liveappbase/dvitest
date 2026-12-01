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
// 5. The project's INSTALL command (not ready, 125, when it fails).
// 6. The run itself in the TARGET ROLE (DVITEST_ROLE=target: it never
//    routes again), with vitest's default reporter (on stderr, live) and the blob reporter.
// 7. The result folder (exit code, the target's root, the blob, and the list of modules the run
//    loaded: modules.ts) as a tar on stdout.
// Everything it writes stays under the run's folder.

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
  // CI is this machine's (config.ts): unset when it is not set here, whatever the target set
  if (!p.env.some(([n]) => n === 'CI')) lines.push('unset CI')
  const NAME = /^[A-Za-z_][A-Za-z0-9_]*$/
  const unset = (p.ci?.unset ?? []).filter((n) => NAME.test(n))
  if (unset.length > 0) lines.push(`unset ${unset.join(' ')}`)
  if (p.ci?.updateSnapshot !== undefined) lines.push(`export UPDATE_SNAPSHOT=${q(p.ci.updateSnapshot)}`)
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
  if (p.install !== undefined && p.install.trim() !== '') lines.push(`( ${p.install}\n) || notready 'the install command failed'`)
  lines.push('export DVITEST_ROLE=target DVITEST_RUN="$RUN" DVITEST_MODULES="$O/modules"')
  const only = p.ci?.allowOnly === undefined ? '' : p.ci.allowOnly ? ' --allowOnly' : ' --no-allowOnly'
  lines.push(`${p.command.map((w) => mapWord(w, p.localTop)).join(' ')}${only} --reporter=default --reporter=blob --outputFile.blob="$O/blob/blob.json"`)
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
