"use client";
import { LoadingRegion } from "@/components/ui/loading-region";
import {
  AssignmentWithRubricsAndReferences,
  RegradeRequest,
  RegradeStatus,
  ReviewAssignmentParts,
  ReviewAssignments,
  RubricCheck,
  RubricCheckReference,
  RubricCriteria,
  RubricPart,
  RubricReviewRound,
  Submission
} from "@/utils/supabase/DatabaseTypes";

import { ClassRealTimeController } from "@/lib/ClassRealTimeController";
import type { AssignmentControllerInitialData } from "@/lib/ssrUtils";
import TableController, {
  fetchPostgrestAllPages,
  type BroadcastMessage,
  useIsTableControllerReady,
  useListTableControllerValues,
  useTableControllerTableValues,
  useTableControllerValueById
} from "@/lib/TableController";
import { pickPreferredRubricForRound } from "@/lib/rubric/preferredRubric";
import { createClient } from "@/utils/supabase/client";
import { Database } from "@/utils/supabase/SupabaseTypes";
import { Text } from "@chakra-ui/react";
import { useShow } from "@refinedev/core";
import { SupabaseClient } from "@supabase/supabase-js";
import { useParams } from "next/navigation";
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from "react";
import { useClassProfiles, useIsReadOnly } from "@/hooks/useClassProfiles";
import { useCourseController } from "./useCourseController";

export function useSubmission(submission_id: number | null | undefined) {
  const controller = useAssignmentController();
  const [submission, setSubmission] = useState<Submission | undefined>(undefined);
  useEffect(() => {
    if (!submission_id) {
      setSubmission(undefined);
      return;
    }
    const { data, unsubscribe } = controller.submissions.getById(submission_id, (data) => {
      setSubmission(data);
    });
    setSubmission(data);
    return () => unsubscribe();
  }, [controller, submission_id]);
  return submission;
}

export function useAssignmentGroups() {
  const controller = useAssignmentController();
  return useTableControllerTableValues(controller.assignmentGroups);
}

export function useAssignmentGroup(assignment_group_id: number | null | undefined) {
  const controller = useAssignmentController();
  return useTableControllerValueById(controller.assignmentGroups, assignment_group_id);
}

export function useSelfReviewSettings() {
  const controller = useAssignmentController();
  return controller.assignment.assignment_self_review_settings;
}

/**
 * Returns whether grader pseudonymous mode is enabled for this assignment.
 * When enabled, graders' comments should use their public profile (pseudonym)
 * instead of their private profile (real name).
 */
export function useGraderPseudonymousMode() {
  const controller = useAssignmentController();
  return controller.assignment.grader_pseudonymous_mode || false;
}

export function useRubricCheck(rubric_check_id: number | null | undefined) {
  const controller = useAssignmentController();
  return useTableControllerValueById(controller.rubricChecksController, rubric_check_id);
}

export function useRubricCriteria(rubric_criteria_id: number | null | undefined) {
  const controller = useAssignmentController();
  return useTableControllerValueById(controller.rubricCriteriaController, rubric_criteria_id);
}
export function useRubricById(rubric_id: number | undefined | null) {
  const controller = useAssignmentController();
  return useTableControllerValueById(controller.rubricsController, rubric_id);
}

/**
 * Returns a rubric with its parts populated (no deeper nesting)
 */
export function useRubricWithParts(rubric_id: number | null | undefined) {
  const rubric = useTableControllerValueById(useAssignmentController().rubricsController, rubric_id);
  const parts = useRubricParts(rubric_id);

  return useMemo(() => {
    if (!rubric) return undefined;
    return {
      ...rubric,
      rubric_parts: parts
    };
  }, [rubric, parts]);
}

export function useRubric(review_round: RubricReviewRound) {
  const controller = useAssignmentController();
  const rubrics = useTableControllerTableValues(controller.rubricsController);
  const assignment = controller.assignment;
  return useMemo(
    () => pickPreferredRubricForRound(rubrics, assignment, review_round),
    [rubrics, assignment, review_round]
  );
}

/**
 * Returns a rubric by review_round with its parts populated
 */
export function useRubricWithPartsByReviewRound(review_round: RubricReviewRound) {
  const rubric = useRubric(review_round);
  const parts = useRubricParts(rubric?.id);

  return useMemo(() => {
    if (!rubric) return undefined;
    return {
      ...rubric,
      rubric_parts: parts
    };
  }, [rubric, parts]);
}

export function useRubrics() {
  const controller = useAssignmentController();
  return useTableControllerTableValues(controller.rubricsController);
}

/**
 * Returns all rubric parts for a specific rubric
 */
export function useRubricParts(rubric_id: number | null | undefined) {
  const controller = useAssignmentController();
  const findRubricPartsPredicate = useCallback(
    (rubric_part: RubricPart) => rubric_part.rubric_id === rubric_id,
    [rubric_id]
  );
  return useListTableControllerValues(controller.rubricPartsController, findRubricPartsPredicate);
}

/**
 * Returns all rubric criteria for a specific rubric
 */
export function useRubricCriteriaByRubric(rubric_id: number | null | undefined) {
  const controller = useAssignmentController();
  const findRubricCriteriaPredicate = useCallback(
    (rubric_criteria: RubricCriteria) => rubric_criteria.rubric_id === rubric_id,
    [rubric_id]
  );
  return useListTableControllerValues(controller.rubricCriteriaController, findRubricCriteriaPredicate);
}

/**
 * Returns all rubric checks for a specific rubric
 */
export function useRubricChecksByRubric(rubric_id: number | null | undefined) {
  const controller = useAssignmentController();
  const findRubricChecksPredicate = useCallback(
    (rubric_check: RubricCheck) => rubric_check.rubric_id === rubric_id,
    [rubric_id]
  );
  return useListTableControllerValues(controller.rubricChecksController, findRubricChecksPredicate);
}

/**
 * Returns all rubric criteria for a specific rubric part
 */
export function useRubricCriteriaByPart(rubric_part_id: number | null | undefined) {
  const controller = useAssignmentController();
  const findRubricCriteriaPredicate = useCallback(
    (rubric_criteria: RubricCriteria) => rubric_criteria.rubric_part_id === rubric_part_id,
    [rubric_part_id]
  );
  return useListTableControllerValues(controller.rubricCriteriaController, findRubricCriteriaPredicate);
}

/**
 * Returns all rubric checks for a specific rubric criteria
 */
export function useRubricChecksByCriteria(rubric_criteria_id: number | null | undefined) {
  const controller = useAssignmentController();
  const findRubricChecksPredicate = useCallback(
    (rubric_check: RubricCheck) => rubric_check.rubric_criteria_id === rubric_criteria_id,
    [rubric_criteria_id]
  );
  return useListTableControllerValues(controller.rubricChecksController, findRubricChecksPredicate);
}

/**
 * Returns all rubric checks for the assignment (not filtered by criteria)
 */
export function useAllRubricChecks() {
  const controller = useAssignmentController();
  return useTableControllerTableValues(controller.rubricChecksController);
}

export function useReviewAssignmentRubricParts(review_assignment_id: number | null | undefined) {
  const controller = useAssignmentController();
  const [parts, setParts] = useState<ReviewAssignmentParts[]>([]);

  const partsController = useMemo(() => {
    if (!review_assignment_id) return null;
    return controller.getReviewAssignmentRubricPartsController(review_assignment_id);
  }, [controller, review_assignment_id]);

  useEffect(() => {
    if (!partsController) {
      setParts([]);
      return;
    }
    const { unsubscribe, data } = partsController.list((data) => {
      setParts(data as unknown as ReviewAssignmentParts[]);
    });
    setParts(data as unknown as ReviewAssignmentParts[]);
    return () => {
      unsubscribe();
      if (review_assignment_id) {
        controller.releaseReviewAssignmentRubricPartsController(review_assignment_id);
      }
    };
  }, [partsController, controller, review_assignment_id]);

  return parts;
}
/** IDs of this assignment's archived groups (#1278). */
function useArchivedAssignmentGroupIds(): ReadonlySet<number> {
  const groups = useAssignmentGroups();
  return useMemo(() => new Set(groups.filter((g) => g.archived_at != null).map((g) => g.id)), [groups]);
}

/**
 * Whether the assignment's groups are loaded. Until then (and if loading fails) an archived group can't be told from
 * an active one.
 */
export function useAssignmentGroupsReady(): boolean {
  const { assignmentGroups } = useAssignmentController();
  return useIsTableControllerReady(assignmentGroups);
}

function useActiveSubmissionRows() {
  const controller = useAssignmentController();
  const [submissions, setSubmissions] = useState<Submission[]>(controller.submissions.rows);
  useEffect(() => {
    const { data, unsubscribe } = controller.submissions.list(setSubmissions);
    setSubmissions(data);
    return () => unsubscribe();
  }, [controller]);
  return submissions;
}

/**
 * The submissions to grade and assign. An archived group's submission keeps is_active, but its
 * reviews can't change, so it is left out. Look one up by ID with useSubmission to show it.
 * Until the groups are loaded, every group's submission is left out.
 */
export function useActiveSubmissions() {
  const submissions = useActiveSubmissionRows();
  const archivedGroupIds = useArchivedAssignmentGroupIds();
  const groupsReady = useAssignmentGroupsReady();
  return useMemo(
    () =>
      groupsReady && archivedGroupIds.size === 0
        ? submissions
        : submissions.filter(
            (s) => s.assignment_group_id == null || (groupsReady && !archivedGroupIds.has(s.assignment_group_id))
          ),
    [submissions, archivedGroupIds, groupsReady]
  );
}

/**
 * Every submission of an archived group. The controller holds only active submissions, but a review can be assigned
 * on one that is no longer active, so the rest are read here. `ready` is false until the assignment's groups and those
 * inactive submissions are loaded. It stays false if loading fails, so callers fail closed instead of surfacing
 * unverified reviews.
 */
export function useArchivedGroupSubmissionIds(): { ids: ReadonlySet<number>; ready: boolean } {
  const { assignment } = useAssignmentController();
  const groupsReady = useAssignmentGroupsReady();
  const assignmentId = assignment?.id;
  const submissions = useActiveSubmissionRows();
  const archivedGroupIds = useArchivedAssignmentGroupIds();
  const archivedKey = useMemo(() => [...archivedGroupIds].sort((a, b) => a - b).join(","), [archivedGroupIds]);
  const [loaded, setLoaded] = useState<{ key: string; ids: number[] }>({ key: "", ids: [] });
  useEffect(() => {
    if (!archivedKey) return;
    let cancelled = false;
    const load = async () => {
      const rows = await fetchPostgrestAllPages<{ id: number }>(
        createClient()
          .from("submissions")
          .select("id, assignment_groups!inner(archived_at)")
          .eq("assignment_id", assignmentId)
          .not("assignment_groups.archived_at", "is", null),
        [{ column: "id" }]
      );
      if (!cancelled) setLoaded({ key: archivedKey, ids: rows.map((row) => row.id) });
    };
    load().catch((error) => {
      // eslint-disable-next-line no-console
      console.error("Could not load the submissions of archived groups:", error);
    });
    return () => {
      cancelled = true;
    };
  }, [assignmentId, archivedKey]);
  return useMemo(() => {
    const active = submissions
      .filter((s) => s.assignment_group_id != null && archivedGroupIds.has(s.assignment_group_id))
      .map((s) => s.id);
    const ready = groupsReady && (archivedKey === "" || loaded.key === archivedKey);
    return {
      ids: new Set(loaded.key === archivedKey ? [...active, ...loaded.ids] : active),
      ready
    };
  }, [submissions, archivedGroupIds, archivedKey, loaded, groupsReady]);
}
// A row is hidden from a real student until its release_date has passed (or is null).
// RLS enforces this server-side for students, but in view-as the instructor's auth
// returns the full row set — apply the same gate client-side here so peer-review tasks
// don't preview before release.
function isReviewAssignmentReleasedForStudent(row: { release_date: string | null }): boolean {
  if (!row.release_date) return true;
  return new Date(row.release_date).getTime() <= Date.now();
}

export function useReviewAssignment(review_assignment_id: number | null | undefined) {
  const controller = useAssignmentController();
  const isReadOnly = useIsReadOnly();

  const [reviewAssignment, setReviewAssignment] = useState<ReviewAssignments | undefined>(undefined);
  useEffect(() => {
    if (!review_assignment_id) {
      setReviewAssignment(undefined);
      return;
    }
    const { data, unsubscribe } = controller.reviewAssignments.getById(review_assignment_id, (data) => {
      setReviewAssignment(data);
    });
    setReviewAssignment(data);
    return () => unsubscribe();
  }, [controller, review_assignment_id]);
  if (isReadOnly && reviewAssignment && !isReviewAssignmentReleasedForStudent(reviewAssignment)) {
    return undefined;
  }
  return reviewAssignment;
}

export function useMyReviewAssignments(submission_id?: number) {
  const controller = useAssignmentController();
  const { private_profile_id } = useClassProfiles();
  const isReadOnly = useIsReadOnly();
  const filter = useCallback(
    (reviewAssignment: ReviewAssignments) => {
      if (reviewAssignment.assignee_profile_id !== private_profile_id) return false;
      if (submission_id && reviewAssignment.submission_id !== submission_id) return false;
      if (isReadOnly && !isReviewAssignmentReleasedForStudent(reviewAssignment)) return false;
      return true;
    },
    [private_profile_id, submission_id, isReadOnly]
  );
  return useListTableControllerValues(controller.reviewAssignments, filter);
}

/**
 * Returns all rubric checks that reference the specified rubric check ID.
 *
 * @param rubric_check_id - The ID of the rubric check being referenced
 * @returns An array of referencing rubric checks, or undefined if no ID is provided
 */
export function useReferencingRubricChecks(rubric_check_id: number | null | undefined) {
  const controller = useAssignmentController();
  const findReferencingRubricChecksPredicate = useCallback(
    (rubric_check_reference: RubricCheckReference) =>
      rubric_check_reference.referencing_rubric_check_id === rubric_check_id,
    [rubric_check_id]
  );
  const referencingCheckVals = useListTableControllerValues(
    controller.rubricCheckReferencesController,
    findReferencingRubricChecksPredicate
  );
  return referencingCheckVals;
}

export function useReferenceCheckRecordsFromCheck(rubric_check_id: number | null | undefined) {
  const controller = useAssignmentController();
  const findReferencingRubricChecksPredicate = useCallback(
    (rubric_check_reference: RubricCheckReference) =>
      rubric_check_reference.referencing_rubric_check_id === rubric_check_id,
    [rubric_check_id]
  );
  return useListTableControllerValues(controller.rubricCheckReferencesController, findReferencingRubricChecksPredicate);
}

export function useReferencedRubricChecks(rubric_check_id: number | null | undefined) {
  const controller = useAssignmentController();
  const findReferencedRubricChecksPredicate = useCallback(
    (rubric_check_reference: RubricCheckReference) =>
      rubric_check_reference.referencing_rubric_check_id === rubric_check_id,
    [rubric_check_id]
  );
  const referencedCheckVals = useListTableControllerValues(
    controller.rubricCheckReferencesController,
    findReferencedRubricChecksPredicate
  );
  const findChecksPredicate = useCallback(
    (rubric_check: RubricCheck) =>
      referencedCheckVals?.find((ref) => ref.referenced_rubric_check_id === rubric_check.id) !== undefined,
    [referencedCheckVals]
  );
  return useListTableControllerValues(controller.rubricChecksController, findChecksPredicate);
}
/**
 * Subscribes to and returns all regrade requests for the current assignment.
 *
 * The returned array updates in real time as regrade requests are added, modified, or removed.
 *
 * @returns An array of regrade requests associated with the current assignment.
 */
export function useRegradeRequests() {
  const controller = useAssignmentController();
  return useTableControllerTableValues(controller.regradeRequests);
}

/**
 * Subscribes to and returns a single regrade request by its ID, updating the value in real time as the data changes.
 *
 * @param regrade_request_id - The ID of the regrade request to retrieve, or `null`/`undefined` to disable the subscription.
 * @returns The regrade request with the specified ID, or `undefined` if not found or if the ID is not provided.
 */
export function useRegradeRequest(regrade_request_id: number | null | undefined) {
  const controller = useAssignmentController();
  return useTableControllerValueById(controller.regradeRequests, regrade_request_id);
}

/**
 * Returns all regrade requests associated with a specific submission.
 *
 * @param submission_id - The ID of the submission to filter regrade requests by
 * @returns An array of regrade requests for the given submission ID
 */
export function useRegradeRequestsBySubmission(submission_id: number | null | undefined) {
  const controller = useAssignmentController();
  const findRegradeRequestsPredicate = useCallback(
    (regrade_request: RegradeRequest) => regrade_request.submission_id === submission_id,
    [submission_id]
  );
  return useListTableControllerValues(controller.regradeRequests, findRegradeRequestsPredicate);
}

/**
 * Returns the active regrade request for a rubric check that was never applied
 * (no backing submission/file/artifact comment yet).
 */
export function useBareCheckRegradeRequest(
  submission_review_id: number | null | undefined,
  rubric_check_id: number | null | undefined
) {
  const controller = useAssignmentController();
  const findPredicate = useCallback(
    (regrade_request: RegradeRequest) =>
      regrade_request.submission_review_id === submission_review_id &&
      regrade_request.rubric_check_id === rubric_check_id &&
      regrade_request.submission_comment_id == null &&
      regrade_request.submission_file_comment_id == null &&
      regrade_request.submission_artifact_comment_id == null,
    [submission_review_id, rubric_check_id]
  );
  const matches = useListTableControllerValues(controller.regradeRequests, findPredicate);
  // Only surface an ACTIVE bare-check request, and pick deterministically (most recently updated)
  // so the UI never latches onto a stale/non-actionable row when several exist.
  return useMemo(() => {
    const ACTIVE_STATUSES: RegradeStatus[] = ["draft", "opened", "escalated"];
    const active = matches.filter((r) => ACTIVE_STATUSES.includes(r.status as RegradeStatus));
    if (active.length === 0) {
      return undefined;
    }
    return [...active].sort((a, b) => new Date(b.last_updated_at).getTime() - new Date(a.last_updated_at).getTime())[0];
  }, [matches]);
}

/**
 * Returns all leaderboard entries for the current assignment, sorted by autograder score descending.
 * Uses the TableController for real-time updates.
 */
export function useLeaderboard() {
  const controller = useAssignmentController();
  return useTableControllerTableValues(controller.leaderboard);
}

/**
 * Returns a single leaderboard entry by its ID.
 */
export function useLeaderboardEntry(id: number | null | undefined) {
  const controller = useAssignmentController();
  return useTableControllerValueById(controller.leaderboard, id);
}

export class AssignmentController {
  private _assignment?: AssignmentWithRubricsAndReferences;
  private _client: SupabaseClient<Database>;
  private _classRealTimeController: ClassRealTimeController;

  readonly reviewAssignments: TableController<"review_assignments">;
  private _allReviewAssignments: TableController<"review_assignments"> | null = null;
  readonly regradeRequests: TableController<"submission_regrade_requests">;
  readonly submissions: TableController<"submissions">;
  readonly assignmentGroups: TableController<"assignment_groups">;
  readonly leaderboard: TableController<"assignment_leaderboard">;

  // Rubric table controllers
  readonly rubricsController: TableController<"rubrics">;
  readonly rubricPartsController: TableController<"rubric_parts">;
  readonly rubricCriteriaController: TableController<"rubric_criteria">;
  readonly rubricChecksController: TableController<"rubric_checks">;
  readonly rubricCheckReferencesController: TableController<"rubric_check_references">;

  // Error pin table controllers
  readonly errorPins: TableController<"error_pins">;
  readonly errorPinRules: TableController<"error_pin_rules">;

  private _reviewAssignmentRubricPartsByReviewAssignmentId: Map<
    number,
    TableController<"review_assignment_rubric_parts">
  > = new Map();
  private _reviewAssignmentRubricPartsRefCount: Map<number, number> = new Map();
  private _reviewAssignmentRubricHydrationUnsubscribe: (() => void) | null = null;

  constructor({
    client,
    assignment_id,
    classRealTimeController,
    initialData
  }: {
    client: SupabaseClient<Database>;
    assignment_id: number;
    classRealTimeController: ClassRealTimeController;
    initialData?: AssignmentControllerInitialData;
  }) {
    this._client = client;
    this._classRealTimeController = classRealTimeController;
    this.submissions = new TableController({
      query: client.from("submissions").select("*").eq("assignment_id", assignment_id).eq("is_active", true),
      client: client,
      table: "submissions",
      classRealTimeController,
      initialData: initialData?.submissions
    });
    this.assignmentGroups = new TableController({
      // Archived groups included: their submissions still need a name.
      query: client.from("assignment_groups").select("*").eq("assignment_id", assignment_id),
      client: client,
      table: "assignment_groups",
      classRealTimeController,
      initialData: initialData?.assignmentGroups,
      // Staff receive broadcasts for every group in the class; keep this assignment's only.
      realtimeFilter: { assignment_id },
      // Catch up after a staff channel reconnect, as the course groups controller does: a full
      // reload of this assignment's groups (assignment_groups has no updated_at), on every
      // reconnect and once after an SSR-hydrated load. Students get no assignment_groups
      // broadcasts, so they have no reconnect to catch up after.
      enableAutoRefetch: classRealTimeController.isStaff
    });
    this.reviewAssignments = new TableController({
      query: client
        .from("review_assignments")
        .select("*")
        .eq("assignment_id", assignment_id)
        .eq("assignee_profile_id", classRealTimeController.profileId),
      client: client,
      table: "review_assignments",
      classRealTimeController,
      realtimeFilter: {
        assignment_id,
        assignee_profile_id: classRealTimeController.profileId
      }
    });
    this.regradeRequests = new TableController({
      query: client.from("submission_regrade_requests").select("*").eq("assignment_id", assignment_id),
      client: client,
      table: "submission_regrade_requests",
      classRealTimeController,
      initialData: initialData?.regradeRequests,
      realtimeFilter: { assignment_id }
    });

    // Initialize leaderboard controller - filtered by assignment_id, sorted by score descending
    this.leaderboard = new TableController({
      query: client
        .from("assignment_leaderboard")
        .select("*")
        .eq("assignment_id", assignment_id)
        .order("autograder_score", { ascending: false }),
      client: client,
      table: "assignment_leaderboard",
      classRealTimeController,
      realtimeFilter: { assignment_id }
    });

    // Initialize rubric table controllers - each filtered by assignment_id
    this.rubricsController = new TableController({
      query: client.from("rubrics").select("*").eq("assignment_id", assignment_id),
      client: client,
      table: "rubrics",
      classRealTimeController,
      realtimeFilter: { assignment_id },
      initialData: initialData?.rubrics
    });

    this.rubricPartsController = new TableController({
      query: client.from("rubric_parts").select("*").eq("assignment_id", assignment_id),
      client: client,
      table: "rubric_parts",
      classRealTimeController,
      realtimeFilter: { assignment_id },
      initialData: initialData?.rubricParts
    });

    this.rubricCriteriaController = new TableController({
      query: client.from("rubric_criteria").select("*").eq("assignment_id", assignment_id),
      client: client,
      table: "rubric_criteria",
      classRealTimeController,
      realtimeFilter: { assignment_id },
      initialData: initialData?.rubricCriteria
    });

    this.rubricChecksController = new TableController({
      query: client.from("rubric_checks").select("*").eq("assignment_id", assignment_id),
      client: client,
      table: "rubric_checks",
      classRealTimeController,
      realtimeFilter: { assignment_id },
      initialData: initialData?.rubricChecks
    });

    this.rubricCheckReferencesController = new TableController({
      query: client.from("rubric_check_references").select("*").eq("assignment_id", assignment_id),
      client: client,
      table: "rubric_check_references",
      classRealTimeController,
      realtimeFilter: { assignment_id },
      initialData: initialData?.rubricCheckReferences
    });

    // Initialize error pin table controllers
    this.errorPins = new TableController({
      query: client.from("error_pins").select("*").eq("assignment_id", assignment_id),
      client: client,
      table: "error_pins",
      classRealTimeController,
      realtimeFilter: { assignment_id }
    });

    // Filter error_pin_rules to only include rules for pins belonging to this assignment
    // Use inner join on error_pins to filter by assignment_id
    // The join acts as a filter - PostgREST requires the joined table in select when using !inner
    // @ts-expect-error - The join changes the return type to include error_pins data, but the functionality works correctly
    this.errorPinRules = new TableController({
      query: client
        .from("error_pin_rules")
        .select("*,error_pins!inner(assignment_id)")
        .eq("error_pins.assignment_id", assignment_id),
      client: client,
      table: "error_pin_rules",
      classRealTimeController
    });

    // Self-review rubrics with hide_unless_assigned are invisible until a
    // review_assignments row exists. Refetch rubric controllers when one
    // arrives so useRubric("self-review") hydrates after RLS opens up.
    this._reviewAssignmentRubricHydrationUnsubscribe = classRealTimeController.subscribeToTable(
      "review_assignments",
      (message: BroadcastMessage) => {
        if (message.operation !== "INSERT" && message.operation !== "UPDATE") return;
        const data = message.data as
          | {
              assignment_id?: number;
              assignee_profile_id?: string;
              rubric_id?: number | null;
            }
          | undefined;
        if (!data || data.assignment_id !== assignment_id) return;
        if (data.assignee_profile_id !== classRealTimeController.profileId) return;
        if (!this._shouldRefetchRubricsForReviewAssignment(data)) return;
        void this.refetchAllRubricData();
      }
    );
  }

  /**
   * Refetch all rubric table controllers for this assignment. Needed when RLS
   * starts allowing rubric reads after a review_assignment is created/released.
   */
  async refetchAllRubricData(): Promise<void> {
    await Promise.all([
      this.rubricsController.refetchAll(),
      this.rubricPartsController.refetchAll(),
      this.rubricCriteriaController.refetchAll(),
      this.rubricChecksController.refetchAll(),
      this.rubricCheckReferencesController.refetchAll()
    ]);
  }

  private _shouldRefetchRubricsForReviewAssignment(data: { rubric_id?: number | null }): boolean {
    if (!this._assignment) return true;
    const selfReviewRubricId = this._assignment.self_review_rubric_id;
    if (!selfReviewRubricId) return true;
    return data.rubric_id === selfReviewRubricId;
  }
  close() {
    if (this._reviewAssignmentRubricHydrationUnsubscribe) {
      this._reviewAssignmentRubricHydrationUnsubscribe();
      this._reviewAssignmentRubricHydrationUnsubscribe = null;
    }
    this.reviewAssignments.close();
    this.regradeRequests.close();
    this.submissions.close();
    this.assignmentGroups.close();
    this.leaderboard.close();

    if (this._allReviewAssignments) {
      this._allReviewAssignments.close();
      this._allReviewAssignments = null;
    }
    // Close rubric table controllers
    this.rubricsController.close();
    this.rubricPartsController.close();
    this.rubricCriteriaController.close();
    this.rubricChecksController.close();
    this.rubricCheckReferencesController.close();

    // Close error pin table controllers
    this.errorPins.close();
    this.errorPinRules.close();

    for (const controller of this._reviewAssignmentRubricPartsByReviewAssignmentId.values()) {
      controller.close();
    }
    this._reviewAssignmentRubricPartsByReviewAssignmentId.clear();
  }
  // Assignment
  set assignment(assignment: AssignmentWithRubricsAndReferences) {
    if (this._assignment) {
      return;
    }
    this._assignment = assignment;
  }
  get assignment() {
    if (!this._assignment) throw new Error("Assignment not set");
    return this._assignment;
  }

  get isReady() {
    return !!this._assignment;
  }

  get allReviewAssignments() {
    if (!this._allReviewAssignments) {
      this._allReviewAssignments = new TableController({
        query: this._client.from("review_assignments").select("*").eq("assignment_id", this.assignment.id),
        client: this._client,
        table: "review_assignments",
        classRealTimeController: this._classRealTimeController,
        realtimeFilter: { assignment_id: this.assignment.id }
      });
    }
    return this._allReviewAssignments;
  }

  getReviewAssignmentRubricPartsController(
    review_assignment_id: number
  ): TableController<"review_assignment_rubric_parts"> {
    let controller = this._reviewAssignmentRubricPartsByReviewAssignmentId.get(review_assignment_id);
    if (!controller) {
      controller = new TableController({
        query: this._client
          .from("review_assignment_rubric_parts")
          .select("*")
          .eq("review_assignment_id", review_assignment_id),
        client: this._client,
        table: "review_assignment_rubric_parts",
        classRealTimeController: this._classRealTimeController,
        realtimeFilter: { review_assignment_id }
      });
      this._reviewAssignmentRubricPartsByReviewAssignmentId.set(review_assignment_id, controller);
    }
    const current = this._reviewAssignmentRubricPartsRefCount.get(review_assignment_id) ?? 0;
    this._reviewAssignmentRubricPartsRefCount.set(review_assignment_id, current + 1);
    return controller;
  }

  releaseReviewAssignmentRubricPartsController(review_assignment_id: number) {
    const current = this._reviewAssignmentRubricPartsRefCount.get(review_assignment_id) ?? 0;
    if (current <= 1) {
      const controller = this._reviewAssignmentRubricPartsByReviewAssignmentId.get(review_assignment_id);
      if (controller) {
        controller.close();
      }
      this._reviewAssignmentRubricPartsByReviewAssignmentId.delete(review_assignment_id);
      this._reviewAssignmentRubricPartsRefCount.delete(review_assignment_id);
    } else {
      this._reviewAssignmentRubricPartsRefCount.set(review_assignment_id, current - 1);
    }
  }
}

// --- Context ---

type AssignmentContextType = {
  assignmentController: AssignmentController;
};
export const AssignmentContext = createContext<AssignmentContextType | null>(null);
export function useAssignmentController() {
  const ctx = useContext(AssignmentContext);
  if (!ctx) throw new Error("useAssignmentController must be used within AssignmentProvider");
  return ctx.assignmentController;
}

/**
 * Returns the current assignment data from the AssignmentController.
 * This hook provides access to assignment properties like release_date, regrade_deadlin, etc.
 */
export function useAssignmentData() {
  const controller = useAssignmentController();
  return controller.assignment;
}

// --- Provider ---

export function AssignmentProvider({
  assignment_id: initial_assignment_id,
  children,
  initialData
}: {
  assignment_id?: number;
  children: React.ReactNode;
  initialData?: AssignmentControllerInitialData;
}) {
  const params = useParams();
  const courseController = useCourseController();
  const [controller, setController] = useState<AssignmentController | null>(null);
  const [assignmentLoaded, setAssignmentLoaded] = useState(false);
  const assignment_id = initial_assignment_id ?? Number(params.assignment_id);

  // Use ref for initialData so it doesn't trigger effect re-runs
  // (it's SSR-provided data that should only be used on first creation)
  const initialDataRef = useRef(initialData);
  initialDataRef.current = initialData;

  // Clear stale controller synchronously during render when assignment_id changes,
  // so AssignmentControllerCreator never sees a controller built for a different assignment.
  // React will re-render immediately with null before committing the stale pair.
  const [prevAssignmentId, setPrevAssignmentId] = useState(assignment_id);
  if (assignment_id !== prevAssignmentId) {
    setPrevAssignmentId(assignment_id);
    setController(null);
    setAssignmentLoaded(false);
  }

  useEffect(() => {
    if (!assignment_id || isNaN(assignment_id)) return;

    const ctrl = new AssignmentController({
      client: createClient(),
      assignment_id,
      classRealTimeController: courseController.classRealTimeController,
      initialData: initialDataRef.current
    });
    setController(ctrl);
    setAssignmentLoaded(false);

    return () => {
      ctrl.close(); // Closure captures exact instance — no ref ambiguity
    };
  }, [assignment_id, courseController.classRealTimeController]);

  if (!assignment_id || isNaN(assignment_id)) {
    return <Text>Error: Invalid Assignment ID.</Text>;
  }

  if (!controller) {
    return <LoadingRegion label="Loading assignment…" />;
  }

  return (
    <AssignmentContext.Provider value={{ assignmentController: controller }}>
      <AssignmentControllerCreator
        assignment_id={assignment_id}
        setAssignmentLoaded={setAssignmentLoaded}
        controller={controller}
      />
      {assignmentLoaded ? children : <LoadingRegion label="Loading assignment…" />}
    </AssignmentContext.Provider>
  );
}

/**
 * Loads assignment data into the provided AssignmentController and manages readiness state.
 *
 * Does not render any UI.
 *
 * @param assignment_id - The ID of the assignment to load
 * @param controller - The AssignmentController instance to populate with loaded data
 */
function AssignmentControllerCreator({
  assignment_id,
  setAssignmentLoaded,
  controller
}: {
  assignment_id: number;
  setAssignmentLoaded: (ready: boolean) => void;
  controller: AssignmentController;
}) {
  // Assignment base data (no nested rubrics)
  const { query: assignmentQuery } = useShow<AssignmentWithRubricsAndReferences>({
    resource: "assignments",
    id: assignment_id,
    queryOptions: { enabled: !!assignment_id },
    meta: {
      select: "*, assignment_self_review_settings(*)"
    }
  });

  // Set assignment base data
  useEffect(() => {
    if (assignmentQuery.data?.data) {
      controller.assignment = assignmentQuery.data.data;
      setAssignmentLoaded(true);
    }
  }, [assignmentQuery.data, controller, setAssignmentLoaded]);

  return null;
}
