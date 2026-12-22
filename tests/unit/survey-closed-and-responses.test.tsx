import React from "react";
import { act, render, screen } from "@testing-library/react";
import type { CompleteEvent, Model, ValueChangedEvent } from "survey-core";
import type SurveyComponent from "@/components/Survey";
import SurveyTakingPage from "@/app/course/[course_id]/surveys/[survey_id]/page";
import {
  formatResponseValueForCSV,
  getAllResponseQuestionColumns,
  getResponseAnswer,
  getSurveyTimeRemaining,
  MAX_RENDERED_ADDITIONAL_RESPONSE_COLUMNS
} from "@/app/course/[course_id]/manage/surveys/[survey_id]/responses/SurveyResponsesView";
import { getStudentFacingErrorMessage, SURVEY_CLOSED_MESSAGE } from "@/lib/studentFacingErrorMessages";
import { isSurveyResponseReadOnly, shouldAutosaveResponse } from "@/lib/surveyResponseState";

type SurveyProps = React.ComponentProps<typeof SurveyComponent>;
const mockSurvey = jest.fn<React.ReactNode, [SurveyProps]>(() => null);
const mockToast = jest.fn();
const mockPush = jest.fn();
const mockRouter = { push: mockPush };
const mockFrom = jest.fn();
const mockInvalidate = jest.fn();
const mockController = {
  courseId: 1,
  surveys: {
    readyPromise: Promise.resolve(),
    invalidate: mockInvalidate
  },
  client: {
    from: mockFrom,
    auth: {
      onAuthStateChange: () => ({ data: { subscription: { unsubscribe: jest.fn() } } }),
      getSession: () => Promise.resolve({ data: { session: null }, error: null })
    }
  }
};

const mockSurveyRow = {
  id: "survey-1",
  class_id: 1,
  status: "published" as "published" | "closed" | "draft",
  version: 1,
  updated_at: "2026-12-16T00:00:00Z",
  allow_response_editing: true,
  json: {},
  title: "QA Survey"
};

jest.mock("next/navigation", () => ({
  useParams: () => ({ course_id: "1", survey_id: "survey-1" }),
  useRouter: () => mockRouter
}));
jest.mock("next/dynamic", () => ({ __esModule: true, default: () => (props: SurveyProps) => mockSurvey(props) }));
jest.mock("@/hooks/useClassProfiles", () => ({
  useClassProfiles: () => ({ private_profile_id: "student-1", isReadOnly: false })
}));
jest.mock("@/hooks/useCourseController", () => ({
  useCourseController: () => mockController,
  useSurvey: () => mockSurveyRow
}));
jest.mock("@/lib/TableController", () => ({ useIsTableControllerReady: () => true }));
jest.mock("@/components/ui/toaster", () => ({ toaster: { create: (...args: unknown[]) => mockToast(...args) } }));
jest.mock("@chakra-ui/react", () => {
  const Element = React.forwardRef<HTMLDivElement, React.HTMLAttributes<HTMLDivElement>>(
    ({ children, role, tabIndex }, ref) => (
      <div ref={ref} role={role} tabIndex={tabIndex}>
        {children}
      </div>
    )
  );
  Element.displayName = "Element";
  return {
    Box: Element,
    Heading: Element,
    Text: Element,
    VStack: Element,
    Button: Element,
    HStack: Element,
    Spinner: Element,
    Badge: Element,
    Container: Element,
    Icon: Element,
    Input: Element,
    Table: {
      Root: Element,
      Header: Element,
      Body: Element,
      Row: Element,
      ColumnHeader: Element,
      Cell: Element
    }
  };
});
jest.mock("@/components/ui/alert", () => {
  const Alert = React.forwardRef<HTMLDivElement, React.HTMLAttributes<HTMLDivElement> & { title: string }>(
    ({ children, title, role, tabIndex }, ref) => (
      <div ref={ref} role={role} tabIndex={tabIndex}>
        {title} {children}
      </div>
    )
  );
  Alert.displayName = "Alert";
  return { Alert };
});
jest.mock("@/components/bugReport/ReportBlock", () => ({
  ReportBlock: ({ children }: { children: React.ReactNode }) => <>{children}</>
}));
jest.mock("@/components/survey/SurveyAnalytics", () => ({
  __esModule: true,
  default: () => null
}));
jest.mock("@/components/TimeZoneAwareDate", () => ({
  TimeZoneAwareDate: () => null
}));

const mockWrite = jest.fn();
const mockResponseRead = jest.fn();
const mockSurveyStatusRead = jest.fn();
let loadedSurveyStatus: "published" | "closed" | "draft" = "published";
let loadedSurveyVersion = 1;
let loadedSurveyUpdatedAt = "2026-12-16T00:00:00Z";
let loadedSurveyError: { code?: string; message?: string } | null = null;
let loadedRow: { response: Record<string, unknown>; is_submitted: boolean } | null = {
  response: { q1: "Draft answer" },
  is_submitted: false
};

const latestSurveyProps = () => mockSurvey.mock.calls.at(-1)![0];
const makeModel = (answer: string) =>
  ({ data: { q1: answer }, notifier: { active: false }, clear: jest.fn() }) as unknown as Model;

async function settle() {
  await act(async () => {
    for (let i = 0; i < 20; i++) await Promise.resolve();
  });
}

async function advance(ms: number) {
  await act(async () => jest.advanceTimersByTime(ms));
  await settle();
}

describe("QA J-3: closed survey handling on submit, autosave, and page load", () => {
  beforeEach(() => {
    jest.useFakeTimers();
    jest.clearAllMocks();
    mockSurveyRow.status = "published";
    mockSurveyRow.version = 1;
    mockSurveyRow.updated_at = "2026-12-16T00:00:00Z";
    mockSurveyRow.allow_response_editing = true;
    loadedSurveyStatus = "published";
    loadedSurveyVersion = 1;
    loadedSurveyUpdatedAt = "2026-12-16T00:00:00Z";
    loadedSurveyError = null;
    loadedRow = { response: { q1: "Draft answer" }, is_submitted: false };
    Object.defineProperty(navigator, "onLine", { configurable: true, value: true });
    jest.spyOn(console, "error").mockImplementation(() => {});
    mockInvalidate.mockImplementation(async () => {
      mockSurveyRow.status = loadedSurveyStatus;
      mockSurveyRow.version = loadedSurveyVersion;
      mockSurveyRow.updated_at = loadedSurveyUpdatedAt;
    });
    mockWrite.mockResolvedValue({ data: null, error: null });
    mockResponseRead.mockResolvedValue({ data: loadedRow, error: null });
    mockSurveyStatusRead.mockResolvedValue({ data: { status: "closed" }, error: null });

    mockFrom.mockImplementation((table: string) => {
      let writing = false;
      const query = {
        select: () => query,
        eq: () => query,
        upsert: () => {
          writing = true;
          return query;
        },
        abortSignal: () => query,
        single: () =>
          writing
            ? mockWrite()
            : Promise.resolve(
                table === "surveys"
                  ? loadedSurveyError
                    ? { data: null, error: loadedSurveyError }
                    : {
                        data: {
                          status: loadedSurveyStatus,
                          version: loadedSurveyVersion,
                          updated_at: loadedSurveyUpdatedAt
                        },
                        error: null
                      }
                  : { data: loadedRow, error: null }
              ),
        maybeSingle: () => (table === "surveys" ? mockSurveyStatusRead() : mockResponseRead())
      };
      return query;
    });
  });

  afterEach(() => {
    jest.useRealTimers();
    jest.restoreAllMocks();
  });

  it("maps 42501 with surveyClosed context to the closed-survey message", () => {
    const rlsError = {
      code: "42501",
      message: 'new row violates row-level security policy for table "survey_responses"'
    };
    expect(getStudentFacingErrorMessage(rlsError, { surveyClosed: true })).toBe(SURVEY_CLOSED_MESSAGE);
  });

  it("marks closed surveys read-only and disables autosave in pure state helpers", () => {
    expect(
      isSurveyResponseReadOnly({
        responseIsSubmitted: false,
        allowResponseEditing: true,
        isViewingAsStudent: false,
        surveyIsClosed: true
      })
    ).toBe(true);
    expect(
      shouldAutosaveResponse({
        loadedState: "draft",
        allowResponseEditing: true,
        surveyIsClosed: true
      })
    ).toBe(false);
  });

  it("shows a closed banner and locks the form when reopening a closed survey", async () => {
    mockSurveyRow.status = "closed";
    loadedSurveyStatus = "closed";
    loadedRow = { response: { q1: "Submitted" }, is_submitted: true };

    render(<SurveyTakingPage />);
    await settle();

    expect(screen.getByRole("status")).toHaveTextContent("This survey is closed");
    expect(screen.getByRole("status")).toHaveTextContent(SURVEY_CLOSED_MESSAGE);
    expect(screen.queryByText(/You can edit your response/)).toBeNull();
    expect(latestSurveyProps().readOnly).toBe(true);

    // Value changes on a closed survey must not attempt autosave writes.
    act(() => latestSurveyProps().onValueChanged!(makeModel("Edited"), {} as ValueChangedEvent));
    await advance(2000);
    expect(mockWrite).not.toHaveBeenCalled();
  });

  it("refreshes the survey row before unlocking when cached status is closed but server status is published", async () => {
    mockSurveyRow.status = "closed";
    loadedSurveyStatus = "published";
    loadedRow = { response: { q1: "Draft answer" }, is_submitted: false };

    render(<SurveyTakingPage />);
    await settle();

    expect(screen.queryByText(/This survey is closed/)).toBeNull();
    expect(latestSurveyProps().readOnly).toBe(false);
    expect(mockInvalidate).toHaveBeenCalledWith("survey-1");
  });

  it("shows a retryable load error instead of unlocking stale content if refreshing a reopened survey fails", async () => {
    mockSurveyRow.status = "closed";
    loadedSurveyStatus = "published";
    mockInvalidate.mockRejectedValueOnce(new Error("network failed"));

    render(<SurveyTakingPage />);
    await settle();

    expect(screen.getByText(/Couldn't load this survey/)).toBeInTheDocument();
    expect(mockSurvey).not.toHaveBeenCalled();
  });

  it("refreshes the cached survey definition before rendering when the server revision or updated_at changed", async () => {
    mockSurveyRow.status = "published";
    mockSurveyRow.version = 1;
    loadedSurveyStatus = "published";
    loadedSurveyVersion = 1;
    loadedSurveyUpdatedAt = "2026-12-16T00:30:00Z";

    render(<SurveyTakingPage />);
    await settle();

    expect(mockInvalidate).toHaveBeenCalledWith("survey-1");
  });

  it("blocks stale rendering with a retryable error when the initial status lookup fails transiently", async () => {
    loadedSurveyError = { code: "57014", message: "timeout" };

    render(<SurveyTakingPage />);
    await settle();

    expect(screen.getByText(/Couldn't load this survey/)).toBeInTheDocument();
    expect(mockSurvey).not.toHaveBeenCalled();
  });

  it("detects a server-closed survey before rendering and refreshes the stale controller row", async () => {
    mockSurveyRow.status = "published";
    loadedSurveyStatus = "closed";

    render(<SurveyTakingPage />);
    await settle();

    expect(screen.getByRole("status")).toHaveTextContent("This survey is closed");
    expect(screen.getByRole("status")).toHaveTextContent(SURVEY_CLOSED_MESSAGE);
    expect(latestSurveyProps().readOnly).toBe(true);
    expect(mockInvalidate).toHaveBeenCalledWith("survey-1");
  });

  it("shows a closed-survey alert without permission/retry wording when Complete fails because the survey was closed", async () => {
    const rlsError = {
      code: "42501",
      message: 'new row violates row-level security policy for table "survey_responses"'
    };
    mockWrite.mockResolvedValueOnce({ data: null, error: rlsError });
    mockResponseRead.mockResolvedValueOnce({ data: loadedRow, error: null });
    mockSurveyStatusRead.mockResolvedValueOnce({ data: { status: "closed" }, error: null });

    const { unmount } = render(<SurveyTakingPage />);
    await settle();

    act(() => {
      latestSurveyProps().onComplete!(makeModel("Edited after close"), {
        showSaveInProgress: jest.fn(),
        clearSaveMessages: jest.fn(),
        showSaveSuccess: jest.fn()
      } as unknown as CompleteEvent);
    });
    await settle();

    const alert = screen.getByRole("alert");
    expect(alert).toHaveTextContent("This survey is closed");
    expect(alert).toHaveTextContent(SURVEY_CLOSED_MESSAGE);
    expect(alert).not.toHaveTextContent(/don't have permission/i);
    expect(alert).not.toHaveTextContent(/try again/i);
    expect(latestSurveyProps().readOnly).toBe(true);
    // Invalidation is deferred until leaving the page so the active SurveyJS model is not rebuilt.
    expect(mockInvalidate).not.toHaveBeenCalled();
    expect(console.error).not.toHaveBeenCalled();

    // No recovery draft write should be scheduled after discovering the survey is closed.
    await advance(5000);
    expect(mockWrite).toHaveBeenCalledTimes(1);

    // Leaving the page invalidates the stale controller row so the list reflects closure.
    unmount();
    expect(mockInvalidate).toHaveBeenCalledWith("survey-1");
  });

  it("replaces obsolete offline retry instructions when autosave discovers the survey closed", async () => {
    const rlsError = {
      code: "42501",
      message: 'new row violates row-level security policy for table "survey_responses"'
    };

    render(<SurveyTakingPage />);
    await settle();

    // Complete fails while offline -> shows retry prompt; recovery draft also fails while offline.
    Object.defineProperty(navigator, "onLine", { configurable: true, value: false });
    mockWrite.mockResolvedValue({ data: null, error: new TypeError("Failed to fetch") });
    act(() => {
      latestSurveyProps().onComplete!(makeModel("Offline edit"), {
        showSaveInProgress: jest.fn(),
        clearSaveMessages: jest.fn(),
        showSaveSuccess: jest.fn()
      } as unknown as CompleteEvent);
    });
    await settle();
    expect(screen.getByRole("alert")).toHaveTextContent(/Press Complete again/i);

    // Reconnect after staff closed the survey: recovery draft hits 42501 and discovers closure.
    mockWrite.mockResolvedValueOnce({ data: null, error: rlsError });
    mockResponseRead.mockResolvedValueOnce({ data: loadedRow, error: null });
    mockSurveyStatusRead.mockResolvedValueOnce({ data: { status: "closed" }, error: null });
    Object.defineProperty(navigator, "onLine", { configurable: true, value: true });
    act(() => window.dispatchEvent(new Event("online")));
    await settle();

    const alert = screen.getByRole("alert");
    expect(alert).toHaveTextContent("This survey is closed");
    expect(alert).toHaveTextContent(SURVEY_CLOSED_MESSAGE);
    expect(alert).not.toHaveTextContent(/Press Complete/i);
    expect(latestSurveyProps().readOnly).toBe(true);
  });

  it("stops autosave retries and shows closed banner when a draft save hits 42501 on a newly closed survey", async () => {
    const rlsError = {
      code: "42501",
      message: 'new row violates row-level security policy for table "survey_responses"'
    };
    mockWrite.mockResolvedValueOnce({ data: null, error: rlsError });
    mockResponseRead.mockResolvedValueOnce({ data: loadedRow, error: null });
    mockSurveyStatusRead.mockResolvedValueOnce({ data: { status: "closed" }, error: null });

    render(<SurveyTakingPage />);
    await settle();

    act(() => latestSurveyProps().onValueChanged!(makeModel("Edited after close"), {} as ValueChangedEvent));
    await advance(1000);

    expect(mockWrite).toHaveBeenCalledTimes(1);
    expect(screen.getByText(/This survey is closed and no longer accepts responses/)).toBeInTheDocument();
    expect(screen.getByText(/Your latest edits were not saved\./)).toBeInTheDocument();
    expect(latestSurveyProps().readOnly).toBe(true);
    expect(console.error).not.toHaveBeenCalled();

    // No retry backoff writes should fire.
    await advance(15_000);
    expect(mockWrite).toHaveBeenCalledTimes(1);
  });

  it("keeps an explicit unsaved-edits warning when an editable submitted response hits 42501 after closure", async () => {
    loadedRow = { response: { q1: "Submitted earlier" }, is_submitted: true };
    const rlsError = {
      code: "42501",
      message: 'new row violates row-level security policy for table "survey_responses"'
    };
    mockWrite.mockResolvedValueOnce({ data: null, error: rlsError });
    mockSurveyStatusRead.mockResolvedValueOnce({ data: { status: "closed" }, error: null });

    render(<SurveyTakingPage />);
    await settle();

    act(() => latestSurveyProps().onValueChanged!(makeModel("Edited after close"), {} as ValueChangedEvent));
    await advance(1000);

    const statusBanner = screen.getByRole("status");
    expect(statusBanner).toHaveTextContent("This survey is closed");
    expect(statusBanner).toHaveTextContent(SURVEY_CLOSED_MESSAGE);
    expect(statusBanner).toHaveTextContent("Your latest edits were not saved.");
    expect(latestSurveyProps().readOnly).toBe(true);
    expect(console.error).not.toHaveBeenCalled();
  });
});

describe("QA J-4: getSurveyTimeRemaining on the responses view", () => {
  const now = new Date("2026-12-16T00:50:00Z");

  it('shows "Overdue" for a published survey whose soft due date has passed', () => {
    const result = getSurveyTimeRemaining("published", "2026-12-16T00:42:00Z", now);
    expect(result).toEqual({
      label: "Overdue",
      isUrgentOrPast: true,
      isLessThan24Hours: false
    });
  });

  it('shows "Closed" only when survey status is "closed" (whether past due, future due, or no due date)', () => {
    expect(getSurveyTimeRemaining("closed", "2026-12-16T00:42:00Z", now)).toEqual({
      label: "Closed",
      isUrgentOrPast: true,
      isLessThan24Hours: false
    });
    expect(getSurveyTimeRemaining("closed", "2026-12-20T00:00:00Z", now)).toEqual({
      label: "Closed",
      isUrgentOrPast: true,
      isLessThan24Hours: false
    });
    expect(getSurveyTimeRemaining("closed", null, now)).toEqual({
      label: "Closed",
      isUrgentOrPast: true,
      isLessThan24Hours: false
    });
  });

  it("formats future deadlines and missing deadlines for published surveys", () => {
    expect(getSurveyTimeRemaining("published", null, now)).toEqual({
      label: "—",
      isUrgentOrPast: false,
      isLessThan24Hours: false
    });
    expect(getSurveyTimeRemaining("published", "2026-12-16T03:20:00Z", now)).toEqual({
      label: "2h 30m",
      isUrgentOrPast: false,
      isLessThan24Hours: true
    });
    expect(getSurveyTimeRemaining("published", "2026-12-18T03:50:00Z", now)).toEqual({
      label: "2 days, 3h",
      isUrgentOrPast: false,
      isLessThan24Hours: false
    });
  });

  it("retains additional response keys while recognizing valueName, exact -Comment keys, and calculated values", () => {
    const currentJson = {
      calculatedValues: [{ name: "total_score", expression: "1 + 1", includeIntoResult: true }],
      pages: [
        {
          name: "page1",
          elements: [
            {
              type: "radiogroup",
              name: "q1",
              title: "Feedback",
              showOtherItem: true,
              choices: ["Yes", "No"]
            },
            {
              type: "radiogroup",
              name: "q10",
              valueName: "q10",
              title: "Feedback",
              showOtherItem: true,
              choices: ["Yes", "No"]
            },
            {
              type: "text",
              name: "q_aliased",
              valueName: "aliased_answer",
              title: "Aliased question"
            }
          ]
        }
      ]
    };
    const columns = getAllResponseQuestionColumns(currentJson, [
      {
        response: {
          q1: "Yes",
          q10: "other",
          "q10-Comment": "Specific detail for q10",
          aliased_answer: "Hello",
          total_score: 2,
          q_removed_v1: "Old answer"
        }
      },
      { response: { q1: "No", q_alpha_v1: "Another old answer" } }
    ]);
    expect(columns.names).toEqual([
      "q1",
      "q10",
      "q10-Comment",
      "aliased_answer",
      "total_score",
      "q_alpha_v1",
      "q_removed_v1"
    ]);
    expect(columns.titles).toEqual({
      q1: "Feedback",
      q10: "Feedback",
      "q10-Comment": "Feedback (comment)",
      aliased_answer: "Aliased question",
      total_score: "total_score",
      q_alpha_v1: "q_alpha_v1 (additional field)",
      q_removed_v1: "q_removed_v1 (additional field)"
    });
    expect(columns.omittedAdditionalCount).toBe(0);
    expect(columns.exportNames).toEqual(columns.names);
  });

  it("caps rendered additional response columns while preserving all keys for CSV export", () => {
    const currentJson = {
      pages: [{ name: "page1", elements: [{ type: "text", name: "q1", title: "Current Q1" }] }]
    };
    const extraCount = MAX_RENDERED_ADDITIONAL_RESPONSE_COLUMNS + 15;
    const responseData: Record<string, string> = { q1: "Answer 1" };
    for (let i = 0; i < extraCount; i++) {
      responseData[`extra_${String(i).padStart(3, "0")}`] = `val-${i}`;
    }

    const columns = getAllResponseQuestionColumns(currentJson, [{ response: responseData }]);
    expect(columns.names).toHaveLength(1 + MAX_RENDERED_ADDITIONAL_RESPONSE_COLUMNS);
    expect(columns.names[0]).toBe("q1");
    expect(columns.omittedAdditionalCount).toBe(15);
    expect(columns.exportNames).toHaveLength(1 + extraCount);
    expect(columns.titles[`extra_${String(extraCount - 1).padStart(3, "0")}`]).toBe(
      `extra_${String(extraCount - 1).padStart(3, "0")} (additional field)`
    );
  });

  it("serializes structured answers losslessly for CSV export without truncation or [object Object]", () => {
    expect(formatResponseValueForCSV(null)).toBe("");
    expect(formatResponseValueForCSV(undefined)).toBe("");
    expect(formatResponseValueForCSV("plain text")).toBe("plain text");
    expect(formatResponseValueForCSV(["Choice A", "Choice B"])).toBe("Choice A, Choice B");

    const dynamicPanel = [
      { member: "Alice", rating: 5, notes: "Great collaboration throughout the sprint" },
      { member: "Bob", rating: 4, notes: "Strong debugging and thorough PR reviews" }
    ];
    expect(formatResponseValueForCSV(dynamicPanel)).toBe(JSON.stringify(dynamicPanel));
    expect(formatResponseValueForCSV(dynamicPanel)).not.toContain("[object Object]");

    const nestedMatrix = {
      row1: { col1: "Strongly agree", col2: "Detailed explanation exceeding fifty characters easily" },
      row2: { col1: "Agree", col2: "Another detailed explanation" }
    };
    expect(formatResponseValueForCSV(nestedMatrix)).toBe(JSON.stringify(nestedMatrix));
  });

  it("reads response fields as own properties only so prototype keys do not leak inherited methods", () => {
    expect(getResponseAnswer({ q1: "Yes" }, "q1")).toBe("Yes");
    expect(getResponseAnswer({ q1: "Yes" }, "constructor")).toBeUndefined();
    expect(getResponseAnswer({ q1: "Yes" }, "toString")).toBeUndefined();
    expect(getResponseAnswer({ constructor: "own value" }, "constructor")).toBe("own value");
    expect(getResponseAnswer(null, "toString")).toBeUndefined();
  });
});
