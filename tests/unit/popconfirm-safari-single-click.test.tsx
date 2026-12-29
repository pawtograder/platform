/**
 * @jest-environment jsdom
 *
 * #1231: in Safari the TA had to click Resolve twice to open its confirm popover. Zag's popover
 * trigger focuses itself on pointerdown in Safari. On macOS a <button> is not mouse-focusable, so
 * WebKit's mousedown default then moves focus to the nearest focusable ancestor, the
 * <main tabIndex={-1}> landmark, and scrolls it into view. The trigger moves out from under the
 * pointer and the click is lost.
 *
 * jsdom has no layout, so these tests stand in for WebKit with a document-level mousedown listener
 * that does what macOS WebKit does when the default is not prevented: focus the nearest ancestor
 * with a tabindex. The trigger must prevent that default and keep focus itself.
 */
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import * as React from "react";
import { Button, ChakraProvider, defaultSystem } from "@chakra-ui/react";
import { PopConfirm } from "@/components/ui/popconfirm";
import { PopoverContent, PopoverRoot, PopoverTrigger } from "@/components/ui/popover";

function emulateMacWebKitMouseFocus(event: MouseEvent) {
  if (event.defaultPrevented || !(event.target instanceof Element)) return;
  const button = event.target.closest("button");
  if (!button) return;
  const ancestor = button.parentElement?.closest<HTMLElement>("[tabindex]");
  if (ancestor) ancestor.focus();
  else (document.activeElement as HTMLElement | null)?.blur();
}

beforeAll(() => {
  // jsdom has no ResizeObserver, which floating-ui uses to position the open popover.
  global.ResizeObserver ??= class {
    observe() {}
    unobserve() {}
    disconnect() {}
  } as unknown as typeof ResizeObserver;
});
beforeEach(() => document.addEventListener("mousedown", emulateMacWebKitMouseFocus));
afterEach(() => document.removeEventListener("mousedown", emulateMacWebKitMouseFocus));

function renderInMain(children: React.ReactNode) {
  return render(
    <ChakraProvider value={defaultSystem}>
      <main id="main-content" tabIndex={-1}>
        {children}
      </main>
    </ChakraProvider>
  );
}

function clickLikeAMouse(el: HTMLElement) {
  fireEvent.pointerDown(el, { button: 0, pointerType: "mouse" });
  const notPrevented = fireEvent.mouseDown(el, { button: 0 });
  fireEvent.pointerUp(el, { button: 0, pointerType: "mouse" });
  fireEvent.mouseUp(el, { button: 0 });
  fireEvent.click(el, { button: 0 });
  return { mouseDownDefaultPrevented: !notPrevented };
}

describe("PopConfirm trigger in Safari (#1231)", () => {
  it("keeps focus on Resolve through mousedown, so focus never reaches <main>", async () => {
    renderInMain(
      <PopConfirm
        triggerLabel="Resolve"
        trigger={<Button>Resolve</Button>}
        confirmHeader="Resolve Request"
        confirmText="Are you sure?"
        onConfirm={async () => {}}
      />
    );
    const resolve = screen.getByRole("button", { name: "Resolve" });
    const main = document.getElementById("main-content")!;
    const mainFocused = jest.fn();
    main.addEventListener("focus", mainFocused);

    const { mouseDownDefaultPrevented } = clickLikeAMouse(resolve);

    expect(mouseDownDefaultPrevented).toBe(true);
    expect(mainFocused).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(resolve);
    await waitFor(() => expect(resolve).toHaveAttribute("aria-expanded", "true"));
  });

  it("opens the confirm popover on the first click", async () => {
    renderInMain(
      <PopConfirm
        triggerLabel="Resolve"
        trigger={<Button>Resolve</Button>}
        confirmHeader="Resolve Request"
        confirmText="Are you sure?"
        onConfirm={async () => {}}
      />
    );
    clickLikeAMouse(screen.getByRole("button", { name: "Resolve" }));
    await waitFor(() => expect(screen.getByRole("button", { name: "Confirm action" })).toBeVisible());
  });

  it("focuses the trigger without scrolling", () => {
    renderInMain(
      <PopConfirm
        triggerLabel="Resolve"
        trigger={<Button>Resolve</Button>}
        confirmHeader="Resolve Request"
        confirmText="Are you sure?"
        onConfirm={async () => {}}
      />
    );
    const resolve = screen.getByRole("button", { name: "Resolve" });
    const focusSpy = jest.spyOn(resolve, "focus");
    fireEvent.mouseDown(resolve, { button: 0 });
    expect(focusSpy).toHaveBeenCalledWith({ preventScroll: true });
    expect(document.activeElement).toBe(resolve);
  });
});

describe("PopoverTrigger mousedown handling", () => {
  function renderTrigger(trigger: React.ReactElement) {
    renderInMain(
      <PopoverRoot>
        <PopoverTrigger asChild>{trigger}</PopoverTrigger>
        <PopoverContent>content</PopoverContent>
      </PopoverRoot>
    );
  }

  it("still runs the trigger's own onMouseDown", () => {
    const onMouseDown = jest.fn();
    renderTrigger(<Button onMouseDown={onMouseDown}>Open</Button>);
    fireEvent.mouseDown(screen.getByRole("button", { name: "Open" }), { button: 0 });
    expect(onMouseDown).toHaveBeenCalledTimes(1);
  });

  it("leaves non-primary buttons alone", () => {
    renderTrigger(<Button>Open</Button>);
    expect(fireEvent.mouseDown(screen.getByRole("button", { name: "Open" }), { button: 2 })).toBe(true);
  });
});
