#!/usr/bin/env node
// npm run release                 check origin/main and build its tarball; publish nothing
// npm run release -- --publish    the same, then ask, publish, tag and read the registry back
//
// The release commit is origin/main after a fetch, never the working tree or the current branch:
// the build runs in a fresh temp folder filled by `git archive`, so nothing local (a stale dist/,
// an uncommitted file) can reach the tarball. The decisions are in release-checks.mjs.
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
  checkRunsVerdict,
  ownerRepo,
  publishedVerdict,
  registryHasVersion,
  tagState,
} from './release-checks.mjs'

const NAME = '@liveapp/dvitest'
const REGISTRY_URL = 'https://registry.npmjs.org/@liveapp%2fdvitest'
const MAIN = 'origin/main'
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

async function main(argv) {
  const unknown = argv.filter((a) => a !== '--publish')
  if (unknown.length > 0) throw new Refusal(`unknown argument ${unknown[0]}; the only one is --publish`)
  const publish = argv.includes('--publish')

  // 1. The release commit.
  const here = fileURLToPath(new URL('..', import.meta.url))
  const repo = run('git', ['rev-parse', '--show-toplevel'], { cwd: here }).trim()
  const git = (...args) => run('git', args, { cwd: repo })
  git('fetch', '--quiet', 'origin')
  const ref = process.env.RELEASE_REF || MAIN
  const sha = git('rev-parse', '--verify', `${ref}^{commit}`).trim()
  const mainSha = git('rev-parse', '--verify', `${MAIN}^{commit}`).trim()
  const onMain = sha === mainSha
  say(`Release commit: ${sha} ${git('log', '-1', '--format=%s', sha).trim()}`)
  if (!onMain) {
    say(`  (from ${ref}, not ${MAIN}: a rehearsal, so CI is not enforced and --publish is refused)`)
    if (publish) throw new Refusal(`--publish releases ${MAIN} only, and ${ref} is another commit`)
  }

  // 2. The version: new to the registry, in the changelog, its tag free or already here.
  const pkg = JSON.parse(git('show', `${sha}:package.json`))
  if (pkg.name !== NAME) throw new Refusal(`package.json at ${sha.slice(0, 7)} names ${pkg.name}, not ${NAME}`)
  const version = String(pkg.version)
  if (!/^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$/.test(version)) throw new Refusal(`version ${version} is not a plain semver version`)
  const tag = `v${version}`
  say(`Version: ${version}`)

  if (registryHasVersion(await packument(false), version)) {
    throw new Refusal(`the registry already has ${version}. Bump the version in package.json and CHANGELOG.md, merge that, then run this again.`)
  }
  let changelog = ''
  try {
    changelog = git('show', `${sha}:CHANGELOG.md`)
  } catch {
    // no CHANGELOG.md: the check below refuses
  }
  if (!changelogHasVersion(changelog, version)) throw new Refusal(`CHANGELOG.md at ${sha.slice(0, 7)} has no "## ${version}" heading`)

  const remoteTag = tagState(git('ls-remote', '--tags', 'origin'), tag, sha)
  if (remoteTag === 'other') throw new Refusal(`tag ${tag} on origin points at another commit than ${sha.slice(0, 7)}`)
  const localTag = spawnSync('git', ['rev-parse', '-q', '--verify', `refs/tags/${tag}^{commit}`], { cwd: repo, encoding: 'utf8' })
  const localTagSha = localTag.status === 0 ? localTag.stdout.trim() : null
  if (localTagSha !== null && localTagSha !== sha) throw new Refusal(`the local tag ${tag} points at ${localTagSha.slice(0, 7)}, not ${sha.slice(0, 7)}`)
  say(`Registry: no ${version} yet. CHANGELOG.md: has ## ${version}. Tag ${tag}: ${remoteTag === 'same' ? 'already on origin at this commit' : 'not on origin yet'}.`)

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
    if (problems.length === 0) say('CI: every check run on the commit passed.')
    else if (onMain) throw new Refusal(`CI is not green on ${sha.slice(0, 7)}:\n  ${problems.join('\n  ')}`)
    else say(`CI (not enforced off ${MAIN}):\n  ${problems.join('\n  ')}`)
  }

  // 4. The npm login, before anything is built.
  const whoami = spawnSync('npm', ['whoami'], { encoding: 'utf8' })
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

  // 6. A dry run stops here.
  if (!publish) {
    say(`Dry run: nothing published. With --publish this would ask, run npm publish in ${dir}, tag ${tag} at ${sha.slice(0, 7)} and push the tag, then wait for the registry to list ${version}.`)
    return 0
  }

  // 7. Publish, tag, read the registry back.
  if (!process.stdin.isTTY) throw new Refusal('--publish asks for a yes on a terminal, and stdin is not one')
  const rl = createInterface({ input: process.stdin, output: process.stdout })
  const answer = await rl.question(`Publish ${NAME}@${version} from ${sha.slice(0, 7)}? [y/N] `)
  rl.close()
  if (!/^y(es)?$/i.test(answer.trim())) throw new Refusal('not published: the answer was not yes')

  const published = spawnSync('npm', ['publish', '--ignore-scripts'], { cwd: dir, stdio: 'inherit' })
  if (published.error || published.status !== 0) {
    throw new Refusal(`npm publish failed (exit ${published.status}); no tag was made. If npm said E404 or E401, run \`npm whoami\` and \`npm login\`.`)
  }

  let tagged = remoteTag === 'same'
  if (!tagged) {
    try {
      if (localTagSha === null) git('tag', tag, sha)
      git('push', 'origin', `refs/tags/${tag}`)
      tagged = true
      say(`Tag ${tag} pushed at ${sha.slice(0, 7)}.`)
    } catch (e) {
      say(`The tag was not pushed: ${lastLine(e.message)}. Push it by hand: git push origin refs/tags/${tag}`)
    }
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
  if (!tagged) throw new Refusal(`published ${NAME}@${version} and the registry has it, but tag ${tag} is not on origin`)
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
