"use client";

import { ScalePill } from "@/components/gradebook/TonePill";
import {
  inferScaleFromRenderExpression,
  parseColumnScale,
  SCALE_TONES,
  type GradebookColumnScaleV1,
  type ScaleTone
} from "@/lib/gradebookGradingPolicy";
import { Box, Button, Grid, HStack, IconButton, Input, NativeSelect, Text, VStack } from "@chakra-ui/react";
import { LuArrowDown, LuArrowUp, LuPlus, LuTrash } from "react-icons/lu";

/** A scale as the editor holds it: numbers as typed, so a half-typed "-" or "" does not jump. */
export type ScaleDraftEntry = { value: string; label: string; short_label: string; tone: ScaleTone };

const entry = (value: number, label: string, tone: ScaleTone, short_label = ""): ScaleDraftEntry => ({
  value: String(value),
  label,
  short_label,
  tone
});

export const SCALE_PRESETS: { id: string; label: string; entries: ScaleDraftEntry[] }[] = [
  {
    id: "binary",
    label: "Binary: Met / Not met",
    entries: [entry(1, "Met", "success", "✓"), entry(0, "Not met", "danger", "✗")]
  },
  {
    id: "code-walk",
    label: "3-level code walk",
    entries: [
      entry(2, "Verified", "success", "✓"),
      entry(1, "Needs follow-up", "warning", "~"),
      entry(0, "Unmet", "danger", "✗")
    ]
  },
  {
    id: "exam",
    label: "4-level exam",
    entries: [
      entry(3, "Distinction", "success", "Dist"),
      entry(2, "Credit", "info", "Cred"),
      entry(1, "Pass", "success", "Pass"),
      entry(0, "Below Pass", "danger", "Below")
    ]
  },
  {
    id: "skills",
    label: "3-level skills",
    entries: [
      entry(2, "Meets Expectations", "success", "Meets"),
      entry(1, "Approaching Expectations", "warning", "Appr"),
      entry(0, "Not Approaching", "danger", "Not yet")
    ]
  }
];

export function scaleToDraft(scale: GradebookColumnScaleV1 | null): ScaleDraftEntry[] {
  return (scale?.entries ?? []).map((e) => ({
    value: String(e.value),
    label: e.label,
    short_label: e.short_label ?? "",
    tone: e.tone
  }));
}

/**
 * The draft as `gradebook_columns.scale`: null for no entries (a numeric column), else the
 * validated scale, or an error to show instead of saving.
 */
export function draftToScale(
  draft: ScaleDraftEntry[]
): { ok: true; value: GradebookColumnScaleV1 | null } | { ok: false; error: string } {
  if (draft.length === 0) return { ok: true, value: null };
  const raw = {
    version: 1,
    entries: draft.map((e) => ({
      value: e.value.trim() === "" ? Number.NaN : Number(e.value),
      label: e.label,
      ...(e.short_label.trim() ? { short_label: e.short_label.trim() } : {}),
      tone: e.tone
    }))
  };
  const parsed = parseColumnScale(raw);
  if (!parsed.ok)
    return { ok: false, error: parsed.error.replace(/entries\.(\d+)/g, (_, i) => `row ${Number(i) + 1}`) };
  return { ok: true, value: parsed.value };
}

/**
 * Editor for a column's categorical scale: what each score means, as a label and a tone. Rows
 * can be added, removed and reordered (order is display only: a score shows the entry with the
 * highest value at or below it), or filled from a preset or the column's render expression.
 */
export function ScaleEditor({
  value,
  onChange,
  renderExpression
}: {
  value: ScaleDraftEntry[];
  onChange: (next: ScaleDraftEntry[]) => void;
  renderExpression?: string | null;
}) {
  const inferred = inferScaleFromRenderExpression(renderExpression);
  const result = draftToScale(value);
  const update = (i: number, patch: Partial<ScaleDraftEntry>) =>
    onChange(value.map((e, j) => (j === i ? { ...e, ...patch } : e)));
  const move = (i: number, d: -1 | 1) => {
    const j = i + d;
    if (j < 0 || j >= value.length) return;
    const next = [...value];
    [next[i], next[j]] = [next[j], next[i]];
    onChange(next);
  };

  return (
    <VStack align="stretch" gap={2} role="group" aria-label="Categorical scale">
      <HStack gap={1.5} flexWrap="wrap">
        <Text fontSize="xs" color="fg.muted">
          Presets:
        </Text>
        {SCALE_PRESETS.map((p) => (
          <Button key={p.id} size="2xs" variant="outline" onClick={() => onChange(p.entries.map((e) => ({ ...e })))}>
            {p.label}
          </Button>
        ))}
        {inferred && (
          <Button size="2xs" variant="outline" colorPalette="blue" onClick={() => onChange(scaleToDraft(inferred))}>
            From render expression
          </Button>
        )}
      </HStack>
      {value.length > 0 && (
        <Grid templateColumns="4.5rem 1fr 4.5rem 6.5rem auto" gap={1.5} alignItems="center">
          <Text fontSize="2xs" color="fg.muted" fontWeight="semibold">
            Score
          </Text>
          <Text fontSize="2xs" color="fg.muted" fontWeight="semibold">
            Label
          </Text>
          <Text fontSize="2xs" color="fg.muted" fontWeight="semibold">
            Short
          </Text>
          <Text fontSize="2xs" color="fg.muted" fontWeight="semibold">
            Tone
          </Text>
          <Box />
          {value.map((e, i) => (
            <Box key={i} display="contents">
              <Input
                size="xs"
                type="number"
                step="any"
                aria-label={`Score for scale row ${i + 1}`}
                value={e.value}
                onChange={(ev) => update(i, { value: ev.target.value })}
              />
              <Input
                size="xs"
                aria-label={`Label for scale row ${i + 1}`}
                value={e.label}
                onChange={(ev) => update(i, { label: ev.target.value })}
              />
              <Input
                size="xs"
                aria-label={`Short label for scale row ${i + 1}`}
                value={e.short_label}
                onChange={(ev) => update(i, { short_label: ev.target.value })}
              />
              <NativeSelect.Root size="xs">
                <NativeSelect.Field
                  aria-label={`Tone for scale row ${i + 1}`}
                  value={e.tone}
                  onChange={(ev) => update(i, { tone: ev.target.value as ScaleTone })}
                >
                  {SCALE_TONES.map((t) => (
                    <option key={t} value={t}>
                      {t}
                    </option>
                  ))}
                </NativeSelect.Field>
                <NativeSelect.Indicator />
              </NativeSelect.Root>
              <HStack gap={0}>
                <IconButton
                  size="2xs"
                  variant="ghost"
                  aria-label={`Move scale row ${i + 1} up`}
                  onClick={() => move(i, -1)}
                  disabled={i === 0}
                >
                  <LuArrowUp />
                </IconButton>
                <IconButton
                  size="2xs"
                  variant="ghost"
                  aria-label={`Move scale row ${i + 1} down`}
                  onClick={() => move(i, 1)}
                  disabled={i === value.length - 1}
                >
                  <LuArrowDown />
                </IconButton>
                <IconButton
                  size="2xs"
                  variant="ghost"
                  colorPalette="red"
                  aria-label={`Remove scale row ${i + 1}`}
                  onClick={() => onChange(value.filter((_, j) => j !== i))}
                >
                  <LuTrash />
                </IconButton>
              </HStack>
            </Box>
          ))}
        </Grid>
      )}
      <HStack justify="space-between" gap={2} flexWrap="wrap">
        <Button
          size="2xs"
          variant="ghost"
          onClick={() => onChange([...value, { value: "", label: "", short_label: "", tone: "neutral" }])}
        >
          <LuPlus /> Add entry
        </Button>
        {value.length > 0 && (
          <Button size="2xs" variant="ghost" colorPalette="red" onClick={() => onChange([])}>
            Remove scale (numeric column)
          </Button>
        )}
      </HStack>
      {result.ok ? (
        result.value && (
          <HStack gap={1} flexWrap="wrap" aria-label="Scale preview">
            <Text fontSize="xs" color="fg.muted">
              Preview:
            </Text>
            {result.value.entries.map((e) => (
              <ScalePill key={e.value} entry={e} />
            ))}
          </HStack>
        )
      ) : (
        <Text fontSize="xs" color="fg.error" role="alert">
          {result.error}
        </Text>
      )}
    </VStack>
  );
}
