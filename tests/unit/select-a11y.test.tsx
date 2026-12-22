/**
 * @jest-environment jsdom
 */
import { ChakraProvider } from "@chakra-ui/react";
import { fireEvent, render, screen } from "@testing-library/react";
import type { MultiValueRemoveProps } from "chakra-react-select";
import * as React from "react";
import { AccessibleMultiValueRemove, accessibleSelectComponents } from "@/components/ui/select-a11y";
import StudentGroupPicker from "@/components/ui/student-group-picker";
import { system } from "@/components/ui/theme";

const mockStudentProfiles = [
  { id: "ada", name: "Ada Lovelace" },
  { id: "grace", name: "Grace Hopper" }
];

jest.mock("@/hooks/useCourseController", () => ({
  useAllStudentProfiles: () => mockStudentProfiles
}));

function makeProps(overrides: Partial<MultiValueRemoveProps> = {}): MultiValueRemoveProps {
  return {
    data: { label: "Ada Lovelace", value: "ada" },
    innerProps: {
      "aria-label": "Remove Ada Lovelace",
      onClick: jest.fn()
    },
    isFocused: false,
    selectProps: { isDisabled: false } as MultiValueRemoveProps["selectProps"],
    ...overrides
  } as MultiValueRemoveProps;
}

describe("AccessibleMultiValueRemove (#909)", () => {
  it("renders a native button with the remove label on the same element and tabIndex=-1", () => {
    const { container } = render(
      <ChakraProvider value={system}>
        <AccessibleMultiValueRemove {...makeProps()} />
      </ChakraProvider>
    );
    const btn = screen.getByRole("button", { name: "Remove Ada Lovelace" });
    expect(btn.tagName).toBe("BUTTON");
    expect(btn).toHaveAttribute("type", "button");
    expect(btn).toHaveAttribute("tabindex", "-1");
    expect(btn).not.toBeDisabled();
    // No roleless outer span carries aria-label (aria-prohibited-attr).
    expect(container.querySelector("span[aria-label]")).toBeNull();
    // No unnamed span wears role="button" (aria-command-name).
    expect(container.querySelector('span[role="button"]')).toBeNull();
  });

  it("disables the button when the select is disabled", () => {
    render(
      <ChakraProvider value={system}>
        <AccessibleMultiValueRemove
          {...makeProps({ selectProps: { isDisabled: true } as MultiValueRemoveProps["selectProps"] })}
        />
      </ChakraProvider>
    );
    expect(screen.getByRole("button", { name: "Remove Ada Lovelace" })).toBeDisabled();
  });

  it("stops activation, deletion, navigation, and Tab keys from bubbling to react-select's container", () => {
    const parentKeyDown = jest.fn((e: React.KeyboardEvent) => {
      if (e.key === " ") e.preventDefault();
    });
    render(
      <ChakraProvider value={system}>
        <div onKeyDown={parentKeyDown}>
          <AccessibleMultiValueRemove {...makeProps()} />
        </div>
      </ChakraProvider>
    );
    const btn = screen.getByRole("button", { name: "Remove Ada Lovelace" });

    for (const key of [
      " ",
      "Enter",
      "Backspace",
      "Delete",
      "ArrowDown",
      "ArrowUp",
      "ArrowLeft",
      "ArrowRight",
      "Home",
      "End",
      "PageUp",
      "PageDown",
      "Tab"
    ]) {
      const event = new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true });
      btn.dispatchEvent(event);
      expect(event.defaultPrevented).toBe(false);
    }
    expect(parentKeyDown).not.toHaveBeenCalled();

    // Unrelated navigation keys (e.g. Escape) still bubble normally.
    fireEvent.keyDown(btn, { key: "Escape" });
    expect(parentKeyDown).toHaveBeenCalledTimes(1);
  });

  it("merges custom components while preserving caller MultiValueRemove overrides", () => {
    const CustomRemove = () => <button type="button">x</button>;
    expect(accessibleSelectComponents().MultiValueRemove).toBe(AccessibleMultiValueRemove);
    expect(accessibleSelectComponents({ MultiValueRemove: CustomRemove }).MultiValueRemove).toBe(CustomRemove);
  });

  it("renders accessible chips without extra Tab stops in production StudentGroupPicker and preserves combobox naming", () => {
    const onSelectionChange = jest.fn();
    const { container } = render(
      <ChakraProvider value={system}>
        <StudentGroupPicker
          label="Students"
          required
          selectedStudents={["ada"]}
          onSelectionChange={onSelectionChange}
        />
      </ChakraProvider>
    );

    // Chip remove button is a named native button excluded from sequential Tab order.
    const removeBtn = screen.getByRole("button", { name: "Remove Ada Lovelace" });
    expect(removeBtn.tagName).toBe("BUTTON");
    expect(removeBtn).toHaveAttribute("tabindex", "-1");
    expect(container.querySelector("span[aria-label]")).toBeNull();
    expect(container.querySelector('span[role="button"]')).toBeNull();

    // Combobox inside Field receives the Field's label via htmlFor -> inputId.
    const combobox = screen.getByRole("combobox", { name: /Students/i });
    expect(combobox).toBeInTheDocument();
  });

  it("does not open the menu or mutate selection when pressing ArrowDown then Tab on a focused chip remove button", () => {
    const onSelectionChange = jest.fn();
    render(
      <ChakraProvider value={system}>
        <StudentGroupPicker
          label="Students"
          required
          selectedStudents={["ada"]}
          onSelectionChange={onSelectionChange}
        />
      </ChakraProvider>
    );

    const removeBtn = screen.getByRole("button", { name: "Remove Ada Lovelace" });
    removeBtn.focus();
    fireEvent.keyDown(removeBtn, { key: "ArrowDown" });
    expect(screen.queryByRole("listbox")).toBeNull();

    fireEvent.keyDown(removeBtn, { key: "Tab" });
    expect(onSelectionChange).not.toHaveBeenCalled();
  });
});
