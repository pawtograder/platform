"use client";
import { toaster } from "@/components/ui/toaster";
import {
  useAllRubricChecks,
  useRubricCheck as useAssignmentUseRubricCheck,
  useRubricCriteria as useAssignmentUseRubricCriteria,
  useMyReviewAssignments,
  useReferencingRubricChecks,
  useRubrics
} from "@/hooks/useAssignment";
import { useCapabilityOnceLoaded, useClassProfiles, useIsReadOnly } from "@/hooks/useClassProfiles";
import { useCourseController } from "@/hooks/useCourseController";
import { ClassRealTimeController } from "@/lib/ClassRealTimeController";
import TableController, { fetchPostgrestAllPages, PossiblyTentativeResult } from "@/lib/TableController";
import { createClient } from "@/utils/supabase/client";
import {
  HydratedRubricPart,
  RegradeRequestComment,
  Rubric,
  RubricChecks,
  RubricCriteria,
  SubmissionArtifact,
  SubmissionArtifactComment,
  SubmissionComments,
  SubmissionFile,
  SubmissionFileComment,
  SubmissionReview,
  SubmissionWithGraderResultsAndFiles
} from "@/utils/supabase/DatabaseTypes";
import { Database, Enums, Tables } from "@/utils/supabase/SupabaseTypes";
import { Spinner, Text } from "@chakra-ui/react";
import { useShow } from "@refinedev/core";
import { SupabaseClient } from "@supabase/supabase-js";
import { useParams } from "next/navigation";
import { createContext, useContext, useEffect, useMemo, useRef, useState } from "react";
import {
  SubmissionReviewProvider,
  useActiveReviewAssignmentId,
  useOptionalExplicitSubmissionReviewId
} from "./useSubmissionReview";
import { getUserFacingErrorMessage } from "@/lib/studentFacingErrorMessages";
import { useViewerErrorRole } from "@/hooks/useStaffErrorRole";

class SubmissionController {
  private _submission?: SubmissionWithGraderResultsAndFiles;
  private _file?: SubmissionFile;
  private _artifact?: SubmissionArtifact;

  readonly submission_comments: TableController<"submission_comments">;
  readonly submission_file_comments: TableController<"submission_file_comments">;
  readonly submission_artifact_comments: TableController<"submission_artifact_comments">;
  readonly submission_reviews: TableController<"submission_reviews">;
  readonly submission_regrade_request_comments: TableController<"submission_regrade_request_comments">;

  readonly readyPromise: Promise<[void, void, void, void, void]>;

  constructor(
    client: SupabaseClient<Database>,
    submission_id: number,
    class_id: number,
    classRealTimeController: ClassRealTimeController
  ) {
    this.submission_comments = new TableController({
      client,
      table: "submission_comments",
      query: client.from("submission_comments").select("*").eq("submission_id", submission_id),
      classRealTimeController,
      submissionId: submission_id
    });
    this.submission_file_comments = new TableController({
      client,
      table: "submission_file_comments",
      query: client.from("submission_file_comments").select("*").eq("submission_id", submission_id),
      classRealTimeController,
      submissionId: submission_id
    });
    this.submission_artifact_comments = new TableController({
      client,
      table: "submission_artifact_comments",
      query: client.from("submission_artifact_comments").select("*").eq("submission_id", submission_id),
      classRealTimeController,
      submissionId: submission_id
    });
    this.submission_reviews = new TableController({
      client,
      table: "submission_reviews",
      query: client.from("submission_reviews").select("*").eq("submission_id", submission_id),
      classRealTimeController,
      submissionId: submission_id
    });
    this.submission_regrade_request_comments = new TableController({
      client,
      table: "submission_regrade_request_comments",
      query: client.from("submission_regrade_request_comments").select("*").eq("submission_id", submission_id),
      classRealTimeController,
      submissionId: submission_id
    });
    this.readyPromise = Promise.all([
      this.submission_comments.readyPromise,
      this.submission_file_comments.readyPromise,
      this.submission_artifact_comments.readyPromise,
      this.submission_reviews.readyPromise,
      this.submission_regrade_request_comments.readyPromise
    ]);
  }

  close() {
    this.submission_comments.close();
    this.submission_file_comments.close();
    this.submission_artifact_comments.close();
    this.submission_reviews.close();
    this.submission_regrade_request_comments.close();
  }

  get isReady() {
    return this._submission !== undefined;
  }

  set submission(submission: SubmissionWithGraderResultsAndFiles) {
    this._submission = submission;
  }

  set file(file: SubmissionFile | undefined) {
    this._file = file;
  }
  set artifact(artifact: SubmissionArtifact | undefined) {
    this._artifact = artifact;
  }
  get submission() {
    if (!this._submission) {
      throw new Error("Submission not set, must wait for isReady to be true");
    }
    return this._submission;
  }
  get file() {
    return this._file;
  }
  get artifact() {
    return this._artifact;
  }
}

type SubmissionContextType = {
  submissionController: SubmissionController;
};

const SubmissionContext = createContext<SubmissionContextType | null>(null);

export function SubmissionProvider({
  submission_id: initial_submission_id,
  children
}: {
  submission_id?: number;
  children: React.ReactNode;
}) {
  const params = useParams();
  const submission_id = initial_submission_id ?? Number(params.submissions_id);
  const class_id = Number(params.course_id);
  const controller = useRef<SubmissionController | null>(null);
  const [ready, setReady] = useState(false);
  const [newControllersReady, setNewControllersReady] = useState(false);
  const [isLoadingNewController, setIsLoadingNewController] = useState(false);
  const courseController = useCourseController();

  if (controller.current === null) {
    controller.current = new SubmissionController(
      createClient(),
      submission_id,
      class_id,
      courseController.classRealTimeController
    );
    setIsLoadingNewController(true);
    setNewControllersReady(false);
  }
  useEffect(() => {
    return () => {
      if (controller.current) {
        controller.current.close();
        controller.current = null;
      }
    };
  }, []);
  useEffect(() => {
    if (controller.current && isLoadingNewController) {
      setIsLoadingNewController(false);
      controller.current.readyPromise.then(() => {
        setNewControllersReady(true);
      });
    }
  }, [controller, isLoadingNewController]);

  if (isNaN(submission_id)) {
    toaster.error({
      title: "Invalid Submission ID",
      description: "Submission ID is not a valid number after checking params."
    });
    return <Text>Error: Invalid Submission ID.</Text>;
  }

  return (
    <SubmissionContext.Provider value={{ submissionController: controller.current }}>
      <SubmissionControllerCreator submission_id={submission_id} setReady={setReady} />
      {(!ready || !newControllersReady) && <Spinner />}
      {ready && newControllersReady && <SubmissionReviewProvider>{children}</SubmissionReviewProvider>}
    </SubmissionContext.Provider>
  );
}
export function useSubmissionFileComments({
  file_id,
  onEnter,
  onLeave
}: {
  file_id?: number;
  onEnter?: (comment: SubmissionFileComment[]) => void;
  onLeave?: (comment: SubmissionFileComment[]) => void;
}) {
  const [comments, setComments] = useState<SubmissionFileComment[]>([]);
  const ctx = useContext(SubmissionContext);
  const submissionController = ctx?.submissionController;
  const isReadOnly = useIsReadOnly();

  useEffect(() => {
    if (!submissionController) {
      setComments([]);
      return;
    }
    // View-as-student: PostgREST still returns unreleased comments because auth runs as
    // the real instructor. A real student's RLS would have hidden them, so mirror that —
    // here, not just on the return value, so onEnter/onLeave never leak unreleased rows.
    const visible = (comment: SubmissionFileComment) =>
      (comment.deleted_at === null || comment.deleted_at === undefined) &&
      (file_id === undefined || comment.submission_file_id === file_id) &&
      (!isReadOnly || comment.released);
    const { unsubscribe, data } = submissionController.submission_file_comments.list((data, { entered, left }) => {
      setComments(data.filter(visible));
      if (onEnter) {
        onEnter(entered.filter(visible));
      }
      if (onLeave) {
        onLeave(left.filter(visible));
      }
    });
    const filteredData = data.filter(visible);
    setComments(filteredData);
    if (onEnter) {
      onEnter(filteredData);
    }
    return () => unsubscribe();
  }, [submissionController, file_id, onEnter, onLeave, isReadOnly]);

  if (!submissionController) {
    return [];
  }
  return comments;
}

export function useSubmissionComments({
  onEnter,
  onLeave
}: {
  onEnter?: (comment: SubmissionComments[]) => void;
  onLeave?: (comment: SubmissionComments[]) => void;
}) {
  const [comments, setComments] = useState<SubmissionComments[]>([]);
  const ctx = useContext(SubmissionContext);
  const submissionController = ctx?.submissionController;
  const isReadOnly = useIsReadOnly();

  useEffect(() => {
    if (!submissionController) {
      setComments([]);
      return;
    }
    // View-as-student: hide unreleased submission-level comments the real student wouldn't
    // see. Filter here (not just on the return value) so onEnter/onLeave never leak them.
    const visible = (comment: SubmissionComments) =>
      (comment.deleted_at === null || comment.deleted_at === undefined) && (!isReadOnly || comment.released);
    const { unsubscribe, data } = submissionController.submission_comments.list((data, { entered, left }) => {
      setComments(data.filter(visible));
      if (onEnter) {
        onEnter(entered.filter(visible));
      }
      if (onLeave) {
        onLeave(left.filter(visible));
      }
    });
    const filteredData = data.filter(visible);
    setComments(filteredData);
    if (onEnter) {
      onEnter(filteredData);
    }
    return () => unsubscribe();
  }, [submissionController, onEnter, onLeave, isReadOnly]);

  if (!submissionController) {
    return [];
  }
  return comments;
}

/**
 * Provides a live-updating list of artifact comments for the current submission, excluding deleted comments.
 *
 * Invokes optional callbacks when comments are added or removed.
 *
 * @param onEnter - Called with newly entered artifact comments.
 * @param onLeave - Called with artifact comments that have been removed.
 * @returns An array of current, non-deleted artifact comments for the submission.
 */
export function useSubmissionArtifactComments({
  onEnter,
  onLeave
}: {
  onEnter?: (comment: SubmissionArtifactComment[]) => void;
  onLeave?: (comment: SubmissionArtifactComment[]) => void;
}) {
  const [comments, setComments] = useState<SubmissionArtifactComment[]>([]);
  const ctx = useContext(SubmissionContext);
  const submissionController = ctx?.submissionController;
  const isReadOnly = useIsReadOnly();

  useEffect(() => {
    if (!submissionController) {
      setComments([]);
      return;
    }
    // View-as-student: hide unreleased artifact comments the real student wouldn't see.
    // Filter here (not just on the return value) so onEnter/onLeave never leak them.
    const visible = (comment: SubmissionArtifactComment) =>
      comment.deleted_at === null && (!isReadOnly || comment.released);
    const { unsubscribe, data } = submissionController.submission_artifact_comments.list((data, { entered, left }) => {
      setComments(data.filter(visible));
      if (onEnter) {
        onEnter(entered.filter(visible));
      }
      if (onLeave) {
        onLeave(left.filter(visible));
      }
    });
    const filteredData = data.filter(visible);
    setComments(filteredData);
    if (onEnter) {
      onEnter(filteredData);
    }
    return () => unsubscribe();
  }, [submissionController, onEnter, onLeave, isReadOnly]);

  if (!submissionController) {
    return [];
  }
  return comments;
}
/**
 * Subscribes to and returns regrade request comments for the current submission, optionally filtered by a specific regrade request ID.
 *
 * Invokes optional callbacks when comments are added or removed from the filtered set.
 *
 * @param submission_regrade_request_id - If provided, filters comments to those matching this regrade request ID.
 * @param onEnter - Optional callback invoked with comments that have entered the filtered set.
 * @param onLeave - Optional callback invoked with comments that have left the filtered set.
 * @returns An array of regrade request comments matching the filter.
 */
export function useSubmissionRegradeRequestComments({
  submission_regrade_request_id,
  onEnter,
  onLeave
}: {
  submission_regrade_request_id?: number;
  onEnter?: (comment: RegradeRequestComment[]) => void;
  onLeave?: (comment: RegradeRequestComment[]) => void;
}) {
  const [comments, setComments] = useState<RegradeRequestComment[]>([]);
  const ctx = useContext(SubmissionContext);
  const submissionController = ctx?.submissionController;

  useEffect(() => {
    if (!submissionController) {
      setComments([]);
      return;
    }
    const { unsubscribe, data } = submissionController.submission_regrade_request_comments.list(
      (data, { entered, left }) => {
        const filteredData = data.filter(
          (comment) =>
            submission_regrade_request_id === undefined ||
            comment.submission_regrade_request_id === submission_regrade_request_id
        );
        setComments(filteredData);
        if (onEnter) {
          onEnter(
            entered.filter(
              (comment) =>
                submission_regrade_request_id === undefined ||
                comment.submission_regrade_request_id === submission_regrade_request_id
            )
          );
        }
        if (onLeave) {
          onLeave(
            left.filter(
              (comment) =>
                submission_regrade_request_id === undefined ||
                comment.submission_regrade_request_id === submission_regrade_request_id
            )
          );
        }
      }
    );
    setComments(
      data.filter(
        (comment) =>
          submission_regrade_request_id === undefined ||
          comment.submission_regrade_request_id === submission_regrade_request_id
      )
    );
    if (onEnter) {
      onEnter(
        data.filter(
          (comment) =>
            submission_regrade_request_id === undefined ||
            comment.submission_regrade_request_id === submission_regrade_request_id
        )
      );
    }
    return () => unsubscribe();
  }, [submissionController, submission_regrade_request_id, onEnter, onLeave]);

  if (!submissionController) {
    return [];
  }
  return comments;
}

/**
 * Returns a reactive submission file comment by its ID, updating as the comment changes in real time.
 *
 * @param comment_id - The ID of the submission file comment to subscribe to
 * @returns The submission file comment object, or undefined if not found
 */
export function useSubmissionFileComment(comment_id: number | undefined | null) {
  const submissionController = useSubmissionController();
  const [comment, setComment] = useState<SubmissionFileComment | undefined>(
    comment_id ? submissionController.submission_file_comments.getById(comment_id).data : undefined
  );
  useEffect(() => {
    if (comment_id === undefined || comment_id === null) {
      setComment(undefined);
      return;
    }
    const { unsubscribe, data } = submissionController.submission_file_comments.getById(comment_id, (data) => {
      setComment(data);
    });
    setComment(data);
    return () => unsubscribe();
  }, [submissionController, comment_id]);
  return comment;
}
export function useSubmissionArtifactComment(comment_id: number | undefined | null) {
  const submissionController = useSubmissionController();
  const [comment, setComment] = useState<SubmissionArtifactComment | undefined>(
    comment_id ? submissionController.submission_artifact_comments.getById(comment_id).data : undefined
  );
  useEffect(() => {
    if (comment_id === undefined || comment_id === null) {
      setComment(undefined);
      return;
    }
    const { unsubscribe, data } = submissionController.submission_artifact_comments.getById(comment_id, (data) => {
      setComment(data);
    });
    setComment(data);
    return () => unsubscribe();
  }, [submissionController, comment_id]);
  return comment;
}
export function useSubmissionComment(comment_id: number | undefined | null) {
  const submissionController = useSubmissionController();
  const [comment, setComment] = useState<SubmissionComments | undefined>(
    comment_id ? submissionController.submission_comments.getById(comment_id).data : undefined
  );
  useEffect(() => {
    if (comment_id === undefined || comment_id === null) {
      setComment(undefined);
      return;
    }
    const { unsubscribe, data } = submissionController.submission_comments.getById(comment_id, (data) => {
      setComment(data);
    });
    setComment(data);
    return () => unsubscribe();
  }, [submissionController, comment_id]);
  return comment;
}
export function useSubmissionCommentByType(comment_id: number, type: "file" | "artifact" | "submission") {
  const ctx = useContext(SubmissionContext);
  const [comment, setComment] = useState<
    PossiblyTentativeResult<SubmissionFileComment | SubmissionArtifactComment | SubmissionComments> | undefined
  >(undefined);
  if (!ctx) {
    throw new Error("SubmissionContext not found");
  }
  const submissionController = ctx.submissionController;
  useEffect(() => {
    if (type === "file") {
      const { unsubscribe, data } = submissionController.submission_file_comments.getById(comment_id, (data) => {
        setComment(data);
      });
      setComment(data);
      return () => unsubscribe();
    }
    if (type === "artifact") {
      const { unsubscribe, data } = submissionController.submission_artifact_comments.getById(comment_id, (data) => {
        setComment(data);
      });
      setComment(data);
      return () => unsubscribe();
    }
    if (type === "submission") {
      const { unsubscribe, data } = submissionController.submission_comments.getById(comment_id, (data) => {
        setComment(data);
      });
      setComment(data);
      return () => unsubscribe();
    }
  }, [submissionController, comment_id, type]);
  return comment;
}
function SubmissionControllerCreator({
  submission_id,
  setReady
}: {
  submission_id: number;
  setReady: (ready: boolean) => void;
}) {
  const ctx = useContext(SubmissionContext);
  if (!ctx) {
    throw new Error("SubmissionContext not found");
  }
  const submissionController = ctx.submissionController;

  // Submission row plus grader results and artifacts. submission_files is loaded separately below:
  // an embedded `submission_files(*)` is silently capped at PostgREST's max_rows (1000), which
  // truncated the file tree (and the PR base→head diff) for large repositories.
  const { query } = useShow<Omit<SubmissionWithGraderResultsAndFiles, "submission_files">>({
    resource: "submissions",
    id: submission_id,
    meta: {
      select: `
        *,
        grader_results!grader_results_submission_id_fkey(*, grader_result_tests(*), grader_result_output(*)),
        submission_artifacts(*)
      `.trim()
    }
  });

  const [submissionFiles, setSubmissionFiles] = useState<SubmissionWithGraderResultsAndFiles["submission_files"]>();
  // The raw error, wrapped so a rejection with a falsy value (undefined, an empty string) still
  // toasts. The message is built where it is shown, with the viewer's role.
  const [filesError, setFilesError] = useState<{ error: unknown } | null>(null);
  const errorRole = useViewerErrorRole();
  useEffect(() => {
    let cancelled = false;
    setSubmissionFiles(undefined);
    setFilesError(null);
    fetchPostgrestAllPages<SubmissionWithGraderResultsAndFiles["submission_files"][number]>(
      createClient().from("submission_files").select("*").eq("submission_id", submission_id),
      [{ column: "id" }],
      { isCancelled: () => cancelled }
    )
      .then((rows) => {
        if (!cancelled) setSubmissionFiles(rows);
      })
      .catch((e) => {
        if (cancelled) return;
        // Don't block the whole submission view on the files: surface the error and show none.
        setFilesError({ error: e });
        setSubmissionFiles([]);
      });
    return () => {
      cancelled = true;
    };
  }, [submission_id]);

  // Set up live subscriptions with proper event handling
  // We need these enabled to receive live events, but we'll ignore the initial data since we already loaded it
  const [liveSubscriptionsReady, setLiveSubscriptionsReady] = useState(false);

  // Process the main query data once it and the files are loaded
  useEffect(() => {
    if (query.data?.data && !query.isLoading && submissionFiles) {
      submissionController.submission = { ...query.data.data, submission_files: submissionFiles };
      setLiveSubscriptionsReady(true);
    }
  }, [query.data, query.isLoading, submissionFiles, submissionController]);

  // Set ready when everything is loaded
  useEffect(() => {
    if (!query.isLoading && liveSubscriptionsReady) {
      setReady(true);
    }
  }, [query.isLoading, liveSubscriptionsReady, setReady]);

  useEffect(() => {
    if (filesError) {
      toaster.error({
        title: "Error loading submission files",
        description: getUserFacingErrorMessage(filesError.error, { role: errorRole })
      });
    }
  }, [filesError, errorRole]);

  if (query.isLoading || !submissionFiles) {
    return (
      <div className="fixed inset-0 w-full h-full flex justify-center items-center bg-white/80 z-[9999]">
        <Spinner />
        <Text>Loading submission...</Text>
      </div>
    );
  }

  if (query.error) {
    toaster.error({
      title: "Error loading submission",
      description: query.error.message
    });
  }

  if (!query.data) {
    return <></>;
  }

  return <></>;
}
export function useSubmissionMaybe() {
  const ctx = useContext(SubmissionContext);
  if (!ctx) {
    return undefined;
  }
  return ctx.submissionController.submission;
}
export function useSubmission() {
  const controller = useSubmissionController();
  if (!controller) {
    throw new Error("useSubmission must be used within a SubmissionProvider");
  }
  return controller.submission;
}
export function useAllRubricCheckInstances(review_id: number | undefined) {
  const ctx = useContext(SubmissionContext);
  const fileComments = useSubmissionFileComments({});
  const submissionComments = useSubmissionComments({});

  // Use useMemo to ensure the filtered result updates when comments change
  const filteredComments = useMemo(() => {
    if (!ctx || !review_id) {
      return [];
    }
    const comments = [...fileComments, ...submissionComments];
    return comments.filter((c) => c.submission_review_id === review_id);
  }, [ctx, fileComments, submissionComments, review_id]);

  return filteredComments;
}
export function useAllCommentsForReview(review_id: number | undefined) {
  const ctx = useContext(SubmissionContext);
  const fileComments = useSubmissionFileComments({});
  const submissionComments = useSubmissionComments({});
  const artifactComments = useSubmissionArtifactComments({});

  // Use useMemo to ensure the filtered result updates when comments change
  const filteredComments = useMemo(() => {
    if (!ctx || !review_id) {
      return [];
    }
    const comments = [...fileComments, ...submissionComments, ...artifactComments];
    const filtered = comments.filter((c) => c.submission_review_id === review_id);

    return filtered;
  }, [ctx, fileComments, submissionComments, artifactComments, review_id]);
  return filteredComments;
}
export function useRubricCheckInstances(
  check: RubricChecks,
  review_id: number | undefined,
  target_student_profile_id?: string | null
) {
  const ctx = useContext(SubmissionContext);
  const fileComments = useSubmissionFileComments({});
  const submissionComments = useSubmissionComments({});
  const artifactComments = useSubmissionArtifactComments({});

  const filteredComments = useMemo(() => {
    if (!ctx || !review_id) {
      return [];
    }
    const comments = [...fileComments, ...submissionComments, ...artifactComments];
    let filtered = comments.filter((c) => check.id === c.rubric_check_id && c.submission_review_id === review_id);
    if (target_student_profile_id != null) {
      filtered = filtered.filter(
        (c) =>
          (c as { target_student_profile_id?: string | null }).target_student_profile_id === target_student_profile_id
      );
    }
    return filtered;
  }, [ctx, fileComments, submissionComments, artifactComments, check.id, review_id, target_student_profile_id]);

  return filteredComments;
}

export function useRubricCriteriaInstances({
  criteria,
  review_id,
  rubric_id,
  target_student_profile_id
}: {
  criteria?: RubricCriteria;
  review_id?: number;
  rubric_id?: number;
  target_student_profile_id?: string | null;
}) {
  const fileComments = useSubmissionFileComments({});
  const submissionComments = useSubmissionComments({});
  const artifactComments = useSubmissionArtifactComments({});
  const allChecks = useAllRubricChecks();

  const filteredComments = useMemo(() => {
    if (!review_id) {
      return [];
    }
    const comments = [...fileComments, ...submissionComments, ...artifactComments];
    let filtered: typeof comments;
    if (criteria) {
      filtered = comments.filter(
        (eachComment) =>
          eachComment.submission_review_id === review_id &&
          allChecks.find(
            (eachCheck) => eachCheck.rubric_criteria_id === criteria?.id && eachCheck.id === eachComment.rubric_check_id
          )
      );
    } else if (rubric_id) {
      filtered = comments.filter(
        (eachComment) =>
          eachComment.submission_review_id === review_id &&
          allChecks.find(
            (eachCheck) => eachCheck.id === eachComment.rubric_check_id && eachCheck.rubric_id === rubric_id
          )
      );
    } else {
      throw new Error("Either criteria or rubric_id must be provided");
    }
    if (target_student_profile_id != null) {
      filtered = filtered.filter(
        (c) =>
          (c as { target_student_profile_id?: string | null }).target_student_profile_id === target_student_profile_id
      );
    }
    return filtered;
  }, [
    fileComments,
    submissionComments,
    artifactComments,
    review_id,
    criteria,
    rubric_id,
    allChecks,
    target_student_profile_id
  ]);

  return filteredComments;
}

export function useSubmissionReview(reviewId?: number) {
  const ctx = useContext(SubmissionContext);
  const controller = useSubmissionController();
  const isReadOnly = useIsReadOnly();
  const [review, setReview] = useState<SubmissionReview | undefined>(undefined);
  useEffect(() => {
    if (!ctx || !controller || !reviewId) {
      return;
    }
    const { unsubscribe, data } = controller.submission_reviews.getById(reviewId, (data) => {
      setReview(data);
    });
    setReview(data);
    return () => unsubscribe();
  }, [ctx, controller, reviewId]);
  // View-as-student: RLS would hide an unreleased review from a real student. Mirror that
  // so the masquerader doesn't see scores the actual student hasn't gotten yet.
  if (isReadOnly && review && !review.released) {
    return undefined;
  }
  return review;
}
export function useSubmissionReviews() {
  const ctx = useContext(SubmissionContext);
  const controller = ctx?.submissionController;
  const [reviews, setReviews] = useState<SubmissionReview[] | undefined>(controller?.submission_reviews.rows);
  useEffect(() => {
    if (!ctx || !controller) {
      return;
    }
    const { unsubscribe, data } = controller.submission_reviews.list((data) => {
      setReviews(data);
    });
    setReviews(data);
    return () => unsubscribe();
  }, [ctx, controller, controller?.submission_reviews]);
  return reviews;
}

export function useSubmissionReviewOrGradingReview(reviewId: number | undefined) {
  const ctx = useContext(SubmissionContext);
  const controller = useSubmissionController();
  const isReadOnly = useIsReadOnly();
  if (!ctx || !controller) {
    throw new Error("useSubmissionReviewOrGradingReview must be used within a SubmissionContext");
  }
  const [review, setReview] = useState<SubmissionReview | undefined>(() => {
    if (!reviewId) {
      return undefined;
    }
    return controller.submission_reviews.getById(reviewId).data;
  });
  useEffect(() => {
    if (!reviewId) {
      setReview(undefined);
      return;
    }
    const { unsubscribe, data } = controller.submission_reviews.getById(reviewId, (data) => {
      setReview(data);
    });
    setReview(data);
    return () => {
      unsubscribe();
    };
  }, [ctx, controller, reviewId]);

  // View-as-student: a real student's RLS hides unreleased reviews entirely. Mirror that
  // by withholding the review row from masquerading instructors too, so the rubric sidebar
  // and grade ledger don't leak scores ahead of release.
  if (isReadOnly && review && !review.released) {
    return undefined;
  }
  return review;
}
export function useRubricCheck(rubric_check_id: number | null) {
  const check = useAssignmentUseRubricCheck(rubric_check_id);
  const criteria = useAssignmentUseRubricCriteria(check?.rubric_criteria_id);
  return {
    rubricCheck: check,
    rubricCriteria: criteria
  };
}

export function useSubmissionFile() {
  const controller = useSubmissionController();
  return controller.file;
}

export function useSubmissionController(): SubmissionController {
  const ctx = useContext(SubmissionContext);
  if (!ctx) {
    throw new Error("SubmissionContext not found");
  }
  return ctx.submissionController;
}

export function useSubmissionControllerMaybe(): SubmissionController | undefined {
  const ctx = useContext(SubmissionContext);
  return ctx?.submissionController;
}

export type ReviewAssignmentWithDetails = Database["public"]["Tables"]["review_assignments"]["Row"] & {
  rubrics?: Database["public"]["Tables"]["rubrics"]["Row"] & {
    rubric_parts?: HydratedRubricPart[];
  };
  review_assignment_rubric_parts?: (Database["public"]["Tables"]["review_assignment_rubric_parts"]["Row"] & {
    rubric_parts?: HydratedRubricPart;
  })[];
  profiles?: Database["public"]["Tables"]["profiles"]["Row"];
};

export type ReferencedRubricCheckInstance = {
  referencedRubricCheck: Tables<"rubric_checks">;
  comment: (
    | Tables<"submission_file_comments">
    | Tables<"submission_comments">
    | Tables<"submission_artifact_comments">
  ) & {
    type: "file" | "general" | "artifact";
    author_profile?: Partial<Tables<"profiles">> | null;
  };
  submissionReview?: Tables<"submission_reviews">;
  rubric?: Pick<Tables<"rubrics">, "id" | "name" | "review_round" | "assignment_id">;
  reviewRound?: Enums<"review_round"> | null;
  authorProfile?: Partial<Tables<"profiles">> | null;
};

export function useReferencedRubricCheckInstances(referencing_check_id: number | undefined | null) {
  // Get comments from submission controller instead of separate queries
  const fileComments = useSubmissionFileComments({});
  const submissionComments = useSubmissionComments({});
  const artifactComments = useSubmissionArtifactComments({});
  const submissionReviews = useSubmissionReviews();

  const referencingCheckReferences = useReferencingRubricChecks(referencing_check_id);

  const allRelevantComments = useMemo(() => {
    const referencedCheckIds = referencingCheckReferences?.map((ref) => ref.referenced_rubric_check_id);
    const ownerByReviewId = new Map<number, string | null>();
    for (const sr of submissionReviews ?? []) {
      ownerByReviewId.set(sr.id, sr.review_owner_profile_id ?? null);
    }
    const attachOwner = <T extends { submission_review_id: number | null }>(c: T) => ({
      ...c,
      reviewOwnerProfileId:
        c.submission_review_id != null ? (ownerByReviewId.get(c.submission_review_id) ?? null) : null
    });
    const relevantFileComments = fileComments
      .filter(
        (comment) =>
          comment.rubric_check_id &&
          referencedCheckIds?.includes(comment.rubric_check_id) &&
          comment.deleted_at === null
      )
      .map(attachOwner);
    const relevantSubmissionComments = submissionComments
      .filter(
        (comment) =>
          comment.rubric_check_id &&
          referencedCheckIds?.includes(comment.rubric_check_id) &&
          comment.deleted_at === null
      )
      .map(attachOwner);
    const relevantArtifactComments = artifactComments
      .filter(
        (comment) =>
          comment.rubric_check_id &&
          referencedCheckIds?.includes(comment.rubric_check_id) &&
          comment.deleted_at === null
      )
      .map(attachOwner);
    return [...relevantFileComments, ...relevantSubmissionComments, ...relevantArtifactComments];
  }, [fileComments, submissionComments, artifactComments, submissionReviews, referencingCheckReferences]);

  return allRelevantComments;
}

export function useSubmissionReviewForRubric(rubricId?: number | null): SubmissionReview | undefined {
  const ctx = useContext(SubmissionContext);
  const controller = ctx?.submissionController;
  const submission = controller?.submission;
  const reviews = useSubmissionReviews();
  const isReadOnly = useIsReadOnly();
  const { role } = useClassProfiles();
  const explicitSubmissionReviewId = useOptionalExplicitSubmissionReviewId();
  const activeReviewAssignmentId = useActiveReviewAssignmentId();
  const myAssignments = useMyReviewAssignments(submission?.id);

  const [submissionReview, setSubmissionReview] = useState<SubmissionReview | undefined>(undefined);

  useEffect(() => {
    if (!rubricId || !submission || !controller) {
      setSubmissionReview(undefined);
      return;
    }
    const matching = (reviews ?? []).filter(
      (review) => review.submission_id === submission.id && review.rubric_id === rubricId
    );
    // Prefer explicitly selected submission_review_id (URL param `selected_review_id` or `review_assignment_id`),
    // then an unambiguous active review_assignment, then current user's student-owned review, then shared review.
    // Never arbitrarily pick matching[0] when multiple distinct student-owned reviews exist (Codex H5).
    const matchingRas = myAssignments.filter((ra) => ra.rubric_id === rubricId);
    const distinctRaReviewIds = new Set(matchingRas.map((ra) => ra.submission_review_id));
    const activeRa =
      activeReviewAssignmentId && (explicitSubmissionReviewId != null || distinctRaReviewIds.size <= 1)
        ? matchingRas.find((ra) => ra.id === activeReviewAssignmentId)
        : undefined;
    const desiredReview =
      (explicitSubmissionReviewId != null ? matching.find((r) => r.id === explicitSubmissionReviewId) : undefined) ??
      (activeRa ? matching.find((r) => r.id === activeRa.submission_review_id) : undefined) ??
      matching.find((r) => r.review_owner_profile_id === role.private_profile_id) ??
      matching.find((r) => r.review_owner_profile_id == null) ??
      (matching.length === 1 ? matching[0] : undefined);
    if (desiredReview) {
      setSubmissionReview(desiredReview);
      const { unsubscribe } = controller.submission_reviews.getById(desiredReview.id, (updatedReview) => {
        setSubmissionReview(updatedReview);
      });
      return () => unsubscribe();
    } else {
      setSubmissionReview(undefined);
    }
  }, [
    rubricId,
    submission,
    controller,
    reviews,
    explicitSubmissionReviewId,
    activeReviewAssignmentId,
    myAssignments,
    role.private_profile_id
  ]);

  // Mirror the same release gate the singular review hooks already apply: a real student
  // wouldn't see an unreleased review row, so the rubric sidebar's per-rubric review (and
  // everything derived from it — criteria totals, applied checks, regrade affordances)
  // must vanish in view-as until release.
  if (isReadOnly && submissionReview && !submissionReview.released) {
    return undefined;
  }
  return submissionReview;
}
export function useWritableReferencingRubricChecks(rubric_check_id: number | null | undefined) {
  const referencingChecks = useReferencingRubricChecks(rubric_check_id);

  const writableSubmissionReviews = useWritableSubmissionReviews();
  return useMemo(() => {
    if (!referencingChecks || !writableSubmissionReviews) {
      return undefined;
    }
    return referencingChecks.filter((rc) => writableSubmissionReviews?.some((sr) => sr.rubric_id === rc.rubric_id));
  }, [referencingChecks, writableSubmissionReviews]);
}

export function useWritableSubmissionReviews(rubric_id?: number) {
  const id = useSubmissionController().submission.id;
  const submissionReviews = useSubmissionReviews();
  const rubrics = useRubrics();
  const assignments = useMyReviewAssignments(id);

  const { role } = useClassProfiles();
  // #1010: staff write reviews by capability, as the comment and review policies decide. Until the
  // capabilities load, use the old role rule (the same answer for the default roles), so a page
  // that validates its URL against these reviews doesn't drop a review the viewer can write.
  const isStaff = role.role === "instructor" || role.role === "grader";
  const loadedCanRelease = useCapabilityOnceLoaded("release_grades");
  const loadedCanGrade = useCapabilityOnceLoaded("grade_submissions");
  const canReleaseGrades = loadedCanRelease ?? role.role === "instructor";
  const canGradeSubmissions = loadedCanGrade ?? isStaff;
  const memoizedReviews = useMemo(() => {
    const writableRubrics: Rubric[] = [];
    if (isStaff) {
      if (canReleaseGrades) {
        // release_grades: any review in the class.
        writableRubrics.push(...rubrics);
      } else {
        // grade_submissions: the grading and code-walk reviews. Anyone on staff: reviews they are
        // assigned to (the assignee policies don't need a capability).
        writableRubrics.push(
          ...rubrics.filter(
            (r) =>
              (canGradeSubmissions && (r.review_round === "grading-review" || r.review_round === "code-walk")) ||
              assignments.some((a) => a.rubric_id === r.id)
          )
        );
      }
    }
    if (role.role === "student") {
      writableRubrics.push(
        ...rubrics.filter((r) => r.review_round === "self-review" || assignments.some((a) => a.rubric_id === r.id))
      );
    }
    const ret = submissionReviews?.filter(
      (sr) =>
        writableRubrics.some((r) => r.id === sr.rubric_id) &&
        (rubric_id === undefined || sr.rubric_id === rubric_id) &&
        (isStaff ||
          (!sr.completed_at &&
            (sr.review_owner_profile_id == null || sr.review_owner_profile_id === role.private_profile_id)))
    );
    //Make sure no duplicates by review id
    const uniqueReviews = ret?.filter((sr, index, self) => index === self.findIndex((t) => t.id === sr.id));
    // Sort by name
    uniqueReviews?.sort((a, b) => a.name.localeCompare(b.name));
    return uniqueReviews;
  }, [role, isStaff, canReleaseGrades, canGradeSubmissions, rubrics, submissionReviews, assignments, rubric_id]);
  return memoizedReviews;
}
