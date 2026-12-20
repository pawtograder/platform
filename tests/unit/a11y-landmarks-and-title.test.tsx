/**
 * @jest-environment jsdom
 *
 * Regression tests for #907:
 * - `/course/canvas-classes` renders a `<main id="main-content" tabIndex={-1}>` landmark.
 * - `/poll/[course_id]` renders a `<main id="main-content" tabIndex={-1}>` landmark in
 *   both the invalid-course-id branch and the main poll branch.
 * - Discussion thread page title always includes the product brand name and never leaves
 *   a stale thread subject when navigating between threads.
 */
import { ChakraProvider } from "@chakra-ui/react";
import { render, screen } from "@testing-library/react";
import * as React from "react";
import CanvasClasses from "@/app/course/canvas-classes/page";
import PollRespondPage from "@/app/poll/[course_id]/page";
import { system } from "@/components/ui/theme";
import { formatDiscussionThreadTitle, useDiscussionThreadDocumentTitle } from "@/lib/discussionTitle";

const mockUseParams = jest.fn();
const mockPush = jest.fn();

jest.mock("next/navigation", () => ({
  useParams: () => mockUseParams(),
  useRouter: () => ({ push: mockPush })
}));

jest.mock("@/components/ui/color-mode", () => ({
  useColorMode: () => ({ colorMode: "light" }),
  ColorModeButton: () => <button type="button">Toggle color mode</button>
}));

jest.mock("@/utils/supabase/client", () => ({
  createClient: () => ({
    from: () => ({
      select: () => ({
        eq: () => ({
          eq: () => ({
            order: () => ({
              limit: () => ({
                maybeSingle: () => new Promise(() => {})
              })
            })
          })
        })
      })
    })
  })
}));

jest.mock("survey-core/survey-core.min.css", () => ({}));
jest.mock("survey-react-ui", () => ({
  Survey: () => <div data-testid="mock-survey" />
}));

describe("student route <main> landmarks (#907)", () => {
  beforeEach(() => {
    mockUseParams.mockReset();
    mockPush.mockReset();
  });

  it("renders a <main id='main-content'> landmark and <h1> on /course/canvas-classes", () => {
    render(
      <ChakraProvider value={system}>
        <CanvasClasses />
      </ChakraProvider>
    );
    const main = screen.getByRole("main");
    expect(main).toHaveAttribute("id", "main-content");
    expect(main).toHaveAttribute("tabindex", "-1");
    expect(screen.getByRole("heading", { level: 1, name: "Canvas classes" })).toBeInTheDocument();
  });

  it("renders a <main id='main-content'> landmark on /poll/[course_id] for an invalid course id", () => {
    mockUseParams.mockReturnValue({ course_id: "not-a-number" });
    render(
      <ChakraProvider value={system}>
        <PollRespondPage />
      </ChakraProvider>
    );
    const main = screen.getByRole("main");
    expect(main).toHaveAttribute("id", "main-content");
    expect(main).toHaveAttribute("tabindex", "-1");
    expect(screen.getByText("Invalid Course ID")).toBeInTheDocument();
  });

  it("renders a <main id='main-content'> landmark on /poll/[course_id] for a valid course id", () => {
    mockUseParams.mockReturnValue({ course_id: "42" });
    render(
      <ChakraProvider value={system}>
        <PollRespondPage />
      </ChakraProvider>
    );
    const main = screen.getByRole("main");
    expect(main).toHaveAttribute("id", "main-content");
    expect(main).toHaveAttribute("tabindex", "-1");
    expect(screen.getByText("Loading poll...")).toBeInTheDocument();
  });
});

describe("discussion thread title format and effect (#907)", () => {
  function TitleHarness({
    subject,
    courseName,
    brandName
  }: {
    subject: string | undefined;
    courseName: string | undefined;
    brandName: string | undefined;
  }) {
    useDiscussionThreadDocumentTitle({ subject, courseName, brandName });
    return null;
  }

  it("includes the subject, Discussion, course name, and product brand name", () => {
    expect(formatDiscussionThreadTitle("HW1 Question", "CS 3500", "Pawtograder")).toBe(
      "HW1 Question · Discussion · CS 3500 · Pawtograder"
    );
  });

  it("falls back to a conforming non-undefined title while the thread is loading", () => {
    const title = formatDiscussionThreadTitle(undefined, "CS 3500", "Pawtograder");
    expect(title).toBe("Discussion · CS 3500 · Pawtograder");
    expect(title).not.toContain("undefined");
  });

  it("still includes the brand name if the course name is not yet available", () => {
    expect(formatDiscussionThreadTitle("HW1 Question", undefined, "Pawtograder")).toBe(
      "HW1 Question · Discussion · Pawtograder"
    );
  });

  it("updates document.title across thread navigation and clears the previous subject while loading", () => {
    document.title = "";
    const { rerender } = render(
      <TitleHarness subject="Thread A Subject" courseName="CS 3500" brandName="Pawtograder" />
    );
    expect(document.title).toBe("Thread A Subject · Discussion · CS 3500 · Pawtograder");

    // Navigating to thread B before its subject loads must overwrite thread A's subject.
    rerender(<TitleHarness subject={undefined} courseName="CS 3500" brandName="Pawtograder" />);
    expect(document.title).toBe("Discussion · CS 3500 · Pawtograder");
    expect(document.title).not.toContain("Thread A Subject");

    // Once thread B's subject arrives, document.title reflects thread B with the brand.
    rerender(<TitleHarness subject="Thread B Subject" courseName="CS 3500" brandName="Pawtograder" />);
    expect(document.title).toBe("Thread B Subject · Discussion · CS 3500 · Pawtograder");
  });
});
