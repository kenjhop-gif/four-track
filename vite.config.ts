import { defineConfig } from 'vitest/config';

export default defineConfig({
  base: './', // works at any address, including a GitHub Pages sub-folder
  worker: { format: 'es' },
  build: { target: 'es2022' },
  test: { include: ['tests/unit/**/*.test.ts'] },
});
