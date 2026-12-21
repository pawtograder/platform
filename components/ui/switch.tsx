import { mergeProps, Switch as ChakraSwitch, useFieldContext } from "@chakra-ui/react";
import * as React from "react";

export interface SwitchProps extends ChakraSwitch.RootProps {
  inputProps?: React.InputHTMLAttributes<HTMLInputElement>;
  rootRef?: React.RefObject<HTMLLabelElement>;
  trackLabel?: { on: React.ReactNode; off: React.ReactNode };
  thumbLabel?: { on: React.ReactNode; off: React.ReactNode };
}

export const Switch = React.forwardRef<HTMLInputElement, SwitchProps>(function Switch(props, ref) {
  const { inputProps, children, rootRef, trackLabel, thumbLabel, ...rest } = props;
  const field = useFieldContext();

  // Chakra's `ChakraSwitch.Root` renders as a `<label>` that already provides
  // the implicit label for the nested `HiddenInput`. Adding `ChakraSwitch.Label`
  // *inside* the same Root produces a second `<label for=...>` pointing at the
  // same input, which WAVE flags as "multiple form labels" and axe surfaces as
  // a duplicate accessible name. Render the visible text as a non-`<label>`
  // sibling so only Root labels the input.
  //
  // Zag's `getHiddenInputProps()` emits `aria-labelledby="switch:…:label"`
  // unconditionally. When visible `children` name the switch, spreading
  // `getLabelProps()` onto the `<span>` resolves that reference cleanly (4.1.2).
  // However, when a caller supplies an explicit `inputProps["aria-label"]` (e.g.
  // feature-flag switches whose accessible name is more specific than the short
  // visible label) or renders no `children` (icon/table switches named via
  // `aria-label` on Root), keeping Zag's default `aria-labelledby` would either
  // override `inputProps["aria-label"]` or dangle. Omit it in those two cases
  // unless the caller explicitly provided `inputProps["aria-labelledby"]`.
  const hasExplicitInputAriaLabel = Boolean(inputProps?.["aria-label"]);
  const omitDefaultLabelledBy = !inputProps?.["aria-labelledby"] && (hasExplicitInputAriaLabel || children == null);

  return (
    <ChakraSwitch.Root ref={rootRef} {...rest}>
      {omitDefaultLabelledBy ? (
        <ChakraSwitch.Context>
          {(api) => {
            const { "aria-labelledby": _omit, ...hiddenInputProps } = api.getHiddenInputProps();
            const merged = mergeProps(hiddenInputProps, inputProps ?? {});
            return <input ref={ref} aria-describedby={field?.ariaDescribedby} {...merged} />;
          }}
        </ChakraSwitch.Context>
      ) : (
        <ChakraSwitch.HiddenInput ref={ref} {...inputProps} />
      )}
      {/* Keyboard focus lives on the visually-hidden input, so without a ring
          on the visible control there is no focus indicator at all (WCAG
          2.4.7). _focusVisible also matches Zag's [data-focus-visible], which
          the switch machine sets on the control while the input has keyboard
          focus. */}
      <ChakraSwitch.Control _focusVisible={{ outline: "2px solid", outlineColor: "blue.500", outlineOffset: "2px" }}>
        <ChakraSwitch.Thumb>
          {thumbLabel && (
            <ChakraSwitch.ThumbIndicator fallback={thumbLabel?.off}>{thumbLabel?.on}</ChakraSwitch.ThumbIndicator>
          )}
        </ChakraSwitch.Thumb>
        {trackLabel && <ChakraSwitch.Indicator fallback={trackLabel.off}>{trackLabel.on}</ChakraSwitch.Indicator>}
      </ChakraSwitch.Control>
      {children != null && (
        <ChakraSwitch.Context>
          {(api) => (
            <span {...(omitDefaultLabelledBy ? {} : api.getLabelProps())} data-part="label">
              {children}
            </span>
          )}
        </ChakraSwitch.Context>
      )}
    </ChakraSwitch.Root>
  );
});
