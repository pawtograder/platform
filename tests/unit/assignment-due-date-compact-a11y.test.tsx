/**
 * Regression test for PR #1486 (`aria-hidden-focus` in compact `AssignmentDueDate`).
 *
 * Chakra's `<Icon>` renders `<svg aria-hidden="true">` by default. Putting `tabIndex={0}` directly
 * on `<Icon>` makes an aria-hidden element keyboard-focusable, which fails axe-core WCAG 2.1 AA
 * (`aria-hidden-focus`) on every student submission page whose late-token note renders in compact
 * mode. The tooltip trigger must be a non-hidden focusable wrapper around an `aria-hidden` icon.
 */
import { render, screen } from "@testing-library/react";
import { ChakraProvider, defaultSystem } from "@chakra-ui/react";
import { AssignmentDueDate } from "@/components/ui/assignment-due-date";
import type { Assignment } from "@/utils/supabase/DatabaseTypes";

jest.mock("@/lib/TimeZoneProvider", () => ({
  useTimeZone: () => ({ timeZone: "America/New_York" })
}));

jest.mock("@/hooks/useCourseFeatures", () => ({
  useSuggestedDueDateEmphasisEnabled: () => false
}));

jest.mock("@/hooks/useClassProfiles", () => ({
  useClassProfiles: () => ({
    private_profile_id: "student-1",
    role: {
      classes: {
        id: 1,
        late_tokens_per_student: 2
      }
    }
  })
}));

jest.mock("@/hooks/useCourseController", () => ({
  useCourseController: () => ({
    assignmentDueDateExceptions: { create: jest.fn() }
  }),
  useAssignmentGroupForUser: () => undefined,
  useLateTokens: () => [],
  useAssignmentDueDate: () => ({
    dueDate: new Date("2026-01-01T23:59:00Z"),
    originalDueDate: new Date("2026-01-01T23:59:00Z"),
    hoursExtended: -1,
    isFinalizedEarly: true,
    lateTokensConsumed: 0
  })
}));

const baseAssignment = {
  id: 42,
  title: "HW 1",
  due_date: "2026-01-01T23:59:00Z",
  suggested_due_date: null,
  max_late_tokens: 2,
  require_tokens_before_due_date: false
} as unknown as Assignment;

describe("AssignmentDueDate compact late-token tooltip trigger", () => {
  it("keeps tabIndex and accessible name off the aria-hidden SVG icon", () => {
    render(
      <ChakraProvider value={defaultSystem}>
        <AssignmentDueDate assignment={baseAssignment} showLateTokenButton showDue compact />
      </ChakraProvider>
    );

    const trigger = screen.getByRole("img", {
      name: "You may not extend the due date for this assignment as you finalized early"
    });
    expect(trigger.tagName.toLowerCase()).toBe("span");
    expect(trigger).toHaveAttribute("tabindex", "0");
    expect(trigger).not.toHaveAttribute("aria-hidden", "true");

    const svg = trigger.querySelector("svg");
    expect(svg).not.toBeNull();
    expect(svg).toHaveAttribute("aria-hidden", "true");
    expect(svg).not.toHaveAttribute("tabindex");
  });
});
