"use client";

import type { SubmissionLandingTab } from "@/lib/submissionLanding";
import { createContext, useContext } from "react";

/**
 * Which tab a submission's bare URL should open on, decided by the submission layout (which
 * already loads the student's released feedback) and read by the submission index page that
 * redirects. `ready` is false while that decision can still change, so the page waits instead of
 * redirecting to one tab and then again to another.
 */
export type SubmissionLanding = {
  ready: boolean;
  /** The tab to open, from `submissionLandingTab`. */
  tab: SubmissionLandingTab;
  /**
   * Set once the user has started a navigation of their own (clicked a tab or any link, or gone
   * back). The layout records it because it is mounted, with its tabs, before the index page is.
   */
  superseded: { current: boolean };
};

export const SubmissionLandingContext = createContext<SubmissionLanding>({
  ready: true,
  tab: "files",
  superseded: { current: false }
});

export function useSubmissionLanding(): SubmissionLanding {
  return useContext(SubmissionLandingContext);
}
