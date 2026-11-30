import { appendFileSync } from 'node:fs'

// The user's own globalSetup. DVT_GS_TS gets the time it ran (epoch ms), so a cell can compare
// it with the time of the admission.
export default function () {
  if (process.env.DVT_GS_TS) appendFileSync(process.env.DVT_GS_TS, `${Date.now()}\n`)
}
