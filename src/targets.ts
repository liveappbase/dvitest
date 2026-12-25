// The `./targets` export: this computer's machine file, read and checked with NO vitest import,
// for a tool outside a vitest run (a status command) to show which machines a run may go to.
export { limitsFilePath, machineFilePath, machineLimits, readLimitsFile, readMachineFile, TARGETS_FILE_ENV, type LimitsFile, type MachineFile } from './remote/machine.js'
export { targetStates, type TargetHealth, type TargetState } from './remote/health.js'
export type { Target } from './remote/types.js'
