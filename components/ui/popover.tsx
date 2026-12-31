import { Popover as ChakraPopover, Portal } from "@chakra-ui/react";
import { CloseButton } from "./close-button";
import * as React from "react";

interface PopoverContentProps extends ChakraPopover.ContentProps {
  portalled?: boolean;
  portalRef?: React.RefObject<HTMLElement>;
}

export const PopoverContent = React.forwardRef<HTMLDivElement, PopoverContentProps>(
  function PopoverContent(props, ref) {
    const { portalled = true, portalRef, ...rest } = props;
    return (
      <Portal disabled={!portalled} container={portalRef}>
        <ChakraPopover.Positioner>
          <ChakraPopover.Content ref={ref} {...rest} />
        </ChakraPopover.Positioner>
      </Portal>
    );
  }
);

export const PopoverArrow = React.forwardRef<HTMLDivElement, ChakraPopover.ArrowProps>(
  function PopoverArrow(props, ref) {
    return (
      <ChakraPopover.Arrow {...props} ref={ref}>
        <ChakraPopover.ArrowTip />
      </ChakraPopover.Arrow>
    );
  }
);

export const PopoverCloseTrigger = React.forwardRef<HTMLButtonElement, ChakraPopover.CloseTriggerProps>(
  function PopoverCloseTrigger(props, ref) {
    return (
      <ChakraPopover.CloseTrigger position="absolute" top="1" insetEnd="1" {...props} asChild ref={ref}>
        <CloseButton size="sm" />
      </ChakraPopover.CloseTrigger>
    );
  }
);

export const PopoverTitle = ChakraPopover.Title;
export const PopoverDescription = ChakraPopover.Description;
export const PopoverFooter = ChakraPopover.Footer;
export const PopoverHeader = ChakraPopover.Header;
export const PopoverRoot = ChakraPopover.Root;
export const PopoverBody = ChakraPopover.Body;

/**
 * Keeps focus on the trigger through mousedown, so one click opens the popover in Safari (#1231).
 *
 * In Safari, Zag's trigger focuses itself on pointerdown. On macOS a <button> is not
 * mouse-focusable, so WebKit's mousedown default then moves focus to the nearest focusable
 * ancestor, the <main tabIndex={-1}> landmark, and scrolls that into view. The button moves out
 * from under the pointer, mouseup lands on another element, and no click fires. The second click
 * works only because main is already in view by then. Preventing the mousedown default stops the
 * focus move and the scroll, and focusing the trigger here (without scrolling) gives every browser
 * the same focus to restore when the popover closes.
 */
export const PopoverTrigger = React.forwardRef<HTMLButtonElement, ChakraPopover.TriggerProps>(function PopoverTrigger(
  { onMouseDown, ...props },
  ref
) {
  return (
    <ChakraPopover.Trigger
      ref={ref}
      {...props}
      onMouseDown={(event) => {
        onMouseDown?.(event);
        const trigger = event.currentTarget;
        if (event.defaultPrevented || event.button !== 0) return;
        event.preventDefault();
        trigger.focus({ preventScroll: true });
      }}
    />
  );
});
