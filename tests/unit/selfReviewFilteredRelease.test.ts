import { describeSelfReviewMismatches, parseFilteredReleaseResult } from "@/lib/selfReviewFilteredRelease";

describe("parseFilteredReleaseResult", () => {
  it("reads a release and a refusal", () => {
    expect(parseFilteredReleaseResult({ affected: 3, mismatches: [] })).toEqual({ affected: 3, mismatches: [] });
    expect(
      parseFilteredReleaseResult({
        affected: 0,
        mismatches: [{ submission_id: 9, student_profile_id: "alex", status: "Pending" }]
      })
    ).toEqual({ affected: 0, mismatches: [{ submissionId: 9, studentProfileId: "alex", status: "Pending" }] });
  });

  it.each([
    ["null", null],
    ["an array", []],
    ["no row count", { mismatches: [] }],
    ["a negative row count", { affected: -1, mismatches: [] }],
    ["no mismatch list", { affected: 0 }],
    [
      "a malformed mismatch",
      { affected: 0, mismatches: [{ submission_id: "9", student_profile_id: "a", status: "x" }] }
    ],
    [
      "mismatches with changed rows",
      { affected: 1, mismatches: [{ submission_id: 9, student_profile_id: "a", status: "x" }] }
    ]
  ])("treats %s as an error, never as a clean release", (_label, data) => {
    expect(() => parseFilteredReleaseResult(data)).toThrow(/Unexpected reply/);
  });
});

describe("describeSelfReviewMismatches", () => {
  const names: Record<string, string> = { sam: "Sam", alex: "Alex", kim: "Kim", lee: "Lee", max: "Max" };
  const nameFor = (id: string) => names[id];

  it("names the partner outside the filter and the status to include", () => {
    const message = describeSelfReviewMismatches({
      mismatches: [{ submissionId: 1, studentProfileId: "alex", status: "Pending" }],
      selectedRows: [{ submissionId: 1, studentProfileId: "sam", name: "Sam" }],
      nameFor,
      action: "released"
    });
    expect(message.title).toBe("Nothing was released");
    expect(message.description).toBe(
      "Sam's partner Alex is Pending. Include Pending in the Self Review filter to release them too, or deselect them."
    );
  });

  it("names a selected student whose own status changed", () => {
    const message = describeSelfReviewMismatches({
      mismatches: [{ submissionId: 2, studentProfileId: "kim", status: "Completed" }],
      selectedRows: [{ submissionId: 2, studentProfileId: "kim", name: "Kim" }],
      nameFor,
      action: "unreleased"
    });
    expect(message).toEqual({
      title: "Nothing was unreleased",
      description:
        "Kim is Completed. Include Completed in the Self Review filter to unrelease them too, or deselect them."
    });
  });

  it("lists every status to include and caps the names", () => {
    const message = describeSelfReviewMismatches({
      mismatches: [
        { submissionId: 1, studentProfileId: "alex", status: "Pending" },
        { submissionId: 2, studentProfileId: "kim", status: "Completed" },
        { submissionId: 3, studentProfileId: "lee", status: "Late" },
        { submissionId: 4, studentProfileId: "max", status: "Late" }
      ],
      selectedRows: [
        { submissionId: 1, studentProfileId: "sam", name: "Sam" },
        { submissionId: 2, studentProfileId: "kim", name: "Kim" },
        { submissionId: 3, studentProfileId: "lee", name: "Lee" },
        { submissionId: 4, studentProfileId: "max", name: "Max" }
      ],
      nameFor,
      action: "released"
    });
    expect(message.description).toBe(
      "Sam's partner Alex is Pending. Kim is Completed. Lee is Late. 1 more does not match either. " +
        "Include Pending, Completed and Late in the Self Review filter to release them too, or deselect them."
    );
  });

  it("still says who when a name is unknown", () => {
    const message = describeSelfReviewMismatches({
      mismatches: [{ submissionId: 1, studentProfileId: "ghost", status: "Pending" }],
      selectedRows: [{ submissionId: 1, studentProfileId: "sam", name: "Sam" }],
      nameFor,
      action: "released"
    });
    expect(message.description).toMatch(/^Sam's partner \(another group member\) is Pending\./);
  });
});
