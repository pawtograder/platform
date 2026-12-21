/**
 * #1443 / #1272 / QA F-4: Non-code assignment types (Paper exam, Quiz, Survey) hide code-only
 * sections on the shared assignment form, adjust copy, allow past release dates for paper exams,
 * and preserve entered code values if the instructor switches code -> exam -> code.
 */
import { ChakraProvider, defaultSystem } from "@chakra-ui/react";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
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
  test.each(["exam", "quiz", "survey"] as const)(
    "hides code-only sections for assignment_type=%s",
    async (nonCodeType) => {
      render(wrap(<FormHarness />));

      // Code sections are visible initially.
      expect(screen.getByText("Groups")).toBeInTheDocument();
      expect(screen.getByText("Student Repositories")).toBeInTheDocument();
      expect(screen.getByText("Enable autograder (GitHub Actions)")).toBeInTheDocument();
      expect(screen.getByText("Block force-push to default branch")).toBeInTheDocument();
      expect(screen.getByText("Push to student repository")).toBeInTheDocument();
      expect(screen.getByText("Allow NOT-GRADED submissions after deadline")).toBeInTheDocument();

      const typeSelect = screen.getByLabelText(/Assignment type/i);
      fireEvent.change(typeSelect, { target: { value: nonCodeType } });

      expect(screen.queryByText("Groups")).not.toBeInTheDocument();
      expect(screen.queryByText("Student Repositories")).not.toBeInTheDocument();
      expect(screen.queryByText("Enable autograder (GitHub Actions)")).not.toBeInTheDocument();
      expect(screen.queryByText("Block force-push to default branch")).not.toBeInTheDocument();
      expect(screen.queryByText("Push to student repository")).not.toBeInTheDocument();
      expect(screen.queryByText("Allow NOT-GRADED submissions after deadline")).not.toBeInTheDocument();

      // Open Advanced settings and verify code-only checkboxes are hidden.
      fireEvent.click(screen.getByText("Advanced settings"));
      expect(screen.queryByText("Show autograder leaderboard to students")).not.toBeInTheDocument();
      expect(screen.queryByText("Enable repository analytics")).not.toBeInTheDocument();
      expect(screen.getByText(/Anonymous grading/)).toBeInTheDocument();

      if (nonCodeType === "exam") {
        expect(screen.queryByText("Late submissions")).not.toBeInTheDocument();
        expect(screen.queryByText(/Max late tokens/i)).not.toBeInTheDocument();
      } else {
        expect(screen.getByText("Late submissions")).toBeInTheDocument();
      }
    }
  );

  test("switching code -> exam -> code preserves entered code settings", () => {
    render(wrap(<FormHarness />));

    const repoSelect = screen.getByLabelText(/Repository configuration/i) as HTMLSelectElement;
    fireEvent.change(repoSelect, { target: { value: "template_with_student_forks" } });
    expect(repoSelect.value).toBe("template_with_student_forks");

    const typeSelect = screen.getByLabelText(/Assignment type/i);
    fireEvent.change(typeSelect, { target: { value: "exam" } });
    expect(screen.queryByLabelText(/Repository configuration/i)).not.toBeInTheDocument();

    fireEvent.change(typeSelect, { target: { value: "code" } });
    expect((screen.getByLabelText(/Repository configuration/i) as HTMLSelectElement).value).toBe(
      "template_with_student_forks"
    );
  });

  test("paper exam allows a past release date when creating a new assignment", async () => {
    const onSubmit = jest.fn();
    render(wrap(<FormHarness onSubmit={onSubmit} />));

    fireEvent.change(screen.getByLabelText(/Assignment type/i), { target: { value: "exam" } });
    fireEvent.change(screen.getByLabelText(/^Title/i), { target: { value: "Midterm 1" } });
    fireEvent.change(screen.getByLabelText(/^Slug/i), { target: { value: "midterm1" } });
    fireEvent.change(screen.getByLabelText(/Points possible/i), { target: { value: "100" } });
    fireEvent.change(screen.getByLabelText(/^Release date/i), { target: { value: "2020-01-10T09:00" } });
    fireEvent.change(screen.getByLabelText(/^Due date/i), { target: { value: "2020-01-10T11:00" } });

    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Save" })));
    await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(1));
  });

  test("switching from code (with invalid group config) to paper exam submits cleanly without hidden-field errors", async () => {
    const onSubmit = jest.fn();
    render(wrap(<FormHarness onSubmit={onSubmit} />));

    // Trigger a code-only required validation error on min_group_size / max_group_size using valid future dates.
    await act(async () => {
      fireEvent.change(screen.getByLabelText(/Submission type/i), { target: { value: "groups" } });
    });
    expect(await screen.findByLabelText(/Minimum group size/i)).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText(/^Title/i), { target: { value: "Midterm 1" } });
    fireEvent.change(screen.getByLabelText(/^Slug/i), { target: { value: "midterm1" } });
    fireEvent.change(screen.getByLabelText(/Points possible/i), { target: { value: "100" } });
    fireEvent.change(screen.getByLabelText(/^Release date/i), { target: { value: "2099-01-10T09:00" } });
    fireEvent.change(screen.getByLabelText(/^Due date/i), { target: { value: "2099-01-10T11:00" } });
    // Use fireEvent.submit on the form because jsdom does not honor the Save button's formNoValidate
    // attribute when empty native-required inputs (min_group_size / max_group_size) are present.
    const formEl = screen.getByRole("button", { name: "Save" }).closest("form")!;
    await act(async () => fireEvent.submit(formEl));
    expect(await screen.findAllByText("This is required for group assignments")).toHaveLength(2);
    expect(onSubmit).not.toHaveBeenCalled();

    // Switch to Paper exam — hidden code-only errors clear and save succeeds.
    fireEvent.change(screen.getByLabelText(/Assignment type/i), { target: { value: "exam" } });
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
    expect(screen.queryByText("Groups")).not.toBeInTheDocument();
    expect(screen.queryByText("Student Repositories")).not.toBeInTheDocument();
    expect(screen.queryByText("Late submissions")).not.toBeInTheDocument();
  });

  test("NewAssignmentPage updates intro copy for paper exam and coerces code-only fields on insert", async () => {
    render(wrap(<NewAssignmentPage />));
    expect(screen.getByText(/Create a new programming assignment/i)).toBeInTheDocument();

    fireEvent.change(screen.getByLabelText(/Assignment type/i), { target: { value: "exam" } });
    expect(screen.queryByText(/Create a new programming assignment/i)).not.toBeInTheDocument();
    expect(screen.queryByText(/GitHub repository/i)).not.toBeInTheDocument();
    expect(screen.getByText(/Create a new paper exam/i)).toBeInTheDocument();

    fireEvent.change(screen.getByLabelText(/^Title/i), { target: { value: "Midterm 1" } });
    fireEvent.change(screen.getByLabelText(/^Slug/i), { target: { value: "midterm1" } });
    fireEvent.change(screen.getByLabelText(/Points possible/i), { target: { value: "100" } });
    fireEvent.change(screen.getByLabelText(/^Release date/i), { target: { value: "2020-01-10T09:00" } });
    fireEvent.change(screen.getByLabelText(/^Due date/i), { target: { value: "2020-01-10T11:00" } });

    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Save" })));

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

  test("switching from fork+PR to a no-repo mode resets submission_mode to push even after SubmissionModeSubform unmounts", async () => {
    const onSubmit = jest.fn();
    render(wrap(<FormHarness onSubmit={onSubmit} />));

    fireEvent.change(screen.getByLabelText(/Repository configuration/i), {
      target: { value: "template_with_student_forks" }
    });
    fireEvent.change(screen.getByLabelText(/Submission mode/i), { target: { value: "pr" } });
    expect((screen.getByLabelText(/Submission mode/i) as HTMLSelectElement).value).toBe("pr");

    // Switching to `none` unmounts SubmissionModeSubform; parent effect resets submission_mode to push.
    fireEvent.change(screen.getByLabelText(/Repository configuration/i), { target: { value: "none" } });
    expect(screen.queryByLabelText(/Submission mode/i)).not.toBeInTheDocument();

    fireEvent.change(screen.getByLabelText(/^Title/i), { target: { value: "Upload HW" } });
    fireEvent.change(screen.getByLabelText(/^Slug/i), { target: { value: "uploadhw" } });
    fireEvent.change(screen.getByLabelText(/Points possible/i), { target: { value: "100" } });
    fireEvent.change(screen.getByLabelText(/^Release date/i), { target: { value: "2099-01-10T09:00" } });
    fireEvent.change(screen.getByLabelText(/^Due date/i), { target: { value: "2099-01-11T09:00" } });

    const formEl = screen.getByRole("button", { name: "Save" }).closest("form")!;
    await act(async () => fireEvent.submit(formEl));
    await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(1));
    expect(onSubmit.mock.calls[0][0].submission_mode).toBe("push");
  });
});
