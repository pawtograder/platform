/**
 * CLI types - all interfaces and type aliases for the CLI edge function.
 * No `any` types - all derived from Database or explicitly defined.
 */

import type { Database } from "../_shared/SupabaseTypes.d.ts";

// ─── Database row types ─────────────────────────────────────────────────────

export type ClassRow = Database["public"]["Tables"]["classes"]["Row"];
export type AssignmentRow = Database["public"]["Tables"]["assignments"]["Row"];
export type RubricRow = Database["public"]["Tables"]["rubrics"]["Row"];
export type RubricPartRow = Database["public"]["Tables"]["rubric_parts"]["Row"];
export type RubricCriteriaRow = Database["public"]["Tables"]["rubric_criteria"]["Row"];
export type RubricCheckRow = Database["public"]["Tables"]["rubric_checks"]["Row"];
export type FlashcardDeckRow = Database["public"]["Tables"]["flashcard_decks"]["Row"];
export type FlashcardRow = Database["public"]["Tables"]["flashcards"]["Row"];
export type AutograderRow = Database["public"]["Tables"]["autograder"]["Row"];
export type SurveyRow = Database["public"]["Tables"]["surveys"]["Row"];

// ─── Nested rubric hierarchy (from select with relations) ─────────────────────

export interface RubricPartWithCriteria extends RubricPartRow {
  rubric_criteria: (RubricCriteriaRow & {
    rubric_checks: RubricCheckRow[];
  })[];
}

export interface RubricWithHierarchy extends RubricRow {
  rubric_parts: RubricPartWithCriteria[];
}

// ─── Rubric import/export structures ───────────────────────────────────────

import type { YamlReference } from "../_shared/FunctionTypes.d.ts";

/**
 * YAML reference entry on a rubric check. Re-exported here under the legacy
 * `YamlReferenceYml` name; the canonical declaration lives in
 * `_shared/FunctionTypes.d.ts` so any Edge Function can use it.
 */
export type YamlReferenceYml = YamlReference;

export interface RubricExportCheck {
  name: string;
  description: string | null;
  ordinal: number;
  points: number;
  is_annotation: boolean;
  is_comment_required: boolean;
  is_required: boolean;
  annotation_target: string | null;
  artifact: string | null;
  file: string | null;
  group: string | null;
  max_annotations: number | null;
  student_visibility: string;
  references?: YamlReferenceYml[];
}

export interface RubricExportCriteria {
  name: string;
  description: string | null;
  ordinal: number;
  total_points: number;
  is_additive: boolean;
  is_deduction_only: boolean;
  min_checks_per_submission: number | null;
  max_checks_per_submission: number | null;
  checks: RubricExportCheck[];
}

export interface RubricExportPart {
  name: string;
  description: string | null;
  ordinal: number;
  criteria: RubricExportCriteria[];
}

export interface RubricImportData {
  name: string;
  description?: string | null;
  cap_score_to_assignment_points?: boolean;
  is_private?: boolean;
  review_round?: string | null;
  parts: RubricImportPart[];
}

export interface RubricImportCheck {
  name: string;
  description?: string | null;
  ordinal?: number;
  points?: number;
  is_annotation?: boolean;
  is_comment_required?: boolean;
  is_required?: boolean;
  annotation_target?: string | null;
  artifact?: string | null;
  file?: string | null;
  group?: string | null;
  max_annotations?: number | null;
  student_visibility?: string;
  references?: YamlReferenceYml[];
}

export interface RubricImportCriteria {
  name: string;
  description?: string | null;
  ordinal?: number;
  total_points?: number;
  is_additive?: boolean;
  is_deduction_only?: boolean;
  min_checks_per_submission?: number | null;
  max_checks_per_submission?: number | null;
  checks: RubricImportCheck[];
}

export interface RubricImportPart {
  name: string;
  description?: string | null;
  ordinal?: number;
  criteria: RubricImportCriteria[];
}

// ─── Assignment copy types ──────────────────────────────────────────────────

export interface ScheduleItem {
  assignment_slug?: string;
  assignment_title?: string;
  release_date?: string;
  due_date?: string;
  /** Legacy CSV column; assignments no longer store a separate latest due — see copy merge rules in assignments copy handler */
  latest_due_date?: string;
}

export interface CopyStatus {
  assignmentCreated: boolean;
  selfReviewSettingsCopied: boolean;
  rubricsCopied: boolean;
  autograderConfigCopied: boolean;
  handoutRepoCreated: boolean;
  solutionRepoCreated: boolean;
  surveysCopied: boolean;
  /** The copy has no handout and its release date had passed, so it was left without a release date (#1282). */
  releaseDateCleared?: boolean;
  errors: { step: string; error: string }[];
}

/**
 * A (source → target) repo pair whose empty target repo has been provisioned
 * and verified reachable on GitHub. The local CLI client is responsible for
 * populating the target via SSH `git clone` + `rsync` + `git commit` + `git push`.
 */
export interface RepoCopyPair {
  kind: "handout" | "solution";
  source_repo: string;
  target_repo: string;
  assignment_id: number;
  assignment_slug: string | null;
}

export interface CopyResult {
  assignmentId: number;
  status: CopyStatus;
  wasExisting: boolean;
  repoCopyPairs: RepoCopyPair[];
}

export interface CopySpec {
  assignment: AssignmentRow;
  releaseDateOverride?: string;
  dueDateOverride?: string;
}

// ─── CLI request/response ────────────────────────────────────────────────────

export interface CLIRequest {
  command: string;
  params: Record<string, unknown>;
}

export interface CLIResponse {
  success: boolean;
  data?: unknown;
  error?: string;
}

// ─── Command parameter types ────────────────────────────────────────────────

export interface ClassesShowParams {
  identifier: string;
}

export interface AssignmentsListParams {
  class: string;
}

export interface AssignmentsShowParams {
  class: string;
  identifier: string;
}

export interface AssignmentsDeleteParams {
  class: string;
  identifier: string;
}

export interface AssignmentsCopyParams {
  source_class: string;
  target_class: string;
  assignment?: string;
  all?: boolean;
  schedule?: ScheduleItem[];
  dry_run?: boolean;
  skip_repos?: boolean;
  skip_rubrics?: boolean;
  skip_surveys?: boolean;
  /** When true, log detailed timing to edge function logs (or set CLI_ASSIGNMENTS_COPY_DEBUG) */
  debug?: boolean;
}

export interface SurveysCopyParams {
  source_class: string;
  target_class: string;
  survey?: string;
  all?: boolean;
  /** Target assignment (slug or id) — sets linkage; shifting uses offsets when source is linked */
  target_assignment?: string;
  dry_run?: boolean;
}

export interface RubricsListParams {
  class: string;
  assignment: string;
}

export interface RubricsExportParams {
  class: string;
  assignment: string;
  type?: "grading" | "self_review" | "meta";
  /** Omit ids so every row is created new on import (a template, not a round-trip). */
  strip_ids?: boolean;
}

export interface RubricsImportParams {
  class: string;
  assignment: string;
  type?: "grading" | "self_review" | "meta";
  rubric: RubricImportData;
  dry_run?: boolean;
}

export interface FlashcardsListParams {
  class: string;
}

export interface FlashcardsCopyParams {
  source_class: string;
  target_class: string;
  deck?: string;
  all?: boolean;
  dry_run?: boolean;
}

/** One file-level comment row sent to cli_import_submission_comments_batch */
export interface CliFileCommentRow {
  submission_id: number;
  file_name: string;
  line: number;
  comment: string;
  rubric_check_id?: number | null;
  points?: number | null;
  author: string;
}

export interface CliArtifactCommentRow {
  submission_id: number;
  artifact_name: string;
  comment: string;
  rubric_check_id?: number | null;
  points?: number | null;
  author: string;
}

export interface CliSubmissionCommentRow {
  submission_id: number;
  comment: string;
  rubric_check_id?: number | null;
  points?: number | null;
  author: string;
}

export interface ImportCommentsPayload {
  file_comments: CliFileCommentRow[];
  artifact_comments: CliArtifactCommentRow[];
  submission_comments: CliSubmissionCommentRow[];
  /** Submissions to include in sync delete scope (e.g. all students in batch file). */
  sync_submission_ids: number[];
}

export interface SubmissionsCommentsImportParams {
  class: string;
  assignment: string;
  payload: ImportCommentsPayload;
  mode: "import" | "sync";
  dry_run?: boolean;
}

export interface CliArtifactBlobRow {
  submission_id: number;
  name: string;
  data: { format: string; display: string };
  /** Base64-encoded file bytes */
  content_base64: string;
}

export interface SubmissionsArtifactsImportParams {
  class: string;
  assignment: string;
  artifacts: CliArtifactBlobRow[];
  overwrite?: boolean;
  dry_run?: boolean;
}

// ─── Repos (Edge metadata + local git via CLI client) ───────────────────────

export interface ReposListParams {
  class: string;
  assignment: string;
}

export interface ReposSyncGradeWorkflowContextParams {
  class: string;
  assignment: string;
}

export interface ReposCrossAssignmentCopyContextParams {
  class: string;
  source_assignment: string;
  target_assignment: string;
}

export interface ReposListRepositoryRow {
  id: number;
  repository: string;
  profile_id: string | null;
  assignment_group_id: number | null;
}

export interface ReposListData {
  class: { id: number; slug: string; name: string };
  assignment: {
    id: number;
    slug: string;
    title: string;
    template_repo: string | null;
  };
  repositories: ReposListRepositoryRow[];
}

export interface ReposSyncGradeWorkflowContextData {
  assignment_id: number;
  class_id: number;
  assignment_title: string;
  template_repo: string;
  /** UTF-8 `.github/workflows/grade.yml` from template_repo @ default branch, base64-encoded */
  grade_yml_base64: string;
  /** Git blob SHA of that file from the GitHub Contents API (for commit messages) */
  grade_yml_blob_sha: string | null;
  repositories: ReposListRepositoryRow[];
}

export interface ReposCrossAssignmentCopyPair {
  source_repository: string;
  target_repository: string;
  profile_id: string;
  assignment_group_id: number | null;
  /** True when now is strictly after calculate_final_due_date for the source assignment */
  eligible_for_copy: boolean;
  final_due_iso: string;
}

export interface ReposCrossAssignmentCopyContextData {
  source_assignment_id: number;
  target_assignment_id: number;
  class_id: number;
  source_assignment_title: string;
  target_assignment_title: string;
  pairs: ReposCrossAssignmentCopyPair[];
  errors: { source_repository: string; reason: string }[];
}
