/**
 * reviews.* CLI commands — reviews.list (cli:read), reviews.assign and
 * reviews.assign_csv (cli:write).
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
import { assertUserCanAccessClass, assertUserHasClassCapability } from "../utils/auth.ts";
import {
  activeSubmissionFor,
  allocateRoundRobin,
  buildActiveSubmissionIndex,
  bulkAssignSlotCoverageArgs,
  findCoverageConflicts,
  flattenExistingCoverageWithStaleness,
  planStaleRetargets,
  reconcileRetargetOutcome,
  summarizeLoad,
  type BlockedStaleRow,
  type DraftAssignment,
  type ExistingAssignmentRow,
  type StaleAwareCoverage
} from "../utils/reviewAllocation.ts";
import { resolveDueDate } from "../utils/zonedDate.ts";
import {
  applyCsvWriteSkips,
  parseAssignmentCsv,
  resolveCsvAssignments,
  type CsvResolution,
  type CsvResolutionContext,
  type CsvRosterEntry
} from "../../_shared/csvReviewAssignment.ts";
import {
  findUnreadyActiveSubmissionIds,
  SubmissionReadinessCheckError,
  type ReadinessClient
} from "../../_shared/submissionReadiness.ts";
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
  /**
   * CSV text with `student_email,grader_email[,rubric_part]` rows, resolved by the resolver the
   * Bulk Assign Grading page uses (`_shared/csvReviewAssignment.ts`). Accepted only by
   * `reviews.assign_csv`; `reviews.assign` refuses it (see {@link handleReviewsAssignCsv}).
   */
  csv?: unknown;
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
          "submissions(id, ordinal, is_active, profile_id, assignment_group_id, assignment_groups(archived_at))"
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

/** Whether the submission a review row embeds belongs to an archived group. Its reviews can't change. */
function isGroupArchived(row: Record<string, unknown>): boolean {
  const submission = row.submissions as { assignment_groups?: { archived_at: string | null } | null } | null;
  return submission?.assignment_groups?.archived_at != null;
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
    if (status === "completed") return isComplete(r);
    // No one can finish a review of an archived group, so it is not pending work.
    return !isComplete(r) && !isGroupArchived(r);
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
      group_archived: isGroupArchived(r),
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
        pending: allRows.filter((r) => !isComplete(r) && !isGroupArchived(r)).length,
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
  return (await loadStaleAwareCoverage(supabase, assignmentId, rubricId)).map(
    ({ assignee_profile_id, submission_id, rubric_part_id }) => ({ assignee_profile_id, submission_id, rubric_part_id })
  );
}

/**
 * {@link loadExistingCoverage}, keeping the superseded submission each stale entry still points at,
 * so the CSV resolver reports it as `stale_assignment` instead of as the grader's active work.
 */
async function loadStaleAwareCoverage(
  supabase: ReturnType<typeof getAdminClient>,
  assignmentId: number,
  rubricId: number
): Promise<StaleAwareCoverage[]> {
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

  return flattenExistingCoverageWithStaleness(
    rows.map((row) => ({
      assignee: row.assignee_profile_id as string,
      rawSubmissionId: row.submission_id as number,
      submission: embeddedSubmission(row),
      rubricPartIds: ((row.review_assignment_rubric_parts ?? []) as Array<{ rubric_part_id: number }>).map(
        (part) => part.rubric_part_id
      ),
      dueDate: (row.due_date as string | null) ?? null,
      completedAt: (row.completed_at as string | null) ?? null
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
 * that point at superseded submissions. It also requires the caller to hold
 * `manage_review_assignments` in the class (#1010, docs/capabilities.md), which
 * needs the caller's identity, so it is called on a client minted for the user
 * rather than the service-role admin client used for the read queries below.
 * The handler checks the same capability up front, so a caller without it is
 * refused before any of those reads.
 */
/** Attempts a deadline restore this many times before giving up. */
const DEADLINE_RESTORE_ATTEMPTS = 3;

/**
 * Restores `due_date` on a batch of review assignments, retrying transient failures.
 * Returns the last error message, or null on success.
 */
async function updateWithRetry(
  supabase: ReturnType<typeof getAdminClient>,
  ids: number[],
  dueDate: string
): Promise<string | null> {
  let lastError = "unknown error";
  for (let attempt = 1; attempt <= DEADLINE_RESTORE_ATTEMPTS; attempt++) {
    const { error } = await supabase.from("review_assignments").update({ due_date: dueDate }).in("id", ids);
    if (!error) return null;
    lastError = error.message;
    if (attempt < DEADLINE_RESTORE_ATTEMPTS) await new Promise((resolve) => setTimeout(resolve, 250 * attempt));
  }
  return lastError;
}

/**
 * The row-id-to-deadline mapping an operator needs to finish the restore by hand.
 * Truncated, since the message goes into an error string.
 */
function describeDeadlineRestore(deadlines: ReadonlyMap<number, string>): string {
  const entries = [...deadlines].map(([id, dueDate]) => `${id}=${dueDate}`);
  const shown = entries.slice(0, 25).join(", ");
  return entries.length > 25 ? `${shown}, and ${entries.length - 25} more` : shown;
}

async function handleReviewsAssign(ctx: MCPAuthContext, params: Record<string, unknown>): Promise<CLIResponse> {
  // A CSV goes to reviews.assign_csv. Ignoring it here would fall through to round-robin
  // allocation across the whole class, which is what an older deployment of this function did
  // with a `csv` it did not know; refusing it keeps a mismatched CLI from doing the same.
  if (params.csv !== undefined && params.csv !== null) {
    throw new CLICommandError(
      "reviews.assign does not take csv; send the CSV to reviews.assign_csv (pawtograder reviews assign --csv)",
      400
    );
  }
  return runReviewsAssign(ctx, params, false);
}

/**
 * reviews.assign_csv — `pawtograder reviews assign --csv`: assigns graders from a
 * `student_email,grader_email[,rubric_part]` CSV through `bulk_assign_reviews`.
 *
 * A separate command rather than a `csv` parameter on reviews.assign: the CLI is published
 * independently of this function, and a deployment that predates CSV support ignored the unknown
 * parameter and ran round-robin allocation over the whole class. Such a deployment rejects this
 * command name as unknown before anything is written.
 */
async function handleReviewsAssignCsv(ctx: MCPAuthContext, params: Record<string, unknown>): Promise<CLIResponse> {
  if (typeof params.csv !== "string" || params.csv.trim() === "") {
    throw new CLICommandError("csv is required: the text of a student_email,grader_email[,rubric_part] file", 400);
  }
  return runReviewsAssign(ctx, params, true);
}

async function runReviewsAssign(
  ctx: MCPAuthContext,
  params: Record<string, unknown>,
  /** Resolve `params.csv` (reviews.assign_csv) instead of `drafts` or round-robin allocation. */
  fromCsv: boolean
): Promise<CLIResponse> {
  const p = params as unknown as ReviewsAssignParams;
  if (!p.class) throw new CLICommandError("class is required");
  if (!p.assignment) throw new CLICommandError("assignment is required");
  if (!p.due_date) throw new CLICommandError("due_date is required");

  const supabase = getAdminClient();
  const classData = await resolveClass(supabase, p.class);
  await assertUserHasClassCapability(ctx.userId, classData.id, "manage_review_assignments");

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
  // bulk_assign_reviews refuses the whole call for an assignee the auto-assign
  // engine could not pick: anyone but an active grader or instructor whose class
  // role holds grade_submissions. The pool is drawn from exactly those.
  // Paged: omitting --grader is documented to use every eligible grader and
  // instructor, so a truncated read would quietly balance across an arbitrary
  // subset of the staff.
  const { data: gradingRoles, error: gradingRolesError } = await supabase
    .from("class_roles")
    .select("id, role_capabilities!inner(capability)")
    .eq("class_id", classData.id)
    .eq("role_capabilities.capability", "grade_submissions");
  if (gradingRolesError) {
    throw new CLICommandError(`Failed to load class roles: ${gradingRolesError.message}`, 500);
  }
  const gradingRoleIds = new Set((gradingRoles ?? []).map((r) => r.id));
  const staffRoles = await pageAll<{ private_profile_id: string; role: string; class_role_id: number }>(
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

  const staffProfileIds = new Set(
    staffRoles.filter((r) => gradingRoleIds.has(r.class_role_id)).map((r) => r.private_profile_id)
  );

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
  /** Submissions kept out of the pool, reported so the operator can see why. */
  let submissionsExcluded = { stubs: 0, dropped_students: 0, ingestion_pending: 0, archived_groups: 0 };
  /** review_assignment id -> deadline to restore after the RPC rewrites it. */
  let deadlinesToRestore = new Map<number, string>();
  /** Stale rows not repointed because their reviewer must not have the current submission. */
  let staleBlocked: BlockedStaleRow[] = [];
  /** The stale rows the retarget drafts repoint, to account for any the RPC skips. */
  let retargetRows: ExistingAssignmentRow[] = [];
  /** The planned submissions, to check grading conflicts again for a retarget the RPC skipped. */
  let plannedSubmissions: Array<{ id: number; profile_id: string | null; assignment_group_id: number | null }> = [];

  /** Per-row resolution of a `csv` request, returned so the operator sees every row's outcome. */
  let csvReport: (CsvResolution & { ignored_columns: string[] }) | null = null;

  if (fromCsv) {
    if (p.drafts !== undefined && p.drafts !== null) {
      throw new CLICommandError("csv and drafts cannot be combined; pass one or the other", 400);
    }
    if ((p.graders && p.graders.length > 0) || p.by_part === true) {
      throw new CLICommandError(
        "csv supplies explicit assignments; it cannot be combined with graders or by_part",
        400
      );
    }
    if (typeof p.csv !== "string") throw new CLICommandError("csv must be the text of a CSV file", 400);

    const parsed = parseAssignmentCsv(p.csv);
    if (parsed.errors.length > 0) {
      throw new CLICommandError(`The CSV could not be read:\n  ${parsed.errors.join("\n  ")}`, 400);
    }
    if (parsed.rows.length === 0) throw new CLICommandError("The CSV has a header but no rows", 400);

    const context = await loadCsvResolutionContext(
      supabase,
      classData.id,
      assignment.id,
      rubricId,
      gradingRoleIds,
      assignment.repo_mode,
      p.include_non_submitters === true,
      dueDateIso
    );
    const resolution = resolveCsvAssignments(parsed.rows, context);
    csvReport = { ...resolution, ignored_columns: parsed.ignored_columns };
    drafts = resolution.drafts;
    newDrafts = drafts;
  } else if (p.drafts !== undefined && p.drafts !== null) {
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
        "These assignees are not active graders/instructors whose role can grade submissions " +
          `(grade_submissions) in the class: ${badAssignees.join(", ")}`,
        400
      );
    }

    const submissionIds = [...new Set(drafts.map((d) => d.submission_id))];
    // Batched: an `.in()` of more than max_rows ids would come back truncated and
    // report perfectly good submissions as not belonging to the assignment.
    type ManifestSubmissionRow = {
      id: number;
      is_active: boolean;
      ingestion_pending: boolean | null;
      assignment_groups: { archived_at: string | null } | null;
    };
    const validSubmissions: ManifestSubmissionRow[] = [];
    for (let i = 0; i < submissionIds.length; i += 500) {
      const batch = submissionIds.slice(i, i + 500);
      const rows = await pageAll<ManifestSubmissionRow>(
        () =>
          supabase
            .from("submissions")
            .select("id, is_active, ingestion_pending, assignment_groups(archived_at)")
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

    const archivedSubmissions = validSubmissions
      .filter((sub) => sub.assignment_groups?.archived_at)
      .map((sub) => sub.id);
    if (archivedSubmissions.length > 0) {
      throw new CLICommandError(
        `These submissions belong to archived groups, so their reviews can't change: ${archivedSubmissions.join(", ")}`,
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

    // The auto-assign engine leaves out a submission whose files are still being ingested, and so
    // does the round-robin path below (selectAssignableSubmissions): its grader would find no files.
    const ingestingSubmissions = validSubmissions.filter((sub) => sub.ingestion_pending === true).map((sub) => sub.id);
    if (ingestingSubmissions.length > 0) {
      throw new CLICommandError(
        `These submissions are not ready for grading, because their files are still being ingested or ` +
          `ingestion failed: ${ingestingSubmissions.join(", ")}. Wait for ingestion to finish, then try again.`,
        409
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
    // too. bulk_assign_reviews skips a draft with a grading conflict, but only by
    // the conflict's own profiles, and it does not check self-review at all, so
    // this check must stay: without it `--file` would quietly do what the
    // round-robin path refuses to, hand someone their own submission, and a
    // conflicted draft would be dropped from the run instead of rejected.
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
          "These graders are not active graders/instructors whose role can grade submissions " +
            `(grade_submissions) in the class: ${unknown.join(", ")}`,
          400
        );
      }
      pool = requested;
    }
    if (pool.length === 0) {
      throw new CLICommandError(
        "No active graders or instructors whose role can grade submissions (grade_submissions) in this class " +
          "to assign work to",
        400
      );
    }

    const activeSubmissions = await pageAll<{
      id: number;
      profile_id: string | null;
      assignment_group_id: number | null;
      submitted_via: string | null;
      ingestion_pending: boolean | null;
      assignment_groups: { archived_at: string | null } | null;
    }>(
      () =>
        supabase
          .from("submissions")
          .select(
            "id, profile_id, assignment_group_id, submitted_via, ingestion_pending, assignment_groups(archived_at)"
          )
          .eq("assignment_id", assignment.id)
          .eq("is_active", true)
          .order("id", { ascending: true }),
      "Failed to load submissions"
    );

    // An archived group's submission can still be active, but its reviews are frozen.
    const allActive = activeSubmissions.filter((s) => !s.assignment_groups?.archived_at);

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
    plannedSubmissions = submissions;
    submissionsExcluded = {
      ...assignable.excluded,
      archived_groups: activeSubmissions.length - allActive.length
    };

    if (submissions.length === 0) {
      if (submissionsExcluded.ingestion_pending > 0) {
        throw new CLICommandError(
          `Assignment ${assignment.id} has no active submissions ready to assign: the files of ` +
            `${submissionsExcluded.ingestion_pending} are still being ingested, or ingestion failed. ` +
            "Try again once ingestion finishes.",
          409
        );
      }
      throw new CLICommandError(`Assignment ${assignment.id} has no active submissions to assign`, 400);
    }

    let rubricPartIds: number[] | null = null;
    if (p.by_part === true) {
      const parts = await pageAll<{ id: number }>(
        () =>
          supabase
            .from("rubric_parts")
            .select("id")
            .eq("rubric_id", rubricId)
            .order("ordinal", { ascending: true })
            .order("id", { ascending: true }),
        "Failed to load rubric parts"
      );
      if (parts.length === 0) {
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
    // The RPC sets due_date = p_due_date on every assignment it *reuses*, and a
    // repair draft reuses the stale row by design. Left alone, a rerun with a new
    // deadline would silently reschedule exactly the stale assignments while
    // leaving every other existing one untouched. Their original deadlines are
    // captured here and restored after the write.
    const staleDueDates = new Map<number, string>();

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

    // A stale row is not repointed when its reviewer must not have the current submission:
    // bulk_assign_reviews would skip a conflicted retarget, and refuse the whole call for a
    // reviewer who can no longer be given reviews. Such a row stops counting as coverage, so
    // the allocator gives the current submission to someone else, and it is reported for
    // clearing.
    const plan = planStaleRetargets(flat, (row) => {
      if (excludedBySubmission.get(row.activeSubmissionId)?.has(row.assignee)) return "grading_conflict";
      if (!staffProfileIds.has(row.assignee)) return "assignee_ineligible";
      return null;
    });
    existing.push(...plan.existing);
    retargetDrafts.push(...plan.retargetDrafts);
    for (const [rowId, dueDate] of plan.staleDueDates) staleDueDates.set(rowId, dueDate);
    // Counted in rows, which is what the operator has to go and clear.
    staleCollisionCount = plan.contestedRowIds.length;
    staleBlocked = plan.blockedRows;
    retargetRows = flat.filter((row) => plan.staleDueDates.has(row.rowId));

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
    // In rows, not drafts (one per rubric part), like stale_skipped, which is printed next to it.
    retargetCount = plan.staleDueDates.size;
    deadlinesToRestore = staleDueDates;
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
     * has an assignment: retargeting would collide or duplicate. Staff delete them
     * on the Manage Review Assignments page instead.
     */
    stale_collisions: staleCollisionCount,
    /**
     * Stale assignments not repointed, one entry per row, because their reviewer
     * must not have the current submission: `grading_conflict` (a grading
     * conflict with, or being, one of its submitters) or `assignee_ineligible`
     * (their role is disabled or can't grade submissions). The current submission
     * is drafted to someone else; staff delete these rows on the Manage Review
     * Assignments page. After the write it also lists repairs bulk_assign_reviews
     * skipped: `grading_conflict` for a conflict recorded meanwhile, `auto_assigned`
     * when grading automation gave the stale submission to another grader, and
     * `current_submission_assigned` when the current submission already had an
     * overlapping review, as when automation assigned it after the plan was built.
     */
    stale_skipped: staleBlocked,
    unassignable: allocation?.unassignable ?? [],
    /** Present for a `csv` request: every row's outcome, and the counts. */
    csv: csvReport
  };

  if (p.dry_run === true) {
    return { success: true, data: { ...response, dry_run: true } };
  }

  if (drafts.length === 0) {
    // An empty plan has two very different causes, and reporting both as success made
    // automation treat a grading round that assigned nobody as a completed one.
    if (csvReport) {
      return {
        success: true,
        data: {
          ...response,
          dry_run: false,
          result: null,
          message:
            csvReport.summary.error > 0 || csvReport.summary.stale_assignment > 0
              ? "Nothing to assign: no CSV row resolved to new work. See the row errors."
              : "Nothing to assign: every CSV row is already assigned to its grader."
        }
      };
    }
    const blocked = allocation?.unassignable ?? [];
    if (blocked.length > 0) {
      throw new CLICommandError(
        `No review assignments could be created: ${blocked.length} slot(s) had no eligible reviewer. ` +
          "Grading conflicts or self-review exclusions ruled out every member of the pool. " +
          "Widen --grader, or resolve the conflicts, and run again.",
        409
      );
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

  // Only a CSV import asks bulk_assign_reviews to enforce exclusive slot coverage, so two
  // concurrent imports cannot both fill the same empty slot (#1205). Round-robin allocation and
  // `--file` manifests keep the RPC's default behaviour (see bulkAssignSlotCoverageArgs).
  const { data: rpcResult, error: rpcError } = await writeClient.rpc("bulk_assign_reviews", {
    p_class_id: classData.id,
    p_assignment_id: assignment.id,
    p_rubric_id: rubricId,
    p_draft_assignments: drafts as unknown as Json,
    p_due_date: dueDateIso,
    ...bulkAssignSlotCoverageArgs(fromCsv)
  });

  if (rpcError) {
    throw new CLICommandError(`bulk_assign_reviews failed: ${rpcError.message}`, 500);
  }

  // The RPC traps its own exceptions and reports them in the payload, so a
  // missing PostgREST error does not mean the work succeeded.
  type RpcSkipSlot = {
    submission_id: number;
    rubric_part_id: number | null;
    assignee_profile_id: string;
  };
  const result = (rpcResult ?? {}) as {
    success?: boolean;
    error?: string;
    error_code?: string;
    skipped_conflicts?: number;
    skipped_conflict_submission_ids?: number[];
    skipped_conflict_slots?: RpcSkipSlot[];
    skipped_auto_assigned?: number;
    skipped_auto_assigned_submission_ids?: number[];
    skipped_auto_assigned_slots?: RpcSkipSlot[];
    skipped_already_covered?: number;
    skipped_already_covered_submission_ids?: number[];
    skipped_already_covered_slots?: RpcSkipSlot[];
    skipped_retargets?: number;
    skipped_retarget_review_assignment_ids?: number[];
    skipped_retarget_removed_submission_ids?: number[];
    skipped_retarget_removed_slots?: RpcSkipSlot[];
    skipped_unready?: number;
    skipped_unready_submission_ids?: number[];
    skipped_unready_slots?: RpcSkipSlot[];
  };
  if (result.success !== true) {
    throw new CLICommandError(
      `bulk_assign_reviews reported failure: ${result.error ?? "unknown error"}${
        result.error_code ? ` (${result.error_code})` : ""
      }`,
      statusForRpcErrorCode(result.error_code)
    );
  }

  // The RPC skips a draft whose reviewer has a grading conflict with the submission, or whose
  // submission grading automation has given to another grader. The plan left conflicts out, so
  // either only happens when it changed after the plan was built. The RPC names only the
  // submission, which two rows can share, so read back where each row on a named stale
  // submission points now (reconcileRetargetOutcome). A skipped row is reported for clearing and
  // its deadline left alone (the RPC did not touch it); a repaired one keeps its deadline restore.
  // The RPC also declines to move a row onto a current submission that already has an
  // overlapping review, as when automation assigned it after the plan; it names those rows. It
  // skips every draft whose review would land on a submission that is not ready to grade, before
  // its other checks, so a row on such a stale submission needs no read back.
  const rpcSkipped = {
    conflictSubmissionIds: new Set(result.skipped_conflict_submission_ids ?? []),
    autoAssignedSubmissionIds: new Set(result.skipped_auto_assigned_submission_ids ?? []),
    alreadyCoveredSubmissionIds: new Set(result.skipped_already_covered_submission_ids ?? []),
    retargetSkippedRowIds: new Set(result.skipped_retarget_review_assignment_ids ?? []),
    unreadySubmissionIds: new Set(result.skipped_unready_submission_ids ?? [])
  };
  const rowsToCheck = [
    ...new Set(
      retargetRows
        .filter(
          (row) =>
            !rpcSkipped.retargetSkippedRowIds.has(row.rowId) &&
            !rpcSkipped.unreadySubmissionIds.has(row.rawSubmissionId) &&
            (rpcSkipped.conflictSubmissionIds.has(row.rawSubmissionId) ||
              rpcSkipped.autoAssignedSubmissionIds.has(row.rawSubmissionId) ||
              rpcSkipped.alreadyCoveredSubmissionIds.has(row.rawSubmissionId))
        )
        .map((row) => row.rowId)
    )
  ];
  let currentSubmissionByRowId: Map<number, number> | null = new Map();
  if (rowsToCheck.length > 0) {
    const { data: currentRows, error: currentRowsError } = await supabase
      .from("review_assignments")
      .select("id, submission_id")
      .in("id", rowsToCheck);
    currentSubmissionByRowId = currentRowsError
      ? null
      : new Map((currentRows ?? []).map((row) => [row.id, row.submission_id]));
  }
  // A row whose stale submission is in both skip lists was skipped for whichever applies to its
  // reviewer, so that reviewer's grading conflicts are read again. This takes two rows on one stale
  // submission, under by-part grading, skipped for different reasons, so it is rare. If the read
  // fails, such a row is reported as a conflict, the check the RPC makes first.
  const ambiguousActiveIds = new Set(
    retargetRows
      .filter(
        (row) =>
          !rpcSkipped.retargetSkippedRowIds.has(row.rowId) &&
          rpcSkipped.conflictSubmissionIds.has(row.rawSubmissionId) &&
          (rpcSkipped.autoAssignedSubmissionIds.has(row.rawSubmissionId) ||
            rpcSkipped.alreadyCoveredSubmissionIds.has(row.rawSubmissionId))
      )
      .map((row) => row.activeSubmissionId)
  );
  let conflictsNow: Map<number, Set<string>> | null = null;
  if (ambiguousActiveIds.size > 0) {
    try {
      conflictsNow = await buildConflictExclusions(
        supabase,
        classData.id,
        plannedSubmissions.filter((submission) => ambiguousActiveIds.has(submission.id))
      );
    } catch {
      conflictsNow = null;
    }
  }
  const retargetOutcome = reconcileRetargetOutcome(retargetRows, rpcSkipped, currentSubmissionByRowId, (row) =>
    conflictsNow ? (conflictsNow.get(row.activeSubmissionId)?.has(row.assignee) ?? false) : undefined
  );
  for (const row of retargetOutcome.skippedRows) {
    // Only rows that reached Phase 2 (retargetSkippedRowIds) had their deadline rewritten before
    // Phase 2 declined to move them. Rows skipped earlier in the loop were untouched.
    if (!rpcSkipped.retargetSkippedRowIds.has(row.review_assignment_id)) {
      deadlinesToRestore.delete(row.review_assignment_id);
    }
    staleBlocked.push(row);
  }
  const retargetedStale = retargetOutcome.retargetedCount;

  // Undo the deadline rewrite the RPC applied to repaired rows. Grouped by value
  // so a large repair is a handful of updates rather than one per row.
  let deadlinesRestored = 0;
  if (deadlinesToRestore.size > 0) {
    const idsByDueDate = new Map<string, number[]>();
    for (const [id, dueDate] of deadlinesToRestore) {
      const ids = idsByDueDate.get(dueDate) ?? [];
      ids.push(id);
      idsByDueDate.set(dueDate, ids);
    }
    for (const [dueDate, ids] of idsByDueDate) {
      for (let i = 0; i < ids.length; i += 500) {
        const batch = ids.slice(i, i + 500);
        // Retried, because this write cannot be replayed by re-running the command:
        // the RPC has already committed the retarget, so those rows no longer look
        // stale and a second run will not revisit them. A transient error here is the
        // one case where giving up loses data the operator cannot recover.
        const restoreError = await updateWithRetry(supabase, batch, dueDate);
        if (restoreError) {
          throw new CLICommandError(
            "Assignments were written, but restoring the original deadline on repaired rows failed after " +
              `${DEADLINE_RESTORE_ATTEMPTS} attempts: ${restoreError}. Re-running will not retry them, ` +
              "because the retarget is already committed and those rows are no longer stale. Restore by hand: " +
              describeDeadlineRestore(deadlinesToRestore),
            500
          );
        }
      }
    }
    deadlinesRestored = deadlinesToRestore.size;
  }

  // Reflect write-time RPC skips back into `csv.rows` and `csv.summary` at the individual draft
  // level so skipped drafts are reported as errors with their reason rather than still appearing
  // as `ready`, without misreporting a sibling grader's succeeded part on the same submission.
  if (csvReport) {
    const updatedCsv = applyCsvWriteSkips(csvReport, {
      unreadySlots: result.skipped_unready_slots,
      unreadySubmissionIds: result.skipped_unready_submission_ids ?? [],
      conflictSlots: result.skipped_conflict_slots,
      conflictSubmissionIds: result.skipped_conflict_submission_ids ?? [],
      autoAssignedSlots: result.skipped_auto_assigned_slots,
      autoAssignedSubmissionIds: result.skipped_auto_assigned_submission_ids ?? [],
      alreadyCoveredSlots: result.skipped_already_covered_slots,
      alreadyCoveredSubmissionIds: result.skipped_already_covered_submission_ids ?? [],
      retargetRemovedSlots: result.skipped_retarget_removed_slots,
      retargetRemovedSubmissionIds: result.skipped_retarget_removed_submission_ids ?? []
    });
    csvReport = { ...updatedCsv, ignored_columns: csvReport.ignored_columns };
  }

  return {
    success: true,
    data: {
      ...response,
      csv: csvReport,
      dry_run: false,
      retargeted_stale: retargetedStale,
      stale_skipped: staleBlocked,
      /**
       * Stale rows on a submission bulk_assign_reviews reported as skipped whose state could not
       * be read back. Run again: a row still stale is planned again.
       */
      retarget_unverified: retargetOutcome.unverifiedRowIds,
      /** Drafts bulk_assign_reviews skipped for a grading conflict recorded after the plan was built. */
      skipped_conflicts: result.skipped_conflicts ?? 0,
      /**
       * Drafts bulk_assign_reviews skipped because grading automation gave the submission to
       * another grader after the plan was built (the plan drafts only unassigned submissions).
       * Repairs among them are also listed in stale_skipped with reason `auto_assigned`.
       */
      skipped_auto_assigned: result.skipped_auto_assigned ?? 0,
      skipped_auto_assigned_submission_ids: result.skipped_auto_assigned_submission_ids ?? [],
      /**
       * Drafts bulk_assign_reviews skipped under the exclusive per-rubric slot lock because
       * another writer already covered the (submission, rubric part) slot concurrently.
       */
      skipped_already_covered: result.skipped_already_covered ?? 0,
      skipped_already_covered_submission_ids: result.skipped_already_covered_submission_ids ?? [],
      skipped_already_covered_slots: result.skipped_already_covered_slots ?? [],
      /**
       * Reviews bulk_assign_reviews did not move onto the student's current submission because it
       * already had an overlapping review. Repairs among them are listed in stale_skipped with
       * reason `current_submission_assigned`. Any others were new drafts for a submission superseded
       * while the command ran; the RPC did not keep them.
       */
      skipped_retargets: result.skipped_retargets ?? 0,
      /**
       * Drafts bulk_assign_reviews skipped because the submission their review would land on is not
       * ready to grade (files still syncing, missing or rejected, an unfinalized exam scan, or a
       * newer submission syncing). Repairs among them are listed in stale_skipped with reason
       * `submission_not_ready`. Run again once the submissions are ready.
       */
      skipped_unready: result.skipped_unready ?? 0,
      skipped_unready_submission_ids: result.skipped_unready_submission_ids ?? [],
      result: rpcResult,
      deadlines_preserved: deadlinesRestored
    }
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
    // Raised deliberately: an assignee is not an active grader or instructor of the
    // class whose role holds grade_submissions, or the caller lacks
    // manage_review_assignments.
    case "42501": // insufficient_privilege
      return 403;
    // Raised deliberately: a submission, rubric part, or assignment does not
    // belong where the caller claimed.
    case "23503": // foreign_key_violation
    case "P0001": // raise_exception — the RPC's bare RAISE EXCEPTION validations
      return 400;
    // Concurrent lock wait exceeded lock_timeout while serializing exclusive slot imports.
    case "55P03": // lock_not_available
      return 409;
    // Anything else is ours: statement timeout (57014), deadlock, a bug.
    default:
      return 500;
  }
}

/**
 * Everything `resolveCsvAssignments` reads, loaded with the service-role client after the caller's
 * `manage_review_assignments` capability has been checked. The Bulk Assign Grading page loads the
 * same shape with the staff member's own client (`lib/csvReviewAssignmentContext.ts`).
 */
async function loadCsvResolutionContext(
  supabase: ReturnType<typeof getAdminClient>,
  classId: number,
  assignmentId: number,
  rubricId: number,
  gradingRoleIds: Set<number>,
  assignmentRepoMode: string | null | undefined,
  includeManualPlaceholders: boolean,
  dueDate: string
): Promise<CsvResolutionContext> {
  const roles = await pageAll<{
    private_profile_id: string;
    user_id: string;
    role: string;
    disabled: boolean;
    class_role_id: number | null;
  }>(
    () =>
      supabase
        .from("user_roles")
        .select("private_profile_id, user_id, role, disabled, class_role_id")
        .eq("class_id", classId)
        .order("id", { ascending: true }),
    "Failed to load class roster"
  );

  const userIds = [...new Set(roles.map((r) => r.user_id).filter((id): id is string => !!id))];
  const users = new Map<string, { email: string | null; name: string | null }>();
  for (let i = 0; i < userIds.length; i += UUID_IN_BATCH_SIZE) {
    const batch = userIds.slice(i, i + UUID_IN_BATCH_SIZE);
    const rows = await pageAll<{ user_id: string; email: string | null; name: string | null }>(
      () => supabase.from("users").select("user_id, email, name").in("user_id", batch).order("user_id"),
      "Failed to load user emails"
    );
    for (const row of rows) users.set(row.user_id, { email: row.email, name: row.name });
  }
  const roster: CsvRosterEntry[] = roles.map((r) => ({
    ...r,
    email: users.get(r.user_id)?.email ?? null,
    name: users.get(r.user_id)?.name ?? null
  }));

  const activeSubmissions = await pageAll<{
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
  );

  // The readiness rules the page applies and bulk_assign_reviews enforces, not just
  // ingestion_pending: an upload with no files or an unfinalized exam scan is skipped by the RPC
  // too, and a preview that called it ready would disagree with the write.
  let unready: Set<number>;
  try {
    unready = await findUnreadyActiveSubmissionIds(
      supabase as unknown as ReadinessClient,
      activeSubmissions,
      assignmentId
    );
  } catch (err) {
    if (err instanceof SubmissionReadinessCheckError) {
      throw new CLICommandError(
        `Could not check whether the submissions are ready to grade (${err.message}); try again`,
        503
      );
    }
    throw err;
  }

  const groupMembers = await pageAll<{ assignment_group_id: number; profile_id: string }>(
    () =>
      supabase
        .from("assignment_groups_members")
        .select("assignment_group_id, profile_id")
        .eq("assignment_id", assignmentId)
        .order("id", { ascending: true }),
    "Failed to load group members"
  );

  const gradingConflicts = await pageAll<{ grader_profile_id: string; student_profile_id: string }>(
    () =>
      supabase
        .from("grading_conflicts")
        .select("grader_profile_id, student_profile_id")
        .eq("class_id", classId)
        .order("id", { ascending: true }),
    "Failed to load grading conflicts"
  );

  const parts = await pageAll<{ id: number; name: string }>(
    () =>
      supabase
        .from("rubric_parts")
        .select("id, name")
        .eq("rubric_id", rubricId)
        .order("ordinal", { ascending: true })
        .order("id", { ascending: true }),
    "Failed to load rubric parts"
  );

  return {
    roster,
    gradingRoleIds,
    activeSubmissions: activeSubmissions.map((s) => ({
      id: s.id,
      profile_id: s.profile_id,
      assignment_group_id: s.assignment_group_id,
      not_ready: s.ingestion_pending === true || unready.has(s.id),
      is_manual_placeholder: s.submitted_via === "manual" && assignmentRepoMode !== "no_submission"
    })),
    groupMembers,
    gradingConflicts,
    rubricParts: parts,
    existing: await loadStaleAwareCoverage(supabase, assignmentId, rubricId),
    dueDate,
    includeManualPlaceholders
  };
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
    if (s.profile_id) owners.add(s.profile_id);
    if (s.assignment_group_id != null) {
      for (const member of groupMembers.get(s.assignment_group_id) ?? []) owners.add(member);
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
        for (const grader of conflictsByStudent.get(profile) ?? []) set.add(grader);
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

registerCommand({
  name: "reviews.assign_csv",
  requiredScope: "cli:write",
  handler: handleReviewsAssignCsv
});
