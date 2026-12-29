/**
 * The eight kinds of assignment an instructor chooses from on the New / Edit Assignment form (#1282).
 *
 * The database stores a kind as three columns: `assignment_type`, `repo_mode` and `submission_mode`.
 * The form used to expose those columns as independent controls, which made it easy to save a
 * groups-only assignment that still created repositories. A kind sets all three together, so only
 * combinations the rest of the system supports can be chosen.
 */
import {
  handoutFollowsSave,
  hasHandout,
  normalizeAssignmentType,
  swapsHandoutOwner,
  type AssignmentFormCapabilities,
  type RepoSourceContext
} from "@/lib/assignmentFormMatrix";
import {
  repoModeUnavailableReason,
  submissionModeUnavailableReason,
  type SavedHostValues
} from "@/lib/gitProviderOptions";

export type AssignmentKind = "handout" | "prior" | "pull_request" | "upload" | "quiz" | "exam" | "survey" | "nothing";

export type AssignmentKindColumns = {
  assignment_type?: string | null;
  repo_mode?: string | null;
  submission_mode?: string | null;
};

export const ASSIGNMENT_KINDS: readonly { kind: AssignmentKind; label: string; description: string }[] = [
  {
    kind: "handout",
    label: "Code from a handout",
    description: "Each student or group gets a repository made from your handout."
  },
  {
    kind: "prior",
    label: "Continue a prior assignment",
    description: "Each repository starts from the student's own earlier work."
  },
  {
    kind: "pull_request",
    label: "Pull request",
    description: "Students fork the handout and open a pull request."
  },
  { kind: "upload", label: "File upload", description: "Students upload files. No repository." },
  {
    kind: "quiz",
    label: "Online quiz or worksheet",
    description: "Students answer questions in Pawtograder."
  },
  {
    kind: "exam",
    label: "Paper exam or worksheet",
    description: "Students work on paper. You scan and grade it here."
  },
  { kind: "survey", label: "Survey", description: "A required survey. Completing it earns the credit." },
  {
    kind: "nothing",
    label: "Nothing to submit",
    description: "Groups or grades only. Staff enter grades with the rubric."
  }
];

export function assignmentKindLabel(kind: AssignmentKind): string {
  return ASSIGNMENT_KINDS.find((k) => k.kind === kind)!.label;
}

/**
 * The kind a row or a set of form values describes, or null when nothing has been chosen yet.
 * A code assignment without a `repo_mode` is "not chosen", never a silent `template_only_staff`.
 */
export function assignmentKindOf(columns: AssignmentKindColumns): AssignmentKind | null {
  if (!columns.assignment_type) return null;
  const type = normalizeAssignmentType(columns.assignment_type);
  if (type !== "code") return type;
  switch (columns.repo_mode) {
    case "template_only_staff":
      return "handout";
    case "template_with_student_forks":
      return columns.submission_mode === "pr" ? "pull_request" : "handout";
    case "fork_from_prior_assignment":
      return "prior";
    case "none":
      return "upload";
    case "no_submission":
      return "nothing";
    default:
      return null;
  }
}

/**
 * The columns to write when `kind` is chosen. Keeps a compatible choice already made (a visible
 * handout stays visible), and leaves the repository columns alone for quizzes, exams and surveys so
 * that switching back restores them. The save path writes `none` for those types.
 */
export function columnsForAssignmentKind(
  kind: AssignmentKind,
  current: AssignmentKindColumns
): { assignment_type: string; repo_mode?: string; submission_mode?: string } {
  switch (kind) {
    case "handout":
      return {
        assignment_type: "code",
        repo_mode:
          current.repo_mode === "template_with_student_forks" ? "template_with_student_forks" : "template_only_staff",
        submission_mode: "push"
      };
    case "prior":
      return {
        assignment_type: "code",
        repo_mode: "fork_from_prior_assignment",
        submission_mode:
          current.repo_mode === "fork_from_prior_assignment" && current.submission_mode === "pr" ? "pr" : "push"
      };
    case "pull_request":
      return { assignment_type: "code", repo_mode: "template_with_student_forks", submission_mode: "pr" };
    case "upload":
      return { assignment_type: "code", repo_mode: "none", submission_mode: "push" };
    case "nothing":
      return { assignment_type: "code", repo_mode: "no_submission", submission_mode: "push" };
    case "quiz":
    case "exam":
    case "survey":
      return { assignment_type: kind };
  }
}

const usesHandout = (mode: string | null | undefined) =>
  mode === "template_only_staff" || mode === "template_with_student_forks";

/** Why `kind` can't be chosen, or null when it can. The current kind is always available. */
export function assignmentKindUnavailableReason({
  kind,
  current,
  capabilities,
  provider,
  saved,
  examsEnabled,
  released,
  githubOrg,
  handoutSetupState
}: RepoSourceContext & {
  kind: AssignmentKind;
  current: AssignmentKindColumns;
  capabilities: Pick<AssignmentFormCapabilities, "mode" | "assignmentType" | "locks">;
  provider: string | null | undefined;
  saved: (SavedHostValues & { skip_repo_setup?: boolean | null }) | undefined;
  examsEnabled: boolean;
  /** Whether the release date on the form has passed. */
  released: boolean;
}): string | null {
  if (assignmentKindOf(current) === kind) return null;
  const target = columnsForAssignmentKind(kind, current);
  if (capabilities.mode === "edit") {
    if (target.assignment_type !== capabilities.assignmentType) return "Needs a new assignment.";
    if (capabilities.locks.repo_mode) return capabilities.locks.repo_mode;
    if (swapsHandoutOwner(saved, target.repo_mode)) {
      return "Needs a new assignment, because this one already has a handout.";
    }
    // Once the release date has passed, the database refuses a switch to a handout the assignment
    // doesn't have yet (assignments_require_repo_source), unless the handout follows the save. This
    // is stricter in one case: the database allows the switch from a released "Continue a prior
    // assignment" row with no prior assignment chosen, which only the API or CLI can produce.
    const startsUsingHandout = !usesHandout(saved?.repo_mode) && usesHandout(target.repo_mode);
    if (
      released &&
      startsUsingHandout &&
      !hasHandout(saved) &&
      !handoutFollowsSave({ saved, provider, repoMode: target.repo_mode, githubOrg, handoutSetupState })
    ) {
      return "Move the release date to the future first, so the handout can be created.";
    }
  }
  if (kind === "exam" && !examsEnabled) {
    return "Turn on Paper exams under Course Settings › Feature flags first.";
  }
  if (target.repo_mode) {
    const reason =
      repoModeUnavailableReason(provider, target.repo_mode, saved) ??
      (target.submission_mode ? submissionModeUnavailableReason(provider, target.submission_mode, saved) : null);
    if (reason) return reason;
  }
  return null;
}
