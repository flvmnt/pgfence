import { defineConfig } from 'vitest/config';

// Git sets GIT_DIR and similar variables for its hooks. The tests run git in temporary repositories,
// so with these variables a test run from the pre-push hook would change this repository instead.
for (const name of Object.keys(process.env)) {
  if (name.startsWith('GIT_')) delete process.env[name];
}

export default defineConfig({
  test: {
    include: ['tests/**/*.test.ts'],
    exclude: ['website/**', 'node_modules/**', 'dist/**', '.git/**', '.idea/**', 'tests/cloud/**', 'tests/agent/**'],
    testTimeout: 15000,
  },
});
