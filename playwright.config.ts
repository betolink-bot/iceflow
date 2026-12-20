import { defineConfig, devices } from '@playwright/test';

/**
 * GPU smoke test against the real production bundle.
 *
 * Vite preview serves `dist/` exactly as GitHub Pages would (including the
 * `/iceflow/` base path), so the test exercises the shipped code, not the dev
 * server. Chromium runs WebGL2 on SwiftShader (software rasterizer): that is
 * how this works on a GPU-less sandbox and on GitHub Actions runners.
 */
export default defineConfig({
  testDir: './tests',
  fullyParallel: false,
  forbidOnly: !!process.env.CI,
  retries: 0,
  timeout: 90_000,
  expect: { timeout: 15_000 },
  reporter: process.env.CI ? [['list'], ['html', { open: 'never' }]] : 'list',
  use: {
    baseURL: 'http://localhost:4173/iceflow/',
    trace: 'retain-on-failure',
    video: 'off',
  },
  webServer: {
    // Build + serve the production bundle: the GPU path is exercised as it
    // ships. 120 s covers the type-check, the bundle and a cold start.
    command: 'npm run build && npm run preview -- --port 4173',
    url: 'http://localhost:4173/iceflow/',
    reuseExistingServer: !process.env.CI,
    timeout: 120_000,
  },
  projects: [
    {
      name: 'chromium-swiftshader',
      use: {
        ...devices['Desktop Chrome'],
        headless: true,
        // Headless Chromium with WebGL2 forced onto ANGLE/SwiftShader, so the
        // test runs without a GPU (CI runners, sandboxes).
        launchOptions: {
          args: [
            '--use-gl=angle',
            '--use-angle=swiftshader',
            '--enable-unsafe-swiftshader',
            '--ignore-gpu-blocklist',
          ],
        },
      },
    },
  ],
});
