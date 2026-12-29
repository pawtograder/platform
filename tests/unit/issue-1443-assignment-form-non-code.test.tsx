/**
 * #1443 / #1272 / QA F-4: Non-code assignment types (Paper exam, Quiz, Survey) hide code-only
 * sections on the shared assignment form, adjust copy, allow past release dates for paper exams,
 * and preserve entered code values if the instructor switches code -> exam -> code.
 */
import { ChakraProvider, defaultSystem } from "@chakra-ui/react";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { useForm } from "react-hook-form";
import type { UseFormReturnType } from "@refinedev/react-hook-form";
import type { Assignment } from "@/utils/supabase/DatabaseTypes";

const mockInsert = jest.fn();
const mockMutateAsync = jest.fn();
const mockRevalidate = jest.fn();
const mockToastError = jest.fn();
const mockToastCreate = jest.fn();
const mockToastDismiss = jest.fn();
const mockToastUpdate = jest.fn();

jest.mock("next/navigation", () => ({ useParams: () => ({ course_id: "156" }) }));
jest.mock("@/hooks/useStaffErrorRole", () => ({ useStaffErrorRole: () => "instructor" }));
jest.mock("@/hooks/useRevalidateServerCaches", () => ({
  useRevalidateServerCaches: () => mockRevalidate
}));
jest.mock("@/components/ui/toaster", () => ({
  toaster: {
    error: (...a: unknown[]) => mockToastError(...a),
    create: (...a: unknown[]) => mockToastCreate(...a),
    dismiss: (...a: unknown[]) => mockToastDismiss(...a),
    update: (...a: unknown[]) => mockToastUpdate(...a),
    success: jest.fn()
  }
}));
jest.mock("@/hooks/useClassProfiles", () => ({
  useClassProfiles: () => ({
    role: { classes: { id: 156, time_zone: "America/New_York" } }
  })
}));
jest.mock("@/hooks/useCourseController", () => ({
  useCourse: () => ({
    id: 156,
    time_zone: "America/New_York",
    late_tokens_per_student: 5,
    features: [{ name: "exams", enabled: true }],
    github_org: "test-org"
  }),
  useAllStudentRoles: () => [],
  useCourseController: () => ({
    labSections: {},
    labSectionMeetings: {}
  })
}));
jest.mock("@/hooks/useCourseFeatures", () => ({
  useFeatureEnabled: () => true,
  useSuggestedDueDateEmphasisEnabled: () => false
}));
jest.mock("@/lib/TableController", () => ({
  useTableControllerTableValues: () => []
}));
jest.mock("@refinedev/core", () => ({
  useList: () => ({ data: { data: [] } }),
  useCreate: () => ({ mutateAsync: (...a: unknown[]) => mockMutateAsync(...a) })
}));
jest.mock("@refinedev/react-hook-form", () => {
  const rhf = jest.requireActual("react-hook-form");
  return {
    useForm: (opts: Record<string, unknown>) => {
      const form = rhf.useForm(opts);
      return { ...form, refineCore: { query: { data: undefined } } };
    }
  };
});
jest.mock("@/utils/supabase/client", () => ({
  createClient: () => ({
    from: (table: string) => ({
      insert: (payload: Record<string, unknown>) => {
        mockInsert(table, payload);
        return {
          select: () => ({
            single: () => Promise.resolve({ data: { id: 42 }, error: null })
          })
        };
      },
      select: () => ({
        eq: () => ({
          maybeSingle: () => Promise.resolve({ data: null, error: null })
        })
      })
    })
  })
}));
jest.mock("@/lib/edgeFunctions", () => ({
  assignmentCreateHandoutRepo: jest.fn(),
  assignmentCreateSolutionRepo: jest.fn()
}));

import AssignmentForm from "@/app/course/[course_id]/manage/assignments/new/form";
import NewAssignmentPage from "@/app/course/[course_id]/manage/assignments/new/page";

const wrap = (ui: React.ReactElement) => <ChakraProvider value={defaultSystem}>{ui}</ChakraProvider>;

// Chakra's radios report a change one tick after the click.
const chooseKind = (kind: string) =>
  act(async () => {
    fireEvent.click(within(screen.getByTestId(`assignment-kind-${kind}`)).getByRole("radio", { hidden: true }));
  });
const chooseRadio = (name: string | RegExp) =>
  act(async () => {
    fireEvent.click(screen.getByRole("radio", { name, hidden: true }));
  });
const isChosen = (name: string | RegExp) =>
  (screen.getByRole("radio", { name, hidden: true }) as HTMLInputElement).checked;

function FormHarness({
  defaultValues,
  onSubmit = jest.fn()
}: {
  defaultValues?: Partial<Assignment>;
  onSubmit?: (values: Record<string, unknown>) => void;
}) {
  const rhf = useForm<Assignment>({
    defaultValues: {
      assignment_type: "code",
      group_config: "individual",
      repo_mode: "template_only_staff",
      has_autograder: true,
      protect_block_force_push: true,
      protect_require_pull_request: false,
      protect_required_reviewers: 0,
      allow_not_graded_submissions: true,
      require_tokens_before_due_date: true,
      eval_config: "base_only",
      ...defaultValues
    } as Assignment
  });
  const form = {
    ...rhf,
    refineCore: { query: { data: defaultValues?.id ? { data: defaultValues } : undefined } }
  } as unknown as UseFormReturnType<Assignment>;
  return <AssignmentForm form={form} onSubmit={onSubmit} />;
}

beforeAll(() => {
  // jsdom has no ResizeObserver, which the "How students work" control measures itself with.
  global.ResizeObserver ??= class {
    observe() {}
    unobserve() {}
    disconnect() {}
  };
  // jsdom does not implement scrollIntoView, which AssignmentForm's onInvalid handler calls.
  if (!Element.prototype.scrollIntoView) {
    Element.prototype.scrollIntoView = jest.fn();
  }
});

beforeEach(() => {
  mockInsert.mockReset();
  mockMutateAsync.mockReset();
  mockRevalidate.mockReset();
  mockToastError.mockReset();
  mockToastCreate.mockReset();
  mockMutateAsync.mockResolvedValue({ data: { id: 99 } });
});

describe("AssignmentForm non-code gating (#1443 / #1272 / F-4)", () => {
  test.each(["exam", "quiz", "survey"] as const)("hides code-only sections for %s", async (nonCodeKind) => {
    render(wrap(<FormHarness />));

    const codeOnly = [
      "Working together",
      "Repositories",
      "Run the autograder",
      "Branch rules",
      "Block force pushes",
      "How students get the code",
      "Allow ungraded submissions after the deadline",
      "Show students an autograder leaderboard",
      "Collect repository analytics"
    ];
    for (const text of codeOnly) expect(screen.getAllByText(text).length).toBeGreaterThan(0);

    await chooseKind(nonCodeKind);

    for (const text of codeOnly) expect(screen.queryByText(text)).not.toBeInTheDocument();
    expect(screen.getByText("Hide grader names from students")).toBeInTheDocument();
    // The side panel must not promise repositories either.
    expect(screen.getByTestId("assignment-plan")).not.toHaveTextContent(/repositor|handout/i);

    if (nonCodeKind === "exam") {
      expect(screen.queryByText("Most late tokens per student")).not.toBeInTheDocument();
    } else {
      expect(screen.getByText("Most late tokens per student")).toBeInTheDocument();
    }
  });

  test("switching code -> exam -> code preserves entered code settings", async () => {
    render(wrap(<FormHarness />));

    await chooseRadio(/Fork of the handout/);
    expect(isChosen(/Fork of the handout/)).toBe(true);

    await chooseKind("exam");
    expect(screen.queryByText("How students get the code")).not.toBeInTheDocument();

    await chooseKind("handout");
    expect(isChosen(/Fork of the handout/)).toBe(true);
  });

  test("paper exam allows a past release date when creating a new assignment", async () => {
    const onSubmit = jest.fn();
    render(wrap(<FormHarness onSubmit={onSubmit} />));

    await chooseKind("exam");
    fireEvent.change(screen.getByLabelText(/^Title/i), { target: { value: "Midterm 1" } });
    fireEvent.change(screen.getByLabelText(/^Short name/i), { target: { value: "midterm1" } });
    fireEvent.change(screen.getByLabelText(/^Points/i), { target: { value: "100" } });
    fireEvent.change(screen.getByLabelText(/^Release/i), { target: { value: "2020-01-10T09:00" } });
    fireEvent.change(screen.getByLabelText(/^Due/i), { target: { value: "2020-01-10T11:00" } });

    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Create assignment" })));
    await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(1));
  });

  test("switching from code (with invalid group config) to paper exam submits cleanly without hidden-field errors", async () => {
    const onSubmit = jest.fn();
    render(wrap(<FormHarness onSubmit={onSubmit} />));

    // Trigger a code-only required validation error on min_group_size / max_group_size using valid future dates.
    await chooseRadio("In groups");
    expect(await screen.findByLabelText(/Smallest group/i)).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText(/^Title/i), { target: { value: "Midterm 1" } });
    fireEvent.change(screen.getByLabelText(/^Short name/i), { target: { value: "midterm1" } });
    fireEvent.change(screen.getByLabelText(/^Points/i), { target: { value: "100" } });
    fireEvent.change(screen.getByLabelText(/^Release/i), { target: { value: "2099-01-10T09:00" } });
    fireEvent.change(screen.getByLabelText(/^Due/i), { target: { value: "2099-01-10T11:00" } });
    // Use fireEvent.submit on the form because jsdom does not honor the Save button's formNoValidate
    // attribute when empty native-required inputs (min_group_size / max_group_size) are present.
    const formEl = screen.getByRole("button", { name: "Create assignment" }).closest("form")!;
    await act(async () => fireEvent.submit(formEl));
    expect(await screen.findAllByText("This is required for group assignments")).toHaveLength(2);
    expect(onSubmit).not.toHaveBeenCalled();

    // Switch to Paper exam — hidden code-only errors clear and save succeeds.
    await chooseKind("exam");
    await act(async () => fireEvent.submit(formEl));
    await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(1));
  });

  test("edit mode hides code-only sections for an existing paper exam", () => {
    render(
      wrap(
        <FormHarness
          defaultValues={{
            id: 77,
            assignment_type: "exam",
            title: "Midterm 1",
            slug: "midterm1",
            total_points: 100,
            repo_mode: "none",
            group_config: "individual"
          }}
        />
      )
    );
    expect(screen.getByTestId("assignment-kind-locked")).toHaveTextContent("Paper exam or worksheet");
    expect(screen.queryByText("Working together")).not.toBeInTheDocument();
    expect(screen.queryByText("Repositories")).not.toBeInTheDocument();
    expect(screen.queryByText("Late work")).not.toBeInTheDocument();
  });

  test("NewAssignmentPage saves nothing until a kind is chosen, and coerces code-only fields for a paper exam", async () => {
    render(wrap(<NewAssignmentPage />));
    // #1282: the old form started as a code assignment with repositories, which nobody had asked for.
    expect(screen.queryByLabelText(/^Title/i)).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Create assignment" })).toBeDisabled();

    await chooseKind("exam");

    fireEvent.change(screen.getByLabelText(/^Title/i), { target: { value: "Midterm 1" } });
    fireEvent.change(screen.getByLabelText(/^Short name/i), { target: { value: "midterm1" } });
    fireEvent.change(screen.getByLabelText(/^Points/i), { target: { value: "100" } });
    fireEvent.change(screen.getByLabelText(/^Release/i), { target: { value: "2020-01-10T09:00" } });
    fireEvent.change(screen.getByLabelText(/^Due/i), { target: { value: "2020-01-10T11:00" } });

    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Create assignment" })));

    await waitFor(() => expect(mockInsert).toHaveBeenCalledTimes(1));
    const [table, payload] = mockInsert.mock.calls[0];
    expect(table).toBe("assignments");
    expect(payload).toMatchObject({
      assignment_type: "exam",
      repo_mode: "none",
      group_config: "individual",
      has_autograder: false,
      allow_not_graded_submissions: false,
      max_late_tokens: 0,
      show_leaderboard: false,
      enable_repo_analytics: false,
      protect_block_force_push: false,
      protect_require_pull_request: false,
      protect_required_reviewers: 0,
      submission_mode: "push"
    });
  });

  test("switching from pull requests to an upload resets submission_mode to push", async () => {
    const onSubmit = jest.fn();
    render(wrap(<FormHarness onSubmit={onSubmit} />));

    await chooseKind("pull_request");
    expect(screen.getAllByText("Pull requests").length).toBeGreaterThan(0);
    await chooseKind("upload");
    expect(screen.queryByText("Pull requests")).not.toBeInTheDocument();

    fireEvent.change(screen.getByLabelText(/^Title/i), { target: { value: "Upload HW" } });
    fireEvent.change(screen.getByLabelText(/^Short name/i), { target: { value: "uploadhw" } });
    fireEvent.change(screen.getByLabelText(/^Points/i), { target: { value: "100" } });
    fireEvent.change(screen.getByLabelText(/^Release/i), { target: { value: "2099-01-10T09:00" } });
    fireEvent.change(screen.getByLabelText(/^Due/i), { target: { value: "2099-01-11T09:00" } });

    const formEl = screen.getByRole("button", { name: "Create assignment" }).closest("form")!;
    await act(async () => fireEvent.submit(formEl));
    await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(1));
    expect(onSubmit.mock.calls[0][0].submission_mode).toBe("push");
  });
});
