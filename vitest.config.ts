import { configDefaults, defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    projects: [
      { test: { name: 'node', exclude: [...configDefaults.exclude, 'packages/worker/**'] } },
      'packages/worker/vitest.config.ts',
    ],
  },
});
