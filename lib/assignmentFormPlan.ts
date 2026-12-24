/**
 * Plain-language descriptions of what the New / Edit Assignment form will do (#1282): the
 * "What will happen" timeline, and the one-line summaries shown on collapsed settings rows.
 * Pure functions, so the wording can be tested without rendering the form.
 */
import type { AssignmentFormCapabilities } from "@/lib/assignmentFormMatrix";
import type { AssignmentKind } from "@/lib/assignmentKinds";
import { parseZonedFormDate, toDateTimeLocalValue } from "@/lib/utils";

export type AssignmentPlanStep = { id: string; when: string; items: string[] };
export type AssignmentPlan = {
  steps: AssignmentPlanStep[];
  /** Work left for the instructor between saving and release. */
  todo: string[];
  /** Things an instructor might expect that this kind doesn't do. */
  notIncluded: string[];
};

export type AssignmentPlanValues = {
  slug?: string | null;
  total_points?: number | string | null;
  release_date?: string | null;
  due_date?: string | null;
  group_formation_deadline?: string | null;
  allow_student_formed_groups?: boolean | null;
  minutes_due_after_lab?: number | string | null;
  max_late_tokens?: number | string | null;
  deadline_offset?: number | string | null;
  self_review_release_at?: string | null;
};

function formDate(value: string | null | undefined, timeZone: string): Date | null {
  return parseZonedFormDate(toDateTimeLocalValue(value, timeZone), timeZone);
}

export function formatPlanDate(date: Date, timeZone: string): string {
  return new Intl.DateTimeFormat("en-US", {
    weekday: "short",
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
    timeZone
  }).format(date);
}

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

function repositoriesCreatedText(
  kind: AssignmentKind,
  capabilities: AssignmentFormCapabilities,
  studentCount: number | null
): string {
  if (kind === "prior") {
    // Students with no repository on the prior assignment are skipped, so this can't promise a count.
    const who = { individual: "student", groups: "group", both: "student or group" }[capabilities.effectiveGroupConfig];
    return `Creates a repository for each ${who} with earlier work to continue`;
  }
  if (capabilities.effectiveGroupConfig === "groups") return "Creates a repository for each group";
  if (capabilities.effectiveGroupConfig === "both") {
    return "Creates a repository for each group, and for each student without one";
  }
  return studentCount
    ? `Creates ${plural(studentCount, "student repository", "student repositories")}`
    : "Creates a repository for each student";
}

export function buildAssignmentPlan({
  kind,
  capabilities,
  values,
  timeZone,
  courseSlug,
  studentCount,
  createsSolutionRepo,
  missingGitHubOrg = false
}: {
  kind: AssignmentKind;
  capabilities: AssignmentFormCapabilities;
  values: AssignmentPlanValues;
  timeZone: string;
  courseSlug?: string | null;
  /** Active students, or null while the roster is loading. */
  studentCount: number | null;
  /** False for a Forgejo assignment in a course with no GitHub organization. */
  createsSolutionRepo: boolean;
  /** True when repositories go on GitHub but the course has no GitHub organization to hold them. */
  missingGitHubOrg?: boolean;
}): AssignmentPlan {
  const { isPaperExam, isNoSubmission } = capabilities;
  const isRepoBacked = capabilities.isRepoBacked && !missingGitHubOrg;
  const slug = values.slug?.trim();
  const repoName = (part: string) => (courseSlug && slug ? `${courseSlug}-${part}-${slug}` : null);

  const onSave: string[] = [];
  if (isRepoBacked) {
    if (kind === "prior") {
      onSave.push("Shares the prior assignment's handout");
    } else {
      onSave.push(repoName("handout") ? `Creates ${repoName("handout")}` : "Creates the handout repository");
    }
    if (createsSolutionRepo) {
      onSave.push(repoName("solution") ? `Creates ${repoName("solution")}` : "Creates the solution repository");
    }
  }
  const points = values.total_points;
  onSave.push(
    points === null || points === undefined || points === ""
      ? "Adds a gradebook column"
      : `Adds a gradebook column worth ${plural(Number(points), "point")}`
  );

  type Dated = AssignmentPlanStep & { at: number };
  const dated: Dated[] = [];
  const add = (id: string, date: Date | null, fallback: string, items: string[], undatedAt = 0) =>
    dated.push({
      id,
      when: date ? formatPlanDate(date, timeZone) : fallback,
      items,
      at: date ? date.getTime() : undatedAt
    });

  const groups = capabilities.sections.groupDetails;
  const studentsFormGroups = groups && values.allow_student_formed_groups === true;
  const onRelease = [
    isPaperExam ? "Students see the exam or worksheet" : "Students see the assignment",
    ...(studentsFormGroups ? ["Students can form groups"] : []),
    ...(isRepoBacked ? [repositoriesCreatedText(kind, capabilities, studentCount)] : [])
  ];
  add("release", formDate(values.release_date, timeZone), "On the release date", onRelease);

  const groupDeadline = groups ? formDate(values.group_formation_deadline, timeZone) : null;
  if (groupDeadline) add("groups", groupDeadline, "", ["Students can no longer change groups"]);

  const lateTokens = capabilities.sections.lateSubmissions ? Number(values.max_late_tokens || 0) : 0;
  const usesLab =
    capabilities.sections.labDueDate &&
    values.minutes_due_after_lab !== null &&
    values.minutes_due_after_lab !== undefined &&
    values.minutes_due_after_lab !== "";
  const onDue: string[] = [];
  if (isPaperExam) onDue.push("Students take the exam, or hand in the worksheet");
  else if (isNoSubmission) onDue.push("Due date shown on the course schedule");
  else {
    onDue.push(
      usesLab
        ? "Last day a lab meeting counts. Each section's work is due after its last lab before this"
        : "Submissions close"
    );
    if (lateTokens > 0) onDue.push(`Up to ${plural(lateTokens, "day")} later with late tokens`);
  }
  if (capabilities.sections.selfEvaluationDetails && !values.self_review_release_at) {
    onDue.push("Self-evaluation opens");
  }
  add("due", formDate(values.due_date, timeZone), "On the due date", onDue, Number.MAX_SAFE_INTEGER);

  if (capabilities.sections.selfEvaluationDetails && values.self_review_release_at) {
    add("self-evaluation", formDate(values.self_review_release_at, timeZone), "", ["Self-evaluation opens"]);
  }
  dated.sort((a, b) => a.at - b.at);

  const todo: string[] = [];
  if (capabilities.isRepoBacked && missingGitHubOrg) {
    todo.push(
      "Ask a Pawtograder admin to add a GitHub organization to this course. Until then, no repositories can be created"
    );
  }
  if (isRepoBacked && kind !== "prior") todo.push("Add starter code to the handout");
  if (capabilities.effectiveHasAutograder) todo.push("Set up the autograder tests");
  if (kind === "quiz") todo.push("Add the questions");
  if (kind === "exam") todo.push("Upload the pages students will write on");
  if (kind === "survey") todo.push("Create the survey and link it");
  if (kind !== "survey" && kind !== "quiz") todo.push("Write the rubric");

  const notIncluded: string[] = [];
  if (kind === "nothing") {
    notIncluded.push("No repositories are created, even when groups are published");
    notIncluded.push("Students have nothing to submit");
  } else if (kind === "upload") {
    notIncluded.push("No repositories are created");
  }

  return {
    steps: [
      { id: "save", when: "When you save", items: onSave },
      ...dated.map(({ id, when, items }) => ({ id, when, items }))
    ],
    todo,
    notIncluded
  };
}

export type AssignmentSettingsValues = {
  max_late_tokens?: number | string | null;
  require_tokens_before_due_date?: boolean | null;
  allow_not_graded_submissions?: boolean | null;
  protect_block_force_push?: boolean | null;
  protect_require_pull_request?: boolean | null;
  protect_required_reviewers?: number | string | null;
  deadline_offset?: number | string | null;
  regrade_deadline?: string | null;
  grader_pseudonymous_mode?: boolean | null;
  show_leaderboard?: boolean | null;
  enable_repo_analytics?: boolean | null;
  upstream_base_branch?: string | null;
  pr_identification?: string | null;
  require_pr_open?: boolean | null;
};

const sentences = (parts: (string | false | null | undefined)[]) => `${parts.filter(Boolean).join(". ")}.`;

export function lateWorkSummary(v: AssignmentSettingsValues, capabilities: AssignmentFormCapabilities): string {
  const max = Number(v.max_late_tokens || 0);
  return sentences([
    max > 0
      ? `Up to ${plural(max, "late token")}, ${
          v.require_tokens_before_due_date === false
            ? "applied automatically"
            : "applied by students before the due date"
        }`
      : "No late tokens",
    capabilities.sections.allowNotGradedSubmissions && v.allow_not_graded_submissions
      ? "Ungraded late submissions allowed"
      : null
  ]);
}

export function repositoriesSummary(capabilities: AssignmentFormCapabilities): string {
  return sentences([
    capabilities.effectiveRepoMode === "fork_from_prior_assignment"
      ? "Fork of the student's prior work"
      : capabilities.effectiveRepoMode === "template_with_student_forks"
        ? "Fork of the handout"
        : "Fresh copy of the handout",
    capabilities.effectiveHasAutograder ? "Autograder on" : "Autograder off",
    capabilities.gitProvider === "forgejo" ? "Forgejo" : "GitHub"
  ]);
}

export function groupsSummary(
  capabilities: AssignmentFormCapabilities,
  v: { min_group_size?: number | string | null; max_group_size?: number | string | null }
): string {
  if (capabilities.effectiveGroupConfig === "individual") return "Students work individually.";
  const size = v.min_group_size && v.max_group_size ? ` of ${v.min_group_size} to ${v.max_group_size}` : "";
  return capabilities.effectiveGroupConfig === "both"
    ? `Students work individually or in groups${size}.`
    : `Groups${size}.`;
}

export function branchRulesSummary(v: AssignmentSettingsValues, forceOff: boolean): string {
  if (forceOff) return "Not available on Forgejo.";
  const reviewers = Number(v.protect_required_reviewers || 0);
  return sentences([
    v.protect_block_force_push !== false ? "Force pushes blocked" : "Force pushes allowed",
    v.protect_require_pull_request
      ? `Pull requests required${reviewers > 0 ? `, with ${plural(reviewers, "review")}` : ""}`
      : "Pull requests not required"
  ]);
}

export function selfEvaluationSummary(
  v: AssignmentSettingsValues,
  capabilities: AssignmentFormCapabilities,
  ready: boolean
): string {
  if (!ready) return "Loading…";
  if (!capabilities.sections.selfEvaluationDetails) return "Off.";
  const hours = v.deadline_offset;
  return hours === null || hours === undefined || hours === ""
    ? "On."
    : `On, due ${plural(Number(hours), "hour")} after the assignment.`;
}

export function pullRequestSummary(v: AssignmentSettingsValues): string {
  const how =
    v.pr_identification === "branch_convention"
      ? "Found by branch name"
      : v.pr_identification === "manual"
        ? "Linked by hand"
        : "Found by base branch";
  return sentences([`Into ${v.upstream_base_branch?.trim() || "main"}`, how, v.require_pr_open && "Must stay open"]);
}

export function gradingOptionsSummary(
  v: AssignmentSettingsValues,
  capabilities: AssignmentFormCapabilities,
  timeZone: string
): string {
  const deadline = formDate(v.regrade_deadline, timeZone);
  return sentences([
    v.grader_pseudonymous_mode ? "Grader names hidden" : "Grader names shown",
    deadline ? `Regrade requests close ${formatPlanDate(deadline, timeZone)}` : "No regrade deadline",
    capabilities.sections.leaderboard &&
      (v.show_leaderboard && !capabilities.locks.show_leaderboard ? "Leaderboard on" : "Leaderboard off"),
    capabilities.sections.repoAnalytics &&
      v.enable_repo_analytics &&
      !capabilities.locks.enable_repo_analytics &&
      "Repository analytics on"
  ]);
}

/** What a changed due date means for students, or null when it hasn't changed. */
export function dueDateChange(
  savedDueDate: string | null | undefined,
  dueDate: string | null | undefined,
  timeZone: string
): { title: string; previous: string } | null {
  const before = formDate(savedDueDate, timeZone);
  const after = formDate(dueDate, timeZone);
  if (!before || !after) return null;
  // The input has minute precision, so a saved value with seconds isn't a change.
  const minutes = Math.round((after.getTime() - before.getTime()) / 60_000);
  if (minutes === 0) return null;
  const size = Math.abs(minutes);
  const amount =
    size % 1440 === 0
      ? plural(size / 1440, "day")
      : size % 60 === 0
        ? plural(size / 60, "hour")
        : plural(size, "minute");
  return {
    title: `The due date moves ${amount} ${minutes > 0 ? "later" : "earlier"}`,
    previous: formatPlanDate(before, timeZone)
  };
}
