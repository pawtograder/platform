"use client";

import { useSubmissionLanding } from "@/components/submissions/submission-landing-context";
import { useSubmissionMaybe } from "@/hooks/useSubmission";
import { submissionHasGraderOutput } from "@/lib/submissionHasGraderOutput";
import { useParams, useRouter, useSearchParams } from "next/navigation";
import { useEffect, useState } from "react";

/** How long to wait for the released-feedback lookup before landing without it. */
const LANDING_WAIT_MS = 4000;

export default function SubmissionsView() {
  const router = useRouter();
  const searchParams = useSearchParams();
  const { course_id, assignment_id, submissions_id } = useParams();
  const submission = useSubmissionMaybe();
  const hasGraderOutput = submissionHasGraderOutput(submission?.grader_results);
  // Decided by the submission layout: students land on Grade when this submission has released
  // feedback (a released grade or released comments on any non-self review).
  const { ready: landingReady, landOnGrade, superseded } = useSubmissionLanding();
  // Never strand the page on this blank index route: if the lookup is slow or fails, land on the
  // tab chosen without it.
  const [waitedTooLong, setWaitedTooLong] = useState(false);
  useEffect(() => {
    if (landingReady) return;
    const timer = setTimeout(() => setWaitedTooLong(true), LANDING_WAIT_MS);
    return () => clearTimeout(timer);
  }, [landingReady]);
  const ready = landingReady || waitedTooLong;

  useEffect(() => {
    // A navigation the user already started must win: replacing the URL now would cancel it.
    if (!submission || !ready || superseded.current) {
      return;
    }

    // Default landing tab: Grade when the layout says so (students with released feedback); graders
    // and instructors (who work from the rubric sidebar) keep landing on autograder feedback / files.
    // No-submission assignments never mount this route at all (the layout renders the grading UI
    // directly and redirects to /grade on its own), so this only needs to handle every other mode.
    const queryString = searchParams.toString();
    const targetPage = landOnGrade ? "grade" : hasGraderOutput ? "results" : "files";
    const redirectUrl = `/course/${course_id}/assignments/${assignment_id}/submissions/${submissions_id}/${targetPage}${
      queryString ? `?${queryString}` : ""
    }`;
    router.replace(redirectUrl);
  }, [
    router,
    course_id,
    assignment_id,
    submissions_id,
    searchParams,
    submission,
    hasGraderOutput,
    ready,
    landOnGrade,
    superseded
  ]);

  return <div></div>;
}
