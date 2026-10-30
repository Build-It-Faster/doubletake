import { defineConfig } from '@playwright/test';
export default defineConfig({
  testDir: './tests/e2e', timeout: 120000, workers: 1, fullyParallel: false,
  reporter: 'list',
  use: { baseURL: 'http://localhost:3000', permissions: ['camera', 'microphone'], viewport: { width: 1440, height: 1000 }, launchOptions: { args: ['--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream', '--autoplay-policy=no-user-gesture-required', '--no-sandbox'] } },
  webServer: { command: 'bun run start', url: 'http://localhost:3000/api/health', reuseExistingServer: !process.env.CI, timeout: 15000 },
});
