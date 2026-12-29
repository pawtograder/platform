export type RerunGraderSkippedSubmission = {
  submission_id?: number;
  repository?: string | null;
  reason?: string;
  queued_at?: string | null;
};

export type RerunGraderResult = {
  enqueued_count: number;
  failed_count: number;
  skipped_count: number;
  failed_submissions: unknown[];
  skipped_submissions: RerunGraderSkippedSubmission[];
  total_requested: number;
};

export type RerunAutograderToast = {
  title: string;
  description: string;
  type: "success" | "warning" | "error";
};

function pluralize(count: number, singular: string, plural: string): string {
  return count === 1 ? singular : plural;
}

function summarizeSkipReasons(
  skippedCount: number,
  skippedSubmissions: RerunGraderSkippedSubmission[] | undefined
): string[] {
  const entries = Array.isArray(skippedSubmissions) ? skippedSubmissions : [];
  let noCheckRun = 0;
  let noRepository = 0;
  let pendingRerun = 0;
  let other = 0;

  for (const entry of entries) {
    if (entry?.reason === "no_check_run") {
      noCheckRun++;
    } else if (entry?.reason === "no_repository") {
      noRepository++;
    } else if (entry?.reason === "pending_rerun") {
      pendingRerun++;
    } else {
      other++;
    }
  }

  // Account for any skipped_count not itemized in skipped_submissions.
  const unaccounted = Math.max(0, skippedCount - (noCheckRun + noRepository + pendingRerun + other));
  other += unaccounted;

  const parts: string[] = [];
  if (noCheckRun > 0) {
    parts.push(
      `${noCheckRun} ${pluralize(noCheckRun, "submission was", "submissions were")} not created from a grading check run (for example, push-direct or manual submissions) and cannot be regraded via workflow dispatch`
    );
  }
  if (noRepository > 0) {
    parts.push(
      `${noRepository} ${pluralize(noRepository, "submission has", "submissions have")} no linked repository and cannot be regraded via workflow dispatch`
    );
  }
  if (pendingRerun > 0) {
    parts.push(`${pendingRerun} already ${pluralize(pendingRerun, "has", "have")} a rerun pending`);
  }
  if (other > 0) {
    parts.push(`${other} ${pluralize(other, "was", "were")} skipped`);
  }
  return parts;
}

/**
 * Formats the instructor-facing toast for a bulk `enqueue_autograder_reruns` result so
 * skipped or zero-enqueued runs are surfaced honestly instead of showing a green success toast.
 */
export function buildRerunAutograderToast(result: RerunGraderResult | null | undefined): RerunAutograderToast {
  const enqueued = result?.enqueued_count ?? 0;
  const skipped = result?.skipped_count ?? 0;
  const failed = result?.failed_count ?? 0;
  const skipParts = summarizeSkipReasons(skipped, result?.skipped_submissions);
  const issueParts = [...skipParts];
  if (failed > 0) {
    issueParts.push(`${failed} failed to enqueue`);
  }

  if (enqueued === 0) {
    const detail =
      issueParts.length > 0
        ? `${issueParts.join("; ")}.`
        : "None of the selected submissions could be queued for regrading (they may not have an autograder check run).";
    return {
      title: "No submissions were queued for regrading",
      description: detail,
      type: failed > 0 && skipped === 0 ? "error" : "warning"
    };
  }

  if (skipped > 0 || failed > 0) {
    return {
      title: `Regrading started for ${enqueued} ${pluralize(enqueued, "submission", "submissions")}`,
      description: `${issueParts.join("; ")}. Use the Workflow Runs page to view the complete status.`,
      type: "warning"
    };
  }

  return {
    title: "Regrading started",
    description: `Queued ${enqueued} ${pluralize(enqueued, "submission", "submissions")} for regrading. This may take a while... Use the Workflow Runs page to view the complete status.`,
    type: "success"
  };
}
