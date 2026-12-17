import type { HydratedRubric } from "@/utils/supabase/DatabaseTypes";
import Papa from "papaparse";

export type RubricCheckCommentType = "submission" | "file" | "artifact";

export type RubricCheckCommentRegrade = {
  regrade_request_id: number;
  status: string;
  initial_points: number | null;
  resolved_points: number | null;
  closed_points: number | null;
};

export type RubricCheckCommentApplication = {
  submission_id: number;
  submission_ordinal: number | null;
  is_active: boolean;
  student_or_group_name: string;
  is_group: boolean;
  submission_review_id: number | null;
  review_released: boolean;
  grader_profile_id: string | null;
  grader_name: string;
  grader_email: string | null;
  comment_id: number;
  comment_type: RubricCheckCommentType;
  file_name: string | null;
  line: number | null;
  artifact_name: string | null;
  points: number | null;
  comment_text: string;
  created_at: string;
  regrade_request?: RubricCheckCommentRegrade | null;
};

export type RubricCheckBareRegradeRequest = {
  regrade_request_id: number;
  submission_id: number;
  submission_ordinal: number | null;
  student_or_group_name: string;
  status: string;
  assignee_profile_id: string | null;
  assignee_name: string;
  assignee_email: string | null;
};

export type RubricCheckDeletionImpact = {
  check_id: number;
  check_name: string;
  check_points: number | null;
  criterion_id: number;
  criterion_name: string;
  part_id: number;
  part_name: string;
  submission_count: number;
  comment_count: number;
  released_submission_count: number;
  active_regrade_request_count: number;
  open_regrade_request_count?: number;
  escalated_regrade_request_count?: number;
  resolved_regrade_request_count?: number;
  closed_regrade_request_count?: number;
  bare_regrade_request_count: number;
  applications: RubricCheckCommentApplication[];
  bare_regrade_requests: RubricCheckBareRegradeRequest[];
};

export type RubricCheckDeletionPreview = {
  previewed_at: string;
  checks: RubricCheckDeletionImpact[];
  active_item_keys?: string[];
};

export type DeletedRubricChecksReport = {
  deleted_at: string;
  rubric_id: number;
  rubric_name: string;
  checks: RubricCheckDeletionImpact[];
};

export type RubricSaveWithReportResponse = {
  summary: string;
  deleted_checks_report: DeletedRubricChecksReport | null;
};

export type DeletionImpactTotals = {
  checkCount: number;
  distinctSubmissionCount: number;
  commentCount: number;
  releasedSubmissionCount: number;
  activeRegradeCount: number;
  openRegradeCount: number;
  escalatedRegradeCount: number;
  resolvedRegradeCount: number;
  closedRegradeCount: number;
  totalAffectedRegradeCount: number;
  bareRegradeCount: number;
  distinctGraderCount: number;
};

export type GraderFollowUpItem = {
  check_id: number;
  check_name: string;
  criterion_name: string;
  part_name: string;
  check_points: number | null;
  submission_id: number;
  submission_ordinal: number | null;
  is_active: boolean;
  student_or_group_name: string;
  review_released: boolean;
  comment_id: number;
  comment_type: RubricCheckCommentType;
  file_name: string | null;
  line: number | null;
  artifact_name: string | null;
  points: number | null;
  comment_text: string;
  regrade_request?: RubricCheckCommentRegrade | null;
};

export type GraderFollowUpGroup = {
  graderKey: string;
  grader_profile_id: string | null;
  grader_name: string;
  grader_email: string | null;
  distinctSubmissionCount: number;
  commentCount: number;
  releasedSubmissionCount: number;
  checkNames: string[];
  items: GraderFollowUpItem[];
};

/**
 * Returns existing positive DB rubric_check IDs present on `existingRubric` that are absent from
 * `nextRubric`. Catches direct check deletions, deleted criteria/parts, and YAML replacements.
 */
export function findRemovedRubricCheckIds(
  existingRubric: HydratedRubric | undefined,
  nextRubric: HydratedRubric
): number[] {
  if (!existingRubric || existingRubric.id <= 0) return [];

  const nextCheckIds = new Set<number>();
  for (const part of nextRubric.rubric_parts) {
    for (const crit of part.rubric_criteria) {
      for (const check of crit.rubric_checks) {
        if (check.id > 0) nextCheckIds.add(check.id);
      }
    }
  }

  const removed: number[] = [];
  const seen = new Set<number>();
  for (const part of existingRubric.rubric_parts) {
    for (const crit of part.rubric_criteria) {
      for (const check of crit.rubric_checks) {
        if (check.id > 0 && !nextCheckIds.has(check.id) && !seen.has(check.id)) {
          seen.add(check.id);
          removed.push(check.id);
        }
      }
    }
  }
  return removed;
}

/**
 * Returns the sorted, deduplicated set of active comment and bare-check regrade keys
 * (`submission:<id>`, `file:<id>`, `artifact:<id>`, `bare_regrade:<id>`) represented in a preview.
 * Sent back on confirmation so the RPC rejects stale previews even if a concurrent replacement
 * comment keeps the count unchanged.
 */
export function extractActiveItemKeys(preview: RubricCheckDeletionPreview): string[] {
  if (Array.isArray(preview.active_item_keys)) {
    return Array.from(new Set(preview.active_item_keys)).sort();
  }
  const keys = new Set<string>();
  for (const check of preview.checks) {
    for (const app of check.applications) {
      keys.add(`${app.comment_type}:${app.comment_id}`);
      if (app.regrade_request) {
        keys.add(`comment_regrade:${app.regrade_request.regrade_request_id}:${app.regrade_request.status}`);
      }
    }
    for (const req of check.bare_regrade_requests) {
      keys.add(`bare_regrade:${req.regrade_request_id}`);
    }
  }
  return Array.from(keys).sort();
}

export function computeDeletionTotals(checks: RubricCheckDeletionImpact[]): DeletionImpactTotals {
  const submissionIds = new Set<number>();
  const releasedSubmissionIds = new Set<number>();
  const graderKeys = new Set<string>();
  let commentCount = 0;
  let activeRegradeCount = 0;
  let openRegradeCount = 0;
  let escalatedRegradeCount = 0;
  let resolvedRegradeCount = 0;
  let closedRegradeCount = 0;
  let bareRegradeCount = 0;

  for (const check of checks) {
    commentCount += check.comment_count;
    activeRegradeCount += check.active_regrade_request_count;
    bareRegradeCount += check.bare_regrade_request_count;
    const bareEscalated = check.bare_regrade_requests.filter((r) => r.status === "escalated").length;
    const escalated = check.escalated_regrade_request_count ?? bareEscalated;
    const resolved = check.resolved_regrade_request_count ?? 0;
    const closed = check.closed_regrade_request_count ?? 0;
    // Newer RPC payloads provide split counts already deduplicated across comment-backed and bare
    // requests. Legacy RPC payloads already include bare requests inside active_regrade_request_count,
    // so take max(active, bare) rather than summing to avoid double-counting bare requests.
    const open =
      check.open_regrade_request_count !== undefined
        ? check.open_regrade_request_count
        : Math.max(0, Math.max(check.active_regrade_request_count, check.bare_regrade_request_count) - escalated);
    openRegradeCount += open;
    escalatedRegradeCount += escalated;
    resolvedRegradeCount += resolved;
    closedRegradeCount += closed;
    for (const app of check.applications) {
      submissionIds.add(app.submission_id);
      if (app.review_released) releasedSubmissionIds.add(app.submission_id);
      graderKeys.add(app.grader_profile_id ?? app.grader_name);
    }
    for (const req of check.bare_regrade_requests) {
      submissionIds.add(req.submission_id);
    }
  }

  return {
    checkCount: checks.length,
    distinctSubmissionCount: submissionIds.size,
    commentCount,
    releasedSubmissionCount: releasedSubmissionIds.size,
    activeRegradeCount,
    openRegradeCount,
    escalatedRegradeCount,
    resolvedRegradeCount,
    closedRegradeCount,
    totalAffectedRegradeCount: openRegradeCount + escalatedRegradeCount + resolvedRegradeCount + closedRegradeCount,
    bareRegradeCount,
    distinctGraderCount: graderKeys.size
  };
}

export function formatRegradeDecisionSummary(regrade: RubricCheckCommentRegrade): string {
  const statusLabel =
    regrade.status === "resolved"
      ? "Regrade resolved"
      : regrade.status === "escalated"
        ? "Regrade escalated"
        : regrade.status === "closed"
          ? "Regrade closed"
          : regrade.status === "opened"
            ? "Open regrade"
            : "Draft regrade";

  const finalPoints =
    regrade.status === "closed" && regrade.closed_points != null ? regrade.closed_points : regrade.resolved_points;
  if (regrade.initial_points != null && finalPoints != null) {
    const delta = Math.round((finalPoints - regrade.initial_points) * 1e6) / 1e6;
    if (delta !== 0) {
      const signed = delta > 0 ? `+${delta}` : `${delta}`;
      return `${statusLabel} (${signed} pts, ${regrade.initial_points} \u2192 ${finalPoints})`;
    }
  }
  return statusLabel;
}

export function groupDeletionsByGrader(checks: RubricCheckDeletionImpact[]): GraderFollowUpGroup[] {
  const byGrader = new Map<
    string,
    {
      grader_profile_id: string | null;
      grader_name: string;
      grader_email: string | null;
      submissionIds: Set<number>;
      releasedSubmissionIds: Set<number>;
      checkNames: Set<string>;
      items: GraderFollowUpItem[];
    }
  >();

  for (const check of checks) {
    for (const app of check.applications) {
      const key = app.grader_profile_id ?? `name:${app.grader_name}`;
      let entry = byGrader.get(key);
      if (!entry) {
        entry = {
          grader_profile_id: app.grader_profile_id,
          grader_name: app.grader_name,
          grader_email: app.grader_email,
          submissionIds: new Set(),
          releasedSubmissionIds: new Set(),
          checkNames: new Set(),
          items: []
        };
        byGrader.set(key, entry);
      }
      entry.submissionIds.add(app.submission_id);
      if (app.review_released) entry.releasedSubmissionIds.add(app.submission_id);
      entry.checkNames.add(check.check_name);
      entry.items.push({
        check_id: check.check_id,
        check_name: check.check_name,
        criterion_name: check.criterion_name,
        part_name: check.part_name,
        check_points: check.check_points,
        submission_id: app.submission_id,
        submission_ordinal: app.submission_ordinal,
        is_active: app.is_active,
        student_or_group_name: app.student_or_group_name,
        review_released: app.review_released,
        comment_id: app.comment_id,
        comment_type: app.comment_type,
        file_name: app.file_name,
        line: app.line,
        artifact_name: app.artifact_name,
        points: app.points,
        comment_text: app.comment_text,
        ...(app.regrade_request ? { regrade_request: app.regrade_request } : {})
      });
    }
  }

  return Array.from(byGrader.entries())
    .map(([graderKey, entry]) => ({
      graderKey,
      grader_profile_id: entry.grader_profile_id,
      grader_name: entry.grader_name,
      grader_email: entry.grader_email,
      distinctSubmissionCount: entry.submissionIds.size,
      commentCount: entry.items.length,
      releasedSubmissionCount: entry.releasedSubmissionIds.size,
      checkNames: Array.from(entry.checkNames),
      items: entry.items
    }))
    .sort(
      (a, b) => b.distinctSubmissionCount - a.distinctSubmissionCount || a.grader_name.localeCompare(b.grader_name)
    );
}

export function buildSubmissionHref(
  courseId: number | string,
  assignmentId: number | string,
  submissionId: number,
  origin?: string
): string {
  const path = `/course/${courseId}/assignments/${assignmentId}/submissions/${submissionId}`;
  if (!origin) return path;
  return `${origin.replace(/\/$/, "")}${path}`;
}

export function formatCommentLocation(
  app: Pick<RubricCheckCommentApplication, "comment_type" | "file_name" | "line" | "artifact_name">
): string {
  if (app.comment_type === "file") {
    const fileLabel = app.file_name || "file";
    return app.line != null ? `${fileLabel}:${app.line}` : fileLabel;
  }
  if (app.comment_type === "artifact") {
    return app.artifact_name ? `Artifact: ${app.artifact_name}` : "Artifact comment";
  }
  return "Submission comment";
}

export function formatGraderFollowUpMessage(
  group: GraderFollowUpGroup,
  context: {
    assignmentTitle?: string;
    rubricName: string;
    courseId: number | string;
    assignmentId: number | string;
    origin?: string;
  }
): string {
  const heading = context.assignmentTitle ? `${context.assignmentTitle} (${context.rubricName})` : context.rubricName;
  const lines: string[] = [
    `Hi ${group.grader_name},`,
    "",
    `The following rubric check(s) were removed from "${heading}", which removed ${group.commentCount} grading comment(s) you previously applied across ${group.distinctSubmissionCount} submission(s). Please review these submissions and update grading as needed:`,
    ""
  ];

  // Group items by submission so the grader sees one clean bullet per submission.
  const bySubmission = new Map<number, GraderFollowUpItem[]>();
  for (const item of group.items) {
    const list = bySubmission.get(item.submission_id) ?? [];
    list.push(item);
    bySubmission.set(item.submission_id, list);
  }

  for (const [submissionId, items] of bySubmission.entries()) {
    const first = items[0];
    const url = buildSubmissionHref(context.courseId, context.assignmentId, submissionId, context.origin);
    const ordinal = first.submission_ordinal != null ? ` (#${first.submission_ordinal})` : "";
    const releasedTag = items.some((i) => i.review_released) ? " [Released]" : "";
    const checkSummary = items
      .map((item) => {
        const pts = item.points != null ? ` (${item.points} pts)` : "";
        const regradeNote = item.regrade_request ? ` [${formatRegradeDecisionSummary(item.regrade_request)}]` : "";
        return `${item.check_name}${pts}${regradeNote}`;
      })
      .join(", ");
    lines.push(`- ${first.student_or_group_name}${ordinal}${releasedTag} \u2014 ${checkSummary}`);
    lines.push(`  ${url}`);
  }

  return lines.join("\n");
}

export function formatFullDeletionReportMarkdown(
  report: DeletedRubricChecksReport,
  context: {
    assignmentTitle?: string;
    courseId: number | string;
    assignmentId: number | string;
    origin?: string;
  }
): string {
  const totals = computeDeletionTotals(report.checks);
  const byGrader = groupDeletionsByGrader(report.checks);
  const title = context.assignmentTitle
    ? `${context.assignmentTitle} \u2014 ${report.rubric_name}`
    : report.rubric_name;

  const lines: string[] = [
    `# Deleted Rubric Checks Follow-Up Report`,
    ``,
    `- **Rubric:** ${title}`,
    `- **Deleted at:** ${report.deleted_at}`,
    `- **Summary:** ${totals.checkCount} rubric check(s) deleted, ${totals.commentCount} comment(s) removed across ${totals.distinctSubmissionCount} submission(s) (${totals.distinctGraderCount} grader(s)).`,
    ``
  ];

  if (totals.releasedSubmissionCount > 0) {
    lines.push(`> Note: ${totals.releasedSubmissionCount} affected submission(s) had already-released grades.`);
    lines.push(``);
  }
  if (totals.resolvedRegradeCount > 0 || totals.escalatedRegradeCount > 0 || totals.closedRegradeCount > 0) {
    const parts: string[] = [];
    if (totals.resolvedRegradeCount > 0) {
      parts.push(
        `${totals.resolvedRegradeCount} resolved regrade decision${totals.resolvedRegradeCount === 1 ? "" : "s"} undone`
      );
    }
    if (totals.closedRegradeCount > 0) {
      parts.push(
        `${totals.closedRegradeCount} closed regrade decision${totals.closedRegradeCount === 1 ? "" : "s"} undone`
      );
    }
    if (totals.escalatedRegradeCount > 0) {
      parts.push(
        `${totals.escalatedRegradeCount} escalated regrade request${totals.escalatedRegradeCount === 1 ? "" : "s"} affected`
      );
    }
    lines.push(`> Regrade impact: ${parts.join(", ")}.`);
    lines.push(``);
  }

  lines.push(`## Follow-Up by Grader`, ``);
  for (const group of byGrader) {
    const emailPart = group.grader_email ? ` <${group.grader_email}>` : "";
    lines.push(
      `### ${group.grader_name}${emailPart} (${group.distinctSubmissionCount} submission(s), ${group.commentCount} comment(s))`
    );
    lines.push(``);
    for (const item of group.items) {
      const url = buildSubmissionHref(context.courseId, context.assignmentId, item.submission_id, context.origin);
      const ordinal = item.submission_ordinal != null ? ` #${item.submission_ordinal}` : "";
      const releasedTag = item.review_released ? " **[Released]**" : "";
      const pts = item.points != null ? ` (${item.points} pts)` : "";
      const regradeNote = item.regrade_request ? ` [${formatRegradeDecisionSummary(item.regrade_request)}]` : "";
      const location = formatCommentLocation(item);
      lines.push(
        `- [${item.student_or_group_name}${ordinal}](${url})${releasedTag} \u2014 **${item.check_name}**${pts}${regradeNote} \u00b7 ${location}`
      );
    }
    lines.push(``);
  }

  lines.push(`## Deleted Rubric Checks`, ``);
  for (const check of report.checks) {
    lines.push(
      `- **${check.part_name} \u203a ${check.criterion_name} \u203a ${check.check_name}** (${check.check_points ?? 0} pts): ${check.submission_count} submission(s), ${check.comment_count} comment(s)`
    );
  }

  const allBareRegrades = report.checks.flatMap((check) => check.bare_regrade_requests.map((req) => ({ check, req })));
  if (allBareRegrades.length > 0) {
    lines.push(``, `## Affected Un-Applied Check Regrade Requests`, ``);
    for (const { check, req } of allBareRegrades) {
      const url = buildSubmissionHref(context.courseId, context.assignmentId, req.submission_id, context.origin);
      lines.push(
        `- [${req.student_or_group_name}](${url}) \u2014 **${check.check_name}** (status was \`${req.status}\`, assignee: ${req.assignee_name})`
      );
    }
  }

  return lines.join("\n");
}

export function formatDeletedChecksCsv(
  report: DeletedRubricChecksReport,
  context: {
    courseId: number | string;
    assignmentId: number | string;
    origin?: string;
  }
): string {
  const rows: Record<string, string | number | boolean>[] = [];

  for (const check of report.checks) {
    for (const app of check.applications) {
      rows.push({
        record_type: "deleted_comment",
        deleted_at: report.deleted_at,
        rubric_name: report.rubric_name,
        part_name: check.part_name,
        criterion_name: check.criterion_name,
        rubric_check_name: check.check_name,
        check_points: check.check_points ?? "",
        submission_id: app.submission_id,
        submission_ordinal: app.submission_ordinal ?? "",
        is_active_submission: app.is_active,
        student_or_group: app.student_or_group_name,
        review_released: app.review_released,
        grader_name: app.grader_name,
        grader_email: app.grader_email ?? "",
        comment_type: app.comment_type,
        location: formatCommentLocation(app),
        comment_points: app.points ?? "",
        comment_text: app.comment_text,
        regrade_request_id: app.regrade_request?.regrade_request_id ?? "",
        regrade_status: app.regrade_request?.status ?? "",
        regrade_assignee_name: "",
        regrade_assignee_email: "",
        submission_url: buildSubmissionHref(context.courseId, context.assignmentId, app.submission_id, context.origin)
      });
    }
    for (const req of check.bare_regrade_requests) {
      rows.push({
        record_type: "bare_regrade_request",
        deleted_at: report.deleted_at,
        rubric_name: report.rubric_name,
        part_name: check.part_name,
        criterion_name: check.criterion_name,
        rubric_check_name: check.check_name,
        check_points: check.check_points ?? "",
        submission_id: req.submission_id,
        submission_ordinal: req.submission_ordinal ?? "",
        is_active_submission: "",
        student_or_group: req.student_or_group_name,
        review_released: "",
        grader_name: "",
        grader_email: "",
        comment_type: "",
        location: "",
        comment_points: "",
        comment_text: "",
        regrade_request_id: req.regrade_request_id,
        regrade_status: req.status,
        regrade_assignee_name: req.assignee_name,
        regrade_assignee_email: req.assignee_email ?? "",
        submission_url: buildSubmissionHref(context.courseId, context.assignmentId, req.submission_id, context.origin)
      });
    }
  }

  return Papa.unparse(rows, { escapeFormulae: true });
}

export function parseRubricCheckDeletionPreview(raw: unknown): RubricCheckDeletionPreview {
  if (!raw || typeof raw !== "object") {
    return { previewed_at: new Date().toISOString(), checks: [], active_item_keys: [] };
  }
  const obj = raw as { previewed_at?: unknown; checks?: unknown; active_item_keys?: unknown };
  const checks = Array.isArray(obj.checks) ? (obj.checks as RubricCheckDeletionImpact[]) : [];
  const active_item_keys = Array.isArray(obj.active_item_keys)
    ? obj.active_item_keys.filter((k): k is string => typeof k === "string")
    : undefined;
  return {
    previewed_at: typeof obj.previewed_at === "string" ? obj.previewed_at : new Date().toISOString(),
    checks,
    ...(active_item_keys !== undefined ? { active_item_keys } : {})
  };
}

export function parseDeletedRubricChecksReport(raw: unknown): DeletedRubricChecksReport | null {
  if (!raw || typeof raw !== "object") return null;
  const obj = raw as {
    deleted_at?: unknown;
    rubric_id?: unknown;
    rubric_name?: unknown;
    checks?: unknown;
  };
  const checks = Array.isArray(obj.checks) ? (obj.checks as RubricCheckDeletionImpact[]) : [];
  if (checks.length === 0) return null;
  return {
    deleted_at: typeof obj.deleted_at === "string" ? obj.deleted_at : new Date().toISOString(),
    rubric_id: typeof obj.rubric_id === "number" ? obj.rubric_id : Number(obj.rubric_id ?? 0),
    rubric_name: typeof obj.rubric_name === "string" ? obj.rubric_name : "Rubric",
    checks
  };
}
