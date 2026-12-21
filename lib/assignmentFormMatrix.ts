/**
 * Single source of truth for the Create / Edit Assignment form matrix across:
 * - Assignment types (`code`, `exam`, `quiz`, `survey`)
 * - Repository modes (`template_only_staff`, `template_with_student_forks`,
 *   `fork_from_prior_assignment`, `none` [file upload], `no_submission` [manual/oral])
 * - Submission modes (`push`, `pr`)
 * - Group configurations (`individual`, `groups`, `both`)
 * - Self-evaluation (`base_only`, `use_eval`)
 * - Late submissions / late tokens / `#NOT-GRADED`
 * - Autograder, branch protection, leaderboard, and repository analytics
 * - Edit-mode locks (always-locked identity fields + post-submission structural locks)
 *
 * Used by:
 * - `app/course/[course_id]/manage/assignments/new/form.tsx` (visibility, validation, locking, copy)
 * - `app/course/[course_id]/manage/assignments/new/page.tsx` (intro copy, create payload normalization)
 * - `app/course/[course_id]/manage/assignments/[assignment_id]/edit/page.tsx` (edit payload normalization)
 *
 * Design invariants:
 * 1. Hidden sections NEVER block save through validation (`requiredFields` is strictly a subset
 *    of visible fields, and `hiddenFieldKeys` enumerates every currently hidden field so stale
 *    react-hook-form errors are cleared immediately).
 * 2. On edit, untouched saved values are preserved UNLESS an explicit, documented DB or runtime
 *    invariant requires coercion (see `normalizeAssignmentEditPayload`).
 */

import { FORGEJO_UNSUPPORTED_SETTINGS, forgejoSettingState, type SavedHostValues } from "@/lib/gitProviderOptions";
import { parseZonedFormDate } from "@/lib/utils";
import { TZDate } from "@date-fns/tz";

export type AssignmentType = "code" | "exam" | "quiz" | "survey";

export type AssignmentRepoMode =
  | "template_only_staff"
  | "template_with_student_forks"
  | "fork_from_prior_assignment"
  | "none"
  | "no_submission";

export type AssignmentSubmissionMode = "push" | "pr";
export type AssignmentGroupConfig = "individual" | "groups" | "both";
export type AssignmentFormMode = "create" | "edit";
export type AssignmentGitProvider = "github" | "forgejo";
export type SubmissionLockStatus = "new" | "loading" | "loaded" | "error";

export type AssignmentEffectiveChannel = "push" | "pr" | "upload" | "manual" | "exam_scan" | "quiz" | "survey";

/** Subset of a saved `assignments` row read by the form matrix on edit. */
export type SavedAssignmentSnapshot = SavedHostValues & {
  id?: number | null;
  assignment_type?: string | null;
  slug?: string | null;
  group_config?: string | null;
  source_assignment_id?: number | null;
  suggested_due_date?: string | null;
  minutes_due_after_lab?: number | null;
  show_leaderboard?: boolean | null;
  enable_repo_analytics?: boolean | null;
  allow_not_graded_submissions?: boolean | null;
  max_late_tokens?: number | null;
  require_tokens_before_due_date?: boolean | null;
};

export type AssignmentFormCapabilityInput = {
  mode: AssignmentFormMode;
  assignmentType?: string | null;
  repoMode?: string | null;
  submissionMode?: string | null;
  groupConfig?: string | null;
  gitProvider?: string | null;
  hasAutograder?: boolean | null;
  selfReviewEnabled?: boolean | null;
  /** False on edit while the secondary `assignment_self_review_settings` query is still loading. */
  selfReviewReady?: boolean;
  withLabDueDate?: boolean | null;
  protectRequirePullRequest?: boolean | null;
  prIdentification?: string | null;
  hasSubmissions?: boolean;
  submissionLockStatus?: SubmissionLockStatus;
  saved?: SavedAssignmentSnapshot | null;
};

export type AssignmentFormSections = {
  schedule: true;
  suggestedDueDate: boolean;
  labDueDate: boolean;
  lateSubmissions: boolean;
  allowNotGradedSubmissions: boolean;
  groups: boolean;
  groupDetails: boolean;
  studentRepositories: boolean;
  sourceAssignment: boolean;
  autograder: boolean;
  branchProtection: boolean;
  requiredReviewers: boolean;
  submissionMode: boolean;
  prConfiguration: boolean;
  prBranchConvention: boolean;
  selfEvaluation: true;
  selfEvaluationDetails: boolean;
  advancedSettings: true;
  leaderboard: boolean;
  repoAnalytics: boolean;
};

export type AssignmentFormRequiredFields = {
  title: true;
  slug: true;
  total_points: true;
  release_date: true;
  due_date: true;
  minutes_due_after_lab: boolean;
  group_config: boolean;
  min_group_size: boolean;
  max_group_size: boolean;
  repo_mode: boolean;
  source_assignment_id: boolean;
  eval_config: boolean;
  deadline_offset: boolean;
};

export type AssignmentFormLocks = {
  assignment_type: string | null;
  slug: string | null;
  group_config: string | null;
  repo_mode: string | null;
  source_assignment_id: string | null;
  submission_mode: string | null;
  has_autograder: string | null;
  branch_protection: string | null;
  show_leaderboard: string | null;
  enable_repo_analytics: string | null;
};

export type AssignmentFormCopy = {
  scheduleSubtitle: string;
  releaseDateHelper: string;
  dueDateHelper: string;
  lateSubmissionsSubtitle: string;
  advancedSettingsSubtitle: string;
};

export type AssignmentFormCapabilities = {
  mode: AssignmentFormMode;
  assignmentType: AssignmentType;
  effectiveRepoMode: AssignmentRepoMode;
  effectiveSubmissionMode: AssignmentSubmissionMode;
  effectiveGroupConfig: AssignmentGroupConfig;
  effectiveChannel: AssignmentEffectiveChannel;
  gitProvider: AssignmentGitProvider;
  isCode: boolean;
  isPaperExam: boolean;
  isQuiz: boolean;
  isSurvey: boolean;
  isNoRepo: boolean;
  isNoSubmission: boolean;
  isFileUpload: boolean;
  isRepoBacked: boolean;
  canUsePrSubmission: boolean;
  isPrMode: boolean;
  autograderSupported: boolean;
  effectiveHasAutograder: boolean;
  branchProtectionSupported: boolean;
  allowPastReleaseDate: boolean;
  sections: AssignmentFormSections;
  requiredFields: AssignmentFormRequiredFields;
  locks: AssignmentFormLocks;
  hiddenFieldKeys: readonly string[];
  copy: AssignmentFormCopy;
};

export const LOCK_REASONS = {
  assignmentTypeOnEdit: "Type cannot be changed after creation",
  slugOnEdit: "Slug cannot be changed when editing an assignment",
  submissionsLoading: "Checking whether this assignment has submissions…",
  submissionsCheckError: "Could not check whether this assignment has submissions, so this setting is locked.",
  groupConfigAfterSubmissions: "Submission type cannot be changed after submissions exist.",
  repoModeAfterSubmissions: "Repository configuration cannot be changed after submissions exist.",
  sourceAssignmentAfterSubmissions: "Source assignment cannot be changed after submissions exist.",
  submissionModeAfterSubmissions: "Submission mode cannot be changed after submissions exist.",
  autograderNoRepo:
    "The autograder runs as a GitHub Actions workflow in the student repository, so it is unavailable for assignments with no repository.",
  autograderPrMode:
    "Pull-request submissions are graded without GitHub Actions, so the autograder is unavailable in pull-request mode.",
  branchProtectionNoSubmission:
    "Branch protection is unavailable: this assignment has no repository and no student submission.",
  branchProtectionNoRepo: "Branch protection is unavailable when the assignment has no repository.",
  leaderboardRequiresAutograder: "Enable the autograder above to show an autograder leaderboard to students."
} as const;

export function normalizeAssignmentType(value: string | null | undefined): AssignmentType {
  if (value === "exam" || value === "quiz" || value === "survey") {
    return value;
  }
  return "code";
}

export function normalizeRepoMode(value: string | null | undefined): AssignmentRepoMode {
  if (
    value === "template_only_staff" ||
    value === "template_with_student_forks" ||
    value === "fork_from_prior_assignment" ||
    value === "none" ||
    value === "no_submission"
  ) {
    return value;
  }
  return "template_only_staff";
}

export function normalizeGroupConfig(value: string | null | undefined): AssignmentGroupConfig {
  if (value === "groups" || value === "both") {
    return value;
  }
  return "individual";
}

function resolvePostSubmissionLock(
  mode: AssignmentFormMode,
  hasSubmissions: boolean,
  submissionLockStatus: SubmissionLockStatus | undefined,
  hasSubmissionsMessage: string
): string | null {
  if (mode !== "edit") return null;
  if (submissionLockStatus === "loading") return LOCK_REASONS.submissionsLoading;
  if (submissionLockStatus === "error") return LOCK_REASONS.submissionsCheckError;
  if (hasSubmissions) return hasSubmissionsMessage;
  return null;
}

/**
 * Resolves section visibility, required fields, field locks, hidden-error keys, and contextual
 * copy for any combination of assignment type, repo_mode, submission_mode, group_config,
 * self-evaluation, git provider, and edit/submission state.
 */
export function resolveAssignmentFormCapabilities(input: AssignmentFormCapabilityInput): AssignmentFormCapabilities {
  const mode = input.mode;
  const assignmentType = normalizeAssignmentType(input.assignmentType);
  const isCode = assignmentType === "code";
  const isPaperExam = assignmentType === "exam";
  const isQuiz = assignmentType === "quiz";
  const isSurvey = assignmentType === "survey";

  const effectiveRepoMode: AssignmentRepoMode = isCode ? normalizeRepoMode(input.repoMode) : "none";
  const isNoRepo = effectiveRepoMode === "none" || effectiveRepoMode === "no_submission";
  const isNoSubmission = isCode && effectiveRepoMode === "no_submission";
  const isFileUpload = isCode && effectiveRepoMode === "none";
  const isRepoBacked = isCode && !isNoRepo;

  const canUsePrSubmission =
    isCode &&
    (effectiveRepoMode === "template_with_student_forks" || effectiveRepoMode === "fork_from_prior_assignment");
  const effectiveSubmissionMode: AssignmentSubmissionMode =
    canUsePrSubmission && input.submissionMode === "pr" ? "pr" : "push";
  const isPrMode = effectiveSubmissionMode === "pr";

  const effectiveGroupConfig: AssignmentGroupConfig = isCode ? normalizeGroupConfig(input.groupConfig) : "individual";
  const hasGroupDetails = isCode && (effectiveGroupConfig === "groups" || effectiveGroupConfig === "both");

  const gitProvider: AssignmentGitProvider = isCode && input.gitProvider === "forgejo" ? "forgejo" : "github";
  const forgejoSetting = forgejoSettingState(gitProvider, input.saved ?? undefined);

  const autograderSupported = isRepoBacked && !isPrMode;
  const effectiveHasAutograder = autograderSupported && input.hasAutograder !== false;
  const branchProtectionSupported = isRepoBacked && !forgejoSetting.disabled;

  const effectiveChannel: AssignmentEffectiveChannel = isPaperExam
    ? "exam_scan"
    : isQuiz
      ? "quiz"
      : isSurvey
        ? "survey"
        : isNoSubmission
          ? "manual"
          : isFileUpload
            ? "upload"
            : isPrMode
              ? "pr"
              : "push";

  // Edit mode always allows past release/due dates (assignments already released or past due must
  // stay editable). On create, paper exams allow past release dates because exams are administered
  // on paper and frequently recorded afterwards (#1272).
  const allowPastReleaseDate = mode === "edit" || isPaperExam;

  // Section visibility
  const showSuggestedDueDate =
    (!isPaperExam && !isNoSubmission) || Boolean(mode === "edit" && input.saved?.suggested_due_date);
  const showLabDueDate =
    !isPaperExam ||
    Boolean(
      mode === "edit" && input.saved?.minutes_due_after_lab !== null && input.saved?.minutes_due_after_lab !== undefined
    );
  const showLateSubmissions = !isPaperExam && !isNoSubmission;
  const showAllowNotGradedSubmissions = showLateSubmissions && isRepoBacked && !isPrMode;
  const showGroups = isCode;
  const showStudentRepositories = isCode;
  const showSourceAssignment = isCode && effectiveRepoMode === "fork_from_prior_assignment";
  const showAutograder = isCode;
  const showBranchProtection = isCode;
  const showRequiredReviewers = isCode && branchProtectionSupported && input.protectRequirePullRequest === true;
  const showSubmissionMode = isRepoBacked;
  const showPrConfiguration = isRepoBacked && isPrMode;
  const showPrBranchConvention = showPrConfiguration && input.prIdentification === "branch_convention";
  const selfReviewReady = input.selfReviewReady !== false;
  const showSelfEvaluationDetails = selfReviewReady && input.selfReviewEnabled === true;
  const showLeaderboard = isRepoBacked && !isPrMode;
  const showRepoAnalytics = isRepoBacked;

  const sections: AssignmentFormSections = {
    schedule: true,
    suggestedDueDate: showSuggestedDueDate,
    labDueDate: showLabDueDate,
    lateSubmissions: showLateSubmissions,
    allowNotGradedSubmissions: showAllowNotGradedSubmissions,
    groups: showGroups,
    groupDetails: hasGroupDetails,
    studentRepositories: showStudentRepositories,
    sourceAssignment: showSourceAssignment,
    autograder: showAutograder,
    branchProtection: showBranchProtection,
    requiredReviewers: showRequiredReviewers,
    submissionMode: showSubmissionMode,
    prConfiguration: showPrConfiguration,
    prBranchConvention: showPrBranchConvention,
    selfEvaluation: true,
    selfEvaluationDetails: showSelfEvaluationDetails,
    advancedSettings: true,
    leaderboard: showLeaderboard,
    repoAnalytics: showRepoAnalytics
  };

  // Required fields are strictly gated on section visibility so hidden fields NEVER block save.
  const requiredFields: AssignmentFormRequiredFields = {
    title: true,
    slug: true,
    total_points: true,
    release_date: true,
    due_date: true,
    minutes_due_after_lab: showLabDueDate && input.withLabDueDate === true,
    group_config: showGroups,
    min_group_size: hasGroupDetails,
    max_group_size: hasGroupDetails,
    repo_mode: showStudentRepositories,
    source_assignment_id: showSourceAssignment,
    eval_config: selfReviewReady,
    deadline_offset: showSelfEvaluationDetails
  };

  // Locks
  const hasSubmissions = Boolean(input.hasSubmissions);
  const locks: AssignmentFormLocks = {
    assignment_type: mode === "edit" ? LOCK_REASONS.assignmentTypeOnEdit : null,
    slug: mode === "edit" ? LOCK_REASONS.slugOnEdit : null,
    group_config: showGroups
      ? resolvePostSubmissionLock(
          mode,
          hasSubmissions,
          input.submissionLockStatus,
          LOCK_REASONS.groupConfigAfterSubmissions
        )
      : null,
    repo_mode: showStudentRepositories
      ? resolvePostSubmissionLock(
          mode,
          hasSubmissions,
          input.submissionLockStatus,
          LOCK_REASONS.repoModeAfterSubmissions
        )
      : null,
    source_assignment_id: showSourceAssignment
      ? resolvePostSubmissionLock(
          mode,
          hasSubmissions,
          input.submissionLockStatus,
          LOCK_REASONS.sourceAssignmentAfterSubmissions
        )
      : null,
    submission_mode: showSubmissionMode
      ? resolvePostSubmissionLock(
          mode,
          hasSubmissions,
          input.submissionLockStatus,
          LOCK_REASONS.submissionModeAfterSubmissions
        )
      : null,
    has_autograder: isNoRepo ? LOCK_REASONS.autograderNoRepo : isPrMode ? LOCK_REASONS.autograderPrMode : null,
    branch_protection: isNoSubmission
      ? LOCK_REASONS.branchProtectionNoSubmission
      : isNoRepo
        ? LOCK_REASONS.branchProtectionNoRepo
        : forgejoSetting.disabled
          ? FORGEJO_UNSUPPORTED_SETTINGS.branch_protection
          : null,
    show_leaderboard: showLeaderboard && !effectiveHasAutograder ? LOCK_REASONS.leaderboardRequiresAutograder : null,
    enable_repo_analytics:
      showRepoAnalytics && forgejoSetting.disabled ? FORGEJO_UNSUPPORTED_SETTINGS.enable_repo_analytics : null
  };

  // Hidden field keys whose stale validation errors must be cleared when switching modes/types.
  const hiddenFieldKeys: string[] = [];
  if (!showSuggestedDueDate) hiddenFieldKeys.push("suggested_due_date");
  if (!showLabDueDate || input.withLabDueDate !== true) hiddenFieldKeys.push("minutes_due_after_lab");
  if (!showLateSubmissions) hiddenFieldKeys.push("max_late_tokens", "require_tokens_before_due_date");
  if (!showAllowNotGradedSubmissions) hiddenFieldKeys.push("allow_not_graded_submissions");
  if (!showGroups) hiddenFieldKeys.push("group_config");
  if (!hasGroupDetails) {
    hiddenFieldKeys.push("min_group_size", "max_group_size", "allow_student_formed_groups", "group_formation_deadline");
  }
  if (!showStudentRepositories) {
    hiddenFieldKeys.push(
      "git_provider",
      "repo_mode",
      "has_autograder",
      "protect_block_force_push",
      "protect_require_pull_request"
    );
  }
  if (!showSourceAssignment) hiddenFieldKeys.push("source_assignment_id");
  if (!showRequiredReviewers) hiddenFieldKeys.push("protect_required_reviewers");
  if (!showSubmissionMode) hiddenFieldKeys.push("submission_mode");
  if (!showPrConfiguration) {
    hiddenFieldKeys.push("upstream_base_branch", "pr_identification", "require_pr_open");
  }
  if (!showPrBranchConvention) hiddenFieldKeys.push("pr_branch_convention");
  if (!showSelfEvaluationDetails) hiddenFieldKeys.push("deadline_offset", "allow_early", "self_review_release_at");
  if (!showLeaderboard) hiddenFieldKeys.push("show_leaderboard");
  if (!showRepoAnalytics) hiddenFieldKeys.push("enable_repo_analytics");

  // Contextual copy
  const advancedParts = ["Regrade deadline", "anonymous grading"];
  if (showLeaderboard) advancedParts.push("leaderboard");
  if (showRepoAnalytics) advancedParts.push("repository analytics");

  const copy: AssignmentFormCopy = {
    scheduleSubtitle: isPaperExam
      ? "When students can see the exam and when it takes place."
      : isNoSubmission
        ? "When students can see this assignment and its scheduled due date."
        : "When students can see and submit the assignment, including optional lab-based due dates.",
    releaseDateHelper: isRepoBacked
      ? "Date that students can see the assignment. Student repositories will be created at the release date. Ensure all handout materials are in place before this time."
      : isPaperExam
        ? "Date that students can see the exam. Past dates are allowed for exams already administered on paper."
        : "Date that students can see the assignment.",
    dueDateHelper: isPaperExam
      ? "Date and time of the exam (shown to students on the course schedule)."
      : isNoSubmission
        ? "Target due date shown to students on the course schedule (no online student submission is collected)."
        : "No submissions accepted after this time unless late submissions are allowed",
    lateSubmissionsSubtitle: showAllowNotGradedSubmissions
      ? "How work submitted after the due date is handled — late tokens and ungraded late submissions."
      : "How work submitted after the due date is handled using late tokens.",
    advancedSettingsSubtitle: advancedParts.join(", ")
  };

  return {
    mode,
    assignmentType,
    effectiveRepoMode,
    effectiveSubmissionMode,
    effectiveGroupConfig,
    effectiveChannel,
    gitProvider,
    isCode,
    isPaperExam,
    isQuiz,
    isSurvey,
    isNoRepo,
    isNoSubmission,
    isFileUpload,
    isRepoBacked,
    canUsePrSubmission,
    isPrMode,
    autograderSupported,
    effectiveHasAutograder,
    branchProtectionSupported,
    allowPastReleaseDate,
    sections,
    requiredFields,
    locks,
    hiddenFieldKeys,
    copy
  };
}

/**
 * Intro copy shown at the top of `/manage/assignments/new`, kept in lockstep with the matrix.
 */
export function getCreateAssignmentIntroCopy({
  capabilities,
  cloudWorkspacesOn,
  courseGitHubOrg
}: {
  capabilities: AssignmentFormCapabilities;
  cloudWorkspacesOn: boolean;
  courseGitHubOrg?: string | null;
}): string {
  if (capabilities.isPaperExam) {
    return "Create a new paper exam for your course, and a new gradebook column will be created to track grades. After creating the assignment, you will upload the exam template, define question regions, and upload scanned student exams for OCR and grading.";
  }
  if (capabilities.isQuiz) {
    return "Create a new in-app quiz or worksheet for your course, and a new gradebook column will be created to track grades. After creating the assignment, you will build questions and configure objective answer keys and grading.";
  }
  if (capabilities.isSurvey) {
    return "Create a new required survey assignment for your course, and a new gradebook column will be created to track grades. After creating the assignment, you will configure and link the survey.";
  }
  if (capabilities.isNoSubmission) {
    return "Create a new manual assignment for your course, and a new gradebook column will be created to track grades. Students do not submit files or use a repository; staff record grades directly using the rubric.";
  }
  if (capabilities.isFileUpload) {
    return "Create a new file-upload assignment for your course, and a new gradebook column will be created to track grades. Students will upload submission files directly in Pawtograder without a Git repository.";
  }
  const isForgejoSelected = cloudWorkspacesOn && capabilities.gitProvider === "forgejo";
  const base =
    `Create a new programming assignment for your course. Each student will automatically have a ` +
    `${isForgejoSelected ? "Forgejo" : "GitHub"} repository created for them to submit their work, and a new ` +
    `gradebook column will be created to track grades. After creating the assignment, you will be able to ` +
    `customize the grading configuration further and edit the handout and grader repositories.`;
  if (!isForgejoSelected) {
    return base;
  }
  return (
    base +
    (courseGitHubOrg
      ? ` The grader repository stays on GitHub and is created in ${courseGitHubOrg}.`
      : " The grader repository stays on GitHub, and you choose it on the Autograder page.")
  );
}

// ---------------------------------------------------------------------------
// Shared Validation Helpers (never block save on hidden fields)
// ---------------------------------------------------------------------------

export function validateAssignmentReleaseDate(
  value: string | null | undefined,
  timezone: string,
  capabilities: Pick<AssignmentFormCapabilities, "allowPastReleaseDate">,
  now: Date = TZDate.tz(timezone)
): true | string {
  if (!value) return "This is required";
  const selected = parseZonedFormDate(value, timezone);
  if (!selected) return "Enter a valid date and time";
  if (!capabilities.allowPastReleaseDate) {
    return selected.getTime() > now.getTime() || "Release date must be in the future";
  }
  return true;
}

export function validateAssignmentSuggestedDueDate(
  value: string | null | undefined,
  dueDate: string | null | undefined,
  timezone: string,
  capabilities: Pick<AssignmentFormCapabilities, "sections">
): true | string {
  if (!capabilities.sections.suggestedDueDate || !value) return true;
  const suggested = parseZonedFormDate(value, timezone);
  if (!suggested) return "Enter a valid date and time";
  const due = parseZonedFormDate(dueDate, timezone);
  if (!due) return true;
  return suggested.getTime() <= due.getTime() || "Suggested due date must be on or before the due date";
}

export function validateAssignmentMaxLateTokens(
  value: number | string | null | undefined,
  requireTokensBeforeDueDate: boolean | null | undefined,
  capabilities: Pick<AssignmentFormCapabilities, "sections">
): true | string {
  if (!capabilities.sections.lateSubmissions) return true;
  const numeric = value === "" || value === null || value === undefined ? 0 : Number(value);
  if (Number.isNaN(numeric) || numeric < 0) {
    return "Max late tokens must be at least 0";
  }
  if (!requireTokensBeforeDueDate && numeric <= 0) {
    return "Max late tokens must be greater than 0 when 'Require students to apply late tokens before the original due date' is unchecked";
  }
  return true;
}

// ---------------------------------------------------------------------------
// Shared Create & Edit Save Payload Normalization
// ---------------------------------------------------------------------------

export type SelfReviewSavePayload = {
  enabled: boolean;
  deadline_offset: number | null;
  allow_early: boolean | null;
  release_at: string | null;
  class_id: string | number;
};

/**
 * Builds the exact insert payloads for `assignments` and `assignment_self_review_settings`
 * on create, enforcing every matrix invariant in one place.
 */
export function buildAssignmentCreatePayload({
  values,
  formValues,
  classId,
  selfReviewSettingId,
  cloudWorkspacesOn
}: {
  values: Record<string, unknown>;
  formValues: Record<string, unknown>;
  classId: number;
  selfReviewSettingId?: number;
  cloudWorkspacesOn: boolean;
}): {
  capabilities: AssignmentFormCapabilities;
  selfReviewPayload: SelfReviewSavePayload;
  assignmentPayload: Record<string, unknown>;
  willCreateRepos: boolean;
  isForgejo: boolean;
} {
  const rawProvider = cloudWorkspacesOn ? (formValues.git_provider as string | null | undefined) : "github";
  const isSelfReviewEnabled = formValues.eval_config === "use_eval";
  const rawMinutesAfterLab = formValues.minutes_due_after_lab;
  const hasLabDueDate =
    rawMinutesAfterLab !== null && rawMinutesAfterLab !== undefined && (rawMinutesAfterLab as unknown) !== "";

  const capabilities = resolveAssignmentFormCapabilities({
    mode: "create",
    assignmentType: formValues.assignment_type as string | undefined,
    repoMode: formValues.repo_mode as string | undefined,
    submissionMode: formValues.submission_mode as string | undefined,
    groupConfig: formValues.group_config as string | undefined,
    gitProvider: rawProvider,
    hasAutograder: formValues.has_autograder as boolean | undefined,
    selfReviewEnabled: isSelfReviewEnabled,
    withLabDueDate: hasLabDueDate,
    protectRequirePullRequest: formValues.protect_require_pull_request === true,
    prIdentification: formValues.pr_identification as string | undefined
  });

  const isForgejo = capabilities.isCode && cloudWorkspacesOn && capabilities.gitProvider === "forgejo";
  const willCreateRepos = capabilities.isRepoBacked;
  const isFork = capabilities.effectiveRepoMode === "fork_from_prior_assignment";
  const isPr = capabilities.isPrMode;

  const prBranchConvention = isPr
    ? ((formValues.pr_branch_convention as string | undefined) || "").trim() || null
    : null;
  const prIdentification = isPr
    ? formValues.pr_identification === "branch_convention" && !prBranchConvention
      ? "base_branch"
      : (formValues.pr_identification as string | undefined) || "base_branch"
    : "base_branch";

  const selfReviewPayload: SelfReviewSavePayload = {
    enabled: isSelfReviewEnabled,
    deadline_offset: isSelfReviewEnabled ? ((formValues.deadline_offset as number | null | undefined) ?? null) : null,
    allow_early: isSelfReviewEnabled ? ((formValues.allow_early as boolean | null | undefined) ?? null) : null,
    release_at: isSelfReviewEnabled && values.self_review_release_at ? (values.self_review_release_at as string) : null,
    class_id: classId
  };

  const assignmentPayload: Record<string, unknown> = {
    title: formValues.title,
    slug: formValues.slug,
    // `|| null` / `|| ""`, never `??`: cleared datetime-local inputs report "" which Postgres rejects for timestamptz.
    release_date: (values.release_date as string) || "",
    due_date: (values.due_date as string) || "",
    suggested_due_date: capabilities.sections.suggestedDueDate ? (values.suggested_due_date as string) || null : null,
    allow_late: formValues.allow_late,
    description: formValues.description,
    max_late_tokens: capabilities.sections.lateSubmissions ? Number(formValues.max_late_tokens || 0) : 0,
    require_tokens_before_due_date: capabilities.sections.lateSubmissions
      ? formValues.require_tokens_before_due_date !== false
      : true,
    allow_not_graded_submissions: capabilities.sections.allowNotGradedSubmissions
      ? Boolean(formValues.allow_not_graded_submissions)
      : false,
    permit_empty_submissions: false,
    total_points: formValues.total_points,
    template_repo: capabilities.isNoRepo ? null : formValues.template_repo,
    submission_files: formValues.submission_files,
    assignment_type: capabilities.assignmentType,
    // Coerced to false for no-repo and PR modes (mirrors assignments_coerce_has_autograder_trg).
    has_autograder: capabilities.effectiveHasAutograder,
    has_handgrader: true,
    class_id: classId,
    // Non-code types are pinned to individual (quiz_submit / exam_create_submission / survey trigger
    // insert assignment_group_id NULL, which submissions_insert_hook_optimized rejects for grouped students).
    group_config: capabilities.effectiveGroupConfig,
    min_group_size: capabilities.sections.groupDetails ? formValues.min_group_size || null : null,
    max_group_size: capabilities.sections.groupDetails ? formValues.max_group_size || null : null,
    allow_student_formed_groups: capabilities.sections.groupDetails
      ? Boolean(formValues.allow_student_formed_groups)
      : false,
    enable_repo_analytics:
      capabilities.sections.repoAnalytics && !isForgejo && Boolean(formValues.enable_repo_analytics),
    grader_pseudonymous_mode: Boolean(formValues.grader_pseudonymous_mode),
    show_leaderboard:
      capabilities.sections.leaderboard && capabilities.effectiveHasAutograder && Boolean(formValues.show_leaderboard),
    minutes_due_after_lab: capabilities.sections.labDueDate && hasLabDueDate ? rawMinutesAfterLab : null,
    regrade_deadline: (values.regrade_deadline as string) || null,
    ...(selfReviewSettingId !== undefined ? { self_review_setting_id: selfReviewSettingId } : {}),
    group_formation_deadline: capabilities.sections.groupDetails
      ? (values.group_formation_deadline as string) || null
      : null,
    repo_mode: capabilities.effectiveRepoMode,
    source_assignment_id: isFork ? formValues.source_assignment_id || null : null,
    // DB constraint `assignments_no_protection_when_no_repo` rejects non-default protect_* on no-repo modes.
    // Forgejo shows branch protection off and disabled on create, so write what it shows.
    protect_block_force_push:
      capabilities.isNoRepo || isForgejo ? false : formValues.protect_block_force_push !== false,
    protect_require_pull_request:
      capabilities.isNoRepo || isForgejo ? false : formValues.protect_require_pull_request === true,
    protect_required_reviewers:
      capabilities.isNoRepo || isForgejo ? 0 : Number(formValues.protect_required_reviewers || 0),
    submission_mode: capabilities.effectiveSubmissionMode,
    upstream_repo: isPr ? formValues.template_repo || null : null,
    upstream_base_branch: isPr ? (formValues.upstream_base_branch as string) || "main" : "main",
    pr_identification: prIdentification,
    pr_branch_convention: prBranchConvention,
    require_pr_open: isPr ? formValues.require_pr_open === true : false,
    ...(isForgejo ? { git_provider: "forgejo" } : {})
  };

  return {
    capabilities,
    selfReviewPayload,
    assignmentPayload,
    willCreateRepos,
    isForgejo
  };
}

/**
 * Pure normalization for the Edit Assignment save path (`edit/page.tsx`).
 *
 * Documented coercion rules (every coercion below exists for a DB constraint or runtime invariant;
 * untouched fields outside these rules are preserved as saved):
 *
 * 1. **Self-review extraction**: Extracts `selfReviewValues` ONLY when `selfReviewSettingFetched`
 *    is true and `values.eval_config !== undefined` (prevents silently disabling self-review if
 *    Save is clicked before the secondary settings query resolves). Always strips the four
 *    non-column self-review fields from `assignmentValues`.
 * 2. **Edit locks**: Pins `assignment_type` and `slug` to `saved` when present. When
 *    `hasSubmissions` is true on a code assignment, also pins `group_config`, `repo_mode`,
 *    `source_assignment_id`, and `submission_mode` to `saved` so structural modes cannot change
 *    under existing submissions.
 * 3. **Non-code assignments (`exam`, `quiz`, `survey`)**:
 *    - Coerces group fields to `individual` / `null` / `false` (DB trigger rejects grouped students
 *      on non-code submission RPCs).
 *    - Coerces `repo_mode = "none"`, `template_repo = null`, `source_assignment_id = null`,
 *      `has_autograder = false`, `protect_* = false/0`, `submission_mode = "push"`,
 *      `upstream_repo = null`, `pr_branch_convention = null`, `require_pr_open = false`
 *      (DB constraints `assignments_no_protection_when_no_repo`, `assignments_source_assignment_iff_fork`,
 *      and `assignments_coerce_has_autograder_trg`).
 *    - Coerces `allow_not_graded_submissions = false`, `show_leaderboard = false`,
 *      `enable_repo_analytics = false` (no git repo or Actions autograder; leaving stale `true`
 *      renders broken/empty leaderboard or Repo Analytics chrome).
 *    - For `exam`: coerces `max_late_tokens = 0`, `require_tokens_before_due_date = true`
 *      (paper exams are not submitted online by students).
 *    - Preserves untouched optional fields (`description`, `regrade_deadline`,
 *      `grader_pseudonymous_mode`, and any legacy `suggested_due_date` / `minutes_due_after_lab`).
 * 4. **Code no-repo modes (`none` / `no_submission`)**:
 *    - Coerces `protect_* = false/0`, `template_repo = null`, `has_autograder = false`,
 *      `source_assignment_id = null`, `submission_mode = "push"`, `upstream_repo = null`,
 *      `pr_branch_convention = null`, `require_pr_open = false`,
 *      `allow_not_graded_submissions = false`, `show_leaderboard = false`,
 *      `enable_repo_analytics = false`.
 *    - For `no_submission`: also coerces `max_late_tokens = 0`,
 *      `require_tokens_before_due_date = true` (students do not submit online).
 * 5. **Code repo-backed modes**:
 *    - Clears `source_assignment_id = null` unless `repo_mode === "fork_from_prior_assignment"`.
 *    - Forces `submission_mode = "push"` when `repo_mode` does not support forks (`template_only_staff`).
 *    - In `pr` mode: coerces `has_autograder = false`, `allow_not_graded_submissions = false`,
 *      `show_leaderboard = false`, syncs `upstream_repo = template_repo ?? null`, trims
 *      `pr_branch_convention`, and falls back `pr_identification` from `branch_convention` to
 *      `base_branch` when the convention regex is blank.
 *    - In `push` mode: clears `upstream_repo = null`, `pr_branch_convention = null`,
 *      `require_pr_open = false`; coerces `show_leaderboard = false` if `has_autograder === false`.
 *    - Moving `github -> forgejo` writes `protect_* = false/0` and `enable_repo_analytics = false`;
 *      assignments ALREADY saved on Forgejo preserve their stored values untouched (#1091).
 */
export function normalizeAssignmentEditPayload({
  values,
  saved,
  classId,
  selfReviewSettingId,
  selfReviewSettingFetched,
  hasSubmissions = false
}: {
  values: Record<string, unknown>;
  saved?: SavedAssignmentSnapshot | null;
  classId: string | number;
  selfReviewSettingId?: number;
  selfReviewSettingFetched: boolean;
  hasSubmissions?: boolean;
}): {
  assignmentValues: Record<string, unknown>;
  selfReviewValues: SelfReviewSavePayload | null;
  capabilities: AssignmentFormCapabilities;
  isForgejo: boolean;
} {
  const assignmentValues: Record<string, unknown> = { ...values };

  // 1. Capture self-review values only after the settings query has settled so an early Save
  // cannot silently overwrite existing self-review settings with disabled defaults.
  const selfReviewValues: SelfReviewSavePayload | null =
    selfReviewSettingId !== undefined && selfReviewSettingFetched && assignmentValues.eval_config !== undefined
      ? (() => {
          const isEnabled = assignmentValues.eval_config === "use_eval";
          return {
            enabled: isEnabled,
            deadline_offset: isEnabled
              ? ((assignmentValues.deadline_offset as number | null | undefined) ?? null)
              : null,
            allow_early: isEnabled ? ((assignmentValues.allow_early as boolean | null | undefined) ?? null) : null,
            release_at: isEnabled
              ? (assignmentValues.self_review_release_at as string | null | undefined) || null
              : null,
            class_id: classId
          };
        })()
      : null;

  assignmentValues.eval_config = undefined;
  assignmentValues.allow_early = undefined;
  assignmentValues.deadline_offset = undefined;
  assignmentValues.self_review_release_at = undefined;

  // 2. Enforce always-locked identity fields on edit.
  const effectiveTypeRaw = (saved?.assignment_type ?? assignmentValues.assignment_type) as string | undefined;
  const assignmentType = normalizeAssignmentType(effectiveTypeRaw);
  if (saved?.assignment_type !== undefined && saved.assignment_type !== null) {
    assignmentValues.assignment_type = saved.assignment_type;
  }
  if (saved?.slug !== undefined && saved.slug !== null && "slug" in assignmentValues) {
    assignmentValues.slug = saved.slug;
  }

  // Enforce post-submission structural locks on code assignments.
  if (hasSubmissions && assignmentType === "code" && saved) {
    if (saved.group_config !== undefined && saved.group_config !== null) {
      assignmentValues.group_config = saved.group_config;
    }
    if (saved.repo_mode !== undefined && saved.repo_mode !== null) {
      assignmentValues.repo_mode = saved.repo_mode;
    }
    if (saved.source_assignment_id !== undefined) {
      assignmentValues.source_assignment_id = saved.source_assignment_id;
    }
    if (saved.submission_mode !== undefined && saved.submission_mode !== null) {
      assignmentValues.submission_mode = saved.submission_mode;
    }
  }

  const isForgejo = ((assignmentValues.git_provider ?? saved?.git_provider) as string | undefined) === "forgejo";

  const capabilities = resolveAssignmentFormCapabilities({
    mode: "edit",
    assignmentType,
    repoMode: (assignmentValues.repo_mode ?? saved?.repo_mode) as string | undefined,
    submissionMode: (assignmentValues.submission_mode ?? saved?.submission_mode) as string | undefined,
    groupConfig: (assignmentValues.group_config ?? saved?.group_config) as string | undefined,
    gitProvider: isForgejo ? "forgejo" : "github",
    hasAutograder: (assignmentValues.has_autograder ?? saved?.has_autograder) as boolean | undefined,
    hasSubmissions,
    saved
  });

  // 3. Clear hidden fields that have no saved value (never overwrite a saved value: if a saved
  //    value exists, `sections.suggestedDueDate` / `sections.labDueDate` stays true in edit mode).
  if (!capabilities.sections.suggestedDueDate) {
    assignmentValues.suggested_due_date = null;
  }
  if (!capabilities.sections.labDueDate) {
    assignmentValues.minutes_due_after_lab = null;
  }

  // 4. Non-code assignment invariant coercions.
  if (!capabilities.isCode) {
    assignmentValues.group_config = "individual";
    assignmentValues.min_group_size = null;
    assignmentValues.max_group_size = null;
    assignmentValues.allow_student_formed_groups = false;
    assignmentValues.group_formation_deadline = null;
    assignmentValues.repo_mode = "none";
    assignmentValues.source_assignment_id = null;
    assignmentValues.template_repo = null;
    assignmentValues.has_autograder = false;
    assignmentValues.protect_block_force_push = false;
    assignmentValues.protect_require_pull_request = false;
    assignmentValues.protect_required_reviewers = 0;
    assignmentValues.submission_mode = "push";
    assignmentValues.upstream_repo = null;
    assignmentValues.pr_branch_convention = null;
    assignmentValues.require_pr_open = false;
    assignmentValues.allow_not_graded_submissions = false;
    assignmentValues.show_leaderboard = false;
    assignmentValues.enable_repo_analytics = false;
    if (capabilities.isPaperExam) {
      assignmentValues.max_late_tokens = 0;
      assignmentValues.require_tokens_before_due_date = true;
    }
  } else {
    // 4. Code no-repo modes (`none` / `no_submission`).
    if (capabilities.isNoRepo) {
      assignmentValues.protect_block_force_push = false;
      assignmentValues.protect_require_pull_request = false;
      assignmentValues.protect_required_reviewers = 0;
      assignmentValues.template_repo = null;
      assignmentValues.has_autograder = false;
      assignmentValues.source_assignment_id = null;
      assignmentValues.submission_mode = "push";
      assignmentValues.upstream_repo = null;
      assignmentValues.pr_branch_convention = null;
      assignmentValues.require_pr_open = false;
      assignmentValues.allow_not_graded_submissions = false;
      assignmentValues.show_leaderboard = false;
      assignmentValues.enable_repo_analytics = false;
      if (capabilities.isNoSubmission) {
        assignmentValues.max_late_tokens = 0;
        assignmentValues.require_tokens_before_due_date = true;
      }
    } else {
      // 5. Code repo-backed modes.
      if (assignmentValues.repo_mode !== "fork_from_prior_assignment") {
        assignmentValues.source_assignment_id = null;
      }
      // Moving to Forgejo (#1091) writes the settings the form shows off and disabled for it.
      // An assignment ALREADY saved on Forgejo preserves its stored values untouched.
      if (assignmentValues.git_provider === "forgejo" && saved?.git_provider !== "forgejo") {
        assignmentValues.protect_block_force_push = false;
        assignmentValues.protect_require_pull_request = false;
        assignmentValues.protect_required_reviewers = 0;
        assignmentValues.enable_repo_analytics = false;
      }
      // Enforce submission_mode consistency: template_only_staff cannot use PR mode.
      if (!capabilities.canUsePrSubmission && assignmentValues.submission_mode === "pr") {
        assignmentValues.submission_mode = "push";
      }
      if (assignmentValues.submission_mode === "pr") {
        assignmentValues.has_autograder = false;
        assignmentValues.allow_not_graded_submissions = false;
        assignmentValues.show_leaderboard = false;
        assignmentValues.upstream_repo = assignmentValues.template_repo ?? null;
        const convention = ((assignmentValues.pr_branch_convention as string | null | undefined) ?? "").trim();
        assignmentValues.pr_branch_convention = convention || null;
        if (assignmentValues.pr_identification === "branch_convention" && !convention) {
          assignmentValues.pr_identification = "base_branch";
        }
      } else {
        assignmentValues.upstream_repo = null;
        assignmentValues.pr_branch_convention = null;
        assignmentValues.require_pr_open = false;
        if (assignmentValues.has_autograder === false && "show_leaderboard" in assignmentValues) {
          assignmentValues.show_leaderboard = false;
        }
      }
    }
  }

  return {
    assignmentValues,
    selfReviewValues,
    capabilities,
    isForgejo
  };
}
