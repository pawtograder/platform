import { assignmentMissingRepoSource, showsStudentRepositories } from "@/lib/studentAssignmentRepositories";
import type { Assignment } from "@/utils/supabase/DatabaseTypes";

type RepoMode = Assignment["repo_mode"];

// Issue #969: a pull-request assignment that provisions student repositories hid the student's repository link
// and status on the assignment page, because the page gated ManageGroupWidget's repositories on !isPrMode.
describe("showsStudentRepositories", () => {
  const provisioning: RepoMode[] = ["template_only_staff", "template_with_student_forks", "fork_from_prior_assignment"];

  it.each(provisioning)("shows repositories for a code assignment in %s mode", (repo_mode) => {
    expect(showsStudentRepositories({ assignment_type: "code", repo_mode })).toBe(true);
  });

  it("does not look at submission_mode, so a PR-mode assignment with student repos shows them", () => {
    const prAssignment = {
      assignment_type: "code",
      repo_mode: "template_with_student_forks",
      submission_mode: "pr"
    } as const;
    expect(showsStudentRepositories(prAssignment)).toBe(true);
    expect(showsStudentRepositories({ ...prAssignment, repo_mode: "fork_from_prior_assignment" })).toBe(true);
  });

  it.each<RepoMode>(["none", "no_submission"])("hides repositories in %s mode", (repo_mode) => {
    expect(showsStudentRepositories({ assignment_type: "code", repo_mode })).toBe(false);
  });

  it("hides repositories for quizzes, exams and surveys", () => {
    for (const assignment_type of ["quiz", "exam", "survey"] as const) {
      expect(showsStudentRepositories({ assignment_type, repo_mode: "template_only_staff" })).toBe(false);
    }
  });

  it("treats a missing assignment_type as code", () => {
    expect(
      showsStudentRepositories({
        assignment_type: null as unknown as Assignment["assignment_type"],
        repo_mode: "template_only_staff"
      })
    ).toBe(true);
  });
});

describe("assignmentMissingRepoSource", () => {
  it("is false for a template mode with an owner/name template", () => {
    expect(
      assignmentMissingRepoSource({
        repo_mode: "template_only_staff",
        template_repo: "org/handout",
        source_assignment_id: null
      })
    ).toBe(false);
  });

  it("is true for a template mode with no template or a malformed one", () => {
    expect(
      assignmentMissingRepoSource({
        repo_mode: "template_with_student_forks",
        template_repo: null,
        source_assignment_id: null
      })
    ).toBe(true);
    expect(
      assignmentMissingRepoSource({
        repo_mode: "template_only_staff",
        template_repo: "handout",
        source_assignment_id: null
      })
    ).toBe(true);
  });

  it("does not require a template for fork_from_prior_assignment, only a source assignment", () => {
    expect(
      assignmentMissingRepoSource({
        repo_mode: "fork_from_prior_assignment",
        template_repo: null,
        source_assignment_id: 7
      })
    ).toBe(false);
    expect(
      assignmentMissingRepoSource({
        repo_mode: "fork_from_prior_assignment",
        template_repo: null,
        source_assignment_id: null
      })
    ).toBe(true);
  });

  it("is false for modes that never provision repositories", () => {
    expect(assignmentMissingRepoSource({ repo_mode: "none", template_repo: null, source_assignment_id: null })).toBe(
      false
    );
    expect(
      assignmentMissingRepoSource({ repo_mode: "no_submission", template_repo: null, source_assignment_id: null })
    ).toBe(false);
  });
});
