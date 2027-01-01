import { defineConfig, devices } from "@playwright/test";

/**
 * Read environment variables from file.
 * https://github.com/motdotla/dotenv
 */
// import dotenv from 'dotenv';
// import path from 'path';
// dotenv.config({ path: path.resolve(__dirname, '.env') });

/**
 * Pure DB / RPC / Edge-Function / webhook specs that never open a browser page or context.
 * They run once (browserless) under the `chromium` project and are excluded from `webkit` so CI
 * doesn't execute ~860 identical Postgres/API tests twice. Guarded by
 * `tests/unit/playwright-webkit-ignore.test.ts` so no browser test can be listed here by accident.
 */
export const NON_BROWSER_TEST_PATTERNS = [
  "**/*-db.spec.ts",
  "**/*-rpc.spec.ts",
  "**/assessment-types.spec.ts",
  "**/assignments-placeholder-flag.test.tsx",
  "**/auto-apply-late-tokens.test.tsx",
  "**/bulk-invite-import.test.tsx",
  "**/dashboard-active-submission-score.spec.ts",
  "**/deployment-status-webhook.test.tsx",
  "**/deployments-ingestion.test.tsx",
  "**/discord-check-bot-installation.test.tsx",
  "**/discord-enrollment.test.tsx",
  "**/discord-guild-claim.test.tsx",
  "**/enrollment-dedup.test.tsx",
  "**/exam-finalize-provider-retry.spec.ts",
  "**/exam-scan-authorization.spec.ts",
  "**/fork-from-prior-assignment.test.tsx",
  "**/github-check-app-installation.test.tsx",
  "**/llm-hint-rate-limit.spec.ts",
  "**/llm-hint.test.tsx",
  "**/no-repo-submission-flow.test.tsx",
  "**/no-submission-manual-grading.test.tsx",
  "**/pr-base-tree-cache.test.tsx",
  "**/pr-link-confirm.test.tsx",
  "**/pr-submission-mode.test.tsx",
  "**/pr-submission-surfaces.test.tsx",
  "**/pr-webhook-ingest.test.tsx",
  "**/push-no-autograder.test.tsx",
  "**/regrade-deadline.test.tsx",
  "**/regrade-unapplied-and-dangling.test.tsx",
  "**/repo-config-enqueue.spec.ts",
  "**/rubric-dashboard-view.spec.ts",
  "**/rubric-report-stats.spec.ts",
  "**/sis-import.test.tsx",
  "**/student-summary-unreleased-score.spec.ts",
  "**/submission-review-completion-policy.spec.ts",
  "**/suggested-due-date-advisory.spec.ts",
  "**/table-controller-refused-writes.spec.ts"
];

/**
 * Browser specs that change a row of `system_settings`, which every project and worker of a run shares. They are left out of
 * `webkit`, so that one file in one project changes the setting and puts it back. Guarded by
 * `tests/unit/playwright-webkit-ignore.test.ts`.
 */
export const SHARED_SETTING_TEST_PATTERNS = ["**/group-repo-transitions.spec.ts"];

const DEFAULT_TEST_IGNORE = [
  "**/lti/**",
  "**/*.canvas.spec.ts",
  "**/sso/**",
  "**/*.forgejo-coder.spec.ts",
  "**/*.vision.spec.ts",
  // These push to real repositories on staging. scripts/validate-group-repo-transitions-staging.sh runs them.
  "**/staging-group-transitions/**"
];

/**
 * See https://playwright.dev/docs/test-configuration.
 */
export default defineConfig({
  testDir: "./tests/e2e",
  /* The Canvas LTI 1.3 suite is heavy (boots a full Canvas LMS) and runs in its
     own selectively-triggered CI lane via playwright.canvas.config.ts. Keep it
     out of the default/per-PR E2E run. The *.vision.spec.ts suites call the real
     Google Vision + Gemini APIs and run in exam-vision-e2e.yml via
     playwright.vision.config.ts. */
  testIgnore: DEFAULT_TEST_IGNORE,
  /* One-time gate before any worker spawns: probe PostgREST until its
     schema cache is loaded. Deployed previews don't admit traffic until
     this finishes, so test setup never races a partial cache. See
     tests/wait-for-schema-cache.ts for the why. Local `supabase start`
     paths short-circuit when SUPABASE_SERVICE_ROLE_KEY is unset. */
  globalSetup: "./tests/wait-for-schema-cache.ts",
  /* Under BUG_REPORT_TRACE=1 (the bug reporter's taint trace), merge each worker's findings into
     lib/bugReport/generated/ and print the check results. See tests/e2e/bugReport/traceFixture.ts. */
  globalTeardown:
    process.env.BUG_REPORT_TRACE === "1" || process.env.BUG_REPORT_TRACE === "true"
      ? "./tests/e2e/bugReport/traceTeardown.ts"
      : undefined,
  /* Run tests in files in parallel */
  fullyParallel: false,
  /* Fail the build on CI if you accidentally left test.only in the source code. */
  forbidOnly: !!process.env.CI,
  /* Retry on CI only */
  retries: process.env.CI ? 2 : 0,
  /* On CI, stop the run once 25 tests have failed (after their retries). A badly broken branch then
     fails early, instead of running into the job's time limit while it retries every failing test.
     0 means no limit. */
  maxFailures: process.env.CI ? 25 : 0,
  /* Opt out of parallel tests on CI. PLAYWRIGHT_WORKERS lets shard workflows match
     worker concurrency to the runner's CPU allocation (e.g. 4 on smaller WebKit pods). */
  workers: process.env.PLAYWRIGHT_WORKERS
    ? Number.parseInt(process.env.PLAYWRIGHT_WORKERS, 10)
    : process.env.CI
      ? 6
      : 4,

  timeout: 60_000,

  reporter: [
    // Use "dot" reporter on CI, "list" otherwise (Playwright default).
    process.env.CI ? ["dot"] : ["list"],
    // Add Argos reporter.
    [
      "@argos-ci/playwright/reporter",
      {
        // Upload to Argos on CI only.
        uploadToArgos: !!process.env.CI,

        // Deliberately NOT `ignoreUploadFailures: true`. Swallowing an upload
        // error would make a failed upload indistinguishable from a passing
        // run: `e2e-local` goes green having compared no screenshots, and
        // `argos/platform` — a required context — is never reported at all,
        // so the PR parks at "Expected — Waiting for status" with the reason
        // buried in a 75-minute log. A missing visual check is not a passing
        // one, and the loud failure is what says so. The canvas lane
        // (playwright.canvas.config.ts) keeps the same behaviour; the two
        // must not diverge in failure semantics.

        // Set your Argos token (required if not using GitHub Actions).
        // Empty string is falsy, and the SDK's getAuthToken does `if (token)
        // return token` before falling through to the tokenless path — so
        // leaving this unset is what selects tokenless on CI.
        token: process.env.ARGOS_TOKEN || ""
      }
    ],
    // Add built-in HTML reporter to save traces for later upload.
    [
      "html",
      {
        outputFolder: "playwright-report",
        open: "never"
      }
    ]
  ],
  /* Shared settings for all the projects below. See https://playwright.dev/docs/api/class-testoptions. */
  use: {
    /* Base URL to use in actions like `await page.goto('/')`. */
    // baseURL: 'https://nix.dev.pawtograder.net',
    baseURL: process.env.BASE_URL || "http://localhost:3000",

    /* Pin the browser to the seeded courses' zone (America/New_York). Without it the browser
       uses the runner's zone, the header shows "Course Time Zone (EDT|EST)", and every DST
       switch changes ~60 Argos screenshots at once (Nov 1 2026). */
    timezoneId: "America/New_York",
    screenshot: "only-on-failure",

    /* Collect trace when retrying the failed test. See https://playwright.dev/docs/trace-viewer */
    /* "on" was filling tmpfs and OOM-killing the CI runner — every test wrote
       a multi-MB trace. "on-first-retry" only captures for the retry flow. */
    trace: "on-first-retry"
  },
  expect: {
    timeout: 20_000
  },

  /* Configure projects for major browsers */
  projects: [
    {
      name: "chromium",
      use: { ...devices["Desktop Chrome"] }
    },

    // {
    //   name: 'firefox',
    //   use: { ...devices['Desktop Firefox'] },
    // },

    {
      name: "webkit",
      // Project-level testIgnore replaces the top-level testIgnore, so include DEFAULT_TEST_IGNORE.
      testIgnore: [...DEFAULT_TEST_IGNORE, ...NON_BROWSER_TEST_PATTERNS, ...SHARED_SETTING_TEST_PATTERNS],
      use: { ...devices["Desktop Safari"] }
    }

    /* Test against mobile viewports. */
    // {
    //   name: 'Mobile Chrome',
    //   use: { ...devices['Pixel 5'] },
    // },
    // {
    //   name: 'Mobile Safari',
    //   use: { ...devices['iPhone 12'] },
    // },

    /* Test against branded browsers. */
    // {
    //   name: 'Microsoft Edge',
    //   use: { ...devices['Desktop Edge'], channel: 'msedge' },
    // },
    // {
    //   name: 'Google Chrome',
    //   use: { ...devices['Desktop Chrome'], channel: 'chrome' },
    // },
  ]

  /* Run your local dev server before starting the tests */
  // webServer: {
  //   command: 'npm run start',
  //   url: 'http://localhost:3000',
  //   reuseExistingServer: !process.env.CI,
  // },
});
