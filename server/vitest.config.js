import { defineConfig } from 'vitest/config';

export default defineConfig({
  // Client components use the React 17+ automatic JSX runtime in Vite; mirror
  // that when Vitest imports them from server tests.
  esbuild: {
    jsx: 'automatic',
  },
  test: {
    environment: 'node',
    testTimeout: 30000,
    hookTimeout: 30000,
  },
});
