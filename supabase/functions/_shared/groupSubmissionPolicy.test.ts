/**
 * Unit tests for groups-only submission policy (#1195).
 *
 * Run from supabase/functions:
 *   deno test --no-check _shared/groupSubmissionPolicy.test.ts
 */
import { assertEquals } from "jsr:@std/assert@^1";
import {
  GROUPS_ONLY_SUBMISSION_ERROR_MESSAGE,
  isGroupsOnlyIndividualSubmissionRejected
} from "./groupSubmissionPolicy.ts";

Deno.test("rejects individual (null/undefined group) submissions on group_config='groups'", () => {
  assertEquals(isGroupsOnlyIndividualSubmissionRejected({ groupConfig: "groups", assignmentGroupId: null }), true);
  assertEquals(isGroupsOnlyIndividualSubmissionRejected({ groupConfig: "groups", assignmentGroupId: undefined }), true);
});

Deno.test("allows group submissions on group_config='groups'", () => {
  assertEquals(isGroupsOnlyIndividualSubmissionRejected({ groupConfig: "groups", assignmentGroupId: 42 }), false);
});

Deno.test("allows staff bypass (e.g. Instructor Test Assignment) on group_config='groups'", () => {
  assertEquals(
    isGroupsOnlyIndividualSubmissionRejected({
      groupConfig: "groups",
      assignmentGroupId: null,
      isStaffBypass: true
    }),
    false
  );
});

Deno.test("allows individual submissions on 'individual', 'both', or unspecified group_config", () => {
  assertEquals(isGroupsOnlyIndividualSubmissionRejected({ groupConfig: "individual", assignmentGroupId: null }), false);
  assertEquals(isGroupsOnlyIndividualSubmissionRejected({ groupConfig: "both", assignmentGroupId: null }), false);
  assertEquals(isGroupsOnlyIndividualSubmissionRejected({ groupConfig: null, assignmentGroupId: null }), false);
  assertEquals(isGroupsOnlyIndividualSubmissionRejected({ groupConfig: undefined, assignmentGroupId: null }), false);
});

Deno.test("error message explains group requirement clearly", () => {
  assertEquals(GROUPS_ONLY_SUBMISSION_ERROR_MESSAGE.includes("group"), true);
});
