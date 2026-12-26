import {
  INGESTION_LEASE_TTL_MS,
  isPrVersionSyncing,
  prKey,
  summarizePendingPrVersions,
  type PrPanelSubmission
} from "@/lib/prSubmissionSync";

const NOW = Date.parse("2026-12-26T12:00:00Z");
const minutesAgo = (m: number) => new Date(NOW - m * 60_000).toISOString();

function row(overrides: Partial<PrPanelSubmission> & { id: number }): PrPanelSubmission {
  return {
    ordinal: overrides.id,
    head_sha: `sha${overrides.id}`,
    repository: "org/upstream",
    pr_number: 7,
    submitted_via: "pr",
    is_active: false,
    ingestion_pending: true,
    ingestion_leased_at: null,
    activate_on_ingestion_complete: false,
    created_at: minutesAgo(60),
    ...overrides
  } as PrPanelSubmission;
}

const KEY = prKey("org/upstream", 7);

describe("PR panel file sync (summarizePendingPrVersions)", () => {
  it("offers no retry for superseded versions the backfill marked pending, however many", () => {
    const state = summarizePendingPrVersions(
      [
        row({ id: 4, is_active: true, ingestion_pending: false }),
        row({ id: 3 }),
        row({ id: 2 }),
        row({ id: 1 })
      ],
      NOW,
      new Set()
    );
    expect(state.get(KEY)).toBeUndefined();
  });

  it("retries only the newest pending version that will become active", () => {
    const state = summarizePendingPrVersions(
      [
        row({ id: 3, activate_on_ingestion_complete: true, created_at: minutesAgo(10) }),
        row({ id: 2, activate_on_ingestion_complete: true, created_at: minutesAgo(20) }),
        row({ id: 1, is_active: true, created_at: minutesAgo(30) }),
        row({ id: 0, created_at: minutesAgo(40) })
      ],
      NOW,
      new Set()
    );
    expect(state.get(KEY)).toEqual({
      syncing: false,
      unsynced: true,
      retryTarget: { id: 3, ordinal: 3, head_sha: "sha3", syncing: false }
    });
  });

  it("retries a pending active version when no newer one is waiting", () => {
    const state = summarizePendingPrVersions([row({ id: 5, is_active: true })], NOW, new Set());
    expect(state.get(KEY)?.retryTarget?.id).toBe(5);
  });

  it("offers no retry while the newest version is still syncing, even if an older one stalled", () => {
    const state = summarizePendingPrVersions(
      [
        row({
          id: 3,
          activate_on_ingestion_complete: true,
          created_at: minutesAgo(5),
          ingestion_leased_at: new Date(NOW - 10_000).toISOString()
        }),
        row({ id: 2, is_active: true, created_at: minutesAgo(30) })
      ],
      NOW,
      new Set()
    );
    expect(state.get(KEY)).toEqual({ syncing: true, unsynced: true, retryTarget: null });
  });

  it("offers the retry at once for a version whose sync from the panel just failed", () => {
    const fresh = row({ id: 9, is_active: true, created_at: new Date(NOW - 5_000).toISOString() });
    expect(summarizePendingPrVersions([fresh], NOW, new Set()).get(KEY)?.retryTarget).toBeNull();
    expect(summarizePendingPrVersions([fresh], NOW, new Set([9])).get(KEY)?.retryTarget?.id).toBe(9);
  });

  it("keeps each pull request separate and ignores rows that are not PR versions", () => {
    const state = summarizePendingPrVersions(
      [
        row({ id: 2, pr_number: 8, is_active: true }),
        row({ id: 1, activate_on_ingestion_complete: true }),
        row({ id: 10, submitted_via: "git", is_active: true })
      ],
      NOW,
      new Set()
    );
    expect(state.get(prKey("org/upstream", 8))?.retryTarget?.id).toBe(2);
    expect(state.get(KEY)?.retryTarget?.id).toBe(1);
    expect(state.size).toBe(2);
  });

  it("isPrVersionSyncing: a heartbeat within the lease TTL, or an unclaimed row younger than it", () => {
    const leased = (msAgo: number) => ({
      id: 1,
      created_at: minutesAgo(60),
      ingestion_leased_at: new Date(NOW - msAgo).toISOString()
    });
    expect(isPrVersionSyncing(leased(INGESTION_LEASE_TTL_MS - 1), NOW, new Set())).toBe(true);
    expect(isPrVersionSyncing(leased(INGESTION_LEASE_TTL_MS + 1), NOW, new Set())).toBe(false);
    const unclaimed = { id: 2, created_at: new Date(NOW - 1_000).toISOString(), ingestion_leased_at: null };
    expect(isPrVersionSyncing(unclaimed, NOW, new Set())).toBe(true);
    expect(isPrVersionSyncing(unclaimed, NOW, new Set([2]))).toBe(false);
  });
});
