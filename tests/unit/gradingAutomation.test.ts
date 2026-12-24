import type { SupabaseClient } from "@supabase/supabase-js";
import type { Database } from "@/utils/supabase/SupabaseTypes";
import {
  ASSIGNEE_POOL_OPTIONS,
  computeAuthoritativeAssignmentDueDate,
  findUnreadyActiveSubmissionIds,
  formatHoursDuration,
  isStaffEligibleForPool,
  MAX_OVERDUE_GRACE_HOURS,
  MAX_OVERDUE_INTERVAL_HOURS,
  MAX_REVIEW_DUE_HOURS,
  MAX_UPCOMING_HOURS,
  MIN_OVERDUE_INTERVAL_HOURS,
  MIN_UPCOMING_HOURS,
  poolLabel,
  resolveReminderSettingsDraft,
  SubmissionReadinessCheckError,
  validateGraderSubsetForPool,
  validateGradingProfileDraft,
  validateReminderSettingsDraft,
  type DueDateExceptionLike,
  type GradingProfileDraft,
  type ReminderSettingsDraft,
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

    it("rejects non-empty subsets with no eligible staff for the selected pool", () => {
      expect(validateGraderSubsetForPool([], "graders", staff)).toBeNull();
      expect(validateGraderSubsetForPool(["g-grade"], "graders", staff)).toBeNull();
      expect(validateGraderSubsetForPool(["i-grade"], "graders", staff)).toMatch(/eligible/i);
      expect(validateGraderSubsetForPool(["g-nograde"], "graders", staff)).toMatch(/eligible/i);
      expect(validateGraderSubsetForPool(["i-nograde"], "instructors", staff)).toMatch(/eligible/i);
    });
  });

  describe("computeAuthoritativeAssignmentDueDate", () => {
    const baseA = new Date("2026-10-10T18:00:00.000Z");
    const baseB = new Date("2026-10-12T18:00:00.000Z");

    const effectiveByMember = (id: string) => (id === "p-b" ? baseB : baseA);

    it("uses the latest active member lab deadline and shares single-member individual extensions across the group", () => {
      const exceptions: DueDateExceptionLike[] = [
        {
          id: 1,
          assignment_id: 10,
          student_id: "p-a",
          assignment_group_id: null,
          hours: 72,
          minutes: 0,
          created_at: "2026-10-09T12:00:00.000Z"
        }
      ];

      // p-a: Oct 10 + 72h = Oct 13 18:00Z; p-b: Oct 12 18:00Z -> shared group deadline is Oct 13 18:00Z
      const forA = computeAuthoritativeAssignmentDueDate({
        assignmentId: 10,
        profileId: "p-a",
        groupId: 50,
        activeGroupMemberProfileIds: ["p-a", "p-b"],
        exceptions,
        getEffectiveDueDateForProfile: effectiveByMember
      });
      const forB = computeAuthoritativeAssignmentDueDate({
        assignmentId: 10,
        profileId: "p-b",
        groupId: 50,
        activeGroupMemberProfileIds: ["p-a", "p-b"],
        exceptions,
        getEffectiveDueDateForProfile: effectiveByMember
      });
      expect(forA.toISOString()).toBe("2026-10-13T18:00:00.000Z");
      expect(forB.toISOString()).toBe("2026-10-13T18:00:00.000Z");
    });

    it("clamps prior negative individual exceptions at 0 and ignores excluded/disabled members", () => {
      const exceptions: DueDateExceptionLike[] = [
        {
          id: 1,
          assignment_id: 10,
          student_id: "p-a",
          assignment_group_id: null,
          hours: -24,
          minutes: 0,
          created_at: "2026-10-08T12:00:00.000Z"
        },
        {
          id: 2,
          assignment_id: 10,
          student_id: "p-disabled",
          assignment_group_id: null,
          hours: 120,
          minutes: 0,
          created_at: "2026-10-09T12:00:00.000Z"
        }
      ];

      const due = computeAuthoritativeAssignmentDueDate({
        assignmentId: 10,
        profileId: "p-a",
        groupId: 50,
        activeGroupMemberProfileIds: ["p-a"],
        exceptions,
        getEffectiveDueDateForProfile: effectiveByMember
      });
      expect(due.toISOString()).toBe("2026-10-10T18:00:00.000Z");
    });

    it("caps at active group early finalization and lifts the cap once reopened", () => {
      const finalizedExceptions: DueDateExceptionLike[] = [
        {
          id: 10,
          assignment_id: 10,
          student_id: null,
          assignment_group_id: 50,
          hours: -48,
          minutes: 0,
          created_at: "2026-10-09T12:00:00.000Z"
        },
        // Individual positive extension does not lift group early finalization
        {
          id: 11,
          assignment_id: 10,
          student_id: "p-a",
          assignment_group_id: null,
          hours: 72,
          minutes: 0,
          created_at: "2026-10-09T13:00:00.000Z"
        }
      ];
      const capped = computeAuthoritativeAssignmentDueDate({
        assignmentId: 10,
        profileId: "p-b",
        groupId: 50,
        activeGroupMemberProfileIds: ["p-a", "p-b"],
        exceptions: finalizedExceptions,
        getEffectiveDueDateForProfile: effectiveByMember
      });
      expect(capped.toISOString()).toBe("2026-10-09T12:00:00.000Z");

      const reopenedExceptions: DueDateExceptionLike[] = [
        ...finalizedExceptions,
        {
          id: 12,
          assignment_id: 10,
          student_id: null,
          assignment_group_id: 50,
          hours: 48,
          minutes: 0,
          created_at: "2026-10-09T14:00:00.000Z"
        }
      ];
      const reopened = computeAuthoritativeAssignmentDueDate({
        assignmentId: 10,
        profileId: "p-b",
        groupId: 50,
        activeGroupMemberProfileIds: ["p-a", "p-b"],
        exceptions: reopenedExceptions,
        getEffectiveDueDateForProfile: effectiveByMember
      });
      // Group net = 0h, p-a individual = +72h -> Oct 13 18:00Z
      expect(reopened.toISOString()).toBe("2026-10-13T18:00:00.000Z");
    });
  });

  describe("findUnreadyActiveSubmissionIds", () => {
    function makeMockSupabase(handlers: {
      submission_files?: () => Promise<{
        data: Array<{ submission_id: number }> | null;
        error: { message: string } | null;
      }>;
      workflow_run_error?: () => Promise<{
        data: Array<{ submission_id: number }> | null;
        error: { message: string } | null;
      }>;
      exam_scanned_submissions?: () => Promise<{
        data: Array<{ submission_id: number | null }> | null;
        error: { message: string } | null;
      }>;
      submissions?: () => Promise<{
        data: Array<{
          id: number;
          is_active?: boolean;
          ingestion_pending?: boolean;
          submitted_via?: string | null;
          run_number?: number | null;
        }> | null;
        error: { message: string } | null;
      }>;
      deferred_replacements?: () => Promise<{
        data: Array<{ id: number; profile_id: string | null; assignment_group_id: number | null }> | null;
        error: { message: string } | null;
      }>;
    }): SupabaseClient<Database> {
      const chain = (resolver: () => Promise<{ data: unknown; error: { message: string } | null }>) => {
        const builder = {
          select: () => builder,
          in: () => builder,
          eq: () => builder,
          gt: () => builder,
          is: () => builder,
          order: () => builder,
          range: () => resolver()
        };
        return builder;
      };
      return {
        from: (table: string) => {
          if (table === "submission_files") {
            return chain(handlers.submission_files ?? (async () => ({ data: [], error: null })));
          }
          if (table === "workflow_run_error") {
            return chain(handlers.workflow_run_error ?? (async () => ({ data: [], error: null })));
          }
          if (table === "exam_scanned_submissions") {
            return chain(handlers.exam_scanned_submissions ?? (async () => ({ data: [], error: null })));
          }
          if (table === "submissions") {
            return chain(handlers.submissions ?? (async () => ({ data: [], error: null })));
          }
          throw new Error(`Unexpected table: ${table}`);
        },
        rpc: (fn: string) => {
          if (fn === "list_live_deferred_replacement_submissions") {
            return chain(handlers.deferred_replacements ?? (async () => ({ data: [], error: null })));
          }
          throw new Error(`Unexpected rpc: ${fn}`);
        }
      } as unknown as SupabaseClient<Database>;
    }

    it("excludes ALL active submissions (including GitHub Actions) when deferred-replacement check fails", async () => {
      const mockClient = makeMockSupabase({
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

      await expect(findUnreadyActiveSubmissionIds(mockClient, candidates, 99)).rejects.toThrow(
        SubmissionReadinessCheckError
      );
      try {
        await findUnreadyActiveSubmissionIds(mockClient, candidates, 99);
      } catch (err) {
        expect(err).toBeInstanceOf(SubmissionReadinessCheckError);
        const rErr = err as SubmissionReadinessCheckError;
        expect(rErr.failedChecks).toEqual(["deferred_replacements"]);
        expect(rErr.unreadySubmissionIds.has(1)).toBe(true);
        expect(rErr.unreadySubmissionIds.has(2)).toBe(true);
      }
    });

    it("isolates upload_files failure while still verifying deferred replacements on other submissions", async () => {
      const mockClient = makeMockSupabase({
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

      try {
        await findUnreadyActiveSubmissionIds(mockClient, candidates, 99);
        throw new Error("Expected SubmissionReadinessCheckError");
      } catch (err) {
        expect(err).toBeInstanceOf(SubmissionReadinessCheckError);
        const rErr = err as SubmissionReadinessCheckError;
        expect(rErr.failedChecks).toEqual(["upload_files"]);
        expect(rErr.unreadySubmissionIds.has(1)).toBe(false); // verified ready GitHub Actions sub
        expect(rErr.unreadySubmissionIds.has(2)).toBe(true); // unverified upload
        expect(rErr.unreadySubmissionIds.has(3)).toBe(true); // verified live deferred replacement
      }
    });

    it("refreshes cached ingestion_pending submissions against live DB state and recovers completed rows", async () => {
      const mockClient = makeMockSupabase({
        submissions: async () => ({
          data: [
            {
              id: 10,
              is_active: true,
              ingestion_pending: false,
              submitted_via: "git",
              run_number: 2
            },
            {
              id: 11,
              is_active: true,
              ingestion_pending: true,
              submitted_via: "git",
              run_number: 3
            }
          ],
          error: null
        }),
        deferred_replacements: async () => ({ data: [], error: null })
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

      const unready = await findUnreadyActiveSubmissionIds(mockClient, candidates, 99);
      expect(unready.has(10)).toBe(false);
      expect(unready.has(11)).toBe(true);
    });

    it("keeps a previously deferred submission unready when recheckActiveStatus sees it was demoted", async () => {
      const mockClient = makeMockSupabase({
        submissions: async () => ({
          data: [
            {
              id: 20,
              is_active: false,
              ingestion_pending: false,
              submitted_via: "git",
              run_number: 4
            }
          ],
          error: null
        }),
        deferred_replacements: async () => ({ data: [], error: null })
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

      const unready = await findUnreadyActiveSubmissionIds(mockClient, candidates, 99, {
        recheckActiveStatus: true
      });
      expect(unready.has(20)).toBe(true);
    });
  });
});
