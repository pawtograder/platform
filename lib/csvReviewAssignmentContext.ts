/**
 * Loads the {@link CsvResolutionContext} for the CSV import on the Bulk Assign Grading page, with
 * the staff member's own client. The CLI's `reviews.assign_csv` loads the same shape in the Edge
 * Function (`supabase/functions/cli/commands/reviews.ts`), and both resolve it with
 * `resolveCsvAssignments`, so a file gives the same result on either path.
 */
import type { CsvResolutionContext, CsvRosterEntry } from "@/supabase/functions/_shared/csvReviewAssignment";
import {
  buildActiveSubmissionIndex,
  flattenExistingCoverageWithStaleness
} from "@/supabase/functions/cli/utils/reviewAllocation";
import { findUnreadyActiveSubmissionIds } from "@/lib/gradingAutomation";
import type { Database } from "@/utils/supabase/SupabaseTypes";
import type { SupabaseClient } from "@supabase/supabase-js";

const PAGE = 1000;

/** Every row of a query, paged. Without paging a large class would be silently truncated at max_rows. */
async function pageAll<T>(
  makeQuery: () => {
    range: (from: number, to: number) => PromiseLike<{ data: unknown; error: { message: string } | null }>;
  },
  label: string
): Promise<T[]> {
  const out: T[] = [];
  for (let offset = 0; ; offset += PAGE) {
    const { data, error } = await makeQuery().range(offset, offset + PAGE - 1);
    if (error) throw new Error(`${label}: ${error.message}`);
    const rows = (data ?? []) as T[];
    out.push(...rows);
    if (rows.length < PAGE) return out;
  }
}

export async function loadCsvResolutionContext(
  supabase: SupabaseClient<Database>,
  {
    classId,
    assignmentId,
    rubricId,
    gradingRoleIds,
    assignmentRepoMode,
    includeManualPlaceholders = false,
    dueDate = null
  }: {
    classId: number;
    assignmentId: number;
    rubricId: number;
    gradingRoleIds: Iterable<number>;
    assignmentRepoMode?: string | null;
    includeManualPlaceholders?: boolean;
    dueDate?: string | null;
  }
): Promise<CsvResolutionContext> {
  const [roles, submissions, groupMembers, gradingConflicts, parts, reviewAssignments] = await Promise.all([
    pageAll<{
      private_profile_id: string;
      user_id: string;
      role: string;
      disabled: boolean;
      class_role_id: number | null;
      users: { email: string | null; name: string | null } | null;
    }>(
      () =>
        supabase
          .from("user_roles")
          .select("private_profile_id, user_id, role, disabled, class_role_id, users(email, name)")
          .eq("class_id", classId)
          .order("id", { ascending: true }),
      "Failed to load the class roster"
    ),
    pageAll<{
      id: number;
      profile_id: string | null;
      assignment_group_id: number | null;
      ingestion_pending: boolean | null;
      submitted_via: string | null;
      run_number: number | null;
    }>(
      () =>
        supabase
          .from("submissions")
          .select("id, profile_id, assignment_group_id, ingestion_pending, submitted_via, run_number")
          .eq("assignment_id", assignmentId)
          .eq("is_active", true)
          .order("id", { ascending: true }),
      "Failed to load submissions"
    ),
    pageAll<{ assignment_group_id: number; profile_id: string }>(
      () =>
        supabase
          .from("assignment_groups_members")
          .select("assignment_group_id, profile_id")
          .eq("assignment_id", assignmentId)
          .order("id", { ascending: true }),
      "Failed to load group members"
    ),
    pageAll<{ grader_profile_id: string; student_profile_id: string }>(
      () =>
        supabase
          .from("grading_conflicts")
          .select("grader_profile_id, student_profile_id")
          .eq("class_id", classId)
          .order("id", { ascending: true }),
      "Failed to load grading conflicts"
    ),
    pageAll<{ id: number; name: string }>(
      () =>
        supabase
          .from("rubric_parts")
          .select("id, name")
          .eq("rubric_id", rubricId)
          .order("ordinal", { ascending: true })
          .order("id", { ascending: true }),
      "Failed to load rubric parts"
    ),
    pageAll<{
      assignee_profile_id: string;
      submission_id: number;
      due_date: string | null;
      completed_at: string | null;
      review_assignment_rubric_parts: Array<{ rubric_part_id: number }>;
      submissions: { is_active: boolean; profile_id: string | null; assignment_group_id: number | null } | null;
    }>(
      () =>
        supabase
          .from("review_assignments")
          .select(
            "assignee_profile_id, submission_id, due_date, completed_at, " +
              "review_assignment_rubric_parts(rubric_part_id), " +
              "submissions(is_active, profile_id, assignment_group_id)"
          )
          .eq("assignment_id", assignmentId)
          .eq("rubric_id", rubricId)
          .order("id", { ascending: true }),
      "Failed to load existing review assignments"
    )
  ]);

  // The full readiness rules, so the preview flags what bulk_assign_reviews would skip.
  const unready = await findUnreadyActiveSubmissionIds(supabase, submissions, assignmentId);

  const roster: CsvRosterEntry[] = roles.map((r) => ({
    private_profile_id: r.private_profile_id,
    user_id: r.user_id,
    role: r.role,
    disabled: r.disabled,
    class_role_id: r.class_role_id,
    email: r.users?.email ?? null,
    name: r.users?.name ?? null
  }));

  // Existing rows can point at a superseded submission; coverage is compared in active ids, and
  // each entry keeps the superseded id so the resolver can tell stale work from active work.
  const existing = flattenExistingCoverageWithStaleness(
    reviewAssignments.map((row) => ({
      assignee: row.assignee_profile_id,
      rawSubmissionId: row.submission_id,
      submission: row.submissions,
      rubricPartIds: (row.review_assignment_rubric_parts ?? []).map((part) => part.rubric_part_id),
      dueDate: row.due_date ?? null,
      completedAt: row.completed_at ?? null
    })),
    buildActiveSubmissionIndex(submissions)
  );

  return {
    roster,
    gradingRoleIds,
    activeSubmissions: submissions.map((s) => ({
      id: s.id,
      profile_id: s.profile_id,
      assignment_group_id: s.assignment_group_id,
      not_ready: s.ingestion_pending === true || unready.has(s.id),
      is_manual_placeholder: s.submitted_via === "manual" && assignmentRepoMode !== "no_submission"
    })),
    groupMembers,
    gradingConflicts,
    rubricParts: parts,
    existing,
    dueDate,
    includeManualPlaceholders
  };
}
