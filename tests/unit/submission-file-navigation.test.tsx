/**
 * The file list and the open-file strip were click-only boxes: a screen reader read the names as
 * plain text, and the keyboard could not close a folder or switch or close a file.
 */
import { useState } from "react";
import { act, fireEvent, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { ChakraProvider, defaultSystem } from "@chakra-ui/react";
import { FileTreeSidebar } from "@/components/ui/file-tree";
import { OpenFileTabs } from "@/components/ui/open-file-tabs";
import type { SubmissionFile } from "@/utils/supabase/DatabaseTypes";

jest.mock("@/hooks/useSubmission", () => ({
  useSubmissionFileComments: () => [{ submission_file_id: 2 }, { submission_file_id: 2 }]
}));

const file = (id: number, name: string) => ({ id, name }) as SubmissionFile;
// On screen: src (folder), Alpha.java, Beta.java, README.md
const FILES = [file(3, "README.md"), file(1, "src/Alpha.java"), file(2, "src/Beta.java")];

beforeAll(() => {
  Element.prototype.scrollIntoView = jest.fn();
});

const row = (name: string | RegExp) => screen.getByRole("treeitem", { name });

describe("file tree", () => {
  function Tree({ onSelect = () => {}, initial = 1 }: { onSelect?: (id: number) => void; initial?: number }) {
    const [active, setActive] = useState(initial);
    return (
      <ChakraProvider value={defaultSystem}>
        <button onClick={() => setActive(3)}>open README elsewhere</button>
        <FileTreeSidebar
          files={FILES}
          activeFileId={active}
          onFileSelect={(id) => {
            onSelect(id);
            setActive(id);
          }}
        />
      </ChakraProvider>
    );
  }

  it("names each row, with its depth, position, state and comment count", () => {
    render(<Tree />);
    expect(screen.getByRole("tree", { name: "Submitted files" })).toBeInTheDocument();
    expect(row("src")).toHaveAttribute("aria-expanded", "true");
    expect(row("src")).toHaveAttribute("aria-level", "1");
    expect(row("Alpha.java")).toHaveAttribute("aria-selected", "true");
    expect(row("Alpha.java")).toHaveAttribute("aria-level", "2");
    expect(row("Beta.java, 2 comments")).toHaveAttribute("aria-posinset", "2");
    expect(row("Beta.java, 2 comments")).toHaveAttribute("aria-setsize", "2");
    expect(row("README.md")).toHaveAttribute("aria-selected", "false");
    expect(row("README.md")).not.toHaveAttribute("aria-expanded");
  });

  it("is one tab stop, on the open file", async () => {
    render(<Tree />);
    await userEvent.tab();
    await userEvent.tab();
    expect(row("Alpha.java")).toHaveFocus();
    await userEvent.tab();
    expect(document.body).toHaveFocus();
  });

  it("moves with the arrow keys and opens files, not folders, on the way", async () => {
    const onSelect = jest.fn();
    render(<Tree onSelect={onSelect} />);
    act(() => row("Alpha.java").focus());
    await userEvent.keyboard("{ArrowDown}");
    expect(row(/Beta/)).toHaveFocus();
    expect(onSelect.mock.calls).toEqual([[2]]);
    await userEvent.keyboard("{Home}");
    expect(row("src")).toHaveFocus();
    expect(onSelect).toHaveBeenCalledTimes(1);
    await userEvent.keyboard("{End}");
    expect(row("README.md")).toHaveFocus();
    expect(onSelect).toHaveBeenLastCalledWith(3);
  });

  it("closes and opens folders from the keyboard", async () => {
    render(<Tree />);
    act(() => row("Alpha.java").focus());
    await userEvent.keyboard("{ArrowLeft}");
    expect(row("src")).toHaveFocus();
    await userEvent.keyboard("{ArrowLeft}");
    expect(row("src")).toHaveAttribute("aria-expanded", "false");
    expect(screen.queryByRole("treeitem", { name: "Alpha.java" })).not.toBeInTheDocument();
    await userEvent.keyboard("{Enter}");
    expect(row("src")).toHaveAttribute("aria-expanded", "true");
    // The open file's row is back, but nobody opened a file, so focus stays put.
    expect(row("src")).toHaveFocus();
    await userEvent.keyboard("{ArrowRight}");
    expect(row("Alpha.java")).toHaveFocus();
  });

  it("leaves other keys, and shortcuts with a modifier, to the page", () => {
    render(<Tree />);
    act(() => row("Alpha.java").focus());
    // fireEvent returns false when the handler called preventDefault.
    expect(fireEvent.keyDown(row("Alpha.java"), { key: "j" })).toBe(true);
    expect(fireEvent.keyDown(row("Alpha.java"), { key: "ArrowDown", ctrlKey: true })).toBe(true);
    expect(fireEvent.keyDown(row("Alpha.java"), { key: "ArrowDown" })).toBe(false);
  });

  it("follows a file opened by another control, and takes focus along only if it had it", async () => {
    render(<Tree />);
    await userEvent.click(screen.getByRole("button"));
    expect(screen.getByRole("button")).toHaveFocus();
    expect(row("README.md")).toHaveAttribute("tabindex", "0");
    expect(row("Alpha.java")).toHaveAttribute("tabindex", "-1");
    act(() => row("src").focus());
    fireEvent.click(row("Alpha.java"));
    expect(row("Alpha.java")).toHaveFocus();
  });

  it("does not pull focus back when an earlier file opens late", async () => {
    const tree = (active: number) => (
      <ChakraProvider value={defaultSystem}>
        <FileTreeSidebar files={FILES} activeFileId={active} onFileSelect={() => {}} />
      </ChakraProvider>
    );
    const { rerender } = render(tree(1));
    act(() => row("Alpha.java").focus());
    await userEvent.keyboard("{ArrowDown}{ArrowDown}");
    expect(row("README.md")).toHaveFocus();
    rerender(tree(2));
    expect(row("README.md")).toHaveFocus();
    rerender(tree(3));
    expect(row("README.md")).toHaveFocus();
  });
});

describe("open files", () => {
  function Tabs({ files: initial = FILES }: { files?: SubmissionFile[] }) {
    const [files, setFiles] = useState(initial);
    const [active, setActive] = useState(initial[0].id);
    return (
      <ChakraProvider value={defaultSystem}>
        <OpenFileTabs
          files={files}
          activeId={active}
          onSelect={setActive}
          onClose={(id) => setFiles((prev) => prev.filter((f) => f.id !== id))}
        />
      </ChakraProvider>
    );
  }

  it("switches files from the keyboard and marks the current one", async () => {
    render(<Tabs />);
    expect(screen.getByRole("button", { name: "README.md" })).toHaveAttribute("aria-current", "true");
    act(() => screen.getByRole("button", { name: "Alpha.java" }).focus());
    await userEvent.keyboard("{Enter}");
    expect(screen.getByRole("button", { name: "Alpha.java" })).toHaveAttribute("aria-current", "true");
    expect(screen.getByRole("button", { name: "README.md" })).not.toHaveAttribute("aria-current");
  });

  it("moves focus to a neighbour when a file is closed", async () => {
    render(<Tabs />);
    act(() => screen.getByRole("button", { name: "Close Alpha.java" }).focus());
    await userEvent.keyboard("{Enter}");
    expect(screen.queryByRole("button", { name: "Alpha.java" })).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Beta.java" })).toHaveFocus();
    act(() => screen.getByRole("button", { name: "Close Beta.java" }).focus());
    await userEvent.keyboard("{Enter}");
    expect(screen.getByRole("button", { name: "README.md" })).toHaveFocus();
  });

  it("has no close button when one file is open", () => {
    render(<Tabs files={[FILES[0]]} />);
    expect(screen.getAllByRole("button")).toHaveLength(1);
  });
});
