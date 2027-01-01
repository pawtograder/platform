import { isMoveNotHandled, waitForFirstMove } from "@/tools/a11y-judge/vo/firstMove";

/** The shape Guidepup throws: its own message, with osascript's error as the cause. */
const notReady = () =>
  new Error("VoiceOver unable to move", {
    cause: new Error(
      "Command failed: /usr/bin/osascript\n91:101: execution error: VoiceOver got an error: right doesn’t understand the “move” message. (-1708)"
    )
  });

describe("waitForFirstMove", () => {
  it("retries while VoiceOver cannot move yet", async () => {
    const move = jest
      .fn()
      .mockRejectedValueOnce(notReady())
      .mockRejectedValueOnce(notReady())
      .mockResolvedValue(undefined);
    await expect(waitForFirstMove(move, { timeoutMs: 1_000, intervalMs: 1 })).resolves.toBe(3);
  });

  it("throws the original error when VoiceOver never becomes ready", async () => {
    const move = jest.fn().mockImplementation(async () => {
      throw notReady();
    });
    await expect(waitForFirstMove(move, { timeoutMs: 20, intervalMs: 5 })).rejects.toThrow("VoiceOver unable to move");
    expect(move.mock.calls.length).toBeGreaterThan(1);
  });

  it("does not retry other failures", async () => {
    const move = jest.fn().mockRejectedValue(new Error("vo.next() hung for 15s"));
    await expect(waitForFirstMove(move, { timeoutMs: 1_000, intervalMs: 1 })).rejects.toThrow("hung");
    expect(move).toHaveBeenCalledTimes(1);
  });

  it("recognises the error only by its code", () => {
    expect(isMoveNotHandled(notReady())).toBe(true);
    expect(isMoveNotHandled(new Error("VoiceOver unable to move"))).toBe(false);
  });
});
