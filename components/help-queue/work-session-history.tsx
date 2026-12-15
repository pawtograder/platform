"use client";

import PersonAvatar from "@/components/ui/person-avatar";
import { PopConfirm } from "@/components/ui/popconfirm";
import { toaster } from "@/components/ui/toaster";
import { useCapability, useClassProfiles } from "@/hooks/useClassProfiles";
import { useAllProfilesForClass } from "@/hooks/useCourseController";
import { useOfficeHoursController, useWorkSessionsForRequest } from "@/hooks/useOfficeHoursRealtime";
import { Box, Collapsible, HStack, Icon, IconButton, Separator, Stack, Text } from "@chakra-ui/react";
import { useMemo, useState } from "react";
import { BsClock, BsPencil, BsPeople, BsTrash } from "react-icons/bs";
import { LuChevronDown, LuChevronRight } from "react-icons/lu";
import { formatDuration, formatDateTime } from "@/utils/time-formatting";
import { ReportBlock } from "@/components/bugReport/ReportBlock";
import { getUserFacingErrorMessage } from "@/lib/studentFacingErrorMessages";
import { useStaffErrorRole } from "@/hooks/useStaffErrorRole";

interface WorkSessionHistoryProps {
  help_request_id: number;
}

export default function WorkSessionHistory({ help_request_id }: WorkSessionHistoryProps) {
  const errorRole = useStaffErrorRole();
  const sessions = useWorkSessionsForRequest(help_request_id);
  const profiles = useAllProfilesForClass();
  const { private_profile_id, public_profile_id } = useClassProfiles();
  // UPDATE: own session OR manage_office_hours; DELETE: manage_office_hours only.
  const canManageOfficeHours = useCapability("manage_office_hours");
  const controller = useOfficeHoursController();
  const [deletingSessionId, setDeletingSessionId] = useState<number | null>(null);

  // Sort sessions by start time (newest first)
  const sortedSessions = useMemo(() => {
    if (!sessions) return [];
    return [...sessions].sort((a, b) => new Date(b.started_at).getTime() - new Date(a.started_at).getTime());
  }, [sessions]);

  // Calculate duration for each session
  const sessionsWithDuration = useMemo(() => {
    return sortedSessions.map((session) => {
      const startTime = new Date(session.started_at).getTime();
      const endTime = session.ended_at ? new Date(session.ended_at).getTime() : Date.now();
      const durationSeconds = Math.floor((endTime - startTime) / 1000);

      const taProfile = profiles.find((p) => p.id === session.ta_profile_id);

      return {
        ...session,
        durationSeconds,
        taName: taProfile?.name || "Unknown TA"
      };
    });
  }, [sortedSessions, profiles]);

  const handleDelete = async (sessionId: number) => {
    setDeletingSessionId(sessionId);
    try {
      await controller.helpRequestWorkSessions.delete(sessionId);
      toaster.success({
        title: "Session deleted",
        description: "Work session has been deleted successfully"
      });
    } catch (error) {
      toaster.error({
        title: "Error",
        description: `Failed to delete session: ${getUserFacingErrorMessage(error, { role: errorRole })}`
      });
    } finally {
      setDeletingSessionId(null);
    }
  };

  if (!sessions || sessions.length === 0) {
    return (
      <Box p={4} borderWidth="1px" borderRadius="md" bg="bg.subtle">
        <Text fontSize="sm" color="fg.muted">
          No work sessions recorded yet
        </Text>
      </Box>
    );
  }

  return (
    <Collapsible.Root defaultOpen={false}>
      <Collapsible.Trigger asChild>
        <HStack
          cursor="pointer"
          _hover={{ opacity: 0.8 }}
          transition="opacity 0.2s"
          role="button"
          tabIndex={0}
          justify="space-between"
          w="100%"
          py={1}
        >
          <Text fontSize="lg" fontWeight="semibold">
            Work Session History ({sessionsWithDuration.length})
          </Text>
          <Collapsible.Context>
            {(collapsible) => (
              <Icon as={collapsible.open ? LuChevronDown : LuChevronRight} boxSize={5} color="fg.muted" />
            )}
          </Collapsible.Context>
        </HStack>
      </Collapsible.Trigger>
      <Collapsible.Content>
        <Stack spaceY={3} mt={2}>
          {sessionsWithDuration.map((session, index) => {
            const isActive = !session.ended_at;
            const isOwnSession =
              session.ta_profile_id === private_profile_id || session.ta_profile_id === public_profile_id;
            const canEditSession = isOwnSession || canManageOfficeHours;

            return (
              <Box
                key={session.id}
                p={4}
                borderWidth="1px"
                borderRadius="md"
                bg={isActive ? "bg.emphasized" : "bg.subtle"}
                borderColor={isActive ? "border.emphasized" : "border.subtle"}
              >
                <HStack justify="space-between" align="start">
                  <Stack spaceY={2} flex="1">
                    <HStack gap={2}>
                      <PersonAvatar uid={session.ta_profile_id} size="sm" />
                      <Text fontWeight="medium">{session.taName}</Text>
                      {isActive && (
                        <Box
                          as="span"
                          px={2}
                          py={0.5}
                          borderRadius="full"
                          bg="colorPalette.500"
                          color="white"
                          fontSize="xs"
                          fontWeight="semibold"
                        >
                          Active
                        </Box>
                      )}
                    </HStack>

                    <HStack gap={4} fontSize="sm" color="fg.muted">
                      <HStack gap={1}>
                        <Icon as={BsClock} />
                        <Text>
                          {formatDuration(session.durationSeconds)}
                          {isActive && " (so far)"}
                        </Text>
                      </HStack>

                      <HStack gap={1}>
                        <Icon as={BsPeople} />
                        <Text>Queue depth: {session.queue_depth_at_start ?? "N/A"}</Text>
                      </HStack>

                      {session.longest_wait_seconds_at_start !== null && (
                        <Text>Longest wait: {formatDuration(session.longest_wait_seconds_at_start)}</Text>
                      )}
                    </HStack>

                    <Text fontSize="xs" color="fg.muted">
                      Started: {formatDateTime(session.started_at)}
                      {` • Duration: ${formatDuration(session.durationSeconds)}${isActive ? " (so far)" : ""}`}
                      {session.ended_at && ` • Ended: ${formatDateTime(session.ended_at)}`}
                    </Text>

                    {session.notes && (
                      <Box mt={2} p={2} bg="bg.emphasized" borderRadius="md">
                        <ReportBlock>
                          <Text fontSize="sm" fontStyle="italic">
                            {session.notes}
                          </Text>
                        </ReportBlock>
                      </Box>
                    )}
                  </Stack>

                  {(canEditSession || canManageOfficeHours) && (
                    <HStack gap={1}>
                      {canEditSession && (
                        <IconButton
                          aria-label="Edit session"
                          size="sm"
                          variant="ghost"
                          onClick={() => {
                            // TODO: Implement edit modal
                            toaster.info({
                              title: "Edit session",
                              description: "Edit functionality coming soon"
                            });
                          }}
                        >
                          <Icon as={BsPencil} />
                        </IconButton>
                      )}
                      {canManageOfficeHours && (
                        <PopConfirm
                          triggerLabel="Delete session"
                          trigger={
                            <IconButton
                              aria-label="Delete session"
                              size="sm"
                              variant="ghost"
                              colorPalette="red"
                              disabled={deletingSessionId === session.id}
                              loading={deletingSessionId === session.id}
                            >
                              <Icon as={BsTrash} />
                            </IconButton>
                          }
                          confirmHeader="Delete Work Session"
                          confirmText="Are you sure you want to delete this work session? This action cannot be undone."
                          onConfirm={async () => {
                            await handleDelete(session.id);
                          }}
                          placement="bottom-end"
                        />
                      )}
                    </HStack>
                  )}
                </HStack>

                {index < sessionsWithDuration.length - 1 && <Separator mt={3} />}
              </Box>
            );
          })}

          {sessionsWithDuration.length > 1 && (
            <Box p={3} bg="bg.emphasized" borderRadius="md" borderWidth="1px">
              <HStack justify="space-between">
                <Text fontWeight="semibold">Total Time:</Text>
                <Text fontWeight="bold" fontSize="lg">
                  {formatDuration(
                    sessionsWithDuration.reduce((sum, s) => {
                      const start = new Date(s.started_at).getTime();
                      const end = s.ended_at ? new Date(s.ended_at).getTime() : Date.now();
                      return sum + Math.floor((end - start) / 1000);
                    }, 0)
                  )}
                </Text>
              </HStack>
            </Box>
          )}
        </Stack>
      </Collapsible.Content>
    </Collapsible.Root>
  );
}
