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
 * - `lib/assignmentKinds.ts` (the eight kinds the form offers, as combinations of the columns above)
 * - `app/course/[course_id]/manage/assignments/new/form.tsx` (visibility, validation, locking)
 * - `app/course/[course_id]/manage/assignments/new/page.tsx` (create payload normalization)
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
};

export const LOCK_REASONS = {
  assignmentTypeOnEdit: "Type cannot be changed after creation",
  slugOnEdit: "Slug cannot be changed when editing an assignment",
  submissionsLoading: "Checking whether this assignment has submissions…",
  submissionsCheckError: "Could not check whether this assignment has submissions, so this setting is locked.",
  groupConfigAfterSubmissions: "Can't change now that students have submitted.",
  repoModeAfterSubmissions: "Can't change now that students have submitted.",
  sourceAssignmentAfterSubmissions: "Can't change now that students have submitted.",
  submissionModeAfterSubmissions: "Can't change now that students have submitted.",
  sourceAssignmentWithHandout: "Can't change now that this assignment shares the prior assignment's handout.",
  autograderNoRepo:
    "The autograder runs as a GitHub Actions workflow in the student repository, so it is unavailable for assignments with no repository.",
  autograderPrMode:
    "Pull-request submissions are graded without GitHub Actions, so the autograder is unavailable in pull-request mode.",
  branchProtectionNoSubmission:
    "Branch protection is unavailable: this assignment has no repository and no student submission.",
  branchProtectionNoRepo: "Branch protection is unavailable when the assignment has no repository.",
  leaderboardRequiresAutograder: "Needs the autograder."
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

/** Whether a saved row names a handout. The database trims the name, so blank text doesn't count. */
export function hasHandout(saved: Pick<SavedHostValues, "template_repo"> | null | undefined): boolean {
  return !!saved?.template_repo?.trim();
}

/** The handout belongs to the prior assignment, and nothing moves this one to a different handout. */
function sharesPriorHandout(saved: SavedHostValues | null | undefined): boolean {
  return saved?.repo_mode === "fork_from_prior_assignment" && hasHandout(saved);
}

/**
 * Whether `repoMode` would trade the handout a saved assignment has for a different owner's. One
 * mode uses the prior assignment's handout and the others use the assignment's own, and nothing
 * moves an assignment from one to the other.
 */
export function swapsHandoutOwner(
  saved: SavedHostValues | null | undefined,
  repoMode: string | null | undefined
): boolean {
  if (!hasHandout(saved) || !repoMode || repoMode === "none" || repoMode === "no_submission") return false;
  return (saved?.repo_mode === "fork_from_prior_assignment") !== (repoMode === "fork_from_prior_assignment");
}

/** What `assignments_require_repo_source` reads besides the assignment row. */
export type RepoSourceContext = {
  /** The course's `github_org`. */
  githubOrg: string | null | undefined;
  /** The state of the assignment's handout row in `assignment_repo_setup`, if it has one. */
  handoutSetupState: string | null | undefined;
};

/**
 * Whether the handout for `repoMode` comes after the save, so that `assignments_require_repo_source`
 * lets an assignment without repositories switch to it after its release date. On GitHub the same
 * update queues the handout job (`enqueue_assignment_repo_setup_on_repo_mode_change`). On Forgejo
 * the Retry button on the setup panel creates the handout, and only for `template_only_staff`.
 */
export function handoutFollowsSave({
  saved,
  provider,
  repoMode,
  githubOrg,
  handoutSetupState
}: RepoSourceContext & {
  saved: (SavedHostValues & { skip_repo_setup?: boolean | null }) | null | undefined;
  /** The host the assignment is saved with. */
  provider: string | null | undefined;
  repoMode: string | null | undefined;
}): boolean {
  if (saved?.repo_mode !== "none" && saved?.repo_mode !== "no_submission") return false;
  if (handoutSetupState === "ready") return false;
  if (provider === "forgejo") return repoMode === "template_only_staff";
  return (
    (repoMode === "template_only_staff" || repoMode === "template_with_student_forks") &&
    !saved.skip_repo_setup &&
    !!githubOrg
  );
}

/**
 * Whether saving `next` would leave a released assignment with no handout to copy. Mirrors the
 * `assignments_require_repo_source` trigger, including its exceptions for an assignment that was
 * already released that way, so other settings on it can still be edited, and for a switch from no
 * repositories whose handout follows the save (`handoutFollowsSave`).
 */
export function releasesWithoutHandout({
  saved,
  assignmentType,
  repoMode,
  provider,
  githubOrg,
  handoutSetupState,
  release,
  now = new Date()
}: RepoSourceContext & {
  saved:
    | (SavedHostValues & {
        release_date?: string | null;
        source_assignment_id?: number | null;
        skip_repo_setup?: boolean | null;
      })
    | null
    | undefined;
  assignmentType: string | null | undefined;
  repoMode: string | null | undefined;
  provider: string | null | undefined;
  release: Date | null;
  now?: Date;
}): boolean {
  if (!saved || hasHandout(saved)) return false;
  if (normalizeAssignmentType(assignmentType) !== "code") return false;
  if (repoMode !== "template_only_staff" && repoMode !== "template_with_student_forks") return false;
  if (!release || release > now) return false;
  const wasReleased = !saved.release_date || new Date(saved.release_date) <= now;
  const lackedSource =
    saved.repo_mode === "template_only_staff" ||
    saved.repo_mode === "template_with_student_forks" ||
    (saved.repo_mode === "fork_from_prior_assignment" && !saved.source_assignment_id);
  if (wasReleased && lackedSource) return false;
  return !handoutFollowsSave({ saved, provider, repoMode, githubOrg, handoutSetupState });
}

/** Why students can't continue from `source`, or null when they can. */
export function priorAssignmentProblem({
  source,
  hasAutograder
}: {
  source: { title: string; template_repo?: string | null; has_autograder?: boolean | null };
  /** The autograder setting this assignment will be saved with. */
  hasAutograder: boolean;
}): string | null {
  if (!hasHandout(source)) {
    return `"${source.title}" doesn't have a handout yet, so students can't continue from it. Finish its setup first, or choose another assignment.`;
  }
  const sourceHasAutograder = source.has_autograder !== false;
  if (sourceHasAutograder !== hasAutograder) {
    return `"${source.title}" has the autograder ${sourceHasAutograder ? "on" : "off"}. Both assignments use the same handout, so this one needs the same setting.`;
  }
  return null;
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
      ? (resolvePostSubmissionLock(
          mode,
          hasSubmissions,
          input.submissionLockStatus,
          LOCK_REASONS.sourceAssignmentAfterSubmissions
        ) ?? (mode === "edit" && sharesPriorHandout(input.saved) ? LOCK_REASONS.sourceAssignmentWithHandout : null))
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
    hiddenFieldKeys
  };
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

/** A combination of settings that can't be saved, worded for the instructor. */
export class AssignmentConfigurationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AssignmentConfigurationError";
  }
}

/**
 * Checks the settings that decide where student repositories come from. Create and edit both call
 * this before they write anything. The database refuses the same combinations.
 */
export function assertAssignmentRepoSource(values: Record<string, unknown>): void {
  if (normalizeAssignmentType(values.assignment_type as string | undefined) !== "code") return;
  if (!values.repo_mode) {
    throw new AssignmentConfigurationError("Choose what students will turn in before saving.");
  }
  if (values.repo_mode === "fork_from_prior_assignment" && !values.source_assignment_id) {
    throw new AssignmentConfigurationError("Choose the prior assignment that students continue from.");
  }
}

/**
 * Clears every column the chosen kind of assignment doesn't use, in place. The create and edit save
 * paths both go through here (#1282), so the two can't drift apart on what a valid row looks like.
 * Rules 3 to 5 on `normalizeAssignmentEditPayload` document each group.
 */
export function applyAssignmentModeInvariants(
  assignmentValues: Record<string, unknown>,
  capabilities: AssignmentFormCapabilities,
  saved?: SavedAssignmentSnapshot | null
): void {
  // Quizzes, exams and surveys.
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
    // Code without a repository (`none` / `no_submission`).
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
      // Code with a repository.
      // The database only accepts 0 to 5 here, so a count left behind in the hidden field, or a
      // cleared one (NaN), must not reach it. A row already on Forgejo keeps what it has (#1091).
      if ("protect_required_reviewers" in assignmentValues && saved?.git_provider !== "forgejo") {
        const reviewers = Number(assignmentValues.protect_required_reviewers);
        assignmentValues.protect_required_reviewers =
          assignmentValues.protect_require_pull_request === true && reviewers > 0 ? reviewers : 0;
      }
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
}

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
  assertAssignmentRepoSource(formValues);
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
  const isPr = capabilities.isPrMode;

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
    template_repo: formValues.template_repo,
    submission_files: formValues.submission_files,
    assignment_type: capabilities.assignmentType,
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
    source_assignment_id: formValues.source_assignment_id || null,
    protect_block_force_push: formValues.protect_block_force_push !== false,
    protect_require_pull_request: formValues.protect_require_pull_request === true,
    protect_required_reviewers: Number(formValues.protect_required_reviewers || 0),
    submission_mode: capabilities.effectiveSubmissionMode,
    upstream_base_branch: isPr ? (formValues.upstream_base_branch as string) || "main" : "main",
    pr_identification: isPr ? (formValues.pr_identification as string | undefined) || "base_branch" : "base_branch",
    pr_branch_convention: formValues.pr_branch_convention,
    require_pr_open: formValues.require_pr_open === true,
    ...(isForgejo ? { git_provider: "forgejo" } : {})
  };
  applyAssignmentModeInvariants(assignmentPayload, capabilities);

  return {
    capabilities,
    selfReviewPayload,
    assignmentPayload,
    willCreateRepos,
    isForgejo
  };
}

/**
 * Columns the server fills in after the assignment is created. The edit form carries them along
 * because it loads the whole row, but has no field for them.
 */
const SERVER_MANAGED_COLUMNS = [
  "archived_at",
  "autograder_points",
  "created_at",
  "gradebook_column_id",
  "grading_rubric_id",
  "handout_url",
  "latest_template_sha",
  "meta_grading_rubric_id",
  "self_review_rubric_id",
  "self_review_setting_id",
  "skip_repo_setup",
  "student_repo_prefix",
  "template_repo",
  "updated_at",
  "upstream_repo"
] as const;

/**
 * The columns an edit should write: everything except server-managed columns this save didn't
 * change. A page opened before the handout finished setting up holds `template_repo: null`, and
 * writing that back would detach the handout created in the meantime. Switching to a kind without
 * repositories still clears the handout, whatever the page loaded with.
 */
export function assignmentColumnsToWrite(
  values: Record<string, unknown>,
  loaded: Record<string, unknown> | null | undefined
): Record<string, unknown> {
  const columns = { ...values };
  if (!loaded) return columns;
  const detachesHandout = columns.repo_mode === "none" || columns.repo_mode === "no_submission";
  for (const key of SERVER_MANAGED_COLUMNS) {
    if (detachesHandout && (key === "template_repo" || key === "upstream_repo")) continue;
    if (key in columns && (columns[key] ?? null) === (loaded[key] ?? null)) delete columns[key];
  }
  return columns;
}

/**
 * Pure normalization for the Edit Assignment save path (`edit/page.tsx`).
 *
 * Documented coercion rules (every coercion below exists for a DB constraint or runtime invariant;
 * untouched fields outside these rules are preserved as saved):
 *
 * 1. **Self-review extraction**: Extracts `selfReviewValues` ONLY when `selfReviewSettingFetched`
 *    (the settings row was actually read) is true and `values.eval_config !== undefined` (prevents silently disabling self-review if
 *    Save is clicked before the secondary settings query resolves). Always strips the four
 *    non-column self-review fields from `assignmentValues`.
 * 2. **Edit locks**: Pins `assignment_type` and `slug` to `saved` when present. When
 *    `hasSubmissions` is true on a code assignment, also pins `group_config`, `repo_mode`,
 *    `source_assignment_id`, and `submission_mode` to `saved` so structural modes cannot change
 *    under existing submissions. `source_assignment_id` is also pinned once the assignment shares
 *    the prior assignment's handout.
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
 *    - `protect_required_reviewers` is 0 unless pull requests are required, and when it is blank.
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
  if (sharesPriorHandout(saved) && assignmentValues.repo_mode === "fork_from_prior_assignment") {
    assignmentValues.source_assignment_id = saved?.source_assignment_id;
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

  // 4 and 5. Everything the chosen kind doesn't use, shared with the create path.
  applyAssignmentModeInvariants(assignmentValues, capabilities, saved);

  return {
    assignmentValues,
    selfReviewValues,
    capabilities,
    isForgejo
  };
}
