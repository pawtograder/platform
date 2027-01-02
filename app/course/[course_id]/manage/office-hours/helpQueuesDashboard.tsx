"use client";

import { Box, Flex, Heading, HStack, Link, Stack, Text, VStack } from "@chakra-ui/react";
import { Button } from "@/components/ui/button";
import type { HelpQueueAssignment } from "@/utils/supabase/DatabaseTypes";
import { useParams } from "next/navigation";
import { useCapability, useClassProfiles } from "@/hooks/useClassProfiles";
import PersonAvatar from "@/components/ui/person-avatar";
import { BsPersonBadge } from "react-icons/bs";
import { useEffect, useMemo, useState } from "react";
import { useHelpRequests } from "@/hooks/useOfficeHoursRealtime";
import {
  useHelpQueues,
  useHelpQueueAssignments,
  useConnectionStatus,
  useOfficeHoursController
} from "@/hooks/useOfficeHoursRealtime";
import { Alert } from "@/components/ui/alert";
import { toaster } from "@/components/ui/toaster";
import { useCourseController } from "@/hooks/useCourseController";
import CalendarDayView from "@/components/calendar/calendar-day-view";
import { useOfficeHoursSchedule } from "@/hooks/useCalendarEvents";
import NotificationPermissionWarning, {
  useShowNotificationWarning
} from "@/components/notifications/notification-permission-warning";
import { format, parseISO, differenceInMinutes } from "date-fns";
import type { useQueueHealth } from "@/hooks/useQueueHealth";
import QueueHealthStats, {
  QueueUnstaffedBadge,
  queueHealthTone,
  type QueueHealthTone
} from "@/components/help-queue/queue-health-stats";
import { getUserFacingErrorMessage } from "@/lib/studentFacingErrorMessages";
import { useStaffErrorRole } from "@/hooks/useStaffErrorRole";

const TONE_RANK: Record<QueueHealthTone, number> = { alert: 0, ok: 1 };

/**
 * Dashboard component for instructors/TAs to manage their office-hour queues.
 * Shows all help queues in the current course, how many open requests each has,
 * who is currently working the queue, and allows the current user to start or
 * stop working that queue. Starting work creates a new `help_queue_assignments`
 * row; stopping work marks the active assignment as ended.
 *
 * Uses real-time updates to show live queue status and assignment changes.
 */
export default function HelpQueuesDashboard({
  health,
  healthOn
}: {
  health: ReturnType<typeof useQueueHealth>;
  healthOn: boolean;
}) {
  const errorRole = useStaffErrorRole();
  const { course_id } = useParams();
  const { byQueue: healthByQueue, thresholds: healthThresholds } = health;

  // Open-request count shown on each card when the queue health flag is off.
  const allHelpRequests = useHelpRequests();
  const unresolvedRequests = useMemo(() => {
    return allHelpRequests.filter((request) => request.status !== "resolved" && request.status !== "closed");
  }, [allHelpRequests]);

  const { course } = useCourseController();

  const { private_profile_id: taProfileId } = useClassProfiles();
  // Starting a shift writes help_queue_assignments (help_students). Ending your own open shift
  // is allowed without it ("Staff can end their own active shift").
  const canHelpStudents = useCapability("help_students");

  // Check if any calendar is configured
  const hasCalendar = !!(course?.office_hours_ics_url || course?.events_ics_url);

  // Get data using individual hooks
  const queues = useHelpQueues();
  const allQueueAssignments = useHelpQueueAssignments();
  const { isConnected, connectionStatus } = useConnectionStatus();
  const officeHoursEvents = useOfficeHoursSchedule();

  // Check if notification permission warning should be shown
  const showNotificationWarning = useShowNotificationWarning();

  // Filter assignments for current TA
  const activeAssignments = useMemo(() => {
    return allQueueAssignments.filter((assignment) => assignment.ta_profile_id === taProfileId && assignment.is_active);
  }, [allQueueAssignments, taProfileId]);

  // Group all active assignments by queue (used for display)
  const activeAssignmentsByQueue = useMemo(() => {
    const assignments = allQueueAssignments.filter((assignment) => assignment.is_active);

    return assignments.reduce(
      (acc, assignment) => {
        const queueId = assignment.help_queue_id;
        if (!acc[queueId]) {
          acc[queueId] = [];
        }
        acc[queueId].push(assignment);
        return acc;
      },
      {} as Record<number, HelpQueueAssignment[]>
    );
  }, [allQueueAssignments]);

  // Sort queues always by ordinal
  const sortedQueues = useMemo(() => {
    return [...queues].sort((a, b) => {
      // Primary sort: by ordinal (queues without ordinal sort to the end)
      const aOrd = a.ordinal ?? Number.POSITIVE_INFINITY;
      const bOrd = b.ordinal ?? Number.POSITIVE_INFINITY;
      if (aOrd !== bOrd) {
        return aOrd - bOrd;
      }
      // Secondary sort: alphabetically by name
      return a.name.localeCompare(b.name);
    });
  }, [queues]);

  // TA Dashboard: only show queues marked active (course setting). Full list remains in Queue Management.
  const activeCourseQueues = useMemo(() => sortedQueues.filter((queue) => queue.is_active), [sortedQueues]);

  // Queues are ordered by severity (alerts first, then healthy) once, when health first loads.
  // The order then stays put while the numbers refresh, so nothing moves under the cursor.
  const [severityOrder, setSeverityOrder] = useState<number[] | null>(null);
  useEffect(() => {
    if (
      !healthOn ||
      severityOrder !== null ||
      Object.keys(healthByQueue).length === 0 ||
      activeCourseQueues.length === 0
    )
      return;
    const ids = [...activeCourseQueues]
      .sort((a, b) => {
        const ra = TONE_RANK[queueHealthTone(healthByQueue[a.id], healthThresholds) ?? "ok"];
        const rb = TONE_RANK[queueHealthTone(healthByQueue[b.id], healthThresholds) ?? "ok"];
        return ra - rb || a.name.localeCompare(b.name);
      })
      .map((q) => q.id);
    setSeverityOrder(ids);
  }, [healthOn, healthByQueue, healthThresholds, activeCourseQueues, severityOrder]);
  const orderedQueues = useMemo(() => {
    if (severityOrder === null) return activeCourseQueues;
    const byId = new Map(activeCourseQueues.map((q) => [q.id, q]));
    const known = severityOrder
      .map((id) => byId.get(id))
      .filter((q): q is (typeof activeCourseQueues)[number] => Boolean(q));
    const added = activeCourseQueues.filter((q) => !severityOrder.includes(q.id));
    return [...known, ...added];
  }, [activeCourseQueues, severityOrder]);

  // Calculate staffing information for each queue
  const queueStaffingInfo = useMemo(() => {
    const now = new Date();
    const info: Record<
      number,
      {
        currentStaffUntil: Date | null;
        nextScheduledStart: Date | null;
        nextScheduledTimeStr: string | null;
        groupedAssignments: HelpQueueAssignment[][];
      }
    > = {};

    activeCourseQueues.forEach((queue) => {
      const queueAssignments = activeAssignmentsByQueue[queue.id] || [];

      // Find calendar events for this queue
      const queueEvents = officeHoursEvents.filter(
        (event) =>
          event.resolved_help_queue_id === queue.id ||
          (event.resolved_help_queue_id === null &&
            event.queue_name &&
            event.queue_name.toLowerCase() === queue.name.toLowerCase())
      );

      // Group overlapping assignments
      // Since all assignments in queueAssignments are active (is_active = true),
      // they're all currently overlapping, so group them all together
      const groupedAssignments: HelpQueueAssignment[][] = queueAssignments.length > 0 ? [queueAssignments] : [];

      // Find when current staffing will end
      // Only show end time if there's a calendar event currently happening
      let currentStaffUntil: Date | null = null;

      if (queueAssignments.length > 0) {
        // Find calendar events that are currently happening
        const currentEvents = queueEvents.filter((event) => {
          const eventStart = parseISO(event.start_time);
          const eventEnd = parseISO(event.end_time);
          return eventStart <= now && eventEnd >= now;
        });

        if (currentEvents.length > 0) {
          // Use the latest end time from current events
          currentStaffUntil = parseISO(
            currentEvents.reduce(
              (latest, event) => {
                const eventEnd = parseISO(event.end_time);
                const latestEnd = latest ? parseISO(latest) : null;
                return !latestEnd || eventEnd > latestEnd ? event.end_time : latest;
              },
              null as string | null
            ) || currentEvents[0].end_time
          );
        }
        // If no current event, don't set currentStaffUntil - we don't know when it ends
      }

      // Find next scheduled staff start time (after current assignments end or now if no current staffing)
      const searchStartTime = currentStaffUntil || now;
      const nextScheduledEvents = queueEvents
        .filter((event) => {
          const eventStart = parseISO(event.start_time);
          // Only show events that start after current staffing ends (or now if no current staffing)
          return eventStart.getTime() > searchStartTime.getTime();
        })
        .sort((a, b) => {
          const aStart = parseISO(a.start_time);
          const bStart = parseISO(b.start_time);
          return aStart.getTime() - bStart.getTime();
        });

      let nextScheduledStart: Date | null = null;
      let nextScheduledTimeStr: string | null = null;

      if (nextScheduledEvents.length > 0) {
        nextScheduledStart = parseISO(nextScheduledEvents[0].start_time);
        nextScheduledTimeStr = format(nextScheduledStart, "EEE, MMM d 'at' h:mm a");
      }

      info[queue.id] = {
        currentStaffUntil,
        nextScheduledStart,
        nextScheduledTimeStr,
        groupedAssignments
      };
    });

    return info;
  }, [activeCourseQueues, activeAssignmentsByQueue, officeHoursEvents]);

  // Get table controllers from office hours controller
  const controller = useOfficeHoursController();
  const { helpQueueAssignments } = controller;

  const handleStartWorking = async (queueId: number) => {
    try {
      await helpQueueAssignments.create({
        class_id: Number(course_id),
        help_queue_id: queueId,
        ta_profile_id: taProfileId,
        is_active: true,
        started_at: new Date().toISOString(),
        ended_at: null,
        max_concurrent_students: 1
      });

      toaster.success({
        title: "Success",
        description: "Started working on queue"
      });
    } catch (error) {
      toaster.error({
        title: "Error",
        description: `Failed to start working on queue: ${getUserFacingErrorMessage(error, { role: errorRole })}`
      });
    }
  };

  const handleStopWorking = async (assignmentId: number) => {
    try {
      await helpQueueAssignments.update(assignmentId, {
        is_active: false,
        ended_at: new Date().toISOString()
      });

      toaster.success({
        title: "Success",
        description: "Stopped working on queue"
      });
    } catch (error) {
      toaster.error({
        title: "Error",
        description: `Failed to stop working on queue: ${getUserFacingErrorMessage(error, { role: errorRole })}`
      });
    }
  };

  return (
    <Stack spaceY="4">
      {/* Connection Status Indicator */}
      {!isConnected && (
        <Alert status="warning" title="Real-time updates disconnected">
          Queue status may not be up to date. Connection status: {connectionStatus?.overall}
        </Alert>
      )}

      {/* Notification Permission Warning */}
      {showNotificationWarning && <NotificationPermissionWarning userType="staff" />}

      {/* Today's Calendar Schedule - only show if calendar is configured */}
      {hasCalendar && (
        <Box>
          <CalendarDayView />
        </Box>
      )}

      {/* Queue Management Section */}
      <Heading size="sm" mt={hasCalendar ? 4 : 0}>
        Help Queues
      </Heading>
      <Text fontSize="sm" color="fg.muted">
        Only active queues are listed here. Open Queue Management to view or edit inactive queues.{" "}
        <Link
          href="https://docs.pawtograder.com/staff/office-hours/running-office-hours"
          target="_blank"
          rel="noopener noreferrer"
          color="fg.info"
          textDecoration="underline"
        >
          Running office hours documentation
        </Link>
      </Text>

      {orderedQueues.map((queue) => {
        const myAssignment = activeAssignments.find((a) => a.help_queue_id === queue.id);
        const queueAssignments = activeAssignmentsByQueue[queue.id] || [];
        const staffingInfo = queueStaffingInfo[queue.id] || {
          currentStaffUntil: null,
          nextScheduledStart: null,
          nextScheduledTimeStr: null,
          groupedAssignments: []
        };

        return (
          <Flex
            key={queue.id}
            p={4}
            borderWidth="1px"
            borderRadius="md"
            alignItems="flex-start"
            justifyContent="space-between"
            role="region"
            aria-label={`Help queue: ${queue.name}`}
          >
            <Box flex={1}>
              <HStack spaceX="2" wrap="wrap">
                <Text fontWeight="medium">{queue.name}</Text>
                {/* Staffed means the same thing here as in the health numbers and the card's tone:
                    a shift row with no ended_at. The assignment list below filters on is_active
                    instead, so keying the badge off it would disagree with the tone. */}
                {healthOn && healthByQueue[queue.id]?.staffed_tas === 0 && (
                  <QueueUnstaffedBadge health={healthByQueue[queue.id]} />
                )}
              </HStack>
              <HStack spaceX="2" mt="1">
                <Text fontSize="sm">Mode:</Text>
                <Text fontSize="sm">{queue.queue_type}</Text>
                {!healthOn && (
                  <Text fontSize="sm">
                    · Open Requests: {unresolvedRequests.filter((r) => r.help_queue === queue.id).length}
                  </Text>
                )}
              </HStack>

              {/* Staffing information */}
              <VStack align="stretch" spaceY={2} mt={3}>
                {queueAssignments.length > 0 ? (
                  <>
                    {/* Show grouped assignments */}
                    {staffingInfo.groupedAssignments.map((group, groupIndex) => {
                      const groupStaffIds = group.map((a) => a.ta_profile_id);
                      const groupEnd = staffingInfo.currentStaffUntil;
                      const minutesRemaining = groupEnd ? differenceInMinutes(groupEnd, new Date()) : 0;

                      return (
                        <Box key={`group-${groupIndex}`}>
                          <HStack align="center" spaceX={2} mb={1}>
                            <BsPersonBadge />
                            <Text fontSize="sm" fontWeight="medium">
                              Staff on duty ({groupStaffIds.length})
                            </Text>
                          </HStack>
                          <HStack wrap="wrap" gap={2} mb={1}>
                            {groupStaffIds.map((staffId: string, index: number) => (
                              <PersonAvatar key={`staff-${staffId}-${index}`} uid={staffId} size="sm" />
                            ))}
                          </HStack>
                          {groupEnd && (
                            <Text fontSize="xs" color="gray.600">
                              Until {format(groupEnd, "h:mm a")}
                              {minutesRemaining > 0 && (
                                <Text as="span" ml={1}>
                                  ({Math.floor(minutesRemaining / 60)}h {minutesRemaining % 60}m remaining)
                                </Text>
                              )}
                            </Text>
                          )}
                        </Box>
                      );
                    })}

                    {/* Show next scheduled staff if current assignments will end */}
                    {staffingInfo.currentStaffUntil && staffingInfo.nextScheduledTimeStr && (
                      <Text fontSize="xs" color="gray.600" mt={1}>
                        Next staff: {staffingInfo.nextScheduledTimeStr}
                      </Text>
                    )}
                  </>
                ) : (
                  <>
                    <HStack align="center" spaceX={2}>
                      <BsPersonBadge />
                      <Text fontSize="sm" fontWeight="medium">
                        Staff on duty (0)
                      </Text>
                    </HStack>
                    <Text fontSize="xs" color="gray.600">
                      No staff currently on duty
                    </Text>
                    {staffingInfo.nextScheduledTimeStr && (
                      <Text fontSize="xs" color="gray.600" mt={1}>
                        Next staff: {staffingInfo.nextScheduledTimeStr}
                      </Text>
                    )}
                  </>
                )}
              </VStack>
            </Box>
            <Flex direction="column" align="flex-end" ml={4} flexShrink={0}>
              {/* Ending your own shift needs no capability, so a TA whose role loses help_students
                  can still stop working. Starting a shift needs help_students. */}
              {myAssignment ? (
                <Button colorPalette="red" onClick={() => handleStopWorking(myAssignment.id)}>
                  Stop Working
                </Button>
              ) : (
                canHelpStudents && (
                  <Button colorPalette="green" onClick={() => handleStartWorking(queue.id)}>
                    Start Working
                  </Button>
                )
              )}
              {healthOn && (
                <Box mt={3}>
                  <QueueHealthStats health={healthByQueue[queue.id]} thresholds={healthThresholds} />
                </Box>
              )}
            </Flex>
          </Flex>
        );
      })}
      {queues.length === 0 && <Text>No help queues configured for this course.</Text>}
      {queues.length > 0 && activeCourseQueues.length === 0 && (
        <Text color="fg.muted" fontSize="sm">
          There are no active help queues right now. Activate a queue in Queue Management or ask an instructor to do so.
        </Text>
      )}
    </Stack>
  );
}
