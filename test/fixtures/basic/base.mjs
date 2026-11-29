// The options every fixture config shares. The test helper writes the config file itself
// (with or without dvitest) into a fresh temp copy of this folder, so a run never changes
// the folder in the repo.
export const base = {
  include: ['tests/**/*.test.mjs'],
  globalSetup: ['./global-setup.mjs'],
  setupFiles: ['./setup-file.mjs'],
}
