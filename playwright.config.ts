import { defineConfig } from '@playwright/test';

// Set LIVE_URL to test a published copy instead of a local one.
const live = process.env.LIVE_URL;
const proxy = live && process.env.HTTPS_PROXY;

// Runs against the production build, because worklets can work in dev and fail when built.
export default defineConfig({
  testDir: 'tests/e2e',
  timeout: 240_000,
  fullyParallel: true,
  workers: 3,
  use: {
    baseURL: live ?? 'http://localhost:4173',
    ...(proxy ? { proxy: { server: proxy } } : {}),
    viewport: { width: 412, height: 860 },
    launchOptions: {
      executablePath: process.env.CHROME_PATH || undefined,
      args: [
        '--use-fake-ui-for-media-stream',
        '--use-fake-device-for-media-stream',
        '--autoplay-policy=user-gesture-required',
      ],
    },
  },
  webServer: live ? undefined : { command: 'npm run preview -- --port 4173 --strictPort', port: 4173, reuseExistingServer: false },
});
