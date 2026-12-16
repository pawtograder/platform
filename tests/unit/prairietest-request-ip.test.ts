import {
  buildCbtfExamEntryPath,
  buildCbtfExamStartPath,
  getTrustedRequestIp,
  isPathAllowedInCbtfLockdown,
  normalizeClientIp,
  parseCbtfMiddlewareState
} from "@/lib/prairietest/requestIp";

describe("PrairieTest client IP & CBTF lockdown helpers", () => {
  test("normalizeClientIp extracts first X-Forwarded-For IPv4/IPv6 and strips ports/mapped prefixes", () => {
    expect(normalizeClientIp("130.126.247.14, 10.0.0.1, 172.16.0.2")).toBe("130.126.247.14");
    expect(normalizeClientIp("  192.17.180.129  ")).toBe("192.17.180.129");
    expect(normalizeClientIp("130.126.247.14:51234")).toBe("130.126.247.14");
    expect(normalizeClientIp("::ffff:130.126.247.14")).toBe("130.126.247.14");
    expect(normalizeClientIp("2001:db8::1, 10.0.0.1")).toBe("2001:db8::1");
    expect(normalizeClientIp("[2001:db8::1]:443")).toBe("2001:db8::1");
  });

  test("normalizeClientIp fails closed on missing or invalid values", () => {
    expect(normalizeClientIp(null)).toBeNull();
    expect(normalizeClientIp("")).toBeNull();
    expect(normalizeClientIp("not-an-ip")).toBeNull();
    expect(normalizeClientIp("999.1.1.1")).toBeNull();
    expect(normalizeClientIp("2001:db8:::1")).toBeNull();
  });

  test("getTrustedRequestIp honors custom header name", () => {
    const h = new Headers({
      "x-forwarded-for": "10.0.0.1",
      "x-real-ip": "130.126.247.20"
    });
    expect(getTrustedRequestIp(h, "x-forwarded-for")).toBe("10.0.0.1");
    expect(getTrustedRequestIp(h, "x-real-ip")).toBe("130.126.247.20");
  });

  test("isPathAllowedInCbtfLockdown restricts students strictly to active exams", () => {
    const active = [
      {
        class_id: 10,
        assignment_id: 20,
        submission_id: 300,
        attempt_id: 1,
        review_assignment_id: 42,
        submission_review_id: 84,
        attempt_state: "active",
        effective_end: "2026-12-16T15:00:00Z",
        hide_submission_until_exam_access: true
      }
    ];
    expect(isPathAllowedInCbtfLockdown("/cbtf-lockdown", active)).toBe(true);
    expect(isPathAllowedInCbtfLockdown("/cbtf-start/10/20", active)).toBe(true);
    expect(isPathAllowedInCbtfLockdown("/cbtf-start/10/20", [])).toBe(true);
    expect(isPathAllowedInCbtfLockdown("/cbtf-start/10/20/extra", active)).toBe(false);
    expect(isPathAllowedInCbtfLockdown("/cbtf-start/abc/20", active)).toBe(false);
    expect(isPathAllowedInCbtfLockdown("/sign-in", active)).toBe(true);
    expect(isPathAllowedInCbtfLockdown("/auth/callback", active)).toBe(true);
    expect(isPathAllowedInCbtfLockdown("/course/10/assignments/20/submissions/300/files", active)).toBe(true);
    expect(isPathAllowedInCbtfLockdown("/api/submissions/300/files/999", active)).toBe(true);

    expect(buildCbtfExamStartPath(10, 20)).toBe("/cbtf-start/10/20");
    expect(
      buildCbtfExamEntryPath({
        classId: 10,
        assignmentId: 20,
        submissionId: 300,
        reviewAssignmentId: 42,
        submissionReviewId: 84
      })
    ).toBe("/course/10/assignments/20/submissions/300/files?review_assignment_id=42&selected_review_id=84");

    // Other submissions, assignments, courses, discussions, and root must be blocked
    expect(isPathAllowedInCbtfLockdown("/course", active)).toBe(false);
    expect(isPathAllowedInCbtfLockdown("/course/10/discussion", active)).toBe(false);
    expect(isPathAllowedInCbtfLockdown("/course/10/assignments/20", active)).toBe(false);
    expect(isPathAllowedInCbtfLockdown("/course/10/assignments/20/submissions/301/files", active)).toBe(false);
    expect(isPathAllowedInCbtfLockdown("/course/99/assignments/1/submissions/1/files", active)).toBe(false);
    expect(isPathAllowedInCbtfLockdown("/api/submissions/301/files/999", active)).toBe(false);
  });

  test("parseCbtfMiddlewareState parses RPC JSON safely", () => {
    const parsed = parseCbtfMiddlewareState({
      server_now: "2026-12-16T12:00:00Z",
      ip_denied: true,
      is_staff: false,
      denied: true,
      active_exams: [
        {
          class_id: 10,
          assignment_id: 20,
          submission_id: null,
          attempt_id: 5,
          review_assignment_id: 77,
          submission_review_id: 88,
          attempt_state: "waiting_for_submission",
          effective_end: "2026-12-16T13:00:00Z",
          hide_submission_until_exam_access: false
        }
      ]
    });
    expect(parsed?.denied).toBe(true);
    expect(parsed?.active_exams).toHaveLength(1);
    expect(parsed?.active_exams[0].submission_id).toBeNull();
    expect(parsed?.active_exams[0].review_assignment_id).toBe(77);
    expect(parsed?.active_exams[0].submission_review_id).toBe(88);
    expect(parseCbtfMiddlewareState(null)).toBeNull();
  });
});
