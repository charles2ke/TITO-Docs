import { defineConfig, devices } from '@playwright/test';
import config from './playwright.config.ts';

// Takes the README's screenshots (docs/screenshots/) with `npm run screenshots`, on the same kind of fresh server as the end-to-end tests.
export default defineConfig({
  ...config,
  retries: 0,
  reporter: [['list']],
  projects: [
    { name: 'setup', testMatch: /\.setup\.ts$/ },
    {
      name: 'screenshots',
      testMatch: 'readme-screenshots.ts',
      use: {
        ...devices['Desktop Chrome'],
        storageState: 'e2e/.auth/maria.json',
        viewport: { width: 1280, height: 900 },
        deviceScaleFactor: 2,
      },
      dependencies: ['setup'],
    },
  ],
});
