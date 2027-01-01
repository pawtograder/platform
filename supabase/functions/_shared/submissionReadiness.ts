/**
 * Whether active submissions are ready to be assigned for grading.
 *
 * The review pages (through `lib/gradingAutomation.ts`, which re-exports this with a typed client)
 * and the CLI Edge Function (`reviews.assign_csv`) both call {@link findUnreadyActiveSubmissionIds},
 * so a CSV previewed in either place flags the same submissions `bulk_assign_reviews` skips.
 *
 * The module has no imports, so it runs under Deno, Next.js and Jest alike. It takes the narrow
 * {@link ReadinessClient} shape instead of `SupabaseClient<Database>`, whose import differs between
 * Deno and Node; callers cast their typed client to it.
 */

/** A PostgREST query, reduced to the builder methods the readiness lookups use. */
export interface ReadinessQuery extends PromiseLike<{ data: unknown[] | null; error: { message: string } | null }> {
  in(column: string, values: readonly number[]): ReadinessQuery;
  is(column: string, value: null): ReadinessQuery;
  order(column: string, options?: { ascending?: boolean }): ReadinessQuery;
  range(from: number, to: number): ReadinessQuery;
  limit(count: number): ReadinessQuery;
}

/** The parts of a Supabase client {@link findUnreadyActiveSubmissionIds} calls. */
export interface ReadinessClient {
  from(relation: string): { select(columns: string): ReadinessQuery };
  rpc(fn: string, args: Record<string, unknown>): ReadinessQuery;
}

interface LiveSubmissionRow {
  id: number;
  is_active: boolean;
  ingestion_pending: boolean;
  submitted_via: string | null;
  run_number: number;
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
  supabase: ReadinessClient,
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
      const liveById = new Map<number, LiveSubmissionRow>();
      // Ids are unique, so a batch of READINESS_ID_BATCH ids is a single page.
      for (let i = 0; i < statusIds.length; i += READINESS_ID_BATCH) {
        const { data, error } = await supabase
          .from("submissions")
          .select("id, is_active, ingestion_pending, submitted_via, run_number")
          .in("id", statusIds.slice(i, i + READINESS_ID_BATCH));
        if (error) {
          throw new Error(`Failed to verify submission ingestion status: ${error.message}`);
        }
        for (const row of (data ?? []) as LiveSubmissionRow[]) liveById.set(row.id, row);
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
          const rows = (data ?? []) as Array<{ submission_id: number }>;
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
          const rows = (data ?? []) as Array<{ submission_id: number | null }>;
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
          const rows = (data ?? []) as Array<{ submission_id: number | null }>;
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
        const rows = (data ?? []) as Array<{
          id: number;
          assignment_group_id: number | null;
          profile_id: string | null;
        }>;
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
