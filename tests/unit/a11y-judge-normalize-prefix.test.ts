import { templatePrefixMatches } from "@/tools/a11y-judge/agent/normalize";

describe("templatePrefixMatches", () => {
  it.each(["Privacy (Optional):Private", "Privacy (Optional): Private, check box, not checked", "Privacy (Optional)"])(
    "accepts the privacy milestone for %p",
    (phrase) => {
      expect(templatePrefixMatches("privacy (optional)", phrase, {})).toBe(true);
    }
  );

  it("still requires the milestone to end at a word boundary", () => {
    expect(templatePrefixMatches("post", "Posted note", {})).toBe(false);
  });
});
