import { TZDate } from "@date-fns/tz";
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
  stale_blocked_submission_count?: number;
  disabled_grader_review_count: number;
  rubric_checks_count: number;
}

export interface StaffMemberOption {
  private_profile_id: string;
  role: string;
  name: string;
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

export interface DueDateExceptionLike {
  id: number;
  assignment_id: number;
  student_id: string | null;
  assignment_group_id: number | null;
  hours: number;
  minutes: number;
  created_at: string;
}

function findActiveEarlyFinalizationAt(exceptions: ReadonlyArray<DueDateExceptionLike>): Date | null {
  let latestNeg: DueDateExceptionLike | null = null;
  for (const e of exceptions) {
    if (e.hours < 0 || e.minutes < 0) {
      if (
        !latestNeg ||
        e.created_at > latestNeg.created_at ||
        (e.created_at === latestNeg.created_at && e.id > latestNeg.id)
      ) {
        latestNeg = e;
      }
    }
  }
  if (!latestNeg) return null;
  const reopened = exceptions.some(
    (e) =>
      e.hours * 60 + e.minutes > 0 &&
      (e.created_at > latestNeg!.created_at || (e.created_at === latestNeg!.created_at && e.id > latestNeg!.id))
  );
  return reopened ? null : new Date(latestNeg.created_at);
}

/**
 * Mirrors SQL `calculate_final_due_date(assignment_id, profile_id, assignment_group_id)`:
 * - For groups: takes the maximum effective deadline across all active (non-disabled) group
 *   members, clamping each member's summed individual exceptions at `>= 0` before adding
 *   group-scoped exceptions, and capping at any active (non-reopened) group early finalization.
 * - For individuals: adds the student's individual exceptions and caps at any active individual
 *   early finalization.
 */
export function computeAuthoritativeAssignmentDueDate(params: {
  assignmentId: number;
  profileId: string;
  groupId?: number | null;
  activeGroupMemberProfileIds?: ReadonlyArray<string>;
  exceptions: ReadonlyArray<DueDateExceptionLike>;
  getEffectiveDueDateForProfile: (memberProfileId: string) => Date;
}): Date {
  const { assignmentId, profileId, groupId, activeGroupMemberProfileIds, exceptions, getEffectiveDueDateForProfile } =
    params;

  const assignmentExceptions = exceptions.filter((e) => e.assignment_id === assignmentId);

  if (groupId != null) {
    const groupExceptions = assignmentExceptions.filter((e) => e.assignment_group_id === groupId);
    const groupMinutes = groupExceptions.reduce((acc, e) => acc + e.hours * 60 + e.minutes, 0);

    const memberIds = activeGroupMemberProfileIds ?? [];
    let bestDueMs: number | null = null;

    const evaluateMember = (memberProfileId: string): number => {
      const baseMs = getEffectiveDueDateForProfile(memberProfileId).getTime();
      const memberIndivMinutes = assignmentExceptions
        .filter((e) => e.student_id === memberProfileId)
        .reduce((acc, e) => acc + e.hours * 60 + e.minutes, 0);
      const clampedIndivMinutes = Math.max(0, memberIndivMinutes);
      return baseMs + (clampedIndivMinutes + groupMinutes) * 60_000;
    };

    for (const memberProfileId of memberIds) {
      const candidateMs = evaluateMember(memberProfileId);
      if (bestDueMs === null || candidateMs > bestDueMs) {
        bestDueMs = candidateMs;
      }
    }

    if (bestDueMs === null) {
      bestDueMs = evaluateMember(profileId);
    }

    const finalizedAt = findActiveEarlyFinalizationAt(groupExceptions);
    if (finalizedAt && bestDueMs > finalizedAt.getTime()) {
      bestDueMs = finalizedAt.getTime();
    }

    return new Date(bestDueMs);
  }

  const indivExceptions = assignmentExceptions.filter((e) => e.student_id === profileId);
  const indivMinutes = indivExceptions.reduce((acc, e) => acc + e.hours * 60 + e.minutes, 0);
  let finalMs = getEffectiveDueDateForProfile(profileId).getTime() + indivMinutes * 60_000;

  const finalizedAt = findActiveEarlyFinalizationAt(indivExceptions);
  if (finalizedAt && finalMs > finalizedAt.getTime()) {
    finalMs = finalizedAt.getTime();
  }

  return new Date(finalMs);
}

export function areNumberSetsEqual(a: ReadonlySet<number>, b: ReadonlySet<number>): boolean {
  if (a.size !== b.size) return false;
  for (const id of a) {
    if (!b.has(id)) return false;
  }
  return true;
}

/**
 * Converts a `datetime-local` string (`YYYY-MM-DDTHH:mm`) entered in the course's IANA time
 * zone into an explicit UTC ISO-8601 timestamp so Postgres `timestamptz` columns never interpret
 * course-local times as UTC. Values that already carry an explicit offset or `Z` pass through.
 */
export function dateTimeLocalToCourseIso(value: string | undefined | null, timeZone: string): string | undefined {
  if (!value) return undefined;
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  if (/(?:Z|[+-]\d{2}:?\d{2})$/.test(trimmed)) return trimmed;
  const [datePart, timePart] = trimmed.split("T");
  if (!datePart || !timePart) return trimmed;
  const [year, month, day] = datePart.split("-").map(Number);
  const [hours, minutes, seconds = 0] = timePart.split(":").map(Number);
  if (![year, month, day, hours, minutes, seconds].every(Number.isFinite)) return trimmed;
  return new TZDate(year, month - 1, day, hours, minutes, seconds, timeZone).toISOString();
}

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
  | "upload_files"
  | "workflow_errors"
  | "exam_scans"
  | "deferred_replacements";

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

/**
 * Returns the set of submission IDs that are NOT ready for manual or bulk grading
 * assignment because file ingestion is still pending/failed, an upload submission has
 * no recorded files, a push-direct (`submitted_via = 'git'`, `run_number = 0`)
 * submission has a recorded `workflow_run_error`, or the submitter currently has a
 * live (< 15m) deferred-activation replacement submission syncing. Mirrors
 * `save_manual_review_assignment`, `bulk_assign_reviews`, auto-assignment, and CLI
 * allocation readiness predicates.
 *
 * Each remote check runs independently; if any check fails, throws
 * `SubmissionReadinessCheckError` carrying the conservative `unreadySubmissionIds`
 * set (including ALL candidate submissions when the deferred-replacement check fails,
 * since any active submission may have a live replacement syncing).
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
  const uploadIds: number[] = [];
  const pushDirectIds: number[] = [];
  const manualIds: number[] = [];

  const classifyCandidate = (
    id: number,
    submittedVia: string | null | undefined,
    runNumber: number | null | undefined
  ) => {
    if (submittedVia === "upload") {
      uploadIds.push(id);
    } else if (submittedVia === "git" && (runNumber ?? 0) === 0) {
      pushDirectIds.push(id);
    } else if (submittedVia === "manual") {
      manualIds.push(id);
    }
  };

  for (const sub of submissions) {
    if (sub.ingestion_pending === true || recheckActiveStatus) {
      liveStatusSubs.push(sub);
      continue;
    }
    classifyCandidate(sub.id, sub.submitted_via, sub.run_number);
  }

  const BATCH = 200;
  const PAGE_SIZE = 1000;
  const failedChecks: SubmissionReadinessCheckKind[] = [];
  const errorMessages: string[] = [];

  if (liveStatusSubs.length > 0) {
    const statusIds = liveStatusSubs.map((s) => s.id);
    try {
      const liveById = new Map<
        number,
        {
          is_active: boolean | null;
          ingestion_pending: boolean | null;
          submitted_via: string | null;
          run_number: number | null;
        }
      >();
      for (let i = 0; i < statusIds.length; i += BATCH) {
        const batch = statusIds.slice(i, i + BATCH);
        for (let from = 0; ; from += PAGE_SIZE) {
          const { data, error } = await supabase
            .from("submissions")
            .select("id, is_active, ingestion_pending, submitted_via, run_number")
            .in("id", batch)
            .order("id", { ascending: true })
            .range(from, from + PAGE_SIZE - 1);
          if (error) {
            throw new Error(`Failed to verify pending submission ingestion status: ${error.message}`);
          }
          const rows = data ?? [];
          for (const r of rows) {
            liveById.set(r.id, {
              is_active: r.is_active,
              ingestion_pending: r.ingestion_pending,
              submitted_via: r.submitted_via,
              run_number: r.run_number
            });
          }
          if (rows.length < PAGE_SIZE) break;
        }
      }
      for (const sub of liveStatusSubs) {
        const live = liveById.get(sub.id);
        if (!live || live.is_active !== true || live.ingestion_pending === true) {
          unready.add(sub.id);
        } else {
          classifyCandidate(sub.id, live.submitted_via ?? sub.submitted_via, live.run_number ?? sub.run_number);
        }
      }
    } catch (err) {
      failedChecks.push("pending_status");
      errorMessages.push(err instanceof Error ? err.message : "Failed to verify pending submission ingestion status");
      for (const id of statusIds) {
        unready.add(id);
      }
    }
  }

  if (uploadIds.length > 0) {
    try {
      const withFiles = new Set<number>();
      for (let i = 0; i < uploadIds.length; i += BATCH) {
        const batch = uploadIds.slice(i, i + BATCH);
        for (let from = 0; ; from += PAGE_SIZE) {
          const { data, error } = await supabase
            .from("submission_files")
            .select("submission_id")
            .in("submission_id", batch)
            .order("id", { ascending: true })
            .range(from, from + PAGE_SIZE - 1);
          if (error) {
            throw new Error(`Failed to verify uploaded submission files: ${error.message}`);
          }
          const rows = data ?? [];
          for (const r of rows) {
            if (r.submission_id != null) withFiles.add(r.submission_id);
          }
          if (rows.length < PAGE_SIZE) break;
        }
      }
      for (const id of uploadIds) {
        if (!withFiles.has(id)) unready.add(id);
      }
    } catch (err) {
      failedChecks.push("upload_files");
      errorMessages.push(err instanceof Error ? err.message : "Failed to verify uploaded submission files");
      for (const id of uploadIds) {
        unready.add(id);
      }
    }
  }

  if (pushDirectIds.length > 0) {
    try {
      for (let i = 0; i < pushDirectIds.length; i += BATCH) {
        const batch = pushDirectIds.slice(i, i + BATCH);
        for (let from = 0; ; from += PAGE_SIZE) {
          const { data, error } = await supabase
            .from("workflow_run_error")
            .select("submission_id")
            .in("submission_id", batch)
            .order("id", { ascending: true })
            .range(from, from + PAGE_SIZE - 1);
          if (error) {
            throw new Error(`Failed to check submission workflow errors: ${error.message}`);
          }
          const rows = data ?? [];
          for (const r of rows) {
            if (r.submission_id != null) unready.add(r.submission_id);
          }
          if (rows.length < PAGE_SIZE) break;
        }
      }
    } catch (err) {
      failedChecks.push("workflow_errors");
      errorMessages.push(err instanceof Error ? err.message : "Failed to check submission workflow errors");
      for (const id of pushDirectIds) {
        unready.add(id);
      }
    }
  }

  if (manualIds.length > 0) {
    try {
      for (let i = 0; i < manualIds.length; i += BATCH) {
        const batch = manualIds.slice(i, i + BATCH);
        for (let from = 0; ; from += PAGE_SIZE) {
          const { data, error } = await supabase
            .from("exam_scanned_submissions")
            .select("submission_id")
            .in("submission_id", batch)
            .is("finalized_at", null)
            .order("id", { ascending: true })
            .range(from, from + PAGE_SIZE - 1);
          if (error) {
            throw new Error(`Failed to check exam scan finalization status: ${error.message}`);
          }
          const rows = data ?? [];
          for (const r of rows) {
            if (r.submission_id != null) unready.add(r.submission_id);
          }
          if (rows.length < PAGE_SIZE) break;
        }
      }
    } catch (err) {
      failedChecks.push("exam_scans");
      errorMessages.push(err instanceof Error ? err.message : "Failed to check exam scan finalization status");
      for (const id of manualIds) {
        unready.add(id);
      }
    }
  }

  if (assignmentId != null && submissions.length > 0) {
    try {
      const deferredByGroup = new Map<number, Set<number>>();
      const deferredByProfile = new Map<string, Set<number>>();
      for (let from = 0; ; from += PAGE_SIZE) {
        const { data, error } = await supabase
          .rpc("list_live_deferred_replacement_submissions", { p_assignment_id: assignmentId })
          .range(from, from + PAGE_SIZE - 1);
        if (error) {
          throw new Error(`Failed to check deferred replacement submissions: ${error.message}`);
        }
        const rows = data ?? [];
        for (const rep of rows) {
          if (rep.assignment_group_id != null) {
            const set = deferredByGroup.get(rep.assignment_group_id) ?? new Set<number>();
            set.add(rep.id);
            deferredByGroup.set(rep.assignment_group_id, set);
          } else if (rep.profile_id != null) {
            const set = deferredByProfile.get(rep.profile_id) ?? new Set<number>();
            set.add(rep.id);
            deferredByProfile.set(rep.profile_id, set);
          }
        }
        if (rows.length < PAGE_SIZE) break;
      }
      if (deferredByGroup.size > 0 || deferredByProfile.size > 0) {
        for (const sub of submissions) {
          const repIds =
            sub.assignment_group_id != null
              ? deferredByGroup.get(sub.assignment_group_id)
              : sub.profile_id != null
                ? deferredByProfile.get(sub.profile_id)
                : undefined;
          if (repIds && [...repIds].some((repId) => repId !== sub.id)) {
            unready.add(sub.id);
          }
        }
      }
    } catch (err) {
      failedChecks.push("deferred_replacements");
      errorMessages.push(err instanceof Error ? err.message : "Failed to check deferred replacement submissions");
      for (const sub of submissions) {
        unready.add(sub.id);
      }
    }
  }

  if (failedChecks.length > 0) {
    throw new SubmissionReadinessCheckError(errorMessages.join("; "), unready, failedChecks);
  }

  return unready;
}
