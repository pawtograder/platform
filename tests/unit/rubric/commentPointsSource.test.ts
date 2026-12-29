/**
 * #1403: the grading UI states where a rubric comment's points came from, so that changing a check's
 * fallback points later moves only the comments that took the fallback. The database trigger
 * (set_rubric_comment_points_source) infers the source when it is not stated, but cannot tell an
 * option from the fallback when they are worth the same; these cases pin what the UI sends.
 */
import { rubricCommentPointsSource } from "@/lib/rubric/commentPointsSource";

describe("rubricCommentPointsSource", () => {
  test("fallback points with no option picked -> check", () => {
    expect(rubricCommentPointsSource({ hasCheck: true, checkPoints: 5, points: 5 })).toBe("check");
  });

  test("an option's points -> option", () => {
    expect(rubricCommentPointsSource({ hasCheck: true, checkPoints: 5, points: 3, optionPoints: 3 })).toBe("option");
  });

  test("an option worth the same as the fallback is still an option (the case the trigger cannot tell)", () => {
    expect(rubricCommentPointsSource({ hasCheck: true, checkPoints: 5, points: 5, optionPoints: 5 })).toBe("option");
  });

  test("an exam check's points box typed over the fallback -> custom", () => {
    expect(rubricCommentPointsSource({ hasCheck: true, checkPoints: 5, points: 2.5 })).toBe("custom");
  });

  test("an option picked and then typed over -> custom", () => {
    expect(rubricCommentPointsSource({ hasCheck: true, checkPoints: 5, points: 4, optionPoints: 3 })).toBe("custom");
  });

  test("an exam points box left at the fallback -> check", () => {
    expect(rubricCommentPointsSource({ hasCheck: true, checkPoints: 5, points: 5, optionPoints: undefined })).toBe(
      "check"
    );
  });

  test("zero points are a value, not a missing one", () => {
    expect(rubricCommentPointsSource({ hasCheck: true, checkPoints: 0, points: 0 })).toBe("check");
    expect(rubricCommentPointsSource({ hasCheck: true, checkPoints: 2, points: 0, optionPoints: 0 })).toBe("option");
  });

  test("no rubric check, or no points -> left to the trigger", () => {
    expect(rubricCommentPointsSource({ hasCheck: false, checkPoints: undefined, points: 5 })).toBeUndefined();
    expect(rubricCommentPointsSource({ hasCheck: true, checkPoints: 5, points: null })).toBeUndefined();
    expect(rubricCommentPointsSource({ hasCheck: true, checkPoints: 5, points: undefined })).toBeUndefined();
  });

  test("a null option (none picked) behaves like no option", () => {
    expect(rubricCommentPointsSource({ hasCheck: true, checkPoints: 5, points: 5, optionPoints: null })).toBe("check");
  });

  describe("points the grader typed", () => {
    test("a typed score equal to the fallback is custom, after picking an option", () => {
      // Picked the 3-point option, then typed 5 over it; 5 happens to be the fallback.
      expect(
        rubricCommentPointsSource({ hasCheck: true, checkPoints: 5, points: 5, optionPoints: 3, manuallyEdited: true })
      ).toBe("custom");
    });

    test("a typed score equal to the fallback is custom, with no option picked", () => {
      expect(rubricCommentPointsSource({ hasCheck: true, checkPoints: 5, points: 5, manuallyEdited: true })).toBe(
        "custom"
      );
    });

    test("a typed score equal to the picked option's points is custom", () => {
      expect(
        rubricCommentPointsSource({ hasCheck: true, checkPoints: 5, points: 3, optionPoints: 3, manuallyEdited: true })
      ).toBe("custom");
    });

    test("manuallyEdited false or omitted keeps the automatic classification", () => {
      expect(
        rubricCommentPointsSource({ hasCheck: true, checkPoints: 5, points: 5, optionPoints: 3, manuallyEdited: false })
      ).toBe("check");
      expect(rubricCommentPointsSource({ hasCheck: true, checkPoints: 5, points: 3, optionPoints: 3 })).toBe("option");
    });

    test("no check or no points still leaves it to the trigger", () => {
      expect(
        rubricCommentPointsSource({ hasCheck: false, checkPoints: undefined, points: 5, manuallyEdited: true })
      ).toBeUndefined();
      expect(
        rubricCommentPointsSource({ hasCheck: true, checkPoints: 5, points: null, manuallyEdited: true })
      ).toBeUndefined();
    });
  });
});
