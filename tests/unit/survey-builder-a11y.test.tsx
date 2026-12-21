import React from "react";
import { ChakraProvider, defaultSystem } from "@chakra-ui/react";
import { fireEvent, render, screen } from "@testing-library/react";
import SurveyBuilder from "@/components/survey/SurveyBuilder";

jest.mock("@/components/ui/tooltip", () => ({
  Tooltip: ({ children }: { children: React.ReactNode }) => <>{children}</>
}));

function renderBuilder(initialJson?: string) {
  const onChange = jest.fn();
  const result = render(
    <ChakraProvider value={defaultSystem}>
      <SurveyBuilder initialJson={initialJson} onChange={onChange} />
    </ChakraProvider>
  );
  return { ...result, onChange };
}

/** Checks that an element has a real accessible name from <label htmlFor>, aria-label, or aria-labelledby. */
function getProgrammaticLabel(el: HTMLElement): string {
  const ariaLabel = el.getAttribute("aria-label")?.trim();
  if (ariaLabel) return ariaLabel;

  const labelledBy = el.getAttribute("aria-labelledby");
  if (labelledBy) {
    const text = labelledBy
      .split(/\s+/)
      .map((id) => document.getElementById(id)?.textContent?.trim() ?? "")
      .join(" ")
      .trim();
    if (text) return text;
  }

  if (el.id) {
    const label = document.querySelector(`label[for="${CSS.escape(el.id)}"]`);
    const text = label?.textContent?.trim();
    if (text) return text;
  }

  const wrappingLabel = el.closest("label");
  if (wrappingLabel?.textContent?.trim()) {
    return wrappingLabel.textContent.trim();
  }

  return "";
}

describe("SurveyBuilder accessibility (QA J-6)", () => {
  it("has no nested interactive controls inside accordion triggers and keeps trigger names clean", () => {
    const { container } = renderBuilder();

    fireEvent.click(screen.getByRole("button", { name: "+ Single Choice" }));
    fireEvent.click(screen.getByRole("button", { name: "+ Rating" }));

    // WCAG / axe nested-interactive: no button or interactive control may sit inside another button.
    const buttons = Array.from(container.querySelectorAll("button"));
    expect(buttons.length).toBeGreaterThan(0);
    for (const button of buttons) {
      const nestedInteractive = button.querySelectorAll(
        'button, [role="button"], a[href], input, select, textarea, [tabindex]:not([tabindex="-1"])'
      );
      expect(nestedInteractive).toHaveLength(0);
    }

    // Accordion trigger name should be the question heading + type badge, without Move/Delete button labels.
    const trigger1 = screen.getByRole("button", { name: /question_1.*Single Choice/i });
    expect(trigger1).not.toHaveTextContent(/Move|Delete/i);

    // Move and Delete controls are real buttons outside the accordion trigger, with question context.
    const moveDown1 = screen.getByRole("button", { name: /Move question 1 \(question_1\) down/i });
    expect(moveDown1.tagName).toBe("BUTTON");
    expect(trigger1.contains(moveDown1)).toBe(false);

    const delete2 = screen.getByRole("button", { name: /Delete question 2 \(question_2\)/i });
    expect(delete2.tagName).toBe("BUTTON");
  });

  it("labels every input and textarea (including Rating min/max and Low/High end labels) with explicit labels", () => {
    const { container } = renderBuilder();

    fireEvent.click(screen.getByRole("button", { name: "+ Single Choice" }));
    fireEvent.click(screen.getByRole("button", { name: "+ Rating" }));
    fireEvent.click(screen.getByRole("button", { name: "+ Yes / No" }));

    // Rating min/max number inputs must be explicitly labeled via <label htmlFor>, not unlabeled.
    const minInput = screen.getByLabelText(/Minimum\s*\(Question 2\)/i);
    const maxInput = screen.getByLabelText(/Maximum\s*\(Question 2\)/i);
    expect(minInput).toHaveAttribute("type", "number");
    expect(maxInput).toHaveAttribute("type", "number");

    // Low/High end labels must be explicitly labeled via <label htmlFor>, not placeholder-only.
    const lowEnd = screen.getByLabelText(/Low end label\s*\(Question 2\)/i);
    const highEnd = screen.getByLabelText(/High end label\s*\(Question 2\)/i);
    expect(lowEnd.id).toBeTruthy();
    expect(container.querySelector(`label[for="${CSS.escape(lowEnd.id)}"]`)).not.toBeNull();
    expect(highEnd.id).toBeTruthy();
    expect(container.querySelector(`label[for="${CSS.escape(highEnd.id)}"]`)).not.toBeNull();

    // Every input and textarea in the visual builder must have a programmatic label.
    const controls = Array.from(container.querySelectorAll("input, textarea")) as HTMLElement[];
    expect(controls.length).toBeGreaterThan(0);
    for (const control of controls) {
      expect(getProgrammaticLabel(control)).not.toBe("");
    }
  });

  it("gives each question's name field distinct question context and preserves duplicate-name validation", () => {
    renderBuilder();

    fireEvent.click(screen.getByRole("button", { name: "+ Single Choice" }));
    fireEvent.click(screen.getByRole("button", { name: "+ Rating" }));

    const q1Name = screen.getByLabelText("Question 1 name");
    const q2Name = screen.getByLabelText("Question 2 name");
    expect(q1Name).toHaveValue("question_1");
    expect(q2Name).toHaveValue("question_2");

    // Trigger duplicate name and verify aria-invalid + status region still work.
    fireEvent.change(q2Name, { target: { value: "question_1" } });

    expect(q1Name).toHaveAttribute("aria-invalid", "true");
    expect(q2Name).toHaveAttribute("aria-invalid", "true");
    expect(screen.getByRole("status")).toHaveTextContent(
      '"question_1" is used by page 1, question 1 and page 1, question 2.'
    );
  });

  it("allows reordering and deleting questions via the sibling action buttons", () => {
    renderBuilder();

    fireEvent.click(screen.getByRole("button", { name: "+ Single Choice" }));
    fireEvent.click(screen.getByRole("button", { name: "+ Rating" }));

    // Move question 1 down so question_2 becomes question 1.
    fireEvent.click(screen.getByRole("button", { name: /Move question 1 \(question_1\) down/i }));
    expect(screen.getByLabelText("Question 1 name")).toHaveValue("question_2");
    expect(screen.getByLabelText("Question 2 name")).toHaveValue("question_1");

    // Delete question 1 (question_2) so only question_1 remains.
    fireEvent.click(screen.getByRole("button", { name: /Delete question 1 \(question_2\)/i }));
    expect(screen.getByLabelText("Question 1 name")).toHaveValue("question_1");
    expect(screen.queryByLabelText("Question 2 name")).toBeNull();
  });

  it("keeps focus on an enabled move control of the moved question when moving to the top or bottom boundary", () => {
    renderBuilder();

    fireEvent.click(screen.getByRole("button", { name: "+ Single Choice" }));
    fireEvent.click(screen.getByRole("button", { name: "+ Rating" }));
    fireEvent.click(screen.getByRole("button", { name: "+ Yes / No" }));

    // Move question 3 (index 2) up to index 1: Move Up stays enabled, so focus remains on Move Up.
    const moveQ3Up = screen.getByRole("button", { name: /Move question 3 \(question_3\) up/i });
    moveQ3Up.focus();
    fireEvent.click(moveQ3Up);

    const movedQ3UpAtMiddle = screen.getByRole("button", { name: /Move question 2 \(question_3\) up/i });
    expect(movedQ3UpAtMiddle).not.toBeDisabled();
    expect(document.activeElement).toBe(movedQ3UpAtMiddle);
    expect(document.activeElement).not.toBe(document.body);

    // Move question_3 up again from index 1 -> index 0: its Move Up becomes disabled,
    // so focus transfers to its still-enabled Move Down button rather than dropping to <body>.
    fireEvent.click(movedQ3UpAtMiddle);

    const movedQ3UpAtTop = screen.getByRole("button", { name: /Move question 1 \(question_3\) up/i });
    const movedQ3DownAtTop = screen.getByRole("button", { name: /Move question 1 \(question_3\) down/i });
    expect(movedQ3UpAtTop).toBeDisabled();
    expect(movedQ3DownAtTop).not.toBeDisabled();
    expect(document.activeElement).toBe(movedQ3DownAtTop);
    expect(document.activeElement).not.toBe(document.body);

    // Move question_1 (currently at index 1, length - 2) down to index 2 (last): its Move Down becomes disabled,
    // so focus transfers to its still-enabled Move Up button rather than dropping to <body>.
    const moveQ1Down = screen.getByRole("button", { name: /Move question 2 \(question_1\) down/i });
    moveQ1Down.focus();
    fireEvent.click(moveQ1Down);

    const movedQ1DownAtBottom = screen.getByRole("button", { name: /Move question 3 \(question_1\) down/i });
    const movedQ1UpAtBottom = screen.getByRole("button", { name: /Move question 3 \(question_1\) up/i });
    expect(movedQ1DownAtBottom).toBeDisabled();
    expect(movedQ1UpAtBottom).not.toBeDisabled();
    expect(document.activeElement).toBe(movedQ1UpAtBottom);
    expect(document.activeElement).not.toBe(document.body);
  });

  it("keeps focus on an enabled move control when moving a page to the top or bottom boundary", () => {
    renderBuilder(
      JSON.stringify({
        pages: [
          { name: "page1", elements: [] },
          { name: "page2", elements: [] }
        ]
      })
    );

    // Move page2 (index 1) up to index 0: Move Up becomes disabled, focus moves to Move Down.
    const movePage2Up = screen.getByRole("button", { name: /Move page2 up/i });
    movePage2Up.focus();
    fireEvent.click(movePage2Up);

    const movedPage2Up = screen.getByRole("button", { name: /Move page2 up/i });
    const movedPage2Down = screen.getByRole("button", { name: /Move page2 down/i });
    expect(movedPage2Up).toBeDisabled();
    expect(movedPage2Down).not.toBeDisabled();
    expect(document.activeElement).toBe(movedPage2Down);
    expect(document.activeElement).not.toBe(document.body);

    // Move page2 (index 0) back down to index 1 (last): Move Down becomes disabled, focus moves to Move Up.
    fireEvent.click(movedPage2Down);

    const movedPage2DownAtBottom = screen.getByRole("button", { name: /Move page2 down/i });
    const movedPage2UpAtBottom = screen.getByRole("button", { name: /Move page2 up/i });
    expect(movedPage2DownAtBottom).toBeDisabled();
    expect(movedPage2UpAtBottom).not.toBeDisabled();
    expect(document.activeElement).toBe(movedPage2UpAtBottom);
    expect(document.activeElement).not.toBe(document.body);
  });
});
