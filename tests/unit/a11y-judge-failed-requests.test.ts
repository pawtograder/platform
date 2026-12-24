/** The NVDA run log is a CI log, so a failed request must never put a token in it. */
import { bearerRole, describeFailedRequest } from "@/tools/a11y-judge/nvda/failedRequests";

const jwt = (claims: object) =>
  `eyJhbGciOiJIUzI1NiJ9.${Buffer.from(JSON.stringify(claims)).toString("base64url")}.c2lnbmF0dXJl`;

describe("bearerRole", () => {
  it("reads only the role claim", () => {
    expect(bearerRole(`Bearer ${jwt({ role: "authenticated", sub: "user-1" })}`)).toBe("authenticated");
    expect(bearerRole(`Bearer ${jwt({ role: "anon" })}`)).toBe("anon");
  });

  it("handles a missing or unreadable token", () => {
    expect(bearerRole(undefined)).toBe("none");
    expect(bearerRole("Bearer not-a-jwt")).toBe("unknown");
    expect(bearerRole("Bearer a.b.c")).toBe("unknown");
  });
});

describe("describeFailedRequest", () => {
  it("keeps the path and error but drops the query string and tokens", () => {
    const token = jwt({ role: "authenticated" });
    const described = describeFailedRequest({
      method: "GET",
      url: `https://api.example.test/rest/v1/surveys?select=*&apikey=${token}`,
      outcome: "401",
      authorization: `Bearer ${token}`,
      body: `{"message":"bad token ${token}"}`
    });
    expect(described).toEqual({
      method: "GET",
      url: "api.example.test/rest/v1/surveys",
      outcome: "401",
      sentAs: "authenticated",
      body: '{"message":"bad token <token>"}'
    });
    expect(JSON.stringify(described)).not.toContain("eyJ");
  });
});
