import { defineProject } from 'vitest/config'

export default defineProject({
  test: { name: 'b', pool: 'threads', setupFiles: ['../../setup-file.mjs'] },
})
