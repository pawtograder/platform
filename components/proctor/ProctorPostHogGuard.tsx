"use client";

/**
 * Stops PostHog session recording while the CBTF check-in desk is open. The desk shows student
 * photos, NUIDs and accommodations, none of which may reach a replay.
 *
 * `instrumentation-client.ts` never starts recording or autocapture in a tab that opens on
 * `/proctor`; this covers a tab that navigated here from another page with recording already
 * running. Recording is not restarted on unmount: the rest of that tab's session goes unrecorded,
 * which is the safe side. The `ph-no-capture` wrapper in `app/proctor/layout.tsx` blocks recording
 * and autocapture of the desk's DOM in either case.
 */
import posthog from "posthog-js";
import { useEffect } from "react";

export function ProctorPostHogGuard() {
  useEffect(() => {
    try {
      posthog.stopSessionRecording?.();
    } catch {
      // PostHog not initialized (no key in this deployment): nothing is recording.
    }
  }, []);
  return null;
}
