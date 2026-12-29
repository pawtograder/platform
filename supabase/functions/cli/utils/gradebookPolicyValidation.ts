/**
 * Pure, zero-dependency validators and helpers for `gradebook_columns.scale`
 * (`GradebookColumnScaleV1`) and `gradebooks.grading_policy` (`GradebookGradingPolicyV1`).
 *
 * Mirrors the Zod schemas in `lib/gradebookGradingPolicy.ts` so both Supabase Edge Functions
 * (Deno, no zod dependency) and Jest unit tests share identical validation without pulling
 * frontend code into Edge Function bundles. Cross-checked for parity in
 * `tests/unit/cli-gradebook-policy.test.ts`.
 */

export const SCALE_TONES = ["success", "warning", "danger", "info", "neutral"] as const;
export type ScaleTone = (typeof SCALE_TONES)[number];

export const COLLAPSED_MODES = ["auto", "summary_column", "counts", "latest"] as const;
export type GroupCollapsedMode = (typeof COLLAPSED_MODES)[number];

export const INSTRUCTOR_POLICY_COLUMN_IDS = [
  "highest_reachable",
  "without_bonuses",
  "earned_so_far",
  "next_step"
] as const;

export const BUILTIN_TRIAGE_FILTER_IDS = [
  "cannot_reach_top",
  "relies_on_bonus",
  "capped",
  "bonus_missed",
  "rescue_eligible",
  "has_unmet",
  "needs_followup",
  "missing_work"
] as const;

export interface ColumnScaleEntry {
  value: number;
  label: string;
  short_label?: string;
  tone: ScaleTone;
}

export interface ColumnScaleV1 {
  version: 1;
  entries: ColumnScaleEntry[];
}

export interface ValidationResult<T> {
  valid: boolean;
  value: T | null;
  errors: string[];
}

const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const ISO_DATETIME_OFFSET_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/;

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return !!v && typeof v === "object" && !Array.isArray(v);
}

function isFiniteNumber(v: unknown): v is number {
  return typeof v === "number" && Number.isFinite(v);
}

function isNonNegativeInt(v: unknown): v is number {
  return typeof v === "number" && Number.isInteger(v) && v >= 0;
}

function isPositiveInt(v: unknown): v is number {
  return typeof v === "number" && Number.isInteger(v) && v > 0;
}

function isNonBlankString(v: unknown): v is string {
  return typeof v === "string" && v.trim().length > 0;
}

function isValidCalendarDate(dateStr: string): boolean {
  const [y, m, d] = dateStr.split("-").map(Number);
  if (!Number.isInteger(y) || !Number.isInteger(m) || !Number.isInteger(d)) return false;
  if (m < 1 || m > 12 || d < 1 || d > 31) return false;
  const dt = new Date(Date.UTC(y, m - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d;
}

function isValidIsoDateOrDateTime(v: unknown): v is string {
  if (typeof v !== "string") return false;
  if (ISO_DATE_RE.test(v)) return isValidCalendarDate(v);
  if (ISO_DATETIME_OFFSET_RE.test(v)) {
    const datePart = v.slice(0, 10);
    return isValidCalendarDate(datePart) && !Number.isNaN(Date.parse(v));
  }
  return false;
}

function checkEnum<T extends string>(v: unknown, allowed: readonly T[], path: string, errors: string[]): v is T {
  if (typeof v !== "string" || !(allowed as readonly string[]).includes(v)) {
    errors.push(`${path}: must be one of ${allowed.join(", ")}`);
    return false;
  }
  return true;
}

/**
 * Validate `gradebook_columns.scale` against `GradebookColumnScaleV1Schema`.
 * Returns entries sorted highest value first on success.
 */
export function validateColumnScale(raw: unknown): ValidationResult<ColumnScaleV1> {
  const errors: string[] = [];
  if (!isPlainObject(raw)) {
    return { valid: false, value: null, errors: ["(root): scale must be an object"] };
  }
  if (raw.version !== 1) {
    errors.push("version: must be 1");
  }
  if (!Array.isArray(raw.entries) || raw.entries.length === 0) {
    errors.push("entries: must be a non-empty array");
    return { valid: false, value: null, errors };
  }

  const seenValues = new Set<number>();
  const entries: ColumnScaleEntry[] = [];
  for (let i = 0; i < raw.entries.length; i++) {
    const item: unknown = raw.entries[i];
    const p = `entries.${i}`;
    if (!isPlainObject(item)) {
      errors.push(`${p}: must be an object`);
      continue;
    }
    if (!isFiniteNumber(item.value)) {
      errors.push(`${p}.value: must be a finite number`);
    } else if (seenValues.has(item.value)) {
      errors.push(`${p}.value: duplicate value`);
    } else {
      seenValues.add(item.value);
    }
    if (!isNonBlankString(item.label)) {
      errors.push(`${p}.label: must be a non-empty string`);
    }
    if (item.short_label !== undefined && !isNonBlankString(item.short_label)) {
      errors.push(`${p}.short_label: must be a non-empty string`);
    }
    checkEnum(item.tone, SCALE_TONES, `${p}.tone`, errors);

    if (
      isFiniteNumber(item.value) &&
      isNonBlankString(item.label) &&
      typeof item.tone === "string" &&
      (SCALE_TONES as readonly string[]).includes(item.tone)
    ) {
      entries.push({
        value: item.value,
        label: item.label.trim(),
        ...(isNonBlankString(item.short_label) ? { short_label: item.short_label.trim() } : {}),
        tone: item.tone as ScaleTone
      });
    }
  }

  if (errors.length > 0) {
    return { valid: false, value: null, errors };
  }
  entries.sort((a, b) => b.value - a.value);
  return { valid: true, value: { version: 1, entries }, errors: [] };
}

/**
 * Resolve a score against a categorical scale, matching `resolveScaleEntry` in
 * `lib/gradebookGradingPolicy.ts`: exact match wins, otherwise highest entry <= score.
 */
export function lookupScaleLabel(scaleRaw: unknown, score: number | null | undefined): string | null {
  if (score === null || score === undefined || !Number.isFinite(score)) return null;
  const parsed = validateColumnScale(scaleRaw);
  if (!parsed.valid || !parsed.value) return null;
  const entries = parsed.value.entries;
  const exact = entries.find((e) => e.value === score);
  if (exact) return exact.label;
  let best: ColumnScaleEntry | null = null;
  for (const entry of entries) {
    if (entry.value <= score && (best === null || entry.value > best.value)) best = entry;
  }
  return best?.label ?? null;
}

function validateStringArray(v: unknown, path: string, errors: string[], options: { minLen?: number } = {}): string[] {
  if (!Array.isArray(v)) {
    errors.push(`${path}: must be an array`);
    return [];
  }
  if (options.minLen && v.length < options.minLen) {
    errors.push(`${path}: must contain at least ${options.minLen} item(s)`);
  }
  const out: string[] = [];
  for (let i = 0; i < v.length; i++) {
    if (!isNonBlankString(v[i])) {
      errors.push(`${path}.${i}: must be a non-empty string`);
    } else {
      out.push((v[i] as string).trim());
    }
  }
  return out;
}

function validateThreshold(v: unknown, path: string, errors: string[]): void {
  if (!isPlainObject(v)) {
    errors.push(`${path}: must be an object`);
    return;
  }
  checkEnum(v.op, [">=", "==", "<="] as const, `${path}.op`, errors);
  if (!isFiniteNumber(v.value)) {
    errors.push(`${path}.value: must be a finite number`);
  }
}

/**
 * Validate `gradebooks.grading_policy` against `GradebookGradingPolicyV1Schema`.
 */
export function validateGradingPolicy(raw: unknown): ValidationResult<Record<string, unknown>> {
  const errors: string[] = [];
  if (!isPlainObject(raw)) {
    return { valid: false, value: null, errors: ["(root): grading_policy must be an object"] };
  }

  if (raw.version !== 1) {
    errors.push("version: must be 1");
  }
  checkEnum(raw.bonus_projection_mode, ["assume_available", "base_only"] as const, "bonus_projection_mode", errors);

  let fallbackGrade = "F";
  if (raw.fallback_grade !== undefined) {
    if (!isNonBlankString(raw.fallback_grade)) {
      errors.push("fallback_grade: must be a non-empty string");
    } else {
      fallbackGrade = raw.fallback_grade.trim();
    }
  }

  if (raw.instructor_display !== undefined) {
    if (!isPlainObject(raw.instructor_display)) {
      errors.push("instructor_display: must be an object");
    } else {
      const idisp = raw.instructor_display;
      if (idisp.cell_style !== undefined) {
        checkEnum(idisp.cell_style, ["pill", "tint", "text"] as const, "instructor_display.cell_style", errors);
      }
      if (idisp.label_style !== undefined) {
        checkEnum(idisp.label_style, ["short", "full"] as const, "instructor_display.label_style", errors);
      }
      if (idisp.row_style !== undefined) {
        checkEnum(idisp.row_style, ["borders", "clean", "zebra"] as const, "instructor_display.row_style", errors);
      }
      if (idisp.show_header_distributions !== undefined && typeof idisp.show_header_distributions !== "boolean") {
        errors.push("instructor_display.show_header_distributions: must be a boolean");
      }
      if (idisp.summary_columns !== undefined) {
        if (!Array.isArray(idisp.summary_columns)) {
          errors.push("instructor_display.summary_columns: must be an array");
        } else {
          for (let i = 0; i < idisp.summary_columns.length; i++) {
            checkEnum(
              idisp.summary_columns[i],
              INSTRUCTOR_POLICY_COLUMN_IDS,
              `instructor_display.summary_columns.${i}`,
              errors
            );
          }
        }
      }
    }
  }

  if (raw.student_display !== undefined) {
    if (!isPlainObject(raw.student_display)) {
      errors.push("student_display: must be an object");
    } else {
      const sdisp = raw.student_display;
      for (const key of ["show_highest_reachable", "show_completed_standing", "show_earned_so_far"] as const) {
        if (sdisp[key] !== undefined && typeof sdisp[key] !== "boolean") {
          errors.push(`student_display.${key}: must be a boolean`);
        }
      }
    }
  }

  // shared_retake_budgets
  const budgetIds = new Set<string>();
  if (raw.shared_retake_budgets !== undefined) {
    if (!Array.isArray(raw.shared_retake_budgets)) {
      errors.push("shared_retake_budgets: must be an array");
    } else {
      for (let i = 0; i < raw.shared_retake_budgets.length; i++) {
        const b = raw.shared_retake_budgets[i];
        const p = `shared_retake_budgets.${i}`;
        if (!isPlainObject(b)) {
          errors.push(`${p}: must be an object`);
          continue;
        }
        if (!isNonBlankString(b.id)) {
          errors.push(`${p}.id: must be a non-empty string`);
        } else {
          const id = b.id.trim();
          if (budgetIds.has(id)) errors.push(`${p}.id: duplicate id`);
          budgetIds.add(id);
        }
        if (!isNonBlankString(b.label)) errors.push(`${p}.label: must be a non-empty string`);
        validateStringArray(b.target_slugs, `${p}.target_slugs`, errors, { minLen: 1 });
        if (!isNonNegativeInt(b.max_upgrades)) errors.push(`${p}.max_upgrades: must be a non-negative integer`);
        if (b.binding_from !== undefined && !isValidIsoDateOrDateTime(b.binding_from)) {
          errors.push(`${p}.binding_from: must be an ISO date (YYYY-MM-DD) or ISO datetime with offset`);
        }
      }
    }
  }

  // tiers
  const grades = new Set<string>();
  const dimensions = new Set<string>();
  if (!Array.isArray(raw.tiers) || raw.tiers.length === 0) {
    errors.push("tiers: must be a non-empty array");
  } else {
    for (let ti = 0; ti < raw.tiers.length; ti++) {
      const tier: unknown = raw.tiers[ti];
      const tp = `tiers.${ti}`;
      if (!isPlainObject(tier)) {
        errors.push(`${tp}: must be an object`);
        continue;
      }
      if (!isNonBlankString(tier.grade)) {
        errors.push(`${tp}.grade: must be a non-empty string`);
      } else {
        const g = tier.grade.trim();
        if (grades.has(g)) errors.push(`${tp}.grade: duplicate grade`);
        grades.add(g);
      }
      if (tier.band !== undefined && !isNonBlankString(tier.band)) {
        errors.push(`${tp}.band: must be a non-empty string`);
      }
      if (tier.description !== undefined && typeof tier.description !== "string") {
        errors.push(`${tp}.description: must be a string`);
      }
      if (!Array.isArray(tier.requirements)) {
        errors.push(`${tp}.requirements: must be an array`);
        continue;
      }
      for (let ri = 0; ri < tier.requirements.length; ri++) {
        const req: unknown = tier.requirements[ri];
        const rp = `${tp}.requirements.${ri}`;
        if (!isPlainObject(req)) {
          errors.push(`${rp}: must be an object`);
          continue;
        }
        if (req.label !== undefined && !isNonBlankString(req.label)) {
          errors.push(`${rp}.label: must be a non-empty string`);
        }
        if (req.kind === "count_at_least") {
          validateStringArray(req.targets, `${rp}.targets`, errors, { minLen: 1 });
          validateThreshold(req.threshold, `${rp}.threshold`, errors);
          if (!isNonNegativeInt(req.min_count)) errors.push(`${rp}.min_count: must be a non-negative integer`);
          if (req.retake_budget_id !== undefined) {
            if (!isNonBlankString(req.retake_budget_id)) {
              errors.push(`${rp}.retake_budget_id: must be a non-empty string`);
            } else if (!budgetIds.has(req.retake_budget_id.trim())) {
              errors.push(`${rp}.retake_budget_id: unknown retake budget "${req.retake_budget_id.trim()}"`);
            }
          }
        } else if (req.kind === "count_at_most") {
          validateStringArray(req.targets, `${rp}.targets`, errors);
          validateThreshold(req.threshold, `${rp}.threshold`, errors);
          if (!isNonNegativeInt(req.max_count)) errors.push(`${rp}.max_count: must be a non-negative integer`);
          if (req.shared_groups !== undefined) {
            if (!Array.isArray(req.shared_groups)) {
              errors.push(`${rp}.shared_groups: must be an array`);
            } else {
              for (let gi = 0; gi < req.shared_groups.length; gi++) {
                const sg: unknown = req.shared_groups[gi];
                const sgp = `${rp}.shared_groups.${gi}`;
                if (!isPlainObject(sg)) {
                  errors.push(`${sgp}: must be an object`);
                  continue;
                }
                if (!isNonBlankString(sg.label)) errors.push(`${sgp}.label: must be a non-empty string`);
                validateStringArray(sg.slugs, `${sgp}.slugs`, errors, { minLen: 1 });
                checkEnum(sg.fail_op, ["==", "<="] as const, `${sgp}.fail_op`, errors);
                if (!isFiniteNumber(sg.fail_value)) errors.push(`${sgp}.fail_value: must be a finite number`);
              }
            }
          }
          if (req.retake_budget_id !== undefined) {
            if (!isNonBlankString(req.retake_budget_id)) {
              errors.push(`${rp}.retake_budget_id: must be a non-empty string`);
            } else if (!budgetIds.has(req.retake_budget_id.trim())) {
              errors.push(`${rp}.retake_budget_id: unknown retake budget "${req.retake_budget_id.trim()}"`);
            }
          }
        } else if (req.kind === "weighted_avg_at_least") {
          const weights: number[] = [];
          if (!Array.isArray(req.items) || req.items.length === 0) {
            errors.push(`${rp}.items: must be a non-empty array`);
          } else {
            for (let ii = 0; ii < req.items.length; ii++) {
              const it = req.items[ii];
              const ip = `${rp}.items.${ii}`;
              if (!isPlainObject(it)) {
                errors.push(`${ip}: must be an object`);
                continue;
              }
              if (!isNonBlankString(it.slug)) errors.push(`${ip}.slug: must be a non-empty string`);
              if (!isFiniteNumber(it.weight) || it.weight <= 0) {
                errors.push(`${ip}.weight: must be a positive finite number`);
              } else {
                weights.push(it.weight);
              }
            }
          }
          if (req.drop_lowest !== undefined) {
            if (!isNonNegativeInt(req.drop_lowest)) {
              errors.push(`${rp}.drop_lowest: must be a non-negative integer`);
            } else if (req.drop_lowest > 0 && weights.length > 0 && weights.some((w) => w !== weights[0])) {
              errors.push(`${rp}.drop_lowest: Dropping the lowest scores requires equal weights`);
            }
          }
          if (!isFiniteNumber(req.min_pct) || req.min_pct < 0) {
            errors.push(`${rp}.min_pct: must be a non-negative finite number`);
          }
          if (req.rounding !== undefined) {
            checkEnum(req.rounding, ["none", "nearest"] as const, `${rp}.rounding`, errors);
          }
          if (req.dimension_id !== undefined) {
            if (!isNonBlankString(req.dimension_id)) {
              errors.push(`${rp}.dimension_id: must be a non-empty string`);
            } else {
              dimensions.add(req.dimension_id.trim());
            }
          }
        } else if (req.kind === "weighted_sum_at_least") {
          if (!Array.isArray(req.terms) || req.terms.length === 0) {
            errors.push(`${rp}.terms: must be a non-empty array`);
          } else {
            for (let ii = 0; ii < req.terms.length; ii++) {
              const term: unknown = req.terms[ii];
              const termp = `${rp}.terms.${ii}`;
              if (!isPlainObject(term)) {
                errors.push(`${termp}: must be an object`);
                continue;
              }
              if (!isNonBlankString(term.slug)) errors.push(`${termp}.slug: must be a non-empty string`);
              if (!isFiniteNumber(term.points) || term.points <= 0) {
                errors.push(`${termp}.points: must be a positive finite number`);
              }
              if (term.when !== undefined) {
                if (!isPlainObject(term.when)) {
                  errors.push(`${termp}.when: must be an object`);
                } else {
                  checkEnum(term.when.op, [">=", "=="] as const, `${termp}.when.op`, errors);
                  if (!isFiniteNumber(term.when.value)) errors.push(`${termp}.when.value: must be a finite number`);
                }
              }
            }
          }
          if (!isFiniteNumber(req.min_total) || req.min_total < 0) {
            errors.push(`${rp}.min_total: must be a non-negative finite number`);
          }
          if (req.dimension_id !== undefined) {
            if (!isNonBlankString(req.dimension_id)) {
              errors.push(`${rp}.dimension_id: must be a non-empty string`);
            } else {
              dimensions.add(req.dimension_id.trim());
            }
          }
        } else {
          errors.push(
            `${rp}.kind: must be one of count_at_least, count_at_most, weighted_avg_at_least, weighted_sum_at_least`
          );
        }
      }
    }
  }

  if (raw.fallback_grade !== undefined && isNonBlankString(raw.fallback_grade) && grades.has(fallbackGrade)) {
    errors.push("fallback_grade: fallback grade is also a tier");
  }

  // modifiers
  const modifierIds = new Set<string>();
  if (!Array.isArray(raw.modifiers)) {
    errors.push("modifiers: must be an array");
  } else {
    for (let i = 0; i < raw.modifiers.length; i++) {
      const m: unknown = raw.modifiers[i];
      const mp = `modifiers.${i}`;
      if (!isPlainObject(m)) {
        errors.push(`${mp}: must be an object`);
        continue;
      }
      if (!isNonBlankString(m.id)) {
        errors.push(`${mp}.id: must be a non-empty string`);
      } else {
        const id = m.id.trim();
        if (modifierIds.has(id)) errors.push(`${mp}.id: duplicate id`);
        modifierIds.add(id);
      }
      if (!isNonBlankString(m.label)) errors.push(`${mp}.label: must be a non-empty string`);
      if (m.description !== undefined && typeof m.description !== "string") {
        errors.push(`${mp}.description: must be a string`);
      }
      if (!isNonBlankString(m.source_column_slug)) {
        errors.push(`${mp}.source_column_slug: must be a non-empty string`);
      }

      if (m.kind === "bonus_step") {
        if (!isPositiveInt(m.steps)) errors.push(`${mp}.steps: must be a positive integer`);
        if (m.max_grade !== undefined) {
          if (!isNonBlankString(m.max_grade)) {
            errors.push(`${mp}.max_grade: must be a non-empty string`);
          } else if (!grades.has(m.max_grade.trim())) {
            errors.push(`${mp}.max_grade: "${m.max_grade.trim()}" is not a tier grade`);
          }
        }
        if (m.earned_op !== undefined) checkEnum(m.earned_op, ["==", ">=", ">"] as const, `${mp}.earned_op`, errors);
        if (!isFiniteNumber(m.earned_value)) errors.push(`${mp}.earned_value: must be a finite number`);
        if (m.rounding !== undefined) checkEnum(m.rounding, ["none", "nearest"] as const, `${mp}.rounding`, errors);
        if (m.available_value !== undefined && !isFiniteNumber(m.available_value)) {
          errors.push(`${mp}.available_value: must be a finite number`);
        }
        if (m.forfeited_value !== undefined && !isFiniteNumber(m.forfeited_value)) {
          errors.push(`${mp}.forfeited_value: must be a finite number`);
        }
      } else if (m.kind === "bonus_dimension") {
        if (!isNonBlankString(m.target_dimension_id)) {
          errors.push(`${mp}.target_dimension_id: must be a non-empty string`);
        } else if (!dimensions.has(m.target_dimension_id.trim())) {
          errors.push(`${mp}.target_dimension_id: no requirement has dimension_id "${m.target_dimension_id.trim()}"`);
        }
        if (!isFiniteNumber(m.delta) || m.delta <= 0) errors.push(`${mp}.delta: must be a positive finite number`);
        if (m.earned_op !== undefined) checkEnum(m.earned_op, ["==", ">=", ">"] as const, `${mp}.earned_op`, errors);
        if (!isFiniteNumber(m.earned_value)) errors.push(`${mp}.earned_value: must be a finite number`);
        if (m.rounding !== undefined) checkEnum(m.rounding, ["none", "nearest"] as const, `${mp}.rounding`, errors);
        if (m.available_value !== undefined && !isFiniteNumber(m.available_value)) {
          errors.push(`${mp}.available_value: must be a finite number`);
        }
        if (m.forfeited_value !== undefined && !isFiniteNumber(m.forfeited_value)) {
          errors.push(`${mp}.forfeited_value: must be a finite number`);
        }
      } else if (m.kind === "rescue") {
        if (!isNonBlankString(m.target_slug)) errors.push(`${mp}.target_slug: must be a non-empty string`);
        checkEnum(m.lifts_from_op, ["<=", "=="] as const, `${mp}.lifts_from_op`, errors);
        if (!isFiniteNumber(m.lifts_from_value)) errors.push(`${mp}.lifts_from_value: must be a finite number`);
        if (!isFiniteNumber(m.lifts_to_value)) errors.push(`${mp}.lifts_to_value: must be a finite number`);
        if (!isFiniteNumber(m.earned_value)) errors.push(`${mp}.earned_value: must be a finite number`);
        if (m.forfeited_value !== undefined && !isFiniteNumber(m.forfeited_value)) {
          errors.push(`${mp}.forfeited_value: must be a finite number`);
        }
        if (m.eligible_when !== undefined) {
          if (!isPlainObject(m.eligible_when)) {
            errors.push(`${mp}.eligible_when: must be an object`);
          } else {
            if (m.eligible_when.no_unmet_slugs !== undefined) {
              validateStringArray(m.eligible_when.no_unmet_slugs, `${mp}.eligible_when.no_unmet_slugs`, errors);
            }
            if (m.eligible_when.fail_value !== undefined && !isFiniteNumber(m.eligible_when.fail_value)) {
              errors.push(`${mp}.eligible_when.fail_value: must be a finite number`);
            }
          }
        }
      } else if (m.kind === "cap") {
        if (!isNonBlankString(m.max_grade)) {
          errors.push(`${mp}.max_grade: must be a non-empty string`);
        } else if (!grades.has(m.max_grade.trim())) {
          errors.push(`${mp}.max_grade: "${m.max_grade.trim()}" is not a tier grade`);
        }
        checkEnum(m.threshold_op, [">", ">=", "<", "<="] as const, `${mp}.threshold_op`, errors);
        if (!isFiniteNumber(m.threshold_value)) errors.push(`${mp}.threshold_value: must be a finite number`);
        if (m.warn_within !== undefined && !isNonNegativeInt(m.warn_within)) {
          errors.push(`${mp}.warn_within: must be a non-negative integer`);
        }
      } else {
        errors.push(`${mp}.kind: must be one of bonus_step, bonus_dimension, rescue, cap`);
      }
    }
  }

  // triage_filters
  if (raw.triage_filters !== undefined) {
    if (!Array.isArray(raw.triage_filters)) {
      errors.push("triage_filters: must be an array");
    } else {
      const triageIds = new Set<string>();
      for (let i = 0; i < raw.triage_filters.length; i++) {
        const f: unknown = raw.triage_filters[i];
        const fp = `triage_filters.${i}`;
        if (!isPlainObject(f)) {
          errors.push(`${fp}: must be an object`);
          continue;
        }
        if (f.enabled !== undefined && typeof f.enabled !== "boolean") {
          errors.push(`${fp}.enabled: must be a boolean`);
        }
        if (isNonBlankString(f.id)) {
          const id = f.id.trim();
          if (triageIds.has(id)) errors.push(`${fp}.id: duplicate id`);
          triageIds.add(id);
        }
        if (f.kind === "builtin") {
          checkEnum(f.id, BUILTIN_TRIAGE_FILTER_IDS, `${fp}.id`, errors);
          if (f.label !== undefined && !isNonBlankString(f.label)) {
            errors.push(`${fp}.label: must be a non-empty string`);
          }
        } else if (f.kind === "cannot_reach") {
          if (!isNonBlankString(f.id)) errors.push(`${fp}.id: must be a non-empty string`);
          else if (f.id.trim() === "all") errors.push(`${fp}.id: "all" is reserved`);
          if (f.label !== undefined && !isNonBlankString(f.label)) {
            errors.push(`${fp}.label: must be a non-empty string`);
          }
          if (!isNonBlankString(f.grade)) {
            errors.push(`${fp}.grade: must be a non-empty string`);
          } else if (!grades.has(f.grade.trim())) {
            errors.push(`${fp}.grade: "${f.grade.trim()}" is not a tier grade`);
          }
        } else if (f.kind === "column_count") {
          if (!isNonBlankString(f.id)) errors.push(`${fp}.id: must be a non-empty string`);
          else if (f.id.trim() === "all") errors.push(`${fp}.id: "all" is reserved`);
          if (!isNonBlankString(f.label)) errors.push(`${fp}.label: must be a non-empty string`);
          validateStringArray(f.targets, `${fp}.targets`, errors, { minLen: 1 });
          if (!isPlainObject(f.when)) {
            errors.push(`${fp}.when: must be an object`);
          } else {
            const keys = Object.keys(f.when);
            const isOp =
              keys.length === 2 &&
              keys.includes("op") &&
              keys.includes("value") &&
              typeof f.when.op === "string" &&
              [">=", "<=", "==", ">", "<"].includes(f.when.op) &&
              isFiniteNumber(f.when.value);
            const isStatus =
              keys.length === 1 &&
              keys[0] === "status" &&
              typeof f.when.status === "string" &&
              ["missing", "blank", "closed_blank", "excused", "scored"].includes(f.when.status);
            const isTone =
              keys.length === 1 &&
              keys[0] === "tone" &&
              typeof f.when.tone === "string" &&
              (SCALE_TONES as readonly string[]).includes(f.when.tone);
            if (!isOp && !isStatus && !isTone) {
              errors.push(`${fp}.when: must be exactly { op, value }, { status }, or { tone } without mixing fields`);
            }
          }
          if (f.min_count !== undefined && !isNonNegativeInt(f.min_count)) {
            errors.push(`${fp}.min_count: must be a non-negative integer`);
          }
          if (f.max_count !== undefined && !isNonNegativeInt(f.max_count)) {
            errors.push(`${fp}.max_count: must be a non-negative integer`);
          }
          if (f.min_count === undefined && f.max_count === undefined) {
            errors.push(`${fp}.min_count: Provide min_count, max_count, or both`);
          } else if (isNonNegativeInt(f.min_count) && isNonNegativeInt(f.max_count) && f.min_count > f.max_count) {
            errors.push(`${fp}.min_count: min_count cannot exceed max_count`);
          }
        } else if (f.kind === "grade_at_most" || f.kind === "grade_at_least") {
          if (!isNonBlankString(f.id)) errors.push(`${fp}.id: must be a non-empty string`);
          else if (f.id.trim() === "all") errors.push(`${fp}.id: "all" is reserved`);
          if (!isNonBlankString(f.label)) errors.push(`${fp}.label: must be a non-empty string`);
          if (f.metric !== undefined) {
            checkEnum(
              f.metric,
              ["highest_reachable", "without_bonuses", "earned_so_far"] as const,
              `${fp}.metric`,
              errors
            );
          }
          if (!isNonBlankString(f.grade)) {
            errors.push(`${fp}.grade: must be a non-empty string`);
          } else if (!grades.has(f.grade.trim()) && f.grade.trim() !== fallbackGrade) {
            errors.push(`${fp}.grade: "${f.grade.trim()}" is not a tier grade or fallback grade`);
          }
        } else if (f.kind === "modifier_state") {
          if (!isNonBlankString(f.id)) errors.push(`${fp}.id: must be a non-empty string`);
          else if (f.id.trim() === "all") errors.push(`${fp}.id: "all" is reserved`);
          if (!isNonBlankString(f.label)) errors.push(`${fp}.label: must be a non-empty string`);
          if (!isNonBlankString(f.modifier_id)) {
            errors.push(`${fp}.modifier_id: must be a non-empty string`);
          } else if (!modifierIds.has(f.modifier_id.trim())) {
            errors.push(`${fp}.modifier_id: unknown modifier "${f.modifier_id.trim()}"`);
          }
          checkEnum(f.state, ["earned", "available", "forfeited"] as const, `${fp}.state`, errors);
        } else {
          errors.push(
            `${fp}.kind: must be one of builtin, cannot_reach, column_count, grade_at_most, grade_at_least, modifier_state`
          );
        }
      }
    }
  }

  if (errors.length > 0) {
    return { valid: false, value: null, errors };
  }
  return { valid: true, value: normalizeValidatedPolicy(raw), errors: [] };
}

function trimStringArray(arr: unknown[]): string[] {
  return arr.map((item) => (item as string).trim());
}

/**
 * Normalize a validated grading policy to match `GradebookGradingPolicyV1Schema.safeParse(raw).data`
 * identically: strips unknown properties and trims all `nonBlank` identifiers, labels, slugs, and
 * grade names (while leaving free-text `description` untouched, matching Zod's `z.string()`).
 */
function normalizeValidatedPolicy(raw: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {
    version: 1,
    bonus_projection_mode: raw.bonus_projection_mode
  };
  if (typeof raw.fallback_grade === "string") {
    out.fallback_grade = raw.fallback_grade.trim();
  }
  if (isPlainObject(raw.instructor_display)) {
    const idisp: Record<string, unknown> = {};
    if (raw.instructor_display.cell_style !== undefined) idisp.cell_style = raw.instructor_display.cell_style;
    if (raw.instructor_display.label_style !== undefined) idisp.label_style = raw.instructor_display.label_style;
    if (raw.instructor_display.row_style !== undefined) idisp.row_style = raw.instructor_display.row_style;
    if (raw.instructor_display.show_header_distributions !== undefined) {
      idisp.show_header_distributions = raw.instructor_display.show_header_distributions;
    }
    if (Array.isArray(raw.instructor_display.summary_columns)) {
      idisp.summary_columns = [...raw.instructor_display.summary_columns];
    }
    out.instructor_display = idisp;
  }
  if (isPlainObject(raw.student_display)) {
    const sdisp: Record<string, unknown> = {};
    if (raw.student_display.show_highest_reachable !== undefined) {
      sdisp.show_highest_reachable = raw.student_display.show_highest_reachable;
    }
    if (raw.student_display.show_completed_standing !== undefined) {
      sdisp.show_completed_standing = raw.student_display.show_completed_standing;
    }
    if (raw.student_display.show_earned_so_far !== undefined) {
      sdisp.show_earned_so_far = raw.student_display.show_earned_so_far;
    }
    out.student_display = sdisp;
  }
  if (Array.isArray(raw.triage_filters)) {
    out.triage_filters = raw.triage_filters.map((rawFilter: unknown) => {
      const f = rawFilter as Record<string, unknown>;
      const base: Record<string, unknown> = {
        kind: f.kind,
        id: (f.id as string).trim()
      };
      if (typeof f.label === "string") base.label = f.label.trim();
      if (f.enabled !== undefined) base.enabled = f.enabled;
      if (f.kind === "cannot_reach") {
        base.grade = (f.grade as string).trim();
      } else if (f.kind === "column_count") {
        base.targets = trimStringArray(f.targets as unknown[]);
        const when = f.when as Record<string, unknown>;
        base.when = { ...when };
        if (f.min_count !== undefined) base.min_count = f.min_count;
        if (f.max_count !== undefined) base.max_count = f.max_count;
      } else if (f.kind === "grade_at_most" || f.kind === "grade_at_least") {
        if (f.metric !== undefined) base.metric = f.metric;
        base.grade = (f.grade as string).trim();
      } else if (f.kind === "modifier_state") {
        base.modifier_id = (f.modifier_id as string).trim();
        base.state = f.state;
      }
      return base;
    });
  }
  if (Array.isArray(raw.shared_retake_budgets)) {
    out.shared_retake_budgets = raw.shared_retake_budgets.map((rawBudget: unknown) => {
      const b = rawBudget as Record<string, unknown>;
      const nb: Record<string, unknown> = {
        id: (b.id as string).trim(),
        label: (b.label as string).trim(),
        target_slugs: trimStringArray(b.target_slugs as unknown[]),
        max_upgrades: b.max_upgrades
      };
      if (b.binding_from !== undefined) nb.binding_from = b.binding_from;
      return nb;
    });
  }
  out.modifiers = (raw.modifiers as unknown[]).map((rawMod: unknown) => {
    const m = rawMod as Record<string, unknown>;
    const nm: Record<string, unknown> = {
      id: (m.id as string).trim(),
      label: (m.label as string).trim(),
      ...(m.description !== undefined ? { description: m.description } : {}),
      source_column_slug: (m.source_column_slug as string).trim(),
      kind: m.kind
    };
    if (m.kind === "bonus_step") {
      nm.steps = m.steps;
      if (typeof m.max_grade === "string") nm.max_grade = m.max_grade.trim();
      if (m.earned_op !== undefined) nm.earned_op = m.earned_op;
      nm.earned_value = m.earned_value;
      if (m.rounding !== undefined) nm.rounding = m.rounding;
      if (m.available_value !== undefined) nm.available_value = m.available_value;
      if (m.forfeited_value !== undefined) nm.forfeited_value = m.forfeited_value;
    } else if (m.kind === "bonus_dimension") {
      nm.target_dimension_id = (m.target_dimension_id as string).trim();
      nm.delta = m.delta;
      if (m.earned_op !== undefined) nm.earned_op = m.earned_op;
      nm.earned_value = m.earned_value;
      if (m.rounding !== undefined) nm.rounding = m.rounding;
      if (m.available_value !== undefined) nm.available_value = m.available_value;
      if (m.forfeited_value !== undefined) nm.forfeited_value = m.forfeited_value;
    } else if (m.kind === "rescue") {
      nm.target_slug = (m.target_slug as string).trim();
      nm.lifts_from_op = m.lifts_from_op;
      nm.lifts_from_value = m.lifts_from_value;
      nm.lifts_to_value = m.lifts_to_value;
      nm.earned_value = m.earned_value;
      if (m.forfeited_value !== undefined) nm.forfeited_value = m.forfeited_value;
      if (isPlainObject(m.eligible_when)) {
        const ew: Record<string, unknown> = {};
        if (Array.isArray(m.eligible_when.no_unmet_slugs)) {
          ew.no_unmet_slugs = trimStringArray(m.eligible_when.no_unmet_slugs);
        }
        if (m.eligible_when.fail_value !== undefined) ew.fail_value = m.eligible_when.fail_value;
        nm.eligible_when = ew;
      }
    } else if (m.kind === "cap") {
      nm.max_grade = (m.max_grade as string).trim();
      nm.threshold_op = m.threshold_op;
      nm.threshold_value = m.threshold_value;
      if (m.warn_within !== undefined) nm.warn_within = m.warn_within;
    }
    return nm;
  });
  out.tiers = (raw.tiers as unknown[]).map((rawTier: unknown) => {
    const t = rawTier as Record<string, unknown>;
    const nt: Record<string, unknown> = {
      grade: (t.grade as string).trim(),
      ...(typeof t.band === "string" ? { band: t.band.trim() } : {}),
      ...(t.description !== undefined ? { description: t.description } : {}),
      requirements: (t.requirements as unknown[]).map((rawReq: unknown) => {
        const r = rawReq as Record<string, unknown>;
        const nr: Record<string, unknown> = {
          kind: r.kind,
          ...(typeof r.label === "string" ? { label: r.label.trim() } : {})
        };
        if (r.kind === "count_at_least") {
          nr.targets = trimStringArray(r.targets as unknown[]);
          const thr = r.threshold as Record<string, unknown>;
          nr.threshold = { op: thr.op, value: thr.value };
          nr.min_count = r.min_count;
          if (typeof r.retake_budget_id === "string") nr.retake_budget_id = r.retake_budget_id.trim();
        } else if (r.kind === "count_at_most") {
          nr.targets = trimStringArray(r.targets as unknown[]);
          if (Array.isArray(r.shared_groups)) {
            nr.shared_groups = r.shared_groups.map((rawSg: unknown) => {
              const sg = rawSg as Record<string, unknown>;
              return {
                label: (sg.label as string).trim(),
                slugs: trimStringArray(sg.slugs as unknown[]),
                fail_op: sg.fail_op,
                fail_value: sg.fail_value
              };
            });
          }
          const thr = r.threshold as Record<string, unknown>;
          nr.threshold = { op: thr.op, value: thr.value };
          nr.max_count = r.max_count;
          if (typeof r.retake_budget_id === "string") nr.retake_budget_id = r.retake_budget_id.trim();
        } else if (r.kind === "weighted_avg_at_least") {
          nr.items = (r.items as unknown[]).map((rawIt: unknown) => {
            const it = rawIt as Record<string, unknown>;
            return { slug: (it.slug as string).trim(), weight: it.weight };
          });
          if (r.drop_lowest !== undefined) nr.drop_lowest = r.drop_lowest;
          nr.min_pct = r.min_pct;
          if (r.rounding !== undefined) nr.rounding = r.rounding;
          if (typeof r.dimension_id === "string") nr.dimension_id = r.dimension_id.trim();
        } else if (r.kind === "weighted_sum_at_least") {
          nr.terms = (r.terms as unknown[]).map((rawTerm: unknown) => {
            const term = rawTerm as Record<string, unknown>;
            const nterm: Record<string, unknown> = {
              slug: (term.slug as string).trim(),
              points: term.points
            };
            if (isPlainObject(term.when)) {
              nterm.when = { op: term.when.op, value: term.when.value };
            }
            return nterm;
          });
          nr.min_total = r.min_total;
          if (typeof r.dimension_id === "string") nr.dimension_id = r.dimension_id.trim();
        }
        return nr;
      })
    };
    return nt;
  });
  return out;
}

/**
 * Bounded O(pattern.length * slug.length) wildcard matcher supporting `*` (0+ chars) and `?` (1 char).
 * Avoids constructing a `RegExp` from variable input so repeated wildcards cannot backtrack catastrophically.
 */
export function slugMatchesPattern(slug: string, pattern: string): boolean {
  if (!pattern.includes("*") && !pattern.includes("?")) return slug === pattern;
  let si = 0;
  let pi = 0;
  let starIdx = -1;
  let matchIdx = 0;
  while (si < slug.length) {
    if (pi < pattern.length && (pattern[pi] === "?" || pattern[pi] === slug[si])) {
      si++;
      pi++;
    } else if (pi < pattern.length && pattern[pi] === "*") {
      starIdx = pi;
      matchIdx = si;
      pi++;
    } else if (starIdx !== -1) {
      pi = starIdx + 1;
      matchIdx++;
      si = matchIdx;
    } else {
      return false;
    }
  }
  while (pi < pattern.length && pattern[pi] === "*") {
    pi++;
  }
  return pi === pattern.length;
}

/** Collect every column slug or glob referenced anywhere in a validated grading policy. */
export function collectPolicySlugPatterns(policy: Record<string, unknown>): string[] {
  const seen = new Set<string>();
  const add = (p: unknown) => {
    if (typeof p === "string" && p.trim()) seen.add(p.trim());
  };
  const tiers = Array.isArray(policy.tiers) ? policy.tiers : [];
  for (const tier of tiers) {
    if (!isPlainObject(tier) || !Array.isArray(tier.requirements)) continue;
    for (const req of tier.requirements) {
      if (!isPlainObject(req)) continue;
      if (Array.isArray(req.targets)) req.targets.forEach(add);
      if (Array.isArray(req.shared_groups)) {
        for (const sg of req.shared_groups) {
          if (isPlainObject(sg) && Array.isArray(sg.slugs)) sg.slugs.forEach(add);
        }
      }
      if (Array.isArray(req.items)) {
        for (const it of req.items) {
          if (isPlainObject(it)) add(it.slug);
        }
      }
      if (Array.isArray(req.terms)) {
        for (const term of req.terms) {
          if (isPlainObject(term)) add(term.slug);
        }
      }
    }
  }
  const modifiers = Array.isArray(policy.modifiers) ? policy.modifiers : [];
  for (const m of modifiers) {
    if (!isPlainObject(m)) continue;
    add(m.source_column_slug);
    if (m.kind === "rescue") {
      add(m.target_slug);
      if (isPlainObject(m.eligible_when) && Array.isArray(m.eligible_when.no_unmet_slugs)) {
        m.eligible_when.no_unmet_slugs.forEach(add);
      }
    }
  }
  const budgets = Array.isArray(policy.shared_retake_budgets) ? policy.shared_retake_budgets : [];
  for (const b of budgets) {
    if (isPlainObject(b) && Array.isArray(b.target_slugs)) b.target_slugs.forEach(add);
  }
  const triageFilters = Array.isArray(policy.triage_filters) ? policy.triage_filters : [];
  for (const f of triageFilters) {
    if (isPlainObject(f) && f.kind === "column_count" && Array.isArray(f.targets)) {
      f.targets.forEach(add);
    }
  }
  return Array.from(seen);
}

/** Return slug patterns referenced by a grading policy that match zero columns in `availableSlugs`. */
export function findUnknownPolicySlugs(policy: Record<string, unknown>, availableSlugs: readonly string[]): string[] {
  return collectPolicySlugPatterns(policy).filter(
    (pattern) => !availableSlugs.some((slug) => slugMatchesPattern(slug, pattern))
  );
}

/** Order-insensitive JSON equality for diffing scales and grading policies cleanly. */
export function canonicalJsonEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (a === null || b === null || typeof a !== typeof b) return false;
  if (Array.isArray(a)) {
    if (!Array.isArray(b) || a.length !== b.length) return false;
    return a.every((item, i) => canonicalJsonEqual(item, b[i]));
  }
  if (typeof a === "object") {
    const objA = a as Record<string, unknown>;
    const objB = b as Record<string, unknown>;
    const keysA = Object.keys(objA).filter((k) => objA[k] !== undefined);
    const keysB = Object.keys(objB).filter((k) => objB[k] !== undefined);
    if (keysA.length !== keysB.length) return false;
    return keysA.every((k) => Object.prototype.hasOwnProperty.call(objB, k) && canonicalJsonEqual(objA[k], objB[k]));
  }
  return false;
}

export interface GradingPolicySummary {
  tier_count: number;
  tiers: string[];
  modifier_count: number;
  retake_budget_count: number;
  triage_filter_count: number | null;
  bonus_projection_mode: string | null;
}

export function summarizeGradingPolicy(raw: unknown): GradingPolicySummary | null {
  if (!isPlainObject(raw)) return null;
  const tiers = Array.isArray(raw.tiers)
    ? raw.tiers.map((t) => (isPlainObject(t) && typeof t.grade === "string" ? t.grade : "?"))
    : [];
  return {
    tier_count: tiers.length,
    tiers,
    modifier_count: Array.isArray(raw.modifiers) ? raw.modifiers.length : 0,
    retake_budget_count: Array.isArray(raw.shared_retake_budgets) ? raw.shared_retake_budgets.length : 0,
    triage_filter_count: Array.isArray(raw.triage_filters) ? raw.triage_filters.length : null,
    bonus_projection_mode: typeof raw.bonus_projection_mode === "string" ? raw.bonus_projection_mode : null
  };
}
