/**
 * Ladder gradebooks for the ladders-and-scales E2E suite, built from the two course models the
 * grading policy was designed against (docs/adr/gradebook-ladders-and-scales.md):
 *
 *   - `createCs4130BandGradebook`: CS 4130 Spring 2027 bands in grading week. Milestones M1–D6 are
 *     groups; code walks, the assurance manifest, milestone memos and the final exam are topics
 *     with computed standings; the band and the course letter are computed columns, the letter
 *     pinned. Every column is closed except the optional oral check. All fifteen personas.
 *   - `createCs2000SpecsGradebook`: CS 2000 specs grading in Week 9. 13 skills on a three-level
 *     scale (open all term), ten assignment chats and three pairing sessions (graded ones closed),
 *     and two bonuses. All six personas.
 *
 * Scores, scales and policies match tests/unit/gradebook-grading-policy.test.ts, so the headline
 * grades the browser shows are the ones the solver's unit tests pin.
 */
import {
  createCS2000PolicyTemplate,
  createCS2100PolicyTemplate,
  createCS4130PolicyTemplate,
  inferScaleFromRenderExpression,
  type GradebookColumnScaleV1,
  type GradebookGradingPolicyV1
} from "@/lib/gradebookGradingPolicy";
import type { Json } from "@/utils/supabase/SupabaseTypes";
import {
  createStaffAndStudents,
  gradebookIdFor,
  insertColumns,
  waitForGradebookRecalculation,
  type ColumnSpec
} from "./gradebookColumnGroupsFixtures";
import { createClass, setCourseFeature, supabase, type TestingUser } from "./TestingUtils";

// =============================================================================================
// CS 4130: bands
// =============================================================================================

const MET = 'customLabel(score,[1,"Met";0,"Not met"])';
const WALK = 'customLabel(score,[2,"Verified";1,"Needs follow-up";0,"Unmet"])';
const EXAM = 'customLabel(score,[3,"Distinction";2,"Credit";1,"Pass";0,"Below Pass"])';
const ORAL = 'customLabel(score,[1,"Pass";0,"Not passed"])';
const UNMET_SO_FAR = 'customLabel(score,[1,"Unmet";0,"Met so far"])';
const BAND = 'customLabel(score,[4,"High Distinction";3,"Distinction";2,"Credit";1,"Pass";0,"Pass not yet met"])';

type Cs4130Column = {
  slug: string;
  name: string;
  description: string;
  max: number;
  render?: string;
  expr?: string;
  pin?: number;
};

const item = (slug: string, name: string, description: string, render = MET, max = 1): Cs4130Column => ({
  slug,
  name,
  description,
  max,
  render
});

/** sweep-results-cs4130/config.ts, by slug. */
const CS4130_COLUMNS: Cs4130Column[] = [
  item("pass-m1-accepted", "M1: CLI accepted", "Pass. Your grading-policy CLI, accepted on the public cases."),
  item("pass-d2-requirements", "D2: Requirements trace to users", "Pass. Requirements trace to real users."),
  item("pass-d4-guarantees", "D4: Guarantees held + ethics packet", "Pass. No successful attack on a guarantee."),
  item("pass-d6-challenges", "D6: Challenge sessions + postmortems", "Pass. Every fire in your area has a postmortem."),
  item("pass-d6-prediction", "D6: Dated prediction filed", "Pass. Dated prediction for Spring 2028 filed."),
  ...["M1", "D2", "D3", "D4", "D6"].map((ms) =>
    item(
      `walk-${ms.toLowerCase()}`,
      `${ms}: Code walk`,
      `Pass. The closed-book ${ms} code walk. Each unmet walk is one unmet Pass requirement.`,
      WALK,
      2
    )
  ),
  ...["M1", "D2", "D3", "D4", "D5", "D6"].map((ms) =>
    item(
      `manifest-${ms.toLowerCase()}`,
      `${ms}: Manifest complete`,
      `Pass (shared). The assurance manifest is complete at ${ms}.`
    )
  ),
  ...[1, 2, 3, 4].map((n) => item(`memo-${n}`, `Memo ${n}`, `Pass (shared). Milestone memo ${n} with ladder data.`)),
  item("exam-paper", "Final exam (paper)", "Bucket-graded final exam.", EXAM, 3),
  item(
    "exam-oral",
    "Final exam: oral check",
    "Optional oral check for a Below Pass exam when code walks were strong. Passing lifts the exam to Pass.",
    ORAL
  ),
  item("credit-m1-heldout", "Credit: M1 held-out rulings", "Credit item."),
  item("credit-placement", "Credit: Placement argued and changed", "Credit item."),
  item("credit-seeded-bug", "Credit: Caught a seeded bug", "Credit item."),
  item("dist-config-challenge", "Distinction: Challenge as configuration", "Distinction item."),
  item("dist-fire-led", "Distinction: Led a fire", "Distinction item."),
  item("dist-ladder", "Distinction: Ladder measurement", "Distinction item."),
  item("dist-user-research", "Distinction: Research changed a requirement", "Distinction item."),
  item("dist-red-team", "Distinction: Red-team finding or defense", "Distinction item."),
  item("hd-upstreamed", "HD: Work upstreamed / kept", "High Distinction."),
  item("hd-measurement", "HD: Settled a class assumption", "High Distinction."),
  item("hd-teammate", "HD: Made a teammate more capable", "High Distinction."),
  {
    slug: "sessions-missed",
    name: "Sessions missed",
    description: "More than four sessions missed caps the letter at B.",
    max: 26
  },
  {
    slug: "code-walks",
    name: "Code walks: unmet",
    description: "Code walks graded Unmet.",
    max: 5,
    expr: 'countif(gradebook_columns("walk-*"), f(x) = not x.is_missing and x.score == 0)',
    render: UNMET_SO_FAR
  },
  {
    slug: "manifests",
    name: "Assurance manifest: unmet",
    description: "Milestones where your manifest was incomplete.",
    max: 6,
    expr: 'countif(gradebook_columns("manifest-*"), f(x) = not x.is_missing and x.score == 0)',
    render: UNMET_SO_FAR
  },
  {
    slug: "memos",
    name: "Milestone memos: unmet",
    description: "Memos missing or without ladder data.",
    max: 4,
    expr: 'countif(gradebook_columns("memo-*"), f(x) = not x.is_missing and x.score == 0)',
    render: UNMET_SO_FAR
  },
  // The topic's "best" standing rule writes this column's expression.
  {
    slug: "final-exam",
    name: "Final exam result",
    description: "Best of the paper exam and the oral check.",
    max: 3,
    expr: "null",
    render: EXAM
  },
  {
    slug: "band-unmet",
    name: "Pass requirements unmet",
    description: "Unmet Pass requirements.",
    max: 13,
    pin: 2,
    expr: `singles = countif(gradebook_columns("pass-*"), f(x) = not x.is_missing and x.score == 0)
walks = add(gradebook_columns("code-walks"), 0)
manifest = larger(gradebook_columns("manifests"), 0)
memo = larger(gradebook_columns("memos"), 0)
examGraded = countif(gradebook_columns("exam-*"), f(x) = x.score != null)
examUnmet = examGraded > 0 ? smaller(gradebook_columns("final-exam"), 1) : 0
total = singles + walks + manifest + memo + examUnmet
total;`
  },
  {
    slug: "band-credit",
    name: "Credit items",
    description: "Credit items earned (of 4).",
    max: 4,
    expr: `items = countif(gradebook_columns("credit-*"), f(x) = not x.is_missing and x.score == 1)
exam = largerEq(gradebook_columns("final-exam"), 2)
total = items + exam
total;`
  },
  {
    slug: "band-distinction",
    name: "Distinction units",
    description: "Distinction units (four earn Distinction).",
    max: 7,
    expr: `items = countif(gradebook_columns("dist-*"), f(x) = not x.is_missing and x.score == 1)
exam = 2 * largerEq(gradebook_columns("final-exam"), 3)
total = items + exam
total;`
  },
  {
    slug: "band",
    name: "Band",
    description: "Each band requires the one below.",
    max: 4,
    expr: `passAll = gradebook_columns("band-unmet") == 0
credit = passAll and gradebook_columns("band-credit") >= 3
dist = credit and gradebook_columns("band-distinction") >= 4
hd = dist and countif(gradebook_columns("hd-*"), f(x) = not x.is_missing and x.score == 1) > 0
band = case_when([hd, 4; dist, 3; credit, 2; passAll, 1; true, 0])
band;`,
    render: BAND
  },
  {
    slug: "letter-before-cap",
    name: "Letter (before attendance cap)",
    description: "The letter the band gives.",
    max: 100,
    expr: `unmet = gradebook_columns("band-unmet")
b = gradebook_columns("band")
letter = case_when([b >= 3, 95; b >= 2, 91; b >= 1 and gradebook_columns("band-credit") >= 2, 88; b >= 1, 85; unmet <= 2, 78; unmet <= 4, 75; unmet <= 6, 65; true, 0])
letter;`,
    render: "letter(score)"
  },
  {
    slug: "final-letter",
    name: "Course letter",
    description: "The letter after the attendance cap.",
    max: 100,
    expr: `capped = gradebook_columns("sessions-missed") > 4
l = add(gradebook_columns("letter-before-cap"), 0)
final = capped ? min(l, 85) : l
final;`,
    render: "letter(score)",
    pin: 1
  }
];

/**
 * Credit, Distinction and High Distinction evidence is upside: "Not met" there is not a failure,
 * so the instructor sets its tone to neutral (the inferred scale would make it danger, as it is
 * for a Pass requirement).
 */
const UPSIDE_SCALE: GradebookColumnScaleV1 = {
  version: 1,
  entries: [
    { value: 1, label: "Met", tone: "success" },
    { value: 0, label: "Not met", tone: "neutral" }
  ]
};
const isUpsideEvidence = (slug: string) => /^(credit|dist|hd)-/.test(slug);

const CREDIT = ["credit-m1-heldout", "credit-placement", "credit-seeded-bug"];
const DIST = ["dist-config-challenge", "dist-fire-led", "dist-ladder", "dist-user-research", "dist-red-team"];

/** Milestones as groups; recurring requirements are the topic axis (config.ts MILESTONE_LAYOUT). */
export const CS4130_GROUPS: { name: string; slugs: string[] }[] = [
  { name: "M1: Grading-policy CLI", slugs: ["pass-m1-accepted", "walk-m1", "manifest-m1"] },
  { name: "D2: Research and manifest v1", slugs: ["pass-d2-requirements", "walk-d2", "manifest-d2", "memo-1"] },
  { name: "D3: Grounded system", slugs: ["walk-d3", "manifest-d3", "memo-2"] },
  { name: "D4: Guarantees and ethics", slugs: ["pass-d4-guarantees", "walk-d4", "manifest-d4", "memo-3"] },
  { name: "D5: Red team", slugs: ["manifest-d5"] },
  {
    name: "D6: Challenges and wrap-up",
    slugs: ["pass-d6-challenges", "pass-d6-prediction", "walk-d6", "manifest-d6", "memo-4"]
  },
  { name: "Final exam", slugs: ["exam-paper", "exam-oral", "final-exam"] },
  { name: "Recurring Pass requirements", slugs: ["code-walks", "manifests", "memos"] },
  { name: "Credit evidence", slugs: CREDIT },
  { name: "Distinction evidence", slugs: DIST },
  { name: "High Distinction", slugs: ["hd-upstreamed", "hd-measurement", "hd-teammate"] },
  { name: "Attendance", slugs: ["sessions-missed"] },
  {
    name: "Band and letter",
    slugs: ["band-unmet", "band-credit", "band-distinction", "band", "letter-before-cap", "final-letter"]
  }
];

const CS4130_TOPICS: { name: string; standing: string; rule: "best" | null; attempts: string[] }[] = [
  {
    name: "Code walks",
    standing: "code-walks",
    rule: null,
    attempts: ["walk-m1", "walk-d2", "walk-d3", "walk-d4", "walk-d6"]
  },
  {
    name: "Assurance manifest",
    standing: "manifests",
    rule: null,
    attempts: ["manifest-m1", "manifest-d2", "manifest-d3", "manifest-d4", "manifest-d5", "manifest-d6"]
  },
  { name: "Milestone memos", standing: "memos", rule: null, attempts: ["memo-1", "memo-2", "memo-3", "memo-4"] },
  { name: "Final exam", standing: "final-exam", rule: "best", attempts: ["exam-paper", "exam-oral"] }
];

type Scores = Record<string, number>;
function base4130(): Scores {
  const s: Scores = {};
  for (const c of CS4130_COLUMNS) {
    if (c.expr) continue;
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
  ...Object.fromEntries(
    [...CREDIT, "dist-config-challenge", "dist-fire-led", "dist-ladder", "dist-user-research"].map((s) => [s, 1])
  )
});

/** The fifteen CS 4130 personas (config.ts), in grading week. */
export const CS4130_PERSONAS: { key: string; name: string; scores: Scores; omit?: string[] }[] = [
  { key: "ava", name: "Ava Okafor", scores: strong4130() },
  {
    key: "ben",
    name: "Ben Halvorsen",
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
    name: "Chloe Marquez",
    scores: { ...base4130(), ...Object.fromEntries(CREDIT.map((s) => [s, 1])), "dist-ladder": 1, "dist-red-team": 1 }
  },
  { key: "dev", name: "Dev Raman", scores: { ...base4130(), "credit-placement": 1, "exam-paper": 2 } },
  { key: "eli", name: "Eli Brennan", scores: base4130() },
  { key: "fatima", name: "Fatima Zahid", scores: { ...base4130(), "walk-d4": 0, "exam-paper": 2 } },
  {
    key: "gabe",
    name: "Gabe Thornton",
    scores: { ...base4130(), "memo-3": 0, "manifest-d3": 0, "pass-d6-prediction": 0 }
  },
  {
    key: "hana",
    name: "Hana Sato",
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
    name: "Ivan Petrov",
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
    name: "Jules Moreau",
    scores: { ...base4130(), "exam-paper": 0, "exam-oral": 1, "credit-placement": 1, "credit-seeded-bug": 1 }
  },
  { key: "kai", name: "Kai Lindqvist", scores: { ...strong4130(), "sessions-missed": 6 } },
  { key: "lena", name: "Lena Fischer", scores: { ...strong4130(), "dist-red-team": 1, "exam-paper": 0 } },
  { key: "mo", name: "Mo Adeyemi", scores: { ...strong4130(), "hd-upstreamed": 1 } },
  { key: "noor", name: "Noor Haddad", scores: { ...base4130(), "walk-d6": 1 } },
  { key: "omar", name: "Omar Castillo", scores: base4130(), omit: ["exam-paper"] }
];

function globToRe(glob: string) {
  return new RegExp("^" + glob.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*") + "$");
}

/** Slugs of earlier columns a computed expression reads, by its `gradebook_columns("glob")` calls. */
function dependsOn(expr: string, earlier: string[]): string[] {
  const out = new Set<string>();
  for (const [, glob] of expr.matchAll(/gradebook_columns\("([^"]+)"\)/g)) {
    const re = globToRe(glob);
    const hits = earlier.filter((s) => re.test(s));
    if (hits.length === 0) throw new Error(`${glob} matched no earlier column`);
    hits.forEach((h) => out.add(h));
  }
  return [...out];
}

export type LadderFixture = {
  course: Awaited<ReturnType<typeof createClass>>;
  instructor: TestingUser;
  students: TestingUser[];
  /** Student by persona key. */
  byKey: Map<string, TestingUser>;
  columns: Map<string, number>;
  gradebook_id: number;
  policy: GradebookGradingPolicyV1;
};

async function storePolicy(gradebook_id: number, policy: GradebookGradingPolicyV1) {
  const { error } = await supabase
    .from("gradebooks")
    .update({ grading_policy: policy as unknown as Json })
    .eq("id", gradebook_id);
  if (error) throw new Error(`Failed to store the grading policy: ${error.message}`);
}

export async function createCs4130BandGradebook(): Promise<LadderFixture> {
  const course = await createClass({ name: "CS 4130 Software Engineering Practicum" });
  for (const f of ["gradebook-column-groups", "gradebook-topics", "gradebook-what-if"]) {
    await setCourseFeature(course.id, f, true);
  }
  const { instructor, students } = await createStaffAndStudents(
    course,
    "CS4130",
    CS4130_PERSONAS.map((p) => p.name)
  );

  const order = CS4130_GROUPS.flatMap((g) => g.slugs);
  const bySlug = new Map(CS4130_COLUMNS.map((c) => [c.slug, c]));
  const specs: ColumnSpec[] = order.map((slug, i) => {
    const c = bySlug.get(slug);
    if (!c) throw new Error(`No CS 4130 column ${slug}`);
    const scale: GradebookColumnScaleV1 | null = isUpsideEvidence(slug)
      ? UPSIDE_SCALE
      : c.render
        ? inferScaleFromRenderExpression(c.render)
        : null;
    const manual = !c.expr;
    return {
      slug,
      name: c.name,
      max_score: c.max,
      score_expression: c.expr,
      depends_on: c.expr && c.expr !== "null" ? dependsOn(c.expr, order.slice(0, i)) : undefined,
      score: manual
        ? (s: number) => {
            const p = CS4130_PERSONAS[s];
            return p.omit?.includes(slug) ? undefined : p.scores[slug];
          }
        : undefined,
      fields: {
        description: c.description,
        render_expression: c.render ?? null,
        scale: scale as unknown as Json,
        // A label is the value: "Met", not "Met (1/1)".
        show_max_score: scale ? false : true,
        // Grading week: everything is closed except the optional oral check.
        is_locked: manual && slug !== "exam-oral",
        optional_for_completeness: slug === "exam-oral",
        pin_order: c.pin ?? null
      }
    };
  });
  const { ids: columns, writesStartedAt } = await insertColumns(course.id, specs, students);
  const gradebook_id = await gradebookIdFor(course.id);

  for (const g of CS4130_GROUPS) {
    const { error } = await supabase.rpc("gradebook_column_group_create", {
      p_gradebook_id: gradebook_id,
      p_name: g.name,
      p_column_ids: g.slugs.map((s) => columns.get(s)!)
    });
    if (error) throw new Error(`Failed to create group ${g.name}: ${error.message}`);
  }
  for (const t of CS4130_TOPICS) {
    const { data: topicId, error } = await supabase.rpc("gradebook_topic_create", {
      p_gradebook_id: gradebook_id,
      p_name: t.name
    });
    if (error) throw new Error(`Failed to create topic ${t.name}: ${error.message}`);
    for (const [n, slug] of t.attempts.entries()) {
      const { error: e } = await supabase.rpc("gradebook_columns_set_topic", {
        p_column_id: columns.get(slug)!,
        p_topic_id: topicId,
        p_attempt_number: n + 1
      });
      if (e) throw new Error(`Failed to add ${slug} to ${t.name}: ${e.message}`);
    }
    const { error: e } = await supabase.rpc("gradebook_topic_set_standing", {
      p_topic_id: topicId,
      p_standing_column_id: columns.get(t.standing)!,
      p_rule: t.rule as string
    });
    if (e) throw new Error(`Failed to set the standing of ${t.name}: ${e.message}`);
  }
  // Collapsed groups that end in a computed result show it: the course letter, the exam result.
  for (const [group, summary] of [
    ["Band and letter", "final-letter"],
    ["Final exam", "final-exam"]
  ] as const) {
    const { error: summaryError } = await supabase
      .from("gradebook_column_groups")
      .update({ summary_column_id: columns.get(summary)!, collapsed_mode: "summary_column" })
      .eq("gradebook_id", gradebook_id)
      .eq("name", group);
    if (summaryError) throw new Error(`Failed to set the summary of ${group}: ${summaryError.message}`);
  }
  const policy = createCS4130PolicyTemplate();
  await storePolicy(gradebook_id, policy);
  await waitForGradebookRecalculation(course.id, writesStartedAt);
  const byKey = new Map(CS4130_PERSONAS.map((p, i) => [p.key, students[i]]));
  return { course, instructor, students, byKey, columns, gradebook_id, policy };
}

// =============================================================================================
// CS 2000: specs
// =============================================================================================

type BonusState = "earned" | "available" | "forfeited";
const n = null;
/** The six CS 2000 personas in Week 9 (tests/unit/gradebook-grading-policy.test.ts). */
export const CS2000_PERSONAS: {
  key: string;
  name: string;
  skills: (number | null)[];
  chats: (number | null)[];
  pair: (number | null)[];
  bonuses: { reflections: BonusState; labPartner: BonusState };
}[] = [
  {
    key: "devon",
    name: "Devon Brooks",
    skills: [2, 2, 2, 2, 2, 2, 1, 2, n, n, n, n, n],
    chats: [100, 100, 85, 80, 75, 90, n, n, n, n],
    pair: [100, 35, n],
    bonuses: { reflections: "available", labPartner: "available" }
  },
  {
    key: "maya",
    name: "Maya Patel",
    skills: [2, 2, 2, 2, 2, 1, 2, 1, n, n, n, n, n],
    chats: [100, 100, 82, 78, 60, 84, n, n, n, n],
    pair: [85, 72, n],
    bonuses: { reflections: "available", labPartner: "available" }
  },
  {
    key: "priya",
    name: "Priya Raman",
    skills: [2, 2, 1, 2, 0, 1, 0, 2, n, n, n, n, n],
    chats: [100, 100, 65, 70, 55, 72, n, n, n, n],
    pair: [80, 74, n],
    bonuses: { reflections: "forfeited", labPartner: "available" }
  },
  {
    key: "chloe",
    name: "Chloe Nguyen",
    skills: [2, 2, 2, 2, 2, 2, 2, 1, n, n, n, n, n],
    chats: [100, 0, 50, 55, 60, 45, n, n, n, n],
    pair: [88, 84, n],
    bonuses: { reflections: "available", labPartner: "available" }
  },
  {
    key: "samir",
    name: "Samir Haddad",
    skills: [2, 2, 2, 2, 2, 2, 2, 2, n, n, n, n, n],
    chats: [100, 100, 92, 95, 88, 90, n, n, n, n],
    pair: [95, 88, n],
    bonuses: { reflections: "available", labPartner: "earned" }
  },
  {
    key: "lucas",
    name: "Lucas Ferreira",
    skills: [2, 1, 2, 0, 1, 0, 0, 1, n, n, n, n, n],
    chats: [100, 100, 55, 60, 50, 65, n, n, n, n],
    pair: [70, 62, n],
    bonuses: { reflections: "forfeited", labPartner: "forfeited" }
  }
];

export const SKILL_SCALE: GradebookColumnScaleV1 = {
  version: 1,
  entries: [
    { value: 2, label: "Meets", tone: "success" },
    { value: 1, label: "Approaching", tone: "warning" },
    { value: 0, label: "Not yet", tone: "danger" }
  ]
};
const EARNED_SCALE: GradebookColumnScaleV1 = {
  version: 1,
  entries: [
    { value: 1, label: "Earned", tone: "success" },
    { value: 0, label: "Not earned", tone: "danger" }
  ]
};

/** Final-day retakes bind in grading week (always 30 days ahead so Week 9 tests never expire). */
export const CS2000_RETAKES_BIND_FROM = new Date(Date.now() + 30 * 24 * 60 * 60 * 1000).toISOString().slice(0, 10);

export async function createCs2000SpecsGradebook(): Promise<LadderFixture> {
  const course = await createClass({ name: "CS 2000 Program Design Studio" });
  for (const f of ["gradebook-column-groups", "gradebook-topics", "gradebook-what-if"]) {
    await setCourseFeature(course.id, f, true);
  }
  const { instructor, students } = await createStaffAndStudents(
    course,
    "CS2000",
    CS2000_PERSONAS.map((p) => p.name)
  );
  const blankIfNull = (v: number | null) => (v === null ? undefined : v);
  const bonus = (state: BonusState) => (state === "earned" ? 1 : state === "forfeited" ? 0 : undefined);
  const scaled = (scale: GradebookColumnScaleV1) => ({ scale: scale as unknown as Json, show_max_score: false });

  const skills: ColumnSpec[] = Array.from({ length: 13 }, (_, i) => ({
    slug: `skill-${i + 1}`,
    name: `Skill ${i + 1}`,
    max_score: 2,
    score: (s: number) => blankIfNull(CS2000_PERSONAS[s].skills[i]),
    // Skills are reassessed all term, so they stay open.
    fields: { ...scaled(SKILL_SCALE), description: "Meets, Approaching or Not yet. Reassessed all term." }
  }));
  const chats: ColumnSpec[] = Array.from({ length: 10 }, (_, i) => ({
    slug: `chat-${i + 1}`,
    name: `Assignment chat ${i + 1}`,
    max_score: 100,
    score: (s: number) => blankIfNull(CS2000_PERSONAS[s].chats[i]),
    fields: { is_locked: i < 6, description: "Averaged after dropping the lowest two." }
  }));
  const pairs: ColumnSpec[] = [10, 45, 45].map((weight, i) => ({
    slug: `pair-${i + 1}`,
    name: `Pairing ${i + 1}`,
    max_score: 100,
    score: (s: number) => blankIfNull(CS2000_PERSONAS[s].pair[i]),
    fields: { is_locked: i < 2, description: `Weighted ${weight}%.` }
  }));
  const bonuses: ColumnSpec[] = [
    {
      slug: "bonus-reflections",
      name: "Reflections bonus",
      max_score: 1,
      score: (s: number) => bonus(CS2000_PERSONAS[s].bonuses.reflections),
      fields: { ...scaled(EARNED_SCALE), description: "Every reflection done raises the letter one step." }
    },
    {
      slug: "bonus-lab-partner",
      name: "Lab partner bonus",
      max_score: 1,
      score: (s: number) => bonus(CS2000_PERSONAS[s].bonuses.labPartner),
      fields: { ...scaled(EARNED_SCALE), description: "+5 on the assignment chat average." }
    }
  ];
  const meets: ColumnSpec = {
    slug: "skills-meets",
    name: "Skills at Meets",
    max_score: 13,
    score_expression: 'countif(gradebook_columns("skill-*"), f(x) = not x.is_missing and x.score == 2)',
    depends_on: skills.map((s) => s.slug),
    fields: { pin_order: 1, description: "Skills assessed at Meets so far." }
  };
  const groups: [string, ColumnSpec[]][] = [
    ["Skills", skills],
    ["Assignment chats", chats],
    ["Pairing", pairs],
    ["Bonuses", bonuses]
  ];
  const specs = [...skills, meets, ...chats, ...pairs, ...bonuses];
  const { ids: columns, writesStartedAt } = await insertColumns(course.id, specs, students);
  const gradebook_id = await gradebookIdFor(course.id);
  for (const [name, cols] of groups) {
    const { error } = await supabase.rpc("gradebook_column_group_create", {
      p_gradebook_id: gradebook_id,
      p_name: name,
      p_column_ids: cols.map((c) => columns.get(c.slug)!)
    });
    if (error) throw new Error(`Failed to create group ${name}: ${error.message}`);
  }
  const policy = createCS2000PolicyTemplate({ retakesBindingFrom: CS2000_RETAKES_BIND_FROM });
  await storePolicy(gradebook_id, policy);
  await waitForGradebookRecalculation(course.id, writesStartedAt);
  const byKey = new Map(CS2000_PERSONAS.map((p, i) => [p.key, students[i]]));
  return { course, instructor, students, byKey, columns, gradebook_id, policy };
}

/** Solver inputs for one persona as the browser builds them, for computing expected triage sets. */
export function cs4130PolicyInputs(key: string) {
  const p = CS4130_PERSONAS.find((x) => x.key === key)!;
  const columns = CS4130_COLUMNS.filter((c) => !c.expr).map((c) => ({
    slug: c.slug,
    name: c.name,
    max_score: c.max,
    is_locked: c.slug !== "exam-oral",
    scale: isUpsideEvidence(c.slug) ? UPSIDE_SCALE : c.render ? inferScaleFromRenderExpression(c.render) : null
  }));
  const values: Record<string, { score: number | null }> = {};
  for (const c of columns) {
    const v = p.omit?.includes(c.slug) ? undefined : p.scores[c.slug];
    values[c.slug] = { score: v ?? null };
  }
  return { columns, values };
}

export function cs2000PolicyInputs(key: string) {
  const p = CS2000_PERSONAS.find((x) => x.key === key)!;
  const columns: {
    slug: string;
    name: string;
    max_score: number;
    is_locked: boolean;
    scale: GradebookColumnScaleV1 | null;
  }[] = [];
  const values: Record<string, { score: number | null }> = {};
  p.skills.forEach((v, i) => {
    columns.push({
      slug: `skill-${i + 1}`,
      name: `Skill ${i + 1}`,
      max_score: 2,
      is_locked: false,
      scale: SKILL_SCALE
    });
    values[`skill-${i + 1}`] = { score: v };
  });
  p.chats.forEach((v, i) => {
    columns.push({ slug: `chat-${i + 1}`, name: `Chat ${i + 1}`, max_score: 100, is_locked: i < 6, scale: null });
    values[`chat-${i + 1}`] = { score: v };
  });
  p.pair.forEach((v, i) => {
    columns.push({ slug: `pair-${i + 1}`, name: `Pairing ${i + 1}`, max_score: 100, is_locked: i < 2, scale: null });
    values[`pair-${i + 1}`] = { score: v };
  });
  for (const [slug, state] of [
    ["bonus-reflections", p.bonuses.reflections],
    ["bonus-lab-partner", p.bonuses.labPartner]
  ] as const) {
    columns.push({ slug, name: slug, max_score: 1, is_locked: false, scale: EARNED_SCALE });
    values[slug] = { score: state === "earned" ? 1 : state === "forfeited" ? 0 : null };
  }
  return { columns, values };
}

// =============================================================================================
// CS 2100: rounded percentage thresholds + drop-1 lab + 2-attempt topics + lecture bump
// =============================================================================================

type Cs2100Persona = {
  key: string;
  name: string;
  hw: (number | null)[];
  labs: (number | null)[];
  codewalks: (number | null)[];
  topics: (number | null)[];
  lecture: number | null;
};

export const CS2100_PERSONAS: Cs2100Persona[] = [
  {
    key: "elena",
    name: "Elena Reyes",
    hw: [92, 88, 95, 90, 86, 91, null, null],
    labs: [0, 94, 90, 92, 88, 95, 91, null, null, null],
    codewalks: [90, 92, 88, null],
    topics: [96, 94, 92, 95, 100, 88, null, null],
    lecture: 84
  },
  {
    key: "marcus",
    name: "Marcus Vance",
    hw: [84, 82, 86, 80, 85, 83, null, null],
    labs: [0, 85, 84, 82, 88, 86, 83, null, null, null],
    codewalks: [85, 82, 84, null],
    // Locked topics 1-4 average 82.75%; even with 100% on topics 5-8, max is 91.375 -> 91% (< 93% for A, >= 90% for A-).
    // Earned lecture activity (76% >= 70%) lifts A- to A!
    topics: [84, 82, 80, 85, 78, 80, null, null],
    lecture: 76
  },
  {
    key: "nina",
    name: "Nina Patel",
    hw: [72, 74, 70, 71, 73, 72, null, null],
    labs: [0, 74, 72, 75, 71, 73, 72, null, null, null],
    codewalks: [72, 74, 70, null],
    topics: [84, 82, 86, 85, 80, 82, null, null],
    // Still open and below 70%: Assumed if done lifts B -> B+ (or A- -> A if topics improve), Earned only drops the bump.
    lecture: 62
  },
  {
    key: "owen",
    name: "Owen Park",
    hw: [90, 88, 92, 86, 89, 91, null, null],
    labs: [90, 88, 92, 85, 88, 90, 91, null, null, null],
    codewalks: [88, 90, 86, null],
    // Locked topics 1-4 total 50; even with 100 on topics 5-8, max is 450/8 = 56.25 -> 56% (< 60% for D-).
    // 90% lecture activities does NOT bump an F!
    topics: [10, 15, 10, 15, 40, 45, null, null],
    lecture: 90
  }
];

export async function createCs2100ThresholdsGradebook(): Promise<LadderFixture> {
  const course = await createClass({ name: "CS 2100 Program Design & Implementation I" });
  for (const f of ["gradebook-column-groups", "gradebook-topics", "gradebook-what-if"]) {
    await setCourseFeature(course.id, f, true);
  }
  const { instructor, students } = await createStaffAndStudents(
    course,
    "CS2100",
    CS2100_PERSONAS.map((p) => p.name)
  );
  const blankIfNull = (v: number | null) => (v === null ? undefined : v);

  const hws: ColumnSpec[] = Array.from({ length: 8 }, (_, i) => ({
    slug: `hw-${i + 1}`,
    name: `Homework ${i + 1}`,
    max_score: 100,
    score: (s: number) => blankIfNull(CS2100_PERSONAS[s].hw[i]),
    fields: { is_locked: i < 6, description: "Equally weighted homework average (rounded to nearest %)." }
  }));
  const labs: ColumnSpec[] = Array.from({ length: 10 }, (_, i) => ({
    slug: `lab-${i + 1}`,
    name: `Lab ${i + 1}`,
    max_score: 100,
    score: (s: number) => blankIfNull(CS2100_PERSONAS[s].labs[i]),
    fields: { is_locked: i < 7, description: "Equally weighted lab average; lowest 1 lab dropped." }
  }));
  const codewalks: ColumnSpec[] = Array.from({ length: 4 }, (_, i) => ({
    slug: `codewalk-${i + 1}`,
    name: `Codewalk ${i + 1}`,
    max_score: 100,
    score: (s: number) => blankIfNull(CS2100_PERSONAS[s].codewalks[i]),
    fields: { is_locked: i < 3, description: "Equally weighted codewalk average." }
  }));
  const topics: ColumnSpec[] = Array.from({ length: 8 }, (_, i) => ({
    slug: `topic-${i + 1}`,
    name: `Exam Topic ${i + 1}`,
    max_score: 100,
    score: (s: number) => blankIfNull(CS2100_PERSONAS[s].topics[i]),
    // Topics 1-4 closed after Attempt 2; topics 5-6 open between Attempt 1 & Attempt 2; topics 7-8 upcoming.
    fields: { is_locked: i < 4, description: "Highest of both exam attempts for this topic." }
  }));
  const lecture: ColumnSpec = {
    slug: "lecture-activities",
    name: "Lecture activities",
    max_score: 100,
    score: (s: number) => blankIfNull(CS2100_PERSONAS[s].lecture),
    fields: {
      is_locked: false,
      pin_order: 1,
      description: "70% or higher bumps a passing letter grade up one row (never bumps an F)."
    }
  };
  const groups: [string, ColumnSpec[]][] = [
    ["Homework", hws],
    ["Labs", labs],
    ["Codewalks", codewalks],
    ["Exam topics", topics]
  ];
  const specs = [...hws, ...labs, ...codewalks, ...topics, lecture];
  const { ids: columns, writesStartedAt } = await insertColumns(course.id, specs, students);
  const gradebook_id = await gradebookIdFor(course.id);
  for (const [name, cols] of groups) {
    const { error } = await supabase.rpc("gradebook_column_group_create", {
      p_gradebook_id: gradebook_id,
      p_name: name,
      p_column_ids: cols.map((c) => columns.get(c.slug)!)
    });
    if (error) throw new Error(`Failed to create group ${name}: ${error.message}`);
  }
  const policy = createCS2100PolicyTemplate();
  await storePolicy(gradebook_id, policy);
  await waitForGradebookRecalculation(course.id, writesStartedAt);
  const byKey = new Map(CS2100_PERSONAS.map((p, i) => [p.key, students[i]]));
  return { course, instructor, students, byKey, columns, gradebook_id, policy };
}
