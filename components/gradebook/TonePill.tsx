"use client";

import type { GradebookColumnScaleEntry, PrescriptionTone } from "@/lib/gradebookGradingPolicy";
import { TONE_PALETTE } from "@/lib/gradebookPolicyDisplay";
import { chakra, type HTMLChakraProps } from "@chakra-ui/react";
import { forwardRef } from "react";

/** AA warning text against gradebook surfaces in both color modes. */
export const GRADEBOOK_WARNING_COLOR = { base: "orange.800", _dark: "orange.300" } as const;

type TonePillProps = HTMLChakraProps<"span"> & { tone: PrescriptionTone; size?: "sm" | "md" | "lg" };

/**
 * A rounded status label tinted by tone. Uses each palette's `subtle` / `fg` / `muted` semantic
 * tokens, which Chakra pairs for contrast in both light and dark mode. Never wraps or shrinks, so
 * a label stays on one line next to a long column name.
 */
export const TonePill = forwardRef<HTMLSpanElement, TonePillProps>(function TonePill(
  { tone, size = "sm", children, ...rest },
  ref
) {
  const palette = TONE_PALETTE[tone];
  return (
    <chakra.span
      ref={ref}
      display="inline-flex"
      alignItems="center"
      gap={1}
      px={size === "lg" ? 2.5 : 2}
      py={size === "lg" ? 0.5 : 0}
      borderRadius="full"
      borderWidth="1px"
      borderColor={`${palette}.muted`}
      bg={`${palette}.subtle`}
      color={tone === "warning" ? GRADEBOOK_WARNING_COLOR : `${palette}.fg`}
      fontSize={size === "lg" ? "lg" : size === "md" ? "sm" : "xs"}
      fontWeight={size === "lg" ? "bold" : "semibold"}
      lineHeight="1.5"
      whiteSpace="nowrap"
      flexShrink={0}
      {...rest}
    >
      {children}
    </chakra.span>
  );
});

/** A scale entry as a pill: its label (or short label) in its tone. */
export function ScalePill({
  entry,
  short = false,
  children,
  ...rest
}: { entry: GradebookColumnScaleEntry; short?: boolean } & Omit<TonePillProps, "tone">) {
  return (
    <TonePill tone={entry.tone} {...rest}>
      {short ? (entry.short_label ?? entry.label) : entry.label}
      {children}
    </TonePill>
  );
}
