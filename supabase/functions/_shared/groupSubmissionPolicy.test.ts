/**
 * Unit tests for groups-only submission policy (#1195).
 *
 * Run from supabase/functions:
 *   deno test --no-check _shared/groupSubmissionPolicy.test.ts
 */
import { assertEquals } from "jsr:@std/assert@^1";
import type { SupabaseClient } from "jsr:@supabase/supabase-js@2";
import type { Database } from "./SupabaseTypes.d.ts";
import {
  GROUPS_ONLY_SUBMISSION_ERROR_MESSAGE,
  isActiveStaffProfileInClass,
  isGroupsOnlyIndividualSubmissionRejected,
  isGroupsOnlyRepositoryRunRejected
} from "./groupSubmissionPolicy.ts";
import { fakeSupabase } from "./RepoPushFakeClient.ts";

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

// The owner-role query autograder-create-submission runs (#1537 review L2): an active instructor,
// grader or admin role in the repository's class, for the repository owner's private profile.
function userRoles() {
  return {
    user_roles: [
      { id: 1, class_id: 7, private_profile_id: "instructor-profile", role: "instructor", disabled: false },
      { id: 2, class_id: 7, private_profile_id: "grader-profile", role: "grader", disabled: false },
      { id: 3, class_id: 7, private_profile_id: "admin-profile", role: "admin", disabled: false },
      { id: 4, class_id: 7, private_profile_id: "former-grader-profile", role: "grader", disabled: true },
      { id: 5, class_id: 7, private_profile_id: "student-profile", role: "student", disabled: false },
      { id: 6, class_id: 8, private_profile_id: "other-class-instructor", role: "instructor", disabled: false }
    ]
  };
}

Deno.test("owner lookup: an active instructor, grader or admin of the class is staff", async () => {
  const { client } = fakeSupabase(userRoles());
  for (const profileId of ["instructor-profile", "grader-profile", "admin-profile"]) {
    assertEquals(await isActiveStaffProfileInClass(client, 7, profileId), true, profileId);
  }
});

Deno.test("owner lookup: a disabled grader, a student and another class's instructor are not", async () => {
  const { client } = fakeSupabase(userRoles());
  assertEquals(await isActiveStaffProfileInClass(client, 7, "former-grader-profile"), false);
  assertEquals(await isActiveStaffProfileInClass(client, 7, "student-profile"), false);
  assertEquals(await isActiveStaffProfileInClass(client, 7, "other-class-instructor"), false);
  assertEquals(await isActiveStaffProfileInClass(client, 7, "nobody"), false);
});

Deno.test("owner lookup: filters on class, profile, the exempt roles and disabled = false", async () => {
  const { client, queries } = fakeSupabase(userRoles());
  await isActiveStaffProfileInClass(client, 7, "grader-profile");
  assertEquals(queries.length, 1);
  assertEquals(queries[0].table, "user_roles");
  assertEquals(queries[0].filters, [
    ["class_id", 7],
    ["private_profile_id", "grader-profile"],
    ["role", { in: ["instructor", "grader", "admin"] }],
    ["disabled", false]
  ]);
});

Deno.test("owner lookup: a query error is thrown to the caller", async () => {
  const failing = {
    from: () => {
      const chain = {
        select: () => chain,
        eq: () => chain,
        in: () => chain,
        limit: () => chain,
        maybeSingle: () => Promise.resolve({ data: null, error: { message: "permission denied" } })
      };
      return chain;
    }
  } as unknown as SupabaseClient<Database>;
  let thrown: unknown = null;
  try {
    await isActiveStaffProfileInClass(failing, 7, "grader-profile");
  } catch (error) {
    thrown = error;
  }
  assertEquals(thrown, { message: "permission denied" });
});
