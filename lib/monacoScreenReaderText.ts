import type { editor } from "monaco-editor";

/** About 2,500 lines. Browsers lay out a text box slowly: 160,000 characters took 40 ms, 800,000 took 190 ms. */
export const MAX_UNFOCUSED_CHARS = 200_000;

function readableText(model: editor.ITextModel): string {
  const text = model.getValue();
  if (text.length <= MAX_UNFOCUSED_CHARS) return text;
  const lastLineEnd = text.lastIndexOf("\n", MAX_UNFOCUSED_CHARS);
  const shown = text.slice(0, lastLineEnd > 0 ? lastLineEnd : MAX_UNFOCUSED_CHARS);
  return `${shown}\nThis file continues. To read the rest, press Enter here and use the arrow keys, or turn off "New editor view".`;
}

/**
 * Keep a read-only Monaco viewer's text box filled with the file while it does not have focus.
 *
 * Monaco draws code in elements hidden from screen readers and gives them a text box instead, which
 * it fills only on focus. Someone reading down the page therefore met an empty "Code viewer" (#916).
 * This fills the box after a file loads and each time focus leaves. On focus Monaco replaces the text
 * with its own, and the arrow keys work as before.
 */
export function exposeCodeWhileUnfocused(viewer: editor.IStandaloneCodeEditor): void {
  const fill = () => {
    const box = viewer.getDomNode()?.querySelector<HTMLTextAreaElement>("textarea.inputarea");
    const model = viewer.getModel();
    if (!box || !model || box === document.activeElement) return;
    const text = readableText(model);
    if (box.value !== text) box.value = text;
  };
  // Monaco builds a new text box for each model. Both listeners end with the editor.
  viewer.onDidChangeModel(fill);
  viewer.onDidBlurEditorText(fill);
  fill();
}
