import { createTokenArgs, looksLikeCidr, parseCidrList } from "@/components/proctor/ApiTokensManager";

describe("ApiTokensManager CIDR helpers", () => {
  it("splits on commas and whitespace and drops blanks", () => {
    expect(parseCidrList(" 203.0.113.0/24, 2001:db8::/48\n198.51.100.7 ,, ")).toEqual([
      "203.0.113.0/24",
      "2001:db8::/48",
      "198.51.100.7"
    ]);
    expect(parseCidrList("   ")).toEqual([]);
  });

  it("accepts addresses and networks and rejects obvious typos", () => {
    for (const ok of ["203.0.113.0/24", "198.51.100.7", "2001:db8::/48", "::1"]) expect(looksLikeCidr(ok)).toBe(true);
    for (const bad of ["prairietest.com", "10.0.0.0/", "1.2.3.4/1234", "10.0.0.0/8;"])
      expect(looksLikeCidr(bad)).toBe(false);
  });
});

describe("ApiTokensManager createTokenArgs", () => {
  it("leaves photo access off unless the checkbox is ticked", () => {
    expect(createTokenArgs(7, "  PrairieTest staging ", [], false)).toEqual({
      p_testing_center_id: 7,
      p_label: "PrairieTest staging",
      p_allowed_cidrs: undefined,
      p_allow_photo: false
    });
    expect(createTokenArgs(7, "PrairieTest staging", ["203.0.113.0/24"], true)).toEqual({
      p_testing_center_id: 7,
      p_label: "PrairieTest staging",
      p_allowed_cidrs: ["203.0.113.0/24"],
      p_allow_photo: true
    });
  });
});
