import type { SupabaseClient } from "@supabase/supabase-js";
import type { Database } from "@/utils/supabase/SupabaseTypes";
import {
  ASSIGNEE_POOL_OPTIONS,
  canBeAssignedReviews,
  describeBulkAssignSkips,
  describeUnreadyDraftRemoval,
  EMPTY_SUBMISSION_READINESS,
  findUnreadyActiveSubmissionIds,
  formatHoursDuration,
  gradingRoleIdsFrom,
  isStaffEligibleForPool,
  isSubmissionKnownUnready,
  isSubmissionReadinessVerified,
  MAX_OVERDUE_GRACE_HOURS,
  MAX_OVERDUE_INTERVAL_HOURS,
  MAX_REVIEW_DUE_HOURS,
  MAX_UPCOMING_HOURS,
  MIN_OVERDUE_INTERVAL_HOURS,
  MIN_UPCOMING_HOURS,
  poolLabel,
  resolveReminderSettingsDraft,
  reviewAssigneeOptions,
  submissionReadinessCandidatesFromKey,
  submissionReadinessKey,
  SubmissionReadinessCheckError,
  validateGraderSubsetForPool,
  validateGradingProfileDraft,
  validateReminderSettingsDraft,
  watchSubmissionReadiness,
  type GradingProfileDraft,
  type ReminderSettingsDraft,
  type ReviewAssigneeCandidate,
  type StaffMemberOption,
  type SubmissionReadiness,
  type SubmissionReadinessCandidate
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

    it("explains drafts skipped because another staff member covered the slot concurrently", () => {
      expect(describeBulkAssignSkips({ skipped_already_covered: 2 })).toBe(
        "2 draft assignments were skipped because another staff member had already assigned that submission or rubric part concurrently. Review the updated assignments."
      );
      expect(describeBulkAssignSkips({ skipped_already_covered: 0 })).toBeNull();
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

    it("explains drafts skipped because the submission is not ready to grade", () => {
      expect(describeBulkAssignSkips({ skipped_unready: 2 })).toBe(
        "2 draft assignments were skipped because the submission is not ready to grade: its files are still syncing, missing or rejected, its exam scan is not finalized, or a newer submission is syncing."
      );
      expect(describeBulkAssignSkips({ skipped_unready: 0 })).toBeNull();
      expect(describeBulkAssignSkips({ skipped_unready: 1 }, { reassigning: true })).toMatch(
        /^1 draft assignment was skipped because the submission is not ready to grade.*Those submissions stay with the grader you were reassigning from\.$/
      );
      const both = describeBulkAssignSkips({ skipped_unready: 1, skipped_conflicts: 1 });
      expect(both).toMatch(/^1 draft assignment was skipped because the submission is not ready/);
      expect(both).toContain("grading conflict");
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

  describe("findUnreadyActiveSubmissionIds", () => {
    type QueryResult = { data: unknown[] | null; error: { message: string } | null };
    type Handler = (ids: ReadonlyArray<number>) => Promise<QueryResult>;

    function makeMockSupabase(
      handlers: {
        submissions?: Handler;
        submission_files?: Handler;
        workflow_run_error?: Handler;
        exam_scanned_submissions?: Handler;
        deferred_replacements?: Handler;
      },
      calls: Array<{ source: string; ids: ReadonlyArray<number> }> = []
    ): SupabaseClient<Database> {
      const empty: Handler = async () => ({ data: [], error: null });
      const chain = (source: string, handler: Handler | undefined) => {
        let ids: ReadonlyArray<number> = [];
        const builder = {
          select: () => builder,
          in: (_column: string, values: ReadonlyArray<number>) => {
            ids = values;
            return builder;
          },
          is: () => builder,
          order: () => builder,
          range: () => builder,
          limit: () => builder,
          then: (onFulfilled: (value: QueryResult) => unknown, onRejected?: (reason: unknown) => unknown) => {
            calls.push({ source, ids });
            return (handler ?? empty)(ids).then(onFulfilled, onRejected);
          }
        };
        return builder;
      };
      return {
        from: (table: string) => {
          if (
            table === "submissions" ||
            table === "submission_files" ||
            table === "workflow_run_error" ||
            table === "exam_scanned_submissions"
          ) {
            return chain(table, handlers[table]);
          }
          throw new Error(`Unexpected table: ${table}`);
        },
        rpc: (fn: string) => {
          if (fn === "list_live_deferred_replacement_submissions") {
            return chain("deferred_replacements", handlers.deferred_replacements);
          }
          throw new Error(`Unexpected rpc: ${fn}`);
        }
      } as unknown as SupabaseClient<Database>;
    }

    async function readinessError(promise: Promise<unknown>): Promise<SubmissionReadinessCheckError> {
      try {
        await promise;
      } catch (err) {
        expect(err).toBeInstanceOf(SubmissionReadinessCheckError);
        return err as SubmissionReadinessCheckError;
      }
      throw new Error("Expected SubmissionReadinessCheckError");
    }

    it("excludes every submission, GitHub Actions ones included, when the deferred-replacement check fails", async () => {
      const client = makeMockSupabase({
        submission_files: async () => ({ data: [{ submission_id: 2 }], error: null }),
        deferred_replacements: async () => ({ data: null, error: { message: "statement timeout" } })
      });
      const candidates = [
        {
          id: 1,
          profile_id: "p1",
          assignment_group_id: null,
          ingestion_pending: false,
          submitted_via: "git",
          run_number: 5
        },
        {
          id: 2,
          profile_id: "p2",
          assignment_group_id: null,
          ingestion_pending: false,
          submitted_via: "upload",
          run_number: 1
        }
      ];

      const err = await readinessError(findUnreadyActiveSubmissionIds(client, candidates, 99));
      expect(err.failedChecks).toEqual(["deferred_replacements"]);
      expect([...err.unreadySubmissionIds].sort()).toEqual([1, 2]);
    });

    it("isolates a submission_files failure while still applying deferred replacements to other submissions", async () => {
      const client = makeMockSupabase({
        submission_files: async () => ({ data: null, error: { message: "upload check timeout" } }),
        deferred_replacements: async () => ({
          data: [{ id: 999, profile_id: "p3", assignment_group_id: null }],
          error: null
        })
      });
      const candidates = [
        {
          id: 1,
          profile_id: "p1",
          assignment_group_id: null,
          ingestion_pending: false,
          submitted_via: "git",
          run_number: 5
        },
        {
          id: 2,
          profile_id: "p2",
          assignment_group_id: null,
          ingestion_pending: false,
          submitted_via: "upload",
          run_number: 1
        },
        {
          id: 3,
          profile_id: "p3",
          assignment_group_id: null,
          ingestion_pending: false,
          submitted_via: "git",
          run_number: 6
        }
      ];

      const err = await readinessError(findUnreadyActiveSubmissionIds(client, candidates, 99));
      expect(err.failedChecks).toEqual(["submission_files"]);
      expect(err.unreadySubmissionIds.has(1)).toBe(false); // verified ready GitHub Actions submission
      expect(err.unreadySubmissionIds.has(2)).toBe(true); // unverified upload
      expect(err.unreadySubmissionIds.has(3)).toBe(true); // live deferred replacement syncing
    });

    it("re-reads submissions still seen as pending and accepts the ones whose ingestion finished", async () => {
      const client = makeMockSupabase({
        submissions: async () => ({
          data: [
            { id: 10, is_active: true, ingestion_pending: false, submitted_via: "git", run_number: 2 },
            { id: 11, is_active: true, ingestion_pending: true, submitted_via: "git", run_number: 3 }
          ],
          error: null
        })
      });
      const candidates = [
        {
          id: 10,
          profile_id: "p10",
          assignment_group_id: null,
          ingestion_pending: true,
          submitted_via: "git",
          run_number: 2
        },
        {
          id: 11,
          profile_id: "p11",
          assignment_group_id: null,
          ingestion_pending: true,
          submitted_via: "git",
          run_number: 3
        }
      ];

      const unready = await findUnreadyActiveSubmissionIds(client, candidates, 99);
      expect([...unready]).toEqual([11]);
    });

    it("keeps a submission out when recheckActiveStatus finds it was demoted", async () => {
      const client = makeMockSupabase({
        submissions: async () => ({
          data: [{ id: 20, is_active: false, ingestion_pending: false, submitted_via: "git", run_number: 4 }],
          error: null
        })
      });
      const candidates = [
        {
          id: 20,
          profile_id: "p20",
          assignment_group_id: null,
          ingestion_pending: false,
          submitted_via: "git",
          run_number: 4
        }
      ];

      const unready = await findUnreadyActiveSubmissionIds(client, candidates, 99, { recheckActiveStatus: true });
      expect(unready.has(20)).toBe(true);
    });

    it("flags fileless upload and pull-request submissions, push-direct rejections and unfinalized exam scans", async () => {
      const calls: Array<{ source: string; ids: ReadonlyArray<number> }> = [];
      const client = makeMockSupabase(
        {
          submission_files: async () => ({ data: [{ submission_id: 1 }], error: null }),
          workflow_run_error: async () => ({ data: [{ submission_id: 4 }], error: null }),
          exam_scanned_submissions: async () => ({ data: [{ submission_id: 6 }], error: null })
        },
        calls
      );
      const candidates: SubmissionReadinessCandidate[] = [
        { id: 1, submitted_via: "upload", run_number: 0 },
        { id: 2, submitted_via: "upload", run_number: 0 },
        { id: 3, submitted_via: "pr", run_number: 0 },
        { id: 4, submitted_via: "git", run_number: 0 },
        { id: 5, submitted_via: "git", run_number: 0 },
        { id: 6, submitted_via: "manual", run_number: 0 },
        { id: 7, submitted_via: "manual", run_number: 0 },
        { id: 8, submitted_via: "git", run_number: 3 }
      ];

      const unready = await findUnreadyActiveSubmissionIds(client, candidates);
      expect([...unready].sort()).toEqual([2, 3, 4, 6]);
      expect(calls.find((c) => c.source === "submission_files")?.ids).toEqual([1, 2, 3]);
      expect(calls.find((c) => c.source === "workflow_run_error")?.ids).toEqual([4, 5]);
      expect(calls.find((c) => c.source === "exam_scanned_submissions")?.ids).toEqual([6, 7]);
      // No assignment id: the deferred-replacement lookup is skipped.
      expect(calls.some((c) => c.source === "deferred_replacements")).toBe(false);
    });

    it("re-asks only for submissions not yet seen after a full page of files", async () => {
      const calls: Array<{ source: string; ids: ReadonlyArray<number> }> = [];
      const client = makeMockSupabase(
        {
          submission_files: async (ids) =>
            ids.includes(1)
              ? { data: Array.from({ length: 1000 }, () => ({ submission_id: 1 })), error: null }
              : { data: [], error: null }
        },
        calls
      );
      const unready = await findUnreadyActiveSubmissionIds(client, [
        { id: 1, submitted_via: "upload" },
        { id: 2, submitted_via: "upload" }
      ]);
      expect([...unready]).toEqual([2]);
      expect(calls.filter((c) => c.source === "submission_files").map((c) => c.ids)).toEqual([[1, 2], [2]]);
    });

    it("does not block a submission on its own deferred row, but blocks group siblings on the group's", async () => {
      const client = makeMockSupabase({
        deferred_replacements: async () => ({
          data: [
            { id: 30, profile_id: "p30", assignment_group_id: null },
            { id: 41, profile_id: "p40", assignment_group_id: 7 }
          ],
          error: null
        })
      });
      const unready = await findUnreadyActiveSubmissionIds(
        client,
        [
          { id: 30, profile_id: "p30", assignment_group_id: null, submitted_via: "git", run_number: 2 },
          { id: 40, profile_id: "p40", assignment_group_id: 7, submitted_via: "git", run_number: 2 },
          { id: 50, profile_id: "p50", assignment_group_id: null, submitted_via: "git", run_number: 2 }
        ],
        99
      );
      expect([...unready]).toEqual([40]);
    });

    describe("watchSubmissionReadiness", () => {
      beforeEach(() => {
        jest.useFakeTimers();
      });
      afterEach(() => {
        jest.useRealTimers();
      });

      function track(): {
        readonly state: SubmissionReadiness;
        onChange: (u: (p: SubmissionReadiness) => SubmissionReadiness) => void;
      } {
        let state = EMPTY_SUBMISSION_READINESS;
        return {
          get state() {
            return state;
          },
          onChange: (update) => {
            state = update(state);
          }
        };
      }

      it("waits for the debounce, then polls only the submissions found not ready", async () => {
        const calls: Array<{ source: string; ids: ReadonlyArray<number> }> = [];
        let pending = true;
        const client = makeMockSupabase(
          {
            submissions: async () => ({
              data: [{ id: 2, is_active: true, ingestion_pending: pending, submitted_via: "git", run_number: 1 }],
              error: null
            })
          },
          calls
        );
        const candidates: SubmissionReadinessCandidate[] = [
          { id: 1, submitted_via: "git", run_number: 1, ingestion_pending: false },
          { id: 2, submitted_via: "git", run_number: 1, ingestion_pending: true }
        ];
        const tracker = track();
        const stop = watchSubmissionReadiness({
          supabase: client,
          assignmentId: 99,
          candidates,
          onChange: tracker.onChange
        });

        await jest.advanceTimersByTimeAsync(499);
        expect(calls).toHaveLength(0);
        expect(isSubmissionReadinessVerified(candidates, tracker.state)).toBe(false);

        await jest.advanceTimersByTimeAsync(1);
        expect(isSubmissionReadinessVerified(candidates, tracker.state)).toBe(true);
        expect(isSubmissionKnownUnready(candidates[0], tracker.state)).toBe(false);
        expect(isSubmissionKnownUnready(candidates[1], tracker.state)).toBe(true);
        const afterFirst = tracker.state;

        calls.length = 0;
        await jest.advanceTimersByTimeAsync(10_000);
        // The poll re-reads only submission 2, and nothing changed, so the state is the same object.
        expect(calls.filter((c) => c.source === "submissions").map((c) => c.ids)).toEqual([[2]]);
        expect(tracker.state).toBe(afterFirst);

        pending = false;
        await jest.advanceTimersByTimeAsync(10_000);
        // The page still sees submission 2 as pending, but the database reported it finished.
        expect(isSubmissionKnownUnready(candidates[1], tracker.state)).toBe(false);

        calls.length = 0;
        await jest.advanceTimersByTimeAsync(60_000);
        expect(calls).toHaveLength(0);
        stop();
      });

      it("excludes what a failed check could not clear, says so, and checks everything again on the next poll", async () => {
        let fail = true;
        const client = makeMockSupabase({
          deferred_replacements: async () =>
            fail ? { data: null, error: { message: "timeout" } } : { data: [], error: null }
        });
        const candidates: SubmissionReadinessCandidate[] = [
          { id: 1, profile_id: "p1", submitted_via: "git", run_number: 1 },
          { id: 2, profile_id: "p2", submitted_via: "git", run_number: 1 }
        ];
        const tracker = track();
        const stop = watchSubmissionReadiness({
          supabase: client,
          assignmentId: 99,
          candidates,
          onChange: tracker.onChange
        });

        await jest.advanceTimersByTimeAsync(500);
        expect(tracker.state.checkFailed).toBe(true);
        expect(isSubmissionReadinessVerified(candidates, tracker.state)).toBe(true);
        expect(candidates.every((c) => isSubmissionKnownUnready(c, tracker.state))).toBe(true);

        fail = false;
        await jest.advanceTimersByTimeAsync(10_000);
        expect(tracker.state.checkFailed).toBe(false);
        expect(candidates.some((c) => isSubmissionKnownUnready(c, tracker.state))).toBe(false);
        stop();
      });

      it("reports nothing after it is stopped", async () => {
        const client = makeMockSupabase({});
        const onChange = jest.fn();
        const stop = watchSubmissionReadiness({
          supabase: client,
          assignmentId: 99,
          candidates: [{ id: 1, submitted_via: "git", run_number: 1 }],
          onChange
        });
        stop();
        await jest.advanceTimersByTimeAsync(60_000);
        expect(onChange).not.toHaveBeenCalled();
      });
    });
  });

  describe("submissionReadinessKey", () => {
    it("ignores order and fields readiness does not read, and round-trips the candidates", () => {
      const a = [
        {
          id: 2,
          profile_id: "p2",
          assignment_group_id: null,
          ingestion_pending: false,
          submitted_via: "git",
          run_number: 1,
          sha: "x"
        },
        {
          id: 1,
          profile_id: null,
          assignment_group_id: 5,
          ingestion_pending: true,
          submitted_via: "pr",
          run_number: 0,
          sha: "y"
        }
      ];
      const b = [
        { ...a[1], sha: "z" },
        { ...a[0], sha: "w" }
      ];
      expect(submissionReadinessKey(a)).toBe(submissionReadinessKey(b));
      expect(submissionReadinessKey(a)).not.toBe(submissionReadinessKey([{ ...a[0], ingestion_pending: true }, a[1]]));
      expect(submissionReadinessCandidatesFromKey(submissionReadinessKey(a))).toEqual([
        {
          id: 1,
          profile_id: null,
          assignment_group_id: 5,
          ingestion_pending: true,
          submitted_via: "pr",
          run_number: 0
        },
        {
          id: 2,
          profile_id: "p2",
          assignment_group_id: null,
          ingestion_pending: false,
          submitted_via: "git",
          run_number: 1
        }
      ]);
    });
  });

  describe("describeUnreadyDraftRemoval", () => {
    it("counts rows and submissions", () => {
      expect(describeUnreadyDraftRemoval(1, 1)).toMatch(
        /^Removed 1 draft assignment for 1 submission that is no longer ready/
      );
      expect(describeUnreadyDraftRemoval(3, 2)).toMatch(
        /^Removed 3 draft assignments for 2 submissions that are no longer ready/
      );
    });
  });
});
