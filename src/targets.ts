// `@liveapp/dvitest/targets`: this computer's machine file, read and checked with NO vitest import,
// for a tool outside a vitest run (a status command) to show which machines a run may go to.
export { machineFilePath, readMachineFile, TARGETS_FILE_ENV, type MachineFile } from './remote/machine.js'
export type { Target } from './remote/types.js'
