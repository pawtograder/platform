/**
 * The submission layout canonicalizes no-submission URLs (e.g. /files) to /grade or /survey with
 * `router.replace`. Deep links to `/files#regrade-request-<id>` must keep their fragment through it.
 */
import {
  linkToSubPage,
  noSubmissionLandingHref
} from "@/app/course/[course_id]/assignments/[assignment_id]/submissions/[submissions_id]/utils";

describe("noSubmissionLandingHref", () => {
  it("keeps the regrade request fragment when redirecting /files to /grade", () => {
    expect(
      noSubmissionLandingHref(
        "/course/7/assignments/42/submissions/99/files",
        "grade",
        undefined,
        "#regrade-request-555"
      )
    ).toBe("/course/7/assignments/42/submissions/99/grade#regrade-request-555");
  });

  it("omits the ? separator when searchParams is an empty URLSearchParams", () => {
    expect(
      noSubmissionLandingHref(
        "/course/7/assignments/42/submissions/99/files",
        "grade",
        new URLSearchParams(),
        "#regrade-request-555"
      )
    ).toBe("/course/7/assignments/42/submissions/99/grade#regrade-request-555");
    expect(linkToSubPage("/course/7/assignments/42/submissions/99/files", "grade", new URLSearchParams())).toBe(
      "/course/7/assignments/42/submissions/99/grade"
    );
  });

  it("keeps the query string and fragment when redirecting to /survey", () => {
    expect(
      noSubmissionLandingHref(
        "/course/7/assignments/42/submissions/99/files",
        "survey",
        new URLSearchParams("review_assignment_id=12"),
        "#regrade-request-555"
      )
    ).toBe("/course/7/assignments/42/submissions/99/survey?review_assignment_id=12#regrade-request-555");
  });

  it("redirects the submission root and adds nothing when there is no fragment", () => {
    expect(noSubmissionLandingHref("/course/7/assignments/42/submissions/99", "grade", undefined, "")).toBe(
      "/course/7/assignments/42/submissions/99/grade"
    );
  });
});
