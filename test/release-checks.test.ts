// Pins the decisions `npm run release` (scripts/release.mjs) makes before and after a publish.
// Each is a pure function over what git, npm, the registry or GitHub answered, so every cell
// feeds it a hand-made answer: no network, no git, no npm. Each refusal has a control that
// must pass, so a check that refuses everything is red too.
import { describe, expect, it } from 'vitest'
import {
  changelogHasVersion,
  checkPackFiles,
  checkRunsVerdict,
  ownerRepo,
  publishedVerdict,
  registryHasVersion,
  tagState,
} from '../scripts/release-checks.mjs'

const NAME = '@liveapp/dvitest'
const SHA = 'b8fa4e7cf78ee3f302afaca578671d25330c02d0'
const OTHER = 'b50239b183bb7fb97700e6d90a99ee8d0604df15'

function pack(paths: string[], over: Record<string, unknown> = {}) {
  return [
    {
      name: NAME,
      version: '0.2.1',
      size: 100,
      shasum: 'abc',
      files: paths.map((path) => ({ path, size: 1, mode: 420 })),
      ...over,
    },
  ]
}
const GOOD = ['LICENSE', 'README.md', 'package.json', 'dist/bin/dvitest.js', 'dist/src/index.js']

describe('the pack-file check', () => {
  const want = { name: NAME, version: '0.2.1' }

  it('control: a pack of dist/ plus README.md, LICENSE and package.json passes', () => {
    expect(checkPackFiles(pack(GOOD), want)).toEqual([])
  })
  it('refuses a pack without dist/bin/dvitest.js', () => {
    const problems = checkPackFiles(pack(GOOD.filter((p) => p !== 'dist/bin/dvitest.js')), want)
    expect(problems.join('\n')).toMatch(/dist\/bin\/dvitest\.js/)
  })
  it('refuses a file outside dist/ that is not README.md, LICENSE or package.json', () => {
    for (const stray of ['scripts/release.mjs', 'src/index.ts', 'CHANGELOG.md', 'distx/a.js', 'README.md.bak']) {
      const problems = checkPackFiles(pack([...GOOD, stray]), want)
      expect(problems.join('\n'), stray).toContain(stray)
    }
  })
  it('refuses a packed name or version other than the expected one', () => {
    expect(checkPackFiles(pack(GOOD, { name: 'dvitest' }), want).join('\n')).toMatch(/name/)
    expect(checkPackFiles(pack(GOOD, { version: '0.2.0' }), want).join('\n')).toMatch(/version/)
  })
  it('refuses a pack JSON that is not exactly one package', () => {
    expect(checkPackFiles([], want)).not.toEqual([])
    expect(checkPackFiles([...pack(GOOD), ...pack(GOOD)], want)).not.toEqual([])
  })
})

describe('the changelog check', () => {
  const log = '# Changelog\n\n## 0.2.1\n\n- a fix\n\n## 0.2.0\n\nRemote runs.\n'

  it('control: a `## <version>` heading passes, also with text after it', () => {
    expect(changelogHasVersion(log, '0.2.1')).toBe(true)
    expect(changelogHasVersion('## 0.2.1 (2026-12-03)\n', '0.2.1')).toBe(true)
    expect(changelogHasVersion('# C\r\n\r\n## 0.2.1-dev\r\n', '0.2.1-dev')).toBe(true)
  })
  it('refuses when no heading names the version', () => {
    expect(changelogHasVersion(log, '0.2.2')).toBe(false)
  })
  it('refuses a heading that only starts with the version, or is not a level-2 heading', () => {
    expect(changelogHasVersion('## 0.2.10\n', '0.2.1')).toBe(false)
    expect(changelogHasVersion('## 0.2.1-dev\n', '0.2.1')).toBe(false)
    expect(changelogHasVersion('### 0.2.1\n', '0.2.1')).toBe(false)
    expect(changelogHasVersion('- see 0.2.1\n', '0.2.1')).toBe(false)
  })
  it('reads the version as text, not as a pattern', () => {
    expect(changelogHasVersion('## 0x2x1\n', '0.2.1')).toBe(false)
  })
})

describe('the tag state', () => {
  it('absent when no ref is the tag', () => {
    expect(tagState('', 'v0.2.1', SHA)).toBe('absent')
    expect(tagState(`${OTHER}\trefs/tags/v0.2.1-rc\n${OTHER}\trefs/tags/v0.2.10\n`, 'v0.2.1', SHA)).toBe('absent')
  })
  it('control: same when the tag points at the release commit', () => {
    expect(tagState(`${OTHER}\trefs/tags/v0.1.0\n${SHA}\trefs/tags/v0.2.1\n`, 'v0.2.1', SHA)).toBe('same')
  })
  it('other when the tag points at another commit', () => {
    expect(tagState(`${OTHER}\trefs/tags/v0.2.1\n`, 'v0.2.1', SHA)).toBe('other')
  })
  it('an annotated tag is read by the commit it peels to', () => {
    const tagObject = '1111111111111111111111111111111111111111'
    expect(tagState(`${tagObject}\trefs/tags/v0.2.1\n${SHA}\trefs/tags/v0.2.1^{}\n`, 'v0.2.1', SHA)).toBe('same')
    expect(tagState(`${tagObject}\trefs/tags/v0.2.1\n${OTHER}\trefs/tags/v0.2.1^{}\n`, 'v0.2.1', SHA)).toBe('other')
  })
})

describe('the registry-has-version check', () => {
  it('control: a package the registry does not have (404) has no versions', () => {
    expect(registryHasVersion(null, '0.2.1')).toBe(false)
  })
  it('control: a packument without that version does not have it', () => {
    expect(registryHasVersion({ versions: { '0.2.0': {} }, time: { '0.2.0': 'x' } }, '0.2.1')).toBe(false)
  })
  it('has it when the version is listed', () => {
    expect(registryHasVersion({ versions: { '0.2.1': {} } }, '0.2.1')).toBe(true)
  })
  it('has it when the version was published and then unpublished (npm never takes it again)', () => {
    expect(registryHasVersion({ versions: {}, time: { '0.2.1': '2026-12-01T00:00:00Z' } }, '0.2.1')).toBe(true)
  })
})

describe('the check-runs verdict', () => {
  const run = (name: string, status: string, conclusion: string | null) => ({ name, status, conclusion })
  const resp = (runs: ReturnType<typeof run>[], total = runs.length) => ({ total_count: total, check_runs: runs })

  it('control: every run success or skipped passes', () => {
    expect(checkRunsVerdict(resp([run('a', 'completed', 'success'), run('b', 'completed', 'skipped')]))).toEqual([])
  })
  it('refuses a run that failed, was cancelled or is neutral, and names it', () => {
    for (const c of ['failure', 'cancelled', 'neutral', 'timed_out', 'action_required']) {
      const problems = checkRunsVerdict(resp([run('a', 'completed', 'success'), run('test (ubuntu)', 'completed', c)]))
      expect(problems.join('\n'), c).toContain('test (ubuntu)')
    }
  })
  it('refuses a run that has not finished, and says it is still running', () => {
    expect(checkRunsVerdict(resp([run('a', 'completed', 'success'), run('b', 'in_progress', null)]))).toEqual(['b: in_progress'])
    expect(checkRunsVerdict(resp([run('b', 'queued', null)]))).toEqual(['b: queued'])
  })
  it('refuses a commit with no check runs at all', () => {
    expect(checkRunsVerdict(resp([]))).not.toEqual([])
  })
  it('refuses when the answer lists fewer runs than it counts (a page it did not see)', () => {
    expect(checkRunsVerdict(resp([run('a', 'completed', 'success')], 31))).not.toEqual([])
  })
})

describe('the published verdict, read after the publish', () => {
  const ok = { versions: { '0.2.1': { bin: { dvitest: 'dist/bin/dvitest.js' }, dist: { shasum: 'abc' } } } }

  it('control: the version, with bin.dvitest and the packed shasum, is ok', () => {
    expect(publishedVerdict(ok, '0.2.1', 'abc')).toBe('ok')
  })
  it('missing while the registry does not list the version yet', () => {
    expect(publishedVerdict(null, '0.2.1', 'abc')).toBe('missing')
    expect(publishedVerdict({ versions: {} }, '0.2.1', 'abc')).toBe('missing')
  })
  it('no-bin when the version has no dvitest bin', () => {
    expect(publishedVerdict({ versions: { '0.2.1': { dist: { shasum: 'abc' } } } }, '0.2.1', 'abc')).toBe('no-bin')
    expect(publishedVerdict({ versions: { '0.2.1': { bin: { other: 'x' }, dist: { shasum: 'abc' } } } }, '0.2.1', 'abc')).toBe('no-bin')
  })
  it('shasum-mismatch when the registry holds other bytes than the ones packed here', () => {
    expect(publishedVerdict(ok, '0.2.1', 'def')).toBe('shasum-mismatch')
  })
})

describe('owner and repo from the origin URL', () => {
  it('reads the ssh, scp-like and https spellings', () => {
    for (const url of [
      'git@github.com:liveappbase/dvitest.git',
      'git@github.com:liveappbase/dvitest',
      'ssh://git@github.com/liveappbase/dvitest.git',
      'https://github.com/liveappbase/dvitest.git',
      'https://github.com/liveappbase/dvitest',
    ]) {
      expect(ownerRepo(url), url).toEqual({ owner: 'liveappbase', repo: 'dvitest' })
    }
  })
  it('null for a URL that is not on github.com', () => {
    expect(ownerRepo('git@example.com:liveappbase/dvitest.git')).toBeNull()
    expect(ownerRepo('/some/local/path')).toBeNull()
  })
})
