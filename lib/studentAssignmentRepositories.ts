import { assignmentProvisionsRepositories } from "@/lib/groupNameValidation";
import type { Assignment } from "@/utils/supabase/DatabaseTypes";

type RepoDisplayAssignment = Pick<Assignment, "assignment_type" | "repo_mode">;

/**
 * Whether the student assignment page lists the student's (or group's) repositories and their status.
 *
 * Every code assignment whose repo_mode provisions repositories shows them, whatever its submission_mode: a
 * pull-request assignment still gives each student or group a repository to open the PR from (#969).
 */
export function showsStudentRepositories(assignment: RepoDisplayAssignment): boolean {
  return (assignment.assignment_type ?? "code") === "code" && assignmentProvisionsRepositories(assignment.repo_mode);
}

/**
 * Whether a repository-backed assignment lacks what its repo_mode creates student repositories from, so students
 * should be told no repository is coming. Mirrors public.assignment_has_repo_source(): the template modes need an
 * owner/name template_repo, fork_from_prior_assignment needs a source assignment (and has no template_repo).
 */
export function assignmentMissingRepoSource(
  assignment: Pick<Assignment, "repo_mode" | "template_repo" | "source_assignment_id">
): boolean {
  if (!assignmentProvisionsRepositories(assignment.repo_mode)) {
    return false;
  }
  if (assignment.repo_mode === "fork_from_prior_assignment") {
    return assignment.source_assignment_id == null;
  }
  return !assignment.template_repo || !assignment.template_repo.includes("/");
}
