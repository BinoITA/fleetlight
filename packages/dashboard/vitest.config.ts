import { defineConfig } from 'vitest/config';
import path from 'path';

export default defineConfig({
  test: {
    include: ['src/**/*.test.ts'],
    // Tests are pure-function focused for now — no jsdom, no DB.
    environment: 'node',
  },
  resolve: {
    alias: { '@': path.join(__dirname, 'src') },
  },
});
