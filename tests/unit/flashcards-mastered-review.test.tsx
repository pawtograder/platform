/**
 * Issue #989: a student can review the prompt and answer of a mastered flashcard straight from
 * the "Cards You've Mastered" list. Reviewing must not return the card to the active deck (no
 * `onReturnCard` call), and the existing return-to-deck button must keep working.
 */
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { ChakraProvider, defaultSystem } from "@chakra-ui/react";
import GotItPile from "@/app/course/[course_id]/flashcards/[deck_id]/gotItPile";
import type { Database } from "@/utils/supabase/SupabaseTypes";

type FlashcardRow = Database["public"]["Tables"]["flashcards"]["Row"];

// The real renderer pulls in ESM-only remark/rehype plugins; the pile only needs to pass the text through.
jest.mock("@/components/ui/markdown", () => ({
  __esModule: true,
  default: ({ children }: { children?: string }) => <div data-testid="markdown">{children}</div>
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

function renderPile(onReturnCard = jest.fn()) {
  render(
    <ChakraProvider value={defaultSystem}>
      <GotItPile gotItCards={cards} onReturnCard={onReturnCard} />
    </ChakraProvider>
  );
  return onReturnCard;
}

describe("GotItPile mastered-card review (#989)", () => {
  it("opens a dialog with the card's prompt and answer without returning it to the deck", async () => {
    const user = userEvent.setup();
    const onReturnCard = renderPile();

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
    const onReturnCard = renderPile();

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
    const onReturnCard = renderPile();

    await user.click(screen.getByRole("button", { name: 'Review "Stack vs queue"' }));
    const dialog = await screen.findByRole("dialog");
    await user.click(within(dialog).getByRole("button", { name: "Close" }));

    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    expect(onReturnCard).not.toHaveBeenCalled();
  });

  it("still returns a card to the deck from the return button, without opening the review", async () => {
    const user = userEvent.setup();
    const onReturnCard = renderPile();

    await user.click(screen.getByRole("button", { name: 'Return "Stack vs queue" to practice pile' }));

    expect(onReturnCard).toHaveBeenCalledTimes(1);
    expect(onReturnCard).toHaveBeenCalledWith(12);
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  });
});
