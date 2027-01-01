/**
 * @jest-environment jsdom
 *
 * Regression tests for #904 (`duplicate-id-aria` and `form-field-multiple-labels`)
 * and #903 (`aria-valid-attr-value` on rubric RadioGroups), exercising the real
 * production components:
 * - `MessageInput` ("Enter to send" checkbox)
 * - `RubricCriteria` / `RubricCheckGlobal` (options, checkbox, and radio branches)
 * - `HelpRequestForm` (office-hours Privacy checkbox + helper text)
 */
import { ChakraProvider } from "@chakra-ui/react";
import { render, screen } from "@testing-library/react";
import * as React from "react";
import { useForm as useReactHookForm } from "react-hook-form";
import HelpRequestForm from "@/app/course/[course_id]/office-hours/[queue_id]/new/newRequestForm";
import MessageInput from "@/components/ui/message-input";
import { RubricCriteria } from "@/components/ui/rubric-sidebar";
import { system } from "@/components/ui/theme";
import type { HydratedRubricCheck, RubricCriteria as RubricCriteriaType } from "@/utils/supabase/DatabaseTypes";

const MOCK_PARAMS = { course_id: "42", queue_id: "7" };
const MOCK_ROUTER = { push: jest.fn() };
const MOCK_SEARCH_PARAMS = new URLSearchParams();
const MOCK_EMPTY_ARRAY: never[] = [];
const MOCK_TIMEZONE = { timeZone: "America/New_York" };
const MOCK_MENTIONS = {
  mentionState: { isActive: false, query: "", filteredThreads: MOCK_EMPTY_ARRAY, selectedIndex: 0 },
  selectNext: jest.fn(),
  selectPrevious: jest.fn(),
  selectThread: jest.fn(),
  dismissMentions: jest.fn()
};
const MOCK_USER_PROFILE = { id: "priv-1", name: "Ada Lovelace" };
const MOCK_CLASS_PROFILES = {
  private_profile_id: "priv-1",
  public_profile_id: "pub-1",
  public_profile: { name: "Quiet Otter" }
};
const MOCK_COURSE_CONTROLLER = {
  course: { id: 42, name: "CS 3500", office_hours_description: null }
};
const MOCK_STUDENT_PROFILES = [{ id: "priv-1", name: "Ada Lovelace" }];
const MOCK_HELP_QUEUES = [{ id: 7, name: "General OH", description: "Main queue", available: true, is_demo: false }];
const MOCK_ACTIVE_QUEUE_ASSIGNMENTS = [{ help_queue_id: 7 }];
const MOCK_OH_CONTROLLER = {};
const MOCK_USE_LIST_RESULT = { data: { data: MOCK_EMPTY_ARRAY } };
const MOCK_REFINE_QUERY = { data: null, error: null };
const MOCK_ASSIGNMENT_CONTROLLER = {};
const MOCK_ASSIGNMENT_DATA = { id: 1, self_review_rubric_id: null };
const MOCK_GRADING_PERMISSIONS = {
  canGradeSubmissions: true,
  canReleaseGrades: true,
  isLockedByRelease: () => false
};
const MOCK_SUBMISSION_CONTROLLER = {};

jest.mock("next/navigation", () => ({
  useParams: () => MOCK_PARAMS,
  useRouter: () => MOCK_ROUTER,
  usePathname: () => "/course/42/assignments/1/submissions/2/files",
  useSearchParams: () => MOCK_SEARCH_PARAMS
}));

jest.mock("@uiw/react-md-editor", () => ({
  __esModule: true,
  default: function MockMDEditor({ value, onChange }: { value?: string; onChange?: (val?: string) => void }) {
    return <textarea aria-label="Markdown editor" value={value ?? ""} onChange={(e) => onChange?.(e.target.value)} />;
  }
}));

jest.mock("@emoji-mart/data", () => ({ __esModule: true, default: {} }));
jest.mock("@emoji-mart/react", () => ({ __esModule: true, default: () => null }));
jest.mock("@/lib/remark-escape-html", () => ({ __esModule: true, default: () => () => {} }));
jest.mock("remark-math", () => ({ __esModule: true, default: () => {} }));
jest.mock("rehype-katex", () => ({ __esModule: true, default: () => {} }));
jest.mock("@/components/ui/markdown", () => ({
  __esModule: true,
  default: ({ children }: { children?: React.ReactNode }) => <div>{children}</div>
}));
jest.mock("@/components/ui/giphy-picker", () => ({ __esModule: true, default: () => null }));
jest.mock("@/components/ui/mention-dropdown", () => ({ MentionDropdown: () => null }));
jest.mock("@/components/help-queue/office-hours-discussion-browser", () => ({
  OfficeHoursDiscussionBrowser: () => null
}));
jest.mock("@/components/bugReport/ReportBlock", () => ({
  ReportBlock: ({ children }: { children?: React.ReactNode }) => <>{children}</>
}));
jest.mock("@/components/ui/person-name", () => ({ __esModule: true, default: () => <span>User</span> }));
jest.mock("@/components/ui/regrade-request-wrapper", () => ({ __esModule: true, default: () => null }));
jest.mock("@/components/ui/request-regrade-dialog", () => ({ __esModule: true, default: () => null }));
jest.mock("@/components/ui/RequestRegradeForCheckDialog", () => ({ __esModule: true, default: () => null }));
jest.mock("@/components/ui/submission-review-toolbar", () => ({
  CompleteReviewAssignmentButton: () => null,
  CompleteReviewButton: () => null
}));

const MOCK_SUPABASE_CLIENT = {
  from: () => ({
    select: () => ({
      eq: () => ({
        eq: () => ({
          not: () => ({
            order: () => ({
              limit: () => Promise.resolve({ data: MOCK_EMPTY_ARRAY, error: null })
            })
          })
        })
      })
    })
  })
};

jest.mock("@/utils/supabase/client", () => ({
  createClient: () => MOCK_SUPABASE_CLIENT
}));

jest.mock("@/lib/TimeZoneProvider", () => ({
  useTimeZone: () => MOCK_TIMEZONE
}));

jest.mock("@/hooks/useMentions", () => ({
  useMentions: () => MOCK_MENTIONS
}));

jest.mock("@/hooks/useUserProfiles", () => ({
  useUserProfile: () => MOCK_USER_PROFILE
}));

jest.mock("@/hooks/useClassProfiles", () => ({
  useClassProfiles: () => MOCK_CLASS_PROFILES,
  useIsGraderOrInstructor: () => true,
  useIsStudent: () => false,
  useIsReadOnly: () => false
}));

jest.mock("@/hooks/useCourseFeatures", () => ({
  useFeatureEnabled: () => true
}));

jest.mock("@/hooks/useCourseController", () => ({
  useCourseController: () => MOCK_COURSE_CONTROLLER,
  useAllStudentProfiles: () => MOCK_STUDENT_PROFILES,
  useAssignmentGroupWithMembers: () => undefined
}));

jest.mock("@/hooks/useOfficeHoursRealtime", () => ({
  useHelpQueues: () => MOCK_HELP_QUEUES,
  useHelpRequests: () => MOCK_EMPTY_ARRAY,
  useHelpRequestStudents: () => MOCK_EMPTY_ARRAY,
  useHelpRequestTemplates: () => MOCK_EMPTY_ARRAY,
  useActiveHelpQueueAssignments: () => MOCK_ACTIVE_QUEUE_ASSIGNMENTS,
  useOfficeHoursController: () => MOCK_OH_CONTROLLER
}));

jest.mock("@refinedev/core", () => ({
  useList: () => MOCK_USE_LIST_RESULT
}));

jest.mock("@refinedev/react-hook-form", () => ({
  useForm: (opts: Parameters<typeof useReactHookForm>[0]) => ({
    ...useReactHookForm(opts),
    refineCore: { query: MOCK_REFINE_QUERY }
  })
}));

let mockRubricChecksByCriteria: Record<number, HydratedRubricCheck[]> = {};

jest.mock("@/hooks/useAssignment", () => ({
  useAssignmentController: () => MOCK_ASSIGNMENT_CONTROLLER,
  useAssignmentData: () => MOCK_ASSIGNMENT_DATA,
  useGraderPseudonymousMode: () => false,
  useMyReviewAssignments: () => MOCK_EMPTY_ARRAY,
  useReviewAssignment: () => undefined,
  useReviewAssignmentRubricParts: () => MOCK_EMPTY_ARRAY,
  useRubricById: () => undefined,
  useRubricCheck: () => undefined,
  useRubricChecksByCriteria: (criteriaId: number) => mockRubricChecksByCriteria[criteriaId] ?? MOCK_EMPTY_ARRAY,
  useRubricCriteriaByPart: () => MOCK_EMPTY_ARRAY,
  useRubricParts: () => MOCK_EMPTY_ARRAY,
  useRubrics: () => MOCK_EMPTY_ARRAY
}));

jest.mock("@/hooks/useGradingPermissions", () => ({
  useGradingPermissions: () => MOCK_GRADING_PERMISSIONS
}));

jest.mock("@/hooks/useRubricVisibility", () => ({
  useShouldShowRubricCheck: () => true
}));

jest.mock("@/hooks/useSubmission", () => ({
  useReferencedRubricCheckInstances: () => MOCK_EMPTY_ARRAY,
  useRubricCheckInstances: () => MOCK_EMPTY_ARRAY,
  useRubricCriteriaInstances: () => MOCK_EMPTY_ARRAY,
  useSubmissionCommentByType: () => MOCK_EMPTY_ARRAY,
  useSubmissionController: () => MOCK_SUBMISSION_CONTROLLER,
  useSubmissionMaybe: () => undefined,
  useSubmissionReviewForRubric: () => undefined,
  useSubmissionReviewsLoaded: () => true,
  useSubmissionReviewOrGradingReview: () => undefined
}));

jest.mock("@/hooks/useSubmissionReview", () => ({
  useActiveReviewAssignment: () => undefined,
  useActiveReviewAssignmentId: () => undefined,
  useActiveRubricId: () => undefined,
  useActiveSubmissionReviewId: () => undefined,
  useIgnoreAssignedReview: () => false,
  useScrollToExamQuestion: () => undefined,
  useStaffSelfReviewEditLock: () => ({
    isStaffOnSelfReview: false,
    isLocked: false,
    isUnlocked: false,
    unlock: () => {},
    lock: () => {}
  })
}));

jest.mock("@/hooks/useStaffErrorRole", () => ({
  useViewerErrorRole: () => "grader"
}));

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

  container.querySelectorAll("[aria-labelledby]").forEach((el) => {
    const ids = (el.getAttribute("aria-labelledby") ?? "").split(/\s+/).filter(Boolean);
    expect(ids.length).toBeGreaterThan(0);
    for (const id of ids) {
      expect(document.getElementById(id)).not.toBeNull();
    }
  });
}

describe("unique label ids and single label per checkbox/radio control (#904)", () => {
  const originalResizeObserver = globalThis.ResizeObserver;

  beforeAll(() => {
    if (!globalThis.ResizeObserver) {
      globalThis.ResizeObserver = class ResizeObserver {
        observe() {}
        unobserve() {}
        disconnect() {}
      };
    }
  });

  afterAll(() => {
    if (originalResizeObserver) {
      globalThis.ResizeObserver = originalResizeObserver;
    } else {
      delete (globalThis as { ResizeObserver?: typeof ResizeObserver }).ResizeObserver;
    }
  });

  beforeEach(() => {
    mockRubricChecksByCriteria = {};
  });

  it("HelpRequestForm Privacy field has unique ids, a single actionable label, and helperText aria-describedby", () => {
    const { container } = render(
      <ChakraProvider value={system}>
        <HelpRequestForm />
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

  it("MessageInput Enter-to-send checkbox has unique ids and a single label", () => {
    const { container } = render(
      <ChakraProvider value={system}>
        <MessageInput defaultSingleLine sendMessage={jest.fn()} />
      </ChakraProvider>
    );

    assertUniqueIdsAndSingleLabel(container);
    expect(screen.getByRole("checkbox", { name: /Enter to send/i })).toBeInTheDocument();
  });

  it("RubricCriteria renders options, checkbox, and radio checks with unique ids and resolved aria-labelledby", () => {
    const checkboxAndOptionsCriteria = {
      id: 10,
      name: "Correctness",
      description: null,
      rubric_id: 1,
      total_points: 10,
      is_additive: true,
      is_deduction_only: false,
      min_checks_per_submission: null,
      max_checks_per_submission: 5,
      ordinal: 1
    } as unknown as RubricCriteriaType;

    const radioCriteria = {
      id: 20,
      name: "Design",
      description: null,
      rubric_id: 1,
      total_points: 5,
      is_additive: true,
      is_deduction_only: false,
      min_checks_per_submission: 1,
      max_checks_per_submission: 1,
      ordinal: 2
    } as unknown as RubricCriteriaType;

    mockRubricChecksByCriteria = {
      10: [
        {
          id: 101,
          name: "Code clarity",
          description: null,
          points: 0,
          ordinal: 1,
          is_annotation: false,
          is_required: false,
          student_visibility: "always",
          data: {
            options: [
              { label: "Clear", points: 2 },
              { label: "Needs work", points: 1 }
            ]
          }
        } as unknown as HydratedRubricCheck,
        {
          id: 102,
          name: "Tests pass",
          description: null,
          points: 5,
          ordinal: 2,
          is_annotation: false,
          is_required: false,
          student_visibility: "always",
          data: null
        } as unknown as HydratedRubricCheck
      ],
      20: [
        {
          id: 201,
          name: "Modular",
          description: null,
          points: 3,
          ordinal: 1,
          is_annotation: false,
          is_required: false,
          student_visibility: "always",
          data: null
        } as unknown as HydratedRubricCheck
      ]
    };

    const { container } = render(
      <ChakraProvider value={system}>
        <RubricCriteria criteria={checkboxAndOptionsCriteria} />
        <RubricCriteria criteria={radioCriteria} />
      </ChakraProvider>
    );

    assertUniqueIdsAndSingleLabel(container);
    expect(screen.getByRole("radiogroup", { name: "Code clarity" })).toBeInTheDocument();
    expect(screen.getByRole("radiogroup", { name: "Correctness checks" })).toBeInTheDocument();
    expect(screen.getByRole("radiogroup", { name: "Design checks" })).toBeInTheDocument();
    expect(screen.getByRole("checkbox", { name: "+5 Tests pass" })).toBeInTheDocument();
    expect(screen.getByRole("radio", { name: "+3 Modular" })).toBeInTheDocument();
  });
});
