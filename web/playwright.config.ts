import { defineConfig } from '@playwright/test'

/**
 * Smoke webServers (lane FX-F, VERIFY-T1 gap G1):
 *  - vite dev server on :4173 (page under test), pointed at the real backend;
 *  - the real TraceForge backend (uvicorn) on :8123 with a throwaway data dir
 *    so the smoke round-trip exercises genuine API persistence, not mocks.
 */
const BACKEND_URL = 'http://127.0.0.1:8123'

export default defineConfig({
  testDir: './tests/smoke',
  use: {
    baseURL: 'http://127.0.0.1:4173',
    browserName: 'chromium',
    headless: true,
  },
  webServer: [
    {
      command: 'VITE_API_URL=http://127.0.0.1:8123 npm run dev -- --host 127.0.0.1 --port 4173',
      url: 'http://127.0.0.1:4173',
      reuseExistingServer: !process.env.CI,
    },
    {
      command:
        'rm -rf /tmp/tf-pw-continue && env -u PYTHONPATH TRACEFORGE_DATA_DIR=/tmp/tf-pw-continue ' +
        'TRACEFORGE_CORS_ORIGINS=\'["http://127.0.0.1:4173","http://localhost:4173","http://localhost:5173"]\' ' +
        '../.venv/bin/python -m uvicorn traceforge.app:app --host 127.0.0.1 --port 8123',
      cwd: '../backend',
      url: `${BACKEND_URL}/healthz`,
      reuseExistingServer: !process.env.CI,
      timeout: 120_000,
    },
  ],
})
