/** Monaco fills its text box only on focus, so a screen reader reading the page found it empty (#916). */
import type { editor } from "monaco-editor";
import { exposeCodeWhileUnfocused, MAX_UNFOCUSED_CHARS } from "@/lib/monacoScreenReaderText";

function fakeViewer(initial: string) {
  let text = initial;
  const root = document.createElement("div");
  const listeners = { model: () => {}, blur: () => {} };
  const newBox = () => {
    root.innerHTML = '<textarea class="inputarea"></textarea>';
    return root.firstElementChild as HTMLTextAreaElement;
  };
  document.body.replaceChildren(root);
  newBox();
  const viewer = {
    getDomNode: () => root,
    getModel: () => ({ getValue: () => text }),
    onDidChangeModel: (f: () => void) => (listeners.model = f),
    onDidBlurEditorText: (f: () => void) => (listeners.blur = f)
  } as unknown as editor.IStandaloneCodeEditor;
  return {
    viewer,
    box: () => root.firstElementChild as HTMLTextAreaElement,
    // Like Monaco, build a new text box for the new file.
    open: (next: string) => {
      text = next;
      newBox();
      listeners.model();
    },
    blur: () => listeners.blur()
  };
}

describe("exposeCodeWhileUnfocused", () => {
  it("fills the text box at once, and again when another file opens", () => {
    const v = fakeViewer("class A {}");
    exposeCodeWhileUnfocused(v.viewer);
    expect(v.box().value).toBe("class A {}");
    v.open("class B {}");
    expect(v.box().value).toBe("class B {}");
  });

  it("leaves the box to Monaco while it has focus, and refills it afterwards", () => {
    const v = fakeViewer("class A {}\nclass B {}");
    exposeCodeWhileUnfocused(v.viewer);
    v.box().focus();
    v.box().value = "class A"; // Monaco's own shorter text around the cursor
    v.blur();
    expect(v.box().value).toBe("class A");
    v.box().blur();
    v.blur();
    expect(v.box().value).toBe("class A {}\nclass B {}");
  });

  it("cuts a huge file at a line end and says so", () => {
    const line = "x".repeat(99);
    const v = fakeViewer(Array(5000).fill(line).join("\n"));
    exposeCodeWhileUnfocused(v.viewer);
    const lines = v.box().value.split("\n");
    expect(v.box().value.length).toBeLessThan(MAX_UNFOCUSED_CHARS + 200);
    expect(lines.pop()).toMatch(/^This file continues\./);
    expect(new Set(lines)).toEqual(new Set([line]));
  });
});
