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
  issueMessage: string | null;
  passedCount: number;
  totalCount: number;
  missingGradedParts: boolean;
  items: ReadinessCheckItem[];
  retryableKinds: RepoSetupKind[];
};

export type AssignmentLifecycleStatus = {
  state: "scheduled" | "open" | "past_due";
  label: string;
  colorPalette: "blue" | "green" | "gray";
};

export const NO_REPO_MODES = new Set(["none", "no_submission"]);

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
  missingForgejoHandout
}: {
  kind: RepoSetupKind;
  row: RepoSetupRowLike | undefined;
  missingForgejoHandout?: boolean;
}): boolean {
  if (row?.state === "failed") return true;
  if (row?.state === "skipped" && !row.repo_full_name) return true;
  if (kind === "handout" && !row && !!missingForgejoHandout) return true;
  return false;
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
        ok: checks.config_present,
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

export function summarizeRepoReadiness({
  rows,
  checks,
  repoMode,
  hasAutograder,
  isForgejo,
  hasTemplateRepo
}: {
  rows: Partial<Record<RepoSetupKind, RepoSetupRowLike>>;
  checks: RepoSetupChecks | null;
  repoMode: string | null | undefined;
  hasAutograder: boolean;
  isForgejo: boolean;
  hasTemplateRepo: boolean;
}): RepoReadinessSummary {
  if (NO_REPO_MODES.has(repoMode ?? "")) {
    return {
      applicable: false,
      tone: "ready",
      label: "No repositories",
      issueMessage: null,
      passedCount: 0,
      totalCount: 0,
      missingGradedParts: false,
      items: [],
      retryableKinds: []
    };
  }

  const missingForgejoHandout = isForgejo && !hasTemplateRepo;
  const relevantKinds: RepoSetupKind[] = hasAutograder ? ["handout", "solution"] : ["handout"];
  const retryableKinds = relevantKinds.filter((kind) =>
    isRepoSetupRetryable({
      kind,
      row: rows[kind],
      missingForgejoHandout: kind === "handout" ? missingForgejoHandout : false
    })
  );

  const items = checks ? buildRepoReadinessItems({ checks, hasAutograder, isForgejo }) : [];
  const requiredItems = items.filter((item) => item.required);
  const passedCount = requiredItems.filter((item) => item.ok).length;
  const totalCount = requiredItems.length;
  const missingGradedParts = !!(hasAutograder && checks?.config_present && checks.graded_parts_count === 0);

  const failedKinds = relevantKinds.filter((k) => rows[k]?.state === "failed");
  const retryingKinds = relevantKinds.filter((k) => rows[k]?.state === "queued" && !!rows[k]?.last_error);
  const pendingKinds = relevantKinds.filter((k) => isRepoSetupPending(rows[k]?.state));
  const skippedWithoutRepoKinds = relevantKinds.filter((k) => rows[k]?.state === "skipped" && !rows[k]?.repo_full_name);

  if (failedKinds.length > 0 || missingForgejoHandout) {
    const failedNames = [
      ...(failedKinds.includes("handout") || missingForgejoHandout ? ["handout"] : []),
      ...(failedKinds.includes("solution") ? ["solution"] : [])
    ];
    return {
      applicable: true,
      tone: "error",
      label: "Setup failed",
      issueMessage: `The ${failedNames.join(" and ")} repository setup needs attention. Open details to inspect the error or retry.`,
      passedCount,
      totalCount,
      missingGradedParts,
      items,
      retryableKinds
    };
  }

  if (retryingKinds.length > 0) {
    return {
      applicable: true,
      tone: "warning",
      label: "Retrying setup",
      issueMessage:
        "A previous repository setup attempt failed and is being retried automatically. Open details for the error.",
      passedCount,
      totalCount,
      missingGradedParts,
      items,
      retryableKinds
    };
  }

  if (pendingKinds.length > 0) {
    return {
      applicable: true,
      tone: "info",
      label: "Setting up…",
      issueMessage: isForgejo
        ? "The solution repository is being created on GitHub in the background."
        : "Repositories are being created in the background. Status updates automatically.",
      passedCount,
      totalCount,
      missingGradedParts,
      items,
      retryableKinds
    };
  }

  if (!checks) {
    return {
      applicable: true,
      tone: "loading",
      label: "Checking readiness…",
      issueMessage: null,
      passedCount: 0,
      totalCount: 0,
      missingGradedParts: false,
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
      issueMessage: `The ${skippedNames} repository was skipped at creation. Retry from setup details when ready.`,
      passedCount,
      totalCount,
      missingGradedParts,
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
      issueMessage: `${remaining} readiness check${remaining === 1 ? "" : "s"} still pending before students can be graded.`,
      passedCount,
      totalCount,
      missingGradedParts,
      items,
      retryableKinds
    };
  }

  if (missingGradedParts) {
    return {
      applicable: true,
      tone: "warning",
      label: "No graded parts",
      issueMessage: `pawtograder.yml has no graded parts yet. Push the grader to ${checks.grader_repo ?? "the solution repository"} before students submit.`,
      passedCount,
      totalCount,
      missingGradedParts,
      items,
      retryableKinds
    };
  }

  return {
    applicable: true,
    tone: "ready",
    label: "Ready for students",
    issueMessage: null,
    passedCount,
    totalCount,
    missingGradedParts: false,
    items,
    retryableKinds
  };
}

/** Formats "org/repo-name" as a concise repo name for compact headers while keeping the full name in tooltips/drawers. */
export function shortRepoName(fullName: string): string {
  const idx = fullName.indexOf("/");
  return idx >= 0 && idx < fullName.length - 1 ? fullName.slice(idx + 1) : fullName;
}
