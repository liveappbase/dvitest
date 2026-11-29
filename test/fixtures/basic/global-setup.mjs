import { appendFileSync } from 'node:fs'

// Runs once in the main vitest process. DVT_OPEN_HANDLE leaves a timer open in that
// process, so the run only ends if the CLI calls ctx.exit() as vitest's own CLI does.
export default function () {
  if (process.env.DVT_GS) appendFileSync(process.env.DVT_GS, `globalSetup\n`)
  if (process.env.DVT_OPEN_HANDLE === '1') setInterval(() => {}, 1000)
}
