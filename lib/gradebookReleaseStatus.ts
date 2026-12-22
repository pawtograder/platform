import type { AssignmentDependencyRelease } from "@/hooks/useGradebook";

/** What students see of a calculated column, compared with the staff view. */
export type CalculatedColumnVisibility = "released" | "not_released" | "mixed" | "unknown";

/**
 * Combine the release state of a calculated column's inputs (#524): the gradebook columns it reads
 * and the assignments it reads. `released` when students see every input, `not_released` when they
 * see none of the assignment grades it reads and it reads nothing else, `mixed` otherwise.
 * `unknown` while the assignment summary is not loaded.
 */
export function calculatedColumnVisibility({
  hasColumnDependencies,
  columnDependenciesReleased,
  assignments
}: {
  hasColumnDependencies: boolean;
  /** Every gradebook column it depends on is released to every student. */
  columnDependenciesReleased: boolean;
  assignments: AssignmentDependencyRelease;
}): CalculatedColumnVisibility {
  if (assignments.state === "unknown") return "unknown";
  const parts: ("released" | "not_released" | "mixed")[] = [];
  // A gradebook column that isn't released to everyone may still be released to some students,
  // so it counts as mixed, never as not released.
  if (hasColumnDependencies) parts.push(columnDependenciesReleased ? "released" : "mixed");
  if (assignments.state !== "none") parts.push(assignments.state);
  if (parts.every((p) => p === "released")) return "released";
  if (parts.every((p) => p === "not_released")) return "not_released";
  return "mixed";
}

/** The header tooltip line for a calculated column's visibility. */
export function calculatedColumnVisibilityNote(
  visibility: CalculatedColumnVisibility,
  assignments: AssignmentDependencyRelease
): string {
  const counts =
    assignments.state === "released" || assignments.state === "not_released" || assignments.state === "mixed"
      ? ` Assignment grades released: ${assignments.released} of ${assignments.graded} graded submissions.`
      : "";
  switch (visibility) {
    case "released":
      return `Students see the same value as you: everything it is calculated from is released.${counts}`;
    case "not_released":
      return `Not released: students can't see the grades it is calculated from yet.${counts}`;
    case "mixed":
      return `Partly released: some of what it is calculated from is not released, so students see a different value than you.${counts}`;
    case "unknown":
      return "Students see this value calculated from released grades only.";
  }
}
