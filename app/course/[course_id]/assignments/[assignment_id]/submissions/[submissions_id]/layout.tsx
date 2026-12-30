"use client";
import { LoadingRegion } from "@/components/ui/loading-region";
import { repoWebUrl, useRepoWebHost } from "@/hooks/useForgejoInstanceUrl";
import { Button } from "@/components/ui/button";
import { IndividualScores, SubmissionWithGraderResultsAndFiles } from "@/utils/supabase/DatabaseTypes";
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
  Text,
  Textarea,
  VisuallyHidden,
  VStack
} from "@chakra-ui/react";
import { Group, Panel, Separator as PanelSeparator } from "react-resizable-panels";
import { UnstableGetResult as GetResult } from "@supabase/postgrest-js";

import { AdjustDueDateDialog } from "@/app/course/[course_id]/manage/assignments/[assignment_id]/due-date-exceptions/page";
import { ErrorPinCallout } from "@/components/discussion/ErrorPinCallout";
import UploadSubmissionDialog from "@/components/submissions/upload-submission-dialog";
import { TimeZoneAwareDate } from "@/components/TimeZoneAwareDate";
import { DataListItem, DataListRoot } from "@/components/ui/data-list";
import Link from "@/components/ui/link";
import { GroupMembersPopover } from "@/components/submissions/group-members-popover";
import AssignmentGradingToolbar from "@/components/ui/assignment-grading-toolbar";
import { AssignmentDueDate } from "@/components/ui/assignment-due-date";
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
import { useIsSubmissionGroupArchived } from "@/hooks/useArchivedAssignmentGroups";
import { useCapability, useClassProfiles, useIsGraderOrInstructor, useIsInstructor } from "@/hooks/useClassProfiles";
import {
  useAssignmentDueDate,
  useAssignmentGroupWithMembers,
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
import { formatGradingReviewScoreLines } from "@/lib/formatGradingReviewForMarkdown";
import { isPerStudentLineCapped } from "@/lib/rubric/perStudentGradingView";
import {
  assignmentSupportsStudentResubmission,
  getNoAutograderOutputGuidance,
  submissionExpectsAutograder,
  submissionHasGitCommit,
  submissionHidesAutograderChrome
} from "@/lib/assignmentAutograder";
import { graderResultsHasAutograderTestsOrOutput, submissionHasGraderOutput } from "@/lib/submissionHasGraderOutput";
import { createClient } from "@/utils/supabase/client";
import { GraderResultTestExtraData } from "@/utils/supabase/DatabaseTypes";
import { Icon } from "@chakra-ui/react";
import { TZDate } from "@date-fns/tz";
import * as Sentry from "@sentry/nextjs";
import { format, formatRelative, isAfter } from "date-fns";
import NextLink from "next/link";
import { emptySubmissionGraderNotice, emptySubmissionKind } from "@/lib/emptySubmission";
import {
  otherFeedbackDetail,
  otherFeedbackSentence,
  SubmissionHeaderNotice,
  SubmissionNoticeChips,
  SubmissionNoticeStrip
} from "@/components/submissions/submission-header-notices";
import {
  StatusChips,
  SubmissionSwitcher,
  submissionStatusChips,
  useSubmissionHistory
} from "@/components/submissions/submission-switcher";
import SelfReviewDueDateInformation from "@/components/ui/self-review-due-date-information";
import { SubmissionLandingContext } from "@/components/submissions/submission-landing-context";
import { useStudentSubmissionFeedback } from "@/hooks/useStudentSubmissionFeedback";
import { clickReplacesLanding, isSubmissionIndexPath, submissionLandingTab } from "@/lib/submissionLanding";
import { submissionHref } from "@/lib/studentSubmissionFeedback";
import { isGradingTotalProvisional } from "@/lib/studentGradeLabels";
import { useAssignmentHasHandGrading } from "@/hooks/useAssignmentIdsWithHandGrading";
import ProvisionalTotalBadge from "@/components/grade/ProvisionalTotalBadge";
import { useParams, usePathname, useRouter, useSearchParams } from "next/navigation";
import { ElementType as ReactElementType, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { BsFileEarmarkCodeFill, BsThreeDots } from "react-icons/bs";
import {
  FaArrowLeft,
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
  linkToSubPage,
  noSubmissionLandingHref
} from "@/app/course/[course_id]/assignments/[assignment_id]/submissions/[submissions_id]/utils";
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
  const isGroupArchived = useIsSubmissionGroupArchived();
  const canEditTweaks = useCapability("release_grades") && !isGroupArchived;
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
  repoHost?: string,
  assignmentType?: string | null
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
    // Non-git (upload / manual / exam / quiz / survey) submissions either have null
    // sha/repository or synthetic placeholders (e.g. sha='exam', repository='exam-scan/<id>') —
    // emit the submission origin instead of bogus commit/link fields (#1272).
    if (sub.sha && sub.repository && submissionHasGitCommit(sub, { assignment_type: assignmentType })) {
      lines.push(`- **Commit:** \`${sub.sha}\``);
      lines.push(`- **Commit Message:** ${sub.repository_check_runs?.commit_message || "No message"}`);
      const commitUrl = repoWebUrl(repoHost, sub.repository, `/commit/${sub.sha}`);
      if (commitUrl) lines.push(`- **Repository Link:** [View Commit](${commitUrl})`);
    } else {
      const originLabel =
        assignmentType === "exam"
          ? "Scanned paper exam"
          : assignmentType === "quiz"
            ? "Quiz"
            : assignmentType === "survey"
              ? "Survey"
              : sub.submitted_via === "manual"
                ? "Manual (instructor)"
                : "File upload";
      lines.push(`- **Submitted via:** ${originLabel}`);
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
        repoHost,
        assignment.assignment_type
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

/**
 * Staff-only git commit history for a repo-backed submission. Moving between submissions (and
 * changing the active one) is the header's SubmissionSwitcher, for staff and students alike.
 */
function SubmissionHistory({ submission }: { submission: SubmissionWithGraderResultsAndFiles }) {
  const [isStaffDialogOpen, setIsStaffDialogOpen] = useState(false);
  const isStaff = useIsGraderOrInstructor();
  const { assignment } = useAssignmentController();
  const { course_id } = useParams();
  const courseId = Number(course_id);
  const noRepo =
    assignment?.repo_mode === "none" ||
    assignment?.repo_mode === "no_submission" ||
    (assignment?.assignment_type ?? "code") !== "code";
  if (!isStaff || noRepo) return null;
  return (
    <Dialog.Root
      open={isStaffDialogOpen}
      onOpenChange={(details) => setIsStaffDialogOpen(details.open)}
      size="cover"
      lazyMount
      unmountOnExit
    >
      <Dialog.Trigger asChild>
        {/* Labelled, beside the switcher: the long form of its list, every commit with metadata. */}
        <Button variant="outline" size="sm" title="Every commit to the repository, with its submission (if any)">
          <Icon as={FaHistory} aria-hidden />
          Commit History
        </Button>
      </Dialog.Trigger>
      <Dialog.Backdrop />
      <Dialog.Positioner>
        <Dialog.Content p={3}>
          <Dialog.Header p={0}>
            <Flex justify="space-between" align="center" gap={4}>
              <Box>
                <Dialog.Title>Commit History</Dialog.Title>
                <Text fontSize="sm" color="fg.muted">
                  {submission.repository}
                </Text>
              </Box>
              <Dialog.CloseTrigger asChild>
                <CloseButton bg="bg" size="sm" />
              </Dialog.CloseTrigger>
            </Flex>
          </Dialog.Header>
          <Dialog.Body p={0} pt={3}>
            {submission.repository_id !== null && submission.repository !== null ? (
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

function TestResults({
  standalone = false,
  gradeTabHref = null
}: {
  standalone?: boolean;
  gradeTabHref?: string | null;
}) {
  const submission = useSubmission();
  const { assignment } = useAssignmentController();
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
    if (submissionHidesAutograderChrome(assignment, hasRealAutograderOutput)) {
      return null;
    }
    const expectsAutograder = submissionExpectsAutograder(submission, assignment);
    const isOnResultsTab = getSubmissionFilesOrResultsTab(pathname) === "results";
    const guidance = getNoAutograderOutputGuidance({
      expectsAutograder,
      isOnResultsTab,
      isStandaloneGradeView: standalone
    });
    return (
      <Box>
        <Heading as="h2" size="md" mt={2}>
          Automated Check Results
        </Heading>
        <Text fontSize="sm" color="text.muted" mt={2}>
          {guidance.testResultsText}
          {guidance.directToGradeTab && (
            <>
              {" "}
              See the {gradeTabHref ? <Link href={gradeTabHref}>Grade tab</Link> : "Grade tab"} for rubric scores and
              comments.
            </>
          )}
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
  // #1010: releasing and unreleasing a review follows release_grades. An archived group's review
  // can't be changed at all.
  const isGroupArchived = useIsSubmissionGroupArchived();
  const canReleaseGrades = useCapability("release_grades") && !isGroupArchived;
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
function UnGradedGradingSummary({
  standalone = false,
  gradeTabHref = null
}: {
  standalone?: boolean;
  gradeTabHref?: string | null;
}) {
  const submission = useSubmission();
  const pathname = usePathname();
  const { assignment } = useAssignmentController();
  const gradingRubric = useRubric("grading-review");
  const hasRealAutograderOutput = graderResultsHasAutograderTestsOrOutput(submission.grader_results);
  const expectsAutograder = submissionExpectsAutograder(submission, assignment);
  const isOnResultsTab = getSubmissionFilesOrResultsTab(pathname) === "results";
  const guidance = getNoAutograderOutputGuidance({
    expectsAutograder,
    isOnResultsTab,
    isStandaloneGradeView: standalone
  });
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
        {assignment.total_points !== null &&
          (assignment.autograder_points !== null || (!expectsAutograder && !hasRealAutograderOutput)) && (
            <List.Item>
              <Text as="span" fontWeight="bold">
                Hand Grading:
              </Text>{" "}
              {assignment.total_points - (assignment.autograder_points ?? 0)} points. This has not been graded yet.
            </List.Item>
          )}
        {!submissionHidesAutograderChrome(assignment, hasRealAutograderOutput) && (
          <List.Item>
            <Text as="span" fontWeight="bold">
              Automated Checks:
            </Text>{" "}
            {hasRealAutograderOutput ? (
              <>{graderResultsMaxScore} points, results shown below.</>
            ) : (
              <>
                {guidance.gradingSummaryText}
                {guidance.directToGradeTab && (
                  <>
                    {" "}
                    See the {gradeTabHref ? <Link href={gradeTabHref}>Grade tab</Link> : "Grade tab"} for rubric scores
                    and comments.
                  </>
                )}
              </>
            )}
          </List.Item>
        )}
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
            {expectsAutograder || hasRealAutograderOutput
              ? `The final score (manual + autograder) will be capped to ${totalMaxScore} points maximum.`
              : `The final score will be capped to ${totalMaxScore} points maximum.`}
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
  standalone = false,
  gradeTabHref = null
}: {
  inGradingShell?: boolean;
  /** Rendered as the only pane (no sibling content column) — drop the sidebar chrome (left
   *  border, sticky positioning, internal scroll) that only makes sense next to something. */
  standalone?: boolean;
  gradeTabHref?: string | null;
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
  // Staff see the live total before release; mark it so it isn't read as the student's grade (#1201).
  const hasHandGrading = useAssignmentHasHandGrading(submission.class_id, submission.assignment_id);
  const showProvisional = isGraderOrInstructor && isGradingTotalProvisional(gradingReview, hasHandGrading, submission);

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
          <LoadingRegion label="Loading review task…" announce={false}>
            <Skeleton height="100px" />
          </LoadingRegion>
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
            <HStack gap={2} align="center">
              <Heading as="h2" size="xl">
                Overall Score (
                <ReportBlock>
                  {gradingReview.total_score}/{assignment.total_points}
                </ReportBlock>
                )
              </Heading>
              {showProvisional && <ProvisionalTotalBadge />}
            </HStack>
          )}
        {showPerStudentGradingTotals && showProvisional && <ProvisionalTotalBadge />}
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
        {!activeReviewAssignmentId && !gradingReview && (
          <UnGradedGradingSummary standalone={standalone} gradeTabHref={gradeTabHref} />
        )}
        {isGraderOrInstructor && <ReviewActions />}
        <TestResults standalone={standalone} gradeTabHref={gradeTabHref} />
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
  const { private_profile_id: viewerProfileId, isReadOnly: viewerIsReadOnly } = useClassProfiles();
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
  // Released feedback on the submission being viewed: its grading review, or released comments on
  // any non-self review (a code walk). The Grade tab shows only the grading review, so students land
  // there only when that is released; comment-only feedback lands on Files, which shows the comments.
  const viewedFeedback = feedbackSummary?.graded.find((g) => g.submissionId === submission.id);
  const feedbackLoaded = feedbackByAssignment !== undefined;
  // No-submission assignments (graded manually, no artifact) have no files or autograder output,
  // so those tabs don't exist. The Grade tab is the only relevant one and gets the full screen.
  const isNoSubmissionAssignment = assignment.repo_mode === "no_submission";
  const defaultSubPage = submissionLandingTab({
    isStaff: isGraderOrInstructor,
    isNoSubmissionAssignment,
    gradingReleased: Boolean(gradingReviewForDefault?.released) || Boolean(viewedFeedback?.gradingReleased),
    hasReleasedFeedback: viewedFeedback !== undefined,
    hasGraderOutput
  });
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
    router.replace(noSubmissionLandingHref(pathname, noSubmissionLandingPage, searchParams, window.location.hash));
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
  const { dueDate, hoursExtended, time_zone, isGroupDueDateLoading, isGroupDueDateError, retryGroupDueDate } =
    useAssignmentDueDate(assignment, {
      studentPrivateProfileId: submission.assignment_group_id ? undefined : submission.profile_id || undefined,
      assignmentGroupId: submission.assignment_group_id || undefined
    });
  const safeTimeZone = time_zone || "UTC";
  const isGroupDueDatePending = Boolean(submission.assignment_group_id && isGroupDueDateLoading);
  const isGroupDueDateUnverified = Boolean(submission.assignment_group_id && isGroupDueDateError);
  const isGroupDueDateResolved = !isGroupDueDatePending && !isGroupDueDateUnverified;
  const hasExtension = isGroupDueDateResolved && Boolean(hoursExtended && hoursExtended > 0);
  const canStillSubmit =
    isGroupDueDateResolved &&
    assignmentSupportsStudentResubmission(assignment) &&
    Boolean(dueDate && isAfter(dueDate, new TZDate(new Date(), safeTimeZone)));
  const isDroppedStudent = useIsDroppedStudent(submission.profile_id);
  useEffect(() => {
    if (isGraderOrInstructor) {
      document.title = `${assignment?.title} - ${submitter?.name} - Pawtograder`;
    } else if (!isGraderOrInstructor) {
      document.title = `${assignment?.title} - Submission #${submission.ordinal} - Pawtograder`;
    }
  }, [assignment, isGraderOrInstructor, submitter, submission]);
  // The index page's landing redirect may wait on the feedback lookup. Record any navigation the
  // user starts meanwhile (a tab, any link, including the switcher's portalled list, or Back) so
  // that redirect never overrides it. Only while on the bare submission URL: the cleanup clears
  // the flag on the way out, so a later return to that URL (the switcher from the Files tab, say)
  // starts uncancelled, before the index page's effect reads it. Clicks that leave this tab where
  // it is (new tab, download, external link) don't count, or the page would stay on the blank
  // index route. The listener captures, because Next's Link cancels the default action of every
  // click it handles, so `defaultPrevented` only reflects earlier capture handlers.
  const landingSuperseded = useRef(false);
  const isIndexPath = isSubmissionIndexPath(pathname);
  useEffect(() => {
    if (!isIndexPath) return;
    const onClick = (event: MouseEvent) => {
      if (clickReplacesLanding(event, window.location, window.location.pathname)) landingSuperseded.current = true;
    };
    const onPopState = () => {
      landingSuperseded.current = true;
    };
    document.addEventListener("click", onClick, true);
    window.addEventListener("popstate", onPopState);
    return () => {
      document.removeEventListener("click", onClick, true);
      window.removeEventListener("popstate", onPopState);
      landingSuperseded.current = false;
    };
  }, [isIndexPath]);
  const landing = useMemo(
    () => ({
      ready: isGraderOrInstructor || Boolean(gradingReviewForDefault?.released) || feedbackLoaded,
      tab: defaultSubPage,
      superseded: landingSuperseded
    }),
    [isGraderOrInstructor, gradingReviewForDefault?.released, feedbackLoaded, defaultSubPage]
  );
  const feedbackBySubmissionId = useMemo(
    () => new Map((feedbackSummary?.graded ?? []).map((g) => [g.submissionId, g])),
    [feedbackSummary]
  );
  const scoreProfileId = isGraderOrInstructor ? submission.profile_id : viewerProfileId;
  const submissionHistory = useSubmissionHistory(submission, feedbackBySubmissionId, {
    scoreProfileId,
    feedbackActive: activeSubmission
  });
  const chipsFor = useCallback(
    (sub: Parameters<typeof submissionStatusChips>[0]) =>
      submissionStatusChips(sub, {
        isStaff: isGraderOrInstructor,
        hideUnreleased: Boolean(viewerIsReadOnly),
        scoreProfileId,
        totalPoints: assignment.total_points,
        feedback: feedbackBySubmissionId
      }),
    [isGraderOrInstructor, viewerIsReadOnly, scoreProfileId, assignment.total_points, feedbackBySubmissionId]
  );
  const currentRow = submissionHistory.rows.find((row) => row.id === submission.id);
  // If the polled feedback lookup already reports a different active submission for the same
  // student/group, do not treat this submission as active (or offer Finalize Submission Early)
  // while the header history query catches up.
  const feedbackActiveForSameOwner =
    activeSubmission && (activeSubmission.assignmentGroupId ?? null) === (submission.assignment_group_id ?? null)
      ? activeSubmission
      : null;
  const feedbackReportsDifferentActive = Boolean(
    feedbackActiveForSameOwner && feedbackActiveForSameOwner.submissionId !== submission.id
  );
  // The history refetches when another push becomes active; the submission detail does not. Gate on
  // the refreshed row and the feedback lookup, or the page would offer Finalize (which acts on
  // whichever submission is active, not this one) on a submission that is no longer active.
  const isViewedSubmissionActive =
    !feedbackReportsDifferentActive && (currentRow ? currentRow.is_active : submission.is_active);
  // Until the history loads, show only what the submission row itself says, never "Not graded yet".
  const currentChips = currentRow
    ? chipsFor(feedbackReportsDifferentActive ? { ...currentRow, is_active: false } : currentRow)
    : chipsFor({
        id: submission.id,
        is_active: isViewedSubmissionActive,
        is_not_graded: submission.is_not_graded
      }).filter((chip) => chip.key === "active" || chip.key === "not-graded");
  const activeRow = submissionHistory.rows.find((row) => row.is_active);
  const activeRef =
    feedbackReportsDifferentActive && (!activeRow || activeRow.id === submission.id)
      ? { id: feedbackActiveForSameOwner!.submissionId, ordinal: feedbackActiveForSameOwner!.ordinal }
      : activeRow
        ? { id: activeRow.id, ordinal: activeRow.ordinal }
        : activeSubmission
          ? { id: activeSubmission.submissionId, ordinal: activeSubmission.ordinal }
          : null;
  const goToActive =
    activeRef && activeRef.id !== submission.id
      ? {
          label: `Go to the active submission (#${activeRef.ordinal})`,
          href: submissionHref(Number(course_id), submission.assignment_id, activeRef.id, isStaffGradeRoute)
        }
      : undefined;
  // Most important first. Prominent ones (a previous or not-for-grading submission) are a strip
  // under the header row; the rest are chips in it.
  const headerNotices: SubmissionHeaderNotice[] = [];
  if (submission.is_not_graded) {
    headerNotices.push({
      id: "not-for-grading",
      tone: "warning",
      prominent: true,
      title: "Viewing a not-for-grading submission.",
      body: "This submission was created with #NOT-GRADED in the commit message and cannot ever become active. It will not be graded. You can still see autograder feedback.",
      action: goToActive
    });
  } else if (!isViewedSubmissionActive) {
    const activeGrade =
      activeRow && activeRow.id === activeRef?.id
        ? chipsFor(activeRow).find((chip) => chip.key === "graded")
        : undefined;
    const owner = isGraderOrInstructor ? "The student's" : "Your";
    headerNotices.push({
      id: "previous",
      tone: "warning",
      prominent: true,
      title: "Viewing a previous submission.",
      body: activeRef
        ? `${owner} active submission is #${activeRef.ordinal}${activeGrade ? ` (${activeGrade.label.toLowerCase()})` : ""}. Only the active submission is graded.`
        : "Only the active submission is graded.",
      action: goToActive
    });
  }
  // Graders only: a student already knows what they turned in. Prominent because on such a
  // submission "Deduct from total" criteria give full credit unless the grader deducts (#1290).
  const emptyKind = isGraderOrInstructor
    ? emptySubmissionKind(submission, assignment, { artifactCount: submission.submission_artifacts?.length ?? 0 })
    : null;
  if (emptyKind) {
    headerNotices.push({
      id: "empty-submission",
      tone: "warning",
      prominent: true,
      ...emptySubmissionGraderNotice(emptyKind)
    });
  }
  if (isGraderOrInstructor && canStillSubmit) {
    headerNotices.push({
      id: "can-still-submit",
      tone: "warning",
      chipLabel: "Can still submit",
      title: "The student can still make a new submission.",
      body: "Grading checks will not transfer. Only begin grading this submission if you are certain that the student will not make new submissions."
    });
  } else if (isGraderOrInstructor && isGroupDueDateUnverified && assignmentSupportsStudentResubmission(assignment)) {
    headerNotices.push({
      id: "group-due-date-unverified",
      tone: "warning",
      chipLabel: "Due date unverified",
      title: "Could not verify this group's due date.",
      body: "A teammate may have an extension or later lab schedule that still allows resubmission. Retry before grading."
    });
  }
  // Every other submission with released feedback stays one click away. The feedback lookup
  // covers both the student's individual and group submissions, while the switcher lists only one
  // of the two, so pointing at the switcher could strand older individual feedback after a student
  // joins a group. With several, the chip opens a popover (tooltips can't hold links) listing each.
  const otherFeedback = (feedbackSummary?.graded ?? []).filter((g) => g.submissionId !== submission.id);
  if (otherFeedback.length > 0) {
    const total = feedbackSummary?.totalPoints;
    const feedbackHref = (g: (typeof otherFeedback)[number]) =>
      submissionHref(Number(course_id), submission.assignment_id, g.submissionId, isStaffGradeRoute);
    const newest = otherFeedback[0];
    headerNotices.push(
      otherFeedback.length === 1
        ? {
            id: "feedback-elsewhere",
            tone: "info",
            chipLabel: `Feedback on #${newest.ordinal}`,
            title: `Feedback was released on submission #${newest.ordinal}`,
            body: otherFeedbackSentence(newest, total),
            action: { label: `View feedback on #${newest.ordinal}`, href: feedbackHref(newest) }
          }
        : {
            id: "feedback-elsewhere",
            tone: "info",
            chipLabel: `Feedback on ${otherFeedback.length} others`,
            title: `Feedback was released on ${otherFeedback.length} other submissions`,
            body: (
              <List.Root as="ul" variant="plain" gap={1} mt={1} data-testid="feedback-elsewhere-links">
                {otherFeedback.map((g) => (
                  <List.Item key={g.submissionId}>
                    <Link href={feedbackHref(g)}>
                      View feedback on #{g.ordinal} ({otherFeedbackDetail(g, total)})
                    </Link>
                  </List.Item>
                ))}
              </List.Root>
            )
          }
    );
  }
  return (
    <SubmissionLandingContext.Provider value={landing}>
      <Flex direction="column" minW="0px">
        <VStack px={4} pt={2} pb={2} gap={2} align="stretch">
          <HStack gap={2} flexWrap="wrap" alignItems="center" data-testid="submission-header-row">
            {/* Breadcrumb: the assignment this submission belongs to (the way back). */}
            <HStack as="nav" aria-label="Breadcrumb" gap={2} flex="none">
              <Link
                href={
                  isGraderOrInstructor
                    ? `/course/${course_id}/manage/assignments/${assignment.id}`
                    : `/course/${course_id}/assignments/${assignment.id}`
                }
                fontWeight="semibold"
                fontSize="sm"
                color="fg"
                display="inline-flex"
                alignItems="center"
                gap={2}
              >
                <Icon as={FaArrowLeft} aria-hidden />
                {assignment.title}
              </Link>
              <Text color="fg.muted" aria-hidden>
                /
              </Text>
            </HStack>
            {/* Semantic page title (WCAG 1.3.1/2.4.6). Who and which submission are shown by the
              grading picker and the switcher beside it, so the heading is for screen readers. */}
            <VisuallyHidden as="h1">
              {assignmentGroupWithMembers ? (
                <>
                  Group <ReportBlock>{assignmentGroupWithMembers.name}</ReportBlock> -{" "}
                </>
              ) : isGraderOrInstructor && submitter?.name ? (
                <>
                  <ReportBlock>{submitter.name}</ReportBlock> -{" "}
                </>
              ) : null}
              Submission #{submission.ordinal}
            </VisuallyHidden>
            {isGraderOrInstructor && (
              <>
                <AssignmentGradingToolbar />
                {assignmentGroupWithMembers && (
                  <GroupMembersPopover
                    group={assignmentGroupWithMembers}
                    courseId={parseInt(course_id as string, 10)}
                  />
                )}
                {!assignmentGroupWithMembers && submission.profile_id && (
                  <StudentSummaryTrigger
                    student_id={submission.profile_id}
                    course_id={parseInt(course_id as string, 10)}
                  />
                )}
                <Text color="fg.muted" aria-hidden>
                  /
                </Text>
              </>
            )}
            {isDroppedStudent && (
              <Text color="fg.inverted" bg="bg.inverted" px={1} fontSize="sm">
                (Dropped)
              </Text>
            )}
            <SubmissionSwitcher
              submission={submission}
              hasNewSubmission={submissionHistory.hasNewSubmission}
              chipsFor={chipsFor}
              graderInterface={isStaffGradeRoute}
            />
            <SubmissionHistory submission={submission} />
            {/* Busy until the history query settles: until then only "Active" can show (see
                currentChips), and the graded chip appears after. */}
            <HStack
              gap={1}
              flexWrap="wrap"
              data-testid="submission-status-chips"
              aria-busy={submissionHistory.isLoading || undefined}
            >
              <StatusChips chips={currentChips} />
            </HStack>
            <SubmissionNoticeChips notices={headerNotices.filter((notice) => !notice.prominent)} />
            <HStack gap={2} fontSize="sm" color="fg.muted" flexWrap="wrap">
              {submission.sha && submission.repository && submissionHasGitCommit(submission, assignment) && (
                <HStack gap={1}>
                  <Link href={repoWebUrl(repoHost, submission.repository, `/commit/${submission.sha}`)} target="_blank">
                    {isGraderOrInstructor ? submission.sha.substring(0, 7) : `Commit ${submission.sha.substring(0, 7)}`}
                  </Link>
                  {repoHost && (
                    <Link
                      href={repoWebUrl(repoHost, submission.repository, `/archive/${submission.sha}.zip`)}
                      target="_blank"
                      aria-label={
                        isGraderOrInstructor ? `Download commit ${submission.sha.substring(0, 7)}` : undefined
                      }
                    >
                      {isGraderOrInstructor ? <Icon as={FiDownloadCloud} aria-hidden /> : "(Download)"}
                    </Link>
                  )}
                </HStack>
              )}
              {/* The submission time, without opening the switcher's list (#103b). */}
              <Tooltip content={<TimeZoneAwareDate date={submission.created_at} format="MMM d, h:mm a" />}>
                <Text color="fg.muted" data-visual-test="transparent">
                  · Submitted {formatRelative(new TZDate(submission.created_at, safeTimeZone), TZDate.tz(safeTimeZone))}
                </Text>
              </Tooltip>
              {/* Read-only grading signal: when the assignment requires an open PR, surface whether
                this submission's PR is currently open. Derived entirely from already-loaded fields
                (submission.pr_state + assignment.require_pr_open) — does NOT change grade computation. */}
              {isGraderOrInstructor && assignment?.submission_mode === "pr" && assignment?.require_pr_open && (
                <RequiredPrOpenIndicator prState={submission.pr_state} />
              )}
            </HStack>
            <Box flex="1" />
            {isGraderOrInstructor && (isGroupDueDatePending || isGroupDueDateUnverified || dueDate) && (
              <HStack
                gap={1}
                fontSize="sm"
                borderWidth={hasExtension || isGroupDueDateUnverified ? "1px" : 0}
                borderColor="border.warning"
                borderRadius="md"
                px={hasExtension || isGroupDueDateUnverified ? 2 : 0}
                data-testid="staff-student-due-date"
              >
                {isGroupDueDatePending ? (
                  <Text whiteSpace="nowrap" color="fg.muted">
                    Verifying group due date…
                  </Text>
                ) : isGroupDueDateUnverified ? (
                  <>
                    <Text whiteSpace="nowrap" color="fg.warning">
                      Due date unverified
                    </Text>
                    <Button size="2xs" variant="ghost" onClick={retryGroupDueDate}>
                      Retry
                    </Button>
                  </>
                ) : (
                  dueDate && (
                    <Tooltip content="The student's own due date, including any extension">
                      <Text whiteSpace="nowrap">
                        Due <TimeZoneAwareDate date={dueDate} format="MMM d, h:mm a" />
                        {Boolean(hasExtension) && ` (+${hoursExtended}h)`}
                      </Text>
                    </Tooltip>
                  )
                )}
                {assignmentGroupWithMembers?.archived_at == null && (
                  <AdjustDueDateDialog
                    student_id={submission.profile_id || ""}
                    group={assignmentGroupWithMembers || undefined}
                    assignment={assignment}
                    compact
                  />
                )}
              </HStack>
            )}
            {/* Exams, quizzes and surveys are repo_mode 'none' too, but their submission is the scan,
              the quiz or the survey. An upload here would become the active submission and push the
              graded one aside (#1459), so only code assignments offer it, as on the assignment page. An
              archived group takes no new submissions. */}
            {assignment.repo_mode === "none" &&
              (assignment.assignment_type ?? "code") === "code" &&
              assignmentGroupWithMembers?.archived_at == null && (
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
                  onUploaded={(id) =>
                    router.push(`/course/${course_id}/assignments/${assignment.id}/submissions/${id}`)
                  }
                />
              )}
            {/* ExportSubmissionMetadataButton is instructor-only: UI gate + RLS policies enforce instructor-only access */}
            {isInstructor && <ExportSubmissionMetadataButton submission={submission} />}
          </HStack>

          <SubmissionNoticeStrip notices={headerNotices.filter((notice) => notice.prominent)} />
        </VStack>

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
              {!submissionHidesAutograderChrome(assignment, hasGraderOutput) && (
                <Button asChild variant={activeSubPage === "results" ? "solid" : "ghost"}>
                  <NextLink
                    href={linkToSubPage(pathname, "results", searchParams)}
                    aria-current={activeSubPage === "results" ? "page" : undefined}
                  >
                    <Icon as={FaRobot} />
                    Autograder Detail
                  </NextLink>
                </Button>
              )}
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
          <Box flex="1" />
          {/* What to work on and by when, at the end of the tab row: the review picker and the
            active review assignment's actions; for students also the deadlines and Finalize. */}
          <HStack gap={3} px={2} py={1} flexWrap="wrap" justifyContent="flex-end" alignItems="center">
            <SubmissionReviewToolbar />
            {!isGraderOrInstructor && (
              <Box fontSize="sm" data-testid="student-due-date">
                <AssignmentDueDate assignment={assignment} showLateTokenButton={true} showDue={true} compact />
              </Box>
            )}
            {/* Finalizing acts on the active submission, so it is offered on that one only. */}
            {!isGraderOrInstructor && isViewedSubmissionActive && <SelfReviewDueDateInformation variant="compact" />}
          </HStack>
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
                  <RubricView
                    inGradingShell
                    gradeTabHref={isStaffGradeRoute ? null : linkToSubPage(pathname, "grade", searchParams)}
                  />
                </Box>
              </Panel>
            </Group>
          </Box>
        ) : (
          // nowrap while stacked: a wrapping column sizes its line to the widest child, which
          // pushed the page past 320px (WCAG 1.4.10).
          <Flex flexDirection={{ base: "column", lg: "row" }} wrap={{ base: "nowrap", lg: "wrap" }}>
            <Box flex={{ base: "1 1 100%", lg: "1 1 0" }} minWidth={0} pr={{ base: 0, lg: 4 }} key={pathname}>
              {children}
            </Box>
            {/* The Grade tab is its own self-contained ledger — don't duplicate the grading sidebar there.
              On other tabs keep the full rubric sidebar: students rely on it to perform self-review,
              so we must NOT collapse it to applied-only here. */}
            {activeSubPage !== "grade" && (
              <Box flex={{ base: "1 1 100%", lg: "0 0 28rem" }} minWidth={0}>
                <RubricView gradeTabHref={isStaffGradeRoute ? null : linkToSubPage(pathname, "grade", searchParams)} />
              </Box>
            )}
          </Flex>
        )}
      </Flex>
    </SubmissionLandingContext.Provider>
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
