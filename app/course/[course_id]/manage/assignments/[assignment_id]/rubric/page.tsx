"use client";
import { Alert } from "@/components/ui/alert";
import { PopConfirm } from "@/components/ui/popconfirm";
import { useColorMode } from "@/components/ui/color-mode";
import { PreviewRubricProvider } from "@/components/ui/preview-rubric-provider";
import { RubricSidebar } from "@/components/ui/rubric-sidebar";
import { toaster } from "@/components/ui/toaster";
import {
  AssignmentController,
  useAssignmentController,
  useRubric,
  useRubricChecksByRubric,
  useRubricCriteriaByRubric,
  useRubricParts,
  useRubrics
} from "@/hooks/useAssignment";
import { useListTableControllerValues } from "@/lib/TableController";
import type { RubricCheckReference } from "@/utils/supabase/DatabaseTypes";
import {
  Assignment,
  HydratedRubric,
  HydratedRubricCheck,
  HydratedRubricCriteria,
  HydratedRubricPart,
  YmlRubricType
} from "@/utils/supabase/DatabaseTypes";
import { Box, Button, Center, Flex, Heading, HStack, Icon, Link, List, Spinner, Text, VStack } from "@chakra-ui/react";
import { useInvalidate } from "@refinedev/core";
import { configureMonacoYaml } from "monaco-yaml";
import dynamic from "next/dynamic";
import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import {
  clearRubricUnsavedChangesFlag,
  RUBRIC_UNSAVED_CHANGES_WARNING_MESSAGE,
  setRubricUnsavedChangesFlag
} from "@/lib/rubricUnsavedChanges";
import {
  computeDeletionTotals,
  computeRubricPointsBreakdown,
  extractActiveItemKeys,
  findRemovedRubricCheckIds,
  HydratedRubricToYamlRubric,
  maxPointsForCriterion,
  NEGATIVE_POINTS_REJECTED_MESSAGE,
  NegativePointsError,
  parseDeletedRubricChecksReport,
  parseRubricCheckDeletionPreview,
  resolveReferences,
  sanitizeHydratedRubricPoints,
  YamlRubricToHydratedRubric,
  type DeletedRubricChecksReport,
  type PointsValidationWarning,
  type RubricCheckDeletionPreview
} from "@/lib/rubric";
import type { RubricPointsBreakdown } from "@/lib/rubric";
import {
  ConfirmRubricCheckDeleteDialog,
  DeletedChecksReportDialog,
  RubricGuiEditor,
  type RubricGuiEditorHandle
} from "@/components/rubric-editor";
import { createClient } from "@/utils/supabase/client";

// Dynamic import of Monaco Editor to reduce build memory usage
const Editor = dynamic(() => import("@monaco-editor/react").then((mod) => mod.default), {
  ssr: false,
  loading: () => <Spinner size="lg" />
});

// Import Monaco type separately for type checking
import type { Monaco } from "@monaco-editor/react";
import { accessibleMonacoTheme, registerAccessibleMonacoThemes } from "@/components/ui/monaco-a11y-theme";
import { FaCheck } from "react-icons/fa6";
import * as Sentry from "@sentry/nextjs";
import * as YAML from "yaml";
import { configureMonacoWorkers } from "@/lib/monacoWorkers";
import { findIneffectivePartModes, isGroupAssignment, rubricPartModeLabel } from "@/lib/rubric/partModeWarnings";
import {
  addNoSubmissionPenaltyPart,
  appendNoSubmissionPenaltyPartToYaml,
  findCriteriaWithTooFewPlainChecks,
  findMissingNoSubmissionPenalty,
  noSubmissionPenaltyPointsFromYaml,
  noSubmissionPenaltyPointsOrThrow,
  TOO_FEW_PLAIN_CHECKS_REASON,
  tooFewPlainChecksProblem
} from "@/lib/rubric/authoringWarnings";
import {
  hydrateSourceDraftForStash,
  planServerRubricSync,
  sourceOnlyRestoreMessage,
  type SourceOnlyReason
} from "@/lib/rubric/roundDrafts";
import { resolveYamlReferencesForGui } from "@/lib/rubric/references";
import {
  getUserFacingErrorMessage,
  isExpectedUserError,
  reportUnexpectedError
} from "@/lib/studentFacingErrorMessages";
import { useStaffErrorRole } from "@/hooks/useStaffErrorRole";

const REVIEW_ROUNDS_AVAILABLE: Array<NonNullable<HydratedRubric["review_round"]>> = [
  "self-review",
  "grading-review",
  "meta-grading-review",
  "code-walk"
];

const VIEW_MODE_STORAGE_KEY = "pawtograder:rubric-editor:viewMode";

/**
 * update_rubric_full refused to create a rubric because someone else created one for the same round
 * first (unique_violation). An expected outcome, not a fault, so it isn't reported to Sentry.
 */
class RubricSaveConflictError extends Error {}
// update_rubric_full raises the round conflict as a unique_violation with this hint.
const RUBRIC_ROUND_CONFLICT_HINT = "rubric_round_conflict";
// update_rubric_full_with_report raises foreign_key_violation with this hint when deleting
// applied rubric checks without an up-to-date confirmation.
const RUBRIC_CHECKS_IN_USE_HINT = "rubric_checks_in_use";

type PendingRubricDeleteSave = {
  rubricId: number;
  savedRound: NonNullable<HydratedRubric["review_round"]>;
  payload: Record<string, unknown>;
  removedCheckIds: number[];
  capturedRevision: number;
  preview: RubricCheckDeletionPreview;
  staleNotice?: string | null;
};

type SaveRubricResult =
  | { status: "saved"; summary: string; report: DeletedRubricChecksReport | null }
  | { status: "needs_confirmation" };

function extractKeptCheckIdsFromPayload(payload: Record<string, unknown>): Set<number> {
  const kept = new Set<number>();
  const parts = Array.isArray(payload.parts) ? payload.parts : [];
  for (const part of parts) {
    const criteria =
      part && typeof part === "object" && Array.isArray((part as { criteria?: unknown }).criteria)
        ? (part as { criteria: unknown[] }).criteria
        : [];
    for (const crit of criteria) {
      const checks =
        crit && typeof crit === "object" && Array.isArray((crit as { checks?: unknown }).checks)
          ? (crit as { checks: unknown[] }).checks
          : [];
      for (const check of checks) {
        const id = check && typeof check === "object" ? Number((check as { id?: unknown }).id) : NaN;
        if (Number.isFinite(id) && id > 0) kept.add(id);
      }
    }
  }
  return kept;
}

function hydrateRubricTree(
  rubric: Omit<HydratedRubric, "rubric_parts">,
  parts: HydratedRubricPart[],
  allCriteria: HydratedRubricCriteria[],
  allChecks: HydratedRubricCheck[],
  allReferences?: RubricCheckReference[]
): HydratedRubric {
  const ownParts = parts.filter((p) => p.rubric_id === rubric.id);
  const hydratedParts: HydratedRubricPart[] = ownParts.map((part) => {
    const partCriteria = allCriteria.filter((c) => c.rubric_part_id === part.id);
    const hydratedCriteria: HydratedRubricCriteria[] = partCriteria.map((criteria) => {
      const criteriaChecks = allChecks.filter((ch) => ch.rubric_criteria_id === criteria.id);
      const hydratedChecks: HydratedRubricCheck[] = criteriaChecks.map((check) => {
        const refs = (allReferences ?? [])
          .filter((r) => r.referencing_rubric_check_id === check.id)
          .map((r) => ({ id: r.id, referenced_rubric_check_id: r.referenced_rubric_check_id }));
        return {
          ...check,
          references: refs
        };
      });
      return {
        ...criteria,
        rubric_checks: hydratedChecks
      };
    });
    return {
      ...part,
      rubric_criteria: hydratedCriteria
    };
  });
  return {
    ...rubric,
    rubric_parts: hydratedParts
  };
}

function hydrateAllRubricsFromController(controller: AssignmentController): HydratedRubric[] {
  const rubrics = controller.rubricsController.rows;
  const parts = controller.rubricPartsController.rows as HydratedRubricPart[];
  const criteria = controller.rubricCriteriaController.rows as HydratedRubricCriteria[];
  const checks = controller.rubricChecksController.rows as HydratedRubricCheck[];
  return rubrics.map((r) => hydrateRubricTree(r as Omit<HydratedRubric, "rubric_parts">, parts, criteria, checks));
}

function hydrateRubricForReviewRoundFromController(
  controller: AssignmentController,
  reviewRound: NonNullable<HydratedRubric["review_round"]>
): HydratedRubric | undefined {
  const rubric = controller.rubricsController.rows.find((r) => r.review_round === reviewRound);
  if (!rubric || rubric.review_round !== reviewRound) return undefined;
  return hydrateRubricTree(
    rubric as Omit<HydratedRubric, "rubric_parts">,
    controller.rubricPartsController.rows as HydratedRubricPart[],
    controller.rubricCriteriaController.rows as HydratedRubricCriteria[],
    controller.rubricChecksController.rows as HydratedRubricCheck[],
    controller.rubricCheckReferencesController.rows
  );
}

type AssignmentRubricFkColumn = "grading_rubric_id" | "self_review_rubric_id" | "meta_grading_rubric_id";

function assignmentRubricFkForRound(
  reviewRound: NonNullable<HydratedRubric["review_round"]>
): AssignmentRubricFkColumn | null {
  switch (reviewRound) {
    case "grading-review":
      return "grading_rubric_id";
    case "self-review":
      return "self_review_rubric_id";
    case "meta-grading-review":
      return "meta_grading_rubric_id";
    default:
      return null;
  }
}

/** Prefer the loaded rubric row, then the assignment FK column for this review round. */
function resolveExistingRubricIdForRound(
  assignment: Assignment | undefined,
  reviewRound: NonNullable<HydratedRubric["review_round"]>,
  hydratedRubrics: HydratedRubric[]
): number | undefined {
  const fromList = hydratedRubrics.find((r) => r.review_round === reviewRound && r.id > 0)?.id;
  if (fromList) return fromList;
  const fkColumn = assignment ? assignmentRubricFkForRound(reviewRound) : null;
  if (!fkColumn || !assignment) return undefined;
  const fkId = assignment[fkColumn];
  return fkId && fkId > 0 ? fkId : undefined;
}

/**
 * Custom hook to get a fully hydrated rubric by review round
 */
function useReferencesForRubric(rubric_id: number | null | undefined) {
  const controller = useAssignmentController();
  const predicate = useCallback((row: RubricCheckReference) => row.rubric_id === rubric_id, [rubric_id]);
  return useListTableControllerValues(controller.rubricCheckReferencesController, predicate);
}

function useHydratedRubricByReviewRound(
  review_round: NonNullable<HydratedRubric["review_round"]>
): HydratedRubric | undefined {
  const rubric = useRubric(review_round);
  const parts = useRubricParts(rubric?.id);
  const allCriteria = useRubricCriteriaByRubric(rubric?.id);
  const allChecks = useRubricChecksByRubric(rubric?.id);
  const allReferences = useReferencesForRubric(rubric?.id);

  return useMemo(() => {
    if (!rubric || !parts || !allCriteria || !allChecks) return undefined;
    // The inner list-controller hooks return their previous render's array on the first
    // render after a predicate change (state resets via useEffect, not synchronously).
    // On a tab switch, that means we can briefly see (review_round=self-review) paired
    // with (rubric=previous-round's-stale-rubric, parts=that-round's-parts), and emit a
    // hybrid rubric whose review_round is right but whose parts belong to the wrong
    // round. Save then sends a payload labeled self-review but full of grading-review
    // parts, the RPC tries to delete the real self-review parts, and FK constraints on
    // rubric_criteria block it.
    //
    // Two filters defend against that:
    //   1. Bail if rubric.review_round doesn't match the requested round.
    //   2. Drop any parts (and their criteria/checks) whose rubric_id doesn't match.
    if (rubric.review_round !== review_round) return undefined;
    return hydrateRubricTree(
      rubric as Omit<HydratedRubric, "rubric_parts">,
      parts as HydratedRubricPart[],
      allCriteria as HydratedRubricCriteria[],
      allChecks as HydratedRubricCheck[],
      allReferences ?? undefined
    );
    // review_round is in deps so the guard re-runs even when the inner list-controller
    // hooks return their stale-references on a tab switch — without it useMemo would
    // hand back the previously hydrated (wrong-round) tree.
  }, [rubric, parts, allCriteria, allChecks, allReferences, review_round]);
}

/**
 * Hydrate all rubrics on this assignment (parts + criteria + checks) without
 * loading references. Used at save time to resolve cross-round references and
 * by the GUI typeahead to enumerate candidate targets.
 */
function useAllHydratedRubrics(): HydratedRubric[] {
  const controller = useAssignmentController();
  const rubrics = useRubrics();
  const parts = useListTableControllerValues(
    controller.rubricPartsController,
    useCallback(() => true, [])
  );
  const criteria = useListTableControllerValues(
    controller.rubricCriteriaController,
    useCallback(() => true, [])
  );
  const checks = useListTableControllerValues(
    controller.rubricChecksController,
    useCallback(() => true, [])
  );
  return useMemo(() => {
    if (!rubrics) return [];
    return hydrateAllRubricsFromController(controller);
  }, [controller, rubrics, parts, criteria, checks]);
}
/**
 * Renders the main rubric editing page for managing and editing handgrading rubrics.
 *
 * Displays the rubric editor interface with YAML editing, validation, and preview features.
 */
export default function RubricPage() {
  const errorRole = useStaffErrorRole();
  const assignmentController = useAssignmentController();
  const [ready, setReady] = useState(false);
  //Before showing the rubric page, force a refresh of all rubric data
  useEffect(() => {
    let cleanedUp = false;
    async function refreshRubricData() {
      if (cleanedUp) return;
      try {
        await Promise.all([
          assignmentController.rubricsController.refetchAll(),
          assignmentController.rubricPartsController.refetchAll(),
          assignmentController.rubricCriteriaController.refetchAll(),
          assignmentController.rubricChecksController.refetchAll(),
          assignmentController.rubricCheckReferencesController.refetchAll()
        ]);
      } catch (error) {
        Sentry.captureException(error);
        toaster.error({
          title: "Error refreshing rubric data",
          description: getUserFacingErrorMessage(error, { role: errorRole })
        });
        return;
      }
      if (cleanedUp) return;
      setReady(true);
    }
    refreshRubricData();
    return () => {
      cleanedUp = true;
    };
  }, [errorRole, assignmentController]);
  if (!ready)
    return (
      <Center height="100%" width="100%">
        Refreshing rubric data...
        <Spinner />
      </Center>
    );
  return <InnerRubricPage />;
}
const MemoizedRubricSidebar = memo(RubricSidebar);
/**
 * Renders the main interface for editing, validating, and saving handgrading rubrics in YAML format for a specific assignment and review round.
 *
 * Provides a YAML editor with schema validation, a live rubric preview, and controls for switching between review rounds, loading demo templates, resetting, and saving. Manages rubric state, detects unsaved changes, and synchronizes rubric data with the backend, supporting creation, update, and deletion of rubric parts, criteria, and checks.
 */
function InnerRubricPage() {
  const errorRole = useStaffErrorRole();
  const assignmentController = useAssignmentController();
  const assignment_id = String(assignmentController.assignment?.id || "");
  const { colorMode } = useColorMode();

  const invalidate = useInvalidate();

  const assignmentDetails = assignmentController.assignment;
  const isLoadingAssignment = assignmentController.assignment === undefined;

  const [activeRubric, setActiveRubric] = useState<HydratedRubric | undefined>(undefined);
  const [initialActiveRubricSnapshot, setInitialActiveRubricSnapshot] = useState<HydratedRubric | undefined>(undefined);
  const [activeReviewRound, setActiveReviewRound] = useState<NonNullable<HydratedRubric["review_round"]>>(
    REVIEW_ROUNDS_AVAILABLE[1] // Default to 'grading-review'
  );
  const [isLoadingCurrentRubric, setIsLoadingCurrentRubric] = useState<boolean>(true);

  const [value, setValue] = useState("");
  const [rubricForSidebar, setRubricForSidebar] = useState<HydratedRubric | undefined>(undefined);
  const [error, setError] = useState<string | undefined>(undefined);
  const [errorMarkers, setErrorMarkers] = useState<{ message: string; startLineNumber: number }[]>([]);
  const [viewMode, setViewMode] = useState<"gui" | "source">("gui");
  useEffect(() => {
    try {
      const stored = window.sessionStorage.getItem(VIEW_MODE_STORAGE_KEY);
      if (stored === "gui" || stored === "source") setViewMode(stored);
    } catch {
      // sessionStorage may be unavailable; default stands.
    }
  }, []);
  const persistViewMode = useCallback((next: "gui" | "source") => {
    setViewMode(next);
    try {
      window.sessionStorage.setItem(VIEW_MODE_STORAGE_KEY, next);
    } catch {
      // Ignore restricted storage environments.
    }
  }, []);

  const debounceTimeoutRef = useRef<NodeJS.Timeout>();
  const guiEditorRef = useRef<RubricGuiEditorHandle>(null);
  // Live Monaco editor instance. The React `value` state only updates when Monaco's
  // onChange fires (and after a re-render), so it lags the model whenever content was
  // just written. Reading getValue() off this ref gives the authoritative current text
  // at the moment of a view-mode toggle, independent of onChange/debounce timing.
  const monacoEditorRef = useRef<{ getValue: () => string } | null>(null);
  const pendingGuiRubricRef = useRef<HydratedRubric | null>(null);
  const [guiEditorEpoch, setGuiEditorEpoch] = useState(0);
  const viewModeRef = useRef(viewMode);
  viewModeRef.current = viewMode;
  /** Set by handleGuiChange so the activeRubric→YAML sync effect does not fight GUI edits. */
  const skipActiveRubricYamlSyncRef = useRef(false);
  const wasRestoredFromStashRef = useRef(false);
  const [isSaving, setIsSaving] = useState<boolean>(false);
  const [updatePaused, setUpdatePaused] = useState<boolean>(false);
  const [pointsWarnings, setPointsWarnings] = useState<PointsValidationWarning[]>([]);
  const [hasUnsavedChanges, setHasUnsavedChanges] = useState<boolean>(false);
  const [pendingDeleteConfirmation, setPendingDeleteConfirmation] = useState<PendingRubricDeleteSave | null>(null);
  const pendingDeleteConfirmationRef = useRef<PendingRubricDeleteSave | null>(null);
  useLayoutEffect(() => {
    pendingDeleteConfirmationRef.current = pendingDeleteConfirmation;
  }, [pendingDeleteConfirmation]);
  const editorRevisionByRoundRef = useRef<Record<string, number>>({});
  const bumpEditorRevision = useCallback((round: string | undefined) => {
    if (!round) return;
    editorRevisionByRoundRef.current[round] = (editorRevisionByRoundRef.current[round] ?? 0) + 1;
  }, []);
  const [isRefreshingDeletePreview, setIsRefreshingDeletePreview] = useState<boolean>(false);
  const [lastDeletionReport, setLastDeletionReport] = useState<DeletedRubricChecksReport | null>(null);
  const [isReportDialogOpen, setIsReportDialogOpen] = useState<boolean>(false);
  const [isReportBannerDismissed, setIsReportBannerDismissed] = useState<boolean>(false);
  // Points summary state
  const gradingRubricFromDb = useRubric("grading-review");

  // Get rubric data for points calculation from database (when not in preview mode)
  const gradingRubricCriteria = useRubricCriteriaByRubric(gradingRubricFromDb?.id);
  const gradingRubricChecks = useRubricChecksByRubric(gradingRubricFromDb?.id);

  const assignmentMaxPoints = assignmentDetails?.total_points ?? 0;
  const autograderPoints = assignmentDetails?.autograder_points ?? 0;

  // Breakdown reflects whichever source is the freshest: live editor state when
  // we're on the grading-review tab, else the DB-derived rubric. Both editors
  // (GUI + YAML) feed `rubricForSidebar` so the comparison updates in real time
  // when points, scoring mode, cap, or part mode changes.
  // On an individual assignment the sole submitter receives every assign-to-student part (as the
  // score recompute does), so the breakdown sums them instead of taking the largest.
  const assignmentIsGroup = isGroupAssignment(assignmentDetails?.group_config);
  const gradingRubricBreakdown = useMemo<RubricPointsBreakdown | undefined>(() => {
    if (activeReviewRound === "grading-review" && rubricForSidebar) {
      return computeRubricPointsBreakdown(rubricForSidebar, { isGroupAssignment: assignmentIsGroup });
    }

    if (!gradingRubricFromDb) {
      return { total: 0 } as RubricPointsBreakdown & { total: 0 };
    }
    if (!gradingRubricCriteria || !gradingRubricChecks) return undefined;

    // The DB controllers expose flat lists; the part list isn't memoized here so
    // we approximate the breakdown from criteria + checks alone (i.e. without
    // per-part split-grading info). That's fine because the editor-side
    // breakdown above is what users actually interact with — this branch only
    // covers the initial render before `rubricForSidebar` is populated.
    let total = 0;
    for (const criteria of gradingRubricCriteria) {
      const checksForCriteria = gradingRubricChecks.filter((check) => check.rubric_criteria_id === criteria.id);
      total += maxPointsForCriterion({ ...criteria, rubric_checks: checksForCriteria });
    }
    return {
      total,
      standard: total,
      individual: 0,
      assignToStudentPerStudent: 0,
      assignToStudentTotal: 0,
      assignToStudentParts: [],
      assignToStudentUnbalanced: false
    };
  }, [
    activeReviewRound,
    rubricForSidebar,
    gradingRubricFromDb,
    gradingRubricCriteria,
    gradingRubricChecks,
    assignmentIsGroup
  ]);

  const gradingRubricPoints = gradingRubricBreakdown?.total;

  // `cap_score_to_assignment_points` is editable in the rubric header, so prefer
  // the live edited rubric over the saved DB value when we have it.
  const isCapped =
    activeReviewRound === "grading-review" && rubricForSidebar
      ? (rubricForSidebar.cap_score_to_assignment_points ?? false)
      : (gradingRubricFromDb?.cap_score_to_assignment_points ?? false);
  const addsUp =
    gradingRubricPoints !== undefined &&
    (isCapped
      ? Math.max(autograderPoints, gradingRubricPoints) <= assignmentMaxPoints
      : assignmentMaxPoints === autograderPoints + gradingRubricPoints);

  // Group grading modes on an assignment that can't have groups. Computed from the live
  // rubric so it tracks both the GUI and the source editor.
  const ineffectivePartModes = useMemo(
    () => findIneffectivePartModes(rubricForSidebar, assignmentDetails?.group_config),
    [rubricForSidebar, assignmentDetails?.group_config]
  );
  // Non-blocking authoring warnings, from the live rubric like the part-mode one above.
  const tooFewPlainChecksCriteria = useMemo(
    () => findCriteriaWithTooFewPlainChecks(rubricForSidebar),
    [rubricForSidebar]
  );
  // Only the grading rubric decides a submission's score, so only it needs the empty-submission nudge.
  const missingNoSubmissionPenalty = useMemo(
    () => (activeReviewRound === "grading-review" ? findMissingNoSubmissionPenalty(rubricForSidebar) : null),
    [activeReviewRound, rubricForSidebar]
  );

  const allHydratedRubrics = useAllHydratedRubrics();
  const [unsavedStatusPerTab, setUnsavedStatusPerTab] = useState<Record<string, boolean>>(
    REVIEW_ROUNDS_AVAILABLE.reduce(
      (acc, round) => {
        if (round) acc[round] = false;
        return acc;
      },
      {} as Record<string, boolean>
    )
  );
  const hasAnyUnsavedChanges = useMemo(
    () => hasUnsavedChanges || Object.values(unsavedStatusPerTab).some(Boolean),
    [hasUnsavedChanges, unsavedStatusPerTab]
  );
  const hasAnyUnsavedChangesRef = useRef(hasAnyUnsavedChanges);
  const shouldSkipNextPopStateWarningRef = useRef(false);
  const isRubricFlagOwnerRef = useRef(false);
  const rubricFlagOwnerIdRef = useRef(`rubric-editor-${Math.random().toString(36).slice(2)}`);
  const [rubricPageRootElement, setRubricPageRootElement] = useState<HTMLDivElement | null>(null);
  const [isRubricPageInstanceVisible, setIsRubricPageInstanceVisible] = useState<boolean>(false);
  const rubricUnsavedChangesOwnerStorageKey = useMemo(() => {
    if (!assignment_id) return null;
    return `pawtograder:rubric-unsaved-changes-owner:${assignment_id}`;
  }, [assignment_id]);
  const computeRubricPageInstanceVisibility = useCallback(() => {
    if (!rubricPageRootElement) return false;
    const computedStyle = window.getComputedStyle(rubricPageRootElement);
    return (
      rubricPageRootElement.getClientRects().length > 0 &&
      computedStyle.display !== "none" &&
      computedStyle.visibility !== "hidden"
    );
  }, [rubricPageRootElement]);
  const syncRubricUnsavedChangesFlagOwner = useCallback(
    (visibilityOverride?: boolean) => {
      if (!assignment_id || !rubricUnsavedChangesOwnerStorageKey) return;
      const isVisible = visibilityOverride ?? isRubricPageInstanceVisible;
      const ownerId = rubricFlagOwnerIdRef.current;

      if (isVisible) {
        try {
          window.sessionStorage.setItem(rubricUnsavedChangesOwnerStorageKey, ownerId);
        } catch {
          // Ignore restricted storage environments.
        }
        setRubricUnsavedChangesFlag(assignment_id, hasAnyUnsavedChangesRef.current);
        isRubricFlagOwnerRef.current = true;
        return;
      }

      if (!isRubricFlagOwnerRef.current) return;
      let currentOwnerId: string | null = null;
      try {
        currentOwnerId = window.sessionStorage.getItem(rubricUnsavedChangesOwnerStorageKey);
      } catch {
        // Ignore restricted storage environments.
      }
      if (currentOwnerId && currentOwnerId !== ownerId) {
        isRubricFlagOwnerRef.current = false;
        return;
      }
      clearRubricUnsavedChangesFlag(assignment_id);
      try {
        window.sessionStorage.removeItem(rubricUnsavedChangesOwnerStorageKey);
      } catch {
        // Ignore restricted storage environments.
      }
      isRubricFlagOwnerRef.current = false;
    },
    [assignment_id, isRubricPageInstanceVisible, rubricUnsavedChangesOwnerStorageKey]
  );

  useLayoutEffect(() => {
    hasAnyUnsavedChangesRef.current = hasAnyUnsavedChanges;
    syncRubricUnsavedChangesFlagOwner();
  }, [hasAnyUnsavedChanges, syncRubricUnsavedChangesFlagOwner]);

  const [stashedEditorStates, setStashedEditorStates] = useState<
    Record<
      string,
      {
        value: string;
        initialSnapshot: HydratedRubric | undefined;
        activeRubricForSidebar: HydratedRubric | undefined;
        /** The draft the GUI editor renders. Without it the GUI would reopen on the saved rubric. */
        activeRubric: HydratedRubric | undefined;
        /** The source-mode negative-points banner for `value`. */
        pointsWarnings: PointsValidationWarning[];
        /**
         * Set when the GUI can't show `value` faithfully (see hydrateSourceDraftForStash). The
         * round then reopens in source mode, because a GUI edit or save there would replace the
         * text with `activeRubric`.
         */
        sourceOnly: SourceOnlyReason | null;
        sourceOnlyDetail: string[];
      }
    >
  >({});
  // For each round with unsaved changes: the id of the rubric the draft started from, or 0 if it
  // started as a new rubric. activeRubric can't tell: when someone else creates this round's rubric,
  // the server-sync effect below advances the baseline while the draft stays, so a save would
  // overwrite theirs.
  const draftBaseRubricIdRef = useRef<Record<string, number>>({});
  // The round on screen now. A save reads it when it finishes, since the user may have switched
  // rounds while it ran.
  const currentRoundRef = useRef(activeReviewRound);
  useLayoutEffect(() => {
    currentRoundRef.current = activeReviewRound;
  }, [activeReviewRound]);
  useEffect(() => {
    if (!activeReviewRound) return;
    if (!hasUnsavedChanges) {
      delete draftBaseRubricIdRef.current[activeReviewRound];
    } else if (!(activeReviewRound in draftBaseRubricIdRef.current)) {
      draftBaseRubricIdRef.current[activeReviewRound] = activeRubric && activeRubric.id > 0 ? activeRubric.id : 0;
    }
  }, [hasUnsavedChanges, activeReviewRound, activeRubric]);

  // Read by the server-sync effect below without making dirtiness one of its triggers: toggling
  // the flag must not by itself reload the editor.
  const hasUnsavedChangesRef = useRef(hasUnsavedChanges);
  hasUnsavedChangesRef.current = hasUnsavedChanges;
  const rubric = useHydratedRubricByReviewRound(activeReviewRound);
  useEffect(() => {
    // Every rubric is refetched when any round saves, so this fires on the open round even when
    // a different round was saved (#1424). An unsaved draft here must survive that.
    const plan = planServerRubricSync({
      hasServerRubric: rubric !== undefined,
      hasUnsavedDraft: hasUnsavedChangesRef.current
    });
    if (plan.replaceEditor) setActiveRubric(rubric);
    if (plan.replaceBaseline) {
      setInitialActiveRubricSnapshot(rubric ? JSON.parse(JSON.stringify(rubric)) : undefined);
    }
    setIsLoadingCurrentRubric(false);
  }, [rubric]);

  const refetchCurrentRubric = useCallback(async () => {
    await Promise.all([
      assignmentController.rubricsController.refetchAll(),
      assignmentController.rubricPartsController.refetchAll(),
      assignmentController.rubricCriteriaController.refetchAll(),
      assignmentController.rubricChecksController.refetchAll(),
      assignmentController.rubricCheckReferencesController.refetchAll()
    ]);
    invalidate({ resource: "rubrics", invalidates: ["all"] });
    invalidate({ resource: "rubric_check_references", invalidates: ["all"] });
  }, [assignmentController, invalidate]);

  const syncEditorFromSavedRubric = useCallback(
    (freshRubric: HydratedRubric) => {
      const snapshot = JSON.parse(JSON.stringify(freshRubric)) as HydratedRubric;
      skipActiveRubricYamlSyncRef.current = true;
      setActiveRubric(snapshot);
      setInitialActiveRubricSnapshot(JSON.parse(JSON.stringify(snapshot)));
      setRubricForSidebar(snapshot);
      const allFreshRubrics = hydrateAllRubricsFromController(assignmentController);
      setValue(YAML.stringify(HydratedRubricToYamlRubric(snapshot, { allRubrics: allFreshRubrics })));
      setPointsWarnings([]);
      setUpdatePaused(false);
      setGuiEditorEpoch((e) => e + 1);
    },
    [assignmentController]
  );

  const createMinimalNewHydratedRubric = useCallback(
    (
      currentAssignmentId: string,
      currentClassId: number,
      reviewRound: HydratedRubric["review_round"],
      existingRubric?: Partial<
        Pick<
          HydratedRubric,
          | "id"
          | "name"
          | "description"
          | "is_private"
          | "cap_score_to_assignment_points"
          | "hide_unless_assigned"
          | "created_at"
        >
      >
    ): HydratedRubric => {
      const roundNameProper = reviewRound
        ? reviewRound
            .split("-")
            .map((word) => word.charAt(0).toUpperCase() + word.slice(1))
            .join(" ")
        : "New";
      const defaultName = `${roundNameProper} Rubric for ${assignmentDetails?.title || "Assignment"}`;

      return {
        id: existingRubric?.id ?? 0,
        name: existingRubric?.name ?? defaultName,
        description: existingRubric?.description ?? null,
        assignment_id: Number(currentAssignmentId),
        class_id: currentClassId,
        is_private: existingRubric?.is_private ?? false,
        review_round: reviewRound,
        rubric_parts: [],
        created_at: existingRubric?.created_at ?? "",
        cap_score_to_assignment_points: existingRubric?.cap_score_to_assignment_points ?? false,
        hide_unless_assigned: existingRubric?.hide_unless_assigned ?? false
      };
    },
    [assignmentDetails?.title]
  );

  const createNewRubricTemplate = useCallback(
    (
      currentAssignmentId: string,
      currentClassId: number,
      reviewRound: NonNullable<HydratedRubric["review_round"]>,
      existingRubricId = 0
    ): HydratedRubric => {
      const newRubricBase = YAML.parse(defaultRubric) as YmlRubricType;
      if (assignmentDetails?.title) {
        newRubricBase.name = `${assignmentDetails.title} - ${reviewRound
          ?.split("-")
          .map((w) => w[0].toUpperCase() + w.slice(1))
          .join(" ")} Rubric`;
      }

      // Warnings ignored on purpose: the source here is the built-in defaultRubric template, which
      // has no negative points.
      const { rubric: hydrated } = YamlRubricToHydratedRubric(newRubricBase, {
        assignment_id: Number(currentAssignmentId),
        is_private: false,
        review_round: reviewRound
      });
      hydrated.id = existingRubricId;
      hydrated.class_id = currentClassId;
      hydrated.assignment_id = Number(currentAssignmentId);
      hydrated.review_round = reviewRound;

      hydrated.rubric_parts.forEach((part, pIdx) => {
        part.id = -(pIdx + 1); // Negative IDs for new items not yet in DB
        part.class_id = currentClassId;
        part.rubric_id = hydrated.id;
        part.rubric_criteria.forEach((criteria, cIdx) => {
          criteria.id = -(cIdx + 1 + pIdx * 100);
          criteria.class_id = currentClassId;
          criteria.rubric_id = hydrated.id;
          criteria.rubric_part_id = part.id;
          criteria.rubric_checks.forEach((check, chIdx) => {
            check.id = -(chIdx + 1 + cIdx * 1000 + pIdx * 100000);
            check.class_id = currentClassId;
            check.rubric_criteria_id = criteria.id;
          });
        });
      });
      return hydrated;
    },
    [assignmentDetails?.title]
  );

  const handleCreateNewRubric = useCallback(() => {
    if (!assignmentDetails || !activeReviewRound) return;
    const existingId = resolveExistingRubricIdForRound(assignmentDetails, activeReviewRound, allHydratedRubrics);
    const existingRubric = existingId ? allHydratedRubrics.find((r) => r.id === existingId) : undefined;
    const minimal = createMinimalNewHydratedRubric(
      assignment_id as string,
      assignmentDetails.class_id,
      activeReviewRound,
      existingRubric ?? (existingId ? { id: existingId } : undefined)
    );
    setActiveRubric(minimal);
    setGuiEditorEpoch((e) => e + 1);
    setHasUnsavedChanges(true);
    setUnsavedStatusPerTab((prev) => ({ ...prev, [activeReviewRound]: true }));
    setStashedEditorStates((prev) => {
      const newState = { ...prev };
      delete newState[activeReviewRound];
      return newState;
    });
  }, [assignmentDetails, activeReviewRound, assignment_id, allHydratedRubrics, createMinimalNewHydratedRubric]);

  const handleReviewRoundChange = useCallback(
    (newReviewRound: NonNullable<HydratedRubric["review_round"]>) => {
      if (!assignmentDetails || !assignment_id || newReviewRound === activeReviewRound) return;

      // Stash current tab's state if it has unsaved changes
      if (hasUnsavedChanges && activeReviewRound) {
        let draftRubric = activeRubric;
        let draftValue = value;
        let draftSidebar = rubricForSidebar;
        let draftPointsWarnings = pointsWarnings;
        let sourceOnly: SourceOnlyReason | null = null;
        let sourceOnlyDetail: string[] = [];
        if (viewMode === "gui") {
          // The GUI holds its latest edits locally and commits them on a debounce. Take them now:
          // the editor unmounts with the round switch, which would drop a pending commit.
          const flushed = guiEditorRef.current?.flushDraft();
          if (flushed) {
            const { rubric: sanitized } = sanitizeHydratedRubricPoints(flushed);
            draftRubric = sanitized;
            draftSidebar = sanitized;
            draftValue = YAML.stringify(HydratedRubricToYamlRubric(sanitized, { allRubrics: allHydratedRubrics }));
          }
        } else {
          // Source mode edits only the text; activeRubric is still the rubric the draft started
          // from, and the sidebar lags the text by the YAML debounce cancelled below. Hydrate the
          // text so the draft and its preview come back with it, and flag text the GUI can't show
          // faithfully so the round reopens in source mode.
          const stashed = hydrateSourceDraftForStash({
            value,
            baseRubric: activeRubric,
            currentSidebar: rubricForSidebar,
            currentPointsWarnings: pointsWarnings,
            assignmentId: Number(assignment_id),
            classId: assignmentDetails.class_id,
            reviewRound: activeReviewRound,
            otherRubrics: allHydratedRubrics.filter((r) => r.review_round !== activeReviewRound)
          });
          draftRubric = stashed.activeRubric;
          draftSidebar = stashed.sidebar;
          draftPointsWarnings = stashed.pointsWarnings;
          sourceOnly = stashed.sourceOnly;
          sourceOnlyDetail = stashed.sourceOnlyDetail;
        }
        setStashedEditorStates((prev) => ({
          ...prev,
          [activeReviewRound]: {
            value: draftValue,
            initialSnapshot: initialActiveRubricSnapshot,
            activeRubricForSidebar: draftSidebar,
            activeRubric: draftRubric,
            pointsWarnings: draftPointsWarnings,
            sourceOnly,
            sourceOnlyDetail
          }
        }));
        wasRestoredFromStashRef.current = false;
      }
      pendingGuiRubricRef.current = null;
      // A pending YAML parse belongs to the round being left; run on the next round it would put
      // this round's preview there.
      if (debounceTimeoutRef.current) clearTimeout(debounceTimeoutRef.current);
      setUpdatePaused(false);

      setIsLoadingCurrentRubric(true);
      // Clear current tab's specific states before switching
      setActiveRubric(undefined);
      // setInitialActiveRubricSnapshot(undefined); // This will be set by fetch or stash
      setValue("");
      setRubricForSidebar(undefined);
      setPointsWarnings([]);
      // hasUnsavedChanges will be updated by useEffect or stash restoration

      if (stashedEditorStates[newReviewRound!]) {
        const stashed = stashedEditorStates[newReviewRound!];
        setValue(stashed.value);
        setActiveRubric(stashed.activeRubric);
        setGuiEditorEpoch((e) => e + 1);
        setInitialActiveRubricSnapshot(stashed.initialSnapshot);
        setRubricForSidebar(stashed.activeRubricForSidebar);
        setPointsWarnings(stashed.pointsWarnings);
        setHasUnsavedChanges(true); // It was stashed because it had unsaved changes
        if (stashed.sourceOnly && viewMode === "gui") {
          // The GUI would render stashed.activeRubric, the rubric this draft started from, and its
          // next edit or save would write that over the draft text.
          persistViewMode("source");
          toaster.warning({
            title: "Opened in source mode",
            description: sourceOnlyRestoreMessage(newReviewRound, stashed.sourceOnly, stashed.sourceOnlyDetail),
            duration: 15000,
            meta: { closable: true }
          });
        }

        wasRestoredFromStashRef.current = true;

        // Remove from stash
        setStashedEditorStates((prev) => {
          const newState = { ...prev };
          delete newState[newReviewRound!];
          return newState;
        });
        setIsLoadingCurrentRubric(false);
        // Fetch in background to update initialActiveRubricSnapshot against DB. The server-sync
        // effect advances only the baseline while this round has a draft, so the restored draft
        // stays in the editor.
        refetchCurrentRubric();
      } else {
        // No stashed state, so this tab will load fresh via useList effect
        setHasUnsavedChanges(false);
        wasRestoredFromStashRef.current = false;
      }
      setActiveReviewRound(newReviewRound);
    },
    [
      assignmentDetails,
      assignment_id,
      activeReviewRound,
      hasUnsavedChanges,
      activeRubric,
      value,
      viewMode,
      persistViewMode,
      initialActiveRubricSnapshot,
      rubricForSidebar,
      pointsWarnings,
      allHydratedRubrics,
      stashedEditorStates,
      refetchCurrentRubric
    ]
  );

  function handleEditorWillMount(monaco: Monaco) {
    registerAccessibleMonacoThemes(monaco);
    // Expose the Monaco namespace for e2e tests that need to read/write YAML directly.
    // No-op in normal use - just a property on window.
    (window as Window & { monaco?: Monaco }).monaco = monaco;
    configureMonacoWorkers();

    configureMonacoYaml(monaco, {
      enableSchemaRequest: true,
      schemas: [
        {
          fileMatch: ["*"],
          uri: "/RubricSchema.json"
        }
      ]
    });
  }

  const debouncedParseYaml = useCallback(
    (yamlValue: string, currentNumErrorMarkers?: number) => {
      if (yamlValue.trim() === "") {
        setRubricForSidebar(undefined);
        setPointsWarnings([]);
        setError(undefined);
        // setHasUnsavedChanges might need to be true if the initial state was not empty.
        // This is handled by the dedicated useEffect for hasUnsavedChanges.
        return;
      }
      if (
        (currentNumErrorMarkers === undefined || currentNumErrorMarkers === 0) &&
        assignmentDetails &&
        activeReviewRound
      ) {
        try {
          const parsed = YAML.parse(yamlValue) as YmlRubricType;
          const { rubric: hydratedFromYaml, warnings: parseWarnings } = YamlRubricToHydratedRubric(parsed, {
            assignment_id: Number(assignment_id),
            is_private: false,
            review_round: activeReviewRound
          });

          // Ensure the parsed rubric aligns with the current context (assignment, class, review round)
          // especially if it's a new rubric being defined in the editor.
          const mergedRubric: HydratedRubric = {
            ...(activeRubric ||
              createMinimalNewHydratedRubric(assignment_id as string, assignmentDetails.class_id, activeReviewRound)), // Base on activeRubric or a new minimal if active is undefined
            name: hydratedFromYaml.name,
            description: hydratedFromYaml.description,
            is_private: hydratedFromYaml.is_private,
            review_round: activeReviewRound, // Always force to current tab's review round
            rubric_parts: hydratedFromYaml.rubric_parts,
            cap_score_to_assignment_points: hydratedFromYaml.cap_score_to_assignment_points ?? false,
            hide_unless_assigned: hydratedFromYaml.hide_unless_assigned ?? false,
            // Preserve ID if editing an existing rubric, otherwise it's 0 or negative from template
            id: activeRubric && activeRubric.id > 0 ? activeRubric.id : 0,
            assignment_id: Number(assignment_id),
            class_id: assignmentDetails.class_id
          };

          // The warnings come from the parse above. Sanitizing mergedRubric a second time here was
          // pointless: its rubric_parts are hydratedFromYaml's, already absolutized, so that call
          // could only ever return an empty warnings list and the banner never rendered.
          setPointsWarnings(parseWarnings);
          setRubricForSidebar(mergedRubric);
          // The buffer is deliberately NOT rewritten. Overwriting the user's source with the
          // absolutized values edits their text under the cursor mid-keystroke, and it would also
          // erase the evidence before the save-time check could see it. Source mode's contract is
          // "what you typed is what we save, and we tell you when it is wrong".
          setError(undefined);
        } catch (e) {
          setError(e instanceof Error ? e.message : "Unknown YAML parsing error");
        }
      }
    },
    [
      activeRubric,
      assignmentDetails,
      assignment_id,
      activeReviewRound,
      createMinimalNewHydratedRubric,
      allHydratedRubrics
    ]
  );

  const handleEditorChange = useCallback(
    (value: string | undefined) => {
      if (value) {
        // Monaco stays mounted while hidden; programmatic setValue from GUI sync must not
        // drive YAML debounce / "preview paused" state.
        if (viewModeRef.current === "gui") return;
        bumpEditorRevision(currentRoundRef.current);
        setValue(value);
        if (debounceTimeoutRef.current) {
          clearTimeout(debounceTimeoutRef.current);
        }
        setUpdatePaused(true);
        const numErrorMarkers = errorMarkers.length;
        debounceTimeoutRef.current = setTimeout(() => {
          debouncedParseYaml(value, numErrorMarkers);
          setUpdatePaused(false);
        }, 1000);
      }
    },
    [bumpEditorRevision, debouncedParseYaml, errorMarkers.length]
  );

  const applyGuiUnsavedStatus = useCallback(
    (_rubric: HydratedRubric, yamlString: string) => {
      if (!initialActiveRubricSnapshot) {
        const dirty = yamlString.trim() !== "";
        setHasUnsavedChanges(dirty);
        if (activeReviewRound) setUnsavedStatusPerTab((prev) => ({ ...prev, [activeReviewRound]: dirty }));
        return;
      }
      const snapshotYaml = YAML.stringify(
        HydratedRubricToYamlRubric(initialActiveRubricSnapshot, { allRubrics: allHydratedRubrics })
      );
      const changed = snapshotYaml !== yamlString;
      setHasUnsavedChanges(changed);
      if (activeReviewRound) setUnsavedStatusPerTab((prev) => ({ ...prev, [activeReviewRound]: changed }));
    },
    [initialActiveRubricSnapshot, activeReviewRound, allHydratedRubrics]
  );

  const syncGuiRubricToYamlAndPreview = useCallback(
    (rubric: HydratedRubric): string => {
      skipActiveRubricYamlSyncRef.current = true;
      const { rubric: sanitized, warnings } = sanitizeHydratedRubricPoints(rubric);
      // No viewMode branch needed: this input is a GUI draft that RubricGuiEditor has already
      // sanitized, so `warnings` is empty here, and the banner is gated on source mode at its
      // render site anyway. The old branch also depended on flushPendingGuiSync running before
      // persistViewMode("source"), which was a hazard waiting to be reordered.
      setPointsWarnings(warnings);
      const yamlString = YAML.stringify(HydratedRubricToYamlRubric(sanitized, { allRubrics: allHydratedRubrics }));
      setValue(yamlString);
      setRubricForSidebar(sanitized);
      applyGuiUnsavedStatus(sanitized, yamlString);
      setUpdatePaused(false);
      return yamlString;
    },
    [allHydratedRubrics, applyGuiUnsavedStatus]
  );

  const flushPendingGuiSync = useCallback((): string => {
    const rubric = guiEditorRef.current?.flushDraft() ?? pendingGuiRubricRef.current ?? activeRubric;
    if (!rubric) return value;
    pendingGuiRubricRef.current = rubric;
    setActiveRubric(rubric);
    return syncGuiRubricToYamlAndPreview(rubric);
  }, [activeRubric, value, syncGuiRubricToYamlAndPreview]);

  const handleGuiDraftActivity = useCallback(
    (rubric: HydratedRubric) => {
      bumpEditorRevision(activeReviewRound);
      pendingGuiRubricRef.current = rubric;
      setUpdatePaused(true);
      setHasUnsavedChanges(true);
      if (activeReviewRound) setUnsavedStatusPerTab((prev) => ({ ...prev, [activeReviewRound]: true }));
      if (debounceTimeoutRef.current) clearTimeout(debounceTimeoutRef.current);
    },
    [activeReviewRound, bumpEditorRevision]
  );

  const handleGuiCommit = useCallback(
    (rubric: HydratedRubric) => {
      bumpEditorRevision(currentRoundRef.current);
      skipActiveRubricYamlSyncRef.current = true;
      pendingGuiRubricRef.current = rubric;
      setActiveRubric(rubric);
      setError(undefined);
      syncGuiRubricToYamlAndPreview(rubric);
    },
    [bumpEditorRevision, syncGuiRubricToYamlAndPreview]
  );

  // The banner's point amount comes from the last debounced parse, so the click handler re-sizes the
  // penalty from the draft as it is right now (flushed GUI edits or live Monaco text) before adding it.
  const handleAddNoSubmissionPenalty = useCallback(() => {
    const failed = (e: unknown) =>
      // The draft is left as the author wrote it.
      toaster.error({
        title: "Could not add the penalty",
        description: e instanceof Error ? e.message : getUserFacingErrorMessage(e, { role: errorRole })
      });
    let points: number;
    if (viewMode === "gui") {
      const current = guiEditorRef.current?.flushDraft() ?? pendingGuiRubricRef.current ?? activeRubric;
      if (!current) return;
      try {
        points = noSubmissionPenaltyPointsOrThrow(current);
      } catch (e) {
        failed(e);
        return;
      }
      bumpEditorRevision(currentRoundRef.current);
      const next = addNoSubmissionPenaltyPart(current, points);
      skipActiveRubricYamlSyncRef.current = true;
      pendingGuiRubricRef.current = next;
      setActiveRubric(next);
      // Remount the GUI editor so its local draft picks up the new part.
      setGuiEditorEpoch((e) => e + 1);
      setError(undefined);
      syncGuiRubricToYamlAndPreview(next);
    } else {
      const liveValue = monacoEditorRef.current?.getValue() ?? value;
      let nextValue: string;
      try {
        points = noSubmissionPenaltyPointsFromYaml(liveValue);
        nextValue = appendNoSubmissionPenaltyPartToYaml(liveValue, points);
      } catch (e) {
        failed(e);
        return;
      }
      bumpEditorRevision(currentRoundRef.current);
      setValue(nextValue);
      if (debounceTimeoutRef.current) clearTimeout(debounceTimeoutRef.current);
      debouncedParseYaml(nextValue, 0);
      setUpdatePaused(false);
    }
    toaster.success({
      title: "Added a “No submission” penalty",
      description: `Graders can apply it to an empty submission to remove all ${points} points of Deduct from total credit. Save to keep it.`
    });
  }, [activeRubric, bumpEditorRevision, debouncedParseYaml, errorRole, syncGuiRubricToYamlAndPreview, value, viewMode]);

  const guiReferenceContext = useMemo(
    () => ({
      otherRubrics: allHydratedRubrics.filter((r) => r.review_round !== activeReviewRound),
      unsavedRoundTabs: unsavedStatusPerTab
    }),
    [allHydratedRubrics, activeReviewRound, unsavedStatusPerTab]
  );

  const handleViewModeChange = useCallback(
    (next: "gui" | "source") => {
      if (next === viewMode) return;
      if (next === "gui") {
        // Validate against the LIVE editor content, not the debounced `value` state.
        // `value` only catches up after Monaco's onChange fires and React re-renders, so a
        // toggle fired right after the model changed (e.g. paste-then-click) would otherwise
        // validate stale text — wrongly switching to GUI on YAML that should be rejected.
        const liveValue = monacoEditorRef.current?.getValue() ?? value;
        if (!liveValue || liveValue.trim() === "") {
          // Empty YAML means the rubric was wiped. Clear the hydrated state too so the GUI
          // doesn't resurrect whatever was previously in activeRubric / rubricForSidebar.
          setActiveRubric(undefined);
          setRubricForSidebar(undefined);
          setError(undefined);
          persistViewMode("gui");
          return;
        }
        try {
          const parsed = YAML.parse(liveValue) as YmlRubricType;
          const { rubric: parsedHydrated, warnings: switchWarnings } = YamlRubricToHydratedRubric(parsed, {
            assignment_id: Number(assignment_id),
            is_private: false,
            review_round: activeReviewRound
          });
          if (switchWarnings.length > 0) {
            // Refuse rather than switch. Switching materializes the absolutized values into the
            // GUI draft, and the next GUI -> source flush would then overwrite the user's own `-5`
            // with `5` in their buffer — silently changing what they wrote.
            toaster.error({
              title: "Cannot switch to GUI",
              description: new NegativePointsError(switchWarnings).message,
              duration: 15000,
              meta: { closable: true }
            });
            return;
          }
          // The GUI edits check.references; the YAML's references arrive as yaml_references and
          // would be dropped by the next GUI -> YAML sync unless resolved here.
          const { rubric: withReferences, errors: referenceErrors } = resolveYamlReferencesForGui(parsedHydrated, {
            otherRubrics: allHydratedRubrics.filter((r) => r.review_round !== activeReviewRound),
            currentReviewRound: activeReviewRound
          });
          if (referenceErrors.length > 0) {
            toaster.error({
              title: "Cannot switch to GUI",
              description: `Fix these references first, or the GUI would drop them: ${referenceErrors.join(" ")}`,
              duration: 15000,
              meta: { closable: true }
            });
            return;
          }
          const hydrated = withReferences;
          if (assignmentDetails) {
            hydrated.assignment_id = Number(assignment_id);
            hydrated.class_id = assignmentDetails.class_id;
          }
          hydrated.review_round = activeReviewRound;
          if (activeRubric && activeRubric.id > 0) hydrated.id = activeRubric.id;
          setActiveRubric(hydrated);
          setGuiEditorEpoch((e) => e + 1);
          setRubricForSidebar(hydrated);
          setError(undefined);
          // Record the YAML we just validated so the source buffer and dirty-state
          // bookkeeping reflect what the GUI now shows. We read `liveValue` straight off
          // the editor, which can be ahead of the debounced `value` state; without syncing
          // here, pasting valid YAML and immediately switching to GUI would leave
          // `value`/`hasUnsavedChanges` stale (the source-mode dirty effect is skipped in
          // GUI mode), so Save would stay disabled even though the rubric changed. Normalize
          // through HydratedRubricToYamlRubric so it matches the snapshot form that
          // applyGuiUnsavedStatus diffs against.
          const consumedYaml = YAML.stringify(HydratedRubricToYamlRubric(hydrated, { allRubrics: allHydratedRubrics }));
          setValue(consumedYaml);
          applyGuiUnsavedStatus(hydrated, consumedYaml);
          persistViewMode("gui");
        } catch (e) {
          toaster.error({
            title: "Cannot switch to GUI",
            description: `YAML must be valid before switching: ${(e as Error).message}`
          });
        }
      } else {
        // GUI -> Source: flush debounced YAML so the editor shows the latest GUI edits.
        flushPendingGuiSync();
        persistViewMode("source");
      }
    },
    [
      viewMode,
      value,
      persistViewMode,
      assignment_id,
      activeReviewRound,
      assignmentDetails,
      activeRubric,
      flushPendingGuiSync,
      applyGuiUnsavedStatus,
      allHydratedRubrics
    ]
  );

  const handleResetEditor = useCallback(async () => {
    bumpEditorRevision(activeReviewRound);
    if (initialActiveRubricSnapshot) {
      setActiveRubric(JSON.parse(JSON.stringify(initialActiveRubricSnapshot)));
      setGuiEditorEpoch((e) => e + 1);
      setValue(YAML.stringify(HydratedRubricToYamlRubric(initialActiveRubricSnapshot)));
      toaster.create({
        title: "Reset",
        description: "Editor reset to last saved state for this tab.",
        type: "info"
      });
    } else {
      if (assignmentDetails && activeReviewRound) {
        const minimal = createMinimalNewHydratedRubric(
          assignment_id as string,
          assignmentDetails.class_id,
          activeReviewRound
        );
        setActiveRubric(minimal);
        setGuiEditorEpoch((e) => e + 1);
        setInitialActiveRubricSnapshot(JSON.parse(JSON.stringify(minimal)));
        // Serialize the minimal rubric so the editor shows the template immediately,
        // rather than briefly showing empty content until the reconciling effect runs.
        setValue(YAML.stringify(HydratedRubricToYamlRubric(minimal)));
      } else {
        setActiveRubric(undefined);
        setGuiEditorEpoch((e) => e + 1);
        setInitialActiveRubricSnapshot(undefined);
        setValue("");
      }
      toaster.create({
        title: "Reset",
        description: "Editor reset to an empty state for this tab.",
        type: "info"
      });
    }
    setHasUnsavedChanges(false);
    if (activeReviewRound) setUnsavedStatusPerTab((prev) => ({ ...prev, [activeReviewRound]: false }));
    setStashedEditorStates((prev) => {
      const newState = { ...prev };
      if (activeReviewRound) delete newState[activeReviewRound];
      return newState;
    });
  }, [
    initialActiveRubricSnapshot,
    assignmentDetails,
    activeReviewRound,
    assignment_id,
    bumpEditorRevision,
    createMinimalNewHydratedRubric
  ]);

  useEffect(() => {
    if (wasRestoredFromStashRef.current) {
      // Content was from stash, value is already set. Debounced parse might still be needed for sidebar.
      // However, debouncedParseYaml is called in handleReviewRoundChange if restored from stash.
      // Or if activeRubric is set, it's called by the else if block below.
      // For now, if restored from stash, assume value and sidebar are handled.
      return;
    }

    if (activeRubric && !(viewMode === "source" && hasUnsavedChanges)) {
      // In source mode with unsaved YAML edits, activeRubric is stale relative to what the
      // user is typing. Re-serializing it (e.g. on a sibling-rubric refetch) would wipe their
      // in-flight edits.
      if (skipActiveRubricYamlSyncRef.current) {
        skipActiveRubricYamlSyncRef.current = false;
        return;
      }
      const yamlString = YAML.stringify(HydratedRubricToYamlRubric(activeRubric, { allRubrics: allHydratedRubrics }));
      if (yamlString === value) return;
      setValue(yamlString);
      if (debounceTimeoutRef.current) clearTimeout(debounceTimeoutRef.current);
      // Pass 0 for error markers, as this is a trusted source or new template
      debouncedParseYaml(yamlString, 0);
      setUpdatePaused(false);
    } else if (!activeRubric) {
      // activeRubric is undefined.
      // This typically means no rubric from DB for this tab, or a reset to a non-existent state.
      if (initialActiveRubricSnapshot === undefined) {
        // Truly no rubric exists for this tab, and no demo/template has been loaded into activeRubric
        setValue(""); // Clear the editor
        if (debounceTimeoutRef.current) clearTimeout(debounceTimeoutRef.current);
        debouncedParseYaml("", 0); // Clear the sidebar preview
        setUpdatePaused(false);
      } else {
        // This case might be less common: activeRubric is cleared, but there was a previous snapshot.
        // Still, treat as an empty state if activeRubric is gone.
        setValue("");
        if (debounceTimeoutRef.current) clearTimeout(debounceTimeoutRef.current);
        debouncedParseYaml("", 0);
        setUpdatePaused(false);
      }
    }
  }, [
    activeRubric,
    debouncedParseYaml,
    assignmentDetails,
    activeReviewRound,
    assignment_id,
    createMinimalNewHydratedRubric,
    initialActiveRubricSnapshot,
    wasRestoredFromStashRef,
    allHydratedRubrics,
    viewMode,
    hasUnsavedChanges
  ]);

  useEffect(() => {
    if (viewMode === "gui") return;

    if (!initialActiveRubricSnapshot && !value) {
      setHasUnsavedChanges(false);
      if (activeReviewRound) setUnsavedStatusPerTab((prev) => ({ ...prev, [activeReviewRound]: false }));
      return;
    }
    if (!initialActiveRubricSnapshot && value) {
      setHasUnsavedChanges(true);
      if (activeReviewRound) setUnsavedStatusPerTab((prev) => ({ ...prev, [activeReviewRound]: true }));
      return;
    }
    if (!value) {
      // No value - we are being triggered by a change in the review round
      return;
    }

    if (initialActiveRubricSnapshot) {
      const snapshotAsYamlString = YAML.stringify(HydratedRubricToYamlRubric(initialActiveRubricSnapshot));
      try {
        const parsedValue = YAML.parse(value);
        // Warnings ignored: this is a pure diff for the unsaved-changes indicator. Note what that
        // means for negatives — YamlRubricToHydratedRubric absolutizes before returning, so a
        // buffer holding `-5` against a saved `5` hydrates to `5` and reports as UNCHANGED. The
        // Save button stays disabled, which is the right outcome (the save would be refused
        // anyway) but is not what "changed" would suggest; the source-mode warning banner is what
        // tells the author their buffer needs fixing.
        const { rubric: currentEditorActiveRubric } = YamlRubricToHydratedRubric(parsedValue, {
          assignment_id: Number(assignment_id),
          is_private: false,
          review_round: initialActiveRubricSnapshot.review_round || "grading-review"
        });

        // Ensure consistent fields for comparison
        currentEditorActiveRubric.review_round = initialActiveRubricSnapshot.review_round;
        currentEditorActiveRubric.assignment_id = initialActiveRubricSnapshot.assignment_id;
        currentEditorActiveRubric.class_id = initialActiveRubricSnapshot.class_id;
        currentEditorActiveRubric.id = initialActiveRubricSnapshot.id; // Important for diffing

        const currentEditorAsYamlString = YAML.stringify(HydratedRubricToYamlRubric(currentEditorActiveRubric));
        const changed = snapshotAsYamlString !== currentEditorAsYamlString;
        setHasUnsavedChanges(changed);
        if (activeReviewRound) setUnsavedStatusPerTab((prev) => ({ ...prev, [activeReviewRound]: changed }));
      } catch {
        setHasUnsavedChanges(true);
        if (activeReviewRound) setUnsavedStatusPerTab((prev) => ({ ...prev, [activeReviewRound]: true }));
      }
    } else {
      setHasUnsavedChanges(!!value);
    }
  }, [value, initialActiveRubricSnapshot, activeReviewRound, assignment_id, viewMode]);

  useEffect(() => {
    if (!rubricPageRootElement) return;

    const handleVisibilityChange = () => {
      const isVisible = computeRubricPageInstanceVisibility();
      setIsRubricPageInstanceVisible((previousVisibility) => {
        if (previousVisibility === isVisible) return previousVisibility;
        // Keep ownership state in sync immediately when visibility flips.
        syncRubricUnsavedChangesFlagOwner(isVisible);
        return isVisible;
      });
    };

    handleVisibilityChange();

    let resizeObserver: ResizeObserver | undefined;
    if (typeof ResizeObserver !== "undefined") {
      resizeObserver = new ResizeObserver(() => handleVisibilityChange());
      resizeObserver.observe(rubricPageRootElement);
    }

    let intersectionObserver: IntersectionObserver | undefined;
    if (typeof IntersectionObserver !== "undefined") {
      intersectionObserver = new IntersectionObserver(() => handleVisibilityChange(), {
        threshold: [0, 0.01]
      });
      intersectionObserver.observe(rubricPageRootElement);
    }

    window.addEventListener("resize", handleVisibilityChange);
    return () => {
      resizeObserver?.disconnect();
      intersectionObserver?.disconnect();
      window.removeEventListener("resize", handleVisibilityChange);
    };
  }, [computeRubricPageInstanceVisibility, rubricPageRootElement, syncRubricUnsavedChangesFlagOwner]);

  useEffect(
    () => () => {
      if (!assignment_id || !rubricUnsavedChangesOwnerStorageKey || !isRubricFlagOwnerRef.current) return;
      let currentOwnerId: string | null = null;
      try {
        currentOwnerId = window.sessionStorage.getItem(rubricUnsavedChangesOwnerStorageKey);
      } catch {
        // Ignore restricted storage environments.
      }
      if (currentOwnerId && currentOwnerId !== rubricFlagOwnerIdRef.current) {
        isRubricFlagOwnerRef.current = false;
        return;
      }
      clearRubricUnsavedChangesFlag(assignment_id);
      try {
        window.sessionStorage.removeItem(rubricUnsavedChangesOwnerStorageKey);
      } catch {
        // Ignore restricted storage environments.
      }
      isRubricFlagOwnerRef.current = false;
    },
    [assignment_id, rubricUnsavedChangesOwnerStorageKey]
  );

  useEffect(() => {
    const handleBeforeUnload = (event: BeforeUnloadEvent) => {
      if (!isRubricPageInstanceVisible) return;
      if (!hasAnyUnsavedChangesRef.current) return;
      event.preventDefault();
      event.returnValue = "";
    };

    const handlePopState = () => {
      if (!isRubricPageInstanceVisible) return;
      if (shouldSkipNextPopStateWarningRef.current) {
        shouldSkipNextPopStateWarningRef.current = false;
        return;
      }
      if (!hasAnyUnsavedChangesRef.current) return;

      const shouldLeave = window.confirm(RUBRIC_UNSAVED_CHANGES_WARNING_MESSAGE);
      if (shouldLeave) return;

      shouldSkipNextPopStateWarningRef.current = true;
      window.history.go(1);
    };

    const handleDocumentClick = (event: MouseEvent) => {
      if (!isRubricPageInstanceVisible) return;
      if (!hasAnyUnsavedChangesRef.current || event.defaultPrevented) return;
      if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;

      const target = event.target;
      if (!(target instanceof Element)) return;

      const anchor = target.closest("a[href]");
      if (!(anchor instanceof HTMLAnchorElement)) return;
      if (anchor.target === "_blank" || anchor.hasAttribute("download")) return;

      const href = anchor.getAttribute("href");
      if (!href) return;

      const currentUrl = new URL(window.location.href);
      const nextUrl = new URL(href, window.location.href);
      const isSameDocumentLocation =
        currentUrl.origin === nextUrl.origin &&
        currentUrl.pathname === nextUrl.pathname &&
        currentUrl.search === nextUrl.search;

      if (isSameDocumentLocation) return;

      const shouldLeave = window.confirm(RUBRIC_UNSAVED_CHANGES_WARNING_MESSAGE);
      if (shouldLeave) return;

      event.preventDefault();
      event.stopPropagation();
    };

    window.addEventListener("beforeunload", handleBeforeUnload);
    window.addEventListener("popstate", handlePopState);
    document.addEventListener("click", handleDocumentClick, true);

    return () => {
      window.removeEventListener("beforeunload", handleBeforeUnload);
      window.removeEventListener("popstate", handlePopState);
      document.removeEventListener("click", handleDocumentClick, true);
    };
  }, [isRubricPageInstanceVisible]);

  const fetchLiveRemovedCheckIds = useCallback(
    async (rubricId: number, payload: Record<string, unknown>, fallbackRemovedIds: number[]): Promise<number[]> => {
      if (rubricId <= 0) return fallbackRemovedIds;
      const supabase = createClient();
      const { data, error } = await supabase
        .from("rubric_checks")
        .select("id, rubric_criteria!inner(rubric_id)")
        .eq("rubric_criteria.rubric_id", rubricId);
      if (error || !data) return fallbackRemovedIds;
      const kept = extractKeptCheckIdsFromPayload(payload);
      const removed = new Set<number>(fallbackRemovedIds);
      for (const row of data) {
        if (row.id > 0 && !kept.has(row.id)) {
          removed.add(row.id);
        }
      }
      return Array.from(removed);
    },
    []
  );

  const finalizeSavedRubric = useCallback(
    async (
      savedRound: NonNullable<HydratedRubric["review_round"]>,
      data: unknown,
      capturedRevision: number
    ): Promise<{ status: "saved"; summary: string; report: DeletedRubricChecksReport | null }> => {
      const parsedResponse =
        data && typeof data === "object" ? (data as { summary?: unknown; deleted_checks_report?: unknown }) : null;
      const summary = typeof parsedResponse?.summary === "string" ? parsedResponse.summary : "Saved rubric.";
      const report = parseDeletedRubricChecksReport(parsedResponse?.deleted_checks_report);

      const hasNewerEdits = () => (editorRevisionByRoundRef.current[savedRound] ?? 0) !== capturedRevision;

      // Clear what belongs to the saved round only if the user has not made newer edits after
      // the payload was captured. If the user switched to another round while the save ran, that
      // round's draft, unsaved flag and base rubric stay as they are.
      if (!hasNewerEdits()) {
        setUnsavedStatusPerTab((prev) => ({ ...prev, [savedRound]: false }));
        setStashedEditorStates((prev) => {
          const newState = { ...prev };
          delete newState[savedRound];
          return newState;
        });
        delete draftBaseRubricIdRef.current[savedRound];
        if (currentRoundRef.current === savedRound) setHasUnsavedChanges(false);
      }

      invalidate({ resource: "assignments", invalidates: ["all"] });
      let refetchSucceeded = true;
      try {
        await refetchCurrentRubric();
      } catch (refetchErr) {
        refetchSucceeded = false;
        Sentry.captureException(refetchErr);
        console.error("Failed to refresh rubric after save:", refetchErr);
        toaster.create({
          title: "Rubric saved, but refresh failed",
          description:
            "Your rubric changes were saved, but reloading the latest rubric state did not complete. Reload the page to refresh.",
          type: "warning",
          duration: 12000
        });
      }

      if (refetchSucceeded) {
        const freshRubric = hydrateRubricForReviewRoundFromController(assignmentController, savedRound);
        // update_rubric_full links a new rubric to the assignment itself (#1010), so saving needs
        // only manage_rubrics, not manage_assignments.
        if (freshRubric && currentRoundRef.current === savedRound) {
          if (!hasNewerEdits()) {
            syncEditorFromSavedRubric(freshRubric);
          } else {
            // Preserve newer unsaved edits while advancing the saved baseline.
            setInitialActiveRubricSnapshot(freshRubric);
            draftBaseRubricIdRef.current[savedRound] = freshRubric.id;
          }
        }
      }

      return { status: "saved", summary, report };
    },
    [assignmentController, invalidate, refetchCurrentRubric, syncEditorFromSavedRubric]
  );

  const executeRubricSaveRpc = useCallback(
    async (args: {
      rubricId: number;
      savedRound: NonNullable<HydratedRubric["review_round"]>;
      payload: Record<string, unknown>;
      removedCheckIds: number[];
      capturedRevision: number;
      confirmDeleteCheckIds?: number[];
      previewedAt?: string;
      expectedActiveCommentCount?: number;
      expectedActiveItemKeys?: string[];
    }): Promise<SaveRubricResult> => {
      const supabase = createClient();
      const { data, error } = await supabase.rpc("update_rubric_full_with_report", {
        p_rubric: args.payload as never,
        ...(args.confirmDeleteCheckIds !== undefined ? { p_confirm_delete_check_ids: args.confirmDeleteCheckIds } : {}),
        ...(args.previewedAt !== undefined ? { p_previewed_at: args.previewedAt } : {}),
        ...(args.expectedActiveCommentCount !== undefined
          ? { p_expected_active_comment_count: args.expectedActiveCommentCount }
          : {}),
        ...(args.expectedActiveItemKeys !== undefined
          ? { p_expected_active_item_keys: args.expectedActiveItemKeys }
          : {})
      });

      if (error) {
        // Round conflict is an expected refusal, not a fault.
        if (error.code === "23505" && error.hint === RUBRIC_ROUND_CONFLICT_HINT) {
          throw new RubricSaveConflictError(error.message);
        }
        // Applied rubric check deletion needs confirmation (or usage changed while reviewing).
        if (error.code === "23503" && error.hint === RUBRIC_CHECKS_IN_USE_HINT && args.rubricId > 0) {
          const liveRemovedIds = await fetchLiveRemovedCheckIds(args.rubricId, args.payload, args.removedCheckIds);
          const { data: previewRaw, error: previewError } = await supabase.rpc("preview_rubric_check_deletions", {
            p_rubric_id: args.rubricId,
            p_removed_check_ids: liveRemovedIds
          });
          if (previewError) {
            throw previewError;
          }
          const refreshedPreview = parseRubricCheckDeletionPreview(previewRaw);
          if (refreshedPreview.checks.length > 0) {
            setPendingDeleteConfirmation({
              rubricId: args.rubricId,
              savedRound: args.savedRound,
              payload: args.payload,
              removedCheckIds: liveRemovedIds,
              capturedRevision: args.capturedRevision,
              preview: refreshedPreview,
              staleNotice:
                args.confirmDeleteCheckIds !== undefined
                  ? "Grading activity changed while you were reviewing this dialog. Please review the updated list of affected submissions before confirming."
                  : null
            });
            return { status: "needs_confirmation" };
          }
          // All active comments were cleared between the rejection and preview; retry once cleanly.
          const { data: retryData, error: retryError } = await supabase.rpc("update_rubric_full_with_report", {
            p_rubric: args.payload as never
          });
          if (retryError) {
            throw retryError;
          }
          return finalizeSavedRubric(args.savedRound, retryData, args.capturedRevision);
        }
        throw error;
      }

      return finalizeSavedRubric(args.savedRound, data, args.capturedRevision);
    },
    [fetchLiveRemovedCheckIds, finalizeSavedRubric]
  );

  const saveRubric = useCallback(
    async (yamlStringValue: string): Promise<SaveRubricResult> => {
      if (!assignmentDetails || !activeReviewRound) {
        throw new Error("Cannot save: Missing assignment details or active review round.");
      }
      const savedRound = activeReviewRound;
      const capturedRevision = editorRevisionByRoundRef.current[savedRound] ?? 0;

      let parsedRubricFromEditor: HydratedRubric;
      let negativePointsWarnings: PointsValidationWarning[];
      try {
        const parsed = YamlRubricToHydratedRubric(YAML.parse(yamlStringValue), {
          assignment_id: Number(assignment_id),
          is_private: false,
          review_round: activeReviewRound
        });
        parsedRubricFromEditor = parsed.rubric;
        negativePointsWarnings = parsed.warnings;
        parsedRubricFromEditor.assignment_id = Number(assignment_id);
        parsedRubricFromEditor.class_id = assignmentDetails.class_id;
        parsedRubricFromEditor.review_round = activeReviewRound;
      } catch (e) {
        throw new Error(`Invalid YAML: ${(e as Error).message}`);
      }

      // Deliberately OUTSIDE the try above, or the catch would relabel a validation failure as
      // "Invalid YAML".
      //
      // Blocking rather than absolutizing: update_rubric_full cascades a points change into every
      // existing grading comment, so silently saving `-5` as `+5` rewrites grades that have already
      // been issued — a 10-point swing the wrong way on every student who has that check. The CLI
      // path already rejects this (supabase/functions/_shared/rubricYaml.ts); the web save path
      // bypasses that validator, so the check has to exist here too.
      if (negativePointsWarnings.length > 0) {
        throw new NegativePointsError(negativePointsWarnings);
      }

      // Identify the existing rubric (if any) for this review round; the RPC
      // distinguishes update-vs-create from the `id` field in the payload.
      const existingRubricForRound = allHydratedRubrics.find((r) => r.review_round === activeReviewRound && r.id > 0);
      const resolvedExistingId = resolveExistingRubricIdForRound(
        assignmentDetails,
        activeReviewRound,
        allHydratedRubrics
      );
      // A draft saves only to the rubric it started from. One that started from a rubric that is now
      // gone must not save over this round's new rubric, and one that started as a new rubric must
      // not save over one someone else created for this round in the meantime.
      const draftBaseRubricId = draftBaseRubricIdRef.current[savedRound];
      if (draftBaseRubricId > 0 && !allHydratedRubrics.some((r) => r.id === draftBaseRubricId)) {
        throw new RubricSaveConflictError(
          "This round's rubric changed while you were editing, so your changes weren't saved. Copy your unsaved YAML before reloading the page to edit it."
        );
      }
      if (draftBaseRubricId === 0 && (existingRubricForRound || resolvedExistingId)) {
        throw new RubricSaveConflictError(
          "A rubric for this round was just created by someone else, so your changes weren't saved. Copy your unsaved YAML before reloading the page to edit it."
        );
      }
      const rubricId =
        draftBaseRubricId > 0
          ? draftBaseRubricId
          : (activeRubric && activeRubric.id > 0 ? activeRubric.id : 0) ||
            existingRubricForRound?.id ||
            resolvedExistingId ||
            0;

      // Resolve cross-rubric YAML references against the live set of sibling
      // rubrics. We pass the resolved (referencing, referenced) pairs in the
      // payload; the RPC diffs them against existing rows owned by this rubric.
      const otherHydratedRubrics = allHydratedRubrics.filter((r) => r.id !== rubricId);
      const referencesUnsavedNotice: string[] = [];
      const referenceErrors: string[] = [];
      type DesiredRef = { referenced_rubric_check_id: number };
      const refsByPath = new Map<string, DesiredRef[]>();
      const pathKey = (p: number, c: number, k: number) => `${p}.${c}.${k}`;

      // Build a lookup: referenced check id -> its rubric review_round, so we can tell which
      // already-persisted references point at a dirty sibling tab and need to be preserved
      // verbatim (since we can't resolve them against unsaved YAML).
      const roundByCheckId = new Map<number, string | null>();
      for (const rubric of allHydratedRubrics) {
        for (const p of rubric.rubric_parts) {
          for (const cr of p.rubric_criteria) {
            for (const ck of cr.rubric_checks) {
              if (ck.id > 0) roundByCheckId.set(ck.id, rubric.review_round);
            }
          }
        }
      }

      parsedRubricFromEditor.rubric_parts.forEach((part, partIdx) => {
        part.rubric_criteria.forEach((crit, critIdx) => {
          crit.rubric_checks.forEach((check, checkIdx) => {
            const yamlRefs = check.yaml_references;
            const persistedRefs = check.references ?? [];
            // Persisted references whose target lives in a dirty sibling round must survive
            // the save even though we can't re-resolve them from the (stale) YAML.
            const preservedFromDirty: DesiredRef[] = persistedRefs
              .filter((r) => {
                const targetRound = roundByCheckId.get(r.referenced_rubric_check_id);
                return !!targetRound && !!unsavedStatusPerTab[targetRound];
              })
              .map((r) => ({ referenced_rubric_check_id: r.referenced_rubric_check_id }));

            if (yamlRefs && yamlRefs.length > 0) {
              const filteredYamlRefs = yamlRefs.filter((ref) => {
                const targetRound = ref.review_round;
                if (targetRound && unsavedStatusPerTab[targetRound]) {
                  referencesUnsavedNotice.push(targetRound);
                  return false;
                }
                return true;
              });
              const { resolved, errors } = resolveReferences(filteredYamlRefs, {
                otherRubrics: otherHydratedRubrics,
                currentReviewRound: activeReviewRound,
                existingReferences: persistedRefs.map((r) => ({
                  id: r.id,
                  referenced_rubric_check_id: r.referenced_rubric_check_id
                }))
              });
              for (const e of errors) referenceErrors.push(`${check.name}: ${e}`);
              // Merge: resolved refs from YAML + any persisted refs pointing at dirty tabs.
              // Dedupe on referenced_rubric_check_id so we don't double-list the same target.
              const merged: DesiredRef[] = [];
              const seen = new Set<number>();
              for (const r of resolved) {
                if (!seen.has(r.referenced_rubric_check_id)) {
                  merged.push({ referenced_rubric_check_id: r.referenced_rubric_check_id });
                  seen.add(r.referenced_rubric_check_id);
                }
              }
              for (const r of preservedFromDirty) {
                if (!seen.has(r.referenced_rubric_check_id)) {
                  merged.push(r);
                  seen.add(r.referenced_rubric_check_id);
                }
              }
              refsByPath.set(pathKey(partIdx, critIdx, checkIdx), merged);
            } else if (persistedRefs.length > 0) {
              // No fresh YAML refs — preserve the already-resolved DB references.
              refsByPath.set(
                pathKey(partIdx, critIdx, checkIdx),
                persistedRefs.map((r) => ({ referenced_rubric_check_id: r.referenced_rubric_check_id }))
              );
            }
          });
        });
      });

      for (const round of Array.from(new Set(referencesUnsavedNotice))) {
        toaster.warning({
          title: "Reference target unsaved",
          description: `Save '${round}' first to finalize the cross-round reference(s).`
        });
      }
      for (const err of referenceErrors) {
        toaster.warning({ title: "Reference not saved", description: err });
      }

      // Build the JSON payload. Keys match `update_rubric_atomic`'s expectations
      // (parts/criteria/checks rather than rubric_parts/rubric_criteria/rubric_checks).
      const payload = {
        id: rubricId,
        class_id: assignmentDetails.class_id,
        assignment_id: Number(assignment_id),
        review_round: activeReviewRound,
        name: parsedRubricFromEditor.name,
        description: parsedRubricFromEditor.description,
        is_private: parsedRubricFromEditor.is_private ?? false,
        cap_score_to_assignment_points: parsedRubricFromEditor.cap_score_to_assignment_points ?? false,
        hide_unless_assigned: parsedRubricFromEditor.hide_unless_assigned ?? false,
        parts: parsedRubricFromEditor.rubric_parts.map((part, partIdx) => ({
          id: part.id,
          name: part.name,
          description: part.description,
          ordinal: part.ordinal,
          data: part.data,
          is_individual_grading: part.is_individual_grading ?? false,
          is_assign_to_student: part.is_assign_to_student ?? false,
          criteria: part.rubric_criteria.map((crit, critIdx) => ({
            id: crit.id,
            name: crit.name,
            description: crit.description,
            ordinal: crit.ordinal,
            data: crit.data,
            is_additive: crit.is_additive ?? false,
            is_deduction_only: crit.is_deduction_only ?? false,
            total_points: crit.total_points ?? 0,
            max_checks_per_submission: crit.max_checks_per_submission,
            min_checks_per_submission: crit.min_checks_per_submission,
            checks: crit.rubric_checks.map((check, checkIdx) => ({
              id: check.id,
              name: check.name,
              description: check.description,
              ordinal: check.ordinal,
              data: check.data,
              file: check.file,
              artifact: check.artifact,
              group: check.group,
              is_annotation: check.is_annotation,
              is_comment_required: check.is_comment_required,
              is_required: check.is_required,
              max_annotations: check.max_annotations,
              points: check.points,
              annotation_target: check.annotation_target,
              student_visibility: check.student_visibility ?? "always",
              kpi_category: check.kpi_category,
              references: refsByPath.get(pathKey(partIdx, critIdx, checkIdx)) ?? []
            }))
          }))
        }))
      };

      // Pre-flight check: if any existing DB rubric checks are being removed, inspect whether they
      // have active comments (or bare active regrade requests). Checks with zero active comments
      // (including checks with ONLY soft-deleted comments) bypass confirmation and save cleanly.
      const existingRubricForDiff =
        allHydratedRubrics.find((r) => r.id === rubricId) ?? existingRubricForRound ?? initialActiveRubricSnapshot;
      const removedCheckIds =
        rubricId > 0 ? findRemovedRubricCheckIds(existingRubricForDiff, parsedRubricFromEditor) : [];

      if (rubricId > 0 && removedCheckIds.length > 0) {
        const supabase = createClient();
        const { data: previewRaw, error: previewError } = await supabase.rpc("preview_rubric_check_deletions", {
          p_rubric_id: rubricId,
          p_removed_check_ids: removedCheckIds
        });
        if (previewError) {
          throw previewError;
        }
        const preview = parseRubricCheckDeletionPreview(previewRaw);
        if (preview.checks.length > 0) {
          setPendingDeleteConfirmation({
            rubricId,
            savedRound,
            payload,
            removedCheckIds,
            capturedRevision,
            preview,
            staleNotice: null
          });
          return { status: "needs_confirmation" };
        }
      }

      return executeRubricSaveRpc({
        rubricId,
        savedRound,
        payload,
        removedCheckIds,
        capturedRevision
      });
    },
    [
      assignmentDetails,
      activeReviewRound,
      assignment_id,
      allHydratedRubrics,
      unsavedStatusPerTab,
      activeRubric,
      initialActiveRubricSnapshot,
      executeRubricSaveRpc
    ]
  );

  const handleSaveError = useCallback(
    (saveError: unknown) => {
      if (saveError instanceof NegativePointsError || saveError instanceof RubricSaveConflictError) {
        // A rubric-authoring mistake or a save conflict, not a fault: show the message and
        // do not report it to Sentry as "an unexpected error occurred".
        toaster.error({
          title: "Cannot save rubric",
          description: saveError.message,
          duration: 15000,
          meta: { closable: true }
        });
      } else {
        // A permission refusal (42501, e.g. manage_rubrics revoked mid-session) is expected,
        // so keep it out of Sentry and show the user-facing permission message directly.
        reportUnexpectedError(
          saveError,
          { operation: "save_rubric", assignment_id: Number(assignment_id) || undefined },
          { expected: ["42501"] }
        );
        const expected = isExpectedUserError(saveError, { expected: ["42501"] });
        if (!expected) {
          console.error(saveError);
        }
        toaster.error({
          title: "Failed to save rubric",
          description: expected
            ? getUserFacingErrorMessage(saveError, { role: errorRole })
            : saveError instanceof Error
              ? `An unexpected error occurred: ${saveError.message}`
              : getUserFacingErrorMessage(saveError, { role: errorRole }),
          duration: 15000,
          meta: { closable: true }
        });
      }
    },
    [assignment_id, errorRole]
  );

  const handleSaveSuccess = useCallback((result: { summary: string; report: DeletedRubricChecksReport | null }) => {
    // Long-lived toast so the instructor has time to read what
    // changed (including how many submission reviews were
    // recomputed). The closable meta flag adds an X button so
    // they can dismiss before the timer expires.
    toaster.success({
      title: "Rubric Saved",
      description: result.summary,
      duration: 15000,
      meta: { closable: true }
    });
    if (result.report) {
      setLastDeletionReport(result.report);
      setIsReportBannerDismissed(false);
      setIsReportDialogOpen(true);
    }
  }, []);

  const handleRefreshDeletePreview = useCallback(async () => {
    const targetConfirmation = pendingDeleteConfirmation;
    if (!targetConfirmation) return;
    setIsRefreshingDeletePreview(true);
    try {
      const supabase = createClient();
      const liveRemovedIds = await fetchLiveRemovedCheckIds(
        targetConfirmation.rubricId,
        targetConfirmation.payload,
        targetConfirmation.removedCheckIds
      );
      const { data: previewRaw, error: previewError } = await supabase.rpc("preview_rubric_check_deletions", {
        p_rubric_id: targetConfirmation.rubricId,
        p_removed_check_ids: liveRemovedIds
      });
      if (previewError) {
        throw previewError;
      }
      if (pendingDeleteConfirmationRef.current !== targetConfirmation) {
        return;
      }
      const preview = parseRubricCheckDeletionPreview(previewRaw);
      if (preview.checks.length === 0) {
        setPendingDeleteConfirmation((prev) => (prev === targetConfirmation ? null : prev));
        toaster.create({
          title: "No active comments remain",
          description:
            "No active grading comments or regrade requests remain on the removed checks. Click Save to save your rubric.",
          type: "info",
          duration: 8000
        });
        return;
      }
      setPendingDeleteConfirmation((prev) =>
        prev === targetConfirmation
          ? {
              ...prev,
              removedCheckIds: liveRemovedIds,
              preview,
              staleNotice: null
            }
          : prev
      );
    } catch (err) {
      if (pendingDeleteConfirmationRef.current === targetConfirmation) {
        handleSaveError(err);
      }
    } finally {
      setIsRefreshingDeletePreview(false);
    }
  }, [pendingDeleteConfirmation, fetchLiveRemovedCheckIds, handleSaveError]);

  const handleConfirmDeleteAndSave = useCallback(async () => {
    if (!pendingDeleteConfirmation) return;
    const current = pendingDeleteConfirmation;
    setIsSaving(true);
    try {
      const confirmIds = current.preview.checks.map((c) => c.check_id);
      const expectedActiveComments = computeDeletionTotals(current.preview.checks).commentCount;
      const expectedActiveItemKeys = extractActiveItemKeys(current.preview);
      const result = await executeRubricSaveRpc({
        rubricId: current.rubricId,
        savedRound: current.savedRound,
        payload: current.payload,
        removedCheckIds: current.removedCheckIds,
        capturedRevision: current.capturedRevision,
        confirmDeleteCheckIds: confirmIds,
        previewedAt: current.preview.previewed_at,
        expectedActiveCommentCount: expectedActiveComments,
        expectedActiveItemKeys
      });
      if (result.status === "saved") {
        setPendingDeleteConfirmation(null);
        handleSaveSuccess(result);
      }
    } catch (err) {
      handleSaveError(err);
    } finally {
      setIsSaving(false);
    }
  }, [pendingDeleteConfirmation, executeRubricSaveRpc, handleSaveSuccess, handleSaveError]);

  const lastReportTotals = useMemo(
    () => (lastDeletionReport ? computeDeletionTotals(lastDeletionReport.checks) : null),
    [lastDeletionReport]
  );

  if (isLoadingAssignment || (!activeRubric && isLoadingCurrentRubric && !initialActiveRubricSnapshot)) {
    return (
      <Center h="100vh">
        <Spinner size="xl" />
      </Center>
    );
  }

  if (!assignmentDetails) {
    return <Alert status="error">Assignment not found.</Alert>;
  }

  return (
    <Flex ref={setRubricPageRootElement} w="100%" minW="0" direction="column" role="region" aria-label="Rubric Editor">
      <HStack w="100%" mt={2} mb={2} justifyContent="space-between" pr={2}>
        <VStack align="start">
          <Heading size="md">
            {assignmentDetails?.title ? `${assignmentDetails.title}: ` : ""}Handgrading Rubrics
          </Heading>
          <Text fontSize="sm" color="fg.muted">
            Configure each rubric using the rich yaml editor. The &quot;Grading Review&quot; rubric is what will be used
            to grade submissions. We suggest configuring this rubric so that students can see the rubric before they
            submit. If you choose to assign a self-review round, the students will be assigned to complete that rubric.
            The &quot;Meta Grading Review&quot; rubric can be used to have an internal review of the grading rubric, and
            would typically be configured to be hidden from students. Read more about the rubric structure in the{" "}
            <Link href="https://docs.pawtograder.com/staff/assignments/rubrics">staff documentation</Link>.
          </Text>
          <Button
            variant="surface"
            size="xs"
            disabled={isSaving || pendingDeleteConfirmation !== null}
            onClick={() => {
              if (assignmentDetails && activeReviewRound) {
                bumpEditorRevision(activeReviewRound);
                const existingId =
                  resolveExistingRubricIdForRound(assignmentDetails, activeReviewRound, allHydratedRubrics) ?? 0;
                const demoTemplate = createNewRubricTemplate(
                  assignment_id as string,
                  assignmentDetails.class_id,
                  activeReviewRound,
                  existingId
                );
                setActiveRubric(demoTemplate);
                setGuiEditorEpoch((e) => e + 1);
                setValue(YAML.stringify(HydratedRubricToYamlRubric(demoTemplate)));
                setStashedEditorStates((prev) => {
                  const newState = { ...prev };
                  if (activeReviewRound) delete newState[activeReviewRound];
                  return newState;
                });
                setHasUnsavedChanges(true);
                toaster.success({
                  title: "Demo Loaded",
                  description: "Demo rubric is loaded in the editor. Save to persist."
                });
              }
            }}
          >
            Load Demo Rubric
          </Button>
        </VStack>
      </HStack>
      {lastDeletionReport && lastReportTotals && !isReportBannerDismissed && !isReportDialogOpen && (
        <Alert
          status="info"
          variant="surface"
          closable
          onClose={() => setIsReportBannerDismissed(true)}
          title="Deleted applied rubric checks: follow-up report available"
          mb={2}
        >
          <HStack justify="space-between" align="center" flexWrap="wrap" gap={2} mt={1}>
            <Text fontSize="sm">
              Most recent deletion report: deleted {lastReportTotals.checkCount} applied rubric check
              {lastReportTotals.checkCount === 1 ? "" : "s"} (
              {lastReportTotals.commentCount > 0
                ? `${lastReportTotals.commentCount} comment${lastReportTotals.commentCount === 1 ? "" : "s"} across ${lastReportTotals.distinctSubmissionCount} submission${lastReportTotals.distinctSubmissionCount === 1 ? "" : "s"}`
                : `${lastReportTotals.bareRegradeCount} auto-resolved regrade request${lastReportTotals.bareRegradeCount === 1 ? "" : "s"}`}
              ).
            </Text>
            <Button size="xs" variant="outline" onClick={() => setIsReportDialogOpen(true)}>
              View Follow-Up Report
            </Button>
          </HStack>
        </Alert>
      )}
      <HStack
        role="tablist"
        aria-label="Review round"
        gap={0}
        borderBottom="1px solid"
        borderColor="border.subtle"
        mb={0}
        align="flex-end"
      >
        {REVIEW_ROUNDS_AVAILABLE.map((rr) => {
          if (!rr) return null;
          const isActive = activeReviewRound === rr;
          const label = rr
            .split("-")
            .map((w) => w[0].toUpperCase() + w.slice(1))
            .join(" ");
          // Plain <button> with role="tab" + manual onClick. We previously used Chakra's
          // Tabs.Root, but the underlying race wasn't Zag at all: the dirty-tab marker
          // "* (Unsaved Changes)" is appended to whichever tab is dirty, and that text
          // widens that tab between mousedown and mouseup of an adjacent-tab click. The
          // cursor then sits over a different tab at mouseup, so the browser doesn't
          // generate a click event. Owning the tab activation here and reserving the
          // dirty marker's width below (visibility: hidden when clean) keeps the layout
          // stable across the click sequence.
          return (
            <Button
              key={rr}
              role="tab"
              aria-selected={isActive}
              tabIndex={isActive ? 0 : -1}
              onClick={() => handleReviewRoundChange(rr)}
              variant="ghost"
              size="sm"
              borderRadius={0}
              fontWeight={isActive ? "semibold" : "normal"}
              color={isActive ? "fg" : "fg.muted"}
              borderBottom="2px solid"
              borderColor={isActive ? "border.emphasized" : "transparent"}
              mb="-1px"
              _hover={{ color: "fg" }}
            >
              {label}
              <Box
                as="span"
                ml={1}
                visibility={unsavedStatusPerTab[rr] ? "visible" : "hidden"}
                aria-hidden={!unsavedStatusPerTab[rr]}
              >
                * (Unsaved Changes)
              </Box>
            </Button>
          );
        })}
      </HStack>
      <VStack w="100%" h="100%" border="1px solid" borderColor={"border.subtle"}>
        <HStack pt={2} mt={0} bg="bg.subtle" w="100%" justifyContent="space-between" px={2}>
          <HStack gap={1}>
            <Button
              size="xs"
              variant={viewMode === "gui" ? "solid" : "ghost"}
              disabled={isSaving || pendingDeleteConfirmation !== null}
              onClick={() => handleViewModeChange("gui")}
            >
              GUI
            </Button>
            <Button
              size="xs"
              variant={viewMode === "source" ? "solid" : "ghost"}
              disabled={isSaving || pendingDeleteConfirmation !== null}
              onClick={() => handleViewModeChange("source")}
            >
              YAML source
            </Button>
          </HStack>
          <HStack>
            <PopConfirm
              triggerLabel="Reset rubric editor"
              confirmHeader="Reset Rubric Editor"
              confirmText={
                initialActiveRubricSnapshot
                  ? "Discard unsaved changes and reset this tab to the last saved rubric?"
                  : "Discard unsaved changes and reset this tab to an empty rubric?"
              }
              onConfirm={handleResetEditor}
              trigger={
                <Button
                  variant="ghost"
                  colorPalette="red"
                  size="xs"
                  disabled={isSaving || pendingDeleteConfirmation !== null}
                >
                  Reset
                </Button>
              }
            />
            <Button
              colorPalette="green"
              loadingText="Saving..."
              loading={isSaving}
              disabled={isSaving || pendingDeleteConfirmation !== null || !hasUnsavedChanges}
              onClick={async () => {
                try {
                  const yamlToSave = viewMode === "gui" ? flushPendingGuiSync() : value;
                  if (document.activeElement instanceof HTMLElement) {
                    document.activeElement.blur();
                  }
                  setIsSaving(true);
                  const result = await saveRubric(yamlToSave);
                  if (result.status === "saved") {
                    handleSaveSuccess(result);
                  }
                } catch (saveError) {
                  handleSaveError(saveError);
                } finally {
                  setIsSaving(false);
                }
              }}
            >
              Save
            </Button>
          </HStack>
        </HStack>
        <Flex w="100%" minW="0" flexGrow={1}>
          <Box w="100%" minW="0">
            <VStack w="100%" h="100%">
              {isLoadingCurrentRubric && !activeRubric && (
                <Center height="calc(100vh - 150px)" width="100%">
                  <Spinner size="xl" />
                </Center>
              )}
              {viewMode === "gui" && activeRubric && (
                <Box position="relative" w="100%" h="calc(100vh - 150px)">
                  <Box
                    w="100%"
                    h="100%"
                    overflowY="auto"
                    pointerEvents={isSaving || pendingDeleteConfirmation !== null ? "none" : undefined}
                    aria-busy={isSaving}
                    role="region"
                    aria-label="Rubric GUI"
                  >
                    <RubricGuiEditor
                      key={`${activeReviewRound}-${activeRubric.id}-${guiEditorEpoch}`}
                      ref={guiEditorRef}
                      rubric={activeRubric}
                      onCommit={handleGuiCommit}
                      onDraftActivity={handleGuiDraftActivity}
                      assignmentMaxPoints={assignmentMaxPoints}
                      autograderPoints={autograderPoints}
                      referenceContext={guiReferenceContext}
                      isGroupAssignment={assignmentIsGroup}
                    />
                  </Box>
                  {isSaving && (
                    <Center
                      position="absolute"
                      top={0}
                      left={0}
                      width="100%"
                      height="100%"
                      bg="bg.surface"
                      opacity={0.7}
                      zIndex={2}
                    >
                      <Spinner size="xl" />
                    </Center>
                  )}
                </Box>
              )}
              {viewMode === "gui" && !activeRubric && !isLoadingCurrentRubric && (
                <Center h="calc(100vh - 150px)" w="100%">
                  <VStack gap={3}>
                    <Text>No rubric configured for this review round.</Text>
                    <Button onClick={handleCreateNewRubric}>Create New Rubric</Button>
                  </VStack>
                </Center>
              )}
              {/* keep the editor mounted at all times when it is doing work, otherwise there will be a runtime error */}
              <Box
                position="relative"
                w="100%"
                h="calc(100vh - 150px)"
                display={viewMode === "source" ? "block" : "none"}
                role="region"
                aria-label="Rubric YAML Source"
              >
                <Editor
                  height="calc(100vh - 150px)"
                  width="100%"
                  defaultLanguage="yaml"
                  path={`rubric-${activeReviewRound || "new"}.yml`}
                  beforeMount={handleEditorWillMount}
                  onMount={(editor) => {
                    monacoEditorRef.current = editor;
                  }}
                  value={value}
                  theme={accessibleMonacoTheme(colorMode)}
                  onValidate={(markers) => {
                    // If the editor is empty, don't show schema validation errors.
                    // Schema errors for an empty document are not helpful.
                    if (value.trim() === "") {
                      setError(undefined);
                      setErrorMarkers([]);
                      return;
                    }

                    if (markers.length > 0) {
                      setError("YAML syntax error. Please fix the errors in the editor.");
                      setErrorMarkers(markers.map((m) => ({ message: m.message, startLineNumber: m.startLineNumber })));
                    } else {
                      setError(undefined);
                      setErrorMarkers([]);
                    }
                  }}
                  onChange={handleEditorChange}
                />

                {isLoadingCurrentRubric && !activeRubric && (
                  <Center
                    position="absolute"
                    top={0}
                    left={0}
                    width="100%"
                    height="100%"
                    bg="bg.surface"
                    opacity={0.7}
                    zIndex={1}
                  >
                    <Spinner size="xl" />
                  </Center>
                )}

                {isSaving && (
                  <Center
                    position="absolute"
                    top={0}
                    left={0}
                    width="100%"
                    height="100%"
                    bg="bg.surface"
                    opacity={0.7}
                    zIndex={2}
                  >
                    <Spinner size="xl" />
                  </Center>
                )}
              </Box>
            </VStack>
          </Box>
          <Box w="lg" h="calc(100vh - 100px)" overflowY="auto">
            <VStack align="stretch" gap={0} px={0}>
              {updatePaused && (
                <Alert variant="surface" position="sticky" top={0} zIndex={2}>
                  Preview paused while typing
                </Alert>
              )}
              {/* "Rejected", not "adjusted". The tree editor absolutizes and its banner says so;
                  source mode leaves the buffer alone and saveRubric throws NegativePointsError on
                  these same warnings, so the tree's wording promised a fix and then failed the
                  save on the unfixed value. The per-warning message is replaced rather than
                  reused for the same reason -- it is the tree's text. */}
              {pointsWarnings.length > 0 && viewMode === "source" && (
                <Alert status="warning" variant="surface" title="Negative points must be fixed before saving" mt={2}>
                  <VStack gap={1} align="stretch">
                    {pointsWarnings.map((w) => (
                      <Text key={w.path} fontSize="sm">
                        <Text as="span" fontFamily="mono" fontSize="xs" color="fg.muted">
                          {w.path}:{" "}
                        </Text>
                        {NEGATIVE_POINTS_REJECTED_MESSAGE}
                      </Text>
                    ))}
                    <Text fontSize="sm" color="fg.muted">
                      The preview on this page shows these values as positive. Your source is unchanged — that
                      difference is why the save is refused.
                    </Text>
                  </VStack>
                </Alert>
              )}

              {ineffectivePartModes.length > 0 && (
                <Alert
                  status="warning"
                  variant="surface"
                  title="Group grading modes on an individual assignment"
                  mt={2}
                >
                  <VStack gap={1} align="stretch">
                    {ineffectivePartModes.map((p) => (
                      <Text key={p.index} fontSize="sm">
                        This assignment isn&apos;t a group assignment, so {rubricPartModeLabel(p.mode)} has no effect on
                        part &ldquo;{p.name || `Part ${p.index + 1}`}&rdquo;: each submission has one student, who gets
                        all of the part&apos;s points exactly as with Standard.
                      </Text>
                    ))}
                    <Text fontSize="sm" color="fg.muted">
                      Switch {ineffectivePartModes.length === 1 ? "the part" : "these parts"} to Standard, or change the
                      assignment&apos;s group settings if it is meant to be a group assignment.
                    </Text>
                  </VStack>
                </Alert>
              )}

              {tooFewPlainChecksCriteria.length > 0 && (
                <Alert
                  status="warning"
                  variant="surface"
                  title="Required criteria an empty submission can't satisfy"
                  mt={2}
                  data-testid="rubric-annotation-only-required-warning"
                >
                  <VStack gap={1} align="stretch">
                    {tooFewPlainChecksCriteria.map((c) => (
                      <Text key={c.path} fontSize="sm">
                        &ldquo;{c.criterionName || `Criterion ${c.criterionIndex + 1}`}&rdquo; (in &ldquo;
                        {c.partName || `Part ${c.partIndex + 1}`}&rdquo;){" "}
                        {tooFewPlainChecksProblem(c.minChecks, c.plainChecks, c.totalChecks)}
                      </Text>
                    ))}
                    <Text fontSize="sm" color="fg.muted">
                      {TOO_FEW_PLAIN_CHECKS_REASON} Give each criterion at least as many plain checkboxes (not
                      annotations), such as &ldquo;Not attempted&rdquo; or &ldquo;Missing&rdquo;, as it requires. You
                      can still save this rubric.
                    </Text>
                  </VStack>
                </Alert>
              )}

              {missingNoSubmissionPenalty && (
                <Alert
                  status="warning"
                  variant="surface"
                  title="Empty submissions keep full credit on Deduct from total criteria"
                  mt={2}
                  data-testid="rubric-no-submission-penalty-nudge"
                >
                  <VStack gap={2} align="stretch">
                    <Text fontSize="sm">
                      {missingNoSubmissionPenalty.criteria.length === 1
                        ? `"${missingNoSubmissionPenalty.criteria[0].criterionName}" uses Deduct from total, so every submission starts`
                        : `${missingNoSubmissionPenalty.criteria.length} Deduct from total criteria start every submission`}{" "}
                      at full credit ({missingNoSubmissionPenalty.uncoveredPoints} points), including an empty one.
                      Unless a grader applies a deduction, an empty submission keeps those points, and no check in this
                      rubric can remove them all.
                    </Text>
                    <Text fontSize="sm" color="fg.muted">
                      Add a &ldquo;No submission&rdquo; penalty that graders apply to empty submissions. It is worth all{" "}
                      {missingNoSubmissionPenalty.penaltyPoints} points of Deduct from total credit in this rubric, so
                      applying it alone zeroes those criteria. It is a plain check (not an annotation), so it works when
                      there is no file to annotate.
                    </Text>
                    <Box>
                      <Button
                        size="xs"
                        variant="outline"
                        disabled={isSaving || pendingDeleteConfirmation !== null}
                        onClick={handleAddNoSubmissionPenalty}
                      >
                        Add &ldquo;No submission&rdquo; penalty ({missingNoSubmissionPenalty.penaltyPoints} pts)
                      </Button>
                    </Box>
                  </VStack>
                </Alert>
              )}

              {/* Points summary for autograder vs grading rubric vs assignment total */}
              {activeReviewRound === "grading-review" && (
                <Box
                  role="region"
                  border="1px solid"
                  borderColor="border.subtle"
                  aria-label="Grading Rubric Points Summary"
                  mt={2}
                  mb={4}
                  p={3}
                  borderRadius="md"
                  bg={
                    gradingRubricBreakdown?.assignToStudentUnbalanced ? "bg.warning" : addsUp ? "bg.info" : "bg.warning"
                  }
                >
                  <Heading size="sm" mb={1}>
                    Grading Rubric Points Summary
                  </Heading>
                  <Text fontSize="sm" color="fg.muted">
                    The assignment&apos;s max points is set to {assignmentMaxPoints}, and the autograder is currently
                    configured to award up to {autograderPoints} points, and the grading rubric is configured to award{" "}
                    {gradingRubricPoints} points per student. {addsUp && <Icon as={FaCheck} color="fg.success" />}
                  </Text>
                  {gradingRubricBreakdown &&
                    (gradingRubricBreakdown.individual > 0 ||
                      gradingRubricBreakdown.assignToStudentParts.length > 0) && (
                      <Text fontSize="xs" mt={1} color="fg.muted">
                        Per-student total breakdown: {gradingRubricBreakdown.standard} from shared parts
                        {gradingRubricBreakdown.individual > 0 &&
                          ` + ${gradingRubricBreakdown.individual} from individual-grading parts (each student earns independently)`}
                        {gradingRubricBreakdown.assignToStudentParts.length > 0 &&
                          (assignmentIsGroup
                            ? ` + up to ${gradingRubricBreakdown.assignToStudentPerStudent} from assign-to-student parts (assuming each student is assigned at most one of the ${gradingRubricBreakdown.assignToStudentParts.length} such part${gradingRubricBreakdown.assignToStudentParts.length === 1 ? "" : "s"}, ${gradingRubricBreakdown.assignToStudentTotal} points total distributed across the group)`
                            : ` + ${gradingRubricBreakdown.assignToStudentPerStudent} from assign-to-student parts (this is not a group assignment, so the one student receives all ${gradingRubricBreakdown.assignToStudentParts.length === 1 ? "of it" : `${gradingRubricBreakdown.assignToStudentParts.length} parts`})`)}
                        .
                      </Text>
                    )}
                  {gradingRubricBreakdown?.assignToStudentUnbalanced && (
                    <Alert status="warning" variant="surface" mt={2} title="Assign-to-student parts are unbalanced">
                      <Text fontSize="sm">
                        Multiple <code>is_assign_to_student</code> parts have different point totals, so students will
                        have different maxes depending on which part they receive (
                        {gradingRubricBreakdown.assignToStudentParts.map((p) => `${p.name}: ${p.max}`).join(", ")}
                        ). Rebalance them so every student is graded against the same max.
                      </Text>
                    </Alert>
                  )}
                  {isCapped && (
                    <Text fontSize="sm" mt={1} color="fg.muted">
                      Score capping is enabled. Manual grading can be used as a fallback when autograder fails, with the
                      final score capped to {assignmentMaxPoints} points.
                    </Text>
                  )}
                  {!addsUp && gradingRubricPoints !== undefined && !isCapped && (
                    <Text fontSize="sm" mt={1}>
                      These do not add up to the assignment max points.{" "}
                      {gradingRubricPoints < assignmentMaxPoints - autograderPoints
                        ? `Update the autograder to award +${assignmentMaxPoints - autograderPoints - gradingRubricPoints} points.`
                        : `Update the grading rubric to remove ${Math.abs(assignmentMaxPoints - autograderPoints - gradingRubricPoints)} points.`}
                    </Text>
                  )}
                  {!addsUp && gradingRubricPoints !== undefined && isCapped && (
                    <Text fontSize="sm" mt={1}>
                      The maximum of autograder points ({autograderPoints}) and rubric points ({gradingRubricPoints})
                      exceeds the assignment total ({assignmentMaxPoints}). Consider reducing one or both to fit within
                      the cap.
                    </Text>
                  )}
                </Box>
              )}

              {isLoadingCurrentRubric && !rubricForSidebar && (
                <Center h="100%">
                  {" "}
                  <Spinner />{" "}
                </Center>
              )}

              {!isLoadingCurrentRubric && !error && !rubricForSidebar && activeReviewRound && (
                <Center h="100%">
                  <VStack>
                    <Text>No rubric configured for {activeReviewRound}.</Text>
                    <Text fontSize="sm">Load a demo template or start typing in the editor to see a preview.</Text>
                  </VStack>
                </Center>
              )}

              {!error && rubricForSidebar && (
                <PreviewRubricProvider rubricData={rubricForSidebar}>
                  <VStack gap={4} align="stretch">
                    <MemoizedRubricSidebar rubricId={rubricForSidebar.id} />
                  </VStack>
                </PreviewRubricProvider>
              )}
              {error && (
                <Box
                  border="1px solid"
                  borderColor="border.error"
                  borderRadius="md"
                  bg="bg.surface"
                  mt={2}
                  mb={4}
                  p={4}
                  display="flex"
                  flexDirection="column"
                >
                  <Heading size="sm" color="fg.error" mb={2}>
                    YAML Error
                  </Heading>
                  <Text color="fg.error" mb={2}>
                    {error}
                  </Text>
                  {errorMarkers.length > 0 && (
                    <List.Root>
                      {errorMarkers.map((marker, index) => (
                        <List.Item key={index}>
                          <Text color="fg.error" fontSize="sm">
                            Line {marker.startLineNumber}: {marker.message}
                          </Text>
                        </List.Item>
                      ))}
                    </List.Root>
                  )}
                </Box>
              )}
            </VStack>
          </Box>
        </Flex>
      </VStack>
      <ConfirmRubricCheckDeleteDialog
        open={pendingDeleteConfirmation !== null}
        preview={pendingDeleteConfirmation?.preview ?? null}
        courseId={assignmentDetails.class_id}
        assignmentId={assignment_id}
        isSubmitting={isSaving}
        isRefreshing={isRefreshingDeletePreview}
        staleNotice={pendingDeleteConfirmation?.staleNotice}
        onRefresh={handleRefreshDeletePreview}
        onCancel={() => setPendingDeleteConfirmation(null)}
        onConfirm={handleConfirmDeleteAndSave}
      />
      <DeletedChecksReportDialog
        open={isReportDialogOpen && lastDeletionReport !== null}
        report={lastDeletionReport}
        courseId={assignmentDetails.class_id}
        assignmentId={assignment_id}
        assignmentTitle={assignmentDetails.title ?? undefined}
        onClose={() => setIsReportDialogOpen(false)}
      />
    </Flex>
  );
}

const defaultRubric = `
name: Demo Rubric
description: Edit or delete this rubric to create your own.
parts:
  - description: >
      We might even include a complete description of the part of the assignment
      here, you get markdown, you even get $\LaTeX$ basically everywhere!
    name: Question 1
    criteria:
      - description: Overall conformance to our course [style
          guide](https://neu-se.github.io/CS4530-Spring-2024/policies/style/).
          All of these checks happen to be "annotations," which means they are
          applied directly to line(s) of code. Scoring is **negative** which
          means each check deducts points from the total points for this
          criteria.
        is_additive: false
        name: Design rules
        total_points: 15
        checks:
          - name: Non-compliant name
            description: All new names (e.g. for local variables, methods, and properties)
              follow the naming conventions defined in our style guide (Max 6
              annotations per-submission, comment required)
            is_annotation: true
            is_required: false
            is_comment_required: true
            max_annotations: 6
            points: 2
            student_visibility: if_applied
          - name: Missing documentation
            description: Max 10 annotations per-submission. Comment optional.
            is_annotation: true
            is_required: false
            is_comment_required: false
            max_annotations: 10
            points: 2
            student_visibility: if_released
          - name: Internal grader note
            description: Flag for meta-grader review - never visible to students
            is_annotation: true
            is_required: false
            is_comment_required: true
            max_annotations: 1
            points: 0
            student_visibility: never
      - description: This is an example of a criteria that has multiple checks, and only
          one can be selected.
        is_additive: true
        name: Overall design quality
        total_points: 10
        max_checks_per_submission: 1
        min_checks_per_submission: 1
        checks:
          - name: It's the best
            description: This is *great* and has low coupling and high cohesion, something
              something objects.
            is_annotation: false
            is_required: false
            is_comment_required: false
            max_annotations: 1
            points: 10
            student_visibility: always
          - name: It's mediocre
            description: Something's not quite right, the grader has added comments to
              explain
            is_annotation: false
            is_required: false
            is_comment_required: true
            max_annotations: 1
            points: 5
            student_visibility: always
      - description: This is award-per-check scoring with multiple checks. Each check
          has multiple options. Graders must select one option for each check.
        is_additive: true
        name: Test case quality
        total_points: 10
        checks:
          - name: Submission-level check, select one option
            description: This check demonstrates having an "option". The grader selects the
              option from this sidebar. This check is required.
            file: src/test/java/com/pawtograder/example/java/EntrypointTest.java
            is_annotation: false
            is_required: true
            is_comment_required: false
            points: 4
            student_visibility: if_applied
            data:
              options:
                - label: Satisfactory
                  points: 10
                - label: Marginal
                  points: 5
                - label: Unacceptable
                  points: 0
          - name: File-level check, select one option
            description: This check demonstrates having an "option". The grader selects the
              option by marking a line. This check is required.
            file: src/test/java/com/pawtograder/example/java/EntrypointTest.java
            is_annotation: true
            is_required: true
            is_comment_required: false
            max_annotations: 1
            points: 4
            student_visibility: if_applied
            data:
              options:
                - label: Satisfactory
                  points: 10
                - label: Marginal
                  points: 5
                - label: Unacceptable
                  points: 0
  - name: Part 2
    description: This is another part/question. You might assign grading per-part,
      and we'll track what's been done and what hasn't.
    criteria:
      - name: A big criteria with checkboxes, positive scoring
        description: Some use-cases might call for having graders tick boxes to add
          points. This will require at least 2 and at most 4 boxes to be ticked.
        is_additive: true
        total_points: 10
        max_checks_per_submission: 4
        min_checks_per_submission: 2
        checks:
          - name: Some option 1
            description: This might be useful for $O(n^2)$ having more details describing
              the attribute
            is_annotation: false
            is_required: false
            is_comment_required: true
            points: 2
            student_visibility: always
          - name: Some option 2
            is_annotation: false
            is_required: false
            is_comment_required: true
            points: 2
            student_visibility: always
          - name: Some option 3
            is_annotation: false
            is_required: false
            is_comment_required: true
            points: 2
            student_visibility: if_released
          - name: Some option 4
            is_annotation: false
            is_required: false
            is_comment_required: true
            points: 2
            student_visibility: if_applied
          - name: Some option 5
            is_annotation: false
            is_required: false
            is_comment_required: true
            points: 2
            student_visibility: if_applied
          - name: Some option 6
            is_annotation: false
            is_required: false
            is_comment_required: true
            points: 2
            student_visibility: if_applied
      - description: Some use-cases might call for having graders tick boxes to deduct
          points. This will require at least 2 and at most 4 boxes to be ticked.
        is_additive: false
        name: A big criteria with checkboxes, NEGATIVE scoring
        total_points: 10
        max_checks_per_submission: 4
        min_checks_per_submission: 2
        checks:
          - name: Some option 1
            description: This might be useful for $O(n^2)$ having more details describing
              the attribute
            is_annotation: false
            is_required: false
            is_comment_required: true
            points: 2
            student_visibility: always
          - name: Some option 2
            is_annotation: false
            is_required: false
            is_comment_required: true
            points: 2
            student_visibility: if_released
          - name: Some option 3
            is_annotation: false
            is_required: false
            is_comment_required: true
            points: 2
            student_visibility: if_applied
          - name: Some option 4
            is_annotation: false
            is_required: false
            is_comment_required: true
            points: 2
            student_visibility: if_applied
          - name: Some option 5
            is_annotation: false
            is_required: false
            is_comment_required: true
            points: 2
            student_visibility: if_applied
          - name: Some option 6
            is_annotation: false
            is_required: false
            is_comment_required: true
            points: 2
            student_visibility: if_applied
      - description: This is an example of penalty-only scoring. Students start at 0 points
          and can only lose points (down to -total_points). No positive points are ever
          awarded. This is useful for pure-penalty grading schemes.
        is_additive: false
        is_deduction_only: true
        name: Penalty-only deductions
        total_points: 20
        checks:
          - name: Late submission
            description: Deduct points for late submissions
            is_annotation: false
            is_required: false
            is_comment_required: false
            points: 5
            student_visibility: always
          - name: Missing required file
            description: Deduct points if required files are missing
            is_annotation: false
            is_required: false
            is_comment_required: true
            points: 10
            student_visibility: always
          - name: Code quality violation
            description: Deduct points for code quality issues
            is_annotation: true
            is_required: false
            is_comment_required: true
            max_annotations: 5
            points: 2
            student_visibility: if_applied
is_private: false
`;
