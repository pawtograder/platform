/**
 * @jest-environment jsdom
 *
 * #745: instructors looked for a Schedule field on the create queue dialog. Queue schedules come from
 * the office hours calendar, so both queue dialogs now say where that calendar is set and how its
 * events are tied to a queue. This pins the link target (the Calendar section of Course Settings →
 * Integrations, still served from /manage/discord) and the matching rule the text describes.
 *
 * Named tests/unit/issue* so deploy.yml's `--testPathPatterns "tests/unit/issue"` lane runs it.
 */
import { render, screen } from "@testing-library/react";
import { ChakraProvider, defaultSystem } from "@chakra-ui/react";
import QueueScheduleHelp from "@/app/course/[course_id]/manage/office-hours/modals/queueScheduleHelp";

describe("QueueScheduleHelp (#745)", () => {
  it("links to the Calendar section of the Integrations page and states the title rule", () => {
    render(
      <ChakraProvider value={defaultSystem}>
        <QueueScheduleHelp courseId={42} />
      </ChakraProvider>
    );

    const link = screen.getByRole("link", { name: "Course Settings → Integrations → Calendar" });
    expect(link).toHaveAttribute("href", "/course/42/manage/discord#calendar");
    expect(link).toHaveAttribute("target", "_blank");
    expect(screen.getByText(/title ends with the queue name in parentheses/)).toBeInTheDocument();
  });
});
