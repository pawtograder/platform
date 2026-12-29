import { assertEquals } from "jsr:@std/assert";
import {
  gradingTagForSha,
  isDefiniteDispatchRejection,
  isPreDispatchError,
  markPreDispatchError,
  parsePreviewTagRef,
  previewFailureReason,
  previewRunFailure
} from "./GradingTag.ts";

Deno.test("gradingTagForSha formats submit and generation-scoped preview tags", () => {
  assertEquals(gradingTagForSha("abc1234"), "pawtograder-submit/abc1234");
  assertEquals(gradingTagForSha("abc1234", { kind: "submit" }), "pawtograder-submit/abc1234");
  assertEquals(gradingTagForSha("abc1234", { kind: "preview", generation: 1 }), "pawtograder-preview/1/abc1234");
  assertEquals(gradingTagForSha("abc1234", { kind: "preview", generation: 42 }), "pawtograder-preview/42/abc1234");
});

Deno.test("parsePreviewTagRef extracts generation for preview tags and ignores non-preview refs", () => {
  assertEquals(parsePreviewTagRef("refs/tags/pawtograder-preview/3/abc1234"), { isPreview: true, generation: 3 });
  assertEquals(parsePreviewTagRef("refs/tags/pawtograder-preview/abc1234"), { isPreview: true, generation: null });
  assertEquals(parsePreviewTagRef("refs/tags/pawtograder-submit/abc1234"), { isPreview: false, generation: null });
  assertEquals(parsePreviewTagRef("refs/heads/main"), { isPreview: false, generation: null });
  assertEquals(parsePreviewTagRef(null), { isPreview: false, generation: null });
});

Deno.test("isDefiniteDispatchRejection releases only pre-dispatch or non-408 4xx rejections", () => {
  const preDispatch = markPreDispatchError(new Error("tag failed"));
  assertEquals(isPreDispatchError(preDispatch), true);
  assertEquals(isDefiniteDispatchRejection(preDispatch), true);

  // Definite HTTP 4xx rejections from GitHub/Forgejo
  assertEquals(isDefiniteDispatchRejection(Object.assign(new Error("unprocessable"), { status: 422 })), true);
  assertEquals(isDefiniteDispatchRejection(Object.assign(new Error("forbidden"), { status: 403 })), true);
  assertEquals(isDefiniteDispatchRejection(Object.assign(new Error("not found"), { status: 404 })), true);

  // Ambiguous failures: timeout (408), 5xx, or transport/network errors without status
  assertEquals(isDefiniteDispatchRejection(Object.assign(new Error("request timeout"), { status: 408 })), false);
  assertEquals(isDefiniteDispatchRejection(Object.assign(new Error("bad gateway"), { status: 502 })), false);
  assertEquals(isDefiniteDispatchRejection(Object.assign(new Error("internal error"), { status: 500 })), false);
  assertEquals(isDefiniteDispatchRejection(new TypeError("connection reset by peer")), false);
  assertEquals(isDefiniteDispatchRejection(new Error("unexpected EOF")), false);
});

Deno.test("previewFailureReason prefers an error's user-facing details", () => {
  assertEquals(
    previewFailureReason(Object.assign(new Error("raw"), { details: "No files matched" })),
    "No files matched"
  );
  assertEquals(previewFailureReason(new Error("Archive too large")), "Archive too large");
  assertEquals(previewFailureReason("??"), "The preview run failed before it reported a result.");
});

Deno.test("previewRunFailure reports only failed runs of the grading workflow on a preview tag", () => {
  const sha = "d9eb975102fb245857b4b4f7165062854958d9bf";
  const url = "https://github.com/cs101/hw1-alex/actions/runs/55";
  const run = {
    head_branch: `pawtograder-preview/7/${sha}`,
    head_sha: sha,
    path: ".github/workflows/grade.yml",
    event: "workflow_dispatch"
  };
  assertEquals(previewRunFailure({ ...run, conclusion: "cancelled", html_url: url }), {
    generation: 7,
    sha,
    reason: 'The preview\'s grading workflow ended with "cancelled" before it reported a result.',
    runUrl: url
  });
  assertEquals(previewRunFailure({ ...run, conclusion: "startup_failure" })?.reason.includes("startup failure"), true);
  assertEquals(
    previewRunFailure({ ...run, path: ".github/workflows/grade.yml@refs/tags/x", conclusion: "failure" })?.generation,
    7
  );
  assertEquals(previewRunFailure({ ...run, conclusion: "success" }), null);
  assertEquals(previewRunFailure({ ...run, head_branch: `pawtograder-submit/${sha}`, conclusion: "failure" }), null);
  assertEquals(previewRunFailure({ ...run, head_branch: `pawtograder-preview/${sha}`, conclusion: "failure" }), null);
  assertEquals(previewRunFailure({ ...run, head_branch: "main", conclusion: "failure" }), null);
});

Deno.test("previewRunFailure ignores another workflow, event or commit on the preview tag", () => {
  const sha = "d9eb975102fb245857b4b4f7165062854958d9bf";
  const other = "0123456789abcdef0123456789abcdef01234567";
  const run = {
    head_branch: `pawtograder-preview/7/${sha}`,
    head_sha: sha,
    path: ".github/workflows/grade.yml",
    event: "workflow_dispatch",
    conclusion: "failure"
  };
  // The repository's own CI, started by pushing the tag.
  assertEquals(previewRunFailure({ ...run, path: ".github/workflows/ci.yml", event: "push" }), null);
  assertEquals(previewRunFailure({ ...run, path: ".github/workflows/ci.yml" }), null);
  assertEquals(previewRunFailure({ ...run, event: "push" }), null);
  assertEquals(previewRunFailure({ ...run, path: null }), null);
  assertEquals(previewRunFailure({ ...run, event: null }), null);
  // The tag names a different commit than the run, or only part of a SHA.
  assertEquals(previewRunFailure({ ...run, head_sha: other }), null);
  assertEquals(previewRunFailure({ ...run, head_branch: `pawtograder-preview/7/${sha.slice(0, 7)}` }), null);
  assertEquals(previewRunFailure({ ...run, head_branch: `pawtograder-preview/7/${sha}/extra` }), null);
  assertEquals(previewRunFailure({ ...run, head_branch: `pawtograder-preview/0/${sha}` }), null);
});
