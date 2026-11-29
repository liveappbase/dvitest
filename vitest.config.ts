import { defineConfig } from 'vitest/config'

// dvitest's own tests. Each cell spawns a fixture run as a child process, so keep the
// number of files run at once small: the cells are process-heavy, not CPU-heavy.
export default defineConfig({
  test: {
    include: ['test/**/*.test.ts'],
    maxWorkers: 2,
    testTimeout: 120_000,
    hookTimeout: 60_000,
  },
})
