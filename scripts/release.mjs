#!/usr/bin/env node
// npm run release                 check origin/main and build its tarball; publish nothing
// npm run release -- --publish    the same, then ask, publish, tag and read the registry back
//
// The release commit is origin/main after a fetch, never the working tree or the current branch:
// the build runs in a fresh temp folder filled by `git archive`, so nothing local (a stale dist/,
// an uncommitted file) can reach the tarball. The decisions are in release-checks.mjs.
//
// A release that stopped after the publish but before its tag (the registry has the version, origin
// has no tag) is finished by a re-run: it builds origin/main again, and only when that packs to the
// bytes the registry holds does it name the commit and, with --publish and a yes, push the tag.
//
// RELEASE_REF=<ref> builds another commit instead of origin/main, to rehearse a release from a
// branch before it is merged. It is a dry run only: --publish refuses any commit that is not
// origin/main, and a CI result on such a commit is shown but does not stop the run.
//
// Nothing is deleted. The temp folder stays, and its path is printed.
import { spawnSync } from 'node:child_process'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline/promises'
import { fileURLToPath } from 'node:url'
import {
  changelogHasVersion,
  checkPackFiles,
  checkPublishDryRun,
  checkRunsVerdict,
  ciOutcome,
  decide,
  ownerRepo,
  publishedVerdict,
  recovery,
  registryHasVersion,
  tagState,
} from './release-checks.mjs'

const NAME = '@liveapp/dvitest'
const REGISTRY = 'https://registry.npmjs.org/'
const REGISTRY_URL = `${REGISTRY}@liveapp%2fdvitest`
// The full ref: a local branch or tag named origin/main would shadow the short name.
const MAIN_REF = 'refs/remotes/origin/main'
const POLL_MS = 10_000
const POLL_FOR_MS = 180_000

class Refusal extends Error {}
const say = (line) => console.log(line)
const lastLine = (text) => text.trim().split('\n').at(-1)

function run(cmd, args, { cwd, input, raw = false } = {}) {
  const r = spawnSync(cmd, args, { cwd, input, maxBuffer: 256 * 1024 * 1024, encoding: raw ? undefined : 'utf8' })
  if (r.error) throw new Refusal(`${cmd} ${args[0]}: ${r.error.message}`)
  if (r.status !== 0) {
    const tail = String(r.stderr || r.stdout || '').trim().split('\n').slice(-15).join('\n')
    throw new Refusal(`${cmd} ${args.join(' ')} failed (exit ${r.status})${tail ? `:\n${tail}` : ''}`)
  }
  return r.stdout
}

function onPath(cmd) {
  const r = spawnSync(cmd, ['--version'], { stdio: 'ignore' })
  return !r.error
}

async function packument(bust) {
  const url = bust ? `${REGISTRY_URL}?t=${Date.now()}` : REGISTRY_URL
  let res
  try {
    res = await fetch(url, { headers: { accept: 'application/json', 'cache-control': 'no-cache' } })
  } catch (e) {
    throw new Refusal(`could not reach the npm registry: ${e.cause?.message ?? e.message}`)
  }
  if (res.status === 404) return null
  if (!res.ok) throw new Refusal(`the npm registry answered ${res.status} for ${NAME}`)
  return res.json()
}

async function yes(question) {
  if (!process.stdin.isTTY) throw new Refusal('--publish asks for a yes on a terminal, and stdin is not one')
  const rl = createInterface({ input: process.stdin, output: process.stdout })
  const answer = await rl.question(`${question} [y/N] `)
  rl.close()
  return /^y(es)?$/i.test(answer.trim())
}

async function main(argv) {
  const unknown = argv.filter((a) => a !== '--publish')
  if (unknown.length > 0) throw new Refusal(`unknown argument ${unknown[0]}; the only one is --publish`)
  const publish = argv.includes('--publish')

  // 1. The release commit.
  const here = fileURLToPath(new URL('..', import.meta.url))
  const repo = run('git', ['rev-parse', '--show-toplevel'], { cwd: here }).trim()
  const git = (...args) => run('git', args, { cwd: repo })
  git('fetch', '--quiet', 'origin')
  const ref = process.env.RELEASE_REF || MAIN_REF
  const sha = git('rev-parse', '--verify', `${ref}^{commit}`).trim()
  const mainSha = git('rev-parse', '--verify', `${MAIN_REF}^{commit}`).trim()
  say(`Release commit: ${sha} ${git('log', '-1', '--format=%s', sha).trim()}`)
  if (ref !== MAIN_REF) say(`  (from ${ref})`)

  // 2. The version, the registry and the tag: what this run may do.
  const pkg = JSON.parse(git('show', `${sha}:package.json`))
  if (pkg.name !== NAME) throw new Refusal(`package.json at ${sha.slice(0, 7)} names ${pkg.name}, not ${NAME}`)
  const version = String(pkg.version)
  if (!/^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$/.test(version)) throw new Refusal(`version ${version} is not a plain semver version`)
  const tag = `v${version}`
  say(`Version: ${version}`)

  const registry = await packument(false)
  const remoteTag = tagState(git('ls-remote', '--tags', 'origin'), tag, sha)
  const localTag = spawnSync('git', ['rev-parse', '-q', '--verify', `refs/tags/${tag}^{commit}`], { cwd: repo, encoding: 'utf8' })
  const localTagSha = localTag.status === 0 ? localTag.stdout.trim() : null
  const d = decide({ sha, mainSha, publish, version, registryHas: registryHasVersion(registry, version), remoteTag, localTagSha })
  for (const note of d.notes) say(`  (${note})`)
  if (d.refusal) throw new Refusal(d.refusal)

  let changelog = ''
  try {
    changelog = git('show', `${sha}:CHANGELOG.md`)
  } catch {
    // no CHANGELOG.md: the check below refuses
  }
  if (!changelogHasVersion(changelog, version)) throw new Refusal(`CHANGELOG.md at ${sha.slice(0, 7)} has no "## ${version}" heading`)
  if (d.mode === 'tag-missing') {
    say(`Registry: already has ${version}, but tag ${tag} is not on origin. Building ${sha.slice(0, 7)} to see whether it is the commit that was published.`)
  } else {
    say(`Registry: no ${version} yet. CHANGELOG.md: has ## ${version}. Tag ${tag}: ${remoteTag === 'same' ? 'already on origin at this commit' : 'not on origin yet'}.`)
  }

  // 3. CI on the release commit.
  if (!onPath('gh')) {
    say('CI: not checked (gh is not installed).')
  } else {
    const where = ownerRepo(git('remote', 'get-url', 'origin').trim())
    if (!where) throw new Refusal('origin is not a github.com URL, so CI cannot be read')
    let problems
    try {
      const answer = run('gh', ['api', `repos/${where.owner}/${where.repo}/commits/${sha}/check-runs?per_page=100`])
      problems = checkRunsVerdict(JSON.parse(answer))
    } catch (e) {
      problems = [`could not read the check runs: ${lastLine(e.message)}`]
    }
    const outcome = ciOutcome(d, problems)
    if (outcome === 'pass') say('CI: every check run on the commit passed.')
    else if (outcome === 'refuse') throw new Refusal(`CI is not green on ${sha.slice(0, 7)}:\n  ${problems.join('\n  ')}`)
    else say(`CI (not enforced on a rehearsal):\n  ${problems.join('\n  ')}`)
  }

  // 4. The npm login, before anything is built.
  const whoami = spawnSync('npm', ['whoami', '--registry', REGISTRY], { encoding: 'utf8' })
  if (whoami.error || whoami.status !== 0) throw new Refusal('not logged in to npm: run `npm login`, then this again.')
  say(`npm: logged in as ${whoami.stdout.trim()}.`)

  // 5. Build and pack in a fresh folder that holds only the release commit.
  const dir = mkdtempSync(join(tmpdir(), 'dvitest-release-'))
  say(`Building in ${dir}`)
  run('tar', ['-x', '-C', dir], { input: run('git', ['archive', '--format=tar', sha], { cwd: repo, raw: true }) })
  run('npm', ['ci', '--no-audit', '--no-fund'], { cwd: dir })
  run('npm', ['run', 'build'], { cwd: dir })
  // --ignore-scripts: dist/ was just built, so prepack must not build it again; the publish uses the
  // same flag, so the bytes published are the bytes checked here.
  const pack = JSON.parse(run('npm', ['pack', '--dry-run', '--json', '--ignore-scripts'], { cwd: dir }))
  const packProblems = checkPackFiles(pack, { name: NAME, version })
  if (packProblems.length > 0) throw new Refusal(`the tarball is wrong:\n  ${packProblems.join('\n  ')}`)
  const [p] = pack
  say(`Packed ${NAME}@${version}: ${p.files.length} files, ${p.size} bytes (${p.unpackedSize} unpacked), shasum ${p.shasum}.`)

  const pushTag = () => {
    if (d.tagAction === 'none') return
    if (d.tagAction === 'create-and-push') git('tag', tag, sha)
    git('push', 'origin', `refs/tags/${tag}`)
    say(`Tag ${tag} pushed at ${sha.slice(0, 7)}.`)
  }

  // A release that stopped before its tag: tag it only when this commit is proven to be the published one.
  if (d.mode === 'tag-missing') {
    const r = recovery({ packument: registry, version, sha, packShasum: p.shasum })
    if (!r.proven) throw new Refusal(r.text)
    say(r.text)
    if (!publish) return 0
    if (!(await yes(`Tag ${tag} at ${sha.slice(0, 7)} and push it?`))) throw new Refusal('not tagged: the answer was not yes')
    pushTag()
    say(`Released ${NAME}@${version} from ${sha}: the registry had it, and tag ${tag} is now on origin.`)
    return 0
  }

  // What npm itself would send must be the pack checked above. A dry run of a prerelease needs a
  // dist-tag; --publish refuses a prerelease before this point.
  const publishArgs = ['publish', '--ignore-scripts', '--registry', REGISTRY]
  const dryTag = version.includes('-') ? ['--tag', 'rehearsal'] : []
  const wouldSend = JSON.parse(run('npm', [...publishArgs, '--dry-run', '--json', ...dryTag], { cwd: dir }))
  const sendProblems = checkPublishDryRun(wouldSend, NAME, p.shasum)
  if (sendProblems.length > 0) throw new Refusal(sendProblems.join('\n'))
  say('npm publish --dry-run: it would send the checked pack.')

  // 6. A dry run stops here.
  if (!publish) {
    say(`Dry run: nothing published. With --publish this would ask, run npm publish in ${dir}, tag ${tag} at ${sha.slice(0, 7)} and push the tag, then wait for the registry to list ${version}.`)
    return 0
  }

  // 7. Publish, tag, read the registry back.
  if (!(await yes(`Publish ${NAME}@${version} from ${sha.slice(0, 7)}?`))) throw new Refusal('not published: the answer was not yes')
  const published = spawnSync('npm', publishArgs, { cwd: dir, stdio: 'inherit' })
  if (published.error || published.status !== 0) {
    throw new Refusal(`npm publish failed (exit ${published.status}); no tag was made. If npm said E404 or E401, run \`npm whoami\` and \`npm login\`. If the version did reach the registry, run this again before main moves: it tags the commit when main still builds the published bytes.`)
  }

  let tagged = true
  try {
    pushTag()
  } catch (e) {
    tagged = false
    say(`The tag was not pushed: ${lastLine(e.message)}. Run this again to tag the release.`)
  }

  let verdict = 'missing'
  for (const start = Date.now(); Date.now() - start < POLL_FOR_MS; await new Promise((r) => setTimeout(r, POLL_MS))) {
    try {
      verdict = publishedVerdict(await packument(true), version, p.shasum)
    } catch (e) {
      verdict = e.message
    }
    if (verdict === 'ok' || verdict === 'no-bin' || verdict === 'shasum-mismatch') break
  }
  if (verdict !== 'ok') {
    throw new Refusal(`published, but the registry check did not pass (${verdict}): look at https://www.npmjs.com/package/${NAME}/v/${version}`)
  }
  if (!tagged) throw new Refusal(`published ${NAME}@${version} and the registry has it, but tag ${tag} is not on origin: run this again to tag it`)
  say(`Released ${NAME}@${version} from ${sha}: tag ${tag} on origin, and the registry lists it with bin dvitest and shasum ${p.shasum}.`)
  return 0
}

main(process.argv.slice(2)).then(
  (code) => process.exit(code),
  (e) => {
    console.error(e instanceof Refusal ? `release: ${e.message}` : e)
    process.exit(1)
  },
)
