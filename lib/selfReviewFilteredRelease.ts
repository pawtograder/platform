/**
 * Client side of the bulk release and unrelease that Assignment Home runs while a Self Review
 * filter is on (#1052). The database checks every member of each selected submission against the
 * filter and releases all or nothing in one call
 * (release_/unrelease_grading_reviews_if_self_review_matches). This file reads
 * its result and words the message when it refused.
 */

export type SelfReviewMismatch = { submissionId: number; studentProfileId: string; status: string };

export type FilteredReleaseResult = { affected: number; mismatches: SelfReviewMismatch[] };

/**
 * Reads the RPC's `{ affected, mismatches: [{ submission_id, student_profile_id, status }] }`.
 * Anything else is an error rather than "nothing to report", so a malformed reply can never read
 * as a clean release.
 */
export function parseFilteredReleaseResult(data: unknown): FilteredReleaseResult {
  if (!data || typeof data !== "object" || Array.isArray(data)) {
    throw new Error("Unexpected reply from the release: not an object");
  }
  const { affected, mismatches } = data as { affected?: unknown; mismatches?: unknown };
  if (typeof affected !== "number" || !Number.isInteger(affected) || affected < 0) {
    throw new Error("Unexpected reply from the release: no row count");
  }
  if (!Array.isArray(mismatches)) {
    throw new Error("Unexpected reply from the release: no mismatch list");
  }
  const parsed = mismatches.map((m: unknown) => {
    const { submission_id, student_profile_id, status } = (m ?? {}) as Record<string, unknown>;
    if (typeof submission_id !== "number" || typeof student_profile_id !== "string" || typeof status !== "string") {
      throw new Error("Unexpected reply from the release: malformed mismatch");
    }
    return { submissionId: submission_id, studentProfileId: student_profile_id, status };
  });
  if (parsed.length > 0 && affected !== 0) {
    throw new Error("Unexpected reply from the release: mismatches with changed rows");
  }
  return { affected, mismatches: parsed };
}

/** A selected row at the moment of the click: whose row it is and which submission it covers. */
export type SelectedBulkRow = { submissionId: number; studentProfileId: string | null; name: string | null };

const MAX_NAMED = 3;

/**
 * The toast for a refused release. A selected student outside the filter reads "Kim is
 * Completed"; a group partner who was not selected reads "Sam's partner Alex is Pending". It ends
 * by naming the statuses to add to the filter, so the grader can include them deliberately.
 */
export function describeSelfReviewMismatches(params: {
  mismatches: readonly SelfReviewMismatch[];
  selectedRows: readonly SelectedBulkRow[];
  nameFor: (studentProfileId: string) => string | null | undefined;
  action: "released" | "unreleased";
}): { title: string; description: string } {
  const { mismatches, selectedRows, nameFor, action } = params;
  // One pass over the selection, and names only for the mismatches that are shown, so a refusal
  // naming hundreds of students stays linear.
  const selectedBySubmission = new Map<number, SelectedBulkRow[]>();
  for (const row of selectedRows) {
    const rows = selectedBySubmission.get(row.submissionId);
    if (rows) rows.push(row);
    else selectedBySubmission.set(row.submissionId, [row]);
  }
  const shown = mismatches.slice(0, MAX_NAMED).map((m) => {
    const selectedHere = selectedBySubmission.get(m.submissionId) ?? [];
    if (selectedHere.length === 0 || selectedHere.some((r) => r.studentProfileId === m.studentProfileId)) {
      return `${nameFor(m.studentProfileId) || "A student"} is ${m.status}.`;
    }
    const selectedName = selectedHere.find((r) => r.name)?.name ?? "A selected student";
    return `${selectedName}'s partner ${nameFor(m.studentProfileId) || "(another group member)"} is ${m.status}.`;
  });
  const more = mismatches.length - MAX_NAMED;
  if (more > 0) shown.push(`${more} more ${more === 1 ? "does" : "do"} not match either.`);
  const statuses = Array.from(new Set(mismatches.map((m) => m.status)));
  const statusList =
    statuses.length <= 1
      ? (statuses[0] ?? "")
      : `${statuses.slice(0, -1).join(", ")} and ${statuses[statuses.length - 1]}`;
  const verb = action === "released" ? "release" : "unrelease";
  shown.push(`Include ${statusList} in the Self Review filter to ${verb} them too, or deselect them.`);
  return { title: `Nothing was ${action}`, description: shown.join(" ") };
}
