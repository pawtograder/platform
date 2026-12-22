jest.mock("@/hooks/useCourseController", () => ({ useCourseController: jest.fn() }));
jest.mock("@/utils/supabase/client", () => ({ createClient: jest.fn() }));

import { parseSelfReviewStatuses, selfReviewStatusLabel } from "@/hooks/useSelfReviewStatuses";

describe("parseSelfReviewStatuses", () => {
  it("reads the RPC's { profile id: status } object", () => {
    const byStudent = parseSelfReviewStatuses({ a: "Completed", b: "Late", c: "In Progress", d: "Pending" });
    expect(Object.fromEntries(byStudent)).toEqual({ a: "Completed", b: "Late", c: "In Progress", d: "Pending" });
  });

  it("keeps every entry of a roster over PostgREST's 1,000-row limit", () => {
    const data = Object.fromEntries(Array.from({ length: 1500 }, (_, i) => [`student-${i}`, "Pending"]));
    expect(parseSelfReviewStatuses(data).size).toBe(1500);
  });

  it("drops unknown values and ignores anything that is not an object", () => {
    expect(Object.fromEntries(parseSelfReviewStatuses({ a: "Done", b: 3, c: "Late" }))).toEqual({ c: "Late" });
    expect(parseSelfReviewStatuses(null).size).toBe(0);
    expect(parseSelfReviewStatuses([{ student_profile_id: "a", status: "Late" }]).size).toBe(0);
  });
});

describe("selfReviewStatusLabel", () => {
  it("labels a student with no self-review as Not assigned", () => {
    expect(selfReviewStatusLabel(undefined)).toBe("Not assigned");
    expect(selfReviewStatusLabel("Late")).toBe("Late");
  });
});
