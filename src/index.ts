import type { PoolRunnerInitializer } from 'vitest/node'

export type DvitestWorker = 'forks' | 'threads'
export interface DvitestOptions {
  worker?: DvitestWorker
}

export function dvitest(_opts: DvitestOptions = {}): PoolRunnerInitializer | DvitestWorker {
  throw new Error('dvitest: not implemented')
}
