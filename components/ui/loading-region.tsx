"use client";

import { useEffect, type ReactNode } from "react";
import { VisuallyHidden } from "@chakra-ui/react";
import { useAnnouncer } from "@/components/ui/live-announcer";

/** A load that finishes sooner than this is never announced. */
export const LOADING_ANNOUNCE_DELAY_MS = 1000;

/**
 * The loading state of a page, or of one region of a page. Pass the spinner or skeleton as
 * `children`, or nothing where the page shows nothing.
 *
 * `label` ("Loading gradebook…") is visually hidden text in reading order, so a screen reader user
 * who moves into the region finds it instead of an empty page. The text is not a live region: one
 * inserted together with its text is often not announced. If the load is still running after
 * `LOADING_ANNOUNCE_DELAY_MS`, the app's one mounted announcer says the label once.
 *
 * Use one per region, not one per skeleton. When several regions load at the same time, set
 * `announce={false}` on all but the main one. Do not put it inside a `<Skeleton>`, which hides its
 * children from screen readers too, and do not add it next to visible loading text.
 */
export function LoadingRegion({
  label,
  announce = true,
  children
}: {
  label: string;
  announce?: boolean;
  children?: ReactNode;
}) {
  const say = useAnnouncer();

  useEffect(() => {
    if (!announce) return;
    const timer = setTimeout(() => {
      // The announcer waits for animation frames, which a background tab does not run. The message
      // would be read when the student comes back, after the load has finished.
      if (!document.hidden) say(label);
    }, LOADING_ANNOUNCE_DELAY_MS);
    return () => clearTimeout(timer);
  }, [announce, label, say]);

  return (
    <>
      <VisuallyHidden>{label}</VisuallyHidden>
      {children}
    </>
  );
}
