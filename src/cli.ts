import { dvitest } from './index.js'

export interface CliDeps {
  pool: typeof dvitest
}

export async function runCli(_argv: string[], _deps: CliDeps = { pool: dvitest }): Promise<void> {
  throw new Error('dvitest run: not implemented')
}
