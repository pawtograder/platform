import type { Database } from "@/utils/supabase/SupabaseTypes";
import type { HydratedRubric, HydratedRubricPart } from "@/utils/supabase/DatabaseTypes";

export type AssignmentGroupConfig = Database["public"]["Enums"]["assignment_group_mode"];

/** Grading modes a rubric part can be in. Everything except "standard" targets one student in a group. */
export type RubricPartMode = "standard" | "is_individual_grading" | "is_assign_to_student";

export type IneffectivePartMode = {
  /** Position of the part in the rubric's part list (0-indexed). */
  index: number;
  name: string;
  mode: Exclude<RubricPartMode, "standard">;
};

export function getRubricPartMode(
  part: Pick<HydratedRubricPart, "is_individual_grading" | "is_assign_to_student">
): RubricPartMode {
  if (part.is_individual_grading) return "is_individual_grading";
  if (part.is_assign_to_student) return "is_assign_to_student";
  return "standard";
}

/**
 * Only `group_config === "individual"` rules groups out; "groups" and "both" can produce
 * multi-student submissions. An unknown config (assignment not loaded yet) counts as a group
 * assignment so we never warn on missing data.
 */
export function isGroupAssignment(groupConfig: AssignmentGroupConfig | null | undefined): boolean {
  return groupConfig !== "individual";
}

export function rubricPartModeLabel(mode: RubricPartMode): string {
  switch (mode) {
    case "standard":
      return "Standard";
    case "is_individual_grading":
      return "Individual grading";
    case "is_assign_to_student":
      return "Assign to student";
  }
}

/**
 * Parts whose group grading mode has no effect because the assignment cannot have group
 * submissions. On such an assignment each submission has a single student, who is the target
 * of the part, so it grades exactly like Standard. Returns [] for group assignments.
 */
export function findIneffectivePartModes(
  rubric: Pick<HydratedRubric, "rubric_parts"> | undefined,
  groupConfig: AssignmentGroupConfig | null | undefined
): IneffectivePartMode[] {
  if (!rubric || isGroupAssignment(groupConfig)) return [];
  const result: IneffectivePartMode[] = [];
  rubric.rubric_parts.forEach((part, index) => {
    const mode = getRubricPartMode(part);
    if (mode !== "standard") result.push({ index, name: part.name, mode });
  });
  return result;
}
