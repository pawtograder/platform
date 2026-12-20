/**
 * @jest-environment jsdom
 */
import { ChakraProvider } from "@chakra-ui/react";
import { fireEvent, render, screen } from "@testing-library/react";
import { Select, type MultiValueRemoveProps } from "chakra-react-select";
import * as React from "react";
import { Field } from "@/components/ui/field";
import { AccessibleMultiValueRemove, accessibleSelectComponents } from "@/components/ui/select-a11y";
import { system } from "@/components/ui/theme";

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
  it("renders a native button with the remove label on the same element", () => {
    const { container } = render(
      <ChakraProvider value={system}>
        <AccessibleMultiValueRemove {...makeProps()} />
      </ChakraProvider>
    );
    const btn = screen.getByRole("button", { name: "Remove Ada Lovelace" });
    expect(btn.tagName).toBe("BUTTON");
    expect(btn).toHaveAttribute("type", "button");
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

  it("fixes multi-value chips inside a real chakra-react-select inside Field and preserves combobox naming", () => {
    type Opt = { label: string; value: string };
    const options: Opt[] = [
      { label: "Ada Lovelace", value: "ada" },
      { label: "Grace Hopper", value: "grace" }
    ];
    const { container } = render(
      <ChakraProvider value={system}>
        <Field label="Students" required>
          <Select<Opt, true>
            isMulti
            components={accessibleSelectComponents<Opt, true>()}
            options={options}
            value={[options[0]]}
            onChange={() => {}}
          />
        </Field>
      </ChakraProvider>
    );

    // Chip remove button is a named native button; no roleless span[aria-label] or unnamed span[role="button"].
    const removeBtn = screen.getByRole("button", { name: "Remove Ada Lovelace" });
    expect(removeBtn.tagName).toBe("BUTTON");
    expect(container.querySelector("span[aria-label]")).toBeNull();
    expect(container.querySelector('span[role="button"]')).toBeNull();

    // Combobox inside Field receives the Field's label via htmlFor -> inputId.
    const combobox = screen.getByRole("combobox", { name: /Students/i });
    expect(combobox).toBeInTheDocument();
  });

  it("does not open the menu or select an option when pressing ArrowDown then Tab on a focused chip remove button", () => {
    type Opt = { label: string; value: string };
    const options: Opt[] = [
      { label: "Ada Lovelace", value: "ada" },
      { label: "Grace Hopper", value: "grace" }
    ];
    const onChange = jest.fn();
    render(
      <ChakraProvider value={system}>
        <Field label="Students" required>
          <Select<Opt, true>
            isMulti
            components={accessibleSelectComponents<Opt, true>()}
            options={options}
            value={[options[0]]}
            onChange={onChange}
          />
        </Field>
      </ChakraProvider>
    );

    const removeBtn = screen.getByRole("button", { name: "Remove Ada Lovelace" });
    removeBtn.focus();
    fireEvent.keyDown(removeBtn, { key: "ArrowDown" });
    expect(screen.queryByRole("listbox")).toBeNull();

    fireEvent.keyDown(removeBtn, { key: "Tab" });
    expect(onChange).not.toHaveBeenCalled();
  });
});
