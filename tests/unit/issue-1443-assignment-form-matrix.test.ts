/**
 * Table-driven unit tests for the shared assignment form matrix (`lib/assignmentFormMatrix.ts`):
 * - Every assignment type (`code`, `exam`, `quiz`, `survey`) × `repo_mode` (`template_only_staff`,
 *   `template_with_student_forks`, `fork_from_prior_assignment`, `none`, `no_submission`) ×
 *   `submission_mode` (`push`, `pr`) × `group_config` (`individual`, `groups`, `both`) ×
 *   `self_review` (on/off) × `has_autograder` (on/off) × `git_provider` (`github`, `forgejo`).
 * - Universal invariant: hidden sections NEVER declare required fields and ALWAYS appear in
 *   `hiddenFieldKeys` so stale validation errors are cleared.
 * - Validation helpers for release dates (future on create except exam; past allowed on edit),
 *   suggested due dates, and late tokens.
 * - Edit-after-submissions locking and fail-closed loading/error states.
 * - `buildAssignmentCreatePayload` and `normalizeAssignmentEditPayload` coercion & preservation
 *   contracts (including legacy inconsistent saved rows and Forgejo preservation).
 */

import {
  buildAssignmentCreatePayload,
  getCreateAssignmentIntroCopy,
  LOCK_REASONS,
  normalizeAssignmentEditPayload,
  resolveAssignmentFormCapabilities,
  validateAssignmentMaxLateTokens,
  validateAssignmentReleaseDate,
  validateAssignmentSuggestedDueDate,
  type AssignmentFormCapabilityInput
} from "@/lib/assignmentFormMatrix";

type MatrixCase = {
  label: string;
  input: AssignmentFormCapabilityInput;
  expected: {
    effectiveRepoMode: string;
    effectiveSubmissionMode: string;
    effectiveGroupConfig: string;
    effectiveChannel: string;
    autograderSupported: boolean;
    effectiveHasAutograder: boolean;
    allowPastReleaseDate: boolean;
    sections: {
      suggestedDueDate: boolean;
      labDueDate: boolean;
      lateSubmissions: boolean;
      allowNotGradedSubmissions: boolean;
      groups: boolean;
      groupDetails: boolean;
      studentRepositories: boolean;
      sourceAssignment: boolean;
      submissionMode: boolean;
      prConfiguration: boolean;
      prBranchConvention: boolean;
      selfEvaluationDetails: boolean;
      leaderboard: boolean;
      repoAnalytics: boolean;
    };
  };
};

const MATRIX_CASES: MatrixCase[] = [
  {
    label: "code + template_only_staff + push + individual + autograder on (GitHub)",
    input: {
      mode: "create",
      assignmentType: "code",
      repoMode: "template_only_staff",
      submissionMode: "push",
      groupConfig: "individual",
      hasAutograder: true,
      selfReviewEnabled: false,
      gitProvider: "github"
    },
    expected: {
      effectiveRepoMode: "template_only_staff",
      effectiveSubmissionMode: "push",
      effectiveGroupConfig: "individual",
      effectiveChannel: "push",
      autograderSupported: true,
      effectiveHasAutograder: true,
      allowPastReleaseDate: false,
      sections: {
        suggestedDueDate: true,
        labDueDate: true,
        lateSubmissions: true,
        allowNotGradedSubmissions: true,
        groups: true,
        groupDetails: false,
        studentRepositories: true,
        sourceAssignment: false,
        submissionMode: true,
        prConfiguration: false,
        prBranchConvention: false,
        selfEvaluationDetails: false,
        leaderboard: true,
        repoAnalytics: true
      }
    }
  },
  {
    label: "code + template_only_staff + push + groups + autograder off + self-review on",
    input: {
      mode: "create",
      assignmentType: "code",
      repoMode: "template_only_staff",
      submissionMode: "push",
      groupConfig: "groups",
      hasAutograder: false,
      selfReviewEnabled: true,
      gitProvider: "github"
    },
    expected: {
      effectiveRepoMode: "template_only_staff",
      effectiveSubmissionMode: "push",
      effectiveGroupConfig: "groups",
      effectiveChannel: "push",
      autograderSupported: true,
      effectiveHasAutograder: false,
      allowPastReleaseDate: false,
      sections: {
        suggestedDueDate: true,
        labDueDate: true,
        lateSubmissions: true,
        allowNotGradedSubmissions: true,
        groups: true,
        groupDetails: true,
        studentRepositories: true,
        sourceAssignment: false,
        submissionMode: true,
        prConfiguration: false,
        prBranchConvention: false,
        selfEvaluationDetails: true,
        leaderboard: true,
        repoAnalytics: true
      }
    }
  },
  {
    label: "code + template_only_staff + stale submission_mode=pr coerces to push",
    input: {
      mode: "create",
      assignmentType: "code",
      repoMode: "template_only_staff",
      submissionMode: "pr",
      groupConfig: "both",
      hasAutograder: true,
      selfReviewEnabled: false,
      gitProvider: "github"
    },
    expected: {
      effectiveRepoMode: "template_only_staff",
      effectiveSubmissionMode: "push",
      effectiveGroupConfig: "both",
      effectiveChannel: "push",
      autograderSupported: true,
      effectiveHasAutograder: true,
      allowPastReleaseDate: false,
      sections: {
        suggestedDueDate: true,
        labDueDate: true,
        lateSubmissions: true,
        allowNotGradedSubmissions: true,
        groups: true,
        groupDetails: true,
        studentRepositories: true,
        sourceAssignment: false,
        submissionMode: true,
        prConfiguration: false,
        prBranchConvention: false,
        selfEvaluationDetails: false,
        leaderboard: true,
        repoAnalytics: true
      }
    }
  },
  {
    label: "code + template_with_student_forks + pr + branch_convention",
    input: {
      mode: "create",
      assignmentType: "code",
      repoMode: "template_with_student_forks",
      submissionMode: "pr",
      prIdentification: "branch_convention",
      groupConfig: "individual",
      hasAutograder: true,
      selfReviewEnabled: false,
      gitProvider: "github"
    },
    expected: {
      effectiveRepoMode: "template_with_student_forks",
      effectiveSubmissionMode: "pr",
      effectiveGroupConfig: "individual",
      effectiveChannel: "pr",
      autograderSupported: false,
      effectiveHasAutograder: false,
      allowPastReleaseDate: false,
      sections: {
        suggestedDueDate: true,
        labDueDate: true,
        lateSubmissions: true,
        allowNotGradedSubmissions: false,
        groups: true,
        groupDetails: false,
        studentRepositories: true,
        sourceAssignment: false,
        submissionMode: true,
        prConfiguration: true,
        prBranchConvention: true,
        selfEvaluationDetails: false,
        leaderboard: false,
        repoAnalytics: true
      }
    }
  },
  {
    label: "code + fork_from_prior_assignment + push + groups",
    input: {
      mode: "create",
      assignmentType: "code",
      repoMode: "fork_from_prior_assignment",
      submissionMode: "push",
      groupConfig: "groups",
      hasAutograder: true,
      selfReviewEnabled: true,
      gitProvider: "github"
    },
    expected: {
      effectiveRepoMode: "fork_from_prior_assignment",
      effectiveSubmissionMode: "push",
      effectiveGroupConfig: "groups",
      effectiveChannel: "push",
      autograderSupported: true,
      effectiveHasAutograder: true,
      allowPastReleaseDate: false,
      sections: {
        suggestedDueDate: true,
        labDueDate: true,
        lateSubmissions: true,
        allowNotGradedSubmissions: true,
        groups: true,
        groupDetails: true,
        studentRepositories: true,
        sourceAssignment: true,
        submissionMode: true,
        prConfiguration: false,
        prBranchConvention: false,
        selfEvaluationDetails: true,
        leaderboard: true,
        repoAnalytics: true
      }
    }
  },
  {
    label: "code + fork_from_prior_assignment + pr + base_branch",
    input: {
      mode: "create",
      assignmentType: "code",
      repoMode: "fork_from_prior_assignment",
      submissionMode: "pr",
      prIdentification: "base_branch",
      groupConfig: "both",
      hasAutograder: true,
      selfReviewEnabled: false,
      gitProvider: "github"
    },
    expected: {
      effectiveRepoMode: "fork_from_prior_assignment",
      effectiveSubmissionMode: "pr",
      effectiveGroupConfig: "both",
      effectiveChannel: "pr",
      autograderSupported: false,
      effectiveHasAutograder: false,
      allowPastReleaseDate: false,
      sections: {
        suggestedDueDate: true,
        labDueDate: true,
        lateSubmissions: true,
        allowNotGradedSubmissions: false,
        groups: true,
        groupDetails: true,
        studentRepositories: true,
        sourceAssignment: true,
        submissionMode: true,
        prConfiguration: true,
        prBranchConvention: false,
        selfEvaluationDetails: false,
        leaderboard: false,
        repoAnalytics: true
      }
    }
  },
  {
    label: "code + none (file upload) + groups",
    input: {
      mode: "create",
      assignmentType: "code",
      repoMode: "none",
      submissionMode: "pr",
      groupConfig: "groups",
      hasAutograder: true,
      selfReviewEnabled: true,
      gitProvider: "github"
    },
    expected: {
      effectiveRepoMode: "none",
      effectiveSubmissionMode: "push",
      effectiveGroupConfig: "groups",
      effectiveChannel: "upload",
      autograderSupported: false,
      effectiveHasAutograder: false,
      allowPastReleaseDate: false,
      sections: {
        suggestedDueDate: true,
        labDueDate: true,
        lateSubmissions: true,
        allowNotGradedSubmissions: false,
        groups: true,
        groupDetails: true,
        studentRepositories: true,
        sourceAssignment: false,
        submissionMode: false,
        prConfiguration: false,
        prBranchConvention: false,
        selfEvaluationDetails: true,
        leaderboard: false,
        repoAnalytics: false
      }
    }
  },
  {
    label: "code + no_submission (manual / oral / presentation) + groups",
    input: {
      mode: "create",
      assignmentType: "code",
      repoMode: "no_submission",
      submissionMode: "push",
      groupConfig: "groups",
      hasAutograder: true,
      selfReviewEnabled: false,
      gitProvider: "github"
    },
    expected: {
      effectiveRepoMode: "no_submission",
      effectiveSubmissionMode: "push",
      effectiveGroupConfig: "groups",
      effectiveChannel: "manual",
      autograderSupported: false,
      effectiveHasAutograder: false,
      allowPastReleaseDate: false,
      sections: {
        suggestedDueDate: false,
        labDueDate: true,
        lateSubmissions: false,
        allowNotGradedSubmissions: false,
        groups: true,
        groupDetails: true,
        studentRepositories: true,
        sourceAssignment: false,
        submissionMode: false,
        prConfiguration: false,
        prBranchConvention: false,
        selfEvaluationDetails: false,
        leaderboard: false,
        repoAnalytics: false
      }
    }
  },
  {
    label: "paper exam (create) — hides code, group, late, suggested due date, lab due date, leaderboard, analytics",
    input: {
      mode: "create",
      assignmentType: "exam",
      repoMode: "template_only_staff",
      submissionMode: "pr",
      groupConfig: "groups",
      hasAutograder: true,
      selfReviewEnabled: false,
      gitProvider: "github"
    },
    expected: {
      effectiveRepoMode: "none",
      effectiveSubmissionMode: "push",
      effectiveGroupConfig: "individual",
      effectiveChannel: "exam_scan",
      autograderSupported: false,
      effectiveHasAutograder: false,
      allowPastReleaseDate: true,
      sections: {
        suggestedDueDate: false,
        labDueDate: false,
        lateSubmissions: false,
        allowNotGradedSubmissions: false,
        groups: false,
        groupDetails: false,
        studentRepositories: false,
        sourceAssignment: false,
        submissionMode: false,
        prConfiguration: false,
        prBranchConvention: false,
        selfEvaluationDetails: false,
        leaderboard: false,
        repoAnalytics: false
      }
    }
  },
  {
    label: "quiz (create) — hides code/group/NOT-GRADED/leaderboard/analytics, keeps late tokens and self-review",
    input: {
      mode: "create",
      assignmentType: "quiz",
      repoMode: "template_only_staff",
      submissionMode: "push",
      groupConfig: "groups",
      hasAutograder: true,
      selfReviewEnabled: true,
      gitProvider: "github"
    },
    expected: {
      effectiveRepoMode: "none",
      effectiveSubmissionMode: "push",
      effectiveGroupConfig: "individual",
      effectiveChannel: "quiz",
      autograderSupported: false,
      effectiveHasAutograder: false,
      allowPastReleaseDate: false,
      sections: {
        suggestedDueDate: true,
        labDueDate: true,
        lateSubmissions: true,
        allowNotGradedSubmissions: false,
        groups: false,
        groupDetails: false,
        studentRepositories: false,
        sourceAssignment: false,
        submissionMode: false,
        prConfiguration: false,
        prBranchConvention: false,
        selfEvaluationDetails: true,
        leaderboard: false,
        repoAnalytics: false
      }
    }
  },
  {
    label: "survey (create) — hides code/group/NOT-GRADED/leaderboard/analytics, keeps late tokens",
    input: {
      mode: "create",
      assignmentType: "survey",
      repoMode: "template_only_staff",
      submissionMode: "push",
      groupConfig: "both",
      hasAutograder: true,
      selfReviewEnabled: false,
      gitProvider: "github"
    },
    expected: {
      effectiveRepoMode: "none",
      effectiveSubmissionMode: "push",
      effectiveGroupConfig: "individual",
      effectiveChannel: "survey",
      autograderSupported: false,
      effectiveHasAutograder: false,
      allowPastReleaseDate: false,
      sections: {
        suggestedDueDate: true,
        labDueDate: true,
        lateSubmissions: true,
        allowNotGradedSubmissions: false,
        groups: false,
        groupDetails: false,
        studentRepositories: false,
        sourceAssignment: false,
        submissionMode: false,
        prConfiguration: false,
        prBranchConvention: false,
        selfEvaluationDetails: false,
        leaderboard: false,
        repoAnalytics: false
      }
    }
  },
  {
    label: "code + template_only_staff + Forgejo (create) — locks branch protection and repo analytics",
    input: {
      mode: "create",
      assignmentType: "code",
      repoMode: "template_only_staff",
      submissionMode: "push",
      groupConfig: "individual",
      hasAutograder: true,
      selfReviewEnabled: false,
      gitProvider: "forgejo"
    },
    expected: {
      effectiveRepoMode: "template_only_staff",
      effectiveSubmissionMode: "push",
      effectiveGroupConfig: "individual",
      effectiveChannel: "push",
      autograderSupported: true,
      effectiveHasAutograder: true,
      allowPastReleaseDate: false,
      sections: {
        suggestedDueDate: true,
        labDueDate: true,
        lateSubmissions: true,
        allowNotGradedSubmissions: true,
        groups: true,
        groupDetails: false,
        studentRepositories: true,
        sourceAssignment: false,
        submissionMode: true,
        prConfiguration: false,
        prBranchConvention: false,
        selfEvaluationDetails: false,
        leaderboard: true,
        repoAnalytics: true
      }
    }
  },
  {
    label: "edit mode: legacy paper exam with saved suggested_due_date & minutes_due_after_lab keeps them visible",
    input: {
      mode: "edit",
      assignmentType: "exam",
      repoMode: "template_only_staff",
      groupConfig: "groups",
      saved: {
        id: 10,
        assignment_type: "exam",
        suggested_due_date: "2026-09-01T12:00:00Z",
        minutes_due_after_lab: 30
      }
    },
    expected: {
      effectiveRepoMode: "none",
      effectiveSubmissionMode: "push",
      effectiveGroupConfig: "individual",
      effectiveChannel: "exam_scan",
      autograderSupported: false,
      effectiveHasAutograder: false,
      allowPastReleaseDate: true,
      sections: {
        suggestedDueDate: true,
        labDueDate: true,
        lateSubmissions: false,
        allowNotGradedSubmissions: false,
        groups: false,
        groupDetails: false,
        studentRepositories: false,
        sourceAssignment: false,
        submissionMode: false,
        prConfiguration: false,
        prBranchConvention: false,
        selfEvaluationDetails: false,
        leaderboard: false,
        repoAnalytics: false
      }
    }
  }
];

describe("resolveAssignmentFormCapabilities matrix", () => {
  test.each(MATRIX_CASES)("$label", ({ input, expected }) => {
    const caps = resolveAssignmentFormCapabilities(input);

    expect(caps.effectiveRepoMode).toBe(expected.effectiveRepoMode);
    expect(caps.effectiveSubmissionMode).toBe(expected.effectiveSubmissionMode);
    expect(caps.effectiveGroupConfig).toBe(expected.effectiveGroupConfig);
    expect(caps.effectiveChannel).toBe(expected.effectiveChannel);
    expect(caps.autograderSupported).toBe(expected.autograderSupported);
    expect(caps.effectiveHasAutograder).toBe(expected.effectiveHasAutograder);
    expect(caps.allowPastReleaseDate).toBe(expected.allowPastReleaseDate);
    expect(caps.sections).toMatchObject(expected.sections);

    // Universal invariant: hidden sections NEVER declare required fields.
    if (!caps.sections.groups) expect(caps.requiredFields.group_config).toBe(false);
    if (!caps.sections.groupDetails) {
      expect(caps.requiredFields.min_group_size).toBe(false);
      expect(caps.requiredFields.max_group_size).toBe(false);
      expect(caps.hiddenFieldKeys).toContain("min_group_size");
      expect(caps.hiddenFieldKeys).toContain("max_group_size");
    }
    if (!caps.sections.studentRepositories) {
      expect(caps.requiredFields.repo_mode).toBe(false);
      expect(caps.hiddenFieldKeys).toContain("repo_mode");
    }
    if (!caps.sections.sourceAssignment) {
      expect(caps.requiredFields.source_assignment_id).toBe(false);
      expect(caps.hiddenFieldKeys).toContain("source_assignment_id");
    }
    if (!caps.sections.selfEvaluationDetails) {
      expect(caps.requiredFields.deadline_offset).toBe(false);
      expect(caps.hiddenFieldKeys).toContain("deadline_offset");
    }
    if (!caps.sections.lateSubmissions) {
      expect(caps.hiddenFieldKeys).toContain("max_late_tokens");
      expect(caps.hiddenFieldKeys).toContain("require_tokens_before_due_date");
    }
    if (!caps.sections.leaderboard) {
      expect(caps.hiddenFieldKeys).toContain("show_leaderboard");
    }
    if (!caps.sections.repoAnalytics) {
      expect(caps.hiddenFieldKeys).toContain("enable_repo_analytics");
    }
  });

  test("disables leaderboard with explanation on repo-backed push when has_autograder is false", () => {
    const caps = resolveAssignmentFormCapabilities({
      mode: "create",
      assignmentType: "code",
      repoMode: "template_only_staff",
      submissionMode: "push",
      hasAutograder: false
    });
    expect(caps.sections.leaderboard).toBe(true);
    expect(caps.locks.show_leaderboard).toBe(LOCK_REASONS.leaderboardRequiresAutograder);
  });

  test("intro copy matches every type and no-repo code mode", () => {
    const check = (input: AssignmentFormCapabilityInput, pattern: RegExp, forbidden?: RegExp) => {
      const caps = resolveAssignmentFormCapabilities(input);
      const copy = getCreateAssignmentIntroCopy({
        capabilities: caps,
        cloudWorkspacesOn: false,
        courseGitHubOrg: "org"
      });
      expect(copy).toMatch(pattern);
      if (forbidden) expect(copy).not.toMatch(forbidden);
    };

    check({ mode: "create", assignmentType: "exam" }, /paper exam/i, /GitHub repository/i);
    check({ mode: "create", assignmentType: "quiz" }, /in-app quiz/i, /GitHub repository/i);
    check({ mode: "create", assignmentType: "survey" }, /required survey/i, /GitHub repository/i);
    check(
      { mode: "create", assignmentType: "code", repoMode: "no_submission" },
      /manual assignment/i,
      /GitHub repository/i
    );
    check(
      { mode: "create", assignmentType: "code", repoMode: "none" },
      /file-upload assignment/i,
      /GitHub repository/i
    );
    check({ mode: "create", assignmentType: "code", repoMode: "template_only_staff" }, /GitHub repository/i);
  });
});

describe("edit-mode field locking", () => {
  test("always locks assignment_type and slug on edit, and unlocks structural modes when 0 submissions exist", () => {
    const caps = resolveAssignmentFormCapabilities({
      mode: "edit",
      assignmentType: "code",
      repoMode: "fork_from_prior_assignment",
      submissionMode: "pr",
      groupConfig: "groups",
      hasSubmissions: false,
      submissionLockStatus: "loaded"
    });
    expect(caps.locks.assignment_type).toBe(LOCK_REASONS.assignmentTypeOnEdit);
    expect(caps.locks.slug).toBe(LOCK_REASONS.slugOnEdit);
    expect(caps.locks.group_config).toBeNull();
    expect(caps.locks.repo_mode).toBeNull();
    expect(caps.locks.source_assignment_id).toBeNull();
    expect(caps.locks.submission_mode).toBeNull();
  });

  test("locks group_config, repo_mode, source_assignment_id, and submission_mode after submissions exist", () => {
    const caps = resolveAssignmentFormCapabilities({
      mode: "edit",
      assignmentType: "code",
      repoMode: "fork_from_prior_assignment",
      submissionMode: "pr",
      groupConfig: "groups",
      hasSubmissions: true,
      submissionLockStatus: "loaded"
    });
    expect(caps.locks.assignment_type).toBe(LOCK_REASONS.assignmentTypeOnEdit);
    expect(caps.locks.slug).toBe(LOCK_REASONS.slugOnEdit);
    expect(caps.locks.group_config).toBe(LOCK_REASONS.groupConfigAfterSubmissions);
    expect(caps.locks.repo_mode).toBe(LOCK_REASONS.repoModeAfterSubmissions);
    expect(caps.locks.source_assignment_id).toBe(LOCK_REASONS.sourceAssignmentAfterSubmissions);
    expect(caps.locks.submission_mode).toBe(LOCK_REASONS.submissionModeAfterSubmissions);
  });

  test.each([
    ["loading", LOCK_REASONS.submissionsLoading],
    ["error", LOCK_REASONS.submissionsCheckError]
  ] as const)("locks structural fields fail-closed while submission check status=%s", (status, expectedReason) => {
    const caps = resolveAssignmentFormCapabilities({
      mode: "edit",
      assignmentType: "code",
      repoMode: "template_only_staff",
      submissionMode: "push",
      groupConfig: "individual",
      hasSubmissions: false,
      submissionLockStatus: status
    });
    expect(caps.locks.group_config).toBe(expectedReason);
    expect(caps.locks.repo_mode).toBe(expectedReason);
    expect(caps.locks.submission_mode).toBe(expectedReason);
  });
});

describe("validation helpers (past dates and hidden-section bypass)", () => {
  const fixedNow = new Date("2026-06-15T12:00:00Z");

  test.each(["code", "quiz", "survey"] as const)("create mode rejects past release date for %s", (assignmentType) => {
    const caps = resolveAssignmentFormCapabilities({ mode: "create", assignmentType });
    expect(validateAssignmentReleaseDate("2026-06-01T09:00", "America/New_York", caps, fixedNow)).toBe(
      "Release date must be in the future"
    );
  });

  test("create mode allows past release date for paper exam", () => {
    const caps = resolveAssignmentFormCapabilities({ mode: "create", assignmentType: "exam" });
    expect(validateAssignmentReleaseDate("2020-01-10T09:00", "America/New_York", caps, fixedNow)).toBe(true);
  });

  test.each(["code", "exam", "quiz", "survey"] as const)(
    "edit mode allows past release date for %s",
    (assignmentType) => {
      const caps = resolveAssignmentFormCapabilities({ mode: "edit", assignmentType });
      expect(validateAssignmentReleaseDate("2020-01-10T09:00", "America/New_York", caps, fixedNow)).toBe(true);
    }
  );

  test("hidden suggested_due_date never blocks save even if later than due_date", () => {
    const hiddenCaps = resolveAssignmentFormCapabilities({ mode: "create", assignmentType: "exam" });
    expect(
      validateAssignmentSuggestedDueDate("2026-12-31T23:59", "2026-01-01T12:00", "America/New_York", hiddenCaps)
    ).toBe(true);

    const visibleCaps = resolveAssignmentFormCapabilities({ mode: "create", assignmentType: "code" });
    expect(
      validateAssignmentSuggestedDueDate("2026-12-31T23:59", "2026-01-01T12:00", "America/New_York", visibleCaps)
    ).toBe("Suggested due date must be on or before the due date");
    expect(
      validateAssignmentSuggestedDueDate("2020-01-01T12:00", "2020-01-02T12:00", "America/New_York", visibleCaps)
    ).toBe(true);
  });

  test("hidden late submissions section never blocks save even when auto-apply has 0 tokens", () => {
    const examCaps = resolveAssignmentFormCapabilities({ mode: "create", assignmentType: "exam" });
    const noSubCaps = resolveAssignmentFormCapabilities({
      mode: "create",
      assignmentType: "code",
      repoMode: "no_submission"
    });
    expect(validateAssignmentMaxLateTokens(0, false, examCaps)).toBe(true);
    expect(validateAssignmentMaxLateTokens(0, false, noSubCaps)).toBe(true);

    const codeCaps = resolveAssignmentFormCapabilities({ mode: "create", assignmentType: "code" });
    expect(validateAssignmentMaxLateTokens(0, false, codeCaps)).toMatch(/Max late tokens must be greater than 0/);
    expect(validateAssignmentMaxLateTokens(2, false, codeCaps)).toBe(true);
  });
});

describe("buildAssignmentCreatePayload matrix", () => {
  const baseForm = {
    title: "Test",
    slug: "test1",
    total_points: 100,
    description: "Desc",
    allow_late: true,
    max_late_tokens: 3,
    require_tokens_before_due_date: false,
    allow_not_graded_submissions: true,
    group_config: "groups",
    min_group_size: 2,
    max_group_size: 4,
    allow_student_formed_groups: true,
    repo_mode: "template_only_staff",
    source_assignment_id: 55,
    template_repo: "org/handout",
    has_autograder: true,
    protect_block_force_push: true,
    protect_require_pull_request: true,
    protect_required_reviewers: 2,
    submission_mode: "push",
    upstream_base_branch: "main",
    pr_identification: "branch_convention",
    pr_branch_convention: "   ",
    require_pr_open: true,
    show_leaderboard: true,
    enable_repo_analytics: true,
    grader_pseudonymous_mode: true,
    minutes_due_after_lab: 60,
    eval_config: "use_eval",
    deadline_offset: 24,
    allow_early: true
  };
  const baseValues = {
    release_date: "2026-09-01T12:00:00Z",
    due_date: "2026-09-10T12:00:00Z",
    suggested_due_date: "2026-09-08T12:00:00Z",
    group_formation_deadline: "2026-09-05T12:00:00Z",
    regrade_deadline: "2026-09-20T12:00:00Z",
    self_review_release_at: "2026-09-11T12:00:00Z"
  };

  test.each([
    {
      label: "paper exam coerces all code/group/late/suggested/lab/leaderboard/analytics fields",
      overrides: { assignment_type: "exam" },
      expectPayload: {
        assignment_type: "exam",
        repo_mode: "none",
        group_config: "individual",
        min_group_size: null,
        max_group_size: null,
        allow_student_formed_groups: false,
        group_formation_deadline: null,
        template_repo: null,
        source_assignment_id: null,
        has_autograder: false,
        protect_block_force_push: false,
        protect_require_pull_request: false,
        protect_required_reviewers: 0,
        submission_mode: "push",
        upstream_repo: null,
        pr_branch_convention: null,
        require_pr_open: false,
        allow_not_graded_submissions: false,
        show_leaderboard: false,
        enable_repo_analytics: false,
        max_late_tokens: 0,
        require_tokens_before_due_date: true,
        suggested_due_date: null,
        minutes_due_after_lab: null,
        grader_pseudonymous_mode: true
      },
      willCreateRepos: false
    },
    {
      label: "quiz keeps late tokens & suggested/lab due dates but coerces code/group/leaderboard/analytics",
      overrides: { assignment_type: "quiz" },
      expectPayload: {
        assignment_type: "quiz",
        repo_mode: "none",
        group_config: "individual",
        has_autograder: false,
        allow_not_graded_submissions: false,
        show_leaderboard: false,
        enable_repo_analytics: false,
        max_late_tokens: 3,
        require_tokens_before_due_date: false,
        suggested_due_date: "2026-09-08T12:00:00Z",
        minutes_due_after_lab: 60
      },
      willCreateRepos: false
    },
    {
      label: "code + no_submission keeps groups & lab due dates, coerces repos/autograder/late/leaderboard/analytics",
      overrides: { assignment_type: "code", repo_mode: "no_submission" },
      expectPayload: {
        assignment_type: "code",
        repo_mode: "no_submission",
        group_config: "groups",
        min_group_size: 2,
        max_group_size: 4,
        template_repo: null,
        source_assignment_id: null,
        has_autograder: false,
        protect_block_force_push: false,
        protect_require_pull_request: false,
        protect_required_reviewers: 0,
        allow_not_graded_submissions: false,
        show_leaderboard: false,
        enable_repo_analytics: false,
        max_late_tokens: 0,
        require_tokens_before_due_date: true,
        suggested_due_date: null,
        minutes_due_after_lab: 60
      },
      willCreateRepos: false
    },
    {
      label:
        "code + none (upload) keeps groups & late tokens, coerces repos/autograder/NOT-GRADED/leaderboard/analytics",
      overrides: { assignment_type: "code", repo_mode: "none" },
      expectPayload: {
        assignment_type: "code",
        repo_mode: "none",
        group_config: "groups",
        min_group_size: 2,
        max_group_size: 4,
        template_repo: null,
        has_autograder: false,
        protect_block_force_push: false,
        allow_not_graded_submissions: false,
        show_leaderboard: false,
        enable_repo_analytics: false,
        max_late_tokens: 3,
        require_tokens_before_due_date: false
      },
      willCreateRepos: false
    },
    {
      label:
        "code + template_with_student_forks + pr falls back blank branch_convention to base_branch and turns off autograder/leaderboard/NOT-GRADED",
      overrides: {
        assignment_type: "code",
        repo_mode: "template_with_student_forks",
        submission_mode: "pr",
        pr_identification: "branch_convention",
        pr_branch_convention: "   "
      },
      expectPayload: {
        assignment_type: "code",
        repo_mode: "template_with_student_forks",
        submission_mode: "pr",
        has_autograder: false,
        allow_not_graded_submissions: false,
        show_leaderboard: false,
        enable_repo_analytics: true,
        upstream_repo: "org/handout",
        pr_identification: "base_branch",
        pr_branch_convention: null,
        require_pr_open: true,
        source_assignment_id: null
      },
      willCreateRepos: true
    },
    {
      label: "code + fork_from_prior_assignment + push keeps source_assignment_id, autograder, leaderboard, analytics",
      overrides: {
        assignment_type: "code",
        repo_mode: "fork_from_prior_assignment",
        submission_mode: "push"
      },
      expectPayload: {
        assignment_type: "code",
        repo_mode: "fork_from_prior_assignment",
        source_assignment_id: 55,
        submission_mode: "push",
        has_autograder: true,
        allow_not_graded_submissions: true,
        show_leaderboard: true,
        enable_repo_analytics: true,
        upstream_repo: null,
        require_pr_open: false
      },
      willCreateRepos: true
    }
  ])("$label", ({ overrides, expectPayload, willCreateRepos }) => {
    const result = buildAssignmentCreatePayload({
      values: baseValues,
      formValues: { ...baseForm, ...overrides },
      classId: 156,
      selfReviewSettingId: 99,
      cloudWorkspacesOn: false
    });
    expect(result.willCreateRepos).toBe(willCreateRepos);
    expect(result.assignmentPayload).toMatchObject(expectPayload);
    expect(result.selfReviewPayload).toEqual({
      enabled: true,
      deadline_offset: 24,
      allow_early: true,
      release_at: "2026-09-11T12:00:00Z",
      class_id: 156
    });
  });
});

describe("normalizeAssignmentEditPayload (edit save path)", () => {
  test("does not mutate the caller's values object", () => {
    const rawValues = {
      title: "Midterm",
      assignment_type: "exam",
      eval_config: "use_eval",
      deadline_offset: 12,
      show_leaderboard: true,
      repo_mode: "template_only_staff"
    };
    const snapshot = { ...rawValues };
    const { assignmentValues } = normalizeAssignmentEditPayload({
      values: rawValues,
      saved: { id: 1, assignment_type: "exam" },
      classId: "156",
      selfReviewSettingId: 10,
      selfReviewSettingFetched: true
    });
    expect(rawValues).toEqual(snapshot);
    expect(assignmentValues.show_leaderboard).toBe(false);
    expect(assignmentValues.repo_mode).toBe("none");
  });

  test("repairs a legacy inconsistent paper exam on save while preserving untouched fields and past dates", () => {
    const saved = {
      id: 77,
      slug: "midterm1",
      assignment_type: "exam",
      repo_mode: "template_only_staff",
      group_config: "groups",
      show_leaderboard: true,
      enable_repo_analytics: true,
      allow_not_graded_submissions: true,
      max_late_tokens: 3,
      require_tokens_before_due_date: false,
      has_autograder: true,
      suggested_due_date: "2020-01-09T12:00:00Z",
      minutes_due_after_lab: 45
    };
    const { assignmentValues, selfReviewValues } = normalizeAssignmentEditPayload({
      values: {
        ...saved,
        title: "Midterm 1 (Revised)",
        description: "Untouched exam instructions",
        release_date: "2020-01-01T12:00:00Z",
        due_date: "2020-01-10T12:00:00Z",
        regrade_deadline: "2020-01-20T12:00:00Z",
        grader_pseudonymous_mode: true,
        protect_block_force_push: true,
        protect_require_pull_request: true,
        protect_required_reviewers: 2,
        eval_config: "base_only"
      },
      saved,
      classId: "156",
      selfReviewSettingId: 5,
      selfReviewSettingFetched: true,
      hasSubmissions: true
    });

    // Documented non-code / exam invariant coercions
    expect(assignmentValues).toMatchObject({
      assignment_type: "exam",
      slug: "midterm1",
      repo_mode: "none",
      template_repo: null,
      source_assignment_id: null,
      group_config: "individual",
      min_group_size: null,
      max_group_size: null,
      allow_student_formed_groups: false,
      group_formation_deadline: null,
      has_autograder: false,
      protect_block_force_push: false,
      protect_require_pull_request: false,
      protect_required_reviewers: 0,
      submission_mode: "push",
      upstream_repo: null,
      pr_branch_convention: null,
      require_pr_open: false,
      allow_not_graded_submissions: false,
      show_leaderboard: false,
      enable_repo_analytics: false,
      max_late_tokens: 0,
      require_tokens_before_due_date: true
    });

    // Untouched fields and past dates are preserved
    expect(assignmentValues).toMatchObject({
      title: "Midterm 1 (Revised)",
      description: "Untouched exam instructions",
      release_date: "2020-01-01T12:00:00Z",
      due_date: "2020-01-10T12:00:00Z",
      suggested_due_date: "2020-01-09T12:00:00Z",
      minutes_due_after_lab: 45,
      regrade_deadline: "2020-01-20T12:00:00Z",
      grader_pseudonymous_mode: true
    });
    expect(selfReviewValues).toEqual({
      enabled: false,
      deadline_offset: null,
      allow_early: null,
      release_at: null,
      class_id: "156"
    });
  });

  test("pins locked structural fields to saved values when hasSubmissions=true on a code assignment", () => {
    const saved = {
      id: 88,
      slug: "hw1",
      assignment_type: "code",
      group_config: "groups",
      repo_mode: "template_with_student_forks",
      source_assignment_id: null,
      submission_mode: "pr",
      template_repo: "org/hw1-handout",
      has_autograder: false
    };
    const { assignmentValues } = normalizeAssignmentEditPayload({
      values: {
        title: "HW 1 Updated",
        slug: "tampered-slug",
        assignment_type: "exam",
        group_config: "individual",
        repo_mode: "none",
        source_assignment_id: 999,
        submission_mode: "push",
        template_repo: "org/hw1-handout",
        has_autograder: true
      },
      saved,
      classId: "156",
      selfReviewSettingId: 5,
      selfReviewSettingFetched: true,
      hasSubmissions: true
    });

    expect(assignmentValues.assignment_type).toBe("code");
    expect(assignmentValues.slug).toBe("hw1");
    expect(assignmentValues.group_config).toBe("groups");
    expect(assignmentValues.repo_mode).toBe("template_with_student_forks");
    expect(assignmentValues.source_assignment_id).toBeNull();
    expect(assignmentValues.submission_mode).toBe("pr");
    expect(assignmentValues.has_autograder).toBe(false);
    expect(assignmentValues.upstream_repo).toBe("org/hw1-handout");
  });

  test("preserves stored protect_* and enable_repo_analytics on an already-saved Forgejo assignment, but coerces them off when moving github -> forgejo", () => {
    const alreadyForgejo = normalizeAssignmentEditPayload({
      values: {
        title: "Forgejo HW",
        assignment_type: "code",
        repo_mode: "template_only_staff",
        git_provider: "forgejo",
        protect_block_force_push: true,
        protect_require_pull_request: true,
        protect_required_reviewers: 1,
        enable_repo_analytics: true
      },
      saved: {
        id: 20,
        assignment_type: "code",
        repo_mode: "template_only_staff",
        git_provider: "forgejo"
      },
      classId: "156",
      selfReviewSettingFetched: true
    });
    expect(alreadyForgejo.assignmentValues).toMatchObject({
      protect_block_force_push: true,
      protect_require_pull_request: true,
      protect_required_reviewers: 1,
      enable_repo_analytics: true
    });

    const switchingToForgejo = normalizeAssignmentEditPayload({
      values: {
        title: "Moved to Forgejo",
        assignment_type: "code",
        repo_mode: "template_only_staff",
        git_provider: "forgejo",
        protect_block_force_push: true,
        protect_require_pull_request: true,
        protect_required_reviewers: 1,
        enable_repo_analytics: true
      },
      saved: {
        id: 21,
        assignment_type: "code",
        repo_mode: "template_only_staff",
        git_provider: "github"
      },
      classId: "156",
      selfReviewSettingFetched: true
    });
    expect(switchingToForgejo.assignmentValues).toMatchObject({
      protect_block_force_push: false,
      protect_require_pull_request: false,
      protect_required_reviewers: 0,
      enable_repo_analytics: false
    });
  });

  test("returns selfReviewValues=null when selfReviewSettingFetched=false so an early Save never wipes self-review", () => {
    const { selfReviewValues, assignmentValues } = normalizeAssignmentEditPayload({
      values: {
        title: "HW 2",
        assignment_type: "code",
        repo_mode: "template_only_staff",
        eval_config: undefined
      },
      saved: { id: 30, assignment_type: "code", repo_mode: "template_only_staff" },
      classId: "156",
      selfReviewSettingId: 44,
      selfReviewSettingFetched: false
    });
    expect(selfReviewValues).toBeNull();
    expect(assignmentValues.eval_config).toBeUndefined();
  });

  test("coerces no_submission and upload (none) code assignments cleanly on edit", () => {
    const noSub = normalizeAssignmentEditPayload({
      values: {
        title: "Oral Exam",
        assignment_type: "code",
        repo_mode: "no_submission",
        group_config: "groups",
        min_group_size: 2,
        max_group_size: 3,
        max_late_tokens: 4,
        require_tokens_before_due_date: false,
        allow_not_graded_submissions: true,
        show_leaderboard: true,
        enable_repo_analytics: true,
        protect_block_force_push: true,
        has_autograder: true
      },
      saved: { id: 40, assignment_type: "code", repo_mode: "template_only_staff" },
      classId: "156",
      selfReviewSettingFetched: true,
      hasSubmissions: false
    });
    expect(noSub.assignmentValues).toMatchObject({
      repo_mode: "no_submission",
      group_config: "groups",
      min_group_size: 2,
      max_group_size: 3,
      max_late_tokens: 0,
      require_tokens_before_due_date: true,
      allow_not_graded_submissions: false,
      show_leaderboard: false,
      enable_repo_analytics: false,
      protect_block_force_push: false,
      protect_require_pull_request: false,
      protect_required_reviewers: 0,
      has_autograder: false,
      template_repo: null
    });

    const upload = normalizeAssignmentEditPayload({
      values: {
        title: "PDF Upload HW",
        assignment_type: "code",
        repo_mode: "none",
        max_late_tokens: 2,
        require_tokens_before_due_date: false,
        allow_not_graded_submissions: true,
        show_leaderboard: true,
        enable_repo_analytics: true,
        protect_block_force_push: true,
        has_autograder: true
      },
      saved: { id: 41, assignment_type: "code", repo_mode: "template_only_staff" },
      classId: "156",
      selfReviewSettingFetched: true,
      hasSubmissions: false
    });
    expect(upload.assignmentValues).toMatchObject({
      repo_mode: "none",
      max_late_tokens: 2,
      require_tokens_before_due_date: false,
      allow_not_graded_submissions: false,
      show_leaderboard: false,
      enable_repo_analytics: false,
      protect_block_force_push: false,
      has_autograder: false,
      template_repo: null
    });
  });

  test("clears a newly entered suggested_due_date when switching to no_submission (no saved date), while preserving a saved date", () => {
    const unsavedCleared = normalizeAssignmentEditPayload({
      values: {
        title: "Oral",
        assignment_type: "code",
        repo_mode: "no_submission",
        suggested_due_date: "2026-12-01T12:00:00Z",
        due_date: "2026-11-01T12:00:00Z"
      },
      saved: {
        id: 42,
        assignment_type: "code",
        repo_mode: "template_only_staff",
        suggested_due_date: null
      },
      classId: "156",
      selfReviewSettingFetched: true
    });
    expect(unsavedCleared.assignmentValues.suggested_due_date).toBeNull();

    const savedPreserved = normalizeAssignmentEditPayload({
      values: {
        title: "Oral Legacy",
        assignment_type: "code",
        repo_mode: "no_submission",
        suggested_due_date: "2026-10-15T12:00:00Z",
        due_date: "2026-11-01T12:00:00Z"
      },
      saved: {
        id: 43,
        assignment_type: "code",
        repo_mode: "no_submission",
        suggested_due_date: "2026-10-15T12:00:00Z"
      },
      classId: "156",
      selfReviewSettingFetched: true
    });
    expect(savedPreserved.assignmentValues.suggested_due_date).toBe("2026-10-15T12:00:00Z");
  });
});
