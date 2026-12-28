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
// With a SLOT (a target that shares its slot pool with CI), steps 6 and 7 run in a slot-sized
// scope that claims the slot first (`slotRun` below).
// Everything it writes stays under the run's folder: the tree's `.dvitest-run`, and the run's TMPDIR
// beside the tree (`TMP_NAME`), a fresh folder that goes with the run folder.

import { BROKER_SAYS, REASON } from './health.js'
import { MAX_ENTRY_BYTES } from './result.js'
import { SLOT_CLAIM, SLOT_OOM, SLOT_OVER_TIME, SLOT_STATE_CLIENT, SLOT_UNSTOPPED, slotWorkers } from './slot.js'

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
  /** A target that shares its slot pool with CI (Target.slot, slot.ts): after the tree check, the
   *  install and the tests run in a slot-sized scope that claims the slot; `leaseMaxMs` is the lease
   *  bound (`leaseMaxMin`, the minutes it names, defaults to it rounded). */
  slot?: { socket: string; cpus: number; memoryMiB: number; leaseMaxMs: number; leaseMaxMin?: number }
  /** The target's sandbox line (Target.wrap): in front of the install and the tests, never of the
   *  slot helpers. */
  wrap?: readonly string[]
  /** The fixed PATH every program the script runs outside the wrap is found in (but node: the
   *  target's PATH): SYSTEM_PATH; the tests set their fakes'. */
  systemPath?: string
  /** Where a process of the run's scope reads its cgroup, and the cgroup tree (default
   *  `/proc/self/cgroup`, `/sys/fs/cgroup`; the tests set their fake's). */
  selfCgroup?: string
  cgroupFs?: string
  /** The wall check's bound in seconds (default WALL_BOUND_S; the tests set a short one). */
  wallBoundS?: number
  /** The target's mount table, read OUTSIDE the wrap (default `/proc/self/mountinfo`; the tests set
   *  their own). */
  mountInfo?: string
}

/** Where a slot run finds systemd-run and systemctl: the system's folders, never the PATH a run
 *  could have written to. */
export const SYSTEM_PATH = '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin'

/** THE WALL CHECK, `<sh> -c WALL_CHECK dvitest-wall <nonce> /proc <kind>:<what>:<path>...`, run
 *  THROUGH the wrap line before anything of the project (and before the claim). From inside the
 *  wrap, each `e:` path must not be there, each `d:` folder must have nothing in it (a folder it
 *  cannot list fails), each `w:` path and what is in it must not be writable, each `o:` path's
 *  folder must show nothing but that path (one it cannot list fails): directly, or
 *  through `/proc/<pid>/root` of any process the wrap can see (a wrap with no pid namespace of its
 *  own sees the processes outside; a proc it cannot list, or one that lists no process, fails),
 *  and for each `m:` path (as the mount table spells it) every mount of it, at it, under it or of the
 *  same folder elsewhere, must be read-only in `<proc>/self/mountinfo` (one it cannot read fails), and
 *  for each `v:` view (`<device>@<root>`, from the mount table OUTSIDE: the cache's mount and every
 *  mount under it) no writable mount of that device may show that root, or one over or under it. Every
 *  path is the script's, from OUTSIDE (the run's cgroup folder too: a cgroup namespace inside would
 *  show `/`). It prints what it reached, or `ok <nonce>`: the script takes only that exact line as
 *  the proof that the check ran. It proves these paths are out of reach at that moment; it CANNOT
 *  prove the wrap is a sandbox, nor that it stays one: the host's line is the wall (bwrap with
 *  `--unshare-pid --proc /proc --die-with-parent --new-session`). */
export const WALL_CHECK = [
  'n=$1 pr=$2; shift 2',
  'roots=',
  'if [ -e "$pr" ]; then',
  '  roots=$(cd "$pr" 2>/dev/null && { for d in [0-9]*; do [ -d "$d" ] && printf \'%s \' "$pr/$d/root"; done; true; }) || { echo "the process list ($pr cannot be listed)"; exit 1; }',
  '  [ -n "$roots" ] || { echo "the process list ($pr lists no process)"; exit 1; }',
  'fi',
  'ro() { case ",$1," in *,ro,*) return 0 ;; esac; case ",$2," in *,ro,*) return 0 ;; esac; return 1; }',
  'say() { case $1 in broker) echo "the slot broker ($2)" ;; runtime) echo "the user runtime folder ($2)" ;; state) echo "the state folder of the run ($2)" ;; cgroup) echo "the cgroup folder of the run ($2)" ;; cache) echo "the git cache of the target ($2)" ;; node) echo "the folder of node ($2)" ;; launch) echo "the launch folder of the run ($2)" ;; runs) echo "the folder of the runs ($2)" ;; *) echo "$2" ;; esac; exit 1; }',
  'for r in "" $roots; do',
  '  for a in "$@"; do',
  '    k=${a%%:*}; b=${a#*:}; w=${b%%:*}; p=${b#*:}',
  '    case $k in',
  '      e) { [ -e "$r$p" ] || [ -L "$r$p" ]; } && say "$w" "$r$p" ;;',
  '      d) if [ -e "$r$p" ]; then { [ -r "$r$p" ] && [ -x "$r$p" ]; } || say "$w" "$r$p cannot be listed"; for e in "$r$p"/* "$r$p"/.[!.]* "$r$p"/..?*; do { [ -e "$e" ] || [ -L "$e" ]; } && say "$w" "$e"; done; fi ;;',
  '      w) [ -w "$r$p" ] && say "$w" "$r$p"; for e in "$r$p"/* "$r$p"/.[!.]*; do [ ! -L "$e" ] && [ -w "$e" ] && say "$w" "$e"; done ;;',
  // o: the folder that holds the path shows ONLY that path's name (or is not there at all)
  '      o) u=${p%/*}; k=${p##*/}; if [ -e "$r$u" ]; then { [ -r "$r$u" ] && [ -x "$r$u" ]; } || say "$w" "$r$u cannot be listed"; for e in "$r$u"/* "$r$u"/.[!.]* "$r$u"/..?*; do { [ -e "$e" ] || [ -L "$e" ]; } && [ "${e##*/}" != "$k" ] && say "$w" "$e"; done; fi ;;',
  // m: the mount that holds the path, every mount at or under it, and every other view of the same
  // folder (the same device, a root at, over or under it) must be read-only (`ro` in the mount's or
  // the file system's options); `p` is spelled as the mount table spells it
  '      m) [ -z "$r" ] || continue; mi=$pr/self/mountinfo; [ -r "$mi" ] || say "$w" "the mount table $mi cannot be read"',
  '         hm=; hd=; hr=; ho=; hs=; hl=-1',
  '         while read -r x y d rt mp op rest; do case $p in "$mp"|"$mp"/*) ;; *) [ "$mp" = / ] || continue ;; esac; [ "${#mp}" -ge "$hl" ] || continue; hl=${#mp}; hm=$mp; hd=$d; hr=$rt; ho=$op; hs=${rest##* }; done < "$mi"',
  '         [ -n "$hd" ] || say "$w" "$p: no mount holds it"',
  '         ro "$ho" "$hs" || say "$w" "$p: a writable mount at $hm"',
  '         if [ "$hm" = / ]; then rel=$p; else rel=${p#"$hm"}; fi; if [ "$hr" = / ]; then fp=$rel; else fp=$hr$rel; fi',
  '         while read -r x y d rt mp op rest; do ro "$op" "${rest##* }" && continue; case $mp in "$p"|"$p"/*) say "$w" "$p: a writable mount at $mp" ;; esac; [ "$d" = "$hd" ] || continue; { [ "$rt" = / ] || [ "$rt" = "$fp" ]; } && say "$w" "$p: a writable mount at $mp"; case $fp in "$rt"/*) say "$w" "$p: a writable mount at $mp" ;; esac; case $rt in "$fp"/*) say "$w" "$p: a writable mount at $mp" ;; esac; done < "$mi" ;;',
  // v: a VIEW of the cache the script found OUTSIDE (`<device>@<root>`: the mount that holds it, and
  // each mount under it): no writable mount of that device may show that root, one over it or one
  // under it, anywhere in the wrap
  '      v) [ -z "$r" ] || continue; mi=$pr/self/mountinfo; [ -r "$mi" ] || say "$w" "the mount table $mi cannot be read"; vd=${p%%@*}; vr=${p#*@}',
  '         while read -r x y d rt mp op rest; do ro "$op" "${rest##* }" && continue; [ "$d" = "$vd" ] || continue; { [ "$rt" = / ] || [ "$vr" = / ] || [ "$rt" = "$vr" ]; } && say "$w" "a writable view at $mp"; case $vr in "$rt"/*) say "$w" "a writable view at $mp" ;; esac; case $rt in "$vr"/*) say "$w" "a writable view at $mp" ;; esac; done < "$mi" ;;',
  '    esac',
  '  done',
  'done',
  'echo "ok $n"',
].join('\n')

/** THE STATE PROBE: the bash a transport runs on a slot target, before a run is sent, to ask the
 *  broker its state (slot.ts SLOT_STATE_CLIENT). It runs node AS THE RUN SCRIPT DOES: in `/`, with no
 *  loader variable, its helpers from the system's folders, node found on the target's PATH (`path`,
 *  else the session's) and RUN by the path it was found at; not at all (exit 1, why on stderr) when
 *  the PATH has an empty or relative entry, or a folder in one of `roots` (the folder of the runs,
 *  the git cache: a path under HOME when it is relative) as spelled or as its real path, or when
 *  node's real path is in one. */
export function stateProbe(o: { path?: string; roots: readonly string[]; socket: string; ms: number; systemPath?: string }): string {
  const q = shellQuote
  if (o.roots.length === 0) throw new Error('dvitest: a state probe with no folder to keep node out of')
  return [
    'set -u',
    'cd / || exit 1',
    'unset NODE_OPTIONS NODE_PATH BASH_ENV ENV CDPATH GLOBIGNORE ${!LD_@} ${!DYLD_@}',
    `fail() { printf 'dvitest: %s\\n' "$*" >&2; exit 1; }`,
    `SP=${o.path === undefined ? '${DVT_SESSION_PATH-$PATH}' : q(o.path)}`,
    `PATH=${q(o.systemPath ?? SYSTEM_PATH)}; export PATH`,
    `rl=$(command -v readlink) && case $rl in /*) ;; *) false ;; esac || fail "readlink is not in the system's folders"`,
    // each folder as spelled and as its real path
    `roots=(); for x in ${o.roots.map(q).join(' ')}; do case $x in /*) ;; *) x="$HOME/$x" ;; esac; roots+=("$x"); y=$("$rl" -f "$x" 2>/dev/null) && [ -n "$y" ] && roots+=("$y"); done`,
    'under() { local r; for r in "${roots[@]}"; do case $1/ in "$r"/*) return 0 ;; esac; done; return 1; }',
    `case ":$SP:" in *::*) fail 'the PATH has an empty entry' ;; esac`,
    `set -f; IFS=:; for d in $SP; do case $d in /*) ;; *) fail "the PATH has a folder that is not absolute ($d)" ;; esac; under "$d" && fail "the PATH has a folder in the folder of the runs or the git cache ($d)"; y=$("$rl" -f "$d" 2>/dev/null) && [ -n "$y" ] && under "$y" && fail "the PATH has a folder in the folder of the runs or the git cache ($d is $y)"; done; unset IFS; set +f`,
    `x=$(PATH=$SP; command -v node 2>/dev/null) && case $x in /*) ;; *) false ;; esac || fail 'node is not on the PATH'`,
    `r=$("$rl" -f "$x") || fail "node's real path cannot be read"`,
    `under "$r" && fail "node is in the folder of the runs or the git cache ($r)"`,
    `exec "$x" -e ${q(SLOT_STATE_CLIENT)} ${q(o.socket)} ${Math.max(1, Math.round(o.ms))} </dev/null`,
  ].join('\n')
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

/** ONE KEPT REF, the base of the last run (`refs/dvitest-base/<default branch>`): the run's own refs
 *  go at its end, and a repository with no ref has nothing a push can build on, so the next push would
 *  send the whole history again. Set here, not by the push: two pushes at once would want the same
 *  ref's lock, and one would fail. A set that fails is no fault of the run. */
const keepBase = (h: NonNullable<ScriptParts['history']>, git: string): string[] =>
  h.base === null ? [] : [`${git} update-ref ${shellQuote(`refs/dvitest-base/${h.base.name}`)} ${h.base.sha} >/dev/null 2>&1`]

/** The run's history refs go at the end (the EXIT trap), with `git` the program named so. */
const refsGone = (git: string) => `${git} --git-dir="$G" update-ref -d "refs/dvitest/$RUN/head" >/dev/null 2>&1; ${git} --git-dir="$G" update-ref -d "refs/dvitest/$RUN/base" >/dev/null 2>&1`

/** THE RUN'S OWN TEMP FOLDER on the target, BESIDE its copy of the tree in the run's own folder (a
 *  transport puts the tree at `<run folder>/<the top's name>`, and removes the run folder at the
 *  end): the run's TMPDIR. Not in the tree, so no include glob, tree check or module net sees what a
 *  test writes there as part of the tree; the module net leaves out a module in it (modules.ts).
 *  A PLAIN NAME (dvitest#20): a test sees it in every temp path, so no leading "." (a git ref part
 *  may not start with one) and no "test" (a suite may refuse a path that holds it). SHORT: a test may
 *  open a Unix socket under TMPDIR, and its whole path must fit in 103 characters. */
export const TMP_NAME = 'tmp'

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

/** The history lines (step 4), with `git` and `date` the programs named so; the refs' EXIT trap
 *  when `trap`. */
function historyLines(h: NonNullable<ScriptParts['history']>, git: string, date: string, trap: boolean): string[] {
  const q = shellQuote
  // a branch name is any name git allows (`fix/#12`, `a+b`): it is quoted like every word, never
  // checked against a narrower set. A sha is checked: it goes in unquoted.
  if (!SHA.test(h.head) || (h.base !== null && !SHA.test(h.base.sha))) throw new Error('dvitest: a sha that cannot be passed on')
  return [
    `G=${q(h.gitDir)}`,
    'case $G in /*) ;; *) G="$HOME/$G" ;; esac',
    '[ -d "$G/objects" ] || notready "the history is not on the target"',
    // the run's refs go at the end; refs of runs older than a day at every start
    ...(trap ? [`trap '${refsGone(git)}' EXIT`] : []),
    ...keepBase(h, `${git} --git-dir="$G"`),
    `old=$(( $(${date} +%s) - 86400 ))`,
    `${git} --git-dir="$G" for-each-ref --format='%(refname)' refs/dvitest/ 2>/dev/null | while read -r ref; do s=\${ref#refs/dvitest/}; s=\${s%%-*}; case $s in *[!0-9]*|'') continue ;; esac; [ "$((s / 1000))" -lt "$old" ] && ${git} --git-dir="$G" update-ref -d "$ref" >/dev/null 2>&1; done`,
    [
      // `.git` is private, whatever the umask
      // in the history's object format (a sha256 snapshot needs a sha256 repository)
      `(umask 077 && cd "$T" && ${git} -c init.defaultBranch=dvitest init -q${h.head.length === 64 ? ' --object-format=sha256' : ''}`,
      `printf '%s\\n' "$G/objects" > .git/objects/info/alternates`,
      // on a branch: HEAD names it, and the branch is the snapshot. DETACHED (CI checks out a sha):
      // `git init` made HEAD point at a branch, so HEAD is written itself, not dereferenced
      ...(h.branch === null ? [`${git} update-ref --no-deref HEAD ${h.head}`] : [`${git} symbolic-ref HEAD ${q(`refs/heads/${h.branch}`)}`, `${git} update-ref HEAD ${h.head}`]),
      ...(h.base === null ? [] : [`${git} update-ref ${q(`refs/remotes/origin/${h.base.name}`)} ${h.base.sha}`]),
      `${git} reset -q) || notready "the history could not be set up"`,
    ].join(' && '),
  ]
}

const TREE_CHECKED = `[ "$c" = 0 ] || { [ "$c" = 125 ] || notready "the tree could not be checked (exit $c)"; exit 125; }`

export function targetScript(p: ScriptParts): string {
  if (p.wrap !== undefined) return wrapScript(p, p.wrap)
  // FAILS CLOSED: no wrap line, no slot run (the config refuses it too)
  if (p.slot !== undefined) return `set -u\nprintf 'dvitest: target not ready: %s\\n' 'a slot target needs a wrap line' >&2\nexit 125\n`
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
    if (prepend.some((e) => e.startsWith('~/'))) lines.push(`[ -n "\${HOME:-}" ] || notready 'HOME is not set on the target'`)
    lines.push(`export PATH=${prependParts(prepend)}:"$PATH"`)
  }
  // CI is this machine's (config.ts): unset when it is not set here, whatever the target set
  lines.push(...ciUnset(p))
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
  if (p.history !== null) lines.push(...historyLines(p.history, 'git', 'date', true))
  if (p.treeCheck === true) {
    // the check prints its own line and ends with 125; any other failure (no node) is not ready too
    lines.push(`node -e ${q(TREE_CHECK)} "$T"; c=$?`, TREE_CHECKED)
  }
  // THE RUN: the install, then the tests in the target role
  if (p.install !== undefined && p.install.trim() !== '') lines.push(`( ${p.install}\n) || notready 'the install command failed'`)
  lines.push('export DVITEST_ROLE=target DVITEST_RUN="$RUN" DVITEST_MODULES="$O/modules"')
  lines.push(`${p.command.map((w) => mapWord(w, p.localTop)).join(' ')}${allowOnly(p)} --reporter=default --reporter=blob --outputFile.blob="$O/blob/$RUN.json"`)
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

/** The pathPrepend folders as one PATH part: `~/x` under "$HOME", `x` under "$T", single-quoted. */
function prependParts(prepend: readonly string[]): string {
  const sq = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`
  return prepend.map((e) => (e.startsWith('~/') ? `"$HOME"/${sq(e.slice(2))}` : `"$T"/${sq(e)}`)).join(':')
}

const NAME = /^[A-Za-z_][A-Za-z0-9_]*$/

/** `unset CI` when this machine has none (and the run's env sets none), and the CI provider
 *  variables not set here. */
function ciUnset(p: ScriptParts): string[] {
  const out: string[] = []
  if (!p.env.some(([n]) => n === 'CI')) out.push('unset CI')
  const unset = (p.ci?.unset ?? []).filter((n) => NAME.test(n))
  if (unset.length > 0) out.push(`unset ${unset.join(' ')}`)
  return out
}

const allowOnly = (p: ScriptParts) => (p.ci?.allowOnly === undefined ? '' : p.ci.allowOnly ? ' --allowOnly' : ' --no-allowOnly')

const SLOT_MARKS = [SLOT_OVER_TIME, SLOT_OOM]

/** The slot id's first part, from the run id: THE BROKER TAKES `[a-z0-9-]{1,64}`, the same string in
 *  the scope's unit and the claim, so it is lower-cased, every other character is a dash, and it is
 *  cut to 56 (a dash and the script's pid, at most 7 digits, follow). */
export const slotBase = (run: string): string => run.toLowerCase().replace(/[^a-z0-9-]/g, '-').slice(0, 56) || 'run'

/** A wrap word, quoted, with each `{run}` the run folder ("$P"). */
const wrapWord = (w: string): string => w.split('{run}').map((x) => shellQuote(x)).join('"$P"')

/** The steps in the wrap before the project's own: the run's folders, and its fresh `.git` (the
 *  run's history, objects from the git cache), each git call with hooks and fsmonitor off. Exit 2:
 *  the run folder cannot be written; 3: the tree has a .git already; 4: the temp folder (TMPDIR); 5: git;
 *  6: the wrap line does not show the git cache. */
function prepStep(h: ScriptParts['history']): string {
  const q = shellQuote
  const git = 'git -c core.hooksPath=/dev/null -c core.fsmonitor=false'
  const lines = ['umask 077', 'cd "$T" || exit 2', '[ -L "$O" ] && exit 2', 'mkdir -p "$O/blob" || exit 2', '[ -L "$O/blob" ] && exit 2', 'mkdir "$TMPDIR" || exit 4']
  if (h !== null) {
    if (!SHA.test(h.head) || (h.base !== null && !SHA.test(h.base.sha))) throw new Error('dvitest: a sha that cannot be passed on')
    lines.push(
      '{ [ -e .git ] || [ -L .git ]; } && exit 3',
      '[ -d "$G/objects" ] || exit 6',
      `${git} -c init.defaultBranch=dvitest init -q${h.head.length === 64 ? ' --object-format=sha256' : ''} || exit 5`,
      `printf '%s\\n' "$G/objects" > .git/objects/info/alternates || exit 5`,
      // on a branch: HEAD names it, and the branch is the snapshot. DETACHED (CI checks out a sha):
      // HEAD is written itself, not dereferenced
      ...(h.branch === null ? [`${git} update-ref --no-deref HEAD ${h.head} || exit 5`] : [`${git} symbolic-ref HEAD ${q(`refs/heads/${h.branch}`)} || exit 5`, `${git} update-ref HEAD ${h.head} || exit 5`]),
      ...(h.base === null ? [] : [`${git} update-ref ${q(`refs/remotes/origin/${h.base.name}`)} ${h.base.sha} || exit 5`]),
      `${git} reset -q || exit 5`,
    )
  }
  lines.push('exit 0')
  // one line: the whole step is in the wrapped command's line
  return lines.join('; ')
}

/** The run's result tar, built in the wrap on its stdout: the report and the module list, never
 *  through a link. */
const TAR_STEP = ['[ -L "$O" ] && exit 1', 'cd "$O" || exit 1', '[ -d blob ] && [ ! -L blob ] || exit 1', 'm=; [ -f modules ] && [ ! -L modules ] && m=modules', 'exec tar -cf - blob $m'].join('; ')

/** The wall check's bound, in seconds: the broker refuses a claim from a scope older than 120 s. */
export const WALL_BOUND_S = 60

/** THE SCRIPT OF A TARGET WITH A WRAP LINE (Target.wrap: the target owner's sandbox), and so of every
 *  slot target. THE THREAT: the install and the tests are untrusted code, run as the target's user,
 *  and only the wrap line stands between them and what this script does outside it. THE RULE: outside
 *  the wrap the script does ONLY this:
 *  - it finds its programs (every one in the system's folders, but node in the target's PATH, by its
 *    real path, never in the run's folders, the git cache or the state folder);
 *  - it makes its 0700 STATE FOLDER (`S`, outside the tree: the runtime folder, else the temp folder)
 *    and reads and writes ONLY files in it;
 *  - the git cache's refs (the old-ref clean-up at the start, the run's own refs at the end), git
 *    with hooks and fsmonitor off, on a cache the wall check proves the wrap cannot write;
 *  - a slot run: it makes the scope (the inner script is a FILE in the state folder: systemd expands
 *    `$` in a command line), runs the claim helper in it, reads the scope's own cgroup (the path
 *    from /proc/self/cgroup there, `memory.events`, `cgroup.events`), stops the scope and checks its
 *    cgroup is empty.
 *  EVERYTHING THAT TOUCHES THE TREE, the run folder or the result runs INSIDE the wrap: the run's
 *  folders and its fresh `.git` (a .git already there: not ready), the tree check, the `requires`
 *  check, the install, the tests and the result tar (on stdout, into the state folder), each with
 *  the run's env as `env` words. The script never reads, runs or parses a file of the run's folder.
 *  THE ORDER: the programs, the state folder, the old refs, [the scope,] the wall check, [the
 *  claim,] then the steps in the wrap. A SLOT run's scope has the lease bound as its RuntimeMaxSec,
 *  so systemd ends it without this script. */
/** `DVT_DFL <program> <words>`: runs it with SIGPIPE at its default (the script ignores it), and
 *  without the script's copy of its stderr (fd 9). */
const DFL = 'DVT_DFL() { ( trap - PIPE; exec "$@" 9>&- ); }'
/** THE CLEAN-UP ON EXIT WRITES TO THE SCRIPT'S STDERR: bash 4 and newer run a trap that exits inside
 *  a redirected function call (`sctl stop … >/dev/null 2>&1`) with that redirection still in place,
 *  so each exit trap first takes stdout and stderr back from fd 9, the copy made at the start. */
const ERR_BACK = 'exec 1>&9 2>&9'

function wrapScript(p: ScriptParts, wrapWords: readonly string[]): string {
  const q = shellQuote
  const slot = p.slot
  const h = p.history
  const own = p.env.find(([n]) => n === 'PATH')
  const w0 = wrapWords[0]!
  const files = ['rc', 'top', 'notready', 'scope-ran', 'inner.sh', 'run.tar', 'cgroup', 'go', SLOT_UNSTOPPED, ...SLOT_MARKS]
  const L: string[] = [
    'set -u',
    // stdout is the result channel: everything else goes to stderr; fd 9 keeps stderr for the exit traps
    'exec 3>&1 1>&2 9>&2',
    // A CLOSED CHANNEL never ends this script half-way: it ignores SIGPIPE all its life (a write
    // fails instead); what it starts in the wrap gets the default back (DVT_DFL)
    `trap '' PIPE`,
    DFL,
    `RUN=${q(p.run)}`,
    `halt() { exit 125; }`,
    `notready() { printf 'dvitest: target not ready: %s\\n' "$*" >&2; halt; }`,
    // THE LAUNCHER'S (ssh): the session's PATH, and the folder this script is read from (proved hidden
    // in the wrap below); its one argument is the folder the run starts in (it starts the script in `/`)
    'DVT_LDIR=${DVT_LAUNCH-}; DVT_SPATH=${DVT_SESSION_PATH-$PATH}',
    // no loader or startup variable reaches a program this script runs
    'unset NODE_OPTIONS NODE_PATH BASH_ENV ENV CDPATH GLOBIGNORE DVT_LAUNCH DVT_SESSION_PATH ${!LD_@} ${!DYLD_@}',
    // THE USER BUS reaches only systemd-run and systemctl, outside the wrap: never a program the
    // script starts in it
    'DVT_BUSV=(); [ -n "${DBUS_SESSION_BUS_ADDRESS+x}" ] && DVT_BUSV+=("DBUS_SESSION_BUS_ADDRESS=$DBUS_SESSION_BUS_ADDRESS"); [ -n "${XDG_RUNTIME_DIR+x}" ] && DVT_BUSV+=("XDG_RUNTIME_DIR=$XDG_RUNTIME_DIR"); unset DBUS_SESSION_BUS_ADDRESS XDG_RUNTIME_DIR',
    `case $DVT_LDIR in ''|/*) ;; *) notready 'the launch folder is not an absolute path' ;; esac`,
    `[ "$#" -eq 0 ] || cd -P -- "$1" || notready 'the folder the run starts in is not there'`,
    // the run's folders, by name only
    `T=$(cd ${q(p.up)} && pwd -P) || notready 'the tree is not there'`,
    'O="$T/.dvitest-run"',
    `P=$(cd "$T/.." && pwd -P) || notready 'the run folder is not there'`,
    'RR=${P%/*}',
    `R="$P"/${q(TMP_NAME)}`,
    `[ "\${T##*/}" != ${q(TMP_NAME)} ] || notready "the project's folder is named ${TMP_NAME}, the name of the run's temp folder"`,
    // THE FOLDER THE RUN STARTED IN, for the steps in the wrap; EVERY PROGRAM OUTSIDE runs in `/`: a
    // version manager's shim reads its working folder (.tool-versions, package.json)
    'C=$(pwd -P) || notready "the folder the run started in cannot be read"',
    'case $C/ in "$T"/*) ;; *) notready "the run did not start in its tree ($C)" ;; esac',
    'cd / || notready "cannot leave the tree"',
    // the target's PATH, where node is found (below)
    `SP=${own === undefined ? '$DVT_SPATH' : q(own[1])}`,
    // never in the run's folders, the git cache or the state folder (each once it is known)
    'G=; S=',
    `inrun() { case $1/ in "$T"/*|"$P"/*|"$RR"/*) return 0 ;; esac; [ -n "$G" ] && case $1/ in "$G"/*) return 0 ;; esac; [ -n "$S" ] && case $1/ in "$S"/*) return 0 ;; esac; return 1; }`,
    // EVERY HELPER from the system's folders; each RUN by the path it was found at (a shim or a
    // multi-call program reads its name), and refused when its REAL path is in the run's folders
    `SYS=${q(p.systemPath ?? SYSTEM_PATH)}`,
    'PATH=$SYS; export PATH',
    `DVT_READLINK=$(command -v readlink) && case $DVT_READLINK in /*) ;; *) false ;; esac || notready "readlink is not in the system's folders"`,
    `x=$("$DVT_READLINK" -f "$DVT_READLINK") && ! inrun "$x" || notready "readlink is in the run's folders ($DVT_READLINK)"`,
    `need() { local x r; x=$(PATH=$3; command -v "$2" 2>/dev/null) && case $x in /*) ;; *) false ;; esac && r=$("$DVT_READLINK" -f "$x") || notready "$4"; inrun "$r" && notready "$2 is in the run's folders, the git cache or the state folder ($r)"; printf -v "$1" '%s' "$x"; }`,
  ]
  if (h !== null) L.push(`G=${q(h.gitDir)}`, 'case $G in /*) ;; *) G="$HOME/$G" ;; esac', '[ -d "$G/objects" ] || notready "the history is not on the target"', 'G=$("$DVT_READLINK" -f "$G")')
  const helpers: [string, string, string?][] = [['DVT_MKTEMP', 'mktemp'], ['DVT_RM', 'rm'], ['DVT_RMDIR', 'rmdir'], ['DVT_SH', 'sh'], ['DVT_TAR', 'tar'], ['DVT_HEAD', 'head'], ['DVT_TIMEOUT', 'timeout'], ['DVT_OD', 'od']]
  if (h !== null) helpers.push(['DVT_GIT', 'git'], ['DVT_DATE', 'date'])
  if (slot !== undefined) {
    helpers.push(['DVT_SDRUN', 'systemd-run', "systemd-run is not in the system's folders (a slot needs systemd)"], ['DVT_SCTL', 'systemctl', "systemctl is not in the system's folders (a slot needs systemd)"], ['DVT_SLEEP', 'sleep'], ['DVT_ENV', 'env'])
  }
  for (const [v, name, missing] of helpers) L.push(`need ${v} ${name} "$SYS" ${q(missing ?? `${name} is not in the system's folders`)}`)
  L.push(
    // THE STATE FOLDER: the script's own files, outside the tree, where the wrap shows nothing. Its
    // clean-up is armed BEFORE it is made, and a signal ends the script through it
    `cleanup() { [ -n "$S" ] || return 0; "$DVT_RM" -f ${files.map((f) => `"$S/${f}"`).join(' ')} 2>/dev/null; "$DVT_RMDIR" "$S" 2>/dev/null; }`,
    `trap '${ERR_BACK}; cleanup' EXIT; trap 'exit 143' TERM; trap 'exit 129' HUP; trap 'exit 130' INT`,
    'SR=/run/user/$UID; { [ -d "$SR" ] && [ -w "$SR" ]; } || SR=${TMPDIR:-/tmp}',
    'S=$(umask 077 && "$DVT_MKTEMP" -d "$SR/dvitest-state.XXXXXX") && S=$("$DVT_READLINK" -f "$S") || { S=; notready "cannot make the state folder of the run"; }',
    `case $S in *'$'*|*'%'*) notready "the state folder's path has a character systemd expands" ;; esac`,
    'case $S/ in "$T"/*|"$P"/*|"$RR"/*) notready "the state folder of the run is in its folders" ;; esac',
    // NODE (the claim helper, the proof) from the target's PATH, by the path it was found at
    `case ":$SP:" in *::*) notready 'the PATH has an empty entry' ;; esac`,
    `set -f; IFS=:; for d in $SP; do case $d in /*) ;; *) notready "the PATH has a folder that is not absolute ($d)" ;; esac; case $d/ in "$T"/*|"$R"/*) notready "the PATH has a folder of the run's tree or temp folder ($d)" ;; esac; inrun "$d" && notready "the PATH has a folder in the folder of the runs, the git cache or the state folder ($d)"; dr=$("$DVT_READLINK" -f "$d" 2>/dev/null) && [ -n "$dr" ] && inrun "$dr" && notready "the PATH has a folder in the folder of the runs, the git cache or the state folder ($d is $dr)"; done; unset IFS; set +f`,
    `need DVT_NODE node "$SP" 'node is not on the PATH'`,
    // node's folders, as found and as real: the wall check proves the wrap cannot write them
    `DVT_NODEREAL=$("$DVT_READLINK" -f "$DVT_NODE") || notready "node's real path cannot be read"`,
    `need DVT_WRAP ${q(w0)} "$SYS" ${q(`the wrap line's program is not there (${w0})`)}`,
    `readonly SYS SP G S C DVT_LDIR DVT_READLINK DVT_NODE DVT_NODEREAL DVT_WRAP ${helpers.map(([v]) => v).join(' ')}`,
  )
  // THE GIT CACHE'S REFS, outside: hooks and fsmonitor off, no config but the cache's own
  if (h !== null) {
    L.push(
      // THE CACHE'S VIEWS, from the mount table OUTSIDE (`<device>@<root>`): the mount that holds it,
      // and every mount under it; the wall check proves no writable mount in the wrap shows one
      `DVT_MI=${q(p.mountInfo ?? '/proc/self/mountinfo')}`,
      '[ -r "$DVT_MI" ] || notready "the mount table ($DVT_MI) cannot be read"',
      'hl=-1; hd=; hr=; hm=; while read -r x y d rt mp rest; do case $G in "$mp"|"$mp"/*) ;; *) [ "$mp" = / ] || continue ;; esac; [ "${#mp}" -ge "$hl" ] || continue; hl=${#mp}; hm=$mp; hd=$d; hr=$rt; done < "$DVT_MI"',
      '[ -n "$hd" ] || notready "no mount holds the git cache ($G)"',
      'if [ "$hm" = / ]; then rel=$G; else rel=${G#"$hm"}; fi; if [ "$hr" = / ]; then fp=$rel; else fp=$hr$rel; fi',
      'DVT_VIEWS="v:cache:$hd@$fp"; while read -r x y d rt mp rest; do case $mp in "$G"/*) DVT_VIEWS="$DVT_VIEWS v:cache:$d@$rt" ;; esac; done < "$DVT_MI"',
      'readonly DVT_VIEWS',
    )
    L.push(
      `gitc() { GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_NOSYSTEM=1 "$DVT_GIT" -c core.hooksPath=/dev/null -c core.fsmonitor=false --git-dir="$G" "$@"; }`,
      `refsgone() { gitc update-ref -d "refs/dvitest/$RUN/head" >/dev/null 2>&1; gitc update-ref -d "refs/dvitest/$RUN/base" >/dev/null 2>&1; }`,
    )
  }
  const refs = h === null ? '' : '; refsgone'
  if (slot !== undefined) {
    L.push(
      `SID=${q(slotBase(p.run))}-$$`,
      `DVT_CGFS=${q(p.cgroupFs ?? '/sys/fs/cgroup')}`,
      `DVT_SELFCG=${q(p.selfCgroup ?? '/proc/self/cgroup')}`,
      // THE SCOPE'S CGROUP: from the scope itself (the inner script writes it), else from systemd
      // every systemctl call bounded: TERM at 10 s, KILL 5 s later
      `sctl() { "$DVT_TIMEOUT" -k 5 10 "$DVT_ENV" \${DVT_BUSV[@]+"\${DVT_BUSV[@]}"} "$DVT_SCTL" --user "$@"; }`,
      `CG=; gone=; cgfind() { [ -n "$CG" ] && return 0; [ -f "$S/cgroup" ] && read -r CG < "$S/cgroup"; [ -n "$CG" ] && return 0; local x; x=$(sctl show -p ControlGroup --value "dvt-$SID.scope" 2>/dev/null) || return 1; if [ -n "$x" ]; then CG=$DVT_CGFS$x; else gone=1; fi; return 0; }`,
      // EMPTY only when SEEN empty: `populated 0`, or a cgroup folder its parent no longer has; one it
      // cannot read is not empty
      `cgempty() { cgfind || return 1; [ -n "$gone" ] && return 0; if [ ! -e "$CG/cgroup.events" ]; then [ -e "$CG" ] && return 1; local up=\${CG%/*}; [ -d "$up" ] && [ -r "$up" ] && [ -x "$up" ] && return 0; return 1; fi; [ -r "$CG/cgroup.events" ] || return 1; local k v; while read -r k v; do [ "$k" = populated ] && [ "$v" = 0 ] && return 0; done < "$CG/cgroup.events"; return 1; }`,
      `oomk() { local k v; cgfind && [ -n "$CG" ] && [ -r "$CG/memory.events" ] || return 1; while read -r k v; do [ "$k" = oom_kill ] && [ "$v" -gt 0 ] 2>/dev/null && return 0; done < "$CG/memory.events"; return 1; }`,
      // THE SCOPE IS STOPPED until its cgroup is empty: a bounded number of tries, then one line
      // and a mark (the target is parked here; the run keeps its verdict)
      // `stopped` is set only once the loop has its answer (seen empty, or the mark written): a TERM
      // in the loop runs it again from the EXIT trap
      `stopped=; stopscope() { [ -n "$stopped" ] && return 0; local n=0; while :; do sctl stop "dvt-$SID.scope" >/dev/null 2>&1; cgempty && { stopped=1; return 0; }; n=$((n+1)); [ "$n" -ge 10 ] && { printf "dvitest: the run's scope dvt-%s.scope could not be stopped: its slot stays held until the scope is empty\\n" "$SID" >&2; printf 'dvt-%s.scope\\n' "$SID" > "$S/${SLOT_UNSTOPPED}"; stopped=1; return 1; }; "$DVT_SLEEP" 0.5; done; }`,
      // no signal cuts the clean-up short; the go file first (a scope made late claims nothing), then
      // the scope, then the refs
      `trap '${ERR_BACK}; trap "" TERM INT HUP PIPE; "$DVT_RM" -f "$S/go"; stopscope${refs}; cleanup' EXIT`,
    )
  } else if (h !== null) L.push(`trap '${ERR_BACK}; trap "" PIPE; refsgone; cleanup' EXIT`)
  if (h !== null) {
    L.push(
      ...keepBase(h, 'gitc'),
      `old=$(( $("$DVT_DATE" +%s) - 86400 ))`,
      `gitc for-each-ref --format='%(refname)' refs/dvitest/ 2>/dev/null | while read -r ref; do s=\${ref#refs/dvitest/}; s=\${s%%-*}; case $s in *[!0-9]*|'') continue ;; esac; [ "$((s / 1000))" -lt "$old" ] && gitc update-ref -d "$ref" >/dev/null 2>&1; done`,
    )
  }
  // THE RUN'S PATH, for the wrapped commands only
  const prepend = p.pathPrepend ?? []
  if (prepend.some((e) => e.startsWith('~/'))) L.push(`[ -n "\${HOME:-}" ] || notready 'HOME is not set on the target'`)
  L.push(prepend.length > 0 ? `DVT_RUNPATH=${prependParts(prepend)}:"$SP"` : 'DVT_RUNPATH=$SP')
  // the wrap inherits no CI of this session's
  L.push(...ciUnset(p))
  // THE PROOF, 16 random bytes in hex, made with the system's programs (no node runs outside before the claim)
  L.push(`DVT_NONCE=$("$DVT_HEAD" -c 16 /dev/urandom | "$DVT_OD" -An -tx1) && DVT_NONCE=\${DVT_NONCE//[!0-9a-f]/} && [ "\${#DVT_NONCE}" = 32 ] || notready 'the proof for the wall check could not be made'`)
  // THE WRAPPED COMMANDS: the wrap line, then `env` with the run's environment, inside it
  const Wcore = ['"$DVT_WRAP"', ...wrapWords.slice(1).map(wrapWord)].join(' ')
  // the result channel is never open in the wrap
  const W = `3>&- DVT_DFL ${Wcore}`
  const envWords = p.env.filter(([n]) => n !== 'PATH' && NAME.test(n)).map(([n, v]) => `${n}=${q(v)}`)
  if (p.ci?.updateSnapshot !== undefined) envWords.push(`UPDATE_SNAPSHOT=${q(p.ci.updateSnapshot)}`)
  envWords.push('T="$T"', 'O="$O"', 'P="$P"', 'TMPDIR="$R"', ...(h === null ? [] : ['G="$G"']))
  // the requires check, the install and the tests run IN THE FOLDER THE RUN STARTED IN ($T/<rel>): the
  // script itself runs in `/`, so the wrapped command goes there first
  const inC = (more = '') => `${W} env ${envWords.join(' ')} PATH="$DVT_RUNPATH"${more} "$DVT_SH" -c ${q('cd "$1" || exit 125; shift; exec "$@"')} dvitest-cwd "$C"`
  const insideSys = `${W} env ${envWords.join(' ')} PATH="$SP"`
  const items = [...(slot === undefined ? [] : [q(`e:broker:${slot.socket}`), '"d:runtime:/run/user/$UID"', '"w:cgroup:$CG"']), '"e:state:$S"', '${DVT_LDIR:+"e:launch:$DVT_LDIR"}', '"w:node:${DVT_NODE%/*}"', '"w:node:${DVT_NODEREAL%/*}"', ...(h === null ? [] : ['"w:cache:$G"', '"m:cache:$G"', '$DVT_VIEWS']), '"o:runs:$P"']
  // the cache's path as the mount table spells it: one it would escape is refused
  if (h !== null) L.push(String.raw`case $G in *' '*|*$'\t'*|*$'\n'*|*'\'*) notready "the cache folder's path has a space, a tab, a newline or a backslash ($G)" ;; esac`)
  const wallS = p.wallBoundS ?? WALL_BOUND_S
  const wall = [
    // BOUNDED: TERM at the bound, KILL 5 s later; past it, not ready
    // (the views are words: no glob of theirs is expanded)
    `w=$(set -f; DVT_DFL "$DVT_TIMEOUT" -k 5 ${wallS} ${Wcore} "$DVT_SH" -c ${q(WALL_CHECK)} dvitest-wall "$DVT_NONCE" /proc ${items.join(' ')} </dev/null 2>/dev/null 3>&-); c=$?`,
    `case $c in 124|137) notready 'the wall check did not answer in ${wallS} s' ;; esac`,
    `case $w in "ok $DVT_NONCE") ;; '') notready 'the wall check did not run in the wrap line (no proof came back)' ;; ok*) notready 'the wall check did not run in the wrap line (a wrong proof came back)' ;; *) notready "the wrap line does not hide $w" ;; esac`,
  ]
  // THE STEPS IN THE WRAP: the run's folders and .git, the tree check, the preflight, the install,
  // the tests, the result tar
  const steps: string[] = [
    `${insideSys} "$DVT_SH" -c ${q(prepStep(h))} dvitest-prep </dev/null; c=$?`,
    `case $c in 0) ;; 2) notready 'cannot write in the run folder' ;; 3) notready 'the tree already has a .git (its history is set up fresh)' ;; 4) notready "cannot make the run's temp folder" ;; 6) notready "the wrap line does not show the history copy ($G)" ;; *) notready 'the history could not be set up' ;; esac`,
  ]
  if (p.treeCheck === true) steps.push(`${insideSys} "$DVT_NODE" -e ${q(TREE_CHECK)} "$T" </dev/null; c=$?`, `[ "$c" = 0 ] || { [ "$c" = 125 ] || notready "the tree could not be checked (exit $c)"; halt; }`)
  if (p.requires.node !== undefined) {
    const want = q(String(p.requires.node))
    steps.push(
      `v=$(${inC()} node -p 'process.versions.node.split(".")[0]' </dev/null 2>/dev/null)`,
      `[ "$v" = ${want} ] || notready "Node.js "${want}" is required, the target has \${v:-none}"`,
    )
  }
  for (const t of p.requires.tools ?? []) steps.push(`${inC()} "$DVT_SH" -c 'command -v "$1"' dvitest-tool ${q(t)} </dev/null >/dev/null 2>&1 || notready ${q(`${t} is not on the PATH`)}`)
  if (p.install !== undefined && p.install.trim() !== '') steps.push(`${inC()} bash -c ${q(p.install)} || notready 'the install command failed'`)
  const command = slot === undefined ? p.command : slotWorkers(p.command, slot.cpus)
  steps.push(
    `${inC(' DVITEST_ROLE=target DVITEST_RUN="$RUN" DVITEST_MODULES="$O/modules"')} ${command.map((w) => mapWord(w, p.localTop)).join(' ')}${allowOnly(p)} --reporter=default --reporter=blob --outputFile.blob="$O/blob/$RUN.json"`,
    'rc=$?',
    `printf '%s\\n' "$rc" > "$S/rc"`,
    `${insideSys} "$DVT_SH" -c ${q(TAR_STEP)} dvitest-tar </dev/null 2>/dev/null | "$DVT_HEAD" -c ${MAX_ENTRY_BYTES} > "$S/run.tar"`,
  )
  if (slot === undefined) L.push(...wall, ...steps)
  else {
    const min = slot.leaseMaxMin ?? Math.round(slot.leaseMaxMs / 60_000)
    const oom = `printf '%s\\n' ${slot.memoryMiB} > "$S/${SLOT_OOM}"`
    const inner = [
      'set -u',
      // the bus was for systemd-run alone; a closed channel never ends this script half-way
      'unset DBUS_SESSION_BUS_ADDRESS XDG_RUNTIME_DIR',
      `trap '' PIPE`,
      DFL,
      // a script stopped while systemd-run was still making the scope: nothing at all
      '[ -f "$S/go" ] || exit 125',
      // the result channel is the script's alone: a leaked child must not hold it open
      'exec 3>&-',
      ': > "$S/scope-ran"',
      'CG=',
      `oomcheck() { local k v; [ -n "$CG" ] && [ -r "$CG/memory.events" ] || return 0; while read -r k v; do [ "$k" = oom_kill ] && [ "$v" -gt 0 ] 2>/dev/null && ${oom}; done < "$CG/memory.events"; return 0; }`,
      `halt() { : > "$S/notready"; oomcheck; exit 125; }`,
      `notready() { printf 'dvitest: target not ready: %s\\n' "$*" >&2; halt; }`,
      // THE SCOPE'S OWN CGROUP, read here (in the scope, outside the wrap)
      'while IFS= read -r l; do case $l in 0::/*) CG=$DVT_CGFS${l#0::} ;; esac; done < "$DVT_SELFCG"',
      '[ -n "$CG" ] && [ -d "$CG" ] || { CG=; notready "the cgroup of the run cannot be read"; }',
      `printf '%s\\n' "$CG" > "$S/cgroup"`,
      ...wall,
      // NOTHING ELSE before the claim: the broker refuses a scope older than 120 s. A script that
      // was stopped meanwhile removed the go file: no claim, or none kept
      '[ -f "$S/go" ] || exit 125',
      `a=$("$DVT_NODE" -e ${q(SLOT_CLAIM)} ${q(slot.socket)} "$SID" </dev/null)`,
      '[ -f "$S/go" ] || exit 125',
      // the words run.ts reads: busy is only busy; no answer (the client's own `error ...`) and an
      // answer that cannot be read are failures of the target
      `case $a in granted) ;; busy*) notready "${BROKER_SAYS} $a" ;; error*) notready "${REASON.brokerSilent} (\${a#error })" ;; *) notready "${REASON.brokerUnreadable} ($a)" ;; esac`,
      ...steps,
      'oomcheck',
      'exit "$rc"',
    ].join('\n')
    L.push(
      `export T O P R S C RUN SID SP G DVT_LDIR DVT_NODE DVT_NODEREAL DVT_WRAP DVT_SH DVT_HEAD DVT_TIMEOUT DVT_RUNPATH DVT_NONCE DVT_CGFS DVT_SELFCG${h === null ? '' : ' DVT_VIEWS'}`,
      // THE INNER SCRIPT IS A FILE: systemd expands `$` in a command line
      `printf '%s' ${q(inner)} > "$S/inner.sh" && : > "$S/go" || notready 'cannot write the state folder of the run'`,
      // in the background, so a TERM to this script runs its trap at once
      `DVT_DFL "$DVT_ENV" \${DVT_BUSV[@]+"\${DVT_BUSV[@]}"} "$DVT_SDRUN" --user --scope --quiet --unit "dvt-$SID" -p CPUQuota=${slot.cpus * 100}% -p MemoryMax=${slot.memoryMiB}M -p RuntimeMaxSec=${Math.max(1, Math.round(slot.leaseMaxMs))}ms -p TimeoutStopSec=10s "$BASH" "$S/inner.sh" &`,
      'wait $!; sc=$?',
      // FROM HERE every not-ready sends the unstopped mark when there is one (the target is parked)
      `halt() { [ -f "$S/${SLOT_UNSTOPPED}" ] && "$DVT_TAR" -cf - -C "$S" ${SLOT_UNSTOPPED} >&3; exit 125; }`,
      // a MEMORY KILL, from the cgroup: the scope reads it too (its cgroup may be gone by now); this
      // read covers a scope whose own bash the kernel killed
      `oomk && ${oom}`,
      'res=$(sctl show -p Result --value "dvt-$SID.scope" 2>/dev/null)',
      'stopscope',
      'sctl reset-failed "dvt-$SID.scope" >/dev/null 2>&1',
      `[ "$res" = oom-kill ] && ${oom}`,
      `[ "$res" = timeout ] && { printf '%s\\n' ${min} > "$S/${SLOT_OVER_TIME}"; printf 'dvitest: the run held its slot past the bound (%s min): systemd stopped its scope\\n' ${min} >&2; }`,
      `[ -f "$S/scope-ran" ] || notready "systemd-run could not start the run's scope (exit $sc)"`,
      // A MARK IS A RESULT, also from the install: it goes back even when the run was not ready
      `marked=; for f in ${SLOT_MARKS.join(' ')}; do [ -f "$S/$f" ] && marked=1; done`,
      // not ready, no mark of the run: 125, with only the unstopped mark when there is one
      `[ -z "$marked" ] && [ -f "$S/notready" ] && halt`,
      '[ -f "$S/rc" ] || { if [ -n "$marked" ]; then echo 137; else echo "$sc"; fi > "$S/rc"; }',
      'read -r rc < "$S/rc"',
    )
  }
  L.push(
    `printf '%s\\n' "$T" > "$S/top"`,
    `marks=; for f in ${[...SLOT_MARKS, SLOT_UNSTOPPED].join(' ')}; do [ -f "$S/$f" ] && marks="$marks $f"; done`,
    // the run's own tar goes inside the script's, as bytes (result.ts reads it as untrusted)
    't=; [ -s "$S/run.tar" ] && t=run.tar',
    '"$DVT_TAR" -cf - -C "$S" rc top $marks $t >&3',
    'exit "$rc"',
  )
  return `${L.join('\n')}\n`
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
