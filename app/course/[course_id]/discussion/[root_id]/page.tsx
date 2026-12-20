"use client";

import { AIHelpIconButton } from "@/components/ai-help/AIHelpButton";
import { useBranding } from "@/components/branding/branding-provider";
import DiscordDiscussionMessageLink from "@/components/discord/discord-discussion-message-link";
import { ErrorPinManageModal } from "@/components/discussion/ErrorPinManageModal";
import { KarmaBadge } from "@/components/discussion/KarmaBadge";
import { MarkDuplicateThreadModal } from "@/components/discussion/MarkDuplicateThreadModal";
import { StaffThreadActions } from "@/components/discussion/StaffThreadActions";
import { DiscussionThreadLikeButton } from "@/components/ui/discussion-post-summary";
import Markdown from "@/components/ui/markdown";
import MessageInput from "@/components/ui/message-input";
import { Radio } from "@/components/ui/radio";
import { Skeleton, SkeletonCircle } from "@/components/ui/skeleton";
import StudentSummaryTrigger from "@/components/ui/student-summary";
import { toaster } from "@/components/ui/toaster";
import { Tooltip } from "@/components/ui/tooltip";
import { useCapability, useIsGraderOrInstructor, useIsOwnProfile, useIsReadOnly } from "@/hooks/useClassProfiles";
import { useCourseController, useDiscussionThreadReadStatus, useDiscussionTopics } from "@/hooks/useCourseController";
import useDiscussionThreadChildren, {
  DiscussionThreadsControllerProvider
} from "@/hooks/useDiscussionThreadRootController";
import { useViewAsStudentDataMask } from "@/hooks/useViewAsStudentDataMask";
import { useDiscussionThreadFollowStatus } from "@/hooks/useDiscussionThreadWatches";
import useModalManager from "@/hooks/useModalManager";
import { useUserProfile } from "@/hooks/useUserProfiles";
import { sanitizeImageSrc } from "@/lib/sanitizeImageSrc";
import { useTableControllerValueById } from "@/lib/TableController";
import { createClient } from "@/utils/supabase/client";
import { DiscussionThread as DiscussionThreadType, DiscussionTopic } from "@/utils/supabase/DatabaseTypes";
import { Avatar, Badge, Box, Button, Flex, Heading, HStack, Link, RadioGroup, Text, VStack } from "@chakra-ui/react";
import { formatRelative } from "date-fns";
import { useParams } from "next/navigation";
import { useCallback, useEffect, useMemo, useState } from "react";
import { FaExclamationCircle, FaPencilAlt, FaRegStar, FaReply, FaStar, FaThumbtack } from "react-icons/fa";
import { DiscussionThread, DiscussionThreadReply } from "../discussion_thread";
import { ReportBlock } from "@/components/bugReport/ReportBlock";
import { parseUtcTimestamp } from "@/lib/parseUtcTimestamp";
import { getUserFacingErrorMessage } from "@/lib/studentFacingErrorMessages";
import { useViewerErrorRole } from "@/hooks/useStaffErrorRole";

function ThreadHeader({ thread, topic }: { thread: DiscussionThreadType; topic: DiscussionTopic | undefined }) {
  const userProfile = useUserProfile(thread.author);
  const { course_id } = useParams();
  const isGraderOrInstructor = useIsGraderOrInstructor();
  const duplicateBanner =
    thread.duplicate_original_subject && thread.duplicate_marked_by_display_name && thread.duplicate_marked_at ? (
      <Box w="100%" mb="3" py="2" px="3" rounded="l3" bg="orange.subtle" borderWidth="1px" borderColor="orange.muted">
        <Text fontSize="sm" color="fg.default">
          This post was originally titled{" "}
          <ReportBlock>
            <strong>{thread.duplicate_original_subject}</strong>
          </ReportBlock>
          , then <strong>{thread.duplicate_marked_by_display_name}</strong> marked this as a duplicate and merged it
          here.
        </Text>
      </Box>
    ) : null;
  return (
    <Box>
      {duplicateBanner}
      <VStack gap="0" align="start">
        <HStack align="start" gap="2" alignSelf="flex-start">
          {userProfile ? (
            <Avatar.Root size="xs">
              <Avatar.Image src={sanitizeImageSrc(userProfile?.avatar_url)} alt="" />
              <Avatar.Fallback>{userProfile?.name?.charAt(0) || "?"}</Avatar.Fallback>
            </Avatar.Root>
          ) : (
            <SkeletonCircle width="20px" height="20px" />
          )}
          <VStack gap="1" alignSelf="flex-start" align="start">
            {thread.instructors_only && <Badge colorPalette="blue">Viewable by poster and staff only</Badge>}
            <Flex wrap="wrap" gap="1" align="center">
              {userProfile ? (
                <HStack gap="1">
                  {isGraderOrInstructor && userProfile?.private_profile_id ? (
                    <StudentSummaryTrigger student_id={userProfile.private_profile_id} course_id={Number(course_id)}>
                      <Heading size="sm">
                        {userProfile?.name}
                        {userProfile?.real_name && " (" + userProfile?.real_name + " to self and instructors)"}
                      </Heading>
                    </StudentSummaryTrigger>
                  ) : (
                    <Heading size="sm">
                      {userProfile?.name}
                      {userProfile?.real_name && " (" + userProfile?.real_name + " to self and instructors)"}
                    </Heading>
                  )}
                  {userProfile && <KarmaBadge karma={userProfile.discussion_karma ?? 0} />}
                </HStack>
              ) : (
                <Skeleton width="100px" />
              )}
              <Text fontSize="sm" color="text.muted" px="1">
                {thread.is_question ? "Asked question" : "Posted note"} #{thread.ordinal} to{" "}
              </Text>
              {topic ? (
                <Badge colorPalette={topic.color}>{topic.topic}</Badge>
              ) : (
                <Skeleton width="100px" height="20px" />
              )}
            </Flex>
            <Text
              fontSize="sm"
              color="text.muted"
              data-visual-test="transparent"
              data-visual-placeholder="relative-time"
            >
              {formatRelative(new Date(thread.created_at), new Date())}
            </Text>
            {thread.edited_at && (
              <Text
                fontSize="sm"
                color="text.muted"
                data-visual-test="transparent"
                data-visual-placeholder="relative-time"
              >
                Edited {formatRelative(parseUtcTimestamp(thread.edited_at), new Date())}
              </Text>
            )}
          </VStack>
        </HStack>
        <ReportBlock>
          <Heading size="xl" pt="4" pb="4">
            {thread.subject}
          </Heading>
        </ReportBlock>
      </VStack>
    </Box>
  );
}

function ThreadActions({
  thread,
  editing,
  setEditing,
  topicAssignmentId,
  onDuplicateMerged
}: {
  thread: DiscussionThreadType;
  editing: boolean;
  setEditing: (editing: boolean) => void;
  topicAssignmentId?: number | null;
  onDuplicateMerged?: (originalRootId: number) => void;
}) {
  const [replyVisible, setReplyVisible] = useState(false);
  const [duplicateModalOpen, setDuplicateModalOpen] = useState(false);
  const errorPinModal = useModalManager<number>();
  const isOwnPost = useIsOwnProfile(thread.author);
  const isGraderOrInstructor = useIsGraderOrInstructor();
  const isReadOnly = useIsReadOnly();
  const { discussionThreadTeasers } = useCourseController();
  // In view-as the underlying hooks already neuter follow/like/reply, but the affordances
  // were still drawn in the action row. Roll the read-only state into the can-* flags so
  // the row collapses to a non-interactive set in the masquerade.
  // Moderating (editing others' posts, pinning, marking duplicates) needs moderate_discussion
  // (#1010). Error pins and AI Help are staff tools and stay on the staff check.
  const canModerate = useCapability("moderate_discussion");
  const canEdit = !isReadOnly && (isOwnPost || canModerate);
  const canPin = !isReadOnly && canModerate;
  const canUseStaffTools = !isReadOnly && isGraderOrInstructor;
  const isRootThread = thread.root != null && thread.id === thread.root;
  const canMarkDuplicate = canPin && isRootThread && !thread.duplicate_original_subject;

  const handleTogglePin = useCallback(async () => {
    const newPinnedStatus = !thread.pinned;

    await discussionThreadTeasers.update(thread.id, {
      pinned: newPinnedStatus
    });
  }, [thread.id, thread.pinned, discussionThreadTeasers]);

  return (
    <Box borderBottom="1px solid" borderColor="border.emphasized" pb="2" pt="4">
      {!isReadOnly && (
        <>
          <Tooltip content="Follow">
            <ThreadFollowButton thread={thread} />
          </Tooltip>
          <Tooltip content="Like">
            <DiscussionThreadLikeButton thread={thread} />
          </Tooltip>
        </>
      )}
      {canEdit && (
        <Tooltip content="Edit">
          <Button aria-label="Edit" onClick={() => setEditing(!editing)} variant="ghost" size="sm">
            <FaPencilAlt />
          </Button>
        </Tooltip>
      )}
      {canPin && (
        <Tooltip content={thread.pinned ? "Unpin from top of feed" : "Pin to top of feed"}>
          <Button
            aria-label={thread.pinned ? "Unpin" : "Pin"}
            onClick={handleTogglePin}
            variant="ghost"
            size="sm"
            color={thread.pinned ? "orange.fg" : "inherit"}
          >
            <FaThumbtack />
          </Button>
        </Tooltip>
      )}
      {canUseStaffTools && (
        <Tooltip content="Manage Error Pins">
          <Button
            aria-label="Manage Error Pins"
            onClick={() => errorPinModal.openModal(thread.id)}
            variant="ghost"
            size="sm"
          >
            <FaExclamationCircle />
          </Button>
        </Tooltip>
      )}
      {canMarkDuplicate && (
        <Tooltip content="Merge this thread into another as a duplicate">
          <Button aria-label="Mark duplicate" onClick={() => setDuplicateModalOpen(true)} variant="ghost" size="sm">
            Mark Duplicate
          </Button>
        </Tooltip>
      )}
      {!isReadOnly && (
        <Tooltip content="Reply">
          <Button aria-label="Reply" onClick={() => setReplyVisible(true)} variant="ghost" size="sm">
            <FaReply />
          </Button>
        </Tooltip>
      )}
      {/* Discord link - shown if thread has a Discord message (staff only see it) */}
      <DiscordDiscussionMessageLink threadId={thread.id} />
      {/* AI Help button for staff - component has internal tooltip */}
      {canUseStaffTools && (
        <AIHelpIconButton
          contextType="discussion_thread"
          resourceId={thread.id}
          classId={thread.class_id}
          assignmentId={topicAssignmentId ?? undefined}
        />
      )}
      {/* <Tooltip content="Emote">
        <Button aria-label="Emote" variant="ghost" size="sm">
          <FaSmile />
        </Button>
      </Tooltip> */}
      <DiscussionThreadReply thread={thread} visible={replyVisible} setVisible={setReplyVisible} />
      {errorPinModal.isOpen && (
        <ErrorPinManageModal
          isOpen={errorPinModal.isOpen}
          onClose={errorPinModal.closeModal}
          onSuccess={() => {
            errorPinModal.closeModal();
          }}
          discussion_thread_id={errorPinModal.modalData || thread.id}
          defaultAssignmentId={topicAssignmentId}
        />
      )}
      {canMarkDuplicate && (
        <MarkDuplicateThreadModal
          isOpen={duplicateModalOpen}
          onClose={() => setDuplicateModalOpen(false)}
          duplicateRootId={thread.id}
          onMerged={(originalRootId) => {
            onDuplicateMerged?.(originalRootId);
          }}
        />
      )}
    </Box>
  );
}

function ThreadFollowButton({ thread }: { thread: DiscussionThreadType }) {
  const { status, setThreadWatchStatus } = useDiscussionThreadFollowStatus(thread.id);
  return (
    <Button
      variant="ghost"
      size="sm"
      onClick={() => {
        setThreadWatchStatus(!status);
      }}
    >
      {status ? "Unfollow" : "Follow"}
      {status ? <FaStar /> : <FaRegStar />}
    </Button>
  );
}

function DiscussionPost({ root_id }: { root_id: number }) {
  const errorRole = useViewerErrorRole();
  const discussion_topics = useDiscussionTopics();
  const { discussionThreadTeasers } = useCourseController();
  const rawRootThread = useTableControllerValueById(discussionThreadTeasers, root_id);
  const { filterDiscussionTeaser } = useViewAsStudentDataMask();
  // View-as-student deep-links to an instructors_only thread must hit the same wall the
  // student would: PostgREST returns the row to the real instructor, so the mask must
  // also apply here, not just in the feed list.
  const rootThread = useMemo(() => {
    if (!rawRootThread) return rawRootThread;
    return filterDiscussionTeaser(rawRootThread) ? rawRootThread : undefined;
  }, [rawRootThread, filterDiscussionTeaser]);
  // Force a single-row fetch on mount / root_id change so the heading paints
  // reliably on first navigation. The course-wide teasers controller is
  // populated by an initial-load query plus realtime broadcasts; if neither
  // has delivered this row yet (race when the user navigates before the
  // teasers controller's initial fetch resolves, or when realtime delivery
  // for a freshly-created thread lags the navigation), getById() returns
  // undefined and the page sits on the Skeleton until reload. refetchByIds
  // always queries the DB and adds the row, which fires the listener wired
  // up by useTableControllerValueById.
  useEffect(() => {
    discussionThreadTeasers.refetchByIds([root_id]);
  }, [discussionThreadTeasers, root_id]);

  const [editing, setEditing] = useState(false);
  const [visibility, setVisibility] = useState(rootThread?.instructors_only ? "instructors_only" : "all");
  // Poster identity and topic follow moderate_discussion (#1010).
  const canModerate = useCapability("moderate_discussion");
  const authorProfile = useUserProfile(rootThread?.author);
  const supabase = useMemo(() => createClient(), []);
  const [isTogglingAnonymity, setIsTogglingAnonymity] = useState(false);

  // Determine if the current author is using anonymous (public) profile
  const isCurrentlyAnonymous = useMemo(() => {
    if (!authorProfile || !authorProfile.private_profile_id || !rootThread) {
      return false;
    }
    return rootThread.author !== authorProfile.private_profile_id;
  }, [rootThread, authorProfile]);

  const [anonymity, setAnonymity] = useState<string>(isCurrentlyAnonymous ? "anonymous" : "revealed");

  useEffect(() => {
    setVisibility(rootThread?.instructors_only ? "instructors_only" : "all");
    setAnonymity(isCurrentlyAnonymous ? "anonymous" : "revealed");
  }, [rootThread?.instructors_only, isCurrentlyAnonymous]);

  const { readStatus, setUnread } = useDiscussionThreadReadStatus(root_id);

  useEffect(() => {
    if (!readStatus?.read_at) {
      setUnread(root_id, root_id, false);
    }
  }, [readStatus, setUnread, root_id]);

  const sendMessage = useCallback(
    async (message: string) => {
      if (!rootThread) {
        return;
      }

      const newInstructorsOnly = visibility === "instructors_only";
      const visibilityChanged = rootThread.instructors_only !== newInstructorsOnly;

      // If visibility is changing, use RPC function to update root and all descendants
      if (visibilityChanged) {
        try {
          const { error: visibilityError } = await supabase.rpc("set_discussion_thread_visibility", {
            p_thread_id: root_id,
            p_instructors_only: newInstructorsOnly
          });

          if (visibilityError) {
            throw visibilityError;
          }
        } catch (error) {
          toaster.error({
            title: "Error",
            description: `Failed to update visibility: ${getUserFacingErrorMessage(error, { role: errorRole })}`
          });
          return;
        }
      }

      // Update body and edited_at. Visibility changes only through set_discussion_thread_visibility
      // above (#1010): the database refuses instructors_only on a question from any other path.
      await discussionThreadTeasers.update(root_id, {
        body: message,
        edited_at: new Date().toISOString()
      });
      setEditing(false);
    },
    [root_id, rootThread, discussionThreadTeasers, visibility, supabase, errorRole]
  );

  const onClose = useCallback(() => {
    setEditing(false);
  }, [setEditing]);

  const handleAnonymityChange = useCallback(
    async (newAnonymity: string) => {
      if (!rootThread || newAnonymity === anonymity || isTogglingAnonymity) {
        return;
      }

      const makeAnonymous = newAnonymity === "anonymous";
      if (makeAnonymous === isCurrentlyAnonymous) {
        // Already in the desired state
        return;
      }

      setIsTogglingAnonymity(true);
      try {
        const { error } = await supabase.rpc("toggle_discussion_thread_author_anonymity", {
          p_thread_id: rootThread.id,
          p_make_anonymous: makeAnonymous
        });

        if (error) {
          throw error;
        }

        toaster.success({
          title: "Success",
          description: `Post ${makeAnonymous ? "made anonymous" : "revealed identity"} successfully`
        });
        discussionThreadTeasers.refetchByIds([root_id]);
      } catch (error) {
        toaster.error({
          title: "Error",
          description: `Failed to toggle anonymity: ${getUserFacingErrorMessage(error, { role: errorRole })}`
        });
        // Revert the state on error
        setAnonymity(anonymity);
      } finally {
        setIsTogglingAnonymity(false);
      }
    },
    [
      rootThread,
      anonymity,
      isCurrentlyAnonymous,
      isTogglingAnonymity,
      supabase,
      discussionThreadTeasers,
      root_id,
      errorRole
    ]
  );

  const handleStaffActionUpdate = useCallback(() => {
    // Refetch the thread data after staff actions
    discussionThreadTeasers.refetchByIds([root_id]);
  }, [discussionThreadTeasers, root_id]);

  const handleDuplicateMerged = useCallback(
    (originalRootId: number) => {
      discussionThreadTeasers.refetchByIds([root_id, originalRootId]);
    },
    [discussionThreadTeasers, root_id]
  );

  // Distinguish "still loading" from "loaded but masked out by view-as": when the raw row
  // came back and we hid it ourselves, render a not-found state instead of spinning forever.
  if (rawRootThread && !rootThread) {
    return (
      <Box py="4">
        <Text fontSize="sm" color="fg.muted">
          This thread isn&apos;t visible from the student view.
        </Text>
      </Box>
    );
  }
  if (!discussion_topics || !rootThread) {
    return <Skeleton height="100px" />;
  }

  const topic = discussion_topics.find((t) => t.id === rootThread.topic_id);

  return (
    <>
      <ThreadHeader thread={rootThread} topic={topic} />
      <Box>
        {editing ? (
          <>
            <VStack align="start" gap="3">
              <HStack>
                <Heading size="sm">Thread visibility:</Heading>
                <RadioGroup.Root
                  value={visibility}
                  onValueChange={(value) => {
                    setVisibility(value.value as unknown as "instructors_only" | "all");
                  }}
                >
                  <Radio value="instructors_only">Staff only</Radio>
                  <Radio value="all">Entire Class</Radio>
                </RadioGroup.Root>
              </HStack>
              {canModerate && (
                <>
                  <HStack>
                    <Heading size="sm">Poster identity:</Heading>
                    <RadioGroup.Root
                      value={anonymity}
                      onValueChange={(value) => {
                        const newValue = value.value as string;
                        setAnonymity(newValue);
                        handleAnonymityChange(newValue);
                      }}
                      disabled={isTogglingAnonymity}
                    >
                      <Radio value="revealed">Reveal Identity</Radio>
                      <Radio value="anonymous">Make Anonymous</Radio>
                    </RadioGroup.Root>
                  </HStack>
                  <StaffThreadActions thread={rootThread} onUpdateAction={handleStaffActionUpdate} />
                </>
              )}
            </VStack>
            <MessageInput
              sendMessage={sendMessage}
              enableEmojiPicker={true}
              enableFilePicker={true}
              enableGiphyPicker={true}
              sendButtonText="Edit"
              closeButtonText="Cancel"
              ariaLabel="Edit post"
              onClose={onClose}
              value={rootThread.body}
            />
          </>
        ) : (
          <ReportBlock as="div">
            <Markdown>{rootThread.body}</Markdown>
          </ReportBlock>
        )}
      </Box>
      {rootThread.answer && <DiscussionThreadAnswer answer_id={rootThread.answer} />}
      <ThreadActions
        thread={rootThread}
        editing={editing}
        setEditing={setEditing}
        topicAssignmentId={topic?.assignment_id}
        onDuplicateMerged={handleDuplicateMerged}
      />
    </>
  );
}

function DiscussionThreadAnswer({ answer_id }: { answer_id: number }) {
  const answer = useDiscussionThreadChildren(answer_id);
  const userProfile = useUserProfile(answer?.author);
  if (!answer || !userProfile) {
    return <Skeleton height="100px" />;
  }
  return (
    <Link href={`/course/${answer.class_id}/discussion/${answer.root}#post-${answer.ordinal}`}>
      <Box m="2" p="2" border="1px solid" borderColor="border.info" rounded="l3" bg="bg.info" minW="xl">
        Answered in #{answer.ordinal} by {userProfile.name}{" "}
        {userProfile.flair && <Badge colorPalette={userProfile.flair_color}>{userProfile.flair}</Badge>}
      </Box>
    </Link>
  );
}

function DiscussionPostWithChildren({ root_id }: { root_id: number }) {
  const thread = useDiscussionThreadChildren(root_id);
  const courseController = useCourseController();
  // View-as-student: the replies come from the (unmasked) children controller, so they must
  // be gated by the same mask DiscussionPost applies to the root. Otherwise a masked
  // instructors_only thread shows "not visible" for the root but still leaks its reply tree.
  const rawRootThread = useTableControllerValueById(courseController.discussionThreadTeasers, root_id);
  const { filterDiscussionTeaser } = useViewAsStudentDataMask();
  const maskedOut = rawRootThread != null && !filterDiscussionTeaser(rawRootThread);
  // The subject is only known client-side, so the title is written here rather
  // than by generateMetadata — but it has to produce what the course layout's
  // template would (`%s · course · brand`, app/course/[course_id]/layout.tsx).
  // It used to end at the subject, which made this the one student route whose
  // <title> dropped the product name (WCAG 2.4.2), and rendered "- undefined"
  // until the thread loaded.
  const branding = useBranding();
  const courseName = (() => {
    try {
      const c = courseController.course; // may throw until loaded
      return c.course_title || c.name;
    } catch {
      return undefined;
    }
  })();
  useEffect(() => {
    // Always write something. `app/course/[course_id]/discussion/layout.tsx`
    // exports a static `metadata.title`, so navigating from thread A to thread B
    // reconciles to the same <title> element and React never touches the DOM —
    // an early return would leave thread A's subject in the tab (and in the AT
    // page title) for the whole of thread B's load, or forever if the teaser
    // never arrives.
    const scope = [courseName, branding.name].filter(Boolean).join(" · ");
    const base = scope ? `Discussion · ${scope}` : "Discussion";
    document.title = thread?.subject ? `${thread.subject} · ${base}` : base;
  }, [courseName, thread?.subject, branding.name]);

  return (
    <>
      <DiscussionPost root_id={root_id} />
      {!maskedOut &&
        thread &&
        thread.children.map((child, index) => (
          <DiscussionThread
            key={child.id}
            thread_id={child.id}
            indent={false}
            outerSiblings={thread.children.length > 1 && index !== thread.children.length - 1 ? "1" : "0"}
            isFirstDescendantOfParent={index === 0}
            originalPoster={thread.author}
          />
        ))}
    </>
  );
}

export default function ThreadView() {
  const { root_id } = useParams();
  const rootId = Number.parseInt(root_id as string);
  return (
    <Box width="100%">
      <DiscussionThreadsControllerProvider root_id={rootId}>
        <DiscussionPostWithChildren root_id={rootId} />
      </DiscussionThreadsControllerProvider>
    </Box>
  );
}
