"use client";

import SubmissionAuthorNames from "@/app/course/[course_id]/assignments/[assignment_id]/submissions/submission-author-names";
import Link from "@/components/ui/link";
import { ReportBlock } from "@/components/bugReport/ReportBlock";
import { useAssignmentGroup, useMyReviewAssignments } from "@/hooks/useAssignment";
import { useSubmissionMaybe } from "@/hooks/useSubmission";
import { useUserProfile } from "@/hooks/useUserProfiles";
import {
  type ReviewSubmissionOption,
  type SubmissionOption,
  useGroupedSubmissionOptions,
  useMyReviewSubmissionOptions,
  useSubmissionNavigation
} from "@/hooks/useNextIncompleteReview";
import { Box, HStack, Skeleton, Text } from "@chakra-ui/react";
import { Select } from "chakra-react-select";
import { useParams, useRouter } from "next/navigation";
import { useCallback, useMemo } from "react";
import { FaArrowLeft, FaArrowRight, FaChartBar, FaCheckCircle, FaClock } from "react-icons/fa";
import { useNavigationProgress } from "@/components/ui/navigation-progress";

type SubmissionSelectOption = ReviewSubmissionOption & {
  // value represents the submission id (submission-centric selection)
  value: number;
  label: string;
  /** The submission being viewed when it is not one of my reviews: shown, never navigated to. */
  outsideQueue?: boolean;
};

/** The submission being viewed when it is not in the picker's list (an older, inactive one). */
type SelectorOption = SubmissionOption & { outsideList?: boolean };

type ReviewToolbarStats = {
  totalReviews: number;
  completedReviews: number;
  completionPercent: number;
  allComplete: boolean;
};

/**
 * The author of the submission being viewed, read from the page's already-loaded submission.
 * Used for the picker's fallback option when that submission is not in the list (an inactive
 * one). `SubmissionAuthorNames` would look it up through the assignment's active-submissions
 * controller, whose by-id fetch adds the row unfiltered, and the inactive submission would then
 * show up in the picker and in Previous / Next.
 */
function ViewedSubmissionAuthorName() {
  const submission = useSubmissionMaybe();
  const authorProfile = useUserProfile(submission?.profile_id);
  const group = useAssignmentGroup(submission?.assignment_group_id);
  if (authorProfile) return <Text>{authorProfile.name}</Text>;
  if (group) {
    return (
      <ReportBlock>
        <Text>{group.name}</Text>
      </ReportBlock>
    );
  }
  return <Skeleton />;
}

// Wraps the shared grouping with the currently selected option for the selector.
function useGroupedSubmissionData() {
  const groups = useGroupedSubmissionOptions();
  const { submissions_id } = useParams();

  return useMemo(() => {
    const currentSubmissionId = submissions_id ? parseInt(submissions_id as string) : null;
    // A submission outside the list (an older, inactive one) still shows whose it is.
    const selectedOption =
      (currentSubmissionId && groups.flatMap((g) => g.options).find((o) => o.value === currentSubmissionId)) ||
      (currentSubmissionId ? ({ value: currentSubmissionId, outsideList: true } as SelectorOption) : null);
    return { groups, selectedOption, placeholder: "Select any submission to view..." };
  }, [groups, submissions_id]);
}

/** Previous / next links. Both keep the tab the grader is on (see useSubmissionNavigation). */
function PreviousNextLinks({ nextLabel }: { nextLabel: string }) {
  const { previousUrl, nextUrl } = useSubmissionNavigation();
  return (
    <HStack gap={3} fontSize="sm" flex="0 0 auto" whiteSpace="nowrap">
      {previousUrl && (
        <Link href={previousUrl}>
          <FaArrowLeft style={{ marginRight: "4px" }} />
          Previous
        </Link>
      )}
      {nextUrl && (
        <Link href={nextUrl}>
          {nextLabel}
          <FaArrowRight style={{ marginLeft: "4px" }} />
        </Link>
      )}
    </HStack>
  );
}

function SubmissionSelector() {
  const router = useRouter();
  const { groups, selectedOption, placeholder } = useGroupedSubmissionData();
  const { urlFor } = useSubmissionNavigation();
  const { startNavigation } = useNavigationProgress();

  const handleSubmissionSelect = useCallback(
    (option: SelectorOption | null) => {
      if (option && !option.outsideList) {
        // urlFor carries no review params, so a stale review assignment never follows a generic jump.
        startNavigation();
        router.push(urlFor(option.value));
      }
    },
    [router, startNavigation, urlFor]
  );

  if (groups.length === 0) {
    // Even when no active submissions exist (e.g., the assignment has only a #NOT-GRADED
    // submission), keep showing the viewed submission's author since the page h1 is visually hidden.
    if (selectedOption) {
      return (
        <Box flex="0 1 auto" fontSize="sm" fontWeight="semibold" data-testid="grading-submission-picker">
          <ViewedSubmissionAuthorName />
        </Box>
      );
    }
    return (
      <Box flex="0 1 320px" minW="200px">
        <Text fontSize="sm" color="fg.muted">
          No submissions available
        </Text>
      </Box>
    );
  }

  return (
    <Box flex="0 1 280px" minW="200px" data-testid="grading-submission-picker">
      <Select<SelectorOption>
        aria-label="Submission to view"
        placeholder={placeholder}
        options={groups}
        value={selectedOption}
        onChange={handleSubmissionSelect}
        size="sm"
        isSearchable={true}
        formatOptionLabel={(option: SelectorOption) => (
          <HStack justifyContent="space-between" w="100%">
            <HStack>
              {option.outsideList ? (
                <ViewedSubmissionAuthorName />
              ) : (
                <SubmissionAuthorNames submission_id={option.value} />
              )}
            </HStack>
          </HStack>
        )}
      />
    </Box>
  );
}

export { SubmissionSelector };

/**
 * The grader's place in the assignment: which submission (a picker that doubles as the page's
 * "whose submission is this"), review progress, and Previous / Next. Rendered inline in the
 * submission header's first row; the Back link is that row's breadcrumb.
 */
export default function AssignmentGradingToolbar() {
  const { submissions_id } = useParams();
  const router = useRouter();
  const myReviewAssignments = useMyReviewAssignments();
  const reviewOptions = useMyReviewSubmissionOptions();
  const isInReviewMode = myReviewAssignments.length > 0;
  const { urlFor } = useSubmissionNavigation();
  const { startNavigation } = useNavigationProgress();

  const { selectOptions, currentlySelected, stats } = useMemo(() => {
    if (!isInReviewMode) {
      return {
        selectOptions: [] as SubmissionSelectOption[],
        currentlySelected: null,
        stats: null as ReviewToolbarStats | null
      };
    }

    const options: SubmissionSelectOption[] = reviewOptions.map((opt) => ({
      ...opt,
      value: opt.submissionId,
      label: `Submission ${opt.submissionId}`
    }));

    const currentSubmissionId = submissions_id ? parseInt(submissions_id as string) : undefined;
    // Not one of my reviews: still show whose submission this is, without a review status.
    const selected = currentSubmissionId
      ? options.find((opt) => opt.submissionId === currentSubmissionId) ||
        ({
          submissionId: currentSubmissionId,
          value: currentSubmissionId,
          outsideQueue: true
        } as SubmissionSelectOption)
      : null;

    const totalReviews = myReviewAssignments.length;
    const completedReviews = myReviewAssignments.filter((ra) => ra.completed_at).length;
    const completionPercent = totalReviews > 0 ? Math.round((completedReviews / totalReviews) * 100) : 0;
    const allComplete = options.every((opt) => opt.allReviewsComplete);

    return {
      selectOptions: options,
      currentlySelected: selected,
      stats: {
        totalReviews,
        completedReviews,
        completionPercent,
        allComplete
      }
    };
  }, [isInReviewMode, reviewOptions, submissions_id, myReviewAssignments]);

  const handleSubmissionSelect = useCallback(
    (option: SubmissionSelectOption | null) => {
      if (option && !option.outsideQueue) {
        // Only carry a review assignment if it is an incomplete review for this submission; urlFor
        // drops every other query param, so no stale RA id comes along from a prior selection.
        const reviewAssignmentId = option.hasIncompleteReview ? option.reviewAssignmentId : undefined;
        startNavigation();
        router.push(urlFor(option.submissionId, reviewAssignmentId));
      }
    },
    [router, startNavigation, urlFor]
  );

  if (!isInReviewMode) {
    return (
      <>
        <SubmissionSelector />
        <PreviousNextLinks nextLabel="Next" />
      </>
    );
  }

  return (
    <>
      <Box flex="0 1 280px" minW="200px" data-testid="grading-submission-picker">
        <Select<SubmissionSelectOption>
          aria-label="Submission to review"
          placeholder="Select a submission to review..."
          options={selectOptions}
          value={currentlySelected}
          onChange={handleSubmissionSelect}
          size="sm"
          isSearchable={false}
          formatOptionLabel={(option: SubmissionSelectOption) => (
            <HStack justifyContent="space-between" w="100%" gap={2}>
              {option.outsideQueue ? (
                <ViewedSubmissionAuthorName />
              ) : (
                <SubmissionAuthorNames submission_id={option.submissionId} />
              )}
              {!option.outsideQueue && (
                <HStack gap={1} flex="none">
                  {option.allReviewsComplete ? (
                    <>
                      <FaCheckCircle size={12} color="green" />
                      <Text fontSize="xs" color="green.600">
                        All reviews complete ({option.completedReviews}/{option.totalReviews})
                      </Text>
                    </>
                  ) : (
                    <>
                      <FaClock size={12} color="orange" />
                      <Text fontSize="xs" color="orange.600">
                        {option.completedReviews}/{option.totalReviews} complete
                      </Text>
                    </>
                  )}
                </HStack>
              )}
            </HStack>
          )}
        />
      </Box>
      <PreviousNextLinks nextLabel="Next Incomplete" />
      <HStack gap={1} fontSize="sm" color="fg.muted" flex="none" whiteSpace="nowrap">
        <FaChartBar aria-hidden />
        <Text>
          Progress:{" "}
          <Text as="strong" color="fg">
            {stats?.completedReviews}/{stats?.totalReviews}
          </Text>
        </Text>
        {stats?.allComplete && <Text>· all done</Text>}
      </HStack>
    </>
  );
}
