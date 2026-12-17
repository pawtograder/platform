/**
 * @jest-environment node
 */
import fs from "fs";
import path from "path";
import {
  MAX_REMINDER_INTERVAL_HOURS,
  MAX_REVIEW_DUE_HOURS,
  normalizeCcEmails,
  normalizeProfileIdSubset,
  numberInputValueAs
} from "@/app/course/[course_id]/manage/assignments/new/form";

const MIGRATION_PATH = path.resolve(
  __dirname,
  "../../supabase/migrations/20261218040000_grading_assignment_defaults_and_reminders.sql"
);

describe("grading assignment defaults validation and helpers", () => {
  it("caps review due hours at 8760 (1 year) and reminder interval at 672 (28 days, < 30-day lookback)", () => {
    expect(MAX_REVIEW_DUE_HOURS).toBe(8760);
    expect(MAX_REMINDER_INTERVAL_HOURS).toBe(672);
    expect(MAX_REMINDER_INTERVAL_HOURS).toBeLessThan(720);
  });

  it("coerces numeric inputs without producing NaN", () => {
    const withDefault72 = numberInputValueAs(72);
    expect(withDefault72("")).toBe(72);
    expect(withDefault72(null)).toBe(72);
    expect(withDefault72(undefined)).toBe(72);
    expect(withDefault72("not-a-number")).toBe(72);
    expect(withDefault72("0")).toBe(0);
    expect(withDefault72("48")).toBe(48);
    expect(withDefault72("1.5")).toBe(1.5);

    const withNullFallback = numberInputValueAs(null);
    expect(withNullFallback("")).toBeNull();
    expect(withNullFallback("12")).toBe(12);
  });

  it("normalizes CC emails and grader subset profile IDs", () => {
    expect(normalizeCcEmails(null)).toEqual({ emails: [] });
    expect(normalizeCcEmails({ emails: [" a@example.edu ", "", "b@example.edu", 123] })).toEqual({
      emails: ["a@example.edu", "b@example.edu"]
    });
    expect(normalizeProfileIdSubset([" id-1 ", "id-1", "", "id-2", null])).toEqual(["id-1", "id-2"]);
    expect(normalizeProfileIdSubset("not-an-array")).toEqual([]);
  });

  it("enforces matching caps, updated_at return, and stranded-review eligibility in migration SQL", () => {
    const sql = fs.readFileSync(MIGRATION_PATH, "utf8");

    // Reminder interval <= 672 enforced in both table CHECK constraints and the save RPC.
    expect(sql).toMatch(/grading_assignment_default_profiles_reminder_interval_check[\s\S]*?<=\s*672/);
    expect(sql).toMatch(/assignments_late_grading_reminder_interval_check[\s\S]*?<=\s*672/);
    expect(sql).toMatch(/p_late_grading_reminder_interval_hours\s*>\s*672/);

    // save_assignment_grading_reminders returns timestamptz (updated_at) for rollback markers.
    expect(sql).toMatch(
      /CREATE OR REPLACE FUNCTION public\.save_assignment_grading_reminders[\s\S]*?RETURNS timestamptz/
    );
    expect(sql).toMatch(/RETURNING updated_at INTO v_updated_at;[\s\S]*?RETURN v_updated_at;/);

    // Both batch and single-submission stranded_ra CTEs check active role, capability, and exclusions.
    const strandedBlocks =
      sql.match(/WITH stranded_ra AS \([\s\S]*?ORDER BY ra\.assignee_profile_id, ra\.id DESC/g) ?? [];
    expect(strandedBlocks).toHaveLength(2);
    for (const block of strandedBlocks) {
      expect(block).toContain("ur.disabled = false");
      expect(block).toContain("rc.capability = 'grade_submissions'");
      expect(block).toContain("NOT (ra.assignee_profile_id = ANY(v_excluded_profiles))");
    }
  });
});
