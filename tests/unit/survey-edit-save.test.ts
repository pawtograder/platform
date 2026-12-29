jest.mock("@sentry/nextjs", () => ({
  withScope: jest.fn((cb: (scope: { setTag: jest.Mock; setContext: jest.Mock }) => unknown) =>
    cb({ setTag: jest.fn(), setContext: jest.fn() })
  ),
  captureException: jest.fn(() => "mock-event-id")
}));

jest.mock("@/components/ui/toaster", () => ({
  toaster: {
    create: jest.fn(),
    error: jest.fn(),
    dismiss: jest.fn()
  }
}));

import * as Sentry from "@sentry/nextjs";
import { toaster } from "@/components/ui/toaster";
import {
  saveEditedSurvey,
  shouldRejectPastDueDateOnEdit,
  type SurveyUpdateFields
} from "@/components/survey/editSurveySave";

const baseFields: Omit<SurveyUpdateFields, "status" | "validation_errors"> = {
  title: "Midterm Feedback",
  description: "Course feedback survey",
  json: '{"pages":[]}',
  allow_response_editing: false,
  due_date: null,
  available_at: null,
  assignment_id: null,
  assigned_to_all: true,
  series_id: null,
  series_ordinal: null,
  analytics_config: null
};

describe("saveEditedSurvey", () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it("never issues a status:'draft' fallback PATCH when saving a published survey fails with PGRST116", async () => {
    const pgrst116Error = {
      code: "PGRST116",
      message: "Cannot coerce the result to a single JSON object",
      details: "The result contains 0 rows",
      hint: null
    };
    const executeUpdate = jest.fn().mockResolvedValue({ data: null, error: pgrst116Error });

    const result = await saveEditedSurvey({
      surveyId: "survey-row-1",
      courseId: 42,
      currentStatus: "published",
      fields: baseFields,
      rawJson: baseFields.json,
      requestedStatus: "published",
      validationErrors: null,
      errorRole: "grader",
      executeUpdate
    });

    expect(executeUpdate).toHaveBeenCalledTimes(1);
    expect(executeUpdate).toHaveBeenCalledWith(expect.objectContaining({ status: "published" }));
    expect(result.kind).toBe("error");
    if (result.kind === "error") {
      expect(result.message).toBe(
        "Nothing was found for this request. It may have been removed or you may not have access."
      );
      expect(result.message).not.toContain("Cannot coerce");
      expect(result.message).not.toContain("JSON object");
    }
    expect(Sentry.captureException).not.toHaveBeenCalled();
  });

  it("never issues a status:'draft' fallback PATCH when saving a published survey fails with 42501 RLS refusal", async () => {
    const rlsError = {
      code: "42501",
      message: 'new row violates row-level security policy for table "surveys"',
      details: null,
      hint: null
    };
    const executeUpdate = jest.fn().mockResolvedValue({ data: null, error: rlsError });

    const result = await saveEditedSurvey({
      surveyId: "survey-row-1",
      courseId: 42,
      currentStatus: "published",
      fields: baseFields,
      rawJson: baseFields.json,
      requestedStatus: "published",
      validationErrors: null,
      errorRole: "grader",
      executeUpdate
    });

    expect(executeUpdate).toHaveBeenCalledTimes(1);
    expect(result.kind).toBe("error");
    if (result.kind === "error") {
      expect(result.message).toBe(
        "You don't have permission to do that. If you need access, ask an instructor for this course."
      );
      expect(result.message).not.toContain("row-level security");
    }
    expect(Sentry.captureException).not.toHaveBeenCalled();
  });

  it("never downgrades a published survey to draft on an unexpected database error and reports to Sentry", async () => {
    const dbError = {
      code: "XX000",
      message: "internal database error",
      details: null,
      hint: null
    };
    const executeUpdate = jest.fn().mockResolvedValue({ data: null, error: dbError });

    const result = await saveEditedSurvey({
      surveyId: "survey-row-1",
      courseId: 42,
      currentStatus: "published",
      fields: baseFields,
      rawJson: baseFields.json,
      requestedStatus: "published",
      validationErrors: null,
      errorRole: "instructor",
      executeUpdate
    });

    expect(executeUpdate).toHaveBeenCalledTimes(1);
    expect(executeUpdate).not.toHaveBeenCalledWith(expect.objectContaining({ status: "draft" }));
    expect(result.kind).toBe("error");
    expect(Sentry.captureException).toHaveBeenCalledTimes(1);
  });

  it("refuses to downgrade a published survey to draft when JSON is invalid", async () => {
    const executeUpdate = jest.fn();

    const result = await saveEditedSurvey({
      surveyId: "survey-row-1",
      courseId: 42,
      currentStatus: "published",
      fields: baseFields,
      rawJson: "{invalid",
      requestedStatus: "published",
      validationErrors: "Invalid JSON configuration: Unexpected token",
      errorRole: "instructor",
      executeUpdate
    });

    expect(executeUpdate).not.toHaveBeenCalled();
    expect(result).toEqual({
      kind: "invalid_published_json",
      message: "Invalid JSON configuration: Unexpected token"
    });
  });

  it("falls back to saving as draft when publishing a draft survey fails with a non-refusal error", async () => {
    const checkError = {
      code: "23514",
      message: "publish constraint failed",
      details: "other_constraint",
      hint: null
    };
    const executeUpdate = jest
      .fn()
      .mockResolvedValueOnce({ data: null, error: checkError })
      .mockResolvedValueOnce({ data: { id: "survey-row-1", survey_id: "s-1" }, error: null });

    const result = await saveEditedSurvey({
      surveyId: "survey-row-1",
      courseId: 42,
      currentStatus: "draft",
      fields: baseFields,
      rawJson: baseFields.json,
      requestedStatus: "published",
      validationErrors: null,
      errorRole: "instructor",
      executeUpdate
    });

    expect(executeUpdate).toHaveBeenCalledTimes(2);
    expect(executeUpdate).toHaveBeenNthCalledWith(1, expect.objectContaining({ status: "published" }));
    expect(executeUpdate).toHaveBeenNthCalledWith(2, expect.objectContaining({ status: "draft" }));
    expect(result).toEqual({
      kind: "saved_as_draft_fallback",
      data: { id: "survey-row-1", survey_id: "s-1" }
    });
  });

  it("skips draft fallback on PGRST116 refusal even for a draft survey", async () => {
    const pgrst116Error = {
      code: "PGRST116",
      message: "Cannot coerce the result to a single JSON object",
      details: "The result contains 0 rows",
      hint: null
    };
    const executeUpdate = jest.fn().mockResolvedValue({ data: null, error: pgrst116Error });

    const result = await saveEditedSurvey({
      surveyId: "survey-row-1",
      courseId: 42,
      currentStatus: "draft",
      fields: baseFields,
      rawJson: baseFields.json,
      requestedStatus: "published",
      validationErrors: null,
      errorRole: "grader",
      executeUpdate
    });

    expect(executeUpdate).toHaveBeenCalledTimes(1);
    expect(result.kind).toBe("error");
    if (result.kind === "error") {
      expect(result.message).not.toContain("Cannot coerce");
    }
    expect(Sentry.captureException).not.toHaveBeenCalled();
  });

  it("reports duplicate question name refusals without falling back to draft", async () => {
    const duplicateError = {
      code: "23514",
      message: 'Question name "q1" is used more than once.',
      details: "surveys_reject_duplicate_question_names",
      hint: null
    };
    const executeUpdate = jest.fn().mockResolvedValue({ data: null, error: duplicateError });

    const result = await saveEditedSurvey({
      surveyId: "survey-row-1",
      courseId: 42,
      currentStatus: "draft",
      fields: baseFields,
      rawJson: baseFields.json,
      requestedStatus: "published",
      validationErrors: null,
      errorRole: "instructor",
      executeUpdate
    });

    expect(executeUpdate).toHaveBeenCalledTimes(1);
    expect(result).toEqual({ kind: "duplicate_names_refusal" });
    expect(toaster.error).toHaveBeenCalledWith(
      expect.objectContaining({
        title: "Cannot Publish Survey",
        description: duplicateError.message
      })
    );
  });

  it("omits version from the client update payload so the database trigger increments it atomically", async () => {
    const executeUpdate = jest.fn().mockResolvedValue({
      data: { id: "survey-row-1", survey_id: "s-1" },
      error: null
    });

    const result = await saveEditedSurvey({
      surveyId: "survey-row-1",
      courseId: 42,
      currentStatus: "published",
      fields: baseFields,
      rawJson: baseFields.json,
      requestedStatus: "published",
      validationErrors: null,
      errorRole: "instructor",
      executeUpdate
    });

    expect(executeUpdate).toHaveBeenCalledTimes(1);
    expect(executeUpdate.mock.calls[0][0]).not.toHaveProperty("version");
    expect(result).toEqual({
      kind: "updated",
      data: { id: "survey-row-1", survey_id: "s-1" },
      savedAsDraftDueToValidation: false
    });
  });
});

describe("shouldRejectPastDueDateOnEdit (QA J-5)", () => {
  const now = new Date("2026-12-16T01:00:00Z");
  const pastDue = "2026-12-16T00:50:00Z";
  const futureDue = "2026-12-17T00:50:00Z";

  it("allows editing an already-published survey past its soft due date", () => {
    expect(
      shouldRejectPastDueDateOnEdit({
        currentStatus: "published",
        requestedStatus: "published",
        dueDateISO: pastDue,
        now
      })
    ).toBe(false);
  });

  it("rejects reopening a closed survey whose due date is in the past", () => {
    expect(
      shouldRejectPastDueDateOnEdit({
        currentStatus: "closed",
        requestedStatus: "published",
        dueDateISO: pastDue,
        now
      })
    ).toBe(true);
  });

  it("rejects publishing a draft whose due date is in the past", () => {
    expect(
      shouldRejectPastDueDateOnEdit({
        currentStatus: "draft",
        requestedStatus: "published",
        dueDateISO: pastDue,
        now
      })
    ).toBe(true);
  });

  it("allows saving a draft as draft or publishing with a future or empty due date", () => {
    expect(
      shouldRejectPastDueDateOnEdit({
        currentStatus: "draft",
        requestedStatus: "draft",
        dueDateISO: pastDue,
        now
      })
    ).toBe(false);
    expect(
      shouldRejectPastDueDateOnEdit({
        currentStatus: "draft",
        requestedStatus: "published",
        dueDateISO: futureDue,
        now
      })
    ).toBe(false);
    expect(
      shouldRejectPastDueDateOnEdit({
        currentStatus: "draft",
        requestedStatus: "published",
        dueDateISO: null,
        now
      })
    ).toBe(false);
  });
});
