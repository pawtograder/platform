"use client";

import { ReportBlock } from "@/components/bugReport/ReportBlock";
import { TonePill } from "@/components/gradebook/TonePill";
import { TimeZoneAwareDate } from "@/components/TimeZoneAwareDate";
import { Checkbox } from "@/components/ui/checkbox";
import { Label } from "@/components/ui/label";
import { MenuContent, MenuItem, MenuRoot, MenuSeparator, MenuTrigger } from "@/components/ui/menu";
import PersonName from "@/components/ui/person-name";
import { toaster } from "@/components/ui/toaster";
import { getErrorMessage } from "@/lib/errorMessage";
import { PopoverBody, PopoverContent, PopoverRoot, PopoverTrigger } from "@/components/ui/popover";
import { Tooltip as WrappedTooltip } from "@/components/ui/tooltip";
import { useCapability, useIsGraderOrInstructor, useIsInstructor } from "@/hooks/useClassProfiles";
import {
  useAllStudentRoles,
  useCanShowGradeFor,
  useCourseController,
  useObfuscatedGradesMode,
  useSetOnlyShowGradesFor
} from "@/hooks/useCourseController";
import {
  useAreAllDependenciesReleased,
  useAssignmentDependencyRelease,
  useGradebookColumn,
  useGradebookColumnGrades,
  useGradebookColumnGroups,
  useGradebookColumns,
  useGradebookGradingPolicy,
  useGradebookTopics,
  useGradebookController,
  useGradebookRefetchStatus,
  useIsGradebookDataReady,
  useStudentDetailView
} from "@/hooks/useGradebook";
import { usePolicyBindingNow } from "@/hooks/useStudentGradebookValues";
import {
  columnScaleOrNull,
  isColumnClosed,
  resolveInstructorDisplay,
  resolveScaleEntry,
  type InstructorPolicyColumnId
} from "@/lib/gradebookGradingPolicy";
import {
  cannotReachFiltersFor,
  cleanGroupName,
  collapsedRollupFor,
  distributionText,
  INSTRUCTOR_POLICY_COLUMN_LABELS,
  policyGradeSortRank,
  policyTargetSummary,
  scaleForColumn,
  summarizeStatusCounts,
  triageFiltersFor,
  type TriageFilterId
} from "@/lib/gradebookPolicyDisplay";
import { createClient } from "@/utils/supabase/client";
import {
  ClassSection,
  GradebookColumn,
  GradebookColumnExternalData,
  GradebookColumnStudent,
  LabSection,
  UserProfile
} from "@/utils/supabase/DatabaseTypes";
import {
  Box,
  Button,
  chakra,
  Code,
  Dialog,
  HStack,
  Icon,
  IconButton,
  Input,
  Link,
  List,
  Portal,
  Spinner,
  Table,
  Text,
  Textarea,
  Tooltip,
  VStack
} from "@chakra-ui/react";
import { useList, useUpdate } from "@refinedev/core";
import { useForm } from "@refinedev/react-hook-form";
import {
  Column,
  ColumnDef,
  flexRender,
  getCoreRowModel,
  getFilteredRowModel,
  getSortedRowModel,
  Header,
  RowModel,
  useReactTable,
  type Column as TanStackColumn
} from "@tanstack/react-table";
import { useVirtualizer, VirtualItem } from "@tanstack/react-virtual";
import {
  DndContext,
  DragOverlay,
  PointerSensor,
  closestCenter,
  useDraggable,
  useDroppable,
  useSensor,
  useSensors,
  type DragEndEvent,
  type DragOverEvent,
  type DragStartEvent
} from "@dnd-kit/core";
import { restrictToHorizontalAxis } from "@dnd-kit/modifiers";
import { Select } from "chakra-react-select";
import { LucideInfo } from "lucide-react";
import { useParams } from "next/navigation";
import pluralize from "pluralize";
import React, { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from "react";
import { FieldValues } from "react-hook-form";
import { FaLock } from "react-icons/fa";
import { FaLockOpen } from "react-icons/fa6";
import { FiChevronDown, FiDownload, FiFilter, FiPlus } from "react-icons/fi";
import {
  LuArrowDown,
  LuArrowLeft,
  LuArrowRight,
  LuArrowUp,
  LuCalculator,
  LuCheck,
  LuChevronDown,
  LuChevronRight,
  LuFile,
  LuGripVertical,
  LuGroup,
  LuLayers,
  LuPencil,
  LuSparkles,
  LuTrash,
  LuX
} from "react-icons/lu";
import { TbEye, TbEyeOff, TbFilter } from "react-icons/tb";
import { GradebookConfigHistoryDialog } from "./GradebookConfigHistoryDialog";
import { GradingPolicyDialog, type GradingPolicyDialogTab } from "./GradingPolicyDialog";
import { InstructorTriageBar, useGradebookScales, useStudentTriage } from "./InstructorTriageBar";
import { PolicySummaryCell } from "./PolicySummaryCell";
import { StudentProgressInspector } from "./StudentProgressInspector";
import { ExpressionBuilder, shouldBlockSave } from "@/app/course/[course_id]/manage/gradebook/expressionBuilder";
import type { ValidationResult } from "@/lib/gradebookExpressionTester";
import {
  calculatedColumnVisibility,
  calculatedColumnVisibilityNote,
  type CalculatedColumnVisibility
} from "@/lib/gradebookReleaseStatus";
import GradebookCell from "./gradebookCell";
import {
  ColumnPolicyFields,
  columnPolicyDraftFrom,
  columnPolicyValues,
  type ColumnPolicyDraft
} from "./ColumnPolicyFields";
import type { Json } from "@/utils/supabase/SupabaseTypes";
import {
  applyGroupChoice,
  isIncompleteGroupChoice,
  ColumnGroupsContext,
  ColumnGroupSelect,
  groupChoiceFor,
  GroupHeaderMenu,
  MoveToGroupDialog,
  useColumnGroupActions,
  useColumnGroupsContext,
  useGroupAwareColumnMove,
  type GroupChoice
} from "./columnGroupControls";
import { AutoGroupPreviewDialog } from "@/components/gradebook/AutoGroupPreviewDialog";
import {
  ColumnTopicDialog,
  STANDING_RULE_LABEL,
  SuggestTopicsDialog,
  TopicHeaderMenu,
  TopicsContext,
  useTopicsContext
} from "./topicControls";
import {
  collapsedColumnFor,
  columnUnitKeys,
  databaseLayout,
  isHeaderGroup,
  legacySlugLayout,
  topicLayout,
  withoutColumns,
  type GroupedColumns
} from "@/lib/gradebookColumnGroups";
import { useCourseFeature } from "@/hooks/useCourseFeatures";
import { COURSE_FEATURES } from "@/lib/courseFeatures";
import { GradebookPopoverProvider, useGradebookPopover } from "./GradebookPopoverProvider";
import ImportGradebookColumn from "./importGradebookColumn";
import { getUserFacingErrorMessage } from "@/lib/studentFacingErrorMessages";
import { useStaffErrorRole } from "@/hooks/useStaffErrorRole";

const GRADE_COL_WIDTH = 120;
/** Widest a scaled column grows by default to fit its longest label. */
const SCALED_COL_MAX_WIDTH = 190;

/**
 * Default width of a column: wide enough that its longest scale label ("Below Pass", "Needs
 * follow-up") shows whole in a cell pill instead of truncating to "Below P…".
 */
function defaultColumnWidth(column: Parameters<typeof scaleForColumn>[0]): number {
  const scale = scaleForColumn(column);
  if (!scale) return GRADE_COL_WIDTH;
  const longest = Math.max(...scale.entries.map((e) => e.label.length));
  return Math.min(SCALED_COL_MAX_WIDTH, Math.max(GRADE_COL_WIDTH, Math.ceil(longest * 8.5 + 48)));
}

/** Line clamp for gradebook column header titles (see GradebookColumnHeader / GenericGradebookColumnHeader). */
const GRADE_HEADER_MAX_TITLE_LINES = 2;

/** Used by measureMaxHeaderHeight to approximate toolbar + status rows under the title. */
const GRADE_HEADER_TOOLBAR_ROW_PX = 22;
const GRADE_HEADER_STATUS_ROW_PX = 22;
const GRADE_HEADER_VERTICAL_PADDING_EXTRA_PX = 16;

/**
 * Pre-measure max leaf header height for all grade columns (full-width title layout + line clamp).
 * Avoids per-render DOM walks and viewport-only measurement when columns are virtualized horizontally.
 */
function measureMaxGradeHeaderHeight(columnNames: string[], colWidth: number, maxLines: number): number {
  if (typeof document === "undefined") return 48;
  if (columnNames.length === 0) return 48;

  const container = document.createElement("div");
  container.style.cssText = [
    "position:absolute",
    "visibility:hidden",
    "pointer-events:none",
    `width:${colWidth}px`,
    "padding:8px",
    "box-sizing:border-box",
    "font-size:14px",
    "font-weight:600",
    "line-height:1.25",
    "font-family:inherit"
  ].join(";");

  const textEl = document.createElement("div");
  textEl.style.cssText = [
    "display:-webkit-box",
    `-webkit-line-clamp:${maxLines}`,
    "-webkit-box-orient:vertical",
    "overflow:hidden",
    "word-break:break-word"
  ].join(";");

  container.appendChild(textEl);
  document.body.appendChild(container);

  let maxTextH = 0;
  for (const name of columnNames) {
    textEl.textContent = name;
    maxTextH = Math.max(maxTextH, textEl.offsetHeight);
  }

  document.body.removeChild(container);

  const totalH =
    GRADE_HEADER_TOOLBAR_ROW_PX + maxTextH + GRADE_HEADER_STATUS_ROW_PX + GRADE_HEADER_VERTICAL_PADDING_EXTRA_PX;
  return Math.max(totalH, 48);
}

const GRADEBOOK_GAP_PREFIX = "gradebook-gap-";

/** Joins raw score strings when a bucketed renderer maps multiple scores to one filter label. */
const GRADEBOOK_SCORE_FILTER_GROUP_SEP = ",";

function parseGradebookEntryScore(
  scoreOverride: number | null | undefined,
  score: number | null | undefined
): number | null {
  const raw = scoreOverride ?? score;
  if (raw === null || raw === undefined) return null;
  const n = Number(raw);
  return Number.isFinite(n) ? n : null;
}

/** Aligns map values with filter tokens built from `String(score ?? "")` in the column filter UI. */
function gradebookScoreToFilterRawString(value: number | null): string {
  return value === null ? "" : String(value);
}

function compareGradeColumnSortValues(a: unknown, b: unknown): number {
  const na = typeof a === "number" && Number.isFinite(a) ? a : null;
  const nb = typeof b === "number" && Number.isFinite(b) ? b : null;
  if (na === null && nb === null) return 0;
  if (na === null) return 1;
  if (nb === null) return -1;
  if (na === nb) return 0;
  return na < nb ? -1 : 1;
}

function gradebookScoreFilterMatches(filterValue: unknown, cellRaw: string): boolean {
  if (!filterValue) return true;
  const selected = Array.isArray(filterValue) ? filterValue : [filterValue];
  for (const token of selected) {
    if (typeof token !== "string") continue;
    const raws = token.includes(GRADEBOOK_SCORE_FILTER_GROUP_SEP)
      ? token.split(GRADEBOOK_SCORE_FILTER_GROUP_SEP)
      : [token];
    if (raws.includes(cellRaw)) return true;
  }
  return false;
}

/** Shape of `groupedColumns[*].columns` (matches `columnsForGrouping` entries). */
type GradebookGroupedColumnRef = {
  id: number;
  slug: GradebookColumn["slug"];
  sort_order: GradebookColumn["sort_order"];
  name: GradebookColumn["name"];
  max_score: GradebookColumn["max_score"];
  group_id: GradebookColumn["group_id"];
  topic_id: GradebookColumn["topic_id"];
  attempt_number: GradebookColumn["attempt_number"];
};

type CollapsedColumnMeta = {
  groupName?: string;
  groupKey?: string;
  isCollapsed?: boolean;
  /** The group member column id anchoring this collapsed column for drag-reorder and layout. */
  anchorColumnId?: number;
  /** When a collapsed group displays a summary or standing column (including external or pinned ones). */
  displayColumnId?: number;
  /** When a collapsed group displays a student-mirrored status counts or graded-progress rollup. */
  rollupKind?: "counts" | "graded";
};

function parseNumericColumnId(tanstackId: string, prefix: string): number | null {
  if (!tanstackId.startsWith(prefix)) return null;
  const suffix = tanstackId.slice(prefix.length);
  if (!/^\d+$/.test(suffix)) return null;
  return Number(suffix);
}

/**
 * The group-member gradebook column id anchoring a scrollable grade column for drag-reorder and layout.
 * Plain columns use `grade_<id>`; collapsed summary/rollup columns use distinct TanStack table-state IDs
 * (`grade_summary_<groupKey>_<summaryId>`, `grade_rollup_<groupKey>_<kind>`) and carry `anchorColumnId` in meta.
 */
function anchorColumnIdOf(tanstackId: string, meta?: CollapsedColumnMeta): number | null {
  return meta?.anchorColumnId ?? parseNumericColumnId(tanstackId, "grade_");
}

/** Build left-to-right "units": each is a block of DB column ids. Collapsed groups = one unit (whole group). */
function buildVisibleReorderUnits(args: {
  scrollableLeafColumns: TanStackColumn<UserProfile, unknown>[];
  groupedColumns: GroupedColumns<GradebookGroupedColumnRef>;
  fullGroupedColumns: GroupedColumns<GradebookGroupedColumnRef>;
  unitKeyByColumnId: Map<number, string>;
  collapsedGroups: Set<string>;
  findBestColumnToShow: (columns: GradebookGroupedColumnRef[]) => GradebookGroupedColumnRef;
}): number[][] {
  const {
    scrollableLeafColumns,
    groupedColumns,
    fullGroupedColumns,
    unitKeyByColumnId,
    collapsedGroups,
    findBestColumnToShow
  } = args;
  const units: number[][] = [];
  for (const leaf of scrollableLeafColumns) {
    if (!String(leaf.id).startsWith("grade_")) continue;
    const meta = leaf.columnDef.meta as CollapsedColumnMeta | undefined;
    const colId = anchorColumnIdOf(String(leaf.id), meta);
    if (colId === null) continue;
    const key = meta?.groupKey ?? unitKeyByColumnId.get(colId);
    const group = key ? groupedColumns[key] : undefined;
    if (!key || !group || !isHeaderGroup(group)) {
      units.push([colId]);
      continue;
    }
    if (collapsedGroups.has(key)) {
      const best = collapsedColumnFor(group, findBestColumnToShow);
      if (colId !== best.id) continue;
      units.push((fullGroupedColumns[key] ?? group).columns.map((c) => c.id));
    } else {
      units.push([colId]);
    }
  }
  return units;
}

/** Move the dragged column's visible reorder unit (one id or a collapsed group) to the gap before unit `gapIndex` (or after all if gapIndex === units.length). Intra-unit order matches `fullOrder`. */
function insertColumnAtGap(
  fullOrder: number[],
  draggedColumnId: number,
  units: number[][],
  gapIndex: number
): number[] {
  let sourceUnitIdx = -1;
  for (let i = 0; i < units.length; i++) {
    if (units[i].includes(draggedColumnId)) {
      sourceUnitIdx = i;
      break;
    }
  }
  if (sourceUnitIdx === -1) {
    const without = fullOrder.filter((id) => id !== draggedColumnId);
    if (gapIndex >= units.length) {
      return [...without, draggedColumnId];
    }
    const anchor = units[gapIndex][0];
    const idx = without.indexOf(anchor);
    if (idx === -1) {
      return [...without, draggedColumnId];
    }
    return [...without.slice(0, idx), draggedColumnId, ...without.slice(idx)];
  }

  const unitIdSet = new Set(units[sourceUnitIdx]);
  const block = fullOrder.filter((id) => unitIdSet.has(id));
  const without = fullOrder.filter((id) => !unitIdSet.has(id));

  if (gapIndex >= units.length) {
    return [...without, ...block];
  }

  const anchor = units[gapIndex][0];
  const idx = without.indexOf(anchor);
  if (idx === -1) {
    // Dropping on the gap before this unit: anchor is inside the moved block (same visible unit).
    if (gapIndex === sourceUnitIdx) {
      return fullOrder.slice();
    }
    return [...without, ...block];
  }
  return [...without.slice(0, idx), ...block, ...without.slice(idx)];
}

const MemoizedGradebookCell = React.memo(GradebookCell);

/** TanStack id of a pinned column, drawn frozen left of the scrolling area. */
const PINNED_PREFIX = "pin_";
/** TanStack id of a configurable policy standing column, drawn frozen right of Student Name. */
const POLICY_COL_PREFIX = "policy_";
/** The gradebook column id behind a plain TanStack column id (`grade_12` or `pin_12`), or null. */
function gradebookColumnIdOf(tanstackId: string): number | null {
  return parseNumericColumnId(tanstackId, "grade_") ?? parseNumericColumnId(tanstackId, PINNED_PREFIX);
}

const GradebookPointerOpener = React.forwardRef<HTMLDivElement, React.ComponentProps<typeof Box>>(
  function GradebookPointerOpener({ children, ...rest }, ref) {
    const { openAt } = useGradebookPopover();
    const onPointerDownCapture = useCallback(
      (e: React.PointerEvent<HTMLDivElement>) => {
        const el = (e.target as HTMLElement).closest("[data-gradebook-cell-trigger]");
        if (!el || !(el instanceof HTMLElement)) return;
        const columnId = el.getAttribute("data-column-id");
        const studentId = el.getAttribute("data-student-id");
        if (columnId == null || studentId == null) return;
        e.preventDefault();
        e.stopPropagation();
        openAt({ targetElement: el, columnId: Number(columnId), studentId });
      },
      [openAt]
    );
    return (
      <Box ref={ref} onPointerDownCapture={onPointerDownCapture} {...rest}>
        {children}
      </Box>
    );
  }
);

function RenderExprDocs() {
  return (
    <Text fontSize="sm" color="fg.muted">
      Refers to the score as variable <Code>score</Code>. Convert to letter with <Code>letter(score)</Code>, or render a{" "}
      <Code>grading_policy()</Code> score with <Code>grading_policy_label(score)</Code>.{" "}
      <Link
        href="https://docs.pawtograder.com/staff/gradebook#render-expressions"
        target="_blank"
        rel="noopener noreferrer"
        color="fg.info"
        textDecoration="underline"
      >
        Render expressions documentation
      </Link>
    </Text>
  );
}
function ScoreExprDocs() {
  return (
    <Text fontSize="sm" color="fg.muted">
      Reference a gradebook column or assignment with <Code>gradebook_columns(&quot;slug&quot;)</Code>, globs supported.{" "}
      <Link
        href="https://docs.pawtograder.com/staff/gradebook#expression-syntax"
        target="_blank"
        rel="noopener noreferrer"
        color="fg.info"
        textDecoration="underline"
      >
        Expression syntax documentation
      </Link>
    </Text>
  );
}

function normalizeScoreExpression(scoreExpression: string | undefined): string | null {
  const normalized = scoreExpression?.trim();
  return normalized ? normalized : null;
}

export function effectiveInstructorOnlyForSubmit(instructorOnly: boolean | undefined) {
  return Boolean(instructorOnly);
}

export function AddColumnDialog() {
  const [isOpen, setIsOpen] = useState(false);
  const gradebookController = useGradebookController();
  const { enabled: columnGroupsEnabled } = useColumnGroupsContext();
  const columnGroupActions = useColumnGroupActions();
  const [groupChoice, setGroupChoice] = useState<GroupChoice>({ kind: "none" });
  const [policyDraft, setPolicyDraft] = useState<ColumnPolicyDraft>(() => columnPolicyDraftFrom(null));
  const policyResult = columnPolicyValues(policyDraft);

  const [isLoading, setIsLoading] = useState(false);
  const onClose = useCallback(() => {
    setIsOpen(false);
  }, []);

  type FormValues = {
    name: string;
    description?: string;
    maxScore: number;
    slug: string;
    scoreExpression?: string;
    renderExpression?: string;
    instructorOnly: boolean;
  };

  const {
    register,
    handleSubmit,
    reset,
    setValue,
    watch,
    formState: { errors }
  } = useForm<FormValues>({
    defaultValues: {
      name: "",
      description: "",
      maxScore: 0,
      slug: "",
      scoreExpression: "",
      renderExpression: "",
      instructorOnly: false
    }
  });
  const scoreExpression = watch("scoreExpression") ?? "";
  const renderExpressionValue = watch("renderExpression") ?? "";
  const maxScoreValue = watch("maxScore");
  const [isExpressionBuilderExpanded, setIsExpressionBuilderExpanded] = useState(false);
  const [validation, setValidation] = useState<ValidationResult | null>(null);

  // Auto-fill render expression when instructor enters `grading_policy(...)` and render is blank.
  useEffect(() => {
    if (/\bgrading_policy\s*\(/.test(scoreExpression) && renderExpressionValue.trim() === "") {
      setValue("renderExpression", "grading_policy_label(score)", { shouldDirty: true });
    }
  }, [scoreExpression, renderExpressionValue, setValue]);

  // Reset form when dialog opens/closes
  useEffect(() => {
    if (!isOpen) {
      reset();
      setGroupChoice({ kind: "none" });
      setPolicyDraft(columnPolicyDraftFrom(null));
      setIsExpressionBuilderExpanded(false);
      setValidation(null);
    }
  }, [isOpen, reset]);

  const onSubmit = async (data: FieldValues) => {
    if (shouldBlockSave(validation, data.scoreExpression)) {
      toaster.error({
        title: "Invalid score expression",
        description:
          validation?.parseError ||
          validation?.dependencyError ||
          validation?.evaluation?.error ||
          "Fix the expression before saving."
      });
      return;
    }
    if (!policyResult.ok) {
      toaster.error({ title: "Fix the column's display settings", description: policyResult.error });
      return;
    }
    setIsLoading(true);
    try {
      const dependencies = gradebookController.extractAndValidateDependencies(data.scoreExpression ?? "", -1);
      const created = await gradebookController.gradebook_columns.create({
        name: data.name,
        description: data.description,
        max_score: data.maxScore,
        slug: data.slug,
        score_expression: normalizeScoreExpression(data.scoreExpression),
        render_expression: data.renderExpression?.length ? data.renderExpression : null,
        instructor_only: effectiveInstructorOnlyForSubmit(data.instructorOnly),
        dependencies,
        class_id: gradebookController.class_id,
        gradebook_id: gradebookController.gradebook_id,
        sort_order: gradebookController.gradebook_columns.rows.length,
        ...policyResult.values,
        scale: policyResult.values.scale as Json | null
      });
      // The column is committed at this point. If grouping fails, close the dialog anyway: a
      // retry would only fail on the now-taken slug. The group action has shown its own error.
      let grouped = true;
      if (columnGroupsEnabled) {
        try {
          await applyGroupChoice(columnGroupActions, created.id, null, groupChoice);
        } catch {
          grouped = false;
        }
      }

      setIsLoading(false);
      if (grouped) {
        toaster.create({
          title: "Success",
          description: "Column created successfully",
          type: "success"
        });
      } else {
        toaster.create({
          title: "Column created without a group",
          description:
            "The column was created, but adding it to the group failed. Use Group… on the column to try again.",
          type: "warning"
        });
      }
      setIsOpen(false);
    } catch (e) {
      setIsLoading(false);
      toaster.dismiss();
      let message = "An unknown error occurred";
      if (e && typeof e === "object" && "message" in e && typeof (e as { message?: string }).message === "string") {
        message = (e as { message: string }).message;
      }
      if (message.includes("duplicate key value") && message.includes("slug_key")) {
        message = "A column with this slug already exists. Please choose a different slug.";
      }
      toaster.error({
        title: "Error",
        description: message
      });
    }
  };

  return (
    <Dialog.Root
      open={isOpen}
      size={isExpressionBuilderExpanded ? "cover" : "md"}
      placement={"center"}
      lazyMount
      unmountOnExit
    >
      <Dialog.Trigger asChild>
        <Button variant="solid" size="sm" colorPalette="green" onClick={() => setIsOpen(true)}>
          <Icon as={FiPlus} mr={2} /> Add Column
        </Button>
      </Dialog.Trigger>
      <Portal>
        <Dialog.Backdrop />
        <Dialog.Positioner>
          <Dialog.Content
            maxW={isExpressionBuilderExpanded ? "100vw" : undefined}
            maxH={isExpressionBuilderExpanded ? "100dvh" : undefined}
            display={isExpressionBuilderExpanded ? "flex" : undefined}
            flexDirection={isExpressionBuilderExpanded ? "column" : undefined}
            overflow={isExpressionBuilderExpanded ? "hidden" : undefined}
          >
            <Dialog.Header>
              <Dialog.Title>Add Column</Dialog.Title>
            </Dialog.Header>
            <Dialog.Body
              as="form"
              onSubmit={handleSubmit(onSubmit)}
              flex={isExpressionBuilderExpanded ? "1" : undefined}
              minH={isExpressionBuilderExpanded ? "0" : undefined}
              overflowY={isExpressionBuilderExpanded ? "auto" : undefined}
            >
              <VStack gap={3} align="stretch">
                <Box>
                  <Label htmlFor="name">
                    Name
                    <Text as="span" color="red.500" ml={1}>
                      *
                    </Text>
                  </Label>
                  <Input id="name" {...register("name", { required: "Name is required" })} placeholder="Column Name" />
                  {errors.name && (
                    <Text color="red.500" fontSize="sm">
                      {errors.name.message as string}
                    </Text>
                  )}
                </Box>
                <Box>
                  <Label htmlFor="description">Description</Label>
                  <Input id="description" {...register("description")} placeholder="Description" />
                  {errors.description && (
                    <Text color="red.500" fontSize="sm">
                      {errors.description.message as string}
                    </Text>
                  )}
                </Box>
                <Box>
                  <Label htmlFor="maxScore">
                    Max Score
                    <Text as="span" color="red.500" ml={1}>
                      *
                    </Text>
                  </Label>
                  <Input
                    id="maxScore"
                    type="number"
                    {...register("maxScore", {
                      required: "Max Score is required",
                      valueAsNumber: true,
                      min: { value: 1, message: "Max Score must be at least 1" }
                    })}
                    step="any"
                    placeholder="Max Score"
                  />
                  {errors.maxScore && (
                    <Text color="red.500" fontSize="sm">
                      {errors.maxScore.message as string}
                    </Text>
                  )}
                </Box>
                {columnGroupsEnabled && (
                  <Box>
                    <Label htmlFor="columnGroup">Group</Label>
                    <ColumnGroupSelect value={groupChoice} onChange={setGroupChoice} />
                  </Box>
                )}
                <Box>
                  <Label htmlFor="slug">
                    Slug
                    <Text as="span" color="red.500" ml={1}>
                      *
                    </Text>
                  </Label>
                  <Input id="slug" {...register("slug", { required: "Slug is required" })} placeholder="Slug" />
                  {errors.slug && (
                    <Text color="red.500" fontSize="sm">
                      {errors.slug.message as string}
                    </Text>
                  )}
                </Box>
                <Box>
                  <ExpressionBuilder
                    expression={scoreExpression}
                    onExpressionChange={(val) =>
                      setValue("scoreExpression", val, { shouldDirty: true, shouldValidate: true })
                    }
                    editingColumnId={null}
                    isExpanded={isExpressionBuilderExpanded}
                    onExpandToggle={() => setIsExpressionBuilderExpanded((prev) => !prev)}
                    math={null}
                    renderExpression={renderExpressionValue}
                    maxScore={Number.isFinite(Number(maxScoreValue)) ? Number(maxScoreValue) : null}
                    onValidationChange={setValidation}
                  />
                  {errors.scoreExpression && (
                    <Text color="red.500" fontSize="sm">
                      {errors.scoreExpression.message as string}
                    </Text>
                  )}
                  <ScoreExprDocs />
                </Box>
                <Box>
                  <Label htmlFor="renderExpression">Render Expression</Label>
                  <Input id="renderExpression" {...register("renderExpression")} placeholder="Render Expression" />
                  {errors.renderExpression && (
                    <Text color="red.500" fontSize="sm">
                      {errors.renderExpression.message as string}
                    </Text>
                  )}
                  <RenderExprDocs />
                </Box>
                <Box>
                  <Checkbox {...register("instructorOnly")} checked={watch("instructorOnly") ?? false}>
                    Staff-only column (hidden from students until you release it)
                  </Checkbox>
                </Box>
                <ColumnPolicyFields
                  value={policyDraft}
                  onChange={setPolicyDraft}
                  renderExpression={renderExpressionValue}
                />
                <HStack justifyContent="flex-end">
                  <Button
                    type="submit"
                    colorPalette="green"
                    loading={isLoading}
                    disabled={
                      shouldBlockSave(validation, scoreExpression) ||
                      (columnGroupsEnabled && isIncompleteGroupChoice(groupChoice)) ||
                      !policyResult.ok
                    }
                  >
                    Save
                  </Button>
                  <Button type="button" variant="ghost" onClick={onClose}>
                    Cancel
                  </Button>
                </HStack>
              </VStack>
            </Dialog.Body>
          </Dialog.Content>
        </Dialog.Positioner>
      </Portal>
    </Dialog.Root>
  );
}

export function EditColumnDialog({ columnId, onClose }: { columnId: number; onClose: () => void }) {
  const gradebookController = useGradebookController();
  const { mutateAsync: updateColumn } = useUpdate<GradebookColumn>({
    resource: "gradebook_columns"
  });
  const [isLoading, setIsLoading] = useState(false);
  const column = useGradebookColumn(columnId);
  const { enabled: columnGroupsEnabled } = useColumnGroupsContext();
  const columnGroupActions = useColumnGroupActions();
  const [groupChoice, setGroupChoice] = useState<GroupChoice>(() => groupChoiceFor(column?.group_id));
  const [policyDraft, setPolicyDraft] = useState<ColumnPolicyDraft>(() => columnPolicyDraftFrom(column));
  const policyResult = columnPolicyValues(policyDraft);

  type FormValues = {
    name: string;
    description?: string;
    maxScore: number;
    slug: string;
    scoreExpression?: string;
    renderExpression?: string;
    showCalculatedRanges?: boolean;
    instructorOnly: boolean;
  };

  const {
    register,
    handleSubmit,
    reset,
    setError,
    setValue,
    watch,
    formState: { errors }
  } = useForm<FormValues>({
    defaultValues: {
      name: column?.name ?? "",
      description: column?.description ?? "",
      maxScore: column?.max_score ?? 0,
      slug: column?.slug ?? "",
      scoreExpression: column?.score_expression ?? "",
      renderExpression: column?.render_expression ?? "",
      showCalculatedRanges: column?.show_calculated_ranges ?? false,
      instructorOnly: column?.instructor_only ?? false
    }
  });

  const scoreExpression = watch("scoreExpression") ?? "";
  const renderExpressionValue = watch("renderExpression") ?? "";
  const maxScoreValue = watch("maxScore");
  const [isExpressionBuilderExpanded, setIsExpressionBuilderExpanded] = useState(false);
  const [validation, setValidation] = useState<ValidationResult | null>(null);

  // Auto-fill render expression when instructor enters `grading_policy(...)` and render is blank.
  useEffect(() => {
    if (/\bgrading_policy\s*\(/.test(scoreExpression) && renderExpressionValue.trim() === "") {
      setValue("renderExpression", "grading_policy_label(score)", { shouldDirty: true });
    }
  }, [scoreExpression, renderExpressionValue, setValue]);

  useEffect(() => {
    if (column) {
      const expr = column.score_expression ?? "";
      reset({
        name: column.name ?? "",
        description: column.description ?? "",
        maxScore: column.max_score ?? 0,
        slug: column.slug ?? "",
        scoreExpression: expr,
        renderExpression: column.render_expression ?? "",
        showCalculatedRanges: column.show_calculated_ranges ?? false,
        instructorOnly: column.instructor_only ?? false
      });
      setPolicyDraft(columnPolicyDraftFrom(column));
      // Clear any ValidationResult cached from a previously-edited column so
      // a stale error state can't briefly gate the Save button before
      // ExpressionBuilder's first `onValidationChange` fires for the new one.
      setValidation(null);
    }
  }, [columnId, column, reset]);

  if (!columnId) return null;
  if (!column) throw new Error(`Column ${columnId} not found`);

  // Pin the "is this column assignment-backed?" gate to the column's
  // PERSISTED score expression, not the live-watched form value. Otherwise
  // the moment an instructor types `assignments(` while editing a regular
  // column, `canEditScoreExpression` flips to `false`, ExpressionBuilder
  // unmounts mid-edit, and the instructor loses the full-screen state
  // (expanded mode, selected student, and the mathjs / intermediate
  // annotations that had already loaded).
  const canEditScoreExpression = !(column.score_expression?.startsWith("assignments(") ?? false);

  const onSubmit = async (data: FieldValues) => {
    // When the score expression is not user-editable (assignment-backed
    // columns), ExpressionBuilder is not mounted, so `validation` never
    // updates. Skipping the client-side guard in that case lets instructors
    // save metadata-only edits (name, description, max_score, etc.); the
    // server-side extractAndValidateDependencies below still runs.
    if (canEditScoreExpression && shouldBlockSave(validation, data.scoreExpression)) {
      toaster.error({
        title: "Invalid score expression",
        description:
          validation?.parseError ||
          validation?.dependencyError ||
          validation?.evaluation?.error ||
          "Fix the score expression before saving."
      });
      return;
    }
    if (!policyResult.ok) {
      toaster.error({ title: "Fix the column's display settings", description: policyResult.error });
      return;
    }
    toaster.create({
      title: "Saving...",
      description: "This may take a few seconds to recalculate...",
      type: "info"
    });
    setIsLoading(true);
    try {
      const dependencies = gradebookController.extractAndValidateDependencies(data.scoreExpression ?? "", columnId);

      // Track which settings changed
      const settingsChanged: string[] = [];
      if (column.name !== data.name) settingsChanged.push("name");
      if (column.description !== data.description) settingsChanged.push("description");
      if (column.max_score !== data.maxScore) settingsChanged.push("max_score");
      if (column.slug !== data.slug) settingsChanged.push("slug");
      const normalizedExpr = normalizeScoreExpression(data.scoreExpression);
      if ((column.score_expression ?? null) !== normalizedExpr) settingsChanged.push("score_expression");
      if ((column.render_expression ?? "") !== (data.renderExpression ?? "")) settingsChanged.push("render_expression");
      if ((column.show_calculated_ranges ?? false) !== (data.showCalculatedRanges ?? false))
        settingsChanged.push("show_calculated_ranges");
      const submittedInstructorOnly = effectiveInstructorOnlyForSubmit(data.instructorOnly);
      if ((column.instructor_only ?? false) !== submittedInstructorOnly) settingsChanged.push("instructor_only");

      await updateColumn({
        resource: "gradebook_columns",
        id: columnId,
        values: {
          name: data.name,
          description: data.description,
          max_score: data.maxScore,
          slug: data.slug,
          score_expression: normalizedExpr,
          render_expression: data.renderExpression?.length ? data.renderExpression : null,
          show_calculated_ranges: data.showCalculatedRanges ?? false,
          instructor_only: submittedInstructorOnly,
          ...(submittedInstructorOnly && !column.instructor_only ? { released: false } : {}),
          dependencies,
          ...policyResult.values,
          scale: policyResult.values.scale as Json | null
        }
      });
      if (columnGroupsEnabled) {
        await applyGroupChoice(columnGroupActions, columnId, column.group_id, groupChoice);
      }

      setIsLoading(false);
      toaster.dismiss();
      onClose();
    } catch (e) {
      setIsLoading(false);
      toaster.dismiss();
      let message = "An unknown error occurred";
      if (e && typeof e === "object" && "message" in e && typeof (e as { message?: string }).message === "string") {
        message = (e as { message: string }).message;
      }
      setError("root", { message });
    }
  };

  return (
    <Dialog.Root
      open={true}
      size={isExpressionBuilderExpanded ? "cover" : "md"}
      placement={"center"}
      lazyMount
      unmountOnExit
    >
      <Portal>
        <Dialog.Backdrop />
        <Dialog.Positioner>
          <Dialog.Content
            maxW={isExpressionBuilderExpanded ? "100vw" : undefined}
            maxH={isExpressionBuilderExpanded ? "100dvh" : undefined}
            display={isExpressionBuilderExpanded ? "flex" : undefined}
            flexDirection={isExpressionBuilderExpanded ? "column" : undefined}
            overflow={isExpressionBuilderExpanded ? "hidden" : undefined}
          >
            <Dialog.Header>
              <Dialog.Title>Edit Column{isExpressionBuilderExpanded ? " — Expression Builder" : ""}</Dialog.Title>
            </Dialog.Header>
            <Dialog.Body
              as="form"
              onSubmit={handleSubmit(onSubmit)}
              flex={isExpressionBuilderExpanded ? "1" : undefined}
              minH={isExpressionBuilderExpanded ? "0" : undefined}
              overflowY={isExpressionBuilderExpanded ? "auto" : undefined}
            >
              <VStack gap={3} align="stretch">
                <Box>
                  <Label htmlFor="name">
                    Name
                    <Text as="span" color="red.500" ml={1}>
                      *
                    </Text>
                  </Label>
                  <Input id="name" {...register("name", { required: "Name is required" })} placeholder="Column Name" />
                  {errors.name && (
                    <Text color="red.500" fontSize="sm">
                      {errors.name.message as string}
                    </Text>
                  )}
                </Box>
                <Box>
                  <Label htmlFor="description">Description</Label>
                  <Input id="description" {...register("description")} placeholder="Description" />
                  {errors.description && (
                    <Text color="red.500" fontSize="sm">
                      {errors.description.message as string}
                    </Text>
                  )}
                </Box>
                <Box>
                  <Label htmlFor="maxScore">
                    Max Score
                    <Text as="span" color="red.500" ml={1}>
                      *
                    </Text>
                  </Label>
                  <Input
                    id="maxScore"
                    type="number"
                    {...register("maxScore", {
                      required: "Max Score is required",
                      valueAsNumber: true,
                      min: { value: 1, message: "Max Score must be at least 1" }
                    })}
                    step="any"
                    placeholder="Max Score"
                  />
                  {errors.maxScore && (
                    <Text color="red.500" fontSize="sm">
                      {errors.maxScore.message as string}
                    </Text>
                  )}
                </Box>
                {columnGroupsEnabled && (
                  <Box>
                    <Label htmlFor="columnGroup">Group</Label>
                    <ColumnGroupSelect value={groupChoice} onChange={setGroupChoice} />
                  </Box>
                )}
                <Box>
                  <Label htmlFor="slug">
                    Slug
                    <Text as="span" color="red.500" ml={1}>
                      *
                    </Text>
                  </Label>
                  <Input
                    id="slug"
                    {...register("slug", { required: "Slug is required" })}
                    placeholder="Slug"
                    disabled
                  />
                  {errors.slug && (
                    <Text color="red.500" fontSize="sm">
                      {errors.slug.message as string}
                    </Text>
                  )}
                </Box>
                <Box>
                  {canEditScoreExpression ? (
                    <ExpressionBuilder
                      expression={scoreExpression}
                      onExpressionChange={(val) =>
                        setValue("scoreExpression", val, { shouldDirty: true, shouldValidate: true })
                      }
                      editingColumnId={columnId}
                      isExpanded={isExpressionBuilderExpanded}
                      onExpandToggle={() => setIsExpressionBuilderExpanded((prev) => !prev)}
                      math={null}
                      renderExpression={renderExpressionValue}
                      maxScore={Number.isFinite(Number(maxScoreValue)) ? Number(maxScoreValue) : null}
                      onValidationChange={setValidation}
                    />
                  ) : (
                    <>
                      <Label htmlFor="scoreExpression">Score Expression</Label>
                      {/*
                        Use `readOnly` instead of `disabled` — a bare HTML
                        `disabled` attribute tells the browser to omit the
                        field from form submission (react-hook-form then
                        hands `undefined` back to `onSubmit`, which would
                        wipe the persisted `assignments(...)` expression
                        when the instructor saves a metadata-only edit).
                        `readOnly` keeps the field non-editable while still
                        letting react-hook-form read the registered value.
                      */}
                      <Textarea
                        id="scoreExpression"
                        readOnly
                        {...register("scoreExpression")}
                        placeholder="Score Expression"
                        rows={4}
                      />
                    </>
                  )}
                  {errors.scoreExpression && (
                    <Text color="red.500" fontSize="sm">
                      {errors.scoreExpression.message as string}
                    </Text>
                  )}
                  <ScoreExprDocs />
                </Box>
                {scoreExpression && (
                  <Box>
                    <Checkbox {...register("showCalculatedRanges")} checked={watch("showCalculatedRanges") ?? false}>
                      Show calculated grade range predictions to students
                    </Checkbox>
                    {errors.showCalculatedRanges && (
                      <Text color="red.500" fontSize="sm">
                        {errors.showCalculatedRanges.message as string}
                      </Text>
                    )}
                  </Box>
                )}
                <Box>
                  <Checkbox {...register("instructorOnly")} checked={watch("instructorOnly") ?? false}>
                    Staff-only column (hidden from students until you release it)
                  </Checkbox>
                </Box>
                <ColumnPolicyFields
                  value={policyDraft}
                  onChange={setPolicyDraft}
                  renderExpression={renderExpressionValue}
                />
                <Box>
                  <Label htmlFor="renderExpression">Render Expression</Label>
                  <Input id="renderExpression" {...register("renderExpression")} placeholder="Render Expression" />
                  {errors.renderExpression && (
                    <Text color="red.500" fontSize="sm">
                      {errors.renderExpression.message as string}
                    </Text>
                  )}
                  <RenderExprDocs />
                </Box>
                {errors.root && (
                  <Text color="red.500" fontSize="sm">
                    {errors.root.message as string}
                  </Text>
                )}
                <HStack justifyContent="flex-end">
                  <Button
                    type="submit"
                    colorPalette="green"
                    loading={isLoading}
                    disabled={
                      (canEditScoreExpression && shouldBlockSave(validation, scoreExpression)) ||
                      (columnGroupsEnabled && isIncompleteGroupChoice(groupChoice)) ||
                      !policyResult.ok
                    }
                  >
                    Save
                  </Button>
                  <Button type="button" variant="ghost" onClick={onClose}>
                    Cancel
                  </Button>
                </HStack>
              </VStack>
            </Dialog.Body>
          </Dialog.Content>
        </Dialog.Positioner>
      </Portal>
    </Dialog.Root>
  );
}

function ConvertMissingToZeroDialog({ columnId, onClose }: { columnId: number; onClose: () => void }) {
  const supabase = createClient();
  const [isConverting, setIsConverting] = useState(false);
  const column = useGradebookColumn(columnId);

  return (
    <Dialog.Root open={true} size={"md"} placement={"center"} lazyMount unmountOnExit>
      <Portal>
        <Dialog.Backdrop />
        <Dialog.Positioner>
          <Dialog.Content>
            <Dialog.Header>
              <Dialog.Title>Convert Missing to 0</Dialog.Title>
            </Dialog.Header>
            <Dialog.Body>
              <VStack gap={2} alignItems="flex-start">
                <Text>
                  &quot;Missing&quot; is a special value in Pawtograder to indicate that a student&apos;s grade for a
                  column has not been entered. Missing values do not count as 0s by default, and instead if a calculated
                  column depends on one, it is marked as &quot;not final.&quot; You should only convert missing values
                  to 0 if you are sure that you have finalized the grades for all students, and truly want to count this
                  item as 0. Are you sure you want to convert all missing values in column &quot;{column?.name}&quot; to
                  0? This action cannot be undone.
                </Text>
                <Text color="fg.error" fontWeight="bold">
                  All missing grades will be set to 0 with a note indicating the conversion.
                </Text>
                <HStack gap={2}>
                  <Button
                    colorPalette="red"
                    loading={isConverting}
                    onClick={async () => {
                      setIsConverting(true);
                      try {
                        // One server-side statement: it converts only cells that are still missing when
                        // it writes them (a grade entered meanwhile is kept), writes an override on
                        // assignment-backed columns so recalculation keeps the 0, and queues the
                        // recalculation of averages and topic standings that read this column.
                        const { error } = await supabase.rpc("convert_gradebook_column_missing_to_zero", {
                          p_column_id: columnId
                        });
                        if (error) throw error;

                        toaster.success({
                          title: "Success",
                          description: "Missing values have been converted to 0"
                        });

                        onClose();
                      } catch {
                        toaster.error({
                          title: "Error",
                          description: "Failed to convert missing values"
                        });
                      } finally {
                        setIsConverting(false);
                      }
                    }}
                  >
                    Convert Missing to 0
                  </Button>
                  <Button variant="ghost" onClick={onClose}>
                    Cancel
                  </Button>
                </HStack>
              </VStack>
            </Dialog.Body>
          </Dialog.Content>
        </Dialog.Positioner>
      </Portal>
    </Dialog.Root>
  );
}

function DeleteColumnDialog({ columnId, onClose }: { columnId: number; onClose: () => void }) {
  const errorRole = useStaffErrorRole();
  const supabase = createClient();
  const [isDeleting, setIsDeleting] = useState(false);
  const columns = useGradebookColumns();
  const gradebookController = useGradebookController();
  const dependentColumns = useMemo(() => {
    return columns.filter(
      (c) =>
        c.dependencies &&
        typeof c.dependencies === "object" &&
        "gradebook_columns" in c.dependencies &&
        (c.dependencies.gradebook_columns as number[])?.includes(columnId)
    );
  }, [columns, columnId]);
  return (
    <Dialog.Root open={true} size={"md"} placement={"center"} lazyMount unmountOnExit>
      <Portal>
        <Dialog.Backdrop />
        <Dialog.Positioner>
          <Dialog.Content>
            <Dialog.Header>
              <Dialog.Title>Delete Column</Dialog.Title>
            </Dialog.Header>
            <Dialog.Body>
              {dependentColumns.length > 0 ? (
                <>
                  <Text>
                    You can not currently delete this column because it is a dependency for the following columns:
                  </Text>
                  <List.Root as="ul">
                    {dependentColumns.map((c) => (
                      <List.Item key={c.id}>
                        <Text fontWeight="bold">{c.name}</Text> <Code>{c.score_expression}</Code>
                      </List.Item>
                    ))}
                  </List.Root>
                  Please edit the dependent columns to remove this column as a dependency before deleting this column.
                  <Button w="100%" variant="ghost" onClick={onClose}>
                    Close
                  </Button>
                </>
              ) : (
                <VStack gap={2} alignItems="flex-start">
                  <Text>
                    Are you sure you want to delete this column? This action cannot be undone. All grades for this
                    column will be permanently deleted.
                  </Text>
                  <Text color="fg.error" fontWeight="bold">
                    You should expect that there is no way to undo this.
                  </Text>
                  <HStack gap={2}>
                    <Button
                      colorPalette="red"
                      loading={isDeleting}
                      onClick={async () => {
                        setIsDeleting(true);
                        try {
                          const { error: studentsError } = await supabase
                            .from("gradebook_column_students")
                            .delete()
                            .eq("gradebook_column_id", columnId);
                          if (studentsError) throw studentsError;
                          // Rejects with a refused-write error when RLS refuses the delete.
                          await gradebookController.gradebook_columns.hardDelete(columnId);
                          onClose();
                        } catch (error) {
                          toaster.error({
                            title: "Error deleting gradebook column",
                            description: getErrorMessage(error, { role: errorRole })
                          });
                        } finally {
                          setIsDeleting(false);
                        }
                      }}
                    >
                      Delete Column
                    </Button>
                    <Button variant="ghost" onClick={onClose}>
                      Cancel
                    </Button>
                  </HStack>
                </VStack>
              )}
            </Dialog.Body>
          </Dialog.Content>
        </Dialog.Positioner>
      </Portal>
    </Dialog.Root>
  );
}

function ExternalDataAdvice({ externalData }: { externalData: GradebookColumnExternalData }) {
  return (
    <VStack gap={0} align="flex-start">
      <Text fontSize="sm" color="fg.default" fontWeight="medium">
        Imported from CSV
      </Text>
      <Text fontSize="sm" color="fg.default" fontWeight="medium">
        File: {externalData.fileName}
      </Text>
      <Text fontSize="sm" color="fg.default" fontWeight="medium">
        Date: <TimeZoneAwareDate date={externalData.date} format="compact" />
      </Text>
      <Text fontSize="sm" color="fg.default" fontWeight="medium">
        Creator:
      </Text>
      <PersonName uid={externalData.creator} showAvatar={false} />
    </VStack>
  );
}

function filterOptionsAllSelected<T extends { value: string }>(options: T[], selected: T[]): boolean {
  if (options.length === 0) return false;
  const selectedSet = new Set(selected.map((s) => s.value));
  return options.every((o) => selectedSet.has(o.value));
}

function FilterSelectAllNoneToolbar({
  onSelectAll,
  onSelectNone,
  disableSelectAll,
  disableSelectNone
}: {
  onSelectAll: () => void;
  onSelectNone: () => void;
  disableSelectAll: boolean;
  disableSelectNone: boolean;
}) {
  return (
    <HStack justifyContent="flex-end" gap={1} mb={2} flexWrap="wrap">
      <Button type="button" size="xs" variant="ghost" onClick={onSelectAll} disabled={disableSelectAll}>
        Select all
      </Button>
      <Button type="button" size="xs" variant="ghost" onClick={onSelectNone} disabled={disableSelectNone}>
        Select none
      </Button>
    </HStack>
  );
}

function useOnlyShowGradesFor(): string {
  const courseController = useCourseController();
  const [onlyShowGradesFor, setOnlyShowGradesFor] = useState(courseController.onlyShowGradesFor);
  useEffect(() => {
    const unsubscribe = courseController.subscribeOnlyShowGradesFor(setOnlyShowGradesFor);
    setOnlyShowGradesFor(courseController.onlyShowGradesFor);
    return unsubscribe;
  }, [courseController]);
  return onlyShowGradesFor;
}

// New component for filtering a gradebook column
function GradebookColumnFilter({
  columnName,
  column_id,
  values,
  columnModel,
  isOpen,
  onClose,
  triggerRef
}: {
  columnName: string;
  column_id: number;
  values: GradebookColumnStudent[];
  columnModel: Column<UserProfile, unknown>;
  isOpen: boolean;
  onClose: () => void;
  triggerRef: React.RefObject<HTMLElement>;
}) {
  const column = useGradebookColumn(column_id);
  const gradebookController = useGradebookController();
  const isObfuscated = useObfuscatedGradesMode();
  const onlyShowGradesFor = useOnlyShowGradesFor();
  const renderer = useMemo(() => gradebookController.getRendererForColumn(column_id), [gradebookController, column_id]);

  const uniqueValues = useMemo(() => {
    const visibleValues = isObfuscated ? values.filter((grade) => grade.student_id === onlyShowGradesFor) : values;
    return [...new Set(visibleValues.map((grade) => String(grade.score_override ?? grade.score ?? "")))];
  }, [values, isObfuscated, onlyShowGradesFor]);

  const formatFilterLabel = useCallback(
    (rawNumeric: string) => {
      const n = Number(rawNumeric);
      if (rawNumeric === "" || Number.isNaN(n)) {
        return rawNumeric;
      }
      return String(
        renderer({
          score: n,
          score_override: null,
          max_score: column.max_score,
          is_missing: false,
          is_excused: false,
          is_droppable: false,
          released: true
        })
      );
    },
    [renderer, column.max_score]
  );

  const selectOptions = useMemo(() => {
    const labelToRaws = new Map<string, string[]>();
    for (const raw of uniqueValues) {
      const label = formatFilterLabel(raw);
      const list = labelToRaws.get(label);
      if (list) {
        if (!list.includes(raw)) list.push(raw);
      } else {
        labelToRaws.set(label, [raw]);
      }
    }
    return [...labelToRaws.entries()]
      .map(([label, raws]) => {
        raws.sort((a, b) => {
          const na = Number(a);
          const nb = Number(b);
          if (!Number.isNaN(na) && !Number.isNaN(nb)) return na - nb;
          return a.localeCompare(b);
        });
        return {
          label,
          value: raws.join(GRADEBOOK_SCORE_FILTER_GROUP_SEP)
        };
      })
      .sort((a, b) => {
        const aFirst = a.value.split(GRADEBOOK_SCORE_FILTER_GROUP_SEP)[0] ?? "";
        const bFirst = b.value.split(GRADEBOOK_SCORE_FILTER_GROUP_SEP)[0] ?? "";
        const na = Number(aFirst);
        const nb = Number(bFirst);
        if (!Number.isNaN(na) && !Number.isNaN(nb)) return na - nb;
        return a.label.localeCompare(b.label);
      });
  }, [uniqueValues, formatFilterLabel]);

  const currentValue = columnModel.getFilterValue() as string | string[];
  const selectedOptions = Array.isArray(currentValue)
    ? currentValue.map((val) => {
        const firstRaw = val.includes(GRADEBOOK_SCORE_FILTER_GROUP_SEP)
          ? val.split(GRADEBOOK_SCORE_FILTER_GROUP_SEP)[0]
          : val;
        return { label: formatFilterLabel(firstRaw ?? val), value: val };
      })
    : currentValue
      ? [
          {
            label: formatFilterLabel(
              currentValue.includes(GRADEBOOK_SCORE_FILTER_GROUP_SEP)
                ? currentValue.split(GRADEBOOK_SCORE_FILTER_GROUP_SEP)[0]!
                : currentValue
            ),
            value: currentValue
          }
        ]
      : [];

  return (
    <PopoverRoot open={isOpen} onOpenChange={(details) => !details.open && onClose()}>
      <PopoverTrigger asChild>
        <Box ref={triggerRef} />
      </PopoverTrigger>
      <PopoverContent
        bg="bg.surface"
        border="1px solid"
        borderColor="border.muted"
        borderRadius="md"
        boxShadow="lg"
        minW="300px"
        maxW="400px"
        zIndex={1000}
      >
        <PopoverBody p={3}>
          {/* Header with close button */}
          <HStack justifyContent="space-between" mb={3}>
            <Text fontWeight="semibold" fontSize="sm">
              Filter {columnName}
            </Text>
            <IconButton size="xs" variant="ghost" onClick={onClose} aria-label="Close filter">
              <Icon as={LuX} boxSize={4} />
            </IconButton>
          </HStack>

          <FilterSelectAllNoneToolbar
            onSelectAll={() => columnModel.setFilterValue(selectOptions.map((o) => o.value))}
            onSelectNone={() => columnModel.setFilterValue("")}
            disableSelectAll={selectOptions.length === 0 || filterOptionsAllSelected(selectOptions, selectedOptions)}
            disableSelectNone={selectedOptions.length === 0}
          />

          {/* Filter input */}
          <Select
            size="sm"
            placeholder={`Filter ${columnName}...`}
            value={selectedOptions}
            onChange={(options) => {
              const values = Array.isArray(options) ? options.map((opt) => opt.value) : [];
              columnModel.setFilterValue(values.length > 0 ? values : "");
            }}
            options={selectOptions}
            isClearable
            isSearchable
            isMulti
            chakraStyles={{
              control: (provided) => ({
                ...provided,
                bg: "bg.surface",
                borderColor: "border.muted",
                _focus: { borderColor: "border.primary" }
              }),
              menu: (provided) => ({
                ...provided,
                bg: "bg.surface",
                border: "1px solid",
                borderColor: "border.muted"
              }),
              option: (provided, state) => ({
                ...provided,
                bg: state.isSelected ? "bg.primary" : state.isFocused ? "bg.subtle" : "bg.surface",
                color: state.isSelected ? "fg.inverse" : "fg.default",
                _hover: { bg: state.isSelected ? "bg.primary" : "bg.subtle" }
              })
            }}
          />
        </PopoverBody>
      </PopoverContent>
    </PopoverRoot>
  );
}

// Section filter component with enhanced select functionality
function SectionFilter({
  columnName,
  columnModel,
  isOpen,
  onClose,
  triggerRef,
  sections,
  type
}: {
  columnName: string;
  columnModel: Column<UserProfile, unknown>;
  isOpen: boolean;
  onClose: () => void;
  triggerRef: React.RefObject<HTMLElement>;
  sections: ClassSection[] | LabSection[];
  type: "class" | "lab";
}) {
  const selectOptions = useMemo(() => {
    return sections.map((section) => ({
      label: type === "class" ? section.name : `${section.name}`,
      value: String(section.id)
    }));
  }, [sections, type]);

  const currentValue = columnModel.getFilterValue() as string | string[];
  const selectedOptions = Array.isArray(currentValue)
    ? currentValue.map((val) => {
        const section = sections.find((s) => String(s.id) === val);
        return {
          label: section ? (type === "class" ? section.name : `${section.name}`) : val,
          value: val
        };
      })
    : currentValue
      ? [
          {
            label: sections.find((s) => String(s.id) === currentValue)?.name || currentValue,
            value: currentValue
          }
        ]
      : [];

  return (
    <PopoverRoot open={isOpen} onOpenChange={(details) => !details.open && onClose()}>
      <PopoverTrigger asChild>
        <Box ref={triggerRef} />
      </PopoverTrigger>
      <PopoverContent
        bg="bg.surface"
        border="1px solid"
        borderColor="border.muted"
        borderRadius="md"
        boxShadow="lg"
        minW="300px"
        maxW="400px"
        zIndex={1000}
      >
        <PopoverBody p={3}>
          <HStack justifyContent="space-between" mb={3}>
            <Text fontWeight="semibold" fontSize="sm">
              Filter {columnName}
            </Text>
            <IconButton size="xs" variant="ghost" onClick={onClose} aria-label="Close filter">
              <Icon as={LuX} boxSize={4} />
            </IconButton>
          </HStack>

          <FilterSelectAllNoneToolbar
            onSelectAll={() => columnModel.setFilterValue(selectOptions.map((o) => o.value))}
            onSelectNone={() => columnModel.setFilterValue("")}
            disableSelectAll={selectOptions.length === 0 || filterOptionsAllSelected(selectOptions, selectedOptions)}
            disableSelectNone={selectedOptions.length === 0}
          />

          <Select
            size="sm"
            placeholder={`Filter ${columnName}...`}
            value={selectedOptions}
            onChange={(options) => {
              const values = Array.isArray(options) ? options.map((opt) => opt.value) : [];
              columnModel.setFilterValue(values.length > 0 ? values : "");
            }}
            options={selectOptions}
            isClearable
            isSearchable
            isMulti
            chakraStyles={{
              control: (provided) => ({
                ...provided,
                bg: "bg.surface",
                borderColor: "border.muted",
                _focus: { borderColor: "border.primary" }
              }),
              menu: (provided) => ({
                ...provided,
                bg: "bg.surface",
                border: "1px solid",
                borderColor: "border.muted"
              }),
              option: (provided, state) => ({
                ...provided,
                bg: state.isSelected ? "bg.primary" : state.isFocused ? "bg.subtle" : "bg.surface",
                color: state.isSelected ? "fg.inverse" : "fg.default",
                _hover: { bg: state.isSelected ? "bg.primary" : "bg.subtle" }
              })
            }}
          />
        </PopoverBody>
      </PopoverContent>
    </PopoverRoot>
  );
}

function GenericColumnFilter({
  columnName,
  columnModel,
  isOpen,
  onClose,
  triggerRef,
  rowModel
}: {
  columnName: string;
  rowModel: RowModel<UserProfile>;
  columnModel: Column<UserProfile, unknown>;
  isOpen: boolean;
  onClose: () => void;
  triggerRef: React.RefObject<HTMLElement>;
}) {
  const uniqueValues = useMemo(() => {
    const accessor = columnModel.accessorFn;
    if (!accessor) {
      return [];
    }
    const ret = rowModel.rows
      .map((row, idx) => accessor(row.original, idx))
      .filter((v): v is string => typeof v === "string" && v.length > 0);
    return [...new Set(ret)];
  }, [rowModel, columnModel]);
  const selectOptions = useMemo(() => uniqueValues.map((value) => ({ label: value, value })), [uniqueValues]);

  const currentValue = columnModel.getFilterValue() as string | string[];
  const selectedOptions = Array.isArray(currentValue)
    ? currentValue.map((val) => ({ label: val, value: val }))
    : currentValue
      ? [{ label: currentValue, value: currentValue }]
      : [];

  return (
    <PopoverRoot open={isOpen} onOpenChange={(details) => !details.open && onClose()}>
      <PopoverTrigger asChild>
        <Box ref={triggerRef} />
      </PopoverTrigger>
      <PopoverContent
        bg="bg.surface"
        border="1px solid"
        borderColor="border.muted"
        borderRadius="md"
        boxShadow="lg"
        minW="300px"
        maxW="400px"
        zIndex={1000}
      >
        <PopoverBody p={3}>
          <FilterSelectAllNoneToolbar
            onSelectAll={() => columnModel.setFilterValue(selectOptions.map((o) => o.value))}
            onSelectNone={() => columnModel.setFilterValue("")}
            disableSelectAll={selectOptions.length === 0 || filterOptionsAllSelected(selectOptions, selectedOptions)}
            disableSelectNone={selectedOptions.length === 0}
          />
          <Select
            size="sm"
            placeholder={`Filter ${columnName}...`}
            value={selectedOptions}
            onChange={(options) => {
              const values = Array.isArray(options) ? options.map((opt) => opt.value) : [];
              columnModel.setFilterValue(values.length > 0 ? values : "");
            }}
            options={selectOptions}
            isClearable
            isSearchable
            isMulti
          />
        </PopoverBody>
      </PopoverContent>
    </PopoverRoot>
  );
}
function GenericGradebookColumnHeader({
  columnName,
  isSorted,
  toggleSorting,
  clearSorting,
  columnModel,
  header,
  coreRowModel,
  classSections,
  labSections,
  dragHandle
}: {
  columnName: string;
  isSorted: "asc" | "desc" | false;
  toggleSorting: (direction: boolean) => void;
  clearSorting: () => void;
  columnModel: Column<UserProfile, unknown>;
  header: Header<UserProfile, unknown>;
  coreRowModel: RowModel<UserProfile>;
  classSections?: ClassSection[];
  labSections?: LabSection[];
  dragHandle?: React.ReactNode;
}) {
  const [showFilter, setShowFilter] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  const isObfuscated = useObfuscatedGradesMode();
  const isPolicyCol = columnName.startsWith(POLICY_COL_PREFIX);
  const hideGradeControls = isObfuscated && isPolicyCol;

  useEffect(() => {
    if (hideGradeControls) setShowFilter(false);
  }, [hideGradeControls]);

  // Determine if this is a section column
  const isClassSection = columnName === "class_section";
  const isLabSection = columnName === "lab_section";
  const isSectionColumn = isClassSection || isLabSection;

  return (
    <VStack gap={0} alignItems="stretch" w="100%" minH="48px">
      {/* Main header content */}
      <Box
        ref={ref}
        position="relative"
        p={0}
        bg="bg.surface"
        borderBottom="1px solid"
        borderColor="border.muted"
        minH="32px"
        display="flex"
        flexDirection="column"
        justifyContent="space-between"
        alignItems="stretch"
      >
        <HStack
          w="100%"
          justify="space-between"
          align="flex-start"
          minH={`${GRADE_HEADER_TOOLBAR_ROW_PX}px`}
          flexShrink={0}
          px={0}
          gap={0}
        >
          <Box flexShrink={0}>{dragHandle}</Box>
          <MenuRoot>
            <MenuTrigger asChild>
              <IconButton size="2xs" variant="surface" aria-label="Column options" flexShrink={0} borderRadius={0}>
                <Icon as={FiChevronDown} />
              </IconButton>
            </MenuTrigger>
            <MenuContent minW="120px">
              <MenuItem
                value="filter"
                disabled={hideGradeControls}
                onClick={() => {
                  if (!hideGradeControls) setShowFilter(!showFilter);
                }}
              >
                <Icon as={FiFilter} boxSize={3} mr={2} />
                {showFilter ? "Hide Filter" : "Show Filter"}
              </MenuItem>
              <MenuItem
                value="asc"
                disabled={hideGradeControls}
                onClick={() => {
                  if (!hideGradeControls) toggleSorting(false);
                }}
              >
                {columnModel.getIsSorted() === "asc" && <Icon as={LuCheck} boxSize={3} mr={2} />}
                <Icon as={LuArrowUp} boxSize={3} mr={2} />
                Sort Ascending
              </MenuItem>
              <MenuItem
                value="desc"
                disabled={hideGradeControls}
                onClick={() => {
                  if (!hideGradeControls) toggleSorting(true);
                }}
              >
                {columnModel.getIsSorted() === "desc" && <Icon as={LuCheck} boxSize={3} mr={2} />}
                <Icon as={LuArrowDown} boxSize={3} mr={2} />
                Sort Descending
              </MenuItem>
              {isSorted && (
                <MenuItem value="clear" onClick={() => clearSorting()}>
                  Clear Sort
                </MenuItem>
              )}
            </MenuContent>
          </MenuRoot>
        </HStack>
        <Box px={1.5} pr={3} pb={0} flex="1" display="flex" flexDirection="column" justifyContent="space-between">
          <Text
            fontWeight="semibold"
            fontSize="sm"
            color="fg.default"
            lineHeight="tight"
            w="100%"
            minW={0}
            style={{
              userSelect: "none",
              display: "-webkit-box",
              WebkitLineClamp: GRADE_HEADER_MAX_TITLE_LINES,
              WebkitBoxOrient: "vertical",
              overflow: "hidden",
              wordBreak: "break-word"
            }}
          >
            {flexRender(header.column.columnDef.header, header.getContext())}
          </Text>
          {showFilter && isSectionColumn && (
            <SectionFilter
              columnName={columnName}
              columnModel={columnModel}
              isOpen={showFilter}
              onClose={() => setShowFilter(false)}
              triggerRef={ref}
              sections={isClassSection ? classSections || [] : labSections || []}
              type={isClassSection ? "class" : "lab"}
            />
          )}
          {showFilter && !hideGradeControls && !isSectionColumn && (
            <GenericColumnFilter
              columnName={columnName}
              columnModel={columnModel}
              isOpen={showFilter}
              onClose={() => setShowFilter(false)}
              triggerRef={ref}
              rowModel={coreRowModel}
            />
          )}
        </Box>
      </Box>
      <HStack alignItems="flex-end" w="100%" px={1.5}>
        <Box flex="1" display="flex" justifyContent="flex-end">
          {!hideGradeControls && columnModel?.getIsFiltered() && (
            <WrappedTooltip portalled content="Clear filter">
              <IconButton variant="ghost" colorPalette="gray" size="sm" onClick={() => setShowFilter(true)}>
                <Icon as={TbFilter} />
              </IconButton>
            </WrappedTooltip>
          )}
        </Box>
      </HStack>
    </VStack>
  );
}

type ReleaseSectionGroup = { id: number | null; name: string; studentIds: string[]; released: number };

// Unified header release-badge status for a single gradebook column (see GradebookColumnHeader).
type ReleaseStatus =
  | { kind: "staff_only" }
  | { kind: "calculated"; visibility: CalculatedColumnVisibility; note: string }
  | { kind: "released" }
  | { kind: "not_released" }
  | { kind: "mixed"; released: number; total: number };

type ProfileSectionData = {
  classSection: { id: number | null; name: string };
  labSection: { id: number | null; name: string };
};

/**
 * Maps each enrolled student's private_profile_id to their class- and lab-section id+name.
 * Shared by GradebookTable (the section grouping columns) and ReleaseStatsModal (the per-section
 * release breakdown) so the class/lab-section fetch and role iteration live in exactly one place.
 */
function useProfileIdToSectionData(): Record<string, ProfileSectionData> {
  const { course_id } = useParams();
  const students = useAllStudentRoles();
  const courseController = useCourseController();
  const { data: classSections } = useList<ClassSection>({
    resource: "class_sections",
    filters: [{ field: "class_id", operator: "eq", value: course_id as string }],
    queryOptions: { staleTime: Infinity, cacheTime: Infinity },
    pagination: { pageSize: 1000 }
  });
  const { data: labSections } = courseController.listLabSections();
  return useMemo(() => {
    const map: Record<string, ProfileSectionData> = {};
    students.forEach((role) => {
      if (role.role !== "student") return;
      const classSection = classSections?.data?.find((s) => s.id === role.class_section_id);
      const labSection = labSections?.find((s) => s.id === role.lab_section_id);
      map[role.private_profile_id] = {
        classSection: { id: role.class_section_id ?? null, name: classSection?.name ?? "No Section" },
        labSection: { id: role.lab_section_id ?? null, name: labSection?.name ?? "No Lab Section" }
      };
    });
    return map;
  }, [students, classSections?.data, labSections]);
}

/**
 * Single entry point for the per-student release RPC (set_gradebook_column_students_released),
 * shared by the column header's "Release visible" action and the release-details modal so the
 * RPC contract, busy state, and toast/error handling live in one place. Pass custom toast copy via
 * `opts` where the call site needs more specific wording.
 */
function useSetColumnStudentsReleased(columnId: number) {
  const supabase = useMemo(() => createClient(), []);
  const errorRole = useStaffErrorRole();
  const [isBusy, setIsBusy] = useState(false);
  const setReleased = useCallback(
    async (studentIds: string[], released: boolean, opts?: { successTitle?: string; successDescription?: string }) => {
      if (studentIds.length === 0) return;
      setIsBusy(true);
      try {
        const { error } = await supabase.rpc("set_gradebook_column_students_released", {
          p_column_id: columnId,
          p_student_ids: studentIds,
          p_released: released
        });
        if (error) throw error;
        toaster.create({
          title: opts?.successTitle ?? (released ? "Released" : "Unreleased"),
          description:
            opts?.successDescription ??
            `${released ? "Released" : "Unreleased"} for ${studentIds.length} student${
              studentIds.length === 1 ? "" : "s"
            }.`,
          type: "success"
        });
      } catch (error) {
        toaster.create({
          title: released ? "Failed to release" : "Failed to unrelease",
          description: getUserFacingErrorMessage(error, { role: errorRole }),
          type: "error"
        });
      } finally {
        setIsBusy(false);
      }
    },
    [columnId, errorRole, supabase]
  );
  return { setReleased, isBusy };
}

/**
 * One authoritative released flag per enrolled student for a column. Grades carry at most one row
 * per student here (pickGradebookEntryForCaller already prefers the private row), but we still key
 * by student and seed the whole roster so a student without a gradebook_column_students row counts
 * as not-released rather than being invisible. Shared by the header badge and the release modal so
 * their "N of M" totals agree.
 */
function useColumnReleasedByStudent(columnId: number): Map<string, boolean> {
  const grades = useGradebookColumnGrades(columnId);
  const students = useAllStudentRoles();
  return useMemo(() => {
    const m = new Map<string, boolean>();
    for (const g of grades) {
      if (!g.student_id) continue;
      if (!m.has(g.student_id) || g.is_private) m.set(g.student_id, Boolean(g.released));
    }
    for (const role of students) {
      if (role.role === "student" && !m.has(role.private_profile_id)) m.set(role.private_profile_id, false);
    }
    return m;
  }, [grades, students]);
}

/**
 * Detailed release breakdown for a single (normal) gradebook column: overall released/not totals
 * plus a per class-section and per lab-section breakdown, with inline release/unrelease actions.
 * Surfaces exactly which students can see their grade so instructors can reconcile a "mixed" column.
 */
function ReleaseStatsModal({
  columnId,
  visibleStudentIds,
  onClose
}: {
  columnId: number;
  visibleStudentIds: string[];
  onClose: () => void;
}) {
  const column = useGradebookColumn(columnId);
  const profileIdToSectionData = useProfileIdToSectionData();
  const { setReleased: apply, isBusy } = useSetColumnStudentsReleased(columnId);
  const releasedByStudent = useColumnReleasedByStudent(columnId);
  // Per-student release calls set_gradebook_column_students_released, which requires manage_gradebook (#1010).
  const canManageGradebook = useCapability("manage_gradebook");

  const buildGroups = useCallback(
    (kind: "class" | "lab"): ReleaseSectionGroup[] => {
      const byKey = new Map<string, ReleaseSectionGroup>();
      for (const [studentId, released] of releasedByStudent) {
        const sec = profileIdToSectionData[studentId];
        const section = kind === "class" ? sec?.classSection : sec?.labSection;
        const id = section?.id ?? null;
        const name = section?.name ?? (kind === "class" ? "No Section" : "No Lab Section");
        const key = String(id ?? `none:${name}`);
        const group = byKey.get(key) ?? { id, name, studentIds: [], released: 0 };
        group.studentIds.push(studentId);
        if (released) group.released += 1;
        byKey.set(key, group);
      }
      return Array.from(byKey.values()).sort((a, b) => a.name.localeCompare(b.name));
    },
    [releasedByStudent, profileIdToSectionData]
  );

  const totalStudents = releasedByStudent.size;
  const totalReleased = useMemo(
    () => Array.from(releasedByStudent.values()).filter(Boolean).length,
    [releasedByStudent]
  );
  const classGroups = useMemo(() => buildGroups("class"), [buildGroups]);
  const labGroups = useMemo(() => buildGroups("lab"), [buildGroups]);

  const renderSectionTable = (label: string, groups: ReleaseSectionGroup[]) => (
    <Box>
      <Text fontWeight="semibold" fontSize="sm" mb={1}>
        {label}
      </Text>
      <Table.Root size="sm" variant="outline">
        <Table.Header>
          <Table.Row>
            <Table.ColumnHeader>Section</Table.ColumnHeader>
            <Table.ColumnHeader textAlign="end">Released</Table.ColumnHeader>
            {canManageGradebook && <Table.ColumnHeader textAlign="end">Actions</Table.ColumnHeader>}
          </Table.Row>
        </Table.Header>
        <Table.Body>
          {groups.map((g) => {
            const allReleased = g.released === g.studentIds.length;
            const noneReleased = g.released === 0;
            return (
              <Table.Row key={`${label}-${g.id ?? g.name}`}>
                <Table.Cell>{g.name}</Table.Cell>
                <Table.Cell textAlign="end">
                  <Text
                    as="span"
                    color={allReleased ? "fg.success" : noneReleased ? "fg.muted" : "fg.warning"}
                    fontWeight="medium"
                  >
                    {g.released}/{g.studentIds.length}
                  </Text>
                </Table.Cell>
                {canManageGradebook && (
                  <Table.Cell textAlign="end">
                    <HStack gap={1} justify="flex-end">
                      <Button
                        size="2xs"
                        variant="outline"
                        colorPalette="green"
                        disabled={isBusy || allReleased}
                        onClick={() => apply(g.studentIds, true)}
                      >
                        Release
                      </Button>
                      <Button
                        size="2xs"
                        variant="outline"
                        colorPalette="orange"
                        disabled={isBusy || noneReleased}
                        onClick={() => apply(g.studentIds, false)}
                      >
                        Unrelease
                      </Button>
                    </HStack>
                  </Table.Cell>
                )}
              </Table.Row>
            );
          })}
        </Table.Body>
      </Table.Root>
    </Box>
  );

  return (
    <Dialog.Root open onOpenChange={(d) => (!d.open ? onClose() : undefined)} size="lg" lazyMount>
      <Dialog.Backdrop />
      <Dialog.Positioner>
        <Dialog.Content>
          <Dialog.Header>
            <Dialog.Title>Release details — {column?.name}</Dialog.Title>
          </Dialog.Header>
          <Dialog.Body>
            <VStack align="stretch" gap={4}>
              <HStack justify="space-between">
                <Text fontSize="sm" color="fg.muted">
                  {totalStudents === 0
                    ? "No students enrolled."
                    : totalReleased === totalStudents
                      ? "All students can see their grade."
                      : totalReleased === 0
                        ? "No students can see their grade yet."
                        : `${totalReleased} of ${totalStudents} students can see their grade (mixed).`}{" "}
                  <Link
                    href="https://docs.pawtograder.com/staff/gradebook#per-section-grade-release"
                    target="_blank"
                    rel="noopener noreferrer"
                    color="fg.info"
                    textDecoration="underline"
                  >
                    Per-section release guide
                  </Link>
                </Text>
                {canManageGradebook && (
                  <HStack gap={1}>
                    <Button
                      size="xs"
                      colorPalette="green"
                      variant="subtle"
                      disabled={isBusy || totalStudents === 0 || totalReleased === totalStudents}
                      onClick={() => apply(Array.from(releasedByStudent.keys()), true)}
                    >
                      Release all
                    </Button>
                    <Button
                      size="xs"
                      colorPalette="orange"
                      variant="subtle"
                      disabled={isBusy || totalStudents === 0 || totalReleased === 0}
                      onClick={() => apply(Array.from(releasedByStudent.keys()), false)}
                    >
                      Unrelease all
                    </Button>
                  </HStack>
                )}
              </HStack>
              {visibleStudentIds.length > 0 && visibleStudentIds.length < totalStudents && (
                <HStack justify="space-between">
                  <Text fontSize="sm" color="fg.muted">
                    Currently filtered view: {visibleStudentIds.length} student
                    {visibleStudentIds.length === 1 ? "" : "s"}
                  </Text>
                  {canManageGradebook && (
                    <HStack gap={1}>
                      <Button
                        size="xs"
                        variant="outline"
                        colorPalette="green"
                        disabled={isBusy}
                        onClick={() => apply(visibleStudentIds, true)}
                      >
                        Release visible
                      </Button>
                      <Button
                        size="xs"
                        variant="outline"
                        colorPalette="orange"
                        disabled={isBusy}
                        onClick={() => apply(visibleStudentIds, false)}
                      >
                        Unrelease visible
                      </Button>
                    </HStack>
                  )}
                </HStack>
              )}
              {classGroups.length > 0 && renderSectionTable("By class section", classGroups)}
              {labGroups.length > 0 && renderSectionTable("By lab section", labGroups)}
            </VStack>
          </Dialog.Body>
          <Dialog.Footer>
            <Button variant="ghost" onClick={onClose}>
              Close
            </Button>
          </Dialog.Footer>
        </Dialog.Content>
      </Dialog.Positioner>
    </Dialog.Root>
  );
}

/**
 * Provides the student private_profile_ids currently visible after row filters (e.g. a section
 * filter) to column headers, without threading props through the drag-and-drop header wrappers.
 */
type GradebookVisibleStudents = { visibleStudentIds: string[]; totalStudentCount: number };
const GradebookVisibleStudentsContext = createContext<GradebookVisibleStudents>({
  visibleStudentIds: [],
  totalStudentCount: 0
});
function useGradebookVisibleStudents(): GradebookVisibleStudents {
  return useContext(GradebookVisibleStudentsContext);
}

function GradebookColumnHeader({
  column_id,
  isSorted,
  toggleSorting,
  clearSorting,
  columnModel,
  dragHandle
}: {
  column_id: number;
  isSorted: "asc" | "desc" | false;
  toggleSorting: (direction: boolean) => void;
  clearSorting: () => void;
  columnModel: Column<UserProfile, unknown>;
  dragHandle?: React.ReactNode;
}) {
  const { visibleStudentIds } = useGradebookVisibleStudents();
  const errorRole = useStaffErrorRole();
  const column = useGradebookColumn(column_id);
  const gradebookController = useGradebookController();
  const areAllDependenciesReleased = useAreAllDependenciesReleased(column_id);
  const assignmentDependencyRelease = useAssignmentDependencyRelease(column_id);
  const allGrades = useGradebookColumnGrades(column_id);
  const scale = useMemo(() => scaleForColumn(column), [column]);
  const isObfuscated = useObfuscatedGradesMode();
  const onlyShowGradesFor = useOnlyShowGradesFor();
  const visibleFilterGrades = useMemo(
    () => (isObfuscated ? allGrades.filter((grade) => grade.student_id === onlyShowGradesFor) : allGrades),
    [allGrades, isObfuscated, onlyShowGradesFor]
  );
  const { policy: gradingPolicy } = useGradebookGradingPolicy();
  const showHeaderDistributions = resolveInstructorDisplay(gradingPolicy).show_header_distributions;
  // Class-wide counts per label ("13✓ · 2✗") for a scaled column (excluding excused cells).
  const distribution = useMemo(
    () =>
      scale && !isObfuscated && showHeaderDistributions
        ? distributionText(
            scale,
            allGrades.filter((g) => !g.is_excused).map((g) => g.score_override ?? g.score)
          )
        : null,
    [scale, allGrades, isObfuscated, showHeaderDistributions]
  );
  const showMaxScore = column.show_max_score !== false;

  // Check for mixed release status (some students have released grades, others don't)
  const hasMixedReleaseStatus = useMemo(() => {
    if (allGrades.length === 0) return false;

    const releasedCount = allGrades.filter((grade) => grade.released).length;
    const totalCount = allGrades.length;

    // Mixed status: some but not all grades are released
    return releasedCount > 0 && releasedCount < totalCount;
  }, [allGrades]);

  // Unified release status used by the header badge. Applies to every column type so instructors
  // can tell at a glance what students see (issue #524). For normal columns it is derived from the
  // per-student rows (so a per-section release reads as "mixed"); calculated columns follow their
  // dependencies; staff-only columns are hidden until released.
  const isRefetching = useGradebookRefetchStatus();
  // One authoritative released flag per enrolled student (roster-seeded), shared with the release
  // modal so the badge's "N of M" matches the modal's breakdown.
  const releasedByStudent = useColumnReleasedByStudent(column_id);
  const liveReleaseStatus = useMemo((): ReleaseStatus => {
    if (column.instructor_only) return { kind: "staff_only" };
    if (column.score_expression) {
      const visibility = calculatedColumnVisibility({
        hasColumnDependencies: Boolean(
          (column.dependencies as { gradebook_columns?: number[] } | null)?.gradebook_columns?.length
        ),
        columnDependenciesReleased: areAllDependenciesReleased,
        assignments: assignmentDependencyRelease
      });
      return {
        kind: "calculated",
        visibility,
        note: calculatedColumnVisibilityNote(visibility, assignmentDependencyRelease)
      };
    }
    const total = releasedByStudent.size;
    const releasedCount = Array.from(releasedByStudent.values()).filter(Boolean).length;
    if (total === 0) return { kind: column.released ? "released" : "not_released" };
    if (releasedCount === 0) return { kind: "not_released" };
    if (releasedCount === total) return { kind: "released" };
    return { kind: "mixed", released: releasedCount, total };
  }, [
    column.instructor_only,
    column.score_expression,
    column.released,
    column.dependencies,
    areAllDependenciesReleased,
    assignmentDependencyRelease,
    releasedByStudent
  ]);
  // During a refetch, useGradebookColumnGrades blanks to [] to avoid showing partial data. For a
  // normal column that would make `total === 0` momentarily fall back to column.released and flip a
  // mixed/released badge to "Not released". Retain the last computed status across that transient
  // blank instead of downgrading it.
  const lastStableStatusRef = useRef<ReleaseStatus>(liveReleaseStatus);
  const isBlankingRefetch =
    isRefetching && !column.instructor_only && !column.score_expression && allGrades.length === 0;
  if (!isBlankingRefetch) {
    lastStableStatusRef.current = liveReleaseStatus;
  }
  const releaseStatus = isBlankingRefetch ? lastStableStatusRef.current : liveReleaseStatus;
  const [isEditing, setIsEditing] = useState(false);
  const [isDeleting, setIsDeleting] = useState(false);
  const [isConvertingMissing, setIsConvertingMissing] = useState(false);
  const [showFilter, setShowFilter] = useState(false);
  useEffect(() => {
    if (isObfuscated) {
      setShowFilter(false);
    }
  }, [isObfuscated]);
  const [isMovingLeft, setIsMovingLeft] = useState(false);
  const [isMovingRight, setIsMovingRight] = useState(false);
  const [isChoosingGroup, setIsChoosingGroup] = useState(false);
  const [isChoosingTopic, setIsChoosingTopic] = useState(false);
  const { enabled: topicsEnabled } = useTopicsContext();
  const groupAwareMove = useGroupAwareColumnMove(column_id);
  const columnGroupActions = useColumnGroupActions();
  const [isReleasing, setIsReleasing] = useState(false);
  const [isUnreleasing, setIsUnreleasing] = useState(false);
  const [showReleaseStats, setShowReleaseStats] = useState(false);
  const { setReleased: setColumnStudentsReleased, isBusy: isReleasingVisible } =
    useSetColumnStudentsReleased(column_id);
  // Editing, moving, releasing and deleting a column need manage_gradebook (#1010).
  const canManageGradebook = useCapability("manage_gradebook");
  // Convert Missing to 0 writes cells, which also needs manage_gradebook (hidden if it's turned off mid-session).
  const showConvertMissing =
    canManageGradebook && (!column.score_expression || column.score_expression.startsWith("assignments("));
  const supabase = useMemo(() => createClient(), []);
  const headerRef = useRef<HTMLDivElement>(null);
  const isMovingRef = useRef(false);

  const moveLeft = useCallback(async () => {
    if (isMovingRef.current) return;
    // With stored groups, a grouped column moves within its group and an ungrouped one steps over
    // a whole group; the new order goes through the reorder RPC, which keeps groups contiguous.
    if (groupAwareMove.enabled) {
      const order = groupAwareMove.left;
      if (!order) return;
      isMovingRef.current = true;
      setIsMovingLeft(true);
      try {
        await columnGroupActions.reorder(order);
        toaster.create({
          title: "Column moved left",
          description: `Successfully moved "${column.name}" to the left`,
          type: "success"
        });
      } catch {
        // toasted by the action
      } finally {
        isMovingRef.current = false;
        setIsMovingLeft(false);
      }
      return;
    }
    if (column.sort_order == null) return;

    isMovingRef.current = true;
    setIsMovingLeft(true);
    try {
      const { error } = await supabase.rpc("gradebook_column_move_left", {
        p_column_id: column_id
      });

      if (error) throw error;
      await gradebookController.gradebook_columns.refetchByIds([column_id]);

      toaster.create({
        title: "Column moved left",
        description: `Successfully moved "${column.name}" to the left`,
        type: "success"
      });
    } catch (error) {
      toaster.create({
        title: "Failed to move column",
        description: getUserFacingErrorMessage(error, { role: errorRole }),
        type: "error"
      });
    } finally {
      isMovingRef.current = false;
      setIsMovingLeft(false);
    }
  }, [errorRole, column_id, column, supabase, gradebookController, groupAwareMove, columnGroupActions]);

  const moveRight = useCallback(async () => {
    if (isMovingRef.current) return;
    // With stored groups, a grouped column moves within its group and an ungrouped one steps over
    // a whole group; the new order goes through the reorder RPC, which keeps groups contiguous.
    if (groupAwareMove.enabled) {
      const order = groupAwareMove.right;
      if (!order) return;
      isMovingRef.current = true;
      setIsMovingRight(true);
      try {
        await columnGroupActions.reorder(order);
        toaster.create({
          title: "Column moved right",
          description: `Successfully moved "${column.name}" to the right`,
          type: "success"
        });
      } catch {
        // toasted by the action
      } finally {
        isMovingRef.current = false;
        setIsMovingRight(false);
      }
      return;
    }
    if (column.sort_order == null) return;

    isMovingRef.current = true;
    setIsMovingRight(true);
    try {
      const { error } = await supabase.rpc("gradebook_column_move_right", {
        p_column_id: column_id
      });

      if (error) throw error;

      await gradebookController.gradebook_columns.refetchByIds([column_id]);

      toaster.create({
        title: "Column moved right",
        description: `Successfully moved "${column.name}" to the right`,
        type: "success"
      });
    } catch (error) {
      toaster.create({
        title: "Failed to move column",
        description: getUserFacingErrorMessage(error, { role: errorRole }),
        type: "error"
      });
    } finally {
      isMovingRef.current = false;
      setIsMovingRight(false);
    }
  }, [errorRole, column_id, column, supabase, gradebookController, groupAwareMove, columnGroupActions]);

  const releaseColumn = useCallback(async () => {
    if (column.instructor_only) {
      // Block release while grades are being recalculated
      const hasRecalculating = allGrades.some((grade) => grade.is_recalculating);
      if (hasRecalculating) {
        toaster.create({
          title: "Column is recalculating",
          description: "Some grades are still being recalculated. Please try again in a moment.",
          type: "error"
        });
        return;
      }

      const confirmed = window.confirm(
        `Releasing "${column.name}" will make it permanently visible to students and it will behave as a normal column. This cannot be undone. Continue?`
      );
      if (!confirmed) return;
    }

    setIsReleasing(true);
    try {
      if (column.instructor_only) {
        // Atomic: release + clear instructor_only in a single transaction
        const { error } = await supabase.rpc("release_instructor_only_gradebook_column", {
          p_column_id: column_id
        });
        if (error) throw error;
      } else {
        // Only while the column is still not staff-only: if someone made it staff-only since this
        // page loaded, releasing it would show every cell to students.
        const { data: releasedRows, error } = await supabase
          .from("gradebook_columns")
          .update({ released: true })
          .eq("id", column_id)
          .eq("instructor_only", false)
          .select("id");
        if (error) throw error;
        if (!releasedRows || releasedRows.length === 0) {
          await gradebookController.gradebook_columns.refetchByIds([column_id]);
          throw new Error(
            `"${column.name}" was not released: it changed since this page loaded (made staff-only or deleted), or you can no longer release it. Reload and try again.`
          );
        }
      }

      await gradebookController.gradebook_columns.refetchByIds([column_id]);

      toaster.create({
        title: "Column released",
        description: `Successfully released "${column.name}" column`,
        type: "success"
      });
    } catch (error) {
      toaster.create({
        title: "Failed to release column",
        description: getUserFacingErrorMessage(error, { role: errorRole }),
        type: "error"
      });
    } finally {
      setIsReleasing(false);
    }
  }, [errorRole, column_id, column, supabase, gradebookController, allGrades]);

  const unreleaseColumn = useCallback(async () => {
    setIsUnreleasing(true);
    try {
      const { error } = await supabase.from("gradebook_columns").update({ released: false }).eq("id", column_id);

      if (error) throw error;

      await gradebookController.gradebook_columns.refetchByIds([column_id]);

      toaster.create({
        title: "Column unreleased",
        description: `Successfully unreleased "${column.name}" column`,
        type: "success"
      });
    } catch (error) {
      toaster.create({
        title: "Failed to unrelease column",
        description: getUserFacingErrorMessage(error, { role: errorRole }),
        type: "error"
      });
    } finally {
      setIsUnreleasing(false);
    }
  }, [errorRole, column_id, column, supabase, gradebookController]);

  // Per-section / per-visible release: acts on the students currently visible after row filters
  // (e.g. a lab-section filter). Only valid for normal columns — calculated columns derive their
  // release from dependencies, and instructor-only columns use the permanent atomic release path.
  const canReleasePerStudent = !column.score_expression && !column.instructor_only;
  const releaseVisible = useCallback(
    (released: boolean) => {
      const studentIds = visibleStudentIds ?? [];
      if (studentIds.length === 0) {
        toaster.create({
          title: "No visible students",
          description: "There are no students in the current filtered view to update.",
          type: "warning"
        });
        return;
      }
      return setColumnStudentsReleased(studentIds, released, {
        successTitle: released ? "Released to visible students" : "Unreleased for visible students",
        successDescription: `${released ? "Released" : "Unreleased"} "${column.name}" for ${studentIds.length} student${
          studentIds.length === 1 ? "" : "s"
        }.`
      });
    },
    [setColumnStudentsReleased, column.name, visibleStudentIds]
  );

  const toolTipText = useMemo(() => {
    const ret: string[] = [];
    if (column.description) {
      ret.push(`Description: ${column.description}`);
    }
    if (column.score_expression) {
      ret.push(`Auto-calculated using: ${column.score_expression}`);
      if (releaseStatus.kind === "calculated") {
        ret.push(releaseStatus.note);
      }

      // Add mixed release status information
      if (hasMixedReleaseStatus) {
        const releasedCount = allGrades.filter((grade) => grade.released).length;
        const totalCount = allGrades.length;
        ret.push(`Mixed release status: ${releasedCount}/${totalCount} students can see their grades`);
      }
    }
    if (column.instructor_only) {
      ret.push("Staff-only: hidden from students until released");
    }
    if (column.render_expression) {
      ret.push(`Rendered as ${column.render_expression}`);
    }
    if (!column.score_expression && !column.instructor_only) {
      if (releaseStatus.kind === "mixed") {
        ret.push(`Mixed: ${releaseStatus.released}/${releaseStatus.total} students can see their grade`);
      } else if (releaseStatus.kind === "released") {
        ret.push("Released to all students");
      } else {
        ret.push("Not released to students");
      }
    }
    return (
      <VStack gap={0} align="flex-start">
        {ret.map((t) => (
          <Text key={t}>{t}</Text>
        ))}
      </VStack>
    );
  }, [column, hasMixedReleaseStatus, allGrades, releaseStatus]);

  return (
    <VStack gap={0} alignItems="stretch" w="100%" minH="48px" height="100%">
      {isChoosingTopic && (
        <ColumnTopicDialog
          columnId={column_id}
          columnName={column.name}
          currentTopicId={column.topic_id}
          currentAttempt={column.attempt_number}
          onClose={() => setIsChoosingTopic(false)}
        />
      )}
      {isChoosingGroup && (
        <MoveToGroupDialog
          columnId={column_id}
          columnName={column.name}
          currentGroupId={column.group_id}
          onClose={() => setIsChoosingGroup(false)}
        />
      )}
      {isEditing && (
        <EditColumnDialog
          columnId={column_id}
          onClose={() => {
            setIsEditing(false);
          }}
        />
      )}
      {isDeleting && (
        <DeleteColumnDialog
          columnId={column_id}
          onClose={() => {
            setIsDeleting(false);
          }}
        />
      )}
      {isConvertingMissing && (
        <ConvertMissingToZeroDialog
          columnId={column_id}
          onClose={() => {
            setIsConvertingMissing(false);
          }}
        />
      )}
      {showReleaseStats && (
        <ReleaseStatsModal
          columnId={column_id}
          visibleStudentIds={visibleStudentIds}
          onClose={() => setShowReleaseStats(false)}
        />
      )}

      {/* Main header content */}
      <Box
        ref={headerRef}
        position="relative"
        h="100%"
        p={0}
        bg="bg.surface"
        borderBottom="1px solid"
        borderColor="border.muted"
        minH="32px"
        display="flex"
        flexDirection="column"
        justifyContent="space-between"
        alignItems="stretch"
      >
        <HStack
          w="100%"
          justify="space-between"
          align="flex-start"
          minH={`${GRADE_HEADER_TOOLBAR_ROW_PX}px`}
          flexShrink={0}
          px={0}
          gap={0}
        >
          <Box flexShrink={0}>{dragHandle}</Box>
          <MenuRoot>
            <MenuTrigger asChild>
              <IconButton size="2xs" variant="surface" aria-label="Column options" flexShrink={0} borderRadius={0}>
                <Icon as={FiChevronDown} />
              </IconButton>
            </MenuTrigger>
            <MenuContent minW="160px">
              <MenuItem
                value="filter"
                onClick={() => {
                  if (!isObfuscated) setShowFilter(!showFilter);
                }}
                disabled={isObfuscated}
                _disabled={{ opacity: 0.5, cursor: "not-allowed" }}
              >
                <Icon as={FiFilter} boxSize={3} mr={2} />
                {showFilter ? "Hide Filter" : "Show Filter"}
              </MenuItem>
              <MenuSeparator />
              <MenuItem value="asc" onClick={() => toggleSorting(false)}>
                {isSorted === "asc" && <Icon as={LuCheck} boxSize={3} mr={2} />}
                <Icon as={LuArrowUp} boxSize={3} mr={2} />
                Sort Ascending
              </MenuItem>
              <MenuItem value="desc" onClick={() => toggleSorting(true)}>
                {isSorted === "desc" && <Icon as={LuCheck} boxSize={3} mr={2} />}
                <Icon as={LuArrowDown} boxSize={3} mr={2} />
                Sort Descending
              </MenuItem>
              {isSorted && (
                <MenuItem value="clear" onClick={() => clearSorting()}>
                  Clear Sort
                </MenuItem>
              )}
              {canManageGradebook && (
                <>
                  <MenuSeparator />
                  <MenuItem value="edit" onClick={() => setIsEditing(true)}>
                    <Icon as={LuPencil} boxSize={3} mr={2} />
                    Edit Column
                  </MenuItem>
                  {topicsEnabled && (
                    <MenuItem value="topic" onClick={() => setIsChoosingTopic(true)}>
                      <Icon as={LuLayers} boxSize={3} mr={2} />
                      Topic…
                    </MenuItem>
                  )}
                  {groupAwareMove.enabled && (
                    <MenuItem value="group" onClick={() => setIsChoosingGroup(true)}>
                      <Icon as={LuGroup} boxSize={3} mr={2} />
                      Group…
                    </MenuItem>
                  )}
                  <MenuItem
                    value="moveLeft"
                    onClick={moveLeft}
                    disabled={isMovingLeft || isMovingRight || (groupAwareMove.enabled && !groupAwareMove.left)}
                    _disabled={{ opacity: 0.5, cursor: "not-allowed" }}
                  >
                    {isMovingLeft ? <Spinner size="xs" mr={2} /> : <Icon as={LuArrowLeft} boxSize={3} mr={2} />}
                    Move Left
                  </MenuItem>
                  <MenuItem
                    value="moveRight"
                    onClick={moveRight}
                    disabled={isMovingLeft || isMovingRight || (groupAwareMove.enabled && !groupAwareMove.right)}
                    _disabled={{ opacity: 0.5, cursor: "not-allowed" }}
                  >
                    {isMovingRight ? <Spinner size="xs" mr={2} /> : <Icon as={LuArrowRight} boxSize={3} mr={2} />}
                    Move Right
                  </MenuItem>
                </>
              )}
              {canManageGradebook && (!column.score_expression || column.instructor_only) && (
                <>
                  <MenuSeparator />
                  <MenuItem
                    value="release"
                    onClick={releaseColumn}
                    disabled={isReleasing || isUnreleasing}
                    _disabled={{ opacity: 0.5, cursor: "not-allowed" }}
                  >
                    {isReleasing ? <Spinner size="xs" mr={2} /> : <Icon as={LuCheck} boxSize={3} mr={2} />}
                    Release Column
                  </MenuItem>
                  <MenuItem
                    value="unrelease"
                    onClick={unreleaseColumn}
                    disabled={isReleasing || isUnreleasing}
                    _disabled={{ opacity: 0.5, cursor: "not-allowed" }}
                  >
                    {isUnreleasing ? <Spinner size="xs" mr={2} /> : <Icon as={LuX} boxSize={3} mr={2} />}
                    Unrelease Column
                  </MenuItem>
                  {canReleasePerStudent && (
                    <>
                      <MenuItem
                        value="releaseVisible"
                        onClick={() => releaseVisible(true)}
                        disabled={isReleasingVisible || (visibleStudentIds?.length ?? 0) === 0}
                        _disabled={{ opacity: 0.5, cursor: "not-allowed" }}
                      >
                        {isReleasingVisible ? <Spinner size="xs" mr={2} /> : <Icon as={TbEye} boxSize={3} mr={2} />}
                        Release visible students ({visibleStudentIds?.length ?? 0})
                      </MenuItem>
                      <MenuItem
                        value="unreleaseVisible"
                        onClick={() => releaseVisible(false)}
                        disabled={isReleasingVisible || (visibleStudentIds?.length ?? 0) === 0}
                        _disabled={{ opacity: 0.5, cursor: "not-allowed" }}
                      >
                        {isReleasingVisible ? <Spinner size="xs" mr={2} /> : <Icon as={TbEyeOff} boxSize={3} mr={2} />}
                        Unrelease visible students ({visibleStudentIds?.length ?? 0})
                      </MenuItem>
                      <MenuItem value="releaseDetails" onClick={() => setShowReleaseStats(true)}>
                        <Icon as={LucideInfo} boxSize={3} mr={2} />
                        Release details…
                      </MenuItem>
                    </>
                  )}
                </>
              )}
              {canManageGradebook && <MenuSeparator />}
              {showConvertMissing && (
                <MenuItem
                  value="convertMissing"
                  onClick={() => setIsConvertingMissing(true)}
                  color="fg.error"
                  _hover={{ bg: "bg.error", color: "fg.error" }}
                >
                  <Icon as={LuCalculator} boxSize={3} mr={2} />
                  Convert Missing to 0
                </MenuItem>
              )}
              {canManageGradebook && (
                <MenuItem
                  value="delete"
                  onClick={() => setIsDeleting(true)}
                  color="fg.error"
                  _hover={{ bg: "bg.error", color: "fg.error" }}
                >
                  <Icon as={LuTrash} boxSize={3} mr={2} />
                  Delete Column
                </MenuItem>
              )}
            </MenuContent>
          </MenuRoot>
        </HStack>

        <Box px={1.5} pr={3} pb={0} flex="1" display="flex" flexDirection="column" justifyContent="space-between">
          <WrappedTooltip portalled content={toolTipText}>
            <Text
              fontWeight="semibold"
              fontSize="sm"
              color="fg.default"
              lineHeight="tight"
              w="100%"
              minW={0}
              style={{
                userSelect: "none",
                display: "-webkit-box",
                WebkitLineClamp: GRADE_HEADER_MAX_TITLE_LINES,
                WebkitBoxOrient: "vertical",
                overflow: "hidden",
                wordBreak: "break-word"
              }}
            >
              {column.name}
            </Text>
          </WrappedTooltip>
          {showFilter && !isObfuscated && (
            <GradebookColumnFilter
              columnName={column.name}
              column_id={column_id}
              values={visibleFilterGrades}
              columnModel={columnModel}
              isOpen={showFilter && !isObfuscated}
              onClose={() => setShowFilter(false)}
              triggerRef={headerRef}
            />
          )}
          <HStack gap={2} mt={0.5} justifyContent="space-between" w="100%" minW="fit-content">
            <HStack>
              {column.external_data && (
                <Box position="relative" zIndex={1}>
                  <Tooltip.Root lazyMount>
                    <Tooltip.Trigger asChild>
                      <Box position="relative" zIndex={1}>
                        <Icon as={LuFile} size="sm" color="fg.info" />
                      </Box>
                    </Tooltip.Trigger>
                    <Portal>
                      <Tooltip.Positioner style={{ zIndex: 10000 }}>
                        <Tooltip.Content>
                          <ExternalDataAdvice externalData={column.external_data as GradebookColumnExternalData} />
                        </Tooltip.Content>
                      </Tooltip.Positioner>
                    </Portal>
                  </Tooltip.Root>
                </Box>
              )}
              {releaseStatus.kind === "staff_only" ? (
                <Box position="relative" zIndex={1}>
                  <WrappedTooltip portalled content="Staff-only: hidden from students until released">
                    <Icon as={LucideInfo} size="sm" color="purple.500" />
                  </WrappedTooltip>
                </Box>
              ) : releaseStatus.kind === "calculated" ? (
                <Box position="relative" zIndex={1}>
                  <WrappedTooltip portalled content={`Calculated. ${releaseStatus.note}`}>
                    <Icon
                      as={
                        releaseStatus.visibility === "released"
                          ? FaLockOpen
                          : releaseStatus.visibility === "not_released"
                            ? FaLock
                            : LucideInfo
                      }
                      size="sm"
                      color={
                        releaseStatus.visibility === "released"
                          ? "green.500"
                          : releaseStatus.visibility === "not_released"
                            ? "orange.500"
                            : releaseStatus.visibility === "mixed"
                              ? "yellow.600"
                              : "blue.500"
                      }
                      data-release-visibility={releaseStatus.visibility}
                    />
                  </WrappedTooltip>
                </Box>
              ) : releaseStatus.kind === "mixed" ? (
                <Box
                  as="button"
                  position="relative"
                  zIndex={1}
                  cursor="pointer"
                  bg="transparent"
                  border="none"
                  onClick={() => setShowReleaseStats(true)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter" || e.key === " ") {
                      e.preventDefault();
                      setShowReleaseStats(true);
                    }
                  }}
                  aria-label="View release details"
                >
                  <WrappedTooltip
                    portalled
                    content={`Mixed: ${releaseStatus.released} of ${releaseStatus.total} students can see their grade — click for details`}
                  >
                    <Icon as={LucideInfo} size="sm" color="red.500" />
                  </WrappedTooltip>
                </Box>
              ) : releaseStatus.kind === "released" ? (
                <Box
                  as="button"
                  position="relative"
                  zIndex={1}
                  cursor="pointer"
                  bg="transparent"
                  border="none"
                  onClick={() => setShowReleaseStats(true)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter" || e.key === " ") {
                      e.preventDefault();
                      setShowReleaseStats(true);
                    }
                  }}
                  aria-label="View release details"
                >
                  <WrappedTooltip portalled content="Released to all students">
                    <Icon as={FaLockOpen} size="sm" color="green.500" />
                  </WrappedTooltip>
                </Box>
              ) : (
                <Box
                  as="button"
                  position="relative"
                  zIndex={1}
                  cursor="pointer"
                  bg="transparent"
                  border="none"
                  onClick={() => setShowReleaseStats(true)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter" || e.key === " ") {
                      e.preventDefault();
                      setShowReleaseStats(true);
                    }
                  }}
                  aria-label="View release details"
                >
                  <WrappedTooltip portalled content="Not released to students">
                    <Icon as={FaLock} size="sm" color="orange.500" />
                  </WrappedTooltip>
                </Box>
              )}
            </HStack>
            {scale && !isObfuscated && showHeaderDistributions ? (
              <Text
                fontSize="xs"
                color="fg.muted"
                fontWeight="medium"
                truncate
                minW={0}
                data-gradebook-scale-distribution=""
                title={`${distribution || "No scores yet"}${showMaxScore ? ` · Max: ${column.max_score ?? "N/A"}` : ""}`}
              >
                {distribution || "—"}
              </Text>
            ) : (
              showMaxScore && (
                <Text fontSize="xs" color="fg.muted" fontWeight="medium" minW="fit-content">
                  Max: {column.max_score ?? "N/A"}
                </Text>
              )
            )}
            {!isObfuscated && columnModel?.getIsFiltered() && (
              <WrappedTooltip portalled content="Clear filter">
                <IconButton variant="ghost" colorPalette="gray" size="sm" onClick={() => setShowFilter(true)}>
                  <Icon as={TbFilter} />
                </IconButton>
              </WrappedTooltip>
            )}
          </HStack>
        </Box>
      </Box>
    </VStack>
  );
}

function GradebookGapDropTarget({
  gapIndex,
  boundaryLeftPx,
  leafHeaderHeight,
  showHitLayer,
  lineVisible
}: {
  gapIndex: number;
  boundaryLeftPx: number;
  leafHeaderHeight: number;
  showHitLayer: boolean;
  lineVisible: boolean;
}) {
  const id = `${GRADEBOOK_GAP_PREFIX}${gapIndex}`;
  const { setNodeRef } = useDroppable({ id });
  const hitW = 28;
  return (
    <Box
      ref={setNodeRef}
      position="absolute"
      left={`${boundaryLeftPx - hitW / 2}px`}
      top={0}
      w={`${hitW}px`}
      h={`${leafHeaderHeight}px`}
      zIndex={showHitLayer ? 45 : 0}
      pointerEvents={showHitLayer ? "auto" : "none"}
    >
      {lineVisible && (
        <Box
          position="absolute"
          left="50%"
          top={0}
          h="100%"
          w="3px"
          ml="-1.5px"
          bg="blue.500"
          borderRadius="1px"
          pointerEvents="none"
          boxShadow="md"
        />
      )}
    </Box>
  );
}

const COL_MIN_WIDTH = 60;
const COL_MAX_WIDTH = 500;
const ROLLUP_COL_WIDTH = 168;

function CollapsedRollupColumnHeader({
  kind,
  isSorted,
  toggleSorting,
  clearSorting,
  dragHandle
}: {
  kind: "counts" | "graded";
  isSorted: false | "asc" | "desc";
  toggleSorting: (desc?: boolean, isMulti?: boolean) => void;
  clearSorting: () => void;
  dragHandle?: React.ReactNode;
}) {
  const title = kind === "counts" ? "Status summary" : "Progress";
  const subtitle = kind === "counts" ? "Status counts" : "Graded items";
  const handleSort = () => {
    if (isSorted === "asc") toggleSorting(true);
    else if (isSorted === "desc") clearSorting();
    else toggleSorting(false);
  };
  return (
    <Box
      display="flex"
      flexDirection="column"
      justifyContent="space-between"
      w="100%"
      h="100%"
      p={1.5}
      minW={0}
      data-gradebook-rollup-header={kind}
    >
      <HStack gap={1} alignItems="center" justifyContent="space-between" minW={0}>
        <HStack gap={1} minW={0}>
          {dragHandle}
          <Text fontWeight="semibold" fontSize="sm" truncate title={title}>
            {title}
          </Text>
        </HStack>
        <IconButton
          variant="ghost"
          size="2xs"
          colorPalette={isSorted ? "blue" : "gray"}
          aria-label={`Sort by ${title}`}
          onClick={handleSort}
          flexShrink={0}
        >
          <Icon as={isSorted === "desc" ? LuArrowDown : LuArrowUp} boxSize={3} />
        </IconButton>
      </HStack>
      <Text fontSize="xs" color="fg.muted" truncate>
        {subtitle}
      </Text>
    </Box>
  );
}

function CollapsedGroupRollupCell({
  kind,
  groupColumns,
  studentId,
  nowMs
}: {
  kind: "counts" | "graded";
  groupColumns: GradebookColumn[];
  studentId: string;
  nowMs: number;
}) {
  const controller = useGradebookController();
  const canShowGradeFor = useCanShowGradeFor(studentId);
  const [, setTick] = useState(0);
  useEffect(
    () => controller.subscribeColumnsForStudent(studentId, () => setTick((t) => t + 1)),
    [controller, studentId]
  );

  if (!canShowGradeFor) {
    return (
      <Text fontSize="xs" color="fg.muted" truncate>
        •••
      </Text>
    );
  }

  if (kind === "counts") {
    const summary = summarizeStatusCounts(
      groupColumns
        .map((c) => {
          const g = controller.getGradebookColumnStudent(c.id, studentId);
          return {
            column: c,
            score: g?.score_override ?? g?.score ?? null,
            is_excused: g?.is_excused ?? false,
            is_missing: g?.is_missing ?? false,
            is_closed: isColumnClosed(c, nowMs)
          };
        })
        .filter(({ column, score }) => !(column.optional_for_completeness && score === null))
        .map(({ column, score, is_excused, is_missing, is_closed }) => ({
          scale: scaleForColumn(column),
          score,
          is_excused,
          is_missing,
          is_closed
        }))
    );
    if (!summary) {
      return (
        <Text fontSize="xs" color="fg.muted" truncate>
          —
        </Text>
      );
    }
    return (
      <ReportBlock as="div">
        <WrappedTooltip portalled content={<ReportBlock>{summary.text}</ReportBlock>}>
          <Box overflow="hidden" maxW="100%" minW={0}>
            <TonePill tone={summary.tone} maxW="100%" overflow="hidden" display="inline-flex">
              <Text as="span" truncate>
                {summary.text}
              </Text>
            </TonePill>
          </Box>
        </WrappedTooltip>
      </ReportBlock>
    );
  }

  let graded = 0;
  for (const col of groupColumns) {
    const g = controller.getGradebookColumnStudent(col.id, studentId);
    if (g && (g.score_override != null || g.score != null || g.is_missing || g.is_excused)) graded++;
  }
  const text = `${graded}/${groupColumns.length} graded`;
  return (
    <ReportBlock as="div">
      <Text fontSize="xs" color="fg.muted" truncate title={text}>
        {text}
      </Text>
    </ReportBlock>
  );
}
const MemoizedCollapsedGroupRollupCell = React.memo(CollapsedGroupRollupCell);

function ColumnResizeHandle({
  columnId,
  liveWidthsRef,
  getColWidth,
  onResizeEnd
}: {
  columnId: string;
  liveWidthsRef: React.MutableRefObject<Map<string, number>>;
  getColWidth: (id: string) => number;
  onResizeEnd: (id: string, width: number) => void;
}) {
  const handleRef = useRef<HTMLDivElement>(null);

  const onPointerDown = useCallback(
    (e: React.PointerEvent) => {
      e.preventDefault();
      e.stopPropagation();

      const startX = e.clientX;
      const startWidth = liveWidthsRef.current.get(columnId) ?? getColWidth(columnId);
      const handleEl = handleRef.current;
      if (handleEl) handleEl.style.backgroundColor = "var(--chakra-colors-blue-400)";

      let rafId = 0;
      let latestWidth = startWidth;

      const onMove = (ev: PointerEvent) => {
        const delta = ev.clientX - startX;
        const clamped = Math.max(COL_MIN_WIDTH, Math.min(COL_MAX_WIDTH, startWidth + delta));
        latestWidth = clamped;
        liveWidthsRef.current.set(columnId, clamped);

        if (!rafId) {
          rafId = requestAnimationFrame(() => {
            rafId = 0;
            const escapedId = columnId.replace(/["\\]/g, "\\$&");
            const headerCell = document.querySelector(`[data-col-id="${escapedId}"]`) as HTMLElement | null;
            if (headerCell) {
              headerCell.style.width = `${clamped}px`;
              headerCell.style.minWidth = `${clamped}px`;
            }
          });
        }
      };

      const onUp = () => {
        document.removeEventListener("pointermove", onMove);
        document.removeEventListener("pointerup", onUp);
        if (rafId) cancelAnimationFrame(rafId);
        if (handleEl) handleEl.style.backgroundColor = "";
        onResizeEnd(columnId, latestWidth);
      };

      document.addEventListener("pointermove", onMove);
      document.addEventListener("pointerup", onUp);
    },
    [columnId, liveWidthsRef, getColWidth, onResizeEnd]
  );

  return (
    <Box
      ref={handleRef}
      position="absolute"
      right={0}
      top={0}
      bottom={0}
      w="6px"
      cursor="col-resize"
      zIndex={30}
      bg="transparent"
      _hover={{ bg: "blue.300" }}
      onPointerDown={onPointerDown}
      style={{ touchAction: "none" }}
    />
  );
}

function DraggableGradebookHeaderBox({
  header,
  vc,
  leafHeaderHeight,
  coreRowModel,
  classSections,
  labSections,
  showDragHandle,
  reorderDisabled,
  isDraggingThis,
  anyColumnDragging,
  liveWidthsRef,
  getColWidth,
  onResizeEnd
}: {
  header: Header<UserProfile, unknown>;
  vc: VirtualItem;
  leafHeaderHeight: number;
  coreRowModel: RowModel<UserProfile>;
  classSections?: ClassSection[];
  labSections?: LabSection[];
  showDragHandle: boolean;
  reorderDisabled?: boolean;
  isDraggingThis: boolean;
  anyColumnDragging: boolean;
  liveWidthsRef?: React.MutableRefObject<Map<string, number>>;
  getColWidth?: (id: string) => number;
  onResizeEnd?: (id: string, width: number) => void;
}) {
  const { attributes, listeners, setNodeRef } = useDraggable({
    id: header.column.id,
    disabled: !showDragHandle || reorderDisabled
  });

  const dragHandleEl = showDragHandle ? (
    <Box
      {...attributes}
      {...listeners}
      cursor={reorderDisabled ? "not-allowed" : "grab"}
      flexShrink={0}
      display="flex"
      alignItems="flex-start"
      aria-label="Drag to reorder column"
      opacity={reorderDisabled ? 0.35 : 1}
      _active={{ cursor: reorderDisabled ? "not-allowed" : "grabbing" }}
      pointerEvents={anyColumnDragging ? "none" : "auto"}
    >
      <Icon as={LuGripVertical} boxSize={3} color="fg.muted" />
    </Box>
  ) : undefined;

  const collapsedMeta = header.column.columnDef.meta as CollapsedColumnMeta | undefined;
  const displayGradeColumnId = collapsedMeta?.displayColumnId ?? gradebookColumnIdOf(header.column.id);
  const headerBody = collapsedMeta?.rollupKind ? (
    <CollapsedRollupColumnHeader
      kind={collapsedMeta.rollupKind}
      isSorted={header.column.getIsSorted()}
      toggleSorting={header.column.toggleSorting}
      clearSorting={header.column.clearSorting}
      dragHandle={dragHandleEl}
    />
  ) : header.column.id.startsWith("grade_") && displayGradeColumnId !== null ? (
    <GradebookColumnHeader
      column_id={displayGradeColumnId}
      isSorted={header.column.getIsSorted()}
      toggleSorting={header.column.toggleSorting}
      clearSorting={header.column.clearSorting}
      columnModel={header.column}
      dragHandle={dragHandleEl}
    />
  ) : header.isPlaceholder ? null : (
    <GenericGradebookColumnHeader
      columnName={header.column.id}
      isSorted={header.column.getIsSorted()}
      toggleSorting={header.column.toggleSorting}
      clearSorting={header.column.clearSorting}
      columnModel={header.column}
      header={header}
      coreRowModel={coreRowModel}
      classSections={classSections}
      labSections={labSections}
      dragHandle={dragHandleEl}
    />
  );

  return (
    <Box
      ref={setNodeRef}
      style={{
        position: "absolute",
        top: 0,
        left: `${vc.start}px`,
        width: `${vc.size}px`,
        zIndex: 10
      }}
      role="columnheader"
      bg="bg.muted"
      px={0}
      pt={0}
      pb={0}
      borderBottom="1px solid"
      borderLeft="1px solid"
      borderColor="border.emphasized"
      verticalAlign="top"
      minH={`${leafHeaderHeight}px`}
      opacity={isDraggingThis ? 0.35 : 1}
      pointerEvents={anyColumnDragging ? "none" : "auto"}
      data-col-id={header.column.id}
    >
      {headerBody}
      {liveWidthsRef && getColWidth && onResizeEnd && (
        <ColumnResizeHandle
          columnId={header.column.id}
          liveWidthsRef={liveWidthsRef}
          getColWidth={getColWidth}
          onResizeEnd={onResizeEnd}
        />
      )}
    </Box>
  );
}

function StudentNameCell({ uid }: { uid: string }) {
  const isObfuscated = useObfuscatedGradesMode();
  const canShowGradeFor = useCanShowGradeFor(uid);
  const setOnlyShowGradesFor = useSetOnlyShowGradesFor();
  const { setView } = useStudentDetailView();
  const toggleOnlyShowGradesFor = useCallback(() => {
    setOnlyShowGradesFor(canShowGradeFor ? "" : uid);
  }, [setOnlyShowGradesFor, uid, canShowGradeFor]);

  return (
    <HStack w="100%" pl={3}>
      <Link onClick={() => setView(uid)}>
        {" "}
        <PersonName uid={uid} size="2xs" showAvatar={false} />
      </Link>
      <Box flex="1" display="flex" justifyContent="flex-end">
        {isObfuscated && (
          <IconButton
            variant="ghost"
            colorPalette="gray"
            size="sm"
            onClick={toggleOnlyShowGradesFor}
            aria-label={canShowGradeFor ? "Mask this student's grades" : "Show this student's grades"}
          >
            <Icon as={canShowGradeFor ? TbEyeOff : TbEye} />
          </IconButton>
        )}
      </Box>
    </HStack>
  );
}
const MemoizedStudentNameCell = React.memo(StudentNameCell);
export default function GradebookTable() {
  const { course_id } = useParams();
  const students = useAllStudentRoles();
  const courseController = useCourseController();
  const gradebookController = useGradebookController();
  const gradebookColumns = useGradebookColumns();
  const columnGroupsEnabled = useCourseFeature(COURSE_FEATURES.GRADEBOOK_COLUMN_GROUPS, true);
  const columnGroups = useGradebookColumnGroups();
  const topicsEnabled = useCourseFeature(COURSE_FEATURES.GRADEBOOK_TOPICS, true);
  const topics = useGradebookTopics();
  const { policy: gradingPolicy } = useGradebookGradingPolicy();
  const instructorDisplay = useMemo(() => resolveInstructorDisplay(gradingPolicy), [gradingPolicy]);
  const isObfuscated = useObfuscatedGradesMode();
  const onlyShowGradesFor = useOnlyShowGradesFor();
  const gradeVisibilityRef = useRef({ isObfuscated, onlyShowGradesFor });
  gradeVisibilityRef.current = { isObfuscated, onlyShowGradesFor };
  const scales = useGradebookScales(gradebookColumns);
  const gradebookColumnsById = useMemo(() => new Map(gradebookColumns.map((c) => [c.id, c])), [gradebookColumns]);
  // Same opt-in signal as the student gradebook (whatIf.tsx): courses with a grading ladder,
  // stored scales, or pinned columns mirror student collapsed rollups in the instructor table.
  const isEnhancedGradebook = useMemo(
    () =>
      gradingPolicy !== null ||
      gradebookColumns.some((c) => c.pin_order != null || columnScaleOrNull(c.scale) !== null),
    [gradingPolicy, gradebookColumns]
  );
  const hasTriage = gradingPolicy !== null || [...scales.values()].some(Boolean);
  const showTriage = !isObfuscated && hasTriage;
  // Columns with a pin_order freeze right of the student name, in pin order. Keyed by id list so
  // the column definitions stay stable across realtime ticks of the column list.
  const pinnedKey = useMemo(
    () =>
      gradebookColumns
        .filter((c) => c.pin_order != null)
        .sort((a, b) => (a.pin_order ?? 0) - (b.pin_order ?? 0) || a.id - b.id)
        .map((c) => c.id)
        .join(","),
    [gradebookColumns]
  );
  const pinnedIdList = useMemo(() => (pinnedKey ? pinnedKey.split(",").map(Number) : []), [pinnedKey]);
  const pinnedIdSet = useMemo(() => new Set(pinnedIdList), [pinnedIdList]);
  const policySummaryKey = gradingPolicy ? instructorDisplay.summary_columns.join(",") : "";
  const policySummaryColIds = useMemo(
    () => (policySummaryKey ? (policySummaryKey.split(",") as InstructorPolicyColumnId[]) : []),
    [policySummaryKey]
  );
  // Topic view (one unit per topic) vs. the group view. Defaults on once the gradebook has topics.
  const [topicViewPreferred, setTopicViewPreferred] = useState(true);
  const topicView = topicsEnabled && topics.length > 0 && topicViewPreferred;
  const [isSuggestTopicsOpen, setIsSuggestTopicsOpen] = useState(false);
  const [gradebookDataEpoch, setGradebookDataEpoch] = useState(0);
  useEffect(() => {
    return gradebookController.table.subscribeToData(() => {
      setGradebookDataEpoch((n) => n + 1);
    });
  }, [gradebookController]);

  const scoreMaps = useMemo(() => {
    const sortVal = new Map<string, Map<number, number | null>>();
    const filterVal = new Map<string, Map<number, number | null>>();
    const preferPrivate = true;
    const scoredColumns = new Set<number>();
    for (const student of gradebookController.table.data) {
      const sid = student.private_profile_id;
      const canShowStudent = !isObfuscated || onlyShowGradesFor === sid;
      const sSort = new Map<number, number | null>();
      const sFilt = new Map<number, number | null>();
      for (const col of gradebookColumns) {
        let entry = student.entries.find((e) => e.gc_id === col.id && e.is_private === preferPrivate);
        if (!entry) entry = student.entries.find((e) => e.gc_id === col.id && e.is_private === !preferPrivate);
        const num = parseGradebookEntryScore(entry?.score_override, entry?.score);
        const visibleNum = canShowStudent ? num : null;
        sSort.set(col.id, visibleNum);
        sFilt.set(col.id, visibleNum);
        if (canShowStudent && num !== null && !entry?.is_missing && !entry?.is_excused) scoredColumns.add(col.id);
      }
      sortVal.set(sid, sSort);
      filterVal.set(sid, sFilt);
    }
    const gradedColumnKey = gradebookColumns
      .filter((col) => scoredColumns.has(col.id))
      .map((col) => col.id)
      .join(",");
    return { sortVal, filterVal, gradedColumnKey };
  }, [gradebookColumns, gradebookDataEpoch, gradebookController, isObfuscated, onlyShowGradesFor]);

  // Mirror scoreMaps into a ref so the accessor/filter closures baked into
  // our `columns` memo can always read the latest values without forcing a
  // ColumnDef rebuild on every gradebook data tick. Rebuilding `columns`
  // makes useReactTable regenerate every header object, which under some
  // conditions causes DraggableGradebookHeaderBox (keyed by `header.id`) to
  // unmount and remount its DOM subtree — and any in-flight playwright click
  // on the "Column options" button gets "element detached" mid-action. See
  // tests/e2e/gradebook.test.tsx Move Left/Move Right flake.
  const scoreMapsRef = useRef(scoreMaps);
  scoreMapsRef.current = scoreMaps;

  const isInstructor = useIsInstructor();
  const isGraderOrInstructor = useIsGraderOrInstructor();
  // Adding, importing, arranging, grouping and topic changes need manage_gradebook (#1010).
  const canManageGradebook = useCapability("manage_gradebook");
  const isRefetching = useGradebookRefetchStatus();
  const isGradebookDataReady = useIsGradebookDataReady();

  // State for collapsible groups - use base group name as key for stability
  const [collapsedGroups, setCollapsedGroups] = useState<Set<string>>(new Set());
  const [exportWithRenderExpressions, setExportWithRenderExpressions] = useState(false);
  const [exportWithPolicySummary, setExportWithPolicySummary] = useState(false);
  const [isExportingCsv, setIsExportingCsv] = useState(false);
  const [activeDragColumnId, setActiveDragColumnId] = useState<string | null>(null);
  const [activeDropGapIndex, setActiveDropGapIndex] = useState<number | null>(null);
  const [isReorderingColumns, setIsReorderingColumns] = useState(false);

  // Fetch class sections
  const { data: classSections } = useList<ClassSection>({
    resource: "class_sections",
    filters: [{ field: "class_id", operator: "eq", value: course_id as string }],
    queryOptions: {
      staleTime: Infinity,
      cacheTime: Infinity
    },
    pagination: {
      pageSize: 1000
    }
  });

  // Get lab sections from course controller
  const { data: labSections } = courseController.listLabSections();

  // Map profile id to section ids and names (shared with ReleaseStatsModal).
  const profileIdToSectionData = useProfileIdToSectionData();

  const columnsForGrouping: GradebookGroupedColumnRef[] = gradebookColumns.map((col) => ({
    id: col.id,
    slug: col.slug,
    sort_order: col.sort_order,
    name: col.name,
    max_score: col.max_score,
    group_id: col.group_id,
    topic_id: col.topic_id,
    attempt_number: col.attempt_number
  }));
  columnsForGrouping.sort((a, b) => (a.sort_order ?? 0) - (b.sort_order ?? 0));
  const cachedColumnsKey = JSON.stringify(columnsForGrouping);
  const cachedGroupsKey = JSON.stringify(
    columnGroups.map((g) => ({
      id: g.id,
      name: g.name,
      summary_column_id: g.summary_column_id,
      collapsed_mode: g.collapsed_mode
    }))
  );
  const cachedTopicsKey = JSON.stringify(
    topics.map((t) => ({
      id: t.id,
      name: t.name,
      standing_column_id: t.standing_column_id,
      standing_rule: t.standing_rule
    }))
  );
  // Stored groups when the course has them on; otherwise the legacy slug-prefix heuristic. This is
  // the layout that column order and moves are about.
  const groupLayout = useMemo(() => {
    const columns = JSON.parse(cachedColumnsKey) as GradebookGroupedColumnRef[];
    if (columnGroupsEnabled) {
      return databaseLayout(
        columns,
        JSON.parse(cachedGroupsKey) as {
          id: number;
          name: string;
          summary_column_id: number | null;
          collapsed_mode: string;
        }[]
      );
    }
    return legacySlugLayout(columns);
  }, [cachedColumnsKey, cachedGroupsKey, columnGroupsEnabled]);
  // What the table draws: in topic view each topic is one unit; otherwise the group layout. Pinned
  // columns are drawn on their own, frozen at the left, so they leave their groups here for
  // presentation only — fullDisplayLayout retains every stored member for collapsed-group reorder units.
  const fullDisplayLayout = useMemo(
    () => (topicView ? topicLayout(groupLayout, JSON.parse(cachedTopicsKey)) : groupLayout),
    [topicView, groupLayout, cachedTopicsKey]
  );
  const groupedColumns = useMemo(
    () => withoutColumns(fullDisplayLayout, pinnedIdSet),
    [fullDisplayLayout, pinnedIdSet]
  );
  const unitKeyByColumnId = useMemo(() => columnUnitKeys(groupedColumns), [groupedColumns]);
  /** Keys of groups with more than one column: the ones that can collapse. */
  const collapsibleGroupKeys = useMemo(
    () => Object.keys(groupedColumns).filter((key) => groupedColumns[key].columns.length > 1),
    [groupedColumns]
  );
  /** Keys of all groups present in the full layout (including groups shrunk by temporary pins). */
  const fullGroupKeySet = useMemo(
    () => new Set(Object.keys(fullDisplayLayout).filter((key) => fullDisplayLayout[key].columns.length > 1)),
    [fullDisplayLayout]
  );
  const columnGroupsContextValue = useMemo(
    () => ({ enabled: columnGroupsEnabled, groups: columnGroups, groupedColumns: groupLayout }),
    [columnGroupsEnabled, columnGroups, groupLayout]
  );
  const topicsContextValue = useMemo(() => ({ enabled: topicsEnabled, topics }), [topicsEnabled, topics]);
  const topicsById = useMemo(() => new Map(topics.map((t) => [t.id, t])), [topics]);
  const columnGroupActions = useColumnGroupActions();
  const [isAutoGroupOpen, setIsAutoGroupOpen] = useState(false);

  // Initialize all groups as collapsed by default, but preserve existing collapsed state
  // Collapse state is keyed by unit key, not display name: two groups that share a name no
  // longer collapse together.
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

      // Preserve existing collapsed state for groups that still exist in the full layout,
      // even if pinning a member temporarily shrinks the unpinned remainder to 1 column.
      prev.forEach((key) => {
        if (fullGroupKeySet.has(key)) {
          newSet.add(key);
        }
      });

      if (collapseAll) {
        collapsibleGroupKeys.forEach((key) => newSet.add(key));
      }

      return newSet;
    });
  }, [collapsibleGroupKeys, fullGroupKeySet]);

  // Force recalculation helper
  const forceRecalculation = useCallback(() => {
    setTimeout(() => {
      // Recalculate header height
      if (headerRef.current) {
        const height = headerRef.current.offsetHeight;
        setHeaderHeight(height);
      }

      // Recalculate first column width
      if (students && students.length > 0) {
        const tempElement = document.createElement("div");
        tempElement.style.position = "absolute";
        tempElement.style.visibility = "hidden";
        tempElement.style.whiteSpace = "nowrap";
        tempElement.style.fontSize = "14px";
        tempElement.style.fontFamily = "inherit";
        document.body.appendChild(tempElement);

        let maxWidth = 180;
        students.forEach((student) => {
          tempElement.textContent = student.profiles.name || student.profiles.short_name || "Unknown Student";
          const textWidth = tempElement.offsetWidth;
          maxWidth = Math.max(maxWidth, textWidth + 60);
        });

        document.body.removeChild(tempElement);
        const finalWidth = Math.min(maxWidth, 400);
        setFirstColumnWidth(finalWidth);
      }
    }, 50);
  }, [students]);

  // Toggle group collapse/expand by unit key
  const toggleGroup = useCallback(
    (groupKey: string) => {
      setCollapsedGroups((prev) => {
        const newSet = new Set(prev);
        if (newSet.has(groupKey)) {
          newSet.delete(groupKey);
        } else {
          newSet.add(groupKey);
        }
        return newSet;
      });

      // Force recalculation after toggle to fix alignment
      forceRecalculation();
    },
    [forceRecalculation]
  );

  const downloadGradebookCsv = useCallback(async () => {
    setIsExportingCsv(true);
    let csv: Awaited<ReturnType<typeof gradebookController.exportGradebook>>;
    try {
      csv = await gradebookController.exportGradebook(courseController, {
        useRenderExpressions: exportWithRenderExpressions,
        includePolicySummary: exportWithPolicySummary
      });
    } catch (error) {
      toaster.error({
        title: "Could not export gradebook",
        description: getUserFacingErrorMessage(error)
      });
      return;
    } finally {
      setIsExportingCsv(false);
    }
    const csvText = csv
      .map((row) =>
        row
          .map((cell) => {
            let stringCell = cell === null || cell === undefined ? "" : String(cell);
            if (/^[=+@-]/.test(stringCell)) {
              stringCell = `'${stringCell}`;
            }
            return `"${stringCell.replace(/"/g, '""')}"`;
          })
          .join(",")
      )
      .join("\n");
    // UTF-8 BOM so Excel (especially on Windows) opens the file as UTF-8; otherwise emoji show as mojibake.
    const csvTextWithBom = `\uFEFF${csvText}`;
    const blob = new Blob([csvTextWithBom], { type: "text/csv;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = "gradebook.csv";
    document.body.appendChild(a);
    a.click();
    setTimeout(() => {
      URL.revokeObjectURL(url);
      a.remove();
    }, 0);
  }, [courseController, exportWithRenderExpressions, exportWithPolicySummary, gradebookController]);

  // Expand all groups
  const expandAll = useCallback(() => {
    setCollapsedGroups(new Set());
    forceRecalculation();
  }, [forceRecalculation]);

  // Collapse all groups
  const collapseAll = useCallback(() => {
    setCollapsedGroups(new Set(collapsibleGroupKeys));
    forceRecalculation();
  }, [collapsibleGroupKeys, forceRecalculation]);

  const { gradedColumnKey } = scoreMaps;
  const gradedColumnIds = useMemo(
    () => new Set(gradedColumnKey.split(",").filter(Boolean).map(Number)),
    [gradedColumnKey]
  );
  const findBestColumnToShow = useCallback(
    (columns: typeof columnsForGrouping) =>
      columns.findLast((column) => gradedColumnIds.has(column.id)) ?? columns[columns.length - 1],
    [gradedColumnIds]
  );

  /**
   * Build columns with header groups
   *
   * Header groups come from `groupedColumns`: stored groups when the course has the
   * gradebook-column-groups feature on (a group of one still gets a header), otherwise runs of
   * two or more columns found by the legacy slug-prefix heuristic.
   *
   * Header Group Behavior:
   * - When EXPANDED: The group header spans all child columns using colSpan,
   *   and all individual column headers are shown below it
   * - When COLLAPSED: Only one representative column is shown (the one with
   *   the most recent non-missing data), and the group header covers just that column
   *
   * The width calculation ensures proper rendering:
   * - Collapsed: 120px (single column width)
   * - Expanded: 120px * number_of_columns_in_group
   */
  const studentIds = useMemo(() => students.map((s) => s.private_profile_id), [students]);
  const evalStudentIds = useMemo(
    () => (isObfuscated ? (onlyShowGradesFor ? [onlyShowGradesFor] : []) : studentIds),
    [isObfuscated, onlyShowGradesFor, studentIds]
  );
  const triage = useStudentTriage({
    controller: gradebookController,
    studentIds: evalStudentIds,
    columns: gradebookColumns,
    policy: gradingPolicy,
    scales,
    epoch: gradebookDataEpoch,
    enabled: showTriage || (Boolean(gradingPolicy) && policySummaryColIds.length > 0 && evalStudentIds.length > 0)
  });
  const triageRef = useRef(triage);
  triageRef.current = triage;
  const rollupBindingNow = usePolicyBindingNow(null, true, gradebookColumns);
  const rollupNowMs = rollupBindingNow.getTime();

  const columns: ColumnDef<UserProfile, unknown>[] = useMemo(() => {
    const cols: ColumnDef<UserProfile, unknown>[] = [
      {
        id: "student_name",
        header: "Student Name",
        accessorFn: (row) => row.name,
        cell: ({ row }) => <MemoizedStudentNameCell uid={row.original.id} />,
        enableColumnFilter: true,
        filterFn: (row, columnId, filterValue) => {
          const studentName = row.original.name || "";
          if (!filterValue) return true;
          if (Array.isArray(filterValue)) {
            // When multiple names are selected, check if student name is in the array
            return filterValue.some((name) => studentName.toLowerCase().includes(String(name).toLowerCase()));
          }
          // Single string filter - case-insensitive partial match
          return studentName.toLowerCase().includes(String(filterValue).toLowerCase());
        },
        enableSorting: true
      }
    ];

    const matchesVisibleGradeFilter = (studentId: string, colId: number, filterValue: unknown) => {
      if (gradeVisibilityRef.current.isObfuscated) return true;
      const fv = scoreMapsRef.current.filterVal.get(studentId)?.get(colId) ?? null;
      return gradebookScoreFilterMatches(filterValue, gradebookScoreToFilterRawString(fv));
    };

    // Configurable policy standing columns (Highest reachable, Without bonuses, Earned so far, Next step), frozen right of Student Name.
    if (gradingPolicy) {
      policySummaryColIds.forEach((kind) => {
        cols.push({
          id: `${POLICY_COL_PREFIX}${kind}`,
          header: INSTRUCTOR_POLICY_COLUMN_LABELS[kind],
          accessorFn: (row) => {
            const { isObfuscated: obf, onlyShowGradesFor: onlyFor } = gradeVisibilityRef.current;
            if (obf && onlyFor !== row.id) return null;
            const ev = triageRef.current.get(row.id)?.evaluation;
            if (!ev) return null;
            if (kind === "highest_reachable") return ev.headlineGrade;
            if (kind === "without_bonuses") return ev.baseHeadlineGrade;
            if (kind === "earned_so_far") return ev.earnedGrade;
            return policyTargetSummary(gradingPolicy, ev).filterText;
          },
          sortingFn: (rowA, rowB, columnId) => {
            const { isObfuscated: obf, onlyShowGradesFor: onlyFor } = gradeVisibilityRef.current;
            if (kind === "next_step") {
              const evA =
                obf && onlyFor !== rowA.original.id ? undefined : triageRef.current.get(rowA.original.id)?.evaluation;
              const evB =
                obf && onlyFor !== rowB.original.id ? undefined : triageRef.current.get(rowB.original.id)?.evaluation;
              return compareGradeColumnSortValues(
                evA ? policyTargetSummary(gradingPolicy, evA).sortKey : null,
                evB ? policyTargetSummary(gradingPolicy, evB).sortKey : null
              );
            }
            return compareGradeColumnSortValues(
              policyGradeSortRank(gradingPolicy, rowA.getValue(columnId) as string | null),
              policyGradeSortRank(gradingPolicy, rowB.getValue(columnId) as string | null)
            );
          },
          cell: ({ row }) => (
            <PolicySummaryCell
              kind={kind}
              studentId={row.original.id}
              policy={gradingPolicy}
              evaluation={triageRef.current.get(row.original.id)?.evaluation}
            />
          ),
          enableColumnFilter: true,
          filterFn: (row, columnId, filterValue) => {
            if (gradeVisibilityRef.current.isObfuscated) return true;
            if (!filterValue) return true;
            const value = String(row.getValue(columnId) ?? "");
            if (Array.isArray(filterValue)) {
              return filterValue.length === 0 || filterValue.some((entry) => value === String(entry));
            }
            return value.toLowerCase().includes(String(filterValue).toLowerCase());
          },
          enableSorting: true
        });
      });
    }

    // Pinned standing columns, frozen right of the student name.
    pinnedIdList.forEach((colId, pinnedIndex) => {
      cols.push({
        id: `${PINNED_PREFIX}${colId}`,
        header: "Pinned",
        accessorFn: (row) => scoreMapsRef.current.sortVal.get(row.id)?.get(colId) ?? null,
        sortingFn: (rowA, rowB, columnId) =>
          compareGradeColumnSortValues(rowA.getValue(columnId), rowB.getValue(columnId)),
        cell: ({ row }) => (
          <MemoizedGradebookCell
            columnId={colId}
            studentId={row.original.id}
            cellStyle={instructorDisplay.cell_style}
            labelStyle={instructorDisplay.label_style}
          />
        ),
        enableColumnFilter: true,
        filterFn: (row, _columnId, filterValue) => matchesVisibleGradeFilter(row.original.id, colId, filterValue),
        enableSorting: true,
        meta: { pinnedIndex }
      });
    });

    // Only add class section column if there are class sections
    if (classSections?.data && classSections.data.length > 0) {
      cols.push({
        id: "class_section",
        header: "Class Section",
        accessorFn: (row) => profileIdToSectionData[row.id]?.classSection?.name ?? "No Section",
        cell: ({ row }) => {
          const name = profileIdToSectionData[row.original.id]?.classSection?.name ?? "No Section";
          return (
            <WrappedTooltip portalled content={name}>
              <Text fontSize="sm" truncate>
                {name}
              </Text>
            </WrappedTooltip>
          );
        },
        enableColumnFilter: true,
        filterFn: (row, columnId, filterValue) => {
          const sectionData = profileIdToSectionData[row.original.id]?.classSection;
          if (!sectionData || !filterValue) return true;
          if (Array.isArray(filterValue)) {
            return filterValue.includes(String(sectionData.id));
          }
          return String(sectionData.id) === filterValue;
        },
        enableSorting: true
      });
    }

    // Only add lab section column if there are lab sections
    if (labSections && labSections.length > 0) {
      cols.push({
        id: "lab_section",
        header: "Lab Section",
        accessorFn: (row) => profileIdToSectionData[row.id]?.labSection?.name ?? "No Lab Section",
        cell: ({ row }) => {
          const name = profileIdToSectionData[row.original.id]?.labSection?.name ?? "No Lab Section";
          return (
            <WrappedTooltip portalled content={name}>
              <Text fontSize="sm" truncate>
                {name}
              </Text>
            </WrappedTooltip>
          );
        },
        enableColumnFilter: true,
        filterFn: (row, columnId, filterValue) => {
          const sectionData = profileIdToSectionData[row.original.id]?.labSection;
          if (!sectionData || !filterValue) return true;
          if (Array.isArray(filterValue)) {
            return filterValue.includes(String(sectionData.id));
          }
          return String(sectionData.id) === filterValue;
        },
        enableSorting: true
      });
    }

    // Add grouped gradebook columns
    Object.entries(groupedColumns).forEach(([groupKey, group]) => {
      if (!isHeaderGroup(group)) {
        // Single column - no need for group header
        const col = group.columns[0];
        cols.push({
          id: `grade_${col.id}`,
          header: col.name,
          // Read scoreMaps via ref so this ColumnDef stays referentially
          // stable across gradebookDataEpoch ticks — see scoreMapsRef.
          accessorFn: (row) => scoreMapsRef.current.sortVal.get(row.id)?.get(col.id) ?? null,
          sortingFn: (rowA, rowB, columnId) =>
            compareGradeColumnSortValues(rowA.getValue(columnId), rowB.getValue(columnId)),
          cell: ({ row }) => {
            return (
              <MemoizedGradebookCell
                columnId={col.id}
                studentId={row.original.id}
                cellStyle={instructorDisplay.cell_style}
                labelStyle={instructorDisplay.label_style}
              />
            );
          },
          enableColumnFilter: true,
          filterFn: (row, _columnId, filterValue) => matchesVisibleGradeFilter(row.original.id, col.id, filterValue),
          enableSorting: true
        });
      } else {
        // Header group - handle collapsed state by unit key. When collapsed, mirror the student
        // gradebook's summary column (including external or pinned summaries) or counts/graded
        // rollup. Columns that show a different value than `repCol` use their own TanStack
        // table-state id so an expanded member's filter/sort never leaks onto a different column,
        // while keeping `anchorColumnId: repCol.id` in meta for drag reorder and layout.
        const isCollapsed = collapsedGroups.has(groupKey);
        if (isCollapsed) {
          const repCol = collapsedColumnFor(group, findBestColumnToShow);
          const fullGroup = fullDisplayLayout[groupKey] ?? group;
          const fullMemberColumns = fullGroup.columns
            .map((c) => gradebookColumnsById.get(c.id))
            .filter((c): c is GradebookColumn => !!c);
          const rollup = collapsedRollupFor(
            {
              standingColumnId: fullGroup.standingColumnId,
              summaryColumnId: fullGroup.summaryColumnId,
              collapsedMode: fullGroup.collapsedMode,
              topicId: fullGroup.topicId,
              columns: fullMemberColumns
            },
            gradebookColumnsById,
            isEnhancedGradebook
          );

          if (rollup?.kind === "column") {
            const summaryCol = rollup.column;
            const summaryTanstackId =
              summaryCol.id === repCol.id ? `grade_${repCol.id}` : `grade_summary_${groupKey}_${summaryCol.id}`;
            cols.push({
              id: summaryTanstackId,
              header: summaryCol.name,
              accessorFn: (row) => scoreMapsRef.current.sortVal.get(row.id)?.get(summaryCol.id) ?? null,
              sortingFn: (rowA, rowB, columnId) =>
                compareGradeColumnSortValues(rowA.getValue(columnId), rowB.getValue(columnId)),
              cell: ({ row }) => (
                <MemoizedGradebookCell
                  columnId={summaryCol.id}
                  studentId={row.original.id}
                  cellStyle={instructorDisplay.cell_style}
                  labelStyle={instructorDisplay.label_style}
                />
              ),
              enableColumnFilter: true,
              filterFn: (row, _columnId, filterValue) =>
                matchesVisibleGradeFilter(row.original.id, summaryCol.id, filterValue),
              enableSorting: true,
              meta: {
                groupName: group.groupName,
                groupKey: groupKey,
                isCollapsed: true,
                anchorColumnId: repCol.id,
                displayColumnId: summaryCol.id
              } satisfies CollapsedColumnMeta
            });
          } else if (rollup?.kind === "counts" || rollup?.kind === "graded") {
            const rollupKind = rollup.kind;
            cols.push({
              id: `grade_rollup_${groupKey}_${rollupKind}`,
              header: rollupKind === "counts" ? `${group.groupName} summary` : `${group.groupName} progress`,
              accessorFn: (row) => {
                const { isObfuscated: obf, onlyShowGradesFor: onlyFor } = gradeVisibilityRef.current;
                if (obf && onlyFor !== row.id) return null;
                if (rollupKind === "counts") {
                  let good = 0;
                  for (const c of fullMemberColumns) {
                    const g = gradebookController.getGradebookColumnStudent(c.id, row.id);
                    if (g?.is_excused) continue;
                    const s = g?.score_override ?? g?.score ?? null;
                    if (s == null) continue;
                    const scale = scaleForColumn(c);
                    if (scale && scale.entries.length > 0) {
                      const entry = resolveScaleEntry(scale, s);
                      const goodEntry =
                        scale.entries.find((e) => e.tone === "success") ??
                        [...scale.entries].sort((a, b) => b.value - a.value)[0];
                      if (entry && entry.value === goodEntry.value) good++;
                    }
                  }
                  return good;
                }
                let graded = 0;
                for (const c of fullMemberColumns) {
                  const g = gradebookController.getGradebookColumnStudent(c.id, row.id);
                  if (g && (g.score_override != null || g.score != null || g.is_missing || g.is_excused)) graded++;
                }
                return graded;
              },
              sortingFn: (rowA, rowB, columnId) =>
                compareGradeColumnSortValues(rowA.getValue(columnId), rowB.getValue(columnId)),
              cell: ({ row }) => (
                <MemoizedCollapsedGroupRollupCell
                  kind={rollupKind}
                  groupColumns={fullMemberColumns}
                  studentId={row.original.id}
                  nowMs={rollupNowMs}
                />
              ),
              enableColumnFilter: false,
              enableSorting: true,
              meta: {
                groupName: group.groupName,
                groupKey: groupKey,
                isCollapsed: true,
                anchorColumnId: repCol.id,
                rollupKind
              } satisfies CollapsedColumnMeta
            });
          } else {
            cols.push({
              id: `grade_${repCol.id}`,
              header: repCol.name,
              accessorFn: (row) => scoreMapsRef.current.sortVal.get(row.id)?.get(repCol.id) ?? null,
              sortingFn: (rowA, rowB, columnId) =>
                compareGradeColumnSortValues(rowA.getValue(columnId), rowB.getValue(columnId)),
              cell: ({ row }) => (
                <MemoizedGradebookCell
                  columnId={repCol.id}
                  studentId={row.original.id}
                  cellStyle={instructorDisplay.cell_style}
                  labelStyle={instructorDisplay.label_style}
                />
              ),
              enableColumnFilter: true,
              filterFn: (row, _columnId, filterValue) =>
                matchesVisibleGradeFilter(row.original.id, repCol.id, filterValue),
              enableSorting: true,
              meta: {
                groupName: group.groupName,
                groupKey: groupKey,
                isCollapsed: true,
                anchorColumnId: repCol.id
              } satisfies CollapsedColumnMeta
            });
          }
        } else {
          group.columns.forEach((col) => {
            cols.push({
              id: `grade_${col.id}`,
              header: col.name,
              accessorFn: (row) => scoreMapsRef.current.sortVal.get(row.id)?.get(col.id) ?? null,
              sortingFn: (rowA, rowB, columnId) =>
                compareGradeColumnSortValues(rowA.getValue(columnId), rowB.getValue(columnId)),
              cell: ({ row }) => {
                return (
                  <MemoizedGradebookCell
                    columnId={col.id}
                    studentId={row.original.id}
                    cellStyle={instructorDisplay.cell_style}
                    labelStyle={instructorDisplay.label_style}
                  />
                );
              },
              enableColumnFilter: true,
              filterFn: (row, _columnId, filterValue) =>
                matchesVisibleGradeFilter(row.original.id, col.id, filterValue),
              enableSorting: true,
              meta: {
                groupName: group.groupName,
                groupKey: groupKey,
                isCollapsed: false
              }
            });
          });
        }
      }
    });

    return cols;
  }, [
    profileIdToSectionData,
    gradebookController,
    groupedColumns,
    fullDisplayLayout,
    gradebookColumnsById,
    isEnhancedGradebook,
    collapsedGroups,
    findBestColumnToShow,
    classSections?.data,
    labSections,
    pinnedIdList,
    gradingPolicy,
    policySummaryColIds,
    instructorDisplay.cell_style,
    instructorDisplay.label_style,
    rollupNowMs
    // intentionally NOT depending on `scoreMaps` or `triage`: accessorFn/filterFn read
    // them via scoreMapsRef / triageRef. Row-model invalidation on data ticks is driven by
    // `studentProfiles` getting a fresh array reference per epoch (see memo
    // below), which makes TanStack re-run accessor/filter/sort closures.
  ]);

  // NOTE: depending on `gradebookDataEpoch` here is load-bearing. Our `columns`
  // memo intentionally omits `scoreMaps` from its deps (see scoreMapsRef
  // comment above) so ColumnDef objects stay stable across data ticks. But
  // TanStack Table caches its sorted/filtered row models keyed by the
  // `(data, columns)` references, so with both stable across ticks the
  // accessor/filter closures never re-run and a sorted/filtered view stays
  // stale after a realtime score update. Returning a fresh array reference
  // per epoch tick invalidates the row-model memos without rebuilding any
  // ColumnDef — accessors then run with the live scoreMapsRef values.
  const [triageFilterChoice, setTriageFilter] = useState<TriageFilterId>("all");
  const [policyDialogOpen, setPolicyDialogOpen] = useState(false);
  const [policyDialogTab, setPolicyDialogTab] = useState<GradingPolicyDialogTab>("policy");
  const activeTriageFilters = useMemo(
    () => [...triageFiltersFor(gradingPolicy, gradebookColumns), ...cannotReachFiltersFor(gradingPolicy)],
    [gradingPolicy, gradebookColumns]
  );
  const triageFilter: TriageFilterId =
    showTriage && activeTriageFilters.some((f) => f.id === triageFilterChoice) ? triageFilterChoice : "all";
  const studentProfiles = useMemo(() => {
    const all = students.map((student) => student.profiles);
    if (triageFilter === "all") return all;
    const filter = activeTriageFilters.find((f) => f.id === triageFilter);
    if (!filter) return all;
    return all.filter((p) => {
      const t = triage.get(p.id);
      return t ? filter.test(t) : false;
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [students, gradebookDataEpoch, isObfuscated, onlyShowGradesFor, triageFilter, triage, activeTriageFilters]);
  // Table instance
  const table = useReactTable({
    data: studentProfiles,
    columns,
    getCoreRowModel: getCoreRowModel(),
    getFilteredRowModel: getFilteredRowModel(),
    getSortedRowModel: getSortedRowModel(),
    initialState: {
      sorting: [{ id: "student_name", desc: false }]
    }
  });

  // Clear any active grade/summary/rollup/pinned sort and filters when masking starts so rows do
  // not remain ordered or filtered by previously-visible grades. Preserves roster filters/sorts.
  useEffect(() => {
    if (!isObfuscated) return;
    const isGradeColId = (id: string) =>
      id.startsWith("grade_") || id.startsWith(PINNED_PREFIX) || id.startsWith(POLICY_COL_PREFIX);
    if (table.getState().sorting.some((s) => isGradeColId(s.id))) {
      table.setSorting((prev) => {
        if (!prev.some((s) => isGradeColId(s.id))) return prev;
        const nonGrade = prev.filter((s) => !isGradeColId(s.id));
        return nonGrade.length > 0 ? nonGrade : [{ id: "student_name", desc: false }];
      });
    }
    if (table.getState().columnFilters.some((f) => isGradeColId(f.id))) {
      table.setColumnFilters((prev) => {
        if (!prev.some((f) => isGradeColId(f.id))) return prev;
        return prev.filter((f) => !isGradeColId(f.id));
      });
    }
  }, [isObfuscated, table]);

  const activeColumnIdsKey = useMemo(
    () =>
      columns
        .map((c) => c.id)
        .filter((id): id is string => typeof id === "string")
        .join("\0"),
    [columns]
  );

  // Prune any active column filters or sorting that reference columns no longer present in
  // `columns` (e.g. expanding a collapsed summary/rollup group, collapsing members, or unpinning).
  useEffect(() => {
    const activeIds = new Set(activeColumnIdsKey ? activeColumnIdsKey.split("\0") : []);
    if (table.getState().columnFilters.some((f) => !activeIds.has(f.id))) {
      table.setColumnFilters((prev) => {
        if (prev.every((f) => activeIds.has(f.id))) return prev;
        return prev.filter((f) => activeIds.has(f.id));
      });
    }
    if (table.getState().sorting.some((s) => !activeIds.has(s.id))) {
      table.setSorting((prev) => {
        if (prev.every((s) => activeIds.has(s.id))) return prev;
        const next = prev.filter((s) => activeIds.has(s.id));
        return next.length > 0 ? next : [{ id: "student_name", desc: false }];
      });
    }
  }, [activeColumnIdsKey, table]);

  const headerGroups = table.getHeaderGroups();
  const rowModel = table.getRowModel();
  const coreRowModel = table.getCoreRowModel();

  // Students currently visible after row filters (e.g. a section filter). Used by the per-column
  // "Release/Unrelease visible students" actions and the release-details modal.
  const filteredRows = table.getFilteredRowModel().rows;
  const visibleStudentIds = useMemo(() => filteredRows.map((r) => r.original.id), [filteredRows]);
  const totalStudentCount = coreRowModel.rows.length;
  const visibleStudentsCtx = useMemo<GradebookVisibleStudents>(
    () => ({ visibleStudentIds, totalStudentCount }),
    [visibleStudentIds, totalStudentCount]
  );

  const visibleLeafColumns = table.getVisibleLeafColumns();
  const firstGradeColIdx = visibleLeafColumns.findIndex((c) => c.id.startsWith("grade_"));
  const frozenColumnCount = firstGradeColIdx === -1 ? visibleLeafColumns.length : firstGradeColIdx;
  const scrollableLeafColumns = useMemo(() => {
    const leaf = table.getVisibleLeafColumns();
    const idx = leaf.findIndex((c) => c.id.startsWith("grade_"));
    return idx === -1 ? [] : leaf.slice(idx);
  }, [table, columns, collapsedGroups, cachedColumnsKey]);

  // Column resize state: committed widths (triggers re-render) + live ref (no re-render during drag)
  const [columnWidths, setColumnWidths] = useState<Record<string, number>>({});
  const liveWidthsRef = useRef<Map<string, number>>(new Map());
  const defaultWidths = useMemo(
    () => new Map(gradebookColumns.map((c) => [c.id, defaultColumnWidth(c)])),
    [gradebookColumns]
  );
  const collapsedMetaByColId = useMemo(() => {
    const map = new Map<string, CollapsedColumnMeta>();
    for (const col of columns) {
      if (col.id && col.meta) map.set(col.id, col.meta as CollapsedColumnMeta);
    }
    return map;
  }, [columns]);
  const getColWidth = useCallback(
    (colId: string): number => {
      const committed = columnWidths[colId];
      if (committed !== undefined) return committed;
      if (colId === `${POLICY_COL_PREFIX}next_step`) return 220;
      if (colId === `${POLICY_COL_PREFIX}highest_reachable`) return 130;
      if (colId === `${POLICY_COL_PREFIX}without_bonuses`) return 125;
      if (colId === `${POLICY_COL_PREFIX}earned_so_far`) return 130;
      const meta = collapsedMetaByColId.get(colId);
      if (meta?.rollupKind) return ROLLUP_COL_WIDTH;
      if (meta?.displayColumnId != null) {
        return defaultWidths.get(meta.displayColumnId) ?? GRADE_COL_WIDTH;
      }
      const id = gradebookColumnIdOf(colId);
      return (id !== null ? defaultWidths.get(id) : undefined) ?? GRADE_COL_WIDTH;
    },
    [columnWidths, collapsedMetaByColId, defaultWidths]
  );

  const scrollableWidth = useMemo(
    () => scrollableLeafColumns.reduce((sum, col) => sum + getColWidth(col.id), 0),
    [scrollableLeafColumns, getColWidth]
  );

  const visibleReorderUnits = useMemo(
    () =>
      buildVisibleReorderUnits({
        scrollableLeafColumns,
        groupedColumns,
        fullGroupedColumns: fullDisplayLayout,
        unitKeyByColumnId,
        collapsedGroups,
        findBestColumnToShow
      }),
    [scrollableLeafColumns, groupedColumns, fullDisplayLayout, unitKeyByColumnId, collapsedGroups, findBestColumnToShow]
  );

  // The order the table shows. With stored groups a group is drawn at its first member, so this can
  // differ from raw sort_order when a group is torn; reordering from it repairs that.
  const fullGradeColumnIdsOrdered = useMemo(
    () =>
      columnGroupsEnabled
        ? Object.values(groupLayout).flatMap((g) => g.columns.map((c) => c.id))
        : [...gradebookColumns].sort((a, b) => (a.sort_order ?? 0) - (b.sort_order ?? 0)).map((c) => c.id),
    [columnGroupsEnabled, groupLayout, gradebookColumns]
  );

  const supabaseForGradebook = useMemo(() => createClient(), []);

  const dndSensors = useSensors(useSensor(PointerSensor, { activationConstraint: { distance: 8 } }));

  const handleGradebookColumnDragStart = useCallback((event: DragStartEvent) => {
    setActiveDragColumnId(String(event.active.id));
    setActiveDropGapIndex(null);
  }, []);

  const handleGradebookColumnDragCancel = useCallback(() => {
    setActiveDragColumnId(null);
    setActiveDropGapIndex(null);
  }, []);

  const handleGradebookColumnDragOver = useCallback((event: DragOverEvent) => {
    const overId = event.over?.id;
    if (overId == null || typeof overId !== "string") {
      setActiveDropGapIndex(null);
      return;
    }
    if (!overId.startsWith(GRADEBOOK_GAP_PREFIX)) {
      setActiveDropGapIndex(null);
      return;
    }
    const n = Number(overId.slice(GRADEBOOK_GAP_PREFIX.length));
    if (!Number.isFinite(n)) {
      setActiveDropGapIndex(null);
      return;
    }
    setActiveDropGapIndex(n);
  }, []);

  const handleGradebookColumnDragEnd = useCallback(
    async (event: DragEndEvent) => {
      const { active, over } = event;
      setActiveDragColumnId(null);
      setActiveDropGapIndex(null);
      if (!canManageGradebook) return;
      if (topicView) {
        // Topic units mix columns from different groups, so a drop position here has no single
        // meaning for column order.
        toaster.create({ title: "Switch to the group view to reorder columns", type: "info" });
        return;
      }

      const overId = over?.id;
      if (overId == null || typeof overId !== "string" || !overId.startsWith(GRADEBOOK_GAP_PREFIX)) return;

      const gapIndex = Number(overId.slice(GRADEBOOK_GAP_PREFIX.length));
      if (!Number.isFinite(gapIndex) || gapIndex < 0 || gapIndex > visibleReorderUnits.length) return;

      const activeIdStr = String(active.id);
      if (!activeIdStr.startsWith("grade_")) return;
      const draggedColumnId = anchorColumnIdOf(activeIdStr, collapsedMetaByColId.get(activeIdStr));
      if (draggedColumnId === null) return;

      const merged = insertColumnAtGap(fullGradeColumnIdsOrdered, draggedColumnId, visibleReorderUnits, gapIndex);
      const unchanged =
        merged.length === fullGradeColumnIdsOrdered.length &&
        merged.every((id, i) => id === fullGradeColumnIdsOrdered[i]);
      if (unchanged) return;

      setIsReorderingColumns(true);
      try {
        const { error } = await supabaseForGradebook.rpc("gradebook_columns_reorder", {
          p_ordered_column_ids: merged
        });
        if (error) throw error;
        await gradebookController.gradebook_columns.refetchAll();
        toaster.create({
          title: "Columns reordered",
          type: "success"
        });
      } catch (e) {
        toaster.create({
          title: "Failed to reorder columns",
          description: e instanceof Error ? e.message : "Unexpected error",
          type: "error"
        });
      } finally {
        setIsReorderingColumns(false);
      }
    },
    [
      canManageGradebook,
      topicView,
      visibleReorderUnits,
      fullGradeColumnIdsOrdered,
      collapsedMetaByColId,
      supabaseForGradebook,
      gradebookController
    ]
  );

  const dragOverlayContent = useMemo(() => {
    if (!activeDragColumnId?.startsWith("grade_")) return null;
    const meta = collapsedMetaByColId.get(activeDragColumnId);
    if (meta?.rollupKind) {
      const kindLabel = meta.rollupKind === "counts" ? "Status summary" : "Progress";
      return {
        title: meta.groupName ? cleanGroupName(meta.groupName) : kindLabel,
        subtitle: kindLabel
      };
    }
    const colId = meta?.displayColumnId ?? anchorColumnIdOf(activeDragColumnId, meta);
    const col = colId !== null ? gradebookColumnsById.get(colId) : undefined;
    if (!col) return null;
    return {
      title: col.name,
      subtitle: `Max: ${col.max_score ?? "N/A"}`
    };
  }, [activeDragColumnId, collapsedMetaByColId, gradebookColumnsById]);

  // Virtualization setup
  const parentRef = useRef<HTMLDivElement>(null);
  const headerRef = useRef<HTMLTableSectionElement>(null);

  // Dynamic first column width calculation
  const [firstColumnWidth, setFirstColumnWidth] = useState(180); // Default width
  const pinnedCount = pinnedIdList.length;
  const [tableViewportWidth, setTableViewportWidth] = useState(0);
  const stickyOffsets = useMemo(() => {
    // Keep at least half of a narrow viewport, or two typical grade columns on a large one,
    // available for horizontal scrolling.
    const maxFrozenWidth = tableViewportWidth - Math.min(240, tableViewportWidth / 2);
    if (firstColumnWidth > maxFrozenWidth) return { lefts: [], width: 0 };
    const lefts = [0];
    let width = firstColumnWidth;
    for (const kind of policySummaryColIds) {
      const nextWidth = getColWidth(`${POLICY_COL_PREFIX}${kind}`);
      if (width + nextWidth > maxFrozenWidth) break;
      lefts.push(width);
      width += nextWidth;
    }
    if (lefts.length === 1 + policySummaryColIds.length) {
      for (const id of pinnedIdList) {
        const nextWidth = getColWidth(`${PINNED_PREFIX}${id}`);
        if (width + nextWidth > maxFrozenWidth) break;
        lefts.push(width);
        width += nextWidth;
      }
    }
    return { lefts, width };
  }, [tableViewportWidth, firstColumnWidth, policySummaryColIds, pinnedIdList, getColWidth]);
  const stickyLeftFor = useCallback((frozenIdx: number) => stickyOffsets.lefts[frozenIdx], [stickyOffsets]);
  const lastStickyIndex = stickyOffsets.lefts.length - 1;

  // Header height state for Safari compatibility
  const [headerHeight, setHeaderHeight] = useState(0);

  /** Uniform height for leaf header row (pre-measured; matches clamped title + toolbar + status row). */
  const minGradeColWidth = useMemo(() => {
    if (scrollableLeafColumns.length === 0) return GRADE_COL_WIDTH;
    return Math.min(...scrollableLeafColumns.map((c) => getColWidth(c.id)));
  }, [scrollableLeafColumns, getColWidth]);

  const leafHeaderHeight = useMemo(() => {
    const names = gradebookColumns.map((c) => c.name).filter((n): n is string => Boolean(n && String(n).trim()));
    return measureMaxGradeHeaderHeight(names, minGradeColWidth, GRADE_HEADER_MAX_TITLE_LINES);
  }, [gradebookColumns, minGradeColWidth]);

  // Detect Safari browser
  const isSafari = useMemo(() => {
    if (typeof window === "undefined") return false;
    return /^((?!chrome|android).)*safari/i.test(navigator.userAgent);
  }, []);

  const calculateFirstColumnWidth = useCallback(() => {
    if (!students || students.length === 0) return;

    // Create a temporary element to measure text width
    const tempElement = document.createElement("div");
    tempElement.style.position = "absolute";
    tempElement.style.visibility = "hidden";
    tempElement.style.whiteSpace = "nowrap";
    tempElement.style.fontSize = "14px"; // Match the font size used in PersonName
    tempElement.style.fontFamily = "inherit";
    document.body.appendChild(tempElement);

    let maxWidth = 180; // Minimum width

    // Measure each student name
    students.forEach((student) => {
      tempElement.textContent = student.profiles.name || student.profiles.short_name || "Unknown Student";
      const textWidth = tempElement.offsetWidth;
      maxWidth = Math.max(maxWidth, textWidth + 60); // Add padding for icons and spacing
    });

    // Clean up
    document.body.removeChild(tempElement);

    // Set a reasonable maximum width
    const finalWidth = Math.min(maxWidth, 400); // Cap at 400px
    setFirstColumnWidth(finalWidth);
  }, [students]);

  const calculateHeaderHeight = useCallback(() => {
    if (headerRef.current) {
      const height = headerRef.current.offsetHeight;
      setHeaderHeight(height);
    }
  }, []);

  // Calculate width when students change
  useEffect(() => {
    calculateFirstColumnWidth();
  }, [calculateFirstColumnWidth]);

  // Calculate header height after render and when columns/groups / computed leaf height change
  useEffect(() => {
    calculateHeaderHeight();
  }, [calculateHeaderHeight, gradebookColumns.length, groupedColumns, collapsedGroups, leafHeaderHeight]);

  // Force recalculation after a short delay to handle async rendering
  useEffect(() => {
    const timer = setTimeout(() => {
      forceRecalculation();
    }, 100);
    return () => clearTimeout(timer);
  }, [forceRecalculation, groupedColumns, collapsedGroups]);

  // Add ResizeObserver to handle layout changes
  useEffect(() => {
    const element = parentRef.current;
    if (!element) return;

    setTableViewportWidth(element.clientWidth);
    const resizeObserver = new ResizeObserver(() => {
      setTableViewportWidth(element.clientWidth);
      forceRecalculation();
    });

    resizeObserver.observe(element);

    return () => {
      resizeObserver.disconnect();
    };
  }, [forceRecalculation, isGradebookDataReady, students]);

  const colEstimateSize = useCallback(
    (index: number) => getColWidth(scrollableLeafColumns[index]?.id ?? ""),
    [getColWidth, scrollableLeafColumns]
  );

  const columnVirtualizer = useVirtualizer({
    horizontal: true,
    count: scrollableLeafColumns.length,
    getScrollElement: () => parentRef.current,
    estimateSize: colEstimateSize,
    overscan: 3
  });

  const handleColumnResizeEnd = useCallback(
    (colId: string, newWidth: number) => {
      if (colId === "student_name") {
        setFirstColumnWidth(newWidth);
      } else {
        setColumnWidths((prev) => ({ ...prev, [colId]: newWidth }));
      }
      liveWidthsRef.current.delete(colId);
      setTimeout(() => {
        columnVirtualizer.measure();
        if (headerRef.current) {
          setHeaderHeight(headerRef.current.offsetHeight);
        }
      }, 0);
    },
    [columnVirtualizer]
  );

  const virtualizer = useVirtualizer({
    count: rowModel.rows.length,
    getScrollElement: () => parentRef.current,
    estimateSize: () => 45, // Estimated row height in pixels
    overscan: 20
  });

  const virtualRows = virtualizer.getVirtualItems();

  const scrollableRow1Segments = useMemo(() => {
    type Seg = {
      left: number;
      width: number;
      key: string;
      groupKey: string;
      groupName: string;
      groupId: number | null;
      topicId: number | null;
      standingRule: string | null;
      isCollapsed: boolean;
      groupColumnsLen: number;
      /** Items the label counts: a topic's attempts (its standing column excluded), else every column. */
      itemCount: number;
    };
    const segments: Seg[] = [];
    let pos = 0;
    let i = 0;
    while (i < scrollableLeafColumns.length) {
      const leaf = scrollableLeafColumns[i];
      const meta = leaf.columnDef.meta as CollapsedColumnMeta | undefined;
      const columnId = anchorColumnIdOf(leaf.id, meta);
      if (columnId === null) {
        pos += getColWidth(leaf.id);
        i++;
        continue;
      }
      const groupKey = meta?.groupKey ?? unitKeyByColumnId.get(columnId);
      const group = groupKey ? groupedColumns[groupKey] : undefined;
      if (!groupKey || !group || !isHeaderGroup(group)) {
        pos += getColWidth(leaf.id);
        i++;
        continue;
      }
      const groupColumns = group.columns;
      const isFirstInGroup = groupColumns[0].id === columnId;
      const isCollapsed = collapsedGroups.has(groupKey);
      const bestCol = collapsedColumnFor(group, findBestColumnToShow);
      const isVisibleWhenCollapsed = isCollapsed && columnId === bestCol.id;

      if (isFirstInGroup || isVisibleWhenCollapsed) {
        const span = isCollapsed ? 1 : groupColumns.length;
        let width = 0;
        for (let j = 0; j < span && i + j < scrollableLeafColumns.length; j++) {
          width += getColWidth(scrollableLeafColumns[i + j].id);
        }
        segments.push({
          left: pos,
          width,
          key: `grp-${groupKey}`,
          groupKey,
          groupName: group.groupName,
          groupId: group.groupId,
          topicId: group.topicId ?? null,
          standingRule: group.standingRule ?? null,
          isCollapsed,
          groupColumnsLen: groupColumns.length,
          itemCount:
            group.topicId != null && group.standingColumnId != null ? groupColumns.length - 1 : groupColumns.length
        });
        pos += width;
        i += span;
      } else {
        i++;
      }
    }
    return segments;
  }, [scrollableLeafColumns, unitKeyByColumnId, groupedColumns, collapsedGroups, findBestColumnToShow, getColWidth]);

  const filterHeader = useCallback(
    (header: Header<UserProfile, unknown>) => {
      if (header.column.id.startsWith("grade_")) {
        const meta = header.column.columnDef.meta as CollapsedColumnMeta | undefined;
        const columnId = anchorColumnIdOf(header.column.id, meta);
        if (columnId === null) return true;
        const groupKey = meta?.groupKey ?? unitKeyByColumnId.get(columnId);
        const group = groupKey ? groupedColumns[groupKey] : undefined;
        if (groupKey && group && isHeaderGroup(group) && collapsedGroups.has(groupKey)) {
          return columnId === collapsedColumnFor(group, findBestColumnToShow).id;
        }
      }
      return true;
    },
    [unitKeyByColumnId, groupedColumns, collapsedGroups, findBestColumnToShow]
  );

  const renderVirtualRow = useCallback(
    (virtualRow: VirtualItem) => {
      const row = rowModel.rows[virtualRow.index];
      if (!row) return null;

      const idx = virtualRow.index;
      const cells = row.getVisibleCells();
      const frozenCells = cells.slice(0, frozenColumnCount);
      const scrollCells = cells.slice(frozenColumnCount);
      const rowBg =
        instructorDisplay.row_style === "clean"
          ? "bg.panel"
          : instructorDisplay.row_style === "zebra"
            ? idx % 2 === 0
              ? "bg.panel"
              : "bg.muted"
            : idx % 2 === 0
              ? "bg.panel"
              : "bg.subtle";
      const rowBorderBottom =
        instructorDisplay.row_style === "zebra"
          ? "1px solid var(--chakra-colors-border-subtle)"
          : "1px solid var(--chakra-colors-border-muted)";

      /** `frozenIdx`: position among the frozen cells (0 = student name), or null for a scrolling cell. */
      const cellBody = (cell: (typeof cells)[0], frozenIdx: number | null, asTableCell: boolean) => {
        const isStickyFirst = frozenIdx === 0;
        const stickyLeft = frozenIdx === null ? undefined : stickyLeftFor(frozenIdx);
        const isSticky = stickyLeft !== undefined;
        const isLastSticky = isSticky && frozenIdx === lastStickyIndex;
        const isCollapsedColumn = (cell.column.columnDef.meta as { isCollapsed?: boolean })?.isCollapsed;
        const inner = (
          <>
            {isCollapsedColumn && (
              // A narrow neutral strip so collapsed groups stay easy to expand without competing with grade colors.
              <IconButton
                size="xs"
                variant="ghost"
                position="absolute"
                left={0}
                top={0}
                bottom={0}
                onClick={() => toggleGroup((cell.column.columnDef.meta as { groupKey?: string })?.groupKey || "")}
                aria-label="Expand group"
                color="fg.muted"
                _hover={{ bg: "bg.emphasized", color: "fg" }}
                zIndex={10}
                minW="auto"
                h="auto"
                p={0}
                w={4}
                bg="transparent"
                borderRadius={0}
              >
                <Icon as={LuChevronRight} boxSize={3} />
              </IconButton>
            )}
            <Box pl={isCollapsedColumn ? 3.5 : 0} overflow="hidden" w="100%" minW={0}>
              {cell.column.columnDef.cell
                ? flexRender(cell.column.columnDef.cell, cell.getContext())
                : String(cell.getValue())}
            </Box>
          </>
        );

        const styleBase = {
          ...(isSticky
            ? {
                position: "sticky" as const,
                left: stickyLeft,
                zIndex: isStickyFirst ? 18 : 17,
                // The last frozen column gets a heavier divider: everything right of it scrolls.
                borderRight: isLastSticky
                  ? "2px solid var(--chakra-colors-border-emphasized)"
                  : "1px solid var(--chakra-colors-border-subtle)",
                boxShadow: isLastSticky ? "4px 0 6px -4px rgba(0,0,0,0.12)" : undefined,
                width: `${isStickyFirst ? firstColumnWidth : getColWidth(cell.column.id)}px`,
                maxWidth: `${isStickyFirst ? firstColumnWidth : getColWidth(cell.column.id)}px`,
                minWidth: `${isStickyFirst ? firstColumnWidth : getColWidth(cell.column.id)}px`
              }
            : {
                width: `${isStickyFirst ? firstColumnWidth : getColWidth(cell.column.id)}px`,
                maxWidth: `${isStickyFirst ? firstColumnWidth : getColWidth(cell.column.id)}px`,
                minWidth: `${isStickyFirst ? firstColumnWidth : getColWidth(cell.column.id)}px`,
                borderRight: "1px solid var(--chakra-colors-border-subtle)",
                zIndex: 1
              }),
          ...(isCollapsedColumn
            ? {
                borderLeft: "2px solid var(--chakra-colors-border-emphasized)"
              }
            : {}),
          borderBottom: rowBorderBottom,
          height: `${virtualRow.size}px`,
          verticalAlign: "middle" as const,
          boxSizing: "border-box" as const,
          overflow: "hidden" as const
        };

        if (asTableCell) {
          return (
            <Table.Cell
              key={cell.id}
              px={1.5}
              py={1}
              position="relative"
              bg={rowBg}
              style={{ ...styleBase, display: "table-cell" }}
              className={isStickyFirst ? "sticky-first-cell" : undefined}
            >
              {inner}
            </Table.Cell>
          );
        }

        return (
          <Box
            key={cell.id}
            data-gradebook-scroll-cell=""
            px={1.5}
            py={1}
            position="relative"
            bg={rowBg}
            {...styleBase}
            display="flex"
            alignItems="center"
          >
            {inner}
          </Box>
        );
      };

      return (
        <Table.Row
          key={`${row.id}-${virtualRow.index}`}
          role="row"
          aria-label={`Student ${row.original.name || "Unknown"} grades`}
          bg={rowBg}
          _hover={{ bg: "bg.info" }}
          style={{
            position: "absolute",
            top: 0,
            left: 0,
            width: "100%",
            height: `${virtualRow.size}px`,
            transform: `translateY(${virtualRow.start + (isSafari ? headerHeight || 120 : 0)}px)`,
            display: "table",
            tableLayout: "fixed"
          }}
        >
          {frozenCells.map((cell, colIdx) => cellBody(cell, colIdx, true))}
          <Table.Cell
            key={`${row.id}-scroll-region`}
            p={0}
            position="relative"
            style={{
              width: scrollableWidth,
              minWidth: scrollableWidth,
              maxWidth: scrollableWidth,
              height: `${virtualRow.size}px`,
              verticalAlign: "middle",
              display: "table-cell",
              boxSizing: "border-box"
            }}
          >
            <Box position="relative" w={`${scrollableWidth}px`} h={`${virtualRow.size}px`}>
              {columnVirtualizer.getVirtualItems().map((vc) => {
                const cell = scrollCells[vc.index];
                if (!cell) return null;
                return (
                  <Box key={cell.id} position="absolute" top={0} left={`${vc.start}px`} w={`${vc.size}px`} h="100%">
                    {cellBody(cell, null, false)}
                  </Box>
                );
              })}
            </Box>
          </Table.Cell>
        </Table.Row>
      );
    },
    [
      rowModel.rows,
      frozenColumnCount,
      scrollableWidth,
      columnVirtualizer,
      toggleGroup,
      firstColumnWidth,
      headerHeight,
      isSafari,
      getColWidth,
      stickyLeftFor,
      lastStickyIndex,
      instructorDisplay.row_style
    ]
  );

  if (!students || !isGradebookDataReady) {
    return (
      <VStack gap={2} align="center" justify="center" minH="40vh">
        <Spinner size="lg" color="blue.500" />
        <Text fontSize="sm" color="fg.emphasized" fontWeight="medium">
          {!students ? "Loading students..." : "Loading gradebook data..."}
        </Text>
      </VStack>
    );
  }

  const gradebookTableBody = (
    <VStack align="stretch" w="100%" gap={0} position="relative">
      <SuggestTopicsDialog open={isSuggestTopicsOpen} onClose={() => setIsSuggestTopicsOpen(false)} />
      <AutoGroupPreviewDialog
        open={isAutoGroupOpen}
        gradebookId={gradebookController.gradebook_id}
        title="Auto-group ungrouped columns"
        confirmLabel="Create groups"
        compareWithLegacy={false}
        requireGroups
        onConfirm={columnGroupActions.autoGroup}
        onClose={() => setIsAutoGroupOpen(false)}
      />
      {/* Gradebook data loading overlay */}
      {!isGradebookDataReady && (
        <Box
          position="absolute"
          top={0}
          left={0}
          right={0}
          bottom={0}
          bg="rgba(255, 255, 255, 0.8)"
          zIndex={1000}
          display="flex"
          alignItems="center"
          justifyContent="center"
          borderRadius="md"
        >
          <VStack gap={2}>
            <Spinner size="lg" color="blue.500" />
            <Text fontSize="sm" color="fg.emphasized" fontWeight="medium">
              {isRefetching ? "Refreshing gradebook data..." : "Loading gradebook index..."}
            </Text>
          </VStack>
        </Box>
      )}

      <style jsx global>{`
        [data-gradebook-container] tbody tr:hover td,
        [data-gradebook-container] tbody tr:hover [data-gradebook-scroll-cell] {
          background-color: var(--chakra-colors-blue-subtle) !important;
        }
        @keyframes gradebook-pulse {
          0%,
          100% {
            opacity: 0.4;
          }
          50% {
            opacity: 1;
          }
        }
        .gradebook-cell-pulse {
          animation: gradebook-pulse 2s ease-in-out infinite;
        }
      `}</style>
      <StudentProgressInspector triage={triage} policy={gradingPolicy} columns={gradebookColumns} scales={scales} />
      {isObfuscated && hasTriage && (
        <Text px={2} py={2} fontSize="sm" color="fg.muted">
          Triage is hidden while grades are masked.
        </Text>
      )}
      {showTriage && (
        <InstructorTriageBar
          triage={triage}
          hasPolicy={gradingPolicy !== null}
          policy={gradingPolicy}
          columns={gradebookColumns}
          active={triageFilter}
          onChange={setTriageFilter}
          onConfigure={
            canManageGradebook
              ? () => {
                  setPolicyDialogTab("display");
                  setPolicyDialogOpen(true);
                }
              : undefined
          }
        />
      )}
      <GradebookPopoverProvider>
        <DndContext
          sensors={dndSensors}
          collisionDetection={closestCenter}
          onDragStart={handleGradebookColumnDragStart}
          onDragOver={handleGradebookColumnDragOver}
          onDragEnd={handleGradebookColumnDragEnd}
          onDragCancel={handleGradebookColumnDragCancel}
          modifiers={[restrictToHorizontalAxis]}
        >
          <GradebookPointerOpener
            ref={parentRef}
            data-gradebook-container=""
            data-row-style={instructorDisplay.row_style}
            data-cell-style={instructorDisplay.cell_style}
            overflowX="auto"
            overflowY="auto"
            maxW="100%"
            maxH="80vh"
            height="80vh"
            position="relative"
            role="region"
            aria-label="Instructor Gradebook Table"
            tabIndex={0}
          >
            <Table.Root
              minW={`${firstColumnWidth + visibleLeafColumns.slice(1, frozenColumnCount).reduce((s, c) => s + getColWidth(c.id), 0) + scrollableWidth}px`}
              w="100%"
              role="table"
              aria-label="Student grades by assignment"
              style={{
                tableLayout: "fixed",
                width: "100%",
                margin: 0,
                padding: 0,
                borderSpacing: 0,
                position: "relative"
              }}
            >
              <Table.Header
                ref={headerRef}
                style={{
                  position: "sticky",
                  top: 0,
                  zIndex: 20,
                  backgroundColor: "var(--chakra-colors-bg-subtle)",
                  borderBottom: "2px solid var(--chakra-colors-border-muted)",
                  boxShadow: "0 2px 4px rgba(0,0,0,0.1)"
                }}
              >
                {/* 
            Group Header Row - This row contains the collapsible group headers
            
            Key behaviors:
            1. Each group header uses colSpan to span across all its child columns when expanded
            2. When collapsed, only shows one representative column with colSpan=1
            3. Width is calculated as 120px * colSpan to ensure proper visual alignment
            4. Clicking the header toggles the group's collapsed state
            5. Expanded groups have emphasized styling for clear visual grouping
            6. Expand/collapse all buttons are positioned discretely above the Student Name header
          */}
                <Table.Row>
                  {headerGroups[0].headers
                    .filter(filterHeader)
                    .slice(0, frozenColumnCount)
                    .map((header, colIdx) => (
                      <Table.ColumnHeader
                        key={header.id}
                        bg="bg.subtle"
                        style={{
                          position: "sticky",
                          top: 0,
                          left: stickyLeftFor(colIdx),
                          zIndex: stickyLeftFor(colIdx) === undefined ? 19 : colIdx === 0 ? 21 : 20,
                          minWidth: colIdx === 0 ? firstColumnWidth : getColWidth(header.column.id),
                          width: colIdx === 0 ? firstColumnWidth : getColWidth(header.column.id),
                          backgroundColor: "var(--chakra-colors-bg-subtle)",
                          borderRight:
                            lastStickyIndex > 0 && colIdx === lastStickyIndex
                              ? "2px solid var(--chakra-colors-border-emphasized)"
                              : undefined
                        }}
                      >
                        {colIdx === 1 && policySummaryColIds.length > 0 && (
                          <Text fontSize="xs" fontWeight="semibold" color="fg.muted" textTransform="uppercase" px={2}>
                            Standing
                          </Text>
                        )}
                        {colIdx === 1 + policySummaryColIds.length && pinnedCount > 0 && (
                          <Text fontSize="xs" fontWeight="semibold" color="fg.muted" textTransform="uppercase" px={2}>
                            Pinned
                          </Text>
                        )}
                        {colIdx === 0 && (collapsibleGroupKeys.length > 0 || topics.length > 0) && (
                          <HStack gap={1} justifyContent="flex-end" position="absolute" top={1} right={1} zIndex={22}>
                            {topicsEnabled && topics.length > 0 && (
                              <WrappedTooltip portalled content={topicView ? "Show groups" : "Show topics"}>
                                <IconButton
                                  variant={topicView ? "subtle" : "ghost"}
                                  size="sm"
                                  onClick={() => setTopicViewPreferred(!topicView)}
                                  colorPalette="blue"
                                  aria-label={topicView ? "Show groups" : "Show topics"}
                                  aria-pressed={topicView}
                                >
                                  <Icon as={LuLayers} boxSize={3} />
                                </IconButton>
                              </WrappedTooltip>
                            )}

                            <WrappedTooltip portalled content="Expand all groups">
                              <IconButton
                                variant="ghost"
                                size="sm"
                                onClick={expandAll}
                                colorPalette="blue"
                                aria-label="Expand all groups"
                              >
                                <Icon as={LuChevronDown} boxSize={3} />
                              </IconButton>
                            </WrappedTooltip>
                            <WrappedTooltip portalled content="Collapse all groups">
                              <IconButton
                                variant="ghost"
                                size="sm"
                                onClick={collapseAll}
                                colorPalette="blue"
                                aria-label="Collapse all groups"
                              >
                                <Icon as={LuChevronRight} boxSize={3} />
                              </IconButton>
                            </WrappedTooltip>
                          </HStack>
                        )}
                      </Table.ColumnHeader>
                    ))}
                  <Table.ColumnHeader
                    key="gradebook-h1-scroll"
                    p={0}
                    bg="bg.subtle"
                    verticalAlign="top"
                    style={{
                      width: scrollableWidth,
                      minWidth: scrollableWidth,
                      maxWidth: scrollableWidth,
                      position: "relative",
                      zIndex: 19
                    }}
                  >
                    <Box position="relative" w={`${scrollableWidth}px`} minH="36px">
                      {scrollableRow1Segments.map((seg) => {
                        const collapsible = seg.groupColumnsLen > 1;
                        const label =
                          seg.topicId != null
                            ? `${seg.groupName}${seg.standingRule ? ` (${STANDING_RULE_LABEL[seg.standingRule] ?? seg.standingRule})` : ""}`
                            : seg.groupId != null
                              ? cleanGroupName(seg.groupName)
                              : pluralize(seg.groupName.charAt(0).toUpperCase() + seg.groupName.slice(1));
                        const countText =
                          seg.topicId != null
                            ? `${seg.itemCount} ${pluralize("attempt", seg.itemCount)}`
                            : `${seg.itemCount} ${pluralize("column", seg.itemCount)}`;
                        return (
                          <Box
                            key={seg.key}
                            position="absolute"
                            left={`${seg.left}px`}
                            top={0}
                            w={`${seg.width}px`}
                            minH="36px"
                            bg={seg.isCollapsed ? "bg.muted" : "bg.emphasized"}
                            _hover={collapsible ? { bg: "bg.info" } : undefined}
                            cursor={collapsible ? "pointer" : undefined}
                            borderBottom="1px solid"
                            borderLeft={seg.isCollapsed ? "2px solid" : "1px solid"}
                            borderColor="border.emphasized"
                            display="flex"
                            alignItems="center"
                            justifyContent="flex-start"
                            // clip, not hidden: hidden would make this a scroll container and break the sticky label.
                            style={{ overflow: "clip" }}
                            px={1}
                            title={`${label} · ${countText}`}
                            data-gradebook-header-unit=""
                            onClick={
                              collapsible
                                ? (e) => {
                                    // Clicking the nested disclosure button or the group/topic options menu
                                    // handles its own action; clicking anywhere else on the bar toggles collapse.
                                    if (
                                      (e.target as HTMLElement).closest("button, a, [role='menu'], [role='menuitem']")
                                    ) {
                                      return;
                                    }
                                    toggleGroup(seg.groupKey);
                                  }
                                : undefined
                            }
                          >
                            {/* The label sticks just right of the frozen columns, so a wide group stays named while
                                its columns scroll past. A collapsed group is one column wide: the label truncates
                                and the menu keeps its size. */}
                            <HStack
                              gap={1}
                              alignItems="center"
                              py={1}
                              minW={0}
                              maxW="100%"
                              position="sticky"
                              left={`${stickyOffsets.width + 4}px`}
                            >
                              {collapsible ? (
                                <chakra.button
                                  type="button"
                                  aria-expanded={!seg.isCollapsed}
                                  onClick={() => toggleGroup(seg.groupKey)}
                                  display="flex"
                                  alignItems="center"
                                  gap={1}
                                  minW={0}
                                  cursor="pointer"
                                  borderRadius="sm"
                                  _hover={{ bg: "bg.info" }}
                                  _focusVisible={{
                                    outline: "2px solid",
                                    outlineColor: "blue.fg",
                                    outlineOffset: "-2px"
                                  }}
                                >
                                  <Icon
                                    as={seg.isCollapsed ? LuChevronRight : LuChevronDown}
                                    boxSize={3}
                                    color="fg.muted"
                                    flexShrink={0}
                                    aria-hidden
                                  />
                                  <Text
                                    as="span"
                                    fontWeight="bold"
                                    fontSize="sm"
                                    color="fg.muted"
                                    truncate
                                    data-gradebook-group-label=""
                                  >
                                    {label}
                                  </Text>
                                </chakra.button>
                              ) : (
                                <Text
                                  fontWeight="bold"
                                  fontSize="sm"
                                  color="fg.muted"
                                  truncate
                                  minW={0}
                                  data-gradebook-group-label=""
                                >
                                  {label}
                                </Text>
                              )}
                              {/* A one-column group is as wide as its name; the count would only crowd it out. */}
                              {!seg.isCollapsed && seg.itemCount > 1 && (
                                <Box as="span" fontSize="xs" color="fg.muted" whiteSpace="nowrap" flexShrink={0}>
                                  {countText}
                                </Box>
                              )}
                              {seg.groupId != null && canManageGradebook && (
                                <GroupHeaderMenu groupKey={seg.groupKey} groupId={seg.groupId} name={seg.groupName} />
                              )}
                              {seg.topicId != null && canManageGradebook && topicsById.get(seg.topicId) && (
                                <TopicHeaderMenu topic={topicsById.get(seg.topicId)!} />
                              )}
                            </HStack>
                          </Box>
                        );
                      })}
                    </Box>
                  </Table.ColumnHeader>
                </Table.Row>
                {/* Regular header row */}
                {headerGroups.map((headerGroup) => {
                  const row2Filtered = headerGroup.headers.filter(filterHeader);
                  const h2Frozen = row2Filtered.slice(0, frozenColumnCount);
                  const h2Scroll = row2Filtered.slice(frozenColumnCount);
                  return (
                    <Table.Row key={headerGroup.id}>
                      {h2Frozen.map((header, colIdx) => (
                        <Table.ColumnHeader
                          key={header.id}
                          bg="bg.muted"
                          p={0}
                          borderBottom="1px solid"
                          borderLeft="1px solid"
                          borderColor="border.emphasized"
                          verticalAlign="top"
                          data-col-id={header.column.id}
                          style={{
                            position: "sticky",
                            top: 0,
                            left: stickyLeftFor(colIdx),
                            zIndex: stickyLeftFor(colIdx) === undefined ? 19 : colIdx === 0 ? 21 : 20,
                            minWidth: colIdx === 0 ? firstColumnWidth : getColWidth(header.column.id),
                            width: colIdx === 0 ? firstColumnWidth : getColWidth(header.column.id),
                            height: "auto",
                            backgroundColor: "var(--chakra-colors-bg-subtle)",
                            borderRight:
                              lastStickyIndex > 0 && colIdx === lastStickyIndex
                                ? "2px solid var(--chakra-colors-border-emphasized)"
                                : undefined
                          }}
                        >
                          {gradebookColumnIdOf(header.column.id) != null ? (
                            <GradebookColumnHeader
                              column_id={gradebookColumnIdOf(header.column.id)!}
                              isSorted={header.column.getIsSorted()}
                              toggleSorting={header.column.toggleSorting}
                              clearSorting={header.column.clearSorting}
                              columnModel={header.column}
                            />
                          ) : header.isPlaceholder ? null : (
                            <GenericGradebookColumnHeader
                              columnName={header.column.id}
                              isSorted={header.column.getIsSorted()}
                              toggleSorting={header.column.toggleSorting}
                              clearSorting={header.column.clearSorting}
                              columnModel={header.column}
                              header={header}
                              coreRowModel={coreRowModel}
                              classSections={classSections?.data}
                              labSections={labSections}
                            />
                          )}
                          {isInstructor && (
                            <ColumnResizeHandle
                              columnId={header.column.id}
                              liveWidthsRef={liveWidthsRef}
                              getColWidth={colIdx === 0 ? () => firstColumnWidth : getColWidth}
                              onResizeEnd={handleColumnResizeEnd}
                            />
                          )}
                        </Table.ColumnHeader>
                      ))}
                      <Table.ColumnHeader
                        key={`${headerGroup.id}-scroll-h2`}
                        p={0}
                        borderBottom="1px solid"
                        borderColor="border.emphasized"
                        verticalAlign="top"
                        style={{
                          width: scrollableWidth,
                          minWidth: scrollableWidth,
                          maxWidth: scrollableWidth,
                          position: "relative",
                          height: "auto",
                          backgroundColor: "var(--chakra-colors-bg-subtle)"
                        }}
                      >
                        {/* Staff always get the draggable header, chosen by role and not by manage_gradebook, so a
                            capability that loads or changes doesn't remount it (an open column dialog would close).
                            Without manage_gradebook the drag handle is hidden and dragging is off. */}
                        {isGraderOrInstructor && scrollableLeafColumns.length > 0 ? (
                          <Box position="relative" w={`${scrollableWidth}px`} minH={`${leafHeaderHeight}px`}>
                            {Array.from({ length: visibleReorderUnits.length + 1 }, (_, gapIndex) => {
                              let boundary = 0;
                              for (let g = 0; g < gapIndex && g < scrollableLeafColumns.length; g++) {
                                boundary += getColWidth(scrollableLeafColumns[g].id);
                              }
                              return (
                                <GradebookGapDropTarget
                                  key={`gradebook-gap-${gapIndex}`}
                                  gapIndex={gapIndex}
                                  boundaryLeftPx={boundary}
                                  leafHeaderHeight={leafHeaderHeight}
                                  showHitLayer={Boolean(activeDragColumnId)}
                                  lineVisible={activeDropGapIndex === gapIndex}
                                />
                              );
                            })}
                            {columnVirtualizer.getVirtualItems().map((vc) => {
                              const header = h2Scroll[vc.index];
                              if (!header) return null;
                              return (
                                <DraggableGradebookHeaderBox
                                  key={header.id}
                                  header={header}
                                  vc={vc}
                                  leafHeaderHeight={leafHeaderHeight}
                                  coreRowModel={coreRowModel}
                                  classSections={classSections?.data}
                                  labSections={labSections}
                                  showDragHandle={canManageGradebook}
                                  reorderDisabled={isReorderingColumns || !canManageGradebook}
                                  isDraggingThis={activeDragColumnId === header.column.id}
                                  anyColumnDragging={Boolean(activeDragColumnId)}
                                  liveWidthsRef={liveWidthsRef}
                                  getColWidth={getColWidth}
                                  onResizeEnd={handleColumnResizeEnd}
                                />
                              );
                            })}
                          </Box>
                        ) : (
                          <Box position="relative" w={`${scrollableWidth}px`} minH={`${leafHeaderHeight}px`}>
                            {columnVirtualizer.getVirtualItems().map((vc) => {
                              const header = h2Scroll[vc.index];
                              if (!header) return null;
                              return (
                                <Box
                                  key={header.id}
                                  position="absolute"
                                  left={`${vc.start}px`}
                                  top={0}
                                  w={`${vc.size}px`}
                                  role="columnheader"
                                  bg="bg.muted"
                                  px={0}
                                  pt={0}
                                  pb={0}
                                  borderBottom="1px solid"
                                  borderLeft="1px solid"
                                  borderColor="border.emphasized"
                                  verticalAlign="top"
                                  minH={`${leafHeaderHeight}px`}
                                >
                                  {(() => {
                                    const collapsedMeta = header.column.columnDef.meta as
                                      | CollapsedColumnMeta
                                      | undefined;
                                    if (collapsedMeta?.rollupKind) {
                                      return (
                                        <CollapsedRollupColumnHeader
                                          kind={collapsedMeta.rollupKind}
                                          isSorted={header.column.getIsSorted()}
                                          toggleSorting={header.column.toggleSorting}
                                          clearSorting={header.column.clearSorting}
                                        />
                                      );
                                    }
                                    if (header.column.id.startsWith("grade_")) {
                                      const displayGradeColumnId =
                                        collapsedMeta?.displayColumnId ?? gradebookColumnIdOf(header.column.id);
                                      if (displayGradeColumnId === null) return null;
                                      return (
                                        <GradebookColumnHeader
                                          column_id={displayGradeColumnId}
                                          isSorted={header.column.getIsSorted()}
                                          toggleSorting={header.column.toggleSorting}
                                          clearSorting={header.column.clearSorting}
                                          columnModel={header.column}
                                        />
                                      );
                                    }
                                    if (header.isPlaceholder) return null;
                                    return (
                                      <GenericGradebookColumnHeader
                                        columnName={header.column.id}
                                        isSorted={header.column.getIsSorted()}
                                        toggleSorting={header.column.toggleSorting}
                                        clearSorting={header.column.clearSorting}
                                        columnModel={header.column}
                                        header={header}
                                        coreRowModel={coreRowModel}
                                        classSections={classSections?.data}
                                        labSections={labSections}
                                      />
                                    );
                                  })()}
                                </Box>
                              );
                            })}
                          </Box>
                        )}
                      </Table.ColumnHeader>
                    </Table.Row>
                  );
                })}
              </Table.Header>
              <Table.Body
                style={{
                  height: `${virtualizer.getTotalSize() + (isSafari ? headerHeight || 120 : 0)}px`,
                  position: "relative",
                  margin: 0,
                  padding: 0,
                  borderSpacing: 0,
                  marginTop: 0,
                  paddingTop: 0
                }}
              >
                {virtualRows.map((virtualRow) => renderVirtualRow(virtualRow))}
              </Table.Body>
            </Table.Root>
          </GradebookPointerOpener>
          <DragOverlay dropAnimation={null}>
            {dragOverlayContent ? (
              <Box
                bg="bg.muted"
                border="1px solid"
                borderColor="border.emphasized"
                borderRadius="md"
                p={2}
                minW={`${GRADE_COL_WIDTH}px`}
                boxShadow="md"
              >
                <Text fontWeight="semibold" fontSize="sm">
                  {dragOverlayContent.title}
                </Text>
                <Text fontSize="xs" color="fg.muted">
                  {dragOverlayContent.subtitle}
                </Text>
              </Box>
            ) : null}
          </DragOverlay>
        </DndContext>
      </GradebookPopoverProvider>
      {/* Show row count info */}
      <HStack mt={4} gap={2} justifyContent="space-between" alignItems="center" width="100%">
        <Text fontSize="sm" color="fg.muted">
          Showing {rowModel.rows.length} {pluralize("student", rowModel.rows.length)}
        </Text>
        {(isInstructor || canManageGradebook) && (
          <HStack gap={2} justifyContent="flex-end" px={4} py={0}>
            {isInstructor && (
              <PopoverRoot positioning={{ placement: "top-end" }}>
                <PopoverTrigger asChild>
                  <Button variant="outline" size="sm">
                    <Icon as={FiDownload} mr={2} /> Download Gradebook
                  </Button>
                </PopoverTrigger>
                <PopoverContent maxW="300px">
                  <PopoverBody p={3}>
                    <VStack align="start" gap={3}>
                      <Checkbox
                        checked={exportWithRenderExpressions}
                        onCheckedChange={(details) => setExportWithRenderExpressions(details.checked === true)}
                      >
                        Use render expressions in CSV
                      </Checkbox>
                      {gradingPolicy && (
                        <Checkbox
                          checked={exportWithPolicySummary}
                          onCheckedChange={(details) => setExportWithPolicySummary(details.checked === true)}
                        >
                          Include grading policy summary
                        </Checkbox>
                      )}
                      <Button
                        size="sm"
                        variant="subtle"
                        colorPalette="green"
                        loading={isExportingCsv}
                        onClick={downloadGradebookCsv}
                      >
                        Download CSV
                      </Button>
                    </VStack>
                  </PopoverBody>
                </PopoverContent>
              </PopoverRoot>
            )}
            {canManageGradebook && (
              <>
                {columnGroupsEnabled && (
                  <Button variant="outline" size="sm" onClick={() => setIsAutoGroupOpen(true)}>
                    <Icon as={LuGroup} mr={2} /> Auto-group Columns
                  </Button>
                )}
                {topicsEnabled && (
                  <Button variant="outline" size="sm" onClick={() => setIsSuggestTopicsOpen(true)}>
                    <Icon as={LuSparkles} mr={2} /> Suggest Topics
                  </Button>
                )}
                <GradingPolicyDialog
                  open={policyDialogOpen}
                  onOpenChange={(next) => {
                    setPolicyDialogOpen(next);
                    if (!next) setPolicyDialogTab("policy");
                  }}
                  initialTab={policyDialogTab}
                />
                <GradebookConfigHistoryDialog />
                <ImportGradebookColumn />
                <AddColumnDialog />
              </>
            )}
          </HStack>
        )}
      </HStack>
    </VStack>
  );

  return (
    <ColumnGroupsContext.Provider value={columnGroupsContextValue}>
      <TopicsContext.Provider value={topicsContextValue}>
        <GradebookVisibleStudentsContext.Provider value={visibleStudentsCtx}>
          {gradebookTableBody}
        </GradebookVisibleStudentsContext.Provider>
      </TopicsContext.Provider>
    </ColumnGroupsContext.Provider>
  );
}
