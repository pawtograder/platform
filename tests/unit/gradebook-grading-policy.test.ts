import {
  columnScaleOrNull,
  createCS2000PolicyTemplate,
  createCS2100PolicyTemplate,
  createCS4130PolicyTemplate,
  evaluateGradingPolicy,
  expandSlugPatterns,
  formatMaxBelowTarget,
  inferScaleFromRenderExpression,
  parseColumnScale,
  parseGradingPolicy,
  policyGradeToNumericRank,
  policyNumericRankToGrade,
  resolveInstructorDisplay,
  resolveScaleEntry,
  resolveStudentDisplay,
  type GradebookColumnScaleV1,
  type GradebookGradingPolicyV1,
  type GradebookRequirementV1,
  type GradingPolicyColumn,
  type GradingPolicyEvaluation,
  type TierEvaluation
} from "@/lib/gradebookGradingPolicy";
import { findUnknownPolicySlugs, slugMatchesPattern } from "@/supabase/functions/cli/utils/gradebookPolicyValidation";
import {
  createScoreExpressionEvaluator,
  expressionCallsGradingPolicy
} from "@/supabase/functions/gradebook-column-recalculate/expression/rowEvaluation";

// Personas and expected grades come from the two course models the ladder was designed against:
// sweep-results-cs4130/config.ts and sweep-results-cs4130/unified-gradebook-prototype.html (CS 4130
// Spring 2027 bands, CS 2000 specs grading). "Week 9" is mid-semester; "pre-final" is grading week.

const tier = (ev: GradingPolicyEvaluation, grade: string): TierEvaluation => {
  const t = ev.tiers.find((x) => x.grade === grade);
  if (!t) throw new Error(`no tier ${grade}`);
  return t;
};
const texts = (t: TierEvaluation) => t.prescriptions.map((p) => p.text);

// =============================================================================================
// CS 4130 model
// =============================================================================================

const MET = 'customLabel(score,[1,"Met";0,"Not met"])';
const WALK = 'customLabel(score,[2,"Verified";1,"Needs follow-up";0,"Unmet"])';
const EXAM = 'customLabel(score,[3,"Distinction";2,"Credit";1,"Pass";0,"Below Pass"])';
const UNMET_SO_FAR = 'customLabel(score,[1,"Unmet";0,"Met so far"])';

type Scores = Record<string, number>;

type ColumnWithRender = GradingPolicyColumn & { slug: string; name: string; max_score: number; render?: string };
const CS4130_COLUMN_DEFS: ColumnWithRender[] = [
  ...["pass-m1-accepted", "pass-d2-requirements", "pass-d4-guarantees", "pass-d6-challenges", "pass-d6-prediction"].map(
    (slug) => ({ slug, name: slug, max_score: 1, render: MET })
  ),
  ...["M1", "D2", "D3", "D4", "D6"].map((ms) => ({
    slug: `walk-${ms.toLowerCase()}`,
    name: `${ms}: Code walk`,
    max_score: 2,
    render: WALK
  })),
  ...["M1", "D2", "D3", "D4", "D5", "D6"].map((ms) => ({
    slug: `manifest-${ms.toLowerCase()}`,
    name: `${ms}: Manifest complete`,
    max_score: 1,
    render: MET
  })),
  ...[1, 2, 3, 4].map((n) => ({ slug: `memo-${n}`, name: `Memo ${n}`, max_score: 1, render: MET })),
  { slug: "exam-paper", name: "Final exam (paper)", max_score: 3, render: EXAM },
  { slug: "exam-oral", name: "Final exam: oral check", max_score: 1 },
  ...["credit-m1-heldout", "credit-placement", "credit-seeded-bug"].map((slug) => ({ slug, name: slug, max_score: 1 })),
  ...["dist-config-challenge", "dist-fire-led", "dist-ladder", "dist-user-research", "dist-red-team"].map((slug) => ({
    slug,
    name: slug,
    max_score: 1
  })),
  ...["hd-upstreamed", "hd-measurement", "hd-teammate"].map((slug) => ({ slug, name: slug, max_score: 1 })),
  { slug: "sessions-missed", name: "Sessions missed", max_score: 26 }
];
const CS4130_COLUMNS: GradingPolicyColumn[] = CS4130_COLUMN_DEFS.map(({ render, ...c }) => ({
  ...c,
  scale: render ? inferScaleFromRenderExpression(render) : null
}));

const MID_SLUGS = new Set([
  "pass-m1-accepted",
  "walk-m1",
  "manifest-m1",
  "pass-d2-requirements",
  "walk-d2",
  "manifest-d2",
  "memo-1",
  "walk-d3",
  "manifest-d3",
  "memo-2",
  "credit-m1-heldout",
  "sessions-missed"
]);

function base4130(): Scores {
  const s: Scores = {};
  for (const c of CS4130_COLUMNS) {
    if (c.slug.startsWith("pass-") || c.slug.startsWith("manifest-") || c.slug.startsWith("memo-")) s[c.slug] = 1;
    else if (c.slug.startsWith("walk-")) s[c.slug] = 2;
    else if (c.slug.startsWith("credit-") || c.slug.startsWith("dist-") || c.slug.startsWith("hd-")) s[c.slug] = 0;
  }
  s["exam-paper"] = 1;
  s["sessions-missed"] = 1;
  return s;
}
const strong4130 = (): Scores => ({
  ...base4130(),
  "credit-m1-heldout": 1,
  "credit-placement": 1,
  "credit-seeded-bug": 1,
  "dist-config-challenge": 1,
  "dist-fire-led": 1,
  "dist-ladder": 1,
  "dist-user-research": 1
});

type Persona4130 = { key: string; scores: Scores; omit?: string[] };
const CS4130_PERSONAS: Persona4130[] = [
  { key: "ava", scores: strong4130() },
  {
    key: "ben",
    scores: {
      ...base4130(),
      "credit-placement": 1,
      "credit-seeded-bug": 1,
      "dist-fire-led": 1,
      "dist-ladder": 1,
      "exam-paper": 3
    }
  },
  {
    key: "chloe",
    scores: {
      ...base4130(),
      "credit-m1-heldout": 1,
      "credit-placement": 1,
      "credit-seeded-bug": 1,
      "dist-ladder": 1,
      "dist-red-team": 1
    }
  },
  { key: "dev", scores: { ...base4130(), "credit-placement": 1, "exam-paper": 2 } },
  { key: "eli", scores: base4130() },
  { key: "fatima", scores: { ...base4130(), "walk-d4": 0, "exam-paper": 2 } },
  { key: "gabe", scores: { ...base4130(), "memo-3": 0, "manifest-d3": 0, "pass-d6-prediction": 0 } },
  {
    key: "hana",
    scores: {
      ...base4130(),
      "walk-d3": 0,
      "walk-d6": 0,
      "pass-d4-guarantees": 0,
      "memo-2": 0,
      "pass-d6-challenges": 0
    }
  },
  {
    key: "ivan",
    scores: {
      ...base4130(),
      "walk-d2": 0,
      "walk-d3": 0,
      "walk-d4": 0,
      "walk-d6": 0,
      "pass-d2-requirements": 0,
      "pass-d4-guarantees": 0,
      "manifest-d4": 0,
      "memo-4": 0,
      "exam-paper": 0
    }
  },
  {
    key: "jules",
    scores: { ...base4130(), "exam-paper": 0, "exam-oral": 1, "credit-placement": 1, "credit-seeded-bug": 1 }
  },
  { key: "kai", scores: { ...strong4130(), "sessions-missed": 6 } },
  { key: "lena", scores: { ...strong4130(), "dist-red-team": 1, "exam-paper": 0 } },
  { key: "mo", scores: { ...strong4130(), "hd-upstreamed": 1 } },
  { key: "noor", scores: { ...base4130(), "walk-d6": 1 } },
  { key: "omar", scores: base4130(), omit: ["exam-paper"] }
];

type Phase = "mid" | "prefinal";

/**
 * Week 9: what has been graded is closed; everything else, and the attendance count, is open.
 * Pre-final (grading week): everything is closed except the optional oral check.
 */
function cs4130Inputs(key: string, phase: Phase, opts: { examOpen?: boolean } = {}) {
  const p = CS4130_PERSONAS.find((x) => x.key === key)!;
  const values: Record<string, number | null> = {};
  for (const [slug, v] of Object.entries(p.scores)) {
    if (p.omit?.includes(slug)) continue;
    if (phase === "mid" && !MID_SLUGS.has(slug)) continue;
    values[slug] = phase === "mid" && slug === "sessions-missed" ? Math.min(v, Math.ceil(v / 2)) : v;
  }
  const columns = CS4130_COLUMNS.map((c) => ({
    ...c,
    is_locked:
      phase === "mid"
        ? MID_SLUGS.has(c.slug) && c.slug !== "sessions-missed"
        : c.slug !== "exam-oral" && !(opts.examOpen && c.slug === "exam-paper")
  }));
  return { columns, values };
}

function eval4130(key: string, phase: Phase, options: Parameters<typeof evaluateGradingPolicy>[3] = {}) {
  const { columns, values } = cs4130Inputs(key, phase);
  return evaluateGradingPolicy(createCS4130PolicyTemplate(), columns, values, options);
}

// =============================================================================================
// CS 2000 model
// =============================================================================================

type BonusState = "earned" | "available" | "forfeited";
type Snapshot = {
  skills: (number | null)[];
  chats: (number | null)[];
  pair: (number | null)[];
  bonuses: { reflections: BonusState; labPartner: BonusState };
};
type Persona2000 = { key: string; mid: Snapshot; prefinal: Snapshot };

const n = null;
const CS2000_PERSONAS: Persona2000[] = [
  {
    key: "devon",
    mid: {
      skills: [2, 2, 2, 2, 2, 2, 1, 2, n, n, n, n, n],
      chats: [100, 100, 85, 80, 75, 90, n, n, n, n],
      pair: [100, 35, n],
      bonuses: { reflections: "available", labPartner: "available" }
    },
    prefinal: {
      skills: [2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 1],
      chats: [100, 100, 85, 80, 75, 90, 82, 88, 78, 85],
      pair: [100, 35, 99],
      bonuses: { reflections: "earned", labPartner: "earned" }
    }
  },
  {
    key: "maya",
    mid: {
      skills: [2, 2, 2, 2, 2, 1, 2, 1, n, n, n, n, n],
      chats: [100, 100, 82, 78, 60, 84, n, n, n, n],
      pair: [85, 72, n],
      bonuses: { reflections: "available", labPartner: "available" }
    },
    prefinal: {
      skills: [2, 2, 2, 2, 2, 2, 2, 1, 2, 2, 1, 2, 1],
      chats: [100, 100, 82, 78, 60, 84, 88, 76, 82, 80],
      pair: [85, 72, 86],
      bonuses: { reflections: "available", labPartner: "earned" }
    }
  },
  {
    key: "priya",
    mid: {
      skills: [2, 2, 1, 2, 0, 1, 0, 2, n, n, n, n, n],
      chats: [100, 100, 65, 70, 55, 72, n, n, n, n],
      pair: [80, 74, n],
      bonuses: { reflections: "forfeited", labPartner: "available" }
    },
    prefinal: {
      skills: [2, 2, 1, 2, 0, 1, 0, 2, 2, 1, 0, 2, 1],
      chats: [100, 100, 65, 70, 55, 72, 68, 74, 60, 70],
      pair: [80, 74, 72],
      bonuses: { reflections: "forfeited", labPartner: "earned" }
    }
  },
  {
    key: "chloe",
    mid: {
      skills: [2, 2, 2, 2, 2, 2, 2, 1, n, n, n, n, n],
      chats: [100, 0, 50, 55, 60, 45, n, n, n, n],
      pair: [88, 84, n],
      bonuses: { reflections: "available", labPartner: "available" }
    },
    prefinal: {
      skills: [2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2],
      chats: [100, 0, 50, 55, 60, 45, 68, 72, 65, 70],
      pair: [88, 84, 86],
      bonuses: { reflections: "earned", labPartner: "available" }
    }
  },
  {
    key: "samir",
    mid: {
      skills: [2, 2, 2, 2, 2, 2, 2, 2, n, n, n, n, n],
      chats: [100, 100, 92, 95, 88, 90, n, n, n, n],
      pair: [95, 88, n],
      bonuses: { reflections: "available", labPartner: "earned" }
    },
    prefinal: {
      skills: [2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2],
      chats: [100, 100, 92, 95, 88, 90, 94, 92, 90, 95],
      pair: [95, 88, 92],
      bonuses: { reflections: "earned", labPartner: "earned" }
    }
  },
  {
    key: "lucas",
    mid: {
      skills: [2, 1, 2, 0, 1, 0, 0, 1, n, n, n, n, n],
      chats: [100, 100, 55, 60, 50, 65, n, n, n, n],
      pair: [70, 62, n],
      bonuses: { reflections: "forfeited", labPartner: "forfeited" }
    },
    prefinal: {
      skills: [2, 2, 2, 1, 2, 0, 0, 2, 1, 1, 1, 2, 2],
      chats: [100, 100, 55, 60, 50, 65, 62, 58, 64, 60],
      pair: [70, 62, 68],
      bonuses: { reflections: "forfeited", labPartner: "forfeited" }
    }
  }
];

const SKILL_SCALE = {
  version: 1,
  entries: [
    { value: 2, label: "Meets", tone: "success" },
    { value: 1, label: "Approaching", tone: "warning" },
    { value: 0, label: "Not yet", tone: "danger" }
  ]
};

const NOW = { mid: new Date("2027-03-15T12:00:00Z"), prefinal: new Date("2027-04-21T12:00:00Z") };
const CS2000_POLICY = createCS2000PolicyTemplate({ retakesBindingFrom: "2027-04-20" });

/**
 * Week 9: graded skills stay open (reassessed during the term) and the retake budget does not
 * bind yet; graded chats and pairings are closed. Pre-final: skills stay open for the three
 * final-day retakes, everything else is closed, and an available bonus is still open.
 */
function cs2000Inputs(key: string, phase: Phase) {
  const snap = CS2000_PERSONAS.find((p) => p.key === key)![phase];
  const columns: GradingPolicyColumn[] = [];
  const values: Record<string, number | null> = {};
  snap.skills.forEach((v, i) => {
    columns.push({
      slug: `skill-${i + 1}`,
      name: `Skill ${i + 1}`,
      max_score: 2,
      is_locked: false,
      scale: SKILL_SCALE
    });
    values[`skill-${i + 1}`] = v;
  });
  snap.chats.forEach((v, i) => {
    columns.push({ slug: `chat-${i + 1}`, name: `Chat ${i + 1}`, max_score: 100, is_locked: v !== null });
    values[`chat-${i + 1}`] = v;
  });
  snap.pair.forEach((v, i) => {
    columns.push({ slug: `pair-${i + 1}`, name: `Pairing ${i + 1}`, max_score: 100, is_locked: v !== null });
    values[`pair-${i + 1}`] = v;
  });
  const bonus = (slug: string, state: BonusState) => {
    columns.push({ slug, name: slug, max_score: 1, is_locked: state !== "available" });
    values[slug] = state === "earned" ? 1 : state === "forfeited" ? 0 : null;
  };
  bonus("bonus-reflections", snap.bonuses.reflections);
  bonus("bonus-lab-partner", snap.bonuses.labPartner);
  return { columns, values };
}

function eval2000(key: string, phase: Phase, options: Parameters<typeof evaluateGradingPolicy>[3] = {}) {
  const { columns, values } = cs2000Inputs(key, phase);
  return evaluateGradingPolicy(CS2000_POLICY, columns, values, { now: NOW[phase], ...options });
}

// =============================================================================================
// Schemas
// =============================================================================================

describe("parseColumnScale", () => {
  test("accepts a v1 scale and sorts entries highest first", () => {
    const r = parseColumnScale({
      version: 1,
      entries: [
        { value: 0, label: "Unmet", tone: "danger" },
        { value: 2, label: "Verified", short_label: "✓", tone: "success" },
        { value: 1, label: "Needs follow-up", tone: "warning" }
      ]
    });
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.value?.entries.map((e) => e.value)).toEqual([2, 1, 0]);
  });

  test("NULL means a numeric column", () => {
    expect(parseColumnScale(null)).toEqual({ ok: true, value: null });
  });

  test("rejects another version", () => {
    const r = parseColumnScale({ version: 2, entries: [{ value: 1, label: "Met", tone: "success" }] });
    expect(r.ok).toBe(false);
  });

  test.each([
    ["an unknown tone", { version: 1, entries: [{ value: 1, label: "Met", tone: "green" }] }],
    ["a blank label", { version: 1, entries: [{ value: 1, label: "  ", tone: "success" }] }],
    ["a non-numeric value", { version: 1, entries: [{ value: "1", label: "Met", tone: "success" }] }],
    [
      "a duplicate value",
      {
        version: 1,
        entries: [
          { value: 1, label: "Met", tone: "success" },
          { value: 1, label: "Also met", tone: "success" }
        ]
      }
    ],
    ["no entries", { version: 1, entries: [] }],
    ["entries that are not an array", { version: 1, entries: {} }]
  ])("rejects %s", (_name, raw) => {
    expect(parseColumnScale(raw).ok).toBe(false);
    expect(columnScaleOrNull(raw)).toBeNull();
  });
});

describe("parseGradingPolicy", () => {
  test("both course templates are valid v1 policies", () => {
    for (const policy of [
      createCS4130PolicyTemplate(),
      createCS2000PolicyTemplate(),
      createCS2100PolicyTemplate(),
      CS2000_POLICY
    ]) {
      const r = parseGradingPolicy(JSON.parse(JSON.stringify(policy)));
      expect(r).toEqual({ ok: true, value: policy });
    }
  });

  test("NULL means no ladder", () => {
    expect(parseGradingPolicy(null)).toEqual({ ok: true, value: null });
  });

  test("rejects another version", () => {
    expect(parseGradingPolicy({ ...createCS4130PolicyTemplate(), version: 2 }).ok).toBe(false);
  });

  test.each<[string, (p: GradebookGradingPolicyV1) => unknown]>([
    ["tiers that are not an array", (p) => ({ ...p, tiers: {} })],
    ["no tiers", (p) => ({ ...p, tiers: [] })],
    ["a duplicate grade", (p) => ({ ...p, tiers: [p.tiers[0], p.tiers[0]] })],
    ["an unknown requirement kind", (p) => ({ ...p, tiers: [{ grade: "A", requirements: [{ kind: "vibes" }] }] })],
    ["a cap to a grade that is not a tier", (p) => ({ ...p, modifiers: [{ ...p.modifiers[1], max_grade: "Z" }] })],
    ["an unknown modifier kind", (p) => ({ ...p, modifiers: [{ ...p.modifiers[0], kind: "curve" }] })],
    ["a projection mode outside the enum", (p) => ({ ...p, bonus_projection_mode: "optimistic" })]
  ])("rejects %s", (_name, mutate) => {
    expect(parseGradingPolicy(mutate(createCS4130PolicyTemplate())).ok).toBe(false);
  });

  test("rejects a requirement naming an unknown retake budget, and a bonus on an unknown dimension", () => {
    const policy = createCS2000PolicyTemplate();
    expect(parseGradingPolicy({ ...policy, shared_retake_budgets: [] }).ok).toBe(false);
    expect(
      parseGradingPolicy({ ...policy, modifiers: [{ ...policy.modifiers[1], target_dimension_id: "quizzes" }] }).ok
    ).toBe(false);
  });

  test("instructor_display defaults cleanly and validates enum values", () => {
    expect(resolveInstructorDisplay(null)).toEqual({
      cell_style: "pill",
      label_style: "short",
      row_style: "borders",
      show_header_distributions: true,
      summary_columns: ["highest_reachable", "next_step"]
    });
    const base = createCS2100PolicyTemplate();
    const parsed = parseGradingPolicy({
      ...base,
      instructor_display: {
        cell_style: "text",
        label_style: "full",
        row_style: "clean",
        show_header_distributions: false,
        summary_columns: ["highest_reachable", "earned_so_far", "highest_reachable"]
      }
    });
    expect(parsed.ok).toBe(true);
    if (parsed.ok) {
      expect(resolveInstructorDisplay(parsed.value)).toEqual({
        cell_style: "text",
        label_style: "full",
        row_style: "clean",
        show_header_distributions: false,
        summary_columns: ["highest_reachable", "earned_so_far"]
      });
    }
    const none = parseGradingPolicy({ ...base, instructor_display: { summary_columns: [] } });
    expect(none.ok).toBe(true);
    if (none.ok) {
      expect(resolveInstructorDisplay(none.value).summary_columns).toEqual([]);
    }
    expect(parseGradingPolicy({ ...base, instructor_display: { cell_style: "rainbow" } }).ok).toBe(false);
    expect(parseGradingPolicy({ ...base, instructor_display: { label_style: "tiny" } }).ok).toBe(false);
    expect(parseGradingPolicy({ ...base, instructor_display: { row_style: "dotted" } }).ok).toBe(false);
    expect(parseGradingPolicy({ ...base, instructor_display: { summary_columns: ["unknown"] } }).ok).toBe(false);
  });

  test("student_display defaults cleanly and validates boolean visibility options", () => {
    expect(resolveStudentDisplay(null)).toEqual({
      show_highest_reachable: true,
      show_completed_standing: true,
      show_earned_so_far: false
    });
    const base = createCS2100PolicyTemplate();
    const parsed = parseGradingPolicy({
      ...base,
      student_display: {
        show_highest_reachable: false,
        show_completed_standing: false,
        show_earned_so_far: true
      }
    });
    expect(parsed.ok).toBe(true);
    if (parsed.ok) {
      expect(resolveStudentDisplay(parsed.value)).toEqual({
        show_highest_reachable: false,
        show_completed_standing: false,
        show_earned_so_far: true
      });
    }
    expect(parseGradingPolicy({ ...base, student_display: { show_earned_so_far: "yes" } }).ok).toBe(false);
  });
});

// =============================================================================================
// Scales
// =============================================================================================

describe("resolveScaleEntry", () => {
  const scale = inferScaleFromRenderExpression(WALK)!;
  test("exact match", () => {
    expect(resolveScaleEntry(scale, 1)?.label).toBe("Needs follow-up");
  });
  test("between entries: highest entry at or below the score, like customLabel", () => {
    expect(resolveScaleEntry(scale, 1.5)?.label).toBe("Needs follow-up");
    expect(resolveScaleEntry(scale, 7)?.label).toBe("Verified");
  });
  test("below every entry, or no score: none", () => {
    expect(resolveScaleEntry(scale, -1)).toBeNull();
    expect(resolveScaleEntry(scale, null)).toBeNull();
    expect(resolveScaleEntry(null, 2)).toBeNull();
  });
});

describe("inferScaleFromRenderExpression", () => {
  test("code walk scale, with tones from the labels", () => {
    expect(inferScaleFromRenderExpression(WALK)).toEqual({
      version: 1,
      entries: [
        { value: 2, label: "Verified", tone: "success" },
        { value: 1, label: "Needs follow-up", tone: "warning" },
        { value: 0, label: "Unmet", tone: "danger" }
      ]
    });
  });
  test("exam buckets", () => {
    expect(inferScaleFromRenderExpression(EXAM)?.entries.map((e) => [e.label, e.tone])).toEqual([
      ["Distinction", "success"],
      ["Credit", "success"],
      ["Pass", "success"],
      ["Below Pass", "danger"]
    ]);
  });
  test("an inverted count reads its labels, not its positions", () => {
    expect(inferScaleFromRenderExpression(UNMET_SO_FAR)?.entries.map((e) => [e.value, e.tone])).toEqual([
      [1, "danger"],
      [0, "success"]
    ]);
    expect(inferScaleFromRenderExpression(MET)?.entries.map((e) => e.tone)).toEqual(["success", "danger"]);
  });
  test("labels with no keywords fall back to position", () => {
    expect(
      inferScaleFromRenderExpression('customLabel(score, [3, "Gold"; 2, "Silver"; 1, "Bronze"])')?.entries.map(
        (e) => e.tone
      )
    ).toEqual(["success", "warning", "danger"]);
  });
  test("anything but customLabel is not a scale", () => {
    expect(inferScaleFromRenderExpression("letter(score)")).toBeNull();
    expect(inferScaleFromRenderExpression(null)).toBeNull();
    expect(inferScaleFromRenderExpression('customLabel(score,[1,"A";1,"B"])')).toBeNull();
  });
  test("an inferred scale is a valid scale", () => {
    for (const expr of [MET, WALK, EXAM, UNMET_SO_FAR]) {
      expect(parseColumnScale(inferScaleFromRenderExpression(expr)).ok).toBe(true);
    }
  });
});

describe("formatMaxBelowTarget", () => {
  test("never rounds a maximum up to its target", () => {
    expect(formatMaxBelowTarget(69.75, 70)).toBe("69.7");
    expect(formatMaxBelowTarget(79.96, 80)).toBe("79.9");
    expect(formatMaxBelowTarget(70.75, 80)).toBe("70.7");
    expect(formatMaxBelowTarget(65, 70)).toBe("65");
  });
});

// =============================================================================================
// CS 4130: all 15 personas, Week 9 and pre-final
// =============================================================================================

// [Week 9 headline, pre-final headline (assume available), pre-final headline (base_only)].
// Week 9 and pre-final headlines match the prototype's solver. Omar's pre-final differs on purpose:
// the prototype left an unrecorded exam open, while here the closed exam with no score is missing
// and fails its Pass requirement (config.ts: "should fail the exam requirement").
const CS4130_EXPECTED: Record<string, [string, string, string]> = {
  ava: ["A", "A", "A"],
  ben: ["A", "A", "A"],
  chloe: ["A", "A-", "A-"],
  dev: ["A", "B+", "B+"],
  eli: ["A", "B", "B"],
  fatima: ["A", "C+", "C+"],
  gabe: ["C+", "C", "C"],
  hana: ["C+", "D", "D"],
  ivan: ["C", "F", "F"],
  jules: ["A", "B+", "B+"],
  kai: ["A", "B", "B"],
  lena: ["A", "A", "C+"],
  mo: ["A", "A", "A"],
  noor: ["A", "B", "B"],
  omar: ["A", "C+", "C+"]
};

describe("CS 4130 personas", () => {
  test.each(Object.entries(CS4130_EXPECTED))("%s", (key, [mid, pre, preBase]) => {
    expect(eval4130(key, "mid").headlineGrade).toBe(mid);
    expect(eval4130(key, "prefinal").headlineGrade).toBe(pre);
    expect(eval4130(key, "prefinal", { projectionMode: "base_only" }).headlineGrade).toBe(preBase);
    expect(eval4130(key, "prefinal").unknownSlugs).toEqual([]);
  });

  test("pre-final grades are locked in for everyone but Lena, whose oral check is still open", () => {
    for (const [key, [, pre]] of Object.entries(CS4130_EXPECTED)) {
      const ev = eval4130(key, "prefinal");
      expect(ev.earnedGrade).toBe(key === "lena" ? "C+" : pre);
    }
  });

  test("Week 9: nothing is guaranteed yet", () => {
    expect(eval4130("ava", "mid").earnedGrade).toBe("F");
  });

  test("Ava: Distinction through the project, every tier locked in", () => {
    const ev = eval4130("ava", "prefinal");
    expect(ev.tiers.every((t) => t.status === "locked_in")).toBe(true);
    expect(tier(ev, "A").isHeadline).toBe(true);
    expect(ev.triageFlags).toMatchObject({ hasUnmet: false, needsFollowup: false, bonusDependent: false });
  });

  test("Ben: a Distinction exam counts as one Credit item and two Distinction units", () => {
    const ev = eval4130("ben", "prefinal");
    const a = tier(ev, "A");
    expect(a.requirements.map((r) => [r.label, r.current])).toEqual([
      ["Pass requirements unmet", 0],
      ["Credit items", 3],
      ["Distinction units", 4]
    ]);
  });

  test("earned thresholds display the measure and its minimum as an inequality", () => {
    expect(texts(tier(eval4130("ava", "prefinal"), "B+"))).toContain("✓ Credit items: 3 ≥ 2");
    expect(texts(tier(eval4130("lena", "prefinal"), "A"))).toContain("✓ Distinction units: 5 ≥ 4");
  });

  test("Ben in Week 9: Distinction needs the exam or every project item", () => {
    const ev = eval4130("ben", "mid");
    const dist = tier(ev, "A").requirements.find((r) => r.label === "Distinction units")!;
    expect(dist.best).toBe(7);
    expect(dist.prescription.text).toMatch(/Final exam \(paper\) at Distinction or better counts \+2/);
  });

  test("Eli in Week 9: missed the M1 Credit item, so A- requires the Credit exam", () => {
    const ev = eval4130("eli", "mid");
    const credit = tier(ev, "A-").requirements.find((r) => r.label === "Credit items")!;
    expect(credit.best).toBe(3);
    expect(credit.prescription.tone).toBe("warning");
    expect(credit.prescription.text).toContain("every remaining item");
    expect(credit.prescription.text).toContain("Final exam (paper) at Credit or better");
  });

  test("Gabe in Week 9: the D3 manifest already fails, so B and above are out", () => {
    const ev = eval4130("gabe", "mid");
    expect(["A", "A-", "B+", "B"].map((g) => tier(ev, g).status)).toEqual([
      "unreachable",
      "unreachable",
      "unreachable",
      "unreachable"
    ]);
    expect(texts(tier(ev, "B"))[0]).toBe("✗ Pass requirements unmet: 1 already (max 0): Assurance manifest");
    expect(tier(ev, "C+").status).toBe("reachable");
  });

  test("Gabe pre-final: the manifest and the memos count once each", () => {
    const ev = eval4130("gabe", "prefinal");
    expect(tier(ev, "C").requirements[0].current).toBe(3);
  });

  test("Hana in Week 9: two unmet already, zero margin for C+", () => {
    const ev = eval4130("hana", "mid");
    expect(ev.headlineGrade).toBe("C+");
    const cPlus = tier(ev, "C+");
    expect(cPlus.prescriptions[0]).toMatchObject({ tone: "warning" });
    expect(cPlus.prescriptions[0].text).toMatch(
      /^Pass requirements unmet: clear all \d+ remaining \(2 already, 0 margin\)$/
    );
    expect(ev.triageFlags.needsFollowup).toBe(true);
  });

  test("Ivan: nine Pass requirements unmet is below every tier", () => {
    const ev = eval4130("ivan", "prefinal");
    expect(ev.tiers.every((t) => t.status === "unreachable")).toBe(true);
    expect(ev.triageFlags.hasUnmet).toBe(true);
    expect(ev.triageFlags.topUnreachable).toBe(true);
  });

  test("Jules: the oral check earned lifts the exam to Pass, so B+ depends on it", () => {
    const ev = eval4130("jules", "prefinal");
    const oral = ev.modifiers.find((m) => m.id === "oral-check")!;
    expect(oral).toMatchObject({ state: "earned", applied: true, applicable: true, eligible: true });
    expect(ev.baseHeadlineGrade).toBe("C+");
    expect(ev.triageFlags.bonusDependent).toBe(true);
    expect(tier(ev, "B+")).toMatchObject({ status: "locked_in" });
    expect(ev.triageFlags.rescueEligible).toBe(false);
  });

  test("Kai pre-final: six sessions missed caps a Distinction project at B", () => {
    const ev = eval4130("kai", "prefinal");
    expect(ev.headlineGrade).toBe("B");
    expect(ev.baseHeadlineGrade).toBe("B");
    expect(ev.earnedPreCapGrade).toBe("A");
    expect(ev.triageFlags.capped).toBe(true);
    expect(ev.triageFlags.hasUnmet).toBe(true);
    expect(ev.triageFlags.topUnreachable).toBe(true);
    const a = tier(ev, "A");
    expect(a).toMatchObject({ status: "unreachable", blockedBy: "cap" });
    expect(texts(a)).toEqual(["✗ Attendance: capped at B (Sessions missed = 6)"]);
    expect(ev.modifiers.find((m) => m.id === "attendance-cap")).toMatchObject({ state: "forfeited", triggered: true });
  });

  test("Kai in Week 9: three missed, one more before the cap", () => {
    const ev = eval4130("kai", "mid");
    expect(ev.headlineGrade).toBe("A");
    expect(texts(tier(ev, "A"))).toContain("⚠ Attendance: 1 more before the B cap");
    expect(texts(tier(ev, "B")).some((t) => t.includes("cap"))).toBe(false);
    expect(ev.triageFlags.needsFollowup).toBe(true);
  });

  test("Lena pre-final: Below Pass exam, oral check available because no code walk is unmet", () => {
    const ev = eval4130("lena", "prefinal");
    expect(ev.headlineGrade).toBe("A");
    expect(ev.baseHeadlineGrade).toBe("C+");
    expect(ev.earnedGrade).toBe("C+");
    expect(ev.triageFlags).toMatchObject({
      rescueEligible: true,
      bonusDependent: true,
      topUnreachable: false,
      needsFollowup: true
    });
    const a = tier(ev, "A");
    expect(a).toMatchObject({ status: "reachable_via_modifier", via: ["oral-check"], isHeadline: true });
    expect(a.prescriptions[0]).toMatchObject({ tone: "bonus", modifier_id: "oral-check" });
    for (const [grade, max] of [
      ["C+", 2],
      ["C", 4],
      ["D", 6]
    ] as const) {
      expect(tier(ev, grade).status).toBe("locked_in");
      expect(texts(tier(ev, grade))).toContain(`✓ Pass requirements unmet: 1 ≤ ${max}`);
    }
  });

  test("Lena with the oral check forfeited falls to C+", () => {
    const ev = eval4130("lena", "prefinal", { modifierOverrides: { "oral-check": "forfeited" } });
    expect(ev.headlineGrade).toBe("C+");
    expect(tier(ev, "A").status).toBe("unreachable");
    expect(ev.triageFlags.bonusMissed).toBe(true);
    expect(ev.triageFlags.topUnreachable).toBe(true);
  });

  test("an unmet code walk makes the oral check ineligible", () => {
    const { columns, values } = cs4130Inputs("lena", "prefinal");
    const ev = evaluateGradingPolicy(createCS4130PolicyTemplate(), columns, { ...values, "walk-d3": 0 });
    expect(ev.modifiers.find((m) => m.id === "oral-check")).toMatchObject({ state: "available", eligible: false });
    expect(ev.triageFlags.rescueEligible).toBe(false);
    expect(ev.triageFlags.topUnreachable).toBe(true);
    expect(ev.headlineGrade).toBe("C+");
  });

  test("Mo: Distinction plus upstreamed work is still an A", () => {
    expect(eval4130("mo", "prefinal").headlineGrade).toBe("A");
  });

  test("Noor: a code walk at Needs follow-up is not unmet", () => {
    const ev = eval4130("noor", "prefinal");
    expect(tier(ev, "B").requirements[0].current).toBe(0);
  });

  test("Omar: a closed exam with no score is missing and fails its Pass requirement", () => {
    const ev = eval4130("omar", "prefinal");
    expect(ev.headlineGrade).toBe("C+");
    expect(ev.triageFlags.hasMissingClosed).toBe(true);
    expect(ev.triageFlags.hasUnmet).toBe(true);
    expect(tier(ev, "B").requirements[0].missingClosed).toEqual(["exam-paper"]);
  });

  test("Omar while the exam is still open: B, with the exam as the one remaining Pass requirement", () => {
    const { columns, values } = cs4130Inputs("omar", "prefinal", { examOpen: true });
    const ev = evaluateGradingPolicy(createCS4130PolicyTemplate(), columns, values);
    expect(ev.headlineGrade).toBe("B");
    expect(ev.triageFlags.hasMissingClosed).toBe(false);
    expect(tier(ev, "B").prescriptions[0]).toMatchObject({
      tone: "info",
      text: "Pass requirements unmet: 0 so far (1 upcoming)"
    });
    expect(ev.earnedGrade).toBe("C+");
  });
});

// =============================================================================================
// CS 2000: all 6 personas, Week 9 and pre-final
// =============================================================================================

// [headline, baseHeadlineGrade] for Week 9 and pre-final, matching the prototype's "with bonuses"
// and "base" ceilings.
const CS2000_EXPECTED: Record<string, { mid: [string, string]; prefinal: [string, string] }> = {
  devon: { mid: ["A", "A-"], prefinal: ["A", "A-"] },
  maya: { mid: ["A", "A"], prefinal: ["A", "A-"] },
  priya: { mid: ["A", "A"], prefinal: ["B+", "B+"] },
  chloe: { mid: ["A", "A"], prefinal: ["A", "B"] },
  samir: { mid: ["A", "A"], prefinal: ["A", "A"] },
  lucas: { mid: ["A-", "A-"], prefinal: ["B", "B"] }
};

describe("CS 2000 personas", () => {
  test.each(Object.entries(CS2000_EXPECTED))("%s", (key, expected) => {
    for (const phase of ["mid", "prefinal"] as const) {
      const ev = eval2000(key, phase);
      expect([phase, ev.headlineGrade, ev.baseHeadlineGrade]).toEqual([phase, ...expected[phase]]);
      expect(ev.unknownSlugs).toEqual([]);
    }
  });

  test("Devon in Week 9: the 35% pairing no-show caps pairing at 70.7%, so A relies on the bonus", () => {
    const ev = eval2000("devon", "mid");
    expect(ev.triageFlags.topUnreachable).toBe(false);
    expect(ev.triageFlags.bonusDependent).toBe(true);
    const a = tier(ev, "A");
    expect(a.status).toBe("reachable_via_modifier");
    expect(a.via).toEqual(["reflections"]);
    expect(a.prescriptions[0]).toMatchObject({ tone: "bonus", text: "✦ Via Reflections bonus: A- lifted to A" });
    expect(a.prescriptions).toContainEqual(
      expect.objectContaining({ tone: "info", text: "Skills at Not yet: 0 so far (5 upcoming)" })
    );
    // A's own pairing requirement, from the base evaluation of A-'s neighbour:
    const pairingForA = evaluateGradingPolicy(
      CS2000_POLICY,
      cs2000Inputs("devon", "mid").columns,
      cs2000Inputs("devon", "mid").values,
      {
        now: NOW.mid,
        projectionMode: "base_only"
      }
    );
    expect(tier(pairingForA, "A").status).toBe("unreachable");
    expect(pairingForA.triageFlags.topUnreachable).toBe(true);
    expect(texts(tier(pairingForA, "A"))).toContain("✗ Pairing: max 70.7% (need 80%)");
    // A- needs 99% on the last pairing.
    expect(texts(tier(ev, "A-"))).toContain("Pairing: need 99% on the 1 remaining item (for 70%)");
  });

  test("Devon pre-final: reflections earned lifts A- to A; forfeiting it flips A to unreachable", () => {
    const ev = eval2000("devon", "prefinal");
    expect(ev.headlineGrade).toBe("A");
    expect(ev.earnedGrade).toBe("A");
    expect(ev.triageFlags.bonusDependent).toBe(true);
    expect(ev.triageFlags.topUnreachable).toBe(false);
    expect(tier(ev, "A").status).toBe("locked_in");
    expect(texts(tier(ev, "A"))[0]).toBe("✦ Via Reflections bonus: A- lifted to A");

    const forfeited = eval2000("devon", "prefinal", { modifierOverrides: { reflections: "forfeited" } });
    expect(forfeited.headlineGrade).toBe("A-");
    expect(tier(forfeited, "A")).toMatchObject({ status: "unreachable", blockedBy: "requirements" });
    expect(texts(tier(forfeited, "A"))).toContain("✗ Pairing: max 70.3% (need 80%)");
    expect(forfeited.triageFlags.bonusMissed).toBe(true);
    expect(forfeited.triageFlags.topUnreachable).toBe(true);
    expect(forfeited.modifiers.find((m) => m.id === "reflections")).toMatchObject({ overridden: true, applied: false });
  });

  test("Maya pre-final: pairing tops out at 79.6% for A, and the available reflections bonus lifts A- to A", () => {
    const ev = eval2000("maya", "prefinal");
    expect(ev.headlineGrade).toBe("A");
    expect(eval2000("maya", "prefinal", { projectionMode: "base_only" }).headlineGrade).toBe("A-");
    expect(tier(ev, "A")).toMatchObject({ status: "reachable_via_modifier", via: ["reflections"] });
    const aMinus = tier(ev, "A-");
    expect(aMinus.retakesNeeded).toEqual({ "final-retakes": 2 });
    expect(texts(aMinus)).toContain("Final-day retakes: uses 2 of 3");
    const baseOnly = eval2000("maya", "prefinal", { modifierOverrides: { reflections: "forfeited" } });
    expect(texts(tier(baseOnly, "A"))).toContain("✗ Pairing: max 79.6% (need 80%)");
  });

  test("Priya pre-final: B+ takes all three final-day retakes", () => {
    const ev = eval2000("priya", "prefinal");
    const bPlus = tier(ev, "B+");
    expect(bPlus.retakesNeeded).toEqual({ "final-retakes": 3 });
    expect(texts(bPlus)).toContain("Final-day retakes: uses 3 of 3");
    expect(tier(ev, "A-")).toMatchObject({ status: "unreachable", blockedBy: "retake_budget" });
    expect(texts(tier(ev, "A-"))).toContain("✗ Final-day retakes: needs 6, only 3");
    expect(ev.modifiers.find((m) => m.id === "reflections")?.state).toBe("forfeited");
    expect(ev.triageFlags.bonusMissed).toBe(true);
  });

  test("Chloe pre-final: chats are the bottleneck; the lab partner bonus clears 70", () => {
    const ev = eval2000("chloe", "prefinal");
    const aMinus = tier(ev, "A-");
    expect(aMinus.status).toBe("reachable_via_modifier");
    expect(aMinus.via).toEqual(["lab-partner"]);
    const chats = aMinus.requirements.find((r) => r.label === "Assignment chats")!;
    expect(chats.current).toBeCloseTo(72.5, 5);
    const base = eval2000("chloe", "prefinal", { projectionMode: "base_only" });
    expect(base.headlineGrade).toBe("B+");
    expect(texts(tier(base, "A-"))).toContain("✗ Assignment chats: max 67.5% (need 70%)");
  });

  test("Chloe in Week 9: the drop-2 chat average says what is needed on the remaining four", () => {
    const ev = eval2000("chloe", "mid", { projectionMode: "base_only" });
    const chats = tier(ev, "A").requirements.find((r) => r.label === "Assignment chats")!;
    // [100, 0, 50, 55, 60, 45] + four at x, drop the two lowest (0 and 45): (100+50+55+60+4x)/8 >= 80
    expect(chats.minNeededPct).toBe(94);
    expect(chats.prescription.text).toBe("Assignment chats: need 94% on each of 4 remaining (for 80%)");
  });

  test("Samir: cruising, everything locked in at A", () => {
    const ev = eval2000("samir", "prefinal");
    expect(ev.earnedGrade).toBe("A");
    expect(tier(ev, "A").status).toBe("locked_in");
  });

  test("Lucas pre-final: one retake lifts D+ to C+", () => {
    const ev = eval2000("lucas", "prefinal");
    expect(ev.earnedGrade).toBe("D+");
    expect(tier(ev, "D+").status).toBe("locked_in");
    expect(tier(ev, "C+")).toMatchObject({ status: "reachable", retakesNeeded: { "final-retakes": 1 } });
    expect(texts(tier(ev, "C+"))).toContain("Final-day retakes: uses 1 of 3");
    expect(tier(ev, "B").retakesNeeded).toEqual({ "final-retakes": 2 });
    expect(ev.headlineGrade).toBe("B");
  });

  test("before the retake budget binds, improvement is unlimited; once it binds, Lucas cannot reach A-", () => {
    const { columns, values } = cs2000Inputs("lucas", "mid");
    const before = evaluateGradingPolicy(CS2000_POLICY, columns, values, { now: NOW.mid });
    expect(before.headlineGrade).toBe("A-");
    expect(texts(tier(before, "A-")).some((t) => t.startsWith("Final-day retakes:"))).toBe(false);
    const after = evaluateGradingPolicy(CS2000_POLICY, columns, values, { now: NOW.prefinal });
    expect(tier(after, "A-")).toMatchObject({ status: "unreachable", blockedBy: "retake_budget" });
    expect(texts(tier(after, "A-"))).toContain("✗ Final-day retakes: needs 5, only 3");
  });

  test("the lab partner bonus never pushes the chat average past 100", () => {
    const ev = eval2000("samir", "prefinal");
    const chats = tier(ev, "A").requirements.find((r) => r.label === "Assignment chats")!;
    expect(chats.current).toBeLessThanOrEqual(100);
  });
});

// =============================================================================================
// CS 2100: thresholds, nearest-percent rounding, drop-1 lab, 2-attempt topics & lecture bump
// =============================================================================================

describe("CS 2100 threshold grading", () => {
  const policy = createCS2100PolicyTemplate();

  const makeColumns = (opts: {
    lockedHw?: number;
    lockedLabs?: number;
    lockedCodewalks?: number;
    lockedTopics?: number;
    lectureLocked?: boolean;
  }): GradingPolicyColumn[] => {
    const lockedHw = opts.lockedHw ?? 8;
    const lockedLabs = opts.lockedLabs ?? 10;
    const lockedCodewalks = opts.lockedCodewalks ?? 4;
    const lockedTopics = opts.lockedTopics ?? 8;
    return [
      ...Array.from({ length: 8 }, (_, i) => ({
        slug: `hw-${i + 1}`,
        name: `Homework ${i + 1}`,
        max_score: 100,
        is_locked: i < lockedHw
      })),
      ...Array.from({ length: 10 }, (_, i) => ({
        slug: `lab-${i + 1}`,
        name: `Lab ${i + 1}`,
        max_score: 100,
        is_locked: i < lockedLabs
      })),
      ...Array.from({ length: 4 }, (_, i) => ({
        slug: `codewalk-${i + 1}`,
        name: `Codewalk ${i + 1}`,
        max_score: 100,
        is_locked: i < lockedCodewalks
      })),
      ...Array.from({ length: 8 }, (_, i) => ({
        slug: `topic-${i + 1}`,
        name: `Exam Topic ${i + 1}`,
        max_score: 100,
        is_locked: i < lockedTopics
      })),
      {
        slug: "lecture-activities",
        name: "Lecture activities",
        max_score: 100,
        is_locked: opts.lectureLocked ?? true
      }
    ];
  };

  const fillScores = (opts: {
    hw: (number | null)[];
    labs: (number | null)[];
    codewalks: (number | null)[];
    topics: (number | null)[];
    lecture: number | null;
  }): Record<string, number | null> => {
    const out: Record<string, number | null> = { "lecture-activities": opts.lecture };
    opts.hw.forEach((v, i) => (out[`hw-${i + 1}`] = v));
    opts.labs.forEach((v, i) => (out[`lab-${i + 1}`] = v));
    opts.codewalks.forEach((v, i) => (out[`codewalk-${i + 1}`] = v));
    opts.topics.forEach((v, i) => (out[`topic-${i + 1}`] = v));
    return out;
  };

  test("syllabus example: 72% coursework + 85% exam topics gives B; 75% lecture activities bumps B to B+", () => {
    const cols = makeColumns({});
    const vals = fillScores({
      hw: Array(8).fill(72),
      labs: [0, ...Array(9).fill(72)], // lowest lab (0) dropped -> 72%
      codewalks: Array(4).fill(72),
      topics: Array(8).fill(85),
      lecture: 75
    });
    const ev = evaluateGradingPolicy(policy, cols, vals);
    expect(ev.baseHeadlineGrade).toBe("B");
    expect(ev.headlineGrade).toBe("B+");
    expect(ev.earnedGrade).toBe("B+");
    expect(ev.triageFlags.bonusDependent).toBe(true);
    expect(ev.modifiers[0]).toMatchObject({ id: "lecture-activity-bump", state: "earned", applied: true });
    expect(texts(tier(ev, "B+"))[0]).toBe("✦ Via Lecture activity bump: B lifted to B+");
  });

  test("nearest-percent rounding: 79.5% rounds up to 80% (A), while 79.2% rounds down to 79% (A-)", () => {
    const cols = makeColumns({});
    // 79.5% average: four 79s and four 80s -> rounds to 80%
    const up = evaluateGradingPolicy(
      policy,
      cols,
      fillScores({
        hw: [79, 79, 79, 79, 80, 80, 80, 80],
        labs: [0, 80, 80, 80, 80, 80, 80, 80, 80, 80],
        codewalks: [80, 80, 80, 80],
        topics: [92, 93, 93, 93, 93, 93, 93, 93], // 92.875% -> rounds to 93%
        lecture: 60
      })
    );
    expect(up.baseHeadlineGrade).toBe("A");
    expect(up.headlineGrade).toBe("A");
    expect(up.modifiers[0].state).toBe("forfeited");

    // 79.25% average: six 79s and two 80s -> rounds to 79% (fails 80% for A, passes 76% for A-)
    const down = evaluateGradingPolicy(
      policy,
      cols,
      fillScores({
        hw: [79, 79, 79, 79, 79, 79, 80, 80],
        labs: [0, 80, 80, 80, 80, 80, 80, 80, 80, 80],
        codewalks: [80, 80, 80, 80],
        topics: [93, 93, 93, 93, 93, 93, 93, 93],
        lecture: 60
      })
    );
    expect(down.baseHeadlineGrade).toBe("A-");
    expect(down.headlineGrade).toBe("A-");
    expect(texts(tier(down, "A"))).toContain("✗ Homework: max 79% (need 80%)");
  });

  test("failing grade (F) is never bumped by lecture activities, even at 100%", () => {
    const cols = makeColumns({});
    const ev = evaluateGradingPolicy(
      policy,
      cols,
      fillScores({
        hw: Array(8).fill(95),
        labs: Array(10).fill(95),
        codewalks: Array(4).fill(95),
        topics: Array(8).fill(55), // below 60% minimum for D-
        lecture: 100
      })
    );
    expect(ev.baseHeadlineGrade).toBe("F");
    expect(ev.headlineGrade).toBe("F");
    expect(ev.earnedGrade).toBe("F");
    expect(ev.triageFlags.bonusDependent).toBe(false);
    expect(ev.modifiers[0]).toMatchObject({ state: "earned", applied: true });
  });

  test("lecture activity bump rounds to nearest percent and stays available while open below 70%", () => {
    const openCols = makeColumns({ lectureLocked: false });
    const baseScores = {
      hw: Array(8).fill(72),
      labs: Array(10).fill(72),
      codewalks: Array(4).fill(72),
      topics: Array(8).fill(85)
    };
    // 69.5% rounds to 70% -> earned!
    const roundedUp = evaluateGradingPolicy(policy, openCols, fillScores({ ...baseScores, lecture: 69.5 }));
    expect(roundedUp.modifiers[0].state).toBe("earned");
    expect(roundedUp.headlineGrade).toBe("B+");
    expect(roundedUp.earnedGrade).toBe("B+");

    // 62% while still open -> available (not forfeited); assumed raises B to B+, earned stays B.
    const openBelow = evaluateGradingPolicy(policy, openCols, fillScores({ ...baseScores, lecture: 62 }));
    expect(openBelow.modifiers[0].state).toBe("available");
    expect(openBelow.headlineGrade).toBe("B+");
    expect(openBelow.earnedGrade).toBe("B");

    // 69.4% once locked -> rounds to 69% -> forfeited.
    const lockedBelow = evaluateGradingPolicy(
      policy,
      makeColumns({ lectureLocked: true }),
      fillScores({ ...baseScores, lecture: 69.4 })
    );
    expect(lockedBelow.modifiers[0].state).toBe("forfeited");
    expect(lockedBelow.headlineGrade).toBe("B");
  });

  test("two-attempt exam topics keep Attempt 1 as floor while open, and already-100% topics are not counted as remaining", () => {
    // Topics 1-4 locked after second attempt; topics 5-6 have Attempt 1 scored (topic 5 is already 100%,
    // topic 6 is 70% and can improve on Attempt 2); topics 7-8 are upcoming.
    const cols = makeColumns({ lockedHw: 6, lockedLabs: 7, lockedCodewalks: 3, lockedTopics: 4, lectureLocked: false });
    const ev = evaluateGradingPolicy(
      policy,
      cols,
      fillScores({
        hw: [88, 90, 85, 82, 86, 84, null, null],
        labs: [0, 90, 88, 92, 85, 90, 95, null, null, null],
        codewalks: [85, 88, 90, null],
        topics: [95, 92, 90, 88, 100, 70, null, null],
        lecture: 78
      })
    );
    expect(ev.headlineGrade).toBe("A");
    expect(ev.baseHeadlineGrade).toBe("A");
    const examReq = tier(ev, "A").requirements.find((r) => r.label === "Exam topics")!;
    // Worst case keeps topic-5=100, topic-6=70 (Attempt 1 cannot drop!), topics 7-8=0 -> (95+92+90+88+100+70)/8 = 66.875 -> 67%
    expect(examReq.worst).toBe(67);
    // Only 3 topics still need work (topic-6 at 70%, topic-7 upcoming, topic-8 upcoming); topic-5 at 100% is excluded!
    expect(examReq.prescription.text).toContain("each of 3 remaining");
    expect(examReq.minNeededPct).toBe(92); // (95+92+90+88+100+92+92+92)/8 = 92.625 -> rounds to 93%
  });
});

// =============================================================================================
// Item states
// =============================================================================================

describe("item states", () => {
  const policy: GradebookGradingPolicyV1 = {
    version: 1,
    bonus_projection_mode: "assume_available",
    modifiers: [],
    tiers: [
      {
        grade: "Pass",
        requirements: [
          { kind: "count_at_least", label: "Met", targets: ["q-*"], threshold: { op: ">=", value: 1 }, min_count: 2 }
        ]
      }
    ]
  };
  const cols = (locked: boolean[]): GradingPolicyColumn[] =>
    locked.map((l, i) => ({ slug: `q-${i + 1}`, name: `Q${i + 1}`, max_score: 1, is_locked: l }));

  test("upcoming items can still be met; missing ones cannot", () => {
    expect(evaluateGradingPolicy(policy, cols([true, false]), { "q-1": 1, "q-2": null }).headlineGrade).toBe("Pass");
    const ev = evaluateGradingPolicy(policy, cols([true, true]), { "q-1": 1, "q-2": null });
    expect(ev.headlineGrade).toBe("F");
    expect(ev.triageFlags.hasMissingClosed).toBe(true);
  });

  test("is_missing counts as missing even on an open column", () => {
    const ev = evaluateGradingPolicy(policy, cols([true, false]), {
      "q-1": 1,
      "q-2": { score: null, is_missing: true }
    });
    expect(ev.headlineGrade).toBe("F");
  });

  test("an improvable item counts at its current score at worst and can still be improved", () => {
    const ev = evaluateGradingPolicy(policy, cols([true, false]), { "q-1": 1, "q-2": 0 });
    expect(ev.headlineGrade).toBe("Pass");
    expect(ev.earnedGrade).toBe("F");
    expect(tier(ev, "Pass").status).toBe("reachable");
  });

  test("an unknown slug is reported, not silently treated as a column", () => {
    const ev = evaluateGradingPolicy(
      {
        ...policy,
        tiers: [{ grade: "Pass", requirements: [{ ...policy.tiers[0].requirements[0], targets: ["quiz-1"] } as never] }]
      },
      cols([true]),
      { "q-1": 1 }
    );
    expect(ev.unknownSlugs).toEqual(["quiz-1"]);
  });
});

describe("reachability and guaranteed grades", () => {
  function policyFor(...requirements: GradebookRequirementV1[]): GradebookGradingPolicyV1 {
    return {
      version: 1,
      bonus_projection_mode: "assume_available",
      modifiers: [],
      tiers: [
        { grade: "A", requirements },
        { grade: "B", requirements: [] }
      ]
    };
  }
  const columns = (slugs: string[], max_score = 2) => slugs.map((slug) => ({ slug, max_score }));
  const meets = (targets: string[], min_count = 1): GradebookRequirementV1 => ({
    kind: "count_at_least",
    targets,
    min_count,
    threshold: { op: ">=", value: 2 },
    retake_budget_id: "retakes"
  });
  const unmet = (targets: string[], max_count = 0): GradebookRequirementV1 => ({
    kind: "count_at_most",
    targets,
    max_count,
    threshold: { op: "==", value: 0 },
    retake_budget_id: "retakes"
  });

  test("drop-lowest requires equal weights in validation and at runtime", () => {
    const average = {
      kind: "weighted_avg_at_least",
      min_pct: 85,
      drop_lowest: 1,
      items: [
        { slug: "q1", weight: 1 },
        { slug: "q2", weight: 1 },
        { slug: "q3", weight: 1 }
      ]
    } as const;
    const good = policyFor({ ...average, items: [...average.items] });
    const bad = policyFor({ ...average, items: [average.items[0], { slug: "q2", weight: 10 }, average.items[2]] });
    const values = { q1: 80, q2: 40 };
    const inputs = columns(["q1", "q2", "q3"], 100).map((c) => ({ ...c, is_locked: c.slug !== "q3" }));
    expect(parseGradingPolicy(bad)).toMatchObject({ ok: false, error: expect.stringContaining("equal weights") });
    expect(tier(evaluateGradingPolicy(bad, inputs, values), "A")).toMatchObject({ status: "unreachable" });
    expect(parseGradingPolicy(good).ok).toBe(true);
    expect(tier(evaluateGradingPolicy(good, inputs, values), "A").requirements[0]).toMatchObject({
      reachable: true,
      lockedIn: false,
      minNeededPct: 90,
      best: 90,
      worst: 60
    });
  });

  function budgetPolicy(...requirements: GradebookRequirementV1[]): GradebookGradingPolicyV1 {
    return {
      ...policyFor(...requirements),
      shared_retake_budgets: [{ id: "retakes", label: "Retakes", max_upgrades: 1, target_slugs: ["a", "b", "c"] }]
    };
  }

  test("requirements with disjoint failures charge both distinct upgrades", () => {
    const ev = evaluateGradingPolicy(budgetPolicy(meets(["a"]), unmet(["b"])), columns(["a", "b"]), { a: 1, b: 0 });
    expect(tier(ev, "A")).toMatchObject({
      status: "unreachable",
      blockedBy: "retake_budget",
      retakesNeeded: { retakes: 2 }
    });
  });

  test("one upgrade satisfies two overlapping failure groups and a Meets requirement", () => {
    const grouped = {
      ...unmet([]),
      shared_groups: [
        { label: "First group", slugs: ["a", "b"], fail_op: "==", fail_value: 0 },
        { label: "Second group", slugs: ["a", "c"], fail_op: "==", fail_value: 0 }
      ]
    } as GradebookRequirementV1;
    const ev = evaluateGradingPolicy(budgetPolicy(grouped, meets(["a", "b", "c"], 3)), columns(["a", "b", "c"]), {
      a: 0,
      b: 2,
      c: 2
    });
    expect(tier(ev, "A")).toMatchObject({ status: "reachable", retakesNeeded: { retakes: 1 } });
  });

  test("the search can select a shared upgrade even when two non-shared choices come first", () => {
    const ev = evaluateGradingPolicy(budgetPolicy(meets(["a", "c"]), meets(["b", "c"])), columns(["a", "b", "c"]), {
      a: 1,
      b: 1,
      c: 1
    });
    expect(tier(ev, "A")).toMatchObject({ status: "reachable", retakesNeeded: { retakes: 1 } });
  });

  test("an upcoming or improvable score can only count if its numeric or scale values meet the predicate", () => {
    const scale = { version: 1, entries: [{ value: 1, label: "One", tone: "neutral" }] };
    const ev = evaluateGradingPolicy(
      policyFor(meets(["a", "b", "c"])),
      [
        { slug: "a", max_score: 1 },
        { slug: "b", max_score: 1, scale },
        { slug: "c", max_score: 1 }
      ],
      { c: 0 }
    );
    expect(tier(ev, "A").requirements[0]).toMatchObject({ best: 0, reachable: false });
  });

  test.each([
    undefined,
    {
      version: 1,
      entries: [
        { value: 0, label: "Zero", tone: "neutral" },
        { value: 1, label: "One", tone: "info" },
        { value: 2, label: "Two", tone: "success" }
      ]
    }
  ])("weighted terms use one feasible score per column (%j)", (scale) => {
    const ev = evaluateGradingPolicy(
      policyFor({
        kind: "weighted_sum_at_least",
        terms: [
          { slug: "a", points: 1 },
          { slug: "a", points: 3, when: { op: "==", value: 1 } },
          { slug: "a", points: 2, when: { op: "==", value: 2 } },
          { slug: "a", points: 10, when: { op: ">=", value: 3 } }
        ],
        min_total: 4
      }),
      [{ slug: "a", max_score: 2, scale }],
      {}
    );
    expect(tier(ev, "A").requirements[0]).toMatchObject({ best: 3.5, reachable: false });
  });

  test("unavailable required evidence keeps the tier indeterminate even with an apparent passing score", () => {
    const ev = evaluateGradingPolicy(policyFor(unmet(["a", "staff-only"])), columns(["a"]), { a: 2, "staff-only": 0 });
    expect(ev.unknownSlugs).toEqual(["staff-only"]);
    expect(ev.earnedGrade).toBe("B");
    expect(tier(ev, "A")).toMatchObject({
      status: "indeterminate",
      requirements: [{ reachable: false, lockedIn: false, unknownSlugs: ["staff-only"] }]
    });
  });

  test("an open attendance cap limits the guaranteed letter when it could still trigger", () => {
    const { columns, values } = cs4130Inputs("ava", "prefinal");
    const capInputs = columns.map((col) => (col.slug === "sessions-missed" ? { ...col, is_locked: false } : col));
    const scores = { ...values, "sessions-missed": 4 };
    const ev = evaluateGradingPolicy(createCS4130PolicyTemplate(), capInputs, scores);
    expect(ev).toMatchObject({ headlineGrade: "A", earnedGrade: "B", earnedPreCapGrade: "A" });
    expect(tier(ev, "A").status).toBe("reachable");
    const unbounded = capInputs.map((col) => (col.slug === "sessions-missed" ? { ...col, max_score: null } : col));
    expect(evaluateGradingPolicy(createCS4130PolicyTemplate(), unbounded, scores).earnedGrade).toBe("B");
    const bounded = capInputs.map((col) => (col.slug === "sessions-missed" ? { ...col, max_score: 4 } : col));
    expect(evaluateGradingPolicy(createCS4130PolicyTemplate(), bounded, scores).earnedGrade).toBe("A");
  });

  test("earned rescues still check eligibility, and an excused code walk does not fail it", () => {
    const { columns, values } = cs4130Inputs("lena", "prefinal");
    const scores = { ...values, "exam-oral": 1, "walk-d3": 0 };
    const policy = createCS4130PolicyTemplate();
    const ev = evaluateGradingPolicy(policy, columns, scores);
    expect(ev).toMatchObject({ headlineGrade: "C+", earnedGrade: "C+" });
    expect(ev.modifiers[0]).toMatchObject({ state: "earned", eligible: false, applied: false });
    const excused = evaluateGradingPolicy(policy, columns, { ...scores, "walk-d3": { score: 0, is_excused: true } });
    expect(excused).toMatchObject({ headlineGrade: "A", earnedGrade: "A" });
    expect(excused.modifiers[0]).toMatchObject({ eligible: true, applied: true });
  });

  test("all four requirement kinds exclude excused scores and excused missing flags", () => {
    const policy = policyFor(
      meets(["a", "b"]),
      unmet(["c"]),
      {
        kind: "weighted_avg_at_least",
        items: [
          { slug: "a", weight: 1 },
          { slug: "c", weight: 1 }
        ],
        min_pct: 100
      },
      {
        kind: "weighted_sum_at_least",
        terms: [
          { slug: "a", points: 1 },
          { slug: "b", points: 10 }
        ],
        min_total: 1
      }
    );
    const ev = evaluateGradingPolicy(
      policy,
      columns(["a", "b", "c"]).map((col) => ({ ...col, is_locked: true })),
      {
        a: 2,
        b: { score: 2, is_excused: true },
        c: { score: 0, is_missing: true, is_excused: true }
      }
    );
    expect(tier(ev, "A").requirements.map(({ current, best, lockedIn }) => [current, best, lockedIn])).toEqual([
      [1, 1, true],
      [0, 0, true],
      [100, 100, true],
      [1, 1, true]
    ]);
    expect(ev.triageFlags.hasMissingClosed).toBe(false);
  });

  test("a recorded failure with a free fix describes the fix instead of a negative margin", () => {
    const ev = evaluateGradingPolicy(policyFor(unmet(["a", "b"])), columns(["a", "b"]), { a: 0 });
    expect(texts(tier(ev, "A"))[0]).toBe("Unmet: 1 now (max 0); improve 1 item: a");
  });

  test("a locked average distinguishes its floor from the current average", () => {
    const ev = evaluateGradingPolicy(
      policyFor({
        kind: "weighted_avg_at_least",
        items: [
          { slug: "a", weight: 5 },
          { slug: "b", weight: 2 }
        ],
        min_pct: 70
      }),
      columns(["a", "b"], 100),
      { a: 100 }
    );
    expect(tier(ev, "A").requirements[0]).toMatchObject({ current: 100, worst: (100 * 5) / 7 });
    expect(texts(tier(ev, "A"))).toContain("✓ Average: floor 71.4% ≥ 70%");
  });

  test("a step's maximum grade never demotes a letter lifted by an earlier step", () => {
    const policy = policyFor(meets(["a"]));
    policy.tiers.push({ grade: "C", requirements: [] });
    policy.modifiers = [
      { id: "first", kind: "bonus_step", label: "First", source_column_slug: "one", steps: 2, earned_value: 1 },
      {
        id: "second",
        kind: "bonus_step",
        label: "Second",
        source_column_slug: "two",
        steps: 1,
        max_grade: "B",
        earned_value: 1
      }
    ];
    policy.tiers[1].requirements = [meets(["a"])];
    const cols = columns(["a", "one", "two"]).map((c) => (c.slug === "a" ? c : { ...c, is_locked: true }));
    const ev = evaluateGradingPolicy(policy, cols, { a: 0, one: 1, two: 1 });
    expect(ev).toMatchObject({ headlineGrade: "A", earnedGrade: "A" });
    expect(tier(ev, "A").requirements).toEqual([]);
  });

  test.each([0, -1])("a dimension bonus must have a positive delta (received %s)", (delta) => {
    const policy = policyFor({
      kind: "weighted_sum_at_least",
      terms: [{ slug: "a", points: 1 }],
      min_total: 1,
      dimension_id: "points"
    });
    policy.modifiers = [
      {
        id: "bonus",
        kind: "bonus_dimension",
        label: "Bonus",
        source_column_slug: "b",
        target_dimension_id: "points",
        delta,
        earned_value: 1
      }
    ];
    expect(parseGradingPolicy(policy).ok).toBe(false);
  });

  test("modifier ID 'constructor' does not read inherited properties from empty modifierOverrides", () => {
    const policy = policyFor(meets(["a"]));
    policy.tiers.push({ grade: "C", requirements: [] });
    policy.tiers[1].requirements = [meets(["a"])];
    policy.modifiers = [
      { id: "constructor", kind: "bonus_step", label: "Bonus", source_column_slug: "b", steps: 1, earned_value: 1 }
    ];
    const ev = evaluateGradingPolicy(
      policy,
      [
        { slug: "a", name: "A", max_score: 2, is_locked: true },
        { slug: "b", name: "B", max_score: 1, is_locked: true }
      ],
      { a: 0, b: 1 },
      { modifierOverrides: {} }
    );
    expect(ev.modifiers[0]).toMatchObject({ id: "constructor", state: "earned", overridden: false, applied: true });
    expect(ev.headlineGrade).toBe("B");
  });

  test("inferScaleFromRenderExpression returns null for non-descending customLabel breakpoints", () => {
    expect(inferScaleFromRenderExpression('customLabel(score, [70, "C"; 80, "B"])')).toBeNull();
    expect(inferScaleFromRenderExpression('customLabel(score, [80, "B"; 80, "B2"])')).toBeNull();
    expect(inferScaleFromRenderExpression('customLabel(score, [80, "B"; 70, "C"])')).not.toBeNull();
  });

  test("count_at_most never assumes a retake can lower an open item's score", () => {
    const policy = policyFor({
      kind: "count_at_most",
      label: "High flags",
      targets: ["a"],
      threshold: { op: ">=", value: 75 },
      max_count: 0
    });
    const cols: GradingPolicyColumn[] = [{ slug: "a", name: "A", max_score: 100, is_locked: false }];
    // Already 80 (>= 75): cannot retake downward to 0.
    expect(evaluateGradingPolicy(policy, cols, { a: 80 }).headlineGrade).toBe("B");

    const lowFail = policyFor({
      kind: "count_at_most",
      label: "Low scores",
      targets: ["a"],
      threshold: { op: "<=", value: 75 },
      max_count: 0
    });
    // Currently 60 (<= 75): can improve upward to 100.
    expect(evaluateGradingPolicy(lowFail, cols, { a: 60 }).headlineGrade).toBe("A");
  });

  test("overlapping requirements on one open item require a common score assignment", () => {
    const impossible: GradebookGradingPolicyV1 = {
      version: 1,
      bonus_projection_mode: "assume_available",
      modifiers: [],
      tiers: [
        {
          grade: "A",
          requirements: [
            { kind: "count_at_least", targets: ["a"], threshold: { op: "==", value: 1 }, min_count: 1 },
            { kind: "count_at_least", targets: ["a"], threshold: { op: "==", value: 2 }, min_count: 1 }
          ]
        },
        { grade: "B", requirements: [] }
      ]
    };
    const cols: GradingPolicyColumn[] = [{ slug: "a", name: "A", max_score: 2, is_locked: false }];
    expect(evaluateGradingPolicy(impossible, cols, { a: null }).headlineGrade).toBe("B");

    const compatible: GradebookGradingPolicyV1 = {
      ...impossible,
      tiers: [
        {
          grade: "A",
          requirements: [
            { kind: "count_at_least", targets: ["a"], threshold: { op: ">=", value: 1 }, min_count: 1 },
            { kind: "count_at_least", targets: ["a"], threshold: { op: "==", value: 2 }, min_count: 1 }
          ]
        },
        { grade: "B", requirements: [] }
      ]
    };
    expect(evaluateGradingPolicy(compatible, cols, { a: null }).headlineGrade).toBe("A");

    // 12 open items (4096 combinations) with compatible `== 0` and `>= 0`: O(N) shared-candidate fast path succeeds.
    const twelveCols: GradingPolicyColumn[] = Array.from({ length: 12 }, (_, i) => ({
      slug: `q-${i + 1}`,
      name: `Q${i + 1}`,
      max_score: 1,
      is_locked: false
    }));
    const twelveCompatible: GradebookGradingPolicyV1 = {
      version: 1,
      bonus_projection_mode: "assume_available",
      modifiers: [],
      tiers: [
        {
          grade: "A",
          requirements: [
            { kind: "count_at_least", targets: ["q-*"], threshold: { op: "==", value: 0 }, min_count: 12 },
            { kind: "count_at_least", targets: ["q-*"], threshold: { op: ">=", value: 0 }, min_count: 12 }
          ]
        },
        { grade: "B", requirements: [] }
      ]
    };
    expect(evaluateGradingPolicy(twelveCompatible, twelveCols, {}).headlineGrade).toBe("A");

    // 12 open items needing >= 6 `== 0` and >= 6 `== 1`: search exceeds 2,048 combinations and stays indeterminate
    // without falsely claiming base top is unreachable or reporting B as the definitive best reachable grade.
    const twelveSplit: GradebookGradingPolicyV1 = {
      version: 1,
      bonus_projection_mode: "assume_available",
      modifiers: [],
      tiers: [
        {
          grade: "A",
          requirements: [
            { kind: "count_at_least", targets: ["q-*"], threshold: { op: "==", value: 0 }, min_count: 6 },
            { kind: "count_at_least", targets: ["q-*"], threshold: { op: "==", value: 1 }, min_count: 6 }
          ]
        },
        { grade: "B", requirements: [] }
      ]
    };
    const splitEv = evaluateGradingPolicy(twelveSplit, twelveCols, {});
    expect(tier(splitEv, "A").status).toBe("indeterminate");
    expect(splitEv.headlineGrade).toBe("B");
    expect(splitEv.headlineIndeterminate).toBe(true);
    expect(splitEv.indeterminateAboveHeadline).toEqual(["A"]);
    expect(splitEv.triageFlags.topUnreachable).toBe(false);
    expect(splitEv.triageFlags.hasIndeterminate).toBe(true);

    // Unscaled numeric item [0, 1] with count_at_most prohibiting == 0 and == 1: 0.5 satisfies both.
    const interiorPolicy: GradebookGradingPolicyV1 = {
      version: 1,
      bonus_projection_mode: "assume_available",
      modifiers: [],
      tiers: [
        {
          grade: "A",
          requirements: [
            { kind: "count_at_most", targets: ["a"], threshold: { op: "==", value: 0 }, max_count: 0 },
            { kind: "count_at_most", targets: ["a"], threshold: { op: "==", value: 1 }, max_count: 0 }
          ]
        },
        { grade: "B", requirements: [] }
      ]
    };
    const unscaledCol: GradingPolicyColumn[] = [{ slug: "a", name: "Item A", max_score: 1, is_locked: false }];
    expect(evaluateGradingPolicy(interiorPolicy, unscaledCol, { a: null }).headlineGrade).toBe("A");
    // Discrete binary scale [0, 1] has no 0.5 value, so prohibiting both 0 and 1 remains impossible.
    const binaryScale = {
      version: 1 as const,
      entries: [
        { value: 0, label: "No", short_label: "N", tone: "danger" as const },
        { value: 1, label: "Yes", short_label: "Y", tone: "success" as const }
      ]
    };
    const discreteCol: GradingPolicyColumn[] = [
      { slug: "a", name: "Item A", max_score: 1, is_locked: false, scale: binaryScale }
    ];
    expect(evaluateGradingPolicy(interiorPolicy, discreteCol, { a: null }).headlineGrade).toBe("B");
  });

  test("a blank open bonus source whose max_score cannot reach its threshold is forfeited", () => {
    const policy: GradebookGradingPolicyV1 = {
      version: 1,
      bonus_projection_mode: "assume_available",
      modifiers: [
        {
          id: "bump",
          kind: "bonus_step",
          label: "Lecture bump",
          source_column_slug: "lec",
          steps: 1,
          earned_op: ">=",
          earned_value: 70
        }
      ],
      tiers: [
        { grade: "A", requirements: [meets(["a"])] },
        { grade: "B", requirements: [] }
      ]
    };
    const unreachableSource: GradingPolicyColumn[] = [
      { slug: "a", name: "A", max_score: 1, is_locked: true },
      { slug: "lec", name: "Lecture", max_score: 60, is_locked: false }
    ];
    const evLow = evaluateGradingPolicy(policy, unreachableSource, { a: 0, lec: null });
    expect(evLow.modifiers[0].state).toBe("forfeited");
    expect(evLow.headlineGrade).toBe("B");

    const reachableSource: GradingPolicyColumn[] = [
      { slug: "a", name: "A", max_score: 1, is_locked: true },
      { slug: "lec", name: "Lecture", max_score: 100, is_locked: false }
    ];
    const evOk = evaluateGradingPolicy(policy, reachableSource, { a: 0, lec: null });
    expect(evOk.modifiers[0].state).toBe("available");
    expect(evOk.headlineGrade).toBe("A");
  });

  test("earned floor does not guarantee a rescue whose watched open column can still fail", () => {
    const policy: GradebookGradingPolicyV1 = {
      version: 1,
      bonus_projection_mode: "assume_available",
      modifiers: [
        {
          id: "oral",
          kind: "rescue",
          label: "Oral check",
          source_column_slug: "oral",
          target_slug: "exam",
          lifts_from_op: "==",
          lifts_from_value: 0,
          lifts_to_value: 1,
          earned_value: 1,
          eligible_when: { no_unmet_slugs: ["walk"], fail_value: 0 }
        }
      ],
      tiers: [
        {
          grade: "A",
          requirements: [{ kind: "count_at_least", targets: ["exam"], threshold: { op: ">=", value: 1 }, min_count: 1 }]
        },
        { grade: "B", requirements: [] }
      ]
    };
    const cols: GradingPolicyColumn[] = [
      { slug: "exam", name: "Exam", max_score: 1, is_locked: true },
      { slug: "oral", name: "Oral", max_score: 1, is_locked: true },
      { slug: "walk", name: "Walk", max_score: 2, is_locked: false }
    ];
    // Walk is still blank & open (can fail with 0): projection keeps A, guaranteed floor drops to B.
    const openWalk = evaluateGradingPolicy(policy, cols, { exam: 0, oral: 1, walk: null });
    expect(openWalk.headlineGrade).toBe("A");
    expect(openWalk.earnedGrade).toBe("B");

    // Once walk is scored above fail_value (cannot drop): guaranteed floor is A.
    const passedWalk = evaluateGradingPolicy(policy, cols, { exam: 0, oral: 1, walk: 2 });
    expect(passedWalk.earnedGrade).toBe("A");
  });

  test("a cap tier reached via a higher satisfied tier is not marked unreachable", () => {
    const policy: GradebookGradingPolicyV1 = {
      version: 1,
      bonus_projection_mode: "assume_available",
      modifiers: [
        {
          id: "cap",
          kind: "cap",
          label: "Attendance",
          source_column_slug: "absences",
          max_grade: "B",
          threshold_op: ">",
          threshold_value: 4
        }
      ],
      tiers: [
        { grade: "A", requirements: [meets(["a"])] },
        { grade: "B", requirements: [meets(["b"])] },
        { grade: "C", requirements: [] }
      ]
    };
    const cols: GradingPolicyColumn[] = [
      { slug: "a", name: "A", max_score: 2, is_locked: true },
      { slug: "b", name: "B", max_score: 2, is_locked: true },
      { slug: "absences", name: "Absences", max_score: 10, is_locked: true }
    ];
    // Satisfies A directly, fails B's separate requirement, and triggers the B cap -> headline & earned B.
    const ev = evaluateGradingPolicy(policy, cols, { a: 2, b: 0, absences: 6 });
    expect(ev.headlineGrade).toBe("B");
    expect(ev.earnedGrade).toBe("B");
    expect(tier(ev, "A")).toMatchObject({ status: "unreachable", blockedBy: "cap" });
    expect(tier(ev, "B")).toMatchObject({ status: "locked_in", isHeadline: true });
    expect(texts(tier(ev, "B"))[0]).toContain("A capped at B");
  });

  test("bounded retake search preserves uncertainty on large overlapping triple budgets", () => {
    // 11 disjoint triples; each pair in a triple requires >= 1 upgrade (33 requirements, 2 options each).
    const cols: GradingPolicyColumn[] = [];
    const reqs: GradebookGradingPolicyV1["tiers"][number]["requirements"] = [];
    const values: Record<string, number> = {};
    for (let t = 0; t < 11; t++) {
      const a = `t${t}-a`;
      const b = `t${t}-b`;
      const c = `t${t}-c`;
      for (const slug of [a, b, c]) {
        cols.push({ slug, name: slug, max_score: 1, is_locked: false });
        values[slug] = 0;
      }
      for (const pair of [
        [a, b],
        [b, c],
        [a, c]
      ]) {
        reqs.push({
          kind: "count_at_least",
          targets: pair,
          threshold: { op: ">=", value: 1 },
          min_count: 1,
          retake_budget_id: "retakes"
        });
      }
    }
    const policy = (maxUpgrades: number): GradebookGradingPolicyV1 => ({
      version: 1,
      bonus_projection_mode: "assume_available",
      shared_retake_budgets: [{ id: "retakes", label: "Retakes", target_slugs: ["t*"], max_upgrades: maxUpgrades }],
      modifiers: [],
      tiers: [
        { grade: "A", requirements: reqs },
        { grade: "B", requirements: [] }
      ]
    });
    // Optimal cover for 11 triples is 22 retakes; with capacity 21 (below greedy 22, above lower bound 11)
    // the node-capped search must stay fast and preserve uncertainty rather than falsely marking unreachable.
    const ev = evaluateGradingPolicy(policy(21), cols, values);
    expect(tier(ev, "A").status).toBe("indeterminate");
    expect(ev.headlineIndeterminate).toBe(true);
    expect(ev.triageFlags.topUnreachable).toBe(false);
    expect(ev.triageFlags.hasIndeterminate).toBe(true);
    // Capacity 22 is satisfied immediately by the greedy cover (2 per triple).
    expect(evaluateGradingPolicy(policy(22), cols, values).headlineGrade).toBe("A");
  });

  test("shared_groups overlaps within one count_at_most requirement are checked jointly", () => {
    const binaryScale = {
      version: 1 as const,
      entries: [
        { value: 0, label: "No", short_label: "N", tone: "danger" as const },
        { value: 1, label: "Yes", short_label: "Y", tone: "success" as const }
      ]
    };
    const policy: GradebookGradingPolicyV1 = {
      version: 1,
      bonus_projection_mode: "assume_available",
      modifiers: [],
      tiers: [
        {
          grade: "A",
          requirements: [
            {
              kind: "count_at_most",
              targets: ["a"],
              threshold: { op: "==", value: 0 },
              max_count: 0,
              shared_groups: [
                { label: "G1", slugs: ["a"], fail_op: "==", fail_value: 0 },
                { label: "G2", slugs: ["a"], fail_op: "==", fail_value: 1 }
              ]
            }
          ]
        },
        { grade: "B", requirements: [] }
      ]
    };
    const discreteCol: GradingPolicyColumn[] = [
      { slug: "a", name: "Item A", max_score: 1, is_locked: false, scale: binaryScale }
    ];
    expect(evaluateGradingPolicy(policy, discreteCol, { a: null }).headlineGrade).toBe("B");
  });

  test("continuous average + exclusion finds interior scores and never falsely rules out unsampled intervals", () => {
    const cols: GradingPolicyColumn[] = [{ slug: "a", name: "Item A", max_score: 100, is_locked: false }];
    const policy: GradebookGradingPolicyV1 = {
      version: 1,
      bonus_projection_mode: "assume_available",
      modifiers: [],
      tiers: [
        {
          grade: "A",
          requirements: [
            { kind: "weighted_avg_at_least", items: [{ slug: "a", weight: 1 }], min_pct: 80 },
            { kind: "count_at_most", targets: ["a"], threshold: { op: "==", value: 100 }, max_count: 0 }
          ]
        },
        { grade: "B", requirements: [] }
      ]
    };
    expect(evaluateGradingPolicy(policy, cols, { a: null }).headlineGrade).toBe("A");

    // Two continuous open items where individual target 80% is excluded on `a` (<= 70) and `b` (!= 100),
    // yet a = 70, b = 95 achieves 82.5% >= 80%: must not falsely mark A unreachable if samples miss it.
    const twoCols: GradingPolicyColumn[] = [
      { slug: "a", name: "Item A", max_score: 100, is_locked: false },
      { slug: "b", name: "Item B", max_score: 100, is_locked: false }
    ];
    const twoItemPolicy: GradebookGradingPolicyV1 = {
      version: 1,
      bonus_projection_mode: "assume_available",
      modifiers: [],
      tiers: [
        {
          grade: "A",
          requirements: [
            {
              kind: "weighted_avg_at_least",
              items: [
                { slug: "a", weight: 1 },
                { slug: "b", weight: 1 }
              ],
              min_pct: 82
            },
            { kind: "count_at_most", targets: ["a"], threshold: { op: ">=", value: 71 }, max_count: 0 },
            { kind: "count_at_most", targets: ["b"], threshold: { op: "==", value: 100 }, max_count: 0 },
            { kind: "count_at_most", targets: ["b"], threshold: { op: "==", value: 91 }, max_count: 0 }
          ]
        },
        { grade: "B", requirements: [] }
      ]
    };
    const twoEv = evaluateGradingPolicy(twoItemPolicy, twoCols, { a: null, b: null });
    expect(tier(twoEv, "A").status).toBe("indeterminate");
    expect(twoEv.headlineGrade).toBe("B");
    expect(twoEv.headlineIndeterminate).toBe(true);
    expect(texts(tier(twoEv, "A"))[0]).toContain("finite score sampling");
  });

  test("rescue earned floor checks improvable watched items that could retake into fail_value", () => {
    const policy: GradebookGradingPolicyV1 = {
      version: 1,
      bonus_projection_mode: "assume_available",
      modifiers: [
        {
          id: "oral",
          kind: "rescue",
          label: "Oral check",
          source_column_slug: "oral",
          target_slug: "exam",
          lifts_from_op: "==",
          lifts_from_value: 0,
          lifts_to_value: 1,
          earned_value: 1,
          eligible_when: { no_unmet_slugs: ["walk"], fail_value: 50 }
        }
      ],
      tiers: [
        {
          grade: "A",
          requirements: [{ kind: "count_at_least", targets: ["exam"], threshold: { op: ">=", value: 1 }, min_count: 1 }]
        },
        { grade: "B", requirements: [] }
      ]
    };
    const openWalkCols: GradingPolicyColumn[] = [
      { slug: "exam", name: "Exam", max_score: 1, is_locked: true },
      { slug: "oral", name: "Oral", max_score: 1, is_locked: true },
      { slug: "walk", name: "Walk", max_score: 100, is_locked: false }
    ];
    // Open scored walk at 30/100 can retake to fail_value 50 -> cannot guarantee rescue.
    const lowOpen = evaluateGradingPolicy(policy, openWalkCols, { exam: 0, oral: 1, walk: 30 });
    expect(lowOpen.headlineGrade).toBe("A");
    expect(lowOpen.earnedGrade).toBe("B");
    // Open scored walk already at 60/100 cannot drop to 50 -> guaranteed floor is A.
    expect(evaluateGradingPolicy(policy, openWalkCols, { exam: 0, oral: 1, walk: 60 }).earnedGrade).toBe("A");
    // Locked walk at 30/100 cannot change to 50 -> guaranteed floor is A.
    const lockedWalkCols = openWalkCols.map((c) => (c.slug === "walk" ? { ...c, is_locked: true } : c));
    expect(evaluateGradingPolicy(policy, lockedWalkCols, { exam: 0, oral: 1, walk: 30 }).earnedGrade).toBe("A");
    // Open blank walk even on a scale omitting fail_value (50) can still close blank as missing -> floor stays B.
    const positiveOnlyScale = {
      version: 1 as const,
      entries: [
        { value: 1, label: "Pass", short_label: "P", tone: "success" as const },
        { value: 2, label: "High", short_label: "H", tone: "success" as const }
      ]
    };
    const scaledBlankCols = openWalkCols.map((c) => (c.slug === "walk" ? { ...c, scale: positiveOnlyScale } : c));
    const blankScaled = evaluateGradingPolicy(policy, scaledBlankCols, { exam: 0, oral: 1, walk: null });
    expect(blankScaled.headlineGrade).toBe("A");
    expect(blankScaled.earnedGrade).toBe("B");
  });

  test("a definitive failed requirement keeps a tier unreachable even if another requirement has unknown slugs", () => {
    const policy: GradebookGradingPolicyV1 = {
      version: 1,
      bonus_projection_mode: "assume_available",
      modifiers: [],
      tiers: [
        {
          grade: "A",
          requirements: [
            { kind: "count_at_least", targets: ["locked-a"], threshold: { op: ">=", value: 1 }, min_count: 1 },
            { kind: "count_at_least", targets: ["staff-only"], threshold: { op: ">=", value: 1 }, min_count: 1 }
          ]
        },
        { grade: "B", requirements: [] }
      ]
    };
    const cols: GradingPolicyColumn[] = [{ slug: "locked-a", name: "Locked A", max_score: 1, is_locked: true }];
    // Locked item fails definitively -> A is unreachable (not indeterminate), topUnreachable is true.
    const failed = evaluateGradingPolicy(policy, cols, { "locked-a": 0 });
    expect(tier(failed, "A").status).toBe("unreachable");
    expect(failed.triageFlags.topUnreachable).toBe(true);
    expect(failed.headlineIndeterminate).toBe(false);
    // Locked item passes -> only unknown evidence prevents decision, so A is indeterminate.
    const uncertain = evaluateGradingPolicy(policy, cols, { "locked-a": 1 });
    expect(tier(uncertain, "A").status).toBe("indeterminate");
    expect(uncertain.triageFlags.topUnreachable).toBe(false);
    expect(uncertain.headlineIndeterminate).toBe(true);
  });

  test("count_at_least floor excludes an open scored item that can retake out of the qualifying range", () => {
    const openCols: GradingPolicyColumn[] = [{ slug: "a", name: "Item A", max_score: 2, is_locked: false }];
    const scaledOpenCols: GradingPolicyColumn[] = [
      { slug: "a", name: "Item A", max_score: 2, is_locked: false, scale: SKILL_SCALE }
    ];
    const lockedCols: GradingPolicyColumn[] = [{ slug: "a", name: "Item A", max_score: 2, is_locked: true }];

    const eqPolicy = policyFor({
      kind: "count_at_least",
      label: "Exact ones",
      targets: ["a"],
      threshold: { op: "==", value: 1 },
      min_count: 1
    });
    for (const cols of [openCols, scaledOpenCols]) {
      const ev = evaluateGradingPolicy(eqPolicy, cols, { a: 1 });
      expect(ev).toMatchObject({ headlineGrade: "A", earnedGrade: "B" });
      expect(tier(ev, "A").requirements[0]).toMatchObject({
        current: 1,
        best: 1,
        worst: 0,
        reachable: true,
        lockedIn: false
      });
      expect(tier(ev, "A").requirements[0].prescription.text).not.toContain("need 0 more");
    }

    // Locked item at 1/2 still locks in == 1.
    expect(evaluateGradingPolicy(eqPolicy, lockedCols, { a: 1 })).toMatchObject({
      headlineGrade: "A",
      earnedGrade: "A"
    });

    // Open item at 1/2 with <= 1 can retake to 2 and leave the qualifying range.
    const ltePolicy = policyFor({
      kind: "count_at_least",
      targets: ["a"],
      threshold: { op: "<=", value: 1 },
      min_count: 1
    });
    expect(evaluateGradingPolicy(ltePolicy, scaledOpenCols, { a: 1 })).toMatchObject({
      headlineGrade: "A",
      earnedGrade: "B"
    });

    // Monotone >= 1 remains locked in on an open item scored 1/2.
    const gtePolicy = policyFor({
      kind: "count_at_least",
      targets: ["a"],
      threshold: { op: ">=", value: 1 },
      min_count: 1
    });
    const gteEv = evaluateGradingPolicy(gtePolicy, scaledOpenCols, { a: 1 });
    expect(gteEv).toMatchObject({ headlineGrade: "A", earnedGrade: "A" });
    expect(tier(gteEv, "A").requirements[0]).toMatchObject({ current: 1, worst: 1, lockedIn: true });

    // Open item already at max (2/2) with == 2 cannot change further -> locked in.
    const atMaxPolicy = policyFor({
      kind: "count_at_least",
      targets: ["a"],
      threshold: { op: "==", value: 2 },
      min_count: 1
    });
    expect(evaluateGradingPolicy(atMaxPolicy, scaledOpenCols, { a: 2 })).toMatchObject({
      headlineGrade: "A",
      earnedGrade: "A"
    });
  });

  test("count_at_most floor includes future failures from retakes and blank closure (singles and shared_groups)", () => {
    const openCols: GradingPolicyColumn[] = [
      { slug: "a", name: "Item A", max_score: 2, is_locked: false, scale: SKILL_SCALE }
    ];
    // Open item at 1/2 passes >= 2 now, but a retake to 2 fails -> reachable A, earned floor B.
    const highFailPolicy = policyFor({
      kind: "count_at_most",
      label: "High flags",
      targets: ["a"],
      threshold: { op: ">=", value: 2 },
      max_count: 0
    });
    const highEv = evaluateGradingPolicy(highFailPolicy, openCols, { a: 1 });
    expect(highEv).toMatchObject({ headlineGrade: "A", earnedGrade: "B" });
    expect(tier(highEv, "A").requirements[0]).toMatchObject({
      current: 0,
      best: 0,
      worst: 1,
      reachable: true,
      lockedIn: false
    });

    // Open item at 1/2 under == 0 failure rule cannot drop to 0 -> locked in at A.
    const zeroFailPolicy = policyFor({
      kind: "count_at_most",
      label: "Zeros",
      targets: ["a"],
      threshold: { op: "==", value: 0 },
      max_count: 0
    });
    expect(evaluateGradingPolicy(zeroFailPolicy, openCols, { a: 1 })).toMatchObject({
      headlineGrade: "A",
      earnedGrade: "A"
    });

    // Blank open item on a [1, 2] scale with a == 0 failure rule: no scale entry fails, but closing
    // blank makes it missing and fails the rule -> reachable A, earned floor B.
    const positiveOnlyScale = {
      version: 1 as const,
      entries: [
        { value: 1, label: "Pass", tone: "success" as const },
        { value: 2, label: "High", tone: "success" as const }
      ]
    };
    const positiveCols: GradingPolicyColumn[] = [
      { slug: "a", name: "Item A", max_score: 2, is_locked: false, scale: positiveOnlyScale }
    ];
    const blankPosEv = evaluateGradingPolicy(zeroFailPolicy, positiveCols, { a: null });
    expect(blankPosEv).toMatchObject({ headlineGrade: "A", earnedGrade: "B" });
    expect(tier(blankPosEv, "A").requirements[0]).toMatchObject({
      current: 0,
      best: 0,
      worst: 1,
      reachable: true,
      lockedIn: false
    });

    // shared_groups: future retake failure (== 2 on open 1/2) and blank closure on [1, 2] scale.
    const groupRetakePolicy = policyFor({
      kind: "count_at_most",
      targets: [],
      shared_groups: [{ label: "Pair", slugs: ["a", "b"], fail_op: "==", fail_value: 2 }],
      threshold: { op: "==", value: 0 },
      max_count: 0
    });
    const pairCols: GradingPolicyColumn[] = [
      { slug: "a", name: "A", max_score: 2, is_locked: true, scale: SKILL_SCALE },
      { slug: "b", name: "B", max_score: 2, is_locked: false, scale: SKILL_SCALE }
    ];
    const groupRetakeEv = evaluateGradingPolicy(groupRetakePolicy, pairCols, { a: 1, b: 1 });
    expect(groupRetakeEv).toMatchObject({ headlineGrade: "A", earnedGrade: "B" });
    expect(tier(groupRetakeEv, "A").requirements[0]).toMatchObject({
      current: 0,
      best: 0,
      worst: 1,
      reachable: true,
      lockedIn: false
    });

    const groupBlankPolicy = policyFor({
      kind: "count_at_most",
      targets: [],
      shared_groups: [{ label: "Pair", slugs: ["a", "b"], fail_op: "==", fail_value: 0 }],
      threshold: { op: "==", value: 0 },
      max_count: 0
    });
    const pairPosCols: GradingPolicyColumn[] = [
      { slug: "a", name: "A", max_score: 2, is_locked: true, scale: positiveOnlyScale },
      { slug: "b", name: "B", max_score: 2, is_locked: false, scale: positiveOnlyScale }
    ];
    const groupBlankEv = evaluateGradingPolicy(groupBlankPolicy, pairPosCols, { a: 1, b: null });
    expect(groupBlankEv).toMatchObject({ headlineGrade: "A", earnedGrade: "B" });
    expect(tier(groupBlankEv, "A").requirements[0]).toMatchObject({
      current: 0,
      best: 0,
      worst: 1,
      reachable: true,
      lockedIn: false
    });
  });

  test("scaled columns with max_score above the highest entry use the full [0, max_score] numeric domain", () => {
    const breakpointScale = {
      version: 1 as const,
      entries: [
        { value: 0, label: "Below", tone: "danger" as const },
        { value: 50, label: "Passing", tone: "success" as const }
      ]
    };
    const cols: GradingPolicyColumn[] = [
      { slug: "exam", name: "Exam", max_score: 100, is_locked: false, scale: breakpointScale }
    ];

    // >= 80 and >= 50 are both reachable; >= 101 is unreachable.
    const count80 = policyFor({
      kind: "count_at_least",
      targets: ["exam"],
      threshold: { op: ">=", value: 80 },
      min_count: 1
    });
    expect(evaluateGradingPolicy(count80, cols, { exam: null })).toMatchObject({ headlineGrade: "A" });
    expect(tier(evaluateGradingPolicy(count80, cols, { exam: null }), "A").requirements[0]).toMatchObject({
      best: 1,
      reachable: true
    });
    // Improvable score of 60 can still reach >= 80.
    expect(evaluateGradingPolicy(count80, cols, { exam: 60 })).toMatchObject({ headlineGrade: "A", earnedGrade: "B" });

    const count50 = policyFor({
      kind: "count_at_least",
      targets: ["exam"],
      threshold: { op: ">=", value: 50 },
      min_count: 1
    });
    expect(evaluateGradingPolicy(count50, cols, { exam: null })).toMatchObject({ headlineGrade: "A" });

    const count101 = policyFor({
      kind: "count_at_least",
      targets: ["exam"],
      threshold: { op: ">=", value: 101 },
      min_count: 1
    });
    expect(evaluateGradingPolicy(count101, cols, { exam: null })).toMatchObject({ headlineGrade: "B" });

    // Joint check uses maxVal = 100 (not 50): >= 80 and not >= 90 succeeds at 85; >= 80 and not >= 80 fails.
    const compatibleJoint = policyFor(
      { kind: "count_at_least", targets: ["exam"], threshold: { op: ">=", value: 80 }, min_count: 1 },
      { kind: "count_at_most", targets: ["exam"], threshold: { op: ">=", value: 90 }, max_count: 0 }
    );
    expect(evaluateGradingPolicy(compatibleJoint, cols, { exam: null }).headlineGrade).toBe("A");

    const incompatibleJoint = policyFor(
      { kind: "count_at_least", targets: ["exam"], threshold: { op: ">=", value: 80 }, min_count: 1 },
      { kind: "count_at_most", targets: ["exam"], threshold: { op: ">=", value: 80 }, max_count: 0 }
    );
    expect(evaluateGradingPolicy(incompatibleJoint, cols, { exam: null }).headlineGrade).toBe("B");

    // Modifiers on a breakpoint-scaled column also see the full [0, max_score] domain.
    const modifierPolicy: GradebookGradingPolicyV1 = {
      version: 1,
      bonus_projection_mode: "assume_available",
      modifiers: [
        {
          id: "high-score-bump",
          kind: "bonus_step",
          label: "High score bump",
          source_column_slug: "exam",
          steps: 1,
          earned_op: ">=",
          earned_value: 80
        }
      ],
      tiers: [
        { grade: "A", requirements: [meets(["locked"])] },
        { grade: "B", requirements: [] }
      ]
    };
    const modEv = evaluateGradingPolicy(modifierPolicy, [{ slug: "locked", max_score: 2, is_locked: true }, ...cols], {
      locked: 0,
      exam: null
    });
    expect(modEv.modifiers[0].state).toBe("available");
    expect(modEv.headlineGrade).toBe("A");
  });

  test("weighted_sum_at_least floor computes minimum attainable score per open item", () => {
    const scaledOpenCols: GradingPolicyColumn[] = [
      { slug: "a", name: "Item A", max_score: 2, is_locked: false, scale: SKILL_SCALE }
    ];
    const unscaledOpenCols: GradingPolicyColumn[] = [{ slug: "a", name: "Item A", max_score: 2, is_locked: false }];

    // Open item at 1/2 earns 1 pt for == 1, but retaking to 2 loses it -> not locked in.
    const eqSum = policyFor({
      kind: "weighted_sum_at_least",
      label: "Exact points",
      terms: [{ slug: "a", points: 1, when: { op: "==", value: 1 } }],
      min_total: 1
    });
    const eqEv = evaluateGradingPolicy(eqSum, scaledOpenCols, { a: 1 });
    expect(eqEv).toMatchObject({ headlineGrade: "A", earnedGrade: "B" });
    expect(tier(eqEv, "A").requirements[0]).toMatchObject({
      current: 1,
      best: 1,
      worst: 0,
      reachable: true,
      lockedIn: false
    });
    expect(tier(eqEv, "A").requirements[0].prescription.text).not.toContain("need +0");

    // Monotone >= 1 term keeps its current contribution in the floor.
    const gteSum = policyFor({
      kind: "weighted_sum_at_least",
      terms: [{ slug: "a", points: 1, when: { op: ">=", value: 1 } }],
      min_total: 1
    });
    expect(evaluateGradingPolicy(gteSum, scaledOpenCols, { a: 1 })).toMatchObject({
      headlineGrade: "A",
      earnedGrade: "A"
    });

    // Multiple terms on one item share a single score: on discrete [0, 1, 2], every score >= 1
    // earns at least 1 pt (1 at score 1, 2 at score 2), so floor is 1.
    const multiTermSum = policyFor({
      kind: "weighted_sum_at_least",
      terms: [
        { slug: "a", points: 1, when: { op: "==", value: 1 } },
        { slug: "a", points: 2, when: { op: "==", value: 2 } }
      ],
      min_total: 1
    });
    const discreteMultiEv = evaluateGradingPolicy(multiTermSum, scaledOpenCols, { a: 1 });
    expect(discreteMultiEv).toMatchObject({ headlineGrade: "A", earnedGrade: "A" });
    expect(tier(discreteMultiEv, "A").requirements[0]).toMatchObject({ current: 1, best: 2, worst: 1, lockedIn: true });

    // On an unscaled continuous [0, 2] column, a retake to 1.5 earns neither == 1 nor == 2 -> floor 0.
    const continuousMultiEv = evaluateGradingPolicy(multiTermSum, unscaledOpenCols, { a: 1 });
    expect(continuousMultiEv).toMatchObject({ headlineGrade: "A", earnedGrade: "B" });
    expect(tier(continuousMultiEv, "A").requirements[0]).toMatchObject({ worst: 0, lockedIn: false });

    // Continuous linear term (0.5 * score) + == 1 (+3): as score -> 1+, contribution approaches 0.5.
    const mixedLinearSum = (minTotal: number) =>
      policyFor({
        kind: "weighted_sum_at_least",
        terms: [
          { slug: "a", points: 1 },
          { slug: "a", points: 3, when: { op: "==", value: 1 } }
        ],
        min_total: minTotal
      });
    expect(evaluateGradingPolicy(mixedLinearSum(0.6), unscaledOpenCols, { a: 1 })).toMatchObject({
      headlineGrade: "A",
      earnedGrade: "B"
    });
    expect(evaluateGradingPolicy(mixedLinearSum(0.5), unscaledOpenCols, { a: 1 })).toMatchObject({
      headlineGrade: "A",
      earnedGrade: "A"
    });
  });

  test("joint assignment rejects negative residual retake capacity while accepting zero residual", () => {
    const makePolicy = (maxUpgrades: number): GradebookGradingPolicyV1 => ({
      version: 1,
      bonus_projection_mode: "assume_available",
      shared_retake_budgets: [{ id: "retakes", label: "Retakes", target_slugs: ["x"], max_upgrades: maxUpgrades }],
      modifiers: [],
      tiers: [
        {
          grade: "A",
          requirements: [
            {
              kind: "count_at_least",
              targets: ["x", "y"],
              threshold: { op: "==", value: 1 },
              min_count: 1,
              retake_budget_id: "retakes"
            },
            {
              kind: "weighted_sum_at_least",
              terms: [{ slug: "x", points: 1, when: { op: "==", value: 1 } }],
              min_total: 1
            }
          ]
        },
        { grade: "B", requirements: [] }
      ]
    });
    const cols: GradingPolicyColumn[] = [
      { slug: "x", name: "X", max_score: 2, is_locked: false, scale: SKILL_SCALE },
      { slug: "y", name: "Y", max_score: 2, is_locked: true, scale: SKILL_SCALE }
    ];

    // Zero retake budget: upgrading x from 0 to 1 leaves residual -1 -> must be rejected.
    const zeroBudget = evaluateGradingPolicy(makePolicy(0), cols, { x: 0, y: 1 });
    expect(zeroBudget.headlineGrade).toBe("B");
    expect(tier(zeroBudget, "A").status).toBe("unreachable");

    // Budget of 1: upgrading x from 0 to 1 leaves residual 0 and needs no further upgrades -> accepted.
    const oneBudget = evaluateGradingPolicy(makePolicy(1), cols, { x: 0, y: 1 });
    expect(oneBudget.headlineGrade).toBe("A");
    expect(tier(oneBudget, "A").status).toBe("reachable");
  });

  test("mutually incompatible modifiers sharing a source_column_slug do not stack", () => {
    const baseTiers: GradebookGradingPolicyV1["tiers"] = [
      {
        grade: "A",
        requirements: [{ kind: "count_at_least", targets: ["x"], threshold: { op: ">=", value: 2 }, min_count: 1 }]
      },
      {
        grade: "B",
        requirements: [{ kind: "count_at_least", targets: ["x"], threshold: { op: ">=", value: 1 }, min_count: 1 }]
      },
      { grade: "C", requirements: [] }
    ];
    const baseCols: GradingPolicyColumn[] = [
      { slug: "x", name: "X", max_score: 2, is_locked: true },
      { slug: "bonus", name: "Bonus", max_score: 2, is_locked: false, scale: SKILL_SCALE }
    ];

    // Two one-step bonuses on the same [0, 1, 2] column: one at == 1, one at == 2.
    // Closing `bonus` can earn at most one -> B is the best attainable letter, never A.
    const incompatibleSteps: GradebookGradingPolicyV1 = {
      version: 1,
      bonus_projection_mode: "assume_available",
      modifiers: [
        { id: "b1", kind: "bonus_step", label: "Bonus 1", source_column_slug: "bonus", steps: 1, earned_value: 1 },
        { id: "b2", kind: "bonus_step", label: "Bonus 2", source_column_slug: "bonus", steps: 1, earned_value: 2 }
      ],
      tiers: baseTiers
    };
    const ev = evaluateGradingPolicy(incompatibleSteps, baseCols, { x: 0, bonus: null });
    expect(ev).toMatchObject({ headlineGrade: "B", baseHeadlineGrade: "C", earnedGrade: "C" });
    expect(tier(ev, "A").status).toBe("unreachable");
    expect(tier(ev, "B")).toMatchObject({ status: "reachable_via_modifier", via: ["b1"] });
    expect(ev.modifiers.filter((m) => m.applied)).toHaveLength(1);

    // Simulating a single earned override does not phantom-stack the incompatible sibling bonus.
    const singleOverride = evaluateGradingPolicy(
      incompatibleSteps,
      baseCols,
      { x: 0, bonus: null },
      { modifierOverrides: { b1: "earned" } }
    );
    expect(singleOverride.headlineGrade).toBe("B");

    // Explicitly simulating both earned via overrides respects the user's simulation.
    const bothOverride = evaluateGradingPolicy(
      incompatibleSteps,
      baseCols,
      { x: 0, bonus: null },
      { modifierOverrides: { b1: "earned", b2: "earned" } }
    );
    expect(bothOverride.headlineGrade).toBe("A");

    // Compatible bonuses on the same source (>= 1 and >= 2 both hold at 2) still stack to A.
    const compatibleSteps: GradebookGradingPolicyV1 = {
      ...incompatibleSteps,
      modifiers: [
        {
          id: "b1",
          kind: "bonus_step",
          label: "Bonus 1",
          source_column_slug: "bonus",
          steps: 1,
          earned_op: ">=",
          earned_value: 1
        },
        {
          id: "b2",
          kind: "bonus_step",
          label: "Bonus 2",
          source_column_slug: "bonus",
          steps: 1,
          earned_op: ">=",
          earned_value: 2
        }
      ]
    };
    expect(evaluateGradingPolicy(compatibleSteps, baseCols, { x: 0, bonus: null }).headlineGrade).toBe("A");

    // Bonuses on independent sources still stack to A.
    const independentSteps: GradebookGradingPolicyV1 = {
      ...incompatibleSteps,
      modifiers: [
        { id: "b1", kind: "bonus_step", label: "Bonus 1", source_column_slug: "bonus-1", steps: 1, earned_value: 1 },
        { id: "b2", kind: "bonus_step", label: "Bonus 2", source_column_slug: "bonus-2", steps: 1, earned_value: 2 }
      ]
    };
    const independentCols: GradingPolicyColumn[] = [
      { slug: "x", name: "X", max_score: 2, is_locked: true },
      { slug: "bonus-1", name: "Bonus 1", max_score: 2, is_locked: false, scale: SKILL_SCALE },
      { slug: "bonus-2", name: "Bonus 2", max_score: 2, is_locked: false, scale: SKILL_SCALE }
    ];
    expect(
      evaluateGradingPolicy(independentSteps, independentCols, { x: 0, "bonus-1": null, "bonus-2": null }).headlineGrade
    ).toBe("A");

    // Incompatible bonus_step (== 1) + bonus_dimension (== 2) on the same source do not stack.
    const mixedDimStep: GradebookGradingPolicyV1 = {
      version: 1,
      bonus_projection_mode: "assume_available",
      modifiers: [
        { id: "step", kind: "bonus_step", label: "Step", source_column_slug: "bonus", steps: 1, earned_value: 1 },
        {
          id: "dim",
          kind: "bonus_dimension",
          label: "Dim",
          source_column_slug: "bonus",
          target_dimension_id: "pts",
          delta: 1,
          earned_value: 2
        }
      ],
      tiers: [
        {
          grade: "A",
          requirements: [
            { kind: "weighted_sum_at_least", terms: [{ slug: "x", points: 2 }], min_total: 2, dimension_id: "pts" }
          ]
        },
        {
          grade: "B",
          requirements: [
            { kind: "weighted_sum_at_least", terms: [{ slug: "x", points: 2 }], min_total: 1, dimension_id: "pts" }
          ]
        },
        { grade: "C", requirements: [] }
      ]
    };
    const mixedDimEv = evaluateGradingPolicy(mixedDimStep, baseCols, { x: 0, bonus: null });
    expect(mixedDimEv.headlineGrade).toBe("B");
    expect(tier(mixedDimEv, "A").status).toBe("unreachable");

    // Incompatible rescue (== 1) + bonus_step (== 2) on the same source do not stack.
    const mixedRescueStep: GradebookGradingPolicyV1 = {
      version: 1,
      bonus_projection_mode: "assume_available",
      modifiers: [
        {
          id: "rescue",
          kind: "rescue",
          label: "Rescue",
          source_column_slug: "bonus",
          target_slug: "x",
          lifts_from_op: "==",
          lifts_from_value: 0,
          lifts_to_value: 1,
          earned_value: 1
        },
        { id: "step", kind: "bonus_step", label: "Step", source_column_slug: "bonus", steps: 1, earned_value: 2 }
      ],
      tiers: baseTiers
    };
    const mixedRescueEv = evaluateGradingPolicy(mixedRescueStep, baseCols, { x: 0, bonus: null });
    expect(mixedRescueEv.headlineGrade).toBe("B");
    expect(tier(mixedRescueEv, "A").status).toBe("unreachable");
  });

  test("earned floor excludes an earned equality modifier on an open source if a retake can forfeit it", () => {
    const makeStepPolicy = (earnedOp?: "==" | ">=" | ">"): GradebookGradingPolicyV1 => ({
      version: 1,
      bonus_projection_mode: "assume_available",
      modifiers: [
        {
          id: "bump",
          kind: "bonus_step",
          label: "Bump",
          source_column_slug: "src",
          steps: 1,
          ...(earnedOp ? { earned_op: earnedOp } : {}),
          earned_value: 1
        }
      ],
      tiers: [
        {
          grade: "A",
          requirements: [{ kind: "count_at_least", targets: ["x"], threshold: { op: ">=", value: 2 }, min_count: 1 }]
        },
        { grade: "B", requirements: [] }
      ]
    });
    const openCols: GradingPolicyColumn[] = [
      { slug: "x", name: "X", max_score: 2, is_locked: true },
      { slug: "src", name: "Source", max_score: 2, is_locked: false, scale: SKILL_SCALE }
    ];
    const lockedCols: GradingPolicyColumn[] = [
      { slug: "x", name: "X", max_score: 2, is_locked: true },
      { slug: "src", name: "Source", max_score: 2, is_locked: true, scale: SKILL_SCALE }
    ];
    const binaryOpenCols: GradingPolicyColumn[] = [
      { slug: "x", name: "X", max_score: 2, is_locked: true },
      { slug: "src", name: "Source", max_score: 1, is_locked: false }
    ];

    // Open 1/2 with default == 1: kept in projection (A), excluded from floor (B).
    const openEq = evaluateGradingPolicy(makeStepPolicy(), openCols, { x: 0, src: 1 });
    expect(openEq).toMatchObject({ headlineGrade: "A", earnedGrade: "B" });
    expect(openEq.modifiers[0]).toMatchObject({ id: "bump", state: "earned", applied: true });
    expect(tier(openEq, "A").status).toBe("reachable_via_modifier");

    // Locked 1/2 with == 1: guaranteed in floor (A).
    const lockedEq = evaluateGradingPolicy(makeStepPolicy(), lockedCols, { x: 0, src: 1 });
    expect(lockedEq).toMatchObject({ headlineGrade: "A", earnedGrade: "A" });
    expect(tier(lockedEq, "A").status).toBe("locked_in");

    // Open 1/2 with satisfied >= 1: guaranteed in floor (A).
    const openGte = evaluateGradingPolicy(makeStepPolicy(">="), openCols, { x: 0, src: 1 });
    expect(openGte).toMatchObject({ headlineGrade: "A", earnedGrade: "A" });
    expect(tier(openGte, "A").status).toBe("locked_in");

    // Open 1/1 (already at max_score) with == 1: cannot increase further -> guaranteed in floor (A).
    const openAtMax = evaluateGradingPolicy(makeStepPolicy(), binaryOpenCols, { x: 0, src: 1 });
    expect(openAtMax).toMatchObject({ headlineGrade: "A", earnedGrade: "A" });

    // Open 1/2 with earned bonus_dimension (default == 1): projection A, floor B.
    const dimPolicy: GradebookGradingPolicyV1 = {
      version: 1,
      bonus_projection_mode: "assume_available",
      modifiers: [
        {
          id: "dim-bump",
          kind: "bonus_dimension",
          label: "Dim bump",
          source_column_slug: "src",
          target_dimension_id: "pts",
          delta: 1,
          earned_value: 1
        }
      ],
      tiers: [
        {
          grade: "A",
          requirements: [
            { kind: "weighted_sum_at_least", terms: [{ slug: "x", points: 2 }], min_total: 1, dimension_id: "pts" }
          ]
        },
        { grade: "B", requirements: [] }
      ]
    };
    expect(evaluateGradingPolicy(dimPolicy, openCols, { x: 0, src: 1 })).toMatchObject({
      headlineGrade: "A",
      earnedGrade: "B"
    });
    expect(evaluateGradingPolicy(dimPolicy, lockedCols, { x: 0, src: 1 })).toMatchObject({
      headlineGrade: "A",
      earnedGrade: "A"
    });

    // Open 1/2 with earned rescue (== 1): projection A, floor B.
    const rescuePolicy: GradebookGradingPolicyV1 = {
      version: 1,
      bonus_projection_mode: "assume_available",
      modifiers: [
        {
          id: "rescue",
          kind: "rescue",
          label: "Rescue",
          source_column_slug: "src",
          target_slug: "x",
          lifts_from_op: "==",
          lifts_from_value: 0,
          lifts_to_value: 2,
          earned_value: 1
        }
      ],
      tiers: [
        {
          grade: "A",
          requirements: [{ kind: "count_at_least", targets: ["x"], threshold: { op: ">=", value: 2 }, min_count: 1 }]
        },
        { grade: "B", requirements: [] }
      ]
    };
    expect(evaluateGradingPolicy(rescuePolicy, openCols, { x: 0, src: 1 })).toMatchObject({
      headlineGrade: "A",
      earnedGrade: "B"
    });
    expect(evaluateGradingPolicy(rescuePolicy, lockedCols, { x: 0, src: 1 })).toMatchObject({
      headlineGrade: "A",
      earnedGrade: "A"
    });
  });

  test("modifier source predicates are checked jointly with tier requirements on the same open column", () => {
    const openCols: GradingPolicyColumn[] = [
      { slug: "locked", name: "Locked", max_score: 2, is_locked: true },
      { slug: "x", name: "X", max_score: 2, is_locked: false, scale: SKILL_SCALE }
    ];

    // Open 0/1/2 column with bonus_step at x == 1 and B requiring x >= 2.
    // Exhaustive final grades for x = 0, 1, 2 are C, B, B — A is never attainable.
    const stepConflictPolicy: GradebookGradingPolicyV1 = {
      version: 1,
      bonus_projection_mode: "assume_available",
      modifiers: [
        { id: "step", kind: "bonus_step", label: "Step", source_column_slug: "x", steps: 1, earned_value: 1 }
      ],
      tiers: [
        {
          grade: "A",
          requirements: [
            { kind: "count_at_least", targets: ["locked"], threshold: { op: ">=", value: 2 }, min_count: 1 }
          ]
        },
        {
          grade: "B",
          requirements: [{ kind: "count_at_least", targets: ["x"], threshold: { op: ">=", value: 2 }, min_count: 1 }]
        },
        { grade: "C", requirements: [] }
      ]
    };
    const upcomingEv = evaluateGradingPolicy(stepConflictPolicy, openCols, { locked: 0, x: null });
    expect(upcomingEv).toMatchObject({ headlineGrade: "B", baseHeadlineGrade: "B", earnedGrade: "C" });
    expect(tier(upcomingEv, "A").status).toBe("unreachable");

    // Naturally earned on open x = 1 still cannot pair with x >= 2 to reach A (under either mode).
    expect(evaluateGradingPolicy(stepConflictPolicy, openCols, { locked: 0, x: 1 })).toMatchObject({
      headlineGrade: "B",
      baseHeadlineGrade: "B",
      earnedGrade: "C"
    });
    expect(
      evaluateGradingPolicy(stepConflictPolicy, openCols, { locked: 0, x: 1 }, { projectionMode: "base_only" })
    ).toMatchObject({
      headlineGrade: "B",
      baseHeadlineGrade: "B"
    });

    // Explicit modifier override decouples the simulated bonus from x and projects A.
    expect(
      evaluateGradingPolicy(
        stepConflictPolicy,
        openCols,
        { locked: 0, x: null },
        { modifierOverrides: { step: "earned" } }
      ).headlineGrade
    ).toBe("A");

    // Dropping an incompatible modifier on open x still lets the student reach a higher direct tier (A at x = 2).
    const dropBonusForDirectA: GradebookGradingPolicyV1 = {
      version: 1,
      bonus_projection_mode: "assume_available",
      modifiers: [
        { id: "step", kind: "bonus_step", label: "Step", source_column_slug: "x", steps: 1, earned_value: 1 }
      ],
      tiers: [
        {
          grade: "A",
          requirements: [{ kind: "count_at_least", targets: ["x"], threshold: { op: ">=", value: 2 }, min_count: 1 }]
        },
        {
          grade: "B",
          requirements: [
            { kind: "count_at_least", targets: ["locked"], threshold: { op: ">=", value: 2 }, min_count: 1 }
          ]
        },
        { grade: "C", requirements: [] }
      ]
    };
    expect(evaluateGradingPolicy(dropBonusForDirectA, openCols, { locked: 0, x: null }).headlineGrade).toBe("A");
    expect(evaluateGradingPolicy(dropBonusForDirectA, openCols, { locked: 0, x: 1 }).headlineGrade).toBe("A");

    // bonus_dimension at x == 1 (+1 to pts) cannot combine with weighted_sum x >= 2 (+2 pts) to reach 3.
    const dimConflictPolicy: GradebookGradingPolicyV1 = {
      version: 1,
      bonus_projection_mode: "assume_available",
      modifiers: [
        {
          id: "dim",
          kind: "bonus_dimension",
          label: "Dim",
          source_column_slug: "x",
          target_dimension_id: "pts",
          delta: 1,
          earned_value: 1
        }
      ],
      tiers: [
        {
          grade: "A",
          requirements: [
            {
              kind: "weighted_sum_at_least",
              dimension_id: "pts",
              terms: [{ slug: "x", points: 2, when: { op: ">=", value: 2 } }],
              min_total: 3
            }
          ]
        },
        { grade: "B", requirements: [] }
      ]
    };
    const dimEv = evaluateGradingPolicy(dimConflictPolicy, openCols, { locked: 0, x: null });
    expect(dimEv.headlineGrade).toBe("B");
    expect(tier(dimEv, "A").status).toBe("unreachable");

    // rescue at x == 1 (lifting locked y = 0 -> 2) cannot combine with x >= 2 in the same tier.
    const rescueConflictPolicy: GradebookGradingPolicyV1 = {
      version: 1,
      bonus_projection_mode: "assume_available",
      modifiers: [
        {
          id: "rescue",
          kind: "rescue",
          label: "Rescue",
          source_column_slug: "x",
          target_slug: "locked",
          lifts_from_op: "==",
          lifts_from_value: 0,
          lifts_to_value: 2,
          earned_value: 1
        }
      ],
      tiers: [
        {
          grade: "A",
          requirements: [
            { kind: "count_at_least", targets: ["locked"], threshold: { op: ">=", value: 2 }, min_count: 1 },
            { kind: "count_at_least", targets: ["x"], threshold: { op: ">=", value: 2 }, min_count: 1 }
          ]
        },
        { grade: "B", requirements: [] }
      ]
    };
    const rescueEv = evaluateGradingPolicy(rescueConflictPolicy, openCols, { locked: 0, x: null });
    expect(rescueEv.headlineGrade).toBe("B");
    expect(tier(rescueEv, "A").status).toBe("unreachable");

    // Monotone modifier (x >= 2) vs non-monotone requirement (count_at_most x == 2, max 0).
    const monotoneModConflict: GradebookGradingPolicyV1 = {
      version: 1,
      bonus_projection_mode: "assume_available",
      modifiers: [
        {
          id: "step",
          kind: "bonus_step",
          label: "Step",
          source_column_slug: "x",
          steps: 1,
          earned_op: ">=",
          earned_value: 2
        }
      ],
      tiers: [
        {
          grade: "A",
          requirements: [
            { kind: "count_at_least", targets: ["locked"], threshold: { op: ">=", value: 2 }, min_count: 1 }
          ]
        },
        {
          grade: "B",
          requirements: [{ kind: "count_at_most", targets: ["x"], threshold: { op: "==", value: 2 }, max_count: 0 }]
        },
        { grade: "C", requirements: [] }
      ]
    };
    const monoEv = evaluateGradingPolicy(monotoneModConflict, openCols, { locked: 0, x: null });
    expect(monoEv.headlineGrade).toBe("B");
    expect(tier(monoEv, "A").status).toBe("unreachable");

    // Unscaled continuous x with exact equality modifier x == 1 (rounding: none) and weighted_avg >= 100%
    // pins x to 1, so A is definitively unreachable (not indeterminate).
    const continuousCols: GradingPolicyColumn[] = [
      { slug: "locked", name: "Locked", max_score: 2, is_locked: true },
      { slug: "x", name: "X", max_score: 2, is_locked: false }
    ];
    const continuousExactConflict: GradebookGradingPolicyV1 = {
      version: 1,
      bonus_projection_mode: "assume_available",
      modifiers: [
        { id: "step", kind: "bonus_step", label: "Step", source_column_slug: "x", steps: 1, earned_value: 1 }
      ],
      tiers: [
        {
          grade: "A",
          requirements: [
            { kind: "count_at_least", targets: ["locked"], threshold: { op: ">=", value: 2 }, min_count: 1 }
          ]
        },
        {
          grade: "B",
          requirements: [{ kind: "weighted_avg_at_least", items: [{ slug: "x", weight: 1 }], min_pct: 100 }]
        },
        { grade: "C", requirements: [] }
      ]
    };
    const contEv = evaluateGradingPolicy(continuousExactConflict, continuousCols, { locked: 0, x: null });
    expect(contEv.headlineGrade).toBe("B");
    expect(tier(contEv, "A").status).toBe("unreachable");
  });

  test("earned rescue floor evaluates effective scores across all attainable target scores", () => {
    const makeRescuePolicy = (liftsFromOp: "==" | "<=", liftsFromValue: number): GradebookGradingPolicyV1 => ({
      version: 1,
      bonus_projection_mode: "assume_available",
      modifiers: [
        {
          id: "rescue",
          kind: "rescue",
          label: "Rescue",
          source_column_slug: "src",
          target_slug: "x",
          lifts_from_op: liftsFromOp,
          lifts_from_value: liftsFromValue,
          lifts_to_value: 2,
          earned_value: 1
        }
      ],
      tiers: [
        {
          grade: "A",
          requirements: [{ kind: "count_at_least", targets: ["x"], threshold: { op: ">=", value: 2 }, min_count: 1 }]
        },
        {
          grade: "B",
          requirements: [{ kind: "count_at_least", targets: ["x"], threshold: { op: ">=", value: 1 }, min_count: 1 }]
        },
        { grade: "C", requirements: [] }
      ]
    });
    const openDiscreteCols: GradingPolicyColumn[] = [
      { slug: "src", name: "Source", max_score: 1, is_locked: true },
      { slug: "x", name: "Target", max_score: 2, is_locked: false, scale: SKILL_SCALE }
    ];
    const lockedDiscreteCols: GradingPolicyColumn[] = [
      { slug: "src", name: "Source", max_score: 1, is_locked: true },
      { slug: "x", name: "Target", max_score: 2, is_locked: true, scale: SKILL_SCALE }
    ];
    const twoLevelScale = {
      version: 1 as const,
      entries: [
        { value: 2, label: "Pass", tone: "success" as const },
        { value: 0, label: "Fail", tone: "danger" as const }
      ]
    };
    const openTwoLevelCols: GradingPolicyColumn[] = [
      { slug: "src", name: "Source", max_score: 1, is_locked: true },
      { slug: "x", name: "Target", max_score: 2, is_locked: false, scale: twoLevelScale }
    ];
    const openContinuousCols: GradingPolicyColumn[] = [
      { slug: "src", name: "Source", max_score: 1, is_locked: true },
      { slug: "x", name: "Target", max_score: 2, is_locked: false }
    ];

    // Open 0/1/2 target at 0 with rescue == 0 -> 2: improving target to 1 drops rescue, so floor is B (not A).
    const eqOpenAt0 = evaluateGradingPolicy(makeRescuePolicy("==", 0), openDiscreteCols, { src: 1, x: 0 });
    expect(eqOpenAt0).toMatchObject({ headlineGrade: "A", earnedGrade: "B" });
    expect(tier(eqOpenAt0, "A").status).not.toBe("locked_in");
    expect(tier(eqOpenAt0, "B").status).toBe("locked_in");
    // Improving target to 1 preserves floor B (monotonicity).
    expect(evaluateGradingPolicy(makeRescuePolicy("==", 0), openDiscreteCols, { src: 1, x: 1 })).toMatchObject({
      headlineGrade: "A",
      earnedGrade: "B"
    });

    // Locked target at 0 with rescue == 0 -> 2 still guarantees A.
    expect(evaluateGradingPolicy(makeRescuePolicy("==", 0), lockedDiscreteCols, { src: 1, x: 0 })).toMatchObject({
      headlineGrade: "A",
      earnedGrade: "A"
    });

    // Open 0/1/2 target at 0 with rescue <= 1 -> 2 covers every lower score, so effective score is always 2 -> A.
    expect(evaluateGradingPolicy(makeRescuePolicy("<=", 1), openDiscreteCols, { src: 1, x: 0 })).toMatchObject({
      headlineGrade: "A",
      earnedGrade: "A"
    });

    // Open [0, 2] target at 0 with rescue == 0 -> 2 has no intermediate score -> effective is always 2 -> A.
    expect(evaluateGradingPolicy(makeRescuePolicy("==", 0), openTwoLevelCols, { src: 1, x: 0 })).toMatchObject({
      headlineGrade: "A",
      earnedGrade: "A"
    });

    // Continuous [0, 2] open target at 0:
    // - rescue == 0 -> 2 leaves (0, 2) unlifted (infimum 0) -> floor C.
    expect(evaluateGradingPolicy(makeRescuePolicy("==", 0), openContinuousCols, { src: 1, x: 0 })).toMatchObject({
      headlineGrade: "A",
      earnedGrade: "C"
    });
    // - rescue <= 1 -> 2 leaves (1, 2) unlifted (infimum 1) -> guarantees B (>= 1), not A (>= 2).
    expect(evaluateGradingPolicy(makeRescuePolicy("<=", 1), openContinuousCols, { src: 1, x: 0 })).toMatchObject({
      headlineGrade: "A",
      earnedGrade: "B"
    });
  });

  test("joint assignment reports exact minimum joint retakes needed across conflicting requirements", () => {
    const makePolicy = (maxUpgrades: number, secondOp: "==" | ">=", secondValue: number): GradebookGradingPolicyV1 => ({
      version: 1,
      bonus_projection_mode: "assume_available",
      shared_retake_budgets: [
        { id: "retakes", label: "Retakes", target_slugs: ["skill-*"], max_upgrades: maxUpgrades }
      ],
      modifiers: [],
      tiers: [
        {
          grade: "A",
          requirements: [
            {
              kind: "count_at_least",
              label: "Exact 1",
              targets: ["skill-*"],
              threshold: { op: "==", value: 1 },
              min_count: 1,
              retake_budget_id: "retakes"
            },
            {
              kind: "count_at_least",
              label: "Second",
              targets: ["skill-*"],
              threshold: { op: secondOp, value: secondValue },
              min_count: 1,
              retake_budget_id: "retakes"
            }
          ]
        },
        { grade: "B", requirements: [] }
      ]
    });
    const cols: GradingPolicyColumn[] = [
      { slug: "skill-1", name: "Skill 1", max_score: 2, is_locked: false, scale: SKILL_SCALE },
      { slug: "skill-2", name: "Skill 2", max_score: 2, is_locked: false, scale: SKILL_SCALE }
    ];

    // Two open skills at 0 needing one == 1 and one == 2 necessarily require 2 retakes.
    const cap2 = evaluateGradingPolicy(makePolicy(2, "==", 2), cols, { "skill-1": 0, "skill-2": 0 });
    expect(cap2.headlineGrade).toBe("A");
    expect(tier(cap2, "A").retakesNeeded).toEqual({ retakes: 2 });
    expect(texts(tier(cap2, "A"))).toContain("Retakes: uses 2 of 2");

    // Capacity 1 and capacity 0 are both insufficient: both report true joint minimum (2 retakes).
    const cap1 = evaluateGradingPolicy(makePolicy(1, "==", 2), cols, { "skill-1": 0, "skill-2": 0 });
    expect(cap1.headlineGrade).toBe("B");
    expect(tier(cap1, "A").status).toBe("unreachable");
    expect(tier(cap1, "A").retakesNeeded).toEqual({ retakes: 2 });
    expect(tier(cap1, "A").blockedBy).toBe("retake_budget");

    const cap0 = evaluateGradingPolicy(makePolicy(0, "==", 2), cols, { "skill-1": 0, "skill-2": 0 });
    expect(cap0.headlineGrade).toBe("B");
    expect(tier(cap0, "A").status).toBe("unreachable");
    expect(tier(cap0, "A").retakesNeeded).toEqual({ retakes: 2 });
    expect(tier(cap0, "A").blockedBy).toBe("retake_budget");

    // Compatible requirements (== 1 and >= 1) still report the exact minimum of 1 retake, not 2.
    const compatible = evaluateGradingPolicy(makePolicy(2, ">=", 1), cols, { "skill-1": 0, "skill-2": 0 });
    expect(compatible.headlineGrade).toBe("A");
    expect(tier(compatible, "A").retakesNeeded).toEqual({ retakes: 1 });
    expect(texts(tier(compatible, "A"))).toContain("Retakes: uses 1 of 2");
  });

  test("joint assignment only charges retake budgets referenced by requirements targeting that column", () => {
    const cols: GradingPolicyColumn[] = [
      { slug: "x", name: "X", max_score: 2, is_locked: false, scale: SKILL_SCALE },
      { slug: "y", name: "Y", max_score: 2, is_locked: true, scale: SKILL_SCALE }
    ];
    const singleUnbudgeted: GradebookGradingPolicyV1 = {
      version: 1,
      bonus_projection_mode: "assume_available",
      shared_retake_budgets: [{ id: "zero", label: "Zero retakes", target_slugs: ["x", "y"], max_upgrades: 0 }],
      modifiers: [],
      tiers: [
        {
          grade: "A",
          requirements: [{ kind: "count_at_least", targets: ["x"], threshold: { op: "==", value: 1 }, min_count: 1 }]
        },
        { grade: "B", requirements: [] }
      ]
    };
    const withRedundantUnbudgeted: GradebookGradingPolicyV1 = {
      ...singleUnbudgeted,
      tiers: [
        {
          grade: "A",
          requirements: [
            { kind: "count_at_least", targets: ["x"], threshold: { op: "==", value: 1 }, min_count: 1 },
            { kind: "count_at_least", targets: ["x"], threshold: { op: ">=", value: 1 }, min_count: 1 }
          ]
        },
        { grade: "B", requirements: [] }
      ]
    };
    const withBudgetedOtherColumn: GradebookGradingPolicyV1 = {
      ...singleUnbudgeted,
      tiers: [
        {
          grade: "A",
          requirements: [
            { kind: "count_at_least", targets: ["x"], threshold: { op: "==", value: 1 }, min_count: 1 },
            { kind: "count_at_least", targets: ["x"], threshold: { op: ">=", value: 1 }, min_count: 1 },
            {
              kind: "count_at_least",
              targets: ["y"],
              threshold: { op: ">=", value: 2 },
              min_count: 1,
              retake_budget_id: "zero"
            }
          ]
        },
        { grade: "B", requirements: [] }
      ]
    };

    expect(evaluateGradingPolicy(singleUnbudgeted, cols, { x: 0, y: 2 }).headlineGrade).toBe("A");
    expect(evaluateGradingPolicy(withRedundantUnbudgeted, cols, { x: 0, y: 2 }).headlineGrade).toBe("A");
    expect(evaluateGradingPolicy(withBudgetedOtherColumn, cols, { x: 0, y: 2 }).headlineGrade).toBe("A");
  });

  test("modifier predicates evaluate raw source scores while requirements evaluate rescued scores", () => {
    const policy: GradebookGradingPolicyV1 = {
      version: 1,
      bonus_projection_mode: "assume_available",
      modifiers: [
        {
          id: "rescue-x",
          kind: "rescue",
          label: "Rescue X",
          source_column_slug: "r",
          target_slug: "x",
          lifts_from_op: "==",
          lifts_from_value: 1,
          lifts_to_value: 2,
          earned_value: 1
        },
        {
          id: "bonus-x",
          kind: "bonus_step",
          label: "Bonus X",
          source_column_slug: "x",
          steps: 1,
          earned_value: 1
        }
      ],
      tiers: [
        {
          grade: "A",
          requirements: [{ kind: "count_at_least", targets: ["y"], threshold: { op: ">=", value: 2 }, min_count: 1 }]
        },
        {
          grade: "B",
          requirements: [{ kind: "count_at_least", targets: ["x"], threshold: { op: ">=", value: 2 }, min_count: 1 }]
        },
        { grade: "C", requirements: [] }
      ]
    };
    const openCols: GradingPolicyColumn[] = [
      { slug: "x", name: "X", max_score: 2, is_locked: false, scale: SKILL_SCALE },
      { slug: "r", name: "R", max_score: 1, is_locked: true },
      { slug: "y", name: "Y", max_score: 2, is_locked: true, scale: SKILL_SCALE }
    ];
    const lockedCols = openCols.map((c) => ({ ...c, is_locked: true }));
    // Raw x = 1 earns bonus-x AND gets rescued to 2 for B, lifting to A (matches locked evaluation).
    expect(evaluateGradingPolicy(policy, openCols, { x: 1, r: 1, y: 0 }).headlineGrade).toBe("A");
    expect(evaluateGradingPolicy(policy, lockedCols, { x: 1, r: 1, y: 0 }).headlineGrade).toBe("A");
  });

  test("dropping a rescue in a projection scenario excludes source scores that would activate it", () => {
    const policy: GradebookGradingPolicyV1 = {
      version: 1,
      bonus_projection_mode: "assume_available",
      modifiers: [
        {
          id: "auto-rescue",
          kind: "rescue",
          label: "Auto rescue",
          source_column_slug: "x",
          target_slug: "z",
          lifts_from_op: "==",
          lifts_from_value: 0,
          lifts_to_value: 2,
          earned_value: 1
        }
      ],
      tiers: [
        {
          grade: "A",
          requirements: [
            { kind: "count_at_least", targets: ["x"], threshold: { op: "==", value: 1 }, min_count: 1 },
            { kind: "count_at_least", targets: ["z"], threshold: { op: "==", value: 0 }, min_count: 1 }
          ]
        },
        { grade: "B", requirements: [] }
      ]
    };
    const openCols: GradingPolicyColumn[] = [
      { slug: "x", name: "X", max_score: 2, is_locked: false, scale: SKILL_SCALE },
      { slug: "z", name: "Z", max_score: 2, is_locked: true, scale: SKILL_SCALE }
    ];
    // Every final score for x (0, 1, or 2) yields B (x=1 activates auto-rescue turning z into 2).
    const ev = evaluateGradingPolicy(policy, openCols, { x: null, z: 0 });
    expect(ev.headlineGrade).toBe("B");
    expect(tier(ev, "A").status).toBe("unreachable");

    // Inapplicable rescue (locked z is already 2, so z == 0 -> 2 cannot affect z) must NOT
    // exclude x == 1 when A requires x == 1 and z == 2.
    const inapplicablePolicy: GradebookGradingPolicyV1 = {
      ...policy,
      tiers: [
        {
          grade: "A",
          requirements: [
            { kind: "count_at_least", targets: ["x"], threshold: { op: "==", value: 1 }, min_count: 1 },
            { kind: "count_at_least", targets: ["z"], threshold: { op: "==", value: 2 }, min_count: 1 }
          ]
        },
        { grade: "B", requirements: [] }
      ]
    };
    const inapplicableEv = evaluateGradingPolicy(inapplicablePolicy, openCols, { x: null, z: 2 });
    expect(inapplicableEv.headlineGrade).toBe("A");
    expect(tier(inapplicableEv, "A").status).toBe("reachable");
  });

  test("a modifier cannot bypass a binding retake budget when earning it requires upgrading a budgeted column", () => {
    const policy: GradebookGradingPolicyV1 = {
      version: 1,
      bonus_projection_mode: "assume_available",
      shared_retake_budgets: [{ id: "zero", label: "Retakes", target_slugs: ["x"], max_upgrades: 0 }],
      modifiers: [
        {
          id: "bonus",
          kind: "bonus_step",
          label: "Bonus",
          source_column_slug: "x",
          steps: 1,
          earned_value: 2,
          available_value: 1
        }
      ],
      tiers: [
        {
          grade: "A",
          requirements: [{ kind: "count_at_least", targets: ["y"], threshold: { op: ">=", value: 2 }, min_count: 1 }]
        },
        {
          grade: "B",
          requirements: [
            {
              kind: "count_at_least",
              targets: ["x"],
              threshold: { op: ">=", value: 1 },
              min_count: 1,
              retake_budget_id: "zero"
            }
          ]
        },
        { grade: "C", requirements: [] }
      ]
    };
    const cols: GradingPolicyColumn[] = [
      { slug: "x", name: "X", max_score: 2, is_locked: false, scale: SKILL_SCALE },
      { slug: "y", name: "Y", max_score: 2, is_locked: true, scale: SKILL_SCALE }
    ];
    // Open x = 1 with 0 retakes allowed: earning bonus at x == 2 requires an upgrade, so only B is reachable.
    const ev = evaluateGradingPolicy(policy, cols, { x: 1, y: 0 });
    expect(ev.headlineGrade).toBe("B");
    expect(tier(ev, "A").status).toBe("unreachable");
  });

  test("rescue floors preserve exact attainable effective scores for continuous and non-scale lift targets", () => {
    // Case A: continuous target at 0 with earned 0 -> 2 rescue always avoids exact 0.
    const continuousPolicy: GradebookGradingPolicyV1 = {
      version: 1,
      bonus_projection_mode: "assume_available",
      modifiers: [
        {
          id: "lift-zero",
          kind: "rescue",
          label: "Lift zero",
          source_column_slug: "oral",
          target_slug: "exam",
          lifts_from_op: "==",
          lifts_from_value: 0,
          lifts_to_value: 2,
          earned_value: 1
        }
      ],
      tiers: [
        {
          grade: "A",
          requirements: [{ kind: "count_at_most", targets: ["exam"], threshold: { op: "==", value: 0 }, max_count: 0 }]
        },
        { grade: "B", requirements: [] }
      ]
    };
    const continuousCols: GradingPolicyColumn[] = [
      { slug: "exam", name: "Exam", max_score: 100, is_locked: false },
      { slug: "oral", name: "Oral", max_score: 1, is_locked: true }
    ];
    const contEv = evaluateGradingPolicy(continuousPolicy, continuousCols, { exam: 0, oral: 1 });
    expect(contEv.earnedGrade).toBe("A");
    expect(tier(contEv, "A").status).toBe("locked_in");

    // Case B: discrete 0/1/2 target with earned 0 -> 1.5 rescue does NOT guarantee forbidding 1.5.
    const halfStepPolicy: GradebookGradingPolicyV1 = {
      version: 1,
      bonus_projection_mode: "assume_available",
      modifiers: [
        {
          id: "lift-half",
          kind: "rescue",
          label: "Lift half",
          source_column_slug: "oral",
          target_slug: "exam",
          lifts_from_op: "==",
          lifts_from_value: 0,
          lifts_to_value: 1.5,
          earned_value: 1
        }
      ],
      tiers: [
        {
          grade: "A",
          requirements: [
            { kind: "count_at_most", targets: ["exam"], threshold: { op: "==", value: 1.5 }, max_count: 0 }
          ]
        },
        { grade: "B", requirements: [] }
      ]
    };
    const discreteCols: GradingPolicyColumn[] = [
      { slug: "exam", name: "Exam", max_score: 2, is_locked: false, scale: SKILL_SCALE },
      { slug: "oral", name: "Oral", max_score: 1, is_locked: true }
    ];
    const halfEv = evaluateGradingPolicy(halfStepPolicy, discreteCols, { exam: 0, oral: 1 });
    expect(halfEv.earnedGrade).toBe("B");
    expect(tier(halfEv, "A").status).toBe("reachable");
  });

  test("continuous interior uncertainty takes precedence over unbounded budget_exceeded", () => {
    const policy: GradebookGradingPolicyV1 = {
      version: 1,
      bonus_projection_mode: "assume_available",
      shared_retake_budgets: [{ id: "zero", label: "Retakes", target_slugs: ["y"], max_upgrades: 0 }],
      modifiers: [],
      tiers: [
        {
          grade: "A",
          requirements: [
            { kind: "count_at_most", targets: ["x"], threshold: { op: ">=", value: 80 }, max_count: 0 },
            {
              kind: "count_at_most",
              targets: ["y"],
              threshold: { op: "==", value: 2 },
              max_count: 0,
              retake_budget_id: "zero"
            },
            {
              kind: "weighted_sum_at_least",
              terms: [
                { slug: "x", points: 100 },
                { slug: "y", points: 100 }
              ],
              min_total: 70
            }
          ]
        },
        { grade: "B", requirements: [] }
      ]
    };
    const cols: GradingPolicyColumn[] = [
      { slug: "x", name: "X", max_score: 100, is_locked: false },
      { slug: "y", name: "Y", max_score: 2, is_locked: false, scale: SKILL_SCALE }
    ];
    // Assigning x = 75, y = 0 satisfies all requirements with 0 retakes; continuous sampling
    // cannot disprove feasibility so A stays indeterminate rather than falsely unreachable.
    const ev = evaluateGradingPolicy(policy, cols, { x: null, y: 0 });
    expect(tier(ev, "A").status).toBe("indeterminate");
    expect(ev.headlineGrade).toBe("B");
    expect(ev.headlineIndeterminate).toBe(true);
  });

  test("preliminary evaluation preserves raw improvement path out of an active rescue on an open target", () => {
    const policy: GradebookGradingPolicyV1 = {
      version: 1,
      bonus_projection_mode: "assume_available",
      modifiers: [
        {
          id: "rescue-x",
          kind: "rescue",
          label: "Rescue X",
          source_column_slug: "r",
          target_slug: "x",
          lifts_from_op: "==",
          lifts_from_value: 0,
          lifts_to_value: 2,
          earned_value: 1
        },
        {
          id: "bonus-x",
          kind: "bonus_step",
          label: "Bonus X",
          source_column_slug: "x",
          steps: 1,
          earned_op: ">=",
          earned_value: 1
        }
      ],
      tiers: [
        {
          grade: "A",
          requirements: [{ kind: "count_at_least", targets: ["y"], threshold: { op: ">=", value: 2 }, min_count: 1 }]
        },
        {
          grade: "B",
          requirements: [{ kind: "count_at_least", targets: ["x"], threshold: { op: "==", value: 1 }, min_count: 1 }]
        },
        { grade: "C", requirements: [] }
      ]
    };
    const cols: GradingPolicyColumn[] = [
      { slug: "x", name: "X", max_score: 2, is_locked: false, scale: SKILL_SCALE },
      { slug: "r", name: "R", max_score: 1, is_locked: true },
      { slug: "y", name: "Y", max_score: 2, is_locked: true, scale: SKILL_SCALE }
    ];
    // Scoring raw x = 1 exits the 0 -> 2 rescue, satisfies B (x == 1) and earns bonus-x (x >= 1) -> A.
    const ev = evaluateGradingPolicy(policy, cols, { x: 0, r: 1, y: 0 });
    expect(ev.headlineGrade).toBe("A");
  });

  test("weighted average floor does not clamp negative rescued floors up to zero", () => {
    const signedScale: GradebookColumnScaleV1 = {
      version: 1,
      entries: [
        { value: 2, label: "High", tone: "success" },
        { value: 1, label: "Mid", tone: "info" },
        { value: 0, label: "Zero", tone: "neutral" },
        { value: -1, label: "Low", tone: "warning" },
        { value: -2, label: "Lowest", tone: "danger" }
      ]
    };
    const policy: GradebookGradingPolicyV1 = {
      version: 1,
      bonus_projection_mode: "assume_available",
      modifiers: [
        {
          id: "lift-neg",
          kind: "rescue",
          label: "Lift -2",
          source_column_slug: "r",
          target_slug: "x",
          lifts_from_op: "==",
          lifts_from_value: -2,
          lifts_to_value: 2,
          earned_value: 1
        }
      ],
      tiers: [
        {
          grade: "A",
          requirements: [
            {
              kind: "weighted_avg_at_least",
              items: [
                { slug: "x", weight: 1 },
                { slug: "y", weight: 1 }
              ],
              min_pct: 40
            }
          ]
        },
        { grade: "B", requirements: [] }
      ]
    };
    const cols: GradingPolicyColumn[] = [
      { slug: "x", name: "X", max_score: 2, is_locked: false, scale: signedScale },
      { slug: "y", name: "Y", max_score: 2, is_locked: true, scale: signedScale },
      { slug: "r", name: "R", max_score: 1, is_locked: true }
    ];
    // Raw improvement to -1 yields (-50% + 100%) / 2 = 25% < 40%, so A is NOT guaranteed in the floor.
    const ev = evaluateGradingPolicy(policy, cols, { x: -2, y: 2, r: 1 });
    expect(ev.earnedGrade).toBe("B");
    expect(tier(ev, "A").status).toBe("reachable");
    expect(tier(ev, "A").requirements[0].lockedIn).toBe(false);
    expect(tier(ev, "A").requirements[0].worst).toBeCloseTo(25, 5);
    expect(tier(ev, "A").requirements[0].prescription.tone).not.toBe("success");
  });

  test("open target that can improve into an automatic rescue enforces source exclusion", () => {
    const policy: GradebookGradingPolicyV1 = {
      version: 1,
      bonus_projection_mode: "assume_available",
      modifiers: [
        {
          id: "auto-rescue",
          kind: "rescue",
          label: "Auto rescue",
          source_column_slug: "x",
          target_slug: "z",
          lifts_from_op: "==",
          lifts_from_value: 1,
          lifts_to_value: 2,
          earned_value: 1
        }
      ],
      tiers: [
        {
          grade: "A",
          requirements: [
            {
              kind: "count_at_least",
              label: "X is 1",
              targets: ["x"],
              threshold: { op: "==", value: 1 },
              min_count: 1
            },
            { kind: "count_at_least", label: "Z is 1", targets: ["z"], threshold: { op: "==", value: 1 }, min_count: 1 }
          ]
        },
        { grade: "B", requirements: [] }
      ]
    };
    const cols: GradingPolicyColumn[] = [
      { slug: "x", name: "X", max_score: 2, is_locked: false, scale: SKILL_SCALE },
      { slug: "z", name: "Z", max_score: 2, is_locked: false, scale: SKILL_SCALE }
    ];
    // Any final assignment with x == 1 and raw z == 1 activates the rescue lifting z to 2, so A is impossible.
    const evOpen = evaluateGradingPolicy(policy, cols, { x: null, z: 0 });
    expect(evOpen.headlineGrade).toBe("B");
    expect(tier(evOpen, "A").status).toBe("unreachable");

    // Same when z is upcoming (null).
    const evUpcoming = evaluateGradingPolicy(policy, cols, { x: null, z: null });
    expect(evUpcoming.headlineGrade).toBe("B");
    expect(tier(evUpcoming, "A").status).toBe("unreachable");

    // Meanwhile a tier requiring x == 1 and z == 0 IS reachable because z = 0 does not trigger the rescue.
    const reachablePolicy: GradebookGradingPolicyV1 = {
      ...policy,
      tiers: [
        {
          grade: "A",
          requirements: [
            {
              kind: "count_at_least",
              label: "X is 1",
              targets: ["x"],
              threshold: { op: "==", value: 1 },
              min_count: 1
            },
            { kind: "count_at_least", label: "Z is 0", targets: ["z"], threshold: { op: "==", value: 0 }, min_count: 1 }
          ]
        },
        { grade: "B", requirements: [] }
      ]
    };
    const evReachable = evaluateGradingPolicy(reachablePolicy, cols, { x: null, z: 0 });
    expect(evReachable.headlineGrade).toBe("A");
  });

  test("proven retake budget failure keeps blockedBy retake_budget despite continuous uncertainty", () => {
    const policy: GradebookGradingPolicyV1 = {
      version: 1,
      bonus_projection_mode: "assume_available",
      shared_retake_budgets: [{ id: "zero", label: "Retakes", target_slugs: ["y"], max_upgrades: 0 }],
      modifiers: [],
      tiers: [
        {
          grade: "A",
          requirements: [
            { kind: "count_at_most", targets: ["x"], threshold: { op: ">=", value: 80 }, max_count: 0 },
            {
              kind: "count_at_most",
              targets: ["y"],
              threshold: { op: "==", value: 2 },
              max_count: 0,
              retake_budget_id: "zero"
            },
            {
              kind: "count_at_least",
              targets: ["y"],
              threshold: { op: ">=", value: 1 },
              min_count: 1,
              retake_budget_id: "zero"
            },
            {
              kind: "weighted_sum_at_least",
              terms: [
                { slug: "x", points: 100 },
                { slug: "y", points: 100 }
              ],
              min_total: 70
            }
          ]
        },
        { grade: "B", requirements: [] }
      ]
    };
    const cols: GradingPolicyColumn[] = [
      { slug: "x", name: "X", max_score: 100, is_locked: false },
      { slug: "y", name: "Y", max_score: 2, is_locked: false, scale: SKILL_SCALE }
    ];
    const ev = evaluateGradingPolicy(policy, cols, { x: null, y: 0 });
    expect(tier(ev, "A").status).toBe("unreachable");
    expect(tier(ev, "A").blockedBy).toBe("retake_budget");
  });

  test("negative upcoming scores on a signed scale do not falsely guarantee a weighted average", () => {
    const signedScale: GradebookColumnScaleV1 = {
      version: 1,
      entries: [
        { value: 2, label: "High", tone: "success" },
        { value: 1, label: "Mid", tone: "info" },
        { value: 0, label: "Zero", tone: "neutral" },
        { value: -1, label: "Low", tone: "warning" },
        { value: -2, label: "Lowest", tone: "danger" }
      ]
    };
    const policy: GradebookGradingPolicyV1 = {
      version: 1,
      bonus_projection_mode: "assume_available",
      modifiers: [],
      tiers: [
        {
          grade: "A",
          requirements: [
            {
              kind: "weighted_avg_at_least",
              items: [
                { slug: "x", weight: 1 },
                { slug: "y", weight: 1 }
              ],
              min_pct: 40
            }
          ]
        },
        { grade: "B", requirements: [] }
      ]
    };
    const cols: GradingPolicyColumn[] = [
      { slug: "x", name: "X", max_score: 2, is_locked: false, scale: signedScale },
      { slug: "y", name: "Y", max_score: 2, is_locked: true, scale: signedScale }
    ];
    const ev = evaluateGradingPolicy(policy, cols, { x: null, y: 2 });
    expect(ev.earnedGrade).toBe("B");
    expect(tier(ev, "A").status).toBe("reachable");
    expect(tier(ev, "A").requirements[0].lockedIn).toBe(false);
    expect(tier(ev, "A").requirements[0].worst).toBeCloseTo(0, 5);
  });

  test("continuous sampling marks sampled retake totals above base lower bound as approximate", () => {
    const policy: GradebookGradingPolicyV1 = {
      version: 1,
      bonus_projection_mode: "assume_available",
      shared_retake_budgets: [{ id: "one", label: "Retakes", target_slugs: ["y"], max_upgrades: 1 }],
      modifiers: [],
      tiers: [
        {
          grade: "A",
          requirements: [
            { kind: "count_at_most", targets: ["x"], threshold: { op: ">=", value: 80 }, max_count: 0 },
            {
              kind: "count_at_most",
              targets: ["y"],
              threshold: { op: "==", value: 2 },
              max_count: 0,
              retake_budget_id: "one"
            },
            {
              kind: "weighted_sum_at_least",
              terms: [
                { slug: "x", points: 100 },
                { slug: "y", points: 100 }
              ],
              min_total: 70
            }
          ]
        },
        { grade: "B", requirements: [] }
      ]
    };
    const cols: GradingPolicyColumn[] = [
      { slug: "x", name: "X", max_score: 100, is_locked: false },
      { slug: "y", name: "Y", max_score: 2, is_locked: false, scale: SKILL_SCALE }
    ];
    // Continuous interior x = 75, y = 0 satisfies every requirement with 0 retakes, so a sampled
    // feasible assignment using 1 retake must be reported as an upper bound ("uses at most 1 of 1").
    const ev = evaluateGradingPolicy(policy, cols, { x: null, y: 0 });
    expect(tier(ev, "A").status).toBe("reachable");
    expect(texts(tier(ev, "A")).some((t) => /uses at most 1 of 1/.test(t))).toBe(true);
  });
});

describe("ADR amendment (closes_at, topic standing from attempts, attempt-column budgets) & Appendix B", () => {
  const ATTENDANCE_SCALE: GradebookColumnScaleV1 = {
    version: 1,
    entries: [{ value: 1, label: "Participated", tone: "neutral" }]
  };
  const BUMP_SCALE: GradebookColumnScaleV1 = {
    version: 1,
    entries: [
      { value: 2, label: "Earned", tone: "success" },
      { value: 1, label: "Still possible", tone: "info" },
      { value: 0, label: "Out of reach", tone: "neutral" }
    ]
  };

  function buildCS2000Spring2027() {
    const columns: GradingPolicyColumn[] = [];
    const topics: Array<{ id: number; name: string; standing_column_id: number; standing_rule: string }> = [];
    let nextId = 1;

    const windowClose = (k: number) =>
      k <= 4 ? "2027-02-18T23:59:59Z" : k <= 8 ? "2027-04-01T23:59:59Z" : "2027-04-24T23:59:59Z";

    for (let k = 0; k < 13; k++) {
      const topicId = k + 1;
      const standingId = nextId++;
      topics.push({
        id: topicId,
        name: `Skill ${k}`,
        standing_column_id: standingId,
        standing_rule: "best"
      });
      columns.push({
        id: standingId,
        slug: `skill-${k}`,
        name: `Skill ${k}`,
        max_score: 2,
        is_locked: false,
        scale: SKILL_SCALE
      });
      for (let a = 1; a <= 4; a++) {
        columns.push({
          id: nextId++,
          slug: `a${a}-skill-${k}`,
          name: `Skill ${k} Attempt ${a}`,
          max_score: 2,
          is_locked: false,
          closes_at: windowClose(k),
          topic_id: topicId,
          attempt_number: a,
          scale: SKILL_SCALE
        });
      }
      columns.push({
        id: nextId++,
        slug: `final-skill-${k}`,
        name: `Skill ${k} Final`,
        max_score: 2,
        is_locked: false,
        closes_at: "2027-05-01T23:59:59Z",
        topic_id: topicId,
        attempt_number: 5,
        scale: SKILL_SCALE
      });
    }

    const critCloses = [
      "2027-02-08T00:00:00Z",
      "2027-02-22T00:00:00Z",
      "2027-03-08T00:00:00Z",
      "2027-03-22T00:00:00Z",
      "2027-04-12T00:00:00Z",
      "2027-04-26T00:00:00Z"
    ];
    for (let i = 0; i < 6; i++) {
      columns.push({
        id: nextId++,
        slug: `crit-${i + 1}`,
        name: `Crit ${i + 1}`,
        max_score: 100,
        is_locked: false,
        closes_at: critCloses[i]
      });
    }

    const pairingCloses = ["2027-03-01T00:00:00Z", "2027-04-12T00:00:00Z", "2027-04-26T00:00:00Z"];
    for (let i = 0; i < 3; i++) {
      columns.push({
        id: nextId++,
        slug: `pairing-${i + 1}`,
        name: `Pairing ${i + 1}`,
        max_score: 100,
        is_locked: false,
        closes_at: pairingCloses[i]
      });
    }

    for (let i = 1; i <= 33; i++) {
      const dayOffset = i * 3;
      const d = new Date(Date.UTC(2027, 0, 10 + dayOffset));
      columns.push({
        id: nextId++,
        slug: `class-${i}`,
        name: `Class ${i}`,
        max_score: 1,
        is_locked: false,
        closes_at: d.toISOString(),
        optional_for_completeness: true,
        scale: ATTENDANCE_SCALE
      });
    }
    for (let i = 0; i < 7; i++) {
      const d = new Date(Date.UTC(2027, 0, 20 + i * 14));
      columns.push({
        id: nextId++,
        slug: `practice-lab-${i}`,
        name: `Practice Lab ${i}`,
        max_score: 1,
        is_locked: false,
        closes_at: d.toISOString(),
        optional_for_completeness: true,
        scale: ATTENDANCE_SCALE
      });
    }
    columns.push(
      { id: nextId++, slug: "bump-classes", name: "Class Bump", max_score: 2, is_locked: false, scale: BUMP_SCALE },
      { id: nextId++, slug: "bump-labs", name: "Lab Bump", max_score: 2, is_locked: false, scale: BUMP_SCALE }
    );

    const skillReqs = (meets: number | null, approachingMax: number | null, notAppMax: number) => {
      const reqs: GradebookGradingPolicyV1["tiers"][number]["requirements"] = [];
      if (meets !== null) {
        reqs.push({
          kind: "count_at_least",
          label: "Meets",
          targets: ["skill-*"],
          threshold: { op: ">=", value: 2 },
          min_count: meets,
          retake_budget_id: "finals-reattempts"
        });
      }
      if (approachingMax !== null) {
        reqs.push({
          kind: "count_at_most",
          label: "Approaching",
          targets: ["skill-*"],
          threshold: { op: "==", value: 1 },
          max_count: approachingMax,
          retake_budget_id: "finals-reattempts"
        });
      }
      reqs.push({
        kind: "count_at_most",
        label: "Not approaching",
        targets: ["skill-*"],
        threshold: { op: "==", value: 0 },
        max_count: notAppMax,
        retake_budget_id: "finals-reattempts"
      });
      return reqs;
    };

    const policy: GradebookGradingPolicyV1 = {
      version: 1,
      bonus_projection_mode: "assume_available",
      shared_retake_budgets: [
        {
          id: "finals-reattempts",
          label: "Finals-period re-attempts",
          target_slugs: ["final-skill-*"],
          max_upgrades: 2
        }
      ],
      modifiers: [
        {
          id: "class-participation",
          kind: "bonus_step",
          label: "Class participation",
          source_column_slug: "bump-classes",
          steps: 1,
          earned_value: 2,
          available_value: 1,
          forfeited_value: 0
        },
        {
          id: "practice-labs",
          kind: "bonus_step",
          label: "Practice labs",
          source_column_slug: "bump-labs",
          steps: 1,
          earned_value: 2,
          available_value: 1,
          forfeited_value: 0
        }
      ],
      tiers: [
        {
          grade: "A",
          requirements: [
            ...skillReqs(12, 1, 0),
            {
              kind: "weighted_avg_at_least",
              label: "Assignment Crit Average",
              items: [{ slug: "crit-*", weight: 1 }],
              min_pct: 80
            },
            {
              kind: "weighted_avg_at_least",
              label: "Pairing Session Average",
              items: [{ slug: "pairing-*", weight: 1 }],
              min_pct: 70
            }
          ]
        },
        {
          grade: "A-",
          requirements: [
            ...skillReqs(12, 1, 0),
            {
              kind: "weighted_avg_at_least",
              label: "Assignment Crit Average",
              items: [{ slug: "crit-*", weight: 1 }],
              min_pct: 75
            },
            {
              kind: "weighted_avg_at_least",
              label: "Pairing Session Average",
              items: [{ slug: "pairing-*", weight: 1 }],
              min_pct: 65
            }
          ]
        },
        {
          grade: "B+",
          requirements: [
            ...skillReqs(9, 4, 0),
            {
              kind: "weighted_avg_at_least",
              label: "Assignment Crit Average",
              items: [{ slug: "crit-*", weight: 1 }],
              min_pct: 70
            },
            {
              kind: "weighted_avg_at_least",
              label: "Pairing Session Average",
              items: [{ slug: "pairing-*", weight: 1 }],
              min_pct: 55
            }
          ]
        },
        {
          grade: "B",
          requirements: [
            ...skillReqs(9, 4, 0),
            {
              kind: "weighted_avg_at_least",
              label: "Assignment Crit Average",
              items: [{ slug: "crit-*", weight: 1 }],
              min_pct: 65
            },
            {
              kind: "weighted_avg_at_least",
              label: "Pairing Session Average",
              items: [{ slug: "pairing-*", weight: 1 }],
              min_pct: 50
            }
          ]
        },
        {
          grade: "B-",
          requirements: [
            ...skillReqs(9, 4, 0),
            {
              kind: "weighted_avg_at_least",
              label: "Assignment Crit Average",
              items: [{ slug: "crit-*", weight: 1 }],
              min_pct: 60
            },
            {
              kind: "weighted_avg_at_least",
              label: "Pairing Session Average",
              items: [{ slug: "pairing-*", weight: 1 }],
              min_pct: 40
            }
          ]
        },
        {
          grade: "C+",
          requirements: [
            ...skillReqs(7, null, 1),
            {
              kind: "weighted_avg_at_least",
              label: "Assignment Crit Average",
              items: [{ slug: "crit-*", weight: 1 }],
              min_pct: 55
            },
            {
              kind: "weighted_avg_at_least",
              label: "Pairing Session Average",
              items: [{ slug: "pairing-*", weight: 1 }],
              min_pct: 30
            }
          ]
        },
        {
          grade: "C",
          requirements: [
            ...skillReqs(7, null, 1),
            {
              kind: "weighted_avg_at_least",
              label: "Assignment Crit Average",
              items: [{ slug: "crit-*", weight: 1 }],
              min_pct: 50
            },
            {
              kind: "weighted_avg_at_least",
              label: "Pairing Session Average",
              items: [{ slug: "pairing-*", weight: 1 }],
              min_pct: 25
            }
          ]
        },
        {
          grade: "C-",
          requirements: [
            ...skillReqs(7, null, 1),
            {
              kind: "weighted_avg_at_least",
              label: "Assignment Crit Average",
              items: [{ slug: "crit-*", weight: 1 }],
              min_pct: 45
            },
            {
              kind: "weighted_avg_at_least",
              label: "Pairing Session Average",
              items: [{ slug: "pairing-*", weight: 1 }],
              min_pct: 20
            }
          ]
        },
        {
          grade: "D+",
          requirements: [
            ...skillReqs(null, null, 5),
            {
              kind: "weighted_avg_at_least",
              label: "Assignment Crit Average",
              items: [{ slug: "crit-*", weight: 1 }],
              min_pct: 40
            }
          ]
        },
        {
          grade: "D",
          requirements: [
            ...skillReqs(null, null, 5),
            {
              kind: "weighted_avg_at_least",
              label: "Assignment Crit Average",
              items: [{ slug: "crit-*", weight: 1 }],
              min_pct: 35
            }
          ]
        },
        {
          grade: "D-",
          requirements: [...skillReqs(null, null, 5)]
        }
      ]
    };

    return { policy, columns, topics };
  }

  test("Appendix B Case 1 (Feb 8): closed blank crit-1 counts as 0; best crit avg 83.3%", () => {
    const { policy, columns, topics } = buildCS2000Spring2027();
    const ev = evaluateGradingPolicy(
      policy,
      columns,
      { "bump-classes": 1, "bump-labs": 1 },
      { now: new Date("2027-02-08T12:00:00Z"), topics }
    );
    const critReq = tier(ev, "A").requirements.find((r) => r.label === "Assignment Crit Average")!;
    expect(critReq.best).toBeCloseTo((500 / 600) * 100, 1); // 83.33%
    expect(critReq.reachable).toBe(true);
    expect(ev.triageFlags.hasMissingClosed).toBe(true);
    // Before crit-1 closes, crit-1 is still open and best avg is 100%.
    const evBefore = evaluateGradingPolicy(
      policy,
      columns,
      { "bump-classes": 1, "bump-labs": 1 },
      { now: new Date("2027-02-07T12:00:00Z"), topics }
    );
    const critReqBefore = tier(evBefore, "A").requirements.find((r) => r.label === "Assignment Crit Average")!;
    expect(critReqBefore.best).toBeCloseTo(100, 5);
    expect(evBefore.triageFlags.hasMissingClosed).toBe(false);
  });

  test("Appendix B Cases 2 & 3 (Mar 19 / Apr 1): bump-classes forfeited vs earned; optional closed blanks do not raise Missing work", () => {
    const { policy, columns, topics } = buildCS2000Spring2027();
    const valuesForfeited: Record<string, number> = {
      "crit-1": 90,
      "crit-2": 90,
      "crit-3": 90,
      "pairing-1": 90,
      "bump-classes": 0,
      "bump-labs": 1
    };
    for (let k = 0; k <= 4; k++) valuesForfeited[`a1-skill-${k}`] = 2;
    const evForfeited = evaluateGradingPolicy(policy, columns, valuesForfeited, {
      now: new Date("2027-03-19T12:00:00Z"),
      topics
    });
    expect(evForfeited.modifiers.find((m) => m.id === "class-participation")?.state).toBe("forfeited");
    expect(evForfeited.triageFlags.bonusMissed).toBe(true);
    // Optional class-* and attempt columns closed blank must NOT trigger hasMissingClosed.
    expect(evForfeited.triageFlags.hasMissingClosed).toBe(false);

    const evEarned = evaluateGradingPolicy(
      policy,
      columns,
      { ...valuesForfeited, "bump-classes": 2 },
      { now: new Date("2027-04-01T12:00:00Z"), topics }
    );
    expect(evEarned.modifiers.find((m) => m.id === "class-participation")?.state).toBe("earned");
  });

  test("Appendix B Case 4 (Mar 1): never attempted skill 3 -> Not approaching; Meets only via finals re-attempt", () => {
    const { policy, columns, topics } = buildCS2000Spring2027();
    const values: Record<string, number> = {
      "crit-1": 90,
      "crit-2": 90,
      "pairing-1": 90,
      "bump-classes": 1,
      "bump-labs": 1
    };
    // Skills 0, 1, 2, 4 all Meets; Skill 3 never attempted (all 4 window attempts closed Feb 18).
    for (const k of [0, 1, 2, 4]) values[`a1-skill-${k}`] = 2;
    const ev = evaluateGradingPolicy(policy, columns, values, {
      now: new Date("2027-03-01T12:00:00Z"),
      topics
    });
    // On Mar 1, final-skill-3 is still open so skill-3 is NOT yet missing-closed (worst=0, best=2 via finals budget).
    expect(ev.triageFlags.hasMissingClosed).toBe(false);
    // A is still reachable because final-skill-3 is open (uses 1 of 2 finals re-attempts).
    expect(tier(ev, "A").status).toBe("reachable");
    expect(texts(tier(ev, "A")).some((t) => /1 of 2/.test(t))).toBe(true);
    // Once May 1 passes and final-skill-3 also closes, skill-3 becomes missing (hasMissingClosed) and A becomes unreachable.
    const evAfterFinals = evaluateGradingPolicy(policy, columns, values, {
      now: new Date("2027-05-02T12:00:00Z"),
      topics
    });
    expect(evAfterFinals.triageFlags.hasMissingClosed).toBe(true);
    expect(tier(evAfterFinals, "A").status).toBe("unreachable");
    // If all 2 finals re-attempts were already spent on other skills, A becomes unreachable even on Mar 1.
    const evBudgetSpent = evaluateGradingPolicy(
      policy,
      columns,
      { ...values, "final-skill-0": 2, "final-skill-1": 2 },
      { now: new Date("2027-03-01T12:00:00Z"), topics }
    );
    expect(tier(evBudgetSpent, "A").status).toBe("unreachable");
    expect(tier(evBudgetSpent, "A").blockedBy).toBe("retake_budget");
  });

  test("Appendix B Case 5 (Mar 25): all 4 window attempts used on skill 6 (best Approaching) -> Meets only via finals re-attempt", () => {
    const { policy, columns, topics } = buildCS2000Spring2027();
    const values: Record<string, number> = {
      "crit-1": 90,
      "crit-2": 90,
      "crit-3": 90,
      "crit-4": 90,
      "pairing-1": 90,
      "bump-classes": 1,
      "bump-labs": 1
    };
    // Skills 0..4: 3 Meets, 2 Approaching (window closed Feb 18) -> already need 1 finals re-attempt to get <= 1 Approaching.
    values["a1-skill-0"] = 2;
    values["a1-skill-1"] = 2;
    values["a1-skill-2"] = 2;
    values["a1-skill-3"] = 1;
    values["a1-skill-4"] = 1;
    // Skill 6: all 4 window attempts used, best is Approaching (1) even though Apr 1 window is still open!
    values["a1-skill-6"] = 0;
    values["a2-skill-6"] = 1;
    values["a3-skill-6"] = 1;
    values["a4-skill-6"] = 1;
    // Skills 5, 7, 8: Meets.
    values["a1-skill-5"] = 2;
    values["a1-skill-7"] = 2;
    values["a1-skill-8"] = 2;

    const ev = evaluateGradingPolicy(policy, columns, values, {
      now: new Date("2027-03-25T12:00:00Z"),
      topics
    });
    // Skills 3, 4, 6 are all Approaching with no free attempts left -> need 2 of 2 finals re-attempts for A (12 Meets, <=1 Approaching).
    expect(tier(ev, "A").status).toBe("reachable");
    expect(texts(tier(ev, "A")).some((t) => /2 of 2/.test(t))).toBe(true);
    // If skill 5 also used all 4 attempts at Approaching, 3 upgrades would be needed -> A unreachable directly!
    const evOver = evaluateGradingPolicy(
      policy,
      columns,
      {
        ...values,
        "a1-skill-5": 1,
        "a2-skill-5": 1,
        "a3-skill-5": 1,
        "a4-skill-5": 1
      },
      { now: new Date("2027-03-25T12:00:00Z"), topics, projectionMode: "base_only" }
    );
    expect(tier(evOver, "A").status).toBe("unreachable");
    expect(tier(evOver, "A").blockedBy).toBe("retake_budget");
  });

  test("Appendix B Case 6 (Mar 22): skills 0-4 (3M,2A) + skills 5-8 (2M,2A, 1 att each) -> A reachable without bumps", () => {
    const { policy, columns, topics } = buildCS2000Spring2027();
    const values: Record<string, number> = {
      "crit-1": 90,
      "crit-2": 90,
      "crit-3": 90,
      "crit-4": 90,
      "pairing-1": 90,
      "bump-classes": 0,
      "bump-labs": 0,
      // Skills 0-4: 3 Meets, 2 Approaching (window closed Feb 18)
      "a1-skill-0": 2,
      "a1-skill-1": 2,
      "a1-skill-2": 2,
      "a1-skill-3": 1,
      "a1-skill-4": 1,
      // Skills 5-8: 2 Meets, 2 Approaching, 1 attempt each (window open until Apr 1 -> free attempts remain!)
      "a1-skill-5": 2,
      "a1-skill-6": 2,
      "a1-skill-7": 1,
      "a1-skill-8": 1
    };
    const ev = evaluateGradingPolicy(policy, columns, values, {
      now: new Date("2027-03-22T12:00:00Z"),
      topics
    });
    expect(ev.baseHeadlineGrade).toBe("A");
    expect(ev.headlineGrade).toBe("A");
    expect(tier(ev, "A").status).toBe("reachable");
    // Only 1 finals re-attempt needed (12 Meets allows 1 Approaching; skills 7 & 8 upgrade for free on a2-skill-7/8).
    expect(texts(tier(ev, "A")).some((t) => /1 of 2/.test(t))).toBe(true);
  });

  test("Appendix B Case 7 (Mar 22): skills 0-4 (1M,4A) + skills 5-8 (2M,2A, 1 att each) -> B+ base, A only with both bumps", () => {
    const { policy, columns, topics } = buildCS2000Spring2027();
    const values: Record<string, number> = {
      "crit-1": 90,
      "crit-2": 90,
      "crit-3": 90,
      "crit-4": 90,
      "pairing-1": 90,
      "bump-classes": 1,
      "bump-labs": 1,
      // Skills 0-4: 1 Meets, 4 Approaching (window closed Feb 18) -> needs 3 finals re-attempts for 12 Meets, max is 2!
      "a1-skill-0": 2,
      "a1-skill-1": 1,
      "a1-skill-2": 1,
      "a1-skill-3": 1,
      "a1-skill-4": 1,
      // Skills 5-8: 2 Meets, 2 Approaching, 1 attempt each
      "a1-skill-5": 2,
      "a1-skill-6": 2,
      "a1-skill-7": 1,
      "a1-skill-8": 1
    };
    const ev = evaluateGradingPolicy(policy, columns, values, {
      now: new Date("2027-03-22T12:00:00Z"),
      topics
    });
    expect(tier(ev, "A").status).toBe("reachable_via_modifier");
    expect(tier(ev, "A-").status).toBe("reachable_via_modifier");
    expect(tier(ev, "B+").status).toBe("reachable");
    expect(ev.baseHeadlineGrade).toBe("B+");
    expect(ev.headlineGrade).toBe("A"); // B+ + 2 bumps (class + labs) -> A- -> A
    expect(ev.triageFlags.bonusDependent).toBe(true);
    // With both bumps forfeited (or in base_only mode), A and A- are unreachable due to retake_budget.
    const evNoBumps = evaluateGradingPolicy(policy, columns, values, {
      now: new Date("2027-03-22T12:00:00Z"),
      topics,
      projectionMode: "base_only"
    });
    expect(tier(evNoBumps, "A").status).toBe("unreachable");
    expect(tier(evNoBumps, "A").blockedBy).toBe("retake_budget");
    expect(evNoBumps.headlineGrade).toBe("B+");
  });

  test("score_override on topic standing supersedes attempts; locking standing closes its attempts", () => {
    const { policy, columns, topics } = buildCS2000Spring2027();
    // Override skill-0 standing to 2 even though no attempt was recorded; mark skill-0 locked so attempts close.
    const lockedCols = columns.map((c) => (c.slug === "skill-5" ? { ...c, is_locked: true } : c));
    const ev = evaluateGradingPolicy(
      policy,
      lockedCols,
      {
        "skill-0": { score: 2, score_override: 2 },
        "a1-skill-5": 0 // window open on Mar 22, but skill-5 standing is locked -> cannot improve!
      },
      { now: new Date("2027-03-22T12:00:00Z"), topics }
    );
    // skill-5 is locked at 0 (Not approaching), so A (<= 0 Not approaching) is unreachable!
    expect(tier(ev, "A").status).toBe("unreachable");
    // skill-0 override counts as Meets (2) toward locked-in count.
    expect(tier(ev, "A").requirements[0].worst).toBeGreaterThanOrEqual(1);
  });

  test("CodeRabbit Major [9]: unavailable instructor-only column matching partial wildcard makes tier indeterminate", () => {
    const policy: GradebookGradingPolicyV1 = {
      version: 1,
      bonus_projection_mode: "assume_available",
      modifiers: [],
      tiers: [
        {
          grade: "A",
          requirements: [
            { kind: "count_at_most", targets: ["flag-*"], threshold: { op: ">=", value: 1 }, max_count: 0 }
          ]
        },
        { grade: "B", requirements: [] }
      ]
    };
    const cols: GradingPolicyColumn[] = [
      { slug: "flag-public", name: "Public Flag", max_score: 1, is_locked: true },
      { slug: "flag-hidden", name: "Hidden Flag", max_score: 1, is_locked: true, unavailable: true }
    ];
    const ev = evaluateGradingPolicy(policy, cols, { "flag-public": 0 });
    expect(tier(ev, "A").status).toBe("indeterminate");
    expect(ev.earnedGrade).toBe("B");
    expect(ev.headlineIndeterminate).toBe(true);
  });

  test("CodeRabbit Major [10]: monotone overlapping unbudgeted & finite-budgeted requirements enforce budget jointly", () => {
    const policy: GradebookGradingPolicyV1 = {
      version: 1,
      bonus_projection_mode: "assume_available",
      shared_retake_budgets: [{ id: "one", label: "Retakes", target_slugs: ["s-*"], max_upgrades: 1 }],
      modifiers: [],
      tiers: [
        {
          grade: "A",
          requirements: [
            { kind: "count_at_least", targets: ["s-*"], threshold: { op: ">=", value: 1 }, min_count: 2 },
            {
              kind: "count_at_least",
              targets: ["s-*"],
              threshold: { op: ">=", value: 2 },
              min_count: 2,
              retake_budget_id: "one"
            }
          ]
        },
        { grade: "B", requirements: [] }
      ]
    };
    const cols: GradingPolicyColumn[] = [
      { slug: "s-1", name: "S1", max_score: 2, is_locked: false, scale: SKILL_SCALE },
      { slug: "s-2", name: "S2", max_score: 2, is_locked: false, scale: SKILL_SCALE }
    ];
    // Both s-1 and s-2 are already 0 (graded); reaching 2 at >= 2 needs 2 upgrades, exceeding budget of 1.
    const ev = evaluateGradingPolicy(policy, cols, { "s-1": 0, "s-2": 0 });
    expect(tier(ev, "A").status).toBe("unreachable");
    expect(tier(ev, "A").blockedBy).toBe("retake_budget");
  });

  test("CodeRabbit Major [11]: rescue eligible_when open watched column checked jointly with tier requirements", () => {
    const policy: GradebookGradingPolicyV1 = {
      version: 1,
      bonus_projection_mode: "assume_available",
      modifiers: [
        {
          id: "rescue-x",
          kind: "rescue",
          label: "Rescue X",
          source_column_slug: "r",
          target_slug: "x",
          lifts_from_op: "==",
          lifts_from_value: 0,
          lifts_to_value: 2,
          earned_value: 1,
          eligible_when: { no_unmet_slugs: ["w"] }
        }
      ],
      tiers: [
        {
          grade: "A",
          requirements: [
            { kind: "count_at_least", targets: ["x"], threshold: { op: ">=", value: 2 }, min_count: 1 },
            // Forces w to be 0 (unmet!), which simultaneously disqualifies rescue-x!
            { kind: "count_at_most", targets: ["w"], threshold: { op: ">=", value: 1 }, max_count: 0 }
          ]
        },
        { grade: "B", requirements: [] }
      ]
    };
    const cols: GradingPolicyColumn[] = [
      { slug: "x", name: "X", max_score: 2, is_locked: true, scale: SKILL_SCALE },
      { slug: "r", name: "R", max_score: 1, is_locked: true },
      { slug: "w", name: "W", max_score: 2, is_locked: false, scale: SKILL_SCALE }
    ];
    // x is locked at 0 and can only reach 2 via rescue-x, which requires w > 0, while A requires w == 0.
    const ev = evaluateGradingPolicy(policy, cols, { x: 0, r: 1, w: null });
    expect(tier(ev, "A").status).toBe("unreachable");
    expect(ev.headlineGrade).toBe("B");
  });

  test("CodeRabbit Major [12]: open untriggered cap checked jointly against score assignments confirming higher tier", () => {
    const policy: GradebookGradingPolicyV1 = {
      version: 1,
      bonus_projection_mode: "assume_available",
      modifiers: [
        {
          id: "cap-b",
          kind: "cap",
          label: "Cap at B",
          source_column_slug: "x",
          max_grade: "B",
          threshold_op: ">=",
          threshold_value: 2
        }
      ],
      tiers: [
        {
          grade: "A",
          requirements: [{ kind: "count_at_least", targets: ["x"], threshold: { op: ">=", value: 2 }, min_count: 1 }]
        },
        { grade: "B", requirements: [] }
      ]
    };
    const cols: GradingPolicyColumn[] = [{ slug: "x", name: "X", max_score: 2, is_locked: false, scale: SKILL_SCALE }];
    // Reaching A requires x >= 2, which triggers cap-b (capped at B). Headline must be B, not A!
    const ev = evaluateGradingPolicy(policy, cols, { x: null });
    expect(ev.headlineGrade).toBe("B");
    expect(tier(ev, "A").status).toBe("unreachable");
    expect(tier(ev, "A").blockedBy).toBe("cap");
  });

  test("policyGradeToNumericRank / policyNumericRankToGrade round-trip standard and custom ladders", () => {
    const std = buildCS2000Spring2027().policy;
    expect(policyGradeToNumericRank(std, "A")).toBe(11);
    expect(policyGradeToNumericRank(std, "B+")).toBe(9);
    expect(policyGradeToNumericRank(std, "F")).toBe(0);
    expect(policyNumericRankToGrade(std, 11)).toBe("A");
    expect(policyNumericRankToGrade(std, 9)).toBe("B+");
    expect(policyNumericRankToGrade(std, 0)).toBe("F");

    const custom: GradebookGradingPolicyV1 = {
      version: 1,
      bonus_projection_mode: "assume_available",
      fallback_grade: "Incomplete",
      modifiers: [],
      tiers: [
        { grade: "Honors", requirements: [] },
        { grade: "Pass", requirements: [] }
      ]
    };
    expect(policyGradeToNumericRank(custom, "Honors")).toBe(2);
    expect(policyGradeToNumericRank(custom, "Pass")).toBe(1);
    expect(policyGradeToNumericRank(custom, "Incomplete")).toBe(0);
    expect(policyNumericRankToGrade(custom, 2)).toBe("Honors");
    expect(policyNumericRankToGrade(custom, 0)).toBe("Incomplete");
  });

  test("Codex #3: bonus step cannot bypass an open cap triggered by the same score assignment", () => {
    const binaryScale: GradebookColumnScaleV1 = {
      version: 1,
      entries: [
        { value: 1, label: "Yes", tone: "success" },
        { value: 0, label: "No", tone: "danger" }
      ]
    };
    const policy: GradebookGradingPolicyV1 = {
      version: 1,
      bonus_projection_mode: "assume_available",
      modifiers: [
        {
          id: "bonus-x",
          kind: "bonus_step",
          label: "Bonus X",
          source_column_slug: "x",
          steps: 1,
          earned_value: 1
        },
        {
          id: "cap-x",
          kind: "cap",
          label: "Cap at B",
          source_column_slug: "x",
          max_grade: "B",
          threshold_op: ">=",
          threshold_value: 1
        }
      ],
      tiers: [
        {
          grade: "A",
          requirements: [{ kind: "count_at_least", targets: ["y"], threshold: { op: ">=", value: 1 }, min_count: 1 }]
        },
        { grade: "B", requirements: [] }
      ]
    };
    const cols: GradingPolicyColumn[] = [
      { slug: "x", name: "X", max_score: 1, is_locked: false, scale: binaryScale },
      { slug: "y", name: "Y", max_score: 1, is_locked: true, scale: binaryScale }
    ];
    // y is locked at 0 so A is unreachable directly; earning bonus-x requires x=1, which triggers cap-x (max B).
    const ev = evaluateGradingPolicy(policy, cols, { x: null, y: 0 });
    expect(ev.headlineGrade).toBe("B");
    expect(tier(ev, "A").status).toBe("unreachable");
  });

  test("Codex #4: rescue eligible_when and cap avoidance conflict even when watched column has no direct tier requirement", () => {
    const binaryScale: GradebookColumnScaleV1 = {
      version: 1,
      entries: [
        { value: 1, label: "Yes", tone: "success" },
        { value: 0, label: "No", tone: "danger" }
      ]
    };
    const policy: GradebookGradingPolicyV1 = {
      version: 1,
      bonus_projection_mode: "assume_available",
      modifiers: [
        {
          id: "rescue-y",
          kind: "rescue",
          label: "Rescue Y",
          source_column_slug: "r",
          target_slug: "y",
          lifts_from_op: "==",
          lifts_from_value: 0,
          lifts_to_value: 2,
          earned_value: 1,
          eligible_when: { no_unmet_slugs: ["x"], fail_value: 0 }
        },
        {
          id: "cap-x",
          kind: "cap",
          label: "Cap at B",
          source_column_slug: "x",
          max_grade: "B",
          threshold_op: ">=",
          threshold_value: 1
        }
      ],
      tiers: [
        {
          grade: "A",
          requirements: [{ kind: "count_at_least", targets: ["y"], threshold: { op: ">=", value: 2 }, min_count: 1 }]
        },
        { grade: "B", requirements: [] }
      ]
    };
    const cols: GradingPolicyColumn[] = [
      { slug: "x", name: "X", max_score: 1, is_locked: false, scale: binaryScale },
      { slug: "y", name: "Y", max_score: 2, is_locked: true, scale: SKILL_SCALE },
      { slug: "r", name: "R", max_score: 1, is_locked: true }
    ];
    // Rescue needs x != 0 (so x = 1 on binary [0,1]), which simultaneously triggers cap-x (max B).
    const ev = evaluateGradingPolicy(policy, cols, { x: null, y: 0, r: 1 });
    expect(ev.headlineGrade).toBe("B");
    expect(tier(ev, "A").status).toBe("unreachable");
  });

  test("Codex #5: alternative attempt budgets pick an available budget rather than charging an exhausted one, and direct requirements on budgeted attempt columns obey capacity", () => {
    const policy: GradebookGradingPolicyV1 = {
      version: 1,
      bonus_projection_mode: "assume_available",
      shared_retake_budgets: [
        { id: "b1", label: "Budget 1", target_slugs: ["att-a-*"], max_upgrades: 0 },
        { id: "b2", label: "Budget 2", target_slugs: ["att-b-*"], max_upgrades: 1 }
      ],
      modifiers: [],
      tiers: [
        {
          grade: "A",
          requirements: [
            {
              kind: "count_at_least",
              targets: ["skill-0"],
              threshold: { op: ">=", value: 2 },
              min_count: 1,
              retake_budget_id: "b2"
            }
          ]
        },
        { grade: "B", requirements: [] }
      ]
    };
    const cols: GradingPolicyColumn[] = [
      { id: 1, slug: "skill-0", name: "Skill 0", max_score: 2, is_locked: false, scale: SKILL_SCALE },
      {
        id: 2,
        slug: "att-a-0",
        name: "Att A",
        max_score: 2,
        is_locked: false,
        topic_id: 1,
        attempt_number: 1,
        scale: SKILL_SCALE
      },
      {
        id: 3,
        slug: "att-b-0",
        name: "Att B",
        max_score: 2,
        is_locked: false,
        topic_id: 1,
        attempt_number: 2,
        scale: SKILL_SCALE
      }
    ];
    const topics = [{ id: 1, standing_column_id: 1, standing_rule: "best" }];
    // b1 is exhausted (max_upgrades: 0), but att-b-0 is available under b2 (max_upgrades: 1) -> A is reachable!
    const ev = evaluateGradingPolicy(policy, cols, {}, { topics });
    expect(ev.headlineGrade).toBe("A");
    expect(tier(ev, "A").status).toBe("reachable");

    // Direct requirement on a budgeted attempt column with 0 remaining capacity must NOT bypass the budget.
    const directPolicy: GradebookGradingPolicyV1 = {
      version: 1,
      bonus_projection_mode: "assume_available",
      shared_retake_budgets: [{ id: "b1", label: "Budget 1", target_slugs: ["att-a-*"], max_upgrades: 0 }],
      modifiers: [],
      tiers: [
        {
          grade: "A",
          requirements: [
            { kind: "count_at_least", targets: ["att-a-0"], threshold: { op: ">=", value: 2 }, min_count: 1 }
          ]
        },
        { grade: "B", requirements: [] }
      ]
    };
    const evDirect = evaluateGradingPolicy(directPolicy, cols, {}, { topics });
    expect(evDirect.headlineGrade).toBe("B");
    expect(tier(evDirect, "A").status).toBe("unreachable");

    // Standing + underlying attempt in the same tier share one attempt and must charge only 1 budget slot.
    const sharedAttemptPolicy: GradebookGradingPolicyV1 = {
      version: 1,
      bonus_projection_mode: "assume_available",
      shared_retake_budgets: [{ id: "rt", label: "Retake", target_slugs: ["att-a-*"], max_upgrades: 1 }],
      modifiers: [],
      tiers: [
        {
          grade: "A",
          requirements: [
            {
              kind: "count_at_least",
              targets: ["skill-0"],
              threshold: { op: ">=", value: 2 },
              min_count: 1,
              retake_budget_id: "rt"
            },
            {
              kind: "count_at_least",
              targets: ["att-a-0"],
              threshold: { op: ">=", value: 2 },
              min_count: 1,
              retake_budget_id: "rt"
            }
          ]
        },
        { grade: "B", requirements: [] }
      ]
    };
    const singleAttemptCols = cols.filter((c) => c.slug !== "att-b-0");
    const evShared = evaluateGradingPolicy(sharedAttemptPolicy, singleAttemptCols, {}, { topics });
    expect(evShared.headlineGrade).toBe("A");
    expect(tier(evShared, "A").status).toBe("reachable");
    expect(tier(evShared, "A").retakesNeeded.rt).toBe(1);

    // A synthetic unavailable placeholder matching an attempt budget wildcard must NOT downgrade
    // the attempt budget into a plain budget.
    const colsWithHiddenPlaceholder: GradingPolicyColumn[] = [
      ...singleAttemptCols,
      {
        id: -1,
        slug: "att-a-__hidden_0__",
        name: "att-a-__hidden_0__",
        max_score: null,
        is_locked: false,
        unavailable: true
      }
    ];
    const evHidden = evaluateGradingPolicy(directPolicy, colsWithHiddenPlaceholder, {}, { topics });
    expect(evHidden.headlineGrade).toBe("B");
    expect(tier(evHidden, "A").status).toBe("unreachable");
  });

  test("CodeRabbit #14: best topic standing is derived from selected attempt scores (no inconsistent joint assignment)", () => {
    const singleAttemptCols: GradingPolicyColumn[] = [
      { id: 1, slug: "skill-0", name: "Skill 0", max_score: 2, is_locked: false, scale: SKILL_SCALE },
      {
        id: 2,
        slug: "att-a-0",
        name: "Att A",
        max_score: 2,
        is_locked: false,
        topic_id: 1,
        attempt_number: 1,
        scale: SKILL_SCALE
      }
    ];
    const topics = [{ id: 1, standing_column_id: 1, standing_rule: "best" }];

    // Contradictory: single blank 0/1/2 attempt, budget 1, requiring BOTH standing >= 2 AND attempt == 1.
    const inconsistentPolicy: GradebookGradingPolicyV1 = {
      version: 1,
      bonus_projection_mode: "assume_available",
      shared_retake_budgets: [{ id: "rt", label: "Retake", target_slugs: ["att-a-*"], max_upgrades: 1 }],
      modifiers: [],
      tiers: [
        {
          grade: "A",
          requirements: [
            {
              kind: "count_at_least",
              targets: ["skill-0"],
              threshold: { op: ">=", value: 2 },
              min_count: 1,
              retake_budget_id: "rt"
            },
            {
              kind: "count_at_least",
              targets: ["att-a-0"],
              threshold: { op: "==", value: 1 },
              min_count: 1,
              retake_budget_id: "rt"
            }
          ]
        },
        { grade: "B", requirements: [] }
      ]
    };
    const evInconsistent = evaluateGradingPolicy(inconsistentPolicy, singleAttemptCols, {}, { topics });
    expect(evInconsistent.headlineGrade).toBe("B");
    expect(tier(evInconsistent, "A").status).toBe("unreachable");
    expect(tier(evInconsistent, "A").blockedBy).toBe("requirements");

    // Same contradiction with NO attempt budget at all (free attempt) must also be unreachable.
    const freeInconsistentPolicy: GradebookGradingPolicyV1 = {
      version: 1,
      bonus_projection_mode: "assume_available",
      modifiers: [],
      tiers: [
        {
          grade: "A",
          requirements: [
            { kind: "count_at_least", targets: ["skill-0"], threshold: { op: ">=", value: 2 }, min_count: 1 },
            { kind: "count_at_least", targets: ["att-a-0"], threshold: { op: "==", value: 1 }, min_count: 1 }
          ]
        },
        { grade: "B", requirements: [] }
      ]
    };
    const evFreeInconsistent = evaluateGradingPolicy(freeInconsistentPolicy, singleAttemptCols, {}, { topics });
    expect(evFreeInconsistent.headlineGrade).toBe("B");
    expect(tier(evFreeInconsistent, "A").status).toBe("unreachable");

    // Explicit score_override on the standing column is respected and allows standing >= 2 + attempt == 1.
    const evOverride = evaluateGradingPolicy(
      inconsistentPolicy,
      singleAttemptCols,
      { "skill-0": { score: 2, score_override: 2 } },
      { topics }
    );
    expect(evOverride.headlineGrade).toBe("A");
    expect(tier(evOverride, "A").status).toBe("reachable");
    expect(tier(evOverride, "A").retakesNeeded.rt).toBe(1);

    // Consistent: standing >= 2 AND attempt == 2 is reachable with a single charge of 1.
    const consistentPolicy: GradebookGradingPolicyV1 = {
      version: 1,
      bonus_projection_mode: "assume_available",
      shared_retake_budgets: [{ id: "rt", label: "Retake", target_slugs: ["att-a-*"], max_upgrades: 1 }],
      modifiers: [],
      tiers: [
        {
          grade: "A",
          requirements: [
            {
              kind: "count_at_least",
              targets: ["skill-0"],
              threshold: { op: ">=", value: 2 },
              min_count: 1,
              retake_budget_id: "rt"
            },
            {
              kind: "count_at_least",
              targets: ["att-a-0"],
              threshold: { op: "==", value: 2 },
              min_count: 1,
              retake_budget_id: "rt"
            }
          ]
        },
        { grade: "B", requirements: [] }
      ]
    };
    const evConsistent = evaluateGradingPolicy(consistentPolicy, singleAttemptCols, {}, { topics });
    expect(evConsistent.headlineGrade).toBe("A");
    expect(tier(evConsistent, "A").status).toBe("reachable");
    expect(tier(evConsistent, "A").retakesNeeded.rt).toBe(1);

    // With a second budgeted attempt att-b-0, standing >= 2 + att-a-0 == 1 needs 2 attempts:
    // blocked by retake_budget at capacity 1, reachable at capacity 2.
    const twoAttemptCols: GradingPolicyColumn[] = [
      ...singleAttemptCols,
      {
        id: 3,
        slug: "att-b-0",
        name: "Att B",
        max_score: 2,
        is_locked: false,
        topic_id: 1,
        attempt_number: 2,
        scale: SKILL_SCALE
      }
    ];
    const twoAttemptBudget1: GradebookGradingPolicyV1 = {
      ...inconsistentPolicy,
      shared_retake_budgets: [{ id: "rt", label: "Retake", target_slugs: ["att-*"], max_upgrades: 1 }]
    };
    const evTwoCap1 = evaluateGradingPolicy(twoAttemptBudget1, twoAttemptCols, {}, { topics });
    expect(evTwoCap1.headlineGrade).toBe("B");
    expect(tier(evTwoCap1, "A").status).toBe("unreachable");
    expect(tier(evTwoCap1, "A").blockedBy).toBe("retake_budget");

    const twoAttemptBudget2: GradebookGradingPolicyV1 = {
      ...inconsistentPolicy,
      shared_retake_budgets: [{ id: "rt", label: "Retake", target_slugs: ["att-*"], max_upgrades: 2 }]
    };
    const evTwoCap2 = evaluateGradingPolicy(twoAttemptBudget2, twoAttemptCols, {}, { topics });
    expect(evTwoCap2.headlineGrade).toBe("A");
    expect(tier(evTwoCap2, "A").status).toBe("reachable");
    expect(tier(evTwoCap2, "A").retakesNeeded.rt).toBe(2);
  });

  test("CodeRabbit #15: blank budgeted columns retain blank state (score >= 0 is neither guaranteed nor free at capacity 0)", () => {
    const cols: GradingPolicyColumn[] = [
      { id: 1, slug: "skill-0", name: "Skill 0", max_score: 2, is_locked: false, scale: SKILL_SCALE },
      {
        id: 2,
        slug: "att-a-0",
        name: "Att A",
        max_score: 2,
        is_locked: false,
        topic_id: 1,
        attempt_number: 1,
        scale: SKILL_SCALE
      }
    ];
    const topics = [{ id: 1, standing_column_id: 1, standing_rule: "best" }];

    // Direct unattempted 0/1/2 attempt column with capacity 0 and score >= 0 (unbudgeted req)
    const directZeroCapPolicy: GradebookGradingPolicyV1 = {
      version: 1,
      bonus_projection_mode: "assume_available",
      shared_retake_budgets: [{ id: "b0", label: "Zero Cap", target_slugs: ["att-a-*"], max_upgrades: 0 }],
      modifiers: [],
      tiers: [
        {
          grade: "A",
          requirements: [
            { kind: "count_at_least", targets: ["att-a-0"], threshold: { op: ">=", value: 0 }, min_count: 1 }
          ]
        },
        { grade: "B", requirements: [] }
      ]
    };
    const evDirectZero = evaluateGradingPolicy(directZeroCapPolicy, cols, {}, { topics });
    expect(evDirectZero.earnedGrade).toBe("B");
    expect(evDirectZero.headlineGrade).toBe("B");
    expect(tier(evDirectZero, "A").status).toBe("unreachable");
    expect(tier(evDirectZero, "A").requirements[0].worst).toBe(0);
    expect(tier(evDirectZero, "A").requirements[0].current).toBe(0);
    expect(tier(evDirectZero, "A").requirements[0].lockedIn).toBe(false);

    // Same with explicit retake_budget_id: blocked by retake_budget and not guaranteed.
    const directBudgetedZeroPolicy: GradebookGradingPolicyV1 = {
      ...directZeroCapPolicy,
      tiers: [
        {
          grade: "A",
          requirements: [
            {
              kind: "count_at_least",
              targets: ["att-a-0"],
              threshold: { op: ">=", value: 0 },
              min_count: 1,
              retake_budget_id: "b0"
            }
          ]
        },
        { grade: "B", requirements: [] }
      ]
    };
    const evDirectBudgetedZero = evaluateGradingPolicy(directBudgetedZeroPolicy, cols, {}, { topics });
    expect(evDirectBudgetedZero.earnedGrade).toBe("B");
    expect(evDirectBudgetedZero.headlineGrade).toBe("B");
    expect(tier(evDirectBudgetedZero, "A").status).toBe("unreachable");
    expect(tier(evDirectBudgetedZero, "A").blockedBy).toBe("retake_budget");

    // Topic standing with only a blank budgeted attempt (capacity 0) and score >= 0 is also unreachable & not guaranteed.
    const standingZeroCapPolicy: GradebookGradingPolicyV1 = {
      version: 1,
      bonus_projection_mode: "assume_available",
      shared_retake_budgets: [{ id: "b0", label: "Zero Cap", target_slugs: ["att-a-*"], max_upgrades: 0 }],
      modifiers: [],
      tiers: [
        {
          grade: "A",
          requirements: [
            { kind: "count_at_least", targets: ["skill-0"], threshold: { op: ">=", value: 0 }, min_count: 1 }
          ]
        },
        { grade: "B", requirements: [] }
      ]
    };
    const evStandingZero = evaluateGradingPolicy(standingZeroCapPolicy, cols, {}, { topics });
    expect(evStandingZero.earnedGrade).toBe("B");
    expect(evStandingZero.headlineGrade).toBe("B");
    expect(tier(evStandingZero, "A").status).toBe("unreachable");

    // With capacity 1, projecting score == 0 on a blank column still spends 1 attempt and is NOT locked in.
    const oneCapZeroScorePolicy: GradebookGradingPolicyV1 = {
      version: 1,
      bonus_projection_mode: "assume_available",
      shared_retake_budgets: [{ id: "b1", label: "One Cap", target_slugs: ["att-a-*"], max_upgrades: 1 }],
      modifiers: [],
      tiers: [
        {
          grade: "A",
          requirements: [
            { kind: "count_at_least", targets: ["att-a-0"], threshold: { op: "==", value: 0 }, min_count: 1 }
          ]
        },
        { grade: "B", requirements: [] }
      ]
    };
    const evOneCap = evaluateGradingPolicy(oneCapZeroScorePolicy, cols, {}, { topics });
    expect(evOneCap.earnedGrade).toBe("B");
    expect(evOneCap.headlineGrade).toBe("A");
    expect(tier(evOneCap, "A").status).toBe("reachable");
    expect(tier(evOneCap, "A").retakesNeeded.b1).toBe(1);
  });

  test("CodeRabbit #34: linear-time wildcard matcher handles * and ? without ReDoS backtracking", () => {
    // Exact matching & wildcard semantics
    expect(slugMatchesPattern("skill-1", "skill-1")).toBe(true);
    expect(slugMatchesPattern("skill-2", "skill-1")).toBe(false);
    expect(slugMatchesPattern("skill-12", "skill-*")).toBe(true);
    expect(slugMatchesPattern("skill-", "skill-*")).toBe(true);
    expect(slugMatchesPattern("skill-1", "skill-?")).toBe(true);
    expect(slugMatchesPattern("skill-12", "skill-?")).toBe(false);
    expect(slugMatchesPattern("a.b+c[0]", "a.b+c[0]")).toBe(true);
    expect(slugMatchesPattern("axb+c[0]", "a.b+c[0]")).toBe(false);
    expect(slugMatchesPattern("a-mid-z", "a*mid*z")).toBe(true);
    expect(slugMatchesPattern("a-mid-y", "a*mid*z")).toBe(false);
    expect(slugMatchesPattern("", "*")).toBe(true);
    expect(slugMatchesPattern("", "***")).toBe(true);
    expect(slugMatchesPattern("", "?")).toBe(false);

    // Adversarial ReDoS pattern completes in well under 10ms across both validator and solver expanders
    const evilPattern = "*a".repeat(20) + "b";
    const evilSlug = "a".repeat(80);
    const t0 = performance.now();
    expect(slugMatchesPattern(evilSlug, evilPattern)).toBe(false);
    expect(slugMatchesPattern(evilSlug + "b", evilPattern)).toBe(true);
    expect(expandSlugPatterns([evilPattern], [evilSlug])).toEqual({ slugs: [], unknown: [evilPattern] });
    expect(
      findUnknownPolicySlugs(
        {
          tiers: [
            {
              grade: "A",
              requirements: [
                { kind: "count_at_least", targets: [evilPattern], threshold: { op: ">=", value: 1 }, min_count: 1 }
              ]
            }
          ]
        },
        [evilSlug]
      )
    ).toEqual([evilPattern]);
    const elapsedMs = performance.now() - t0;
    expect(elapsedMs).toBeLessThan(10);
  });

  test("CodeRabbit #16: trace mode parses combined prefix + expression so cross-boundary continuations match full mode", () => {
    const evaluator = createScoreExpressionEvaluator({
      expressionPrefix: "W = 1 +",
      expression: "2",
      class_id: 1,
      columnsForExpansion: [],
      assignmentsForExpansion: []
    });
    const full = evaluator.evaluate({
      student_id: "s1",
      is_private_calculation: true,
      columnValues: [],
      assignmentValues: [],
      includeTrace: false
    });
    const traced = evaluator.evaluate({
      student_id: "s1",
      is_private_calculation: true,
      columnValues: [],
      assignmentValues: [],
      includeTrace: true
    });
    expect(full.error).toBeNull();
    expect(full.score).toBe(3);
    expect(traced.error).toBeNull();
    expect(traced.score).toBe(3);
    expect(traced.line_results).toEqual([{ line: 1, source: "2", kind: "value", display: "3" }]);

    // Multi-line prefix + multi-line expression preserves accurate 1-based body line numbers
    const multiEval = createScoreExpressionEvaluator({
      expressionPrefix: "a = 10\nb = 20",
      expression: "c = a + b\nc * 2",
      class_id: 1,
      columnsForExpansion: [],
      assignmentsForExpansion: []
    });
    const multiTraced = multiEval.evaluate({
      student_id: "s1",
      is_private_calculation: true,
      columnValues: [],
      assignmentValues: [],
      includeTrace: true
    });
    expect(multiTraced.error).toBeNull();
    expect(multiTraced.score).toBe(60);
    expect(multiTraced.line_results).toEqual([
      { line: 1, source: "c = a + b", kind: "value", display: "30" },
      { line: 2, source: "c * 2", kind: "value", display: "60" }
    ]);
  });

  test("CodeRabbit #17: detects grading_policy() calls directly, via reachable prefix helpers, and via eager prefix statements without firing on unused helpers", () => {
    // Direct call
    expect(expressionCallsGradingPolicy("grading_policy()", "")).toBe(true);
    expect(expressionCallsGradingPolicy('grading_policy("highest_reachable")', null)).toBe(true);

    // Prefix helper called by column
    const helperPrefix = "course_grade() = grading_policy()\nother_helper(x) = x * 2";
    expect(expressionCallsGradingPolicy("course_grade()", helperPrefix)).toBe(true);
    expect(expressionCallsGradingPolicy("other_helper(5)", helperPrefix)).toBe(false);
    expect(expressionCallsGradingPolicy("mean(gradebook_columns('hw-*'))", helperPrefix)).toBe(false);

    // Transitive prefix helpers
    const transitivePrefix = "base_grade() = grading_policy()\ncourse_grade() = base_grade()";
    expect(expressionCallsGradingPolicy("course_grade()", transitivePrefix)).toBe(true);
    expect(expressionCallsGradingPolicy("1 + 2", transitivePrefix)).toBe(false);

    // Eager prefix statement invoking grading_policy
    expect(expressionCallsGradingPolicy("G", "G = grading_policy()")).toBe(true);

    // Comments, strings, and shadowed parameters must not false-positive
    expect(expressionCallsGradingPolicy("# grading_policy()\n42", "")).toBe(false);
    expect(expressionCallsGradingPolicy('"grading_policy()"', "")).toBe(false);
    expect(expressionCallsGradingPolicy("f(2)", "f(grading_policy) = grading_policy + 1")).toBe(false);
  });
});
