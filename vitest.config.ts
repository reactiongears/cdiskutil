import react from '@vitejs/plugin-react';
import { defineConfig } from 'vitest/config';
import { aliases } from './vite.aliases';

export default defineConfig({
  test: {
    projects: [
      {
        resolve: { alias: aliases },
        test: {
          name: 'node',
          environment: 'node',
          include: ['src/{main,node,utility,lib,shared}/**/*.test.ts', 'tests/**/*.test.ts'],
          exclude: ['tests/renderer/**', '**/node_modules/**'],
        },
      },
      {
        plugins: [react()],
        resolve: { alias: aliases },
        test: {
          name: 'jsdom',
          environment: 'jsdom',
          include: ['src/renderer/**/*.test.{ts,tsx}', 'tests/renderer/**/*.test.{ts,tsx}'],
          setupFiles: ['tests/setup/renderer-setup.ts'],
        },
      },
    ],
    coverage: {
      provider: 'v8',
      include: ['src/**/*.{ts,tsx}'],
      exclude: ['src/**/__tests__/**', 'src/**/*.test.{ts,tsx}', 'src/**/index.ts'],
      reporter: ['text-summary', 'html'],
      // The safety policy gates every deletion: hold it to full branch coverage.
      thresholds: {
        'src/lib/safety/**': { branches: 100 },
        'src/lib/safety/evaluate-safety.ts': { lines: 100 },
      },
    },
  },
});
