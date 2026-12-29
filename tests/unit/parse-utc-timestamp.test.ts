import { parseUtcTimestamp } from "@/lib/parseUtcTimestamp";

describe("parseUtcTimestamp", () => {
  const expectedMs = Date.UTC(2026, 11, 3, 0, 48, 1, 951);

  it("parses timestamptz strings with explicit offset or Z", () => {
    expect(parseUtcTimestamp("2026-12-03T00:48:01.951841+00:00").getTime()).toBe(expectedMs);
    expect(parseUtcTimestamp("2026-12-03T00:48:01.951841Z").getTime()).toBe(expectedMs);
    expect(parseUtcTimestamp("2026-12-02T19:48:01.951841-05:00").getTime()).toBe(expectedMs);
  });

  it("parses Postgres short numeric offsets (+00, +0000)", () => {
    expect(parseUtcTimestamp("2026-12-03 00:48:01.951841+00").getTime()).toBe(expectedMs);
    expect(parseUtcTimestamp("2026-12-03T00:48:01.951841+0000").getTime()).toBe(expectedMs);
  });

  it("treats timezone-naive UTC wall times as UTC rather than local time", () => {
    expect(parseUtcTimestamp("2026-12-03T00:48:01.951841").getTime()).toBe(expectedMs);
    expect(parseUtcTimestamp("2026-12-03 00:48:01.951841").getTime()).toBe(expectedMs);
  });
});
