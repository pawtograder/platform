export type RepoSetupKind = "handout" | "solution";
export type RepoSetupState = "queued" | "in_progress" | "ready" | "failed" | "skipped";

export type RepoSetupRowLike = {
  kind: RepoSetupKind;
  state: RepoSetupState;
  repo_full_name: string | null;
  last_error: string | null;
  attempts?: number;
  failures?: number;
  last_attempt_at?: string | null;
  completed_at?: string | null;
};

/** The shape get_assignment_repo_setup_checks returns. */
export type RepoSetupChecks = {
  repo_mode: string;
  git_provider?: string | null;
  has_autograder: boolean;
  release_date: string | null;
  template_repo: string | null;
  latest_template_sha: string | null;
  workflow_sha_set: boolean;
  grader_repo: string | null;
  config_present: boolean;
  graded_parts_count: number;
  /**
   * Non-empty submissionFiles.files and submissionFiles.testFiles entries in the parsed config.
   * Absent from responses that predate 20261230140000_unique_autograder_regression_test.sql, in
   * which case it is not checked.
   */
  submission_patterns_count?: number;
  latest_autograder_sha: string | null;
  handout_hashes_seeded: boolean;
};

export type ReadinessCheckItem = {
  id:
    | "template_repo"
    | "latest_template_sha"
    | "workflow_sha_set"
    | "grader_repo"
    | "config_present"
    | "latest_autograder_sha"
    | "handout_hashes_seeded";
  group: "handout" | "solution";
  label: string;
  detail?: string;
  ok: boolean;
  pending: boolean;
  /** False when a check is informational / not required on this git provider (e.g. GitHub workflow hash on Forgejo). */
  required: boolean;
};

export type ReadinessTone = "loading" | "ready" | "info" | "warning" | "error";

export type RepoReadinessSummary = {
  applicable: boolean;
  tone: ReadinessTone;
  label: string;
  /** Optional headline for escalated release-impact alerts. */
  issueTitle: string | null;
  issueMessage: string | null;
  /** Whether to render the inline alert bar on Assignment Home (false for historical missing checks that belong in the pill/drawer). */
  showInlineBanner: boolean;
  passedCount: number;
  totalCount: number;
  missingGradedParts: boolean;
  checksLoadFailed: boolean;
  items: ReadinessCheckItem[];
  retryableKinds: RepoSetupKind[];
};

export type AssignmentLifecycleStatus = {
  state: "scheduled" | "open" | "past_due";
  label: string;
  colorPalette: "blue" | "green" | "gray";
};

/**
 * Whether the parsed pawtograder.yml has no submissionFiles patterns. autograder-create-submission
 * rejects every push in that state (autograderSetupProblem in submissionGuards.ts).
 */
export function isMissingSubmissionPatterns(checks: RepoSetupChecks): boolean {
  return checks.config_present && checks.submission_patterns_count === 0;
}

export const NO_REPO_MODES = new Set(["none", "no_submission"]);
const KIND_PHRASE: Record<RepoSetupKind, string> = {
  handout: "handout repository",
  solution: "solution repository"
};

/** Whether a missing repository of this kind stops students from working or being graded. */
export function repoKindMatters(kind: RepoSetupKind, hasAutograder: boolean): boolean {
  return kind === "handout" || hasAutograder;
}

export function isRepoSetupPending(state: RepoSetupState | undefined): boolean {
  return state === "queued" || state === "in_progress";
}

export function isRepoSetupRetryable({
  kind,
  row,
  missingHandout
}: {
  kind: RepoSetupKind;
  row: RepoSetupRowLike | undefined;
  missingHandout?: boolean;
}): boolean {
  if (row?.state === "failed") return true;
  if (row?.state === "skipped" && !row.repo_full_name) return true;
  if (kind === "handout" && !row && !!missingHandout) return true;
  return false;
}

/**
 * Whether an assignment gives students a handout but has none, with no setup row to say so (#1282).
 * On GitHub that is an assignment older than setup rows. On Forgejo the handout is created directly,
 * so a row may never exist. An explicit skip is reported on its own.
 */
export function isHandoutMissing({
  repoMode,
  isForgejo,
  hasTemplateRepo,
  handoutRow,
  rowsLoaded
}: {
  repoMode: string | null | undefined;
  isForgejo: boolean;
  hasTemplateRepo: boolean;
  handoutRow: RepoSetupRowLike | undefined;
  rowsLoaded: boolean;
}): boolean {
  if (hasTemplateRepo || NO_REPO_MODES.has(repoMode ?? "")) return false;
  if (isForgejo) return handoutRow?.state !== "skipped" && !isRepoSetupPending(handoutRow?.state);
  // A fork of a prior assignment records its handout from that assignment.
  return rowsLoaded && !handoutRow && repoMode !== "fork_from_prior_assignment";
}

export function getAssignmentLifecycleStatus(
  assignment: { release_date?: string | null; due_date?: string | null },
  nowMs: number = Date.now()
): AssignmentLifecycleStatus {
  const releaseMs = assignment.release_date ? new Date(assignment.release_date).getTime() : null;
  const dueMs = assignment.due_date ? new Date(assignment.due_date).getTime() : null;

  if (releaseMs !== null && Number.isFinite(releaseMs) && releaseMs > nowMs) {
    return { state: "scheduled", label: "Scheduled", colorPalette: "blue" };
  }
  if (dueMs !== null && Number.isFinite(dueMs) && dueMs < nowMs) {
    return { state: "past_due", label: "Past due", colorPalette: "gray" };
  }
  return { state: "open", label: "Open", colorPalette: "green" };
}

export function buildRepoReadinessItems({
  checks,
  hasAutograder,
  isForgejo
}: {
  checks: RepoSetupChecks;
  hasAutograder: boolean;
  isForgejo: boolean;
}): ReadinessCheckItem[] {
  const handoutPending = !checks.template_repo;
  const solutionPending = !checks.grader_repo;

  const items: ReadinessCheckItem[] = [
    {
      id: "template_repo",
      group: "handout",
      label: "Handout repository recorded",
      ok: !!checks.template_repo,
      pending: false,
      required: true
    },
    {
      id: "latest_template_sha",
      group: "handout",
      label: "Handout revision recorded",
      detail: "Student repositories are created from this commit.",
      ok: !!checks.latest_template_sha,
      pending: handoutPending,
      required: true
    }
  ];

  if (hasAutograder) {
    items.push(
      {
        id: "workflow_sha_set",
        group: "handout",
        label: "Grading workflow hash recorded",
        detail: isForgejo
          ? "Only required for GitHub Actions-graded assignments."
          : "Submissions are verified against this workflow hash.",
        ok: checks.workflow_sha_set,
        pending: handoutPending || isForgejo,
        required: !isForgejo
      },
      {
        id: "grader_repo",
        group: "solution",
        label: "Solution repository recorded",
        ok: !!checks.grader_repo,
        pending: false,
        required: true
      },
      {
        id: "config_present",
        group: "solution",
        label: checks.config_present
          ? `pawtograder.yml read (${checks.graded_parts_count} graded part${checks.graded_parts_count === 1 ? "" : "s"})`
          : "pawtograder.yml read from solution repository",
        ...(isMissingSubmissionPatterns(checks)
          ? { detail: "submissionFiles lists no files or testFiles, so every submission is rejected." }
          : {}),
        ok: checks.config_present && !isMissingSubmissionPatterns(checks),
        pending: solutionPending,
        required: true
      },
      {
        id: "latest_autograder_sha",
        group: "solution",
        label: "Grader revision recorded",
        ok: !!checks.latest_autograder_sha,
        pending: solutionPending,
        required: true
      }
    );

    if (!isForgejo) {
      items.push({
        id: "handout_hashes_seeded",
        group: "solution",
        label: "Starter-code fingerprints recorded",
        detail: "Recognizes unchanged starter code as an empty submission.",
        ok: checks.handout_hashes_seeded,
        pending: handoutPending || solutionPending,
        required: true
      });
    }
  }

  return items;
}

function buildNotReadyTitle(kinds: RepoSetupKind[], released: boolean): string {
  const what = kinds.map((k) => KIND_PHRASE[k]).join(" and ");
  const consequences = kinds.map((k) =>
    k === "handout"
      ? released
        ? "student repositories have not been created"
        : "student repositories cannot be created at release"
      : released
        ? "student submissions cannot be graded"
        : "student submissions will not be graded"
  );
  return `The ${what} ${kinds.length > 1 ? "are" : "is"} not ready: ${consequences.join(", and ")}.`;
}

export function summarizeRepoReadiness({
  rows,
  checks,
  checksError = null,
  repoMode,
  hasAutograder,
  isForgejo,
  hasTemplateRepo,
  releaseDate,
  rowsLoaded = false,
  nowMs = Date.now()
}: {
  rows: Partial<Record<RepoSetupKind, RepoSetupRowLike>>;
  checks: RepoSetupChecks | null;
  checksError?: string | null;
  repoMode: string | null | undefined;
  hasAutograder: boolean;
  isForgejo: boolean;
  hasTemplateRepo: boolean;
  releaseDate?: string | null;
  /** Whether `rows` has finished loading, so that an absent row means there is none. */
  rowsLoaded?: boolean;
  nowMs?: number;
}): RepoReadinessSummary {
  if (NO_REPO_MODES.has(repoMode ?? "")) {
    return {
      applicable: false,
      tone: "ready",
      label: "No repositories",
      issueTitle: null,
      issueMessage: null,
      showInlineBanner: false,
      passedCount: 0,
      totalCount: 0,
      missingGradedParts: false,
      checksLoadFailed: false,
      items: [],
      retryableKinds: []
    };
  }

  const missingHandout = isHandoutMissing({
    repoMode,
    isForgejo,
    hasTemplateRepo: hasTemplateRepo || !!checks?.template_repo,
    handoutRow: rows.handout,
    rowsLoaded
  });

  const relevantKinds: RepoSetupKind[] = hasAutograder ? ["handout", "solution"] : ["handout"];
  const retryableKinds = relevantKinds.filter((kind) =>
    isRepoSetupRetryable({
      kind,
      row: rows[kind],
      missingHandout: kind === "handout" ? missingHandout : false
    })
  );

  const items = checks ? buildRepoReadinessItems({ checks, hasAutograder, isForgejo }) : [];
  const requiredItems = items.filter((item) => item.required);
  const passedCount = requiredItems.filter((item) => item.ok).length;
  const totalCount = requiredItems.length;
  const missingGradedParts = !!(hasAutograder && checks?.config_present && checks.graded_parts_count === 0);

  const effectiveRelease = releaseDate !== undefined ? releaseDate : (checks?.release_date ?? null);
  const releaseMs = effectiveRelease ? new Date(effectiveRelease).getTime() : null;
  const released = releaseMs === null || (Number.isFinite(releaseMs) && releaseMs <= nowMs);
  const releasingSoon =
    releaseMs !== null && Number.isFinite(releaseMs) && releaseMs > nowMs && releaseMs - nowMs <= 24 * 60 * 60 * 1000;

  const failedKinds = relevantKinds.filter((k) => rows[k]?.state === "failed" || (k === "handout" && missingHandout));
  const retryingKinds = relevantKinds.filter((k) => rows[k]?.state === "queued" && !!rows[k]?.last_error);
  const pendingKinds = relevantKinds.filter((k) => isRepoSetupPending(rows[k]?.state));
  const blockingKinds = relevantKinds.filter((k) => {
    if (k === "handout" && missingHandout) return true;
    const row = rows[k];
    return row && row.state !== "ready" && row.state !== "skipped";
  });
  const skippedWithoutRepoKinds = relevantKinds.filter((k) => rows[k]?.state === "skipped" && !rows[k]?.repo_full_name);

  if (missingHandout && !rows.handout && !isForgejo) {
    return {
      applicable: true,
      tone: "error",
      label: "No handout",
      issueTitle: "This assignment creates repositories but has no handout.",
      issueMessage: "Create the handout from setup details, or edit the assignment to change what students turn in.",
      showInlineBanner: true,
      passedCount,
      totalCount,
      missingGradedParts,
      checksLoadFailed: false,
      items,
      retryableKinds
    };
  }

  if (failedKinds.length > 0) {
    return {
      applicable: true,
      tone: "error",
      label: "Setup failed",
      issueTitle: buildNotReadyTitle(blockingKinds.length > 0 ? blockingKinds : failedKinds, released),
      issueMessage: "Automatic retries have stopped. Open details to inspect the error or retry.",
      showInlineBanner: true,
      passedCount,
      totalCount,
      missingGradedParts,
      checksLoadFailed: false,
      items,
      retryableKinds
    };
  }

  if (pendingKinds.length > 0) {
    const anyRetrying = retryingKinds.length > 0;
    // Escalate with the release date so instructors immediately see student-impacting setup delays.
    if (released) {
      return {
        applicable: true,
        tone: "error",
        label: anyRetrying ? "Retrying setup" : "Setup not ready",
        issueTitle: buildNotReadyTitle(blockingKinds.length > 0 ? blockingKinds : pendingKinds, true),
        issueMessage: anyRetrying
          ? "A previous attempt failed and setup is being retried automatically. Open details for progress."
          : "Setup is still running in the background. Open details for progress.",
        showInlineBanner: true,
        passedCount,
        totalCount,
        missingGradedParts,
        checksLoadFailed: false,
        items,
        retryableKinds
      };
    }

    if (anyRetrying || releasingSoon) {
      return {
        applicable: true,
        tone: "warning",
        label: anyRetrying ? "Retrying setup" : "Setting up…",
        issueTitle: buildNotReadyTitle(blockingKinds.length > 0 ? blockingKinds : pendingKinds, false),
        issueMessage: anyRetrying
          ? "A previous attempt failed and setup is being retried automatically. Open details for the error."
          : "Release is within 24 hours and repository setup is still running in the background.",
        showInlineBanner: true,
        passedCount,
        totalCount,
        missingGradedParts,
        checksLoadFailed: false,
        items,
        retryableKinds
      };
    }

    return {
      applicable: true,
      tone: "info",
      label: "Setting up…",
      issueTitle: null,
      issueMessage: isForgejo
        ? "The solution repository is being created on GitHub in the background. Status updates automatically."
        : "Repositories are being created in the background. Status updates automatically.",
      showInlineBanner: true,
      passedCount,
      totalCount,
      missingGradedParts,
      checksLoadFailed: false,
      items,
      retryableKinds
    };
  }

  if (!checks) {
    if (checksError) {
      return {
        applicable: true,
        tone: "warning",
        label: "Readiness unavailable",
        issueTitle: null,
        issueMessage: "Could not load student readiness checks. Refresh to try again.",
        showInlineBanner: true,
        passedCount: 0,
        totalCount: 0,
        missingGradedParts: false,
        checksLoadFailed: true,
        items: [],
        retryableKinds
      };
    }
    return {
      applicable: true,
      tone: "loading",
      label: "Checking readiness…",
      issueTitle: null,
      issueMessage: null,
      showInlineBanner: false,
      passedCount: 0,
      totalCount: 0,
      missingGradedParts: false,
      checksLoadFailed: false,
      items: [],
      retryableKinds
    };
  }

  if (skippedWithoutRepoKinds.length > 0) {
    const skippedNames = skippedWithoutRepoKinds.join(" and ");
    return {
      applicable: true,
      tone: "warning",
      label: "Setup skipped",
      issueTitle: null,
      issueMessage: `The ${skippedNames} repository was skipped at creation. Retry from setup details when ready.`,
      showInlineBanner: true,
      passedCount,
      totalCount,
      missingGradedParts,
      checksLoadFailed: false,
      items,
      retryableKinds
    };
  }

  // #1288: the setup jobs can finish (or never have run, for older assignments) while the
  // autograder still has no grader repository or no parsed pawtograder.yml. Every push then fails
  // in autograder-create-submission, so this is pinned as a banner and escalated once the
  // assignment is released, instead of sitting in the quiet "Setup incomplete" pill below. A parsed
  // config whose submissionFiles has no files or testFiles patterns fails the same way.
  // Assignments without an autograder (has_autograder = false) never reach this.
  if (hasAutograder && (!checks.grader_repo || !checks.config_present || isMissingSubmissionPatterns(checks))) {
    return {
      applicable: true,
      tone: released ? "error" : "warning",
      label: "Autograder not set up",
      issueTitle: released
        ? "The autograder is not set up: student submissions cannot be graded."
        : "The autograder is not set up: student submissions will not be graded.",
      issueMessage: !checks.grader_repo
        ? "No solution repository is recorded. Set one on the Autograder page, or turn off the autograder in the assignment settings if this assignment is not autograded."
        : !checks.config_present
          ? `pawtograder.yml has not been read from ${checks.grader_repo}. Push a pawtograder.yml with a submissionFiles section to that repository, then check the Autograder page.`
          : `pawtograder.yml in ${checks.grader_repo} has no submissionFiles patterns, so every submission is rejected. Add at least one file or glob pattern under submissionFiles.files or submissionFiles.testFiles and push it.`,
      showInlineBanner: true,
      passedCount,
      totalCount,
      missingGradedParts,
      checksLoadFailed: false,
      items,
      retryableKinds
    };
  }

  if (passedCount < totalCount) {
    const remaining = totalCount - passedCount;
    return {
      applicable: true,
      tone: "warning",
      label: "Setup incomplete",
      issueTitle: null,
      issueMessage: `${remaining} readiness check${remaining === 1 ? "" : "s"} not complete. Open details to inspect.`,
      // Keep historical / derived-check gaps on the readiness pill + drawer rather than pinning a
      // permanent banner on Assignment Home when the repositories themselves are ready.
      showInlineBanner: false,
      passedCount,
      totalCount,
      missingGradedParts,
      checksLoadFailed: false,
      items,
      retryableKinds
    };
  }

  if (missingGradedParts) {
    return {
      applicable: true,
      tone: "warning",
      label: "No graded parts",
      issueTitle: null,
      issueMessage: `pawtograder.yml has no graded parts yet. Push the grader to ${checks.grader_repo ?? "the solution repository"} before students submit.`,
      showInlineBanner: true,
      passedCount,
      totalCount,
      missingGradedParts: true,
      checksLoadFailed: false,
      items,
      retryableKinds
    };
  }

  return {
    applicable: true,
    tone: "ready",
    label: "Ready for students",
    issueTitle: null,
    issueMessage: null,
    showInlineBanner: false,
    passedCount,
    totalCount,
    missingGradedParts: false,
    checksLoadFailed: false,
    items,
    retryableKinds
  };
}

/** Formats "org/repo-name" as a concise repo name for compact headers while keeping the full name in tooltips/drawers. */
export function shortRepoName(fullName: string): string {
  const idx = fullName.indexOf("/");
  return idx >= 0 && idx < fullName.length - 1 ? fullName.slice(idx + 1) : fullName;
}
