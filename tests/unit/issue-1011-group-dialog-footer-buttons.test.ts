import { readFileSync, readdirSync } from "fs";
import path from "path";

// Issue #1011: Chakra v3 styles Dialog.CloseTrigger as position:absolute at the dialog's top-right corner, so
// footer buttons wrapped in it pile up on top of each other there. Footer buttons must use Dialog.ActionTrigger
// (or a plain Button) instead. CloseTrigger stays fine for the corner "X" button outside the footer.
const GROUPS_DIR = path.join(__dirname, "../../app/course/[course_id]/manage/assignments/[assignment_id]/groups");

function closeTriggersInsideFooters(source: string): number[] {
  const offending: number[] = [];
  let inFooter = false;
  source.split("\n").forEach((line, index) => {
    if (/<Dialog\.Footer\b|<DialogFooter\b/.test(line)) inFooter = true;
    if (inFooter && /<Dialog\.CloseTrigger\b|<DialogCloseTrigger\b/.test(line)) offending.push(index + 1);
    if (/<\/Dialog\.Footer>|<\/DialogFooter>/.test(line)) inFooter = false;
  });
  return offending;
}

describe("group management dialogs", () => {
  const files = readdirSync(GROUPS_DIR).filter((f) => f.endsWith(".tsx"));

  it("finds the dialogs it is meant to check", () => {
    expect(files).toEqual(expect.arrayContaining(["bulkModifyGroup.tsx", "page.tsx"]));
  });

  it.each(files)("%s keeps Dialog.CloseTrigger out of Dialog.Footer", (file) => {
    const source = readFileSync(path.join(GROUPS_DIR, file), "utf8");
    expect(closeTriggersInsideFooters(source)).toEqual([]);
  });

  it("detects the #1011 pattern", () => {
    const buggy = [
      "<Dialog.Footer>",
      "  <Dialog.CloseTrigger asChild><Button>Cancel</Button></Dialog.CloseTrigger>",
      "</Dialog.Footer>"
    ].join("\n");
    expect(closeTriggersInsideFooters(buggy)).toEqual([2]);
  });

  it("puts Tweak a Group's Cancel and Stage changes buttons in Dialog.ActionTrigger", () => {
    const source = readFileSync(path.join(GROUPS_DIR, "bulkModifyGroup.tsx"), "utf8");
    expect(source.match(/<Dialog\.ActionTrigger asChild>/g)).toHaveLength(2);
  });
});
