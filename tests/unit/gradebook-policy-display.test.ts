import {
  createCS2000PolicyTemplate,
  createCS2100PolicyTemplate,
  createCS4130PolicyTemplate,
  evaluateGradingPolicy,
  parseGradingPolicy,
  type GradebookColumnScaleV1,
  type GradebookGradingPolicyV1
} from "@/lib/gradebookGradingPolicy";
import {
  buildTopicMatrix,
  builtinTriageLabel,
  cannotReachFilterId,
  cannotReachFiltersFor,
  collapsedRollupFor,
  distributionText,
  modifierSectionHeading,
  policyGradeSortRank,
  policyTargetSummary,
  projectionAssumeLabel,
  summarizeStatusCounts,
  triageFiltersFor,
  type PolicyColumnLike,
  type StudentTriage
} from "@/lib/gradebookPolicyDisplay";

const MET: GradebookColumnScaleV1 = {
  version: 1,
  entries: [
    { value: 1, label: "Met", tone: "success" },
    { value: 0, label: "Not met", tone: "danger" }
  ]
};
const EXAM: GradebookColumnScaleV1 = {
  version: 1,
  entries: [
    { value: 3, label: "Distinction", tone: "success" },
    { value: 2, label: "Credit", tone: "success" },
    { value: 1, label: "Pass", tone: "success" },
    { value: 0, label: "Below Pass", tone: "danger" }
  ]
};
const WALK: GradebookColumnScaleV1 = {
  version: 1,
  entries: [
    { value: 2, label: "Verified", tone: "success" },
    { value: 1, label: "Needs follow-up", tone: "warning" },
    { value: 0, label: "Unmet", tone: "danger" }
  ]
};

describe("summarizeStatusCounts", () => {
  test("a binary scale counts the good entry", () => {
    const summary = summarizeStatusCounts([1, 1, 0, 1, 1].map((score) => ({ scale: MET, score })));
    expect(summary).toMatchObject({ text: "4/5 Met", tone: "danger", graded: 5, total: 5 });
  });

  test("one scaled item reads as its label, not as a count", () => {
    expect(summarizeStatusCounts([{ scale: MET, score: 1 }])).toMatchObject({ text: "Met", tone: "success" });
    expect(summarizeStatusCounts([{ scale: EXAM, score: 0 }])).toMatchObject({ text: "Below Pass", tone: "danger" });
    expect(summarizeStatusCounts([{ scale: EXAM, score: null }])).toMatchObject({ text: "Upcoming", graded: 0 });
  });

  test("a longer scale lists counts by tone, with what is still upcoming", () => {
    const summary = summarizeStatusCounts([2, 2, 1, null].map((score) => ({ scale: WALK, score })));
    expect(summary?.text).toBe("2 Verified · 1 Needs follow-up · 1 upcoming");
  });

  test("excludes excused items and distinguishes closed/missing blanks from upcoming", () => {
    // Single closed blank -> Missing (danger), single excused -> null
    expect(summarizeStatusCounts([{ scale: MET, score: null, is_closed: true }])).toMatchObject({
      text: "Missing",
      tone: "danger"
    });
    expect(summarizeStatusCounts([{ scale: MET, score: null, is_excused: true }])).toBeNull();

    // Mixed binary group: 2 Met, 1 missing (closed), 1 excused (excluded from total)
    const binary = summarizeStatusCounts([
      { scale: MET, score: 1 },
      { scale: MET, score: 1 },
      { scale: MET, score: null, is_closed: true },
      { scale: MET, score: null, is_excused: true }
    ]);
    expect(binary).toMatchObject({ text: "2/3 Met", tone: "danger", graded: 2, total: 3 });

    // Multi-level group distinguishes missing vs upcoming and excludes excused
    const multi = summarizeStatusCounts([
      { scale: WALK, score: 2 },
      { scale: WALK, score: null, is_missing: true },
      { scale: WALK, score: null, is_closed: false },
      { scale: WALK, score: null, is_excused: true }
    ]);
    expect(multi?.text).toBe("1 Verified · 1 missing · 1 upcoming");
    expect(multi?.tone).toBe("danger");
  });
});

describe("distributionText", () => {
  test("uses tone glyphs while they tell the entries apart", () => {
    expect(distributionText(MET, [1, 1, 0, null])).toBe("2✓ · 1✗");
  });

  test("falls back to label initials when several entries share a tone", () => {
    expect(distributionText(EXAM, [3, 2, 2, 1, 1, 1, 0])).toBe("1 D · 2 C · 3 P · 1 BP");
  });
});

test("mixed rollups order same-tone labels consistently", () => {
  const met = { version: 1, entries: [{ value: 1, label: "Met", tone: "success" }] } as const;
  const verified = { version: 1, entries: [{ value: 1, label: "Verified", tone: "success" }] } as const;
  const items = [verified, met].map((scale) => ({ scale: { ...scale, entries: [...scale.entries] }, score: 1 }));
  expect(summarizeStatusCounts(items)?.text).toBe("1 Met · 1 Verified");
  expect(summarizeStatusCounts([...items].reverse())?.text).toBe("1 Met · 1 Verified");
});

test("buildTopicMatrix skips topics that have ungrouped attempts so they stay visible as cards", () => {
  const groups = [
    { id: 1, name: "M1" },
    { id: 2, name: "M2" }
  ];
  const topics = [{ id: 10, name: "Code walks", standing_column_id: null, standing_rule: null }];
  const cols = [
    { id: 101, slug: "w1", name: "Walk 1", group_id: 1, topic_id: 10, attempt_number: 1, sort_order: 1 },
    { id: 102, slug: "w2", name: "Walk 2", group_id: 2, topic_id: 10, attempt_number: 2, sort_order: 2 },
    { id: 103, slug: "w3", name: "Walk 3", group_id: null, topic_id: 10, attempt_number: 3, sort_order: 3 }
  ];
  expect(buildTopicMatrix(cols, groups, topics)).toBeNull();
  expect(buildTopicMatrix(cols.slice(0, 2), groups, topics)?.rows).toHaveLength(1);
});

describe("collapsedRollupFor", () => {
  type TestCol = { id: number; scale: GradebookColumnScaleV1 | null; render_expression: null };
  const c1: TestCol = { id: 1, scale: MET, render_expression: null };
  const c2: TestCol = { id: 2, scale: MET, render_expression: null };
  const externalSummary: TestCol = { id: 99, scale: null, render_expression: null };
  const columnsById = new Map<number, TestCol>([
    [1, c1],
    [2, c2],
    [99, externalSummary]
  ]);

  test("resolves summary_column_id even when external to the group", () => {
    const rollup = collapsedRollupFor(
      { summaryColumnId: 99, collapsedMode: "summary_column", columns: [c1, c2] },
      columnsById,
      true
    );
    expect(rollup).toEqual({ kind: "column", column: externalSummary });
  });

  test("respects latest mode even when a summary column is set", () => {
    const rollup = collapsedRollupFor(
      { summaryColumnId: 99, collapsedMode: "latest", columns: [c1, c2] },
      columnsById,
      true
    );
    expect(rollup).toBeNull();
  });

  test("falls back to counts for scaled groups in enhanced mode or counts mode", () => {
    expect(collapsedRollupFor({ collapsedMode: "auto", columns: [c1, c2] }, columnsById, true)).toEqual({
      kind: "counts"
    });
    expect(collapsedRollupFor({ collapsedMode: "counts", columns: [c1, c2] }, columnsById, false)).toEqual({
      kind: "counts"
    });
    expect(collapsedRollupFor({ collapsedMode: "auto", columns: [c1, c2] }, columnsById, false)).toBeNull();
  });
});

describe("triageFiltersFor", () => {
  test("hides modifier chips that do not exist in the active policy and names top tier dynamically", () => {
    const cs4130Policy = createCS4130PolicyTemplate();
    const cs4130Filters = triageFiltersFor(cs4130Policy);
    const cs4130 = cs4130Filters.map((f) => f.id);
    expect(cs4130).toContain("cannot_reach_top");
    expect(cs4130Filters.find((f) => f.id === "cannot_reach_top")?.label).toBe("Cannot reach A");
    expect(cs4130).toContain("capped");
    expect(cs4130).toContain("rescue_eligible");
    expect(cs4130).not.toContain("bonus_missed");

    const cs2000 = triageFiltersFor(createCS2000PolicyTemplate()).map((f) => f.id);
    expect(cs2000).toContain("relies_on_bonus");
    expect(cs2000).toContain("bonus_missed");
    expect(cs2000).not.toContain("capped");
    expect(cs2000).not.toContain("rescue_eligible");

    const cs2100 = triageFiltersFor(createCS2100PolicyTemplate()).map((f) => f.id);
    expect(cs2100).toContain("relies_on_bonus");
    expect(cs2100).toContain("bonus_missed");
    expect(cs2100).not.toContain("capped");
    expect(cs2100).not.toContain("rescue_eligible");

    // Dynamic headings and button labels adapt to modifier kinds.
    expect(modifierSectionHeading(cs4130Policy.modifiers)).toBe("Rescues & caps");
    expect(projectionAssumeLabel(cs4130Policy.modifiers)).toBe("Include open rescues");
    expect(modifierSectionHeading(createCS2000PolicyTemplate().modifiers)).toBe("Bonuses");
    expect(projectionAssumeLabel(createCS2000PolicyTemplate().modifiers)).toBe("Include open bonuses");
    expect(builtinTriageLabel("cannot_reach_top", cs4130Policy)).toBe("Cannot reach A");
  });

  test("cannotReachFiltersFor generates per-tier filters for every tier and band", () => {
    const policy = createCS4130PolicyTemplate();
    const perTier = cannotReachFiltersFor(policy);
    expect(perTier.map((f) => f.id)).toEqual(policy.tiers.map((t) => cannotReachFilterId(t.grade)));
    expect(perTier[0].label).toBe("Cannot reach A (Distinction)");
    expect(perTier[3].label).toBe("Cannot reach B (Pass)");
    const cols = [
      { slug: "pass-m1-accepted", name: "M1", max_score: 1, is_locked: true },
      { slug: "walk-m1", name: "Walk M1", max_score: 2, is_locked: true },
      { slug: "manifest-m1", name: "Manifest M1", max_score: 1, is_locked: true },
      { slug: "memo-1", name: "Memo 1", max_score: 1, is_locked: true },
      { slug: "exam-paper", name: "Exam", max_score: 3, is_locked: true },
      { slug: "exam-oral", name: "Oral", max_score: 1, is_locked: true },
      { slug: "credit-1", name: "Credit 1", max_score: 1, is_locked: true },
      { slug: "dist-1", name: "Dist 1", max_score: 1, is_locked: true },
      { slug: "sessions-missed", name: "Sessions missed", max_score: 20, is_locked: true }
    ];
    // Fails pass-m1-accepted -> cannot reach A..B, can still reach C+.
    const ev = evaluateGradingPolicy(policy, cols, {
      "pass-m1-accepted": 0,
      "walk-m1": 2,
      "manifest-m1": 1,
      "memo-1": 1,
      "exam-paper": 1,
      "exam-oral": null,
      "credit-1": 1,
      "dist-1": 1,
      "sessions-missed": 0
    });
    const st: StudentTriage = { evaluation: ev, scaledDanger: false, scaledWarning: false, missing: false };
    expect(perTier.find((f) => f.id === cannotReachFilterId("A"))!.test(st)).toBe(true);
    expect(perTier.find((f) => f.id === cannotReachFilterId("B"))!.test(st)).toBe(true);
    expect(perTier.find((f) => f.id === cannotReachFilterId("C+"))!.test(st)).toBe(false);
  });

  test("evaluates custom JSON triage_filters (builtin override, cannot_reach, column_count, grade_at_most, modifier_state)", () => {
    const base = createCS2100PolicyTemplate();
    const policy: GradebookGradingPolicyV1 = {
      ...base,
      triage_filters: [
        { kind: "builtin", id: "cannot_reach_top", label: "Off track for A" },
        { kind: "builtin", id: "has_unmet", enabled: false },
        { kind: "cannot_reach", id: "cannot-reach-b", grade: "B" },
        {
          kind: "column_count",
          id: "two-low-topics",
          label: "2+ topics below 70",
          targets: ["topic-*"],
          when: { op: "<", value: 70 },
          min_count: 2
        },
        {
          kind: "grade_at_most",
          id: "c-or-below",
          label: "Highest reachable C or below",
          metric: "highest_reachable",
          grade: "C"
        },
        {
          kind: "modifier_state",
          id: "bump-earned",
          label: "Lecture bump earned",
          modifier_id: "lecture-activity-bump",
          state: "earned"
        }
      ]
    };
    const parsed = parseGradingPolicy(policy);
    expect(parsed.ok).toBe(true);

    const cols: PolicyColumnLike[] = [
      { id: 1, slug: "hw-1", name: "HW 1", max_score: 100, is_locked: true, scale: null, render_expression: null },
      { id: 2, slug: "lab-1", name: "Lab 1", max_score: 100, is_locked: true, scale: null, render_expression: null },
      {
        id: 3,
        slug: "codewalk-1",
        name: "Codewalk 1",
        max_score: 100,
        is_locked: true,
        scale: null,
        render_expression: null
      },
      {
        id: 4,
        slug: "topic-1",
        name: "Topic 1",
        max_score: 100,
        is_locked: true,
        scale: null,
        render_expression: null
      },
      {
        id: 5,
        slug: "topic-2",
        name: "Topic 2",
        max_score: 100,
        is_locked: true,
        scale: null,
        render_expression: null
      },
      {
        id: 6,
        slug: "lecture-activities",
        name: "Lecture Activities",
        max_score: 100,
        is_locked: true,
        scale: null,
        render_expression: null
      }
    ];
    const filters = triageFiltersFor(policy, cols);
    expect(filters.map((f) => f.id)).toEqual([
      "all",
      "cannot_reach_top",
      "cannot-reach-b",
      "two-low-topics",
      "c-or-below",
      "bump-earned"
    ]);
    expect(filters[1].label).toBe("Off track for A");
    expect(filters[2].label).toBe("Cannot reach B");

    const evalA = evaluateGradingPolicy(
      policy,
      cols.map((c) => ({ slug: c.slug!, name: c.name, max_score: c.max_score, is_locked: c.is_locked })),
      { "hw-1": 65, "lab-1": 65, "codewalk-1": 65, "topic-1": 60, "topic-2": 68, "lecture-activities": 85 }
    );
    const student: StudentTriage = {
      evaluation: evalA,
      scaledDanger: false,
      scaledWarning: false,
      missing: false,
      valuesBySlug: new Map([
        ["topic-1", { score: 60 }],
        ["topic-2", { score: 68 }]
      ])
    };
    expect(filters.find((f) => f.id === "cannot-reach-b")!.test(student)).toBe(true);
    expect(filters.find((f) => f.id === "two-low-topics")!.test(student)).toBe(true);
    expect(filters.find((f) => f.id === "c-or-below")!.test(student)).toBe(true);
    expect(filters.find((f) => f.id === "bump-earned")!.test(student)).toBe(true);
  });

  test("rejects invalid custom triage_filters in parseGradingPolicy and reports unknown target globs", () => {
    const base = createCS2100PolicyTemplate();
    expect(
      parseGradingPolicy({
        ...base,
        triage_filters: [{ kind: "cannot_reach", id: "bad-tier", grade: "Z" }]
      }).ok
    ).toBe(false);
    expect(
      parseGradingPolicy({
        ...base,
        triage_filters: [{ kind: "grade_at_most", id: "bad", label: "Bad", grade: "Z" }]
      }).ok
    ).toBe(false);
    expect(
      parseGradingPolicy({
        ...base,
        triage_filters: [{ kind: "modifier_state", id: "bad-mod", label: "Bad", modifier_id: "nope", state: "earned" }]
      }).ok
    ).toBe(false);
    const withUnknown: GradebookGradingPolicyV1 = {
      ...base,
      triage_filters: [
        {
          kind: "column_count",
          id: "ghost",
          label: "Ghost",
          targets: ["does-not-exist-*"],
          when: { status: "missing" },
          min_count: 1
        }
      ]
    };
    const ev = evaluateGradingPolicy(withUnknown, [], {});
    expect(ev.unknownSlugs).toContain("does-not-exist-*");
  });

  test("rejects ambiguous custom triage column_count conditions mixing status, op/value, and tone", () => {
    const base = createCS2100PolicyTemplate();
    for (const when of [
      { status: "missing", op: ">=", value: 1 },
      { status: "missing", tone: "danger" },
      { op: ">=", value: 1, tone: "danger" }
    ]) {
      const parsed = parseGradingPolicy({
        ...base,
        triage_filters: [
          {
            kind: "column_count",
            id: "ambiguous",
            label: "Ambiguous",
            targets: ["topic-*"],
            when,
            min_count: 1
          }
        ]
      });
      expect(parsed.ok).toBe(false);
    }
  });
});

describe("instructor policy standing columns", () => {
  test("policyGradeSortRank orders grades by ladder tier from best to fallback", () => {
    const policy = createCS2000PolicyTemplate();
    expect(policyGradeSortRank(policy, "A")).toBeGreaterThan(policyGradeSortRank(policy, "A-")!);
    expect(policyGradeSortRank(policy, "A-")).toBeGreaterThan(policyGradeSortRank(policy, "B+")!);
    expect(policyGradeSortRank(policy, "D-")).toBeGreaterThan(policyGradeSortRank(policy, "F")!);
    expect(policyGradeSortRank(policy, "F")).toBe(0);
    expect(policyGradeSortRank(policy, null)).toBeNull();
  });

  test("policyTargetSummary formats criteria-met, modifier-dependent, and below-ladder targets", () => {
    const policy = createCS2100PolicyTemplate();
    const cols = [
      { slug: "hw-1", name: "HW 1", max_score: 100, is_locked: true },
      { slug: "lab-1", name: "Lab 1", max_score: 100, is_locked: true },
      { slug: "codewalk-1", name: "CW 1", max_score: 100, is_locked: true },
      { slug: "topic-1", name: "Topic 1", max_score: 100, is_locked: true },
      { slug: "lecture-activities", name: "Lecture", max_score: 100, is_locked: false }
    ];
    const metEv = evaluateGradingPolicy(policy, cols, {
      "hw-1": 95,
      "lab-1": 95,
      "codewalk-1": 95,
      "topic-1": 96,
      "lecture-activities": 80
    });
    const metSummary = policyTargetSummary(policy, metEv);
    expect(metSummary.grade).toBe("A");
    expect(metSummary.shortReason).toBe("✓ Criteria met");

    const bonusEv = evaluateGradingPolicy(policy, cols, {
      "hw-1": 95,
      "lab-1": 95,
      "codewalk-1": 95,
      "topic-1": 90,
      "lecture-activities": null
    });
    const bonusSummary = policyTargetSummary(policy, bonusEv);
    expect(bonusSummary.grade).toBe("A");
    expect(bonusSummary.filterText).toContain("✦ With bonus");
    expect(metSummary.sortKey).toBeGreaterThan(bonusSummary.sortKey);

    const failEv = evaluateGradingPolicy(policy, cols, {
      "hw-1": 20,
      "lab-1": 20,
      "codewalk-1": 20,
      "topic-1": 20,
      "lecture-activities": 90
    });
    const failSummary = policyTargetSummary(policy, failEv);
    expect(failSummary.grade).toBeNull();
    expect(failSummary.badge.label).toBe("Below ladder");
    expect(bonusSummary.sortKey).toBeGreaterThan(failSummary.sortKey);
  });
});
