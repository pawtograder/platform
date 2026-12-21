/**
 * Component regression tests for #1057:
 * "Grade anyway" empty manual submissions must not count absent autograder results
 * as numeric 0 in the instructor AssignmentDashboard Autograder score statistics,
 * while genuine zero scores on autograded submissions remain counted.
 */
import { render, screen, waitFor, within } from "@testing-library/react";
import { ChakraProvider, defaultSystem } from "@chakra-ui/react";
import AssignmentDashboard from "@/app/course/[course_id]/manage/assignments/[assignment_id]/assignmentDashboard";

let mockAssignment: Record<string, unknown>;
let mockRows: Record<string, unknown>[];
let mockGraderResults: { submission_id: number; max_score: number }[] = [];
let mockGraderResultsError: { message: string } | null = null;

jest.mock("next/navigation", () => ({
  useParams: () => ({ course_id: "1", assignment_id: "10" })
}));

jest.mock("@/components/ui/color-mode", () => ({
  useColorModeValue: (light: unknown) => light
}));

jest.mock("@/hooks/useAssignment", () => ({
  useAssignmentController: () => ({ assignment: mockAssignment })
}));

jest.mock("@/hooks/useClassProfiles", () => ({
  useHasCapability: () => () => true,
  useIsInstructor: () => true
}));

jest.mock("@/lib/TableController", () => ({
  __esModule: true,
  default: class {},
  useTableControllerTableValues: () => mockRows,
  useIsTableControllerReady: () => true
}));

jest.mock("@/utils/supabase/client", () => ({
  createClient: () => ({
    from: () => ({
      select: () => ({
        in: async (_col: string, ids: number[]) =>
          mockGraderResultsError
            ? { data: null, error: mockGraderResultsError }
            : {
                data: mockGraderResults.filter((r) => ids.includes(r.submission_id)),
                error: null
              }
      })
    })
  })
}));

jest.mock("@/components/ui/recharts-wrapper", () => ({
  Bar: () => null,
  BarChart: ({ children }: { children?: React.ReactNode }) => <div data-testid="bar-chart">{children}</div>,
  CartesianGrid: () => null,
  ResponsiveContainer: ({ children }: { children?: React.ReactNode }) => <div>{children}</div>,
  Tooltip: () => null,
  XAxis: () => null,
  YAxis: () => null
}));

jest.mock("@/app/course/[course_id]/manage/assignments/[assignment_id]/assignmentsTable", () => ({
  __esModule: true,
  default: () => <div data-testid="assignments-table" />
}));

jest.mock("@/app/course/[course_id]/manage/assignments/[assignment_id]/GradingStatusPanel", () => ({
  __esModule: true,
  default: () => <div data-testid="grading-status-panel" />
}));

jest.mock("@/app/course/[course_id]/manage/assignments/[assignment_id]/RubricReport", () => ({
  __esModule: true,
  default: () => <div data-testid="rubric-report" />
}));

function renderDashboard() {
  return render(
    <ChakraProvider value={defaultSystem}>
      <AssignmentDashboard tableController={null} />
    </ChakraProvider>
  );
}

function getAutograderTile(): HTMLElement {
  // StatTile is the first "Autograder score" occurrence (the others are inside the collapsible detailed distributions).
  const [label] = screen.getAllByText("Autograder score");
  return label.parentElement as HTMLElement;
}

describe("AssignmentDashboard Autograder score tile (#1057)", () => {
  beforeEach(() => {
    mockGraderResults = [];
    mockGraderResultsError = null;
  });

  it("shows no data (n=0) after Grade anyway on a manual-only assignment", () => {
    mockAssignment = {
      id: 10,
      has_autograder: false,
      repo_mode: "none",
      submission_mode: "push",
      autograder_points: 0
    };
    mockRows = [
      {
        activesubmissionid: 501,
        ordinal: 1,
        autograder_score: 0,
        total_score: 0,
        completed_at: null,
        is_placeholder: true,
        grader_sha: null,
        grader_action_sha: null
      }
    ];

    renderDashboard();

    const tile = getAutograderTile();
    expect(within(tile).getByText("—")).toBeInTheDocument();
    expect(within(tile).getByText("avg · —–— · n=0")).toBeInTheDocument();
    expect(within(tile).getByText("no data")).toBeInTheDocument();
  });

  it("counts genuine zeros on autograded assignments while excluding Grade anyway placeholders", () => {
    mockAssignment = {
      id: 10,
      has_autograder: true,
      repo_mode: "template_only_staff",
      submission_mode: "push",
      autograder_points: 100
    };
    mockRows = [
      {
        activesubmissionid: 601,
        ordinal: 1,
        autograder_score: 0,
        total_score: 0,
        completed_at: null,
        is_placeholder: false
      },
      {
        activesubmissionid: 602,
        ordinal: 2,
        autograder_score: 100,
        total_score: 100,
        completed_at: null,
        is_placeholder: false
      },
      {
        activesubmissionid: 603,
        ordinal: 1,
        autograder_score: 0,
        total_score: 0,
        completed_at: null,
        is_placeholder: true
      }
    ];

    renderDashboard();

    const tile = getAutograderTile();
    expect(within(tile).getByText("50")).toBeInTheDocument();
    expect(within(tile).getByText("avg · 0–100 · n=2")).toBeInTheDocument();
    expect(within(tile).queryByText("no data")).not.toBeInTheDocument();
  });

  it("preserves auto-graded objective quiz scores (including 0/N) while excluding Grade anyway quiz placeholders", async () => {
    mockAssignment = {
      id: 10,
      assignment_type: "quiz",
      has_autograder: false,
      repo_mode: "none",
      submission_mode: "push",
      autograder_points: 0
    };
    mockRows = [
      {
        activesubmissionid: 701,
        ordinal: 1,
        autograder_score: 8,
        total_score: 8,
        completed_at: null,
        is_placeholder: true,
        sha: "quiz",
        grader_sha: null,
        grader_action_sha: null
      },
      {
        activesubmissionid: 702,
        ordinal: 1,
        autograder_score: 0,
        total_score: 0,
        completed_at: null,
        is_placeholder: true,
        sha: "quiz",
        grader_sha: null,
        grader_action_sha: null
      },
      {
        activesubmissionid: 703,
        ordinal: 1,
        autograder_score: 0,
        total_score: 0,
        completed_at: null,
        is_placeholder: true,
        sha: null,
        grader_sha: null,
        grader_action_sha: null
      }
    ];
    mockGraderResults = [
      { submission_id: 701, max_score: 10 },
      { submission_id: 702, max_score: 10 }
    ];

    renderDashboard();

    await waitFor(() => {
      const tile = getAutograderTile();
      expect(within(tile).getByText("4")).toBeInTheDocument();
      expect(within(tile).getByText("avg · 0–8 · n=2")).toBeInTheDocument();
    });
  });

  it("shows no data (n=0) for free-response-only quizzes with 0/0 grader_results shells", async () => {
    mockAssignment = {
      id: 11,
      assignment_type: "quiz",
      has_autograder: false,
      repo_mode: "none",
      submission_mode: "push",
      autograder_points: 0
    };
    mockRows = [
      {
        activesubmissionid: 801,
        ordinal: 1,
        autograder_score: 0,
        total_score: 0,
        completed_at: null,
        is_placeholder: true,
        sha: "quiz",
        grader_sha: null,
        grader_action_sha: null
      }
    ];
    mockGraderResults = [{ submission_id: 801, max_score: 0 }];

    renderDashboard();

    await waitFor(() => {
      const tile = getAutograderTile();
      expect(within(tile).getByText("—")).toBeInTheDocument();
      expect(within(tile).getByText("avg · —–— · n=0")).toBeInTheDocument();
      expect(within(tile).getByText("no data")).toBeInTheDocument();
    });
  });

  it("does not publish biased quiz statistics if the grader_results max_score lookup fails", async () => {
    const consoleErrorSpy = jest.spyOn(console, "error").mockImplementation(() => {});
    try {
      mockAssignment = {
        id: 12,
        assignment_type: "quiz",
        has_autograder: false,
        repo_mode: "none",
        submission_mode: "push",
        autograder_points: 0
      };
      mockRows = [
        {
          activesubmissionid: 901,
          ordinal: 1,
          autograder_score: 10,
          total_score: 10,
          completed_at: null,
          is_placeholder: true,
          sha: "quiz",
          grader_sha: null,
          grader_action_sha: null
        },
        {
          activesubmissionid: 902,
          ordinal: 1,
          autograder_score: 0,
          total_score: 0,
          completed_at: null,
          is_placeholder: true,
          sha: "quiz",
          grader_sha: null,
          grader_action_sha: null
        }
      ];
      mockGraderResultsError = { message: "network error" };

      renderDashboard();

      await waitFor(() => {
        expect(consoleErrorSpy).toHaveBeenCalled();
      });
      const tile = getAutograderTile();
      expect(within(tile).getByText("—")).toBeInTheDocument();
      expect(within(tile).getByText("avg · —–— · n=0")).toBeInTheDocument();
      expect(within(tile).getByText("no data")).toBeInTheDocument();
    } finally {
      consoleErrorSpy.mockRestore();
    }
  });

  it("preserves historical autograder scores without SHA metadata when has_autograder was disabled mid-assignment", async () => {
    mockAssignment = {
      id: 13,
      assignment_type: "code",
      has_autograder: false,
      repo_mode: "template_only_staff",
      submission_mode: "push",
      autograder_points: 100
    };
    mockRows = [
      {
        activesubmissionid: 951,
        ordinal: 1,
        autograder_score: 80,
        total_score: 80,
        completed_at: null,
        is_placeholder: false,
        grader_sha: null,
        grader_action_sha: null
      },
      {
        activesubmissionid: 952,
        ordinal: 1,
        autograder_score: 0,
        total_score: 0,
        completed_at: null,
        is_placeholder: false,
        grader_sha: null,
        grader_action_sha: null
      }
    ];
    // Only submission 951 has a recorded grader_results row; 952 was pushed after disabling autograder.
    mockGraderResults = [{ submission_id: 951, max_score: 100 }];

    renderDashboard();

    await waitFor(() => {
      const tile = getAutograderTile();
      expect(within(tile).getByText("80")).toBeInTheDocument();
      expect(within(tile).getByText("avg · 80–80 · n=1")).toBeInTheDocument();
    });
  });

  it("loads quiz grader_results even when the quiz assignment has default has_autograder=true and template_only_staff", async () => {
    mockAssignment = {
      id: 14,
      assignment_type: "quiz",
      has_autograder: true,
      repo_mode: "template_only_staff",
      submission_mode: "push",
      autograder_points: 0
    };
    mockRows = [
      {
        activesubmissionid: 961,
        ordinal: 1,
        autograder_score: 6,
        total_score: 6,
        completed_at: null,
        is_placeholder: true,
        sha: "quiz",
        grader_sha: null,
        grader_action_sha: null
      }
    ];
    mockGraderResults = [{ submission_id: 961, max_score: 10 }];

    renderDashboard();

    await waitFor(() => {
      const tile = getAutograderTile();
      expect(within(tile).getByText("6")).toBeInTheDocument();
      expect(within(tile).getByText("avg · 6–6 · n=1")).toBeInTheDocument();
    });
  });
});
