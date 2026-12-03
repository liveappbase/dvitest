// Types for release-checks.mjs (a plain node script, so the tests can type-check against it).

export interface PackEntry {
  name: string
  version: string
  size: number
  shasum: string
  files: { path: string }[]
}

export interface Packument {
  versions?: Record<string, { bin?: Record<string, string>; dist?: { shasum?: string } }>
  time?: Record<string, string>
}

export interface CheckRuns {
  total_count: number
  check_runs: { name: string; status: string; conclusion: string | null }[]
}

export function checkPackFiles(pack: PackEntry[], want: { name: string; version: string }): string[]
export function changelogHasVersion(changelog: string, version: string): boolean
export function tagState(lsRemote: string, tag: string, sha: string): 'absent' | 'same' | 'other'
export function registryHasVersion(packument: Packument | null, version: string): boolean
export function checkRunsVerdict(response: CheckRuns): string[]
export function publishedVerdict(
  packument: Packument | null,
  version: string,
  shasum: string,
): 'ok' | 'missing' | 'no-bin' | 'shasum-mismatch'
export function ownerRepo(url: string): { owner: string; repo: string } | null

export interface Decision {
  refusal: string | null
  mode: 'new' | 'tag-missing'
  onMain: boolean
  enforceCi: boolean
  tagAction: 'none' | 'push' | 'create-and-push'
  notes: string[]
}
export function decide(facts: {
  sha: string
  mainSha: string
  publish: boolean
  version: string
  registryHas: boolean
  remoteTag: 'absent' | 'same' | 'other'
  localTagSha: string | null
}): Decision
export function ciOutcome(decision: { enforceCi: boolean }, problems: string[]): 'pass' | 'refuse' | 'warn'
export function recovery(facts: {
  packument: Packument | null
  version: string
  sha: string
  packShasum: string
}): { proven: boolean; text: string }
export function checkPublishDryRun(answer: Record<string, { shasum?: string }>, name: string, packShasum: string): string[]
