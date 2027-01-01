import { describeError } from "@/tools/a11y-judge/vo/describeError";

describe("describeError", () => {
  it("includes every cause on one line", () => {
    const error = new Error("Unable to send keys: to application: VoiceOver", {
      cause: new Error("Command failed: /usr/bin/osascript\nosascript is not allowed to send keystrokes. (1002)\n")
    });
    expect(describeError(error)).toBe(
      "Unable to send keys: to application: VoiceOver ← Command failed: /usr/bin/osascript osascript is not allowed to send keystrokes. (1002)"
    );
  });

  it("accepts values that are not errors", () => {
    expect(describeError("plain")).toBe("plain");
  });
});
