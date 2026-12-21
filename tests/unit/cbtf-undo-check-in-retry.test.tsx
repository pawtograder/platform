/**
 * The undo popover keeps one `client_request_id` per attempt: retries after an ambiguous failure
 * reuse it (so proctor-undo-check-in can deduplicate), and a success, a definite rejection, closing
 * the popover, or a different reservation starts a new attempt with a fresh id.
 */
import { ChakraProvider, defaultSystem } from "@chakra-ui/react";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { UndoCheckInButton, type UndoAttemptResult } from "@/components/proctor/UndoCheckInButton";

// The popover positions itself with floating-ui, which needs ResizeObserver (absent in jsdom).
beforeAll(() => {
  global.ResizeObserver ??= class {
    observe() {}
    unobserve() {}
    disconnect() {}
  } as unknown as typeof ResizeObserver;
});

const onUndo = jest.fn<Promise<UndoAttemptResult>, [string, string, string]>();

function renderButton(reservationId = "res_1") {
  const ui = (id: string) => (
    <ChakraProvider value={defaultSystem}>
      <UndoCheckInButton reservationId={id} onUndo={onUndo} />
    </ChakraProvider>
  );
  const view = render(ui(reservationId));
  return { ...view, rerenderWith: (id: string) => view.rerender(ui(id)) };
}

async function openPopover() {
  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name: /Undo Check-In/ }));
  });
  await screen.findByRole("button", { name: "Undo check-in" });
}

async function confirmUndo() {
  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name: "Undo check-in" }));
  });
}

async function closePopover() {
  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name: "Keep" }));
  });
  await waitForClosed();
}

/** The content unmounts after its exit animation; reopening before then finds the old node. */
async function waitForClosed() {
  await waitFor(() => expect(screen.queryByRole("button", { name: "Undo check-in" })).not.toBeInTheDocument());
}

const idOfCall = (n: number) => onUndo.mock.calls[n][2];

beforeEach(() => onUndo.mockReset());

describe("UndoCheckInButton client_request_id", () => {
  it("reuses the same id across retries after ambiguous failures", async () => {
    onUndo.mockResolvedValueOnce("retry").mockResolvedValueOnce("retry").mockResolvedValueOnce("done");
    renderButton();
    await openPopover();
    await confirmUndo();
    await confirmUndo();
    await confirmUndo();
    expect(onUndo).toHaveBeenCalledTimes(3);
    expect(onUndo.mock.calls[0][0]).toBe("res_1");
    expect(onUndo.mock.calls[0][1]).toBe("Checked in by mistake");
    expect(idOfCall(0)).toMatch(/^[0-9a-f-]{36}$/);
    expect(idOfCall(1)).toBe(idOfCall(0));
    expect(idOfCall(2)).toBe(idOfCall(0));
  });

  it("mints a fresh id after a success", async () => {
    onUndo.mockResolvedValueOnce("done").mockResolvedValueOnce("done");
    renderButton();
    await openPopover();
    await confirmUndo();
    await waitForClosed();
    await openPopover();
    await confirmUndo();
    expect(idOfCall(1)).not.toBe(idOfCall(0));
  });

  it("mints a fresh id after a definite rejection", async () => {
    onUndo.mockResolvedValueOnce("rejected").mockResolvedValueOnce("retry");
    renderButton();
    await openPopover();
    await confirmUndo();
    await confirmUndo();
    expect(idOfCall(1)).not.toBe(idOfCall(0));
  });

  it("mints a fresh id when the popover is closed and reopened after a failure", async () => {
    onUndo.mockResolvedValue("retry");
    renderButton();
    await openPopover();
    await confirmUndo();
    await closePopover();
    await openPopover();
    await confirmUndo();
    expect(idOfCall(1)).not.toBe(idOfCall(0));
  });

  it("mints a fresh id when the target reservation changes", async () => {
    onUndo.mockResolvedValue("retry");
    const { rerenderWith } = renderButton("res_1");
    await openPopover();
    await confirmUndo();
    rerenderWith("res_2");
    await confirmUndo();
    expect(onUndo.mock.calls[1][0]).toBe("res_2");
    expect(idOfCall(1)).not.toBe(idOfCall(0));
  });
});
