"use client";
import { repoWebUrl, useRepoWebHost } from "@/hooks/useForgejoInstanceUrl";
import { Button } from "@/components/ui/button";
import { PopoverArrow, PopoverBody, PopoverContent, PopoverRoot, PopoverTrigger } from "@/components/ui/popover";
import {
  IndividualScores,
  SubmissionWithGraderResultsAndFiles,
  SubmissionWithGraderResultsAndReview
} from "@/utils/supabase/DatabaseTypes";
import { Database } from "@/utils/supabase/SupabaseTypes";
import {
  Box,
  CloseButton,
  Dialog,
  Flex,
  Heading,
  HStack,
  List,
  Skeleton,
  Table,
  Text,
  Textarea,
  VStack
} from "@chakra-ui/react";
import { Group, Panel, Separator as PanelSeparator } from "react-resizable-panels";
import { UnstableGetResult as GetResult } from "@supabase/postgrest-js";

import { AdjustDueDateDialog } from "@/app/course/[course_id]/manage/assignments/[assignment_id]/due-date-exceptions/page";
import { ErrorPinCallout } from "@/components/discussion/ErrorPinCallout";
import UploadSubmissionDialog from "@/components/submissions/upload-submission-dialog";
import { TimeZoneAwareDate } from "@/components/TimeZoneAwareDate";
import { ActiveSubmissionIcon } from "@/components/ui/active-submission-icon";
import { Alert } from "@/components/ui/alert";
import AskForHelpButton from "@/components/ui/ask-for-help-button";
import { DataListItem, DataListRoot } from "@/components/ui/data-list";
import Link from "@/components/ui/link";
import PersonName from "@/components/ui/person-name";
import SubmissionRegradeRequestsPanel from "@/components/regrade-requests/SubmissionRegradeRequestsPanel";
import { ListOfRubricsInSidebar, RubricCheckComment } from "@/components/ui/rubric-sidebar";
import StudentSummaryTrigger from "@/components/ui/student-summary";
import SubmissionReviewAssignments from "@/components/ui/submission-review-assignments";
import SubmissionReviewToolbar, { CompleteReviewButton } from "@/components/ui/submission-review-toolbar";
import { toaster } from "@/components/ui/toaster";
import { Tooltip } from "@/components/ui/tooltip";
import {
  useAssignmentController,
  useReviewAssignment,
  useReviewAssignmentRubricParts,
  useRubric,
  useRubricById,
  useRubricParts
} from "@/hooks/useAssignment";
import { useCapability, useClassProfiles, useIsGraderOrInstructor, useIsInstructor } from "@/hooks/useClassProfiles";
import {
  useAssignmentDueDate,
  useAssignmentGroupWithMembers,
  useCourse,
  useCourseController,
  useIsDroppedStudent
} from "@/hooks/useCourseController";
import { useAssignmentLinkedSurveys } from "@/hooks/useAssignmentLinkedSurveys";
import { useErrorPinMatches } from "@/hooks/useErrorPinMatches";
import {
  SubmissionProvider,
  useRubricCriteriaInstances,
  useSubmission,
  useSubmissionComments,
  useSubmissionController,
  useSubmissionReview,
  useSubmissionReviewOrGradingReview
} from "@/hooks/useSubmission";
import { useActiveReviewAssignmentId } from "@/hooks/useSubmissionReview";
import { useStableDesktop } from "@/hooks/useStableDesktop";
import { useUserProfile } from "@/hooks/useUserProfiles";
import { generateSimpleDiff } from "@/lib/diffUtils";
import { useTableControllerTableValues } from "@/lib/TableController";
import { StaffCommitHistory } from "@/components/submissions/staff-commit-history";
import { activateSubmission } from "@/lib/edgeFunctions";
import { formatGradingReviewScoreLines } from "@/lib/formatGradingReviewForMarkdown";
import { getDisplayedGradingTotalForStudent } from "@/lib/getDisplayedGradingTotalForStudent";
import { isPerStudentLineCapped } from "@/lib/rubric/perStudentGradingView";
import { graderResultsHasAutograderTestsOrOutput, submissionHasGraderOutput } from "@/lib/submissionHasGraderOutput";
import { createClient } from "@/utils/supabase/client";
import { GraderResultTestExtraData } from "@/utils/supabase/DatabaseTypes";
import { Icon } from "@chakra-ui/react";
import { TZDate } from "@date-fns/tz";
import { CrudFilter, useInvalidate, useList } from "@refinedev/core";
import * as Sentry from "@sentry/nextjs";
import { format, formatRelative, isAfter } from "date-fns";
import NextLink from "next/link";
import { GradedSubmissionsBanner } from "@/components/submissions/graded-submissions-banner";
import { useStudentSubmissionFeedback } from "@/hooks/useStudentSubmissionFeedback";
import { submissionHref } from "@/lib/studentSubmissionFeedback";
import { useParams, usePathname, useRouter, useSearchParams } from "next/navigation";
import { ElementType as ReactElementType, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { BsFileEarmarkCodeFill, BsThreeDots } from "react-icons/bs";
import {
  FaBell,
  FaCheckCircle,
  FaClipboardList,
  FaFile,
  FaFileExport,
  FaGithub,
  FaHistory,
  FaInfo,
  FaQuestionCircle,
  FaRobot,
  FaRocket,
  FaTasks,
  FaTimesCircle
} from "react-icons/fa";
import { FiDownloadCloud, FiRepeat, FiSend } from "react-icons/fi";
import { HiOutlineInformationCircle } from "react-icons/hi";
import { LuMoon, LuSun } from "react-icons/lu";
import { PiSignOut } from "react-icons/pi";
import { RxQuestionMarkCircled } from "react-icons/rx";
import { TbMathFunction } from "react-icons/tb";
import {
  getSubmissionFilesOrResultsTab,
  linkToSubPage
} from "@/app/course/[course_id]/assignments/[assignment_id]/submissions/[submissions_id]/utils";
import { graderResultIndicatesFailure } from "@/lib/graderResultStatus";
import { ReportBlock } from "@/components/bugReport/ReportBlock";

// Create a mapping of icon names to their components
const iconMap: { [key: string]: ReactElementType } = {
  FaBell,
  FaCheckCircle,
  FaFile,
  FaHistory,
  FaQuestionCircle,
  FaTimesCircle,
  BsFileEarmarkCodeFill,
  BsThreeDots,
  HiOutlineInformationCircle,
  LuMoon,
  FaInfo,
  LuSun,
  TbMathFunction,
  RxQuestionMarkCircled,
  FiDownloadCloud,
  FiRepeat,
  FiSend,
  PiSignOut
};
function parseProfileIdToNumberMap(value: unknown): Record<string, number> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return {};
  }
  const out: Record<string, number> = {};
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    const n = typeof v === "number" ? v : typeof v === "string" ? Number(v) : NaN;
    if (!Number.isNaN(n) && Number.isFinite(n)) {
      out[k] = n;
    }
  }
  return out;
}

function parseProfileIdToStringMap(value: unknown): Record<string, string> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return {};
  }
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    if (typeof v === "string" && v.trim().length > 0) {
      out[k] = v.trim();
    }
  }
  return out;
}

function normalizeOptionalNote(s: string): string | null {
  const t = s.trim();
  return t.length > 0 ? t : null;
}

function SubmissionReviewScoreTweak({ showSplitStudentTotals }: { showSplitStudentTotals: boolean }) {
  const submission = useSubmission();
  const reviewId = submission.grading_review_id;
  if (!reviewId) {
    throw new Error("No grading review ID found");
  }
  const review = useSubmissionReviewOrGradingReview(reviewId);
  // #1010: editing score tweaks follows release_grades, so a TA who holds it can fix a released
  // grade (#1353). Instructors hold it, so they keep the editor; default graders still don't see it.
  const canEditTweaks = useCapability("release_grades");
  const { private_profile_id } = useClassProfiles();
  const assignmentGroupWithMembers = useAssignmentGroupWithMembers({
    assignment_group_id: submission.assignment_group_id
  });
  const courseController = useCourseController();
  const allProfilesForSort = useTableControllerTableValues(courseController.profiles);
  const profileNamesByIdForSort = useMemo(() => {
    const map = new Map<string, string>();
    for (const p of allProfilesForSort) map.set(p.id, (p as { name?: string }).name ?? "");
    return map;
  }, [allProfilesForSort]);
  // Sort by display name. Profile IDs are UUIDs that vary across test runs,
  // so sorting by id put the per-student "Extra tweak" rows in a different
  // order between visual screenshot runs (see flakiness diff in run1 vs
  // run2). Matching the sibling "Scores by student" panel keeps both lists
  // in the same deterministic order.
  const groupMemberIds = useMemo(
    () =>
      [...(assignmentGroupWithMembers?.assignment_groups_members ?? [])]
        .map((m) => m.profile_id)
        .sort((a, b) => {
          const nameA = profileNamesByIdForSort.get(a) ?? a;
          const nameB = profileNamesByIdForSort.get(b) ?? b;
          const byName = nameA.localeCompare(nameB);
          return byName !== 0 ? byName : a.localeCompare(b);
        }),
    [assignmentGroupWithMembers?.assignment_groups_members, profileNamesByIdForSort]
  );

  const [tweakValue, setTweakValue] = useState<number | undefined>(review?.tweak);
  const [tweakNoteDraft, setTweakNoteDraft] = useState(review?.tweak_note ?? "");
  const [perStudentTweakDrafts, setPerStudentTweakDrafts] = useState<Record<string, string>>({});
  const [perStudentNoteDrafts, setPerStudentNoteDrafts] = useState<Record<string, string>>({});
  const [isEditingShared, setIsEditingShared] = useState(false);
  const [editingStudentId, setEditingStudentId] = useState<string | null>(null);
  const [isSaving, setIsSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const submissionController = useSubmissionController();

  useEffect(() => {
    if (!review || isEditingShared) {
      return;
    }
    setTweakValue(review.tweak);
    setTweakNoteDraft(review.tweak_note ?? "");
  }, [review, isEditingShared]);

  useEffect(() => {
    if (!review || editingStudentId != null) {
      return;
    }
    const tMap = parseProfileIdToNumberMap(review.per_student_tweaks);
    const nMap = parseProfileIdToStringMap(review.per_student_tweak_notes);
    const nextT: Record<string, string> = {};
    const nextN: Record<string, string> = {};
    for (const id of groupMemberIds) {
      nextT[id] = tMap[id] !== undefined ? String(tMap[id]) : "";
      nextN[id] = nMap[id] ?? "";
    }
    setPerStudentTweakDrafts(nextT);
    setPerStudentNoteDrafts(nextN);
  }, [review, groupMemberIds, editingStudentId]);

  const handleTweakChange = useCallback((e: React.ChangeEvent<HTMLInputElement>) => {
    const val = e.target.value;
    if (val === "") {
      setTweakValue(undefined);
    } else {
      const num = Number(val);
      if (!isNaN(num)) {
        setTweakValue(num);
      }
    }
  }, []);

  const saveSharedTweak = useCallback(async () => {
    if (!review) {
      return;
    }
    setIsSaving(true);
    setError(null);
    try {
      const originalTweak = review.tweak ?? null;
      const currentTweak = tweakValue ?? null;
      const originalNote = normalizeOptionalNote(review.tweak_note ?? "");
      const currentNote = normalizeOptionalNote(tweakNoteDraft);
      if (originalTweak === currentTweak && originalNote === currentNote) {
        setIsEditingShared(false);
        return;
      }
      await submissionController.submission_reviews.update(review.id, {
        tweak: currentTweak ?? 0,
        tweak_note: currentNote
      });
      setIsEditingShared(false);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to save tweak");
    } finally {
      setIsSaving(false);
    }
  }, [review, tweakValue, tweakNoteDraft, submissionController]);

  const saveStudentTweak = useCallback(
    async (studentId: string) => {
      if (!review) {
        return;
      }
      setIsSaving(true);
      setError(null);
      try {
        const prevT = parseProfileIdToNumberMap(review.per_student_tweaks);
        const prevN = parseProfileIdToStringMap(review.per_student_tweak_notes);
        const rawAmt = perStudentTweakDrafts[studentId]?.trim() ?? "";
        const amt = rawAmt === "" ? undefined : Number(rawAmt);
        if (rawAmt !== "" && (Number.isNaN(amt!) || !Number.isFinite(amt!))) {
          setError("Enter a valid number for the per-student tweak, or leave blank.");
          setIsSaving(false);
          return;
        }
        const nextT = { ...prevT };
        if (amt === undefined || amt === 0) {
          delete nextT[studentId];
        } else {
          nextT[studentId] = amt!;
        }
        const nextN = { ...prevN };
        const noteVal = normalizeOptionalNote(perStudentNoteDrafts[studentId] ?? "");
        if (noteVal == null) {
          delete nextN[studentId];
        } else {
          nextN[studentId] = noteVal;
        }
        const sameT = JSON.stringify(prevT) === JSON.stringify(nextT);
        const sameN = JSON.stringify(prevN) === JSON.stringify(nextN);
        if (sameT && sameN) {
          setEditingStudentId(null);
          return;
        }
        await submissionController.submission_reviews.update(review.id, {
          per_student_tweaks: Object.keys(nextT).length > 0 ? nextT : null,
          per_student_tweak_notes: Object.keys(nextN).length > 0 ? nextN : null
        });
        setEditingStudentId(null);
      } catch (err) {
        setError(err instanceof Error ? err.message : "Failed to save per-student tweak");
      } finally {
        setIsSaving(false);
      }
    },
    [review, perStudentTweakDrafts, perStudentNoteDrafts, submissionController]
  );

  const cancelSharedEdit = useCallback(() => {
    setTweakValue(review?.tweak);
    setTweakNoteDraft(review?.tweak_note ?? "");
    setIsEditingShared(false);
    setError(null);
  }, [review?.tweak, review?.tweak_note]);

  const handleSharedKeyDown = useCallback(
    (e: React.KeyboardEvent) => {
      if (e.key === "Enter" && !e.shiftKey) {
        e.preventDefault();
        void saveSharedTweak();
      } else if (e.key === "Escape") {
        cancelSharedEdit();
      }
    },
    [saveSharedTweak, cancelSharedEdit]
  );

  if (!review) {
    return <></>;
  }

  const perT = parseProfileIdToNumberMap(review.per_student_tweaks);
  const perN = parseProfileIdToStringMap(review.per_student_tweak_notes);
  const sharedTweakNum = review.tweak ?? 0;
  const hasSharedTweak = sharedTweakNum !== 0;
  const sharedNote = review.tweak_note?.trim();

  if (!canEditTweaks) {
    if (showSplitStudentTotals && groupMemberIds.length > 0) {
      const myId = private_profile_id;
      const myT = myId ? perT[myId] : undefined;
      const myN = myId ? perN[myId] : undefined;
      if (!hasSharedTweak && !sharedNote && myT === undefined && !myN) {
        return <></>;
      }
      return (
        <Box mt={2} mb={2}>
          <Text fontWeight="semibold" fontSize="sm" mb={1}>
            Score tweaks
          </Text>
          {hasSharedTweak && (
            <Text fontSize="sm">
              Shared tweak (whole group):{" "}
              <ReportBlock>
                {sharedTweakNum}
                {sharedNote ? ` — ${sharedNote}` : ""}
              </ReportBlock>
            </Text>
          )}
          {!hasSharedTweak && sharedNote && (
            <Text fontSize="sm">
              Instructor note (shared): <ReportBlock>{sharedNote}</ReportBlock>
            </Text>
          )}
          {myId && (myT !== undefined || myN) && (
            <Text fontSize="sm" mt={1}>
              Your additional tweak:{" "}
              <ReportBlock>
                {myT ?? 0}
                {myN ? ` — ${myN}` : ""}
              </ReportBlock>
            </Text>
          )}
        </Box>
      );
    }
    if (hasSharedTweak || sharedNote) {
      return (
        <Text fontSize="sm" mt={2}>
          {hasSharedTweak && (
            <>
              Includes instructor&apos;s tweak <ReportBlock>{sharedTweakNum}</ReportBlock>
            </>
          )}
          {hasSharedTweak && sharedNote && " "}
          {sharedNote && (
            <>
              (<ReportBlock>{sharedNote}</ReportBlock>)
            </>
          )}
        </Text>
      );
    }
    return <></>;
  }

  if (showSplitStudentTotals && groupMemberIds.length > 0) {
    return (
      <Box mt={2} mb={2}>
        <Text fontWeight="semibold" fontSize="sm" mb={2}>
          Score tweaks
        </Text>
        <Text fontSize="xs" color="text.muted" mb={2}>
          Shared tweak applies to everyone (whole-group rubric + autograder). Per-student tweaks add only to that
          student&apos;s total.
        </Text>
        <Box borderWidth="1px" borderRadius="md" p={2} mb={3} borderColor="border.emphasized">
          <Text fontWeight="medium" fontSize="sm" mb={1}>
            Shared (whole group)
          </Text>
          {isEditingShared ? (
            <VStack align="stretch" gap={2}>
              <HStack align="center" gap={2} flexWrap="wrap">
                <Text fontSize="sm">Points:</Text>
                <ReportBlock>
                  <input
                    type="number"
                    step="any"
                    value={tweakValue ?? ""}
                    onChange={handleTweakChange}
                    onKeyDown={handleSharedKeyDown}
                    style={{
                      width: "100px",
                      padding: "4px 8px",
                      border: "1px solid #ccc",
                      borderRadius: "4px",
                      fontSize: "14px"
                    }}
                    aria-label="Shared tweak score"
                  />
                </ReportBlock>
                <Button size="sm" variant="surface" onClick={() => void saveSharedTweak()} loading={isSaving}>
                  Save
                </Button>
                <Button size="sm" variant="ghost" onClick={cancelSharedEdit} disabled={isSaving}>
                  Cancel
                </Button>
              </HStack>
              <Box>
                <Text fontSize="xs" color="text.muted" mb={1}>
                  Note (optional, staff-visible)
                </Text>
                <ReportBlock>
                  <Textarea
                    size="sm"
                    rows={2}
                    value={tweakNoteDraft}
                    onChange={(e) => setTweakNoteDraft(e.target.value)}
                    placeholder="Why this tweak? Who should know?"
                  />
                </ReportBlock>
              </Box>
            </VStack>
          ) : (
            <VStack align="stretch" gap={1}>
              <HStack>
                <Text fontSize="sm">Tweak:</Text>
                <ReportBlock>
                  <Text
                    as="span"
                    cursor="pointer"
                    color="blue.500"
                    textDecoration="underline"
                    fontSize="sm"
                    onClick={() => setIsEditingShared(true)}
                  >
                    {hasSharedTweak ? sharedTweakNum : "0 (click to edit)"}
                  </Text>
                </ReportBlock>
              </HStack>
              {sharedNote && (
                <Text fontSize="xs" color="text.muted">
                  Note: <ReportBlock>{sharedNote}</ReportBlock>
                </Text>
              )}
              <Button size="xs" variant="outline" alignSelf="flex-start" onClick={() => setIsEditingShared(true)}>
                Edit shared tweak / note
              </Button>
            </VStack>
          )}
        </Box>
        <VStack align="stretch" gap={2}>
          {groupMemberIds.map((studentId) => {
            const savedT = perT[studentId];
            const savedN = perN[studentId];
            const isEditing = editingStudentId === studentId;
            return (
              <Box key={studentId} borderWidth="1px" borderRadius="md" p={2} borderColor="border.muted">
                <HStack justify="space-between" mb={1}>
                  <PersonName uid={studentId} />
                  {!isEditing && (
                    <Button size="xs" variant="ghost" onClick={() => setEditingStudentId(studentId)}>
                      Edit
                    </Button>
                  )}
                </HStack>
                {isEditing ? (
                  <VStack align="stretch" gap={2}>
                    <HStack align="center" gap={2} flexWrap="wrap">
                      <Text fontSize="sm">Extra points:</Text>
                      <ReportBlock>
                        <input
                          type="number"
                          step="any"
                          value={perStudentTweakDrafts[studentId] ?? ""}
                          onChange={(e) =>
                            setPerStudentTweakDrafts((prev) => ({ ...prev, [studentId]: e.target.value }))
                          }
                          style={{
                            width: "100px",
                            padding: "4px 8px",
                            border: "1px solid #ccc",
                            borderRadius: "4px",
                            fontSize: "14px"
                          }}
                          aria-label={`Extra tweak points for this student`}
                        />
                      </ReportBlock>
                      <Button
                        size="sm"
                        variant="surface"
                        onClick={() => void saveStudentTweak(studentId)}
                        loading={isSaving}
                      >
                        Save
                      </Button>
                      <Button
                        size="sm"
                        variant="ghost"
                        onClick={() => {
                          setPerStudentTweakDrafts((prev) => ({
                            ...prev,
                            [studentId]: savedT !== undefined ? String(savedT) : ""
                          }));
                          setPerStudentNoteDrafts((prev) => ({ ...prev, [studentId]: savedN ?? "" }));
                          setEditingStudentId(null);
                          setError(null);
                        }}
                        disabled={isSaving}
                      >
                        Cancel
                      </Button>
                    </HStack>
                    <Box>
                      <Text fontSize="xs" color="text.muted" mb={1}>
                        Note (optional)
                      </Text>
                      <ReportBlock>
                        <Textarea
                          size="sm"
                          rows={2}
                          value={perStudentNoteDrafts[studentId] ?? ""}
                          onChange={(e) =>
                            setPerStudentNoteDrafts((prev) => ({ ...prev, [studentId]: e.target.value }))
                          }
                          placeholder="Reason for this student-only adjustment"
                        />
                      </ReportBlock>
                    </Box>
                  </VStack>
                ) : (
                  <VStack align="stretch" gap={0}>
                    <Text fontSize="sm">
                      Extra tweak: <ReportBlock>{savedT !== undefined ? savedT : "—"}</ReportBlock>
                    </Text>
                    {savedN && (
                      <Text fontSize="xs" color="text.muted">
                        Note: <ReportBlock>{savedN}</ReportBlock>
                      </Text>
                    )}
                  </VStack>
                )}
              </Box>
            );
          })}
        </VStack>
        {error && (
          <Text color="red.500" fontSize="sm" mt={2}>
            {error}
          </Text>
        )}
      </Box>
    );
  }

  if (isEditingShared) {
    return (
      <Box mt={2} mb={2}>
        <Text fontWeight="semibold" fontSize="sm" mb={2}>
          Score tweak
        </Text>
        <VStack align="stretch" gap={2}>
          <HStack align="center" gap={2} flexWrap="wrap">
            <Text fontSize="sm">Points:</Text>
            <ReportBlock>
              <input
                type="number"
                step="any"
                value={tweakValue ?? ""}
                onChange={handleTweakChange}
                onKeyDown={handleSharedKeyDown}
                autoFocus
                style={{
                  width: "100px",
                  padding: "4px 8px",
                  border: "1px solid #ccc",
                  borderRadius: "4px",
                  fontSize: "14px"
                }}
                aria-label="Tweak score"
              />
            </ReportBlock>
            <Button size="sm" variant="surface" onClick={() => void saveSharedTweak()} loading={isSaving}>
              Save
            </Button>
            <Button size="sm" variant="ghost" onClick={cancelSharedEdit} disabled={isSaving}>
              Cancel
            </Button>
          </HStack>
          <Box>
            <Text fontSize="xs" color="text.muted" mb={1}>
              Note (optional, staff-visible)
            </Text>
            <ReportBlock>
              <Textarea
                size="sm"
                rows={3}
                value={tweakNoteDraft}
                onChange={(e) => setTweakNoteDraft(e.target.value)}
                placeholder="Why this tweak? Who should know?"
              />
            </ReportBlock>
          </Box>
        </VStack>
        {error && (
          <Text color="red.500" fontSize="sm" mt={1}>
            {error}
          </Text>
        )}
      </Box>
    );
  }

  return (
    <Box mt={2} mb={2}>
      <Text fontWeight="semibold" fontSize="sm" mb={1}>
        Score tweak
      </Text>
      <HStack align="center" gap={2} flexWrap="wrap">
        <Text fontSize="sm">Points:</Text>
        {review.tweak !== null && review.tweak !== undefined && review.tweak !== 0 ? (
          <ReportBlock>
            <Text
              as="span"
              cursor="pointer"
              color="blue.500"
              textDecoration="underline"
              onClick={() => setIsEditingShared(true)}
              aria-label="Click to edit tweak"
            >
              {review.tweak}
            </Text>
          </ReportBlock>
        ) : (
          <Text
            as="span"
            cursor="pointer"
            color="gray.500"
            fontStyle="italic"
            onClick={() => setIsEditingShared(true)}
            aria-label="Click to add tweak"
          >
            Click to add tweak
          </Text>
        )}
      </HStack>
      {sharedNote && (
        <Text fontSize="xs" color="text.muted" mt={1}>
          Note: <ReportBlock>{sharedNote}</ReportBlock>
        </Text>
      )}
      <Button size="xs" variant="outline" mt={1} onClick={() => setIsEditingShared(true)}>
        Edit tweak / note
      </Button>
      {error && (
        <Text color="red.500" fontSize="sm" mt={1}>
          {error}
        </Text>
      )}
    </Box>
  );
}
// Select query for full submission data with grader results, test outputs, and files
const FULL_SUBMISSION_SELECT =
  "*, grader_results!grader_results_submission_id_fkey(*, grader_result_tests(*, grader_result_test_output(*)), grader_result_output(*)), submission_reviews!submissions_grading_review_id_fkey(*), repository_check_runs!submissions_repository_check_run_id_fkey(commit_message), submission_files(name, contents, is_binary, file_size, mime_type, storage_key)";

// Type that matches the FULL_SUBMISSION_SELECT query result
type FullSubmissionQueryResult = GetResult<
  Database["public"],
  Database["public"]["Tables"]["submissions"]["Row"],
  "submissions",
  Database["public"]["Tables"]["submissions"]["Relationships"],
  "*, grader_results!grader_results_submission_id_fkey(*, grader_result_tests(*, grader_result_test_output(*)), grader_result_output(*)), submission_reviews!submissions_grading_review_id_fkey(*), repository_check_runs!submissions_repository_check_run_id_fkey(commit_message), submission_files(name, contents, is_binary, file_size, mime_type, storage_key)"
>;

// Use Omit to avoid implying assignments/workflow_run_error are populated (they aren't in our query)
type FullSubmissionData = FullSubmissionQueryResult;

function generateSubmissionMarkdown(
  submissions: FullSubmissionData[],
  assignmentTitle: string,
  studentName: string,
  groupName?: string,
  repoHost?: string
): string {
  const lines: string[] = [];

  // Header
  lines.push(`# Submission Export: ${assignmentTitle}`);
  lines.push("");
  lines.push(`**Student/Group:** ${groupName ? `${groupName} (Group)` : studentName}`);
  lines.push(`**Export Date:** ${format(new Date(), "MMMM d, yyyy 'at' h:mm a")}`);
  lines.push(`**Total Submissions:** ${submissions.length}`);
  lines.push("");
  lines.push("---");
  lines.push("");

  // Sort submissions by ordinal (most recent first)
  const sortedSubmissions = [...submissions].sort((a, b) => (b.ordinal ?? 0) - (a.ordinal ?? 0));

  // Create a map of files by submission ordinal for diff generation
  const filesByOrdinal = new Map<number, Map<string, string | null>>();
  for (const sub of sortedSubmissions) {
    const fileMap = new Map<string, string | null>();
    if (sub.submission_files) {
      for (const file of sub.submission_files) {
        fileMap.set(file.name, file.contents);
      }
    }
    filesByOrdinal.set(sub.ordinal ?? 0, fileMap);
  }

  for (let i = 0; i < sortedSubmissions.length; i++) {
    const sub = sortedSubmissions[i];
    const prevSub = sortedSubmissions[i + 1]; // Previous submission (older)
    lines.push(`## Submission #${sub.ordinal}${sub.is_active ? " (Active)" : ""}`);
    lines.push("");

    // Metadata
    lines.push("### Metadata");
    lines.push("");
    lines.push(
      `- **Submitted:** ${sub.created_at ? format(new Date(sub.created_at), "MMMM d, yyyy 'at' h:mm:ss a") : "Unknown"}`
    );
    // No-repo (upload / manual) submissions have null sha/repository — emit the
    // submission origin instead of bogus `null` commit/link fields.
    if (sub.sha && sub.repository) {
      lines.push(`- **Commit:** \`${sub.sha}\``);
      lines.push(`- **Commit Message:** ${sub.repository_check_runs?.commit_message || "No message"}`);
      const commitUrl = repoWebUrl(repoHost, sub.repository, `/commit/${sub.sha}`);
      if (commitUrl) lines.push(`- **Repository Link:** [View Commit](${commitUrl})`);
    } else {
      lines.push(`- **Submitted via:** ${sub.submitted_via === "manual" ? "Manual (instructor)" : "File upload"}`);
    }
    lines.push(
      `- **Status:** ${sub.is_active ? "Active (will be graded)" : sub.is_not_graded ? "Not for grading" : "Historical"}`
    );
    lines.push("");

    // Grader Results
    if (sub.grader_results) {
      const gr = sub.grader_results;
      lines.push("### Autograder Results");
      lines.push("");
      lines.push(`- **Score:** ${gr.score}/${gr.max_score}`);
      lines.push(`- **Lint Passed:** ${gr.lint_passed ? "Yes" : "No"}`);
      if (gr.execution_time) {
        lines.push(`- **Execution Time:** ${gr.execution_time}ms`);
      }
      lines.push("");

      // Lint Output
      if (gr.lint_output && gr.lint_output !== "Gradle build failed") {
        lines.push("#### Lint Output");
        lines.push("");
        lines.push("```");
        lines.push(gr.lint_output);
        lines.push("```");
        lines.push("");
      }

      // Grader Output (visible and hidden)
      if (gr.grader_result_output && gr.grader_result_output.length > 0) {
        lines.push("#### Grader Output");
        lines.push("");
        for (const output of gr.grader_result_output) {
          const visibility = output.visibility === "visible" ? "Student Visible" : "Instructor Only";
          lines.push(`##### ${visibility} Output`);
          lines.push("");
          if (output.format === "markdown") {
            lines.push(output.output || "No output");
          } else {
            lines.push("```");
            lines.push(output.output || "No output");
            lines.push("```");
          }
          lines.push("");
        }
      }

      // Test Results
      if (gr.grader_result_tests && gr.grader_result_tests.length > 0) {
        lines.push("#### Test Results");
        lines.push("");

        // Summary table
        lines.push("| Status | Test Name | Score |");
        lines.push("|--------|-----------|-------|");
        for (const test of gr.grader_result_tests) {
          // 0/0 tests are informational, not passed/failed
          const status = test.max_score === 0 ? "ℹ️" : test.score === test.max_score ? "✅" : "❌";
          lines.push(`| ${status} | ${test.name} | ${test.score}/${test.max_score} |`);
        }
        lines.push("");

        // Detailed test output
        lines.push("#### Detailed Test Output");
        lines.push("");
        for (const test of gr.grader_result_tests) {
          // 0/0 tests are informational, not passed/failed
          const status = test.max_score === 0 ? "ℹ️ INFO" : test.score === test.max_score ? "✅ PASSED" : "❌ FAILED";
          lines.push(`##### ${test.name} (${status})`);
          lines.push("");
          lines.push(`**Score:** ${test.score}/${test.max_score}`);
          if (test.part) {
            lines.push(`**Part:** ${test.part}`);
          }
          lines.push("");

          // Student-visible output
          if (test.output) {
            lines.push("**Student Output:**");
            lines.push("");
            if (test.output_format === "markdown") {
              lines.push(test.output);
            } else {
              lines.push("```");
              lines.push(test.output);
              lines.push("```");
            }
            lines.push("");
          }

          // Instructor-only test output
          if (test.grader_result_test_output && test.grader_result_test_output.length > 0) {
            for (const testOutput of test.grader_result_test_output) {
              lines.push("**Instructor-Only Output:**");
              lines.push("");
              if (testOutput.output_format === "markdown") {
                lines.push(testOutput.output || "No output");
              } else {
                lines.push("```");
                lines.push(testOutput.output || "No output");
                lines.push("```");
              }
              lines.push("");
            }
          }

          // LLM hint data if present
          const extraData = test.extra_data as GraderResultTestExtraData | null;
          if (extraData?.llm?.result) {
            lines.push("**Feedbot Response:**");
            lines.push("");
            lines.push(extraData.llm.result);
            lines.push("");
          }
        }
      }
    } else {
      lines.push("### Autograder Results");
      lines.push("");
      lines.push("*Autograder has not completed or no results available.*");
      lines.push("");
    }

    // Submission Review (if exists)
    if (sub.submission_reviews) {
      const review = sub.submission_reviews;
      lines.push("### Grading Review");
      lines.push("");
      lines.push(
        ...formatGradingReviewScoreLines({
          total_score: review.total_score,
          per_student_grading_totals: review.per_student_grading_totals,
          individual_scores: review.individual_scores
        })
      );
      lines.push(`- **Released:** ${review.released ? "Yes" : "No"}`);
      if (review.completed_at) {
        lines.push(`- **Completed:** ${format(new Date(review.completed_at), "MMMM d, yyyy 'at' h:mm a")}`);
      }
      if (review.tweak != null) {
        lines.push(`- **Score Tweak:** ${review.tweak}`);
      }
      const twNote = typeof review.tweak_note === "string" ? review.tweak_note.trim() : "";
      if (twNote) {
        lines.push(`- **Tweak note:** ${twNote}`);
      }
      const pst = review.per_student_tweaks as Record<string, unknown> | null | undefined;
      const psn = review.per_student_tweak_notes as Record<string, unknown> | null | undefined;
      if (pst && typeof pst === "object" && Object.keys(pst).length > 0) {
        lines.push("- **Per-student tweaks:**");
        for (const [pid, val] of Object.entries(pst)) {
          const num = typeof val === "number" ? val : Number(val);
          const note =
            psn && typeof psn === "object" && typeof psn[pid] === "string" ? (psn[pid] as string).trim() : "";
          lines.push(`  - ${pid}: ${Number.isFinite(num) ? num : val}${note ? ` (${note})` : ""}`);
        }
      }
      lines.push("");
    }

    // Diff from previous submission
    if (prevSub) {
      const currentFiles = filesByOrdinal.get(sub.ordinal ?? 0) || new Map();
      const prevFiles = filesByOrdinal.get(prevSub.ordinal ?? 0) || new Map();

      // Collect all file names from both submissions
      const allFileNames = new Set([...currentFiles.keys(), ...prevFiles.keys()]);

      if (allFileNames.size > 0) {
        lines.push(`### Changes from Submission #${prevSub.ordinal}`);
        lines.push("");

        for (const fileName of Array.from(allFileNames).sort()) {
          const currentContent = currentFiles.get(fileName);
          const prevContent = prevFiles.get(fileName);

          // Skip if both are undefined (shouldn't happen, but safety check)
          if (currentContent === undefined && prevContent === undefined) continue;

          // Determine change type
          let changeType = "";
          if (prevContent === undefined) {
            changeType = " (new file)";
          } else if (currentContent === undefined) {
            changeType = " (deleted)";
          } else if (currentContent === prevContent) {
            continue; // Skip unchanged files
          }

          lines.push(`#### \`${fileName}\`${changeType}`);
          lines.push("");
          lines.push("```diff");
          lines.push(generateSimpleDiff(prevContent ?? null, currentContent ?? null));
          lines.push("```");
          lines.push("");
        }
      }
    } else if (sub.submission_files && sub.submission_files.length > 0) {
      // First submission - just list the files
      lines.push("### Files (Initial Submission)");
      lines.push("");
      for (const file of sub.submission_files) {
        lines.push(`- \`${file.name}\``);
      }
      lines.push("");
    }

    lines.push("---");
    lines.push("");
  }

  return lines.join("\n");
}

function ExportSubmissionMetadataButton({ submission }: { submission: SubmissionWithGraderResultsAndFiles }) {
  const repoHost = useRepoWebHost(useAssignmentController().assignment.git_provider);
  const [isExporting, setIsExporting] = useState(false);
  const { assignment } = useAssignmentController();
  const supabase = useMemo(() => createClient(), []);
  const isInstructor = useIsInstructor();

  // Get student/group info
  const submitterProfile = useUserProfile(submission.profile_id);
  const assignmentGroupWithMembers = useAssignmentGroupWithMembers({
    assignment_group_id: submission.assignment_group_id
  });

  const handleExport = useCallback(async () => {
    // Server-side security: RLS policies on submissions, grader_results, and submission_files
    // enforce instructor-only access. This UI check provides defense-in-depth.
    if (!isInstructor) {
      toaster.error({ title: "Access denied", description: "Only instructors can export submission metadata" });
      return;
    }

    if (!assignment) {
      toaster.error({ title: "Error", description: "Assignment not loaded" });
      return;
    }

    setIsExporting(true);
    try {
      // Fetch all submissions with full grader data
      // RLS policies ensure only instructors can SELECT from submissions, grader_results, and submission_files
      let query = supabase
        .from("submissions")
        .select(FULL_SUBMISSION_SELECT)
        .eq("assignment_id", submission.assignment_id);

      if (submission.assignment_group_id) {
        query = query.eq("assignment_group_id", submission.assignment_group_id);
      } else if (submission.profile_id) {
        query = query.eq("profile_id", submission.profile_id);
      } else {
        setIsExporting(false);
        toaster.error({ title: "Error", description: "No profile or group ID found for submission" });
        return;
      }

      const { data: submissions, error } = await query.order("ordinal", { ascending: false });

      if (error) {
        throw new Error(`Failed to fetch submissions: ${error.message}`);
      }

      if (!submissions || submissions.length === 0) {
        setIsExporting(false);
        toaster.error({ title: "No submissions found", description: "Could not find any submissions to export" });
        return;
      }

      // Generate student/group name
      let studentName = submitterProfile?.name || "Unknown Student";
      let groupName: string | undefined;

      if (assignmentGroupWithMembers) {
        groupName = assignmentGroupWithMembers.name || "Unnamed Group";
        // Group member names are just profile IDs in assignmentGroupsWithMembers, use the group name
        studentName = groupName;
      }

      // Generate the markdown
      const markdown = generateSubmissionMarkdown(
        submissions as FullSubmissionData[],
        assignment.title || "Untitled Assignment",
        studentName,
        groupName,
        repoHost
      );

      // Create and download the file
      const blob = new Blob([markdown], { type: "text/markdown" });
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;

      // Generate filename
      const safeStudentName = (groupName || submitterProfile?.name || "student").replace(/[^a-zA-Z0-9]/g, "_");
      const safeAssignmentName = (assignment.slug || assignment.title || "assignment").replace(/[^a-zA-Z0-9]/g, "_");
      a.download = `submission_export_${safeAssignmentName}_${safeStudentName}_${format(new Date(), "yyyy-MM-dd")}.md`;

      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      URL.revokeObjectURL(url);

      toaster.success({
        title: "Export complete",
        description: `Exported ${submissions.length} submission(s) to markdown`
      });
    } catch (err) {
      const errorId = Sentry.captureException(err);
      toaster.error({
        title: "Export failed",
        description: `Failed to export submissions. Error ID: ${errorId}`
      });
    } finally {
      setIsExporting(false);
    }
  }, [assignment, submission, supabase, submitterProfile, assignmentGroupWithMembers, isInstructor, repoHost]);

  return (
    <Tooltip content="Export all submission history, grader results, and diffs to markdown">
      <Button
        variant="ghost"
        size="sm"
        onClick={handleExport}
        loading={isExporting}
        data-testid="export-submission-metadata"
        aria-label="Export All Metadata"
      >
        <Icon as={FaFileExport} />
      </Button>
    </Tooltip>
  );
}

function SubmissionHistoryContents({ submission }: { submission: SubmissionWithGraderResultsAndFiles }) {
  const { private_profile_id, isReadOnly } = useClassProfiles();
  const groupOrProfileFilter: CrudFilter = submission.assignment_group_id
    ? {
        field: "assignment_group_id",
        operator: "eq",
        value: submission.assignment_group_id
      }
    : {
        field: "profile_id",
        operator: "eq",
        value: submission.profile_id
      };
  const invalidate = useInvalidate();
  const { assignment } = useAssignmentController();
  const { data, isLoading } = useList<SubmissionWithGraderResultsAndReview>({
    resource: "submissions",
    meta: {
      select:
        "*, grader_results!grader_results_submission_id_fkey(*), submission_reviews!submissions_grading_review_id_fkey(*)"
    },
    filters: [
      {
        field: "assignment_id",
        operator: "eq",
        value: submission.assignment_id
      },
      groupOrProfileFilter
    ],
    sorters: [
      {
        field: "created_at",
        order: "desc"
      }
    ],
    pagination: {
      pageSize: 1000
    }
  });
  const courseController = useCourseController();

  // Refresh the history when a submission_review changes — e.g. when grading is
  // completed on the active (or a reactivated older) submission. Issue #598: the
  // "Total Score" column reflects submission_reviews data, but the only realtime
  // listener here fires on `submissions` is_active changes, not on review
  // completion, so the manually-graded total stayed stale until a manual reload.
  // We listen on each listed submission's review channel and invalidate the list.
  const submissionIds = useMemo(() => (data?.data ?? []).map((s) => s.id), [data?.data]);
  const submissionIdsKey = submissionIds.join(",");
  useEffect(() => {
    const realtime = courseController?.classRealTimeController;
    if (!realtime || submissionIds.length === 0) return;

    const unsubscribers = submissionIds.map((id) =>
      realtime.subscribeToTableForSubmission(
        "submission_reviews",
        id,
        (message: import("@/lib/TableController").BroadcastMessage) => {
          if (message.operation === "INSERT" || message.operation === "UPDATE" || message.operation === "BULK_UPDATE") {
            invalidate({ resource: "submissions", invalidates: ["list"] });
          }
        }
      )
    );

    return () => {
      unsubscribers.forEach((unsubscribe) => unsubscribe());
    };
    // submissionIdsKey is a stable string derived from submissionIds; depending on
    // the array directly would re-subscribe on every refetch even when ids are equal.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [courseController, submissionIdsKey, invalidate]);

  const router = useRouter();
  const { time_zone } = useCourse();
  const [isActivating, setIsActivating] = useState(false);
  const pathname = usePathname();
  const isGraderInterface = pathname.includes("/grade");
  const { dueDate } = useAssignmentDueDate(assignment, {
    studentPrivateProfileId: submission.profile_id || undefined,
    assignmentGroupId: submission.assignment_group_id || undefined
  });
  const isStaff = useIsGraderOrInstructor();
  const now = TZDate.tz(time_zone ?? "America/New_York").getTime();
  const disableActivationButton = Boolean(dueDate && now > dueDate.getTime() && !isStaff);
  if (isLoading) {
    return <Skeleton height="100px" />;
  }
  return (
    <>
      <Text>Submission History</Text>
      <Box
        maxHeight="400px"
        overflowY="auto"
        css={{
          "&::-webkit-scrollbar": {
            width: "8px"
          },
          "&::-webkit-scrollbar-track": {
            background: "#f1f1f1",
            borderRadius: "4px"
          },
          "&::-webkit-scrollbar-thumb": {
            background: "#888",
            borderRadius: "4px"
          },
          "&::-webkit-scrollbar-thumb:hover": {
            background: "#555"
          }
        }}
      >
        <Table.Root>
          <Table.Header>
            <Table.Row>
              <Table.ColumnHeader>#</Table.ColumnHeader>
              <Table.ColumnHeader>Date</Table.ColumnHeader>
              <Table.ColumnHeader>Auto Grader Score</Table.ColumnHeader>
              <Table.ColumnHeader>Total Score</Table.ColumnHeader>
              <Table.ColumnHeader>Actions</Table.ColumnHeader>
            </Table.Row>
          </Table.Header>
          <Table.Body>
            {data?.data.map((historical_submission) => {
              const link = isGraderInterface
                ? `/course/${historical_submission.class_id}/grade/assignments/${historical_submission.assignment_id}/submissions/${historical_submission.id}`
                : `/course/${historical_submission.class_id}/assignments/${historical_submission.assignment_id}/submissions/${historical_submission.id}`;
              return (
                <Table.Row key={historical_submission.id} bg={pathname.startsWith(link) ? "bg.emphasized" : undefined}>
                  <Table.Cell>
                    <Link href={link}>
                      {historical_submission.is_active && <ActiveSubmissionIcon />}
                      {historical_submission.ordinal}
                    </Link>
                  </Table.Cell>
                  <Table.Cell>
                    <Link href={link}>
                      {formatRelative(
                        new TZDate(
                          historical_submission.created_at || new Date().toUTCString(),
                          time_zone || "America/New_York"
                        ),
                        TZDate.tz(time_zone || "America/New_York")
                      )}
                    </Link>
                  </Table.Cell>
                  <Table.Cell>
                    <ReportBlock>
                      <Link href={link}>
                        {assignment?.repo_mode === "none" || assignment?.repo_mode === "no_submission"
                          ? "N/A"
                          : !historical_submission.grader_results
                            ? "In Progress"
                            : graderResultIndicatesFailure(historical_submission.grader_results.errors)
                              ? "Error"
                              : `${historical_submission.grader_results?.score}/${historical_submission.grader_results?.max_score}`}
                      </Link>
                    </ReportBlock>
                  </Table.Cell>
                  <Table.Cell>
                    <ReportBlock>
                      <Link href={link}>
                        {(() => {
                          // View-as-student: a real student's RLS hides unreleased reviews, so
                          // the embedded review is null and no total shows. An instructor
                          // masquerading reads it via the staff RLS path, so mirror RLS here and
                          // withhold the unreleased grade. Real staff still see it.
                          const review =
                            isReadOnly &&
                            historical_submission.submission_reviews &&
                            !historical_submission.submission_reviews.released
                              ? null
                              : historical_submission.submission_reviews;
                          return (
                            review?.completed_at &&
                            (getDisplayedGradingTotalForStudent(review, private_profile_id) ??
                              review.total_score ??
                              "—") +
                              "/" +
                              (assignment?.total_points ?? <Skeleton height="20px" />)
                          );
                        })()}
                      </Link>
                    </ReportBlock>
                  </Table.Cell>
                  <Table.Cell>
                    {historical_submission.is_active ? (
                      <>This submission is active</>
                    ) : historical_submission.is_not_graded ? (
                      <>Not for grading</>
                    ) : (
                      <Button
                        colorPalette="blue"
                        size="xs"
                        disabled={disableActivationButton}
                        loading={isActivating}
                        onClick={async () => {
                          setIsActivating(true);
                          try {
                            const supabase = createClient();
                            await activateSubmission({ submission_id: historical_submission.id }, supabase);
                            invalidate({ resource: "submissions", invalidates: ["list"] });
                            toaster.create({
                              title: "Active submission changed",
                              type: "success"
                            });
                            router.push(link);
                          } catch (error) {
                            const errorId = Sentry.captureException(error);
                            toaster.create({
                              title: "Error activating submission",
                              description: `We have recorded this error with trace ID: ${errorId}`,
                              type: "error"
                            });
                          } finally {
                            setIsActivating(false);
                          }
                        }}
                      >
                        <Icon as={FaCheckCircle} />
                        Activate
                      </Button>
                    )}
                  </Table.Cell>
                </Table.Row>
              );
            })}
          </Table.Body>
        </Table.Root>
      </Box>
    </>
  );
}
function SubmissionHistory({ submission }: { submission: SubmissionWithGraderResultsAndFiles }) {
  const invalidate = useInvalidate();
  const [hasNewSubmission, setHasNewSubmission] = useState<boolean>(false);
  const [isStaffDialogOpen, setIsStaffDialogOpen] = useState(false);
  const courseController = useCourseController();
  const isStaff = useIsGraderOrInstructor();
  const { assignment } = useAssignmentController();
  const { course_id } = useParams();
  const courseId = Number(course_id);
  // No-repo assignments have no git history; staff get the submission list
  // (with a "make active" affordance) instead, same as students.
  const noRepo = assignment?.repo_mode === "none" || assignment?.repo_mode === "no_submission";

  // TODO: Remove this once we migrate to TableController for submissions tracking
  // Listen for submission broadcasts to detect when a new active submission appears
  useEffect(() => {
    if (!courseController?.classRealTimeController) return;

    const unsubscribe = courseController.classRealTimeController.subscribe(
      { table: "submissions" },
      (message: import("@/lib/TableController").BroadcastMessage) => {
        // Check if this is a new/updated submission for the same student/group
        if (
          (message.operation === "INSERT" || message.operation === "UPDATE") &&
          message.data &&
          typeof message.data === "object" &&
          "is_active" in message.data &&
          message.data.is_active === true &&
          "id" in message.data &&
          message.data.id !== submission.id &&
          "assignment_id" in message.data &&
          message.data.assignment_id === submission.assignment_id
        ) {
          // Check if it's for the same student (individual) or group
          const isSameStudent =
            "profile_id" in message.data &&
            message.data.profile_id === submission.profile_id &&
            !message.data.assignment_group_id &&
            !submission.assignment_group_id;

          const isSameGroup =
            "assignment_group_id" in message.data &&
            message.data.assignment_group_id === submission.assignment_group_id &&
            message.data.assignment_group_id !== null;

          if (isSameStudent || isSameGroup) {
            // A new active submission appeared for this student/group
            setHasNewSubmission(true);
            // Invalidate to refetch the submission list
            invalidate({ resource: "submissions", invalidates: ["list"] });
          }
        }
      }
    );

    return () => {
      unsubscribe();
    };
  }, [
    courseController,
    submission.id,
    submission.assignment_id,
    submission.profile_id,
    submission.assignment_group_id,
    invalidate
  ]);

  if (isStaff) {
    return (
      <Dialog.Root
        open={isStaffDialogOpen}
        onOpenChange={(details) => setIsStaffDialogOpen(details.open)}
        size="cover"
        lazyMount
        unmountOnExit
      >
        <Dialog.Trigger asChild>
          <Button
            variant={hasNewSubmission ? "solid" : "outline"}
            colorPalette={hasNewSubmission ? "yellow" : "default"}
          >
            <Icon as={FaHistory} />
            {noRepo ? "Submission History" : "Commit History"}
            {hasNewSubmission && <Icon as={FaBell} />}
          </Button>
        </Dialog.Trigger>
        <Dialog.Backdrop />
        <Dialog.Positioner>
          <Dialog.Content p={3}>
            <Dialog.Header p={0}>
              <Flex justify="space-between" align="center" gap={4}>
                <Box>
                  <Dialog.Title>{noRepo ? "Submission History" : "Commit History"}</Dialog.Title>
                  {!noRepo && (
                    <Text fontSize="sm" color="fg.muted">
                      {submission.repository}
                    </Text>
                  )}
                </Box>
                <Dialog.CloseTrigger asChild>
                  <CloseButton bg="bg" size="sm" />
                </Dialog.CloseTrigger>
              </Flex>
            </Dialog.Header>
            <Dialog.Body p={0} pt={3}>
              {noRepo ? (
                <SubmissionHistoryContents submission={submission} />
              ) : submission.repository_id !== null && submission.repository !== null ? (
                <StaffCommitHistory
                  courseId={courseId}
                  assignmentId={submission.assignment_id}
                  repositoryId={submission.repository_id}
                  repositoryFullName={submission.repository}
                  profileId={submission.profile_id}
                  assignmentGroupId={submission.assignment_group_id}
                  currentSubmissionId={submission.id}
                  gitProvider={assignment.git_provider}
                />
              ) : (
                <Text fontSize="sm" color="fg.muted">
                  {submission.submitted_via === "manual"
                    ? "No commit history available for manually-graded submissions."
                    : "No commit history available for upload submissions."}
                </Text>
              )}
            </Dialog.Body>
          </Dialog.Content>
        </Dialog.Positioner>
      </Dialog.Root>
    );
  }

  return (
    <PopoverRoot lazyMount unmountOnExit>
      <PopoverTrigger asChild>
        <Button variant={hasNewSubmission ? "solid" : "outline"} colorPalette={hasNewSubmission ? "yellow" : "default"}>
          <Icon as={FaHistory} />
          Submission History
          {hasNewSubmission && <Icon as={FaBell} />}
        </Button>
      </PopoverTrigger>
      <PopoverContent minWidth={{ base: "none", md: "lg" }}>
        <PopoverArrow />
        <PopoverBody>
          <SubmissionHistoryContents submission={submission} />
        </PopoverBody>
      </PopoverContent>
    </PopoverRoot>
  );
}

function TestResults() {
  const submission = useSubmission();
  const pathname = usePathname();
  const isGraderOrInstructor = useIsGraderOrInstructor();
  const rawTestResults = submission.grader_results?.grader_result_tests;
  // Student view (including view-as) must hide tests that are flagged not-released or
  // hide_score — these are present in the row because RLS doesn't strip them, but
  // AutograderSection (the Grade tab) already applies the same filter. Use the same rule
  // here so the submission sidebar's "Automated Check Results" matches.
  const testResults = useMemo(() => {
    if (!rawTestResults) return rawTestResults;
    if (isGraderOrInstructor) return rawTestResults;
    return rawTestResults.filter((t) => {
      const extra = t.extra_data as GraderResultTestExtraData | null;
      return extra?.hide_score !== "true" && t.is_released;
    });
  }, [rawTestResults, isGraderOrInstructor]);
  const hiddenTestCount = (rawTestResults?.length ?? 0) - (testResults?.length ?? 0);
  const totalScore = testResults?.reduce((acc, test) => acc + (test.score || 0), 0);
  const totalMaxScore = testResults?.reduce((acc, test) => acc + (test.max_score || 0), 0);
  const { matches } = useErrorPinMatches(submission.id);
  const hasBuildError = submission.grader_results?.lint_output === "Gradle build failed";
  const hasRealAutograderOutput = graderResultsHasAutograderTestsOrOutput(submission.grader_results);

  if (!hasRealAutograderOutput) {
    return (
      <Box>
        <Heading as="h2" size="md" mt={2}>
          Automated Check Results
        </Heading>
        <Text fontSize="sm" color="text.muted" mt={2}>
          No automated test results for this submission. Open the Results tab to see submission status or any reported
          errors.
        </Text>
      </Box>
    );
  }

  // Get all unique error pin matches for prominent display on build errors
  const getAllMatches = () => {
    const allMatches: import("@/hooks/useErrorPinMatches").ErrorPinMatch[] = [];
    matches.forEach((matchList) => {
      allMatches.push(...matchList);
    });
    // Deduplicate by error_pin_id
    return allMatches.filter(
      (match, index, self) => index === self.findIndex((m) => m.error_pin_id === match.error_pin_id)
    );
  };

  // If there's a build error and we have error pins, show them very prominently
  if (hasBuildError) {
    const uniqueMatches = getAllMatches();
    return (
      <Box>
        <Heading as="h2" size="md" mt={2} color="fg.error">
          Build Failed
        </Heading>
        <Box mt={2} p={2} bg="bg.error" borderRadius="md" border="1px solid" borderColor="border.error">
          <Text fontSize="sm" color="fg.error">
            The autograder failed to build your code. Check the Results tab for details.
          </Text>
        </Box>
        {/* Show error pins very prominently for build errors */}
        {uniqueMatches.length > 0 && (
          <Box
            mt={3}
            p={3}
            bg="blue.50"
            borderRadius="md"
            border="2px solid"
            borderColor="blue.400"
            _dark={{ bg: "blue.900", borderColor: "blue.500" }}
          >
            <HStack gap={2} align="flex-start">
              <Icon as={FaInfo} color="blue.500" mt={0.5} />
              <Box flex="1">
                <Text fontWeight="bold" fontSize="sm" color="blue.700" _dark={{ color: "blue.200" }} mb={1}>
                  Troubleshooting Help
                </Text>
                <Text fontSize="xs" color="blue.600" _dark={{ color: "blue.300" }} mb={2}>
                  Your error matches common issues:
                </Text>
                <ErrorPinCallout matches={uniqueMatches} linksOnly />
              </Box>
            </HStack>
          </Box>
        )}
      </Box>
    );
  }

  return (
    <Box>
      <Heading as="h2" size="md" mt={2}>
        Automated Check Results (
        <ReportBlock>
          {totalScore}/{totalMaxScore}
        </ReportBlock>
        )
      </Heading>
      {testResults?.map((test) => {
        let icon;
        const extraData = test.extra_data as GraderResultTestExtraData;
        if (extraData?.llm?.prompt || extraData?.llm?.result) {
          icon = <Icon as={FaRobot} />;
        } else if (extraData?.icon && iconMap[extraData.icon]) {
          icon = <Icon as={iconMap[extraData.icon]} />;
        } else if (test.score === 0 && test.max_score === 0) {
          icon = <Icon as={FaInfo} color="fg.info" />;
        } else if (test.score == test.max_score) {
          icon = <Icon as={FaCheckCircle} color="fg.success" />;
        } else {
          icon = <Icon as={FaTimesCircle} color="fg.error" />;
        }
        const showScore = extraData?.hide_score !== "true" && test.max_score !== 0;
        const testMatches = matches.get(test.id) || [];
        return (
          <Box key={test.id} border="1px solid" borderColor="border.emphasized" borderRadius="md" p={2} mt={2} w="100%">
            {icon}
            {/* display=inline keeps the check name on the icon's line. The heading now wraps the
                link (rather than the reverse) for correct semantics, but an h3 is block-level, so
                without this it starts a new line — Chakra's Link is inline-flex, which is why the
                old link-wrapping-heading markup sat inline. */}
            <Heading as="h3" size="sm" display="inline">
              <Link href={linkToSubPage(pathname, "results") + `#test-${test.id}`}>
                {test.name} {showScore ? <ReportBlock>{test.score + "/" + test.max_score}</ReportBlock> : ""}
              </Link>
            </Heading>
            {testMatches.length > 0 && <ErrorPinCallout matches={testMatches} />}
          </Box>
        );
      })}
      {hiddenTestCount > 0 && (
        <Text fontSize="xs" color="text.muted" mt={2}>
          {hiddenTestCount} hidden test{hiddenTestCount === 1 ? "" : "s"} not yet released.
        </Text>
      )}
      {/* Show matches for submission-level (no specific test) */}
      {matches.has(null) && matches.get(null)!.length > 0 && (
        <Box mt={2}>
          <ErrorPinCallout matches={matches.get(null)!} />
        </Box>
      )}
    </Box>
  );
}
function ReviewStats() {
  const submission = useSubmission();
  const reviewId = submission.grading_review_id;
  if (!reviewId) {
    throw new Error("No grading review ID found");
  }
  const review = useSubmissionReviewOrGradingReview(reviewId);
  const { checked_by, completed_by, checked_at, completed_at } = review || {};
  const allRubricInstances = useRubricCriteriaInstances({
    review_id: review?.id,
    rubric_id: review?.rubric_id
  });
  const allGraders = new Set<string>();
  for (const instance of allRubricInstances) {
    allGraders.add(instance.author);
  }
  if (completed_by) {
    allGraders.delete(completed_by);
  }
  if (checked_by) {
    allGraders.delete(checked_by);
  }
  const mostRecentCreationOrEdit = allRubricInstances.reduce((acc, instance) => {
    return Math.max(acc, Date.parse(instance.created_at), Date.parse(instance.edited_at || ""));
  }, 0);
  const mostRecentGrader = allRubricInstances.find(
    (instance) => Date.parse(instance.created_at) === mostRecentCreationOrEdit
  )?.author;
  // #1010: releasing and unreleasing a review follows release_grades.
  const canReleaseGrades = useCapability("release_grades");
  if (!review) {
    return <Skeleton height="20px" />;
  }
  return (
    <DataListRoot orientation="horizontal">
      {canReleaseGrades && (
        <DataListItem
          label="Released to student"
          value={
            <HStack>
              {review.released ? "Yes" : "No"} <ReleaseOrUnreleaseReviewButton submissionReviewId={review.id} />
            </HStack>
          }
        />
      )}
      {!canReleaseGrades && <DataListItem label="Released to student" value={review.released ? "Yes" : "No"} />}
      {completed_by && <DataListItem label="Completed by" value={<PersonName size="2xs" uid={completed_by} />} />}
      {completed_at && (
        <DataListItem
          label="Completed at"
          value={
            <Text as="span" data-visual-test="transparent" data-visual-placeholder="relative-time">
              {formatRelative(completed_at, new Date())}
            </Text>
          }
        />
      )}
      {checked_by && <DataListItem label="Checked by" value={<PersonName size="2xs" uid={checked_by} />} />}
      {checked_at && (
        <DataListItem
          label="Checked at"
          value={
            <Text as="span" data-visual-test="transparent" data-visual-placeholder="relative-time">
              {formatRelative(checked_at, new Date())}
            </Text>
          }
        />
      )}
      {mostRecentGrader && (
        <DataListItem label="Last updated by" value={<PersonName size="2xs" uid={mostRecentGrader} />} />
      )}
      {allGraders.size > 0 && (
        <DataListItem
          label="Other graders"
          value={Array.from(allGraders).map((grader) => (
            <PersonName size="2xs" key={grader} uid={grader} />
          ))}
        />
      )}
    </DataListRoot>
  );
}
function ReleaseOrUnreleaseReviewButton({ submissionReviewId }: { submissionReviewId: number }) {
  const review = useSubmissionReview(submissionReviewId);
  const submissionController = useSubmissionController();
  const { course_id, assignment_id } = useParams();
  const router = useRouter();
  const [updatingReview, setUpdatingReview] = useState(false);
  const [isReleaseIncompleteWarningOpen, setIsReleaseIncompleteWarningOpen] = useState(false);

  const releaseReview = useCallback(async () => {
    setUpdatingReview(true);
    try {
      await submissionController.submission_reviews.update(submissionReviewId, { released: true });
      toaster.create({
        title: "Review released",
        type: "success"
      });
    } catch (error) {
      const errorId = Sentry.captureException(error);
      toaster.create({
        title: "Error releasing review",
        description: `Failed to release the review. Please try again. We have recorded this error with trace ID: ${errorId}`,
        type: "error"
      });
    } finally {
      setUpdatingReview(false);
    }
  }, [submissionController.submission_reviews, submissionReviewId]);

  if (review?.released) {
    return (
      <Button
        size="xs"
        variant="outline"
        colorPalette="red"
        loading={updatingReview}
        onClick={async () => {
          setUpdatingReview(true);
          try {
            await submissionController.submission_reviews.update(submissionReviewId, { released: false });
            toaster.create({
              title: "Review unreleased",
              type: "success"
            });
          } catch (error) {
            const errorId = Sentry.captureException(error);
            toaster.create({
              title: "Error unreleasing review",
              description: `Failed to unrelease the review. Please try again. We have recorded this error with trace ID: ${errorId}`,
              type: "error"
            });
          } finally {
            setUpdatingReview(false);
          }
        }}
      >
        Unrelease
      </Button>
    );
  } else {
    return (
      <>
        <Button
          size="xs"
          variant="outline"
          colorPalette="green"
          loading={updatingReview}
          onClick={async () => {
            if (!review?.completed_at) {
              setIsReleaseIncompleteWarningOpen(true);
              return;
            }
            await releaseReview();
          }}
        >
          Release
        </Button>
        <Dialog.Root
          open={isReleaseIncompleteWarningOpen}
          onOpenChange={(e) => setIsReleaseIncompleteWarningOpen(e.open)}
          placement="center"
        >
          <Dialog.Backdrop />
          <Dialog.Positioner>
            <Dialog.Content>
              <Dialog.Header>
                <Dialog.Title>This review is incomplete</Dialog.Title>
              </Dialog.Header>
              <Dialog.Body>
                <Text>
                  This grading review is not marked complete yet. Releasing now will still publish it to students.
                </Text>
              </Dialog.Body>
              <Dialog.Footer flexDirection={{ base: "column", md: "row" }} alignItems="stretch">
                <Dialog.ActionTrigger asChild>
                  <Button variant="ghost" w={{ base: "100%", md: "auto" }}>
                    Cancel
                  </Button>
                </Dialog.ActionTrigger>
                <Button
                  variant="outline"
                  w={{ base: "100%", md: "auto" }}
                  whiteSpace="normal"
                  h="auto"
                  onClick={() => {
                    setIsReleaseIncompleteWarningOpen(false);
                    router.push(
                      `/course/${course_id}/manage/assignments/${assignment_id}?grading_complete=incomplete`,
                      { scroll: false }
                    );
                  }}
                >
                  Review
                </Button>
                <Button
                  colorPalette="green"
                  w={{ base: "100%", md: "auto" }}
                  loading={updatingReview}
                  onClick={async () => {
                    await releaseReview();
                    setIsReleaseIncompleteWarningOpen(false);
                  }}
                >
                  Continue anyway
                </Button>
              </Dialog.Footer>
            </Dialog.Content>
          </Dialog.Positioner>
        </Dialog.Root>
      </>
    );
  }
}
function ReviewActions() {
  const submission = useSubmission();
  const reviewId = submission.grading_review_id;
  if (!reviewId) {
    throw new Error("No grading review ID found");
  }
  const review = useSubmissionReviewOrGradingReview(reviewId);
  // #1010: completing a review follows grade_submissions; release_grades (instructors) may also
  // complete one whose rubric parts are assigned to others, as instructors could before.
  const canReleaseGrades = useCapability("release_grades");
  const canGradeSubmissions = useCapability("grade_submissions");

  const activeReviewAssignmentId = useActiveReviewAssignmentId();
  const activeReviewAssignment = useReviewAssignment(activeReviewAssignmentId);
  const assignedRubricParts = useReviewAssignmentRubricParts(activeReviewAssignmentId);
  // One completion control at a time. While the viewer is working an incomplete review assignment,
  // its "Complete Review Assignment" button in the toolbar is the control (completing the last
  // assignment completes the submission review in the database). This sidebar button is for staff
  // grading without an assignment, or after "View + Grade Full Rubric".
  const workingAssignedReview = Boolean(activeReviewAssignment && !activeReviewAssignment.completed_at);
  const showCompletionActions =
    !workingAssignedReview &&
    (canReleaseGrades || (assignedRubricParts.length == 0 && (canGradeSubmissions || canReleaseGrades)));
  if (!review) {
    return <Skeleton height="20px" />;
  }
  return (
    <VStack>
      <ReviewStats />
      {showCompletionActions && !review.completed_at && (
        <VStack>
          <Heading as="h2" size="md">
            Submission Review Actions
          </Heading>
          <HStack w="100%" justify="space-between">
            {!review.completed_at && <CompleteReviewButton />}
            {/* {review.completed_at && !review.checked_at && private_profile_id !== review.completed_by && (
              <Button
                variant="surface"
                loading={updatingReview}
                onClick={async () => {
                  try {
                    setUpdatingReview(true);
                    await submissionController.submission_reviews.update(review.id, {
                      checked_at: new Date().toISOString(),
                      checked_by: private_profile_id
                    });
                  } finally {
                    setUpdatingReview(false);
                  }
                }}
              >
                Mark as Checked
              </Button>
            )} */}
          </HStack>
        </VStack>
      )}
    </VStack>
  );
}
function UnGradedGradingSummary() {
  const submission = useSubmission();
  const { assignment } = useAssignmentController();
  const gradingRubric = useRubric("grading-review");
  const hasRealAutograderOutput = graderResultsHasAutograderTestsOrOutput(submission.grader_results);
  const graderResultsMaxScore = submission.grader_results?.max_score;
  const totalMaxScore = assignment.total_points;
  const isCapped = gradingRubric?.cap_score_to_assignment_points ?? false;

  return (
    <Box>
      <Heading as="h2" size="xl">
        Grading Summary
      </Heading>
      <Text color="text.muted" fontSize="sm">
        This assignment is worth a total of {totalMaxScore} points, broken down as follows:
      </Text>
      <List.Root as="ul" fontSize="sm" color="text.muted">
        {assignment.autograder_points !== null && assignment.total_points !== null && (
          <List.Item>
            <Text as="span" fontWeight="bold">
              Hand Grading:
            </Text>{" "}
            {assignment.total_points - assignment.autograder_points} points. This has not been graded yet.
          </List.Item>
        )}
        <List.Item>
          <Text as="span" fontWeight="bold">
            Automated Checks:
          </Text>{" "}
          {hasRealAutograderOutput ? (
            <>{graderResultsMaxScore} points, results shown below.</>
          ) : (
            <>
              No automated score recorded for this submission yet (the autograder may not have finished or produced
              tests). See the Results tab for status.
            </>
          )}
        </List.Item>
        {hasRealAutograderOutput &&
          !isCapped &&
          graderResultsMaxScore !== undefined &&
          totalMaxScore !== null &&
          graderResultsMaxScore > totalMaxScore && (
            <List.Item>
              <Text as="span" fontWeight="bold">
                Hidden Automated Checks:
              </Text>{" "}
              {graderResultsMaxScore - totalMaxScore} points will be awarded by automated tests that are not shown until
              after grading is complete.
            </List.Item>
          )}
        {isCapped && (
          <List.Item>
            <Text as="span" fontWeight="bold">
              Score Capping:
            </Text>{" "}
            The final score (manual + autograder) will be capped to {totalMaxScore} points maximum.
          </List.Item>
        )}
      </List.Root>
    </Box>
  );
}

function isIndividualScores(value: unknown): value is IndividualScores {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  return Object.values(value as Record<string, unknown>).every(
    (v) => typeof v === "number" || v === undefined || v === null
  );
}

function isNonEmptyPerStudentGradingTotals(value: unknown): value is IndividualScores {
  return isIndividualScores(value) && Object.keys(value as Record<string, unknown>).length > 0;
}

/** Full per-student totals (shared hand rubric + autograder + tweak + individual/assign-to-student slice). */
function PerStudentGradingTotalsDisplay({
  totals,
  individualScores,
  sharedBase,
  perStudentTweaks,
  maxPoints,
  capsToAssignmentPoints
}: {
  totals: IndividualScores;
  individualScores: IndividualScores | null;
  sharedBase: number | null | undefined;
  perStudentTweaks: unknown;
  maxPoints: number | null;
  capsToAssignmentPoints: boolean;
}) {
  const { private_profile_id } = useClassProfiles();
  const isGraderOrInstructor = useIsGraderOrInstructor();
  const courseController = useCourseController();
  const allProfiles = useTableControllerTableValues(courseController.profiles);
  const profileNamesById = useMemo(() => {
    const map = new Map<string, string>();
    for (const p of allProfiles) map.set(p.id, (p as { name?: string }).name ?? "");
    return map;
  }, [allProfiles]);
  const entries = Object.entries(totals).filter((entry): entry is [string, number] => typeof entry[1] === "number");
  if (entries.length === 0) return null;

  // Sort by user name. Profile_ids are random UUIDs that differ between test
  // runs, so sorting by id produces a different order each run. Name is the
  // only stable cross-run signal we have. Logged-in user stays first when
  // present. If any name hasn't loaded yet, hold off rendering to avoid a
  // mixed-loaded partial sort (which would show a non-deterministic order in
  // visual tests until realtime catches up).
  const allNamesLoaded = entries.every(([id]) => (profileNamesById.get(id) ?? "").length > 0);
  if (!allNamesLoaded) return null;

  entries.sort(([a], [b]) => {
    if (a === private_profile_id) return -1;
    if (b === private_profile_id) return 1;
    const nameA = profileNamesById.get(a) ?? a;
    const nameB = profileNamesById.get(b) ?? b;
    const byName = nameA.localeCompare(nameB);
    if (byName !== 0) return byName;
    return a.localeCompare(b);
  });

  const resolvedSharedBase = sharedBase != null && Number.isFinite(Number(sharedBase)) ? Number(sharedBase) : null;
  const tweakByProfile = parseProfileIdToNumberMap(perStudentTweaks);

  return (
    <Box w="100%" p={2} borderWidth="1px" borderRadius="md" borderColor="border.info" bg="bg.subtle">
      <Text fontWeight="semibold" fontSize="sm" mb={1}>
        Scores by student
      </Text>
      <Text fontSize="xs" color="text.muted" mb={2}>
        <strong>Shared</strong> is the same for everyone (whole-group rubric + autograder + shared tweak).{" "}
        <strong>Individual</strong> is that student&apos;s personal / assigned rubric slice. Any per-student tweak is
        included in <strong>Total</strong>. <strong>Total</strong> is capped to the assignment maximum when that setting
        is on.
      </Text>
      <VStack align="stretch" gap={2}>
        {entries.map(([profileId, totalScore]) => {
          const isMe = profileId === private_profile_id;
          const rawInd = individualScores?.[profileId];
          const individualNum = typeof rawInd === "number" && Number.isFinite(rawInd) ? rawInd : 0;
          const sharedNum = resolvedSharedBase != null ? resolvedSharedBase : totalScore - individualNum;
          const isCapped = isPerStudentLineCapped({
            capsToAssignmentPoints,
            line: totalScore,
            maxPoints,
            sharedBase: resolvedSharedBase,
            individual: individualNum,
            perStudentTweak: tweakByProfile[profileId] ?? 0
          });
          const totalLabel = maxPoints != null ? `${totalScore}/${maxPoints}` : String(totalScore);

          return (
            <Box
              key={profileId}
              w="100%"
              pb={2}
              borderBottomWidth="1px"
              borderColor="border.muted"
              _last={{ borderBottomWidth: "0", pb: 0 }}
            >
              <HStack mb={1}>
                <PersonName uid={profileId} />
                {isMe && (
                  <Text fontSize="xs" color="fg.info" fontWeight="bold">
                    (You)
                  </Text>
                )}
              </HStack>
              <DataListRoot orientation="horizontal" size="sm">
                <DataListItem label="Shared" value={<ReportBlock>{String(sharedNum)}</ReportBlock>} />
                <DataListItem label="Individual" value={<ReportBlock>{String(individualNum)}</ReportBlock>} />
                <DataListItem
                  label="Total"
                  value={
                    <ReportBlock>
                      <Text as="span" fontWeight={isMe && !isGraderOrInstructor ? "bold" : "normal"} fontSize="sm">
                        {totalLabel}
                      </Text>
                    </ReportBlock>
                  }
                />
              </DataListRoot>
              {isCapped && (
                <Text fontSize="xs" color="text.muted" mt={1}>
                  Total capped at assignment maximum.
                </Text>
              )}
            </Box>
          );
        })}
      </VStack>
    </Box>
  );
}

function IndividualScoresDisplay({ individualScores }: { individualScores: IndividualScores }) {
  const { private_profile_id } = useClassProfiles();
  const isGraderOrInstructor = useIsGraderOrInstructor();
  const courseController = useCourseController();
  const allProfiles = useTableControllerTableValues(courseController.profiles);
  const profileNamesById = useMemo(() => {
    const map = new Map<string, string>();
    for (const p of allProfiles) map.set(p.id, (p as { name?: string }).name ?? "");
    return map;
  }, [allProfiles]);
  const entries = Object.entries(individualScores).filter((entry): entry is [string, number] => entry[1] !== undefined);
  if (entries.length === 0) return null;

  // Sort by user name (logged-in user first when present). See sort comment in
  // PerStudentGradingTotalsDisplay above — profile_ids are non-deterministic
  // across test runs, names are the only stable cross-run signal. Hold off on
  // rendering until every entry's name has loaded so a partially-loaded sort
  // doesn't show a non-deterministic mixed order.
  const allNamesLoaded = entries.every(([id]) => (profileNamesById.get(id) ?? "").length > 0);
  if (!allNamesLoaded) return null;

  entries.sort(([a], [b]) => {
    if (a === private_profile_id) return -1;
    if (b === private_profile_id) return 1;
    const nameA = profileNamesById.get(a) ?? a;
    const nameB = profileNamesById.get(b) ?? b;
    const byName = nameA.localeCompare(nameB);
    if (byName !== 0) return byName;
    return a.localeCompare(b);
  });

  const myEntry = entries.find(([profileId]) => profileId === private_profile_id);
  const sortedEntries = isGraderOrInstructor ? entries : myEntry ? [myEntry] : [];

  if (sortedEntries.length === 0) return null;

  return (
    <Box w="100%" p={2} borderWidth="1px" borderRadius="md" borderColor="border.info" bg="bg.subtle">
      <Text fontWeight="semibold" fontSize="sm" mb={2}>
        Individual Scores
      </Text>
      <VStack align="start" gap={1}>
        {sortedEntries.map(([profileId, score]) => {
          const isMe = profileId === private_profile_id;
          return (
            <HStack key={profileId} w="100%" justifyContent="space-between">
              <HStack>
                <PersonName uid={profileId} />
                {isMe && !isGraderOrInstructor && (
                  <Text fontSize="xs" color="fg.info" fontWeight="bold">
                    (You)
                  </Text>
                )}
              </HStack>
              <ReportBlock>
                <Text fontWeight={isMe && !isGraderOrInstructor ? "bold" : "normal"} fontSize="sm">
                  {score}
                </Text>
              </ReportBlock>
            </HStack>
          );
        })}
      </VStack>
    </Box>
  );
}

function RubricView({
  inGradingShell = false,
  standalone = false
}: {
  inGradingShell?: boolean;
  /** Rendered as the only pane (no sibling content column) — drop the sidebar chrome (left
   *  border, sticky positioning, internal scroll) that only makes sense next to something. */
  standalone?: boolean;
}) {
  const submission = useSubmission();
  const isGraderOrInstructor = useIsGraderOrInstructor();
  const activeReviewAssignmentId = useActiveReviewAssignmentId();
  const scrollRootRef = useRef<HTMLDivElement>(null);

  const reviewAssignment = useReviewAssignment(activeReviewAssignmentId);
  const rubric = useRubricById(reviewAssignment?.rubric_id);
  const assignedParts = useReviewAssignmentRubricParts(activeReviewAssignmentId);
  const allParts = useRubricParts(reviewAssignment?.rubric_id);
  const rubricPartsAdvice = useMemo(() => {
    return assignedParts?.map((part) => allParts?.find((p) => p.id === part.rubric_part_id)?.name).join(", ");
  }, [assignedParts, allParts]);

  const reviewId = submission.grading_review_id;
  if (!reviewId) {
    throw new Error("No grading review ID found");
  }
  const gradingReview = useSubmissionReviewOrGradingReview(reviewId);
  const gradingRubric = useRubricById(gradingReview?.rubric_id);
  const { assignment } = useAssignmentController();

  const showPerStudentGradingTotals =
    gradingReview?.per_student_grading_totals &&
    isNonEmptyPerStudentGradingTotals(gradingReview.per_student_grading_totals);
  // An exam is graded question by question from the rubric, so it comes straight after the score
  // instead of after the tweak, release and automated check blocks, where it started below the
  // fold and a grader scrolled for every answer (#1268). Other assignments keep the order they had.
  const rubricFirst = assignment.assignment_type === "exam";

  return (
    <Box
      as="aside"
      aria-label="Grading summary"
      data-grading-summary-aside=""
      // In the grading shell the aside is the SINGLE scroll container that exactly fills its
      // fixed-height panel (the panel wrapper does not scroll). Outside the shell it keeps the
      // original sticky, viewport-tall, self-scrolling behavior inside the long-scroll page.
      position={inGradingShell || standalone ? "static" : { base: "static", lg: "sticky" }}
      top={inGradingShell || standalone ? "auto" : { base: "auto", lg: "0" }}
      borderTopWidth={standalone ? "1px" : { base: "1px", lg: "0" }}
      borderLeftWidth={standalone ? "0" : { base: "0", lg: "1px" }}
      borderColor="border.emphasized"
      padding="2"
      pb={inGradingShell ? "4" : standalone ? "4" : { base: "4", lg: "80px" }}
      height={inGradingShell ? "100%" : standalone ? "auto" : { base: "auto", lg: "100vh" }}
      overflowX="hidden"
      overflowY={inGradingShell ? "auto" : standalone ? "visible" : { base: "visible", lg: "auto" }}
      ref={scrollRootRef}
    >
      <VStack align="start" gap={2}>
        {/* Staff see every assignment on this submission (theirs, a colleague's, or none). Students
            only ever have their own self-review, so they keep the single Review Task box. */}
        {isGraderOrInstructor && <SubmissionReviewAssignments submissionId={submission.id} />}
        {!isGraderOrInstructor && reviewAssignment === undefined && activeReviewAssignmentId && (
          <Skeleton height="100px" />
        )}
        {!isGraderOrInstructor && activeReviewAssignmentId && reviewAssignment && (
          <Box mb={2} p={2} borderWidth="1px" borderRadius="md" borderColor="border.default">
            <Heading as="h2" size="md">
              Review Task: {rubric?.name} ({rubric?.review_round})
            </Heading>
            {rubricPartsAdvice && <Text fontSize="sm">Only grading rubric part(s): {rubricPartsAdvice}</Text>}
            <Text fontSize="sm">
              Assigned to:{" "}
              {reviewAssignment.assignee_profile_id ? (
                <PersonName uid={reviewAssignment.assignee_profile_id} showAvatar={false} />
              ) : (
                "N/A"
              )}
            </Text>
            <Text fontSize="sm" data-visual-test="transparent" data-visual-placeholder="review-status">
              Due:{" "}
              {reviewAssignment.due_date ? (
                <TimeZoneAwareDate date={reviewAssignment.due_date} format="MMM d, h:mm a" />
              ) : (
                "N/A"
              )}
            </Text>
            {reviewAssignment.release_date && (
              <Text fontSize="sm">
                Grading visible to student after:{" "}
                <TimeZoneAwareDate date={reviewAssignment.release_date} format="MMM d, h:mm a" />
              </Text>
            )}
          </Box>
        )}
        {!showPerStudentGradingTotals &&
          assignment.total_points !== null &&
          gradingReview &&
          gradingReview.total_score !== null &&
          gradingReview.total_score !== undefined && (
            <Heading as="h2" size="xl">
              Overall Score (
              <ReportBlock>
                {gradingReview.total_score}/{assignment.total_points}
              </ReportBlock>
              )
            </Heading>
          )}
        {showPerStudentGradingTotals && (
          <PerStudentGradingTotalsDisplay
            totals={gradingReview.per_student_grading_totals as IndividualScores}
            individualScores={
              gradingReview.individual_scores && isIndividualScores(gradingReview.individual_scores)
                ? gradingReview.individual_scores
                : null
            }
            sharedBase={gradingReview.per_student_grading_shared_base}
            perStudentTweaks={gradingReview.per_student_tweaks}
            maxPoints={assignment.total_points}
            capsToAssignmentPoints={Boolean(gradingRubric?.cap_score_to_assignment_points)}
          />
        )}
        {!showPerStudentGradingTotals &&
          gradingReview?.individual_scores &&
          isIndividualScores(gradingReview.individual_scores) && (
            <IndividualScoresDisplay individualScores={gradingReview.individual_scores} />
          )}
        {rubricFirst && <ListOfRubricsInSidebar scrollRootRef={scrollRootRef} />}
        <SubmissionReviewScoreTweak showSplitStudentTotals={Boolean(showPerStudentGradingTotals)} />
        {!activeReviewAssignmentId && !gradingReview && <UnGradedGradingSummary />}
        {isGraderOrInstructor && <ReviewActions />}
        <TestResults />
        <SubmissionRegradeRequestsPanel submissionId={submission.id} />
        {!rubricFirst && <ListOfRubricsInSidebar scrollRootRef={scrollRootRef} />}
        <Comments />
      </VStack>
    </Box>
  );
}

function Comments() {
  const comments = useSubmissionComments({}).filter((comment) => !comment.rubric_check_id);
  if (!comments || comments.length === 0) {
    return null;
  }
  return (
    <Box>
      <Heading as="h2" size="md">
        Comments
      </Heading>
      <VStack align="start" gap={2}>
        {comments.map((comment) => (
          <RubricCheckComment key={comment.id} comment_id={comment.id} comment_type="submission" />
        ))}
      </VStack>
    </Box>
  );
}

/**
 * Read-only "Required PR open" indicator for the grading view. Shown only when the assignment
 * has `require_pr_open` enabled (a configured-but-otherwise-unconsumed signal): a PR is considered
 * open when its `pr_state` is `open` or `reopened`. Purely informational — it does not affect the
 * computed grade.
 */
function RequiredPrOpenIndicator({ prState }: { prState: string | null }) {
  const isOpen = prState === "open" || prState === "reopened";
  return (
    <HStack gap={1} fontSize="sm" color={isOpen ? "fg.success" : "fg.error"}>
      <Icon as={isOpen ? FaCheckCircle : FaTimesCircle} />
      <Text>Required PR open: {isOpen ? "Yes" : "No"}</Text>
    </HStack>
  );
}

function SubmissionsLayout({ children, isStaffGradeRoute }: { children: React.ReactNode; isStaffGradeRoute: boolean }) {
  const pathname = usePathname();
  const router = useRouter();
  const searchParams = useSearchParams();
  const { course_id } = useParams();
  const submission = useSubmission();
  const hasGraderOutput = submissionHasGraderOutput(submission.grader_results);
  const explicitSubPage = getSubmissionFilesOrResultsTab(pathname);
  const gradingReviewForDefault = useSubmissionReviewOrGradingReview(submission.grading_review_id ?? undefined);
  const isGraderOrInstructor = useIsGraderOrInstructor();
  const { assignment } = useAssignmentController();
  const repoHost = useRepoWebHost(assignment.git_provider);
  const { private_profile_id: viewerProfileId } = useClassProfiles();
  // Every submission of this student (or group) with released feedback, for the banner that points
  // a student who resubmitted back at their graded submission. A group submission's profile_id can
  // be null, so group submissions are looked up by group. A student viewing their group submission
  // is also passed as themselves, so the individual submissions they made before joining the group
  // are listed too (the RPC adds only that student's individual submissions, never another
  // member's). Staff viewing a group submission have no one student to ask about, so they get the
  // group's submissions only.
  const feedbackStudentProfileId =
    submission.assignment_group_id == null ? submission.profile_id : isGraderOrInstructor ? null : viewerProfileId;
  const feedbackByAssignment = useStudentSubmissionFeedback({
    classId: submission.class_id,
    privateProfileId: feedbackStudentProfileId,
    assignmentGroupId: submission.assignment_group_id,
    assignmentId: submission.assignment_id,
    scoreProfileId: isGraderOrInstructor ? submission.profile_id : viewerProfileId
  });
  const feedbackSummary = feedbackByAssignment?.get(submission.assignment_id);
  const activeSubmission = feedbackSummary?.active;
  // No-submission assignments (graded manually, no artifact) have no files or autograder output,
  // so those tabs don't exist. The Grade tab is the only relevant one and gets the full screen.
  const isNoSubmissionAssignment = assignment.repo_mode === "no_submission";
  // Default tab: students land on the released grade summary if available; otherwise (and always
  // for graders/instructors, who grade from the rubric sidebar) autograder feedback if present,
  // else files.
  const defaultSubPage = isNoSubmissionAssignment
    ? "grade"
    : !isGraderOrInstructor && gradingReviewForDefault?.released
      ? "grade"
      : hasGraderOutput
        ? "results"
        : "files";
  // repo-analytics / checks / deployments / survey aren't returned by
  // getSubmissionFilesOrResultsTab; on those pages don't fall back to the default
  // core tab, or it would render a second highlighted tab alongside the real one.
  const isNonCoreSubPage = /\/(repo-analytics|checks|deployments|survey)(?:\/|$|\?|#)/.test(pathname);
  const activeSubPage = explicitSubPage ?? (isNonCoreSubPage ? null : defaultSubPage);
  // Survey is one of those non-core tabs, so it is never `activeSubPage`; read it off the
  // path the way Checks and Deployments do. The trailing group keeps `/surveys` elsewhere
  // in the app from matching.
  const isSurveySubPage = /\/survey(?:\/|$|\?|#)/.test(pathname);
  // No-submission assignments render the grading UI directly below (see isNoSubmissionAssignment
  // further down) regardless of the sub-route, so none of files/results/checks/etc.'s own page
  // components ever mount here to run their own redirect-to-default-tab effect. Canonicalize the
  // URL to /grade ourselves so bookmarks, the back button, and stale links (e.g. an old /files
  // bookmark, or the submission root) all settle on a URL this assignment type supports.
  // Survey is exempt: a no-submission assignment can still have a linked survey, and that page
  // needs to actually render instead of getting bounced back to /grade.
  // The staff-prefixed route (isStaffGradeRoute) has no "/grade" sub-page at all -- its whole
  // /course/[course_id]/grade/... prefix already means "you're grading", the way this same
  // component's activeSubPage/defaultSubPage fallback already renders the right content without
  // needing a URL change. Redirecting there would 404. Skip the whole effect for that route.
  // Staff grading a survey-linked no-submission assignment land on Survey instead: it shows the
  // student's answers next to the editable rubric, which is everything they need to grade. Wait for
  // the linked-survey query, or every load would bounce to /grade before the surveys arrive.
  // An explicit /grade is left alone, so a grader who chose Grade keeps it from one submission to
  // the next (navigation carries the current tab in the URL).
  const { surveys: linkedSurveys, loading: linkedSurveysLoading } = useAssignmentLinkedSurveys(assignment?.id);
  const hasLinkedSurveys = linkedSurveys.length > 0;
  const noSubmissionLandingPage = isGraderOrInstructor && hasLinkedSurveys ? "survey" : "grade";
  useEffect(() => {
    if (isStaffGradeRoute || !isNoSubmissionAssignment || explicitSubPage === "grade" || isSurveySubPage) return;
    if (linkedSurveysLoading) return;
    router.replace(linkToSubPage(pathname, noSubmissionLandingPage, searchParams));
  }, [
    isStaffGradeRoute,
    isNoSubmissionAssignment,
    explicitSubPage,
    isSurveySubPage,
    linkedSurveysLoading,
    noSubmissionLandingPage,
    pathname,
    searchParams,
    router
  ]);
  // On the Files tab on large screens, present the content + rubric as a resizable, fixed-height
  // IDE shell (panes scroll internally so the editor fills its column). Other tabs / small screens
  // keep the original long-scroll flex layout. `useStableDesktop` (not raw `useBreakpointValue`) so a
  // full-page screenshot's transient 1px viewport can't flip the layout and remount the editor.
  const isLargeScreen = useStableDesktop();
  const useGradingShell = activeSubPage === "files" && isLargeScreen;
  const submitter = useUserProfile(submission.profile_id);
  const assignmentGroupWithMembers = useAssignmentGroupWithMembers({
    assignment_group_id: submission.assignment_group_id
  });
  const isInstructor = useIsInstructor();
  // Checks/Deployments are PR-mode surfaces — only relevant when this submission
  // came from a PR (has a pr_number/pr_state) or the assignment is configured in
  // PR submission mode. Keeps these tabs off the (majority) push-mode submissions
  // rather than cluttering every submission. Mirrors how repo-analytics is gated.
  const isPrSubmission =
    submission.pr_number != null || submission.pr_state != null || assignment?.submission_mode === "pr";
  // Staff and students both get the Survey tab. RLS decides which surveys come back, and
  // the RPC behind the panel decides whose responses are in it, so there is no role gate
  // here — only "is there a survey linked to this assignment that you can see".
  const { dueDate, hoursExtended, time_zone } = useAssignmentDueDate(assignment, {
    studentPrivateProfileId: submission.profile_id || undefined,
    assignmentGroupId: submission.assignment_group_id || undefined
  });
  const safeTimeZone = time_zone || "UTC";
  const hasExtension = hoursExtended && hoursExtended > 0;
  const canStillSubmit = dueDate && isAfter(dueDate, new TZDate(new Date(), safeTimeZone));
  const isDroppedStudent = useIsDroppedStudent(submission.profile_id);
  useEffect(() => {
    if (isGraderOrInstructor) {
      document.title = `${assignment?.title} - ${submitter?.name} - Pawtograder`;
    } else if (!isGraderOrInstructor) {
      document.title = `${assignment?.title} - Submission #${submission.ordinal} - Pawtograder`;
    }
  }, [assignment, isGraderOrInstructor, submitter, submission]);
  return (
    <Flex direction="column" minW="0px">
      {isGraderOrInstructor && dueDate && (
        <Box border={hasExtension ? "1px solid" : "none"} borderColor="border.warning" p={2} borderRadius="md">
          Student&apos;s Due Date: <TimeZoneAwareDate date={dueDate} format="MMM d, h:mm a" />
          <AdjustDueDateDialog
            student_id={submission.profile_id || ""}
            group={assignmentGroupWithMembers || undefined}
            assignment={assignment}
          />
          {Boolean(hasExtension) && ` (${hoursExtended}-hour extension applied)`}
          {canStillSubmit && (
            <Alert status="warning">
              The student can still make a new submission, grading checks will not transfer. Only begin grading this
              submission if you are certain that the student will not make new submissions.
            </Alert>
          )}
        </Box>
      )}
      <SubmissionReviewToolbar />
      <Flex px={4} py={2} gap="2" alignItems="center" justify="space-between" align="center" wrap="wrap">
        <Box>
          <VStack align="flex-start">
            {/* Semantic page title (WCAG 1.3.1/2.4.6): the submission header is the page's h1 so
                screen-reader users can orient with heading navigation. Font styles pinned to the
                surrounding text so the visual layout is unchanged. */}
            <HStack gap={1} as="h1" fontSize="md" fontWeight="normal" m={0}>
              {submission.is_active && <ActiveSubmissionIcon />}
              {assignmentGroupWithMembers ? (
                <HStack gap={1} flexWrap="wrap" alignItems="baseline">
                  <HStack gap={1}>
                    Group <ReportBlock>{assignmentGroupWithMembers.name}</ReportBlock> (
                    {[...assignmentGroupWithMembers.assignment_groups_members]
                      .sort((a, b) => a.id - b.id)
                      .map((member) => (
                        <HStack key={member.id} gap={1}>
                          {isGraderOrInstructor ? (
                            <StudentSummaryTrigger
                              student_id={member.profile_id}
                              course_id={parseInt(course_id as string, 10)}
                            >
                              <PersonName uid={member.profile_id} showAvatar={false} />
                            </StudentSummaryTrigger>
                          ) : (
                            <PersonName uid={member.profile_id} showAvatar={false} />
                          )}
                        </HStack>
                      ))}
                    )
                  </HStack>
                  {assignmentGroupWithMembers.mentor_profile_id && (
                    <Text fontSize="sm" color="fg.muted">
                      Mentor: <PersonName uid={assignmentGroupWithMembers.mentor_profile_id} showAvatar={false} />
                    </Text>
                  )}
                </HStack>
              ) : (
                <>
                  {isGraderOrInstructor && submission.profile_id ? (
                    <StudentSummaryTrigger
                      student_id={submission.profile_id}
                      course_id={parseInt(course_id as string, 10)}
                    >
                      <Text>{submitter?.name}</Text>
                    </StudentSummaryTrigger>
                  ) : (
                    <Text>{submitter?.name}</Text>
                  )}{" "}
                </>
              )}
              - Submission #{submission.ordinal}
              {isDroppedStudent && (
                <Text color="fg.inverted" bg="bg.inverted">
                  (Dropped)
                </Text>
              )}
            </HStack>
            {/* Commit/download when present; timestamp always on the same row (#103b). */}
            <HStack gap={1} flexWrap="wrap">
              {submission.sha && submission.repository && (
                <>
                  <Link href={repoWebUrl(repoHost, submission.repository, `/commit/${submission.sha}`)} target="_blank">
                    Commit {submission.sha.substring(0, 7)}
                  </Link>
                  {repoHost && (
                    <Link
                      href={repoWebUrl(repoHost, submission.repository, `/archive/${submission.sha}.zip`)}
                      target="_blank"
                    >
                      (Download)
                    </Link>
                  )}
                </>
              )}
              <Tooltip content={<TimeZoneAwareDate date={submission.created_at} format="MMM d, h:mm a" />}>
                <Text color="fg.muted" data-visual-test="transparent">
                  · Submitted {formatRelative(new TZDate(submission.created_at, safeTimeZone), TZDate.tz(safeTimeZone))}
                </Text>
              </Tooltip>
            </HStack>
            {/* Read-only grading signal: when the assignment requires an open PR, surface whether
                this submission's PR is currently open. Derived entirely from already-loaded fields
                (submission.pr_state + assignment.require_pr_open) — does NOT change grade computation. */}
            {isGraderOrInstructor && assignment?.submission_mode === "pr" && assignment?.require_pr_open && (
              <RequiredPrOpenIndicator prState={submission.pr_state} />
            )}
          </VStack>
        </Box>
        {submission.is_not_graded && (
          <Box
            flexShrink={1}
            maxW="lg"
            rounded="sm"
            colorPalette="orange"
            bg="colorPalette.solid"
            color="white"
            p={2}
            textAlign="center"
            m={0}
          >
            <Heading as="h2" size="md">
              Viewing a not-for-grading submission.
            </Heading>
            <Text fontSize="xs">
              This submission was created with #NOT-GRADED in the commit message and cannot ever become active. It will
              not be graded. You can still see autograder feedback.
            </Text>
          </Box>
        )}
        {!submission.is_active && !submission.is_not_graded && (
          <Box
            rounded="sm"
            colorPalette="red"
            bg="colorPalette.solid"
            color="white"
            px={6}
            py={2}
            textAlign="center"
            m={0}
          >
            <Heading as="h2" size="md">
              Viewing a previous submission.
            </Heading>
            <Text fontSize="xs">
              Use the submission history to view or change the active submission. The active submission is the one that
              will be graded.
              {activeSubmission && activeSubmission.submissionId !== submission.id && (
                <>
                  {" "}
                  <Link
                    color="white"
                    variant="underline"
                    fontWeight="semibold"
                    href={submissionHref(
                      Number(course_id),
                      submission.assignment_id,
                      activeSubmission.submissionId,
                      isStaffGradeRoute
                    )}
                  >
                    Go to the active submission (#{activeSubmission.ordinal})
                  </Link>
                </>
              )}
            </Text>
          </Box>
        )}
        <GradedSubmissionsBanner
          summary={feedbackSummary}
          currentSubmissionId={submission.id}
          courseId={Number(course_id)}
          graderInterface={isStaffGradeRoute}
        />
        {/* Wraps so submission actions reflow at narrow/zoomed widths (WCAG 1.4.10). */}
        <HStack flexWrap="wrap">
          <AskForHelpButton />
          <SubmissionHistory submission={submission} />
          {/* Exams, quizzes and surveys are repo_mode 'none' too, but their submission is the scan,
              the quiz or the survey. An upload here would become the active submission and push the
              graded one aside (#1459), so only code assignments offer it, as on the assignment page. */}
          {assignment.repo_mode === "none" && (assignment.assignment_type ?? "code") === "code" && (
            <UploadSubmissionDialog
              assignmentId={assignment.id}
              // Staff submit on behalf of the submission's owner/group; the
              // student (viewing their own submission) submits for themselves.
              target={
                isGraderOrInstructor
                  ? submission.assignment_group_id
                    ? { assignment_group_id: submission.assignment_group_id }
                    : submission.profile_id
                      ? { profile_id: submission.profile_id }
                      : undefined
                  : undefined
              }
              triggerLabel={isGraderOrInstructor ? "Upload submission for student" : "Upload new submission"}
              helperText={
                isGraderOrInstructor
                  ? "Upload the file(s) this student submitted. They will become the student's active submission."
                  : "Upload file(s) for a new submission. This will become your active submission."
              }
              buttonLabel={isGraderOrInstructor ? "Create submission" : "Upload submission"}
              onUploaded={(id) => router.push(`/course/${course_id}/assignments/${assignment.id}/submissions/${id}`)}
            />
          )}
          {/* ExportSubmissionMetadataButton is instructor-only: UI gate + RLS policies enforce instructor-only access */}
          {isInstructor && <ExportSubmissionMetadataButton submission={submission} />}
        </HStack>
      </Flex>

      <Box
        as="nav"
        aria-label="Submission tabs"
        id="submission-tabs"
        p={0}
        m={0}
        borderBottomColor="border.emphasized"
        borderBottomWidth="2px"
        bg="bg.muted"
        display="flex"
        flexWrap="wrap"
      >
        {/* Button asChild renders ONE styled <a>: a <button> nested inside a link
            is invalid (nested-interactive) and gives keyboard users two tab stops
            per tab (WCAG 2.4.3 / 4.1.2). */}
        <Button asChild variant={activeSubPage === "grade" ? "solid" : "ghost"}>
          <NextLink
            // The staff-prefixed route has no "/grade" sub-page (see isStaffGradeRoute above) --
            // appending one 404s. That route's Grade tab is already the current page whenever it's
            // shown active, so link back to exactly where we are instead of a URL that doesn't exist.
            href={
              isStaffGradeRoute
                ? `${pathname}${searchParams.toString() ? `?${searchParams.toString()}` : ""}`
                : linkToSubPage(pathname, "grade", searchParams)
            }
            aria-current={activeSubPage === "grade" ? "page" : undefined}
          >
            <Icon as={FaCheckCircle} />
            Grade
          </NextLink>
        </Button>
        {/* No-submission assignments (graded manually, no artifact) have no files or autograder
            output, so these tabs would just be empty shells. Hide them and let Grade take the
            full screen (see #944). */}
        {!isNoSubmissionAssignment && (
          <>
            <Button asChild variant={activeSubPage === "results" ? "solid" : "ghost"}>
              <NextLink
                href={linkToSubPage(pathname, "results", searchParams)}
                aria-current={activeSubPage === "results" ? "page" : undefined}
              >
                <Icon as={FaRobot} />
                Autograder Detail
              </NextLink>
            </Button>
            <Button asChild variant={activeSubPage === "files" ? "solid" : "ghost"}>
              <NextLink
                href={linkToSubPage(pathname, "files", searchParams)}
                aria-current={activeSubPage === "files" ? "page" : undefined}
              >
                <Icon as={FaFile} />
                Files
              </NextLink>
            </Button>
          </>
        )}
        {isPrSubmission && (
          <>
            <Button asChild variant={pathname.includes("/checks") ? "solid" : "ghost"}>
              <NextLink href={linkToSubPage(pathname, "checks", searchParams)}>
                <Icon as={FaTasks} />
                Checks
              </NextLink>
            </Button>
            <Button asChild variant={pathname.includes("/deployments") ? "solid" : "ghost"}>
              <NextLink href={linkToSubPage(pathname, "deployments", searchParams)}>
                <Icon as={FaRocket} />
                Deployments
              </NextLink>
            </Button>
          </>
        )}
        {hasLinkedSurveys && (
          <Button asChild variant={isSurveySubPage ? "solid" : "ghost"}>
            <NextLink
              href={linkToSubPage(pathname, "survey", searchParams)}
              aria-current={isSurveySubPage ? "page" : undefined}
              data-testid="submission-survey-tab"
            >
              <Icon as={FaClipboardList} />
              Survey
            </NextLink>
          </Button>
        )}
        {isGraderOrInstructor && assignment.enable_repo_analytics && (
          <Button asChild variant={pathname.includes("/repo-analytics") ? "solid" : "ghost"}>
            <NextLink href={linkToSubPage(pathname, "repo-analytics", searchParams)}>
              <Icon as={FaGithub} />
              Repo Analytics
            </NextLink>
          </Button>
        )}
      </Box>
      {isNoSubmissionAssignment && !isSurveySubPage ? (
        // No-submission assignments have no files/autograder content worth rendering, and their
        // only tab (Grade) points at a read-only ledger page, not the editable rubric. Show the
        // real grading UI (RubricView) directly, full width, regardless of which sub-route the URL
        // happens to be on (stale links and bookmarks can still point at /files) --
        // that sub-route's own page component is never mounted here for this assignment type.
        // Survey is exempt (see the redirect effect above) -- it falls through to the normal
        // content + rubric layout below so the linked survey actually renders.
        <Box w="100%">
          <RubricView standalone />
        </Box>
      ) : useGradingShell ? (
        // Fixed-height, resizable content | rubric shell (Files tab, large screens). The editor column
        // (children -> FilesView) further splits into tree | code internally.
        <Box h="calc(100vh - 12rem)" minH="32rem">
          <Group orientation="horizontal" style={{ height: "100%" }}>
            <Panel minSize="40">
              <Box h="100%" minW={0} overflow="hidden" key={pathname}>
                {children}
              </Box>
            </Panel>
            <PanelSeparator>
              <Box w="6px" h="100%" bg="bg.muted" _hover={{ bg: "border.emphasized" }} cursor="col-resize" />
            </PanelSeparator>
            <Panel defaultSize="26" minSize="15" maxSize="45">
              {/* The aside (RubricView) is the single scroll container here, so the wrapper must NOT
                  also scroll — nesting two overflow:auto boxes made auto-focus/scrollIntoView fight
                  the rubric's own scroll machinery, leaving inline controls perpetually unstable. */}
              <Box h="100%" minW={0} overflow="hidden" pl={2}>
                <RubricView inGradingShell />
              </Box>
            </Panel>
          </Group>
        </Box>
      ) : (
        <Flex flexDirection={{ base: "column", lg: "row" }} wrap="wrap">
          <Box flex={{ base: "1 1 100%", lg: "1 1 0" }} minWidth={0} pr={{ base: 0, lg: 4 }} key={pathname}>
            {children}
          </Box>
          {/* The Grade tab is its own self-contained ledger — don't duplicate the grading sidebar there.
              On other tabs keep the full rubric sidebar: students rely on it to perform self-review,
              so we must NOT collapse it to applied-only here. */}
          {activeSubPage !== "grade" && (
            <Box flex={{ base: "1 1 100%", lg: "0 0 28rem" }} minWidth={0}>
              <RubricView />
            </Box>
          )}
        </Flex>
      )}
    </Flex>
  );
}

export default function SubmissionsLayoutWrapper({
  children,
  isStaffGradeRoute = false
}: {
  children: React.ReactNode;
  /** True when mounted under /course/[course_id]/grade/... (GradeLayoutClient) rather than the
   *  student-facing /course/[course_id]/assignments/... route. That tree has no "/grade" sub-page
   *  of its own (the "grade" prefix already means "you're in the grading view") -- see
   *  isStaffGradeRoute usage below. */
  isStaffGradeRoute?: boolean;
}) {
  const { submissions_id } = useParams();
  return (
    <SubmissionProvider submission_id={Number(submissions_id)}>
      <SubmissionsLayout isStaffGradeRoute={isStaffGradeRoute}>{children}</SubmissionsLayout>
    </SubmissionProvider>
  );
}
