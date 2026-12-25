/**
 * Unit tests for groups-only submission policy (#1195).
 *
 * Run from supabase/functions:
 *   deno test --no-check _shared/groupSubmissionPolicy.test.ts
 */
import { assertEquals } from "jsr:@std/assert@^1";
import {
  GROUPS_ONLY_SUBMISSION_ERROR_MESSAGE,
  isGroupsOnlyIndividualSubmissionRejected,
  isGroupsOnlyRepositoryRunRejected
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

// autograder-create-submission's decision. The lookup stub records the profiles it was asked about.
function ownerLookup(staffProfiles: string[]) {
  const asked: Array<[number, string]> = [];
  const lookup = (classId: number, profileId: string) => {
    asked.push([classId, profileId]);
    return Promise.resolve(staffProfiles.includes(profileId));
  };
  return { asked, lookup };
}
const instructorRepo = { class_id: 7, profile_id: "instructor-profile", assignment_group_id: null };
const studentRepo = { class_id: 7, profile_id: "student-profile", assignment_group_id: null };
const groupRepo = { class_id: 7, profile_id: null, assignment_group_id: 42 };

Deno.test(
  "Actions run: a bot-dispatched run on a staff-owned individual repo on 'groups' is not rejected",
  async () => {
    // A #submit push dispatched as pawtograder[bot]: no staff actor, so isStaffTriggered is false.
    const { asked, lookup } = ownerLookup(["instructor-profile"]);
    assertEquals(
      await isGroupsOnlyRepositoryRunRejected(
        { groupConfig: "groups", repository: instructorRepo, isStaffTriggered: false },
        lookup
      ),
      false
    );
    assertEquals(asked, [[7, "instructor-profile"]]);
  }
);

Deno.test("Actions run: a student-owned individual repo on 'groups' is rejected", async () => {
  const { asked, lookup } = ownerLookup(["instructor-profile"]);
  assertEquals(
    await isGroupsOnlyRepositoryRunRejected(
      { groupConfig: "groups", repository: studentRepo, isStaffTriggered: false },
      lookup
    ),
    true
  );
  assertEquals(asked, [[7, "student-profile"]]);
});

Deno.test(
  "Actions run: group repos, staff-triggered runs and other group configs never look up the owner",
  async () => {
    const { asked, lookup } = ownerLookup([]);
    assertEquals(
      await isGroupsOnlyRepositoryRunRejected(
        { groupConfig: "groups", repository: groupRepo, isStaffTriggered: false },
        lookup
      ),
      false
    );
    assertEquals(
      await isGroupsOnlyRepositoryRunRejected(
        { groupConfig: "groups", repository: studentRepo, isStaffTriggered: true },
        lookup
      ),
      false
    );
    for (const groupConfig of ["individual", "both", null, undefined]) {
      assertEquals(
        await isGroupsOnlyRepositoryRunRejected(
          { groupConfig, repository: studentRepo, isStaffTriggered: false },
          lookup
        ),
        false
      );
    }
    assertEquals(asked, []);
  }
);
