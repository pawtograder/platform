import { defineConfig, devices } from "@playwright/test";

/**
 * Group splits and merges against staging, with real GitHub and Forgejo repositories (#1278, Tier 4).
 *
 * Run it through scripts/validate-group-repo-transitions-staging.sh, which checks the target, loads the secrets and
 * always cleans up. The default config ignores this directory.
 */
export default defineConfig({
  testDir: "./tests/e2e/staging-group-transitions",
  // Playwright empties this directory when it starts, so it can't be the one that holds the run's manifest.
  outputDir: process.env.STAGING_E2E_OUTPUT_DIR || "test-results/staging-group-transitions-artifacts",
  fullyParallel: false,
  workers: 1,
  retries: 0,
  timeout: 600_000,
  expect: { timeout: 60_000 },
  reporter: [
    ["list"],
    [
      "html",
      {
        outputFolder: process.env.STAGING_E2E_REPORT_DIR || "playwright-report-staging-group-transitions",
        open: "never"
      }
    ],
    [
      "json",
      { outputFile: process.env.STAGING_E2E_JSON_REPORT || "test-results/staging-group-transitions-results.json" }
    ]
  ],
  use: {
    baseURL: process.env.STAGING_APP_URL || "https://staging.pawtograder.net",
    // The scenarios have long limits, for Actions runs. A control that isn't there should fail long before those.
    actionTimeout: 60_000,
    timezoneId: "America/New_York",
    screenshot: "only-on-failure",
    trace: "retain-on-failure"
  },
  projects: [{ name: "chromium", use: { ...devices["Desktop Chrome"] } }]
});
