"use client";

import { createContext, useContext } from "react";

/**
 * Which tab a submission's bare URL should open on, decided by the submission layout (which
 * already loads the student's released feedback) and read by the submission index page that
 * redirects. `ready` is false while that decision can still change, so the page waits instead of
 * redirecting to Autograder Detail and then again to Grade.
 */
export type SubmissionLanding = {
  ready: boolean;
  landOnGrade: boolean;
  /**
   * Set once the user has started a navigation of their own (clicked a tab or any link, or gone
   * back). The layout records it because it is mounted, with its tabs, before the index page is.
   */
  superseded: { current: boolean };
};

export const SubmissionLandingContext = createContext<SubmissionLanding>({
  ready: true,
  landOnGrade: false,
  superseded: { current: false }
});

export function useSubmissionLanding(): SubmissionLanding {
  return useContext(SubmissionLandingContext);
}
