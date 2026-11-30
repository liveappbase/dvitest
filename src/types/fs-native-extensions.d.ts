// Types for `fs-native-extensions`, which ships JavaScript with no declarations. Only the two
// calls dvitest uses are declared. Both are synchronous and take an open file descriptor.
declare module 'fs-native-extensions' {
  /** Take an exclusive advisory lock on `fd` without blocking. False: another holder has it. */
  export function tryLock(fd: number, offset?: number, length?: number, opts?: { shared?: boolean }): boolean
  /** Drop the lock. Closing our own descriptor is not enough when a child shares it. */
  export function unlock(fd: number, offset?: number, length?: number): void
  const _default: { tryLock: typeof tryLock; unlock: typeof unlock }
  export default _default
}
