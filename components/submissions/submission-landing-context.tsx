"use client";

import { createContext, useContext } from "react";

/**
 * Which tab a submission's bare URL should open on, decided by the submission layout (which
 * already loads the student's released feedback) and read by the submission index page that
 * redirects. `ready` is false while that decision can still change, so the page waits instead of
 * redirecting to Autograder Detail and then again to Grade.
 */
export type SubmissionLanding = { ready: boolean; landOnGrade: boolean };

export const SubmissionLandingContext = createContext<SubmissionLanding>({ ready: true, landOnGrade: false });

export function useSubmissionLanding(): SubmissionLanding {
  return useContext(SubmissionLandingContext);
}
