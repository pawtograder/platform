/**
 * Issue #989: a student can review the prompt and answer of a mastered flashcard straight from
 * the "Cards You've Mastered" list. Reviewing must not return the card to the active deck (no
 * `onReturnCard` call), and the existing return-to-deck button must keep working.
 */
import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { ChakraProvider, defaultSystem } from "@chakra-ui/react";
import GotItPile from "@/app/course/[course_id]/flashcards/[deck_id]/gotItPile";
import type { Database } from "@/utils/supabase/SupabaseTypes";

type FlashcardRow = Database["public"]["Tables"]["flashcards"]["Row"];

const markdownMock = jest.fn(({ children }: { children?: string }) => <div data-testid="markdown">{children}</div>);

// The real renderer pulls in ESM-only remark/rehype plugins; the pile only needs to pass the text through.
jest.mock("@/components/ui/markdown", () => ({
  __esModule: true,
  default: (props: { children?: string }) => markdownMock(props)
}));

function makeCard(id: number, title: string, prompt: string, answer: string): FlashcardRow {
  return {
    id,
    title,
    prompt,
    answer,
    class_id: 1,
    deck_id: 7,
    order: id,
    created_at: "2026-01-01T00:00:00Z",
    updated_at: null,
    deleted_at: null
  };
}

const cards = [
  makeCard(11, "Big-O of binary search", "What is the time complexity of binary search?", "O(log n)"),
  makeCard(12, "Stack vs queue", "Which structure is LIFO?", "A stack")
];

function renderPile(gotItCards: FlashcardRow[] = cards, onReturnCard = jest.fn()) {
  const result = render(
    <ChakraProvider value={defaultSystem}>
      <GotItPile gotItCards={gotItCards} onReturnCard={onReturnCard} />
    </ChakraProvider>
  );
  const rerenderPile = (nextCards: FlashcardRow[]) =>
    result.rerender(
      <ChakraProvider value={defaultSystem}>
        <GotItPile gotItCards={nextCards} onReturnCard={onReturnCard} />
      </ChakraProvider>
    );
  return { onReturnCard, rerenderPile };
}

describe("GotItPile mastered-card review (#989)", () => {
  beforeEach(() => {
    markdownMock.mockClear();
  });

  it("opens a dialog with the card's prompt and answer without returning it to the deck", async () => {
    const user = userEvent.setup();
    const { onReturnCard } = renderPile();

    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: 'Review "Big-O of binary search"' }));

    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).getByText("Big-O of binary search")).toBeInTheDocument();
    expect(within(dialog).getByRole("heading", { name: "Question" })).toBeInTheDocument();
    expect(within(dialog).getByText("What is the time complexity of binary search?")).toBeInTheDocument();
    expect(within(dialog).getByRole("heading", { name: "Answer" })).toBeInTheDocument();
    expect(within(dialog).getByText("O(log n)")).toBeInTheDocument();
    // The other mastered card's content is not shown.
    expect(within(dialog).queryByText("A stack")).not.toBeInTheDocument();

    expect(onReturnCard).not.toHaveBeenCalled();
    // The card is still listed in the mastered pile (aria-hidden behind the modal while it is open).
    expect(
      screen.getByRole("button", { name: 'Return "Big-O of binary search" to practice pile', hidden: true })
    ).toBeInTheDocument();
  });

  it("is keyboard operable: Enter opens the review, Escape closes it and restores focus", async () => {
    const user = userEvent.setup();
    const { onReturnCard } = renderPile();

    const reviewButton = screen.getByRole("button", { name: 'Review "Stack vs queue"' });
    expect(reviewButton).toHaveAttribute("aria-haspopup", "dialog");
    reviewButton.focus();
    await user.keyboard("{Enter}");

    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).getByText("Which structure is LIFO?")).toBeInTheDocument();
    expect(within(dialog).getByText("A stack")).toBeInTheDocument();
    await waitFor(() => expect(dialog).toContainElement(document.activeElement as HTMLElement));

    await user.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    await waitFor(() => expect(reviewButton).toHaveFocus());
    expect(onReturnCard).not.toHaveBeenCalled();
  });

  it("closes from the Close button without returning the card", async () => {
    const user = userEvent.setup();
    const { onReturnCard } = renderPile();

    await user.click(screen.getByRole("button", { name: 'Review "Stack vs queue"' }));
    const dialog = await screen.findByRole("dialog");
    await user.click(within(dialog).getByRole("button", { name: "Close" }));

    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    expect(onReturnCard).not.toHaveBeenCalled();
  });

  it("still returns a card to the deck from the return button, without opening the review", async () => {
    const user = userEvent.setup();
    const { onReturnCard } = renderPile();

    await user.click(screen.getByRole("button", { name: 'Return "Stack vs queue" to practice pile' }));

    expect(onReturnCard).toHaveBeenCalledTimes(1);
    expect(onReturnCard).toHaveBeenCalledWith(12);
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  });

  it("does not reopen the dialog when a reviewed card leaves a non-empty pile and is mastered again", async () => {
    const user = userEvent.setup();
    const { rerenderPile } = renderPile(cards);

    await user.click(screen.getByRole("button", { name: 'Review "Big-O of binary search"' }));
    await screen.findByRole("dialog");

    // Card 11 leaves the pile while its review dialog is open (e.g., an in-flight Return RPC completes).
    rerenderPile([cards[1]]);
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());

    // Card 11 is mastered again later; the stale reviewCardId must not reopen the dialog automatically.
    rerenderPile(cards);
    // Flush Zag's queued microtask transition (CONTROLLED.OPEN) before asserting it stayed closed.
    await act(async () => {
      await Promise.resolve();
    });
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();

    // Explicitly clicking Review afterward still works.
    await user.click(screen.getByRole("button", { name: 'Review "Big-O of binary search"' }));
    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).getByText("O(log n)")).toBeInTheDocument();
  });

  it("does not reopen the dialog when the last reviewed card leaves the pile (empty pile) and is mastered again", async () => {
    const user = userEvent.setup();
    const { rerenderPile } = renderPile([cards[0]]);

    await user.click(screen.getByRole("button", { name: 'Review "Big-O of binary search"' }));
    await screen.findByRole("dialog");

    // Removing the only card causes GotItPile to return null before DialogRoot renders.
    rerenderPile([]);
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());

    // Mastering the same card again must not spontaneously reopen the review dialog.
    rerenderPile([cards[0]]);
    await act(async () => {
      await Promise.resolve();
    });
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();

    // Explicitly clicking Review afterward still works.
    await user.click(screen.getByRole("button", { name: 'Review "Big-O of binary search"' }));
    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).getByText("O(log n)")).toBeInTheDocument();
  });

  it("lazy-mounts the dialog and never renders Markdown with undefined content", async () => {
    const user = userEvent.setup();
    renderPile();

    // Closed dialog should not eagerly mount or render Markdown on deck load.
    expect(markdownMock).not.toHaveBeenCalled();

    await user.click(screen.getByRole("button", { name: 'Review "Big-O of binary search"' }));
    const dialog = await screen.findByRole("dialog");
    expect(markdownMock).toHaveBeenCalled();

    await user.click(within(dialog).getByRole("button", { name: "Close" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());

    // Closing the dialog must also not pass undefined into Markdown.
    for (const [props] of markdownMock.mock.calls) {
      expect(typeof props.children).toBe("string");
    }
  });

  it("generates unique Question and Answer heading IDs per GotItPile instance", async () => {
    const user = userEvent.setup();
    render(
      <ChakraProvider value={defaultSystem}>
        <GotItPile gotItCards={[cards[0]]} onReturnCard={jest.fn()} />
        <GotItPile gotItCards={[cards[1]]} onReturnCard={jest.fn()} />
      </ChakraProvider>
    );

    await user.click(screen.getByRole("button", { name: 'Review "Big-O of binary search"' }));
    const firstDialog = await screen.findByRole("dialog");
    const firstQuestionId = within(firstDialog).getByRole("heading", { name: "Question" }).id;
    const firstAnswerId = within(firstDialog).getByRole("heading", { name: "Answer" }).id;
    expect(within(firstDialog).getByRole("region", { name: "Question" })).toHaveAttribute(
      "aria-labelledby",
      firstQuestionId
    );
    expect(within(firstDialog).getByRole("region", { name: "Answer" })).toHaveAttribute(
      "aria-labelledby",
      firstAnswerId
    );
    await user.click(within(firstDialog).getByRole("button", { name: "Close" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());

    await user.click(screen.getByRole("button", { name: 'Review "Stack vs queue"' }));
    const secondDialog = await screen.findByRole("dialog");
    const secondQuestionId = within(secondDialog).getByRole("heading", { name: "Question" }).id;
    const secondAnswerId = within(secondDialog).getByRole("heading", { name: "Answer" }).id;
    expect(within(secondDialog).getByRole("region", { name: "Question" })).toHaveAttribute(
      "aria-labelledby",
      secondQuestionId
    );
    expect(within(secondDialog).getByRole("region", { name: "Answer" })).toHaveAttribute(
      "aria-labelledby",
      secondAnswerId
    );

    expect(firstQuestionId).not.toBe(secondQuestionId);
    expect(firstAnswerId).not.toBe(secondAnswerId);
  });
});
