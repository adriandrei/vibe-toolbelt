import { defineConfig, devices } from '@playwright/test';

// The tests have their own port, so they never reuse (and silently test) whatever
// is running on Vite's default 5173. Override it with TEST_PORT=1234 npm test.
const PORT = Number(process.env.TEST_PORT) || 5273;
const BASE_URL = `http://localhost:${PORT}`;

export default defineConfig({
    testDir: './tests',
    fullyParallel: true,
    // CI gates the deploy on this suite, so one retry keeps a single flaky run from
    // blocking it. Tests are independent; four workers run the suite in ~4 minutes.
    retries: process.env.CI ? 1 : 0,
    workers: process.env.CI ? 2 : 4,
    reporter: process.env.CI ? [['github'], ['html', { open: 'never' }]] : 'html',
    timeout: 30000, // 30 second timeout for all tests
    use: {
        baseURL: BASE_URL,
        trace: 'on-first-retry',
        viewport: { width: 1280, height: 720 },
    },
    projects: [
        {
            name: 'chromium',
            use: { ...devices['Desktop Chrome'] },
        },
    ],
    // Starts a dev server on the test port, or reuses one already running there
    webServer: {
        command: `npm run dev -- --port ${PORT} --strictPort`,
        url: BASE_URL,
        reuseExistingServer: !process.env.CI,
    },
});
