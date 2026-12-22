import { reportDuplicateNamesRefusal } from "@/components/survey/publishRefusal";
import { getErrorMessage } from "@/lib/errorMessage";
import { isRefusedWriteError, refusedWriteError } from "@/lib/refusedWriteError";
import { type ErrorAudienceRole, reportUnexpectedError } from "@/lib/studentFacingErrorMessages";
import type { SurveyAnalyticsConfig } from "@/types/survey-analytics";
import type { Database } from "@/utils/supabase/SupabaseTypes";

type SurveyStatus = Database["public"]["Enums"]["survey_status"];

export type SurveyUpdateFields = {
  title: string;
  description: string | null;
  json: string;
  status: "draft" | "published";
  allow_response_editing: boolean;
  due_date: string | null;
  available_at: string | null;
  assignment_id: number | null;
  validation_errors: string | null;
  assigned_to_all: boolean;
  series_id: string | null;
  series_ordinal: number | null;
  analytics_config: SurveyAnalyticsConfig | null;
};

export type SurveyUpdateResultRow = {
  id: string;
  survey_id: string;
};

export type SurveyUpdateResponse = {
  data: SurveyUpdateResultRow | null;
  error: unknown;
};

export type SurveyUpdateExecutor = (fields: SurveyUpdateFields) => Promise<SurveyUpdateResponse>;

export type SaveEditedSurveyParams = {
  surveyId: string;
  courseId: number;
  currentStatus: SurveyStatus | undefined;
  fields: Omit<SurveyUpdateFields, "status" | "validation_errors">;
  rawJson: string;
  requestedStatus: "draft" | "published";
  validationErrors: string | null;
  errorRole: ErrorAudienceRole;
  executeUpdate: SurveyUpdateExecutor;
};

/**
 * Due dates on surveys are soft deadlines (students may still submit late). Only a draft
 * being published for the first time is rejected for a past due date; editing an already-
 * published (or closed) survey past its due date must be allowed without advising the
 * instructor to unpublish it as a draft.
 */
export function shouldRejectPastDueDateOnEdit({
  currentStatus,
  requestedStatus,
  dueDateISO,
  now = new Date()
}: {
  currentStatus: SurveyStatus | undefined;
  requestedStatus: "draft" | "published";
  dueDateISO: string | null;
  now?: Date;
}): boolean {
  if (currentStatus === "published") {
    return false;
  }
  if (requestedStatus !== "published" || !dueDateISO) {
    return false;
  }
  const dueDate = new Date(dueDateISO);
  return !Number.isNaN(dueDate.getTime()) && dueDate < now;
}

export type SaveEditedSurveyOutcome =
  | { kind: "updated"; data: SurveyUpdateResultRow; savedAsDraftDueToValidation: boolean }
  | { kind: "saved_as_draft_fallback"; data: SurveyUpdateResultRow }
  | { kind: "duplicate_names_refusal" }
  | { kind: "invalid_published_json"; message: string }
  | { kind: "error"; error: unknown; message: string };

const EXPECTED_SURVEY_UPDATE_ERROR_CODES = ["42501", "PGRST116"] as const;

function getPostgrestErrorCode(error: unknown): string | undefined {
  if (typeof error === "object" && error !== null && "code" in error) {
    const code = (error as { code?: unknown }).code;
    if (typeof code === "string") return code;
    if (typeof code === "number") return String(code);
  }
  return undefined;
}

function isPermissionOrNotFoundRefusal(error: unknown): boolean {
  if (isRefusedWriteError(error)) return true;
  const code = getPostgrestErrorCode(error);
  return code === "42501" || code === "PGRST116";
}

/**
 * Updates an existing survey while ensuring an already-published (or closed) survey is never
 * downgraded to `status: "draft"` on validation or database save failure.
 *
 * Refusal errors (42501 / PGRST116) skip draft fallback and are formatted through
 * `getErrorMessage(..., { role })` rather than raw PostgREST text.
 */
export async function saveEditedSurvey({
  surveyId,
  courseId,
  currentStatus,
  fields,
  rawJson,
  requestedStatus,
  validationErrors,
  errorRole,
  executeUpdate
}: SaveEditedSurveyParams): Promise<SaveEditedSurveyOutcome> {
  const isAlreadyLiveOrClosed = currentStatus === "published" || currentStatus === "closed";

  // Never downgrade an already-published (or closed) survey to draft due to invalid JSON.
  if (validationErrors && isAlreadyLiveOrClosed) {
    return { kind: "invalid_published_json", message: validationErrors };
  }

  const nextStatus: "draft" | "published" = validationErrors ? "draft" : requestedStatus;
  const { data, error } = await executeUpdate({
    ...fields,
    status: nextStatus,
    validation_errors: validationErrors
  });

  // The database refused to publish (or keep published) a survey whose questions share
  // a name. Saving it as a draft instead would unpublish a live survey, so report the
  // refusal and leave the survey as it was.
  if (reportDuplicateNamesRefusal(error)) {
    return { kind: "duplicate_names_refusal" };
  }

  if (!error && data) {
    return {
      kind: "updated",
      data,
      savedAsDraftDueToValidation: Boolean(validationErrors)
    };
  }

  const primaryError = error ?? refusedWriteError("update");

  // Only a draft survey attempting to publish on a non-refusal DB error may fall back to saving
  // as a draft. Already-published (or closed) surveys must stay live on save failure, and
  // permission/not-found refusals (42501, PGRST116) should surface immediately.
  if (currentStatus === "draft" && !isPermissionOrNotFoundRefusal(primaryError)) {
    try {
      const fallbackResult = await executeUpdate({
        ...fields,
        json: rawJson,
        status: "draft",
        validation_errors: `Database error: ${getErrorMessage(primaryError, { role: errorRole })}`
      });

      if (!fallbackResult.error && fallbackResult.data) {
        return { kind: "saved_as_draft_fallback", data: fallbackResult.data };
      }
    } catch {
      // Fall through to report and surface the original save error cleanly.
    }
  }

  reportUnexpectedError(
    primaryError,
    { operation: "update_survey", survey_id: surveyId, course_id: courseId },
    { expected: EXPECTED_SURVEY_UPDATE_ERROR_CODES }
  );

  return {
    kind: "error",
    error: primaryError,
    message: getErrorMessage(primaryError, { role: errorRole })
  };
}
