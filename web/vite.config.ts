import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'
import packageJson from './package.json'
import { realpathSync } from 'node:fs'

// https://vite.dev/config/
export default defineConfig({
  base: process.env.VITE_BASE_PATH ?? '/',
  plugins: [react()],
  define: {
    __APP_VERSION__: JSON.stringify(packageJson.version),
  },
  server: {
    fs: {
      // Worktree lane setups symlink ../node_modules to the main checkout;
      // the dev fs allowlist resolves the symlink and must allow that
      // realpath too, or fontsource asset URLs are "Denied"/403 in dev + e2e.
      allow: [new URL('.', import.meta.url).pathname, realpathSync(new URL('./node_modules', import.meta.url)).replace(/\/+$/, '')],
    },
  },
})
