import {
  createCS2000PolicyTemplate,
  createCS2100PolicyTemplate,
  createCS4130PolicyTemplate,
  type GradebookColumnScaleV1
} from "@/lib/gradebookGradingPolicy";
import {
  buildTopicMatrix,
  collapsedRollupFor,
  distributionText,
  summarizeStatusCounts,
  triageFiltersFor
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
  test("hides modifier chips that do not exist in the active policy", () => {
    const cs4130 = triageFiltersFor(createCS4130PolicyTemplate()).map((f) => f.id);
    expect(cs4130).toContain("capped");
    expect(cs4130).toContain("rescue_eligible");
    expect(cs4130).not.toContain("bonus_forfeited");

    const cs2000 = triageFiltersFor(createCS2000PolicyTemplate()).map((f) => f.id);
    expect(cs2000).toContain("modifier_dependent");
    expect(cs2000).toContain("bonus_forfeited");
    expect(cs2000).not.toContain("capped");
    expect(cs2000).not.toContain("rescue_eligible");

    const cs2100 = triageFiltersFor(createCS2100PolicyTemplate()).map((f) => f.id);
    expect(cs2100).toContain("modifier_dependent");
    expect(cs2100).toContain("bonus_forfeited");
    expect(cs2100).not.toContain("capped");
    expect(cs2100).not.toContain("rescue_eligible");
  });
});
