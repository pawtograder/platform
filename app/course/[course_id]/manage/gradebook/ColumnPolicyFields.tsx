"use client";

import { Checkbox } from "@/components/ui/checkbox";
import { Label } from "@/components/ui/label";
import { columnScaleOrNull, type GradebookColumnScaleV1 } from "@/lib/gradebookGradingPolicy";
import type { GradebookColumn } from "@/utils/supabase/DatabaseTypes";
import { Box, Button, HStack, Input, Link, Text, VStack } from "@chakra-ui/react";
import { useId, useState } from "react";
import { LuChevronDown, LuChevronRight } from "react-icons/lu";
import { draftToScale, ScaleEditor, scaleToDraft, type ScaleDraftEntry } from "./ScaleEditor";

/** Convert an ISO timestamptz string to `YYYY-MM-DDTHH:mm` for `<input type="datetime-local">`. */
function isoToDatetimeLocal(iso: string | null | undefined): string {
  if (!iso) return "";
  const d = new Date(iso);
  if (!Number.isFinite(d.getTime())) return "";
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

/** The display and ladder settings of a column, as the Add/Edit Column dialogs hold them. */
export type ColumnPolicyDraft = {
  showMaxScore: boolean;
  optionalForCompleteness: boolean;
  isLocked: boolean;
  /** Local datetime string (`YYYY-MM-DDTHH:mm`), blank when unset. */
  closesAt: string;
  /** Original ISO timestamp loaded from the column, preserved verbatim while `closesAt` is unedited. */
  closesAtInitialIso?: string | null;
  /** True once the user edits or clears the deadline input. */
  closesAtDirty?: boolean;
  /** As typed; blank is "not pinned". */
  pinOrder: string;
  scale: ScaleDraftEntry[];
};

export function columnPolicyDraftFrom(column?: Partial<GradebookColumn> | null): ColumnPolicyDraft {
  const closesAtInitialIso = column?.closes_at ?? null;
  return {
    showMaxScore: column?.show_max_score ?? true,
    optionalForCompleteness: column?.optional_for_completeness ?? false,
    isLocked: column?.is_locked ?? false,
    closesAt: isoToDatetimeLocal(closesAtInitialIso),
    closesAtInitialIso,
    closesAtDirty: false,
    pinOrder: column?.pin_order == null ? "" : String(column.pin_order),
    scale: scaleToDraft(columnScaleOrNull(column?.scale))
  };
}

export type ColumnPolicyValues = {
  show_max_score: boolean;
  optional_for_completeness: boolean;
  is_locked: boolean;
  closes_at: string | null;
  pin_order: number | null;
  scale: GradebookColumnScaleV1 | null;
};

/** The draft as column values, or why it cannot be saved. */
export function columnPolicyValues(
  draft: ColumnPolicyDraft
): { ok: true; values: ColumnPolicyValues } | { ok: false; error: string } {
  const scale = draftToScale(draft.scale);
  if (!scale.ok) return { ok: false, error: `Scale: ${scale.error}` };
  const pin = draft.pinOrder.trim();
  const pinOrder = pin === "" ? null : Number(pin);
  if (pinOrder !== null && (!Number.isInteger(pinOrder) || pinOrder < 0 || pinOrder > 32767)) {
    return { ok: false, error: "Pin order must be a whole number between 0 and 32767, or blank" };
  }
  const closesRaw = draft.closesAt.trim();
  let closesAtIso: string | null = null;
  if (closesRaw !== "") {
    if (
      !draft.closesAtDirty &&
      draft.closesAtInitialIso &&
      closesRaw === isoToDatetimeLocal(draft.closesAtInitialIso)
    ) {
      closesAtIso = draft.closesAtInitialIso;
    } else {
      const parsed = new Date(closesRaw);
      if (!Number.isFinite(parsed.getTime())) {
        return { ok: false, error: "Closes at must be a valid date/time, or blank" };
      }
      closesAtIso = parsed.toISOString();
    }
  }
  return {
    ok: true,
    values: {
      show_max_score: draft.showMaxScore,
      optional_for_completeness: draft.optionalForCompleteness,
      is_locked: draft.isLocked,
      closes_at: closesAtIso,
      pin_order: pinOrder,
      scale: scale.value
    }
  };
}

function isDefault(draft: ColumnPolicyDraft) {
  return (
    draft.showMaxScore &&
    !draft.optionalForCompleteness &&
    !draft.isLocked &&
    draft.closesAt.trim() === "" &&
    draft.pinOrder.trim() === "" &&
    draft.scale.length === 0
  );
}

/**
 * "Display and grading policy" section of the column dialogs: the scale, whether the maximum
 * shows, whether a blank here leaves dependents incomplete, whether the column is closed, and
 * where it pins. Folded until opened, unless the column already uses one of them.
 */
export function ColumnPolicyFields({
  value,
  onChange,
  renderExpression
}: {
  value: ColumnPolicyDraft;
  onChange: (next: ColumnPolicyDraft) => void;
  renderExpression?: string | null;
}) {
  const [open, setOpen] = useState(() => !isDefault(value));
  const regionId = useId();
  const closesAtId = useId();
  const pinId = useId();
  const result = columnPolicyValues(value);
  return (
    <Box borderWidth="1px" borderColor="border.muted" borderRadius="md">
      <Button
        variant="ghost"
        size="sm"
        w="100%"
        justifyContent="flex-start"
        aria-expanded={open}
        aria-controls={regionId}
        onClick={() => setOpen((o) => !o)}
      >
        {open ? <LuChevronDown /> : <LuChevronRight />}
        Display &amp; grading policy
        {!isDefault(value) && (
          <Text as="span" fontSize="xs" color="fg.muted" fontWeight="normal">
            (customized)
          </Text>
        )}
      </Button>
      <VStack id={regionId} hidden={!open} align="stretch" gap={3} px={3} pb={3} pt={1}>
        <Box>
          <Text fontSize="sm" fontWeight="medium">
            Categorical scale
          </Text>
          <Text fontSize="xs" color="fg.muted" mb={1.5}>
            What each score means. Students see the label as a colored pill, and with What-If they pick a label instead
            of typing a number.{" "}
            <Link
              href="https://docs.pawtograder.com/staff/gradebook-policies#categorical-scales"
              target="_blank"
              rel="noopener noreferrer"
              color="fg.info"
              textDecoration="underline"
            >
              Scales and closing guide
            </Link>
          </Text>
          <ScaleEditor
            value={value.scale}
            onChange={(scale) => onChange({ ...value, scale })}
            renderExpression={renderExpression}
          />
        </Box>
        <Checkbox
          checked={value.showMaxScore}
          onCheckedChange={(d) => onChange({ ...value, showMaxScore: d.checked === true })}
        >
          Show the maximum score (unchecked: a labeled score shows only its label)
        </Checkbox>
        <Checkbox
          checked={value.optionalForCompleteness}
          onCheckedChange={(d) => onChange({ ...value, optionalForCompleteness: d.checked === true })}
        >
          Optional: a blank score here never makes a calculated column incomplete
        </Checkbox>
        <Checkbox
          checked={value.isLocked}
          onCheckedChange={(d) => onChange({ ...value, isLocked: d.checked === true })}
        >
          Closed: scores here are final, and a blank counts as missing in the grade ladder
        </Checkbox>
        <Box>
          <Label htmlFor={closesAtId}>Closes at (optional)</Label>
          <HStack gap={2} flexWrap="wrap">
            <Input
              id={closesAtId}
              size="sm"
              type="datetime-local"
              maxW="15rem"
              value={value.closesAt}
              onChange={(e) => onChange({ ...value, closesAt: e.target.value, closesAtDirty: true })}
            />
            {value.closesAt && (
              <Button
                size="xs"
                variant="ghost"
                onClick={() => onChange({ ...value, closesAt: "", closesAtDirty: true })}
              >
                Clear
              </Button>
            )}
            <Text fontSize="xs" color="fg.muted">
              Auto-closes on this date: blank scores count as missing (0) in both the grade ladder and calculated
              columns without locking by hand.
            </Text>
          </HStack>
        </Box>
        <Box>
          <Label htmlFor={pinId}>Pin order</Label>
          <HStack gap={2}>
            <Input
              id={pinId}
              size="sm"
              type="number"
              min={0}
              step={1}
              maxW="7rem"
              value={value.pinOrder}
              onChange={(e) => onChange({ ...value, pinOrder: e.target.value })}
              placeholder="Not pinned"
            />
            <Text fontSize="xs" color="fg.muted">
              Pinned columns show first: frozen left of the instructor table, and as cards at the top of the student
              gradebook. Lower numbers come first.
            </Text>
          </HStack>
        </Box>
        {!result.ok && (
          <Text fontSize="sm" color="fg.error" role="alert">
            {result.error}
          </Text>
        )}
      </VStack>
    </Box>
  );
}
