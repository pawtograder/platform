import fs from "node:fs";
import path from "node:path";
import config, { NON_BROWSER_TEST_PATTERNS, SHARED_SETTING_TEST_PATTERNS } from "@/playwright.config";

const E2E_DIR = path.join(process.cwd(), "tests/e2e");

function listSpecFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...listSpecFiles(full));
    } else if (/\.(spec|test)\.tsx?$/.test(entry.name)) {
      out.push(path.relative(E2E_DIR, full));
    }
  }
  return out;
}

function matchesPattern(relPath: string, pattern: string): boolean {
  // Handle the two pattern shapes used in NON_BROWSER_TEST_PATTERNS:
  // `**/*-db.spec.ts` (suffix glob) and `**/foo.spec.ts` (basename match).
  if (pattern.startsWith("**/*")) {
    return relPath.endsWith(pattern.slice(4));
  }
  if (pattern.startsWith("**/")) {
    const target = pattern.slice(3);
    return relPath === target || relPath.endsWith(`/${target}`);
  }
  return relPath === pattern;
}

describe("NON_BROWSER_TEST_PATTERNS in playwright.config.ts", () => {
  it("only matches specs that never request a Playwright browser, context, or page", () => {
    const allSpecs = listSpecFiles(E2E_DIR);
    const matched = allSpecs.filter((rel) => NON_BROWSER_TEST_PATTERNS.some((p) => matchesPattern(rel, p)));
    expect(matched.length).toBeGreaterThan(0);

    const offenders: string[] = [];
    const hookOrTestBrowserFixture =
      /(?:test|beforeEach|afterEach|beforeAll|afterAll)(?:\.[a-z]+)?\s*\([^)]*async\s*\(\s*\{[^}]*\b(page|browser|context)\b/;
    const browserHelpers =
      /\b(loginAsUser|loginAsUserViaMagicLink|argosScreenshot|visualScreenshot|gotoCourseUrlWhenHeadingVisible|assertStudentPageAccessible)\b/;

    for (const rel of matched) {
      const raw = fs.readFileSync(path.join(E2E_DIR, rel), "utf8");
      const code = raw.replace(/\/\/.*|\/\*[\s\S]*?\*\//g, "");
      if (hookOrTestBrowserFixture.test(code) || browserHelpers.test(code)) {
        offenders.push(rel);
      }
    }

    expect(offenders).toEqual([]);
  });
});

describe("SHARED_SETTING_TEST_PATTERNS in playwright.config.ts", () => {
  it("keeps every spec that writes system_settings in one project", () => {
    const writesSettings = /\.from\("system_settings"\)\s*\.(?:update|upsert|insert|delete)\(/;
    const writers = listSpecFiles(E2E_DIR).filter((rel) =>
      writesSettings.test(fs.readFileSync(path.join(E2E_DIR, rel), "utf8"))
    );
    expect(writers).toContain("group-repo-transitions.spec.ts");
    const once = [...NON_BROWSER_TEST_PATTERNS, ...SHARED_SETTING_TEST_PATTERNS];
    expect(writers.filter((rel) => !once.some((pattern) => matchesPattern(rel, pattern)))).toEqual([]);

    const webkit = config.projects?.find((project) => project.name === "webkit");
    expect(webkit?.testIgnore).toEqual(expect.arrayContaining(SHARED_SETTING_TEST_PATTERNS));
  });
});
