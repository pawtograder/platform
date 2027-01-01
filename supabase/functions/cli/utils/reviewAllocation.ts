/**
 * Round-robin allocation of grading work for `reviews assign`.
 *
 * Kept free of any Supabase dependency so it can be unit tested directly. The
 * command handler gathers submissions, the staff pool, rubric parts, existing
 * assignments, and grading conflicts, then hands them here.
 *
 * This is deliberately simpler than the web UI's bulk-assign page, which runs a
 * min-cost-flow solver over per-TA capacities and historical workload
 * (`app/course/[course_id]/manage/assignments/[assignment_id]/reviews/assignmentCalculator.tsx`).
 * The CLI aims for an even, reproducible split; anything more finely weighted goes
 * through `--file` with an explicit manifest.
 */

export interface DraftAssignment {
  assignee_profile_id: string;
  submission_id: number;
  /** null means the assignment covers the whole rubric rather than one part. */
  rubric_part_id: number | null;
}

export interface AllocateRoundRobinInput {
  /** Submissions to be reviewed. */
  submissionIds: number[];
  /** Eligible reviewers (staff private profile ids). */
  assigneeProfileIds: string[];
  /** Rubric parts to fan out over, or null to assign the whole rubric once. */
  rubricPartIds: number[] | null;
  /**
   * Assignments that already exist. Used twice: to skip work that is already
   * assigned, and to seed each reviewer's load so a re-run spreads new work
   * across the people who have least so far.
   */
  existing: DraftAssignment[];
  /**
   * Reviewers who must not be given a particular submission, keyed by
   * submission id. Built from `grading_conflicts` and from group membership, so
   * nobody is asked to grade their own work or a student they are conflicted
   * with.
   */
  excludedBySubmission?: Map<number, Set<string>>;
}

export interface AllocateRoundRobinResult {
  drafts: DraftAssignment[];
  /** (submission, part) pairs that already had an assignee. */
  skippedAlreadyAssigned: number;
  /**
   * Pairs with no eligible reviewer left after exclusions. These are reported
   * rather than silently dropped — an operator needs to know that some
   * submissions went unassigned.
   */
  unassignable: Array<{ submission_id: number; rubric_part_id: number | null }>;
}

/**
 * Deals each (submission, rubric part) pair to the eligible reviewer holding the
 * least work, breaking ties by profile id. Inputs are sorted first, so the same
 * inputs always produce the same output.
 *
 * Coverage, not key equality, decides what is already assigned. An assignment
 * with no rubric-part links covers the *whole* rubric, so it also covers every
 * individual part: treating `submission:null` as merely a different key from
 * `submission:<part>` meant `--by-part` after a whole-rubric assignment re-dealt
 * every part, and `bulk_assign_reviews` would then either duplicate the work
 * across assignees or, reusing the same assignee's row, silently narrow that
 * whole-rubric assignment down to the added parts. The reverse direction was
 * equally wrong.
 */
export function allocateRoundRobin(input: AllocateRoundRobinInput): AllocateRoundRobinResult {
  const submissionIds = [...new Set(input.submissionIds)].sort((a, b) => a - b);
  const assignees = [...new Set(input.assigneeProfileIds)].sort((a, b) => a.localeCompare(b));
  const parts = input.rubricPartIds === null ? [null] : [...new Set(input.rubricPartIds)].sort((a, b) => a - b);

  /** Submissions already covered by a whole-rubric assignment. */
  const wholeRubricCovered = new Set<number>();
  /** submission id -> rubric part ids already assigned individually. */
  const partsCovered = new Map<number, Set<number>>();
  for (const e of input.existing) {
    if (e.rubric_part_id === null) {
      wholeRubricCovered.add(e.submission_id);
    } else {
      const set = partsCovered.get(e.submission_id) ?? new Set<number>();
      set.add(e.rubric_part_id);
      partsCovered.set(e.submission_id, set);
    }
  }

  /** Whether this (submission, part) slot is already someone's job. */
  const isCovered = (submissionId: number, rubricPartId: number | null): boolean => {
    if (wholeRubricCovered.has(submissionId)) return true;
    const covered = partsCovered.get(submissionId);
    if (!covered || covered.size === 0) return false;
    // A whole-rubric draft would overlap any part that is already assigned;
    // "the remaining parts" is not expressible as a single assignment.
    if (rubricPartId === null) return true;
    return covered.has(rubricPartId);
  };

  const load = new Map<string, number>();
  for (const id of assignees) load.set(id, 0);
  for (const e of input.existing) {
    // Only count load for people in the current pool; work held by someone
    // outside it should not skew the split.
    if (load.has(e.assignee_profile_id)) {
      load.set(e.assignee_profile_id, load.get(e.assignee_profile_id)! + 1);
    }
  }

  const drafts: DraftAssignment[] = [];
  const unassignable: AllocateRoundRobinResult["unassignable"] = [];
  let skippedAlreadyAssigned = 0;

  for (const submissionId of submissionIds) {
    const excluded = input.excludedBySubmission?.get(submissionId);
    // Hoisted: exclusions are per submission and do not vary across its rubric parts, so
    // filtering inside the inner loop rebuilt the same array once per part.
    const eligible = excluded ? assignees.filter((id) => !excluded.has(id)) : assignees;

    for (const rubricPartId of parts) {
      if (isCovered(submissionId, rubricPartId)) {
        skippedAlreadyAssigned++;
        continue;
      }

      if (eligible.length === 0) {
        unassignable.push({ submission_id: submissionId, rubric_part_id: rubricPartId });
        continue;
      }

      let chosen = eligible[0]!;
      for (const candidate of eligible) {
        if (load.get(candidate)! < load.get(chosen)!) chosen = candidate;
      }

      drafts.push({ assignee_profile_id: chosen, submission_id: submissionId, rubric_part_id: rubricPartId });
      load.set(chosen, load.get(chosen)! + 1);
    }
  }

  return { drafts, skippedAlreadyAssigned, unassignable };
}

/** Who a submission belongs to: a group, or an individual student. */
export interface SubmissionOwner {
  groupId: number | null;
  profileId: string | null;
}

/**
 * Indexes active submissions by owner, so a stale submission id can be mapped
 * onto whatever is current for the same student or group.
 */
export function buildActiveSubmissionIndex(
  active: Array<{ id: number; profile_id: string | null; assignment_group_id: number | null }>
): Map<string, number> {
  const index = new Map<string, number>();
  for (const submission of active) {
    if (submission.assignment_group_id != null) {
      index.set(`g:${submission.assignment_group_id}`, submission.id);
    }
    if (submission.profile_id) {
      index.set(`p:${submission.profile_id}`, submission.id);
    }
  }
  return index;
}

/**
 * The current active submission for `owner`, falling back to `fallbackId`.
 *
 * Existing review assignments can point at a submission that a resubmission has
 * since superseded. Comparing raw ids would make the student's current
 * submission look unassigned, so the allocator would draft it again — usually to
 * a different assignee, since the stale assignment still counts toward reviewer
 * load. `bulk_assign_reviews` only retargets rows its own drafts touch, so the
 * stale assignment would survive and the submission would be graded twice.
 *
 * Group ownership wins over the individual profile: a group submission carries
 * both, and the group is the unit the assignment follows.
 */
export function activeSubmissionFor(
  owner: SubmissionOwner | null,
  fallbackId: number,
  index: Map<string, number>
): number {
  if (!owner) return fallbackId;
  if (owner.groupId != null) return index.get(`g:${owner.groupId}`) ?? fallbackId;
  if (owner.profileId) return index.get(`p:${owner.profileId}`) ?? fallbackId;
  return fallbackId;
}

export interface ExistingCoverageRow {
  assignee: string;
  /** The submission the row points at, which may have been superseded. */
  rawSubmissionId: number;
  /** The row's submission as embedded by the query, or null when it did not load. */
  submission: { is_active: boolean; profile_id: string | null; assignment_group_id: number | null } | null;
  /** Empty for a whole-rubric assignment. */
  rubricPartIds: number[];
  /** Existing due date on the review_assignment row, when loaded. */
  dueDate?: string | null;
  /** Existing completion timestamp on the review_assignment row, when loaded. */
  completedAt?: string | null;
}

/**
 * Existing review assignments flattened to coverage, in *active* submission ids.
 *
 * The remap is the point. An existing assignment can name a submission that a
 * resubmission has superseded, while a `--file` manifest names the active one — so
 * comparing raw ids reported no overlap and let the manifest add a second reviewer for
 * work already assigned. `bulk_assign_reviews` retargets only the rows its own drafts
 * touch, so the stale row survives and the submission is graded twice.
 *
 * A row whose submission is already active maps to itself. A row with no embedded
 * submission, or whose owner has no active submission at all, keeps its raw id: the
 * conservative choice, since coverage is still reported, just not merged with anything.
 */
export function flattenExistingCoverage(
  rows: ExistingCoverageRow[],
  activeByOwner: Map<string, number>
): DraftAssignment[] {
  return flattenExistingCoverageWithStaleness(rows, activeByOwner).map(
    ({ assignee_profile_id, submission_id, rubric_part_id }) => ({ assignee_profile_id, submission_id, rubric_part_id })
  );
}

/** Coverage in active submission ids that still says which entries point at a superseded submission. */
export interface StaleAwareCoverage extends DraftAssignment {
  /**
   * The superseded submission the review assignment still points at, when `submission_id` was
   * remapped from it; null when the assignment is on `submission_id` itself.
   */
  stale_submission_id: number | null;
  /** Current due date of the review_assignment row, when provided by the caller. */
  due_date?: string | null;
  /** Non-null when the review_assignment row is already completed, when provided by the caller. */
  completed_at?: string | null;
}

/**
 * {@link flattenExistingCoverage}, keeping the submission each assignment really points at.
 *
 * The CSV resolver needs the difference. A stale assignment counts as coverage for overlap checks,
 * but it is not the grader holding the active submission: reporting it as `already_assigned` left
 * the grader on the obsolete submission, and `bulk_assign_reviews` only repairs it when a draft
 * names the superseded submission.
 */
export function flattenExistingCoverageWithStaleness(
  rows: ExistingCoverageRow[],
  activeByOwner: Map<string, number>
): StaleAwareCoverage[] {
  const out: StaleAwareCoverage[] = [];
  for (const row of rows) {
    const submissionId =
      row.submission && row.submission.is_active === false
        ? activeSubmissionFor(
            { groupId: row.submission.assignment_group_id, profileId: row.submission.profile_id },
            row.rawSubmissionId,
            activeByOwner
          )
        : row.rawSubmissionId;
    const staleSubmissionId = submissionId !== row.rawSubmissionId ? row.rawSubmissionId : null;
    const partIds: Array<number | null> = row.rubricPartIds.length === 0 ? [null] : row.rubricPartIds;
    for (const partId of partIds) {
      const entry: StaleAwareCoverage = {
        assignee_profile_id: row.assignee,
        submission_id: submissionId,
        rubric_part_id: partId,
        stale_submission_id: staleSubmissionId
      };
      if (row.dueDate !== undefined) entry.due_date = row.dueDate;
      if (row.completedAt !== undefined) entry.completed_at = row.completedAt;
      out.push(entry);
    }
  }
  return out;
}

/**
 * Coverage conflicts in an explicit set of drafts.
 *
 * The round-robin path cannot produce these — `allocateRoundRobin` skips anything
 * already covered — but an explicit `--file` manifest bypasses that reasoning
 * entirely, and `bulk_assign_reviews` does not check coverage either. Two shapes
 * corrupt grading state:
 *
 *   - A whole-rubric draft and a part draft for the same submission. The RPC
 *     reuses the assignee's row and adds the part link, converting a whole-rubric
 *     assignment into a part-only one — silently narrowing what gets graded.
 *   - Overlapping drafts for different assignees, which duplicates the work.
 *
 * Checked against the manifest's own entries and against what already exists.
 */
export function findCoverageConflicts(drafts: DraftAssignment[], existing: DraftAssignment[]): string[] {
  const conflicts: string[] = [];

  const wholeRubric = new Map<number, Set<string>>();
  const byPart = new Map<string, Set<string>>();
  /** Part ids claimed per submission, so the whole-rubric overlap check is a lookup. */
  const partsBySubmission = new Map<number, Set<number>>();
  const record = <K>(map: Map<K, Set<string>>, key: K, assignee: string) => {
    const set = map.get(key) ?? new Set<string>();
    set.add(assignee);
    map.set(key, set);
  };

  for (const entry of [...existing, ...drafts]) {
    if (entry.rubric_part_id === null) {
      record(wholeRubric, entry.submission_id, entry.assignee_profile_id);
    } else {
      record(byPart, `${entry.submission_id}:${entry.rubric_part_id}`, entry.assignee_profile_id);
      const claimed = partsBySubmission.get(entry.submission_id) ?? new Set<number>();
      claimed.add(entry.rubric_part_id);
      partsBySubmission.set(entry.submission_id, claimed);
    }
  }

  const seen = new Set<string>();
  for (const draft of drafts) {
    const submissionId = draft.submission_id;

    if (draft.rubric_part_id === null) {
      // A lookup, not a scan. Spreading and prefix-matching every part key once per
      // whole-rubric draft was quadratic: a 5,000-entry manifest against an assignment
      // with 5,500 part claims did ~27M string comparisons to answer an O(1) question.
      const parts = [...(partsBySubmission.get(submissionId) ?? [])].sort((a, b) => a - b);
      if (parts.length > 0 && !seen.has(`whole:${submissionId}`)) {
        seen.add(`whole:${submissionId}`);
        conflicts.push(
          `submission ${submissionId}: a whole-rubric assignment overlaps part assignment(s) ` + parts.join(", ")
        );
      }
      const holders = wholeRubric.get(submissionId);
      if (holders && holders.size > 1 && !seen.has(`dupwhole:${submissionId}`)) {
        seen.add(`dupwhole:${submissionId}`);
        conflicts.push(`submission ${submissionId}: assigned to more than one reviewer for the whole rubric`);
      }
    } else {
      const key = `${submissionId}:${draft.rubric_part_id}`;
      if (wholeRubric.has(submissionId) && !seen.has(`whole:${submissionId}`)) {
        seen.add(`whole:${submissionId}`);
        conflicts.push(
          `submission ${submissionId}: rubric part ${draft.rubric_part_id} overlaps an existing ` +
            "whole-rubric assignment, which would be narrowed to that part"
        );
      }
      const holders = byPart.get(key);
      if (holders && holders.size > 1 && !seen.has(`dup:${key}`)) {
        seen.add(`dup:${key}`);
        conflicts.push(
          `submission ${submissionId}, rubric part ${draft.rubric_part_id}: assigned to more than one reviewer`
        );
      }
    }
  }

  return conflicts;
}

/** Per-reviewer draft counts, for the summary the CLI prints. */
export function summarizeLoad(drafts: DraftAssignment[]): Array<{ assignee_profile_id: string; count: number }> {
  const counts = new Map<string, number>();
  for (const d of drafts) {
    counts.set(d.assignee_profile_id, (counts.get(d.assignee_profile_id) ?? 0) + 1);
  }
  return [...counts.entries()]
    .map(([assignee_profile_id, count]) => ({ assignee_profile_id, count }))
    .sort((a, b) => b.count - a.count || a.assignee_profile_id.localeCompare(b.assignee_profile_id));
}

/** An existing review assignment, flattened onto the rubric part it covers. */
export interface ExistingAssignmentRow {
  /** `review_assignments.id`. Several flattened rows can share one, under by-part grading. */
  rowId: number;
  assignee: string;
  /** The submission the row points at, which may have been superseded. */
  rawSubmissionId: number;
  /** The current active submission for that student or group. */
  activeSubmissionId: number;
  rubricPartId: number | null;
  dueDate: string;
}

/**
 * Why a stale row is not moved onto the current submission:
 * - `grading_conflict`: its reviewer has a grading conflict with, or is, one of its submitters;
 * - `assignee_ineligible`: its reviewer can no longer be given reviews (their role is disabled,
 *   or their class role does not hold grade_submissions), so bulk_assign_reviews would refuse it;
 * - `auto_assigned`: only after the write. bulk_assign_reviews skipped the repair because grading
 *   automation had given the stale submission to another grader, so this row is redundant.
 * - `current_submission_assigned`: only after the write. The current submission already had an
 *   overlapping review, so bulk_assign_reviews left the row where it was.
 * - `submission_not_ready`: only after the write. bulk_assign_reviews skipped the repair because the
 *   current submission is not ready to grade (its files are still syncing, missing or rejected, its
 *   exam scan is not finalized, or a newer submission is syncing). A later run can repair the row.
 */
export type StaleRetargetBlock =
  | "grading_conflict"
  | "assignee_ineligible"
  | "auto_assigned"
  | "current_submission_assigned"
  | "submission_not_ready";

/** A stale row that is not repointed, because its reviewer must not have the current submission. */
export interface BlockedStaleRow {
  review_assignment_id: number;
  assignee_profile_id: string;
  stale_submission_id: number;
  submission_id: number;
  reason: StaleRetargetBlock;
}

export interface StaleRetargetPlan {
  /** Coverage as it will read after repair, for seeding the allocator. */
  existing: DraftAssignment[];
  /** Repairs to submit, naming the stale submission id the RPC will retarget. */
  retargetDrafts: DraftAssignment[];
  /** Original deadlines to restore after the RPC rewrites them, by row id. */
  staleDueDates: Map<number, string>;
  /** Stale rows left alone because repairing them would collide. */
  contestedRowIds: number[];
  /**
   * Stale rows left alone because their reviewer must not have the current submission. They
   * don't count as coverage, so the allocator can give the current submission to someone else;
   * the stale rows themselves want clearing.
   */
  blockedRows: BlockedStaleRow[];
}

/**
 * Decides which stale review assignments can be repointed at the current submission.
 *
 * The decision is per `review_assignments` row, not per rubric part, because
 * `bulk_assign_reviews` retargets a whole row including all of its part links. Deciding
 * per part let a row covering parts 1 and 2 queue a repair for part 2 while part 1 was
 * skipped as contested — and the repair dragged part 1 along anyway, either duplicating
 * the existing part-1 assignment or tripping the
 * (assignee_profile_id, submission_review_id) uniqueness constraint and aborting the RPC.
 *
 * A contested row is left alone rather than repaired: with the same assignee the retarget
 * collides, and with a different assignee two reviewers end up holding the same work.
 * Neither is fixable from here — the redundant stale row wants deleting, which staff do on the
 * assignment's Manage Review Assignments page, since the CLI has no command for it — so it is
 * reported instead.
 */
export function planStaleRetargets(
  rows: ExistingAssignmentRow[],
  /**
   * Why this stale row's reviewer must not be moved onto its current submission, or null when
   * they may. Asked once per uncontested stale row.
   */
  blockRetarget: (row: ExistingAssignmentRow) => StaleRetargetBlock | null = () => null
): StaleRetargetPlan {
  // Occupancy per active submission, split into whole-rubric claims and per-part ones.
  //
  // Whole-rubric coverage overlaps *every* part, so `submission:all` and
  // `submission:3` are not unrelated keys: comparing them as exact strings let a stale
  // whole-rubric row retarget onto a submission that already had part assignments (and
  // a stale part retarget onto an existing whole-rubric row), which is the overlapping
  // grading work and uniqueness-constraint abort this function exists to prevent.
  const wholeRubricClaims = new Map<number, number>();
  /** Every part claim on a submission, however many distinct parts. */
  const anyPartClaims = new Map<number, number>();
  const partClaims = new Map<string, number>();
  const partKey = (submissionId: number, rubricPartId: number) => `${submissionId}:${rubricPartId}`;
  const bump = <K>(map: Map<K, number>, key: K) => map.set(key, (map.get(key) ?? 0) + 1);

  for (const row of rows) {
    if (row.rubricPartId === null) {
      bump(wholeRubricClaims, row.activeSubmissionId);
    } else {
      bump(anyPartClaims, row.activeSubmissionId);
      bump(partClaims, partKey(row.activeSubmissionId, row.rubricPartId));
    }
  }

  /** How many claims overlap this row's coverage on the active submission, itself included. */
  const overlappingClaims = (row: ExistingAssignmentRow): number => {
    const whole = wholeRubricClaims.get(row.activeSubmissionId) ?? 0;
    // A whole-rubric row overlaps every part on that submission; a part row overlaps
    // only its own part, plus any whole-rubric claim.
    if (row.rubricPartId === null) return whole + (anyPartClaims.get(row.activeSubmissionId) ?? 0);
    return whole + (partClaims.get(partKey(row.activeSubmissionId, row.rubricPartId)) ?? 0);
  };

  const contested = new Set<number>();
  for (const row of rows) {
    if (row.activeSubmissionId === row.rawSubmissionId) continue;
    if (overlappingClaims(row) > 1) contested.add(row.rowId);
  }

  // Per row, like `contested`: the RPC moves a whole row, and every part of a row has the same
  // reviewer and submission. bulk_assign_reviews would skip a conflicted retarget, leaving the
  // stale row in place while the command reported it repaired, and it refuses the whole call for
  // a reviewer who can no longer be given reviews.
  const blocked = new Map<number, BlockedStaleRow>();
  for (const row of rows) {
    if (row.activeSubmissionId === row.rawSubmissionId || contested.has(row.rowId) || blocked.has(row.rowId)) continue;
    const reason = blockRetarget(row);
    if (reason === null) continue;
    blocked.set(row.rowId, {
      review_assignment_id: row.rowId,
      assignee_profile_id: row.assignee,
      stale_submission_id: row.rawSubmissionId,
      submission_id: row.activeSubmissionId,
      reason
    });
  }

  const existing: DraftAssignment[] = [];
  const retargetDrafts: DraftAssignment[] = [];
  const staleDueDates = new Map<number, string>();
  for (const row of rows) {
    // A blocked row covers nothing: its reviewer must not have the current submission, so
    // the allocator is left free to give it to someone else.
    if (blocked.has(row.rowId)) continue;
    // Coverage is recorded against the active submission either way: a repaired row will
    // point there, and a contested one is already covered there by whatever contests it.
    existing.push({
      assignee_profile_id: row.assignee,
      submission_id: row.activeSubmissionId,
      rubric_part_id: row.rubricPartId
    });
    if (row.activeSubmissionId === row.rawSubmissionId || contested.has(row.rowId)) continue;

    retargetDrafts.push({
      assignee_profile_id: row.assignee,
      submission_id: row.rawSubmissionId,
      rubric_part_id: row.rubricPartId
    });
    staleDueDates.set(row.rowId, row.dueDate);
  }

  return {
    existing,
    retargetDrafts,
    staleDueDates,
    contestedRowIds: [...contested],
    blockedRows: [...blocked.values()]
  };
}

/** What became of the planned retargets after bulk_assign_reviews ran. */
export interface RetargetOutcome {
  /** Distinct rows repointed at their current submission. */
  retargetedCount: number;
  /**
   * Rows the RPC left on their stale submission: a grading conflict was recorded after the plan,
   * grading automation assigned the stale submission to another grader, the current submission was
   * not ready to grade (`submission_not_ready`), or it already had an overlapping review
   * (`current_submission_assigned`). Only the last kind had its due date rewritten by the RPC: the
   * other drafts were skipped before it touched the row.
   */
  skippedRows: BlockedStaleRow[];
  /** Rows on a submission the RPC reported whose state could not be read back. */
  unverifiedRowIds: number[];
}

/**
 * Which planned retargets bulk_assign_reviews repaired and which it skipped.
 *
 * The RPC moves a stale row onto its current submission unless one of four checks stops it. Three
 * skip the draft before the row is touched: the current submission is not ready to grade, the
 * reviewer has a grading conflict with the submission (the plan left those out, so only a conflict
 * recorded while the command ran does this), or the stale submission has a review grading
 * automation made for another grader. For those the RPC reports the skipped submission ids, not
 * the drafts. The fourth runs when the row is about to be moved: the current submission already
 * has an overlapping review, as when automation assigned it after the plan. The RPC names those
 * rows (`retargetSkippedRowIds`) and leaves them on the stale submission.
 *
 * The readiness check comes first and skips every draft of the submission, so a row on a stale
 * submission in `unreadySubmissionIds` was skipped for that reason; it needs no read back.
 *
 * A retarget draft names the stale submission, which no new draft does, but under by-part grading
 * two rows with different reviewers can share one stale submission, and only one of them may have
 * been skipped. So each row on a reported submission is decided by where it points now
 * (`currentSubmissionByRowId`, read back from review_assignments): still at the stale submission
 * means skipped, anywhere else repaired. A row the read did not return, or every such row when the
 * read failed (null), is unverified: it is reported neither as repaired nor as needing clearing,
 * and a later run that still finds it stale plans it again.
 *
 * A skipped row on a submission in both lists was skipped for whichever applies to its reviewer.
 * `conflictedNow` says whether the reviewer has a grading conflict with the submission now; it is
 * asked only for such rows, and when it does not know (undefined) the row is reported as a grading
 * conflict, the check the RPC makes first.
 *
 * Rows are counted once, however many rubric parts they cover, so the count matches the
 * per-row `stale_skipped` list printed next to it.
 */
export function reconcileRetargetOutcome(
  retargetRows: ExistingAssignmentRow[],
  skipped: {
    conflictSubmissionIds: Iterable<number>;
    autoAssignedSubmissionIds: Iterable<number>;
    alreadyCoveredSubmissionIds?: Iterable<number>;
    retargetSkippedRowIds?: Iterable<number>;
    unreadySubmissionIds?: Iterable<number>;
  },
  currentSubmissionByRowId: ReadonlyMap<number, number> | null,
  conflictedNow: (row: ExistingAssignmentRow) => boolean | undefined = () => undefined
): RetargetOutcome {
  const conflicted = new Set(skipped.conflictSubmissionIds);
  const autoAssigned = new Set(skipped.autoAssignedSubmissionIds);
  const alreadyCovered = new Set(skipped.alreadyCoveredSubmissionIds ?? []);
  const notMoved = new Set(skipped.retargetSkippedRowIds ?? []);
  const unready = new Set(skipped.unreadySubmissionIds ?? []);
  const seen = new Set<number>();
  const outcome: RetargetOutcome = { retargetedCount: 0, skippedRows: [], unverifiedRowIds: [] };
  const skip = (row: ExistingAssignmentRow, reason: StaleRetargetBlock) =>
    outcome.skippedRows.push({
      review_assignment_id: row.rowId,
      assignee_profile_id: row.assignee,
      stale_submission_id: row.rawSubmissionId,
      submission_id: row.activeSubmissionId,
      reason
    });
  for (const row of retargetRows) {
    if (seen.has(row.rowId)) continue;
    seen.add(row.rowId);
    if (notMoved.has(row.rowId)) {
      skip(row, "current_submission_assigned");
      continue;
    }
    if (unready.has(row.rawSubmissionId)) {
      skip(row, "submission_not_ready");
      continue;
    }
    const inConflicts = conflicted.has(row.rawSubmissionId);
    const inAutoAssigned = autoAssigned.has(row.rawSubmissionId);
    const inAlreadyCovered = alreadyCovered.has(row.rawSubmissionId);
    if (!inConflicts && !inAutoAssigned && !inAlreadyCovered) {
      outcome.retargetedCount++;
      continue;
    }
    const current = currentSubmissionByRowId?.get(row.rowId);
    if (current === undefined) {
      outcome.unverifiedRowIds.push(row.rowId);
    } else if (current === row.rawSubmissionId) {
      const conflictApplies = inConflicts && ((!inAutoAssigned && !inAlreadyCovered) || conflictedNow(row) !== false);
      skip(
        row,
        conflictApplies ? "grading_conflict" : inAutoAssigned ? "auto_assigned" : "current_submission_assigned"
      );
    } else {
      outcome.retargetedCount++;
    }
  }
  return outcome;
}

/**
 * The `p_skip_covered_slots` argument `reviews.assign` passes to `bulk_assign_reviews`.
 *
 * Only a CSV import (#1205) asks the RPC to take the exclusive per-rubric slot lock and skip a
 * draft whose slot another review already covers on the student's active submission. Round-robin
 * allocation and `--file` manifests omit the argument and keep the RPC's default behaviour: the
 * allocator already decides coverage itself, and it treats a stale row whose reviewer may no
 * longer have the work (a disabled reviewer, a grading conflict) as covering nothing, so a
 * server-side coverage check would leave that student's current submission unassigned.
 */
export function bulkAssignSlotCoverageArgs(fromCsv: boolean): { p_skip_covered_slots?: true } {
  return fromCsv ? { p_skip_covered_slots: true } : {};
}
