import { criterionPointsText } from "@/lib/rubric/criterionPointsText";

/** The rubric sidebar's criterion header: worth for students without a review, the tally otherwise (#1201). */
describe("criterionPointsText", () => {
  const base = {
    totalPoints: 20,
    isAdditive: false,
    isDeductionOnly: false,
    appliedPoints: 0,
    hasReview: false,
    viewerIsStaff: false,
    reviewsLoaded: true
  };

  it("shows a student without a released review what the criterion is worth", () => {
    expect(criterionPointsText(base)).toBe("20 pts");
    expect(criterionPointsText({ ...base, isAdditive: true })).toBe("20 pts");
    expect(criterionPointsText({ ...base, isDeductionOnly: true, totalPoints: 10 })).toBe("up to -10 pts");
  });

  it("shows nothing to a student until the reviews have loaded, rather than flashing the worth", () => {
    expect(criterionPointsText({ ...base, reviewsLoaded: false })).toBe("");
  });

  it("shows a student the tally of a released review in every mode", () => {
    const released = { ...base, hasReview: true, appliedPoints: 5 };
    expect(criterionPointsText(released)).toBe("15/20");
    expect(criterionPointsText({ ...released, isAdditive: true })).toBe("5/20");
    expect(criterionPointsText({ ...released, isDeductionOnly: true })).toBe("-5/20");
  });

  it("keeps the staff tally with no review, as in the rubric editor's preview", () => {
    const staff = { ...base, viewerIsStaff: true };
    expect(criterionPointsText(staff)).toBe("20/20");
    expect(criterionPointsText({ ...staff, isAdditive: true })).toBe("0/20");
    expect(criterionPointsText({ ...staff, isDeductionOnly: true })).toBe("-0/20");
    expect(criterionPointsText({ ...staff, reviewsLoaded: false })).toBe("20/20");
  });

  it("floors a deduct-from-total tally at zero and leaves an additive one uncapped", () => {
    const staff = { ...base, viewerIsStaff: true, hasReview: true };
    expect(criterionPointsText({ ...staff, appliedPoints: 25 })).toBe("0/20");
    expect(criterionPointsText({ ...staff, isAdditive: true, appliedPoints: 120.5 })).toBe("120.5/20");
  });

  it("shows nothing for a criterion without points", () => {
    expect(criterionPointsText({ ...base, totalPoints: 0 })).toBe("");
    expect(criterionPointsText({ ...base, totalPoints: null, viewerIsStaff: true })).toBe("");
  });
});
