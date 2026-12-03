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
