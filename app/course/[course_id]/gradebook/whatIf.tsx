import Markdown from "@/components/ui/markdown";
import { REPORT_BLOCK_ATTRIBUTE, ReportBlock } from "@/components/bugReport/ReportBlock";
import { ScalePill, TonePill } from "@/components/gradebook/TonePill";
import { Tooltip } from "@/components/ui/tooltip";
import { useClassProfiles } from "@/hooks/useClassProfiles";
import { useCourseFeature, useGradebookWhatIfFeatureEnabled } from "@/hooks/useCourseFeatures";
import { COURSE_FEATURES } from "@/lib/courseFeatures";
import { databaseLayout, isHeaderGroup, legacySlugLayout, topicLayout } from "@/lib/gradebookColumnGroups";
import {
  columnScaleOrNull,
  isColumnClosed,
  resolveScaleEntry,
  type GradebookColumnScaleV1
} from "@/lib/gradebookGradingPolicy";
import {
  buildTopicMatrix,
  cleanGroupName,
  collapsedRollupFor,
  isDiscreteScale,
  scaleForColumn,
  shortGroupLabel,
  summarizeStatusCounts,
  TONE_PALETTE
} from "@/lib/gradebookPolicyDisplay";
import {
  useGradebookColumn,
  useGradebookColumnGroups,
  useGradebookColumns,
  useGradebookGradingPolicy,
  useGradebookTopics,
  useGradebookColumnStudent,
  useGradebookController,
  useAssignmentIdsForColumn,
  useLinkToAssignment,
  useSubmissionIDForColumn
} from "@/hooks/useGradebook";
import { StudentSubmissionFeedbackProvider, useAssignmentFeedbackSummary } from "@/hooks/useStudentSubmissionFeedback";
import {
  activeSubmissionHref,
  AssignmentFeedbackSummary,
  displayedScoreIsActiveSubmissions,
  otherSubmissionAdjective,
  priorGradedSubmissionMessage,
  submissionHref
} from "@/lib/studentSubmissionFeedback";
import {
  GradebookWhatIfProvider,
  IncompleteValuesAdvice,
  useGradebookWhatIf,
  useWhatIfGrade
} from "@/hooks/useGradebookWhatIf";
import { resolveDisplayedIncompleteValues } from "@/lib/gradebookWhatIfIncompleteValues";
import { GradebookColumn } from "@/utils/supabase/DatabaseTypes";
import {
  Accordion,
  Badge,
  Box,
  Button,
  Card,
  chakra,
  Flex,
  Float,
  Heading,
  HStack,
  Icon,
  IconButton,
  Input,
  Link,
  Text,
  VStack
} from "@chakra-ui/react";

import { SpokenValue } from "@/components/ui/spoken-value";
import pluralize from "pluralize";
import type { CSSProperties, MouseEvent, ReactNode } from "react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";

// Module-stable style — `<Markdown>` is `memo`-wrapped (see
// `components/ui/markdown.tsx`); inline literals defeat it.
const COLUMN_DESCRIPTION_STYLE: CSSProperties = { fontSize: "0.8rem" };
import { FaExclamationTriangle, FaMagic } from "react-icons/fa";
import { FaPencil } from "react-icons/fa6";
import { LuChevronDown, LuChevronRight, LuExternalLink, LuHistory, LuInfo, LuMessageSquareText } from "react-icons/lu";
import { StudentGradeLadder } from "./StudentGradeLadder";
import { ResetSimulationButton, StudentModifiersBar } from "./StudentModifiersBar";
import { StudentStandingStrip } from "./StudentStandingStrip";
import { StudentTopicMatrix } from "./StudentTopicMatrix";
import { StudentColumnValue } from "./studentColumnValue";
import { StudentGradebookProvider, useStudentGradebook } from "./studentGradebookContext";

/**
 * Two decimal places, the same as the instructor gradebook's default render (`round(score, 2)`),
 * so a computed average reads 85.33 rather than 85.33333333333333.
 */
function roundScoreForDisplay(score: number): number {
  return Math.round(score * 100) / 100;
}

/**
 * Label-aware What-If: a column with a short scale ("Met | Not met", "Verified | Follow-up |
 * Unmet") is simulated by picking a label, not by typing its number. A group of pressed-state
 * buttons, so every option is reachable by Tab and announced with its state.
 */
function ScaleWhatIfEditor({
  column,
  scale,
  current,
  onPick,
  onClear,
  onClose
}: {
  column: GradebookColumn;
  scale: GradebookColumnScaleV1;
  current: number | null | undefined;
  onPick: (value: number) => void;
  onClear: () => void;
  /** `restoreFocus` is false when focus already moved elsewhere. */
  onClose: (restoreFocus: boolean) => void;
}) {
  const groupRef = useRef<HTMLDivElement>(null);
  const selected = current === null || current === undefined ? null : resolveScaleEntry(scale, current);
  const focusValue = selected?.value ?? scale.entries[0].value;
  return (
    <VStack align="end" gap={1}>
      <HStack
        ref={groupRef}
        role="group"
        aria-label={`Hypothetical result for ${column.name}`}
        gap={1}
        flexWrap="wrap"
        justifyContent="flex-end"
        // Prevent Safari/WebKit mousedown on buttons (which don't focus buttons on click) from
        // firing blur with relatedTarget=null and unmounting the picker before onClick runs.
        onMouseDown={(e) => e.preventDefault()}
        onKeyDown={(e) => {
          if (e.key === "Escape") {
            e.preventDefault();
            onClose(true);
          }
        }}
        onBlur={(e) => {
          if (!groupRef.current?.contains(e.relatedTarget as Node | null)) onClose(false);
        }}
      >
        {scale.entries.map((entry) => {
          const isSelected = selected?.value === entry.value;
          return (
            <Button
              key={entry.value}
              size="2xs"
              variant={isSelected ? "solid" : "outline"}
              colorPalette={isSelected ? TONE_PALETTE[entry.tone] : "gray"}
              aria-pressed={isSelected}
              autoFocus={entry.value === focusValue}
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => onPick(entry.value)}
            >
              {entry.label}
            </Button>
          );
        })}
        <Button size="2xs" variant="ghost" onMouseDown={(e) => e.preventDefault()} onClick={onClear}>
          Clear
        </Button>
      </HStack>
      <Text fontSize="xs" color="fg.muted">
        What if? Pick a result to simulate your grade.
      </Text>
    </VStack>
  );
}

/**
 * The score part of a grade card: a scale label as a pill, or the render expression's output,
 * with the raw score after it unless the column hides its maximum (`show_max_score`), and an
 * inline "What If" editor when enabled. Never wraps: a long column name wraps instead.
 */
function WhatIfScoreCell({
  column,
  private_profile_id,
  isEditing,
  setIsEditing,
  whatIfEnabled,
  feedback
}: {
  column: GradebookColumn;
  private_profile_id: string;
  isEditing: boolean;
  setIsEditing: (isEditing: boolean) => void;
  whatIfEnabled: boolean;
  feedback?: AssignmentFeedbackSummary;
}) {
  const renderer = useGradebookController().getRendererForColumn(column.id);
  const studentGrade = useGradebookColumnStudent(column.id, private_profile_id);
  const whatIfVal = useWhatIfGrade(column.id);
  const whatIfController = useGradebookWhatIf();
  const score = studentGrade?.score_override ?? studentGrade?.score;
  const submissionStatus = useSubmissionIDForColumn(column.id, private_profile_id);
  const scale = useMemo(() => scaleForColumn(column), [column]);
  const modifiedColumnsRef = useRef(new Set<number>());
  // Editing is user-initiated, so the autoFocus move is legitimate (WCAG 3.2.1);
  // when the editor closes, focus returns to the edit button that opened it.
  const editButtonId = `whatif-edit-${column.id}`;
  const stopEditing = () => {
    setIsEditing(false);
    modifiedColumnsRef.current.clear();
  };
  const closeEditor = () => {
    stopEditing();
    requestAnimationFrame(() => document.getElementById(editButtonId)?.focus());
  };
  const isExcused = studentGrade?.is_excused === true;
  const isShowingWhatIf =
    whatIfEnabled &&
    !isExcused &&
    studentGrade?.score_override == null &&
    whatIfVal?.what_if !== undefined &&
    whatIfVal?.what_if !== null &&
    whatIfVal?.what_if !== score;
  const storedScale = columnScaleOrNull(column.scale);
  if (isEditing && whatIfEnabled && !isExcused) {
    if (isDiscreteScale(storedScale, column.max_score)) {
      return (
        <ReportBlock as="div">
          <ScaleWhatIfEditor
            column={column}
            scale={storedScale}
            current={isShowingWhatIf ? whatIfVal?.what_if : score}
            onPick={(value) => {
              if (value === score) whatIfController.clearGrade(column.id);
              else whatIfController.setWhatIfGrade(column.id, value, null);
              closeEditor();
            }}
            onClear={() => {
              whatIfController.clearGrade(column.id);
              closeEditor();
            }}
            onClose={(restoreFocus) => (restoreFocus ? closeEditor() : stopEditing())}
          />
        </ReportBlock>
      );
    }
    return (
      <Box display="flex" flexDirection="column" alignItems="center">
        <ReportBlock>
          <Input
            minW="5em"
            autoFocus
            type="number"
            step="any"
            aria-label={`Hypothetical grade for ${column.name}`}
            value={whatIfVal?.what_if === undefined ? "" : whatIfVal.what_if}
            onChange={(e) => {
              const v = e.target.value === "" ? undefined : Number(e.target.value.trim());
              if (v !== undefined) {
                whatIfController.setWhatIfGrade(column.id, v, null);
                modifiedColumnsRef.current.add(column.id);
              } else {
                whatIfController.clearGrade(column.id);
                modifiedColumnsRef.current.delete(column.id);
              }
            }}
            // Blur means focus already moved elsewhere, so close without stealing it back.
            onBlur={stopEditing}
            onKeyDown={(e) => {
              if (e.key === "Enter" || e.key === "Escape") {
                e.preventDefault();
                closeEditor();
              }
            }}
          />
        </ReportBlock>
        <Text color="fg.muted">What If?</Text>
        <Text fontSize="sm" color="fg.muted" maxW="xs">
          Simulate your grade based on a hypothetical grade for this item.
        </Text>
      </Box>
    );
  }
  const max_score = column.max_score ?? 100;
  // The instructor can hide the maximum: a categorical column then shows only its label.
  const showMaxPreference = column.show_max_score !== false;
  // `hasNumericScore` tracks whether `scoreToShow` is a real point value rather
  // than a status word. The two are rendered very differently: only a number
  // takes the "/max" suffix, and only a number is spoken as "N of M points"
  // (issue #915 — every status used to pick up the suffix, so a submitted-but-
  // ungraded item rendered "Submitted/100" and announced "Submitted slash 100").
  let scoreToShow: string | number = "N/A";
  let rawScore: number | null = null;
  let hasNumericScore = false;
  if (score !== null && score !== undefined) {
    rawScore = score;
    scoreToShow = roundScoreForDisplay(score);
    hasNumericScore = true;
  } else if (submissionStatus.status === "no-submission") {
    scoreToShow = "Not Submitted";
  } else if (submissionStatus.status === "found") {
    scoreToShow = "Submitted";
  } else if (studentGrade?.is_missing) {
    scoreToShow = "Missing";
  } else if (studentGrade?.is_excused) {
    scoreToShow = "Excused";
  } else if (!studentGrade?.released) {
    scoreToShow = "In Progress";
  }
  if (isShowingWhatIf) {
    rawScore = whatIfVal?.what_if ?? 0;
    scoreToShow = roundScoreForDisplay(rawScore);
    hasNumericScore = true;
  }
  const scaleEntry = hasNumericScore && rawScore !== null ? resolveScaleEntry(scale, rawScore) : null;
  const hasMax = column.max_score != null && showMaxPreference;
  const showMaxScore = hasNumericScore && hasMax;
  const priorGradedMessage = feedback
    ? priorGradedSubmissionMessage(feedback, {
        scoreIsActiveSubmissions: displayedScoreIsActiveSubmissions({
          showingWhatIf: isShowingWhatIf,
          showingOverride: studentGrade?.score_override != null,
          showingNumericScore: studentGrade?.score != null,
          dependsOnOtherColumns: dependsOnGradebookColumns(column)
        })
      })
    : null;
  // Screen readers get the value in words. "5/100" is at best ambiguous read as
  // "5 slash 100"; a status word paired with a max is actively wrong, so the max
  // moves to a "worth N points" clause where it is still available but no longer
  // reads as a fraction of a score the student does not have.
  let spokenScore: string;
  if (hasNumericScore) {
    spokenScore = hasMax ? `${scoreToShow} of ${column.max_score} points` : `${scoreToShow} points`;
  } else {
    spokenScore = hasMax ? `${scoreToShow}, worth ${column.max_score} points` : `${scoreToShow}`;
  }
  // A label (scale or non-empty render expression output) is the value; the raw score follows in
  // parentheses, or is left out when the column hides its maximum.
  const renderedExprValue =
    !scaleEntry && column.render_expression
      ? renderer(
          isShowingWhatIf
            ? {
                score: whatIfVal?.what_if ?? null,
                score_override: null,
                is_missing: false,
                is_excused: false,
                is_droppable: false,
                released: false,
                max_score: max_score
              }
            : studentGrade
              ? { ...studentGrade, max_score }
              : {
                  score: null,
                  score_override: null,
                  is_missing: false,
                  is_excused: false,
                  is_droppable: false,
                  released: false,
                  max_score: max_score
                }
        )
      : null;
  const hasRenderedText =
    renderedExprValue !== null &&
    renderedExprValue !== undefined &&
    (typeof renderedExprValue !== "string" || renderedExprValue.trim() !== "");
  const hasLabel = scaleEntry !== null || hasRenderedText;
  const showRawScore = !hasLabel || !hasNumericScore || showMaxPreference;
  return (
    <HStack gap={1} pr={2} flexWrap="nowrap" justifyContent="flex-end" flexShrink={0}>
      {studentGrade?.score_override != null && studentGrade?.released && (
        <Tooltip
          content={`This value is overridden by an instructor, and does not reflect the calculated value. If you have a concern, please contact the instructor.${studentGrade?.score_override_note ? ` Note from instructor: ${studentGrade.score_override_note}` : ""}`}
        >
          <Float placement="top-end" offset={2}>
            <Icon as={FaPencil} color="fg.warning" size="xs" />
          </Float>
        </Tooltip>
      )}
      {priorGradedMessage && (
        // The gradebook score is the active submission's. When another submission was graded, its
        // score is one hover (or focus) away so a resubmission does not hide it. The message holds
        // that score, and grades are kept out of bug reports structurally, so both the button
        // (whose aria-label carries it) and the tooltip text are blocked. The text gets its own
        // marker because tooltip content renders beside the button, or in a portal, not inside it.
        <Tooltip content={<ReportBlock>{priorGradedMessage}</ReportBlock>} showArrow>
          <IconButton
            {...{ [REPORT_BLOCK_ATTRIBUTE]: "" }}
            aria-label={priorGradedMessage}
            size="2xs"
            variant="ghost"
            colorPalette="blue"
            mr={1}
            data-testid={`prior-graded-indicator-${column.id}`}
          >
            <Icon as={LuHistory} aria-hidden="true" />
          </IconButton>
        </Tooltip>
      )}
      {scaleEntry ? (
        <ReportBlock>
          <ScalePill
            entry={scaleEntry}
            title={showRawScore ? undefined : spokenScore}
            boxShadow={isShowingWhatIf ? "0 0 0 2px var(--chakra-colors-blue-solid)" : undefined}
          />
        </ReportBlock>
      ) : (
        hasRenderedText && (
          <Box pr={1} flexShrink={0}>
            <ReportBlock>
              <Text fontSize="sm" whiteSpace="nowrap">
                {" "}
                {renderedExprValue}
              </Text>
            </ReportBlock>
          </Box>
        )
      )}
      {showRawScore && (
        <>
          {/* Punctuation that only groups the label with the raw score visually — spoken it is
              just "left paren" noise, and the SpokenValue below already reads the score as a
              phrase. */}
          {hasLabel && <chakra.span aria-hidden="true">(</chakra.span>}
          <ReportBlock>
            <Text fontSize={hasLabel ? "xs" : "sm"} whiteSpace="nowrap" color={hasLabel ? "fg.muted" : undefined}>
              <SpokenValue spoken={spokenScore}>
                {scoreToShow}
                {showMaxScore && `/${column.max_score}`}
              </SpokenValue>
            </Text>
          </ReportBlock>
          {hasLabel && <chakra.span aria-hidden="true">)</chakra.span>}
        </>
      )}
      {whatIfEnabled && canEditColumn(column) && !isExcused && (
        // Keyboard path into what-if editing (WCAG 2.1.1): the card-level click
        // handler is a pointer convenience; this button is the operable control.
        <IconButton
          id={editButtonId}
          aria-label={`Edit hypothetical grade for ${column.name}`}
          size="2xs"
          variant="ghost"
          ml={1}
          onClick={() => setIsEditing(true)}
        >
          <Icon as={FaMagic} aria-hidden="true" />
        </IconButton>
      )}
    </HStack>
  );
}

function canEditColumn(column: GradebookColumn) {
  return !dependsOnGradebookColumns(column);
}

/** Whether a column is calculated from other gradebook columns. */
function dependsOnGradebookColumns(column: GradebookColumn) {
  const deps = column.dependencies;
  return Boolean(
    deps &&
      typeof deps === "object" &&
      "gradebook_columns" in deps &&
      Array.isArray((deps as { gradebook_columns?: number[] }).gradebook_columns) &&
      (deps as { gradebook_columns?: number[] }).gradebook_columns!.length > 0
  );
}

/**
 * Why a computed value is not final. Mid-semester most computed columns still wait on items that
 * are simply not graded yet: that is a projection, shown as a calm note with how much is in. A
 * warning is kept for what will not fix itself: an item marked missing, or one that is closed
 * with no score.
 */
function IncompleteValuesNote({
  incompleteValues,
  column_id,
  private_profile_id
}: {
  incompleteValues: IncompleteValuesAdvice;
  column_id: number;
  private_profile_id: string;
}) {
  const controller = useGradebookController();
  const column = useGradebookColumn(column_id);
  const columnsBySlug = useMemo(() => {
    const map = new Map<string, GradebookColumn>();
    for (const col of controller.columns) if (col.slug) map.set(col.slug, col);
    return map;
  }, [controller.columns]);
  const nameOf = useCallback((slug: string) => columnsBySlug.get(slug)?.name ?? slug, [columnsBySlug]);
  // The recalculation records any blank dependency as "missing". A blank in a column that is still
  // open, and not marked missing for this student, is an item nobody has graded yet: a projection.
  const recordedMissing = [...new Set(incompleteValues.missing?.gradebook_columns ?? [])];
  const notYetGraded = (slug: string) => {
    const dep = columnsBySlug.get(slug);
    if (!dep || isColumnClosed(dep)) return false;
    const cell = controller.getGradebookColumnStudent(dep.id, private_profile_id);
    return cell?.is_missing !== true;
  };
  const missing = recordedMissing.filter((slug) => !notYetGraded(slug));
  const missingSet = new Set(missing);
  const pending = [
    ...new Set([...(incompleteValues.not_released?.gradebook_columns ?? []), ...recordedMissing.filter(notYetGraded)])
  ].filter((slug) => !missingSet.has(slug));

  // The direct, required dependencies: an optional one never makes the value incomplete.
  const dependencyIds = (column.dependencies as { gradebook_columns?: number[] } | null)?.gradebook_columns ?? [];
  const required = dependencyIds
    .map((id) => controller.columns.find((c) => c.id === id))
    .filter((c): c is GradebookColumn => !!c && c.optional_for_completeness !== true);
  const pendingSet = new Set(pending);
  const pendingDirect = required.filter((c) => pendingSet.has(c.slug)).length;
  const closedBlank = pending.filter((slug) => {
    const dep = columnsBySlug.get(slug);
    return dep ? isColumnClosed(dep) : false;
  });
  const isWarning = missing.length > 0 || closedBlank.length > 0;
  if (missing.length === 0 && pending.length === 0) return null;

  const title = isWarning
    ? `Incomplete: ${missing.length + closedBlank.length} missing`
    : required.length > 0 && pendingDirect > 0
      ? `Projected (${required.length - pendingDirect}/${required.length} graded)`
      : `Projected (${pending.length} not yet graded)`;
  const stillPending = pending.filter((slug) => !closedBlank.includes(slug));

  return (
    <Accordion.Root collapsible defaultValue={[]} mt={1}>
      <Accordion.Item value="incomplete-values" borderBottomWidth={0}>
        <Accordion.ItemTrigger
          bg={isWarning ? "bg.warning" : "bg.subtle"}
          borderRadius="md"
          py={0.5}
          px={2}
          cursor="pointer"
        >
          <HStack gap={2} justifyContent="space-between" w="100%">
            <HStack gap={2}>
              <Icon
                fontSize="sm"
                as={isWarning ? FaExclamationTriangle : LuInfo}
                color={isWarning ? "orange.fg" : "fg.muted"}
                aria-hidden="true"
              />
              <Text fontSize="xs" color={isWarning ? "orange.fg" : "fg.muted"} fontWeight="medium">
                {title}
              </Text>
            </HStack>
            <Accordion.ItemIndicator>
              <Icon as={LuChevronDown} />
            </Accordion.ItemIndicator>
          </HStack>
        </Accordion.ItemTrigger>
        <Accordion.ItemContent>
          <Accordion.ItemBody px={2} py={1.5}>
            <VStack align="start" gap={1} fontSize="sm">
              <Text>
                {isWarning
                  ? "This value counts some items as missing. It will not change on its own."
                  : "This value is a projection from what has been graded so far. It will change as these are graded:"}
              </Text>
              {missing.length > 0 && <Text>Missing: {missing.map(nameOf).join(", ")}</Text>}
              {closedBlank.length > 0 && <Text>Closed with no score: {closedBlank.map(nameOf).join(", ")}</Text>}
              {stillPending.length > 0 && (
                <Text color="fg.muted">Not graded yet: {stillPending.map(nameOf).join(", ")}</Text>
              )}
            </VStack>
          </Accordion.ItemBody>
        </Accordion.ItemContent>
      </Accordion.Item>
    </Accordion.Root>
  );
}

export default function WhatIfPage() {
  const { private_profile_id } = useClassProfiles();
  const whatIfEnabled = useGradebookWhatIfFeatureEnabled();
  return (
    <GradebookWhatIfProvider private_profile_id={private_profile_id}>
      <WhatIf private_profile_id={private_profile_id} whatIfEnabled={whatIfEnabled} />
    </GradebookWhatIfProvider>
  );
}

function GradebookCard({
  column,
  private_profile_id,
  isCollapsedGroupItem = false,
  whatIfEnabled,
  // A column inside a group sits under that group's <h2>, so it is an h3;
  // an ungrouped column is a direct child of the page's h1 and stays an h2.
  // Keeping this honest matters for heading navigation — a fixed level would
  // either skip h2 or flatten the group relationship away (WCAG 1.3.1).
  headingLevel = 2,
  compact = false,
  tag
}: {
  column: GradebookColumn;
  private_profile_id: string;
  isCollapsedGroupItem?: boolean;
  whatIfEnabled: boolean;
  headingLevel?: 2 | 3;
  /** One-line row with the description behind an info toggle (the redesigned gradebook). */
  compact?: boolean;
  /** Small label before the name: the item's milestone in topic view, or its topic in group view. */
  tag?: string | null;
}) {
  const [isEditing, setIsEditing] = useState(false);
  const [showDescription, setShowDescription] = useState(false);
  const whatIfVal = useWhatIfGrade(column.id);
  const studentGrade = useGradebookColumnStudent(column.id, private_profile_id);
  const score = studentGrade?.score_override ?? studentGrade?.score;
  const isExcused = studentGrade?.is_excused === true;
  const isShowingWhatIf =
    whatIfEnabled &&
    !isExcused &&
    studentGrade?.score_override == null &&
    whatIfVal?.what_if !== undefined &&
    whatIfVal?.what_if !== null &&
    whatIfVal?.what_if !== score;
  const canEdit = whatIfEnabled && canEditColumn(column) && !isExcused;
  const whatIfController = useGradebookWhatIf();
  // Once the student simulates a dependency, the stored advice is stale: a simulation that finds
  // nothing missing must hide the banner rather than fall back to it (#988).
  const incompleteValues = resolveDisplayedIncompleteValues(
    whatIfController.getWhatIfIncompleteValues(column.id),
    studentGrade?.incomplete_values as IncompleteValuesAdvice | null | undefined
  );
  // Pressing the card while the editor is open blurs the editor closed (mousedown -> blur); the
  // click that follows must leave it closed rather than reopen it (#1008).
  const editingAtPressRef = useRef(false);
  const initialLinkToAssignment = useLinkToAssignment(column.id, private_profile_id);
  const assignmentIds = useAssignmentIdsForColumn(column.id);
  const feedback = useAssignmentFeedbackSummary(assignmentIds);
  // The gradebook's submission map is loaded once; the feedback summary follows resubmissions.
  const linkToAssignment = activeSubmissionHref(column.class_id, feedback, initialLinkToAssignment);
  const priorGraded = feedback?.latestPriorGraded;
  const hasDescription = !!column.description?.trim();
  const descriptionId = `grade-description-${column.id}`;

  const heading = (
    <Heading
      as={headingLevel === 3 ? "h3" : "h2"}
      size="sm"
      id={`grade-title-${column.id}`}
      fontWeight={compact ? "medium" : undefined}
    >
      {column.name}
    </Heading>
  );
  const link = linkToAssignment && (
    <Link
      ml={compact ? 0 : 2}
      fontSize="sm"
      href={linkToAssignment}
      target="_blank"
      aria-label={`View submission for ${column.name}`}
    >
      <Icon as={LuExternalLink} /> View Submission
    </Link>
  );
  const feedbackBadge = feedback?.active?.hasFeedback && (
    <Badge ml={compact ? 0 : 2} colorPalette="green" variant="surface" data-testid={`feedback-available-${column.id}`}>
      <Icon as={LuMessageSquareText} aria-hidden="true" /> Feedback available
    </Badge>
  );
  const priorGradedLink = priorGraded && feedback && (
    <Link
      ml={compact ? 0 : 2}
      fontSize="sm"
      href={submissionHref(column.class_id, feedback.assignmentId, priorGraded.submissionId)}
      target="_blank"
      aria-label={`View feedback on ${otherSubmissionAdjective(priorGraded)} submission #${priorGraded.ordinal} for ${column.name}`}
    >
      <Icon as={LuHistory} />{" "}
      {`View feedback on ${otherSubmissionAdjective(priorGraded)} submission #${priorGraded.ordinal}`}
    </Link>
  );

  return (
    <Card.Root
      key={column.id}
      role="article"
      aria-label={`Grade for ${column.name}`}
      aria-describedby={descriptionId}
      w={isCollapsedGroupItem ? "calc(100% - 1rem)" : "100%"}
      bg={isShowingWhatIf ? "bg.info" : compact ? "bg.panel" : undefined}
      justifyContent="space-between"
      cursor={canEdit ? "pointer" : "default"}
      display="flex"
      onMouseDown={
        canEdit
          ? () => {
              editingAtPressRef.current = isEditing;
            }
          : undefined
      }
      onClick={
        canEdit
          ? (e: MouseEvent<HTMLDivElement>) => {
              const wasEditing = editingAtPressRef.current;
              editingAtPressRef.current = false;
              const target = e.target as HTMLElement;
              if (target.closest("a, button, input, textarea, select, [role='link']")) {
                return;
              }
              setIsEditing(!wasEditing);
            }
          : undefined
      }
      borderRadius="none"
      borderBottom="none"
      textAlign="left"
      px={compact ? 3 : 2}
      py={compact ? 1.5 : 1}
      ml={isCollapsedGroupItem ? 4 : 0}
      borderLeft={isCollapsedGroupItem ? "3px solid" : undefined}
      borderLeftColor={isCollapsedGroupItem ? "border.muted" : undefined}
    >
      {isShowingWhatIf && (
        <Tooltip content='This value is hypothetical, based on the current "What If?" simulation.'>
          <Float placement="top-end" offset={2}>
            <Icon as={FaMagic} color="blue.500" size="xs" />
          </Float>
        </Tooltip>
      )}
      <HStack align={compact ? "center" : "start"} flexWrap="wrap" gap={2} w="100%">
        <Card.Header flexGrow={10} flexBasis={compact ? "14rem" : undefined} minW={0} p={0}>
          {compact ? (
            <HStack gap={1.5} minW={0} flexWrap="wrap">
              {tag && (
                <Text
                  as="span"
                  fontFamily="mono"
                  fontSize="2xs"
                  fontWeight="semibold"
                  px={1}
                  borderRadius="sm"
                  bg="bg.muted"
                  color="fg.muted"
                  whiteSpace="nowrap"
                >
                  {tag}
                </Text>
              )}
              {heading}
              {hasDescription && (
                <IconButton
                  size="2xs"
                  variant="ghost"
                  colorPalette="gray"
                  aria-expanded={showDescription}
                  aria-controls={descriptionId}
                  aria-label={`${showDescription ? "Hide" : "Show"} details for ${column.name}`}
                  onClick={() => setShowDescription((v) => !v)}
                >
                  <LuInfo />
                </IconButton>
              )}
              {link}
              {feedbackBadge}
              {priorGradedLink}
            </HStack>
          ) : (
            <VStack align="start" w="100%">
              {heading}
              {link}
              {feedbackBadge}
              {priorGradedLink}
            </VStack>
          )}
        </Card.Header>
        {/* The card recipe gives Card.Body `flex: 1` (a 0% basis), which squeezed the editor's hint
            into a min-content column. An auto basis sizes the body to its content (the hint caps
            itself at maxW="xs"), and maxW keeps it from overflowing a narrow card (#1008). */}
        <Card.Body p={0} flexShrink={0} flexGrow={0} flexBasis="auto" maxW="100%" alignItems="flex-end">
          <WhatIfScoreCell
            column={column}
            private_profile_id={private_profile_id}
            isEditing={isEditing}
            setIsEditing={setIsEditing}
            whatIfEnabled={whatIfEnabled}
            feedback={feedback}
          />
        </Card.Body>
      </HStack>
      {/* Kept in the DOM when folded: aria-describedby still reads it. */}
      <Box
        id={descriptionId}
        overflowWrap="anywhere"
        w="100%"
        hidden={compact && !showDescription}
        pt={compact && showDescription ? 1 : 0}
        color={compact ? "fg.muted" : undefined}
      >
        <Markdown style={COLUMN_DESCRIPTION_STYLE}>{column.description}</Markdown>
      </Box>
      {incompleteValues && (
        <IncompleteValuesNote
          incompleteValues={incompleteValues}
          column_id={column.id}
          private_profile_id={private_profile_id}
        />
      )}
    </Card.Root>
  );
}

function GroupHeader({
  groupName,
  isStoredGroup,
  columnCount,
  countNoun,
  isCollapsible,
  isCollapsed,
  onToggle,
  rollup
}: {
  groupName: string;
  /** Stored group names render verbatim; legacy (slug-guessed) names are singular and pluralized here. */
  isStoredGroup: boolean;
  columnCount: number;
  /** What the count counts: "item" for a group, "attempt" for a topic. */
  countNoun: string;
  /** A one-column group has nothing to fold, so it gets no chevron and no button. */
  isCollapsible: boolean;
  isCollapsed: boolean;
  onToggle: () => void;
  /** Summary shown at the right of the header: a summary column's value or status counts. */
  rollup?: ReactNode;
}) {
  const name = isStoredGroup
    ? cleanGroupName(groupName)
    : pluralize(groupName.charAt(0).toUpperCase() + groupName.slice(1));
  const inner = (
    // Buttons only permit phrasing content, so the layout wrappers render as spans.
    <HStack as="span" justifyContent="space-between" alignItems="center" gap={2} w="100%">
      <HStack as="span" gap={2} minW={0}>
        {isCollapsible && (
          <Icon as={isCollapsed ? LuChevronRight : LuChevronDown} boxSize={4} color="fg.muted" aria-hidden="true" />
        )}
        <Text as="span" fontWeight="bold" fontSize="sm" color="fg.muted">
          {name}
        </Text>
        {columnCount > 1 && (
          <Text as="span" fontSize="xs" color="fg.muted" whiteSpace="nowrap">
            {columnCount} {pluralize(countNoun, columnCount)}
          </Text>
        )}
      </HStack>
      {rollup && (
        <HStack as="span" gap={1} flexShrink={0}>
          {rollup}
        </HStack>
      )}
    </HStack>
  );
  return (
    // The group name is a heading as well as a control (WCAG 1.3.1): it labels
    // the block of columns beneath it, so heading navigation has to be able to
    // reach it. As a bare <button> it was invisible to heading nav, leaving a
    // grouped gradebook with no reachable structure between the h1 and the
    // individual columns. <h2><button> is the standard disclosure pattern —
    // the heading carries the structure, the button carries the operability.
    // fontSize/fontWeight inherit so this stays visually identical.
    <chakra.h2 w="100%" m={0} fontSize="inherit" fontWeight="inherit">
      {isCollapsible ? (
        // A real <button> (WCAG 2.1.1/4.1.2): keyboard focusable/operable with the
        // expanded state announced — the clickable-div version locked keyboard users
        // out of expanding gradebook groups entirely. type="button" pins the default
        // away from type=submit so a form ancestor never treats toggling as a submit.
        <Card.Root
          asChild
          w="100%"
          bg="bg.subtle"
          cursor="pointer"
          borderRadius="none"
          borderBottom="none"
          textAlign="left"
          px={2}
          py={2}
          _hover={{ bg: "bg.info" }}
        >
          <button type="button" aria-expanded={!isCollapsed} onClick={onToggle}>
            {inner}
          </button>
        </Card.Root>
      ) : (
        <Card.Root w="100%" bg="bg.subtle" borderRadius="none" borderBottom="none" px={2} py={2}>
          {inner}
        </Card.Root>
      )}
    </chakra.h2>
  );
}

function CollapsedGroupColumn({
  groupColumns,
  private_profile_id,
  whatIfEnabled,
  compact
}: {
  groupColumns: GradebookColumn[];
  private_profile_id: string;
  whatIfEnabled: boolean;
  compact?: boolean;
}) {
  const { valueOf } = useStudentGradebook();
  const selectedColumn =
    groupColumns.findLast((column) => {
      const grade = valueOf(column.id);
      return grade.score != null && (grade.released || grade.isWhatIf) && !grade.is_missing && !grade.is_excused;
    }) ?? groupColumns[0];

  return (
    <GradebookCard
      key={selectedColumn.id}
      column={selectedColumn}
      private_profile_id={private_profile_id}
      isCollapsedGroupItem={true}
      whatIfEnabled={whatIfEnabled}
      headingLevel={3}
      compact={compact}
    />
  );
}

function groupStatusSummary(
  columns: GradebookColumn[],
  valueOf: ReturnType<typeof useStudentGradebook>["valueOf"],
  nowMs: number
) {
  // A blank optional item (an oral check nobody needs) is not "upcoming" work: leave it out.
  return summarizeStatusCounts(
    columns
      .map((c) => ({ column: c, val: valueOf(c.id) }))
      .filter(
        ({ column, val }) => !(column.optional_for_completeness && (val.score === null || val.score === undefined))
      )
      .map(({ column, val }) => ({
        scale: scaleForColumn(column),
        score: val.score,
        is_excused: val.is_excused,
        is_missing: val.is_missing,
        is_closed: isColumnClosed(column, nowMs)
      }))
  );
}

/** Status counts of a group's scaled columns for the header, such as "4/5 Met". */
function GroupStatusRollup({ columns }: { columns: GradebookColumn[] }) {
  const { valueOf, bindingNow } = useStudentGradebook();
  const summary = groupStatusSummary(columns, valueOf, bindingNow.getTime());
  if (!summary) return null;
  return (
    <ReportBlock>
      <TonePill tone={summary.tone}>{summary.text}</TonePill>
    </ReportBlock>
  );
}

/** Renders the collapsed fallback card only when the status-count header rollup had no summary to show. */
function CollapsedCountsFallback({
  groupColumns,
  private_profile_id,
  whatIfEnabled,
  compact
}: {
  groupColumns: GradebookColumn[];
  private_profile_id: string;
  whatIfEnabled: boolean;
  compact?: boolean;
}) {
  const { valueOf, bindingNow } = useStudentGradebook();
  if (groupStatusSummary(groupColumns, valueOf, bindingNow.getTime())) return null;
  return (
    <CollapsedGroupColumn
      groupColumns={groupColumns}
      private_profile_id={private_profile_id}
      whatIfEnabled={whatIfEnabled}
      compact={compact}
    />
  );
}

/** How much of a numeric group is graded, such as "6/10 graded". */
function GroupGradedRollup({ columns }: { columns: GradebookColumn[] }) {
  const { valueOf } = useStudentGradebook();
  if (columns.length <= 1) return null;
  const graded = columns.filter((c) => {
    const grade = valueOf(c.id);
    return grade.score != null && (grade.released || grade.isWhatIf) && !grade.is_missing && !grade.is_excused;
  }).length;
  return (
    <ReportBlock>
      <Text as="span" fontSize="xs" color="fg.muted" whiteSpace="nowrap">
        {graded}/{columns.length} graded
      </Text>
    </ReportBlock>
  );
}

type GradebookView = "topics" | "groups";

export function WhatIf({ private_profile_id, whatIfEnabled }: { private_profile_id: string; whatIfEnabled: boolean }) {
  const classId = useGradebookController().class_id;
  const columns = useGradebookColumns();
  const columnGroupsEnabled = useCourseFeature(COURSE_FEATURES.GRADEBOOK_COLUMN_GROUPS, true);
  const columnGroups = useGradebookColumnGroups();
  const topicsEnabled = useCourseFeature(COURSE_FEATURES.GRADEBOOK_TOPICS, true);
  const topics = useGradebookTopics();
  const { policy } = useGradebookGradingPolicy();

  // The redesigned page (standing strip, ladder, compact rows, rollups) is for gradebooks that
  // explicitly opt into ladders, stored scales, or pinned columns. Inferred scales alone keep
  // existing gradebooks on their familiar cards.
  const enhanced = useMemo(
    () => policy !== null || columns.some((c) => c.pin_order != null || columnScaleOrNull(c.scale) !== null),
    [policy, columns]
  );
  const hasStoredGroups = columnGroupsEnabled && columnGroups.length > 0;
  const hasTopics = topicsEnabled && topics.length > 0;
  // With both, students choose: by topic (each recurring requirement in one place) or by
  // milestone group (every group, in course order, so no milestone disappears into topics).
  const canSwitchView = enhanced && hasStoredGroups && hasTopics;
  const [view, setView] = useState<GradebookView>("topics");
  const showTopics = hasTopics && (!canSwitchView || view === "topics");

  // Collapse state keyed by unit key, so two groups that share a name collapse independently.
  const [collapsedGroups, setCollapsedGroups] = useState<Set<string>>(new Set());

  // Stored groups when the course has them on; otherwise the legacy slug-prefix heuristic. With
  // topics on, each topic is one unit that collapses to its standing.
  const baseLayout = useMemo(
    () => (columnGroupsEnabled ? databaseLayout(columns, columnGroups) : legacySlugLayout(columns)),
    [columns, columnGroups, columnGroupsEnabled]
  );
  const groupedColumns = useMemo(
    () => (showTopics ? topicLayout(baseLayout, topics) : baseLayout),
    [baseLayout, topics, showTopics]
  );
  // Recurring topics (one attempt per milestone) collapse into one matrix in the topic view.
  const matrix = useMemo(
    () => (enhanced && showTopics && columnGroupsEnabled ? buildTopicMatrix(columns, columnGroups, topics) : null),
    [enhanced, showTopics, columnGroupsEnabled, columns, columnGroups, topics]
  );
  const matrixTopicIds = useMemo(() => new Set(matrix?.rows.map((r) => r.topicId) ?? []), [matrix]);
  const columnsById = useMemo(() => new Map(columns.map((c) => [c.id, c])), [columns]);
  const groupNameById = useMemo(() => new Map(columnGroups.map((g) => [g.id, g.name])), [columnGroups]);
  const topicNameById = useMemo(() => new Map(topics.map((t) => [t.id, t.name])), [topics]);

  const collapsibleGroupKeys = useMemo(
    () =>
      Object.keys(groupedColumns).filter(
        (key) =>
          groupedColumns[key].columns.length > 1 &&
          !(groupedColumns[key].topicId != null && matrixTopicIds.has(groupedColumns[key].topicId!))
      ),
    [groupedColumns, matrixTopicIds]
  );

  // Initialize all groups as collapsed by default, but preserve existing collapsed state
  // Collapse every group the first time groups appear; after that, keep what the user chose, so
  // "Expand all" followed by a group being created or renamed doesn't collapse everything again.
  const collapseInitializedRef = useRef(false);
  useEffect(() => {
    // Decide here, not inside the updater: React may run an updater twice (Strict Mode), and a
    // ref written there would make the second run skip the first collapse.
    const collapseAll = !collapseInitializedRef.current && collapsibleGroupKeys.length > 0;
    if (collapseAll) collapseInitializedRef.current = true;
    setCollapsedGroups((prev) => {
      const newSet = new Set<string>();

      // Preserve existing collapsed state for groups that still exist
      collapsibleGroupKeys.forEach((key) => {
        if (prev.has(key)) {
          newSet.add(key);
        }
      });

      if (collapseAll) {
        collapsibleGroupKeys.forEach((key) => newSet.add(key));
      }

      return newSet;
    });
  }, [collapsibleGroupKeys]);

  // Switching views shows a different set of units: start each view collapsed.
  const switchView = useCallback(
    (next: GradebookView) => {
      if (next === view) return;
      collapseInitializedRef.current = false;
      setView(next);
    },
    [view]
  );

  const toggleGroup = useCallback((groupKey: string) => {
    setCollapsedGroups((prev) => {
      const newSet = new Set(prev);
      if (newSet.has(groupKey)) {
        newSet.delete(groupKey);
      } else {
        newSet.add(groupKey);
      }
      return newSet;
    });
  }, []);

  // Expand all groups
  const expandAll = useCallback(() => {
    setCollapsedGroups(new Set());
  }, []);

  // Collapse all groups
  const collapseAll = useCallback(() => {
    setCollapsedGroups(new Set(collapsibleGroupKeys));
  }, [collapsibleGroupKeys]);

  // Build the rendered items
  const renderedItems = useMemo(() => {
    const items: JSX.Element[] = [];
    let matrixPlaced = false;

    Object.entries(groupedColumns).forEach(([groupKey, group]) => {
      const card = (column: GradebookColumn, headingLevel: 2 | 3, tag?: string | null) => (
        <GradebookCard
          key={column.id}
          column={column}
          private_profile_id={private_profile_id}
          whatIfEnabled={whatIfEnabled}
          headingLevel={headingLevel}
          compact={enhanced}
          tag={enhanced ? tag : undefined}
        />
      );
      if (!isHeaderGroup(group)) {
        // Single column - no need for group header
        items.push(card(group.columns[0], 2));
        return;
      }
      if (group.topicId != null && matrixTopicIds.has(group.topicId)) {
        // Every recurring topic is one row of the matrix, drawn where the first one sits.
        if (!matrixPlaced && matrix) {
          matrixPlaced = true;
          items.push(
            <Box key="topic-matrix" w="100%" py={2}>
              <StudentTopicMatrix matrix={matrix} />
            </Box>
          );
        }
        return;
      }

      // Header group; a one-column group has nothing to collapse.
      const isCollapsible = group.columns.length > 1;
      const isCollapsed = isCollapsible && collapsedGroups.has(groupKey);
      const rollup = collapsedRollupFor(group, columnsById, enhanced);
      const isTopic = group.topicId != null;
      const attempts = isTopic ? group.columns.filter((c) => c.id !== group.standingColumnId) : group.columns;
      // In topic view an attempt is tagged with its milestone; in group view, an item with its topic.
      const tagFor = (column: GradebookColumn) =>
        isTopic
          ? column.group_id != null && groupNameById.has(column.group_id)
            ? shortGroupLabel(groupNameById.get(column.group_id)!)
            : null
          : column.topic_id != null
            ? (topicNameById.get(column.topic_id) ?? null)
            : null;

      items.push(
        <GroupHeader
          key={`header-${groupKey}`}
          groupName={group.groupName}
          isStoredGroup={group.groupId != null || group.topicId != null}
          columnCount={attempts.length}
          countNoun={isTopic ? "attempt" : "item"}
          isCollapsible={isCollapsible}
          isCollapsed={isCollapsed}
          onToggle={() => toggleGroup(groupKey)}
          rollup={
            rollup?.kind === "column" ? (
              <StudentColumnValue column={rollup.column} />
            ) : rollup?.kind === "counts" ? (
              <GroupStatusRollup columns={group.columns} />
            ) : rollup?.kind === "graded" ? (
              <GroupGradedRollup columns={group.columns} />
            ) : undefined
          }
        />
      );

      if (!isCollapsed) {
        // Show all columns when expanded
        group.columns.forEach((column) => items.push(card(column, 3, tagFor(column))));
      } else if (rollup?.kind === "counts") {
        // Keep the collapsed fallback card when all scaled members are blank optional items and the rollup is empty.
        items.push(
          <CollapsedCountsFallback
            key={`collapsed-${groupKey}`}
            groupColumns={group.columns}
            private_profile_id={private_profile_id}
            whatIfEnabled={whatIfEnabled}
            compact={enhanced}
          />
        );
      } else if (rollup) {
        // The header already carries the group's value.
      } else if (group.standingColumnId != null) {
        // A collapsed topic shows its standing.
        const standing = group.columns.find((c) => c.id === group.standingColumnId)!;
        items.push(
          <GradebookCard
            key={`collapsed-${groupKey}`}
            column={standing}
            private_profile_id={private_profile_id}
            isCollapsedGroupItem={true}
            whatIfEnabled={whatIfEnabled}
            headingLevel={3}
            compact={enhanced}
          />
        );
      } else {
        // Show the most recent visible score, with the first column as the blank fallback.
        items.push(
          <CollapsedGroupColumn
            key={`collapsed-${groupKey}`}
            groupColumns={group.columns}
            private_profile_id={private_profile_id}
            whatIfEnabled={whatIfEnabled}
            compact={enhanced}
          />
        );
      }
    });

    return items;
  }, [
    groupedColumns,
    collapsedGroups,
    toggleGroup,
    private_profile_id,
    whatIfEnabled,
    enhanced,
    matrix,
    matrixTopicIds,
    columnsById,
    groupNameById,
    topicNameById
  ]);

  const expandCollapse = collapsibleGroupKeys.length > 0 && (
    <HStack gap={2} justifyContent="flex-end">
      <Button variant="ghost" size="sm" onClick={expandAll} colorPalette="blue">
        <Icon as={LuChevronDown} mr={2} /> Expand All
      </Button>
      <Button variant="ghost" size="sm" onClick={collapseAll} colorPalette="blue">
        <Icon as={LuChevronRight} mr={2} /> Collapse All
      </Button>
    </HStack>
  );

  if (!enhanced) {
    return (
      <StudentSubmissionFeedbackProvider classId={classId} privateProfileId={private_profile_id}>
        <StudentGradebookProvider
          policy={null}
          columns={columns}
          private_profile_id={private_profile_id}
          whatIfEnabled={whatIfEnabled}
        >
          <VStack w="100%" maxW="3xl" align="flex-start" role="region" aria-label="Student Gradebook" gap={0}>
            {!whatIfEnabled && (
              <Text fontSize="sm" color="fg.muted" px={2} py={2} w="100%">
                Grade simulations (What If) are not enabled for this course. You can still view released grades below.
              </Text>
            )}
            {/* Expand/Collapse All Buttons */}
            {expandCollapse && (
              <Box w="100%" px={2} py={2}>
                {expandCollapse}
              </Box>
            )}
            {renderedItems}
          </VStack>
        </StudentGradebookProvider>
      </StudentSubmissionFeedbackProvider>
    );
  }

  const hasModifiersBar = !!policy && policy.modifiers.length > 0;
  return (
    <StudentSubmissionFeedbackProvider classId={classId} privateProfileId={private_profile_id}>
      <StudentGradebookProvider
        policy={policy}
        columns={columns}
        private_profile_id={private_profile_id}
        whatIfEnabled={whatIfEnabled}
      >
        <VStack w="100%" maxW="5xl" align="stretch" role="region" aria-label="Student Gradebook" gap={3} py={2}>
          {!whatIfEnabled && (
            <Text fontSize="sm" color="fg.muted">
              Grade simulations (What If) are not enabled for this course. You can still view released grades below.
            </Text>
          )}
          <StudentStandingStrip />
          <StudentModifiersBar />
          <StudentGradeLadder />
          <Flex justify="space-between" align="center" gap={2} wrap="wrap">
            <HStack gap={2}>
              {canSwitchView && (
                <HStack
                  role="group"
                  aria-label="Arrange gradebook"
                  gap={0.5}
                  p={0.5}
                  bg="bg.muted"
                  borderWidth="1px"
                  borderColor="border.muted"
                  borderRadius="md"
                >
                  {(
                    [
                      ["topics", "By Band / Topics"],
                      ["groups", "By Milestone / Groups"]
                    ] as const
                  ).map(([id, label]) => (
                    <Button
                      key={id}
                      size="2xs"
                      variant={view === id ? "surface" : "ghost"}
                      colorPalette={view === id ? "blue" : "gray"}
                      aria-pressed={view === id}
                      onClick={() => switchView(id)}
                      fontWeight="semibold"
                    >
                      {label}
                    </Button>
                  ))}
                </HStack>
              )}
              {!hasModifiersBar && <ResetSimulationButton />}
            </HStack>
            {expandCollapse}
          </Flex>
          <VStack
            align="stretch"
            gap={0}
            w="100%"
            borderWidth="1px"
            borderColor="border.muted"
            borderRadius="md"
            overflow="hidden"
            css={{
              "& > *:not(:first-of-type)": {
                borderTopWidth: "1px",
                borderTopColor: "var(--chakra-colors-border-muted)"
              }
            }}
          >
            {renderedItems}
          </VStack>
        </VStack>
      </StudentGradebookProvider>
    </StudentSubmissionFeedbackProvider>
  );
}
