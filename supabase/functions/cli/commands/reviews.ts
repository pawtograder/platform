/**
 * reviews.* CLI commands — reviews.list (cli:read), reviews.assign (cli:write).
 */

import { createAuthenticatedSupabaseClient, type MCPAuthContext } from "../../_shared/MCPAuth.ts";
import type { Json } from "../../_shared/SupabaseTypes.d.ts";
import { registerCommand } from "../router.ts";
import { getAdminClient } from "../utils/supabase.ts";
import { fetchProfileNames } from "../utils/profiles.ts";
import {
  isReviewComplete,
  selectAssignableSubmissions,
  type ReviewAssignmentStatusRow
} from "../utils/reviewStatus.ts";
import {
  classSummary,
  escapeLikePattern,
  resolveClass,
  resolveAssignment,
  resolveRubricIdForType,
  RUBRIC_TYPES
} from "../utils/resolvers.ts";
import { assertUserCanAccessClass, assertUserIsClassInstructor } from "../utils/auth.ts";
import {
  activeSubmissionFor,
  allocateRoundRobin,
  buildActiveSubmissionIndex,
  findCoverageConflicts,
  flattenExistingCoverage,
  planStaleRetargets,
  summarizeLoad,
  type DraftAssignment,
  type ExistingAssignmentRow
} from "../utils/reviewAllocation.ts";
import { resolveDueDate } from "../utils/zonedDate.ts";
import { pageAll, UUID_IN_BATCH_SIZE } from "../utils/paging.ts";
import { CLICommandError } from "../errors.ts";
import type { AssignmentRow, CLIResponse } from "../types.ts";

const PAGE = 1000;
/** Sentinel for fetchReviewAssignments: page until the table is exhausted. */
const FETCH_ALL = Number.POSITIVE_INFINITY;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DEFAULT_LIST_LIMIT = 1000;
const MAX_LIST_LIMIT = 5000;

interface ReviewsListParams {
  class?: string | number;
  assignment?: string | number;
  rubric?: string | number;
  assignee?: string;
  status?: string;
  limit?: number;
  offset?: number;
}

interface ReviewsAssignParams {
  class?: string | number;
  assignment?: string | number;
  rubric?: string | number;
  due_date?: string;
  /** Explicit staff private profile ids to draw from; defaults to all class staff. */
  graders?: string[];
  /** Fan out one assignment per rubric part instead of one per submission. */
  by_part?: boolean;
  /** Include manual placeholder stubs, matching the web's toggle. */
  include_non_submitters?: boolean;
  /** Explicit assignment list, bypassing round-robin allocation. */
  drafts?: unknown;
  dry_run?: boolean;
}

/**
 * Resolves `rubric` which may be a type name (`grading`, `self_review`, `meta`)
 * or a numeric rubric id belonging to the assignment.
 */
async function resolveRubricParam(
  supabase: ReturnType<typeof getAdminClient>,
  assignment: AssignmentRow,
  raw: string | number | undefined
): Promise<number> {
  const value = raw === undefined || raw === null || String(raw).trim() === "" ? "grading" : String(raw).trim();

  if (/^\d+$/.test(value)) {
    const rubricId = Number(value);
    const { data, error } = await supabase.from("rubrics").select("id, assignment_id").eq("id", rubricId).maybeSingle();
    if (error) throw new CLICommandError(`Failed to resolve rubric: ${error.message}`, 500);
    if (!data || data.assignment_id !== assignment.id) {
      throw new CLICommandError(`Rubric ${rubricId} does not belong to assignment ${assignment.id}`, 400);
    }
    return rubricId;
  }

  if (!(RUBRIC_TYPES as string[]).includes(value)) {
    throw new CLICommandError(`Invalid rubric: ${value}. Pass a rubric id or one of ${RUBRIC_TYPES.join(", ")}`, 400);
  }

  const rubricId = resolveRubricIdForType(assignment, value);
  if (!rubricId) {
    throw new CLICommandError(`Assignment ${assignment.slug ?? assignment.id} has no ${value} rubric`, 400);
  }
  return rubricId;
}

export interface ReviewAssignmentPage {
  /** Rows to skip before collecting. */
  offset?: number;
}

export interface ReviewAssignmentFilters {
  rubricId?: number | null;
  /** Completion state; `completed_at` lives on review_assignments. */
  status?: "pending" | "completed" | "all";
  /** Restrict to these assignee profile ids. */
  assigneeProfileIds?: string[] | null;
}

/**
 * Every review_assignment for an assignment matching `filters`, paged.
 *
 * Filters are applied in Postgres rather than to the fetched page. Applying them
 * afterwards meant `--status pending --limit 1000` returned nothing when the
 * first thousand rows happened to be completed — the limit selected the slice
 * before the predicate ever ran.
 */
async function fetchReviewAssignments(
  supabase: ReturnType<typeof getAdminClient>,
  assignmentId: number,
  limit: number,
  filters: ReviewAssignmentFilters = {},
  startOffset = 0
): Promise<Array<Record<string, unknown>>> {
  const out: Array<Record<string, unknown>> = [];
  for (let offset = startOffset; out.length < limit; offset += PAGE) {
    const page = Math.min(PAGE, limit - out.length);
    let query = supabase
      .from("review_assignments")
      .select(
        "id, class_id, assignment_id, assignee_profile_id, submission_id, submission_review_id, rubric_id, " +
          "due_date, release_date, hard_deadline, max_allowable_late_tokens, completed_at, completed_by, created_at, " +
          "review_assignment_rubric_parts(rubric_part_id, " +
          "rubric_parts!review_assignment_rubric_parts_rubric_part_id_fkey(id, name)), " +
          "submission_reviews(id, name, completed_at, total_score, released, grader), " +
          "submissions(id, ordinal, is_active, profile_id, assignment_group_id)"
      )
      .eq("assignment_id", assignmentId);

    if (filters.rubricId !== null && filters.rubricId !== undefined) {
      query = query.eq("rubric_id", filters.rubricId);
    }
    // `status` is deliberately not pushed down: completion is a condition spanning
    // review_assignments and the embedded submission_review (see isReviewComplete),
    // which PostgREST cannot express. The caller drains and filters instead.
    if (filters.assigneeProfileIds) query = query.in("assignee_profile_id", filters.assigneeProfileIds);

    const { data, error } = await query.order("id", { ascending: true }).range(offset, offset + page - 1);

    if (error) throw new CLICommandError(`Failed to list review assignments: ${error.message}`, 500);

    const rows = (data ?? []) as unknown as Array<Record<string, unknown>>;
    out.push(...rows);
    if (rows.length < page) break;
  }
  return out;
}

/** `fetchReviewAssignments` yields loose rows; narrow them for the status rule. */
function isComplete(row: Record<string, unknown>): boolean {
  return isReviewComplete(row as unknown as ReviewAssignmentStatusRow);
}

async function handleReviewsList(ctx: MCPAuthContext, params: Record<string, unknown>): Promise<CLIResponse> {
  const p = params as unknown as ReviewsListParams;
  if (!p.class) throw new CLICommandError("class is required");
  if (!p.assignment) throw new CLICommandError("assignment is required");

  const status = p.status ?? "all";
  if (!["pending", "completed", "all"].includes(status)) {
    throw new CLICommandError(`Invalid status: ${status}. Must be pending, completed, or all`, 400);
  }

  const limit = p.limit === undefined || p.limit === null ? DEFAULT_LIST_LIMIT : Number(p.limit);
  if (!Number.isInteger(limit) || limit < 1) {
    throw new CLICommandError(`limit must be a positive integer (got ${String(p.limit)})`, 400);
  }
  // Bounded rather than clamped, matching help_requests.list: an unbounded limit
  // pages the whole table through the edge function.
  if (limit > MAX_LIST_LIMIT) {
    throw new CLICommandError(
      `limit must be ${MAX_LIST_LIMIT} or less (got ${limit}). ` +
        "Use --offset to read past that, or narrow with --status, --assignee, or --rubric.",
      400
    );
  }

  // A by-part round can exceed any single-response ceiling (500 submissions x 11
  // parts is 5,500 rows), so the ceiling needs a way past it. Without an offset
  // the truncation warning told the operator to raise a limit that this check
  // rejects, leaving later rows permanently unreachable through the CLI.
  const offset = p.offset === undefined || p.offset === null ? 0 : Number(p.offset);
  if (!Number.isInteger(offset) || offset < 0) {
    throw new CLICommandError(`offset must be a non-negative integer (got ${String(p.offset)})`, 400);
  }

  const supabase = getAdminClient();
  const classData = await resolveClass(supabase, p.class);
  await assertUserCanAccessClass(supabase, ctx.userId, classData.id);
  const assignment = await resolveAssignment(supabase, classData.id, p.assignment);

  // `rubric` is optional here: omitting it lists every round.
  const rubricId =
    p.rubric === undefined || p.rubric === null || String(p.rubric).trim() === ""
      ? null
      : await resolveRubricParam(supabase, assignment, p.rubric);

  // Resolve --assignee to concrete profile ids up front so the filter can run in
  // Postgres. A bare UUID is used directly; anything else is matched against
  // staff names in this class.
  let assigneeProfileIds: string[] | null = null;
  if (p.assignee && String(p.assignee).trim() !== "") {
    const needle = String(p.assignee).trim();
    if (UUID_RE.test(needle)) {
      assigneeProfileIds = [needle];
    } else {
      // Bounded, escaped, and ordered. The resulting ids go into an `.in()` on
      // UUIDs, whose length is capped by the HTTP URL rather than by max_rows, so
      // a broad needle like `--assignee e` must not be allowed to produce
      // hundreds of matches. Escaping matters too: `%` or `_` would otherwise be
      // treated as wildcards and silently widen the filter.
      const { data: matches, error: matchError } = await supabase
        .from("profiles")
        .select("id, name")
        .eq("class_id", classData.id)
        .ilike("name", `%${escapeLikePattern(needle)}%`)
        .order("id", { ascending: true })
        .limit(UUID_IN_BATCH_SIZE + 1);
      if (matchError) throw new CLICommandError(`Failed to resolve assignee: ${matchError.message}`, 500);

      const matched = matches ?? [];
      if (matched.length === 0) {
        throw new CLICommandError(`No one in this class matches assignee "${needle}"`, 404);
      }
      if (matched.length > UUID_IN_BATCH_SIZE) {
        throw new CLICommandError(
          `assignee "${needle}" matches more than ${UUID_IN_BATCH_SIZE} people in this class. ` +
            "Use a longer name or pass the assignee's profile id.",
          400
        );
      }
      assigneeProfileIds = matched.map((m) => m.id);
    }
  }

  // Drained rather than limited in the database, because completion spans the
  // review_assignment and its embedded submission_review and cannot be pushed into
  // PostgREST. Filtering after a limited fetch was the bug fixed earlier for
  // `status`; the fix there was pushdown, and now that pushdown is impossible the
  // only correct order is drain -> filter -> paginate. Bounded by submissions x
  // rubric parts for one assignment, so this is a handful of pages.
  const allRows = await fetchReviewAssignments(supabase, assignment.id, FETCH_ALL, {
    rubricId,
    assigneeProfileIds
  });

  const matching = allRows.filter((r) => {
    if (status === "all") return true;
    const complete = isComplete(r);
    return status === "completed" ? complete : !complete;
  });

  const rows = matching.slice(offset, offset + limit);

  const names = await fetchProfileNames(supabase, [
    ...rows.map((r) => r.assignee_profile_id as string | null),
    ...rows.map((r) => r.completed_by as string | null)
  ]);

  const reviews = rows.map((r) => {
    const parts = (r.review_assignment_rubric_parts ?? []) as Array<{
      rubric_part_id: number;
      rubric_parts?: { id: number; name: string } | null;
    }>;
    const submission = r.submissions as { id: number; ordinal: number; is_active: boolean } | null;
    const review = r.submission_reviews as { completed_at: string | null; total_score: number | null } | null;

    return {
      id: r.id,
      assignee_profile_id: r.assignee_profile_id,
      assignee_name: names.get(r.assignee_profile_id as string) ?? null,
      submission_id: r.submission_id,
      submission_ordinal: submission?.ordinal ?? null,
      submission_is_active: submission?.is_active ?? null,
      submission_review_id: r.submission_review_id,
      rubric_id: r.rubric_id,
      rubric_part_ids: parts.map((part) => part.rubric_part_id),
      rubric_part_names: parts.map((part) => part.rubric_parts?.name ?? String(part.rubric_part_id)),
      due_date: r.due_date,
      release_date: r.release_date,
      hard_deadline: r.hard_deadline,
      completed_at: r.completed_at,
      completed_by: r.completed_by,
      completed_by_name: r.completed_by ? (names.get(r.completed_by as string) ?? null) : null,
      /**
       * The submission review's total for the whole rubric. Null on a by-part row,
       * where it is not that part's score and repeating it invited the reader to
       * treat it as one.
       */
      review_total_score: parts.length === 0 ? (review?.total_score ?? null) : null,
      review_completed_by_assignee: isComplete(r),
      review_completed_at: review?.completed_at ?? null
    };
  });

  return {
    success: true,
    data: {
      class: classSummary(classData),
      assignment: { id: assignment.id, slug: assignment.slug, title: assignment.title },
      rubric_id: rubricId,
      reviews,
      summary: {
        /** Rows in this page. */
        total: reviews.length,
        /** Every row matching the filter, not just this page. */
        matching: matching.length,
        completed: allRows.filter((r) => isComplete(r)).length,
        pending: allRows.filter((r) => !isComplete(r)).length,
        offset,
        truncated: offset + rows.length < matching.length,
        /** Pass as --offset to continue past a truncated page. */
        next_offset: offset + rows.length < matching.length ? offset + rows.length : null
      }
    }
  };
}

/** Validates a caller-supplied manifest into draft assignments. */
function parseDraftManifest(raw: unknown): DraftAssignment[] {
  if (!Array.isArray(raw)) {
    throw new CLICommandError("drafts must be an array of {assignee_profile_id, submission_id, rubric_part_id}", 400);
  }

  const allowed = new Set(["assignee_profile_id", "submission_id", "rubric_part_id"]);
  return raw.map((entry, index) => {
    if (typeof entry !== "object" || entry === null) {
      throw new CLICommandError(`drafts[${index}] must be an object`, 400);
    }
    const record = entry as Record<string, unknown>;

    const unknownKeys = Object.keys(record).filter((k) => !allowed.has(k));
    if (unknownKeys.length > 0) {
      throw new CLICommandError(`drafts[${index}] has unsupported key(s): ${unknownKeys.join(", ")}`, 400);
    }

    const assignee = record.assignee_profile_id;
    if (typeof assignee !== "string" || assignee.trim() === "") {
      throw new CLICommandError(`drafts[${index}].assignee_profile_id must be a profile UUID`, 400);
    }

    // Not floored: 123.4 would become a real but unintended submission, and this
    // path writes grading assignments.
    const submissionId = Number(record.submission_id);
    if (!Number.isInteger(submissionId) || submissionId < 1) {
      throw new CLICommandError(
        `drafts[${index}].submission_id must be a positive integer (got ${String(record.submission_id)})`,
        400
      );
    }

    let rubricPartId: number | null = null;
    if (record.rubric_part_id !== undefined && record.rubric_part_id !== null) {
      rubricPartId = Number(record.rubric_part_id);
      if (!Number.isInteger(rubricPartId) || rubricPartId < 1) {
        throw new CLICommandError(
          `drafts[${index}].rubric_part_id must be a positive integer or null (got ${String(record.rubric_part_id)})`,
          400
        );
      }
    }

    return { assignee_profile_id: assignee.trim(), submission_id: submissionId, rubric_part_id: rubricPartId };
  });
}

/**
 * Existing assignments flattened to (assignee, submission, part) coverage, with stale
 * submission ids remapped onto their owner's active submission.
 *
 * The remap is what makes the coverage comparison mean anything. An existing
 * assignment can point at a submission a resubmission has since superseded, and a
 * `--file` manifest names the *active* one (the branch above rejects anything else) —
 * so comparing raw ids found no overlap and approved the manifest. `bulk_assign_reviews`
 * only retargets rows its own drafts touch, so the stale row survived alongside the new
 * one and two reviewers ended up covering the same student and rubric slot. The
 * allocation path already reasons in active ids for exactly this reason; this is the
 * same mapping, applied to the manifest path.
 */
async function loadExistingCoverage(
  supabase: ReturnType<typeof getAdminClient>,
  assignmentId: number,
  rubricId: number
): Promise<DraftAssignment[]> {
  const rows = await fetchReviewAssignments(supabase, assignmentId, FETCH_ALL, { rubricId });

  // Only pay for the index when something is actually stale. `fetchReviewAssignments`
  // already embeds each row's submission, so the common all-active case needs no
  // further query.
  const embeddedSubmission = (row: Record<string, unknown>) =>
    row.submissions as {
      id: number;
      is_active: boolean;
      profile_id: string | null;
      assignment_group_id: number | null;
    } | null;
  const hasStale = rows.some((row) => embeddedSubmission(row)?.is_active === false);

  let activeByOwner = new Map<string, number>();
  if (hasStale) {
    const active = await pageAll<{ id: number; profile_id: string | null; assignment_group_id: number | null }>(
      () =>
        supabase
          .from("submissions")
          .select("id, profile_id, assignment_group_id")
          .eq("assignment_id", assignmentId)
          .eq("is_active", true)
          .order("id", { ascending: true }),
      "Failed to load active submissions"
    );
    activeByOwner = buildActiveSubmissionIndex(active);
  }

  return flattenExistingCoverage(
    rows.map((row) => ({
      assignee: row.assignee_profile_id as string,
      rawSubmissionId: row.submission_id as number,
      submission: embeddedSubmission(row),
      rubricPartIds: ((row.review_assignment_rubric_parts ?? []) as Array<{ rubric_part_id: number }>).map(
        (part) => part.rubric_part_id
      )
    })),
    activeByOwner
  );
}

/**
 * reviews.assign — creates grading assignments through the `bulk_assign_reviews`
 * RPC, the same entry point the bulk-assign page uses.
 *
 * The RPC does the heavy lifting: it validates assignment/rubric/part/submission
 * relationships, upserts `submission_reviews`, reuses existing
 * `review_assignments` rather than duplicating them, and retargets assignments
 * that point at superseded submissions. It also enforces instructor access via
 * `authorizeforclassinstructor`, which needs the caller's identity — hence
 * `ctx.supabase` (the short-lived per-user client) rather than the service-role
 * admin client used for the read queries below.
 */
async function handleReviewsAssign(ctx: MCPAuthContext, params: Record<string, unknown>): Promise<CLIResponse> {
  const p = params as unknown as ReviewsAssignParams;
  if (!p.class) throw new CLICommandError("class is required");
  if (!p.assignment) throw new CLICommandError("assignment is required");
  if (!p.due_date) throw new CLICommandError("due_date is required");

  const supabase = getAdminClient();
  const classData = await resolveClass(supabase, p.class);
  await assertUserIsClassInstructor(supabase, ctx.userId, classData.id);

  // Resolved after the class, because a date-only deadline has to be read in the
  // class's time zone. Parsing it as UTC put a New York course's deadline on the
  // previous evening.
  let dueDateIso: string;
  try {
    dueDateIso = resolveDueDate(String(p.due_date), classData.time_zone);
  } catch (err) {
    throw new CLICommandError(err instanceof Error ? err.message : `Invalid due_date: ${String(p.due_date)}`, 400);
  }
  const assignment = await resolveAssignment(supabase, classData.id, p.assignment);
  const rubricId = await resolveRubricParam(supabase, assignment, p.rubric);

  // ── Staff pool ───────────────────────────────────────────────────────────
  // bulk_assign_reviews rejects any assignee who is not an active grader or
  // instructor with the `grade_submissions` capability in the class, so filter
  // the pool by both role and capability to match what can actually be committed.
  // Paged: omitting --grader is documented to use every eligible grader and
  // instructor, so a truncated read would quietly balance across an arbitrary
  // subset of the staff.
  const { data: gradingRoleRows, error: gradingRoleErr } = await supabase
    .from("class_roles")
    .select("id, role_capabilities!inner(capability)")
    .eq("class_id", classData.id)
    .eq("role_capabilities.capability", "grade_submissions");
  if (gradingRoleErr) {
    throw new CLICommandError(`Failed to load grading role capabilities: ${gradingRoleErr.message}`, 500);
  }
  const gradingRoleIds = new Set((gradingRoleRows ?? []).map((r) => r.id));

  const allStaffRoles = await pageAll<{ private_profile_id: string; role: string; class_role_id: number | null }>(
    () =>
      supabase
        .from("user_roles")
        .select("private_profile_id, role, class_role_id")
        .eq("class_id", classData.id)
        .eq("disabled", false)
        .in("role", ["grader", "instructor"])
        .order("id", { ascending: true }),
    "Failed to load class staff"
  );
  const staffRoles = allStaffRoles.filter((r) => r.class_role_id != null && gradingRoleIds.has(r.class_role_id));

  const staffProfileIds = new Set(staffRoles.map((r) => r.private_profile_id));

  let drafts: DraftAssignment[];
  /**
   * `drafts` minus the retargets. The per-grader load table is built from this: a
   * retarget moves work a grader already held onto the current submission, so
   * counting it as newly assigned overstates what the run is adding.
   */
  let newDrafts: DraftAssignment[];
  let allocation: ReturnType<typeof allocateRoundRobin> | null = null;
  let retargetCount = 0;
  /** Stale rows left alone because the active submission is already covered. */
  let staleCollisionCount = 0;
  /** Stale rows left alone because their assignee is disabled, lacks grade_submissions, or is conflicted. */
  let staleIneligibleCount = 0;
  /** Submissions kept out of the pool, reported so the operator can see why. */
  let submissionsExcluded = { stubs: 0, dropped_students: 0, ingestion_pending: 0 };
  /** Count of stale rows whose original due_date bulk_assign_reviews preserves transactionally. */
  let preservedDeadlineCount = 0;

  if (p.drafts !== undefined && p.drafts !== null) {
    drafts = parseDraftManifest(p.drafts);
    newDrafts = drafts;
    if (drafts.length === 0) throw new CLICommandError("drafts is empty; nothing to assign", 400);

    // Validate up front so a typo fails with a clear message instead of the
    // RPC's generic failure after partial work.
    const badAssignees = [...new Set(drafts.map((d) => d.assignee_profile_id))].filter(
      (id) => !staffProfileIds.has(id)
    );
    if (badAssignees.length > 0) {
      throw new CLICommandError(
        `These assignees are not active graders/instructors with grading permission in the class: ${badAssignees.join(", ")}`,
        400
      );
    }

    const submissionIds = [...new Set(drafts.map((d) => d.submission_id))];
    // Batched: an `.in()` of more than max_rows ids would come back truncated and
    // report perfectly good submissions as not belonging to the assignment.
    const validSubmissions: Array<{
      id: number;
      is_active: boolean;
      profile_id: string | null;
      assignment_group_id: number | null;
      ingestion_pending: boolean | null;
      submitted_via: string | null;
      run_number: number | null;
    }> = [];
    for (let i = 0; i < submissionIds.length; i += 500) {
      const batch = submissionIds.slice(i, i + 500);
      const rows = await pageAll<{
        id: number;
        is_active: boolean;
        profile_id: string | null;
        assignment_group_id: number | null;
        ingestion_pending: boolean | null;
        submitted_via: string | null;
        run_number: number | null;
      }>(
        () =>
          supabase
            .from("submissions")
            .select("id, is_active, profile_id, assignment_group_id, ingestion_pending, submitted_via, run_number")
            .eq("assignment_id", assignment.id)
            .in("id", batch)
            .order("id", { ascending: true }),
        "Failed to validate submissions"
      );
      validSubmissions.push(...rows);
    }

    const validIds = new Set(validSubmissions.map((s) => s.id));
    const badSubmissions = submissionIds.filter((id) => !validIds.has(id));
    if (badSubmissions.length > 0) {
      throw new CLICommandError(
        `These submission ids do not belong to assignment ${assignment.id}: ${badSubmissions.join(", ")}`,
        400
      );
    }

    // Membership in the assignment is not enough. The round-robin path selects only
    // active submissions, and so does the web assign modal, so accepting a superseded
    // one here was the single way to hand a grader work on a submission the student has
    // already replaced. Internally generated retarget repairs do deliberately name the
    // stale id, but they are built on the other branch and never reach this check.
    const supersededSubmissions = validSubmissions.filter((sub) => !sub.is_active).map((sub) => sub.id);
    if (supersededSubmissions.length > 0) {
      throw new CLICommandError(
        `These submissions have been superseded by a newer active submission and cannot be assigned: ` +
          `${supersededSubmissions.join(", ")}. Use the current submission id, or omit --file to let ` +
          "the command pick active submissions and repair stale assignments.",
        400
      );
    }

    // Reject obsolete pre-group individual submissions (students who joined an assignment group
    // after submitting individually), matching bulk_assign_reviews, auto-assignment, and reminders.
    const groupedProfileIds = await loadAssignmentGroupedProfileIds(supabase, assignment.id);
    const obsoletePreGroupIds = validSubmissions
      .filter(
        (sub) => sub.assignment_group_id == null && sub.profile_id != null && groupedProfileIds.has(sub.profile_id)
      )
      .map((sub) => sub.id);
    if (obsoletePreGroupIds.length > 0) {
      throw new CLICommandError(
        `These individual submissions belong to students who have since joined a group and cannot be assigned: ` +
          `${obsoletePreGroupIds.join(", ")}. Assign the group's submission instead.`,
        400
      );
    }

    // Match the automation engine and reminder processor: reject submissions whose files
    // are still syncing / failed ingestion, fileless upload rows, rejected push-direct rows,
    // or owners with a live deferred replacement currently syncing.
    const notReadySubmissions = await findUnreadySubmissionIds(supabase, assignment.id, validSubmissions);
    if (notReadySubmissions.length > 0) {
      throw new CLICommandError(
        `These submissions are not ready for grading (file ingestion is still pending, failed, or rejected): ` +
          `${notReadySubmissions.join(", ")}. Wait for ingestion to finish or re-run the submission before assigning.`,
        400
      );
    }

    const partIds = [...new Set(drafts.map((d) => d.rubric_part_id).filter((id): id is number => id != null))];
    if (partIds.length > 0) {
      const { data: validParts, error: partError } = await supabase
        .from("rubric_parts")
        .select("id")
        .eq("rubric_id", rubricId)
        .in("id", partIds);
      if (partError) throw new CLICommandError(`Failed to validate rubric parts: ${partError.message}`, 500);
      const validPartIds = new Set((validParts ?? []).map((r) => r.id));
      const badParts = partIds.filter((id) => !validPartIds.has(id));
      if (badParts.length > 0) {
        throw new CLICommandError(
          `These rubric part ids do not belong to rubric ${rubricId}: ${badParts.join(", ")}`,
          400
        );
      }
    }

    // Grading conflicts and self-review exclusions apply to explicit manifests
    // too. bulk_assign_reviews does not enforce them, so skipping this check
    // would let `--file` quietly do what the round-robin path refuses to: hand
    // someone their own submission, or a student they are conflicted with.
    const manifestSubmissions: Array<{ id: number; profile_id: string | null; assignment_group_id: number | null }> =
      [];
    for (let i = 0; i < submissionIds.length; i += 500) {
      const batch = submissionIds.slice(i, i + 500);
      const rows = await pageAll<{ id: number; profile_id: string | null; assignment_group_id: number | null }>(
        () =>
          supabase
            .from("submissions")
            .select("id, profile_id, assignment_group_id")
            .eq("assignment_id", assignment.id)
            .in("id", batch)
            .order("id", { ascending: true }),
        "Failed to load submissions"
      );
      manifestSubmissions.push(...rows);
    }

    // Coverage, checked against the manifest's own rows and against what already
    // exists. The round-robin path gets this from allocateRoundRobin; --file
    // bypassed it, and the RPC does not check either — so a manifest could narrow
    // a whole-rubric assignment to a single part, or hand the same work to two
    // reviewers, and the dry run would approve it.
    const existingForCoverage = await loadExistingCoverage(supabase, assignment.id, rubricId);
    const coverageConflicts = findCoverageConflicts(drafts, existingForCoverage);
    if (coverageConflicts.length > 0) {
      throw new CLICommandError(
        `These manifest entries would narrow or duplicate existing grading work:\n  ${coverageConflicts.join("\n  ")}`,
        400
      );
    }

    const excluded = await buildConflictExclusions(supabase, classData.id, manifestSubmissions);
    const violations = drafts
      .filter((d) => excluded.get(d.submission_id)?.has(d.assignee_profile_id))
      .map((d) => `${d.assignee_profile_id} -> submission ${d.submission_id}`);
    if (violations.length > 0) {
      throw new CLICommandError(
        "These assignments conflict with a grading_conflicts entry or would have someone review their own " +
          `submission:\n  ${violations.join("\n  ")}`,
        400
      );
    }
  } else {
    // ── Round-robin allocation ─────────────────────────────────────────────
    let pool = [...staffProfileIds];
    if (p.graders && p.graders.length > 0) {
      const requested = p.graders.map((g) => String(g).trim()).filter((g) => g !== "");
      const unknown = requested.filter((g) => !staffProfileIds.has(g));
      if (unknown.length > 0) {
        throw new CLICommandError(
          `These graders are not active graders/instructors in the class: ${unknown.join(", ")}`,
          400
        );
      }
      pool = requested;
    }
    if (pool.length === 0) {
      throw new CLICommandError("No active graders or instructors in this class to assign work to", 400);
    }

    const allActiveRaw = await pageAll<{
      id: number;
      profile_id: string | null;
      assignment_group_id: number | null;
      submitted_via: string | null;
      ingestion_pending: boolean | null;
      run_number: number | null;
    }>(
      () =>
        supabase
          .from("submissions")
          .select("id, profile_id, assignment_group_id, submitted_via, ingestion_pending, run_number")
          .eq("assignment_id", assignment.id)
          .eq("is_active", true)
          .order("id", { ascending: true }),
      "Failed to load submissions"
    );
    const unreadyIds = new Set(await findUnreadySubmissionIds(supabase, assignment.id, allActiveRaw));
    const groupedProfileIds = await loadAssignmentGroupedProfileIds(supabase, assignment.id);
    const allActive = allActiveRaw.filter(
      (s) =>
        !unreadyIds.has(s.id) &&
        !(s.assignment_group_id == null && s.profile_id != null && groupedProfileIds.has(s.profile_id))
    );

    const activeProfiles = new Set(
      (
        await pageAll<{ private_profile_id: string }>(
          () =>
            supabase
              .from("user_roles")
              .select("private_profile_id")
              .eq("class_id", classData.id)
              .eq("disabled", false)
              .order("id", { ascending: true }),
          "Failed to load active enrollments"
        )
      ).map((r) => r.private_profile_id)
    );

    const assignable = selectAssignableSubmissions({
      submissions: allActive,
      activeProfiles,
      groupMembers: await loadGroupMembers(supabase, [
        ...new Set(allActive.map((s) => s.assignment_group_id).filter((id): id is number => id != null))
      ]),
      // A no_submission assignment has nothing but manual stubs, so excluding them
      // there would leave nothing to grade.
      excludeStubs: p.include_non_submitters !== true && assignment.repo_mode !== "no_submission"
    });
    const submissions = assignable.submissions;
    submissionsExcluded = { ...assignable.excluded, ingestion_pending: unreadyIds.size };

    if (submissions.length === 0) {
      if (unreadyIds.size > 0) {
        throw new CLICommandError(
          `Assignment ${assignment.id} has no ready active submissions to assign ` +
            `(${unreadyIds.size} active submission(s) are still syncing files, failed ingestion, or were rejected). ` +
            "Retry once file ingestion completes.",
          409
        );
      }
      throw new CLICommandError(`Assignment ${assignment.id} has no active submissions to assign`, 400);
    }

    let rubricPartIds: number[] | null = null;
    if (p.by_part === true) {
      const { data: parts, error: partError } = await supabase
        .from("rubric_parts")
        .select("id")
        .eq("rubric_id", rubricId)
        .order("ordinal", { ascending: true });
      if (partError) throw new CLICommandError(`Failed to load rubric parts: ${partError.message}`, 500);
      if (!parts || parts.length === 0) {
        throw new CLICommandError(`Rubric ${rubricId} has no parts to fan out over`, 400);
      }
      rubricPartIds = parts.map((part) => part.id);
    }

    // Every existing assignment, not a capped slice: a hidden row makes the
    // allocator treat covered work as unassigned, and if it then picks a
    // different assignee, bulk_assign_reviews adds a second assignment for the
    // same work. That is reachable in a large by-part round and would break
    // rerun idempotence.
    const existingRows = await fetchReviewAssignments(supabase, assignment.id, FETCH_ALL, { rubricId });

    // Existing assignments can still point at a submission that has since been
    // superseded by a resubmission. Comparing raw submission ids would treat the
    // student's current active submission as unassigned and draft it again —
    // usually to a different assignee, because the stale assignment still seeds
    // reviewer load. bulk_assign_reviews only retargets rows its own drafts
    // touch, so the stale assignment would survive and the work would be graded
    // twice. Coverage is therefore keyed on the *active* submission for the same
    // student or group.
    const activeSubmissionByOwner = buildActiveSubmissionIndex(submissions);

    /** Maps a possibly-stale submission id onto its owner's active submission. */
    const toActiveSubmissionId = (row: Record<string, unknown>): number => {
      const embedded = row.submissions as { assignment_group_id: number | null; profile_id: string | null } | null;
      const owner = embedded ? { groupId: embedded.assignment_group_id, profileId: embedded.profile_id } : null;
      return activeSubmissionFor(owner, row.submission_id as number, activeSubmissionByOwner);
    };

    const existing: DraftAssignment[] = [];
    // Drafts whose only job is to make the RPC retarget a stale row. Remapping
    // coverage alone was not enough: with nothing to assign, the handler returned
    // without calling the RPC at all, so the grader stayed attached to the
    // obsolete submission while the command reported everything as assigned.
    // bulk_assign_reviews retargets only the review_assignments its own drafts
    // resolve to (Phase 2 filters on the ids it collected), so the draft has to
    // carry the *stale* submission id — which the RPC accepts, since it validates
    // class and assignment membership without requiring is_active.
    const retargetDrafts: DraftAssignment[] = [];

    // Flatten every existing assignment onto the rubric part it covers, then let
    // planStaleRetargets decide which stale rows can be repointed. That decision is
    // per row rather than per part; the reasoning lives with the function.
    const flat: ExistingAssignmentRow[] = [];
    for (const row of existingRows) {
      const parts = (row.review_assignment_rubric_parts ?? []) as Array<{ rubric_part_id: number }>;
      const partIds: Array<number | null> = parts.length === 0 ? [null] : parts.map((part) => part.rubric_part_id);
      for (const rubricPartId of partIds) {
        flat.push({
          rowId: row.id as number,
          assignee: row.assignee_profile_id as string,
          rawSubmissionId: row.submission_id as number,
          activeSubmissionId: toActiveSubmissionId(row),
          rubricPartId,
          dueDate: row.due_date as string
        });
      }
    }

    const excludedBySubmission = await buildConflictExclusions(supabase, classData.id, submissions);

    // Filter out stale rows whose assignee is no longer an active grader with `grade_submissions`
    // capability or is conflicted/self-grading on the target active submission BEFORE planning
    // retargets. Removing them upfront prevents an ineligible stale row from marking an eligible
    // sibling stale row as contested AND omits its coverage so allocateRoundRobin assigns an
    // eligible grader to the active submission, while still reporting them in
    // `stale_ineligible_assignees`.
    const ineligibleRowIds = new Set<number>();
    const eligibleFlat: ExistingAssignmentRow[] = [];
    for (const f of flat) {
      const isStale = f.rawSubmissionId !== f.activeSubmissionId;
      const isEligible =
        !isStale ||
        (staffProfileIds.has(f.assignee) && !excludedBySubmission.get(f.activeSubmissionId)?.has(f.assignee));
      if (isEligible) {
        eligibleFlat.push(f);
      } else {
        ineligibleRowIds.add(f.rowId);
      }
    }

    const plan = planStaleRetargets(eligibleFlat);
    existing.push(...plan.existing);
    retargetDrafts.push(...plan.retargetDrafts);
    // Counted in rows, which is what the operator has to go and clear.
    staleCollisionCount = plan.contestedRowIds.length;
    staleIneligibleCount = ineligibleRowIds.size;

    allocation = allocateRoundRobin({
      submissionIds: submissions.map((s) => s.id),
      assigneeProfileIds: pool,
      rubricPartIds,
      existing,
      excludedBySubmission
    });
    // Retargets first, so a run that has nothing new to assign still repairs
    // assignments left pointing at superseded submissions.
    drafts = [...retargetDrafts, ...allocation.drafts];
    newDrafts = allocation.drafts;
    retargetCount = retargetDrafts.length;
    preservedDeadlineCount = plan.staleDueDates.size;
  }

  const response = {
    class: classSummary(classData),
    assignment: { id: assignment.id, slug: assignment.slug, title: assignment.title },
    rubric_id: rubricId,
    due_date: dueDateIso,
    drafts,
    load: summarizeLoad(newDrafts),
    skipped_already_assigned: allocation?.skippedAlreadyAssigned ?? 0,
    submissions_excluded: submissionsExcluded,
    /** Existing assignments repointed from a superseded submission to the current one. */
    retargeted_stale: retargetCount,
    /**
     * Stale assignments left in place because the replacement submission already
     * has an assignment: retargeting would collide or duplicate. Clear them
     * instead.
     */
    stale_collisions: staleCollisionCount,
    /**
     * Stale assignments left in place because their assignee is no longer an active
     * staff member with grade_submissions capability (or is conflicted on the target
     * submission). Reassign them instead.
     */
    stale_ineligible_assignees: staleIneligibleCount,
    unassignable: allocation?.unassignable ?? []
  };

  if (p.dry_run === true) {
    return { success: true, data: { ...response, dry_run: true } };
  }

  if (drafts.length === 0) {
    // An empty plan has two very different causes, and reporting both as success made
    // automation treat a grading round that assigned nobody as a completed one.
    const blocked = allocation?.unassignable ?? [];
    if (blocked.length > 0) {
      throw new CLICommandError(
        `No review assignments could be created: ${blocked.length} slot(s) had no eligible reviewer. ` +
          "Grading conflicts or self-review exclusions ruled out every member of the pool. " +
          "Widen --grader, or resolve the conflicts, and run again.",
        409
      );
    }
    if (staleIneligibleCount > 0) {
      return {
        success: true,
        data: {
          ...response,
          dry_run: false,
          result: null,
          message:
            `No assignments were updated: ${staleIneligibleCount} stale review assignment(s) could not be ` +
            "repointed because their assignee is disabled, lacks grade_submissions permission, or has a " +
            "conflict on the active submission. Reassign those review(s) first."
        }
      };
    }
    if (staleCollisionCount > 0) {
      return {
        success: true,
        data: {
          ...response,
          dry_run: false,
          result: null,
          message:
            `No assignments were updated: ${staleCollisionCount} stale review assignment(s) collided with ` +
            "existing assignments on the active submission. Clear the stale ones instead."
        }
      };
    }
    if (submissionsExcluded.ingestion_pending > 0) {
      return {
        success: true,
        data: {
          ...response,
          dry_run: false,
          result: null,
          message:
            `No new assignments were created: ${submissionsExcluded.ingestion_pending} active submission(s) ` +
            "were skipped because file ingestion is still pending, failed, or rejected. Wait for ingestion " +
            "to complete or re-run those submission(s), then retry."
        }
      };
    }
    return {
      success: true,
      data: {
        ...response,
        dry_run: false,
        result: null,
        message: "Nothing to assign — every submission already has an assignee for this rubric."
      }
    };
  }

  // A fresh client, not ctx.supabase: that one carries a 60-second JWT minted at
  // authentication time with auto-refresh disabled, and the paging above can
  // outlast it on a large course — which would fail an otherwise valid run right
  // at the write. Re-minting reuses the cache when it is still comfortably valid.
  const writeClient = await createAuthenticatedSupabaseClient(ctx.userId);

  const { data: rpcResult, error: rpcError } = await writeClient.rpc("bulk_assign_reviews", {
    p_class_id: classData.id,
    p_assignment_id: assignment.id,
    p_rubric_id: rubricId,
    p_draft_assignments: drafts as unknown as Json,
    p_due_date: dueDateIso
  });

  if (rpcError) {
    throw new CLICommandError(`bulk_assign_reviews failed: ${rpcError.message}`, 500);
  }

  // The RPC traps its own exceptions and reports them in the payload, so a
  // missing PostgREST error does not mean the work succeeded.
  const result = (rpcResult ?? {}) as {
    success?: boolean;
    error?: string;
    error_code?: string;
    deadlines_preserved?: number;
  };
  if (result.success !== true) {
    throw new CLICommandError(
      `bulk_assign_reviews reported failure: ${result.error ?? "unknown error"}${
        result.error_code ? ` (${result.error_code})` : ""
      }`,
      statusForRpcErrorCode(result.error_code)
    );
  }

  // bulk_assign_reviews preserves stale deadlines transactionally (never shortening a
  // stale review's deadline when merging parts) and reports the actual count preserved.
  const actualDeadlinesPreserved =
    typeof result.deadlines_preserved === "number" ? result.deadlines_preserved : preservedDeadlineCount;
  return {
    success: true,
    data: { ...response, dry_run: false, result: rpcResult, deadlines_preserved: actualDeadlinesPreserved }
  };
}

/**
 * HTTP status for a `bulk_assign_reviews` failure payload.
 *
 * Every failure comes back through the RPC's `WHEN OTHERS` handler with the
 * SQLSTATE attached, so its deliberate validation errors and a genuine internal
 * fault are indistinguishable without inspecting the code. Treating them all as
 * 400 blamed the caller for the server's problems and — because cli/index.ts
 * only reports 5xx — kept statement timeouts out of Sentry entirely.
 */
function statusForRpcErrorCode(errorCode: string | undefined): number {
  switch (errorCode) {
    // Raised deliberately: assignee or caller lacks the required role.
    case "42501": // insufficient_privilege
      return 403;
    // Raised deliberately: a submission, rubric part, or assignment does not
    // belong where the caller claimed.
    case "23503": // foreign_key_violation
    case "P0001": // raise_exception — the RPC's bare RAISE EXCEPTION validations
      return 400;
    // Raised deliberately: inactive/stale submission target, grading conflict,
    // self-grading, or incomplete rubric coverage when narrowing an automated review.
    case "23514": // check_violation
      return 409;
    // Anything else is ours: statement timeout (57014), deadlock, a bug.
    default:
      return 500;
  }
}

/**
 * Submission ids that are not ready for grading because file ingestion is still
 * pending/failed, an upload submission has no recorded files, or a push-direct
 * (`submitted_via = 'git'`, `run_number = 0`) submission has a recorded
 * `workflow_run_error`. Mirrors the readiness predicates used by auto-assignment
 * and grading reminders.
 */
async function findUnreadySubmissionIds(
  supabase: ReturnType<typeof getAdminClient>,
  assignmentId: number,
  submissions: Array<{
    id: number;
    profile_id: string | null;
    assignment_group_id: number | null;
    ingestion_pending: boolean | null;
    submitted_via: string | null;
    run_number: number | null;
  }>
): Promise<number[]> {
  const unready = new Set<number>();
  const uploadIds: number[] = [];
  const pushDirectIds: number[] = [];
  const manualIds: number[] = [];

  for (const s of submissions) {
    if (s.ingestion_pending === true) {
      unready.add(s.id);
      continue;
    }
    if (s.submitted_via === "upload") {
      uploadIds.push(s.id);
    } else if (s.submitted_via === "git" && (s.run_number ?? 0) === 0) {
      pushDirectIds.push(s.id);
    } else if (s.submitted_via === "manual") {
      manualIds.push(s.id);
    }
  }

  const BATCH = 200;
  if (uploadIds.length > 0) {
    const withFiles = new Set<number>();
    for (let i = 0; i < uploadIds.length; i += BATCH) {
      const batch = uploadIds.slice(i, i + BATCH);
      const rows = await pageAll<{ submission_id: number }>(
        () =>
          supabase
            .from("submission_files")
            .select("submission_id")
            .in("submission_id", batch)
            .order("id", { ascending: true }),
        "Failed to verify uploaded submission files"
      );
      for (const r of rows) withFiles.add(r.submission_id);
    }
    for (const id of uploadIds) {
      if (!withFiles.has(id)) unready.add(id);
    }
  }

  if (pushDirectIds.length > 0) {
    for (let i = 0; i < pushDirectIds.length; i += BATCH) {
      const batch = pushDirectIds.slice(i, i + BATCH);
      const rows = await pageAll<{ submission_id: number | null }>(
        () =>
          supabase
            .from("workflow_run_error")
            .select("submission_id")
            .in("submission_id", batch)
            .order("id", { ascending: true }),
        "Failed to check submission workflow errors"
      );
      for (const r of rows) {
        if (r.submission_id != null) unready.add(r.submission_id);
      }
    }
  }

  if (manualIds.length > 0) {
    for (let i = 0; i < manualIds.length; i += BATCH) {
      const batch = manualIds.slice(i, i + BATCH);
      const rows = await pageAll<{ submission_id: number | null }>(
        () =>
          supabase
            .from("exam_scanned_submissions")
            .select("submission_id")
            .in("submission_id", batch)
            .is("finalized_at", null)
            .order("id", { ascending: true }),
        "Failed to check exam scan finalization status"
      );
      for (const r of rows) {
        if (r.submission_id != null) unready.add(r.submission_id);
      }
    }
  }

  // Also exclude active submissions whose submitter (group or individual) currently has a
  // live (< 15m) deferred-activation replacement submission syncing, matching auto-assignment
  // and reminder deferral so obsolete active submissions are not assigned mid-sync.
  if (submissions.length > 0) {
    const liveCutoffIso = new Date(Date.now() - 15 * 60 * 1000).toISOString();
    const pendingReplacements = await pageAll<{
      id: number;
      profile_id: string | null;
      assignment_group_id: number | null;
    }>(
      () =>
        supabase
          .from("submissions")
          .select("id, profile_id, assignment_group_id")
          .eq("assignment_id", assignmentId)
          .eq("ingestion_pending", true)
          .eq("activate_on_ingestion_complete", true)
          .order("id", { ascending: true }),
      "Failed to check deferred replacement submissions"
    );
    if (pendingReplacements.length > 0) {
      const liveLeaseSubIds = new Set<number>();
      for (let i = 0; i < pendingReplacements.length; i += BATCH) {
        const batch = pendingReplacements.slice(i, i + BATCH).map((r) => r.id);
        const leases = await pageAll<{ submission_id: number }>(
          () =>
            supabase
              .from("pr_submission_ingestion_leases")
              .select("submission_id")
              .in("submission_id", batch)
              .gt("leased_at", liveCutoffIso)
              .order("submission_id", { ascending: true }),
          "Failed to check deferred replacement ingestion leases"
        );
        for (const l of leases) liveLeaseSubIds.add(l.submission_id);
      }
      if (liveLeaseSubIds.size > 0) {
        const deferredByGroup = new Map<number, Set<number>>();
        const deferredByProfile = new Map<string, Set<number>>();
        for (const rep of pendingReplacements) {
          if (!liveLeaseSubIds.has(rep.id)) continue;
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
        for (const s of submissions) {
          const repIds =
            s.assignment_group_id != null
              ? deferredByGroup.get(s.assignment_group_id)
              : s.profile_id != null
                ? deferredByProfile.get(s.profile_id)
                : undefined;
          if (repIds && [...repIds].some((repId) => repId !== s.id)) {
            unready.add(s.id);
          }
        }
      }
    }
  }

  return submissions.filter((s) => unready.has(s.id)).map((s) => s.id);
}

async function loadAssignmentGroupedProfileIds(
  supabase: ReturnType<typeof getAdminClient>,
  assignmentId: number
): Promise<Set<string>> {
  const rows = await pageAll<{ profile_id: string }>(
    () =>
      supabase
        .from("assignment_groups_members")
        .select("profile_id")
        .eq("assignment_id", assignmentId)
        .order("id", { ascending: true }),
    "Failed to load assignment group memberships"
  );
  return new Set(rows.map((r) => r.profile_id));
}

/**
 * Group id → member profile ids, batched by group and paged within each batch.
 *
 * 500 group ids return far more than max_rows member rows, and a dropped member is
 * how someone ends up reviewing their own group's submission.
 */
async function loadGroupMembers(
  supabase: ReturnType<typeof getAdminClient>,
  groupIds: number[]
): Promise<Map<number, string[]>> {
  const byGroup = new Map<number, string[]>();
  if (groupIds.length === 0) return byGroup;

  const BATCH = 200;
  for (let i = 0; i < groupIds.length; i += BATCH) {
    const rows = await pageAll<{ assignment_group_id: number; profile_id: string }>(
      () =>
        supabase
          .from("assignment_groups_members")
          .select("assignment_group_id, profile_id")
          .in("assignment_group_id", groupIds.slice(i, i + BATCH))
          .order("id", { ascending: true }),
      "Failed to load group members"
    );
    for (const row of rows) {
      const list = byGroup.get(row.assignment_group_id) ?? [];
      list.push(row.profile_id);
      byGroup.set(row.assignment_group_id, list);
    }
  }
  return byGroup;
}

/**
 * Reviewers who must not be given a given submission.
 *
 * Two sources: `grading_conflicts`, which the bulk-assign UI treats as hard
 * exclusions, and the submitters themselves, so nobody is handed their own work
 * when a staff member is also enrolled.
 *
 * Self-review is excluded per *user*, not per profile. One user can hold several
 * active role rows in a class carrying different `private_profile_id` values (see
 * `getCallerPrivateProfileId`), so a TA enrolled as a student submits under their
 * student profile while sitting in the reviewer pool under their staff profile.
 * Excluding only the owning profile left exactly that person eligible to grade their
 * own submission — and the same hop applies to grading conflicts, which may have been
 * recorded against whichever of the user's profiles was to hand.
 */
async function buildConflictExclusions(
  supabase: ReturnType<typeof getAdminClient>,
  classId: number,
  submissions: Array<{ id: number; profile_id: string | null; assignment_group_id: number | null }>
): Promise<Map<number, Set<string>>> {
  const excluded = new Map<number, Set<string>>();

  // submission -> the students it belongs to (individual or all group members).
  const submitters = new Map<number, Set<string>>();
  const groupIds = [...new Set(submissions.map((s) => s.assignment_group_id).filter((id): id is number => id != null))];

  const groupMembers = await loadGroupMembers(supabase, groupIds);
  for (const s of submissions) {
    const owners = new Set<string>();
    const members = s.assignment_group_id != null ? (groupMembers.get(s.assignment_group_id) ?? []) : [];
    if (s.assignment_group_id != null && members.length > 0) {
      for (const member of members) owners.add(member);
    } else if (s.profile_id) {
      owners.add(s.profile_id);
    }
    submitters.set(s.id, owners);
  }

  // Every private profile in the class, grouped by the user holding it, so an owner can
  // be expanded to all of that user's profiles.
  const roleRows = await pageAll<{ user_id: string; private_profile_id: string }>(
    () =>
      supabase
        .from("user_roles")
        .select("user_id, private_profile_id")
        .eq("class_id", classId)
        .order("id", { ascending: true }),
    "Failed to load class roles"
  );
  const userByProfile = new Map<string, string>();
  const profilesByUser = new Map<string, string[]>();
  for (const row of roleRows) {
    if (!row.private_profile_id || !row.user_id) continue;
    userByProfile.set(row.private_profile_id, row.user_id);
    const list = profilesByUser.get(row.user_id) ?? [];
    list.push(row.private_profile_id);
    profilesByUser.set(row.user_id, list);
  }
  /** Every private profile belonging to the same user as `profileId`, itself included. */
  const siblingProfiles = (profileId: string): string[] => {
    const userId = userByProfile.get(profileId);
    if (!userId) return [profileId];
    return profilesByUser.get(userId) ?? [profileId];
  };

  const conflicts = await pageAll<{ grader_profile_id: string; student_profile_id: string }>(
    () =>
      supabase
        .from("grading_conflicts")
        .select("grader_profile_id, student_profile_id")
        .eq("class_id", classId)
        .order("id", { ascending: true }),
    "Failed to load grading conflicts"
  );

  // student -> graders barred from grading them.
  const conflictsByStudent = new Map<string, string[]>();
  for (const c of conflicts) {
    const list = conflictsByStudent.get(c.student_profile_id) ?? [];
    list.push(c.grader_profile_id);
    conflictsByStudent.set(c.student_profile_id, list);
  }

  for (const [submissionId, owners] of submitters) {
    const set = new Set<string>();
    for (const owner of owners) {
      // Every profile of the owning user, so the staff identity of a student submitter
      // is barred too, not just the profile the submission is filed under.
      for (const profile of siblingProfiles(owner)) {
        set.add(profile);
        for (const grader of conflictsByStudent.get(profile) ?? []) {
          for (const graderProfile of siblingProfiles(grader)) {
            set.add(graderProfile);
          }
        }
      }
    }
    if (set.size > 0) excluded.set(submissionId, set);
  }

  return excluded;
}

registerCommand({
  name: "reviews.list",
  requiredScope: "cli:read",
  handler: handleReviewsList
});

registerCommand({
  name: "reviews.assign",
  requiredScope: "cli:write",
  handler: handleReviewsAssign
});
