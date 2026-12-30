/**
 * UI tests for the ladder-aware gradebook (phase 2): the student page's standing strip, modifiers
 * bar, grade ladder, label-aware What-If and topic matrix, plus the instructor triage chips and
 * progress inspector. The solver itself is covered by gradebook-grading-policy.test.ts; these
 * tests check that the UI feeds it the right values and shows what it returns.
 */
import {
  columnPolicyDraftFrom,
  columnPolicyValues
} from "@/app/course/[course_id]/manage/gradebook/ColumnPolicyFields";
import GradebookCell from "@/app/course/[course_id]/manage/gradebook/gradebookCell";
import { GradebookPopoverProvider } from "@/app/course/[course_id]/manage/gradebook/GradebookPopoverProvider";
import {
  useGradebookScales,
  useStudentTriage,
  InstructorTriageBar
} from "@/app/course/[course_id]/manage/gradebook/InstructorTriageBar";
import { PolicySummaryCell } from "@/app/course/[course_id]/manage/gradebook/PolicySummaryCell";
import { StudentProgressPanel } from "@/app/course/[course_id]/manage/gradebook/StudentProgressInspector";
import { StudentColumnValue } from "@/app/course/[course_id]/gradebook/studentColumnValue";
import {
  StudentGradebookProvider,
  synthesizeHiddenSlug
} from "@/app/course/[course_id]/gradebook/studentGradebookContext";
import { WhatIf } from "@/app/course/[course_id]/gradebook/whatIf";
import type { GradebookController } from "@/hooks/useGradebook";
import { usePolicyBindingNow } from "@/hooks/useStudentGradebookValues";
import {
  createCS2000PolicyTemplate,
  createCS4130PolicyTemplate,
  inferScaleFromRenderExpression,
  type GradebookGradingPolicyV1
} from "@/lib/gradebookGradingPolicy";
import {
  cannotReachFilterId,
  cannotReachFiltersFor,
  isDiscreteScale,
  triageFiltersFor,
  type TriageFilterId
} from "@/lib/gradebookPolicyDisplay";
import type { GradebookColumn } from "@/utils/supabase/DatabaseTypes";
import { ChakraProvider, defaultSystem } from "@chakra-ui/react";
import { act, fireEvent, render, renderHook, screen, within } from "@testing-library/react";
import { useState, useSyncExternalStore, type ReactNode } from "react";

// =============================================================================================
// Mocked data hooks
// =============================================================================================

type Grade = {
  score: number | null;
  score_override: number | null;
  released: boolean;
  is_missing: boolean;
  is_excused: boolean;
  is_droppable: boolean;
  incomplete_values: null;
};

/** One fixture: the columns, groups, topics, policy and every student's grades. */
type Fixture = {
  columns: GradebookColumn[];
  groups: { id: number; name: string; summary_column_id?: number | null; collapsed_mode?: string | null }[];
  topics: { id: number; name: string; standing_column_id: number | null; standing_rule: string | null }[];
  policy: { policy: GradebookGradingPolicyV1 | null; raw: unknown; error: string | null };
  grades: Map<string, Grade>;
  features: boolean;
};

let fx: Fixture;
let canShowGrades = true;
const mockSetStudentDetailView = jest.fn();
const gradeListeners = new Set<() => void>();

jest.mock("@/hooks/useCourseController", () => ({
  useCanShowGradeFor: () => canShowGrades
}));
const gradeKey = (columnId: number, studentId: string) => `${columnId}:${studentId}`;

/** In-memory What-If store with the subset of GradebookWhatIfController the page uses. */
class WhatIfStore {
  private values = new Map<number, { what_if: number }>();
  private listeners = new Set<() => void>();
  subscribe = (cb: () => void) => {
    this.listeners.add(cb);
    return () => {
      this.listeners.delete(cb);
    };
  };
  private notify() {
    this.listeners.forEach((cb) => cb());
  }
  getGrade = (id: number) => this.values.get(id);
  setWhatIfGrade = (id: number, value: number) => {
    this.values.set(id, { what_if: value });
    this.notify();
  };
  clearGrade = (id: number) => {
    this.values.delete(id);
    this.notify();
  };
  getUserSetColumnIds = () => [...this.values.keys()];
  clearAll = () => {
    this.values.clear();
    this.notify();
  };
  getWhatIfIncompleteValues = () => undefined;
}
let whatIfStore: WhatIfStore;

const controller = {
  class_id: 1,
  get columns() {
    return fx.columns;
  },
  getGradebookColumnStudent: (columnId: number, studentId: string) => fx.grades.get(gradeKey(columnId, studentId)),
  getColumnsForStudent: (studentId: string) =>
    fx.columns.flatMap((column) => {
      const grade = fx.grades.get(gradeKey(column.id, studentId));
      return grade ? [{ ...grade, gradebook_column_id: column.id }] : [];
    }),
  subscribeColumnsForStudent: (_studentId: string, cb: () => void) => {
    gradeListeners.add(cb);
    return () => gradeListeners.delete(cb);
  },
  getRendererForColumn: () => () => ""
};

jest.mock("@/hooks/useGradebook", () => ({
  useGradebookColumns: () => fx.columns,
  useGradebookColumnGroups: () => fx.groups,
  useGradebookTopics: () => fx.topics,
  useGradebookGradingPolicy: () => fx.policy,
  useGradebookColumn: (id: number) => fx.columns.find((c) => c.id === id),
  useGradebookColumnStudent: (columnId: number, studentId: string) => fx.grades.get(gradeKey(columnId, studentId)),
  useGradebookController: () => controller,
  useStudentDetailView: () => ({ view: null, setView: mockSetStudentDetailView }),
  useAssignmentIdsForColumn: () => [],
  useLinkToAssignment: () => null,
  useSubmissionIDForColumn: () => ({ status: "not-an-assignment" })
}));

// The feedback provider fetches over Supabase and listens on realtime; these tests cover rendering only.
jest.mock("@/hooks/useStudentSubmissionFeedback", () => ({
  StudentSubmissionFeedbackProvider: ({ children }: { children?: ReactNode }) => children,
  useAssignmentFeedbackSummary: () => undefined
}));

jest.mock("@/hooks/useCourseFeatures", () => ({
  useCourseFeature: () => fx.features,
  useGradebookWhatIfFeatureEnabled: () => true
}));

jest.mock("@/hooks/useGradebookWhatIf", () => ({
  GradebookWhatIfProvider: ({ children }: { children: ReactNode }) => children,
  useGradebookWhatIf: () => whatIfStore,
  useWhatIfGrade: (id: number) => useSyncExternalStore(whatIfStore.subscribe, () => whatIfStore.getGrade(id))
}));

jest.mock("@/components/ui/markdown", () => ({
  __esModule: true,
  default: ({ children }: { children?: string }) => <span>{children ?? ""}</span>
}));

jest.mock("@/components/ui/person-name", () => ({
  __esModule: true,
  default: () => <span>Student</span>
}));

// =============================================================================================
// Fixtures
// =============================================================================================

const STUDENT = "student-1";

function grade(score: number | null, extra: Partial<Grade> = {}): Grade {
  return {
    score,
    score_override: null,
    released: true,
    is_missing: false,
    is_excused: false,
    is_droppable: false,
    incomplete_values: null,
    ...extra
  };
}

type ColumnSpec = Partial<GradebookColumn> & { slug: string; name: string; max_score: number };
function makeColumns(specs: ColumnSpec[]): GradebookColumn[] {
  return specs.map(
    (s, i) =>
      ({
        id: i + 1,
        // Gaps in sort_order keep the legacy slug layout from grouping neighbours.
        sort_order: (i + 1) * 10,
        description: "",
        dependencies: null,
        released: true,
        render_expression: null,
        score_expression: null,
        show_max_score: true,
        is_locked: false,
        pin_order: null,
        scale: null,
        group_id: null,
        topic_id: null,
        attempt_number: null,
        ...s
      }) as unknown as GradebookColumn
  );
}

function setGrades(studentId: string, columns: GradebookColumn[], values: Record<string, number | null>) {
  for (const c of columns) {
    if (!(c.slug! in values)) continue;
    fx.grades.set(gradeKey(c.id, studentId), grade(values[c.slug!]));
  }
}

const MET = 'customLabel(score,[1,"Met";0,"Not met"])';
const WALK = 'customLabel(score,[2,"Verified";1,"Needs follow-up";0,"Unmet"])';
const EXAM = 'customLabel(score,[3,"Distinction";2,"Credit";1,"Pass";0,"Below Pass"])';
const PASS_SCALE = {
  version: 1,
  entries: [
    { value: 1, label: "Pass", tone: "success" },
    { value: 0, label: "Not passed", tone: "danger" }
  ]
};
const EARNED_SCALE = {
  version: 1,
  entries: [
    { value: 1, label: "Earned", tone: "success" },
    { value: 0, label: "Not earned", tone: "danger" }
  ]
};
const SKILL_SCALE = {
  version: 1,
  entries: [
    { value: 2, label: "Meets", tone: "success" },
    { value: 1, label: "Approaching", tone: "warning" },
    { value: 0, label: "Not yet", tone: "danger" }
  ]
};

/** CS 4130 at grading week: everything is closed except the optional oral check. */
function cs4130Columns(): GradebookColumn[] {
  const specs: ColumnSpec[] = [
    ...[
      "pass-m1-accepted",
      "pass-d2-requirements",
      "pass-d4-guarantees",
      "pass-d6-challenges",
      "pass-d6-prediction"
    ].map((slug) => ({ slug, name: slug, max_score: 1, render_expression: MET })),
    ...["M1", "D2", "D3", "D4", "D6"].map((ms) => ({
      slug: `walk-${ms.toLowerCase()}`,
      name: `${ms}: Code walk`,
      max_score: 2,
      render_expression: WALK
    })),
    ...["M1", "D2", "D3", "D4", "D5", "D6"].map((ms) => ({
      slug: `manifest-${ms.toLowerCase()}`,
      name: `${ms}: Manifest complete`,
      max_score: 1,
      render_expression: MET
    })),
    ...[1, 2, 3, 4].map((n) => ({ slug: `memo-${n}`, name: `Memo ${n}`, max_score: 1, render_expression: MET })),
    { slug: "exam-paper", name: "Final exam (paper)", max_score: 3, render_expression: EXAM },
    {
      slug: "exam-oral",
      name: "Final exam: oral check",
      max_score: 1,
      scale: PASS_SCALE as unknown as GradebookColumn["scale"]
    },
    ...["credit-m1-heldout", "credit-placement", "credit-seeded-bug"].map((slug) => ({
      slug,
      name: slug,
      max_score: 1
    })),
    ...["dist-config-challenge", "dist-fire-led", "dist-ladder", "dist-user-research", "dist-red-team"].map((slug) => ({
      slug,
      name: slug,
      max_score: 1
    })),
    ...["hd-upstreamed", "hd-measurement", "hd-teammate"].map((slug) => ({ slug, name: slug, max_score: 1 })),
    { slug: "sessions-missed", name: "Sessions missed", max_score: 26 }
  ];
  return makeColumns(specs.map((s) => ({ ...s, is_locked: s.slug !== "exam-oral" })));
}

/** Lena: strong work, a Below Pass exam, and the oral check still open. */
function lenaScores(): Record<string, number | null> {
  const s: Record<string, number | null> = {};
  for (const slug of cs4130Columns().map((c) => c.slug!)) {
    if (slug.startsWith("pass-") || slug.startsWith("manifest-") || slug.startsWith("memo-")) s[slug] = 1;
    else if (slug.startsWith("walk-")) s[slug] = 2;
    else if (slug.startsWith("credit-") || slug.startsWith("dist-") || slug.startsWith("hd-")) s[slug] = 0;
  }
  for (const slug of [
    "credit-m1-heldout",
    "credit-placement",
    "credit-seeded-bug",
    "dist-config-challenge",
    "dist-fire-led",
    "dist-ladder",
    "dist-user-research",
    "dist-red-team"
  ])
    s[slug] = 1;
  s["exam-paper"] = 0;
  s["sessions-missed"] = 1;
  return s;
}

function useLena() {
  const columns = cs4130Columns();
  fx = {
    columns,
    groups: [],
    topics: [],
    policy: { policy: createCS4130PolicyTemplate(), raw: {}, error: null },
    grades: new Map(),
    features: false
  };
  setGrades(STUDENT, columns, lenaScores());
}

/** CS 2000 at grading week: Devon earned the reflections bonus, which lifts A- to A. */
function useDevon() {
  const specs: ColumnSpec[] = [];
  const values: Record<string, number | null> = {};
  [2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 1].forEach((v, i) => {
    specs.push({
      slug: `skill-${i + 1}`,
      name: `Skill ${i + 1}`,
      max_score: 2,
      scale: SKILL_SCALE as unknown as GradebookColumn["scale"]
    });
    values[`skill-${i + 1}`] = v;
  });
  [100, 100, 85, 80, 75, 90, 82, 88, 78, 85].forEach((v, i) => {
    specs.push({ slug: `chat-${i + 1}`, name: `Chat ${i + 1}`, max_score: 100, is_locked: true });
    values[`chat-${i + 1}`] = v;
  });
  [100, 35, 99].forEach((v, i) => {
    specs.push({ slug: `pair-${i + 1}`, name: `Pairing ${i + 1}`, max_score: 100, is_locked: true });
    values[`pair-${i + 1}`] = v;
  });
  specs.push({
    slug: "bonus-reflections",
    name: "Reflections bonus",
    max_score: 1,
    is_locked: true,
    scale: EARNED_SCALE as unknown as GradebookColumn["scale"]
  });
  specs.push({
    slug: "bonus-lab-partner",
    name: "Lab partner bonus",
    max_score: 1,
    is_locked: true,
    scale: EARNED_SCALE as unknown as GradebookColumn["scale"]
  });
  values["bonus-reflections"] = 1;
  values["bonus-lab-partner"] = 1;
  const columns = makeColumns(specs);
  fx = {
    columns,
    groups: [],
    topics: [],
    // Final-day retakes bind from a date already past, as in grading week.
    policy: { policy: createCS2000PolicyTemplate({ retakesBindingFrom: "2020-01-01" }), raw: {}, error: null },
    grades: new Map(),
    features: false
  };
  setGrades(STUDENT, columns, values);
}

function renderStudent(whatIfEnabled = true) {
  return render(
    <ChakraProvider value={defaultSystem}>
      <WhatIf private_profile_id={STUDENT} whatIfEnabled={whatIfEnabled} />
    </ChakraProvider>
  );
}

/** Expand the grade ladder if it is currently collapsed (its default state). */
function expandLadder() {
  const toggle = screen.getByRole("button", { name: /What it takes for each grade/ });
  if (toggle.getAttribute("aria-expanded") !== "true") {
    fireEvent.click(toggle);
  }
}

/** The ladder rung the page marks as the headline grade. */
function headlineRung(): HTMLElement {
  expandLadder();
  const ladder = screen.getByRole("list", { name: "Grade ladder" });
  const current = ladder.querySelector('[aria-current="true"]');
  if (!current) throw new Error("no headline rung");
  return current as HTMLElement;
}
const rung = (g: string) => {
  expandLadder();
  const el = screen.getByRole("list", { name: "Grade ladder" }).querySelector(`[data-grade="${g}"]`);
  if (!el) throw new Error(`no rung ${g}`);
  return el as HTMLElement;
};
const standingHeadline = () =>
  within(screen.getByRole("region", { name: "Standing summary" })).getByTestId("standing-headline");

beforeEach(() => {
  whatIfStore = new WhatIfStore();
});

// =============================================================================================
// show_max_score
// =============================================================================================

describe("show_max_score", () => {
  function useScaledColumn(show: boolean) {
    const columns = makeColumns([
      {
        slug: "walk-d3",
        name: "D3: Code walk",
        max_score: 2,
        render_expression: WALK,
        show_max_score: show
      }
    ]);
    fx = {
      columns,
      groups: [],
      topics: [],
      policy: { policy: null, raw: null, error: null },
      grades: new Map(),
      features: false
    };
    setGrades(STUDENT, columns, { "walk-d3": 2 });
  }

  test("false: the card shows only the label pill, without (score/max)", () => {
    useScaledColumn(false);
    const { container } = renderStudent(false);
    const card = container.querySelector("[data-gradebook-card]") ?? container;
    expect(within(card as HTMLElement).getAllByText("Verified").length).toBeGreaterThan(0);
    expect(container.textContent).not.toContain("2/2");
    expect(container.textContent).not.toMatch(/\(\s*2\s*\/\s*2\s*\)/);
  });

  test("true: the raw score follows the label", () => {
    useScaledColumn(true);
    const { container } = renderStudent(false);
    expect(container.textContent).toContain("2/2");
  });
});

// =============================================================================================
// Ladder, modifiers bar and label-aware What-If
// =============================================================================================

describe("Lena (CS 4130, grading week)", () => {
  beforeEach(useLena);

  test("Assume available: A via the oral check, base C+ locked in (ladder starts collapsed)", () => {
    renderStudent();
    expect(standingHeadline()).toHaveTextContent("A");
    // Ladder defaults collapsed so the top of the student page stays compact.
    const ladderToggle = screen.getByRole("button", { name: /What it takes for each grade/ });
    expect(ladderToggle).toHaveAttribute("aria-expanded", "false");
    expect(screen.queryByRole("list", { name: "Grade ladder" })).toBeNull();
    expect(headlineRung()).toHaveAttribute("data-grade", "A");
    expect(rung("A")).toHaveAttribute("data-status", "reachable_via_modifier");
    expect(rung("C+")).toHaveAttribute("data-status", "locked_in");
    expect(within(rung("C+")).getByText(/Criteria met/)).toBeInTheDocument();
    expect(rung("C+")).toHaveTextContent("1 ≤ 2");
    expect(rung("C")).toHaveTextContent("1 ≤ 4");
    expect(rung("D")).toHaveTextContent("1 ≤ 6");
    const band = screen.getByRole("group", { name: "Current band" });
    expect(band).toHaveTextContent("1–2 unmet");
    expect(band).toHaveTextContent("Distinction via oral check");
    expect(band.querySelectorAll("[data-earned]")).toHaveLength(3);
    expect(screen.getByRole("button", { name: "Include open rescues" })).toHaveAttribute("aria-pressed", "true");
  });

  test("Base + upside shows C+; a What-If Pass on the oral check lifts it to A", () => {
    renderStudent();
    fireEvent.click(screen.getByRole("button", { name: "Earned only" }));
    expect(screen.getByRole("button", { name: "Earned only" })).toHaveAttribute("aria-pressed", "true");
    expect(standingHeadline()).toHaveTextContent("C+");
    expect(headlineRung()).toHaveAttribute("data-grade", "C+");

    fireEvent.click(screen.getByRole("button", { name: "Edit hypothetical grade for Final exam: oral check" }));
    const picker = screen.getByRole("group", { name: "Hypothetical result for Final exam: oral check" });
    // Label-aware: the scale's labels, not a number box.
    expect(within(picker).getByRole("button", { name: "Not passed" })).toBeInTheDocument();
    fireEvent.click(within(picker).getByRole("button", { name: "Pass" }));

    expect(whatIfStore.getGrade(cs4130Columns().find((c) => c.slug === "exam-oral")!.id)).toEqual({ what_if: 1 });
    expect(standingHeadline()).toHaveTextContent("A");
    expect(headlineRung()).toHaveAttribute("data-grade", "A");

    // Reset clears the simulation.
    fireEvent.click(screen.getByRole("button", { name: /Reset What-If/ }));
    expect(standingHeadline()).toHaveTextContent("C+");
  });

  test("the modifiers bar simulates forfeiting the oral check live", () => {
    renderStudent();
    const bar = screen.getByRole("region", { name: /Rescues & caps/ });
    const oral = within(bar)
      .getAllByRole("button")
      .find((b) => /Simulate/.test(b.getAttribute("aria-label") ?? ""))!;
    expect(oral).toBeDefined();
    // available -> earned -> forfeited
    fireEvent.click(oral);
    expect(standingHeadline()).toHaveTextContent("A");
    fireEvent.click(
      within(bar)
        .getAllByRole("button")
        .find((b) => /Simulate/.test(b.getAttribute("aria-label") ?? ""))!
    );
    expect(standingHeadline()).toHaveTextContent("C+");
    expect(rung("A")).toHaveAttribute("data-status", "unreachable");
    expect(within(rung("A")).getByText("Unreachable")).toBeInTheDocument();
  });
});

describe("Devon (CS 2000, grading week)", () => {
  beforeEach(useDevon);

  test("A is locked in via the reflections bonus; a What-If Not earned makes A unreachable", () => {
    renderStudent();
    expect(standingHeadline()).toHaveTextContent("A");
    expect(rung("A")).toHaveAttribute("data-status", "locked_in");
    expect(within(rung("A")).getByText(/Criteria met/)).toBeInTheDocument();
    expect(rung("A").querySelector('[data-kind="bonus"]')).not.toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Edit hypothetical grade for Reflections bonus" }));
    const picker = screen.getByRole("group", { name: "Hypothetical result for Reflections bonus" });
    const notEarnedBtn = within(picker).getByRole("button", { name: "Not earned" });
    // Safari/WebKit does not focus buttons on click: mousedown must call preventDefault() so
    // onBlur(relatedTarget: null) doesn't unmount the picker before onClick applies the choice.
    expect(fireEvent.mouseDown(notEarnedBtn)).toBe(false);
    fireEvent.click(notEarnedBtn);

    expect(standingHeadline()).toHaveTextContent("A-");
    expect(rung("A")).toHaveAttribute("data-status", "unreachable");
    expect(within(rung("A")).getByText("Unreachable")).toBeInTheDocument();
  });
});

// =============================================================================================
// Topic matrix and the milestone view
// =============================================================================================

describe("topic matrix", () => {
  /** Code walks at M1, D3, D4; manifests at M1, D3, D5. D5 has no code walk. */
  function useMilestones() {
    const groups = ["M1: Kickoff", "D3: Grounded system", "D4: Guarantees", "D5: Hardening"].map((name, i) => ({
      id: 100 + i,
      name
    }));
    const groupOf = (ms: string) => groups.find((g) => g.name.startsWith(`${ms}:`))!.id;
    const specs: ColumnSpec[] = [];
    let order = 0;
    for (const ms of ["M1", "D3", "D4", "D5"]) {
      if (ms !== "D5")
        specs.push({
          slug: `walk-${ms.toLowerCase()}`,
          name: `${ms}: Code walk`,
          max_score: 2,
          scale: inferScaleFromRenderExpression(WALK),
          group_id: groupOf(ms),
          topic_id: 1,
          attempt_number: ++order
        });
      if (ms !== "D4")
        specs.push({
          slug: `manifest-${ms.toLowerCase()}`,
          name: `${ms}: Manifest complete`,
          max_score: 1,
          scale: inferScaleFromRenderExpression(MET),
          group_id: groupOf(ms),
          topic_id: 2,
          attempt_number: ++order
        });
    }
    const columns = makeColumns(specs);
    fx = {
      columns,
      groups,
      topics: [
        { id: 1, name: "Code walks", standing_column_id: null, standing_rule: null },
        { id: 2, name: "Manifests", standing_column_id: null, standing_rule: null }
      ],
      policy: { policy: null, raw: null, error: null },
      grades: new Map(),
      features: true
    };
    setGrades(STUDENT, columns, {
      "walk-m1": 2,
      "walk-d3": 1,
      "walk-d4": 0,
      "manifest-m1": 1,
      "manifest-d3": 1,
      "manifest-d5": 0
    });
  }

  test("By topic: one row per recurring topic, one column per milestone, with gaps marked", () => {
    useMilestones();
    renderStudent();
    const table = screen.getByRole("table");
    const headers = within(table)
      .getAllByRole("columnheader")
      .map((h) => h.textContent?.trim());
    expect(headers).toEqual(expect.arrayContaining(["M1", "D3", "D4", "D5"]));
    expect(within(table).getByRole("rowheader", { name: /Code walks/ })).toBeInTheDocument();
    expect(within(table).getByRole("rowheader", { name: /Manifests/ })).toBeInTheDocument();
    // Code walks have no D5 attempt, manifests no D4 one.
    expect(within(table).getAllByText("Not part of this milestone")).toHaveLength(2);
  });

  test("By milestone: every milestone keeps its group, D3 and D5 included", () => {
    useMilestones();
    renderStudent();
    fireEvent.click(screen.getByRole("button", { name: "By Milestone / Groups" }));
    expect(screen.queryByRole("table")).toBeNull();
    for (const name of ["M1: Kickoff", "D3: Grounded system", "D4: Guarantees", "D5: Hardening"]) {
      expect(screen.getByRole("heading", { name: new RegExp(name) })).toBeInTheDocument();
    }
  });

  test("a matrix cell cycles a What-If through the scale, wrapping back to the released grade", () => {
    useMilestones();
    renderStudent();
    const walkD4 = fx.columns.find((c) => c.slug === "walk-d4")!.id;
    const cell = () => within(screen.getByRole("table")).getByRole("button", { name: /^Code walks, D4: / });
    // Released Unmet (0): the cycle goes Verified, Needs follow-up, then back to the released grade.
    expect(cell()).toHaveAccessibleName("Code walks, D4: Guarantees: Unmet. Simulate Verified");
    act(() => {
      fireEvent.click(cell());
    });
    expect(whatIfStore.getGrade(walkD4)).toEqual({ what_if: 2 });
    expect(cell()).toHaveAccessibleName("Code walks, D4: Guarantees: Verified (simulated). Simulate Needs follow-up");
    act(() => {
      fireEvent.click(cell());
    });
    expect(whatIfStore.getGrade(walkD4)).toEqual({ what_if: 1 });
    act(() => {
      fireEvent.click(cell());
    });
    expect(whatIfStore.getGrade(walkD4)).toBeUndefined();
  });

  test("breakpoint-scaled and large-scale matrix cells open inline numeric What-If inputs", () => {
    const breakpointScale = {
      version: 1 as const,
      entries: [
        { value: 50, label: "Passing", tone: "success" as const },
        { value: 0, label: "Not passing", tone: "danger" as const }
      ]
    };
    const sixEntryScale = {
      version: 1 as const,
      entries: [
        { value: 5, label: "Level 5", tone: "success" as const },
        { value: 4, label: "Level 4", tone: "success" as const },
        { value: 3, label: "Level 3", tone: "info" as const },
        { value: 2, label: "Level 2", tone: "warning" as const },
        { value: 1, label: "Level 1", tone: "warning" as const },
        { value: 0, label: "Level 0", tone: "danger" as const }
      ]
    };
    expect(isDiscreteScale(breakpointScale, 100)).toBe(false);
    expect(isDiscreteScale(breakpointScale, 50)).toBe(true);
    expect(isDiscreteScale(breakpointScale)).toBe(true);
    expect(isDiscreteScale(sixEntryScale, 5)).toBe(false);

    const groups = [
      { id: 201, name: "M1: Midterm" },
      { id: 202, name: "M2: Final" }
    ];
    const columns = makeColumns([
      {
        slug: "exam-m1",
        name: "Midterm exam",
        max_score: 100,
        scale: breakpointScale as unknown as GradebookColumn["scale"],
        group_id: 201,
        topic_id: 1,
        attempt_number: 1
      },
      {
        slug: "exam-m2",
        name: "Final exam",
        max_score: 100,
        scale: breakpointScale as unknown as GradebookColumn["scale"],
        group_id: 202,
        topic_id: 1,
        attempt_number: 2
      },
      {
        slug: "rubric-m1",
        name: "Midterm rubric",
        max_score: 5,
        scale: sixEntryScale as unknown as GradebookColumn["scale"],
        group_id: 201,
        topic_id: 2,
        attempt_number: 1
      },
      {
        slug: "rubric-m2",
        name: "Final rubric",
        max_score: 5,
        scale: sixEntryScale as unknown as GradebookColumn["scale"],
        group_id: 202,
        topic_id: 2,
        attempt_number: 2
      }
    ]);
    fx = {
      columns,
      groups,
      topics: [
        { id: 1, name: "Exams", standing_column_id: null, standing_rule: null },
        { id: 2, name: "Rubric levels", standing_column_id: null, standing_rule: null }
      ],
      policy: { policy: null, raw: null, error: null },
      grades: new Map(),
      features: true
    };
    setGrades(STUDENT, columns, { "exam-m1": 40, "exam-m2": 60, "rubric-m1": 2, "rubric-m2": 3 });
    renderStudent(true);

    const table = screen.getByRole("table");
    const examM1 = columns.find((c) => c.slug === "exam-m1")!;
    const examBtn = within(table).getByRole("button", {
      name: "Exams, M1: Midterm: Not passing. Click to simulate a score"
    });
    fireEvent.click(examBtn);
    const examInput = within(table).getByRole("spinbutton", { name: "Simulate score for Exams, M1: Midterm" });
    fireEvent.change(examInput, { target: { value: "85" } });
    fireEvent.keyDown(examInput, { key: "Enter" });
    expect(whatIfStore.getGrade(examM1.id)).toEqual({ what_if: 85 });

    const rubricM1 = columns.find((c) => c.slug === "rubric-m1")!;
    const rubricBtn = within(table).getByRole("button", {
      name: "Rubric levels, M1: Midterm: Level 2. Click to simulate a score"
    });
    fireEvent.click(rubricBtn);
    const rubricInput = within(table).getByRole("spinbutton", {
      name: "Simulate score for Rubric levels, M1: Midterm"
    });
    fireEvent.change(rubricInput, { target: { value: "4" } });
    fireEvent.keyDown(rubricInput, { key: "Enter" });
    expect(whatIfStore.getGrade(rubricM1.id)).toEqual({ what_if: 4 });
  });
});

test("breakpoint-scaled numeric column opens the numeric What-If input in WhatIf instead of 0/50 buttons", () => {
  const breakpointScale = {
    version: 1 as const,
    entries: [
      { value: 50, label: "Passing", tone: "success" as const },
      { value: 0, label: "Not passing", tone: "danger" as const }
    ]
  };
  const columns = makeColumns([
    {
      slug: "exam-1",
      name: "Midterm exam",
      max_score: 100,
      is_locked: true,
      scale: breakpointScale as unknown as GradebookColumn["scale"]
    }
  ]);
  const policy: GradebookGradingPolicyV1 = {
    version: 1,
    bonus_projection_mode: "assume_available",
    modifiers: [],
    tiers: [
      {
        grade: "A",
        requirements: [
          { kind: "count_at_least", targets: ["exam-1"], threshold: { op: ">=", value: 80 }, min_count: 1 }
        ]
      },
      {
        grade: "B",
        requirements: [
          { kind: "count_at_least", targets: ["exam-1"], threshold: { op: ">=", value: 50 }, min_count: 1 }
        ]
      },
      { grade: "C", requirements: [] }
    ]
  };
  fx = {
    columns,
    groups: [],
    topics: [],
    policy: { policy, raw: policy, error: null },
    grades: new Map(),
    features: false
  };
  setGrades(STUDENT, columns, { "exam-1": 40 });
  renderStudent(true);

  expect(standingHeadline()).toHaveTextContent("C");
  fireEvent.click(screen.getByRole("button", { name: "Edit hypothetical grade for Midterm exam" }));
  expect(screen.queryByRole("group", { name: "Hypothetical result for Midterm exam" })).toBeNull();
  const input = screen.getByRole("spinbutton", { name: "Hypothetical grade for Midterm exam" });
  fireEvent.change(input, { target: { value: "85" } });
  fireEvent.keyDown(input, { key: "Enter" });

  expect(whatIfStore.getGrade(columns[0].id)).toEqual({ what_if: 85 });
  expect(standingHeadline()).toHaveTextContent("A");
});

// =============================================================================================
// Instructor: triage chips and the progress inspector
// =============================================================================================

describe("instructor triage", () => {
  const STUDENTS = ["lena", "ava"];
  function useCohort() {
    useLena();
    fx.grades = new Map();
    setGrades("lena", fx.columns, lenaScores());
    // Ava: the same strong record with a Pass on the exam, so nothing hangs on the oral check.
    setGrades("ava", fx.columns, { ...lenaScores(), "dist-red-team": 0, "exam-paper": 1 });
  }

  function Harness({ studentIds = STUDENTS }: { studentIds?: string[] }) {
    const [active, setActive] = useState<TriageFilterId>("all");
    const triage = useStudentTriage({
      controller: controller as unknown as GradebookController,
      studentIds,
      columns: fx.columns,
      policy: fx.policy.policy,
      epoch: 0,
      scales: useGradebookScales(fx.columns),
      enabled: true
    });
    const allFilters = [...triageFiltersFor(fx.policy.policy ?? true), ...cannotReachFiltersFor(fx.policy.policy)];
    const filter = allFilters.find((f) => f.id === active)!;
    const shown = studentIds.filter((s) => filter.test(triage.get(s)!));
    return (
      <>
        <InstructorTriageBar
          triage={triage}
          hasPolicy={true}
          policy={fx.policy.policy}
          active={active}
          onChange={setActive}
        />
        <ul aria-label="Rows">
          {shown.map((s) => (
            <li key={s}>{s}</li>
          ))}
        </ul>
      </>
    );
  }

  test("chips carry live counts and filter the rows", () => {
    useCohort();
    render(
      <ChakraProvider value={defaultSystem}>
        <Harness />
      </ChakraProvider>
    );
    const rows = () =>
      within(screen.getByRole("list", { name: "Rows" }))
        .queryAllByRole("listitem")
        .map((li) => li.textContent);
    expect(rows()).toEqual(["lena", "ava"]);

    const chip = (id: string) => document.querySelector(`[data-triage-filter="${id}"]`) as HTMLElement;
    expect(chip("all")).toHaveTextContent("2");
    expect(chip("rescue_eligible")).toHaveTextContent("1");

    fireEvent.click(chip("rescue_eligible"));
    expect(chip("rescue_eligible")).toHaveAttribute("aria-pressed", "true");
    expect(rows()).toEqual(["lena"]);

    fireEvent.click(chip("relies_on_bonus"));
    expect(rows()).toEqual(["lena"]);

    fireEvent.click(chip("all"));
    expect(rows()).toEqual(["lena", "ava"]);
  });

  test("inline Cannot reach tier selector filters students for any ladder tier", () => {
    useCohort();
    // Gabe failed a Pass requirement -> cannot reach B or above (can still reach C+).
    setGrades("gabe", fx.columns, { ...lenaScores(), "exam-paper": 1, "pass-m1-accepted": 0 });
    render(
      <ChakraProvider value={defaultSystem}>
        <Harness studentIds={["lena", "ava", "gabe"]} />
      </ChakraProvider>
    );
    const rows = () =>
      within(screen.getByRole("list", { name: "Rows" }))
        .queryAllByRole("listitem")
        .map((li) => li.textContent);
    const select = screen.getByRole("combobox", { name: "Filter by unreachable grade tier" });
    expect(select).toHaveValue("");
    fireEvent.change(select, { target: { value: cannotReachFilterId("B") } });
    expect(select).toHaveValue(cannotReachFilterId("B"));
    expect(rows()).toEqual(["gabe"]);
    fireEvent.change(select, { target: { value: "" } });
    expect(rows()).toEqual(["lena", "ava", "gabe"]);
  });

  test("disabled triage skips roster reads and live updates reuse unchanged evaluations", () => {
    useCohort();
    const readGrades = jest.spyOn(controller, "getColumnsForStudent");
    const { result, rerender } = renderHook(
      ({ enabled, epoch }) =>
        useStudentTriage({
          controller: controller as unknown as GradebookController,
          studentIds: STUDENTS,
          columns: fx.columns,
          scales: useGradebookScales(fx.columns),
          policy: fx.policy.policy,
          epoch,
          enabled
        }),
      { initialProps: { enabled: false, epoch: 0 } }
    );
    try {
      expect(result.current.size).toBe(0);
      expect(readGrades).not.toHaveBeenCalled();
      rerender({ enabled: true, epoch: 1 });
      const prior = result.current;
      const exam = fx.columns.find((column) => column.slug === "exam-paper")!;
      fx.grades.set(gradeKey(exam.id, "lena"), grade(1));
      rerender({ enabled: true, epoch: 2 });
      expect(result.current.get("ava")).toBe(prior.get("ava"));
      expect(result.current.get("lena")).not.toBe(prior.get("lena"));
    } finally {
      readGrades.mockRestore();
    }
  });

  test("the inspector shows the student's ladder breakdown and the preview tab", () => {
    useCohort();
    const Panel = () => {
      const scales = useGradebookScales(fx.columns);
      const triage = useStudentTriage({
        controller: controller as unknown as GradebookController,
        studentIds: ["lena"],
        columns: fx.columns,
        policy: fx.policy.policy,
        epoch: 0,
        scales,
        enabled: true
      });
      return (
        <StudentProgressPanel
          studentId="lena"
          triage={triage.get("lena")}
          policy={fx.policy.policy}
          columns={fx.columns}
          scales={scales}
        />
      );
    };
    render(
      <ChakraProvider value={defaultSystem}>
        <Panel />
      </ChakraProvider>
    );
    expect(screen.getByRole("tab", { name: "Progress" })).toBeInTheDocument();
    expect(screen.getByRole("tab", { name: "Preview Student View" })).toBeInTheDocument();
    expect(screen.getByRole("heading", { name: "Items needing attention" })).toBeInTheDocument();
    // Lena's exam is Below Pass: a danger item.
    expect(screen.getByText(/Final exam \(paper\): Below Pass/)).toBeInTheDocument();
    // Headline A through the oral check; C+ without it.
    expect(screen.getByText("Target: A")).toBeInTheDocument();
    expect(screen.getByText(/without bonuses C\+ · earned so far C\+/)).toBeInTheDocument();
    expect(screen.getByText("Eligible for rescue")).toBeInTheDocument();

    const exam = fx.columns.find((column) => column.slug === "exam-paper")!;
    act(() => {
      fx.grades.set(gradeKey(exam.id, "lena"), grade(1));
      gradeListeners.forEach((notify) => notify());
    });
    expect(screen.queryByText(/Final exam \(paper\): Below Pass/)).toBeNull();
  });
});

test("a masked inspector exposes neither grades nor a student preview", () => {
  useLena();
  canShowGrades = false;
  try {
    render(
      <ChakraProvider value={defaultSystem}>
        <StudentProgressPanel
          studentId="lena"
          triage={undefined}
          policy={fx.policy.policy}
          columns={fx.columns}
          scales={new Map()}
        />
      </ChakraProvider>
    );
    expect(screen.getByText("Grades are masked for this student.")).toBeInTheDocument();
    expect(screen.queryByRole("tab", { name: "Preview Student View" })).toBeNull();
    expect(screen.queryByText("Items needing attention")).toBeNull();
    expect(screen.queryByText("Rescues & caps")).toBeNull();
  } finally {
    canShowGrades = true;
  }
});

test("numeric group summaries honor the configured mode and latest uses the last visible score", () => {
  const columns = makeColumns([
    { slug: "quiz-1", name: "Quiz one", max_score: 100, group_id: 1 },
    { slug: "quiz-2", name: "Quiz two", max_score: 100, group_id: 1 },
    { slug: "quiz-3", name: "Quiz three", max_score: 100, group_id: 1 },
    { slug: "summary", name: "Group total", max_score: 100 },
    { slug: "single", name: "Single numeric item", max_score: 100, group_id: 2 }
  ]);
  fx = {
    columns,
    groups: [
      { id: 1, name: "Numeric quizzes", summary_column_id: columns[3].id, collapsed_mode: "summary_column" },
      { id: 2, name: "Single item", collapsed_mode: "counts" }
    ],
    topics: [],
    policy: { policy: null, raw: null, error: null },
    grades: new Map(),
    features: true
  };
  setGrades(STUDENT, columns, { "quiz-1": 10, "quiz-2": 22, summary: 42, single: 1 });
  fx.grades.set(gradeKey(columns[2].id, STUDENT), grade(99, { released: false }));
  const view = renderStudent();
  const group = () => screen.getByRole("button", { name: /^Numeric quizzes/ });
  expect(group()).toHaveTextContent("42");
  expect(screen.queryByRole("article", { name: "Grade for Quiz two" })).toBeNull();
  expect(screen.queryByText("1/1 graded")).toBeNull();

  fx.groups = [{ ...fx.groups[0], collapsed_mode: "counts" }, fx.groups[1]];
  view.rerender(
    <ChakraProvider value={defaultSystem}>
      <WhatIf private_profile_id={STUDENT} whatIfEnabled />
    </ChakraProvider>
  );
  expect(group()).toHaveTextContent("2/3 graded");

  fx.groups = [{ ...fx.groups[0], collapsed_mode: "latest" }, fx.groups[1]];
  view.rerender(
    <ChakraProvider value={defaultSystem}>
      <WhatIf private_profile_id={STUDENT} whatIfEnabled />
    </ChakraProvider>
  );
  expect(screen.getByRole("article", { name: "Grade for Quiz two" })).toBeInTheDocument();
  expect(screen.queryByRole("article", { name: "Grade for Quiz three" })).toBeNull();
});

test("a legacy numeric topic keeps its standing card when collapsed", () => {
  const columns = makeColumns([
    { slug: "attempt-1", name: "Attempt one", max_score: 10, topic_id: 1, attempt_number: 1 },
    { slug: "attempt-2", name: "Attempt two", max_score: 10, topic_id: 1, attempt_number: 2 },
    { slug: "topic-standing", name: "Best attempt", max_score: 10 }
  ]);
  fx = {
    columns,
    groups: [],
    topics: [{ id: 1, name: "Numeric topic", standing_column_id: columns[2].id, standing_rule: "best" }],
    policy: { policy: null, raw: null, error: null },
    grades: new Map(),
    features: true
  };
  setGrades(STUDENT, columns, { "attempt-1": 4, "attempt-2": 8, "topic-standing": 8 });
  renderStudent();
  const topic = screen.getByRole("button", { name: /^Numeric topic\s*2 attempts$/ });
  expect(topic).toHaveAttribute("aria-expanded", "false");
  expect(screen.getByRole("article", { name: "Grade for Best attempt" })).toHaveTextContent("8/10");
  expect(screen.queryByRole("article", { name: "Grade for Attempt one" })).toBeNull();
});

test("cycling a modifier with ID '__proto__' saves and clears its simulated override", () => {
  const columns = makeColumns([
    { slug: "a", name: "Core", max_score: 1, is_locked: true },
    { slug: "bonus", name: "Proto bonus", max_score: 1, is_locked: false }
  ]);
  const policy: GradebookGradingPolicyV1 = {
    version: 1,
    bonus_projection_mode: "assume_available",
    modifiers: [
      {
        id: "__proto__",
        kind: "bonus_step",
        label: "Proto bonus",
        source_column_slug: "bonus",
        steps: 1,
        earned_value: 1
      }
    ],
    tiers: [
      {
        grade: "A",
        requirements: [{ kind: "count_at_least", targets: ["a"], threshold: { op: ">=", value: 1 }, min_count: 1 }]
      },
      { grade: "B", requirements: [] }
    ]
  };
  fx = {
    columns,
    groups: [],
    topics: [],
    policy: { policy, raw: policy, error: null },
    grades: new Map(),
    features: true
  };
  setGrades(STUDENT, columns, { a: 0, bonus: null });
  renderStudent(true);
  expect(screen.getByTestId("standing-headline")).toHaveTextContent("A");
  const chip = () => screen.getByRole("button", { name: /^Proto bonus:/ });
  // available -> earned (simulated) -> missed (simulated, drops headline to B)
  fireEvent.click(chip());
  expect(chip()).toHaveAccessibleName(/Earned \(simulated\)/);
  fireEvent.click(chip());
  expect(chip()).toHaveAccessibleName(/Missed \(simulated\)/);
  expect(screen.getByTestId("standing-headline")).toHaveTextContent("B");
});

test("usePolicyBindingNow re-arms timers when binding_from is more than MAX_TIMEOUT_MS away", () => {
  jest.useFakeTimers();
  try {
    const start = new Date("2027-01-01T00:00:00.000Z").getTime();
    jest.setSystemTime(start);
    const bindingAt = new Date(start + 30 * 24 * 60 * 60 * 1000); // 30 days > 24.85-day MAX_TIMEOUT_MS
    const policy = createCS2000PolicyTemplate({ retakesBindingFrom: bindingAt.toISOString() });
    const { result } = renderHook(() => usePolicyBindingNow(policy, true));
    expect(result.current.getTime()).toBeLessThan(bindingAt.getTime());

    // First capped timeout (~24.85 days): advances tick and must re-arm for the remaining ~5.15 days.
    act(() => {
      jest.advanceTimersByTime(2_147_483_647);
    });
    expect(result.current.getTime()).toBeLessThan(bindingAt.getTime());

    // Remaining time (~5.15 days + 100ms): reaches and passes binding_from.
    act(() => {
      jest.advanceTimersByTime(6 * 24 * 60 * 60 * 1000);
    });
    expect(result.current.getTime()).toBeGreaterThanOrEqual(bindingAt.getTime());
  } finally {
    jest.useRealTimers();
  }
});

test("standing strip preserves uncertainty when a higher tier is indeterminate", () => {
  const columns = makeColumns(
    Array.from({ length: 12 }, (_, i) => ({
      slug: `q-${i + 1}`,
      name: `Q${i + 1}`,
      max_score: 1,
      is_locked: false
    }))
  );
  const policy: GradebookGradingPolicyV1 = {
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
  fx = {
    columns,
    groups: [],
    topics: [],
    policy: { policy, raw: policy, error: null },
    grades: new Map(),
    features: true
  };
  renderStudent();
  expect(screen.getByText("Confirmed reachable")).toBeInTheDocument();
  expect(screen.queryByText("Highest reachable")).toBeNull();
  expect(screen.getByText("A unclear")).toBeInTheDocument();
  expect(screen.getByTestId("standing-headline")).toHaveTextContent("B");
});

describe("student standing visibility and lighter wording", () => {
  test("never displays Guaranteed or Locked-in letter, and respects student_display toggles", () => {
    useDevon();
    // Default CS 2000 policy has show_earned_so_far: false, show_completed_standing: true.
    const { unmount } = renderStudent();
    expect(screen.getByRole("group", { name: "Current standing" })).toBeInTheDocument();
    expect(screen.queryByText(/Guaranteed/i)).toBeNull();
    expect(screen.queryByText(/Locked-in letter/i)).toBeNull();
    expect(screen.queryByRole("group", { name: "Earned so far" })).toBeNull();
    unmount();

    // Enabling show_earned_so_far shows "Earned so far" (still never "Guaranteed").
    fx.policy = {
      policy: {
        ...fx.policy.policy!,
        student_display: { show_earned_so_far: true, show_completed_standing: false }
      },
      raw: fx.policy.raw,
      error: null
    };
    const { unmount: unmount2 } = renderStudent();
    expect(screen.getByRole("group", { name: "Earned so far" })).toBeInTheDocument();
    expect(screen.queryByRole("group", { name: "Current standing" })).toBeNull();
    expect(screen.queryByText(/Guaranteed/i)).toBeNull();
    unmount2();

    // Hiding show_highest_reachable hides the open-work headline card and collapsed ladder headline.
    useLena();
    fx.policy = {
      policy: {
        ...fx.policy.policy!,
        student_display: { show_highest_reachable: false, show_earned_so_far: false }
      },
      raw: fx.policy.raw,
      error: null
    };
    renderStudent();
    expect(screen.queryByTestId("standing-headline")).toBeNull();
    expect(screen.queryByRole("group", { name: "Highest reachable" })).toBeNull();
    expect(screen.queryByRole("group", { name: "Current band" })).toBeNull();
  });
});

describe("instructor scale cell label_style", () => {
  test("renders short_label when labelStyle is short and full label when labelStyle is full", () => {
    const [col] = makeColumns([
      {
        id: 900,
        slug: "skill-1",
        name: "Skill 1",
        max_score: 2,
        scale: {
          version: 1,
          entries: [
            { value: 2, label: "Meets Expectations", short_label: "Meets", tone: "success" },
            { value: 1, label: "Approaching Expectations", short_label: "Appr", tone: "warning" },
            { value: 0, label: "Not Approaching", short_label: "Not yet", tone: "danger" }
          ]
        }
      }
    ]);
    const grades = new Map<string, Grade>();
    grades.set(gradeKey(900, STUDENT), {
      score: 2,
      score_override: null,
      released: true,
      is_missing: false,
      is_excused: false,
      is_droppable: false,
      incomplete_values: null
    });
    fx = {
      columns: [col],
      groups: [],
      topics: [],
      policy: { policy: null, raw: null, error: null },
      grades,
      features: true
    };
    const { rerender } = render(
      <ChakraProvider value={defaultSystem}>
        <GradebookPopoverProvider>
          <GradebookCell columnId={900} studentId={STUDENT} cellStyle="pill" labelStyle="short" />
        </GradebookPopoverProvider>
      </ChakraProvider>
    );
    const shortCell = screen.getByRole("gridcell");
    expect(shortCell).toHaveTextContent("Meets");
    expect(shortCell).not.toHaveTextContent("Meets Expectations");
    expect(shortCell).toHaveAttribute("aria-label", expect.stringContaining("Meets Expectations"));

    rerender(
      <ChakraProvider value={defaultSystem}>
        <GradebookPopoverProvider>
          <GradebookCell columnId={900} studentId={STUDENT} cellStyle="pill" labelStyle="full" />
        </GradebookPopoverProvider>
      </ChakraProvider>
    );
    expect(screen.getByRole("gridcell")).toHaveTextContent("Meets Expectations");
  });
});

describe("PolicySummaryCell", () => {
  test("renders headline, base, earned, and target cells, hides when masked, and opens inspector on click", () => {
    useLena();
    mockSetStudentDetailView.mockClear();
    const policy = fx.policy.policy!;
    const { result } = renderHook(() => {
      const scales = useGradebookScales(fx.columns);
      return useStudentTriage({
        controller: controller as unknown as GradebookController,
        studentIds: [STUDENT],
        columns: fx.columns,
        scales,
        policy,
        epoch: 0,
        enabled: true
      });
    });
    const evaluation = result.current.get(STUDENT)?.evaluation;
    expect(evaluation).toBeDefined();

    const { rerender } = render(
      <ChakraProvider value={defaultSystem}>
        <PolicySummaryCell kind="highest_reachable" studentId={STUDENT} policy={policy} evaluation={evaluation} />
        <PolicySummaryCell kind="without_bonuses" studentId={STUDENT} policy={policy} evaluation={evaluation} />
        <PolicySummaryCell kind="earned_so_far" studentId={STUDENT} policy={policy} evaluation={evaluation} />
        <PolicySummaryCell kind="next_step" studentId={STUDENT} policy={policy} evaluation={evaluation} />
      </ChakraProvider>
    );
    const cells = screen.getAllByRole("gridcell");
    expect(cells).toHaveLength(4);
    expect(cells[0]).toHaveTextContent("A");
    expect(cells[0]).toHaveTextContent("✦");
    expect(cells[0].closest("[data-report-block]")).not.toBeNull();
    expect(cells[1]).toHaveTextContent("C+");
    expect(cells[2]).toHaveTextContent("1–2 unmet");
    expect(cells[2]).toHaveTextContent("C+");
    expect(cells[3]).toHaveTextContent("A");
    expect(cells[3]).toHaveTextContent("✦ With rescue");

    fireEvent.click(cells[0]);
    expect(mockSetStudentDetailView).toHaveBeenCalledWith(STUDENT);

    // Masking hides all standing values cleanly.
    canShowGrades = false;
    try {
      rerender(
        <ChakraProvider value={defaultSystem}>
          <PolicySummaryCell kind="highest_reachable" studentId={STUDENT} policy={policy} evaluation={evaluation} />
          <PolicySummaryCell kind="next_step" studentId={STUDENT} policy={policy} evaluation={evaluation} />
        </ChakraProvider>
      );
      for (const hiddenCell of screen.getAllByRole("gridcell")) {
        expect(hiddenCell).toHaveTextContent("Hidden");
        expect(hiddenCell).not.toHaveTextContent("✦");
      }
    } finally {
      canShowGrades = true;
    }
  });
});

describe("useStudentTriage topic standing_rule semantics", () => {
  test("preserves member warnings on custom-standing topics (standing_rule: null) while superseding attempts on best-standing topics", () => {
    const walkScale = {
      version: 1 as const,
      entries: [
        { value: 2, label: "Verified", tone: "success" as const },
        { value: 1, label: "Needs follow-up", tone: "warning" as const },
        { value: 0, label: "Unmet", tone: "danger" as const }
      ]
    };
    const examScale = {
      version: 1 as const,
      entries: [
        { value: 1, label: "Pass", tone: "success" as const },
        { value: 0, label: "Below Pass", tone: "danger" as const }
      ]
    };
    const columns = makeColumns([
      { id: 1, slug: "walk-d6", name: "D6: Code walk", max_score: 2, topic_id: 10, scale: walkScale },
      { id: 2, slug: "code-walks", name: "Code walks: unmet", max_score: 5, topic_id: 10 },
      {
        id: 3,
        slug: "exam-paper",
        name: "Final exam (paper)",
        max_score: 1,
        topic_id: 20,
        is_locked: true,
        scale: examScale
      },
      {
        id: 4,
        slug: "exam-oral",
        name: "Final exam: oral check",
        max_score: 1,
        topic_id: 20,
        is_locked: true,
        scale: examScale
      },
      {
        id: 5,
        slug: "final-exam",
        name: "Final exam result",
        max_score: 1,
        topic_id: 20,
        scale: examScale
      }
    ]);
    fx = {
      columns,
      groups: [],
      topics: [
        { id: 10, name: "Code walks", standing_column_id: 2, standing_rule: null },
        { id: 20, name: "Final exam", standing_column_id: 5, standing_rule: "best" }
      ],
      policy: { policy: null, raw: null, error: null },
      grades: new Map(),
      features: true
    };
    // Noor-like student: walk-d6 = Needs follow-up (warning), exam passed on paper, oral check closed & blank.
    setGrades("noor", columns, {
      "walk-d6": 1,
      "code-walks": 0,
      "exam-paper": 1,
      "exam-oral": null,
      "final-exam": 1
    });
    // Jules-like student: exam-paper = Below Pass (danger), rescued by exam-oral = Pass -> final-exam = Pass.
    setGrades("jules", columns, {
      "walk-d6": 2,
      "code-walks": 0,
      "exam-paper": 0,
      "exam-oral": 1,
      "final-exam": 1
    });
    // Sam-like student: earlier superseded attempt has is_missing: true, but later attempt passed.
    setGrades("sam", columns, {
      "walk-d6": 2,
      "code-walks": 0,
      "exam-oral": 1,
      "final-exam": 1
    });
    fx.grades.set(gradeKey(3, "sam"), grade(null, { is_missing: true }));

    const { result } = renderHook(() => {
      const scales = useGradebookScales(fx.columns);
      return useStudentTriage({
        controller: controller as unknown as GradebookController,
        studentIds: ["noor", "jules", "sam"],
        columns: fx.columns,
        scales,
        policy: null,
        epoch: 0,
        enabled: true
      });
    });

    const noor = result.current.get("noor")!;
    expect(noor.scaledWarning).toBe(true);
    expect(noor.scaledDanger).toBe(false);
    expect(noor.missing).toBe(false);

    const jules = result.current.get("jules")!;
    expect(jules.scaledDanger).toBe(false);
    expect(jules.scaledWarning).toBe(false);
    expect(jules.missing).toBe(false);

    const sam = result.current.get("sam")!;
    expect(sam.scaledDanger).toBe(false);
    expect(sam.scaledWarning).toBe(false);
    expect(sam.missing).toBe(false);
  });

  test("AttentionItems excludes superseded attempts and includes blank columns past closes_at", () => {
    const examScale = {
      version: 1 as const,
      entries: [
        { value: 1, label: "Pass", tone: "success" as const },
        { value: 0, label: "Below Pass", tone: "danger" as const }
      ]
    };
    const columns = makeColumns([
      {
        id: 1,
        slug: "exam-paper",
        name: "Final exam (paper)",
        max_score: 1,
        topic_id: 20,
        is_locked: true,
        scale: examScale
      },
      {
        id: 2,
        slug: "exam-oral",
        name: "Final exam: oral check",
        max_score: 1,
        topic_id: 20,
        is_locked: true,
        scale: examScale
      },
      {
        id: 3,
        slug: "final-exam",
        name: "Final exam result",
        max_score: 1,
        topic_id: 20,
        scale: examScale
      },
      {
        id: 4,
        slug: "hw-1",
        name: "Homework 1",
        max_score: 10,
        is_locked: false,
        closes_at: "2020-01-01T00:00:00.000Z"
      },
      {
        id: 5,
        slug: "opt-check",
        name: "Optional check",
        max_score: 1,
        is_locked: false,
        optional_for_completeness: true,
        closes_at: "2020-01-01T00:00:00.000Z"
      }
    ]);
    fx = {
      columns,
      groups: [],
      topics: [{ id: 20, name: "Final exam", standing_column_id: 3, standing_rule: "best" }],
      policy: { policy: null, raw: null, error: null },
      grades: new Map(),
      features: true
    };
    // Superseded paper attempt is missing/below-pass, rescued by oral check; hw-1 is blank past closes_at.
    fx.grades.set(gradeKey(1, STUDENT), grade(0, { is_missing: true }));
    fx.grades.set(gradeKey(2, STUDENT), grade(1));
    fx.grades.set(gradeKey(3, STUDENT), grade(1));

    const Panel = () => {
      const scales = useGradebookScales(fx.columns);
      return (
        <StudentProgressPanel
          studentId={STUDENT}
          triage={undefined}
          policy={null}
          columns={fx.columns}
          scales={scales}
        />
      );
    };
    render(
      <ChakraProvider value={defaultSystem}>
        <Panel />
      </ChakraProvider>
    );

    expect(screen.getByText("Unmet / needs work (0)")).toBeInTheDocument();
    expect(screen.getByText("Missing (1)")).toBeInTheDocument();
    expect(screen.getByText("Homework 1")).toBeInTheDocument();
    expect(screen.queryByText(/Final exam \(paper\)/)).toBeNull();
    expect(screen.queryByText("Optional check")).toBeNull();
  });
});

describe("StudentColumnValue missing state", () => {
  test("renders Missing for is_missing cells with a retained numeric score and forwards is_missing to renderers", () => {
    const columns = makeColumns([
      {
        id: 1,
        slug: "scaled-missing",
        name: "Scaled missing",
        max_score: 1,
        scale: PASS_SCALE as unknown as GradebookColumn["scale"]
      },
      {
        id: 2,
        slug: "rendered-missing",
        name: "Rendered missing",
        max_score: 100,
        render_expression: "letter(score, max_score)"
      }
    ]);
    fx = {
      columns,
      groups: [],
      topics: [],
      policy: { policy: null, raw: null, error: null },
      grades: new Map([
        [gradeKey(1, STUDENT), grade(0, { is_missing: true })],
        [gradeKey(2, STUDENT), grade(0, { is_missing: true })]
      ]),
      features: true
    };
    const mockRenderer = jest.fn((arg?: { is_missing?: boolean }) => (arg?.is_missing ? "Missing (expr)" : "F"));
    const spy = jest.spyOn(controller, "getRendererForColumn").mockReturnValue(mockRenderer);
    try {
      render(
        <ChakraProvider value={defaultSystem}>
          <StudentGradebookProvider policy={null} columns={columns} private_profile_id={STUDENT} whatIfEnabled={false}>
            <StudentColumnValue column={columns[0]} />
            <StudentColumnValue column={columns[1]} />
          </StudentGradebookProvider>
        </ChakraProvider>
      );
      expect(screen.getByText("Missing")).toBeInTheDocument();
      expect(screen.queryByText("Not passed")).toBeNull();
      expect(mockRenderer).toHaveBeenCalledWith(expect.objectContaining({ score: 0, is_missing: true }));
      expect(screen.getByText("Missing (expr)")).toBeInTheDocument();
    } finally {
      spy.mockRestore();
    }
  });
});

describe("ColumnPolicyFields closes_at preservation", () => {
  test("preserves original ISO instant when closes_at is unedited and parses or clears when modified", () => {
    const originalIso = "2026-05-01T23:59:59.999Z";
    const draft = columnPolicyDraftFrom({ closes_at: originalIso });
    const preserved = columnPolicyValues(draft);
    expect(preserved.ok).toBe(true);
    if (preserved.ok) expect(preserved.values.closes_at).toBe(originalIso);

    const edited = columnPolicyValues({ ...draft, closesAt: "2026-05-02T14:30", closesAtDirty: true });
    expect(edited.ok).toBe(true);
    if (edited.ok) expect(edited.values.closes_at).toBe(new Date("2026-05-02T14:30").toISOString());

    const cleared = columnPolicyValues({ ...draft, closesAt: "", closesAtDirty: true });
    expect(cleared.ok).toBe(true);
    if (cleared.ok) expect(cleared.values.closes_at).toBeNull();
  });
});

describe("synthesizeHiddenSlug collision safety", () => {
  test("never collides with an existing visible column slug for * or ? wildcards", () => {
    const existing = new Set(["quiz-__hidden_0__", "quiz-__hidden_1__", "quiz-0", "quiz-1"]);
    const starSlug = synthesizeHiddenSlug("quiz-*", 0, existing);
    expect(existing.has(starSlug)).toBe(false);
    expect(starSlug).toBe("quiz-__hidden_2__");

    const qSlug = synthesizeHiddenSlug("quiz-?", 0, existing);
    expect(existing.has(qSlug)).toBe(false);
    expect(qSlug).toMatch(/^quiz-.$/);
  });
});
