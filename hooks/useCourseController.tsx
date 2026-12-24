"use client";

import { toaster } from "@/components/ui/toaster";
import { ClassRealTimeController } from "@/lib/ClassRealTimeController";
import { isDiscussionTeaserVisibleToStudent } from "@/lib/viewAsStudentDataMask";
import { calculateLabBasedDueDate } from "@/lib/labDueDate";
import { useViewAsStudentDataMask } from "@/hooks/useViewAsStudentDataMask";
import TableController, {
  useFindTableControllerValue,
  useIndexedTableControllerValue,
  useIndexedTableControllerValues,
  useIsTableControllerReady,
  useListTableControllerValues,
  useTableControllerTableValues,
  useTableControllerValueById
} from "@/lib/TableController";
import type { CourseControllerInitialData } from "@/lib/ssrUtils";
import { createClient } from "@/utils/supabase/client";
import {
  Assignment,
  AssignmentDueDateException,
  ClassSection,
  Course,
  DiscussionThread,
  DiscussionThreadWatcher,
  DiscussionTopic,
  HelpRequestWatcher,
  LabSection,
  LabSectionMeeting,
  Tag,
  UserProfile,
  UserRoleWithUser,
  UserRole,
  UserRoleWithPrivateProfileAndUser,
  StudentDeadlineExtension
} from "@/utils/supabase/DatabaseTypes";
import { Database } from "@/utils/supabase/SupabaseTypes";
import { Box, Spinner } from "@chakra-ui/react";
import { TZDate } from "@date-fns/tz";
import { LiveEvent, useList } from "@refinedev/core";
import { SupabaseClient } from "@supabase/supabase-js";
import { addHours, addMinutes } from "date-fns";
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import useAuthState from "./useAuthState";
import { useClassProfiles, useIsReadOnly } from "./useClassProfiles";
import { useCourseNotificationsQuery } from "./useCourseNotificationsQuery";

const CourseContext = createContext<Course | null>(null);
import { DiscussionThreadReadWithAllDescendants } from "./useDiscussionThreadRootController";

export function useAssignmentGroupWithMembers({
  assignment_group_id
}: {
  assignment_group_id: number | null | undefined;
}) {
  const { assignmentGroupsWithMembers } = useCourseController();
  const assignmentGroup = useTableControllerValueById(assignmentGroupsWithMembers, assignment_group_id);
  return assignmentGroup;
}

/**
 * The group row plus an explicit `loaded` flag.
 *
 * `useAssignmentGroupWithMembers` returns `undefined` both while the row is loading and when it
 * genuinely does not exist, so a caller that branches on "no members" cannot tell the two apart.
 * In rubric grading that ambiguity is dangerous: with an unknown membership the per-student
 * completion check silently degrades to "any one member's comment counts for the whole group",
 * which shows an all-clear on a review that has barely been graded.
 *
 * `assignmentGroupsWithMembers` is a full-list controller with members embedded in each row, so
 * once it is ready a present row is authoritative and an absent row is authoritatively absent.
 */
export function useAssignmentGroupWithMembersLoadState({
  assignment_group_id
}: {
  assignment_group_id: number | null | undefined;
}): { group: ReturnType<typeof useAssignmentGroupWithMembers>; loaded: boolean } {
  const { assignmentGroupsWithMembers } = useCourseController();
  const ready = useIsTableControllerReady(assignmentGroupsWithMembers);
  const group = useTableControllerValueById(assignmentGroupsWithMembers, assignment_group_id);
  // A solo submission has nothing to wait for.
  if (assignment_group_id == null) {
    return { group: undefined, loaded: true };
  }
  // `ready` alone, deliberately. Folding `group !== undefined` in here would contradict the
  // paragraph above: a group id that does not resolve — deleted group, row not visible under this
  // grader's RLS — would report "still loading" forever, and every caller that gates on it would
  // wait for a row that is never coming. `loaded` answers "has the list settled?"; whether the row
  // exists is a separate question the caller can already see from `group`.
  return { group, loaded: ready };
}
export function useAssignmentGroupForUser({ assignment_id }: { assignment_id: number }) {
  const { assignmentGroupsWithMembers } = useCourseController();
  const { private_profile_id } = useClassProfiles();

  type AssignmentGroupWithMembers = (typeof assignmentGroupsWithMembers.rows)[number];
  const assignmentGroupFilter = useCallback(
    (ag: AssignmentGroupWithMembers) => {
      return (
        ag.assignment_id === assignment_id &&
        ag.assignment_groups_members.some((agm) => agm.profile_id === private_profile_id)
      );
    },
    [assignment_id, private_profile_id]
  );
  return useFindTableControllerValue(assignmentGroupsWithMembers, assignmentGroupFilter);
}

export function useAllProfilesForClass() {
  const { profiles } = useCourseController();
  return useTableControllerTableValues(profiles);
}

/**
 * Hook to get all student profiles filtered by having the 'student' tag
 */
export function useAllStudentProfiles() {
  const allProfiles = useAllProfilesForClass();
  const allTags = useTags();

  return useMemo(() => {
    if (!allProfiles || !allTags) {
      return [];
    }

    // Get all staff tags (case-insensitive)
    const staffTags = allTags.filter(
      (tag) => tag.name.toLowerCase() === "instructor" || tag.name.toLowerCase() === "grader"
    );
    const staffProfileIds = new Set(staffTags.map((tag) => tag.profile_id));

    // Filter profiles to only include those without staff tags
    const ret = allProfiles.filter((profile) => !staffProfileIds.has(profile.id) && profile.is_private_profile);
    ret.sort((a, b) => a.name?.localeCompare(b.name || "") || 0);
    return ret;
  }, [allProfiles, allTags]);
}
export type GraderInstructorProfile = UserProfile & { userEmail: string | null };

export function useGradersAndInstructors(): GraderInstructorProfile[] {
  const { userRolesWithProfiles: controller } = useCourseController();
  const filter = useCallback(
    (r: UserRoleWithPrivateProfileAndUser) => r.role === "grader" || r.role === "instructor",
    []
  );
  const roles = useListTableControllerValues(controller, filter);
  return useMemo(
    () =>
      roles.map((r) => ({
        ...r.profiles,
        userEmail: r.users?.email ?? null
      })),
    [roles]
  );
}

export function useIsDroppedStudent(private_profile_id: string | undefined | null) {
  const { userRolesWithProfiles: controller } = useCourseController();
  const matcher = useCallback(
    (r: UserRoleWithPrivateProfileAndUser) => r.private_profile_id === private_profile_id,
    [private_profile_id]
  );
  const role = useFindTableControllerValue(controller, matcher);
  return role?.disabled;
}
export function useAllStudentRoles() {
  const { userRolesWithProfiles: controller } = useCourseController();
  const [roles, setRoles] = useState<UserRoleWithPrivateProfileAndUser[]>([]);
  useEffect(() => {
    const { data, unsubscribe } = controller.list((data) => {
      const students = data.filter((r) => r.role === "student" && !r.disabled);
      setRoles((old) => {
        if (old && old.length == students.length) {
          if (old.every((r) => students.some((s) => s.id === r.id))) {
            return old;
          }
        }
        return students;
      });
    });
    setRoles(data.filter((r) => r.role === "student" && !r.disabled));
    // Consumers of this hook (e.g., the bulk/create-group modals) need an
    // up-to-the-second roster: students enrolled by the same instructor
    // moments earlier (via admin/SIS sync) must be selectable without a
    // page reload. The TableController's first-channel-join catch-up
    // (lib/TableController.ts) covers initial-data hydration, but it
    // doesn't help if (a) the catch-up was raced by an in-flight full
    // refetch and dropped, or (b) Next.js cache invalidation arrived after
    // the SSR fetch. A cheap since-watermark catch-up at hook mount
    // closes that gap with one `gt(updated_at, watermark)` query.
    void controller.catchUpSinceWatermark();
    return unsubscribe;
  }, [controller]);
  return roles;
}
export function useStudentRoster() {
  const { userRolesWithProfiles: controller } = useCourseController();
  const predicate = useCallback((r: UserRole) => r.role === "student", []);
  const studentRoles = useListTableControllerValues(controller, predicate);
  const [roster, setRoster] = useState<UserProfile[] | undefined>(() => studentRoles.map((r) => r.profiles));
  useEffect(() => {
    setRoster(studentRoles.map((r) => r.profiles));
  }, [studentRoles]);
  return roster;
}
export function useProfiles() {
  const { profiles: controller } = useCourseController();
  const [profiles, setProfiles] = useState<UserProfile[]>([]);
  useEffect(() => {
    const { data, unsubscribe } = controller.list((data) => {
      setProfiles(data);
    });
    setProfiles(data);
    return unsubscribe;
  }, [controller]);
  return profiles;
}
/**
 * Hook to update a discussion thread using TableController
 * @returns A function to update a thread by ID
 */
export function useUpdateThreadTeaser() {
  const controller = useCourseController();
  return useCallback(
    async ({ id, values }: { id: number; old: DiscussionThreadTeaser; values: Partial<DiscussionThreadTeaser> }) => {
      try {
        await controller.discussionThreadTeasers.update(id, values);
      } catch {
        toaster.error({
          title: "Error updating thread",
          description: "Please try again later."
        });
      }
    },
    [controller]
  );
}
export function useRootDiscussionThreadReadStatuses(threadId: number) {
  const controller = useCourseController();
  const { isMasking } = useViewAsStudentDataMask();
  // Uses the indexed-by-`discussion_thread_root_id` subscription path
  // instead of a predicate scan. The discussion-perf trace showed the old
  // `useListTableControllerValues` path getting up to ~400 listeners
  // on a 2,859-row table, with each broadcast costing
  // O(listeners × rows) ≈ 1M predicate evaluations. The indexed path
  // notifies only the listener whose root_id matches.
  const rows = useIndexedTableControllerValues(
    controller.discussionThreadReadStatus,
    "discussion_thread_root_id",
    threadId
  );
  // The read-status query is keyed by the real `user_id`, so in view-as mode the rows
  // reflect the instructor's reads — not the student's. Surfacing those would mislead the
  // masquerader into thinking the student has already read content they actually haven't.
  // Suppress the indicators entirely; RLS would block reading the student's rows anyway.
  return useMemo(() => (isMasking ? [] : rows), [isMasking, rows]);
}
/**
 * Returns a hook that returns the read status of a thread.
 * @param threadId The id of the thread to get the read status of.
 * @returns A tuple of the read status and a function to set the read status.
 * Null indicates that the thread is not read
 * Undefined indicates that the thread is not yet loaded
 */
export function useDiscussionThreadReadStatus(threadId: number) {
  const controller = useCourseController();
  const { user } = useAuthState();
  const { isMasking } = useViewAsStudentDataMask();
  // The controller's underlying query already filters by `user_id`
  // (`.eq("user_id", this._userId)` in the lazy getter), so the previous
  // compound `discussion_thread_id === threadId && user_id === user?.id`
  // predicate was redundantly re-checking user_id. The indexed path
  // matches on `discussion_thread_id` alone, which is correct given that
  // every row in the controller is already this user's. Same scaling
  // motivation as `useRootDiscussionThreadReadStatuses`.
  void user; // kept in scope for the setUnread callback below
  const rawReadStatus = useIndexedTableControllerValue(
    controller.discussionThreadReadStatus,
    "discussion_thread_id",
    threadId
  );
  // In view-as mode the underlying rows belong to the masquerading instructor, not the
  // student. Synthesize a "read" status so consumers don't render "New" badges sourced
  // from the wrong identity. The instructor's actual read state is unaffected because
  // setUnread becomes a no-op below.
  const readStatus = useMemo(
    () =>
      isMasking
        ? ({
            ...(rawReadStatus ?? {}),
            read_at: new Date(0).toISOString()
          } as typeof rawReadStatus)
        : rawReadStatus,
    [isMasking, rawReadStatus]
  );

  const setUnread = useCallback(
    async (root_threadId: number, threadId: number, isUnread: boolean) => {
      // In view-as mode, writing read status would mutate the *instructor's* state.
      // Suppress writes entirely so masquerading doesn't pollute the real reader's inbox.
      if (isMasking) {
        return;
      }
      // `useIndexedTableControllerValue` returns `undefined` both while the
      // controller is still loading and when no row exists for this thread.
      // Wait for the initial load to settle, then fall through to the
      // `getOneByFilters` lookup if `readStatus` is still missing — the
      // Postgres trigger guarantees a row exists, so a miss here means it
      // simply hasn't been fetched yet.
      await controller.discussionThreadReadStatus.readyPromise;
      if (readStatus) {
        if (isUnread && readStatus.read_at) {
          controller.discussionThreadReadStatus.update(readStatus.id, {
            read_at: null
          });
        } else if (!isUnread && !readStatus.read_at) {
          controller.discussionThreadReadStatus.update(readStatus.id, {
            read_at: new Date().toISOString()
          });
        }
      } else {
        // There is a Postgres trigger that creates a read status for every user for every thread. So, if we don't have one, we just haven't fetched it yet!
        if (!user?.id) {
          return;
        }
        const readStatus = await controller.discussionThreadReadStatus.getOneByFilters([
          {
            column: "discussion_thread_id",
            operator: "eq",
            value: threadId
          },
          {
            column: "user_id",
            operator: "eq",
            value: user.id
          }
        ]);
        if (readStatus) {
          controller.discussionThreadReadStatus.update(readStatus.id, {
            read_at: isUnread ? null : new Date().toISOString()
          });
        }
      }
    },
    [user?.id, controller, readStatus, isMasking]
  );
  return { readStatus, setUnread };
}
type DiscussionThreadTeaser = Pick<
  DiscussionThread,
  | "id"
  | "subject"
  | "created_at"
  | "author"
  | "children_count"
  | "instructors_only"
  | "is_question"
  | "likes_count"
  | "topic_id"
  | "draft"
  | "class_id"
  | "body"
  | "ordinal"
  | "answer"
  | "pinned"
  | "duplicate_marked_at"
>;

// Duplicate-marked threads are kept in the controller so a stale SSR teaser is
// updated in place by the cheap incremental catch-up after a duplicate-merge;
// they must not appear in the visible feed.
const isVisibleTeaser = (row: DiscussionThreadTeaser) => row.duplicate_marked_at == null;

export function useDiscussionThreadTeasers() {
  const controller = useCourseController();
  const { isMasking, studentIds } = useViewAsStudentDataMask();
  const [teasers, setTeasers] = useState<DiscussionThreadTeaser[]>(() => {
    const rows = (controller.discussionThreadTeasers.list().data as DiscussionThreadTeaser[]).filter(isVisibleTeaser);
    return isMasking ? rows.filter((t) => isDiscussionTeaserVisibleToStudent(t, studentIds)) : rows;
  });
  useEffect(() => {
    const { data, unsubscribe } = controller.discussionThreadTeasers.list((data) => {
      const rows = (data as DiscussionThreadTeaser[]).filter(isVisibleTeaser);
      setTeasers(isMasking ? rows.filter((t) => isDiscussionTeaserVisibleToStudent(t, studentIds)) : rows);
    });
    const rows = (data as DiscussionThreadTeaser[]).filter(isVisibleTeaser);
    setTeasers(isMasking ? rows.filter((t) => isDiscussionTeaserVisibleToStudent(t, studentIds)) : rows);
    return unsubscribe;
  }, [controller, isMasking, studentIds]);
  return teasers;
}
/**
 * Hover-intent prefetch handlers for a discussion thread row. Returns
 * `onMouseEnter` / `onMouseLeave` / `onFocus` props the consumer can spread
 * onto an interactive element (typically a sidebar `<Link>`).
 *
 * - 100 ms hover-intent timer so casual mouse traversal across a long row
 *   list doesn't fan out into N parallel SELECTs / RSC requests.
 *   Cancelled on `mouseleave` / `blur` if it hasn't fired yet.
 * - The actual prefetch fire is fire-and-forget and intentionally NOT
 *   cancelled on mouseleave: if it's already in flight, we'd rather
 *   complete and populate the cache than abandon the work.
 * - When `href` is supplied, the hover ALSO calls `router.prefetch(href)`.
 *   Next.js's default `<Link>` prefetch on a dynamic route only warms the
 *   route up to the nearest `loading.tsx` boundary (so the skeleton shows
 *   instantly on click but the actual page-level RSC payload still has to
 *   be fetched). The discussion-perf trace showed a stable ~2 s wait
 *   between click and the page-level RSC starting to fetch — calling
 *   `router.prefetch` explicitly populates the page cache too, so the
 *   click is satisfied from cache instead of starting a fresh fetch.
 *
 * Pass `enabled={false}` to disable (e.g. for the currently-viewed thread —
 * no point prefetching what's already open).
 */
export function usePrefetchDiscussionThreadOnHover(
  rootId: number,
  options: { enabled?: boolean; delayMs?: number; href?: string } = {}
) {
  const { enabled = true, delayMs = 100, href } = options;
  const controller = useCourseController();
  const router = useRouter();
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const routePrefetchedRef = useRef<string | null>(null);

  // Clear any pending timer if the hook unmounts (e.g. row scrolled out of
  // a virtualized list before hover-intent fires).
  useEffect(() => {
    return () => {
      if (timerRef.current !== null) {
        clearTimeout(timerRef.current);
        timerRef.current = null;
      }
    };
  }, []);

  const fire = useCallback(() => {
    if (!enabled) return;
    if (timerRef.current !== null) return;
    timerRef.current = setTimeout(() => {
      timerRef.current = null;
      void controller.prefetchDiscussionThread(rootId);
      // Tell Next.js's Router to warm its own RSC cache for this href.
      // Idempotent per-href (Next.js dedupes internally + we cheaply guard
      // here) and free if the URL is already cached.
      if (href && routePrefetchedRef.current !== href) {
        routePrefetchedRef.current = href;
        try {
          router.prefetch(href);
        } catch {
          // router.prefetch occasionally throws on stale router instances;
          // not worth surfacing.
        }
      }
    }, delayMs);
  }, [controller, rootId, enabled, delayMs, href, router]);

  const cancel = useCallback(() => {
    if (timerRef.current !== null) {
      clearTimeout(timerRef.current);
      timerRef.current = null;
    }
  }, []);

  return useMemo(
    () => ({
      onMouseEnter: fire,
      onMouseLeave: cancel,
      onFocus: fire,
      onBlur: cancel
    }),
    [fire, cancel]
  );
}

type DiscussionThreadFields = keyof DiscussionThreadTeaser;
export function useDiscussionThreadTeaser(id: number | undefined, watchFields?: DiscussionThreadFields[]) {
  const controller = useCourseController();
  const { isMasking, studentIds } = useViewAsStudentDataMask();
  const [teaser, setTeaser] = useState<DiscussionThreadTeaser | undefined>(() => {
    if (id === undefined) {
      return undefined;
    }
    return controller.discussionThreadTeasers.getById(id).data;
  });
  useEffect(() => {
    if (id === undefined) {
      setTeaser(undefined);
      return;
    }
    let unmounted = false;
    const { unsubscribe, data } = controller.discussionThreadTeasers.getById(id, (data) => {
      if (unmounted) {
        return;
      }
      if (watchFields) {
        setTeaser((oldTeaser) => {
          if (!oldTeaser) {
            return data as DiscussionThreadTeaser;
          }
          const hasAnyChanges = watchFields.some(
            (field) => oldTeaser[field] !== (data as DiscussionThreadTeaser)?.[field]
          );
          if (hasAnyChanges) {
            return data as DiscussionThreadTeaser;
          }
          return oldTeaser;
        });
      } else {
        setTeaser(data as DiscussionThreadTeaser);
      }
    });
    setTeaser(data as DiscussionThreadTeaser);
    return () => {
      unmounted = true;
      unsubscribe();
    };
  }, [controller, id, watchFields]);
  // View-as-student: PostgREST returns instructor-visible rows but the student wouldn't see
  // `instructors_only` threads they didn't author. Hide them here so the singular getter
  // matches the feed-list filter and deep-link URLs don't bypass the mask.
  if (isMasking && teaser && !isDiscussionTeaserVisibleToStudent(teaser, studentIds)) {
    return undefined;
  }
  return teaser;
}

export function useLabSections() {
  const controller = useCourseController();
  const [labSections, setLabSections] = useState<LabSection[]>([]);
  useEffect(() => {
    const { data, unsubscribe } = controller.labSections.list((data) => {
      setLabSections(data);
    });
    setLabSections(data);
    return unsubscribe;
  }, [controller]);
  return labSections;
}

export function useClassSections() {
  const controller = useCourseController();
  const [classSections, setClassSections] = useState<ClassSection[]>([]);
  useEffect(() => {
    const { data, unsubscribe } = controller.classSections.list((data) => {
      setClassSections(data);
    });
    setClassSections(data);
    return unsubscribe;
  }, [controller]);
  return classSections;
}

/**
 * Hook to get all survey series for the course with real-time updates (cached on course controller)
 */
export function useSurveySeries() {
  const controller = useCourseController();
  const series = useTableControllerTableValues(controller.surveySeries);
  const isLoading = !useIsTableControllerReady(controller.surveySeries);
  const refetch = useCallback(() => {
    void controller.surveySeries.refetchAll();
  }, [controller]);
  return { series, isLoading, refetch };
}

/**
 * Hook to get surveys in a specific series (cached on course controller's surveys TableController)
 */
export function useSurveysInSeries(seriesId: string | undefined) {
  const controller = useCourseController();
  const predicate = useCallback(
    (survey: Database["public"]["Tables"]["surveys"]["Row"]) => survey.series_id === seriesId && !survey.deleted_at,
    [seriesId]
  );
  const rawSurveys = useListTableControllerValues(controller.surveys, predicate);
  const surveys = useMemo(
    () => [...rawSurveys].sort((a, b) => (a.series_ordinal ?? 0) - (b.series_ordinal ?? 0)),
    [rawSurveys]
  );
  const isLoading = !useIsTableControllerReady(controller.surveys);

  return { surveys, isLoading };
}

export type UpdateCallback<T> = (data: T) => void;
export type Unsubscribe = () => void;
export type UserProfileWithPrivateProfile = UserProfile & {
  private_profile?: UserProfile;
};

/**
 * This class is responsible for managing realtime course data.
 */
export class CourseController {
  private _isObfuscatedGrades: boolean = false;
  private _onlyShowGradesFor: string = "";
  private isObfuscatedGradesListeners: ((val: boolean) => void)[] = [];
  private onlyShowGradesForListeners: ((val: string) => void)[] = [];
  private _classRealTimeController: ClassRealTimeController | null = null;
  readonly client: SupabaseClient<Database>;
  private _userId: string;

  // Lazily created TableController instances to avoid realtime subscription bursts
  private _discussionThreadTeasers?: TableController<"discussion_threads">;
  private _discussionThreadReadStatus?: TableController<"discussion_thread_read_status">;
  private _discussionThreadWatchers?: TableController<"discussion_thread_watchers">;
  private _discussionTopicFollowers?: TableController<"discussion_topic_followers">;
  private _tags?: TableController<"tags">;
  private _labSections?: TableController<"lab_sections">;
  private _labSectionMeetings?: TableController<"lab_section_meetings">;
  private _labSectionLeaders?: TableController<"lab_section_leaders">;
  private _classSections?: TableController<"class_sections">;
  private _profiles?: TableController<"profiles">;
  private _classRoles?: TableController<"class_roles">;
  private _roleCapabilities?: TableController<"role_capabilities", "*, class_roles!inner(class_id)">;
  private _capabilities?: TableController<"capabilities">;
  private _userRolesWithProfiles?: TableController<
    "user_roles",
    "*, profiles!private_profile_id(*, assignment_groups_members!assignment_groups_members_profile_id_fkey(*)), users(*)"
  >;
  private _studentDeadlineExtensions?: TableController<"student_deadline_extensions">;
  private _assignmentDueDateExceptions?: TableController<"assignment_due_date_exceptions">;
  private _assignments?: TableController<"assignments">;
  private _assignmentGroupsWithMembers?: TableController<
    "assignment_groups",
    "*, assignment_groups_members(*), mentor:profiles!assignment_groups_mentor_profile_id_fkey(name)"
  >;
  private _repositories?: TableController<"repositories">;
  private _notifications?: TableController<"notifications">;
  private _gradebookColumns?: TableController<"gradebook_columns">;
  private _discussionThreadLikes?: TableController<"discussion_thread_likes">;
  private _discussionTopics?: TableController<"discussion_topics">;
  /**
   * Per-thread row cache for `<DiscussionThreadsControllerProvider>`.
   *
   * Without this, each thread navigation pays a `SELECT * FROM discussion_threads
   * WHERE root = X` round trip (100–400 ms warm, 1+ s cold). We snapshot
   * the rows on provider unmount and rehydrate them as
   * `TableController.initialData` on the next mount, skipping the REST
   * fetch entirely. The TableController's
   * `_needsCatchUpAfterInitialDataHydration` path does a since-watermark
   * refetch once realtime channels join, so any new replies that arrived
   * while the thread was off-screen still surface within a couple seconds.
   *
   * Insertion-ordered `Map` gives O(1) LRU: re-set a key to mark it as
   * most-recently-used. `_DISCUSSION_THREAD_CACHE_LIMIT` caps memory; older
   * entries are evicted on overflow.
   */
  private _discussionThreadRowsCache: Map<number, DiscussionThread[]> = new Map();
  private static readonly _DISCUSSION_THREAD_CACHE_LIMIT = 12;
  /**
   * In-flight prefetch promises keyed by `root_id`. Stored so that concurrent
   * `prefetchDiscussionThread()` calls for the same thread (e.g. mouseenter
   * fires 5x as the user wiggles over a row) coalesce into a single network
   * round trip instead of N redundant SELECTs.
   */
  private _discussionThreadPrefetches: Map<number, Promise<void>> = new Map();
  private _calendarEvents?: TableController<"calendar_events">;
  private _classStaffSettings?: TableController<"class_staff_settings">;
  private _discordChannels?: TableController<"discord_channels">;
  private _discordMessages?: TableController<"discord_messages">;
  private _livePolls?: TableController<"live_polls">;
  private _surveys?: TableController<"surveys">;
  private _surveySeries?: TableController<"survey_series">;

  private _initialData?: CourseControllerInitialData;

  constructor(
    public role: Database["public"]["Enums"]["app_role"],
    public courseId: number,
    client: SupabaseClient<Database>,
    classRealTimeController: ClassRealTimeController,
    userId: string,
    initialData?: CourseControllerInitialData
  ) {
    this._classRealTimeController = classRealTimeController;
    this.client = client as SupabaseClient<Database>;
    this._userId = userId;
    this._initialData = initialData;
  }

  get userId() {
    return this._userId;
  }

  /** Move one SSR-hydration slice out of `_initialData` so TableController owns it. */
  private _takeInitialDataSlice<K extends keyof CourseControllerInitialData>(key: K): CourseControllerInitialData[K] {
    const data = this._initialData;
    if (!data) {
      return undefined;
    }
    const slice = data[key];
    if (slice !== undefined) {
      (data as Partial<CourseControllerInitialData>)[key] = undefined;
    }
    return slice;
  }

  /**
   * Initialize critical TableControllers immediately after construction
   * This creates them eagerly but in a controlled manner after ClassRealTimeController is stable
   */
  initializeEagerControllers() {
    // Keep eager initialization minimal so large staff courses can stream quickly.
    void this.profiles;
    if (this.canViewFullClassUserRoles) {
      void this.userRolesWithProfiles;
    }
    void this.notifications;
  }

  get classRealTimeController(): ClassRealTimeController {
    if (!this._classRealTimeController) {
      throw new Error("ClassRealTimeController not initialized.");
    }
    return this._classRealTimeController;
  }

  // Lazy getters

  get discussionThreadReadStatus(): TableController<"discussion_thread_read_status"> {
    if (!this._discussionThreadReadStatus) {
      this._discussionThreadReadStatus = new TableController({
        client: this.client,
        table: "discussion_thread_read_status",
        query: this.client.from("discussion_thread_read_status").select("*").eq("user_id", this._userId),
        classRealTimeController: this.classRealTimeController
      });
    }
    return this._discussionThreadReadStatus;
  }

  get discussionThreadWatchers(): TableController<"discussion_thread_watchers"> {
    if (!this._discussionThreadWatchers) {
      this._discussionThreadWatchers = new TableController({
        client: this.client,
        table: "discussion_thread_watchers",
        query: this.client
          .from("discussion_thread_watchers")
          .select("*")
          .eq("user_id", this._userId)
          .eq("class_id", this.courseId),
        realtimeFilter: { user_id: this._userId, class_id: this.courseId },
        classRealTimeController: this.classRealTimeController
      });
    }
    return this._discussionThreadWatchers;
  }

  get discussionTopicFollowers(): TableController<"discussion_topic_followers"> {
    if (!this._discussionTopicFollowers) {
      this._discussionTopicFollowers = new TableController({
        client: this.client,
        table: "discussion_topic_followers",
        query: this.client
          .from("discussion_topic_followers")
          .select("*")
          .eq("user_id", this._userId)
          .eq("class_id", this.courseId),
        realtimeFilter: { user_id: this._userId, class_id: this.courseId },
        classRealTimeController: this.classRealTimeController
      });
    }
    return this._discussionTopicFollowers;
  }

  get notifications(): TableController<"notifications"> {
    if (!this._notifications) {
      this._notifications = new TableController({
        client: this.client,
        table: "notifications",
        query: this.client.from("notifications").select("*").eq("class_id", this.courseId).eq("user_id", this._userId),
        classRealTimeController: this.classRealTimeController
      });
    }
    return this._notifications;
  }

  get profiles(): TableController<"profiles"> {
    if (!this._profiles) {
      this._profiles = new TableController({
        client: this.client,
        table: "profiles",
        query: this.client.from("profiles").select("*").eq("class_id", this.courseId),
        classRealTimeController: this.classRealTimeController,
        initialData: this._takeInitialDataSlice("profiles")
      });
    }
    return this._profiles;
  }

  get discussionThreadTeasers(): TableController<"discussion_threads"> {
    if (!this._discussionThreadTeasers) {
      const courseId = this.courseId;
      // Include current root threads AND threads that *used* to be roots but were
      // marked as a duplicate (root_class_id is nulled on merge, duplicate_marked_at
      // is set). Keeping duplicate-marked rows in the controller means the cheap
      // since-watermark catch-up will see the merge UPDATE — without this we'd
      // need a full refetch to evict stale SSR teasers after a duplicate-merge.
      // The display layer filters duplicate_marked_at != null out of the feed.
      this._discussionThreadTeasers = new TableController({
        client: this.client,
        table: "discussion_threads",
        query: this.client
          .from("discussion_threads")
          .select("*")
          .eq("class_id", courseId)
          .or(`root_class_id.eq.${courseId},duplicate_marked_at.not.is.null`),
        classRealTimeController: this.classRealTimeController,
        realtimeFilter: (row) =>
          row.class_id === courseId && (row.root_class_id === courseId || row.duplicate_marked_at != null),
        initialData: this._initialData?.discussionThreadTeasers
      });
    }
    return this._discussionThreadTeasers;
  }

  /**
   * Look up cached rows for a thread the user previously visited. Returns
   * undefined on miss. Hits are reordered to MRU position so the LRU
   * eviction in {@link cacheDiscussionThreadRows} keeps the most-useful
   * entries.
   */
  getCachedDiscussionThreadRows(rootId: number): DiscussionThread[] | undefined {
    const rows = this._discussionThreadRowsCache.get(rootId);
    if (!rows) return undefined;
    // Mark as MRU by re-inserting (Map preserves insertion order).
    this._discussionThreadRowsCache.delete(rootId);
    this._discussionThreadRowsCache.set(rootId, rows);
    return rows;
  }

  /**
   * Snapshot a per-thread `TableController`'s rows for fast rehydration on
   * the user's next visit. Strips the controller's `__db_pending` flag so
   * the rows are clean inputs for `TableController.initialData`.
   *
   * No-op on empty inputs — caching `[]` would teach the next mount that
   * the thread has no children, which would briefly hide them while the
   * since-watermark refetch finishes. Better to just refetch.
   */
  cacheDiscussionThreadRows(rootId: number, rows: readonly DiscussionThread[]): void {
    if (rows.length === 0) return;
    // Defensive copy + strip controller-private metadata. Spread is safe:
    // these rows are about to be passed back through `TableController` which
    // re-stamps `__db_pending` itself.
    const cleaned = rows.map((r) => {
      const copy = { ...r } as DiscussionThread & { __db_pending?: boolean };
      delete copy.__db_pending;
      return copy as DiscussionThread;
    });
    // Re-insert (or insert) at MRU position.
    this._discussionThreadRowsCache.delete(rootId);
    this._discussionThreadRowsCache.set(rootId, cleaned);
    // LRU eviction. `Map.keys().next()` returns the oldest key in
    // insertion order — exactly what we want.
    while (this._discussionThreadRowsCache.size > CourseController._DISCUSSION_THREAD_CACHE_LIMIT) {
      const oldest = this._discussionThreadRowsCache.keys().next();
      if (oldest.done) break;
      this._discussionThreadRowsCache.delete(oldest.value);
    }
  }

  /**
   * Best-effort prefetch of a thread's rows so the user's actual click feels
   * instant. Wired on hover/focus from `<PostRow>`.
   *
   * - Cache hit → returns a resolved promise without touching the network.
   * - In-flight coalesce → repeated calls during the same hover collapse
   *   into one round trip.
   * - Errors are silently swallowed: a failed prefetch is harmless — the
   *   user will simply pay the cost on click as if prefetch hadn't
   *   existed.
   *
   * Runs as a single non-paginated SELECT (PostgREST default cap ~1000 rows).
   * Threads with >1000 replies are vanishingly rare in practice; if one
   * shows up, the cache is incomplete but still useful — the
   * `_needsCatchUpAfterInitialDataHydration` path on the per-thread
   * `TableController` fills the gap once the user actually navigates in.
   */
  prefetchDiscussionThread(rootId: number): Promise<void> {
    if (this._discussionThreadRowsCache.has(rootId)) {
      // Mark as MRU so the entry doesn't get evicted right before the user
      // actually clicks it.
      this.getCachedDiscussionThreadRows(rootId);
      return Promise.resolve();
    }
    const inFlight = this._discussionThreadPrefetches.get(rootId);
    if (inFlight) return inFlight;

    const promise = (async () => {
      try {
        const { data, error } = await this.client
          .from("discussion_threads")
          .select("*")
          .eq("root", rootId)
          .order("created_at", { ascending: true });
        if (error) throw error;
        if (data && data.length > 0) {
          this.cacheDiscussionThreadRows(rootId, data as DiscussionThread[]);
        }
      } catch {
        // best-effort; ignore
      } finally {
        this._discussionThreadPrefetches.delete(rootId);
      }
    })();
    this._discussionThreadPrefetches.set(rootId, promise);
    return promise;
  }

  get tags(): TableController<"tags"> {
    if (!this._tags) {
      this._tags = new TableController({
        client: this.client,
        table: "tags",
        query: this.client.from("tags").select("*").eq("class_id", this.courseId),
        classRealTimeController: this.classRealTimeController,
        initialData: this._initialData?.tags
      });
    }
    return this._tags;
  }

  get labSections(): TableController<"lab_sections"> {
    if (!this._labSections) {
      this._labSections = new TableController({
        client: this.client,
        table: "lab_sections",
        query: this.client.from("lab_sections").select("*").eq("class_id", this.courseId),
        classRealTimeController: this.classRealTimeController,
        initialData: this._initialData?.labSections
      });
    }
    return this._labSections;
  }

  get labSectionMeetings(): TableController<"lab_section_meetings"> {
    if (!this._labSectionMeetings) {
      this._labSectionMeetings = new TableController({
        client: this.client,
        table: "lab_section_meetings",
        query: this.client.from("lab_section_meetings").select("*").eq("class_id", this.courseId),
        classRealTimeController: this.classRealTimeController,
        initialData: this._initialData?.labSectionMeetings
      });
    }
    return this._labSectionMeetings;
  }

  get labSectionLeaders(): TableController<"lab_section_leaders"> {
    if (!this._labSectionLeaders) {
      this._labSectionLeaders = new TableController({
        client: this.client,
        table: "lab_section_leaders",
        query: this.client.from("lab_section_leaders").select("*").eq("class_id", this.courseId),
        classRealTimeController: this.classRealTimeController,
        realtimeFilter: { class_id: this.courseId },
        initialData: this._initialData?.labSectionLeaders
      });
    }
    return this._labSectionLeaders;
  }

  get classSections(): TableController<"class_sections"> {
    if (!this._classSections) {
      this._classSections = new TableController({
        client: this.client,
        table: "class_sections",
        query: this.client.from("class_sections").select("*").eq("class_id", this.courseId),
        classRealTimeController: this.classRealTimeController,
        initialData: this._initialData?.classSections
      });
    }
    return this._classSections;
  }

  get classRoles() {
    return (this._classRoles ??= new TableController({
      onError: () =>
        toaster.error({ title: "Staff roles could not be refreshed", description: "Reload the page to try again." }),
      client: this.client,
      table: "class_roles",
      query: this.client.from("class_roles").select("*").eq("class_id", this.courseId),
      classRealTimeController: this.classRealTimeController,
      realtimeFilter: { class_id: this.courseId },
      enableAutoRefetch: true
    }));
  }

  get roleCapabilities() {
    return (this._roleCapabilities ??= new TableController({
      onError: () =>
        toaster.error({ title: "Staff roles could not be refreshed", description: "Reload the page to try again." }),
      client: this.client,
      table: "role_capabilities",
      keyColumns: ["role_id", "capability"],
      query: this.client
        .from("role_capabilities")
        .select("*, class_roles!inner(class_id)")
        .eq("class_roles.class_id", this.courseId),
      selectForSingleRow: "*, class_roles!inner(class_id)",
      classRealTimeController: this.classRealTimeController,
      // The staff channel scopes row broadcasts to this course; payloads have no class_id.
      enableAutoRefetch: true
    }));
  }

  get capabilities() {
    return (this._capabilities ??= new TableController({
      onError: () =>
        toaster.error({ title: "Staff roles could not be refreshed", description: "Reload the page to try again." }),
      client: this.client,
      table: "capabilities",
      keyColumns: ["name"],
      query: this.client.from("capabilities").select("*")
    }));
  }

  get userRolesWithProfiles(): TableController<
    "user_roles",
    "*, profiles!private_profile_id(*, assignment_groups_members!assignment_groups_members_profile_id_fkey(*)), users(*)"
  > {
    if (!this._userRolesWithProfiles) {
      const staffSelect =
        "*, profiles!private_profile_id(*, assignment_groups_members!assignment_groups_members_profile_id_fkey(*)), users(*)";
      let query = this.client.from("user_roles").select(staffSelect).eq("class_id", this.courseId);
      if (!this.canViewFullClassUserRoles) {
        query = query.eq("user_id", this._userId);
      }
      this._userRolesWithProfiles = new TableController({
        client: this.client,
        table: "user_roles",
        query,
        selectForSingleRow: staffSelect,
        classRealTimeController: this.classRealTimeController,
        initialData: this._takeInitialDataSlice("userRolesWithProfiles"),
        autoFetchMissingRows: this.canViewFullClassUserRoles
      });
    }
    return this._userRolesWithProfiles;
  }

  get studentDeadlineExtensions(): TableController<"student_deadline_extensions"> {
    if (!this._studentDeadlineExtensions) {
      let query = this.client.from("student_deadline_extensions").select("*").eq("class_id", this.courseId);
      if (!this.isStaff) {
        const profileId = this.classRealTimeController.profileId;
        if (profileId) {
          query = query.or(`student_id.eq.${profileId}`);
        }
      }
      this._studentDeadlineExtensions = new TableController({
        client: this.client,
        table: "student_deadline_extensions",
        query,
        classRealTimeController: this.classRealTimeController,
        initialData: this._initialData?.studentDeadlineExtensions
      });
    }
    return this._studentDeadlineExtensions;
  }

  get assignmentDueDateExceptions(): TableController<"assignment_due_date_exceptions"> {
    if (!this._assignmentDueDateExceptions) {
      let query = this.client.from("assignment_due_date_exceptions").select("*").eq("class_id", this.courseId);
      if (!this.isStaff) {
        // For students, filter to only their exceptions by joining with user_roles
        // Match: student_id matches their private_profile_id OR assignment_group_id for a group they're in
        const profileId = this.classRealTimeController.profileId;
        if (profileId) {
          // Filter by student_id matching profile OR assignment_group_id (RLS will filter groups)
          query = query.or(`student_id.eq.${profileId},assignment_group_id.not.is.null`);
        }
      }
      this._assignmentDueDateExceptions = new TableController({
        client: this.client,
        table: "assignment_due_date_exceptions",
        query,
        classRealTimeController: this.classRealTimeController,
        initialData: this._initialData?.assignmentDueDateExceptions
      });
    }
    return this._assignmentDueDateExceptions;
  }

  get assignments(): TableController<"assignments"> {
    if (!this._assignments) {
      this._assignments = new TableController({
        client: this.client,
        table: "assignments",
        query: this.client
          .from("assignments")
          .select("*")
          .eq("class_id", this.courseId)
          .order("due_date", { ascending: true })
          .order("id", { ascending: true }),
        classRealTimeController: this.classRealTimeController,
        initialData: this._initialData?.assignments
      });
    }
    return this._assignments;
  }

  get assignmentGroupsWithMembers(): TableController<
    "assignment_groups",
    "*, assignment_groups_members(*), mentor:profiles!assignment_groups_mentor_profile_id_fkey(name)"
  > {
    if (!this._assignmentGroupsWithMembers) {
      this._assignmentGroupsWithMembers = new TableController({
        client: this.client,
        table: "assignment_groups",
        query: this.client
          .from("assignment_groups")
          .select("*, assignment_groups_members(*), mentor:profiles!assignment_groups_mentor_profile_id_fkey(name)")
          .eq("class_id", this.courseId),
        selectForSingleRow:
          "*, assignment_groups_members(*), mentor:profiles!assignment_groups_mentor_profile_id_fkey(name)",
        classRealTimeController: this.classRealTimeController,
        initialData: this._initialData?.assignmentGroupsWithMembers
      });
    }
    return this._assignmentGroupsWithMembers;
  }

  get repositories(): TableController<"repositories"> {
    if (!this._repositories) {
      let query = this.client.from("repositories").select("*");

      if (this.isStaff) {
        // Staff can see all repositories for the class
        query = query.eq("class_id", this.courseId);
      } else {
        // Students: apply RLS restrictions to reduce data transfer
        // RLS allows viewing repos where:
        // 1. profile_id matches student's private_profile_id or public_profile_id
        // 2. OR assignment_group_id is set and student is a member
        // We filter by class_id and profile_id for individual repos,
        // and include assignment_group_id not null for group repos.
        const profileId = this.classRealTimeController.profileId;
        if (profileId) {
          query = query.eq("class_id", this.courseId).or(`profile_id.eq.${profileId},assignment_group_id.not.is.null`);
        } else {
          // Fallback: just filter by class_id if profileId is not available
          query = query.eq("class_id", this.courseId);
        }
      }

      this._repositories = new TableController({
        client: this.client,
        table: "repositories",
        query,
        classRealTimeController: this.classRealTimeController,
        initialData: this._initialData?.repositories
      });
    }
    return this._repositories;
  }

  get gradebookColumns(): TableController<"gradebook_columns"> {
    if (!this._gradebookColumns) {
      this._gradebookColumns = new TableController({
        client: this.client,
        table: "gradebook_columns",
        query: this.client.from("gradebook_columns").select("*").eq("class_id", this.courseId),
        classRealTimeController: this.classRealTimeController,
        initialData: this._initialData?.gradebookColumns
      });
    }
    return this._gradebookColumns;
  }

  get discussionThreadLikes(): TableController<"discussion_thread_likes"> {
    if (!this._discussionThreadLikes) {
      this._discussionThreadLikes = new TableController({
        client: this.client,
        table: "discussion_thread_likes",
        query: this.client
          .from("discussion_thread_likes")
          .select("*")
          .eq("creator", this.classRealTimeController.profileId),
        classRealTimeController: this.classRealTimeController,
        realtimeFilter: { creator: this.classRealTimeController.profileId }
      });
    }
    return this._discussionThreadLikes;
  }

  get discussionTopics(): TableController<"discussion_topics"> {
    if (!this._discussionTopics) {
      this._discussionTopics = new TableController({
        client: this.client,
        table: "discussion_topics",
        query: this.client.from("discussion_topics").select("*").eq("class_id", this.courseId),
        classRealTimeController: this.classRealTimeController,
        realtimeFilter: { class_id: this.courseId },
        initialData: this._initialData?.discussionTopics
      });
    }
    return this._discussionTopics;
  }

  /**
   * Calendar events for this class.
   * Students can only see office_hours events, staff can see all.
   */
  get calendarEvents(): TableController<"calendar_events"> {
    if (!this._calendarEvents) {
      let query = this.client.from("calendar_events").select("*").eq("class_id", this.courseId);

      // Students can only see office_hours events (enforced by RLS, but filter here too for efficiency)
      if (!this.isStaff) {
        query = query.eq("calendar_type", "office_hours");
      }

      query = query.order("start_time", { ascending: true }).limit(1000);

      // Realtime filter must match query constraints to prevent students from receiving
      // calendar events they shouldn't see (e.g., non-office_hours events)
      const realtimeFilter = !this.isStaff
        ? { class_id: this.courseId, calendar_type: "office_hours" }
        : { class_id: this.courseId };

      this._calendarEvents = new TableController({
        client: this.client,
        table: "calendar_events",
        query,
        classRealTimeController: this.classRealTimeController,
        realtimeFilter
      });
    }
    return this._calendarEvents;
  }

  /**
   * Staff-only settings for this class.
   * Only visible to staff (enforced by RLS).
   */
  get classStaffSettings(): TableController<"class_staff_settings"> {
    if (!this._classStaffSettings) {
      const query = this.client.from("class_staff_settings").select("*").eq("class_id", this.courseId);

      this._classStaffSettings = new TableController({
        client: this.client,
        table: "class_staff_settings",
        query,
        classRealTimeController: this.classRealTimeController,
        realtimeFilter: { class_id: this.courseId }
      });
    }
    return this._classStaffSettings;
  }

  /**
   * Discord channels for this class.
   * Only visible to staff (enforced by RLS).
   */
  get discordChannels(): TableController<"discord_channels"> {
    if (!this._discordChannels) {
      const query = this.client.from("discord_channels").select("*").eq("class_id", this.courseId);

      this._discordChannels = new TableController({
        client: this.client,
        table: "discord_channels",
        query,
        classRealTimeController: this.classRealTimeController,
        realtimeFilter: { class_id: this.courseId },
        initialData: this._initialData?.discordChannels
      });
    }
    return this._discordChannels;
  }

  /**
   * Discord messages for this class (tracks which Discord messages correspond to help requests, regrade requests, etc).
   * Only visible to staff (enforced by RLS).
   */
  get discordMessages(): TableController<"discord_messages"> {
    if (!this._discordMessages) {
      const query = this.client.from("discord_messages").select("*").eq("class_id", this.courseId);

      this._discordMessages = new TableController({
        client: this.client,
        table: "discord_messages",
        query,
        classRealTimeController: this.classRealTimeController,
        realtimeFilter: { class_id: this.courseId },
        initialData: this._initialData?.discordMessages
      });
    }
    return this._discordMessages;
  }

  get livePolls(): TableController<"live_polls"> {
    if (!this._livePolls) {
      this._livePolls = new TableController({
        client: this.client,
        table: "live_polls",
        query: this.client
          .from("live_polls")
          .select("*")
          .eq("class_id", this.courseId)
          .order("created_at", { ascending: false }),
        classRealTimeController: this.classRealTimeController,
        realtimeFilter: { class_id: this.courseId }
      });
    }
    return this._livePolls;
  }

  get surveys(): TableController<"surveys"> {
    if (!this._surveys) {
      this._surveys = new TableController({
        client: this.client,
        table: "surveys",
        query: this.client
          .from("surveys")
          .select("*")
          .eq("class_id", this.courseId)
          .is("deleted_at", null)
          .order("created_at", { ascending: false }),
        classRealTimeController: this.classRealTimeController,
        realtimeFilter: { class_id: this.courseId },
        initialData: this._initialData?.surveys
      });
    }
    return this._surveys;
  }

  get surveySeries(): TableController<"survey_series"> {
    if (!this._surveySeries) {
      this._surveySeries = new TableController({
        client: this.client,
        table: "survey_series",
        query: this.client.from("survey_series").select("*").eq("class_id", this.courseId).order("name"),
        classRealTimeController: this.classRealTimeController,
        realtimeFilter: { class_id: this.courseId }
      });
    }
    return this._surveySeries;
  }

  private genericDataSubscribers: { [key in string]: Map<number, UpdateCallback<unknown>[]> } = {};
  private genericData: { [key in string]: Map<number, unknown> } = {};
  private genericDataListSubscribers: { [key in string]: UpdateCallback<unknown>[] } = {};
  private genericDataTypeToId: { [key in string]: (item: unknown) => number } = {};
  private _course: Course | undefined;

  set course(course: Course) {
    this._course = course;
  }
  get course() {
    if (this._course === undefined) {
      throw new Error("Course not loaded");
    }
    return this._course;
  }

  registerGenericDataType(typeName: string, idGetter: (item: never) => number) {
    if (!this.genericDataTypeToId[typeName]) {
      this.genericDataTypeToId[typeName] = idGetter as (item: unknown) => number;
      this.genericDataSubscribers[typeName] = new Map();
      this.genericDataListSubscribers[typeName] = [];
    }
  }

  setGeneric(typeName: string, data: unknown[]) {
    if (!this.genericData[typeName]) {
      this.genericData[typeName] = new Map();
    }
    const idGetter = this.genericDataTypeToId[typeName];
    for (const item of data) {
      const id = idGetter(item);
      this.genericData[typeName].set(id, item);
      const itemSubscribers = this.genericDataSubscribers[typeName]?.get(id) || [];
      itemSubscribers.forEach((cb) => cb(item));
    }
    const listSubscribers = this.genericDataListSubscribers[typeName] || [];
    listSubscribers.forEach((cb) => cb(Array.from(this.genericData[typeName].values())));
  }
  listGenericData<T>(typeName: string, callback?: UpdateCallback<T[]>): { unsubscribe: Unsubscribe; data: T[] } {
    const subscribers = this.genericDataListSubscribers[typeName] || [];
    if (callback) {
      subscribers.push(callback as UpdateCallback<unknown>);
      this.genericDataListSubscribers[typeName] = subscribers;
    }
    const currentData = this.genericData[typeName]?.values() || [];
    return {
      unsubscribe: () => {
        this.genericDataListSubscribers[typeName] =
          this.genericDataListSubscribers[typeName]?.filter((cb) => cb !== callback) || [];
      },
      data: Array.from(currentData) as T[]
    };
  }
  getValueWithSubscription<T>(
    typeName: string,
    id: number | ((item: T) => boolean),
    callback?: UpdateCallback<T>
  ): { unsubscribe: Unsubscribe; data: T | undefined } {
    if (!this.genericDataTypeToId[typeName]) {
      throw new Error(`No id getter for type ${typeName}`);
    }
    if (typeof id === "function") {
      const relevantIds = Array.from(this.genericData[typeName]?.keys() || []).filter((_id) =>
        id(this.genericData[typeName]?.get(_id) as T)
      );
      if (relevantIds.length == 0) {
        return {
          unsubscribe: () => {},
          data: undefined
        };
      } else if (relevantIds.length == 1) {
        const id = relevantIds[0];
        const subscribers = this.genericDataSubscribers[typeName]?.get(id) || [];
        if (callback) {
          this.genericDataSubscribers[typeName]?.set(id, [...subscribers, callback as UpdateCallback<unknown>]);
        }
        return {
          unsubscribe: () => {
            this.genericDataSubscribers[typeName]?.set(
              id,
              subscribers.filter((cb) => cb !== callback)
            );
          },
          data: this.genericData[typeName]?.get(id) as T | undefined
        };
      } else {
        throw new Error(`Multiple ids found for type ${typeName}`);
      }
    } else if (typeof id === "number") {
      const subscribers = this.genericDataSubscribers[typeName]?.get(id) || [];
      if (callback) {
        this.genericDataSubscribers[typeName]?.set(id, [...subscribers, callback as UpdateCallback<unknown>]);
      }
      return {
        unsubscribe: () => {
          this.genericDataSubscribers[typeName]?.set(
            id,
            subscribers.filter((cb) => cb !== callback)
          );
        },
        data: this.genericData[typeName]?.get(id) as T | undefined
      };
    } else {
      throw new Error(`Invalid id type ${typeof id}`);
    }
  }
  handleGenericDataEvent(typeName: string, event: LiveEvent) {
    const body = event.payload;
    const idGetter = this.genericDataTypeToId[typeName];
    const id = idGetter(body);
    if (event.type === "created") {
      this.genericData[typeName].set(id, body);
      this.genericDataSubscribers[typeName]?.get(id)?.forEach((cb) => cb(body));
      this.genericDataListSubscribers[typeName]?.forEach((cb) => cb(Array.from(this.genericData[typeName].values())));
    } else if (event.type === "updated") {
      this.genericData[typeName].set(id, body);
      this.genericDataSubscribers[typeName]?.get(id)?.forEach((cb) => cb(body));
      this.genericDataListSubscribers[typeName]?.forEach((cb) => cb(Array.from(this.genericData[typeName].values())));
    } else if (event.type === "deleted") {
      this.genericData[typeName].delete(id);
      this.genericDataSubscribers[typeName]?.get(id)?.forEach((cb) => cb(undefined));
      this.genericDataListSubscribers[typeName]?.forEach((cb) => cb(Array.from(this.genericData[typeName].values())));
    }
  }

  getDiscussionThreadTeaser(
    id: number,
    callback?: UpdateCallback<DiscussionThreadTeaser>
  ): { unsubscribe: Unsubscribe; data: DiscussionThreadTeaser | undefined } {
    if (callback) {
      return this.discussionThreadTeasers.getById(id, (data) => {
        if (data) callback(data as DiscussionThreadTeaser);
      });
    }
    return this.discussionThreadTeasers.getById(id);
  }

  listDiscussionThreadTeasers(callback?: UpdateCallback<DiscussionThreadTeaser[]>): {
    unsubscribe: Unsubscribe;
    data: DiscussionThreadTeaser[];
  } {
    if (callback) {
      return this.discussionThreadTeasers.list((data) => {
        callback(data as DiscussionThreadTeaser[]);
      });
    }
    const result = this.discussionThreadTeasers.list();
    return {
      unsubscribe: result.unsubscribe,
      data: result.data as DiscussionThreadTeaser[]
    };
  }

  getDiscussionThreadReadStatus(
    threadId: number,
    callback?: UpdateCallback<DiscussionThreadReadWithAllDescendants>
  ): { unsubscribe: Unsubscribe; data: DiscussionThreadReadWithAllDescendants | undefined | null } {
    // For now, return simple read status - complex computation can be added later if needed
    if (callback) {
      const result = this.discussionThreadReadStatus.getById(threadId, (data) => {
        if (data) {
          const converted = {
            ...data,
            numReadDescendants: 0,
            current_children_count: 0
          } as DiscussionThreadReadWithAllDescendants;
          callback(converted);
        } else {
          // Handle the case where data is undefined - the callback is optional so we can skip it
          return;
        }
      });
      return {
        unsubscribe: result.unsubscribe,
        data: result.data
          ? ({
              ...result.data,
              numReadDescendants: 0,
              current_children_count: 0
            } as DiscussionThreadReadWithAllDescendants)
          : null
      };
    }
    const result = this.discussionThreadReadStatus.getById(threadId);
    const convertedData = result.data
      ? ({ ...result.data, numReadDescendants: 0, current_children_count: 0 } as DiscussionThreadReadWithAllDescendants)
      : null;
    return {
      unsubscribe: result.unsubscribe,
      data: convertedData
    };
  }

  get isStaff() {
    return this.role === "instructor" || this.role === "grader";
  }

  /**
   * Full class roster in `user_roles` (matches `fetchCourseControllerData` / SSR `isStaff` for queries).
   * Platform admins are not `isStaff` in the course sense but still receive the unfiltered query on the server.
   */
  private get canViewFullClassUserRoles(): boolean {
    return this.role === "instructor" || this.role === "grader" || this.role === "admin";
  }

  getUserRole(user_id: string) {
    const result = this.userRolesWithProfiles.list();
    return result.data.find((role) => role.user_id === user_id);
  }

  getUserRoleByPrivateProfileId(private_profile_id: string) {
    const result = this.userRolesWithProfiles.list();
    return result.data.find((role) => role.private_profile_id === private_profile_id);
  }

  getTagsForProfile(
    profile_id: string,
    callback?: UpdateCallback<Tag[]>
  ): { unsubscribe: Unsubscribe; data: Tag[] | undefined } {
    const result = this.tags.list((data) => {
      const filtered = data.filter((t) => t.profile_id === profile_id);
      if (callback) callback(filtered);
    });
    return {
      unsubscribe: result.unsubscribe,
      data: result.data.filter((t) => t.profile_id === profile_id)
    };
  }

  listTags(callback?: UpdateCallback<Tag[]>): { unsubscribe: Unsubscribe; data: Tag[] } {
    return this.tags.list(callback);
  }
  getRoster() {
    const result = this.userRolesWithProfiles.list();
    return result.data.filter((role) => role.role === "student");
  }

  getRosterWithUserInfo(callback?: UpdateCallback<UserRoleWithUser[]>): {
    unsubscribe: Unsubscribe;
    data: UserRoleWithUser[];
  } {
    const mapToStudentUserRoles = (data: unknown[]): UserRoleWithUser[] =>
      (data as UserRoleWithPrivateProfileAndUser[]).filter((role) => role.role === "student").map((role) => role);

    if (callback) {
      const result = this.userRolesWithProfiles.list((data) => {
        callback(mapToStudentUserRoles(data));
      });
      return {
        unsubscribe: result.unsubscribe,
        data: mapToStudentUserRoles(result.data)
      };
    }

    const result = this.userRolesWithProfiles.list();
    return {
      unsubscribe: result.unsubscribe,
      data: mapToStudentUserRoles(result.data)
    };
  }

  getProfileBySisId(sis_id: number) {
    const userRoles = this.userRolesWithProfiles.list();
    const role = userRoles.data.find((role) => role.users.sis_user_id === sis_id);
    return role?.profiles;
  }
  setObfuscatedGradesMode(val: boolean) {
    this._isObfuscatedGrades = val;
    this.isObfuscatedGradesListeners.forEach((cb) => cb(val));
  }
  setOnlyShowGradesFor(val: string) {
    this._onlyShowGradesFor = val;
    this.onlyShowGradesForListeners.forEach((cb) => cb(val));
  }
  get isObfuscatedGrades() {
    return this._isObfuscatedGrades;
  }
  get onlyShowGradesFor() {
    return this._onlyShowGradesFor;
  }
  subscribeObfuscatedGradesMode(cb: (val: boolean) => void) {
    this.isObfuscatedGradesListeners.push(cb);
    return () => {
      this.isObfuscatedGradesListeners = this.isObfuscatedGradesListeners.filter((fn) => fn !== cb);
    };
  }
  subscribeOnlyShowGradesFor(cb: (val: string) => void) {
    this.onlyShowGradesForListeners.push(cb);
    return () => {
      this.onlyShowGradesForListeners = this.onlyShowGradesForListeners.filter((fn) => fn !== cb);
    };
  }

  /**
   * Gets lab sections with optional callback for updates
   */
  listLabSections(callback?: UpdateCallback<LabSection[]>): { unsubscribe: Unsubscribe; data: LabSection[] } {
    return this.labSections.list(callback);
  }

  /**
   * Gets lab section meetings with optional callback for updates
   */
  listLabSectionMeetings(callback?: UpdateCallback<LabSectionMeeting[]>): {
    unsubscribe: Unsubscribe;
    data: LabSectionMeeting[];
  } {
    return this.labSectionMeetings.list(callback);
  }

  /**
   * Gets the lab section ID for a given student profile ID
   */
  getStudentLabSectionId(studentPrivateProfileId: string): number | null {
    const result = this.userRolesWithProfiles.list();
    const userRole = result.data.find((role) => role.private_profile_id === studentPrivateProfileId);
    return userRole?.lab_section_id || null;
  }

  /**
   * Calculates the effective due date for an assignment and student, considering lab-based scheduling
   * WARNING: If lab sections are not yet loaded, this will throw an error. Clients must check isLoaded first.
   */
  calculateEffectiveDueDate(
    assignment: Assignment,
    {
      studentPrivateProfileId,
      labSectionId: labSectionIdOverride
    }: { studentPrivateProfileId: string; labSectionId?: number }
  ): Date {
    if (!studentPrivateProfileId && !labSectionIdOverride) {
      throw new Error("No student private profile ID or lab section ID override provided");
    }
    // `== null`, not a falsy check: `minutes_due_after_lab = 0` means "due exactly at the end of
    // lab", and calculate_effective_due_date only falls back when the column is NULL. A falsy
    // check sent zero-offset assignments to the plain due date, a whole meeting cycle later.
    if (assignment.minutes_due_after_lab == null) {
      return new Date(assignment.due_date);
    }

    const labSectionId = labSectionIdOverride || this.getStudentLabSectionId(studentPrivateProfileId);
    if (!labSectionId) {
      // Student not in a lab section, falling back to original due date
      return new Date(assignment.due_date);
    }
    const labSectionResult = this.labSections.list();
    const labSection = labSectionResult.data.find((section) => section.id === labSectionId);
    if (!labSection) {
      throw new Error("Lab section not found");
    }

    // Find the most recent lab section meeting that has ENDED by the assignment's original due
    // date. Delegated to lib/labDueDate so this agrees with calculate_effective_due_date, with
    // useAssignmentDueDate below, and with the assignment form's preview -- the date-only string
    // comparison this used to do dropped a meeting that ended before a late-in-the-day deadline.
    const assignmentDueDate = new Date(assignment.due_date);
    const labMeetingResult = this.labSectionMeetings.list();
    const effectiveDueDate = calculateLabBasedDueDate({
      meetings: labMeetingResult.data.filter((meeting) => meeting.lab_section_id === labSectionId),
      endTime: labSection.end_time,
      timeZone: this.course.time_zone ?? "America/New_York",
      assignmentDueDate,
      minutesDueAfterLab: assignment.minutes_due_after_lab
    });

    if (!effectiveDueDate) {
      return new Date(assignment.due_date);
    }

    return effectiveDueDate;
  }

  // All data loading is handled by TableController instances
  get isDataLoaded() {
    // Consider only instantiated controllers to avoid triggering lazy creation
    const createdControllers: Array<
      | TableController<"class_roles">
      | TableController<"role_capabilities", "*, class_roles!inner(class_id)">
      | TableController<"capabilities">
      | TableController<"profiles">
      | TableController<"discussion_threads">
      | TableController<"discussion_thread_read_status">
      | TableController<"tags">
      | TableController<"lab_sections">
      | TableController<"class_sections">
      | TableController<"lab_section_meetings">
      | TableController<
          "user_roles",
          "*, profiles!private_profile_id(*, assignment_groups_members!assignment_groups_members_profile_id_fkey(*)), users(*)"
        >
      | TableController<"student_deadline_extensions">
      | TableController<"assignment_due_date_exceptions">
      | TableController<"assignments">
      | TableController<
          "assignment_groups",
          "*, assignment_groups_members(*), mentor:profiles!assignment_groups_mentor_profile_id_fkey(name)"
        >
    > = [];
    if (this._profiles) createdControllers.push(this._profiles);
    if (this._classRoles) createdControllers.push(this._classRoles);
    if (this._roleCapabilities) createdControllers.push(this._roleCapabilities);
    if (this._capabilities) createdControllers.push(this._capabilities);
    if (this._userRolesWithProfiles) createdControllers.push(this._userRolesWithProfiles);
    if (this._discussionThreadTeasers) createdControllers.push(this._discussionThreadTeasers);
    if (this._discussionThreadReadStatus) createdControllers.push(this._discussionThreadReadStatus);
    if (this._tags) createdControllers.push(this._tags);
    if (this._labSections) createdControllers.push(this._labSections);
    if (this._labSectionMeetings) createdControllers.push(this._labSectionMeetings);
    if (this._studentDeadlineExtensions) createdControllers.push(this._studentDeadlineExtensions);
    if (this._assignmentDueDateExceptions) createdControllers.push(this._assignmentDueDateExceptions);
    if (this._assignments) createdControllers.push(this._assignments);
    if (this._assignmentGroupsWithMembers) createdControllers.push(this._assignmentGroupsWithMembers);
    if (this._classSections) createdControllers.push(this._classSections);

    return createdControllers.every((c) => c.ready);
  }

  // Close method to clean up TableController instances
  close(): void {
    this._classRoles?.close();
    this._roleCapabilities?.close();
    this._capabilities?.close();
    this._profiles?.close();
    this._userRolesWithProfiles?.close();
    this._discussionThreadTeasers?.close();
    this._discussionThreadReadStatus?.close();
    this._discussionThreadWatchers?.close();
    this._discussionTopicFollowers?.close();
    this._discussionThreadLikes?.close();
    this._discussionTopics?.close();
    this._tags?.close();
    this._labSections?.close();
    this._labSectionMeetings?.close();
    this._labSectionLeaders?.close();
    this._labSectionLeaders = undefined;
    this._studentDeadlineExtensions?.close();
    this._assignmentDueDateExceptions?.close();
    this._assignments?.close();
    this._assignmentGroupsWithMembers?.close();
    this._classSections?.close();
    this._calendarEvents?.close();
    this._calendarEvents = undefined;
    this._classStaffSettings?.close();
    this._classStaffSettings = undefined;
    this._discordChannels?.close();
    this._discordChannels = undefined;
    this._discordMessages?.close();
    this._discordMessages = undefined;
    this._livePolls?.close();
    this._surveys?.close();
    this._surveySeries?.close();

    this._discussionThreadRowsCache.clear();
    this._discussionThreadPrefetches.clear();

    if (this._classRealTimeController) {
      this._classRealTimeController.close();
    }
  }
}

function CourseProvider({
  controller,
  initialCourse,
  children
}: {
  controller: CourseController;
  initialCourse: Course;
  children: React.ReactNode;
}) {
  const [course, setCourse] = useState(initialCourse);

  useEffect(() => {
    setCourse(initialCourse);
  }, [initialCourse]);

  useEffect(() => {
    const unsubscribe = controller.classRealTimeController.subscribeToClassesUpdate((updatedCourse) => {
      setCourse((current) => ({ ...current, ...updatedCourse }));
    });
    return unsubscribe;
  }, [controller]);

  useEffect(() => {
    controller.course = course;
  }, [course, controller]);

  return <CourseContext.Provider value={course}>{children}</CourseContext.Provider>;
}

function CourseControllerProviderImpl({ controller }: { controller: CourseController }) {
  const { user } = useAuthState();
  const isReadOnly = useIsReadOnly();

  useCourseNotificationsQuery(controller, user?.id, isReadOnly);

  const { data: threadWatches } = useList<DiscussionThreadWatcher>({
    resource: "discussion_thread_watchers",
    queryOptions: {
      staleTime: Infinity,
      cacheTime: Infinity,
      enabled: !!user?.id
    },
    filters: [
      {
        field: "user_id",
        operator: "eq",
        value: user?.id
      }
    ],
    pagination: {
      pageSize: 1000
    },
    // liveMode: "manual",
    onLiveEvent: (event) => {
      controller.handleGenericDataEvent("discussion_thread_watchers", event);
    }
  });
  useEffect(() => {
    controller.registerGenericDataType(
      "discussion_thread_watchers",
      (item: DiscussionThreadWatcher) => item.discussion_thread_root_id
    );
    if (threadWatches?.data) {
      controller.setGeneric("discussion_thread_watchers", threadWatches.data);
    }
  }, [controller, threadWatches?.data]);

  // Fetch help request watchers for the current user
  const { data: helpRequestWatches } = useList<HelpRequestWatcher>({
    resource: "help_request_watchers",
    queryOptions: {
      staleTime: Infinity,
      cacheTime: Infinity,
      enabled: !!user?.id
    },
    filters: [
      {
        field: "user_id",
        operator: "eq",
        value: user?.id
      }
    ],
    pagination: {
      pageSize: 1000
    },
    // liveMode: "manual",
    onLiveEvent: (event) => {
      controller.handleGenericDataEvent("help_request_watchers", event);
    }
  });
  useEffect(() => {
    controller.registerGenericDataType("help_request_watchers", (item: HelpRequestWatcher) => item.help_request_id);
    if (helpRequestWatches?.data) {
      controller.setGeneric("help_request_watchers", helpRequestWatches.data);
    }
  }, [controller, helpRequestWatches?.data]);

  return <></>;
}
const CourseControllerContext = createContext<CourseController | null>(null);

export function CourseControllerProvider({
  course_id,
  profile_id,
  role,
  children,
  initialData
}: {
  profile_id: string;
  role: Database["public"]["Enums"]["app_role"];
  course_id: number;
  children: React.ReactNode;
  initialData?: CourseControllerInitialData;
}) {
  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  const [_classRealTimeController, setClassRealTimeController] = useState<ClassRealTimeController | null>(null);
  const [courseController, setCourseController] = useState<CourseController | null>(null);
  const { user } = useAuthState();
  const userId = user?.id;
  const { role: enrollment } = useClassProfiles();

  // Use ref for initialData so it doesn't trigger effect re-runs.
  // initialData is SSR-provided and gets a new object reference on every server render,
  // which would otherwise cause unnecessary CourseController/ClassRealTimeController recreation.
  const initialDataRef = useRef(initialData);
  initialDataRef.current = initialData;

  // Initialize ClassRealTimeController and ensure it is started before use
  useEffect(() => {
    if (userId) {
      let cancelled = false;
      const client = createClient();
      const realTimeController = new ClassRealTimeController({
        client,
        classId: course_id,
        profileId: profile_id,
        isStaff: role === "instructor" || role === "grader"
      });
      const _courseController = new CourseController(
        role,
        course_id,
        client,
        realTimeController,
        userId,
        initialDataRef.current
      );
      setCourseController(_courseController);
      const start = async () => {
        try {
          await realTimeController.start();

          if (cancelled) {
            _courseController?.close();
            await realTimeController.close();
            return;
          }

          // Initialize the critical controllers now that everything is stable
          _courseController.initializeEagerControllers();

          setClassRealTimeController(realTimeController);
        } catch (e) {
          // eslint-disable-next-line no-console
          console.error("Failed to start ClassRealTimeController:", e);
          _courseController?.close();
          await realTimeController.close();
        }
      };
      start();

      return () => {
        cancelled = true;
        _courseController?.close();
        realTimeController.close();
      };
    }
  }, [course_id, profile_id, role, userId]);

  if (!courseController || !userId) {
    return (
      <Box display="flex" justifyContent="center" alignItems="center" height="100vh">
        <Spinner />
      </Box>
    );
  }

  return (
    <CourseControllerContext.Provider value={courseController}>
      <CourseProvider controller={courseController} initialCourse={enrollment.classes}>
        <CourseControllerProviderImpl controller={courseController} />
        {children}
      </CourseProvider>
    </CourseControllerContext.Provider>
  );
}

export function formatWithTimeZone(date: string, timeZone: string) {
  const dateObj = new Date(date);
  const timeZoneDate = TZDate.tz(timeZone);
  const offset = timeZoneDate.getTimezoneOffset();
  const offsetHours = Math.abs(Math.floor(offset / 60));
  const offsetMinutes = Math.abs(offset % 60);
  const offsetStr = `${offset < 0 ? "+" : "-"}${offsetHours.toString().padStart(2, "0")}:${offsetMinutes.toString().padStart(2, "0")}`;
  return `${dateObj.toLocaleString("en-US", { timeZone })} ${offsetStr}`;
}

type SharedGroupDueDateSnapshot = {
  dueDateIso: string | null;
  dueDateLoaded: boolean;
  tokensUsed: number | null;
  tokensLoaded: boolean;
  hasSettled: boolean;
};

type SharedGroupDueDateEntry = {
  key: string;
  assignmentId: number;
  assignmentGroupId: number;
  studentPrivateProfileId: string | null;
  snapshot: SharedGroupDueDateSnapshot;
  inFlight: boolean;
  listeners: Set<(snapshot: SharedGroupDueDateSnapshot) => void>;
  cleanup?: () => void;
};

const sharedGroupDueDateEntries = new Map<string, SharedGroupDueDateEntry>();

function fetchSharedGroupDueDate(entry: SharedGroupDueDateEntry) {
  if (entry.inFlight) {
    return;
  }
  entry.inFlight = true;
  if (entry.snapshot.hasSettled && (!entry.snapshot.dueDateLoaded || !entry.snapshot.tokensLoaded)) {
    entry.snapshot = {
      ...entry.snapshot,
      hasSettled: false
    };
    entry.listeners.forEach((listener) => listener(entry.snapshot));
  }
  const client = createClient();
  void Promise.all([
    client.rpc("calculate_final_due_date", {
      assignment_id_param: entry.assignmentId,
      student_profile_id_param: entry.studentPrivateProfileId as unknown as string,
      assignment_group_id_param: entry.assignmentGroupId
    }),
    client.rpc("get_group_assignment_late_tokens_used", {
      p_assignment_id: entry.assignmentId,
      p_assignment_group_id: entry.assignmentGroupId
    })
  ])
    .then(([dueRes, tokensRes]) => {
      const dueDateIso = !dueRes.error && typeof dueRes.data === "string" ? dueRes.data : null;
      const tokensUsed = !tokensRes.error && typeof tokensRes.data === "number" ? tokensRes.data : null;
      entry.snapshot = {
        dueDateIso: dueDateIso !== null ? dueDateIso : entry.snapshot.dueDateIso,
        dueDateLoaded: dueDateIso !== null,
        tokensUsed: tokensUsed !== null ? tokensUsed : entry.snapshot.tokensUsed,
        tokensLoaded: tokensUsed !== null,
        hasSettled: true
      };
      entry.listeners.forEach((listener) => listener(entry.snapshot));
    })
    .catch(() => {
      entry.snapshot = {
        ...entry.snapshot,
        dueDateLoaded: false,
        tokensLoaded: false,
        hasSettled: true
      };
      entry.listeners.forEach((listener) => listener(entry.snapshot));
    })
    .finally(() => {
      entry.inFlight = false;
    });
}

function subscribeSharedGroupDueDate(
  params: {
    key: string;
    assignmentId: number;
    assignmentGroupId: number;
    studentPrivateProfileId: string | null;
  },
  listener: (snapshot: SharedGroupDueDateSnapshot) => void
): { initialSnapshot: SharedGroupDueDateSnapshot; unsubscribe: () => void } {
  let entry = sharedGroupDueDateEntries.get(params.key);
  if (!entry) {
    entry = {
      key: params.key,
      assignmentId: params.assignmentId,
      assignmentGroupId: params.assignmentGroupId,
      studentPrivateProfileId: params.studentPrivateProfileId,
      snapshot: { dueDateIso: null, dueDateLoaded: false, tokensUsed: null, tokensLoaded: false, hasSettled: false },
      inFlight: false,
      listeners: new Set()
    };
    const captured = entry;
    const handleFocus = () => fetchSharedGroupDueDate(captured);
    const handleVisibilityChange = () => {
      if (typeof document !== "undefined" && document.visibilityState === "visible") {
        fetchSharedGroupDueDate(captured);
      }
    };
    if (typeof window !== "undefined") {
      window.addEventListener("focus", handleFocus);
    }
    if (typeof document !== "undefined") {
      document.addEventListener("visibilitychange", handleVisibilityChange);
    }
    const intervalId =
      typeof window !== "undefined"
        ? window.setInterval(() => {
            if (typeof document === "undefined" || document.visibilityState === "visible") {
              fetchSharedGroupDueDate(captured);
            }
          }, 60_000)
        : undefined;
    entry.cleanup = () => {
      if (typeof window !== "undefined") {
        window.removeEventListener("focus", handleFocus);
        if (intervalId !== undefined) {
          window.clearInterval(intervalId);
        }
      }
      if (typeof document !== "undefined") {
        document.removeEventListener("visibilitychange", handleVisibilityChange);
      }
    };
    sharedGroupDueDateEntries.set(params.key, entry);
  }

  entry.listeners.add(listener);
  if (!entry.snapshot.hasSettled || !entry.snapshot.tokensLoaded || !entry.snapshot.dueDateLoaded) {
    fetchSharedGroupDueDate(entry);
  }

  const activeEntry = entry;
  return {
    initialSnapshot: activeEntry.snapshot,
    unsubscribe: () => {
      activeEntry.listeners.delete(listener);
      if (activeEntry.listeners.size === 0) {
        activeEntry.cleanup?.();
        sharedGroupDueDateEntries.delete(activeEntry.key);
      }
    }
  };
}

export function useAssignmentDueDate(
  assignment: { id: number; due_date: string; minutes_due_after_lab: number | null },
  options?: { studentPrivateProfileId?: string; labSectionId?: number; assignmentGroupId?: number }
) {
  const controller = useCourseController();
  const course = useCourse();
  const time_zone = course.time_zone;

  const labSections = useTableControllerTableValues(controller.labSections) as LabSection[];
  const labSectionMeetings = useTableControllerTableValues(controller.labSectionMeetings) as LabSectionMeeting[];
  const labSectionsReady = useIsTableControllerReady(controller.labSections);
  const labSectionMeetingsReady = useIsTableControllerReady(controller.labSectionMeetings);
  // A student's lab_section_id lives on their user role, not on labSections/labSectionMeetings.
  // Subscribe so this hook re-renders (and the memo below recomputes) once the role loads;
  // otherwise the lab-based due date stays stuck on the un-adjusted original due date.
  const userRoles = useTableControllerTableValues(controller.userRolesWithProfiles);
  const userRolesReady = useIsTableControllerReady(controller.userRolesWithProfiles);
  const assignmentGroups = useTableControllerTableValues(controller.assignmentGroupsWithMembers);

  const groupMemberIds = useMemo(() => {
    if (!options?.assignmentGroupId) {
      return [] as string[];
    }
    const group = assignmentGroups.find((g) => g.id === options.assignmentGroupId);
    const ids = new Set<string>();
    for (const member of group?.assignment_groups_members ?? []) {
      if (member.profile_id) {
        ids.add(member.profile_id);
      }
    }
    if (options.studentPrivateProfileId) {
      ids.add(options.studentPrivateProfileId);
    }
    return Array.from(ids);
  }, [assignmentGroups, options?.assignmentGroupId, options?.studentPrivateProfileId]);

  const dueDateExceptionsFilter = useCallback(
    (e: AssignmentDueDateException) => {
      if (e.assignment_id !== assignment.id) {
        return false;
      }
      if (options?.assignmentGroupId) {
        return (
          e.assignment_group_id === options.assignmentGroupId ||
          (e.student_id != null && groupMemberIds.includes(e.student_id))
        );
      }
      return Boolean(
        ((!options?.studentPrivateProfileId && !e.student_id) ||
          (options?.studentPrivateProfileId && e.student_id === options.studentPrivateProfileId)) &&
          !e.assignment_group_id
      );
    },
    [assignment.id, options?.studentPrivateProfileId, options?.assignmentGroupId, groupMemberIds]
  );
  const dueDateExceptions = useListTableControllerValues(
    controller.assignmentDueDateExceptions,
    dueDateExceptionsFilter
  );

  // For group assignments, share ONE authoritative RPC subscription per (assignment, group,
  // student, schedule/exception signature) across all mounted hook consumers (header, switcher,
  // self-review, late-token button) so focus/visibility/60s refreshes never multiply requests.
  const [serverGroupDueDateState, setServerGroupDueDateState] = useState<{
    key: string;
    dueDateIso: string | null;
    dueDateLoaded: boolean;
    tokensUsed: number | null;
    tokensLoaded: boolean;
    hasSettled: boolean;
  } | null>(null);
  const memberLabSectionsSignature = useMemo(() => {
    if (!options?.assignmentGroupId || !userRolesReady) {
      return "";
    }
    return groupMemberIds
      .map((memberId) => {
        const memberRole = userRoles.find((r) => r.private_profile_id === memberId);
        return `${memberId}:${memberRole?.disabled ? 1 : 0}:${memberRole?.lab_section_id ?? controller.getStudentLabSectionId(memberId) ?? ""}`;
      })
      .sort()
      .join(",");
  }, [options?.assignmentGroupId, userRolesReady, groupMemberIds, controller, userRoles]);
  const dueDateExceptionsSignature = useMemo(
    () =>
      (dueDateExceptions ?? [])
        .map((e) => `${e.id}:${e.hours}:${e.minutes}:${e.tokens_consumed}:${e.created_at}`)
        .sort()
        .join(","),
    [dueDateExceptions]
  );
  const labScheduleSignature = useMemo(() => {
    if (!options?.assignmentGroupId) {
      return "";
    }
    const sectionsSig = labSections
      .map((s) => `${s.id}:${s.day_of_week ?? ""}:${s.start_time ?? ""}:${s.end_time ?? ""}`)
      .sort()
      .join(",");
    const meetingsSig = labSectionMeetings
      .map((m) => `${m.id}:${m.lab_section_id}:${m.meeting_date}:${m.cancelled ? 1 : 0}`)
      .sort()
      .join(",");
    return `${sectionsSig}|${meetingsSig}`;
  }, [options?.assignmentGroupId, labSections, labSectionMeetings]);
  const groupDueDateKey = options?.assignmentGroupId
    ? `${assignment.id}:${options.assignmentGroupId}:${options.studentPrivateProfileId ?? ""}:${assignment.due_date}:${assignment.minutes_due_after_lab ?? ""}:${time_zone}:${userRolesReady ? 1 : 0}:${memberLabSectionsSignature}:${dueDateExceptionsSignature}:${labScheduleSignature}`
    : null;

  useEffect(() => {
    if (!options?.assignmentGroupId || !assignment.due_date || !groupDueDateKey) {
      return;
    }
    const { initialSnapshot, unsubscribe } = subscribeSharedGroupDueDate(
      {
        key: groupDueDateKey,
        assignmentId: assignment.id,
        assignmentGroupId: options.assignmentGroupId,
        studentPrivateProfileId: options.studentPrivateProfileId ?? null
      },
      (snapshot) => {
        setServerGroupDueDateState({ key: groupDueDateKey, ...snapshot });
      }
    );
    if (initialSnapshot.hasSettled) {
      setServerGroupDueDateState({ key: groupDueDateKey, ...initialSnapshot });
    }
    return unsubscribe;
  }, [
    assignment.id,
    assignment.due_date,
    options?.assignmentGroupId,
    options?.studentPrivateProfileId,
    groupDueDateKey
  ]);

  const retryGroupDueDate = useCallback(() => {
    if (!groupDueDateKey) return;
    const entry = sharedGroupDueDateEntries.get(groupDueDateKey);
    if (entry) {
      fetchSharedGroupDueDate(entry);
    }
  }, [groupDueDateKey]);

  const ret = useMemo(() => {
    if (!assignment.due_date) {
      return {
        originalDueDate: undefined,
        effectiveDueDate: undefined,
        dueDate: undefined,
        hoursExtended: undefined,
        isFinalizedEarly: false,
        hasReopenedFinalization: false,
        lateTokensConsumed: undefined,
        isGroupDueDateLoading: false,
        isGroupDueDateError: false,
        isGroupTokensLoading: false,
        isGroupDeadlineError: false,
        retryGroupDueDate,
        hasLabScheduling: false,
        labSectionId: undefined,
        time_zone
      };
    }

    const originalDueDate = new TZDate(assignment.due_date, time_zone);
    const hasLabScheduling = assignment.minutes_due_after_lab !== null;

    const computeEffectiveDueDateForLabSection = (targetLabSectionId: number | null) => {
      if (!hasLabScheduling || !labSectionsReady || !labSectionMeetingsReady || !targetLabSectionId) {
        return originalDueDate;
      }
      const labSection = labSections.find((section) => section.id === targetLabSectionId);
      if (labSection && assignment.minutes_due_after_lab !== null) {
        // Find the most recent lab section meeting that has ENDED by the assignment's original
        // due date. Delegated to lib/labDueDate so this agrees with
        // calculate_effective_due_date: filtering on the meeting's calendar date instead of its
        // end timestamp used to select a lab that had not finished yet, showing a deadline a
        // whole meeting cycle later than the one submission enforcement applies.
        const assignmentDueDate = new Date(assignment.due_date);
        const labBasedDueDate = calculateLabBasedDueDate({
          meetings: labSectionMeetings.filter((meeting) => meeting.lab_section_id === targetLabSectionId),
          endTime: labSection.end_time,
          timeZone: time_zone,
          assignmentDueDate,
          minutesDueAfterLab: assignment.minutes_due_after_lab
        });
        if (labBasedDueDate) {
          return new TZDate(labBasedDueDate, time_zone);
        }
      }
      return originalDueDate;
    };

    const getActiveEarlyFinalizationAt = (exceptions: AssignmentDueDateException[]): TZDate | null => {
      let latestNeg: AssignmentDueDateException | null = null;
      for (const e of exceptions) {
        if (e.hours < 0 || e.minutes < 0) {
          if (
            !latestNeg ||
            e.created_at > latestNeg.created_at ||
            (e.created_at === latestNeg.created_at && e.id > latestNeg.id)
          ) {
            latestNeg = e;
          }
        }
      }
      if (!latestNeg) return null;
      const reopened = exceptions.some(
        (e) =>
          e.hours * 60 + e.minutes > 0 &&
          (e.created_at > latestNeg!.created_at || (e.created_at === latestNeg!.created_at && e.id > latestNeg!.id))
      );
      return reopened ? null : new TZDate(latestNeg.created_at, time_zone);
    };

    // Group submissions use the authoritative server-computed member-aware deadline from
    // calculate_final_due_date (falling back to client-visible member data only while loading,
    // skipping teammates whose lab section is hidden by student RLS so an unknown lab section
    // never substitutes the unadjusted assignment deadline). Keep hoursExtended derived strictly
    // from actual exception rows so a teammate's later lab schedule is never misreported as a
    // fictitious extension or early finalization.
    if (options?.assignmentGroupId) {
      let bestFinalDueDate: Date | null = null;
      let bestHoursExtended = 0;
      let maxActivePosIndivTokens = 0;
      let ownIndivTokens = 0;
      let bestLabSectionId: number | null = null;

      const groupExceptions = (dueDateExceptions ?? []).filter(
        (e) => e.assignment_group_id === options.assignmentGroupId
      );
      const groupHours = groupExceptions.reduce((acc, curr) => acc + curr.hours, 0);
      const groupMinutes = groupExceptions.reduce((acc, curr) => acc + curr.minutes, 0);
      const groupTokens = groupExceptions.reduce((acc, curr) => acc + curr.tokens_consumed, 0);
      const groupFinalizedAt = getActiveEarlyFinalizationAt(groupExceptions);
      const isFinalizedEarly = groupFinalizedAt !== null;
      const hasReopenedFinalization = !isFinalizedEarly && groupExceptions.some((e) => e.hours < 0 || e.minutes < 0);

      for (const memberId of groupMemberIds) {
        const memberRole = userRolesReady ? userRoles.find((r) => r.private_profile_id === memberId) : undefined;
        // Exclude disabled/dropped members (matching SQL _effective_submission_due_date and
        // calculate_final_due_date). When lab scheduling is enabled, skip only teammates whose
        // role is inaccessible due to student RLS (!memberRole) — keep visible teammates whose
        // lab_section_id is legitimately null so they fall back to originalDueDate as SQL does.
        if (memberRole?.disabled) {
          continue;
        }
        if (hasLabScheduling && userRolesReady && !memberRole && memberId !== options.studentPrivateProfileId) {
          continue;
        }
        const memberLabSectionId =
          hasLabScheduling && userRolesReady
            ? (memberRole?.lab_section_id ?? controller.getStudentLabSectionId(memberId))
            : null;
        const memberEffective = computeEffectiveDueDateForLabSection(memberLabSectionId);
        // Match _effective_submission_due_date / calculate_final_due_date: sum a member's own
        // individual exceptions first and clamp net individual delta at >= 0 so neither a prior
        // individual early finalization nor a reopening offset (-24h + 24h) distorts the group.
        const memberOwnExceptions = (dueDateExceptions ?? []).filter((e) => e.student_id === memberId);
        const memberOwnTotalMinutes = memberOwnExceptions.reduce(
          (acc, curr) => acc + curr.hours * 60 + curr.minutes,
          0
        );
        const memberOwnTokens = memberOwnExceptions.reduce((acc, curr) => acc + curr.tokens_consumed, 0);
        if (memberOwnTokens > maxActivePosIndivTokens) {
          maxActivePosIndivTokens = memberOwnTokens;
        }
        if (memberId === options.studentPrivateProfileId) {
          ownIndivTokens = memberOwnTokens;
        }
        const memberNetIndividualMinutes = Math.max(0, memberOwnTotalMinutes);
        const memberTotalMinutes = groupHours * 60 + groupMinutes + memberNetIndividualMinutes;
        const memberHours = Math.trunc(memberTotalMinutes / 60);
        const memberFinal = addMinutes(memberEffective, memberTotalMinutes);

        if (!bestFinalDueDate || memberFinal.getTime() > bestFinalDueDate.getTime()) {
          bestFinalDueDate = memberFinal;
          bestHoursExtended = memberHours;
          bestLabSectionId = memberLabSectionId;
        }
      }

      if (!bestFinalDueDate) {
        bestHoursExtended = groupHours;
        bestFinalDueDate = addMinutes(addHours(originalDueDate, groupHours), groupMinutes);
      }

      const authoritativeServerIso =
        serverGroupDueDateState && serverGroupDueDateState.key === groupDueDateKey
          ? serverGroupDueDateState.dueDateIso
          : null;
      const authoritativeServerTokensUsed =
        serverGroupDueDateState && serverGroupDueDateState.key === groupDueDateKey
          ? serverGroupDueDateState.tokensUsed
          : null;
      const fallbackFinalDueDate =
        groupFinalizedAt && bestFinalDueDate.getTime() > groupFinalizedAt.getTime()
          ? groupFinalizedAt
          : bestFinalDueDate;
      const finalDueDate = authoritativeServerIso
        ? new TZDate(authoritativeServerIso, time_zone)
        : fallbackFinalDueDate;
      // Subtract only group-scoped exceptions from the uncapped group deadline so callers that
      // re-apply group exceptions (such as AdjustDueDateDialogContent when reopening a finalized
      // group or extending a group with a member's individual extension) calculate deltas against
      // the underlying uncapped deadline that takes effect once a positive exception lifts the cap.
      const uncappedGroupFinalDueDate =
        authoritativeServerIso && !isFinalizedEarly ? new TZDate(authoritativeServerIso, time_zone) : bestFinalDueDate;
      const effectiveDueDate = new TZDate(
        addMinutes(addHours(uncappedGroupFinalDueDate, -groupHours), -groupMinutes),
        time_zone
      );

      const fallbackGroupTokensConsumed =
        groupTokens +
        (ownIndivTokens < 0
          ? ownIndivTokens + maxActivePosIndivTokens
          : Math.max(ownIndivTokens, maxActivePosIndivTokens));
      const lateTokensConsumed =
        authoritativeServerTokensUsed !== null ? authoritativeServerTokensUsed : fallbackGroupTokensConsumed || 0;

      // Track loading/error state for `calculate_final_due_date` independently of
      // `get_group_assignment_late_tokens_used` so deadline displays (even on assignments without
      // late tokens) can avoid silently showing an unverified local fallback when student RLS may
      // hide teammates' extensions or lab schedules, while late-token controls wait for BOTH RPCs.
      const isGroupDueDateLoading = Boolean(
        groupDueDateKey &&
          (!serverGroupDueDateState ||
            serverGroupDueDateState.key !== groupDueDateKey ||
            (!serverGroupDueDateState.dueDateLoaded && !serverGroupDueDateState.hasSettled))
      );
      const isGroupDueDateError = Boolean(
        groupDueDateKey &&
          serverGroupDueDateState &&
          serverGroupDueDateState.key === groupDueDateKey &&
          serverGroupDueDateState.hasSettled &&
          !serverGroupDueDateState.dueDateLoaded
      );
      const isGroupTokensLoading = Boolean(
        groupDueDateKey &&
          (!serverGroupDueDateState ||
            serverGroupDueDateState.key !== groupDueDateKey ||
            !serverGroupDueDateState.tokensLoaded ||
            !serverGroupDueDateState.dueDateLoaded)
      );
      const isGroupDeadlineError = Boolean(
        groupDueDateKey &&
          serverGroupDueDateState &&
          serverGroupDueDateState.key === groupDueDateKey &&
          serverGroupDueDateState.hasSettled &&
          (!serverGroupDueDateState.tokensLoaded || !serverGroupDueDateState.dueDateLoaded)
      );

      // Suppress the locally derived extension label when the authoritative server deadline
      // differs from our locally computed deadline (e.g. student RLS hid a teammate's longer
      // individual extension or lab-section offset), so we never pair the correct server deadline
      // with a shorter or missing local extension label.
      const serverDiffersFromLocal =
        authoritativeServerIso !== null && finalDueDate.getTime() !== fallbackFinalDueDate.getTime();

      return {
        originalDueDate,
        effectiveDueDate,
        dueDate: finalDueDate,
        hoursExtended: serverDiffersFromLocal ? 0 : bestHoursExtended,
        isFinalizedEarly,
        hasReopenedFinalization,
        lateTokensConsumed,
        isGroupDueDateLoading,
        isGroupDueDateError,
        isGroupTokensLoading,
        isGroupDeadlineError,
        retryGroupDueDate,
        hasLabScheduling,
        labSectionId: bestLabSectionId,
        time_zone
      };
    }

    let labSectionId: number | null = null;
    if (hasLabScheduling && labSectionsReady && labSectionMeetingsReady) {
      if (options?.studentPrivateProfileId) {
        labSectionId = userRolesReady ? controller.getStudentLabSectionId(options.studentPrivateProfileId) : null;
      } else if (options?.labSectionId) {
        labSectionId = options.labSectionId;
      }
    }
    const effectiveDueDate = computeEffectiveDueDateForLabSection(labSectionId);

    // Calculate extensions
    const hoursExtended = dueDateExceptions?.reduce((acc, curr) => acc + curr.hours, 0) || 0;
    const minutesExtended = dueDateExceptions?.reduce((acc, curr) => acc + curr.minutes, 0) || 0;
    const lateTokensConsumed = dueDateExceptions?.reduce((acc, curr) => acc + curr.tokens_consumed, 0) || 0;
    const individualFinalizedAt = getActiveEarlyFinalizationAt(dueDateExceptions ?? []);
    const isFinalizedEarly = individualFinalizedAt !== null;
    const hasReopenedFinalization =
      !isFinalizedEarly && (dueDateExceptions ?? []).some((e) => e.hours < 0 || e.minutes < 0);

    // Apply extensions on top of the effective due date, capping at the active early-finalization
    // timestamp (matching calculate_final_due_date and _effective_submission_due_date) unless an
    // instructor explicitly reopened submissions with a subsequent positive exception.
    const rawFinalDueDate = addMinutes(addHours(effectiveDueDate, hoursExtended), minutesExtended);
    const finalDueDate =
      individualFinalizedAt && rawFinalDueDate.getTime() > individualFinalizedAt.getTime()
        ? individualFinalizedAt
        : rawFinalDueDate;

    return {
      originalDueDate,
      effectiveDueDate,
      dueDate: finalDueDate,
      hoursExtended,
      isFinalizedEarly,
      hasReopenedFinalization,
      lateTokensConsumed,
      isGroupDueDateLoading: false,
      isGroupDueDateError: false,
      isGroupTokensLoading: false,
      isGroupDeadlineError: false,
      retryGroupDueDate,
      hasLabScheduling,
      labSectionId,
      time_zone
    };
  }, [
    dueDateExceptions,
    labSections,
    labSectionMeetings,
    labSectionsReady,
    labSectionMeetingsReady,
    userRoles,
    userRolesReady,
    groupMemberIds,
    groupDueDateKey,
    serverGroupDueDateState,
    retryGroupDueDate,
    assignment,
    controller,
    options,
    time_zone
  ]);

  return ret;
}

export function useLateTokens() {
  const controller = useCourseController();
  const [lateTokens, setLateTokens] = useState<AssignmentDueDateException[]>([]);

  useEffect(() => {
    const { data, unsubscribe } = controller.assignmentDueDateExceptions.list((data) => {
      setLateTokens(data);
    });
    setLateTokens(data);
    return unsubscribe;
  }, [controller]);

  return lateTokens;
}

export function useCourse() {
  const course = useContext(CourseContext);
  if (!course) {
    throw new Error("useCourse must be used within CourseControllerProvider");
  }
  return course;
}

export function useCourseController() {
  const controller = useContext(CourseControllerContext);
  if (!controller) {
    throw new Error("CourseController not found");
  }
  return controller;
}

export function useSetObfuscatedGradesMode(): (val: boolean) => void {
  const controller = useCourseController();
  return useCallback(
    (val: boolean) => {
      controller.setObfuscatedGradesMode(val);
    },
    [controller]
  );
}

export function useSetOnlyShowGradesFor(): (val: string) => void {
  const controller = useCourseController();
  return useCallback(
    (val: string) => {
      controller.setOnlyShowGradesFor(val);
    },
    [controller]
  );
}

export function useObfuscatedGradesMode(): boolean {
  const controller = useCourseController();
  const [isObfuscated, setIsObfuscated] = useState(controller.isObfuscatedGrades);
  useEffect(() => {
    const unsubscribe = controller.subscribeObfuscatedGradesMode(setIsObfuscated);
    setIsObfuscated(controller.isObfuscatedGrades);
    return unsubscribe;
  }, [controller]);
  return isObfuscated;
}

export function useCanShowGradeFor(userId: string): boolean {
  const controller = useCourseController();
  const [onlyShowFor, setOnlyShowFor] = useState(controller.onlyShowGradesFor);
  const isObfuscated = useObfuscatedGradesMode();
  useEffect(() => {
    const unsubscribe = controller.subscribeOnlyShowGradesFor(setOnlyShowFor);
    setOnlyShowFor(controller.onlyShowGradesFor);
    return unsubscribe;
  }, [controller]);
  if (!isObfuscated) return true;
  return onlyShowFor === userId;
}

/**
 * Hook to get student roster with user information including email
 */
export function useRosterWithUserInfo() {
  const controller = useCourseController();
  const [roster, setRoster] = useState<UserRoleWithUser[]>([]);

  useEffect(() => {
    const { data, unsubscribe } = controller.getRosterWithUserInfo((updatedRoster) => setRoster(updatedRoster));
    setRoster(data);
    return unsubscribe;
  }, [controller]);

  return roster;
}

/**
 * Hook to get user roles with full profile and user information for enrollments management
 * Includes disabled user roles
 */
export function useUserRolesWithProfiles() {
  const controller = useCourseController();
  const [userRoles, setUserRoles] = useState<UserRoleWithPrivateProfileAndUser[]>([]);

  useEffect(() => {
    const { data, unsubscribe } = controller.userRolesWithProfiles.list((updatedUserRoles) => {
      setUserRoles(updatedUserRoles as UserRoleWithPrivateProfileAndUser[]);
    });
    setUserRoles(data as UserRoleWithPrivateProfileAndUser[]);
    return unsubscribe;
  }, [controller]);

  return userRoles;
}

/**
 * Hook to get user roles with full profile and user information for enrollments management
 * Only includes active user roles
 */
export function useActiveUserRolesWithProfiles() {
  const controller = useCourseController();
  const [userRoles, setUserRoles] = useState<UserRoleWithPrivateProfileAndUser[]>([]);

  useEffect(() => {
    const { data, unsubscribe } = controller.userRolesWithProfiles.list((updatedUserRoles) => {
      const activeUserRoles = updatedUserRoles.filter((r) => r.disabled === false);
      setUserRoles(activeUserRoles as UserRoleWithPrivateProfileAndUser[]);
    });
    setUserRoles(data.filter((r) => r.disabled === false) as UserRoleWithPrivateProfileAndUser[]);
    return unsubscribe;
  }, [controller]);

  return userRoles;
}

/**
 * Hook to get all tags for the course
 */
export function useTags() {
  const controller = useCourseController();
  const [tags, setTags] = useState<Tag[]>([]);

  useEffect(() => {
    const { data, unsubscribe } = controller.listTags((updatedTags) => {
      setTags(updatedTags);
    });
    setTags(data);
    return unsubscribe;
  }, [controller]);

  return tags;
}

/**
 * Hook to get tags for a specific profile
 */
export function useProfileTags(profileId: string | undefined) {
  const controller = useCourseController();
  const [tags, setTags] = useState<Tag[]>([]);

  useEffect(() => {
    if (!profileId) {
      setTags([]);
      return;
    }

    const { data, unsubscribe } = controller.getTagsForProfile(profileId, (updatedTags) => {
      setTags(updatedTags);
    });
    setTags(data || []);
    return unsubscribe;
  }, [controller, profileId]);

  return tags;
}

/**
 * Hook to determine role based on tags for a given profile id
 * Returns 'student', 'grader', or 'instructor' based on the presence of that tag on the profile
 */
export function useProfileRole(profileId: string | undefined): "student" | "grader" | "instructor" | undefined {
  const tags = useProfileTags(profileId);

  return useMemo(() => {
    if (!tags || tags.length === 0) {
      return undefined;
    }

    // Look for role tags (case-insensitive)
    const roleTag = tags.find((tag) => {
      const tagName = tag.name.toLowerCase();
      return tagName === "instructor" || tagName === "grader" || tagName === "student";
    });

    if (roleTag) {
      const roleName = roleTag.name.toLowerCase();
      if (roleName === "instructor") return "instructor";
      if (roleName === "grader") return "grader";
      if (roleName === "student") return "student";
    }

    return undefined;
  }, [tags]);
}

/**
 * Hook to get student deadline extensions
 * This provides access to extensions that apply to all assignments for a student in a class
 */
export function useStudentDeadlineExtensions() {
  const controller = useCourseController();
  const [extensions, setExtensions] = useState<StudentDeadlineExtension[]>([]);

  useEffect(() => {
    const { data, unsubscribe } = controller.studentDeadlineExtensions.list((updatedExtensions) => {
      setExtensions(updatedExtensions as StudentDeadlineExtension[]);
    });
    setExtensions(data as StudentDeadlineExtension[]);
    return unsubscribe;
  }, [controller]);

  return extensions;
}

/**
 * Hook to get all assignments for the course
 */
export function useAssignments() {
  const controller = useCourseController();
  const [assignments, setAssignments] = useState<Assignment[]>([]);

  useEffect(() => {
    const { data, unsubscribe } = controller.assignments.list((updatedAssignments) => {
      setAssignments(updatedAssignments as Assignment[]);
    });
    setAssignments(data as Assignment[]);
    return unsubscribe;
  }, [controller]);

  return assignments;
}

/**
 * Hook to get discussion topics for the course
 */
export function useDiscussionTopics() {
  const controller = useCourseController();
  const [topics, setTopics] = useState<DiscussionTopic[]>(controller.discussionTopics.rows);

  useEffect(() => {
    const { data, unsubscribe } = controller.discussionTopics.list((updatedTopics) => {
      setTopics(updatedTopics);
    });
    setTopics(data);
    return unsubscribe;
  }, [controller]);

  return topics;
}

/**
 * Hook to get a discord channel by type and resource_id
 * Useful for finding the channel for a specific help queue, assignment, etc.
 * Uses useFindTableControllerValue for efficient lookup
 */
export function useDiscordChannel(
  channelType: Database["public"]["Enums"]["discord_channel_type"],
  resourceId?: number | null
) {
  const controller = useCourseController();
  const isStaff = controller.isStaff;

  // Only access discordChannels controller if staff (to avoid instantiating it for non-staff)
  // Use useMemo to conditionally access the controller property only when isStaff is true
  // This prevents the lazy getter from being called for non-staff users
  const discordChannelsController = useMemo(() => {
    if (isStaff) {
      return controller.discordChannels;
    }
    // When not staff, we still need to pass a controller to the hook, but we'll use
    // a controller that exists (profiles) as a placeholder since the filter always returns false
    // This satisfies the type requirement without instantiating the staff-only controller
    return controller.profiles as unknown as TableController<"discord_channels">;
  }, [controller, isStaff]);

  const filter = useCallback(
    (channel: Database["public"]["Tables"]["discord_channels"]["Row"]) =>
      channel.channel_type === channelType &&
      (resourceId === undefined || resourceId === null || channel.resource_id === resourceId),
    [channelType, resourceId]
  );

  // Only search if staff (discord_channels is staff-only)
  // When not staff, filter always returns false, so no matching will occur
  const channel = useFindTableControllerValue(discordChannelsController, isStaff ? filter : () => false);

  return channel ?? null;
}

/**
 * Hook to get a discord message by resource type and resource_id
 * Useful for finding the Discord message for a help request, regrade request, etc.
 * Uses useFindTableControllerValue for efficient lookup
 */
export function useDiscordMessage(
  resourceType: Database["public"]["Enums"]["discord_resource_type"],
  resourceId: number | null | undefined
) {
  const controller = useCourseController();
  const isStaff = controller.isStaff;

  // Only access discordMessages controller if staff (to avoid instantiating it for non-staff)
  // Use useMemo to conditionally access the controller property only when isStaff is true
  // This prevents the lazy getter from being called for non-staff users
  const discordMessagesController = useMemo(() => {
    if (isStaff) {
      return controller.discordMessages;
    }
    // When not staff, we still need to pass a controller to the hook, but we'll use
    // a controller that exists (profiles) as a placeholder since the filter always returns false
    // This satisfies the type requirement without instantiating the staff-only controller
    return controller.profiles as unknown as TableController<"discord_messages">;
  }, [controller, isStaff]);

  const filter = useCallback(
    (message: Database["public"]["Tables"]["discord_messages"]["Row"]) =>
      message.resource_type === resourceType && message.resource_id === resourceId,
    [resourceType, resourceId]
  );

  // Only search if staff (discord_messages is staff-only) and resourceId is valid
  // When not staff, filter always returns false, so no matching will occur
  const shouldSearch = isStaff && resourceId !== null && resourceId !== undefined;
  const message = useFindTableControllerValue(discordMessagesController, shouldSearch ? filter : () => false);

  return message ?? null;
}

/**
 * Hook to get all live polls for the course with real-time updates
 */
export function useLivePolls() {
  const controller = useCourseController();
  const [polls, setPolls] = useState<Database["public"]["Tables"]["live_polls"]["Row"][]>([]);

  useEffect(() => {
    const { data, unsubscribe } = controller.livePolls.list((updatedPolls) => {
      setPolls(updatedPolls);
    });
    setPolls(data);
    return unsubscribe;
  }, [controller]);

  return polls;
}

/**
 * Hook to get only live (active) polls for the course with real-time updates
 */
export function useActiveLivePolls() {
  const controller = useCourseController();
  const predicate = useCallback((poll: Database["public"]["Tables"]["live_polls"]["Row"]) => poll.is_live === true, []);
  const polls = useListTableControllerValues(controller.livePolls, predicate);
  const isLoading = !controller.livePolls.ready;

  return { polls, isLoading };
}

/**
 * Hook to get a single poll by ID with real-time updates
 */
export function useLivePoll(pollId: string | undefined) {
  const { livePolls } = useCourseController();
  const poll = useTableControllerValueById(livePolls, pollId);
  return poll;
}

/**
 * Helper to extract choices from poll question JSON
 */
function extractChoicesFromPollQuestion(pollQuestion: unknown): string[] {
  if (!pollQuestion || typeof pollQuestion !== "object") {
    return [];
  }

  const questionData = pollQuestion as Record<string, unknown> | null;
  if (!questionData || !Array.isArray(questionData.elements) || questionData.elements.length === 0) {
    return [];
  }

  const firstElement = (
    questionData?.elements as Array<{
      choices?: string[] | Array<{ text?: string; label?: string; value?: string }>;
    }>
  )?.[0];

  const choicesRaw = Array.isArray(firstElement?.choices) ? firstElement.choices : [];
  return choicesRaw.map((choice) => {
    if (typeof choice === "string") return choice;
    if (!choice || typeof choice !== "object") return "";
    return choice.text || choice.label || choice.value || String(choice);
  });
}

/**
 * Helper to extract answer from poll response
 * Response format: { "poll_question_0": "Answer" } or { "poll_question_0": ["A", "B"] }
 */
function extractPollAnswer(response: unknown): string | string[] | null {
  if (!response || typeof response !== "object" || Array.isArray(response)) {
    return null;
  }
  const data = response as Record<string, unknown>;
  const key = Object.keys(data).find((k) => k.startsWith("poll_question_"));
  if (!key) return null;

  const value = data[key];
  if (typeof value === "string") return value;
  if (Array.isArray(value) && value.every((v) => typeof v === "string")) {
    return value as string[];
  }
  return null;
}

/**
 * Hook to get poll response counts with instant real-time updates.
 * Directly increments counts when new responses arrive - no intermediate array processing.
 *
 * @param pollId - The poll ID to count responses for
 * @param pollQuestion - The poll question JSON containing choices
 */
export function usePollResponseCounts(pollId: string | undefined, pollQuestion: unknown) {
  const controller = useCourseController();
  const [counts, setCounts] = useState<Record<string, number>>({});
  const [isLoading, setIsLoading] = useState(true);
  const seenIdsRef = useRef<Set<string>>(new Set());

  // Extract choices from poll question
  const choices = useMemo(() => extractChoicesFromPollQuestion(pollQuestion), [pollQuestion]);

  useEffect(() => {
    if (!pollId || choices.length === 0) {
      setCounts({});
      seenIdsRef.current.clear();
      setIsLoading(false);
      return;
    }

    // Reset state when pollId changes
    seenIdsRef.current.clear();

    // Initialize counts for all choices
    const initialCounts: Record<string, number> = {};
    choices.forEach((choice) => {
      initialCounts[choice] = 0;
    });

    // Fetch initial data and count, then set up real-time subscription
    const fetchInitial = async () => {
      const { data, error } = await controller.client
        .from("live_poll_responses")
        .select("*")
        .eq("live_poll_id", pollId);

      if (!error && data) {
        data.forEach((response) => {
          seenIdsRef.current.add(response.id);
          const answer = extractPollAnswer(response.response);

          if (Array.isArray(answer)) {
            answer.forEach((item: string) => {
              if (!item.startsWith("other:") && initialCounts.hasOwnProperty(item)) {
                initialCounts[item]++;
              }
            });
          } else if (
            typeof answer === "string" &&
            !answer.startsWith("other:") &&
            initialCounts.hasOwnProperty(answer)
          ) {
            initialCounts[answer]++;
          }
        });
      }

      setCounts(initialCounts);
      setIsLoading(false);

      // Set up real-time subscription after initial data is loaded
      // This ensures we don't miss any updates that arrive during the initial fetch
      const unsubscribe = controller.classRealTimeController.subscribe({ table: "live_poll_responses" }, (message) => {
        if (message.operation === "INSERT" && message.data) {
          const responseData = message.data as Database["public"]["Tables"]["live_poll_responses"]["Row"];

          // Only count if it matches our poll and we haven't seen it
          if (responseData.live_poll_id === pollId && !seenIdsRef.current.has(responseData.id)) {
            seenIdsRef.current.add(responseData.id);

            const answer = extractPollAnswer(responseData.response);

            // Increment counts directly - instant update!
            setCounts((prev) => {
              const updated = { ...prev };

              if (Array.isArray(answer)) {
                answer.forEach((item: string) => {
                  if (!item.startsWith("other:") && updated.hasOwnProperty(item)) {
                    updated[item]++;
                  }
                });
              } else if (typeof answer === "string" && !answer.startsWith("other:") && updated.hasOwnProperty(answer)) {
                updated[answer]++;
              }

              return updated;
            });
          }
        }
      });

      return unsubscribe;
    };

    let unsubscribeFunc: (() => void) | undefined;
    fetchInitial().then((unsub) => {
      unsubscribeFunc = unsub;
    });

    return () => {
      unsubscribeFunc?.();
    };
  }, [controller, pollId, choices]);

  return { counts, isLoading };
}

// =============================================================================
// SURVEY HOOKS
// =============================================================================

/**
 * Hook to get all surveys for the course with real-time updates (staff only)
 */
export function useSurveys() {
  const controller = useCourseController();
  const [surveys, setSurveys] = useState<Database["public"]["Tables"]["surveys"]["Row"][]>([]);

  useEffect(() => {
    const { data, unsubscribe } = controller.surveys.list((updatedSurveys) => {
      setSurveys(updatedSurveys);
    });
    setSurveys(data);
    return unsubscribe;
  }, [controller]);

  return surveys;
}

/**
 * Hook to get a single survey by ID with real-time updates
 */
export function useSurvey(surveyId: string | undefined) {
  const { surveys } = useCourseController();
  const survey = useTableControllerValueById(surveys, surveyId);
  return survey;
}

/**
 * Hook to get only published surveys for the course (for students)
 */
export function usePublishedSurveys() {
  const controller = useCourseController();
  const { courseId } = controller;
  // The controller's fetch by ID has no class filter, so it can hold a row from another of the student's courses.
  const predicate = useCallback(
    (survey: Database["public"]["Tables"]["surveys"]["Row"]) =>
      survey.class_id === courseId && survey.status === "published" && !survey.deleted_at,
    [courseId]
  );
  const surveys = useListTableControllerValues(controller.surveys, predicate);
  const isLoading = !controller.surveys.ready;

  return { surveys, isLoading };
}

/**
 * Type for survey response with profile data
 */
export type SurveyResponseWithProfile = Database["public"]["Tables"]["survey_responses"]["Row"] & {
  profiles: { id: string; name: string | null } | null;
};

/**
 * Hook to get survey responses for a specific survey with real-time updates
 * Uses per-survey loading - creates a TableController scoped to the specific survey
 */
export function useSurveyResponses(surveyId: string | undefined) {
  const controller = useCourseController();
  const [responses, setResponses] = useState<SurveyResponseWithProfile[]>([]);
  const [isLoading, setIsLoading] = useState(true);

  useEffect(() => {
    if (!surveyId) {
      setResponses([]);
      setIsLoading(false);
      return;
    }

    // Create a TableController scoped to this specific survey
    const ctrl = new TableController({
      client: controller.client,
      table: "survey_responses",
      query: controller.client
        .from("survey_responses")
        .select("*")
        .eq("survey_id", surveyId)
        .eq("is_submitted", true)
        .is("deleted_at", null),
      classRealTimeController: controller.classRealTimeController,
      // Must select the same rows as the query above. Every survey autosaves drafts as the student
      // types, and each write is broadcast to staff, so a survey_id-only filter listed drafts live.
      // It also kept a response listed after it was soft-deleted, which arrives as an update.
      realtimeFilter: (row) => row.survey_id === surveyId && row.is_submitted === true && row.deleted_at == null
    });

    // Get profiles for joining response data
    const profilesController = controller.profiles;

    const updateResponsesWithProfiles = (rawResponses: Database["public"]["Tables"]["survey_responses"]["Row"][]) => {
      // Join with profiles data from the profiles controller
      const { data: profiles } = profilesController.list(() => {});
      const profileMap = new Map(profiles.map((p) => [p.id, p]));

      const responsesWithProfiles: SurveyResponseWithProfile[] = rawResponses.map((r) => ({
        ...r,
        profiles: profileMap.get(r.profile_id)
          ? { id: r.profile_id, name: profileMap.get(r.profile_id)?.name ?? null }
          : null
      }));

      setResponses(responsesWithProfiles);
    };

    const { data, unsubscribe } = ctrl.list((updated) => {
      updateResponsesWithProfiles(updated);
      setIsLoading(false);
    });

    updateResponsesWithProfiles(data);
    setIsLoading(!ctrl.ready);

    return () => {
      unsubscribe();
      ctrl.close();
    };
  }, [surveyId, controller]);

  return { responses, isLoading };
}
