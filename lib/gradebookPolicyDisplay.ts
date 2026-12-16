/**
 * Display rules for gradebook scales and ladders, shared by the student What-If page and the
 * instructor gradebook. Pure functions only: the solver is `lib/gradebookGradingPolicy.ts`, and
 * this file decides how its results read (labels, tones, counts, filters).
 */
import {
  columnScaleOrNull,
  expandSlugPatterns,
  inferScaleFromRenderExpression,
  resolveScaleEntry,
  type BuiltinTriageFilterId,
  type GradebookColumnScaleEntry,
  type GradebookColumnScaleV1,
  type GradebookGradingPolicyV1,
  type GradebookModifierV1,
  type GradebookTriageFilterV1,
  type GradingPolicyColumn,
  type GradingPolicyEvaluation,
  type GradingPolicyStudentValue,
  type InstructorPolicyColumnId,
  type ModifierState,
  type PrescriptionTone,
  type ProjectionMode,
  type ResolvedModifier,
  type ScaleTone,
  type TierEvaluation
} from "./gradebookGradingPolicy";
import { compareColumnOrder, type LayoutColumn, type LayoutGroup, type LayoutTopic } from "./gradebookColumnGroups";

// =============================================================================================
// Scales and tones
// =============================================================================================

/** The fields of a gradebook column that say what its scores mean. */
export type ScaledColumnLike = { scale?: unknown; render_expression?: string | null };

/** A column's scale: the stored one, else one read from a `customLabel(...)` render expression. */
export function scaleForColumn(column: ScaledColumnLike): GradebookColumnScaleV1 | null {
  return columnScaleOrNull(column.scale) ?? inferScaleFromRenderExpression(column.render_expression);
}

const BREAKPOINT_EPS = 1e-9;

/**
 * A scale small enough to pick from with buttons (What-If, the topic matrix). Breakpoint-scaled
 * numeric columns — where `max_score` extends above the highest scale entry (e.g. a 100-point exam
 * with labels at 0 and 50) — return `false` so What-If offers a numeric editor across the full range.
 */
export function isDiscreteScale(
  scale: GradebookColumnScaleV1 | null | undefined,
  maxScore?: number | null
): scale is GradebookColumnScaleV1 {
  if (!scale || scale.entries.length < 2 || scale.entries.length > 5) return false;
  if (maxScore != null && Number.isFinite(maxScore)) {
    const maxEntry = Math.max(...scale.entries.map((entry) => entry.value));
    if (maxScore > maxEntry + BREAKPOINT_EPS) return false;
  }
  return true;
}

/** Chakra color palette for each tone. Pair `${palette}.subtle` with `${palette}.fg` for contrast in both modes. */
export const TONE_PALETTE: Record<PrescriptionTone, string> = {
  success: "green",
  warning: "orange",
  danger: "red",
  info: "blue",
  neutral: "gray",
  bonus: "purple"
};

/** Compact glyph for a tone, for matrix cells. No score yet is `·`. */
export const TONE_GLYPH: Record<ScaleTone, string> = {
  success: "✓",
  warning: "~",
  danger: "✗",
  info: "+",
  neutral: "–"
};
export const UPCOMING_GLYPH = "·";

/** A scale entry's short form: its `short_label`, else the tone glyph. */
export function entryGlyph(entry: GradebookColumnScaleEntry | null): string {
  if (!entry) return UPCOMING_GLYPH;
  return entry.short_label ?? TONE_GLYPH[entry.tone];
}

/**
 * The value a click on a scaled cell moves to: the next entry down the scale (highest first),
 * wrapping from the lowest back to the highest, so every entry is reachable from any start. The
 * caller clears the hypothetical value when the cycle lands back on the released one.
 */
export function nextScaleValue(scale: GradebookColumnScaleV1, current: number | null): number {
  const values = [...scale.entries].sort((a, b) => b.value - a.value).map((e) => e.value);
  const entry = current === null ? null : resolveScaleEntry(scale, current);
  const i = entry ? values.indexOf(entry.value) : -1;
  return i === -1 ? values[0] : values[(i + 1) % values.length];
}

/** Removes a trailing "..." or "…" left in stored group and topic names by the old header format. */
export function cleanGroupName(name: string): string {
  return name.replace(/\s*(\.\.\.|…)\s*$/, "");
}

/** "D3: Grounded system" reads as "D3" in a narrow matrix header; other names are kept. */
export function shortGroupLabel(name: string): string {
  const clean = cleanGroupName(name);
  const m = clean.match(/^([^:–—-]{1,8})\s*[:–—-]\s+/);
  return m ? m[1].trim() : clean;
}

// =============================================================================================
// Status counts (collapsed group headers, topic standings, instructor column headers)
// =============================================================================================

export type StatusItem = { scale: GradebookColumnScaleV1 | null; score: number | null | undefined };
export type StatusSummary = { text: string; tone: ScaleTone; graded: number; total: number };

const TONE_ORDER: ScaleTone[] = ["success", "info", "warning", "danger", "neutral"];

function worstTone(tones: ScaleTone[]): ScaleTone | null {
  if (tones.includes("danger")) return "danger";
  if (tones.includes("warning")) return "warning";
  return null;
}

/**
 * Counts of a set of scaled scores, such as "4/5 Met" for a binary scale or
 * "3 Verified · 1 Follow-up · 1 upcoming" for a longer one. Columns without a scale are left out;
 * null when none has one.
 */
export function summarizeStatusCounts(items: StatusItem[]): StatusSummary | null {
  const scaled = items.filter(
    (i): i is { scale: GradebookColumnScaleV1; score: number | null | undefined } => !!i.scale
  );
  if (scaled.length === 0) return null;
  const resolved = scaled.map((i) => ({
    blank: i.score == null,
    score: i.score ?? null,
    entry: resolveScaleEntry(i.scale, i.score ?? null)
  }));
  const gradedEntries = resolved.map((r) => r.entry).filter((e): e is GradebookColumnScaleEntry => e !== null);
  const gradedCount = resolved.filter((r) => !r.blank).length;
  const unmatchedCount = resolved.filter((r) => !r.blank && r.entry === null).length;
  const blankCount = resolved.filter((r) => r.blank).length;
  const tones = gradedEntries.map((e) => e.tone);
  const tone: ScaleTone =
    worstTone(tones) ??
    (gradedEntries.length === scaled.length &&
    gradedEntries.length > 0 &&
    tones.every((t) => t === "success" || t === "info")
      ? "success"
      : "neutral");

  // One scaled item: its label says it all ("Met", "Pass not yet met"), not "1/1 Met" or
  // "1 Pass not yet met".
  if (scaled.length === 1) {
    const firstItem = resolved[0];
    if (firstItem.entry) return { text: firstItem.entry.label, tone, graded: 1, total: 1 };
    if (!firstItem.blank) return { text: String(firstItem.score), tone, graded: 1, total: 1 };
    return { text: "Upcoming", tone, graded: 0, total: 1 };
  }

  const signature = (s: GradebookColumnScaleV1) => JSON.stringify(s.entries.map((e) => [e.value, e.label, e.tone]));
  const first = signature(scaled[0].scale);
  const binary = scaled[0].scale.entries.length === 2 && scaled.every((i) => signature(i.scale) === first);
  if (binary) {
    const good = scaled[0].scale.entries.find((e) => e.tone === "success") ?? scaled[0].scale.entries[0];
    const n = gradedEntries.filter((e) => e.value === good.value).length;
    return {
      text: `${n}/${scaled.length} ${good.short_label ?? good.label}`,
      tone,
      graded: gradedCount,
      total: scaled.length
    };
  }

  const counts = new Map<string, { count: number; tone: ScaleTone }>();
  for (const e of gradedEntries) {
    const label = e.label;
    const c = counts.get(label) ?? { count: 0, tone: e.tone };
    c.count++;
    counts.set(label, c);
  }
  const parts = [...counts.entries()]
    .sort((a, b) => TONE_ORDER.indexOf(a[1].tone) - TONE_ORDER.indexOf(b[1].tone) || a[0].localeCompare(b[0]))
    .map(([label, c]) => `${c.count} ${label}`);
  if (unmatchedCount > 0) parts.push(`${unmatchedCount} other`);
  if (blankCount > 0) parts.push(`${blankCount} upcoming`);
  return { text: parts.join(" · "), tone, graded: gradedCount, total: scaled.length };
}

/**
 * Each entry's mark in a distribution: its glyph while every glyph in the scale is distinct, else
 * a short form of the label, so "Distinction", "Credit" and "Pass" (all success) never read as
 * "1✓ · 2✓ · 9✓".
 */
function distributionMarks(scale: GradebookColumnScaleV1): Map<number, string> {
  const glyphs = scale.entries.map((e) => entryGlyph(e));
  if (new Set(glyphs).size === glyphs.length) return new Map(scale.entries.map((e, i) => [e.value, glyphs[i]]));
  const initials = scale.entries.map(
    (e) =>
      e.short_label ??
      e.label
        .split(/[\s-]+/)
        .filter(Boolean)
        .map((w) => w[0].toUpperCase())
        .join("")
  );
  const marks = new Set(initials).size === initials.length ? initials : scale.entries.map((e) => e.label);
  return new Map(scale.entries.map((e, i) => [e.value, ` ${marks[i]}`]));
}

/** Class-wide distribution for a scaled column header: "13✓ · 2✗", or "1 D · 2 C · 9 P · 2 BP". */
export function distributionText(scale: GradebookColumnScaleV1, scores: (number | null | undefined)[]): string {
  const counts = new Map<number, number>();
  for (const s of scores) {
    const e = resolveScaleEntry(scale, s ?? null);
    if (e) counts.set(e.value, (counts.get(e.value) ?? 0) + 1);
  }
  const marks = distributionMarks(scale);
  return [...scale.entries]
    .sort((a, b) => b.value - a.value)
    .filter((e) => counts.get(e.value))
    .map((e) => `${counts.get(e.value)}${marks.get(e.value)}`)
    .join(" · ");
}

// =============================================================================================
// Ladder display
// =============================================================================================

export type Badge = { label: string; tone: PrescriptionTone };

/** The status a ladder row shows. */
export function tierBadge(tier: TierEvaluation, evaluation: GradingPolicyEvaluation): Badge {
  if (tier.status === "locked_in") return { label: "✓ Criteria met", tone: "success" };
  if (tier.status === "indeterminate") {
    const hasUnknown = tier.requirements.some((r) => r.unknownSlugs?.length);
    return { label: hasUnknown ? "Evidence unavailable" : "Indeterminate", tone: "neutral" };
  }
  if (tier.status === "unreachable") {
    return tier.blockedBy === "cap" ? { label: "Capped", tone: "warning" } : { label: "Unreachable", tone: "danger" };
  }
  if (tier.status === "reachable_via_modifier") {
    const kinds = tier.via.map((id) => evaluation.modifiers.find((m) => m.id === id)?.kind);
    const allRescues = kinds.length > 0 && kinds.every((k) => k === "rescue");
    return { label: allRescues ? "✦ Via rescue" : "✦ Via bonus", tone: "bonus" };
  }
  if (tier.isHeadline) {
    return {
      label: evaluation.headlineIndeterminate ? "Confirmed reachable" : "Highest reachable",
      tone: "info"
    };
  }
  return { label: "Achievable", tone: "neutral" };
}

/** Prescription tones as the ladder's chip kinds. */
export type PrescriptionKind = "met" | "need" | "warn" | "danger" | "bonus";
export function prescriptionKind(tone: PrescriptionTone): PrescriptionKind {
  switch (tone) {
    case "success":
      return "met";
    case "warning":
      return "warn";
    case "danger":
      return "danger";
    case "bonus":
      return "bonus";
    default:
      return "need";
  }
}

/** Tone of a letter grade by where it sits in the ladder (top third success, bottom danger). */
export function gradeTone(policy: GradebookGradingPolicyV1, grade: string): ScaleTone {
  const i = policy.tiers.findIndex((t) => t.grade === grade);
  if (i === -1) return "danger";
  const n = policy.tiers.length;
  if (i < Math.ceil(n / 2)) return "success";
  if (i < n - 1) return "warning";
  return "danger";
}

export const INSTRUCTOR_POLICY_COLUMN_LABELS: Record<InstructorPolicyColumnId, string> = {
  headline: "Headline",
  base: "Base",
  earned: "Earned so far",
  target: "Target"
};

/**
 * Numeric rank for sorting policy letter grades in ladder order (best tier highest, fallback 0,
 * null/missing last).
 */
export function policyGradeSortRank(
  policy: GradebookGradingPolicyV1 | null | undefined,
  grade: string | null | undefined
): number | null {
  if (!policy || !grade) return null;
  const idx = policy.tiers.findIndex((t) => t.grade === grade);
  if (idx >= 0) return policy.tiers.length - idx;
  return 0;
}

export type PolicyTargetSummary = {
  grade: string | null;
  badge: Badge;
  /** Compact one-line summary for the instructor table cell & filter value. */
  shortReason: string;
  filterText: string;
  /** Multi-line tooltip detail showing every prescription on the target tier. */
  detail: string;
  /** Numeric sort key placing higher reachable tiers first, then stronger status. */
  sortKey: number;
};

const TARGET_STATUS_RANK: Record<TierEvaluation["status"], number> = {
  locked_in: 4,
  reachable: 3,
  reachable_via_modifier: 2,
  indeterminate: 1,
  unreachable: 0
};

/** Concise target-tier summary for the instructor table's configurable "Target" column. */
export function policyTargetSummary(
  policy: GradebookGradingPolicyV1,
  evaluation: GradingPolicyEvaluation
): PolicyTargetSummary {
  const target = evaluation.tiers.find((t) => t.isHeadline);
  if (!target) {
    const lowest = evaluation.tiers[evaluation.tiers.length - 1];
    const firstLine = lowest?.prescriptions.find((p) => p.tone !== "success")?.text ?? lowest?.prescriptions[0]?.text;
    const badge: Badge = evaluation.headlineIndeterminate
      ? { label: "Indeterminate", tone: "neutral" }
      : { label: "Below ladder", tone: "danger" };
    const shortReason = firstLine ?? badge.label;
    return {
      grade: null,
      badge,
      shortReason,
      filterText: `${evaluation.headlineGrade} · ${badge.label}`,
      detail: lowest?.prescriptions.map((p) => p.text).join("\n") || badge.label,
      sortKey: evaluation.headlineIndeterminate ? -1 : -2
    };
  }
  const badge = tierBadge(target, evaluation);
  const firstActionable = target.prescriptions.find((p) => p.tone !== "success");
  const shortReason =
    target.status === "locked_in"
      ? badge.label
      : target.status === "reachable_via_modifier"
        ? firstActionable
          ? `${badge.label} · ${firstActionable.text}`
          : badge.label
        : (firstActionable?.text ?? badge.label);
  const detailLines = target.prescriptions.map((p) => p.text);
  if (evaluation.projectedPreCapGrade && evaluation.projectedPreCapGrade !== evaluation.headlineGrade) {
    detailLines.unshift(`Capped at ${evaluation.headlineGrade} (from ${evaluation.projectedPreCapGrade})`);
  }
  if (evaluation.headlineIndeterminate && evaluation.indeterminateAboveHeadline.length > 0) {
    detailLines.unshift(`Higher tier indeterminate: ${evaluation.indeterminateAboveHeadline.join(", ")}`);
  }
  return {
    grade: target.grade,
    badge,
    shortReason,
    filterText: `${target.grade} · ${badge.label}`,
    detail: detailLines.join("\n") || badge.label,
    sortKey: (policy.tiers.length - target.index) * 10 + TARGET_STATUS_RANK[target.status]
  };
}

/** What a modifier chip says, given the projection the student chose. */
export function modifierBadge(
  modifier: ResolvedModifier,
  projectionMode: ProjectionMode,
  definition?: GradebookModifierV1
): Badge {
  if (modifier.kind === "cap") {
    if (modifier.triggered) return { label: "Active cap", tone: "warning" };
    const left = modifier.stepsUntilTriggered;
    const warnWithin = definition?.kind === "cap" ? (definition.warn_within ?? 1) : 1;
    if (modifier.state === "available" && left !== undefined && left <= warnWithin) {
      return { label: left === 0 ? "At the limit" : `${left} left before cap`, tone: "warning" };
    }
    return { label: "Clear", tone: "success" };
  }
  if (modifier.kind === "rescue") {
    if (!modifier.applicable) return { label: "Not needed", tone: "neutral" };
    if (!modifier.eligible) return { label: "Not eligible", tone: "neutral" };
  }
  if (modifier.state === "earned") return { label: "✓ Earned", tone: "success" };
  if (modifier.state === "forfeited") return { label: "✗ Forfeited", tone: "danger" };
  return projectionMode === "assume_available"
    ? { label: "✦ Assumed if done", tone: "bonus" }
    : { label: "Available", tone: "bonus" };
}

/** A modifier's simulated state after one click: available, then earned, then forfeited. */
export function nextModifierState(state: ModifierState): ModifierState {
  return state === "available" ? "earned" : state === "earned" ? "forfeited" : "available";
}

// =============================================================================================
// Solver inputs from gradebook rows
// =============================================================================================

export type PolicyColumnLike = ScaledColumnLike & {
  id: number;
  slug: string | null;
  name: string;
  max_score: number | null;
  is_locked?: boolean | null;
};

/** The solver's view of the gradebook's columns, with inferred scales filled in. */
export function policyColumnsFrom(columns: readonly PolicyColumnLike[]): GradingPolicyColumn[] {
  return columns
    .filter((c): c is PolicyColumnLike & { slug: string } => !!c.slug)
    .map((c) => ({
      slug: c.slug,
      name: c.name,
      max_score: c.max_score,
      is_locked: c.is_locked ?? false,
      scale: scaleForColumn(c)
    }));
}

export type StudentCellValue = { score: number | null; is_missing?: boolean | null; is_excused?: boolean | null };

/** The solver's per-slug values from a column-id keyed lookup. */
export function policyValuesFrom(
  columns: readonly PolicyColumnLike[],
  valueOf: (columnId: number) => StudentCellValue | undefined
): Record<string, GradingPolicyStudentValue> {
  const values: Record<string, GradingPolicyStudentValue> = {};
  for (const c of columns) {
    if (!c.slug) continue;
    const v = valueOf(c.id);
    if (v) values[c.slug] = { score: v.score, is_missing: v.is_missing, is_excused: v.is_excused };
  }
  return values;
}

// =============================================================================================
// Topic × milestone matrix
// =============================================================================================

export type TopicMatrixRow<C> = {
  topicId: number;
  name: string;
  standing: C | null;
  /** Attempts by matrix column (group id); a group the topic has no attempt in is missing. */
  cells: Map<number, C[]>;
  attempts: C[];
};
export type TopicMatrix<C> = { groups: { id: number; name: string }[]; rows: TopicMatrixRow<C>[] };

/**
 * Topics whose attempts sit in two or more stored groups (a code walk per milestone), as a
 * matrix: one row per topic, one column per group that holds any such attempt, in display
 * order. Null when no topic recurs across groups.
 */
export function buildTopicMatrix<C extends LayoutColumn>(
  columns: readonly C[],
  groups: readonly LayoutGroup[],
  topics: readonly LayoutTopic[]
): TopicMatrix<C> | null {
  const ordered = [...columns].sort(compareColumnOrder);
  const groupById = new Map(groups.map((g) => [g.id, g]));
  const groupOrder: number[] = [];
  for (const c of ordered) {
    if (c.group_id != null && groupById.has(c.group_id) && !groupOrder.includes(c.group_id))
      groupOrder.push(c.group_id);
  }
  const byId = new Map(columns.map((c) => [c.id, c]));
  const rows: TopicMatrixRow<C>[] = [];
  for (const topic of topics) {
    const attempts = ordered
      .filter((c) => c.topic_id === topic.id && c.id !== topic.standing_column_id)
      .sort((a, b) => (a.attempt_number ?? 0) - (b.attempt_number ?? 0) || a.id - b.id);
    const cells = new Map<number, C[]>();
    let ungrouped = 0;
    for (const a of attempts) {
      if (a.group_id == null || !groupById.has(a.group_id)) {
        ungrouped++;
        continue;
      }
      cells.set(a.group_id, [...(cells.get(a.group_id) ?? []), a]);
    }
    if (cells.size < 2 || ungrouped > 0) continue;
    const standing = topic.standing_column_id != null ? (byId.get(topic.standing_column_id) ?? null) : null;
    rows.push({ topicId: topic.id, name: cleanGroupName(topic.name), standing, cells, attempts });
  }
  if (rows.length === 0) return null;
  const used = new Set(rows.flatMap((r) => [...r.cells.keys()]));
  return {
    groups: groupOrder.filter((id) => used.has(id)).map((id) => ({ id, name: groupById.get(id)!.name })),
    rows
  };
}

// =============================================================================================
// Instructor triage
// =============================================================================================

export type StudentTriage = {
  evaluation: GradingPolicyEvaluation | null;
  /** Some scaled column shows a danger entry (Unmet, Not yet). */
  scaledDanger: boolean;
  /** Some scaled column shows a warning entry (Needs follow-up, Approaching). */
  scaledWarning: boolean;
  /** Some column is marked missing. */
  missing: boolean;
  /** Per-slug cell values, used by custom `column_count` triage filters. */
  valuesBySlug?: ReadonlyMap<string, StudentCellValue>;
};

export type TriageFilterId = "all" | BuiltinTriageFilterId | (string & {});

export type TriageFilter = {
  id: TriageFilterId;
  label: string;
  /** Only meaningful with a ladder. */
  needsPolicy: boolean;
  test: (t: StudentTriage) => boolean;
};

export const TRIAGE_FILTERS: TriageFilter[] = [
  { id: "all", label: "All", needsPolicy: false, test: () => true },
  {
    id: "base_top_unreachable",
    label: "Base top unreachable",
    needsPolicy: true,
    test: (t) => !!t.evaluation?.triageFlags.baseTopUnreachable
  },
  {
    id: "modifier_dependent",
    label: "Modifier-dependent",
    needsPolicy: true,
    test: (t) => !!t.evaluation?.triageFlags.modifierDependent
  },
  { id: "capped", label: "Capped", needsPolicy: true, test: (t) => !!t.evaluation?.triageFlags.capped },
  {
    id: "bonus_forfeited",
    label: "Bonus forfeited",
    needsPolicy: true,
    test: (t) => !!t.evaluation?.triageFlags.modifierForfeited
  },
  {
    id: "rescue_eligible",
    label: "Rescue eligible",
    needsPolicy: true,
    test: (t) => !!t.evaluation?.triageFlags.rescueAvailable
  },
  {
    id: "danger",
    label: "Has unmet / danger",
    needsPolicy: false,
    test: (t) => t.scaledDanger || !!t.evaluation?.triageFlags.hasDanger
  },
  {
    id: "warning",
    label: "Needs follow-up / warning",
    needsPolicy: false,
    test: (t) => t.scaledWarning || !!t.evaluation?.triageFlags.hasWarning
  },
  {
    id: "missing_closed",
    label: "Missing / closed blank",
    needsPolicy: false,
    test: (t) => t.missing || !!t.evaluation?.triageFlags.hasMissingClosed
  }
];

const BUILTIN_FILTER_BY_ID = new Map<string, TriageFilter>(TRIAGE_FILTERS.map((f) => [f.id, f]));

/** The built-in triage filter specs that apply automatically to a policy (excluding `"all"`). */
export function defaultTriageFilterSpecs(policy: GradebookGradingPolicyV1): GradebookTriageFilterV1[] {
  const mods = policy.modifiers;
  const hasCap = mods.some((m) => m.kind === "cap");
  const hasRescue = mods.some((m) => m.kind === "rescue");
  const hasBonus = mods.some((m) => m.kind === "bonus_step" || m.kind === "bonus_dimension");
  const hasLifting = hasBonus || hasRescue;
  return TRIAGE_FILTERS.filter((f) => {
    if (f.id === "all") return false;
    if (!f.needsPolicy) return true;
    if (f.id === "capped") return hasCap;
    if (f.id === "rescue_eligible") return hasRescue;
    if (f.id === "bonus_forfeited") return hasBonus;
    if (f.id === "modifier_dependent") return hasLifting;
    return true;
  }).map((f) => ({ kind: "builtin" as const, id: f.id as BuiltinTriageFilterId }));
}

function compareScore(score: number, op: ">=" | "<=" | "==" | ">" | "<", value: number): boolean {
  switch (op) {
    case ">=":
      return score >= value;
    case "<=":
      return score <= value;
    case "==":
      return score === value;
    case ">":
      return score > value;
    case "<":
      return score < value;
  }
}

function compileConfiguredTriageFilter(
  spec: GradebookTriageFilterV1,
  policy: GradebookGradingPolicyV1,
  columns: readonly PolicyColumnLike[] | undefined
): TriageFilter | null {
  if (spec.enabled === false) return null;
  if (spec.kind === "builtin") {
    const base = BUILTIN_FILTER_BY_ID.get(spec.id);
    if (!base) return null;
    return spec.label ? { ...base, label: spec.label } : base;
  }
  if (spec.kind === "modifier_state") {
    return {
      id: spec.id,
      label: spec.label,
      needsPolicy: true,
      test: (t) => !!t.evaluation?.modifiers.some((m) => m.id === spec.modifier_id && m.state === spec.state)
    };
  }
  if (spec.kind === "grade_at_most" || spec.kind === "grade_at_least") {
    const ladder = [...policy.tiers.map((tier) => tier.grade), policy.fallback_grade ?? "F"];
    const targetRank = ladder.indexOf(spec.grade);
    const metric = spec.metric ?? "headline";
    return {
      id: spec.id,
      label: spec.label,
      needsPolicy: true,
      test: (t) => {
        if (!t.evaluation || targetRank === -1) return false;
        const actual =
          metric === "base"
            ? t.evaluation.baseHeadlineGrade
            : metric === "earned"
              ? t.evaluation.earnedGrade
              : t.evaluation.headlineGrade;
        const actualRank = ladder.indexOf(actual);
        if (actualRank === -1) return false;
        // Lower rank index = better grade (0 is top tier).
        return spec.kind === "grade_at_most" ? actualRank >= targetRank : actualRank <= targetRank;
      }
    };
  }
  if (spec.kind !== "column_count") return null;
  const slugList = (columns ?? []).map((c) => c.slug).filter((s): s is string => !!s);
  const colBySlug = new Map(
    (columns ?? [])
      .filter((c): c is PolicyColumnLike & { slug: string } => !!c.slug)
      .map((c) => [c.slug, { col: c, scale: scaleForColumn(c) }])
  );
  const matchedSlugs = expandSlugPatterns(spec.targets, slugList).slugs;
  return {
    id: spec.id,
    label: spec.label,
    needsPolicy: false,
    test: (t) => {
      if (!t.valuesBySlug) return false;
      let count = 0;
      for (const slug of matchedSlugs) {
        const entry = colBySlug.get(slug);
        if (!entry) continue;
        const v = t.valuesBySlug.get(slug);
        const isExcused = !!v?.is_excused;
        const score = v?.score ?? null;
        if ("status" in spec.when) {
          switch (spec.when.status) {
            case "excused":
              if (isExcused) count++;
              break;
            case "missing":
              if (!isExcused && (v?.is_missing || (entry.col.is_locked && score == null))) count++;
              break;
            case "closed_blank":
              if (!isExcused && entry.col.is_locked && score == null) count++;
              break;
            case "blank":
              if (!isExcused && score == null) count++;
              break;
            case "scored":
              if (!isExcused && score != null) count++;
              break;
          }
        } else if ("tone" in spec.when) {
          if (!isExcused && score != null && resolveScaleEntry(entry.scale, score)?.tone === spec.when.tone) {
            count++;
          }
        } else {
          if (!isExcused && !v?.is_missing && score != null && compareScore(score, spec.when.op, spec.when.value)) {
            count++;
          }
        }
      }
      if (spec.min_count !== undefined && count < spec.min_count) return false;
      if (spec.max_count !== undefined && count > spec.max_count) return false;
      return true;
    }
  };
}

export type CollapsedRollup<C> = { kind: "column"; column: C } | { kind: "counts" } | { kind: "graded" } | null;

/**
 * What a collapsed group or topic shows in both the student gradebook and the instructor table:
 * a topic's standing column, a group's configured summary column (resolved across the entire
 * gradebook so external or pinned summaries still work), status counts / graded progress, or
 * null (meaning fall back to the latest graded column).
 */
export function collapsedRollupFor<C extends ScaledColumnLike & { id: number }>(
  group: {
    standingColumnId?: number | null;
    summaryColumnId?: number | null;
    collapsedMode?: string | null;
    topicId?: number | null;
    columns: readonly C[];
  },
  columnsById: ReadonlyMap<number, C>,
  enhanced: boolean
): CollapsedRollup<C> {
  if (enhanced && group.standingColumnId != null) {
    const standing = columnsById.get(group.standingColumnId);
    if (standing) return { kind: "column", column: standing };
  }
  const mode = group.collapsedMode ?? "auto";
  if (group.summaryColumnId != null && (mode === "auto" || mode === "summary_column")) {
    const summary = columnsById.get(group.summaryColumnId);
    if (summary) return { kind: "column", column: summary };
  }
  if (mode === "latest") return null;
  if (group.columns.some((c) => scaleForColumn(c) !== null) && (enhanced || mode === "counts")) {
    return { kind: "counts" };
  }
  return group.topicId == null && (enhanced || mode === "counts") ? { kind: "graded" } : null;
}

/**
 * The filters to offer. When `policy.triage_filters` is configured, renders `"all"` plus those
 * filters (supporting built-in overrides and custom `column_count`, `grade_at_most`,
 * `grade_at_least`, and `modifier_state` chips). Otherwise hides modifier-specific built-in chips
 * absent from the active policy; passing a boolean preserves the legacy all-or-scale-only list.
 */
export function triageFiltersFor(
  policyOrHasPolicy: boolean | GradebookGradingPolicyV1 | null,
  columns?: readonly PolicyColumnLike[]
): TriageFilter[] {
  if (typeof policyOrHasPolicy === "boolean") {
    return TRIAGE_FILTERS.filter((f) => policyOrHasPolicy || !f.needsPolicy);
  }
  if (!policyOrHasPolicy) {
    return TRIAGE_FILTERS.filter((f) => !f.needsPolicy);
  }
  if (policyOrHasPolicy.triage_filters !== undefined) {
    const all = TRIAGE_FILTERS[0];
    const configured = policyOrHasPolicy.triage_filters
      .map((spec) => compileConfiguredTriageFilter(spec, policyOrHasPolicy, columns))
      .filter((f): f is TriageFilter => f !== null);
    return [all, ...configured];
  }
  const mods = policyOrHasPolicy.modifiers;
  const hasCap = mods.some((m) => m.kind === "cap");
  const hasRescue = mods.some((m) => m.kind === "rescue");
  const hasBonus = mods.some((m) => m.kind === "bonus_step" || m.kind === "bonus_dimension");
  const hasLifting = hasBonus || hasRescue;
  return TRIAGE_FILTERS.filter((f) => {
    if (!f.needsPolicy) return true;
    if (f.id === "capped") return hasCap;
    if (f.id === "rescue_eligible") return hasRescue;
    if (f.id === "bonus_forfeited") return hasBonus;
    if (f.id === "modifier_dependent") return hasLifting;
    return true;
  });
}
