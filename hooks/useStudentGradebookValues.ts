"use client";

import { useGradebookController } from "@/hooks/useGradebook";
import { useGradebookWhatIf } from "@/hooks/useGradebookWhatIf";
import type { StudentCellValue } from "@/lib/gradebookPolicyDisplay";
import { useCallback, useEffect, useMemo, useState } from "react";

export type StudentEffectiveValue = StudentCellValue & {
  /** Score as released (override first), ignoring any hypothetical value. */
  actual: number | null;
  /** `score` is a hypothetical What-If value rather than the released one. */
  isWhatIf: boolean;
  released: boolean;
  is_missing: boolean;
  is_excused: boolean;
};

/**
 * One student's effective score for any column: the released score (override first), or the
 * What-If value when one is set and the instructor has not overridden the cell. This is the rule
 * the score cells use, so the ladder, rollups and matrix agree with what each card shows.
 *
 * `version` changes whenever a grade or a hypothetical value changes, so callers can memoize on it.
 */
export function useStudentGradebookValues(private_profile_id: string, whatIfEnabled: boolean) {
  const gradebookController = useGradebookController();
  const whatIf = useGradebookWhatIf();
  const [version, setVersion] = useState(0);

  useEffect(() => {
    const bump = () => setVersion((v) => v + 1);
    const unsubscribeGrades = gradebookController.subscribeColumnsForStudent(private_profile_id, bump);
    const unsubscribeWhatIf = whatIf.subscribe(bump);
    return () => {
      unsubscribeGrades();
      unsubscribeWhatIf();
    };
  }, [gradebookController, whatIf, private_profile_id]);

  const valueOf = useCallback(
    (columnId: number): StudentEffectiveValue => {
      const grade = gradebookController.getGradebookColumnStudent(columnId, private_profile_id);
      const actual = grade ? (grade.score_override ?? grade.score ?? null) : null;
      const hypothetical = whatIf.getGrade(columnId)?.what_if;
      const isWhatIf =
        whatIfEnabled &&
        grade?.score_override == null &&
        hypothetical !== undefined &&
        hypothetical !== null &&
        hypothetical !== actual;
      return {
        score: isWhatIf ? (hypothetical as number) : actual,
        actual,
        isWhatIf,
        released: grade?.released ?? false,
        // A hypothetical score stands in for a missing one, as it does in the What-If cells.
        is_missing: isWhatIf ? false : (grade?.is_missing ?? false),
        is_excused: grade?.is_excused ?? false
      };
    },
    // `version` is the change signal: the controllers are mutable and keep their identity.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [gradebookController, whatIf, private_profile_id, whatIfEnabled, version]
  );

  return useMemo(() => ({ valueOf, version }), [valueOf, version]);
}
