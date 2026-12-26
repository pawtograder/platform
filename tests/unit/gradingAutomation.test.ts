import {
  ASSIGNEE_POOL_OPTIONS,
  canBeAssignedReviews,
  describeBulkAssignSkips,
  formatHoursDuration,
  gradingRoleIdsFrom,
  isStaffEligibleForPool,
  MAX_OVERDUE_GRACE_HOURS,
  MAX_OVERDUE_INTERVAL_HOURS,
  MAX_REVIEW_DUE_HOURS,
  MAX_UPCOMING_HOURS,
  MIN_OVERDUE_INTERVAL_HOURS,
  MIN_UPCOMING_HOURS,
  poolLabel,
  resolveReminderSettingsDraft,
  reviewAssigneeOptions,
  validateGraderSubsetForPool,
  validateGradingProfileDraft,
  validateReminderSettingsDraft,
  type GradingProfileDraft,
  type ReminderSettingsDraft,
  type ReviewAssigneeCandidate,
  type StaffMemberOption
} from "@/lib/gradingAutomation";

describe("gradingAutomation helpers", () => {
  describe("formatHoursDuration", () => {
    it("formats 0, sub-day, exact day, and mixed durations", () => {
      expect(formatHoursDuration(0)).toBe("0h (at deadline)");
      expect(formatHoursDuration(12)).toBe("12h");
      expect(formatHoursDuration(24)).toBe("24h (1 day)");
      expect(formatHoursDuration(72)).toBe("72h (3 days)");
      expect(formatHoursDuration(36)).toBe("36h (1d 12h)");
    });

    it("returns em-dash for negative or non-finite values", () => {
      expect(formatHoursDuration(-1)).toBe("—");
      expect(formatHoursDuration(Number.NaN)).toBe("—");
      expect(formatHoursDuration(Number.POSITIVE_INFINITY)).toBe("—");
    });
  });

  describe("poolLabel", () => {
    it("returns human labels for all known pools and falls back to raw value", () => {
      for (const opt of ASSIGNEE_POOL_OPTIONS) {
        expect(poolLabel(opt.value)).toBe(opt.label);
      }
      expect(poolLabel("unknown_pool")).toBe("unknown_pool");
    });
  });

  describe("validateGradingProfileDraft", () => {
    const validDraft: GradingProfileDraft = {
      name: "Homework",
      description: "Standard weekly homework grading",
      is_default: true,
      assignee_pool: "graders",
      grader_subset_profile_ids: [],
      review_due_hours: 72
    };

    it("accepts a valid draft", () => {
      expect(validateGradingProfileDraft(validDraft)).toBeNull();
      expect(validateGradingProfileDraft({ ...validDraft, review_due_hours: 0 })).toBeNull();
      expect(validateGradingProfileDraft({ ...validDraft, review_due_hours: MAX_REVIEW_DUE_HOURS })).toBeNull();
    });

    it("rejects empty or whitespace-only profile names", () => {
      expect(validateGradingProfileDraft({ ...validDraft, name: "" })).toMatch(/name is required/i);
      expect(validateGradingProfileDraft({ ...validDraft, name: "   " })).toMatch(/name is required/i);
    });

    it("rejects invalid pools", () => {
      expect(
        validateGradingProfileDraft({
          ...validDraft,
          assignee_pool: "students" as unknown as GradingProfileDraft["assignee_pool"]
        })
      ).toMatch(/valid assignee pool/i);
    });

    it("rejects out-of-range or non-integer review_due_hours", () => {
      expect(validateGradingProfileDraft({ ...validDraft, review_due_hours: -1 })).toMatch(/integer between 0/i);
      expect(validateGradingProfileDraft({ ...validDraft, review_due_hours: 1.5 })).toMatch(/integer between 0/i);
      expect(validateGradingProfileDraft({ ...validDraft, review_due_hours: MAX_REVIEW_DUE_HOURS + 1 })).toMatch(
        /integer between 0/i
      );
    });
  });

  describe("validateReminderSettingsDraft", () => {
    const validDraft: ReminderSettingsDraft = {
      upcoming_enabled: true,
      upcoming_hours_before: 24,
      upcoming_cc_mode: "none",
      overdue_enabled: true,
      overdue_interval_hours: 24,
      overdue_grace_hours: 0,
      overdue_cc_mode: "instructors",
      cc_staff_profile_ids: [],
      reply_to_profile_id: null
    };

    it("accepts valid before-due and overdue reminder settings", () => {
      expect(validateReminderSettingsDraft(validDraft)).toBeNull();
      expect(
        validateReminderSettingsDraft({
          ...validDraft,
          upcoming_hours_before: MIN_UPCOMING_HOURS,
          overdue_interval_hours: MIN_OVERDUE_INTERVAL_HOURS,
          overdue_grace_hours: 0
        })
      ).toBeNull();
      expect(
        validateReminderSettingsDraft({
          ...validDraft,
          upcoming_hours_before: MAX_UPCOMING_HOURS,
          overdue_interval_hours: MAX_OVERDUE_INTERVAL_HOURS,
          overdue_grace_hours: MAX_OVERDUE_GRACE_HOURS
        })
      ).toBeNull();
    });

    it("enforces before-due lead time bounds", () => {
      expect(validateReminderSettingsDraft({ ...validDraft, upcoming_hours_before: 0 })).toMatch(/before-due/i);
      expect(validateReminderSettingsDraft({ ...validDraft, upcoming_hours_before: 2.5 })).toMatch(/before-due/i);
      expect(validateReminderSettingsDraft({ ...validDraft, upcoming_hours_before: MAX_UPCOMING_HOURS + 1 })).toMatch(
        /before-due/i
      );
    });

    it("enforces overdue interval and grace period bounds", () => {
      expect(validateReminderSettingsDraft({ ...validDraft, overdue_interval_hours: 0 })).toMatch(/repeat interval/i);
      expect(
        validateReminderSettingsDraft({ ...validDraft, overdue_interval_hours: MAX_OVERDUE_INTERVAL_HOURS + 1 })
      ).toMatch(/repeat interval/i);
      expect(validateReminderSettingsDraft({ ...validDraft, overdue_grace_hours: -1 })).toMatch(/grace period/i);
      expect(
        validateReminderSettingsDraft({ ...validDraft, overdue_grace_hours: MAX_OVERDUE_GRACE_HOURS + 1 })
      ).toMatch(/grace period/i);
    });

    it("requires selected staff when selected_staff CC mode is active", () => {
      expect(
        validateReminderSettingsDraft({
          ...validDraft,
          upcoming_enabled: true,
          upcoming_cc_mode: "selected_staff",
          cc_staff_profile_ids: []
        })
      ).toMatch(/select at least one course staff/i);

      expect(
        validateReminderSettingsDraft({
          ...validDraft,
          overdue_enabled: true,
          overdue_cc_mode: "selected_staff",
          cc_staff_profile_ids: []
        })
      ).toMatch(/select at least one course staff/i);

      // Allowed when that reminder type is disabled
      expect(
        validateReminderSettingsDraft({
          ...validDraft,
          upcoming_enabled: false,
          upcoming_cc_mode: "selected_staff",
          overdue_enabled: false,
          overdue_cc_mode: "selected_staff",
          cc_staff_profile_ids: []
        })
      ).toBeNull();

      // Allowed once at least one staff member is selected
      expect(
        validateReminderSettingsDraft({
          ...validDraft,
          overdue_enabled: true,
          overdue_cc_mode: "selected_staff",
          cc_staff_profile_ids: ["11111111-1111-1111-1111-111111111111"]
        })
      ).toBeNull();
    });

    it("preserves fallback numeric values for disabled reminder types instead of failing on hidden inputs", () => {
      const resolved = resolveReminderSettingsDraft(
        {
          ...validDraft,
          upcoming_enabled: false,
          upcoming_hours_before: Number.NaN,
          overdue_enabled: false,
          overdue_interval_hours: 99999,
          overdue_grace_hours: -5
        },
        {
          upcoming_hours_before: 48,
          overdue_interval_hours: 24,
          overdue_grace_hours: 4
        }
      );

      expect(resolved.upcoming_hours_before).toBe(48);
      expect(resolved.overdue_interval_hours).toBe(24);
      expect(resolved.overdue_grace_hours).toBe(4);
      expect(validateReminderSettingsDraft(resolved)).toBeNull();

      // Still validates invalid inputs when that reminder type remains enabled
      const enabledResolved = resolveReminderSettingsDraft(
        {
          ...validDraft,
          upcoming_enabled: true,
          upcoming_hours_before: Number.NaN,
          overdue_enabled: false,
          overdue_interval_hours: Number.NaN,
          overdue_grace_hours: Number.NaN
        },
        {
          upcoming_hours_before: 48,
          overdue_interval_hours: 24,
          overdue_grace_hours: 4
        }
      );
      expect(validateReminderSettingsDraft(enabledResolved)).toMatch(/before-due/i);
    });
  });

  describe("isStaffEligibleForPool & validateGraderSubsetForPool", () => {
    const staff: StaffMemberOption[] = [
      { private_profile_id: "g-grade", role: "grader", name: "Grader A", can_grade_submissions: true },
      { private_profile_id: "g-nograde", role: "grader", name: "Grader NoCap", can_grade_submissions: false },
      { private_profile_id: "i-grade", role: "instructor", name: "Prof A", can_grade_submissions: true },
      { private_profile_id: "i-nograde", role: "instructor", name: "Prof NoCap", can_grade_submissions: false }
    ];

    it("filters by both pool role and grade_submissions capability", () => {
      expect(staff.filter((s) => isStaffEligibleForPool(s, "graders")).map((s) => s.private_profile_id)).toEqual([
        "g-grade"
      ]);
      expect(staff.filter((s) => isStaffEligibleForPool(s, "instructors")).map((s) => s.private_profile_id)).toEqual([
        "i-grade"
      ]);
      expect(
        staff.filter((s) => isStaffEligibleForPool(s, "instructors_and_graders")).map((s) => s.private_profile_id)
      ).toEqual(["g-grade", "i-grade"]);
    });

    it("judges staff whose capability was not loaded by role alone", () => {
      const unknown: StaffMemberOption = { private_profile_id: "g-unknown", role: "grader", name: "Grader ?" };
      expect(isStaffEligibleForPool(unknown, "graders")).toBe(true);
      expect(isStaffEligibleForPool(unknown, "instructors")).toBe(false);
      expect(isStaffEligibleForPool(unknown, "lab_leaders")).toBe(true);
    });

    it("rejects non-empty subsets with no eligible staff for the selected pool", () => {
      expect(validateGraderSubsetForPool([], "graders", staff)).toBeNull();
      expect(validateGraderSubsetForPool(["g-grade"], "graders", staff)).toBeNull();
      expect(validateGraderSubsetForPool(["i-grade"], "graders", staff)).toMatch(/eligible/i);
      expect(validateGraderSubsetForPool(["g-nograde"], "graders", staff)).toMatch(/eligible/i);
      expect(validateGraderSubsetForPool(["i-nograde"], "instructors", staff)).toMatch(/eligible/i);
    });
  });

  describe("describeBulkAssignSkips", () => {
    it("returns null when bulk_assign_reviews skipped nothing", () => {
      expect(describeBulkAssignSkips({})).toBeNull();
      expect(describeBulkAssignSkips({ skipped_auto_assigned: 0, skipped_conflicts: 0 })).toBeNull();
      expect(describeBulkAssignSkips({ skipped_auto_assigned: null, skipped_conflicts: null })).toBeNull();
    });

    it("explains drafts skipped because automation already assigned the submission", () => {
      expect(describeBulkAssignSkips({ skipped_auto_assigned: 1 })).toBe(
        "1 draft assignment was skipped because grading automation had already assigned the submission to another grader. Use Reassign to move those reviews."
      );
    });

    it("explains drafts skipped for grading conflicts", () => {
      expect(describeBulkAssignSkips({ skipped_conflicts: 2 })).toBe(
        "2 draft assignments were skipped because the grader has a grading conflict with the submission's student or a member of its group."
      );
    });

    it("explains reviews not moved onto a current submission that already has a review", () => {
      expect(describeBulkAssignSkips({ skipped_retargets: 1 })).toBe(
        "1 review for a superseded submission was not moved to the student's current submission, which already has a review of the same work."
      );
      expect(describeBulkAssignSkips({ skipped_retargets: 0 })).toBeNull();
    });

    it("puts both reasons in one warning", () => {
      const warning = describeBulkAssignSkips({ skipped_auto_assigned: 3, skipped_conflicts: 1 });
      expect(warning).toMatch(/^3 draft assignments were skipped because grading automation/);
      expect(warning).toContain(
        "1 draft assignment was skipped because the grader has a grading conflict with the submission's student or a member of its group."
      );
    });

    it("says a conflicted submission stays with its grader when reassigning", () => {
      expect(describeBulkAssignSkips({ skipped_conflicts: 1 }, { reassigning: true })).toMatch(
        /grading conflict.*Those submissions stay with the grader you were reassigning from\.$/
      );
      expect(describeBulkAssignSkips({ skipped_conflicts: 1 })).not.toContain("reassigning from");
    });
  });

  describe("canBeAssignedReviews", () => {
    // Role 10 is the default grader role and 20 the instructor role; 30 is a coordinator role
    // that holds manage_review_assignments but not grade_submissions.
    const gradingRoleIds = gradingRoleIdsFrom([
      { role_id: 10, capability: "grade_submissions" },
      { role_id: 20, capability: "grade_submissions" },
      { role_id: 20, capability: "manage_review_assignments" },
      { role_id: 30, capability: "manage_review_assignments" }
    ]);

    it("collects only the roles that hold grade_submissions", () => {
      expect([...gradingRoleIds].sort()).toEqual([10, 20]);
    });

    it("accepts active graders and instructors whose role can grade", () => {
      expect(canBeAssignedReviews({ role: "grader", disabled: false, class_role_id: 10 }, gradingRoleIds)).toBe(true);
      expect(canBeAssignedReviews({ role: "instructor", disabled: false, class_role_id: 20 }, gradingRoleIds)).toBe(
        true
      );
    });

    it("refuses a coordinator role without grade_submissions", () => {
      expect(canBeAssignedReviews({ role: "grader", disabled: false, class_role_id: 30 }, gradingRoleIds)).toBe(false);
    });

    it("refuses disabled staff, students and unknown roles", () => {
      expect(canBeAssignedReviews({ role: "grader", disabled: true, class_role_id: 10 }, gradingRoleIds)).toBe(false);
      expect(canBeAssignedReviews({ role: "student", disabled: false, class_role_id: 10 }, gradingRoleIds)).toBe(false);
      expect(canBeAssignedReviews({ role: "grader", disabled: false, class_role_id: null }, gradingRoleIds)).toBe(
        false
      );
    });

    it("refuses everyone until the role capabilities have loaded", () => {
      expect(canBeAssignedReviews({ role: "instructor", disabled: false, class_role_id: 20 }, new Set())).toBe(false);
    });
  });

  describe("reviewAssigneeOptions", () => {
    // Role 10 grades; role 30 is a coordinator role without grade_submissions.
    const gradingRoleIds = gradingRoleIdsFrom([
      { role_id: 10, capability: "grade_submissions" },
      { role_id: 30, capability: "manage_review_assignments" }
    ]);
    const candidates: ReviewAssigneeCandidate[] = [
      { private_profile_id: "ok", role: "grader", disabled: false, class_role_id: 10, name: "Ada" },
      { private_profile_id: "conflicted", role: "grader", disabled: false, class_role_id: 10, name: "Bea" },
      { private_profile_id: "disabled", role: "grader", disabled: true, class_role_id: 10, name: "Cy" },
      { private_profile_id: "coordinator", role: "grader", disabled: false, class_role_id: 30, name: "Dee" },
      { private_profile_id: "nameless", role: "instructor", disabled: false, class_role_id: 10, name: null }
    ];
    const conflicts = [
      { grader_profile_id: "conflicted", student_profile_id: "member" },
      { grader_profile_id: "ok", student_profile_id: "someone-else" }
    ];

    it("offers only staff who can be given reviews and have no conflict with the submission", () => {
      expect(
        reviewAssigneeOptions({ candidates, gradingRoleIds, conflicts, submissionStudentIds: ["student", "member"] })
      ).toEqual([
        { value: "ok", label: "Ada" },
        { value: "nameless", label: "Name Missing (User ID: nameless)" }
      ]);
    });

    it("ignores conflicts with students who are not on the submission", () => {
      expect(
        reviewAssigneeOptions({ candidates, gradingRoleIds, conflicts, submissionStudentIds: ["student"] }).map(
          (option) => option.value
        )
      ).toEqual(["ok", "conflicted", "nameless"]);
    });

    it("keeps the current assignee, with a note, when they no longer pass", () => {
      const submissionStudentIds = ["member"];
      expect(
        reviewAssigneeOptions({
          candidates,
          gradingRoleIds,
          conflicts,
          submissionStudentIds,
          currentAssigneeId: "disabled"
        }).find((option) => option.value === "disabled")
      ).toEqual({ value: "disabled", label: "Cy (current assignee, can't be given new reviews)" });
      expect(
        reviewAssigneeOptions({
          candidates,
          gradingRoleIds,
          conflicts,
          submissionStudentIds,
          currentAssigneeId: "conflicted"
        }).find((option) => option.value === "conflicted")
      ).toEqual({ value: "conflicted", label: "Bea (current assignee, has a grading conflict)" });
      expect(
        reviewAssigneeOptions({ candidates, gradingRoleIds, conflicts, submissionStudentIds, currentAssigneeId: "ok" })
      ).toContainEqual({ value: "ok", label: "Ada" });
    });

    it("offers nobody until the role capabilities have loaded", () => {
      expect(
        reviewAssigneeOptions({ candidates, gradingRoleIds: new Set(), conflicts, submissionStudentIds: [] })
      ).toEqual([]);
    });

    it("does not call the current assignee ineligible while the role capabilities are not loaded", () => {
      const options = (currentAssigneeId: string) =>
        reviewAssigneeOptions({
          candidates,
          gradingRoleIds: new Set(),
          conflicts,
          submissionStudentIds: ["member"],
          currentAssigneeId,
          rolesLoaded: false
        });
      expect(options("ok")).toEqual([{ value: "ok", label: "Ada" }]);
      expect(options("conflicted")).toEqual([
        { value: "conflicted", label: "Bea (current assignee, has a grading conflict)" }
      ]);
    });
  });
});
