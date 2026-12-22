"use client";

import { toaster } from "@/components/ui/toaster";
import { useTrackEvent } from "@/hooks/useTrackEvent";
import { createClient } from "@/utils/supabase/client";
import { useForm } from "@refinedev/react-hook-form";
import { useRevalidateServerCaches } from "@/hooks/useRevalidateServerCaches";
import { saveEditedSurvey, shouldRejectPastDueDateOnEdit } from "@/components/survey/editSurveySave";
import { useParams, useRouter } from "next/navigation";
import { useCallback, useEffect, useState, useRef } from "react";
import SurveyForm from "../../new/form";
import { Box, Spinner, Text } from "@chakra-ui/react";
import { FieldValues } from "react-hook-form";
import { useCapabilityOnceLoaded, useClassProfiles } from "@/hooks/useClassProfiles";
import type { SurveyAnalyticsConfig } from "@/types/survey-analytics";
import type { Tables } from "@/utils/supabase/SupabaseTypes";
import { TZDate } from "@date-fns/tz";
import { formatInTimeZone } from "date-fns-tz";
import { getErrorMessage } from "@/lib/errorMessage";
import { refusedWriteError } from "@/lib/refusedWriteError";
import { reportUnexpectedError } from "@/lib/studentFacingErrorMessages";
import { useStaffErrorRole } from "@/hooks/useStaffErrorRole";

type SurveyFormData = {
  title: string;
  description?: string;
  json: string;
  status: "draft" | "published";
  due_date?: string;
  available_at?: string;
  assignment_id?: number | null;
  allow_response_editing: boolean;
  assigned_to_all: boolean;
  assigned_students?: string[];
  series_id?: string | null;
  series_ordinal?: number | null;
  analytics_config?: SurveyAnalyticsConfig | null;
};

type SurveyRow = Tables<"surveys">;

const toJsonString = (value: SurveyRow["json"]) =>
  typeof value === "string" ? value : value ? JSON.stringify(value) : "";
const getFormJsonString = (value: FieldValues["json"]) =>
  typeof value === "string" ? value : value ? JSON.stringify(value) : "";

const getParam = (value: string | string[] | undefined, name: string): string => {
  if (typeof value === "string") return value;
  throw new Error(`Missing route param: ${name}`);
};

export default function EditSurveyPage() {
  const errorRole = useStaffErrorRole();
  const { course_id, survey_id } = useParams();
  const router = useRouter();
  // The surveys list this page returns to is server-rendered; see useRevalidateServerCaches.
  const revalidateServerCaches = useRevalidateServerCaches(Number(course_id));
  const trackEvent = useTrackEvent();
  const { private_profile_id, role } = useClassProfiles();
  // Editing a survey needs manage_surveys (#1010); wait until the capability answer is known.
  const canManageSurveys = useCapabilityOnceLoaded("manage_surveys");
  const [isLoading, setIsLoading] = useState(true);
  const [surveyData, setSurveyData] = useState<SurveyRow>();
  const rawSurveyId = getParam(survey_id, "survey_id");
  const timezone = role.classes?.time_zone || "America/New_York";

  // Helper function to convert datetime-local string to ISO timestamp with timezone
  const convertDueDateToISO = useCallback(
    (dueDateString: string | null | undefined): string | null => {
      if (!dueDateString) return null;
      // Parse datetime-local format (YYYY-MM-DDTHH:MM)
      const [date, time] = dueDateString.split("T");
      if (!date || !time) return null;
      const [year, month, day] = date.split("-");
      const [hour, minute] = time.split(":");
      // Create TZDate with these exact values in course timezone
      const tzDate = new TZDate(
        parseInt(year),
        parseInt(month) - 1,
        parseInt(day),
        parseInt(hour),
        parseInt(minute),
        0,
        0,
        timezone
      );
      return tzDate.toISOString();
    },
    [timezone]
  );

  const form = useForm<SurveyFormData>({
    refineCoreProps: { resource: "surveys", action: "edit", id: rawSurveyId },
    defaultValues: {
      title: "",
      description: "",
      json: "",
      status: "draft",
      due_date: "",
      allow_response_editing: false,
      assigned_to_all: true,
      assigned_students: [],
      series_id: null,
      series_ordinal: null,
      analytics_config: null
    }
  });

  const reset = form.reset;
  const hasLoadedSurvey = useRef(false);
  const loadingPromise = useRef<Promise<void> | null>(null);

  useEffect(() => {
    if (canManageSurveys === false) {
      toaster.create({
        title: "Access Denied",
        description: "You need the manage surveys capability to edit surveys.",
        type: "error"
      });
      router.replace(`/course/${course_id}/manage/surveys`);
    }
  }, [canManageSurveys, router, course_id]);

  // Load the survey data when component mounts
  useEffect(() => {
    if (canManageSurveys !== true) {
      return;
    }
    if (hasLoadedSurvey.current || loadingPromise.current) {
      return; // Prevent duplicate loading
    }

    const loadSurveyData = async () => {
      try {
        setIsLoading(true);
        const supabase = createClient();
        const { data, error } = await supabase
          .from("surveys")
          .select("*")
          .eq("id", rawSurveyId)
          .eq("class_id", Number(course_id))
          .single();

        if (error || !data) {
          toaster.create({
            title: "Survey Not Found",
            description: "The survey you're trying to edit could not be found.",
            type: "error"
          });
          router.push(`/course/${course_id}/manage/surveys`);
          return;
        }

        setSurveyData(data);

        // Convert due_date from ISO string to datetime-local format in course timezone
        let dueDateFormatted = "";
        if (data.due_date) {
          dueDateFormatted = formatInTimeZone(new Date(data.due_date), timezone, "yyyy-MM-dd'T'HH:mm");
        }

        // Convert available_at from ISO string to datetime-local format in course timezone
        let availableAtFormatted = "";
        if (data.available_at) {
          availableAtFormatted = formatInTimeZone(new Date(data.available_at), timezone, "yyyy-MM-dd'T'HH:mm");
        }

        // Load existing survey assignments
        const { data: assignmentData } = await supabase
          .from("survey_assignments")
          .select("profile_id")
          .eq("survey_id", data.id);

        const assignedStudents = assignmentData?.map((a) => a.profile_id) || [];

        // Load the survey data into the form
        const surveyRow = data as SurveyRow & {
          series_id?: string | null;
          series_ordinal?: number | null;
          analytics_config?: unknown;
        };
        reset({
          title: data.title || "",
          description: data.description || "",
          json: toJsonString(data.json),
          status: data.status || "draft",
          due_date: dueDateFormatted,
          available_at: availableAtFormatted,
          assignment_id: data.assignment_id ?? null,
          allow_response_editing: Boolean(data.allow_response_editing),
          assigned_to_all: data.assigned_to_all !== undefined ? data.assigned_to_all : true,
          assigned_students: assignedStudents,
          series_id: surveyRow.series_id ?? null,
          series_ordinal: surveyRow.series_ordinal ?? null,
          analytics_config: surveyRow.analytics_config ?? null
        });

        hasLoadedSurvey.current = true; // Mark as loaded to prevent duplicate toasts

        toaster.create({
          title: "Survey Loaded",
          description: "Survey data has been loaded for editing.",
          type: "success"
        });
      } catch (error) {
        console.error("[EditSurvey] Error loading survey:", error);
        toaster.create({
          title: "Error Loading Survey",
          description: "An error occurred while loading the survey data.",
          type: "error"
        });
        router.push(`/course/${course_id}/manage/surveys`);
      } finally {
        setIsLoading(false);
        loadingPromise.current = null; // Clear the promise ref
      }
    };

    // Store the promise to prevent duplicate calls
    loadingPromise.current = loadSurveyData();
  }, [canManageSurveys, course_id, rawSurveyId, reset, router, timezone, survey_id]);

  const saveDraftOnly = useCallback(
    async (values: FieldValues, shouldRedirect: boolean = true) => {
      // This function saves as draft without validation - for back navigation
      async function updateDraft() {
        try {
          const supabase = createClient();

          const jsonInput = getFormJsonString(values.json);
          let jsonToStore = "";

          if (jsonInput.trim()) {
            try {
              JSON.parse(jsonInput);
              jsonToStore = jsonInput;
            } catch {
              // keep the raw string for drafts; user can fix later
              jsonToStore = jsonInput;
            }
          }

          const { data, error } = await supabase
            .from("surveys")
            .update({
              title: (values.title as string) || "Untitled Survey",
              description: (values.description as string) || null,
              json: jsonToStore,
              status: "draft",
              allow_response_editing: values.allow_response_editing as boolean,
              due_date: convertDueDateToISO(values.due_date as string),
              available_at: convertDueDateToISO(values.available_at as string),
              assignment_id: values.assignment_id ? Number(values.assignment_id) : null,
              validation_errors: null,
              assigned_to_all: Boolean(values.assigned_to_all),
              series_id: values.series_id ? values.series_id : null,
              series_ordinal: values.series_ordinal != null ? Number(values.series_ordinal) : null,
              analytics_config: values.analytics_config ?? null
            })
            .eq("id", rawSurveyId)
            .select("id, survey_id")
            .single();

          if (error || !data) {
            const draftError = error ?? refusedWriteError("update");
            reportUnexpectedError(
              draftError,
              { operation: "save_survey_draft", survey_id: rawSurveyId, course_id: Number(course_id) },
              { expected: ["42501", "PGRST116"] }
            );
            throw draftError;
          }

          // Handle survey assignments for drafts
          if (!values.assigned_to_all && values.assigned_students && values.assigned_students.length > 0) {
            const { error: assignmentError } = await supabase.rpc("create_survey_assignments", {
              p_survey_id: data.id,
              p_profile_ids: values.assigned_students
            });

            if (assignmentError) {
              console.error("[saveDraftOnly] Assignment error:", assignmentError);
              toaster.error({
                title: "Warning",
                description: "Draft was saved but there was an error updating student assignments."
              });
            }
          } else if (values.assigned_to_all) {
            const { error: deleteError } = await supabase.from("survey_assignments").delete().eq("survey_id", data.id);

            if (deleteError) {
              console.error("[saveDraftOnly] Error removing assignments:", deleteError);
            }
          }

          trackEvent("survey_updated", {
            course_id: Number(course_id),
            survey_id: data.survey_id,
            status: "draft",
            has_due_date: !!values.due_date,
            allow_response_editing: values.allow_response_editing
          });

          // Only show success toast and redirect if shouldRedirect is true
          if (shouldRedirect) {
            // Show success toast
            toaster.create({
              title: "Draft Saved",
              description: "Your survey has been saved as a draft.",
              type: "success"
            });

            // Redirect to manage surveys page
            await revalidateServerCaches({ tables: ["surveys"], navigateTo: `/course/${course_id}/manage/surveys` });
          }
          // If shouldRedirect is false, we don't show any toast (used for preview auto-save)
        } catch (error) {
          throw error;
        }
      }
      await updateDraft();
    },
    [course_id, trackEvent, rawSurveyId, convertDueDateToISO, revalidateServerCaches]
  );

  const onSubmit = useCallback(
    async (values: FieldValues) => {
      async function update() {
        // Validate due date only when publishing a draft (not when editing an already-published
        // survey, whose due date is a soft deadline that may already be in the past).
        const dueDateISO = convertDueDateToISO(values.due_date as string);
        if (
          shouldRejectPastDueDateOnEdit({
            currentStatus: surveyData?.status,
            requestedStatus: values.status as SurveyFormData["status"],
            dueDateISO
          })
        ) {
          toaster.create({
            title: "Cannot Publish Survey",
            description:
              surveyData?.status === "closed"
                ? "The due date must be in the future to reopen this survey. Please update or clear the due date."
                : "The due date must be in the future. Please update the due date or save as a draft.",
            type: "error"
          });
          return;
        }

        // Validate available_at is before due_date
        if (values.available_at && values.due_date) {
          const availableAtISO = convertDueDateToISO(values.available_at as string);
          if (availableAtISO && dueDateISO && new Date(availableAtISO) >= new Date(dueDateISO)) {
            toaster.create({
              title: "Invalid Dates",
              description: "The 'Available At' date must be before the due date.",
              type: "error"
            });
            return;
          }
        }

        // Validate student assignments
        if (!values.assigned_to_all && (!values.assigned_students || values.assigned_students.length === 0)) {
          toaster.create({
            title: "Cannot Save Survey",
            description: "Please select at least one student or change assignment mode to 'all students'.",
            type: "error"
          });
          return;
        }

        // Show loading toast before starting the process
        const loadingToast = toaster.create({
          title: "Updating Survey",
          description: "Saving your survey configuration...",
          type: "loading"
        });

        try {
          const supabase = createClient();

          // Parse the JSON to ensure it's valid (only for active updates)
          const parsedJson = toJsonString(values.json);
          let validationErrors: string | null = null;

          try {
            JSON.parse(parsedJson);
          } catch (err) {
            validationErrors = `Invalid JSON configuration: ${getErrorMessage(err, { role: errorRole })}`;
          }

          const saveResult = await saveEditedSurvey({
            surveyId: rawSurveyId,
            courseId: Number(course_id),
            currentStatus: surveyData?.status,
            fields: {
              title: values.title as string,
              description: (values.description as string) || null,
              json: parsedJson,
              allow_response_editing: values.allow_response_editing as boolean,
              due_date: convertDueDateToISO(values.due_date as string),
              available_at: convertDueDateToISO(values.available_at as string),
              assignment_id: values.assignment_id ? Number(values.assignment_id) : null,
              assigned_to_all: Boolean(values.assigned_to_all),
              series_id: values.series_id ? values.series_id : null,
              series_ordinal: values.series_ordinal != null ? Number(values.series_ordinal) : null,
              analytics_config: values.analytics_config ?? null
            },
            rawJson: getFormJsonString(values.json),
            requestedStatus: values.status as SurveyFormData["status"],
            validationErrors,
            errorRole,
            executeUpdate: async (updateFields) => {
              // When editing an already-published survey, condition the update on the row still
              // being published so an overdue edit cannot silently reopen a survey another staff
              // member closed while this editor was open.
              let query = supabase.from("surveys").update(updateFields).eq("id", rawSurveyId);
              if (surveyData?.status === "published") {
                query = query.eq("status", "published");
              }
              const { data: updatedData, error: updateError } = await query.select("id, survey_id").single();
              if (surveyData?.status === "published" && updateError?.code === "PGRST116") {
                const { data: currentRow } = await supabase
                  .from("surveys")
                  .select("status")
                  .eq("id", rawSurveyId)
                  .maybeSingle();
                if (currentRow && currentRow.status !== "published") {
                  const statusConflictError = refusedWriteError("update");
                  statusConflictError.message = `This survey's status changed to "${currentRow.status}" while you were editing it, so your changes were not saved. Reload the page to view the latest status.`;
                  return {
                    data: null,
                    error: statusConflictError
                  };
                }
              }
              return { data: updatedData, error: updateError };
            }
          });

          if (saveResult.kind === "duplicate_names_refusal") {
            toaster.dismiss(loadingToast);
            return;
          }

          if (saveResult.kind === "invalid_published_json") {
            toaster.dismiss(loadingToast);
            toaster.error({
              title: "Cannot update published survey",
              description: saveResult.message
            });
            return;
          }

          if (saveResult.kind === "saved_as_draft_fallback") {
            toaster.dismiss(loadingToast);
            toaster.create({
              title: "Survey Saved as Draft",
              description: "There was an issue with the requested update. Your survey was saved as a draft.",
              type: "warning"
            });
            await revalidateServerCaches({ tables: ["surveys"], navigateTo: `/course/${course_id}/manage/surveys` });
            return;
          }

          if (saveResult.kind === "error") {
            toaster.dismiss(loadingToast);
            toaster.error({
              title: "Error updating survey",
              description: saveResult.message
            });
            return;
          }

          const { data } = saveResult;
          // Handle survey assignments if not assigned to all students
          if (!values.assigned_to_all && values.assigned_students && values.assigned_students.length > 0) {
            const { error: assignmentError } = await supabase.rpc("create_survey_assignments", {
              p_survey_id: data.id,
              p_profile_ids: values.assigned_students
            });

            if (assignmentError) {
              console.error("[EditSurvey] Assignment error:", assignmentError);
              toaster.error({
                title: "Warning",
                description: getErrorMessage(assignmentError, { role: errorRole })
              });
            }
          } else if (values.assigned_to_all) {
            // If assigned to all, remove any specific assignments
            const { error: deleteError } = await supabase.from("survey_assignments").delete().eq("survey_id", data.id);

            if (deleteError) {
              console.error("[EditSurvey] Error removing assignments:", deleteError);
            }
          }

          // Track survey update
          trackEvent("survey_updated", {
            course_id: Number(course_id),
            survey_id: data.survey_id,
            status: validationErrors ? "draft" : values.status,
            has_due_date: !!values.due_date,
            allow_response_editing: values.allow_response_editing,
            has_validation_errors: !!validationErrors
          });

          // Dismiss loading toast and show success
          toaster.dismiss(loadingToast);

          // Show appropriate success message
          if (validationErrors) {
            toaster.create({
              title: "Survey Saved as Draft",
              description:
                "Your survey was saved as a draft due to validation issues. Please review and fix the errors.",
              type: "warning"
            });
          } else if (values.status === "draft") {
            toaster.create({
              title: "Draft Saved",
              description: "Your survey has been saved as a draft.",
              type: "success"
            });
          } else if (surveyData?.status === "published") {
            toaster.create({
              title: "Survey Updated",
              description: "Your published survey has been updated.",
              type: "success"
            });
          } else {
            toaster.create({
              title: "Survey Published",
              description: "Your survey has been published and is now available to students.",
              type: "success"
            });
          }

          // Redirect to manage surveys page
          await revalidateServerCaches({ tables: ["surveys"], navigateTo: `/course/${course_id}/manage/surveys` });
        } catch (error) {
          reportUnexpectedError(
            error,
            { operation: "update_survey", survey_id: rawSurveyId, course_id: Number(course_id) },
            { expected: ["42501", "PGRST116"] }
          );
          // Dismiss loading toast and show error
          toaster.dismiss(loadingToast);
          toaster.error({
            title: "Error updating survey",
            description: getErrorMessage(error, { role: errorRole })
          });
        }
      }
      await update();
    },
    [errorRole, course_id, surveyData?.status, trackEvent, rawSurveyId, convertDueDateToISO, revalidateServerCaches]
  );

  if (!canManageSurveys || isLoading) {
    return (
      <Box py={8} maxW="1200px" my={2} mx="auto">
        <Box display="flex" alignItems="center" justifyContent="center" p={8}>
          {canManageSurveys === false ? <Spinner /> : <Text>Loading survey data...</Text>}
        </Box>
      </Box>
    );
  }

  if (!surveyData) {
    return (
      <Box py={8} maxW="1200px" my={2} mx="auto">
        <Box display="flex" alignItems="center" justifyContent="center" p={8}>
          <Text>Survey not found.</Text>
        </Box>
      </Box>
    );
  }

  return (
    <Box py={8} maxW="1200px" my={2} mx="auto">
      <SurveyForm
        form={form}
        onSubmit={onSubmit}
        saveDraftOnly={saveDraftOnly}
        isEdit={true}
        privateProfileId={private_profile_id}
      />
    </Box>
  );
}
