/**
 * @jest-environment node
 */
import { calculatedColumnVisibility, calculatedColumnVisibilityNote } from "@/lib/gradebookReleaseStatus";

// #524: a calculated column's header says whether students see what staff see.
describe("calculatedColumnVisibility", () => {
  const none = { state: "none" } as const;
  const assignments = (state: "released" | "not_released" | "mixed", released: number, graded: number) =>
    ({ state, released, graded }) as const;

  it("follows the assignment state for an assignment column", () => {
    const only = (a: ReturnType<typeof assignments>) =>
      calculatedColumnVisibility({ hasColumnDependencies: false, columnDependenciesReleased: true, assignments: a });
    expect(only(assignments("released", 3, 3))).toBe("released");
    expect(only(assignments("not_released", 0, 3))).toBe("not_released");
    expect(only(assignments("mixed", 1, 3))).toBe("mixed");
  });

  it("follows the gradebook columns when there are no assignments", () => {
    expect(
      calculatedColumnVisibility({ hasColumnDependencies: true, columnDependenciesReleased: true, assignments: none })
    ).toBe("released");
    expect(
      calculatedColumnVisibility({ hasColumnDependencies: true, columnDependenciesReleased: false, assignments: none })
    ).toBe("mixed");
    // A constant expression hides nothing.
    expect(
      calculatedColumnVisibility({ hasColumnDependencies: false, columnDependenciesReleased: true, assignments: none })
    ).toBe("released");
  });

  it("is mixed when columns and assignments disagree", () => {
    expect(
      calculatedColumnVisibility({
        hasColumnDependencies: true,
        columnDependenciesReleased: true,
        assignments: assignments("not_released", 0, 2)
      })
    ).toBe("mixed");
    expect(
      calculatedColumnVisibility({
        hasColumnDependencies: true,
        columnDependenciesReleased: true,
        assignments: assignments("released", 2, 2)
      })
    ).toBe("released");
  });

  it("is unknown until the assignment summary loads", () => {
    expect(
      calculatedColumnVisibility({
        hasColumnDependencies: true,
        columnDependenciesReleased: true,
        assignments: { state: "unknown" }
      })
    ).toBe("unknown");
  });

  it("never claims students see the same value when an assignment is unreleased", () => {
    const note = calculatedColumnVisibilityNote("not_released", assignments("not_released", 0, 2));
    expect(note).not.toMatch(/same value/);
    expect(note).toContain("0 of 2 graded submissions");
    expect(calculatedColumnVisibilityNote("released", assignments("released", 2, 2))).toMatch(/same value/);
    expect(calculatedColumnVisibilityNote("released", none)).not.toContain("graded submissions");
  });
});
