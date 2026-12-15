import { clickReplacesLanding, isSubmissionIndexPath, submissionLandingTab } from "@/lib/submissionLanding";

describe("submissionLandingTab", () => {
  const base = {
    isStaff: false,
    isNoSubmissionAssignment: false,
    gradingReleased: false,
    hasReleasedFeedback: false,
    hasGraderOutput: true
  };

  it("lands a student with a released grade on Grade", () => {
    expect(submissionLandingTab({ ...base, gradingReleased: true, hasReleasedFeedback: true })).toBe("grade");
  });

  it("lands comment-only feedback (a code walk) on Files, which shows it, not on Grade", () => {
    expect(submissionLandingTab({ ...base, hasReleasedFeedback: true })).toBe("files");
    expect(submissionLandingTab({ ...base, hasReleasedFeedback: true, hasGraderOutput: false })).toBe("files");
  });

  it("lands a student without feedback on autograder output, else Files", () => {
    expect(submissionLandingTab(base)).toBe("results");
    expect(submissionLandingTab({ ...base, hasGraderOutput: false })).toBe("files");
  });

  it("never lands staff on Grade or on comments", () => {
    const staff = { ...base, isStaff: true, gradingReleased: true, hasReleasedFeedback: true };
    expect(submissionLandingTab(staff)).toBe("results");
    expect(submissionLandingTab({ ...staff, hasGraderOutput: false })).toBe("files");
  });

  it("always lands a no-submission assignment on Grade", () => {
    expect(submissionLandingTab({ ...base, isStaff: true, isNoSubmissionAssignment: true })).toBe("grade");
    expect(submissionLandingTab({ ...base, isNoSubmissionAssignment: true, hasReleasedFeedback: true })).toBe("grade");
  });
});

describe("isSubmissionIndexPath", () => {
  it("matches only a submission's bare URL", () => {
    expect(isSubmissionIndexPath("/course/1/assignments/2/submissions/3")).toBe(true);
    expect(isSubmissionIndexPath("/course/1/assignments/2/submissions/3/")).toBe(true);
    expect(isSubmissionIndexPath("/course/1/assignments/2/submissions/3/files")).toBe(false);
  });
});

describe("clickReplacesLanding", () => {
  const current = "/course/1/assignments/2/submissions/3";
  const location = { href: `http://localhost${current}`, origin: "http://localhost" };
  const click = { defaultPrevented: false, button: 0, metaKey: false, ctrlKey: false, shiftKey: false, altKey: false };

  function anchor(href: string, attrs: Record<string, string> = {}): Element {
    const a = document.createElement("a");
    a.setAttribute("href", href);
    for (const [name, value] of Object.entries(attrs)) a.setAttribute(name, value);
    const inner = document.createElement("span");
    a.appendChild(inner);
    document.body.appendChild(a);
    return inner;
  }

  it("counts a plain click on a same-origin link, including from inside the link", () => {
    expect(
      clickReplacesLanding(
        { ...click, target: anchor("/course/1/assignments/2/submissions/3/files") },
        location,
        current
      )
    ).toBe(true);
    expect(clickReplacesLanding({ ...click, target: anchor("files", { target: "_self" }) }, location, current)).toBe(
      true
    );
  });

  it("ignores clicks that open the link elsewhere", () => {
    const files = "/course/1/assignments/2/submissions/3/files";
    for (const modifier of ["metaKey", "ctrlKey", "shiftKey", "altKey"] as const) {
      expect(clickReplacesLanding({ ...click, [modifier]: true, target: anchor(files) }, location, current)).toBe(
        false
      );
    }
    expect(clickReplacesLanding({ ...click, button: 1, target: anchor(files) }, location, current)).toBe(false);
    expect(clickReplacesLanding({ ...click, target: anchor(files, { target: "_blank" }) }, location, current)).toBe(
      false
    );
  });

  it("ignores downloads, cancelled clicks, and other origins", () => {
    expect(clickReplacesLanding({ ...click, target: anchor("/download", { download: "" }) }, location, current)).toBe(
      false
    );
    expect(
      clickReplacesLanding({ ...click, defaultPrevented: true, target: anchor("/files") }, location, current)
    ).toBe(false);
    expect(
      clickReplacesLanding({ ...click, target: anchor("https://github.com/org/repo/commit/abc") }, location, current)
    ).toBe(false);
  });

  it("ignores clicks outside links and links back to this submission's bare URL", () => {
    expect(clickReplacesLanding({ ...click, target: document.body }, location, current)).toBe(false);
    expect(clickReplacesLanding({ ...click, target: anchor(current) }, location, current)).toBe(false);
    expect(clickReplacesLanding({ ...click, target: anchor(`${current}/`) }, location, `${current}/`)).toBe(false);
    expect(clickReplacesLanding({ ...click, target: anchor(`${current}/`) }, location, current)).toBe(false);
  });

  it("counts a link to a different submission's bare URL, as the switcher renders", () => {
    expect(
      clickReplacesLanding({ ...click, target: anchor("/course/1/assignments/2/submissions/4") }, location, current)
    ).toBe(true);
    expect(clickReplacesLanding({ ...click, target: anchor("4") }, location, current)).toBe(true);
  });
});
