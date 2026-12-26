import type { SupabaseClient } from "@supabase/supabase-js";
import type { Database } from "@/utils/supabase/SupabaseTypes";

export type CourseGradingProfileRow = Database["public"]["Tables"]["course_grading_profiles"]["Row"];
export type AssignmentGradingPolicyRow = Database["public"]["Tables"]["assignment_grading_policies"]["Row"];
export type CourseGradingReminderSettingsRow = Database["public"]["Tables"]["course_grading_reminder_settings"]["Row"];

export type AssigneePool = "graders" | "instructors" | "instructors_and_graders" | "lab_leaders" | "group_mentors";

export type ReminderCcMode = "none" | "instructors" | "selected_staff";

export const ASSIGNEE_POOL_OPTIONS: ReadonlyArray<{
  value: AssigneePool;
  label: string;
  description: string;
}> = [
  {
    value: "graders",
    label: "Graders (TAs)",
    description: "Distribute evenly across active course graders with grade_submissions capability."
  },
  {
    value: "instructors",
    label: "Instructors",
    description: "Distribute evenly across active course instructors."
  },
  {
    value: "instructors_and_graders",
    label: "Instructors and graders",
    description: "Distribute evenly across all active instructors and graders."
  },
  {
    value: "lab_leaders",
    label: "Lab leaders",
    description: "Assign each submission to an active lab leader of the student's lab section."
  },
  {
    value: "group_mentors",
    label: "Group mentors",
    description: "Assign each group submission to the group's mentor."
  }
];

export const REMINDER_CC_MODE_OPTIONS: ReadonlyArray<{
  value: ReminderCcMode;
  label: string;
  description: string;
}> = [
  {
    value: "none",
    label: "None",
    description: "Send only to the assigned grader."
  },
  {
    value: "instructors",
    label: "All active course instructors",
    description: "CC every active instructor in this course (excluding the recipient)."
  },
  {
    value: "selected_staff",
    label: "Selected course staff",
    description: "CC specific active instructors or graders selected below."
  }
];

export const MAX_REVIEW_DUE_HOURS = 8760;
export const MIN_UPCOMING_HOURS = 1;
export const MAX_UPCOMING_HOURS = 336;
export const MIN_OVERDUE_INTERVAL_HOURS = 1;
export const MAX_OVERDUE_INTERVAL_HOURS = 672;
export const MAX_OVERDUE_GRACE_HOURS = 168;

export function poolLabel(pool: string): string {
  return ASSIGNEE_POOL_OPTIONS.find((opt) => opt.value === pool)?.label ?? pool;
}

export function formatHoursDuration(hours: number): string {
  if (!Number.isFinite(hours) || hours < 0) return "—";
  if (hours === 0) return "0h (at deadline)";
  if (hours % 24 === 0) {
    const days = hours / 24;
    return `${hours}h (${days} ${days === 1 ? "day" : "days"})`;
  }
  if (hours > 24) {
    const days = Math.floor(hours / 24);
    const rem = hours % 24;
    return `${hours}h (${days}d ${rem}h)`;
  }
  return `${hours}h`;
}

export interface GradingProfileDraft {
  name: string;
  description: string;
  is_default: boolean;
  assignee_pool: AssigneePool;
  grader_subset_profile_ids: string[];
  review_due_hours: number;
}

export function validateGradingProfileDraft(draft: GradingProfileDraft): string | null {
  if (draft.name.trim().length === 0) {
    return "Profile name is required.";
  }
  if (!ASSIGNEE_POOL_OPTIONS.some((o) => o.value === draft.assignee_pool)) {
    return "Select a valid assignee pool.";
  }
  if (
    !Number.isInteger(draft.review_due_hours) ||
    draft.review_due_hours < 0 ||
    draft.review_due_hours > MAX_REVIEW_DUE_HOURS
  ) {
    return `Review due offset must be an integer between 0 and ${MAX_REVIEW_DUE_HOURS} hours.`;
  }
  return null;
}

export interface ReminderSettingsDraft {
  upcoming_enabled: boolean;
  upcoming_hours_before: number;
  upcoming_cc_mode: ReminderCcMode;
  overdue_enabled: boolean;
  overdue_interval_hours: number;
  overdue_grace_hours: number;
  overdue_cc_mode: ReminderCcMode;
  cc_staff_profile_ids: string[];
  reply_to_profile_id: string | null;
}

export interface ReminderSettingsNumericFallbacks {
  upcoming_hours_before: number;
  overdue_interval_hours: number;
  overdue_grace_hours: number;
}

/**
 * Resolves a reminder settings draft before validation and persistence.
 * When a reminder type is disabled, its numeric inputs are hidden in the UI,
 * so any cleared or invalid draft input is replaced with the saved/default value
 * rather than blocking the instructor from disabling reminders.
 */
export function resolveReminderSettingsDraft(
  draft: ReminderSettingsDraft,
  fallbacks: ReminderSettingsNumericFallbacks
): ReminderSettingsDraft {
  return {
    ...draft,
    upcoming_hours_before: draft.upcoming_enabled ? draft.upcoming_hours_before : fallbacks.upcoming_hours_before,
    overdue_interval_hours: draft.overdue_enabled ? draft.overdue_interval_hours : fallbacks.overdue_interval_hours,
    overdue_grace_hours: draft.overdue_enabled ? draft.overdue_grace_hours : fallbacks.overdue_grace_hours
  };
}

export function validateReminderSettingsDraft(draft: ReminderSettingsDraft): string | null {
  if (
    !Number.isInteger(draft.upcoming_hours_before) ||
    draft.upcoming_hours_before < MIN_UPCOMING_HOURS ||
    draft.upcoming_hours_before > MAX_UPCOMING_HOURS
  ) {
    return `Before-due reminder lead time must be an integer between ${MIN_UPCOMING_HOURS} and ${MAX_UPCOMING_HOURS} hours (up to 14 days).`;
  }
  if (
    !Number.isInteger(draft.overdue_interval_hours) ||
    draft.overdue_interval_hours < MIN_OVERDUE_INTERVAL_HOURS ||
    draft.overdue_interval_hours > MAX_OVERDUE_INTERVAL_HOURS
  ) {
    return `Overdue reminder repeat interval must be an integer between ${MIN_OVERDUE_INTERVAL_HOURS} and ${MAX_OVERDUE_INTERVAL_HOURS} hours (up to 28 days).`;
  }
  if (
    !Number.isInteger(draft.overdue_grace_hours) ||
    draft.overdue_grace_hours < 0 ||
    draft.overdue_grace_hours > MAX_OVERDUE_GRACE_HOURS
  ) {
    return `Overdue grace period must be an integer between 0 and ${MAX_OVERDUE_GRACE_HOURS} hours (up to 7 days).`;
  }
  const needsSelectedStaff =
    (draft.upcoming_enabled && draft.upcoming_cc_mode === "selected_staff") ||
    (draft.overdue_enabled && draft.overdue_cc_mode === "selected_staff");
  if (needsSelectedStaff && draft.cc_staff_profile_ids.length === 0) {
    return "Select at least one course staff member to CC, or choose a different CC mode.";
  }
  return null;
}

export interface CourseReminderSummary {
  upcoming_grader_count: number;
  upcoming_review_count: number;
  upcoming_assignment_count: number;
  overdue_grader_count: number;
  overdue_review_count: number;
  overdue_assignment_count: number;
  disabled_grader_review_count?: number;
}

export interface AssignmentAutoAssignCoverage {
  eligible_submission_count: number;
  assigned_submission_count: number;
  tombstoned_submission_count: number;
  disabled_grader_review_count: number;
  rubric_checks_count: number;
}

export interface StaffMemberOption {
  private_profile_id: string;
  role: string;
  name: string;
  /** Whether the staff member's class role has `grade_submissions`; undefined when not loaded. */
  can_grade_submissions?: boolean;
}

/**
 * Matches the auto-assignment engine's grader eligibility rules: active staff member must hold
 * `grade_submissions` capability (unless unknown/unset) and match the selected assignee pool.
 */
export function isStaffEligibleForPool(staff: StaffMemberOption, pool: AssigneePool): boolean {
  if (staff.can_grade_submissions === false) return false;
  if (pool === "graders") return staff.role === "grader";
  if (pool === "instructors") return staff.role === "instructor";
  return staff.role === "grader" || staff.role === "instructor";
}

/**
 * Validates that a non-empty grader subset contains at least one active staff member eligible
 * for the selected assignee pool (matching both role and `grade_submissions` capability).
 */
export function validateGraderSubsetForPool(
  subsetIds: string[],
  pool: AssigneePool,
  staffOptions: StaffMemberOption[]
): string | null {
  if (subsetIds.length === 0) return null;
  const eligibleIds = new Set(
    staffOptions.filter((s) => isStaffEligibleForPool(s, pool)).map((s) => s.private_profile_id)
  );
  if (!subsetIds.some((id) => eligibleIds.has(id))) {
    return "Selected grader subset does not include any active staff with grading capability for the selected pool. Clear the subset or select eligible staff.";
  }
  return null;
}

/**
 * The columns Bulk Assign and Reassign read from `grading_conflicts`: who may not grade whom. The
 * free-text reason stays out, because drafting doesn't need it, even though holders of
 * `manage_review_assignments` may read it.
 */
export const GRADING_CONFLICT_PAIR_SELECT = "id, class_id, grader_profile_id, student_profile_id" as const;

/** A grading conflict as Bulk Assign and Reassign load it ({@link GRADING_CONFLICT_PAIR_SELECT}). */
export type GradingConflictPair = Pick<
  Database["public"]["Tables"]["grading_conflicts"]["Row"],
  "id" | "class_id" | "grader_profile_id" | "student_profile_id"
>;

/** The ids of the class roles in `rows` (from `role_capabilities`) that hold `grade_submissions`. */
export function gradingRoleIdsFrom(rows: ReadonlyArray<{ role_id: number; capability: string }>): Set<number> {
  return new Set(rows.filter((row) => row.capability === "grade_submissions").map((row) => row.role_id));
}

/**
 * Whether `bulk_assign_reviews` accepts this staff member as an assignee: an active grader or
 * instructor whose class role holds `grade_submissions`, the rule the auto-assignment engine
 * uses (`_class_review_assignee_profile_ids`). Any other assignee makes the RPC refuse the whole
 * call, so Bulk Assign and Reassign draft only from staff who pass. `gradingRoleIds` comes from
 * {@link gradingRoleIdsFrom}; while it is empty, nobody passes.
 */
export function canBeAssignedReviews(
  staff: { role: string; disabled?: boolean | null; class_role_id?: number | null },
  gradingRoleIds: ReadonlySet<number>
): boolean {
  return (
    (staff.role === "grader" || staff.role === "instructor") &&
    !staff.disabled &&
    staff.class_role_id != null &&
    gradingRoleIds.has(staff.class_role_id)
  );
}

/** A grader or instructor of the class, as Assign Single Review and the edit dialog load them. */
export interface ReviewAssigneeCandidate {
  private_profile_id: string;
  role: string;
  disabled?: boolean | null;
  class_role_id?: number | null;
  name?: string | null;
}

/** One entry of an assignee select. */
export interface ReviewAssigneeOption {
  value: string;
  label: string;
}

/**
 * The assignees Assign Single Review and the edit dialog offer for one submission. The database
 * refuses these writes unless the assignee {@link canBeAssignedReviews} and has no grading conflict
 * with the submission's student or a member of its group, so only those staff are offered.
 * `submissionStudentIds` holds the submitting student or the group's members.
 *
 * The edit dialog passes `currentAssigneeId`. The current assignee stays in the list, with a note,
 * even when they no longer pass: a save that keeps them and changes only the due date is allowed.
 * Pass `rolesLoaded: false` while the role capabilities are loading or failed to load. Then
 * `gradingRoleIds` is empty and says nothing about the current assignee, so they get no note
 * unless they have a grading conflict.
 */
export function reviewAssigneeOptions({
  candidates,
  gradingRoleIds,
  conflicts,
  submissionStudentIds,
  currentAssigneeId,
  rolesLoaded = true
}: {
  candidates: ReadonlyArray<ReviewAssigneeCandidate>;
  gradingRoleIds: ReadonlySet<number>;
  conflicts: ReadonlyArray<{ grader_profile_id: string; student_profile_id: string }>;
  submissionStudentIds: ReadonlyArray<string>;
  currentAssigneeId?: string | null;
  rolesLoaded?: boolean;
}): ReviewAssigneeOption[] {
  const students = new Set(submissionStudentIds);
  const conflicted = new Set(
    conflicts
      .filter((conflict) => students.has(conflict.student_profile_id))
      .map((conflict) => conflict.grader_profile_id)
  );
  const options: ReviewAssigneeOption[] = [];
  for (const candidate of candidates) {
    const name = candidate.name || `Name Missing (User ID: ${candidate.private_profile_id})`;
    const eligible = canBeAssignedReviews(candidate, gradingRoleIds);
    const hasConflict = conflicted.has(candidate.private_profile_id);
    if (eligible && !hasConflict) {
      options.push({ value: candidate.private_profile_id, label: name });
    } else if (candidate.private_profile_id === currentAssigneeId) {
      const note =
        rolesLoaded && !eligible ? "can't be given new reviews" : hasConflict ? "has a grading conflict" : null;
      options.push({
        value: candidate.private_profile_id,
        label: note ? `${name} (current assignee, ${note})` : name
      });
    }
  }
  return options;
}

/** The skip counts `bulk_assign_reviews` reports in a successful result. */
export interface BulkAssignSkips {
  skipped_auto_assigned?: number | null;
  skipped_conflicts?: number | null;
  skipped_retargets?: number | null;
  skipped_unready?: number | null;
}

function draftsWere(count: number): string {
  return `${count} draft assignment${count === 1 ? " was" : "s were"}`;
}

/**
 * The warning Bulk Assign and Reassign show for drafts `bulk_assign_reviews` skipped, or null when
 * it skipped none. The RPC skips a draft whose submission grading automation already gave to
 * another grader, and a draft whose grader has a grading conflict with the submission's student or
 * a member of its group. When reassigning, a submission with a conflicted draft stays with the
 * grader whose work was being moved. It also does not move a review from a superseded submission
 * onto the student's current one when that already has an overlapping review. It skips a draft
 * whose submission is not ready to grade (the rules of {@link findUnreadyActiveSubmissionIds});
 * when reassigning, that submission also stays with the grader whose work was being moved.
 */
export function describeBulkAssignSkips(
  result: BulkAssignSkips,
  options: { reassigning?: boolean } = {}
): string | null {
  const autoAssigned = result.skipped_auto_assigned ?? 0;
  const conflicts = result.skipped_conflicts ?? 0;
  const retargets = result.skipped_retargets ?? 0;
  const unready = result.skipped_unready ?? 0;
  const sentences: string[] = [];
  if (unready > 0) {
    sentences.push(
      `${draftsWere(unready)} skipped because the submission is not ready to grade: its files are still syncing, missing or rejected, its exam scan is not finalized, or a newer submission is syncing.` +
        (options.reassigning ? " Those submissions stay with the grader you were reassigning from." : "")
    );
  }
  if (autoAssigned > 0) {
    sentences.push(
      `${draftsWere(autoAssigned)} skipped because grading automation had already assigned the submission to another grader. Use Reassign to move those reviews.`
    );
  }
  if (conflicts > 0) {
    sentences.push(
      `${draftsWere(conflicts)} skipped because the grader has a grading conflict with the submission's student or a member of its group.` +
        (options.reassigning ? " Those submissions stay with the grader you were reassigning from." : "")
    );
  }
  if (retargets > 0) {
    sentences.push(
      `${retargets} review${retargets === 1 ? "" : "s"} for a superseded submission ${retargets === 1 ? "was" : "were"} not moved to the student's current submission, which already has a review of the same work.`
    );
  }
  return sentences.length > 0 ? sentences.join(" ") : null;
}

/** The fields of an active submission that decide whether it is ready to be assigned for grading. */
export interface SubmissionReadinessCandidate {
  id: number;
  profile_id?: string | null;
  assignment_group_id?: number | null;
  ingestion_pending?: boolean | null;
  submitted_via?: string | null;
  run_number?: number | null;
}

export type SubmissionReadinessCheckKind =
  | "pending_status"
  | "submission_files"
  | "workflow_errors"
  | "exam_scans"
  | "deferred_replacements";

/**
 * Thrown by {@link findUnreadyActiveSubmissionIds} when one or more of its lookups failed.
 * `unreadySubmissionIds` holds every submission found not ready plus every submission a failed
 * lookup could not clear, so callers can keep those out until a later check succeeds.
 */
export class SubmissionReadinessCheckError extends Error {
  readonly unreadySubmissionIds: ReadonlySet<number>;
  readonly failedChecks: ReadonlyArray<SubmissionReadinessCheckKind>;

  constructor(
    message: string,
    unreadySubmissionIds: ReadonlySet<number>,
    failedChecks: ReadonlyArray<SubmissionReadinessCheckKind>
  ) {
    super(message);
    this.name = "SubmissionReadinessCheckError";
    this.unreadySubmissionIds = unreadySubmissionIds;
    this.failedChecks = failedChecks;
  }
}

const READINESS_ID_BATCH = 200;
const READINESS_PAGE_SIZE = 1000;

/**
 * Returns the ids of the given active submissions that are not ready to be assigned for grading:
 * - file ingestion is still pending (`ingestion_pending`);
 * - an upload or pull-request submission has no `submission_files` rows;
 * - a push-direct submission (`submitted_via = 'git'`, `run_number = 0`) has a `workflow_run_error`;
 * - a manual submission is linked to an exam scan that is not finalized;
 * - the submitter has a deferred replacement still syncing, i.e. a pending submission that
 *   becomes active when its ingestion completes and whose ingestion lease heartbeat is fresh
 *   (within the 120 s lease TTL; see `list_live_deferred_replacement_submissions`).
 *
 * The database applies the same rules (`_submission_review_unready_reason`): `bulk_assign_reviews`
 * skips and reports such a draft (`skipped_unready`), and a trigger refuses a direct insert of a
 * review assignment on such a submission. The auto-assignment engine skips pending and fileless
 * pull-request rows. The review pages use this function to hide unready submissions before the
 * caller drafts, and to explain a refusal before anything is sent.
 *
 * Rows the caller still sees as `ingestion_pending` (or every row, with `recheckActiveStatus`) are
 * re-read first: a row the database no longer reports as active, or still reports as pending, is
 * not ready; otherwise it is classified by its live `submitted_via` and `run_number`.
 *
 * Each lookup runs independently. When any fails, this throws
 * {@link SubmissionReadinessCheckError} carrying the conservative set: the rows the successful
 * lookups found not ready plus every row a failed lookup covered (all of them when the
 * deferred-replacement lookup fails, since any submitter may have a replacement syncing).
 */
export async function findUnreadyActiveSubmissionIds(
  supabase: SupabaseClient<Database>,
  submissions: ReadonlyArray<SubmissionReadinessCandidate>,
  assignmentId?: number,
  options?: { recheckActiveStatus?: boolean }
): Promise<Set<number>> {
  const unready = new Set<number>();
  const recheckActiveStatus = options?.recheckActiveStatus === true;
  const liveStatusSubs: SubmissionReadinessCandidate[] = [];
  const fileBackedIds: number[] = [];
  const pushDirectIds: number[] = [];
  const manualIds: number[] = [];
  const failedChecks: SubmissionReadinessCheckKind[] = [];
  const errorMessages: string[] = [];

  const classify = (id: number, submittedVia: string | null | undefined, runNumber: number | null | undefined) => {
    if (submittedVia === "upload" || submittedVia === "pr") {
      fileBackedIds.push(id);
    } else if (submittedVia === "git" && (runNumber ?? 0) === 0) {
      pushDirectIds.push(id);
    } else if (submittedVia === "manual") {
      manualIds.push(id);
    }
  };
  const recordFailure = (kind: SubmissionReadinessCheckKind, err: unknown, fallback: string, ids: Iterable<number>) => {
    failedChecks.push(kind);
    errorMessages.push(err instanceof Error ? err.message : fallback);
    for (const id of ids) unready.add(id);
  };

  for (const sub of submissions) {
    if (sub.ingestion_pending === true || recheckActiveStatus) {
      liveStatusSubs.push(sub);
    } else {
      classify(sub.id, sub.submitted_via, sub.run_number);
    }
  }

  if (liveStatusSubs.length > 0) {
    const statusIds = liveStatusSubs.map((s) => s.id);
    try {
      const liveById = new Map<
        number,
        { is_active: boolean; ingestion_pending: boolean; submitted_via: string | null; run_number: number }
      >();
      // Ids are unique, so a batch of READINESS_ID_BATCH ids is a single page.
      for (let i = 0; i < statusIds.length; i += READINESS_ID_BATCH) {
        const { data, error } = await supabase
          .from("submissions")
          .select("id, is_active, ingestion_pending, submitted_via, run_number")
          .in("id", statusIds.slice(i, i + READINESS_ID_BATCH));
        if (error) {
          throw new Error(`Failed to verify submission ingestion status: ${error.message}`);
        }
        for (const row of data ?? []) liveById.set(row.id, row);
      }
      for (const sub of liveStatusSubs) {
        const live = liveById.get(sub.id);
        if (!live || live.is_active !== true || live.ingestion_pending === true) {
          unready.add(sub.id);
        } else {
          classify(sub.id, live.submitted_via, live.run_number);
        }
      }
    } catch (err) {
      recordFailure("pending_status", err, "Failed to verify submission ingestion status", statusIds);
    }
  }

  if (fileBackedIds.length > 0) {
    try {
      const withFiles = new Set<number>();
      for (let i = 0; i < fileBackedIds.length; i += READINESS_ID_BATCH) {
        // Only existence matters: after a full page, ask again for just the submissions not yet
        // seen, instead of paging through every file of the ones already known to have files.
        let remaining = fileBackedIds.slice(i, i + READINESS_ID_BATCH);
        while (remaining.length > 0) {
          const { data, error } = await supabase
            .from("submission_files")
            .select("submission_id")
            .in("submission_id", remaining)
            .limit(READINESS_PAGE_SIZE);
          if (error) {
            throw new Error(`Failed to verify submission files: ${error.message}`);
          }
          const rows = data ?? [];
          for (const row of rows) withFiles.add(row.submission_id);
          if (rows.length < READINESS_PAGE_SIZE) break;
          remaining = remaining.filter((id) => !withFiles.has(id));
        }
      }
      for (const id of fileBackedIds) {
        if (!withFiles.has(id)) unready.add(id);
      }
    } catch (err) {
      recordFailure("submission_files", err, "Failed to verify submission files", fileBackedIds);
    }
  }

  if (pushDirectIds.length > 0) {
    try {
      for (let i = 0; i < pushDirectIds.length; i += READINESS_ID_BATCH) {
        const batch = pushDirectIds.slice(i, i + READINESS_ID_BATCH);
        for (let from = 0; ; from += READINESS_PAGE_SIZE) {
          const { data, error } = await supabase
            .from("workflow_run_error")
            .select("submission_id")
            .in("submission_id", batch)
            .order("id", { ascending: true })
            .range(from, from + READINESS_PAGE_SIZE - 1);
          if (error) {
            throw new Error(`Failed to check submission workflow errors: ${error.message}`);
          }
          const rows = data ?? [];
          for (const row of rows) {
            if (row.submission_id != null) unready.add(row.submission_id);
          }
          if (rows.length < READINESS_PAGE_SIZE) break;
        }
      }
    } catch (err) {
      recordFailure("workflow_errors", err, "Failed to check submission workflow errors", pushDirectIds);
    }
  }

  if (manualIds.length > 0) {
    try {
      for (let i = 0; i < manualIds.length; i += READINESS_ID_BATCH) {
        const batch = manualIds.slice(i, i + READINESS_ID_BATCH);
        for (let from = 0; ; from += READINESS_PAGE_SIZE) {
          const { data, error } = await supabase
            .from("exam_scanned_submissions")
            .select("submission_id")
            .in("submission_id", batch)
            .is("finalized_at", null)
            .order("id", { ascending: true })
            .range(from, from + READINESS_PAGE_SIZE - 1);
          if (error) {
            throw new Error(`Failed to check exam scan finalization: ${error.message}`);
          }
          const rows = data ?? [];
          for (const row of rows) {
            if (row.submission_id != null) unready.add(row.submission_id);
          }
          if (rows.length < READINESS_PAGE_SIZE) break;
        }
      }
    } catch (err) {
      recordFailure("exam_scans", err, "Failed to check exam scan finalization", manualIds);
    }
  }

  if (assignmentId != null && submissions.length > 0) {
    try {
      const replacementsByGroup = new Map<number, Set<number>>();
      const replacementsByProfile = new Map<string, Set<number>>();
      const addTo = <K>(map: Map<K, Set<number>>, key: K, id: number) => {
        const set = map.get(key) ?? new Set<number>();
        set.add(id);
        map.set(key, set);
      };
      for (let from = 0; ; from += READINESS_PAGE_SIZE) {
        const { data, error } = await supabase
          .rpc("list_live_deferred_replacement_submissions", { p_assignment_id: assignmentId })
          .range(from, from + READINESS_PAGE_SIZE - 1);
        if (error) {
          throw new Error(`Failed to check deferred replacement submissions: ${error.message}`);
        }
        const rows = data ?? [];
        for (const rep of rows) {
          if (rep.assignment_group_id != null) {
            addTo(replacementsByGroup, rep.assignment_group_id, rep.id);
          } else if (rep.profile_id != null) {
            addTo(replacementsByProfile, rep.profile_id, rep.id);
          }
        }
        if (rows.length < READINESS_PAGE_SIZE) break;
      }
      if (replacementsByGroup.size > 0 || replacementsByProfile.size > 0) {
        for (const sub of submissions) {
          const replacementIds =
            sub.assignment_group_id != null
              ? replacementsByGroup.get(sub.assignment_group_id)
              : sub.profile_id != null
                ? replacementsByProfile.get(sub.profile_id)
                : undefined;
          if (replacementIds && [...replacementIds].some((replacementId) => replacementId !== sub.id)) {
            unready.add(sub.id);
          }
        }
      }
    } catch (err) {
      recordFailure(
        "deferred_replacements",
        err,
        "Failed to check deferred replacement submissions",
        submissions.map((s) => s.id)
      );
    }
  }

  if (failedChecks.length > 0) {
    throw new SubmissionReadinessCheckError(errorMessages.join("; "), unready, failedChecks);
  }
  return unready;
}

/**
 * What the review pages know about the readiness of the active submissions they show, as kept by
 * {@link watchSubmissionReadiness}.
 */
export interface SubmissionReadiness {
  /** Submissions covered by the last settled full check. */
  checkedIds: ReadonlySet<number>;
  /** Submissions found not ready, or that a failed lookup could not clear. */
  unreadyIds: ReadonlySet<number>;
  /** Submissions the page still sees as `ingestion_pending` that the database reported finished. */
  finishedPendingIds: ReadonlySet<number>;
  /** Whether the last check had a failed lookup. */
  checkFailed: boolean;
}

export const EMPTY_SUBMISSION_READINESS: SubmissionReadiness = {
  checkedIds: new Set(),
  unreadyIds: new Set(),
  finishedPendingIds: new Set(),
  checkFailed: false
};

/**
 * Whether a submission is known not to be ready: it is (as far as the page knows) still ingesting,
 * or the last check found it not ready or could not clear it. A submission no check has covered
 * yet is not known unready; use {@link isSubmissionReadinessVerified} to wait for one.
 */
export function isSubmissionKnownUnready(
  submission: Pick<SubmissionReadinessCandidate, "id" | "ingestion_pending">,
  readiness: SubmissionReadiness
): boolean {
  if (submission.ingestion_pending === true && !readiness.finishedPendingIds.has(submission.id)) return true;
  return readiness.unreadyIds.has(submission.id);
}

/** Whether a settled check has covered every one of these submissions. */
export function isSubmissionReadinessVerified(
  candidates: ReadonlyArray<Pick<SubmissionReadinessCandidate, "id">>,
  readiness: SubmissionReadiness
): boolean {
  return candidates.every((candidate) => readiness.checkedIds.has(candidate.id));
}

type SubmissionReadinessKeyEntry = [
  id: number,
  profile_id: string | null,
  assignment_group_id: number | null,
  ingestion_pending: boolean,
  submitted_via: string | null,
  run_number: number | null
];

/**
 * A string that changes only when a field {@link findUnreadyActiveSubmissionIds} reads changes,
 * or a submission is added or removed. Review pages key their readiness checks on it rather than
 * on the identity of a realtime-updated submissions array, which changes on every update.
 */
export function submissionReadinessKey(submissions: ReadonlyArray<SubmissionReadinessCandidate>): string {
  const entries = submissions.map(
    (s): SubmissionReadinessKeyEntry => [
      s.id,
      s.profile_id ?? null,
      s.assignment_group_id ?? null,
      s.ingestion_pending === true,
      s.submitted_via ?? null,
      s.run_number ?? null
    ]
  );
  entries.sort((a, b) => a[0] - b[0]);
  return JSON.stringify(entries);
}

/** The candidates a {@link submissionReadinessKey} was made from. */
export function submissionReadinessCandidatesFromKey(key: string): SubmissionReadinessCandidate[] {
  return (JSON.parse(key) as SubmissionReadinessKeyEntry[]).map(
    ([id, profile_id, assignment_group_id, ingestion_pending, submitted_via, run_number]) => ({
      id,
      profile_id,
      assignment_group_id,
      ingestion_pending,
      submitted_via,
      run_number
    })
  );
}

function sameIdSet(a: ReadonlySet<number>, b: ReadonlySet<number>): boolean {
  if (a.size !== b.size) return false;
  for (const id of a) {
    if (!b.has(id)) return false;
  }
  return true;
}

function mergeSubmissionReadiness(
  previous: SubmissionReadiness,
  result: {
    candidates: ReadonlyArray<SubmissionReadinessCandidate>;
    targets: ReadonlyArray<SubmissionReadinessCandidate>;
    unready: ReadonlySet<number>;
    full: boolean;
    failed: boolean;
  }
): SubmissionReadiness {
  const targetIds = new Set(result.targets.map((t) => t.id));
  let checkedIds: ReadonlySet<number>;
  let unreadyIds: Set<number>;
  let finishedPendingIds: Set<number>;
  if (result.full) {
    const candidateIds = new Set(result.candidates.map((c) => c.id));
    checkedIds = candidateIds;
    unreadyIds = new Set(result.unready);
    if (result.failed) {
      // Keep what earlier checks excluded until a check succeeds again.
      for (const id of previous.unreadyIds) {
        if (candidateIds.has(id)) unreadyIds.add(id);
      }
    }
    finishedPendingIds = new Set();
  } else {
    checkedIds = previous.checkedIds;
    unreadyIds = new Set([...previous.unreadyIds].filter((id) => !targetIds.has(id)));
    for (const id of result.unready) {
      if (targetIds.has(id)) unreadyIds.add(id);
    }
    finishedPendingIds = new Set([...previous.finishedPendingIds].filter((id) => !targetIds.has(id)));
  }
  for (const target of result.targets) {
    if (target.ingestion_pending === true && !unreadyIds.has(target.id)) finishedPendingIds.add(target.id);
  }
  const next: SubmissionReadiness = { checkedIds, unreadyIds, finishedPendingIds, checkFailed: result.failed };
  return previous.checkFailed === next.checkFailed &&
    sameIdSet(previous.checkedIds, next.checkedIds) &&
    sameIdSet(previous.unreadyIds, next.unreadyIds) &&
    sameIdSet(previous.finishedPendingIds, next.finishedPendingIds)
    ? previous
    : next;
}

/**
 * Checks the readiness of `candidates` after `debounceMs`, then polls every `pollIntervalMs` (at
 * most `maxPolls` times) while some are not ready or a lookup failed. After a successful check,
 * polls re-check only the submissions it found not ready, re-reading their active status so one
 * demoted meanwhile stays out; after a failed one, the next poll checks everything again.
 * `onChange` receives an updater for the page's {@link SubmissionReadiness} state, and returns the
 * previous state unchanged when nothing changed. Returns a function that stops the watch.
 *
 * Start a new watch when {@link submissionReadinessKey} changes, not on every realtime update.
 */
export function watchSubmissionReadiness(options: {
  supabase: SupabaseClient<Database>;
  assignmentId: number;
  candidates: ReadonlyArray<SubmissionReadinessCandidate>;
  onChange: (update: (previous: SubmissionReadiness) => SubmissionReadiness) => void;
  debounceMs?: number;
  pollIntervalMs?: number;
  maxPolls?: number;
}): () => void {
  const {
    supabase,
    assignmentId,
    candidates,
    onChange,
    debounceMs = 500,
    pollIntervalMs = 10_000,
    maxPolls = 6
  } = options;
  let stopped = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let polls = 0;
  let pollTargetIds: ReadonlySet<number> | null = null;

  const run = async () => {
    timer = undefined;
    const full = pollTargetIds === null;
    const targets = pollTargetIds === null ? candidates : candidates.filter((c) => pollTargetIds!.has(c.id));
    let unready: ReadonlySet<number>;
    let failed = false;
    try {
      unready = await findUnreadyActiveSubmissionIds(supabase, targets, assignmentId, {
        recheckActiveStatus: !full
      });
    } catch (err) {
      failed = true;
      unready =
        err instanceof SubmissionReadinessCheckError ? err.unreadySubmissionIds : new Set(targets.map((t) => t.id));
    }
    if (stopped) return;
    onChange((previous) => mergeSubmissionReadiness(previous, { candidates, targets, unready, full, failed }));
    const stillUnready = new Set(targets.filter((t) => unready.has(t.id)).map((t) => t.id));
    pollTargetIds = failed ? null : stillUnready;
    if ((failed || stillUnready.size > 0) && polls < maxPolls) {
      polls += 1;
      timer = setTimeout(() => void run(), pollIntervalMs);
    }
  };

  timer = setTimeout(() => void run(), debounceMs);
  return () => {
    stopped = true;
    if (timer !== undefined) clearTimeout(timer);
  };
}

/** The toast text for draft rows dropped because their submissions stopped being ready. */
export function describeUnreadyDraftRemoval(rowCount: number, submissionCount: number): string {
  return (
    `Removed ${rowCount} draft assignment${rowCount === 1 ? "" : "s"} for ${submissionCount} submission` +
    `${submissionCount === 1 ? " that is" : "s that are"} no longer ready for grading (files still syncing, ` +
    `missing or rejected, or a newer submission is syncing). Review the remaining drafts and confirm again.`
  );
}
