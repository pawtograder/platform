import { Database, Json } from "./SupabaseTypes.d.ts";

/** Extra data for grader result tests; matches GraderResultTestExtraData in utils/supabase/DatabaseTypes.d.ts */
export type GraderResultTestExtraData = {
  llm?: {
    prompt: string;
    result?: string;
    model?: string;
    account?: string;
    provider?: "openai" | "azure" | "anthropic" | "openrouter";
    temperature?: number;
    max_tokens?: number;
    rate_limit?: { cooldown?: number; assignment_total?: number; class_total?: number };
    type: "v1";
  };
  hide_score?: string;
  icon?: string;
  pyret_repl?: { initial_code?: string; initial_interactions?: string[]; repl_contents?: string };
};

export type Autograder = Database["public"]["Tables"]["autograder"]["Row"];
export type AutograderRegressionTest = Database["public"]["Tables"]["autograder_regression_test"]["Row"];
export type AutograderWithAssignments = Autograder & {
  assignments: Database["public"]["Tables"]["assignments"]["Row"];
};
export type OutputFormat = "text" | "markdown" | "ansi";

export type AssignmentGroup = Database["public"]["Tables"]["assignment_groups"]["Row"];
export type Notification = Database["public"]["Tables"]["notifications"]["Row"];

export type NotificationEnvelope = {
  type: string;
};

export type DiscussionThreadNotification = NotificationEnvelope & {
  type: "discussion_thread";
  action: "new_post" | "reply" | "marked_duplicate";
  new_comment_number?: number;
  new_comment_id?: number;
  root_thread_id: number;
  reply_author_profile_id?: string;
  teaser?: string;
  message_body?: string;
  thread_name?: string;
  reply_author_name?: string;
  topic_id?: number;
  notification_reason?: "topic_follow" | "thread_watch";
  duplicate_thread_id?: number;
  original_thread_subject?: string;
  duplicate_original_subject?: string;
  marked_by_user_id?: string;
  marked_by_name?: string;
  duplicate_thread_ordinal?: number;
};
export type OutputVisibility =
  | "hidden" // Never shown to students
  | "visible" // Always shown to students
  | "after_due_date" // Shown to students after the due date
  | "after_published"; // Shown to students after grades are published

export type AutograderFeedback = {
  score?: number;
  max_score?: number;
  output: {
    [key in OutputVisibility]?: {
      output: string;
      output_format?: OutputFormat;
    };
  };
  lint: {
    status: "pass" | "fail";
    output: string;
    output_format?: OutputFormat;
  };
  tests: {
    score?: number;
    max_score?: number;
    name: string;
    name_format?: OutputFormat;
    output: string;
    output_format?: OutputFormat;
    hidden_output?: string;
    hidden_output_format?: OutputFormat;
    part?: string;
    hide_until_released?: boolean;
    extra_data?: GraderResultTestExtraData;
    hidden_extra_data?: GraderResultTestExtraData;
  }[];
  artifacts?: {
    name: string;
    path: string; // Local path in the grader container
    data?: object;
  }[];
  annotations?: (FeedbackComment | FeedbackLineComment | FeedbackArtifactComment)[];
};
export type FeedbackComment = {
  author: {
    name: string;
    avatar_url: string;
    flair?: string;
    flair_color?: string;
  };
  message: string;
  points?: number;
  rubric_check_id?: number;
  released: boolean;
};
export type FeedbackLineComment = FeedbackComment & {
  line: number;
  file_name: string;
};
export type FeedbackArtifactComment = FeedbackComment & {
  artifact_name: string;
};
export type GradingScriptResult = {
  ret_code: number;
  output: string;
  execution_time: number;
  feedback: AutograderFeedback;
  grader_sha: string;
  action_ref: string;
  action_repository: string;
  regression_test_repo?: string;
  errors?: {
    name: string;
    data: Json;
    is_private: boolean;
  }[];
};
export type GradeResponse = {
  is_ok: boolean;
  message: string;
  details_url: string;
  artifacts?: {
    name: string;
    path: string;
    token: string;
  }[];
  supabase_url: string;
  supabase_anon_key: string;
};

export type SubmissionResponse = {
  grader_url: string;
  grader_sha: string;
  handout_notice?: {
    message: string;
    assignments: { id: number; title: string; slug?: string; class_name?: string; semester?: string }[];
  };
};
export type RegressionTestRunResponse = {
  regression_test_url: string;
  regression_test_sha: string;
};

export type AddEnrollmentRequest = {
  email: string;
  name: string;
  role: Database["public"]["Enums"]["app_role"];
  courseId: number;
  canvasId?: number;
  classSectionId?: number;
  notify?: boolean;
};

/** A GitHub org the App is currently installed on. */
export type GitHubOrg = {
  login: string;
  installationId: number;
};

/** Orgs the GitHub App is installed on, plus the URL to install it on a new org. */
export type ListGitHubOrgsResponse = {
  orgs: GitHubOrg[];
  installUrl: string;
};

/** A Discord server the bot is currently a member of. */
export type DiscordGuild = {
  id: string;
  name: string;
};

/**
 * Servers the Discord bot is in, plus the URL to add it to a new one.
 *
 * Admin-only: the bot is a single shared account, so this list spans every course on the
 * deployment. See discord-list-guilds.
 */
export type ListDiscordGuildsResponse = {
  guilds: DiscordGuild[];
  installUrl: string;
};

/** Request to (re)build the code-symbol index for a submission's source files. */
export type IndexSubmissionRequest = {
  submission_id: number;
};

/** Result of indexing: counts of files written to the index and files skipped (binary/unsupported). */
export type IndexSubmissionResponse = {
  indexed: number;
  skipped: number;
};

export type LiveMeetingForHelpRequestRequest = {
  courseId: number;
  helpRequestId: number;
};

export type LiveMeetingEndRequest = {
  courseId: number;
  helpRequestId: number;
};

export type AssignmentCreateAllReposRequest = {
  courseId: number;
  assignmentId: number;
  sync_permissions?: boolean;
};
export type ListReposRequest = {
  courseId: number;
  template_only?: boolean;
};

export type ListFilesRequest = {
  courseId: number;
  orgName: string;
  repoName: string;
  /** The repository's host. Omitted means GitHub. A Forgejo `orgName` must be the class's Forgejo org. */
  gitProvider?: "github" | "forgejo";
};
export type FileListing = {
  name: string;
  path: string;
  size: number;
  sha: string;
};

export type GetFileRequest = {
  courseId: number;
  orgName: string;
  repoName: string;
  path: string;
  /**
   * Skip the 15s delay + single retry the function otherwise performs on a 404. The interactive
   * editor sets this so opening a not-yet-created file (create-on-save) fails fast instead of
   * spinning for 15-30s. Callers racing fresh repo creation should leave it unset.
   */
  skipRetryOnNotFound?: boolean;
  /** The repository's host. Omitted means GitHub. A Forgejo `orgName` must be the class's Forgejo org. */
  gitProvider?: "github" | "forgejo";
};
export type WriteFileRequest = {
  courseId: number;
  orgName: string;
  repoName: string;
  path: string;
  content: string;
  message: string;
  /** Blob sha of the file being replaced. Omit to create a new file. */
  sha?: string;
  /** The repository's host. Omitted means GitHub. A Forgejo `orgName` must be the class's Forgejo org. */
  gitProvider?: "github" | "forgejo";
};
export type WriteFileResponse = {
  commit_sha?: string;
  content_sha?: string;
};
export type GithubRepoConfigureWebhookRequest = {
  assignment_id: number;
  new_repo: string;
  watch_type: "grader_solution" | "template_repo";
};

export type AssignmentGroupCreateRequest = {
  name: string;
  course_id: number;
  assignment_id: number;
  invitees: string[];
};

export type GenericResponse = {
  error?: {
    recoverable: boolean;
    message: string;
    details: string;
  };
};

export type GitHubMembershipStatus = {
  state: "active" | "pending" | "not_found" | "unknown";
  isMember: boolean;
  error?: string;
};

export type InstructorGitHubDiagnoseRequest = {
  action: "diagnose";
  courseId: number;
  userRoleId: number;
};

export type InstructorGitHubSyncRequest = {
  action: "sync";
  courseId: number;
  userRoleId: number;
};

export type InstructorGitHubUnlinkRequest = {
  action: "unlink";
  courseId: number;
  userRoleId: number;
};

export type GitHubLinkStatus = {
  courseId: number;
  userRoleId: number;
  userId: string;
  email: string | null;
  githubUsername: string | null;
  githubUserId: string | null;
  currentGithubUsername: string | null;
  usernameChanged: boolean;
  classOrg: string | null;
  studentTeamSlug: string | null;
  githubOrgConfirmed: boolean;
  lastGithubUserSync: string | null;
  orgMembership: GitHubMembershipStatus;
  teamMembership: GitHubMembershipStatus;
};

export type InstructorGitHubDiagnoseResponse = {
  status: GitHubLinkStatus;
};

export type InstructorGitHubSyncResponse = {
  message: string;
  status: GitHubLinkStatus;
};

export type InstructorGitHubUnlinkResponse = {
  message: string;
  removedFromOrg: boolean;
  unlinkedIdentity: boolean;
  status: GitHubLinkStatus;
};

export type AssignmentGroupJoinRequest = {
  assignment_group_id: number;
};
export type AssignmentGroupListUngroupedRequest = {
  course_id: number;
  assignment_id: number;
};
export type AssignmentGroupListUngroupedResponse = {
  profiles: Database["public"]["Tables"]["profiles"]["Row"][];
};

export type AssignmentGroupInstructorMoveStudentRequest = {
  new_assignment_group_id: number | null;
  old_assignment_group_id: number | null;
  profile_id: string;
  class_id: number;
};
export type AssignmentGroupCopyGroupsFromAssignmentRequest = {
  class_id: number;
  source_assignment_id: number;
  target_assignment_id: number;
};
export type RepositoryListCommitsRequest = {
  course_id: number;
  repo_name: string;
  page: number;
};
/** repository-head-info (#1278): the default branch heads that Manage Groups previews. Up to 100 repositories. */
export type RepositoryHeadInfoRequest = {
  course_id: number;
  assignment_id: number;
  repository_ids: number[];
};
/**
 * The head fields are null when the repository is empty or not created yet, or could not be read (`error`). A GitHub
 * repository that isn't ready is not looked up. A Forgejo one is: it is also not ready while new members wait for access.
 */
export type RepositoryHeadInfo = {
  repository_id: number;
  repository: string;
  git_provider: string;
  is_github_ready: boolean;
  default_branch: string | null;
  head_sha: string | null;
  /** The first line, up to 200 characters. Null, as the date is, when only these could not be read (`metadata_warning`). */
  head_commit_message: string | null;
  head_committed_at: string | null;
  /** False only when the head is known to hold nothing but the handout. */
  is_diverged_from_handout: boolean | null;
  metadata_warning: string | null;
  error: string | null;
};
/** In the order of `repository_ids`, without repeats. */
export type RepositoryHeadInfoResponse = { repositories: RepositoryHeadInfo[] };
/** workspace-open and workspace-status (#1222). Without repository_id, the caller's own or group repository. */
export type WorkspaceOpenRequest = {
  assignment_id: number;
  repository_id?: number;
};
/**
 * Where the student's Coder workspace is. `step` names the startup step, as in #1170's card:
 * `build` is the workspace build until the agent connects, `clone` the template's "Git Clone"
 * script, and `editor` its "Startup Script" (git identity and code-server) plus code-server's
 * health check.
 */
export type WorkspaceStep = "build" | "clone" | "editor";
export type WorkspaceOpenResponse = {
  /**
   * `restarting`: workspace-open is stopping the workspace to start it again, or found it already
   * being stopped; a status read starts it once the stop finishes, and it reads `starting` from then
   * on. Keep polling workspace-status while it reads `restarting`. `account_conflict`: the student's
   * Coder account can't be signed in to and staff have to remove it; `message` says so.
   * `credentials_unavailable`: the workspace couldn't be given a token for the repository or the commit email, so it wasn't started; `message` says whether to wait or retry.
   * `needs_github_link`: the student hasn't linked a GitHub account to Pawtograder yet; nothing was started.
   * `needs_org_invite`: the student hasn't accepted the course's GitHub organization invitation,
   * so GitHub wouldn't let them read their own repository; nothing was started.
   */
  status:
    | "not_started"
    | "starting"
    | "restarting"
    | "ready"
    | "failed"
    | "needs_linking"
    | "unavailable"
    | "account_conflict"
    | "credentials_unavailable"
    | "needs_github_link"
    | "needs_org_invite";
  step?: WorkspaceStep;
  message?: string;
  /** ready: VS Code. starting and failed: the workspace's Coder page. needs_linking: authenticate_url. */
  redirect_url?: string;
  /**
   * needs_linking: Coder's OIDC sign-in, which goes on to link the student's Git host account when
   * external auth is required, so a student with no Coder session ends up linked too.
   */
  authenticate_url?: string;
  /**
   * needs_linking: whether the step is signing in to Coder itself (`"coder"`) or linking a Git
   * provider in Coder (`"git_provider"`).
   */
  link_target?: "coder" | "git_provider";
  coder_user_id?: string;
  workspace_id?: string;
  workspace_name?: string;
  build?: { status: string; transition: string; error: string | null };
  agent?: { lifecycle_state: string; status: string } | null;
  failure?: { step: WorkspaceStep; script: string | null; exit_code: number | null; log_lines: string[] };
  /** When the cleanup job (#1223) deletes the workspace. */
  deletion_date?: string | null;
};
export type AutograderTriggerGradingWorkflowRequest = {
  repository: string;
  sha: string;
  class_id: number;
  // When true, a submission created from this trigger is marked is_staged=true
  // (deadline-extension regrade preview) instead of becoming the active submission.
  stage_only?: boolean;
  // With stage_only: the regrade review the instructor's page shows. The preview is refused when
  // that review was replaced or closed, so a page left open cannot grade into a newer review.
  regrade_batch_id?: number;
};
export type AutograderTriggerGradingWorkflowResponse = {
  message: string;
  repository_check_run_id: number;
};

export type AutograderRerunGraderRequest = {
  submission_ids: number[];
  class_id: number;
  grader_sha?: string;
  auto_promote?: boolean;
};

export type CheckRunStatus = {
  commit_author?: string;
  commit_date?: string;
  created_at?: string;
  created_by?: string;
  started_at?: string;
  completed_at?: string;
  conclusion?: string;
  submission_id?: number;
  requested_at?: string;
  workflow_triggered_at?: string;
  check_run_marked_in_progress_at?: string;
  workflow_run_id?: number;
  workflow_run_url?: string;
  workflow_run_stopped_at?: string;
  /**
   * Records which workflow run was allowed through the "dispatched before the autograder
   * was disabled" exception in autograder-create-submission. The exception is a property of
   * one in-flight run, not of the commit, so it is claimed once and then only honored for
   * the run that claimed it.
   */
  autograder_disabled_exception?: {
    run_id: string;
    run_attempt: string;
    claimed_at: string;
  };
};

export type AssignmentGroupInstructorCreateRequest = {
  name: string;
  course_id: number;
  assignment_id: number;
};

export type RepositoryCheckRun = Omit<Database["public"]["Tables"]["repository_check_runs"]["Row"], "status"> & {
  status: CheckRunStatus;
};

export type AssignmentCreateHandoutRepoRequest = {
  assignment_id: number;
  class_id: number;
  /** Optional override of the GitHub source template repository, in `owner/repo`
   * form. When omitted, the edge function falls back to its built-in
   * `pawtograder/template-assignment-handout`. Demo provisioning passes the
   * canned per-assignment handout repo here. */
  template_repo_override?: string;
};

export type AssignmentCreateHandoutRepoResponse = {
  repo_name: string;
  org_name: string;
};

export type AssignmentCreateSolutionRepoRequest = {
  assignment_id: number;
  class_id: number;
};

export type AssignmentCreateSolutionRepoResponse = {
  repo_name: string;
  org_name: string;
};

/** Bring the handout's grading workflow into line with `assignments.has_autograder`
 * after an instructor toggles the autograder on an existing assignment. */
export type AssignmentSyncAutograderWorkflowRequest = {
  assignment_id: number;
  class_id: number;
  /**
   * Reconcile the handout with the flag, without doing anything if it already agrees.
   *
   * Set by callers that suspect the repository disagrees with `has_autograder` but cannot tell
   * from the database — the case being assignments the PR-mode backfill in
   * 20260805170500 flipped to `false` while their handout still holds a live `grade.yml`. A
   * migration cannot edit GitHub, so those handouts are reconciled the next time someone saves
   * the assignment.
   *
   * The difference from an ordinary call: when there turns out to be nothing to change, this
   * skips the revision re-pin and the repository-sync queueing rather than performing them for
   * no reason. Without that, a caller which cannot detect the disagreement would have to run
   * those side effects on every save forever.
   */
  reconcile_only?: boolean;
};

export type AssignmentSyncAutograderWorkflowResponse = {
  /** What the sync did to `.github/workflows/grade.yml` in the handout repo. */
  action: "added" | "removed" | "unchanged";
  has_autograder: boolean;
  template_repo: string | null;
  /**
   * Other assignments sharing this handout that were brought to the same
   * `has_autograder` value. The workflow file belongs to the shared repo, so they
   * cannot disagree; callers should tell the instructor when this is non-empty,
   * since it changes assignments they did not explicitly edit.
   */
  realigned_assignments?: { id: number; title: string }[];
  /**
   * True when the handout-sync jobs for existing student repositories could NOT be queued.
   *
   * The handout itself is correct at this point, but existing student repositories still hold
   * the previous workflow state — so after an enable, `#submit` cannot run a workflow their
   * repo does not have yet, and after a disable their pushes keep burning Actions minutes.
   * Callers must tell the instructor to sync student repositories by hand; swallowing this
   * reported success over a state that only a manual sync repairs.
   */
  repo_sync_queue_failed?: boolean;
  /**
   * How many assignments in OTHER classes share this handout repository.
   *
   * The workflow change reaches them — the file and the revision pointer belong to the shared
   * repo — but their student repositories cannot be queued from here: queue_repository_syncs
   * requires instructor privileges in the repositories' own class and refuses a mixed-class
   * batch. Callers should tell the instructor that those classes need a manual sync.
   *
   * A COUNT rather than a list, deliberately: an instructor in this class is not authorized to
   * learn which assignments exist in another one.
   */
  unsynced_other_class_count?: number;
  /**
   * Set on a `reconcile_only` call that declined to park the handout's workflow because these
   * in-class assignments still use it. Naming them is safe — they are in the caller's own class,
   * unlike `unsynced_other_class_count`.
   *
   * The handout was NOT changed. Callers should tell the instructor, since the only resolution is
   * to give one of the assignments its own handout repository; until then the pull-request
   * assignment's forks keep a workflow that reports failing checks.
   */
  reconcile_blocked_by?: { id: number; title: string }[];
  /** Forgejo only: existing student repos that keep their old grade.yml; callers must warn the instructor. */
  forgejo_existing_repositories_unchanged?: number;
  /**
   * Forgejo only: `has_autograder` must stay as saved, but the handout's workflow hash or revision
   * was not recorded, or a commit's outcome could not be confirmed. Callers must offer a re-sync,
   * which repairs both.
   */
  forgejo_workflow_record_failed?: string;
  /** Forgejo only: a concurrent save of the opposite setting won, so `has_autograder` is its value, not the request's. */
  forgejo_superseded?: boolean;
};

export type AutograderCreateReposForStudentRequest = {
  user_id?: string; // Optional: if provided, use this user_id instead of JWT auth
  class_id?: number; // Optional: if provided, only create repos for this specific class
  assignment_id?: number; // Optional: if provided, only create repos for this specific assignment
  sync_all_permissions?: boolean; // Optional: if true, sync permissions for all existing repos
  /** When true with assignment_id, allow an individual test repo even for groups-only assignments (instructor Test Assignment). */
  for_test_assignment?: boolean;
  /** Optional override of the GitHub source template repository for the per-student repo, in
   * `owner/repo` form. Only honored when the caller is the edge-function secret or the service
   * role and `assignment_id` is set — demo provisioning uses this to seed each real-fleet
   * student with a canned submission repo instead of the empty handout. */
  template_repo_override?: string;
};

export type AssignmentDeleteRequest = {
  assignment_id: number;
  class_id: number;
};

export type AssignmentDeleteResponse = {
  message: string;
  github_cleanup_strategy?: "delete_synchronously" | "archive_asynchronously";
  github_repositories_total?: number;
  github_repositories_deleted?: number;
  github_repositories_queued_for_archive?: number;
  github_repositories_skipped?: number;
};

// Course Import SIS Types
export type CourseImportRequest = {
  term: string;
  mainCourseCode: string;
  labCourseCode?: string;
  existingClassId?: number; // ID of existing class to sync to instead of creating new one
};

export type ProcessedSection = {
  crn: number;
  sectionType: "class" | "lab";
  sectionName: string;
  meetingInfo: string;
  location: string;
  // Parsed meeting time fields for lab sections
  parsedMeetingTimes?: {
    startTime: string | null;
    endTime: string | null;
    dayOfWeek: Database["public"]["Enums"]["day_of_week"] | null;
  };
  instructors: Array<{
    sis_user_id: number;
    name: string;
    role: "instructor";
  }>;
  tas: Array<{
    sis_user_id: number;
    name: string;
    role: "grader";
  }>;
  students: Array<{
    sis_user_id: number;
    name: string;
    role: "student";
  }>;
};

export type CourseImportResponse = {
  success: boolean;
  courseInfo: {
    course: string;
    title: string;
    startDate: string;
    endDate: string;
    campus: string;
  };
  sections: ProcessedSection[];
  totalUsers: {
    instructors: number;
    graders: number;
    students: number;
  };
  enrollmentStatus: {
    instructors: {
      inSIS: number;
      inPawtograder: number;
      pendingInvitations: number;
      newInvitations: number;
    };
    graders: {
      inSIS: number;
      inPawtograder: number;
      pendingInvitations: number;
      newInvitations: number;
    };
    students: {
      inSIS: number;
      inPawtograder: number;
      pendingInvitations: number;
      newInvitations: number;
    };
  };
  existingClassId?: number | null; // ID of existing class if one was specified
};

// Invitation Creation Types
export type InvitationRequestItem = {
  sis_user_id: number;
  role: "student" | "grader" | "instructor";
  email?: string;
  name?: string;
  class_section_id?: number;
  lab_section_id?: number;
};

export type CreateInvitationRequest = {
  courseId: number;
  invitations: InvitationRequestItem[];
};

export type CreateInvitationResponse = {
  success: boolean;
  invitations: Array<{
    id: number;
    sis_user_id: number;
    role: string;
    email?: string;
    name?: string;
    status: string;
    created_at: string;
    class_section_id?: number;
    lab_section_id?: number;
  }>;
  errors?: Array<{
    sis_user_id: number;
    error: string;
  }>;
};

// ─── Rubric reference types (shared between cli/ and any Edge Function that
// imports/exports rubric YAML). Mirrors `YamlReference` in
// `utils/supabase/DatabaseTypes.d.ts`; kept duplicate-but-aligned because the
// frontend runs on Node and Edge Functions run on Deno.

export type YamlReference = {
  review_round?: string;
  part?: string;
  criterion?: string;
  check?: string;
  id?: number;
};

export type IndexedCheck = {
  checkId: number;
  checkName: string;
  partName: string;
  criterionName: string;
  reviewRound: string | null;
  rubricId: number;
  assignmentId: number;
  classId: number;
};

export type ResolveOutcome = { ok: true; target: IndexedCheck } | { ok: false; reason: string };

// Exam template extraction (proposed tree stored on exam_template_extraction_jobs.result)
export type ExamProposedQuestion = {
  client_id: string;
  parent_client_id?: string | null;
  level: 1 | 2 | 3;
  ordinal: number;
  label?: string;
  prompt?: string;
  answer_type?: string;
  choices?: unknown;
  points?: number;
};
export type ExamProposedRegion = {
  question_client_id?: string | null;
  kind: "answer" | "student_id" | "name";
  page_number: number;
  x: number;
  y: number;
  width: number;
  height: number;
};
export type ExamExtractTemplateResponse = {
  questions: ExamProposedQuestion[];
  regions: ExamProposedRegion[];
};

// ─── CBTF check-in desk (proctor-* edge functions) ────────────────────────────
// docs/cbtf-proctoring/adr-architecture.md. The external API shapes are in
// supabase/functions/_shared/cbtf/types.ts; these are what the browser sees.
// Responses carry student PII (photo, NUID, email, accommodations) and are
// sent with `Cache-Control: no-store`; see the EDGE_FUNCTIONS entries in
// lib/bugReport/privacy.ts.

export type ProctorCheckInMethod = "card_tap" | "manual_nuid" | "manual_email";

/**
 * How the proctor verified identity without a card tap. Required on a manual lookup and bound into
 * its verification tokens, so the check-in must send the same value.
 */
export type ProctorManualVerificationReason = "gov_photo_id" | "digital_husky_card" | "staff_override";

export type ProctorLookupStudentRequest =
  | { testing_center_id: number; method: "card_tap"; card_serial: string; location_id?: string }
  | {
      testing_center_id: number;
      method: "manual_nuid";
      nuid: string;
      manual_verification_reason: ProctorManualVerificationReason;
      location_id?: string;
    }
  | {
      testing_center_id: number;
      method: "manual_email";
      email: string;
      manual_verification_reason: ProctorManualVerificationReason;
      location_id?: string;
    };

export type ProctorCardStatus = "active" | "inactive" | "lost" | "expired" | "unknown";

/** The student as Khoury Admin reports them. */
export type ProctorStudent = {
  /** 9-digit zero-padded NUID. */
  nuid: string;
  email: string;
  first_name: string;
  last_name: string;
  preferred_name: string | null;
  /** Preferred (else first) name and last name. */
  display_name: string;
  /** null when Khoury omitted it (a manual lookup). */
  card_status: ProctorCardStatus | null;
  /**
   * `data:image/...;base64,...`, or null. Hold only in component state; never cache or log it.
   * Withheld (null, with `photo_withheld_no_reservation` on the response) when PrairieTest answered
   * and the student has no reservation at this center today.
   */
  photo_data_url: string | null;
  /** Khoury sent a photo that failed validation, so none is shown. */
  photo_rejected: boolean;
};

export type ProctorReservationStatus = "upcoming" | "checked_in" | "in_progress" | "completed" | "missed" | "unknown";

export type ProctorAccommodation = { abbreviation: string | null; name: string };
export type ProctorWarning = { code: string | null; message: string };

/** A PrairieTest reservation. Every field past `user_uin` is optional upstream and may be null. */
export type ProctorReservation = {
  id: string;
  session_start: string;
  session_end: string;
  status: ProctorReservationStatus;
  user_uid: string | null;
  user_uin: string | null;
  course_short_name: string | null;
  exam_name: string | null;
  session_id: string | null;
  session_status: string | null;
  location_id: string | null;
  location_name: string | null;
  user_name: string | null;
  exam_uuid: string | null;
  is_paper_exam: boolean | null;
  checked_in_at: string | null;
  allowed_duration_minutes: number | null;
  time_extension_perc: number | null;
  seat: string | null;
  seat_group_name: string | null;
  accommodations: ProctorAccommodation[] | null;
  proctor_instructions: string | null;
  can_check_in: boolean | null;
  can_undo_check_in: boolean | null;
  prairietest_session_url: string | null;
};

export type ProctorReservationClassification =
  | "eligible_now"
  | "wrong_location"
  | "too_early"
  | "already_checked_in"
  | "in_progress"
  | "completed"
  | "missed"
  | "identity_mismatch"
  | "session_ended"
  | "late_check_in_disabled"
  | "unknown_status";

export type ProctorReservationCandidate = {
  reservation: ProctorReservation;
  classification: ProctorReservationClassification;
  /** The classification from time, room and status alone, before the identity-mismatch guard. */
  schedule_classification: Exclude<ProctorReservationClassification, "identity_mismatch">;
  matched_on: "uin" | "uid";
  identity_mismatch: boolean;
  is_late_arrival: boolean;
  /** Negative once the session has started. */
  minutes_until_start: number;
  can_check_in: boolean;
  /**
   * Signed by proctor-lookup-student for an `eligible_now` candidate PrairieTest has not marked
   * `can_check_in: false` (null for any other), and required by proctor-check-in. Binds the
   * reservation, student, room filter, method, manual verification reason and proctor; expires
   * after 5 minutes. Opaque to the browser.
   */
  verification_token: string | null;
};

export type ProctorLookupWarningCode =
  | "card_not_active"
  | "photo_missing"
  | "photo_rejected"
  | "khoury_unavailable"
  | "prairietest_unavailable"
  | "no_reservation"
  | "identity_mismatch";

export type ProctorLookupStudentResponse = {
  testing_center_id: number;
  method: ProctorCheckInMethod;
  looked_up_at: string;
  location_id: string | null;
  /** For card_tap: a keyed hash of the serial, bound into each verification_token. Never the serial. */
  card_fingerprint: string | null;
  khoury_status: "found" | "card_not_found" | "student_not_found" | "invalid_serial" | "unavailable";
  khoury_unavailable: boolean;
  student: ProctorStudent | null;
  prairietest_status: "ok" | "unavailable" | "skipped";
  prairietest_unavailable: boolean;
  candidates: ProctorReservationCandidate[];
  /**
   * PrairieTest answered and the student has no reservation at this center today, so the photo was
   * withheld (`student.photo_data_url` is null).
   */
  photo_withheld_no_reservation: boolean;
  recommended_reservation_id: string | null;
  identity_mismatch: boolean;
  warnings: Array<{ code: ProctorLookupWarningCode; message: string }>;
};

export type ProctorCheckInRequest = {
  testing_center_id: number;
  reservation_id: string;
  method: ProctorCheckInMethod;
  /** A UUID per confirm click; a retry reuses it, so PrairieTest does not assign a second seat. */
  client_request_id: string;
  location_id?: string;
  /** Required for manual_nuid / manual_email, and must match the lookup's; omitted for card_tap. */
  manual_verification_reason?: ProctorManualVerificationReason;
  proctor_note?: string;
  /**
   * The candidate's `verification_token` from proctor-lookup-student. The audit row's student and
   * exam summary come from it, not from the browser.
   */
  verification_token: string;
};

export type ProctorCheckInReservation = {
  id: string;
  status: ProctorReservationStatus;
  session_id: string | null;
  checked_in_at: string | null;
  seat: string | null;
  is_paper_exam: boolean | null;
  can_undo_check_in: boolean | null;
  accommodations: ProctorAccommodation[] | null;
  time_extension_perc: number | null;
  proctor_instructions: string | null;
  prairietest_session_url: string | null;
};

/**
 * `success`: PrairieTest checked the student in. `rejected`: PrairieTest refused (error_code says
 * why, e.g. already_checked_in, exam_already_started). `error`: PrairieTest could not be reached;
 * check the student in from the PrairieTest window.
 */
export type ProctorWriteOutcome = "success" | "rejected" | "error";

export type ProctorCheckInResponse = {
  outcome: ProctorWriteOutcome;
  /** null if the audit row could not be written (see audit_logged). */
  event_id: number | null;
  audit_logged: boolean;
  error_code: string | null;
  message: string | null;
  already_checked_in: boolean;
  reservation: ProctorCheckInReservation | null;
  warnings: ProctorWarning[];
  prairietest_unavailable: boolean;
};

export type ProctorUndoCheckInRequest = {
  testing_center_id: number;
  reservation_id: string;
  client_request_id: string;
  reason: string;
};

export type ProctorUndoCheckInResponse = {
  outcome: ProctorWriteOutcome;
  event_id: number | null;
  audit_logged: boolean;
  error_code: string | null;
  message: string | null;
  reservation: {
    id: string;
    status: ProctorReservationStatus;
    seat: string | null;
    checked_in_at: string | null;
  } | null;
  warnings: ProctorWarning[];
  prairietest_unavailable: boolean;
};

/** Non-PII delta broadcast on `cbtf-center:<testing_center_id>` (event "broadcast"). */
export type ProctorCheckInBroadcast = {
  type: "check_in_event";
  event_id: number;
  action: "check_in" | "undo_check_in";
  prairietest_reservation_id: string;
  assigned_seat: string | null;
  created_at: string;
};

export type ProctorStaffLookupRequest = {
  testing_center_id: number;
  /** An exact email (case-insensitive) or an exact NUID. */
  query: string;
};

export type ProctorStaffLookupResponse = {
  user: { user_id: string; name: string | null; email: string | null; sis_user_id: number | null } | null;
  /** The user's existing staff row at this center, if any. */
  assignment: { role: "center_admin" | "proctor"; disabled: boolean } | null;
};
