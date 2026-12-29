/**
 * The NVDA harness presses Enter on a quick-nav target only when NVDA has just
 * announced an edit field with the name the plan asked for. A wrong "yes" here
 * would press Enter on, or type into, some other control.
 */
import { announcesEditField } from "@/tools/a11y-judge/nvda/nvdaHarness";

describe("announcesEditField", () => {
  it("accepts an edit field announced by the wanted name", () => {
    expect(announcesEditField("main landmark, What is your name?, edit, required", "what is your name?")).toBe(true);
    expect(announcesEditField("Reply..., edit, multi line", "reply...")).toBe(true);
  });

  it("rejects an edit field with another name", () => {
    expect(announcesEditField("Any other comments?, edit, multi line", "what is your name?")).toBe(false);
    expect(announcesEditField("Your name, edit", "name")).toBe(false);
  });

  it("rejects a combo box and a control that is not an edit field", () => {
    expect(announcesEditField("Help Queue, combo box, edit, collapsed", "help queue")).toBe(false);
    expect(announcesEditField("What is your name?, heading, level 5", "what is your name?")).toBe(false);
  });

  it("rejects empty speech and a milestone too short to identify a field", () => {
    expect(announcesEditField("", "what is your name?")).toBe(false);
    expect(announcesEditField("a, edit", "a")).toBe(false);
  });
});
