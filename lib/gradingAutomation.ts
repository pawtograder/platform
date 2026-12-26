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
 * onto the student's current one when that already has an overlapping review.
 */
export function describeBulkAssignSkips(
  result: BulkAssignSkips,
  options: { reassigning?: boolean } = {}
): string | null {
  const autoAssigned = result.skipped_auto_assigned ?? 0;
  const conflicts = result.skipped_conflicts ?? 0;
  const retargets = result.skipped_retargets ?? 0;
  const sentences: string[] = [];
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
