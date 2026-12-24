import { sameStudentRoster } from "@/lib/studentRoster";

const role = (id: number, class_section_id: number | null, lab_section_id: number | null) => ({
  id,
  class_section_id,
  lab_section_id
});

describe("sameStudentRoster (useAllStudentRoles keeps its previous array only when this holds)", () => {
  it("holds for the same enrollments in the same sections, in any order", () => {
    expect(sameStudentRoster([role(1, 10, 20), role(2, 11, null)], [role(2, 11, null), role(1, 10, 20)])).toBe(true);
  });

  it("does not hold when a student moves to another class section", () => {
    // Review on #809: the release dialog grouped students by the stale section and released them.
    expect(sameStudentRoster([role(1, 10, 20), role(2, 11, 21)], [role(1, 12, 20), role(2, 11, 21)])).toBe(false);
  });

  it("does not hold when a student moves to another lab section or leaves one", () => {
    expect(sameStudentRoster([role(1, 10, 20)], [role(1, 10, 22)])).toBe(false);
    expect(sameStudentRoster([role(1, 10, 20)], [role(1, 10, null)])).toBe(false);
  });

  it("does not hold when the enrollments differ", () => {
    expect(sameStudentRoster([role(1, 10, 20)], [role(3, 10, 20)])).toBe(false);
    expect(sameStudentRoster([role(1, 10, 20)], [role(1, 10, 20), role(2, 10, 20)])).toBe(false);
  });
});
