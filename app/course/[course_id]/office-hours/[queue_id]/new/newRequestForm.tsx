"use client";

import { createClient } from "@/utils/supabase/client";
import { HelpRequestFormFileReference } from "@/components/help-queue/help-request-chat";
import { OfficeHoursDiscussionBrowser } from "@/components/help-queue/office-hours-discussion-browser";
import { Checkbox } from "@/components/ui/checkbox";
import { Field } from "@/components/ui/field";
import StudentGroupPicker from "@/components/ui/student-group-picker";
import { toaster } from "@/components/ui/toaster";
import { useClassProfiles, useIsReadOnly } from "@/hooks/useClassProfiles";
import { useCourseController } from "@/hooks/useCourseController";
import Markdown from "@/components/ui/markdown";
import { ReportBlock } from "@/components/bugReport/ReportBlock";
import {
  useHelpQueues,
  useHelpRequests,
  useHelpRequestStudents,
  useHelpRequestTemplates,
  useActiveHelpQueueAssignments,
  useOfficeHoursController
} from "@/hooks/useOfficeHoursRealtime";
import { getStudentFacingErrorMessage } from "@/lib/studentFacingErrorMessages";
import { useFeatureEnabled } from "@/hooks/useCourseFeatures";
import { COURSE_FEATURES } from "@/lib/courseFeatures";
import { newRequestFormHelperText } from "@/lib/officeHoursOnboarding";
import { useTimeZone } from "@/lib/TimeZoneProvider";
import { useIsTableControllerReady, useTableControllerLoadFailed } from "@/lib/TableController";
import * as Sentry from "@sentry/nextjs";
import {
  Assignment,
  HelpRequest,
  HelpRequestLocationType,
  HelpRequestTemplate,
  HelpRequestWithStudentCount,
  Submission,
  SubmissionFile
} from "@/utils/supabase/DatabaseTypes";
import {
  Box,
  Button,
  Fieldset,
  Heading,
  IconButton,
  Input,
  Link as ChakraLink,
  Stack,
  Text,
  Textarea,
  VisuallyHidden
} from "@chakra-ui/react";
import { useList } from "@refinedev/core";
import { useForm } from "@refinedev/react-hook-form";
import { Select } from "chakra-react-select";
import { formatInTimeZone } from "date-fns-tz";
import { X } from "lucide-react";
import Link from "next/link";
import { useParams, useRouter, useSearchParams } from "next/navigation";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Controller } from "react-hook-form";

const locationTypeOptions: HelpRequestLocationType[] = ["remote", "in_person", "hybrid"];

type SelectOption = {
  label: string;
  value: string;
};

//TODO: This is a big mess. We should refactor so that new help requests get made via a Postgres function (doing all work in one transaction)
// and we use existing table controllers for accessing data instead of refine.dev...
export default function HelpRequestForm({
  onSubmittingChange
}: {
  // Lets the parent suppress its "queue closed → redirect to queue" effect while a
  // submission is in flight, so that redirect can't race (and swallow) this form's
  // own navigation to the freshly created request.
  onSubmittingChange?: (submitting: boolean) => void;
} = {}) {
  const { course_id, queue_id } = useParams();
  const router = useRouter();
  const searchParams = useSearchParams();
  const { timeZone } = useTimeZone();
  const { course } = useCourseController();
  // View-as student is read-only. Submitting this form would create a help_requests row
  // with profile_id = student.private_profile_id and an initial chat message authored as
  // the student, putting them in the queue with content the masquerader wrote. Gate the
  // submit handler (UI rendering further down can still render the form for review).
  const isReadOnly = useIsReadOnly();
  const [userPreviousRequests, setUserPreviousRequests] = useState<HelpRequest[]>([]);
  const [userActiveRequests, setUserActiveRequests] = useState<HelpRequestWithStudentCount[]>([]);
  const [selectedStudents, setSelectedStudents] = useState<string[]>([]);
  const [isSubmittingGuard, setIsSubmittingGuard] = useState<boolean>(false);

  // Use ref to avoid closure issues with selectedStudents in async callbacks
  const selectedStudentsRef = useRef<string[]>([]);

  // Update ref whenever selectedStudents changes
  useEffect(() => {
    selectedStudentsRef.current = selectedStudents;
  }, [selectedStudents]);

  const {
    refineCore: { query },
    setValue,
    control,
    getValues,
    watch,
    setError,
    clearErrors,
    formState: { errors, isSubmitting },
    handleSubmit
  } = useForm<HelpRequest & { file_references?: HelpRequestFormFileReference[] }>({
    defaultValues: async () => {
      return {
        help_queue: Number.parseInt(queue_id as string),
        file_references: [],
        location_type: "remote" as HelpRequestLocationType
      };
    },
    refineCoreProps: {
      resource: "help_requests",
      action: "create",
      onMutationError: (error) => {
        const isRls =
          error && typeof error === "object" && "code" in error && (error as { code?: string }).code === "42501";
        toaster.error({
          title: isRls ? "Permission issue" : "Could not create help request",
          description: isRls
            ? "You don't have permission to create this help request with these settings. Try making the request public instead of private, or contact your instructor."
            : getStudentFacingErrorMessage(error)
        });
      }
    }
  });

  const { private_profile_id } = useClassProfiles();

  // Get table controllers from office hours controller
  // Only used here to warm the message cache for the about-to-mount chat
  // page; the actual writes happen inside the RPC.
  const controller = useOfficeHoursController();

  // Get available help queues using individual hook
  const allHelpQueues = useHelpQueues();
  const helpQueues = allHelpQueues.filter((queue) => queue.available);
  const connectionError = null; // Will be handled by connection status if needed

  // Until both tables have loaded, an empty assignment list means "not loaded yet", not "nobody
  // is working", so the form must not call a staffed queue unstaffed (#1000).
  const helpQueuesReady = useIsTableControllerReady(controller.helpQueues);
  const helpQueueAssignmentsReady = useIsTableControllerReady(controller.helpQueueAssignments);
  const helpQueuesLoadFailed = useTableControllerLoadFailed(controller.helpQueues);
  const helpQueueAssignmentsLoadFailed = useTableControllerLoadFailed(controller.helpQueueAssignments);
  const staffingLoadFailed = helpQueuesLoadFailed || helpQueueAssignmentsLoadFailed;
  const staffingKnown = helpQueuesReady && helpQueueAssignmentsReady;

  // Get active help queue assignments to check for active staff
  // Uses useActiveHelpQueueAssignments which subscribes to individual item changes
  // for proper reactivity when staff starts/stops working
  const activeHelpQueueAssignments = useActiveHelpQueueAssignments();
  const queueIdsWithActiveStaff = useMemo(() => {
    const activeStaffSet = new Set(activeHelpQueueAssignments.map((a) => a.help_queue_id));
    // Demo queues don't require active staff - add all demo queues to the set
    allHelpQueues.forEach((queue) => {
      if (queue.is_demo) {
        activeStaffSet.add(queue.id);
      }
    });
    return activeStaffSet;
  }, [activeHelpQueueAssignments, allHelpQueues]);

  // Get all help requests and students data from realtime
  const allHelpRequests = useHelpRequests();
  const allHelpRequestStudents = useHelpRequestStudents();

  // Get templates from realtime data and filter for current class and active templates
  const allTemplates = useHelpRequestTemplates();
  const templates = allTemplates.filter(
    (template) => template.class_id === Number.parseInt(course_id as string) && template.is_active
  );

  // Helper text under the fields. The longer onboarding text is behind a course feature, see
  // lib/officeHoursOnboarding.ts.
  const onboardingOn = useFeatureEnabled(COURSE_FEATURES.OFFICE_HOURS_STUDENT_ONBOARDING);
  const helperText = newRequestFormHelperText({ featureEnabled: onboardingOn, hasTemplates: templates.length > 0 });

  // Get single template ID for stable dependency
  const singleTemplateId = templates.length === 1 ? templates[0].id : null;

  // Track if we've auto-selected the template to prevent infinite loops
  const autoSelectedTemplateRef = useRef<number | null>(null);

  // Auto-select single template if there's exactly one
  useEffect(() => {
    if (singleTemplateId !== null) {
      // Only auto-select if we haven't already selected this template
      if (autoSelectedTemplateRef.current !== singleTemplateId) {
        const singleTemplate = templates.find((t) => t.id === singleTemplateId);
        if (singleTemplate) {
          const currentTemplateId = getValues("template_id");
          const currentRequest = getValues("request");

          // Only set template_id if it's not already set to this template
          if (currentTemplateId !== singleTemplateId) {
            setValue("template_id", singleTemplateId, { shouldValidate: false });
          }
          // Pre-populate request field if it's empty
          if (!currentRequest && singleTemplate.template_content) {
            setValue("request", singleTemplate.template_content, { shouldValidate: false });
          }
          autoSelectedTemplateRef.current = singleTemplateId;
        }
      }
    } else {
      // Reset ref if there's not exactly one template
      autoSelectedTemplateRef.current = null;
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [singleTemplateId]);

  // Hierarchical selection states
  const [selectedAssignmentId, setSelectedAssignmentId] = useState<number | null>(null);
  const [selectedSubmissionId, setSelectedSubmissionId] = useState<number | null>(null);

  // Fetch assignments for the class
  const { data: assignments } = useList<Assignment>({
    resource: "assignments",
    filters: [{ field: "class_id", operator: "eq", value: Number.parseInt(course_id as string) }],
    sorters: [{ field: "due_date", order: "desc" }],
    pagination: { pageSize: 1000 }
  });

  // Fetch submissions for the selected assignment
  const { data: submissions } = useList<Submission>({
    resource: "submissions",
    filters: [
      { field: "assignment_id", operator: "eq", value: selectedAssignmentId },
      { field: "profile_id", operator: "eq", value: private_profile_id }
    ],
    sorters: [{ field: "created_at", order: "desc" }],
    pagination: { pageSize: 1000 },
    queryOptions: {
      enabled: !!selectedAssignmentId && !!private_profile_id
    }
  });

  // Fetch files for the selected submission
  const { data: submissionFiles } = useList<SubmissionFile>({
    resource: "submission_files",
    filters: [{ field: "submission_id", operator: "eq", value: selectedSubmissionId }],
    pagination: { pageSize: 1000 },
    queryOptions: {
      enabled: !!selectedSubmissionId
    }
  });

  // Initialize selected students with current user when profile is available
  useEffect(() => {
    if (private_profile_id && selectedStudents.length === 0) {
      setSelectedStudents([private_profile_id]);
    }
  }, [private_profile_id, selectedStudents.length]);

  // Sync form state with local state variables
  const formSubmissionId = watch("referenced_submission_id");
  useEffect(() => {
    if (formSubmissionId && submissions?.data) {
      const submission = submissions.data.find((s) => s.id === formSubmissionId);
      if (submission?.assignment_id && submission.assignment_id !== selectedAssignmentId) {
        setSelectedAssignmentId(submission.assignment_id);
      }
      if (formSubmissionId !== selectedSubmissionId) {
        setSelectedSubmissionId(formSubmissionId);
      }
    } else if (!formSubmissionId && selectedSubmissionId) {
      setSelectedSubmissionId(null);
    }
  }, [formSubmissionId, submissions?.data, selectedAssignmentId, selectedSubmissionId]);

  // Fetch user's help requests using realtime data
  useEffect(() => {
    if (!private_profile_id) return;

    try {
      const classId = Number.parseInt(course_id as string);

      // Get user's requests directly by created_by field for more reliable data
      const userRequests = allHelpRequests.filter(
        (request) => request.class_id === classId && request.created_by === private_profile_id
      );

      // Get previous requests (resolved/closed) from realtime data
      const previousRequestsData = userRequests
        .filter((request) => request.status === "resolved" || request.status === "closed")
        .sort((a, b) => {
          const aTime = a.resolved_at ? new Date(a.resolved_at).getTime() : 0;
          const bTime = b.resolved_at ? new Date(b.resolved_at).getTime() : 0;
          return bTime - aTime; // Sort by resolved time (newest first)
        })
        .slice(0, 20); // Limit to 20 recent requests

      setUserPreviousRequests(previousRequestsData);

      // Get active requests from realtime data
      const activeRequestsData = userRequests.filter(
        (request) => request.status === "open" || request.status === "in_progress"
      );

      // Get student counts for each active request from help request students associations
      const activeRequestsWithCount: HelpRequestWithStudentCount[] = activeRequestsData.map((request) => {
        const studentCount = allHelpRequestStudents.filter((student) => student.help_request_id === request.id).length;

        return {
          ...request,
          student_count: studentCount
        };
      });

      setUserActiveRequests(activeRequestsWithCount);
    } catch (error) {
      toaster.error({
        title: "Could not load your help request history",
        description: getStudentFacingErrorMessage(error)
      });
    }
  }, [private_profile_id, course_id, allHelpRequests, allHelpRequestStudents]);

  // Auto-set privacy when submission is referenced
  useEffect(() => {
    if (selectedSubmissionId) {
      setValue("is_private", true);
    }
  }, [selectedSubmissionId, setValue]);

  // Pre-populate followup_to field from URL parameter
  useEffect(() => {
    const followupToParam = searchParams.get("followup_to");
    if (followupToParam && userPreviousRequests.length > 0) {
      const followupRequestId = Number.parseInt(followupToParam);
      // Verify that the request ID exists in user's previous requests
      const validRequest = userPreviousRequests.find((req) => req.id === followupRequestId);
      if (validRequest) {
        setValue("followup_to", followupRequestId);
      }
    }
  }, [searchParams, userPreviousRequests, setValue]);

  // Watch the selected help queue to validate against existing requests
  const selectedHelpQueue = watch("help_queue");
  const selectedHelpQueueNeedsStaffingCheck =
    !staffingKnown && Boolean(selectedHelpQueue) && !allHelpQueues.find((q) => q.id === selectedHelpQueue)?.is_demo;

  // Count open requests ahead in the selected queue
  const openRequestsAhead = useMemo(() => {
    if (!selectedHelpQueue) return 0;
    return allHelpRequests.filter(
      (request) =>
        Number(request.help_queue) === Number(selectedHelpQueue) &&
        (request.status === "open" || request.status === "in_progress")
    ).length;
  }, [selectedHelpQueue, allHelpRequests]);

  // Watch is_private for conflict detection
  const is_private = watch("is_private");

  // Check if the selected queue would conflict with current requests (moved up for use in effects)
  const isCreatingSoloRequest = selectedStudents.length === 1 && selectedStudents[0] === private_profile_id;
  const wouldConflict = useMemo(() => {
    return Boolean(
      selectedHelpQueue &&
        isCreatingSoloRequest &&
        userActiveRequests.some(
          (request) =>
            Number(request.help_queue) === Number(selectedHelpQueue) &&
            request.student_count === 1 &&
            Boolean(request.is_private) === Boolean(is_private)
        )
    );
  }, [selectedHelpQueue, isCreatingSoloRequest, userActiveRequests, is_private]);

  // Clear conflict error when conflict is resolved
  useEffect(() => {
    if (!wouldConflict && errors.root?.conflict) {
      clearErrors("root.conflict");
    }
  }, [wouldConflict, errors.root?.conflict, clearErrors]);

  // Validate that selected queue is available and has active staff (skip for demo queues)
  useEffect(() => {
    if (selectedHelpQueue) {
      const selectedQueue = helpQueues.find((q) => q.id === selectedHelpQueue);

      // Check if queue exists in available queues list
      if (!selectedQueue) {
        // Queue is not available (available === false) or doesn't exist
        const queueFromAll = allHelpQueues.find((q) => q.id === selectedHelpQueue);
        // Only set when the message would change: setError makes a new error object, and this
        // effect depends on errors.help_queue, so an unconditional call re-runs it forever.
        const message = "This queue is not currently accepting new requests. Please select a different queue.";
        if (queueFromAll && errors.help_queue?.message !== message) {
          setError("help_queue", { type: "manual", message });
        }
      } else if (!selectedQueue.is_demo && !staffingKnown) {
        // Staffing is still loading (or failed to load): say nothing definitive yet. The field
        // shows a "checking" hint instead, and a stale "not staffed" error from an earlier queue
        // selection is cleared below.
        const errorMessage = errors.help_queue?.message;
        if (
          errors.help_queue?.type === "manual" &&
          typeof errorMessage === "string" &&
          errorMessage.includes("not currently staffed")
        ) {
          clearErrors("help_queue");
        }
      } else if (!selectedQueue.is_demo && !queueIdsWithActiveStaff.has(selectedHelpQueue)) {
        // Demo queues don't require active staff
        const message = "This queue is not currently staffed. Please select a queue with active staff members.";
        if (errors.help_queue?.message !== message) {
          setError("help_queue", { type: "manual", message });
        }
      } else {
        // Clear any manual queue errors if queue is available and staffed (or is demo)
        const errorMessage = errors.help_queue?.message;
        if (
          errors.help_queue?.type === "manual" &&
          typeof errorMessage === "string" &&
          (errorMessage.includes("not currently staffed") || errorMessage.includes("not currently accepting"))
        ) {
          clearErrors("help_queue");
        }
      }
    }
  }, [
    selectedHelpQueue,
    helpQueues,
    allHelpQueues,
    queueIdsWithActiveStaff,
    staffingKnown,
    setError,
    clearErrors,
    errors.help_queue
  ]);

  // Clear students error when students are selected
  useEffect(() => {
    if (selectedStudents.length > 0 && errors.root?.students) {
      clearErrors("root.students");
    }
  }, [selectedStudents.length, errors.root?.students, clearErrors]);

  const onSubmit = useCallback(
    async (e: React.FormEvent<HTMLFormElement>) => {
      e.preventDefault();
      if (isReadOnly) {
        // Defense in depth: the submit button is also hidden in render below.
        toaster.error({
          title: "Read-only preview",
          description: "Submitting a help request isn't allowed while viewing as a student."
        });
        return;
      }

      // Lightweight re-entrancy guard to prevent double submissions from rapid clicks
      if (isSubmittingGuard) return;
      setIsSubmittingGuard(true);
      // Tell the parent page a submission is in flight so its "queue closed" redirect
      // effect stands down — otherwise that router.replace can race the router.push below.
      onSubmittingChange?.(true);

      // Track whether we've navigated to the created request. On that path we must NOT
      // run trailing state updates (guard reset, redirect re-enable): re-rendering after
      // router.push can interrupt the App Router transition and strand the user.
      let navigated = false;
      try {
        if (!private_profile_id) {
          toaster.error({
            title: "Error",
            description: "You must be logged in to submit a help request"
          });
          return;
        }

        // Check if selected students are valid
        if (selectedStudents.length === 0) {
          toaster.error({
            title: "Error",
            description: "At least one student must be selected for the help request."
          });
          setError("root.students", {
            type: "manual",
            message: "At least one student must be selected for the help request."
          });
          return;
        }

        // Check if template is selected when templates exist
        if (templates.length > 0) {
          const selectedTemplateId = getValues("template_id");
          if (!selectedTemplateId) {
            toaster.error({
              title: "Error",
              description: "You must select a template for this help request."
            });
            setError("template_id", {
              type: "manual",
              message: "Template selection is required."
            });
            return;
          }
        }

        // Check if selected queue has active staff (skip for demo queues)
        const selectedQueueId = getValues("help_queue");
        const selectedQueue = helpQueues.find((q) => q.id === selectedQueueId);
        if (selectedQueueId && !selectedQueue?.is_demo && !staffingKnown) {
          toaster.error({
            title: staffingLoadFailed ? "Couldn't check staffing" : "Still checking staffing",
            description: staffingLoadFailed
              ? "We couldn't check whether this queue is staffed. Refresh the page and try again."
              : "We're still checking whether this queue is staffed. Try again in a moment."
          });
          return;
        }
        if (selectedQueueId && !selectedQueue?.is_demo && !queueIdsWithActiveStaff.has(selectedQueueId)) {
          toaster.error({
            title: "Error",
            description: "This queue is not currently staffed. Please select a queue with active staff members."
          });
          setError("help_queue", {
            type: "manual",
            message: "This queue is not currently staffed. Please select a queue with active staff members."
          });
          return;
        }

        // Check for conflicts based on solo vs group request rules
        const isCreatingSoloRequest = selectedStudents.length === 1 && selectedStudents[0] === private_profile_id;
        const is_private = getValues("is_private");
        if (isCreatingSoloRequest) {
          // For solo requests, check if user already has a solo request in this queue with the same privacy setting
          const hasSoloRequestInQueue = userActiveRequests.some(
            (request) =>
              Number(request.help_queue) === Number(selectedQueueId) &&
              request.student_count === 1 &&
              Boolean(request.is_private) === Boolean(is_private)
          );

          if (hasSoloRequestInQueue) {
            const conflictMessage = `You already have a ${is_private ? "private" : "public"} solo help request in this queue. You can have up to 2 solo requests per queue (1 private + 1 public). Please resolve or close your current request(s) or switch privacy settings.`;
            toaster.error({
              title: "Error",
              description: conflictMessage
            });
            setError("root.conflict", {
              type: "manual",
              message: conflictMessage
            });
            return;
          }
        }
        // Group requests are always allowed - no validation needed

        // Submit through a single atomic Postgres RPC. The RPC creates
        // help_requests + help_request_students + help_request_messages +
        // help_request_file_references + student_help_activity in one
        // transaction with SECURITY DEFINER auth checks. Replaces the
        // legacy 4–5 sequential client-side writes that left the door
        // open for partially-created requests under realtime backpressure
        // (see the TODO at the top of this file and migration
        // 20260524000944_create_help_request_with_participants_rpc.sql).
        const customOnFinish = async (values: Record<string, unknown>) => {
          const currentSelectedStudents = selectedStudentsRef.current;
          if (currentSelectedStudents.length === 0) {
            toaster.error({
              title: "Error",
              description: "No students selected for help request"
            });
            throw new Error("No students selected for help request");
          }

          // Build the file-references payload the RPC expects. We only
          // include refs once we've resolved their assignment_id, which
          // comes from the selected submission. If a submission is
          // referenced without an assignment we drop the file refs (the
          // legacy code threw on this — RPC-side it's a quiet skip).
          const requestText = ((values.request as string) ?? "").trim();
          const formFileRefs = (getValues("file_references") ?? []) as HelpRequestFormFileReference[];
          const referencedSubmissionId = getValues("referenced_submission_id") as number | null | undefined;
          const selectedSubmission =
            referencedSubmissionId != null
              ? submissions?.data?.find((s) => s.id === referencedSubmissionId)
              : undefined;
          const fileReferencesPayload =
            formFileRefs.length > 0 && selectedSubmission?.assignment_id
              ? formFileRefs.map((ref) => ({
                  submission_file_id: ref.submission_file_id,
                  line_number: ref.line_number,
                  assignment_id: selectedSubmission.assignment_id,
                  submission_id: referencedSubmissionId
                }))
              : [];

          try {
            const supabase = createClient();
            const { data: createdHelpRequestId, error: rpcError } = await supabase.rpc(
              "create_help_request_with_participants",
              {
                p_help_queue_id: Number.parseInt(queue_id as string),
                p_request: requestText,
                p_is_private: Boolean(values.is_private),
                p_location_type: (values.location_type as HelpRequestLocationType) ?? "remote",
                p_student_profile_ids: currentSelectedStudents,
                p_template_id: (values.template_id as number | null | undefined) ?? undefined,
                p_referenced_submission_id: referencedSubmissionId ?? undefined,
                p_file_references: fileReferencesPayload as never,
                // The "Follow-Up to Previous Request" field. This used to be collected by
                // the form and then dropped on the floor: the RPC had no such parameter
                // and never wrote the column, so every follow-up chain came out null.
                p_followup_to: (values.followup_to as number | null | undefined) ?? undefined
              }
            );
            if (rpcError) {
              const isRls = rpcError.code === "42501";
              toaster.error({
                title: isRls ? "Permission issue" : "Could not complete help request",
                description: isRls
                  ? "You don't have permission to create this help request with these settings. Try making the request public instead of private, or contact your instructor."
                  : getStudentFacingErrorMessage(rpcError)
              });
              throw rpcError;
            }
            if (createdHelpRequestId == null) {
              throw new Error("create_help_request_with_participants did not return an id");
            }

            toaster.success({
              title: "Success",
              description: "Help request successfully created. Opening your request..."
            });

            // Pre-load the messages controller so the chat page mounts
            // with the initial message already cached. The chat page
            // itself handles fetching the help_requests row on mount if
            // realtime hasn't delivered it yet (see RequestDetailPage's
            // invalidate-on-mount effect) — we deliberately don't fetch
            // it here because we'd just be racing the same realtime
            // broadcast from the wrong side, and an awaited fetch can
            // stall router.push if the REST round-trip is slow.
            controller.loadMessagesForHelpRequest(createdHelpRequestId);

            // The RPC also inserted this request's help_request_students rows. Their broadcast
            // goes to the help_request:<id> channel, which no client has joined yet, so
            // safe_broadcast drops it. Without these rows, the request page shows 0 students and
            // no Resolve button (#1003), and it spins forever once the request is resolved
            // (#1080). So we load the rows ourselves. We don't await this, for the same
            // router.push reason as above.
            //
            // We add the rows twice. The first time is right away, so the page can show them even
            // if the helpRequestStudents cache's first load never finishes. That first load may
            // still be running. When it finishes, it replaces every row in the cache, which removes
            // the rows we added. So we wait for it to finish, whether it succeeds or fails, and add
            // the rows again. Adding a row that is already in the cache updates it and does not
            // make a second copy.
            //
            // The request is already saved. If loading the rows fails, the only problem is that
            // the page shows no students until a reload, so report the error and tell the student
            // to reload. refetchByIds reports a failed query to Sentry but does not throw, so
            // check that the rows are in the cache at the end.
            void supabase
              .from("help_request_students")
              .select("id")
              .eq("help_request_id", createdHelpRequestId)
              .then(async ({ data, error }) => {
                if (error) {
                  throw error;
                }
                const roster = controller.helpRequestStudents;
                const ids = (data ?? []).map((row) => row.id);
                await roster.refetchByIds(ids);
                await roster.readyPromise.catch(() => {});
                await roster.refetchByIds(ids);
                const cachedIds = new Set(roster.rows.map((row) => row.id));
                if (ids.some((id) => !cachedIds.has(id))) {
                  throw new Error(
                    `The help_request_students rows for help request ${createdHelpRequestId} did not load`
                  );
                }
              })
              .then(undefined, (error: unknown) => {
                Sentry.withScope((scope) => {
                  scope.setContext("help_request_roster_refresh", { help_request_id: createdHelpRequestId });
                  Sentry.captureException(error);
                });
                toaster.error({
                  title: "Could not load the students on this request",
                  description: "Reload the page to try again."
                });
              });

            // Mirror the roster catch-up for any code references created by the RPC (#1491).
            // Their broadcast goes to help_request:<id> (unjoined at creation) and
            // help_queues:<class_id>:staff (staff-only), so load them into the creator's cache
            // right away and again after the cache's initial load settles.
            if (fileReferencesPayload.length > 0) {
              void supabase
                .from("help_request_file_references")
                .select("id")
                .eq("help_request_id", createdHelpRequestId)
                .then(async ({ data, error }) => {
                  if (error) {
                    throw error;
                  }
                  const fileRefs = controller.helpRequestFileReferences;
                  const ids = (data ?? []).map((row) => row.id);
                  await fileRefs.refetchByIds(ids);
                  await fileRefs.readyPromise.catch(() => {});
                  await fileRefs.refetchByIds(ids);
                  const cachedIds = new Set(fileRefs.rows.map((row) => row.id));
                  if (ids.some((id) => !cachedIds.has(id))) {
                    throw new Error(
                      `The help_request_file_references rows for help request ${createdHelpRequestId} did not load`
                    );
                  }
                })
                .then(undefined, (error: unknown) => {
                  Sentry.withScope((scope) => {
                    scope.setContext("help_request_file_references_refresh", {
                      help_request_id: createdHelpRequestId
                    });
                    Sentry.captureException(error);
                  });
                  toaster.error({
                    title: "Could not load the code references on this request",
                    description: "Reload the page to try again."
                  });
                });
            }

            navigated = true;
            router.push(`/course/${course_id}/office-hours/${queue_id}/${createdHelpRequestId}`);
          } catch (error) {
            // RPC error path already toasted above; this catches non-RPC
            // throws (e.g. the empty-students guard re-throwing).
            if (!(error && typeof error === "object" && "code" in error)) {
              toaster.error({
                title: "Could not complete help request",
                description: getStudentFacingErrorMessage(error)
              });
            }
          }
        };

        await handleSubmit(customOnFinish)();
      } finally {
        // Only reset on the non-navigating paths (validation bail / create failure). On the
        // success path the component is unmounting into the new request; a trailing setState
        // here re-renders and can swallow that navigation, and re-enabling the parent's
        // redirect would let it fire against the in-flight push.
        if (!navigated) {
          setIsSubmittingGuard(false);
          onSubmittingChange?.(false);
        }
      }
    },
    [
      handleSubmit,
      isSubmittingGuard,
      setIsSubmittingGuard,
      onSubmittingChange,
      queueIdsWithActiveStaff,
      staffingKnown,
      staffingLoadFailed,
      setError,
      private_profile_id,
      course_id,
      userActiveRequests,
      getValues,
      selectedStudents,
      helpQueues,
      queue_id,
      controller,
      router,
      submissions?.data,
      templates.length,
      isReadOnly
    ]
  );

  // Show loading state if queries are still loading
  if (query?.error) {
    return (
      <Box textAlign="center" py={8}>
        <Text color="fg.error">{getStudentFacingErrorMessage(query.error)}</Text>
        <Button mt={4} onClick={() => window.location.reload()}>
          Refresh page
        </Button>
      </Box>
    );
  }
  if (!query) {
    return (
      <Box textAlign="center" py={8}>
        <Text>Loading form data...</Text>
      </Box>
    );
  }

  // Show connection error if realtime data failed to load
  if (connectionError) {
    return (
      <Box textAlign="center" py={8}>
        <Text color="fg.error">Failed to load help queues: {connectionError}</Text>
        <Button mt={4} onClick={() => window.location.reload()}>
          Refresh Page
        </Button>
      </Box>
    );
  }

  return (
    <form onSubmit={onSubmit} aria-label="New Help Request Form">
      <Stack spaceY={4}>
        <Box>
          <Heading>Request Live Help</Heading>
          <Text mt={2}>Get real-time help from course staff via text chat or video call.</Text>
          <Text fontSize="sm" color="fg.muted" mt={2}>
            Once you submit a request, you&apos;ll be added to the queue and a staff member will join your chat as soon
            as they&apos;re available. You can continue browsing the site while you wait — we&apos;ll notify you when
            someone joins. Please stay available to respond promptly.
          </Text>
          {/* fg.info rather than blue.600: blue.600 is 5.17:1 on white but only
              3.84:1 on the dark canvas, because a raw palette step does not
              follow the color scheme. The token lightens to blue.300 in dark
              mode (11.0:1). WCAG 1.4.3. */}
          {selectedHelpQueue && openRequestsAhead > 0 && (
            <Text color="fg.info" mt={3} fontSize="sm" fontWeight="medium">
              📋 There {openRequestsAhead === 1 ? "is" : "are"} currently {openRequestsAhead} request
              {openRequestsAhead !== 1 ? "s" : ""} ahead of you. We help students first-come, first-served.
            </Text>
          )}
          <Box mt={4} p={3} bg="bg.subtle" borderRadius="md" borderWidth="1px" borderColor="border.muted">
            <Text fontSize="sm" color="fg.muted">
              <Text as="span" fontWeight="medium" color="fg.default">
                💡 Not urgent?
              </Text>{" "}
              Consider posting on the{" "}
              {/* Was an inline --chakra-colors-blue-700, which measured 2.02:1
                  against the dark canvas (WCAG 1.4.3 wants 4.5:1) — a raw
                  palette step stays dark when the page does not. Both the color
                  and the underline have to sit on the <a> itself, not on a span
                  inside it: this link is inside a block of text, so axe reads
                  the anchor's own computed style to decide whether it is
                  distinguishable from the prose around it (1.4.1), and an
                  underline on a child span leaves that undecidable. `asChild`
                  merges the Chakra styles onto the Next.js anchor. */}
              <ChakraLink asChild color="fg.info" textDecoration="underline">
                <Link href={`/course/${course_id}/discussion`}>Discussion Forum</Link>
              </ChakraLink>{" "}
              instead. You can post publicly to get help from classmates and staff, or privately to reach only the
              course staff. It&apos;s a great option for questions that don&apos;t need an immediate response.
            </Text>
          </Box>
          {course?.office_hours_description && (
            <Box mt={3} p={3} bg="bg.subtle" borderRadius="md" borderWidth="1px" borderColor="border.muted">
              <Text fontSize="sm" fontWeight="medium" color="fg.muted" mb={1}>
                📌 About Office Hours in {course?.name}
              </Text>
              <Box fontSize="sm" color="fg.muted">
                <Markdown>{course.office_hours_description}</Markdown>
              </Box>
            </Box>
          )}
        </Box>
        <OfficeHoursDiscussionBrowser />

        {/* orange.500 on white is 2.8:1 — and this conflict warning is text a
            student needs to be able to read. fg.warning is orange.700 in light
            mode and orange.300 in dark. WCAG 1.4.3. */}
        {wouldConflict && (
          <Text color="fg.warning" mb={4}>
            ⚠️ You already have a {is_private ? "private" : "public"} solo help request in this queue. You can have up
            to 2 solo requests per queue (1 private + 1 public). Please resolve or close your current request, switch
            privacy settings, or add other students to create a group request.
          </Text>
        )}

        <Fieldset.Root size="lg" maxW="100%">
          <Fieldset.Content>
            <Field
              label="Help Queue"
              required={true}
              errorText={errors.help_queue?.message?.toString()}
              invalid={!!errors.help_queue}
              helperText={
                selectedHelpQueueNeedsStaffingCheck ? (
                  <>
                    {helperText.helpQueue}{" "}
                    <Text as="span" role="status" color={staffingLoadFailed ? "fg.error" : "fg.muted"}>
                      {staffingLoadFailed
                        ? "Couldn't check whether this queue is staffed. Refresh the page to try again."
                        : "Checking whether this queue is staffed…"}
                    </Text>
                  </>
                ) : (
                  helperText.helpQueue
                )
              }
            >
              <Controller
                name="help_queue"
                control={control}
                defaultValue={Number.parseInt(queue_id as string)}
                render={({ field }) => (
                  <Select
                    isMulti={false}
                    placeholder="Select a help queue"
                    options={
                      helpQueues?.map(
                        (queue) =>
                          ({
                            label: `${queue.name} - ${queue.description}`,
                            value: queue.id.toString()
                          }) as SelectOption
                      ) ?? []
                    }
                    value={
                      field.value
                        ? ({
                            label: helpQueues?.find((q) => q.id === field.value)?.name || "Unknown",
                            value: field.value.toString()
                          } as SelectOption)
                        : null
                    }
                    onChange={(option: SelectOption | null) => {
                      const val = option?.value ?? "";
                      const queueId = val === "" ? undefined : Number.parseInt(val);
                      field.onChange(queueId);

                      // Immediately validate if selected queue has active staff (skip for demo queues)
                      const selectedQueue = helpQueues.find((q) => q.id === queueId);
                      if (queueId && !selectedQueue?.is_demo && !staffingKnown) {
                        // Staffing still loading; the validation effect decides once it has.
                      } else if (queueId && !selectedQueue?.is_demo && !queueIdsWithActiveStaff.has(queueId)) {
                        setError("help_queue", {
                          type: "manual",
                          message:
                            "This queue is not currently staffed. Please select a queue with active staff members."
                        });
                      } else if (queueId && (selectedQueue?.is_demo || queueIdsWithActiveStaff.has(queueId))) {
                        // Clear any existing error if queue has active staff or is demo
                        const errorMessage = errors.help_queue?.message;
                        if (
                          errors.help_queue?.type === "manual" &&
                          typeof errorMessage === "string" &&
                          errorMessage.includes("not currently staffed")
                        ) {
                          clearErrors("help_queue");
                        }
                      }
                    }}
                  />
                )}
              />
            </Field>
          </Fieldset.Content>

          <Fieldset.Content>
            <StudentGroupPicker
              selectedStudents={selectedStudents}
              onSelectionChange={setSelectedStudents}
              label="Students"
              required={true}
              helperText="Select all students who should be associated with this help request. You are automatically included and cannot be removed."
              placeholder="Search and select students..."
              invalid={selectedStudents.length === 0}
              errorMessage={selectedStudents.length === 0 ? "At least one student must be selected" : undefined}
              minSelections={1}
              requiredStudents={private_profile_id ? [private_profile_id] : []}
            />
          </Fieldset.Content>

          {templates && templates.length > 0 && (
            <Fieldset.Content>
              {templates.length === 1 ? (
                // Show template info when there's exactly one template
                <Field label="Template" required={true}>
                  <Box>
                    <Text fontWeight="semibold" mb={2}>
                      {templates[0].name}
                    </Text>
                    {templates[0].description && (
                      <Text color="fg.muted" fontSize="sm" mb={2}>
                        {templates[0].description}
                      </Text>
                    )}
                    <Controller
                      name="template_id"
                      control={control}
                      defaultValue={templates[0].id}
                      render={({ field }) => <input type="hidden" {...field} value={field.value || templates[0].id} />}
                    />
                  </Box>
                </Field>
              ) : (
                // Show template picker when there are multiple templates
                <Field
                  label="Template"
                  required={true}
                  errorText={errors.template_id?.message?.toString()}
                  invalid={!!errors.template_id}
                  helperText={helperText.template}
                >
                  <Controller
                    name="template_id"
                    control={control}
                    rules={{
                      required: templates.length > 0 ? "Template selection is required." : false
                    }}
                    render={({ field }) => (
                      <Select
                        isMulti={false}
                        isClearable={false}
                        placeholder="Choose a template"
                        options={templates.map(
                          (tmpl: HelpRequestTemplate) =>
                            ({ label: tmpl.name, value: tmpl.id.toString() }) as SelectOption
                        )}
                        value={
                          field.value
                            ? ({
                                label:
                                  templates.find((t: HelpRequestTemplate) => t.id === field.value)?.name || "Unknown",
                                value: field.value.toString()
                              } as SelectOption)
                            : null
                        }
                        onChange={(option: SelectOption | null) => {
                          if (option) {
                            const val = option.value;
                            field.onChange(Number.parseInt(val));
                            const tmpl = templates.find((t: HelpRequestTemplate) => t.id.toString() === val);
                            if (tmpl && !getValues("request")) {
                              setValue("request", tmpl.template_content);
                            }
                          }
                        }}
                      />
                    )}
                  />
                </Field>
              )}
            </Fieldset.Content>
          )}

          <Fieldset.Content>
            <Field
              label="Help Request Description"
              required={true}
              errorText={errors.request?.message?.toString()}
              invalid={errors.request ? true : false}
              helperText={helperText.description}
            >
              <Controller
                name="request"
                control={control}
                render={({ field }) => {
                  return (
                    <ReportBlock>
                      <Textarea
                        {...field}
                        placeholder="Describe your question or issue in detail..."
                        minHeight="200px"
                        // A fixed 800px set the fieldset's min-content, so the whole form
                        // scrolled horizontally at 320px (WCAG 1.4.10). Cap it instead.
                        width="100%"
                        maxWidth="800px"
                      />
                    </ReportBlock>
                  );
                }}
              />
            </Field>
          </Fieldset.Content>

          {/* Code/Submission Reference Section */}
          <Fieldset.Content>
            <Field
              label="Reference Assignment "
              optionalText="(Optional)"
              helperText="First select an assignment to reference"
            >
              <Select
                isMulti={false}
                isClearable={true}
                placeholder="Select an assignment"
                options={
                  assignments?.data
                    ?.filter((assignment) => assignment.id)
                    .map(
                      (assignment) =>
                        ({
                          label: `${assignment.title} (Due: ${assignment.due_date ? formatInTimeZone(new Date(assignment.due_date), timeZone, "MMM d, yyyy (zzz)") : "No due date"})`,
                          value: assignment.id!.toString()
                        }) as SelectOption
                    ) ?? []
                }
                value={
                  selectedAssignmentId
                    ? ({
                        label: assignments?.data?.find((a) => a.id === selectedAssignmentId)?.title || "Unknown",
                        value: selectedAssignmentId.toString()
                      } as SelectOption)
                    : null
                }
                onChange={(option: SelectOption | null) => {
                  const val = option?.value ?? "";
                  setSelectedAssignmentId(val === "" ? null : Number.parseInt(val));
                  setSelectedSubmissionId(null); // Reset submission when assignment changes
                }}
              />
            </Field>
          </Fieldset.Content>

          {/* Show submission selection only when assignment is selected */}
          {selectedAssignmentId && (
            <Fieldset.Content>
              <Field
                label="Reference Submission "
                optionalText="(Optional)"
                helperText="Select a specific submission from the chosen assignment"
              >
                <Controller
                  name="referenced_submission_id"
                  control={control}
                  render={({ field }) => (
                    <Select
                      isMulti={false}
                      isClearable={true}
                      placeholder="Select a submission to reference"
                      options={
                        submissions?.data?.map(
                          (submission: Submission) =>
                            ({
                              label: `${submission.repository} (${formatInTimeZone(new Date(submission.created_at), timeZone, "MMM d, yyyy (zzz)")}) - Run #${submission.run_number}`,
                              value: submission.id.toString()
                            }) as SelectOption
                        ) ?? []
                      }
                      value={
                        field.value
                          ? ({
                              label:
                                submissions?.data?.find((s: Submission) => s.id === field.value)?.repository ||
                                "Unknown",
                              value: field.value.toString()
                            } as SelectOption)
                          : null
                      }
                      onChange={(option: SelectOption | null) => {
                        const val = option?.value ?? "";
                        const submissionId = val === "" ? null : Number.parseInt(val);
                        field.onChange(submissionId);
                        setSelectedSubmissionId(submissionId);
                      }}
                    />
                  )}
                />
              </Field>
            </Fieldset.Content>
          )}

          {/* File References Section - Show only when a submission is selected */}
          {selectedSubmissionId && submissionFiles?.data && submissionFiles.data.length > 0 && (
            <Fieldset.Content>
              <Field
                label="Reference Specific Files "
                optionalText="(Optional)"
                helperText="Reference specific files and line numbers from your submission"
              >
                <Controller
                  name="file_references"
                  control={control}
                  defaultValue={[]}
                  render={({ field }) => (
                    <Box>
                      {/* Add new file reference */}
                      <Stack gap={3} mb={4}>
                        <Select
                          placeholder="Select a file to add"
                          options={submissionFiles.data
                            .filter(
                              (file: SubmissionFile) =>
                                !field.value?.some(
                                  (ref: HelpRequestFormFileReference) => ref.submission_file_id === file.id
                                )
                            )
                            .map((file: SubmissionFile) => ({
                              label: file.name,
                              value: file.id.toString()
                            }))}
                          onChange={(option: SelectOption | null) => {
                            if (option) {
                              const newRef: HelpRequestFormFileReference = {
                                submission_file_id: Number.parseInt(option.value),
                                line_number: undefined
                              };
                              field.onChange([...(field.value || []), newRef]);
                            }
                          }}
                          value={null}
                          isClearable={false}
                        />
                      </Stack>

                      {/* Display current file references */}
                      {field.value && field.value.length > 0 && (
                        <Stack gap={2}>
                          {field.value.map((ref: HelpRequestFormFileReference, index: number) => {
                            const fileName =
                              submissionFiles.data.find((f: SubmissionFile) => f.id === ref.submission_file_id)?.name ||
                              "Unknown";
                            return (
                              <Box
                                key={`file-ref-${index}-${ref.submission_file_id}`}
                                p={3}
                                border="1px solid"
                                borderColor="gray.200"
                                borderRadius="md"
                              >
                                <Stack direction="row" gap={3} align="center">
                                  <ReportBlock>
                                    <Text flex={1} fontWeight="medium">
                                      {fileName}
                                    </Text>
                                  </ReportBlock>
                                  <Input
                                    placeholder="Line number (optional)"
                                    type="number"
                                    value={ref.line_number || ""}
                                    onChange={(e) => {
                                      const newRefs = [...field.value];
                                      newRefs[index] = {
                                        ...ref,
                                        line_number: e.target.value ? Number.parseInt(e.target.value) : undefined
                                      };
                                      field.onChange(newRefs);
                                    }}
                                    width="150px"
                                    min={1}
                                  />
                                  <IconButton
                                    aria-label="Remove file reference"
                                    size="sm"
                                    colorScheme="red"
                                    variant="ghost"
                                    onClick={() => {
                                      const newRefs = field.value.filter(
                                        (_: HelpRequestFormFileReference, i: number) => i !== index
                                      );
                                      field.onChange(newRefs);
                                    }}
                                  >
                                    <X size={16} />
                                  </IconButton>
                                </Stack>
                              </Box>
                            );
                          })}
                        </Stack>
                      )}
                    </Box>
                  )}
                />
              </Field>
            </Fieldset.Content>
          )}

          <Fieldset.Content>
            {/*
              The heading is a decorative Text (`aria-hidden`), not the Field's
              label: a Field.Label points at the same control the checkbox
              already labels, which duplicates the label id and leaves the
              control with two labels (#904). Putting the Privacy prefix inside
              the Checkbox label keeps the single accessible name actionable for
              screen readers (e.g. "Privacy (Optional): Private") without
              creating a redundant static text stop before the control.
            */}
            <Field
              helperText={
                selectedSubmissionId
                  ? "Private requests are only visible to course staff and associated students. This is automatically enabled when referencing a submission."
                  : "Private requests are only visible to course staff and associated students."
              }
            >
              <Text textStyle="sm" fontWeight="medium" aria-hidden="true">
                Privacy {selectedSubmissionId ? "(Required)" : "(Optional)"}
              </Text>
              <Controller
                name="is_private"
                control={control}
                defaultValue={false}
                render={({ field }) => (
                  <Checkbox
                    checked={selectedSubmissionId ? true : field.value}
                    disabled={!!selectedSubmissionId}
                    onCheckedChange={({ checked }) => {
                      if (!selectedSubmissionId) {
                        field.onChange(!!checked);
                      }
                    }}
                  >
                    <VisuallyHidden>Privacy {selectedSubmissionId ? "(Required)" : "(Optional)"}: </VisuallyHidden>
                    Private
                  </Checkbox>
                )}
              />
            </Field>
          </Fieldset.Content>

          <Fieldset.Content>
            <Field
              label="Location"
              required
              errorText={errors.location_type?.message?.toString()}
              invalid={!!errors.location_type}
            >
              <Controller
                name="location_type"
                control={control}
                defaultValue="remote"
                render={({ field }) => (
                  <Select
                    isMulti={false}
                    placeholder="Select location type"
                    options={locationTypeOptions.map((location) => ({
                      label: location.charAt(0).toUpperCase() + location.slice(1).replace("_", " "),
                      value: location
                    }))}
                    value={
                      field.value
                        ? {
                            label: field.value.charAt(0).toUpperCase() + field.value.slice(1).replace("_", " "),
                            value: field.value
                          }
                        : null
                    }
                    onChange={(option: { label: string; value: string } | null) => {
                      field.onChange(option?.value || null);
                    }}
                  />
                )}
              />
            </Field>
          </Fieldset.Content>

          {userPreviousRequests.length > 0 && (
            <Fieldset.Content>
              <Field label="Follow-Up to Previous Request " optionalText="(Optional)">
                <Controller
                  name="followup_to"
                  control={control}
                  render={({ field }) => (
                    // react-select doesn't pass data attributes to its DOM, so wrap it.
                    <ReportBlock as="div">
                      <Select
                        isMulti={false}
                        isClearable={true}
                        placeholder="Reference a previous request"
                        options={userPreviousRequests.map(
                          (req) =>
                            ({
                              label: `${req.request.substring(0, 60)}${req.request.length > 60 ? "..." : ""} (${formatInTimeZone(new Date(req.resolved_at!), timeZone, "MMM d, yyyy (zzz)")})`,
                              value: req.id.toString()
                            }) as SelectOption
                        )}
                        value={
                          field.value
                            ? (() => {
                                const request = userPreviousRequests.find((r) => r.id === field.value)?.request;
                                const computedLabel =
                                  request && request.length > 60 ? request.substring(0, 60) + "..." : request || "";
                                return {
                                  label: computedLabel,
                                  value: field.value.toString()
                                } as SelectOption;
                              })()
                            : null
                        }
                        onChange={(option: SelectOption | null) => {
                          const val = option?.value ?? "";
                          field.onChange(val === "" ? undefined : Number.parseInt(val));
                        }}
                      />
                    </ReportBlock>
                  )}
                />
              </Field>
            </Fieldset.Content>
          )}
        </Fieldset.Root>
        <Button
          type="submit"
          loading={isSubmitting || isSubmittingGuard}
          // Intentionally NOT disabled-by-hasErrors. The "not currently
          // staffed" manual error in errors.help_queue is set from a
          // realtime-derived signal (queueIdsWithActiveStaff via
          // useActiveHelpQueueAssignments) and that signal flaps under
          // load — a brief realtime hiccup would disable the submit
          // button right under a click event, dropping the form submit
          // and stranding the student. The form's own onSubmit guard
          // (line ~448) still rejects submissions when the queue isn't
          // staffed and toasts an error explaining why, so we don't
          // lose the validation — we just move it from "preemptively
          // hide the button" to "submit, validate, toast on failure".
          // isReadOnly stays: a view-as-student viewer must not submit.
          disabled={isSubmitting || isSubmittingGuard || isReadOnly}
          mt={4}
        >
          {isReadOnly ? "Submit Request (read-only)" : "Submit Request"}
        </Button>
      </Stack>
    </form>
  );
}
