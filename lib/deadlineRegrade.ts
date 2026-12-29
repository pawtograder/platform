import { Database } from "@/utils/supabase/SupabaseTypes";
import { SupabaseClient } from "@supabase/supabase-js";
import { triggerWorkflow } from "./edgeFunctions";

export type RegradeBatchStatus = "open" | "applied" | "dismissed" | "superseded";
export type RegradeStagedStatus = "none" | "grading" | "graded" | "error";
export type RegradeDecision = "pending" | "applied" | "skipped";

// The status columns are `text` with CHECK constraints in the migration, so the
// generated types widen them to `string`; narrow them back to the allowed values.
export type DeadlineRegradeBatch = Omit<Database["public"]["Tables"]["deadline_regrade_batches"]["Row"], "status"> & {
  status: RegradeBatchStatus;
};

export type DeadlineRegradeCandidate = Omit<
  Database["public"]["Tables"]["deadline_regrade_candidates"]["Row"],
  "staged_status" | "decision"
> & {
  staged_status: RegradeStagedStatus;
  decision: RegradeDecision;
};

type AnyClient = SupabaseClient<Database>;

/**
 * Enumerate the students/groups whose latest push fell in the window between the
 * old and new (effective) deadlines. Creates a batch and its candidate rows and
 * returns the new batch id.
 */
export async function enumerateDeadlineRegradeCandidates(
  supabase: AnyClient,
  params: {
    assignment_id: number;
    old_due_date: string;
    /** minutes_due_after_lab before the save; null when it was not lab-scheduled. */
    old_minutes_due_after_lab: number | null;
  }
): Promise<number> {
  const { data, error } = await supabase.rpc("enumerate_deadline_regrade_candidates", {
    p_assignment_id: params.assignment_id,
    p_old_due_date: params.old_due_date,
    // The generated Args type marks every parameter non-null; SQL NULL means "not lab-scheduled".
    p_old_minutes_due_after_lab: params.old_minutes_due_after_lab as number
  });
  if (error) {
    throw new Error(error.message);
  }
  return data;
}

/**
 * After an instructor grants due date exceptions, look for commits the
 * student or group pushed between their old and new deadlines. Returns the
 * batch id, or null when there is nothing to look for (no autograder, or no
 * exception that moves a deadline later). The batch is already dismissed when
 * nothing was found; check the candidates before prompting.
 */
export async function enumerateExceptionRegradeCandidates(
  supabase: AnyClient,
  exceptionIds: number[]
): Promise<number | null> {
  const { data, error } = await supabase.rpc("enumerate_exception_regrade_candidates", {
    p_exception_ids: exceptionIds
  });
  if (error) {
    throw new Error(error.message);
  }
  return data ?? null;
}

/**
 * Trigger staged grading for a candidate commit: dispatch the grading workflow
 * with stage_only=true. The edge function reserves a preview slot on the
 * candidate (marking it grading) before dispatching, so the resulting
 * submission is graded but not active. The reservation is refused when the
 * candidate's review was replaced or closed (see isReviewReplacedError).
 */
export async function stageCandidate(
  supabase: AnyClient,
  candidate: Pick<DeadlineRegradeCandidate, "repository" | "sha" | "class_id" | "batch_id">
): Promise<void> {
  await triggerWorkflow(
    {
      repository: candidate.repository,
      sha: candidate.sha,
      class_id: candidate.class_id,
      stage_only: true,
      regrade_batch_id: candidate.batch_id
    },
    supabase
  );
}

/**
 * What Promote would replace for one candidate, read live (deadline_regrade_comparisons): the
 * student's active submission with its grading review's total (hand grading included), release and
 * push time, and the preview's score on the same scale. apply_deadline_regrade checks the same
 * values, so the page and the database agree on what is lost.
 */
export type RegradeComparison = Database["public"]["Functions"]["deadline_regrade_comparisons"]["Returns"][number];

const COMPARISON_PAGE_SIZE = 1000;

/** Fetch the comparison for every candidate in a batch, keyed by candidate id. */
export async function fetchRegradeComparisons(
  supabase: AnyClient,
  batchId: number
): Promise<Map<number, RegradeComparison>> {
  const byCandidate = new Map<number, RegradeComparison>();
  for (let from = 0; ; from += COMPARISON_PAGE_SIZE) {
    const { data, error } = await supabase
      .rpc("deadline_regrade_comparisons", { p_batch_id: batchId })
      .order("candidate_id", { ascending: true })
      .range(from, from + COMPARISON_PAGE_SIZE - 1);
    if (error) {
      throw new Error(error.message);
    }
    const page = (data ?? []) as RegradeComparison[];
    page.forEach((row) => byCandidate.set(row.candidate_id, row));
    if (page.length < COMPARISON_PAGE_SIZE) {
      break;
    }
  }
  return byCandidate;
}

export type ApplyDeadlineRegradeResult =
  | {
      status: "applied";
      old_submission_id: number | null;
      new_submission_id: number;
      old_score: number | null;
      new_score: number | null;
      notified: number;
    }
  | { status: "already_applied" }
  | {
      status: "active_changed";
      old_submission_id: number | null;
      old_score: number | null;
      new_submission_id?: number;
      new_score?: number | null;
    }
  | {
      status: "newer_submission";
      old_submission_id: number;
      old_score: number | null;
      current_pushed_at: string;
      candidate_pushed_at: string;
    }
  | {
      status: "needs_acknowledgement";
      old_submission_id: number;
      old_score: number | null;
      old_released: boolean;
      old_completed: boolean;
      old_hand_points: number | null;
      old_comment_count: number;
      old_student_tweak_count: number;
      new_submission_id: number;
      new_score: number | null;
    };

/**
 * Promote a candidate's staged submission to active and notify the student(s).
 * Compare-and-swap on the comparison the page showed: if either submission or
 * score changed since, or the active submission's review or grading comments
 * changed (`current_state`), nothing is promoted and the result is `active_changed`.
 * The database also refuses (`newer_submission`) when the active submission's
 * commit was pushed after the candidate's, and asks for `acknowledgeHandGrading`
 * (`needs_acknowledgement`) when the active submission's review is completed,
 * released or has hand grading, which Promote does not carry over.
 */
export async function applyDeadlineRegrade(
  supabase: AnyClient,
  candidateId: number,
  comparison: Pick<
    RegradeComparison,
    "current_submission_id" | "current_score" | "current_state" | "staged_submission_id" | "staged_score"
  >,
  options: { acknowledgeHandGrading?: boolean } = {}
): Promise<ApplyDeadlineRegradeResult> {
  const { data, error } = await supabase.rpc("apply_deadline_regrade", {
    p_candidate_id: candidateId,
    // The generated Args type marks every parameter non-null; SQL NULL is a valid expectation here.
    p_expected_current_submission_id: comparison.current_submission_id as number,
    p_expected_current_score: comparison.current_score as number,
    p_expected_staged_submission_id: comparison.staged_submission_id as number,
    p_expected_staged_score: comparison.staged_score as number,
    p_acknowledge_hand_grading: options.acknowledgeHandGrading ?? false,
    p_expected_current_state: comparison.current_state as string
  });
  if (error) {
    throw new Error(error.message);
  }
  return data as unknown as ApplyDeadlineRegradeResult;
}

export type CancelRegradePreviewResult = {
  /**
   * cancelled: the preview no longer holds the row, and a run of it that starts later is ignored.
   * started: a run has claimed it; it finishes, or times out after 30 minutes.
   * changed: the row is no longer waiting on that reservation (finished, failed, retried or decided).
   */
  status: "cancelled" | "started" | "changed";
};

/**
 * Cancel a candidate's preview whose run has not started (cancel_deadline_regrade_preview), for
 * example after a dispatch that failed without saying whether GitHub created the run. Bound to
 * the reservation the page showed.
 */
export async function cancelRegradePreview(
  supabase: AnyClient,
  candidate: Pick<DeadlineRegradeCandidate, "id" | "reservation_generation">
): Promise<CancelRegradePreviewResult> {
  const { data, error } = await supabase.rpc("cancel_deadline_regrade_preview", {
    p_candidate_id: candidate.id,
    p_generation: candidate.reservation_generation
  });
  if (error) {
    throw new Error(error.message);
  }
  return data as unknown as CancelRegradePreviewResult;
}

/** How long a started preview run may take before it counts as stuck (the database's limit). */
export const PREVIEW_RUN_LIMIT_MS = 30 * 60 * 1000;
/** How long a dispatched preview may wait for a runner before it counts as lost. */
export const PREVIEW_QUEUE_LIMIT_MS = 24 * 60 * 60 * 1000;

export type PreviewProgress = "idle" | "queued" | "running";

/**
 * Where a candidate's preview run is, by the rule regrade_reserve_preview_run applies: a dispatched
 * run waits in the runner queue (up to 24 hours) until autograder-create-submission claims it, and
 * then has 30 minutes to report. Anything else is idle: never started, finished, failed, or stale.
 */
export function previewProgress(
  c: Pick<DeadlineRegradeCandidate, "decision" | "preview_in_flight" | "staged_triggered_at" | "staged_started_at">,
  now: number = Date.now()
): PreviewProgress {
  if (c.decision !== "pending" || !c.preview_in_flight) return "idle";
  if (c.staged_started_at) {
    return now - new Date(c.staged_started_at).getTime() < PREVIEW_RUN_LIMIT_MS ? "running" : "idle";
  }
  if (!c.staged_triggered_at) return "queued";
  return now - new Date(c.staged_triggered_at).getTime() < PREVIEW_QUEUE_LIMIT_MS ? "queued" : "idle";
}

/**
 * Why a preview the database still marks in flight no longer counts (previewProgress is idle): its
 * run started more than 30 minutes ago and never reported ("timed_out"), or it waited a day for a
 * runner and never started ("never_started"). Null for any other candidate.
 */
export function lostPreview(
  c: Pick<DeadlineRegradeCandidate, "decision" | "preview_in_flight" | "staged_triggered_at" | "staged_started_at">,
  now: number = Date.now()
): "timed_out" | "never_started" | null {
  if (c.decision !== "pending" || !c.preview_in_flight || previewProgress(c, now) !== "idle") return null;
  return c.staged_started_at ? "timed_out" : "never_started";
}

/**
 * The grade Promote replaces and what it becomes, in one line, for example
 * "95, released, includes 10 hand-graded points, 2 grading comments, becomes 90, unreleased".
 */
export function describeReplacedGrade(
  c: Pick<
    RegradeComparison,
    | "current_score"
    | "current_released"
    | "current_completed"
    | "current_hand_points"
    | "current_comment_count"
    | "current_student_tweak_count"
    | "staged_score"
  >
): string {
  const parts: string[] = [
    c.current_score === null || c.current_score === undefined ? "no score" : `${c.current_score}`
  ];
  parts.push(
    c.current_released ? "released" : c.current_completed ? "grading completed, not released" : "not released"
  );
  const hand = Number(c.current_hand_points ?? 0);
  const adjustments = Number(c.current_student_tweak_count ?? 0);
  const adjustmentText = `${adjustments} individual ${adjustments === 1 ? "adjustment" : "adjustments"} for group members`;
  // The hand-graded points are the review total less the autograder's tests and annotations, so
  // they already include the individual adjustments: name those as part of the points, not as more.
  if (hand !== 0) {
    parts.push(
      `includes ${hand} hand-graded ${Math.abs(hand) === 1 ? "point" : "points"}` +
        (adjustments > 0 ? ` (counting ${adjustmentText})` : "")
    );
  }
  const comments = Number(c.current_comment_count ?? 0);
  if (comments > 0) parts.push(`${comments} grading ${comments === 1 ? "comment" : "comments"}`);
  if (adjustments > 0 && hand === 0) parts.push(adjustmentText);
  const next = c.staged_score === null || c.staged_score === undefined ? "no score" : `${c.staged_score}`;
  return `${parts.join(", ")}, becomes ${next}, unreleased`;
}

// Errors that will come back for every repository in the batch: the GitHub App
// is not installed or lacks access, GitHub is rate limiting, or the request
// never reached the server.
const REPEATING_ERROR_PATTERNS = [
  /rate limit/i,
  /not installed/i,
  /no octokit/i,
  /installation/i,
  /bad credentials/i,
  /circuit/i,
  /failed to fetch/i,
  /network ?error/i,
  /failed to send a request/i
];

export function isRepeatingStageError(message: string): boolean {
  return REPEATING_ERROR_PATTERNS.some((p) => p.test(message));
}

/** regrade_reserve_preview_run refused because the page's review was replaced or closed. */
export function isReviewReplacedError(message: string): boolean {
  return /regrade review was replaced or closed/i.test(message);
}

export const REVIEW_REPLACED_MESSAGE =
  "This review was replaced by a newer one or closed, so no more previews were started. Open the current review to continue.";

export type StageAllSummary<T> = {
  started: T[];
  failed: Array<{ item: T; message: string }>;
  /** Set when the run stopped early because the error would repeat for every remaining row. */
  stoppedBecause: string | null;
  /** The review was replaced or closed during the run; stoppedBecause says so. */
  reviewReplaced: boolean;
  notAttempted: T[];
};

/**
 * Start a preview for each item in order, one at a time. Stops at once when the review was replaced
 * or closed (isReviewReplacedError), at the first error that will repeat for every row (see
 * isRepeatingStageError), or after three consecutive failures with the same message, and reports
 * what happened in one summary instead of a message per row.
 */
export async function stageAll<T>(
  items: T[],
  stage: (item: T) => Promise<void>,
  describeError: (e: unknown) => string
): Promise<StageAllSummary<T>> {
  const summary: StageAllSummary<T> = {
    started: [],
    failed: [],
    stoppedBecause: null,
    reviewReplaced: false,
    notAttempted: []
  };
  let lastMessage: string | null = null;
  let sameInARow = 0;
  for (let i = 0; i < items.length; i++) {
    const item = items[i];
    try {
      await stage(item);
      summary.started.push(item);
      lastMessage = null;
      sameInARow = 0;
    } catch (e) {
      const message = describeError(e);
      // Classify on the raw error too: the message shown to the instructor may be reworded.
      const raw = e instanceof Error ? `${e.message} ${String((e as { details?: unknown }).details ?? "")}` : String(e);
      if (isReviewReplacedError(raw) || isReviewReplacedError(message)) {
        // Not this row's failure: nothing more may start from this page, this row included.
        summary.reviewReplaced = true;
        summary.stoppedBecause = REVIEW_REPLACED_MESSAGE;
        summary.notAttempted = items.slice(i);
        break;
      }
      summary.failed.push({ item, message });
      sameInARow = message === lastMessage ? sameInARow + 1 : 1;
      lastMessage = message;
      if (isRepeatingStageError(raw) || isRepeatingStageError(message) || sameInARow >= 3) {
        summary.stoppedBecause = message;
        summary.notAttempted = items.slice(i + 1);
        break;
      }
    }
  }
  return summary;
}

/** Mark a candidate as skipped (instructor chose not to promote it). */
export async function skipDeadlineRegrade(supabase: AnyClient, candidateId: number): Promise<void> {
  const { error } = await supabase.rpc("skip_deadline_regrade", {
    p_candidate_id: candidateId
  });
  if (error) {
    throw new Error(error.message);
  }
}

/** Close a batch (dismissed by default, or "applied" when the instructor finishes). */
export async function dismissDeadlineRegradeBatch(
  supabase: AnyClient,
  batchId: number,
  status: "dismissed" | "applied" = "dismissed"
): Promise<void> {
  const { error } = await supabase.rpc("dismiss_deadline_regrade_batch", {
    p_batch_id: batchId,
    p_status: status
  });
  if (error) {
    throw new Error(error.message);
  }
}

const CANDIDATE_PAGE_SIZE = 1000;

/**
 * Fetch all candidate rows for a batch, ordered stably by id.
 * Paginated because PostgREST caps single responses at 1,000 rows (`supabase/config.toml`).
 * Pages by id rather than offset, so a row deleted between requests (repository
 * cleanup) cannot shift a later candidate out of the result.
 */
export async function fetchRegradeCandidates(
  supabase: AnyClient,
  batchId: number
): Promise<DeadlineRegradeCandidate[]> {
  const all: DeadlineRegradeCandidate[] = [];
  let afterId = 0;
  for (;;) {
    const { data, error } = await supabase
      .from("deadline_regrade_candidates")
      .select("*")
      .eq("batch_id", batchId)
      .gt("id", afterId)
      .order("id", { ascending: true })
      .limit(CANDIDATE_PAGE_SIZE);
    if (error) {
      throw new Error(error.message);
    }
    const page = (data ?? []) as DeadlineRegradeCandidate[];
    all.push(...page);
    if (page.length < CANDIDATE_PAGE_SIZE) {
      break;
    }
    afterId = page[page.length - 1].id;
  }
  return all;
}

/** Fetch a single batch by id. */
export async function fetchRegradeBatchById(
  supabase: AnyClient,
  batchId: number
): Promise<DeadlineRegradeBatch | null> {
  const { data, error } = await supabase.from("deadline_regrade_batches").select("*").eq("id", batchId).maybeSingle();
  if (error) {
    throw new Error(error.message);
  }
  return (data ?? null) as DeadlineRegradeBatch | null;
}

/** Fetch the most recent open batch for an assignment, if any (for the dashboard banner). */
export async function fetchOpenRegradeBatch(
  supabase: AnyClient,
  assignmentId: number
): Promise<DeadlineRegradeBatch | null> {
  const { data, error } = await supabase
    .from("deadline_regrade_batches")
    .select("*")
    .eq("assignment_id", assignmentId)
    .eq("status", "open")
    .order("id", { ascending: false })
    .limit(1)
    .maybeSingle();
  if (error) {
    throw new Error(error.message);
  }
  return (data ?? null) as DeadlineRegradeBatch | null;
}
