/** Run from supabase/functions: deno test --no-check --allow-all _shared/gitSync/validate.test.ts */
import { assertEquals, assertThrows } from "jsr:@std/assert@^1";
import { InvalidSyncInputError } from "./errors.ts";
import {
  validateAuthSecret,
  validateAuthUsername,
  validateBranchName,
  validateForgejoRepoFullName,
  validateRepoFullName,
  validateTrackingRef,
  validateTransitionBranch
} from "./validate.ts";

function check(validate: (v: unknown) => string, good: string[], bad: unknown[]) {
  for (const value of good) assertEquals(validate(value), value);
  for (const value of bad) assertThrows(() => validate(value), InvalidSyncInputError, undefined, String(value));
}

Deno.test("Forgejo repo names allow _ and . in the owner, and GitHub's don't", () => {
  check(
    validateForgejoRepoFullName,
    ["cs3500_f26/hw1", "a.b/c-d", "_x/y", "org/.github"],
    ["-org/r", "org/-r", "./r", "../r", "org/.", "org/..", "org", "a/b/c", "o r/x", "org/r\n", "", null, "ext::sh/x"]
  );
  assertThrows(() => validateRepoFullName("cs3500_f26/hw1"), InvalidSyncInputError);
});

Deno.test("transition branches are import/<slug> or archive/pre-split-job-<id> only", () => {
  check(
    validateTransitionBranch,
    ["import/alice", "import/group-team-1", "import/split-job-7", "import/alice-job-12", "archive/pre-split-job-7"],
    [
      "main",
      "sync-to-abcdef0",
      "import/",
      "import/-x",
      "import/x-",
      "import/A",
      "import/a/b",
      "import/a..b",
      "import/a:b",
      "archive/pre-split-job-0",
      "archive/pre-split-job-07",
      "archive/other",
      "refs/heads/import/x",
      "import/x\n",
      7
    ]
  );
});

Deno.test("default branch names admit no refspec, option or revision syntax", () => {
  check(
    validateBranchName,
    ["main", "master", "release/2.x", "feature_1", "trunk"],
    ["-x", "a..b", "a/", "/a", "a//b", "a/.b", "a.lock", "a:b", "a b", "a*", "a~1", "a^", "a@{1}", "", undefined, "a\n"]
  );
});

Deno.test("tracking refs are /main or /default under refs/remotes", () => {
  check(
    validateTrackingRef,
    ["refs/remotes/student/main", "refs/remotes/target/default"],
    ["refs/heads/main", "refs/remotes/x/other", "refs/remotes/../main"]
  );
});

Deno.test("Forgejo credentials are header-safe, and a bad one is not echoed", () => {
  check(validateAuthUsername, ["bot", "git_worker.1"], ["a:b", "", "a b", "a\nb"]);
  check(validateAuthSecret, ["pw", "p:w!$"], ["", "a b", "a\r\nX: 1", "é"]);
  const e = assertThrows(() => validateAuthSecret("hunter2 oops"), InvalidSyncInputError);
  assertEquals(e.message.includes("hunter2"), false);
});
