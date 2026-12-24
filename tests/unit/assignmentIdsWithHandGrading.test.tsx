import { renderHook, waitFor } from "@testing-library/react";

const rpc = jest.fn();
let mockRealPrivateProfileId = "staff-profile";
jest.mock("@/utils/supabase/client", () => ({ createClient: () => ({ rpc }) }));
jest.mock("@/hooks/useClassProfiles", () => ({
  useClassProfiles: () => ({ realPrivateProfileId: mockRealPrivateProfileId })
}));

import { useAssignmentIdsWithHandGrading } from "@/hooks/useAssignmentIdsWithHandGrading";

describe("useAssignmentIdsWithHandGrading cache", () => {
  beforeEach(() => {
    rpc.mockReset();
  });

  it("does not hand one user's answer to the next user in the same tab", async () => {
    // Staff see unreleased assignments; a student must not reuse that answer within the TTL.
    rpc.mockResolvedValueOnce({ data: [1, 2, 3], error: null });
    mockRealPrivateProfileId = "staff-profile";
    const staff = renderHook(() => useAssignmentIdsWithHandGrading(41));
    await waitFor(() => expect(staff.result.current).toEqual(new Set([1, 2, 3])));
    staff.unmount();

    rpc.mockResolvedValueOnce({ data: [1], error: null });
    mockRealPrivateProfileId = "student-profile";
    const student = renderHook(() => useAssignmentIdsWithHandGrading(41));
    await waitFor(() => expect(student.result.current).toEqual(new Set([1])));
    expect(rpc).toHaveBeenCalledTimes(2);
  });

  it("reuses the answer for the same user and class", async () => {
    rpc.mockResolvedValueOnce({ data: [5], error: null });
    mockRealPrivateProfileId = "same-user";
    const first = renderHook(() => useAssignmentIdsWithHandGrading(42));
    await waitFor(() => expect(first.result.current).toEqual(new Set([5])));
    const second = renderHook(() => useAssignmentIdsWithHandGrading(42));
    await waitFor(() => expect(second.result.current).toEqual(new Set([5])));
    expect(rpc).toHaveBeenCalledTimes(1);
  });
});
