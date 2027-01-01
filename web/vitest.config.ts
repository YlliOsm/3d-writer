import { realpathSync } from 'node:fs'
import { defineConfig } from 'vitest/config'
import react from '@vitejs/plugin-react'

export default defineConfig({
  plugins: [react()],
  define: {
    __APP_VERSION__: JSON.stringify('0.1.0-test'),
  },
  server: {
    fs: {
      // Worktree lane setups symlink ../node_modules to the main checkout;
      // the dev/transform fs allowlist resolves the symlink and must allow
      // that realpath too, or fontsource asset URLs are "Denied" during tests.
      allow: [new URL('.', import.meta.url).pathname, realpathSync(new URL('./node_modules', import.meta.url)).replace(/\/+$/, '')],
    },
  },
  test: {
    environment: 'jsdom',
    setupFiles: ['./src/test/setup.ts'],
    css: true,
    globals: true,
    // heavy font-maker scan/warp tests run 5-10s on CI hardware
    testTimeout: 20000,
    include: ['src/**/*.test.ts', 'src/**/*.test.tsx'],
    exclude: ['tests/**'],
  },
})
