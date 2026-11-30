// dvitest's plugin puts this globalSetup FIRST. It marks that a globalSetup has run, so the queue
// can check at admission that vitest called its hooks in the order the queue relies on: the
// admission before any globalSetup (see plugin.ts, GLOBAL_SETUP_MARK: the same registered symbol).
export default function (): void {
  ;(globalThis as unknown as Record<symbol, unknown>)[Symbol.for('dvitest.globalSetupRan')] = true
}
