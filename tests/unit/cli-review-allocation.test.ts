/**
 * @jest-environment node
 */

/**
 * Round-robin allocation for `pawtograder reviews assign`.
 *
 * These are the properties an operator relies on: an even split so no TA is
 * quietly handed twice the grading, stability so a re-run does not reshuffle
 * work, and hard respect for exclusions so nobody grades their own submission
 * or a student they are conflicted with. Getting any of them wrong produces a
 * plausible-looking assignment set that is wrong in a way nobody notices until
 * grading is underway.
 */

import {
  activeSubmissionFor,
  allocateRoundRobin,
  buildActiveSubmissionIndex,
  bulkAssignSlotCoverageArgs,
  findCoverageConflicts,
  flattenExistingCoverage,
  planStaleRetargets,
  reconcileRetargetOutcome,
  summarizeLoad,
  type DraftAssignment,
  type ExistingAssignmentRow
} from "../../supabase/functions/cli/utils/reviewAllocation";

const GRADER_A = "aaaaaaaa-0000-0000-0000-000000000001";
const GRADER_B = "bbbbbbbb-0000-0000-0000-000000000002";
const GRADER_C = "cccccccc-0000-0000-0000-000000000003";

function countsByAssignee(drafts: DraftAssignment[]): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const d of drafts) counts[d.assignee_profile_id] = (counts[d.assignee_profile_id] ?? 0) + 1;
  return counts;
}

describe("allocateRoundRobin", () => {
  it("splits evenly when submissions divide across graders", () => {
    const { drafts } = allocateRoundRobin({
      submissionIds: [1, 2, 3, 4, 5, 6],
      assigneeProfileIds: [GRADER_A, GRADER_B, GRADER_C],
      rubricPartIds: null,
      existing: []
    });

    expect(drafts).toHaveLength(6);
    expect(countsByAssignee(drafts)).toEqual({ [GRADER_A]: 2, [GRADER_B]: 2, [GRADER_C]: 2 });
    // One assignment per submission, covering the whole rubric.
    expect(drafts.every((d) => d.rubric_part_id === null)).toBe(true);
    expect(new Set(drafts.map((d) => d.submission_id)).size).toBe(6);
  });

  it("spreads the remainder rather than piling it on one grader", () => {
    const { drafts } = allocateRoundRobin({
      submissionIds: [1, 2, 3, 4, 5, 6, 7],
      assigneeProfileIds: [GRADER_A, GRADER_B, GRADER_C],
      rubricPartIds: null,
      existing: []
    });

    const counts = Object.values(countsByAssignee(drafts)).sort();
    expect(counts).toEqual([2, 2, 3]);
  });

  it("is deterministic across runs and independent of input order", () => {
    const first = allocateRoundRobin({
      submissionIds: [3, 1, 2, 4],
      assigneeProfileIds: [GRADER_C, GRADER_A, GRADER_B],
      rubricPartIds: null,
      existing: []
    });
    const second = allocateRoundRobin({
      submissionIds: [1, 2, 3, 4],
      assigneeProfileIds: [GRADER_A, GRADER_B, GRADER_C],
      rubricPartIds: null,
      existing: []
    });

    expect(first.drafts).toEqual(second.drafts);
  });

  it("skips work that already has an assignee", () => {
    const existing: DraftAssignment[] = [
      { assignee_profile_id: GRADER_A, submission_id: 1, rubric_part_id: null },
      { assignee_profile_id: GRADER_B, submission_id: 2, rubric_part_id: null }
    ];

    const { drafts, skippedAlreadyAssigned } = allocateRoundRobin({
      submissionIds: [1, 2, 3, 4],
      assigneeProfileIds: [GRADER_A, GRADER_B],
      rubricPartIds: null,
      existing
    });

    expect(skippedAlreadyAssigned).toBe(2);
    expect(drafts.map((d) => d.submission_id).sort()).toEqual([3, 4]);
  });

  it("seeds load from existing work so a re-run levels graders up", () => {
    // A already holds three reviews; B holds none. The two new submissions
    // should both go to B rather than round-robin from scratch.
    const existing: DraftAssignment[] = [
      { assignee_profile_id: GRADER_A, submission_id: 10, rubric_part_id: null },
      { assignee_profile_id: GRADER_A, submission_id: 11, rubric_part_id: null },
      { assignee_profile_id: GRADER_A, submission_id: 12, rubric_part_id: null }
    ];

    const { drafts } = allocateRoundRobin({
      submissionIds: [1, 2],
      assigneeProfileIds: [GRADER_A, GRADER_B],
      rubricPartIds: null,
      existing
    });

    expect(countsByAssignee(drafts)).toEqual({ [GRADER_B]: 2 });
  });

  it("ignores load held by graders outside the current pool", () => {
    // C is not in the pool, so their existing work must not skew the A/B split.
    const existing: DraftAssignment[] = [
      { assignee_profile_id: GRADER_C, submission_id: 10, rubric_part_id: null },
      { assignee_profile_id: GRADER_C, submission_id: 11, rubric_part_id: null }
    ];

    const { drafts } = allocateRoundRobin({
      submissionIds: [1, 2],
      assigneeProfileIds: [GRADER_A, GRADER_B],
      rubricPartIds: null,
      existing
    });

    expect(countsByAssignee(drafts)).toEqual({ [GRADER_A]: 1, [GRADER_B]: 1 });
  });

  it("never assigns an excluded grader, even when they hold the least work", () => {
    const { drafts } = allocateRoundRobin({
      submissionIds: [1, 2],
      assigneeProfileIds: [GRADER_A, GRADER_B],
      rubricPartIds: null,
      existing: [],
      // A wrote submission 1 (or is conflicted with its author).
      excludedBySubmission: new Map([[1, new Set([GRADER_A])]])
    });

    const forSubmission1 = drafts.filter((d) => d.submission_id === 1);
    expect(forSubmission1).toHaveLength(1);
    expect(forSubmission1[0].assignee_profile_id).toBe(GRADER_B);
  });

  it("reports pairs with no eligible grader instead of dropping them", () => {
    const { drafts, unassignable } = allocateRoundRobin({
      submissionIds: [1, 2],
      assigneeProfileIds: [GRADER_A],
      rubricPartIds: null,
      existing: [],
      excludedBySubmission: new Map([[1, new Set([GRADER_A])]])
    });

    expect(unassignable).toEqual([{ submission_id: 1, rubric_part_id: null }]);
    // The submission that can be assigned still is.
    expect(drafts).toEqual([{ assignee_profile_id: GRADER_A, submission_id: 2, rubric_part_id: null }]);
  });

  it("fans out one assignment per rubric part when parts are given", () => {
    const { drafts } = allocateRoundRobin({
      submissionIds: [1, 2],
      assigneeProfileIds: [GRADER_A, GRADER_B],
      rubricPartIds: [100, 200],
      existing: []
    });

    expect(drafts).toHaveLength(4);
    expect(countsByAssignee(drafts)).toEqual({ [GRADER_A]: 2, [GRADER_B]: 2 });
    // Each (submission, part) pair appears exactly once.
    const pairs = drafts.map((d) => `${d.submission_id}:${d.rubric_part_id}`).sort();
    expect(pairs).toEqual(["1:100", "1:200", "2:100", "2:200"]);
  });

  it("treats a whole-rubric assignment as covering every part", () => {
    // An assignment with no rubric-part links covers the whole rubric, so
    // --by-part must not re-deal its parts. Doing so either duplicates the work
    // across assignees or, when bulk_assign_reviews reuses the same assignee's
    // row, silently narrows the existing whole-rubric assignment to those parts.
    const { drafts, skippedAlreadyAssigned } = allocateRoundRobin({
      submissionIds: [1],
      assigneeProfileIds: [GRADER_A, GRADER_B],
      rubricPartIds: [100, 200],
      existing: [{ assignee_profile_id: GRADER_A, submission_id: 1, rubric_part_id: null }]
    });

    expect(drafts).toEqual([]);
    expect(skippedAlreadyAssigned).toBe(2);
  });

  it("does not deal a whole-rubric assignment over already-assigned parts", () => {
    // The inverse direction: "the remaining parts" cannot be expressed as a
    // single whole-rubric assignment, so it would overlap part 100.
    const { drafts, skippedAlreadyAssigned } = allocateRoundRobin({
      submissionIds: [1],
      assigneeProfileIds: [GRADER_A, GRADER_B],
      rubricPartIds: null,
      existing: [{ assignee_profile_id: GRADER_A, submission_id: 1, rubric_part_id: 100 }]
    });

    expect(drafts).toEqual([]);
    expect(skippedAlreadyAssigned).toBe(1);
  });

  it("still fills in parts that are genuinely unassigned", () => {
    const { drafts } = allocateRoundRobin({
      submissionIds: [1],
      assigneeProfileIds: [GRADER_A, GRADER_B],
      rubricPartIds: [100, 200, 300],
      existing: [{ assignee_profile_id: GRADER_A, submission_id: 1, rubric_part_id: 100 }]
    });

    expect(drafts.map((d) => d.rubric_part_id).sort()).toEqual([200, 300]);
  });

  it("returns nothing when there are no graders, without throwing", () => {
    const { drafts, unassignable } = allocateRoundRobin({
      submissionIds: [1, 2],
      assigneeProfileIds: [],
      rubricPartIds: null,
      existing: []
    });

    expect(drafts).toEqual([]);
    expect(unassignable).toHaveLength(2);
  });

  it("handles a single submission and a single grader", () => {
    const { drafts } = allocateRoundRobin({
      submissionIds: [42],
      assigneeProfileIds: [GRADER_A],
      rubricPartIds: null,
      existing: []
    });

    expect(drafts).toEqual([{ assignee_profile_id: GRADER_A, submission_id: 42, rubric_part_id: null }]);
  });

  it("deduplicates repeated submission ids and graders", () => {
    const { drafts } = allocateRoundRobin({
      submissionIds: [1, 1, 2],
      assigneeProfileIds: [GRADER_A, GRADER_A],
      rubricPartIds: null,
      existing: []
    });

    expect(drafts).toHaveLength(2);
    expect(drafts.map((d) => d.submission_id)).toEqual([1, 2]);
  });
});

describe("summarizeLoad", () => {
  it("counts per grader, heaviest first", () => {
    const summary = summarizeLoad([
      { assignee_profile_id: GRADER_B, submission_id: 1, rubric_part_id: null },
      { assignee_profile_id: GRADER_A, submission_id: 2, rubric_part_id: null },
      { assignee_profile_id: GRADER_A, submission_id: 3, rubric_part_id: null }
    ]);

    expect(summary).toEqual([
      { assignee_profile_id: GRADER_A, count: 2 },
      { assignee_profile_id: GRADER_B, count: 1 }
    ]);
  });

  it("returns an empty list for no drafts", () => {
    expect(summarizeLoad([])).toEqual([]);
  });
});

describe("retargeting stale submissions", () => {
  // A resubmission supersedes the submission an existing review assignment points
  // at. If coverage were keyed on the raw id, the current submission would look
  // unassigned and get drafted again — usually to a different assignee, since the
  // stale assignment still counts toward reviewer load — and bulk_assign_reviews
  // would leave the stale row in place. The work would then be graded twice.
  const active = [
    { id: 500, profile_id: "student-1", assignment_group_id: null },
    { id: 501, profile_id: null, assignment_group_id: 42 }
  ];
  const index = buildActiveSubmissionIndex(active);

  it("maps an individual's stale submission onto their active one", () => {
    expect(activeSubmissionFor({ groupId: null, profileId: "student-1" }, 400, index)).toBe(500);
  });

  it("maps a group's stale submission onto the group's active one", () => {
    expect(activeSubmissionFor({ groupId: 42, profileId: "member-a" }, 401, index)).toBe(501);
  });

  it("prefers group ownership when a submission carries both", () => {
    // Group submissions record a submitting profile too; the group is the unit
    // the assignment follows.
    expect(activeSubmissionFor({ groupId: 42, profileId: "student-1" }, 402, index)).toBe(501);
  });

  it("keeps the original id when the owner has no active submission", () => {
    expect(activeSubmissionFor({ groupId: 99, profileId: null }, 403, index)).toBe(403);
    expect(activeSubmissionFor({ groupId: null, profileId: "unknown" }, 404, index)).toBe(404);
    expect(activeSubmissionFor(null, 405, index)).toBe(405);
  });

  it("treats the retargeted assignment as covering the active submission", () => {
    // End to end: the stale assignment is remapped, so no duplicate is drafted.
    const stale = { assignee_profile_id: "grader-a", submission_id: 400, rubric_part_id: null };
    const remapped: DraftAssignment = {
      ...stale,
      submission_id: activeSubmissionFor({ groupId: null, profileId: "student-1" }, stale.submission_id, index)
    };

    const { drafts, skippedAlreadyAssigned } = allocateRoundRobin({
      submissionIds: [500],
      assigneeProfileIds: ["grader-a", "grader-b"],
      rubricPartIds: null,
      existing: [remapped]
    });

    expect(drafts).toEqual([]);
    expect(skippedAlreadyAssigned).toBe(1);
  });

  it("would have duplicated the work without retargeting", () => {
    // Guards the regression: keeping the stale id drafts the active submission.
    const { drafts } = allocateRoundRobin({
      submissionIds: [500],
      assigneeProfileIds: ["grader-a", "grader-b"],
      rubricPartIds: null,
      existing: [{ assignee_profile_id: "grader-a", submission_id: 400, rubric_part_id: null }]
    });

    expect(drafts).toHaveLength(1);
    expect(drafts[0].submission_id).toBe(500);
  });
});

describe("findCoverageConflicts", () => {
  // The --file manifest is the escape hatch around allocateRoundRobin, and
  // bulk_assign_reviews checks coverage no more than it does. Two shapes corrupt
  // grading state, and a dry run would otherwise approve both.
  const whole = (assignee: string, submission: number): DraftAssignment => ({
    assignee_profile_id: assignee,
    submission_id: submission,
    rubric_part_id: null
  });
  const part = (assignee: string, submission: number, rubricPart: number): DraftAssignment => ({
    assignee_profile_id: assignee,
    submission_id: submission,
    rubric_part_id: rubricPart
  });

  it("accepts a manifest that covers distinct work", () => {
    expect(findCoverageConflicts([part(GRADER_A, 1, 100), part(GRADER_B, 1, 200)], [])).toEqual([]);
    expect(findCoverageConflicts([whole(GRADER_A, 1), whole(GRADER_B, 2)], [])).toEqual([]);
  });

  it("rejects a whole-rubric row alongside a part row for the same submission", () => {
    // The RPC would reuse the row and add the part link, narrowing a whole-rubric
    // assignment to just that part.
    const conflicts = findCoverageConflicts([whole(GRADER_A, 1), part(GRADER_A, 1, 100)], []);
    expect(conflicts).toHaveLength(1);
    expect(conflicts[0]).toMatch(/submission 1/);
  });

  it("rejects a part row that overlaps an existing whole-rubric assignment", () => {
    const conflicts = findCoverageConflicts([part(GRADER_B, 1, 100)], [whole(GRADER_A, 1)]);
    expect(conflicts).toHaveLength(1);
    expect(conflicts[0]).toMatch(/narrowed/);
  });

  it("rejects the same part assigned to two reviewers", () => {
    const conflicts = findCoverageConflicts([part(GRADER_A, 1, 100), part(GRADER_B, 1, 100)], []);
    expect(conflicts).toHaveLength(1);
    expect(conflicts[0]).toMatch(/more than one reviewer/);
  });

  it("rejects a whole rubric assigned to two reviewers", () => {
    const conflicts = findCoverageConflicts([whole(GRADER_A, 1), whole(GRADER_B, 1)], []);
    expect(conflicts.some((c) => /more than one reviewer/.test(c))).toBe(true);
  });

  it("detects an overlap against existing part work too", () => {
    const conflicts = findCoverageConflicts([whole(GRADER_A, 1)], [part(GRADER_B, 1, 100)]);
    expect(conflicts).toHaveLength(1);
    expect(conflicts[0]).toMatch(/overlaps part assignment/);
  });

  it("does not flag re-assigning identical work to the same reviewer", () => {
    // Idempotent rerun: the RPC reuses the row, which is the intended behavior.
    expect(findCoverageConflicts([part(GRADER_A, 1, 100)], [part(GRADER_A, 1, 100)])).toEqual([]);
  });

  it("reports each conflicting submission once, not once per row", () => {
    const conflicts = findCoverageConflicts([whole(GRADER_A, 1), part(GRADER_A, 1, 100), part(GRADER_A, 1, 200)], []);
    expect(conflicts).toHaveLength(1);
  });
});

/**
 * Existing coverage is compared in *active* submission ids. A stale review assignment
 * plus a manifest naming the replacement submission used to look like disjoint work, so
 * `--file` could put a second reviewer on a slot that was already assigned — and
 * `bulk_assign_reviews` retargets only the rows its own drafts touch, so the stale row
 * survived alongside the new one.
 */
describe("flattenExistingCoverage", () => {
  const STUDENT = "11111111-0000-0000-0000-000000000001";
  /** Submission 7 was superseded by 9; both belong to STUDENT. */
  const activeByOwner = buildActiveSubmissionIndex([{ id: 9, profile_id: STUDENT, assignment_group_id: null }]);
  const stale = { is_active: false, profile_id: STUDENT, assignment_group_id: null };
  const active = { is_active: true, profile_id: STUDENT, assignment_group_id: null };

  it("remaps a stale row onto the owner's active submission", () => {
    expect(
      flattenExistingCoverage(
        [{ assignee: GRADER_A, rawSubmissionId: 7, submission: stale, rubricPartIds: [] }],
        activeByOwner
      )
    ).toEqual([{ assignee_profile_id: GRADER_A, submission_id: 9, rubric_part_id: null }]);
  });

  it("leaves an already-active row alone", () => {
    expect(
      flattenExistingCoverage(
        [{ assignee: GRADER_A, rawSubmissionId: 9, submission: active, rubricPartIds: [] }],
        activeByOwner
      )
    ).toEqual([{ assignee_profile_id: GRADER_A, submission_id: 9, rubric_part_id: null }]);
  });

  it("makes the stale assignment collide with a manifest naming the active submission", () => {
    // The regression: raw ids 7 vs 9 looked disjoint, so this returned [].
    const existing = flattenExistingCoverage(
      [{ assignee: GRADER_A, rawSubmissionId: 7, submission: stale, rubricPartIds: [] }],
      activeByOwner
    );
    const conflicts = findCoverageConflicts(
      [{ assignee_profile_id: GRADER_B, submission_id: 9, rubric_part_id: null }],
      existing
    );
    expect(conflicts.some((c) => /more than one reviewer/.test(c))).toBe(true);
  });

  it("fans a by-part row out to one coverage entry per part", () => {
    expect(
      flattenExistingCoverage(
        [{ assignee: GRADER_A, rawSubmissionId: 7, submission: stale, rubricPartIds: [100, 200] }],
        activeByOwner
      )
    ).toEqual([
      { assignee_profile_id: GRADER_A, submission_id: 9, rubric_part_id: 100 },
      { assignee_profile_id: GRADER_A, submission_id: 9, rubric_part_id: 200 }
    ]);
  });

  it("keeps the raw id when the owner has no active submission, or none was embedded", () => {
    // Conservative: coverage is still reported, just not merged with anything.
    const orphan = { is_active: false, profile_id: "22222222-0000-0000-0000-000000000002", assignment_group_id: null };
    expect(
      flattenExistingCoverage(
        [{ assignee: GRADER_A, rawSubmissionId: 7, submission: orphan, rubricPartIds: [] }],
        activeByOwner
      )
    ).toEqual([{ assignee_profile_id: GRADER_A, submission_id: 7, rubric_part_id: null }]);
    expect(
      flattenExistingCoverage(
        [{ assignee: GRADER_A, rawSubmissionId: 7, submission: null, rubricPartIds: [] }],
        activeByOwner
      )
    ).toEqual([{ assignee_profile_id: GRADER_A, submission_id: 7, rubric_part_id: null }]);
  });

  it("prefers group ownership over the individual profile", () => {
    const groupIndex = buildActiveSubmissionIndex([
      { id: 12, profile_id: STUDENT, assignment_group_id: 5 },
      { id: 9, profile_id: STUDENT, assignment_group_id: null }
    ]);
    expect(
      flattenExistingCoverage(
        [
          {
            assignee: GRADER_A,
            rawSubmissionId: 7,
            submission: { is_active: false, profile_id: STUDENT, assignment_group_id: 5 },
            rubricPartIds: []
          }
        ],
        groupIndex
      )
    ).toEqual([{ assignee_profile_id: GRADER_A, submission_id: 12, rubric_part_id: null }]);
  });
});

describe("planStaleRetargets", () => {
  const row = (over: Partial<ExistingAssignmentRow>): ExistingAssignmentRow => ({
    rowId: 1,
    assignee: "ta-1",
    rawSubmissionId: 100,
    activeSubmissionId: 100,
    rubricPartId: null,
    dueDate: "2026-03-01T05:00:00Z",
    ...over
  });

  it("repairs a stale row whose active slot nobody else claims", () => {
    const plan = planStaleRetargets([row({ rowId: 1, rawSubmissionId: 100, activeSubmissionId: 200 })]);
    // The draft names the *stale* id, which is what makes the RPC retarget that row.
    expect(plan.retargetDrafts).toEqual([{ assignee_profile_id: "ta-1", submission_id: 100, rubric_part_id: null }]);
    // Coverage is recorded against the active submission, so the allocator does not
    // hand the same work out again.
    expect(plan.existing).toEqual([{ assignee_profile_id: "ta-1", submission_id: 200, rubric_part_id: null }]);
    expect(plan.staleDueDates.get(1)).toBe("2026-03-01T05:00:00Z");
    expect(plan.contestedRowIds).toEqual([]);
  });

  it("leaves a row alone when the active submission is already assigned", () => {
    const plan = planStaleRetargets([
      row({ rowId: 1, rawSubmissionId: 100, activeSubmissionId: 200 }),
      row({ rowId: 2, assignee: "ta-2", rawSubmissionId: 200, activeSubmissionId: 200 })
    ]);
    expect(plan.retargetDrafts).toEqual([]);
    expect(plan.contestedRowIds).toEqual([1]);
    expect(plan.staleDueDates.size).toBe(0);
  });

  it("suppresses the whole row when only one of its parts is contested", () => {
    // The bug this guards: deciding per part queued a repair for part 2 while
    // skipping part 1, and the RPC retargets whole rows — so part 1 moved anyway and
    // collided with row 2.
    const plan = planStaleRetargets([
      row({ rowId: 1, rawSubmissionId: 100, activeSubmissionId: 200, rubricPartId: 1 }),
      row({ rowId: 1, rawSubmissionId: 100, activeSubmissionId: 200, rubricPartId: 2 }),
      row({ rowId: 2, assignee: "ta-2", rawSubmissionId: 200, activeSubmissionId: 200, rubricPartId: 1 })
    ]);
    expect(plan.retargetDrafts).toEqual([]);
    expect(plan.contestedRowIds).toEqual([1]);
  });

  it("repairs every part of a row when none of them is contested", () => {
    const plan = planStaleRetargets([
      row({ rowId: 1, rawSubmissionId: 100, activeSubmissionId: 200, rubricPartId: 1 }),
      row({ rowId: 1, rawSubmissionId: 100, activeSubmissionId: 200, rubricPartId: 2 })
    ]);
    expect(plan.retargetDrafts).toHaveLength(2);
    expect(plan.retargetDrafts.map((d) => d.rubric_part_id)).toEqual([1, 2]);
    // One row, so one deadline to restore however many parts it covers.
    expect(plan.staleDueDates.size).toBe(1);
  });

  it("suppresses both rows when two stale rows target the same active slot", () => {
    // Repairing either would collide with the other.
    const plan = planStaleRetargets([
      row({ rowId: 1, rawSubmissionId: 100, activeSubmissionId: 300 }),
      row({ rowId: 2, assignee: "ta-2", rawSubmissionId: 200, activeSubmissionId: 300 })
    ]);
    expect(plan.retargetDrafts).toEqual([]);
    expect(plan.contestedRowIds.sort()).toEqual([1, 2]);
  });

  it("counts contested rows once however many parts they cover", () => {
    const plan = planStaleRetargets([
      row({ rowId: 1, rawSubmissionId: 100, activeSubmissionId: 200, rubricPartId: 1 }),
      row({ rowId: 1, rawSubmissionId: 100, activeSubmissionId: 200, rubricPartId: 2 }),
      row({ rowId: 2, assignee: "ta-2", rawSubmissionId: 200, activeSubmissionId: 200, rubricPartId: 1 }),
      row({ rowId: 3, assignee: "ta-3", rawSubmissionId: 200, activeSubmissionId: 200, rubricPartId: 2 })
    ]);
    expect(plan.contestedRowIds).toEqual([1]);
  });

  it("treats a stale whole-rubric row as colliding with any part already assigned", () => {
    // `submission:all` and `submission:1` are not unrelated slots: whole-rubric coverage
    // includes every part, so retargeting would overlap the existing part assignment.
    const plan = planStaleRetargets([
      row({ rowId: 1, rawSubmissionId: 100, activeSubmissionId: 200, rubricPartId: null }),
      row({ rowId: 2, assignee: "ta-2", rawSubmissionId: 200, activeSubmissionId: 200, rubricPartId: 1 })
    ]);
    expect(plan.retargetDrafts).toEqual([]);
    expect(plan.contestedRowIds).toEqual([1]);
  });

  it("treats a stale part row as colliding with an existing whole-rubric assignment", () => {
    const plan = planStaleRetargets([
      row({ rowId: 1, rawSubmissionId: 100, activeSubmissionId: 200, rubricPartId: 3 }),
      row({ rowId: 2, assignee: "ta-2", rawSubmissionId: 200, activeSubmissionId: 200, rubricPartId: null })
    ]);
    expect(plan.retargetDrafts).toEqual([]);
    expect(plan.contestedRowIds).toEqual([1]);
  });

  it("does not confuse submission 20 with submission 200", () => {
    // A prefix-matched key would have let 200's part claims contest 20's whole-rubric row.
    const plan = planStaleRetargets([
      row({ rowId: 1, rawSubmissionId: 100, activeSubmissionId: 20, rubricPartId: null }),
      row({ rowId: 2, assignee: "ta-2", rawSubmissionId: 200, activeSubmissionId: 200, rubricPartId: 1 })
    ]);
    expect(plan.retargetDrafts).toEqual([{ assignee_profile_id: "ta-1", submission_id: 100, rubric_part_id: null }]);
    expect(plan.contestedRowIds).toEqual([]);
  });

  it("still repairs a stale whole-rubric row when nothing else claims the submission", () => {
    const plan = planStaleRetargets([
      row({ rowId: 1, rawSubmissionId: 100, activeSubmissionId: 200, rubricPartId: null })
    ]);
    expect(plan.retargetDrafts).toHaveLength(1);
    expect(plan.contestedRowIds).toEqual([]);
  });

  it("passes through rows that are not stale, without repairing anything", () => {
    const plan = planStaleRetargets([row({ rowId: 1, rawSubmissionId: 100, activeSubmissionId: 100 })]);
    expect(plan.retargetDrafts).toEqual([]);
    expect(plan.contestedRowIds).toEqual([]);
    expect(plan.existing).toEqual([{ assignee_profile_id: "ta-1", submission_id: 100, rubric_part_id: null }]);
  });

  it("does not repoint a stale row whose reviewer is conflicted with the current submission", () => {
    // bulk_assign_reviews would skip the retarget, so the command used to report a repair that
    // never happened, and the stale row's coverage kept the current submission from being drafted.
    const plan = planStaleRetargets(
      [
        row({ rowId: 1, rawSubmissionId: 100, activeSubmissionId: 200, rubricPartId: 1 }),
        row({ rowId: 1, rawSubmissionId: 100, activeSubmissionId: 200, rubricPartId: 2 })
      ],
      (r) => (r.assignee === "ta-1" && r.activeSubmissionId === 200 ? "grading_conflict" : null)
    );
    expect(plan.retargetDrafts).toEqual([]);
    expect(plan.staleDueDates.size).toBe(0);
    // No coverage, so the allocator can give submission 200 to someone else.
    expect(plan.existing).toEqual([]);
    // One entry per row, however many parts it covers.
    expect(plan.blockedRows).toEqual([
      {
        review_assignment_id: 1,
        assignee_profile_id: "ta-1",
        stale_submission_id: 100,
        submission_id: 200,
        reason: "grading_conflict"
      }
    ]);
    expect(plan.contestedRowIds).toEqual([]);
  });

  it("does not repoint a stale row whose reviewer can no longer be given reviews", () => {
    const plan = planStaleRetargets(
      [
        row({ rowId: 1, rawSubmissionId: 100, activeSubmissionId: 200 }),
        row({ rowId: 2, assignee: "ta-2", rawSubmissionId: 300, activeSubmissionId: 400 })
      ],
      (r) => (r.assignee === "ta-1" ? "assignee_ineligible" : null)
    );
    expect(plan.retargetDrafts).toEqual([{ assignee_profile_id: "ta-2", submission_id: 300, rubric_part_id: null }]);
    expect(plan.existing).toEqual([{ assignee_profile_id: "ta-2", submission_id: 400, rubric_part_id: null }]);
    expect(plan.blockedRows.map((b) => [b.review_assignment_id, b.reason])).toEqual([[1, "assignee_ineligible"]]);
  });

  it("asks about stale, uncontested rows only", () => {
    const asked: number[] = [];
    const plan = planStaleRetargets(
      [
        row({ rowId: 1, rawSubmissionId: 100, activeSubmissionId: 100 }),
        row({ rowId: 2, rawSubmissionId: 200, activeSubmissionId: 300 }),
        row({ rowId: 3, assignee: "ta-3", rawSubmissionId: 300, activeSubmissionId: 300 })
      ],
      (r) => {
        asked.push(r.rowId);
        return "grading_conflict";
      }
    );
    // Row 1 is current and row 2 is contested by row 3, so both keep their coverage.
    expect(asked).toEqual([]);
    expect(plan.blockedRows).toEqual([]);
    expect(plan.contestedRowIds).toEqual([2]);
    expect(plan.existing).toHaveLength(3);
  });
});

describe("reconcileRetargetOutcome", () => {
  const row = (over: Partial<ExistingAssignmentRow>): ExistingAssignmentRow => ({
    rowId: 1,
    assignee: "ta-1",
    rawSubmissionId: 100,
    activeSubmissionId: 200,
    rubricPartId: null,
    dueDate: "2026-03-01T05:00:00Z",
    ...over
  });

  it("counts each repaired row once, however many parts it covers", () => {
    const outcome = reconcileRetargetOutcome(
      [
        row({ rowId: 1, rubricPartId: 1 }),
        row({ rowId: 1, rubricPartId: 2 }),
        row({ rowId: 2, assignee: "ta-2", rawSubmissionId: 101, activeSubmissionId: 201 })
      ],
      { conflictSubmissionIds: [], autoAssignedSubmissionIds: [] },
      new Map()
    );
    expect(outcome).toEqual({ retargetedCount: 2, skippedRows: [], unverifiedRowIds: [] });
  });

  it("tells a skipped row from a repaired one on the same stale submission (#1530 review delta 3 L1)", () => {
    // By-part grading: X (ta-1, part 1) and Y (ta-2, part 2) on stale submission 100. A conflict
    // between ta-1 and the student is recorded mid-run, so the RPC skips X, repoints Y and reports
    // submission 100. Matching by submission alone reported Y as skipped too, dropped its deadline
    // restore and told the operator to clear valid work.
    const x = row({ rowId: 1, assignee: "ta-1", rubricPartId: 1 });
    const y = row({ rowId: 2, assignee: "ta-2", rubricPartId: 2 });
    const outcome = reconcileRetargetOutcome(
      [x, y],
      { conflictSubmissionIds: [100], autoAssignedSubmissionIds: [] },
      new Map([
        [1, 100],
        [2, 200]
      ])
    );
    expect(outcome.retargetedCount).toBe(1);
    expect(outcome.skippedRows).toEqual([
      {
        review_assignment_id: 1,
        assignee_profile_id: "ta-1",
        stale_submission_id: 100,
        submission_id: 200,
        reason: "grading_conflict"
      }
    ]);
    expect(outcome.unverifiedRowIds).toEqual([]);
  });

  it("leaves rows on a reported submission unverified when they could not be read back", () => {
    const rows = [row({ rowId: 1 }), row({ rowId: 2, assignee: "ta-2" }), row({ rowId: 3, rawSubmissionId: 101 })];
    // The read failed: neither repaired nor to be cleared.
    const skipped = { conflictSubmissionIds: [100], autoAssignedSubmissionIds: [] };
    expect(reconcileRetargetOutcome(rows, skipped, null)).toEqual({
      retargetedCount: 1,
      skippedRows: [],
      unverifiedRowIds: [1, 2]
    });
    // The read did not return row 2 (deleted meanwhile).
    expect(reconcileRetargetOutcome(rows, skipped, new Map([[1, 200]]))).toEqual({
      retargetedCount: 2,
      skippedRows: [],
      unverifiedRowIds: [2]
    });
  });

  it("reports a repair skipped because automation assigned the stale submission (#1543 review L3)", () => {
    // Row 1 (ta-1) on stale submission 100, where grading automation has a review for ta-3: the RPC
    // skips the repair and reports 100 under skipped_auto_assigned, not skipped_conflicts. Row 2
    // on stale submission 101 was repointed. Row 3 sits on 102, reported in both lists.
    const rows = [
      row({ rowId: 1 }),
      row({ rowId: 2, assignee: "ta-2", rawSubmissionId: 101, activeSubmissionId: 201 }),
      row({ rowId: 3, assignee: "ta-2", rawSubmissionId: 102, activeSubmissionId: 202 })
    ];
    const outcome = reconcileRetargetOutcome(
      rows,
      { conflictSubmissionIds: [102], autoAssignedSubmissionIds: [100, 101, 102] },
      new Map([
        [1, 100],
        [2, 201],
        [3, 102]
      ])
    );
    expect(outcome.retargetedCount).toBe(1);
    expect(outcome.skippedRows.map((skippedRow) => [skippedRow.review_assignment_id, skippedRow.reason])).toEqual([
      [1, "auto_assigned"],
      [3, "grading_conflict"]
    ]);
    expect(outcome.unverifiedRowIds).toEqual([]);
  });
  it("labels each row on a submission in both skip lists by its own reviewer (#1543 delta L4)", () => {
    // By-part grading: X (ta-1, part 1) and Y (ta-2, part 2) on stale submission 100. A conflict
    // between ta-1 and the student was recorded mid-run, and automation gave submission 100 to
    // ta-3, so the RPC skipped both and reported 100 in both lists. Only ta-1 has the conflict.
    const x = row({ rowId: 1, assignee: "ta-1", rubricPartId: 1 });
    const y = row({ rowId: 2, assignee: "ta-2", rubricPartId: 2 });
    const skipped = { conflictSubmissionIds: [100], autoAssignedSubmissionIds: [100] };
    const pointsAt = new Map([
      [1, 100],
      [2, 100]
    ]);
    const reasons = (outcome: ReturnType<typeof reconcileRetargetOutcome>) =>
      outcome.skippedRows.map((skippedRow) => [skippedRow.review_assignment_id, skippedRow.reason]);

    const conflictedNow = jest.fn((r: ExistingAssignmentRow) => r.assignee === "ta-1");
    expect(reasons(reconcileRetargetOutcome([x, y], skipped, pointsAt, conflictedNow))).toEqual([
      [1, "grading_conflict"],
      [2, "auto_assigned"]
    ]);
    // Asked only about rows whose submission is in both lists.
    const single = row({ rowId: 3, assignee: "ta-2", rawSubmissionId: 101, activeSubmissionId: 201 });
    conflictedNow.mockClear();
    reconcileRetargetOutcome(
      [single],
      { conflictSubmissionIds: [101], autoAssignedSubmissionIds: [] },
      new Map([[3, 101]]),
      conflictedNow
    );
    expect(conflictedNow).not.toHaveBeenCalled();
    // When the conflicts could not be read again, both fall back to the RPC's first check.
    expect(reasons(reconcileRetargetOutcome([x, y], skipped, pointsAt, () => undefined))).toEqual([
      [1, "grading_conflict"],
      [2, "grading_conflict"]
    ]);
  });

  it("reports a repair the RPC would not move onto a current submission already assigned (#1543 delta L3)", () => {
    // Grading automation assigned current submissions 200 and 201 after the plan was built. The
    // RPC leaves rows 1 and 2 on their stale submissions and names them, so no read-back is needed
    // (an empty map would otherwise leave them unverified). Row 2's stale submission is also in
    // the conflict list, for another row; the RPC's own report for row 2 wins.
    const rows = [
      row({ rowId: 1 }),
      row({ rowId: 2, assignee: "ta-2", rawSubmissionId: 101, activeSubmissionId: 201 })
    ];
    const outcome = reconcileRetargetOutcome(
      rows,
      { conflictSubmissionIds: [101], autoAssignedSubmissionIds: [], retargetSkippedRowIds: [1, 2] },
      new Map()
    );
    expect(outcome).toEqual({
      retargetedCount: 0,
      skippedRows: [
        {
          review_assignment_id: 1,
          assignee_profile_id: "ta-1",
          stale_submission_id: 100,
          submission_id: 200,
          reason: "current_submission_assigned"
        },
        {
          review_assignment_id: 2,
          assignee_profile_id: "ta-2",
          stale_submission_id: 101,
          submission_id: 201,
          reason: "current_submission_assigned"
        }
      ],
      unverifiedRowIds: []
    });
  });

  it("reports a repair skipped because the current submission is not ready to grade, without a read-back", () => {
    // Current submission 200 is still syncing, so the RPC skipped every draft on stale submission
    // 100 before its other checks. Its readiness skip names the drafted (stale) submission. Row 2
    // on 101 was repointed. The empty map would leave a conflict or automation skip unverified.
    const rows = [
      row({ rowId: 1, rubricPartId: 1 }),
      row({ rowId: 1, rubricPartId: 2 }),
      row({ rowId: 2, assignee: "ta-2", rawSubmissionId: 101, activeSubmissionId: 201 })
    ];
    const outcome = reconcileRetargetOutcome(
      rows,
      { conflictSubmissionIds: [], autoAssignedSubmissionIds: [], unreadySubmissionIds: [100] },
      new Map()
    );
    expect(outcome).toEqual({
      retargetedCount: 1,
      skippedRows: [
        {
          review_assignment_id: 1,
          assignee_profile_id: "ta-1",
          stale_submission_id: 100,
          submission_id: 200,
          reason: "submission_not_ready"
        }
      ],
      unverifiedRowIds: []
    });
  });
});

describe("bulk_assign_reviews slot coverage is a CSV-only opt-in (#1205)", () => {
  // Grader X (disabled) still holds a review on student S's superseded submission 100; S's active
  // submission is 200. Before the fix, round-robin asked the RPC to skip covered slots, and the
  // RPC counted X's stale row as coverage of S, so the draft for 200 was skipped as "assigned
  // concurrently" on every run and 200 was never assigned.
  const staleByDisabledReviewer: ExistingAssignmentRow = {
    rowId: 7,
    assignee: GRADER_C,
    rawSubmissionId: 100,
    activeSubmissionId: 200,
    rubricPartId: null,
    dueDate: "2026-03-01T05:00:00Z"
  };

  it("round-robin drafts the current submission and sends no coverage check to the RPC", () => {
    const plan = planStaleRetargets([staleByDisabledReviewer], (r) =>
      r.assignee === GRADER_C ? "assignee_ineligible" : null
    );
    expect(plan.blockedRows.map((b) => b.review_assignment_id)).toEqual([7]);
    expect(plan.retargetDrafts).toEqual([]);

    const { drafts, skippedAlreadyAssigned } = allocateRoundRobin({
      submissionIds: [200],
      assigneeProfileIds: [GRADER_A, GRADER_B],
      rubricPartIds: null,
      existing: plan.existing
    });
    expect(skippedAlreadyAssigned).toBe(0);
    expect(drafts).toEqual([{ assignee_profile_id: GRADER_A, submission_id: 200, rubric_part_id: null }]);

    // The round-robin write leaves p_skip_covered_slots off, so bulk_assign_reviews keeps the
    // draft instead of matching it against the blocked stale row.
    const args = bulkAssignSlotCoverageArgs(false);
    expect(args).toEqual({});
    expect(args).not.toHaveProperty("p_skip_covered_slots");
  });

  it("the CSV path still asks the RPC to skip covered slots", () => {
    expect(bulkAssignSlotCoverageArgs(true)).toEqual({ p_skip_covered_slots: true });
  });
});
