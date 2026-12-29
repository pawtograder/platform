/**
 * Helpers for surfacing assignment-form validation errors on save. Kept separate
 * from the form component so the mapping/summary logic is unit-testable and can
 * be reused by the form's onInvalid handler.
 */

/** The collapsible rows under "Other settings". A row opens itself when a field inside it is invalid. */
export type AssignmentSettingsRowId =
  | "repositories"
  | "groups"
  | "pull_request"
  | "late"
  | "branch"
  | "self_evaluation"
  | "grading";

export const SETTINGS_ROW_FIELDS: Record<AssignmentSettingsRowId, readonly string[]> = {
  // The form sometimes shows these two as open cards instead. Opening the row then has no effect.
  repositories: ["git_provider", "repo_mode", "source_assignment_id", "submission_mode", "has_autograder"],
  groups: [
    "group_config",
    "min_group_size",
    "max_group_size",
    "allow_student_formed_groups",
    "group_formation_deadline"
  ],
  pull_request: ["upstream_base_branch", "pr_identification", "pr_branch_convention", "require_pr_open"],
  late: ["max_late_tokens", "require_tokens_before_due_date", "allow_not_graded_submissions"],
  branch: ["protect_block_force_push", "protect_require_pull_request", "protect_required_reviewers"],
  self_evaluation: ["eval_config", "deadline_offset", "allow_early", "self_review_release_at"],
  grading: ["regrade_deadline", "grader_pseudonymous_mode", "show_leaderboard", "enable_repo_analytics"]
};

// Names used in the "couldn't save" error toast. They match the labels on the form.
export const FIELD_LABELS: Record<string, string> = {
  title: "Title",
  slug: "Short name",
  total_points: "Points",
  release_date: "Release",
  suggested_due_date: "Suggested due",
  due_date: "Due",
  minutes_due_after_lab: "Minutes after lab ends",
  max_late_tokens: "Most late tokens per student",
  group_config: "How students work",
  min_group_size: "Smallest group",
  max_group_size: "Largest group",
  allow_student_formed_groups: "Who forms groups",
  group_formation_deadline: "Groups lock on",
  source_assignment_id: "Prior assignment",
  upstream_base_branch: "Base branch",
  pr_branch_convention: "Branch name pattern",
  protect_required_reviewers: "Reviews needed",
  eval_config: "Self-evaluation",
  deadline_offset: "Hours to finish the self-evaluation",
  regrade_deadline: "Regrade requests close",
  git_provider: "Repository host"
};

export type InvalidFieldsSummary = {
  /** Names of the invalid fields (falls back to the raw key). */
  names: string[];
  /** Settings rows that contain an invalid field and have to be opened to show it. */
  rows: AssignmentSettingsRowId[];
};

/** Summarize a set of invalid field keys for the toast and for opening the right rows. */
export function summarizeInvalidFields(keys: readonly string[]): InvalidFieldsSummary {
  return {
    names: keys.map((key) => FIELD_LABELS[key] ?? key),
    rows: (Object.keys(SETTINGS_ROW_FIELDS) as AssignmentSettingsRowId[]).filter((row) =>
      SETTINGS_ROW_FIELDS[row].some((field) => keys.includes(field))
    )
  };
}
