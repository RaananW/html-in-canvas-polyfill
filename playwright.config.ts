import { existsSync } from 'node:fs';
import { defineConfig, devices } from '@playwright/test';
import { NATIVE_FLAGS } from './tests/browser/helpers';

const PORT = Number(process.env.PORT ?? 4173);
// Chrome Canary with the full native API, for Underglass. Set CANARY_PATH
// elsewhere than macOS; the project is left out when Canary isn't found.
const CANARY = process.env.CANARY_PATH ?? '/Applications/Google Chrome Canary.app/Contents/MacOS/Google Chrome Canary';

export default defineConfig({
  testDir: 'tests/browser',
  fullyParallel: true,
  reporter: process.env.CI ? [['github'], ['html', { open: 'never' }]] : 'list',
  use: { baseURL: `http://localhost:${PORT}` },
  webServer: {
    command: 'node scripts/serve.mjs',
    url: `http://localhost:${PORT}/package.json`,
    reuseExistingServer: !process.env.CI,
    env: { PORT: String(PORT) },
  },
  projects: [
    {
      name: 'chromium',
      // Full Chromium: the default headless shell cannot present WebGPU canvases.
      use: { ...devices['Desktop Chrome'], channel: 'chromium', deviceScaleFactor: 2, launchOptions: { args: ['--enable-unsafe-webgpu'] } },
    },
    { name: 'webkit', use: { ...devices['Desktop Safari'], deviceScaleFactor: 2 } },
    { name: 'firefox', use: { ...devices['Desktop Firefox'] } },
    {
      // Native implementation, used as the conformance oracle.
      name: 'native',
      testMatch: /(conformance|gpu|jelly|native|perf|underglass|visual|wicg|worker)\.spec\.ts/,
      use: {
        ...devices['Desktop Chrome'],
        channel: 'chromium',
        deviceScaleFactor: 2,
        // NATIVE_FLAGS (tests/browser/helpers.ts) is empty once the bundled Chromium is 157 or later.
        launchOptions: { args: [...NATIVE_FLAGS, '--enable-unsafe-webgpu'] },
      },
    },
    ...(existsSync(CANARY)
      ? [
          {
            name: 'canary',
            testMatch: /(jelly|underglass|worker)\.spec\.ts/,
            use: {
              ...devices['Desktop Chrome'],
              deviceScaleFactor: 2,
              launchOptions: {
                executablePath: CANARY,
                args: [
                  '--enable-blink-features=CanvasDrawElement,ElementCanvasTransform',
                  '--enable-experimental-web-platform-features',
                  '--enable-unsafe-webgpu',
                ],
              },
            },
          },
        ]
      : []),
  ],
});
