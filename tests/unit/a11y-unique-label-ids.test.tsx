/**
 * @jest-environment jsdom
 *
 * Regression tests for #904 (`duplicate-id-aria` and `form-field-multiple-labels`):
 * - No duplicate `id` attributes anywhere in the rendered subtree.
 * - Each checkbox/radio input has at most one `<label>` pointing at it.
 * - Controls retain their accessible names and helper-text `aria-describedby`.
 */
import { ChakraProvider, Field as ChakraField, RadioGroup, Text, VisuallyHidden } from "@chakra-ui/react";
import { render, screen } from "@testing-library/react";
import * as React from "react";
import { Checkbox } from "@/components/ui/checkbox";
import { Field } from "@/components/ui/field";
import { Radio } from "@/components/ui/radio";
import { system } from "@/components/ui/theme";

function assertUniqueIdsAndSingleLabel(container: HTMLElement) {
  const seen = new Map<string, Element>();
  container.querySelectorAll("[id]").forEach((el) => {
    const id = el.getAttribute("id")!;
    expect(seen.has(id)).toBe(false);
    seen.set(id, el);
  });

  const inputs = container.querySelectorAll<HTMLInputElement>('input[type="checkbox"], input[type="radio"]');
  expect(inputs.length).toBeGreaterThan(0);
  inputs.forEach((input) => {
    const id = input.getAttribute("id");
    let labelCount = 0;
    if (id) {
      labelCount += container.querySelectorAll(`label[for="${CSS.escape(id)}"]`).length;
    }
    // Count an implicit ancestor <label> only when it does not already carry `for={id}`.
    const ancestorLabel = input.closest("label");
    if (ancestorLabel && (!id || ancestorLabel.getAttribute("for") !== id)) {
      labelCount += 1;
    }
    expect(labelCount).toBe(1);
  });
}

describe("unique label ids and single label per checkbox/radio control (#904)", () => {
  it("office-hours Privacy Field pattern: decorative heading + Checkbox keeps single actionable label and helperText", () => {
    const { container } = render(
      <ChakraProvider value={system}>
        <Field helperText="Private requests are only visible to course staff and associated students.">
          <Text textStyle="sm" fontWeight="medium" aria-hidden="true">
            Privacy (Optional)
          </Text>
          <Checkbox>
            <VisuallyHidden>Privacy (Optional): </VisuallyHidden>
            Private
          </Checkbox>
        </Field>
      </ChakraProvider>
    );

    assertUniqueIdsAndSingleLabel(container);
    const checkbox = screen.getByRole("checkbox", { name: /Privacy \(Optional\): Private/i });
    expect(checkbox).toBeInTheDocument();
    expect(screen.getByRole("checkbox", { name: /Private/i })).toBe(checkbox);
    const describedBy = checkbox.getAttribute("aria-describedby");
    expect(describedBy).toBeTruthy();
    expect(document.getElementById(describedBy!)?.textContent).toContain("Private requests are only visible");
  });

  it("MessageInput Enter-to-send pattern: standalone Checkbox with row-reverse has a single label", () => {
    const { container } = render(
      <ChakraProvider value={system}>
        <Checkbox flexDirection="row-reverse">
          <Text as="span" fontSize="xs">
            Enter to send
          </Text>
        </Checkbox>
      </ChakraProvider>
    );

    assertUniqueIdsAndSingleLabel(container);
    expect(screen.getByRole("checkbox", { name: /Enter to send/i })).toBeInTheDocument();
  });

  it("RubricCheckGlobal options/checkbox/radio patterns have no duplicate label ids", () => {
    function RubricCheckHarness() {
      const optionsLabelId = React.useId();
      return (
        <ChakraProvider value={system}>
          <ChakraField.Root>
            <Text fontSize="sm" fontWeight="medium" id={optionsLabelId}>
              Code clarity
            </Text>
            <RadioGroup.Root aria-labelledby={optionsLabelId} value="0">
              <Radio value="0">+ 2 Clear</Radio>
              <Radio value="1">+ 1 Needs work</Radio>
            </RadioGroup.Root>
          </ChakraField.Root>
          <ChakraField.Root>
            <Checkbox aria-label="Tests pass (+5)">
              <Text fontWeight="medium">+5 Tests pass</Text>
            </Checkbox>
          </ChakraField.Root>
          <ChakraField.Root>
            <RadioGroup.Root value="1">
              <RadioGroup.Label srOnly>Design checks</RadioGroup.Label>
              <Radio value="1">
                <Text fontWeight="medium">+3 Modular</Text>
              </Radio>
            </RadioGroup.Root>
          </ChakraField.Root>
        </ChakraProvider>
      );
    }

    const { container } = render(<RubricCheckHarness />);
    assertUniqueIdsAndSingleLabel(container);
    expect(screen.getByRole("radiogroup", { name: "Code clarity" })).toBeInTheDocument();
    expect(screen.getByRole("radiogroup", { name: "Design checks" })).toBeInTheDocument();
    expect(screen.getByRole("checkbox", { name: "+5 Tests pass" })).toBeInTheDocument();
  });
});
