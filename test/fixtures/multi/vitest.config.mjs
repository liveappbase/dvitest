import { defineConfig } from 'vitest/config'

// A root config with projects that have their OWN config files (packages/a sets no pool,
// packages/b sets pool: 'threads') and one inline project. The test helper copies the basic
// fixture's setup-file.mjs next to this file.
export default defineConfig({
  test: {
    setupFiles: ['./setup-file.mjs'],
    projects: [
      'packages/*',
      { extends: true, test: { name: 'inline', include: ['inline/*.test.mjs'] } },
    ],
  },
})
