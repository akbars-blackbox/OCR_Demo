import { defineConfig } from 'vitest/config';
import react from '@vitejs/plugin-react';

export default defineConfig({
  plugins: [react()],
  test: {
    environment: 'jsdom',
    globals: false,
    include: ['tests/**/*.test.{ts,tsx}'],
    // Each seeded bug is reproduced in isolation; a shared environment would
    // let one bug's module state leak into another's reproduction.
    isolate: true,
    reporters: ['default'],
  },
});
