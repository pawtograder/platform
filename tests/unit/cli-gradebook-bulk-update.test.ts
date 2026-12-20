/**
 * @jest-environment node
 */

import {
  bulkRecalcMayBePending,
  bulkResultIncomplete,
  describeBulkProblems,
  fieldsTouchedByUpdate,
  findDuplicateTargets,
  runChunkedBulkUpdate,
  type BulkCellUpdatePayload
} from "../../cli/commands/gradebook/helpers";

const S1 = "11111111-1111-4111-8111-111111111111";
const S2 = "22222222-2222-4222-8222-222222222222";

type Call = { command: string; params: Record<string, unknown> };

function cellResult(over: Record<string, unknown> = {}) {
  return {
    result: {
      total_input: 1,
      matched: 1,
      changed: 1,
      unchanged: 0,
      not_found: 0,
      conflicts: 0,
      skipped_not_missing: 0,
      enqueued: 1,
      preview: [],
      conflict_rows: [],
      replayed: false,
      ...over
    }
  };
}

/** Fake API: dry runs return current values from `current`; writes go to `onWrite`. */
function fakeApi(
  current: Record<string, Record<string, unknown>>,
  onWrite: (params: Record<string, unknown>, attempt: number) => Promise<Record<string, unknown>>
) {
  const calls: Call[] = [];
  let writes = 0;
  const api = async (command: string, params: Record<string, unknown>) => {
    calls.push({ command, params: JSON.parse(JSON.stringify(params)) });
    if (params.dry_run) {
      const updates = params.updates as BulkCellUpdatePayload[];
      return cellResult({
        changed: 0,
        enqueued: 0,
        current: updates
          .filter((u) => current[u.student_id])
          .map((u) => ({
            gradebook_column_id: u.gradebook_column_id,
            student_id: u.student_id,
            values: current[u.student_id]
          }))
      });
    }
    writes++;
    return onWrite(params, writes);
  };
  return { api, calls };
}

describe("runChunkedBulkUpdate", () => {
  it("rejects duplicate targets before sending anything", async () => {
    const { api, calls } = fakeApi({}, async () => cellResult());
    await expect(
      runChunkedBulkUpdate(
        "c",
        [
          { gradebook_column_id: 1, student_id: S1, score: 5 },
          { gradebook_column_id: 1, student_id: S1.toUpperCase(), score_override_note: "x" }
        ],
        { quiet: true, api }
      )
    ).rejects.toThrow(/targeted more than once/);
    expect(calls).toHaveLength(0);
  });

  it("pins the fields each update changes to the values read in the plan step", async () => {
    const { api, calls } = fakeApi(
      { [S1]: { score: 70, score_override: null, score_override_note: "old", is_missing: false } },
      async () => cellResult()
    );
    await runChunkedBulkUpdate(
      "c",
      [
        { gradebook_column_id: 1, student_id: S1, score: 80, auto_route_score: true },
        { gradebook_column_id: 1, student_id: S2, score: 90 }
      ],
      { quiet: true, api }
    );
    expect(calls.map((c) => [c.params.dry_run, c.params.include_current])).toEqual([
      [true, true],
      [false, undefined]
    ]);
    const write = calls[1]!.params;
    expect(typeof write.request_id).toBe("string");
    const sent = write.updates as BulkCellUpdatePayload[];
    // Auto-routed score may land in score_override, so both are pinned; a non-null score clears
    // is_missing on the server, so is_missing is pinned too.
    expect(sent[0]!.expected).toEqual({ score: 70, score_override: null, is_missing: false });
    // No current row (not found): nothing to pin.
    expect(sent[1]!.expected).toBeUndefined();
  });

  it("dry run sends one read-only call per chunk and no request id", async () => {
    const { api, calls } = fakeApi({}, async () => cellResult());
    await runChunkedBulkUpdate("c", [{ gradebook_column_id: 1, student_id: S1, score: 1 }], {
      quiet: true,
      dryRun: true,
      api
    });
    expect(calls).toHaveLength(1);
    expect(calls[0]!.params.dry_run).toBe(true);
    expect(calls[0]!.params.request_id).toBeUndefined();
  });

  it("reuses the chunk's request id on retry and reports the replayed original result", async () => {
    const { api, calls } = fakeApi({ [S1]: { score: 70 } }, async (_params, attempt) => {
      if (attempt === 1) throw new Error("socket hang up");
      return cellResult({ replayed: true, enqueued: 1 });
    });
    const res = await runChunkedBulkUpdate("c", [{ gradebook_column_id: 1, student_id: S1, score: 80 }], {
      quiet: true,
      api,
      retryBaseDelayMs: 1
    });
    const writes = calls.filter((c) => !c.params.dry_run);
    expect(writes).toHaveLength(2);
    expect(writes[0]!.params.request_id).toBe(writes[1]!.params.request_id);
    expect(writes[0]!.params.updates).toEqual(writes[1]!.params.updates);
    expect(res.replayed_chunks).toBe(1);
    expect(res.enqueued).toBe(1);
    expect(bulkResultIncomplete(res)).toBe(false);
  });

  it("marks a chunk uncertain when retries run out, stops, and treats recalc as possibly pending", async () => {
    const { api, calls } = fakeApi({ [S1]: { score: 70 }, [S2]: { score: 70 } }, async () => {
      throw new Error("504 Gateway Timeout");
    });
    const res = await runChunkedBulkUpdate(
      "c",
      [
        { gradebook_column_id: 1, student_id: S1, score: 80 },
        { gradebook_column_id: 1, student_id: S2, score: 80 }
      ],
      { quiet: true, api, chunkSize: 1, retryBaseDelayMs: 1 }
    );
    expect(res.failures).toEqual([
      expect.objectContaining({ chunk: 1, status: "uncertain", cells: 1, request_id: expect.any(String) })
    ]);
    expect(res.chunks_completed).toBe(0);
    expect(res.enqueued).toBe(0);
    expect(bulkRecalcMayBePending(res)).toBe(true);
    // The second chunk was never attempted.
    expect(calls.every((c) => (c.params.updates as BulkCellUpdatePayload[])[0]!.student_id === S1)).toBe(true);
    expect(describeBulkProblems(res).join("\n")).toMatch(/outcome uncertain; .*recalculation may be pending/);
  });

  it("marks a chunk failed (not uncertain) when the server rejects it outright", async () => {
    const { api } = fakeApi({ [S1]: { score: 70 } }, async () => {
      throw new Error("API error: Bulk cell update failed: Invalid gradebook_column_id 9 for class 1");
    });
    const res = await runChunkedBulkUpdate("c", [{ gradebook_column_id: 9, student_id: S1, score: 80 }], {
      quiet: true,
      api
    });
    expect(res.failures[0]!.status).toBe("failed");
    expect(bulkRecalcMayBePending(res)).toBe(false);
    expect(bulkResultIncomplete(res)).toBe(true);
  });

  it("aggregates conflicts and keeps the run incomplete", async () => {
    const conflict = { gradebook_column_id: 1, student_id: S1, current: { score: 90 } };
    const { api } = fakeApi({ [S1]: { score: 70 } }, async () =>
      cellResult({ changed: 0, enqueued: 0, conflicts: 1, conflict_rows: [conflict] })
    );
    const res = await runChunkedBulkUpdate("c", [{ gradebook_column_id: 1, student_id: S1, score: 80 }], {
      quiet: true,
      api
    });
    expect(res.conflicts).toBe(1);
    expect(res.conflict_rows).toEqual([conflict]);
    expect(bulkResultIncomplete(res)).toBe(true);
    expect(describeBulkProblems(res, () => "hw1 / alice")[1]).toContain("hw1 / alice: now score=90");
  });
});

describe("runChunkedBulkUpdate: cells missing at write time", () => {
  it("counts not_found as incomplete and names the missing target", async () => {
    const { api } = fakeApi({ [S1]: { score: 70 } }, async () =>
      cellResult({
        matched: 0,
        changed: 0,
        enqueued: 0,
        not_found: 1,
        not_found_rows: [{ gradebook_column_id: 1, student_id: S1 }]
      })
    );
    const res = await runChunkedBulkUpdate("c", [{ gradebook_column_id: 1, student_id: S1, score: 80 }], {
      quiet: true,
      api
    });
    expect(res.not_found).toBe(1);
    expect(res.not_found_rows).toEqual([{ gradebook_column_id: 1, student_id: S1 }]);
    expect(bulkResultIncomplete(res)).toBe(true);
    const lines = describeBulkProblems(res, () => "hw1 / alice");
    expect(lines[0]).toMatch(/1 cell\(s\) had no gradebook cell to update .* NOT written/);
    expect(lines[1]).toBe("  - hw1 / alice");
  });

  it("does not treat unchanged cells or only_if_missing skips as incomplete", async () => {
    const { api } = fakeApi({ [S1]: { score: 80 }, [S2]: { score: 5, is_missing: false } }, async () =>
      cellResult({ total_input: 2, matched: 2, changed: 0, unchanged: 1, skipped_not_missing: 1, enqueued: 0 })
    );
    const res = await runChunkedBulkUpdate(
      "c",
      [
        { gradebook_column_id: 1, student_id: S1, score: 80 },
        { gradebook_column_id: 1, student_id: S2, score: 9, only_if_missing: true }
      ],
      { quiet: true, api }
    );
    expect(bulkResultIncomplete(res)).toBe(false);
    expect(describeBulkProblems(res)).toEqual([]);
  });
});

describe("bulk helpers", () => {
  it("findDuplicateTargets counts repeats per cell", () => {
    expect(
      findDuplicateTargets([
        { gradebook_column_id: 1, student_id: S1 },
        { gradebook_column_id: 2, student_id: S1 },
        { gradebook_column_id: 1, student_id: S1 }
      ])
    ).toEqual([{ gradebook_column_id: 1, student_id: S1, count: 2 }]);
  });

  it("fieldsTouchedByUpdate lists only named fields", () => {
    expect(fieldsTouchedByUpdate({ gradebook_column_id: 1, student_id: S1, score_override_note: null })).toEqual([
      "score_override_note"
    ]);
  });

  it("fieldsTouchedByUpdate pins is_missing only when a non-null score or override can clear it", () => {
    const base = { gradebook_column_id: 1, student_id: S1 };
    expect(fieldsTouchedByUpdate({ ...base, score: 8 })).toEqual(["score", "is_missing"]);
    expect(fieldsTouchedByUpdate({ ...base, score_override: 8 })).toEqual(["score_override", "is_missing"]);
    expect(fieldsTouchedByUpdate({ ...base, score: 8, auto_route_score: true })).toEqual([
      "score",
      "score_override",
      "is_missing"
    ]);
    // Null clears and note-only patches stay independent of the flag.
    expect(fieldsTouchedByUpdate({ ...base, score: null })).toEqual(["score"]);
    expect(fieldsTouchedByUpdate({ ...base, score_override: null, score_override_note: "x" })).toEqual([
      "score_override",
      "score_override_note"
    ]);
    // An explicit is_missing is listed once.
    expect(fieldsTouchedByUpdate({ ...base, score: 8, is_missing: false })).toEqual(["score", "is_missing"]);
  });
});
