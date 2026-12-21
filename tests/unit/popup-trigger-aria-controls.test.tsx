/**
 * @jest-environment jsdom
 *
 * Pins the ARIA reference invariants surfaced by #903 against the real
 * production components:
 * 1. Closed Chakra popup triggers (Popover, Menu, Dialog) never leave a
 *    dangling `aria-controls`.
 * 2. `Switch` resolves `aria-labelledby` onto its visible `<span>` label
 *    without introducing a second `<label>`, while preserving explicit
 *    `inputProps["aria-label"]` and no-children `aria-label`.
 * 3. `CodeFile` exposes its screen-reader editor toggle guidance via
 *    `aria-describedby` while keeping `"New editor view"` as the short name.
 * 4. `NewDiscussionThread` links its Topic `RadioCardRoot` to the surrounding
 *    `Field`'s visible label without duplicating `"Topic"` text or leaving
 *    dangling `aria-labelledby` ids.
 */
import { Button, ChakraProvider } from "@chakra-ui/react";
import { render, screen } from "@testing-library/react";
import * as React from "react";
import NewDiscussionThread from "@/app/course/[course_id]/discussion/new/page";
import CodeFile from "@/components/ui/code-file";
import { DialogBody, DialogContent, DialogRoot, DialogTrigger } from "@/components/ui/dialog";
import { MenuContent, MenuItem, MenuRoot, MenuTrigger } from "@/components/ui/menu";
import { PopoverBody, PopoverContent, PopoverRoot, PopoverTrigger } from "@/components/ui/popover";
import { Switch } from "@/components/ui/switch";
import { system } from "@/components/ui/theme";

jest.mock("next/navigation", () => ({
  useParams: () => ({ course_id: "42" }),
  useRouter: () => ({ push: jest.fn() })
}));

jest.mock("@/hooks/useUserPreferences", () => ({
  useUserPreferences: () => ({
    preferences: { grading: { useMonacoEditor: true } },
    updatePreferences: jest.fn(),
    isSaving: false
  })
}));

jest.mock("@/lib/remark-escape-html", () => ({ __esModule: true, default: () => () => {} }));
jest.mock("@/components/ui/markdown", () => ({
  __esModule: true,
  default: ({ children }: { children?: React.ReactNode }) => <div>{children}</div>
}));

jest.mock("@/components/ui/code-file-monaco", () => ({
  __esModule: true,
  default: React.forwardRef(function MockMonaco() {
    return <div data-testid="mock-monaco" />;
  })
}));

jest.mock("@/components/ui/code-file-plain", () => ({
  __esModule: true,
  default: React.forwardRef(function MockPlain() {
    return <div data-testid="mock-plain" />;
  })
}));

jest.mock("@/components/ui/code-file-starry-night", () => ({
  __esModule: true,
  default: function MockStarryNight() {
    return <div data-testid="mock-starry-night" />;
  }
}));

jest.mock("@/components/ui/message-input", () => ({
  __esModule: true,
  default: function MockMessageInput() {
    return <textarea aria-label="Message" />;
  }
}));

jest.mock("@/hooks/useClassProfiles", () => ({
  useClassProfiles: () => ({
    private_profile_id: "priv-1",
    public_profile_id: "pub-1",
    public_profile: { name: "Quiet Otter" },
    isReadOnly: false
  })
}));

const mockTopics = [
  { id: 1, topic: "General", description: "General class discussion", color: "blue", ordinal: 1, assignment_id: null },
  { id: 2, topic: "Logistics", description: "Course logistics", color: "green", ordinal: 2, assignment_id: null }
];

jest.mock("@/hooks/useCourseController", () => ({
  useAssignments: () => [],
  useDiscussionTopics: () => mockTopics,
  useCourseController: () => ({
    discussionThreadTeasers: { create: jest.fn() }
  })
}));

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

describe("Switch, CodeFile, and NewDiscussionThread resolve aria-labelledby without dangling ids (#903)", () => {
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

  it("CodeFile exposes screen-reader guidance via aria-describedby without replacing its short accessible name", () => {
    const { container } = render(
      <ChakraProvider value={system}>
        <CodeFile file={{ id: 1, name: "main.ts", contents: "export {};" } as never} />
      </ChakraProvider>
    );
    expectNoDanglingAriaLabelledBy(container);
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

  it("NewDiscussionThread links Topic RadioCardRoot to its Field label without duplicating Topic text", () => {
    const { container } = render(
      <ChakraProvider value={system}>
        <NewDiscussionThread />
      </ChakraProvider>
    );
    expectNoDanglingAriaLabelledBy(container);
    // Strict single "Topic" text node so exact text locators stay unambiguous.
    expect(screen.getAllByText("Topic", { exact: true })).toHaveLength(1);
    expect(screen.getByRole("radiogroup", { name: "Topic" })).toBeInTheDocument();
  });
});
