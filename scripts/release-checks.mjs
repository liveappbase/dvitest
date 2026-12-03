// The decisions `npm run release` makes, as pure functions over what git, npm, the registry and
// GitHub answered. scripts/release.mjs does the asking; test/release-checks.test.ts pins these.

const ALWAYS_PACKED = new Set(['README.md', 'LICENSE', 'package.json'])
const BIN = 'dist/bin/dvitest.js'

/** Problems with `npm pack --dry-run --json` output; empty when it is the package we mean to publish. */
export function checkPackFiles(pack, want) {
  if (!Array.isArray(pack) || pack.length !== 1) {
    return [`npm pack listed ${Array.isArray(pack) ? pack.length : 'no'} packages, not 1`]
  }
  const [p] = pack
  const problems = []
  if (p.name !== want.name) problems.push(`packed name is ${p.name}, not ${want.name}`)
  if (p.version !== want.version) problems.push(`packed version is ${p.version}, not ${want.version}`)
  const paths = (p.files ?? []).map((f) => f.path)
  if (!paths.includes(BIN)) problems.push(`the pack has no ${BIN}`)
  for (const path of paths) {
    if (!path.startsWith('dist/') && !ALWAYS_PACKED.has(path)) problems.push(`the pack has a file outside dist/: ${path}`)
  }
  return problems
}

/** Whether the changelog has a `## <version>` heading (text may follow the version after a space). */
export function changelogHasVersion(changelog, version) {
  return changelog.split(/\r?\n/).some((line) => line === `## ${version}` || line.startsWith(`## ${version} `))
}

/** Where `refs/tags/<tag>` points in `git ls-remote --tags` output, against the release commit. */
export function tagState(lsRemote, tag, sha) {
  let plain = null
  let peeled = null
  for (const line of lsRemote.split('\n')) {
    const [objectId, ref] = line.trim().split(/\s+/)
    if (ref === `refs/tags/${tag}`) plain = objectId
    else if (ref === `refs/tags/${tag}^{}`) peeled = objectId
  }
  const commit = peeled ?? plain
  if (commit === null) return 'absent'
  return commit === sha ? 'same' : 'other'
}

/** Whether the registry has, or once had, the version. A null packument is a 404: no versions. */
export function registryHasVersion(packument, version) {
  if (packument === null) return false
  return Object.hasOwn(packument.versions ?? {}, version) || Object.hasOwn(packument.time ?? {}, version)
}

const PASSING = new Set(['success', 'skipped'])

/** Problems with a commit's check runs (`GET /repos/{o}/{r}/commits/{sha}/check-runs`); empty when CI passed. */
export function checkRunsVerdict(response) {
  const runs = response?.check_runs ?? []
  const problems = []
  if (runs.length === 0) problems.push('the commit has no check runs')
  if ((response?.total_count ?? 0) > runs.length) {
    problems.push(`GitHub counts ${response.total_count} check runs but listed ${runs.length}`)
  }
  for (const run of runs) {
    if (run.status !== 'completed') problems.push(`${run.name}: ${run.status}`)
    else if (!PASSING.has(run.conclusion)) problems.push(`${run.name}: ${run.conclusion}`)
  }
  return problems
}

/** What the registry shows for a version just published: 'ok' only with bin.dvitest and the packed shasum. */
export function publishedVerdict(packument, version, shasum) {
  const v = packument?.versions?.[version]
  if (!v) return 'missing'
  if (!v.bin || typeof v.bin.dvitest !== 'string') return 'no-bin'
  if (v.dist?.shasum !== shasum) return 'shasum-mismatch'
  return 'ok'
}

/** The GitHub owner and repo of a remote URL, or null when it is not a github.com URL. */
export function ownerRepo(url) {
  const m = /^(?:git@github\.com:|ssh:\/\/git@github\.com\/|https:\/\/github\.com\/)([^/]+)\/([^/]+?)(?:\.git)?\/?$/.exec(url.trim())
  return m ? { owner: m[1], repo: m[2] } : null
}

/**
 * What this run may do, from the facts read before anything is built: refuse, release a new
 * version ('new'), or tag a version the registry already has but origin does not ('tag-missing').
 */
export function decide({ sha, mainSha, publish, version, registryHas, remoteTag, localTagSha }) {
  const onMain = sha === mainSha
  const prerelease = version.includes('-')
  const tag = `v${version}`
  const notes = []
  const out = (refusal, mode = 'new') => {
    const tagAction = remoteTag === 'same' ? 'none' : localTagSha === sha ? 'push' : 'create-and-push'
    return { refusal, mode, onMain, enforceCi: onMain, tagAction, notes }
  }
  if (!onMain) notes.push('not origin/main: a rehearsal, so CI is not enforced and --publish is refused')
  if (prerelease && !publish) notes.push(`${version} is a prerelease: --publish would refuse it`)
  if (publish && !onMain) return out('--publish releases origin/main only, and this is another commit')
  if (publish && prerelease) return out(`${version} is a prerelease, and this script publishes releases only`)
  if (registryHas && remoteTag !== 'absent') {
    return out(`the registry already has ${version}. Bump the version in package.json and CHANGELOG.md, merge that, then run this again.`)
  }
  if (remoteTag === 'other') return out(`tag ${tag} on origin points at another commit than ${sha.slice(0, 7)}`)
  if (localTagSha !== null && localTagSha !== sha) {
    return out(`the local tag ${tag} points at ${localTagSha.slice(0, 7)}, not ${sha.slice(0, 7)}`)
  }
  return out(null, registryHas ? 'tag-missing' : 'new')
}

/** What a CI verdict means for this run: problems refuse where CI is enforced, else only warn. */
export function ciOutcome(decision, problems) {
  if (problems.length === 0) return 'pass'
  return decision.enforceCi ? 'refuse' : 'warn'
}

/**
 * A version on the registry with no tag on origin: the commit is proven only when it packs to the
 * bytes the registry holds, and only then are the tag lines given.
 */
export function recovery({ packument, version, sha, packShasum }) {
  const tag = `v${version}`
  const held = packument?.versions?.[version]?.dist?.shasum
  const head = `the registry has ${version}, but tag ${tag} is not on origin`
  if (typeof held === 'string' && held === packShasum) {
    return {
      proven: true,
      text: `${head}. ${sha.slice(0, 7)} packs to the published bytes (shasum ${held}), so it builds exactly what was published (a later commit that does not change the package counts too). Tag it with\n  git tag ${tag} ${sha}\n  git push origin refs/tags/${tag}\nor run \`npm run release -- --publish\` to have this script do it after a yes.`,
    }
  }
  return {
    proven: false,
    text: `${head}, and this script cannot name the commit: ${sha.slice(0, 7)} packs to shasum ${packShasum}, the registry holds ${held ?? 'no bytes'} for ${version}. ${held ? 'Find the commit that was published and tag it by hand.' : `The registry lists ${version} but holds no bytes for it (it was unpublished): bump the version instead.`}`,
  }
}

/** Problems with `npm publish --dry-run --json`: it must publish the bytes that were packed and checked. */
export function checkPublishDryRun(answer, name, packShasum) {
  const entry = answer?.[name]
  if (!entry) return [`npm publish --dry-run did not name ${name}`]
  if (entry.shasum !== packShasum) return [`npm publish would send shasum ${entry.shasum}, not the checked ${packShasum}`]
  return []
}
