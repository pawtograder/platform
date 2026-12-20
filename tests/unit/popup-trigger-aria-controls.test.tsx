/**
 * @jest-environment jsdom
 *
 * Pins the ARIA reference invariants surfaced by #903:
 * 1. Closed Chakra popup triggers (Popover, Menu, Dialog) never leave a
 *    dangling `aria-controls` — either the referenced content stays mounted in
 *    the DOM or (`lazyMount unmountOnExit`) `aria-controls` is omitted.
 * 2. `Switch` spreads `getLabelProps()` onto its visible `<span>` label so
 *    `ChakraSwitch.Root`'s `aria-labelledby` resolves without introducing a
 *    second `<label>`.
 * 3. `RadioCardRoot` with `<RadioCardLabel srOnly>` and `RadioGroup.Root` with
 *    `<RadioGroup.Label srOnly>` resolve `aria-labelledby` with no dangling ids.
 */
import { Button, ChakraProvider, RadioGroup } from "@chakra-ui/react";
import { render, screen } from "@testing-library/react";
import * as React from "react";
import { DialogBody, DialogContent, DialogRoot, DialogTrigger } from "@/components/ui/dialog";
import { Field } from "@/components/ui/field";
import { MenuContent, MenuItem, MenuRoot, MenuTrigger } from "@/components/ui/menu";
import { PopoverBody, PopoverContent, PopoverRoot, PopoverTrigger } from "@/components/ui/popover";
import { Radio } from "@/components/ui/radio";
import { RadioCardItem, RadioCardLabel, RadioCardRoot } from "@/components/ui/radio-card";
import { Switch } from "@/components/ui/switch";
import { system } from "@/components/ui/theme";

function renderClosed(ui: React.ReactElement) {
  render(<ChakraProvider value={system}>{ui}</ChakraProvider>);
  const trigger = document.querySelector("[aria-haspopup]");
  if (!trigger) throw new Error("no popup trigger rendered");
  return trigger;
}

/** Readable summary of what aria-controls points at, for assertion messages. */
function controlsResolution(trigger: Element): string {
  const value = trigger.getAttribute("aria-controls");
  if (value === null) return "absent";
  return value
    .split(/\s+/)
    .filter(Boolean)
    .map((id) => `${id}=${document.getElementById(id) ? "resolves" : "MISSING"}`)
    .join(" ");
}

/** Every id in aria-controls must resolve; no attribute at all is also fine. */
function expectNoDanglingControls(trigger: Element) {
  expect(controlsResolution(trigger)).not.toContain("MISSING");
}

function expectNoDanglingAriaLabelledBy(container: HTMLElement) {
  const elements = container.querySelectorAll("[aria-labelledby]");
  expect(elements.length).toBeGreaterThan(0);
  elements.forEach((el) => {
    const ids = (el.getAttribute("aria-labelledby") ?? "").split(/\s+/).filter(Boolean);
    expect(ids.length).toBeGreaterThan(0);
    for (const id of ids) {
      expect(document.getElementById(id)).not.toBeNull();
    }
  });
}

describe("closed popup triggers do not leave a dangling aria-controls (#903)", () => {
  it("popover", () => {
    expectNoDanglingControls(
      renderClosed(
        <PopoverRoot>
          <PopoverTrigger asChild>
            <Button>open</Button>
          </PopoverTrigger>
          <PopoverContent>
            <PopoverBody>body</PopoverBody>
          </PopoverContent>
        </PopoverRoot>
      )
    );
  });

  it("popover with lazyMount unmountOnExit", () => {
    const trigger = renderClosed(
      <PopoverRoot lazyMount unmountOnExit>
        <PopoverTrigger asChild>
          <Button>open</Button>
        </PopoverTrigger>
        <PopoverContent>
          <PopoverBody>body</PopoverBody>
        </PopoverContent>
      </PopoverRoot>
    );
    // Nothing is mounted to point at, so the attribute has to be gone.
    expect(trigger.getAttribute("aria-controls")).toBeNull();
  });

  it("menu", () => {
    expectNoDanglingControls(
      renderClosed(
        <MenuRoot>
          <MenuTrigger asChild>
            <Button>open</Button>
          </MenuTrigger>
          <MenuContent>
            <MenuItem value="a">A</MenuItem>
          </MenuContent>
        </MenuRoot>
      )
    );
  });

  it("dialog", () => {
    expectNoDanglingControls(
      renderClosed(
        <DialogRoot>
          <DialogTrigger asChild>
            <Button>open</Button>
          </DialogTrigger>
          <DialogContent>
            <DialogBody>body</DialogBody>
          </DialogContent>
        </DialogRoot>
      )
    );
  });
});

describe("Switch and radio groups resolve aria-labelledby without dangling ids (#903)", () => {
  it("Switch attaches the label id to its span without rendering a second <label>", () => {
    const { container } = render(
      <ChakraProvider value={system}>
        <Switch>Show descriptions</Switch>
      </ChakraProvider>
    );
    expectNoDanglingAriaLabelledBy(container);
    // Only the Switch.Root itself should be a <label> element.
    expect(container.querySelectorAll("label")).toHaveLength(1);
    const labelSpan = container.querySelector('span[data-part="label"]');
    expect(labelSpan).not.toBeNull();
    expect(labelSpan?.getAttribute("id")).toBeTruthy();
    expect(screen.getByRole("checkbox", { name: "Show descriptions" })).toHaveAccessibleName("Show descriptions");
  });

  it("Switch exposes screen-reader guidance via aria-describedby without replacing the short accessible name", () => {
    render(
      <ChakraProvider value={system}>
        <Switch inputProps={{ "aria-describedby": "editor-hint" }}>New editor view</Switch>
        <span id="editor-hint">Turn off for a plain text code view that is easier to read with a screen reader.</span>
      </ChakraProvider>
    );
    const input = screen.getByRole("checkbox", { name: "New editor view" });
    expect(input).toHaveAccessibleName("New editor view");
    expect(input).toHaveAccessibleDescription(
      "Turn off for a plain text code view that is easier to read with a screen reader."
    );
  });

  it("Switch without visible children honors aria-label with no dangling aria-labelledby", () => {
    const { container } = render(
      <ChakraProvider value={system}>
        <Switch aria-label="Roster sync for CS 3200" />
      </ChakraProvider>
    );
    const input = screen.getByRole("checkbox", { name: "Roster sync for CS 3200" });
    expect(input).toHaveAccessibleName("Roster sync for CS 3200");
    expect(input).not.toHaveAttribute("aria-labelledby");
    expect(container.querySelectorAll("[aria-labelledby]")).toHaveLength(0);
  });

  it("Switch preserves explicit inputProps['aria-label'] when visible children are also rendered", () => {
    const { container } = render(
      <ChakraProvider value={system}>
        <Switch
          inputProps={{
            "aria-label": "Enable stored gradebook column groups for this course"
          }}
        >
          Use stored gradebook column groups
        </Switch>
      </ChakraProvider>
    );
    const input = screen.getByRole("checkbox", {
      name: "Enable stored gradebook column groups for this course"
    });
    expect(input).toHaveAccessibleName("Enable stored gradebook column groups for this course");
    expect(input).not.toHaveAttribute("aria-labelledby");
    expect(screen.getByText("Use stored gradebook column groups")).toBeInTheDocument();
    expect(container.querySelectorAll("[aria-labelledby]")).toHaveLength(0);
  });

  it("RadioCardRoot linked to surrounding Field label resolves aria-labelledby without duplicating Topic text", () => {
    function TopicFieldHarness() {
      const topicLabelId = React.useId();
      return (
        <ChakraProvider value={system}>
          <Field label="Topic" ids={{ label: topicLabelId }}>
            <RadioCardRoot name="topic_id" value="1" aria-labelledby={topicLabelId}>
              <RadioCardItem value="1" label="General" />
            </RadioCardRoot>
          </Field>
        </ChakraProvider>
      );
    }

    const { container } = render(<TopicFieldHarness />);
    expectNoDanglingAriaLabelledBy(container);
    // Strict single "Topic" text node so exact text locators stay unambiguous.
    expect(screen.getAllByText("Topic", { exact: true })).toHaveLength(1);
    expect(screen.getByRole("radiogroup", { name: "Topic" })).toBeInTheDocument();
  });

  it("RadioCardRoot with sr-only RadioCardLabel resolves aria-labelledby", () => {
    const { container } = render(
      <ChakraProvider value={system}>
        <RadioCardRoot name="topic_id" value="1">
          <RadioCardLabel srOnly>Topic</RadioCardLabel>
          <RadioCardItem value="1" label="General" />
        </RadioCardRoot>
      </ChakraProvider>
    );
    expectNoDanglingAriaLabelledBy(container);
    expect(screen.getByRole("radiogroup", { name: "Topic" })).toBeInTheDocument();
  });

  it("RadioGroup.Root with sr-only RadioGroup.Label resolves aria-labelledby", () => {
    const { container } = render(
      <ChakraProvider value={system}>
        <RadioGroup.Root value="1">
          <RadioGroup.Label srOnly>Style checks</RadioGroup.Label>
          <Radio value="1">Good formatting</Radio>
        </RadioGroup.Root>
      </ChakraProvider>
    );
    expectNoDanglingAriaLabelledBy(container);
    expect(screen.getByRole("radiogroup", { name: "Style checks" })).toBeInTheDocument();
  });
});
