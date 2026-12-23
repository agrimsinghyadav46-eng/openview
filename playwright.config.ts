const BASE_URL = process.env.E2E_BASE_URL || 'http://127.0.0.1:3101';

const config = {
  testDir: './tests/e2e',
  testMatch: /.*\.spec\.ts/,
  fullyParallel: false,
  forbidOnly: Boolean(process.env.CI),
  retries: process.env.CI ? 2 : 0,
  workers: 1,
  timeout: 60_000,
  expect: {
    timeout: 15_000,
  },
  reporter: process.env.CI
    ? [['html', { open: 'never' }], ['list']]
    : [['list']],
  use: {
    baseURL: BASE_URL,
    trace: 'on-first-retry',
    screenshot: 'only-on-failure',
    video: 'retain-on-failure',
    viewport: { width: 1440, height: 900 },
    actionTimeout: 15_000,
    navigationTimeout: 30_000,
  },
  projects: [
    { name: 'dark-1440', metadata: { theme: 'dark' }, use: { browserName: 'chromium', viewport: { width: 1440, height: 900 } } },
    { name: 'light-1440', metadata: { theme: 'light' }, use: { browserName: 'chromium', viewport: { width: 1440, height: 900 } } },
    { name: 'dark-1280', metadata: { theme: 'dark' }, use: { browserName: 'chromium', viewport: { width: 1280, height: 800 } } },
    { name: 'light-1280', metadata: { theme: 'light' }, use: { browserName: 'chromium', viewport: { width: 1280, height: 800 } } },
  ],
  webServer: process.env.E2E_SKIP_WEBSERVER
    ? undefined
    : {
        command: 'node dist-server/server.mjs',
        url: `${BASE_URL}/healthz`,
        reuseExistingServer: !process.env.CI,
        timeout: 90_000,
        env: {
          PORT: '3101',
          NODE_ENV: 'production',
          PGLITE_MEMORY: 'true',
          AUTH_RATE_LIMIT_MAX: '2000',
          MASTER_ENCRYPTION_KEY:
            '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef',
        },
      },
};

export default config;


