import { assertEquals } from "jsr:@std/assert";
import {
  gradingTagForSha,
  isDefiniteDispatchRejection,
  isPreDispatchError,
  markPreDispatchError,
  parsePreviewTagRef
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
