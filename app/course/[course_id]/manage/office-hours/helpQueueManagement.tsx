"use client";

import { Alert } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { PopConfirm } from "@/components/ui/popconfirm";
import { useCapability } from "@/hooks/useClassProfiles";
import { toaster } from "@/components/ui/toaster";
import { getErrorMessage } from "@/lib/errorMessage";
import useModalManager from "@/hooks/useModalManager";
import { useConnectionStatus, useHelpQueues } from "@/hooks/useOfficeHoursRealtime";
import { getQueueTypeColor } from "@/lib/utils";
import type { HelpQueue } from "@/utils/supabase/DatabaseTypes";
import { Badge, Box, Flex, Heading, HStack, Icon, Stack, Text } from "@chakra-ui/react";
import { useDelete } from "@refinedev/core";
import { useEffect } from "react";
import { BsPencil, BsPlus, BsTrash } from "react-icons/bs";
import CreateHelpQueueModal from "./modals/createHelpQueueModal";
import EditHelpQueueModal from "./modals/editHelpQueueModal";
import DiscordChannelLink from "@/components/discord/discord-channel-link";
import { useStaffErrorRole } from "@/hooks/useStaffErrorRole";

/**
 * Component for managing help queues in a course.
 * Create / edit / delete follow help_students (graders could manage queues before #1010).
 */
export default function HelpQueueManagement() {
  // Modal management
  const errorRole = useStaffErrorRole();
  const createModal = useModalManager();
  const editModal = useModalManager<HelpQueue>();
  const canHelpStudents = useCapability("help_students");
  // Losing the capability closes an open dialog, so it can't submit a write the database refuses.
  const { closeModal: closeCreateModal } = createModal;
  const { closeModal: closeEditModal } = editModal;
  useEffect(() => {
    if (canHelpStudents) return;
    closeCreateModal();
    closeEditModal();
  }, [canHelpStudents, closeCreateModal, closeEditModal]);

  // Get help queues and connection status using individual hooks
  const queues = useHelpQueues();
  const { isConnected, connectionStatus, isLoading: realtimeLoading } = useConnectionStatus();

  const { mutateAsync: deleteQueue } = useDelete();

  // refine's success/errorNotification options do nothing here (no notificationProvider), so report
  // the outcome with the toaster directly.
  const handleDeleteQueue = async (queueId: number) => {
    try {
      await deleteQueue({ resource: "help_queues", id: queueId });
      toaster.success({ title: "Help queue deleted successfully" });
    } catch (error) {
      toaster.error({
        title: "Failed to delete help queue",
        description: getErrorMessage(error, { role: errorRole })
      });
    }
  };

  const handleCreateSuccess = () => {
    createModal.closeModal();
    // No need to refetch - realtime updates will handle data synchronization
  };

  const handleEditSuccess = () => {
    editModal.closeModal();
    // No need to refetch - realtime updates will handle data synchronization
  };

  if (realtimeLoading) return <Text>Loading help queues...</Text>;

  const getQueueTypeLabel = (type: string) => {
    switch (type) {
      case "text":
        return "Text Chat";
      case "video":
        return "Video Call";
      case "in_person":
        return "In Person";
      default:
        return type;
    }
  };

  return (
    <Box>
      <Flex justify="space-between" align="center" mb={6}>
        <Heading size="lg">Help Queue Management</Heading>
        {canHelpStudents && (
          <Button onClick={() => createModal.openModal()}>
            <Icon as={BsPlus} />
            Create New Queue
          </Button>
        )}
      </Flex>

      {/* Connection Status Indicator */}
      {!isConnected && (
        <Alert status="warning" title="Real-time updates disconnected" mb={4}>
          Queue changes by other instructors may not appear immediately. Connection status: {connectionStatus?.overall}
        </Alert>
      )}

      {queues.length === 0 ? (
        <Box textAlign="center" py={8}>
          <Text mb={4}>No help queues have been created yet.</Text>
          {canHelpStudents && (
            <Button onClick={() => createModal.openModal()}>
              <Icon as={BsPlus} />
              Create Your First Queue
            </Button>
          )}
        </Box>
      ) : (
        <Stack spaceY={4}>
          {[...queues]
            .sort((a, b) => {
              // Primary sort: by ordinal
              if (a.ordinal !== b.ordinal) {
                return a.ordinal - b.ordinal;
              }
              // Secondary sort: alphabetically by name
              return a.name.localeCompare(b.name);
            })
            .map((queue) => (
              <Box key={queue.id} p={4} borderWidth="1px" borderRadius="md">
                <Flex justify="space-between" align="flex-start">
                  <Box flex="1">
                    <Flex align="center" gap={3} mb={2}>
                      <Text fontWeight="semibold" fontSize="lg">
                        {queue.name}
                      </Text>
                      <Badge colorPalette={getQueueTypeColor(queue.queue_type)} variant="solid">
                        {getQueueTypeLabel(queue.queue_type)}
                      </Badge>
                      {queue.is_demo && (
                        <Badge colorPalette="orange" variant="solid">
                          DEMO - NOT A REAL QUEUE
                        </Badge>
                      )}
                      {!queue.is_active && (
                        <Box
                          px={2}
                          py={1}
                          borderRadius="md"
                          bg="red.100"
                          color="red.700"
                          fontSize="sm"
                          fontWeight="medium"
                        >
                          Inactive
                        </Box>
                      )}
                    </Flex>

                    {queue.description && <Text mb={3}>{queue.description}</Text>}

                    <HStack spaceX={4} fontSize="sm">
                      <Text>
                        <Text as="span" fontWeight="medium">
                          Status:
                        </Text>{" "}
                        {queue.available ? "Available" : "Unavailable"}
                      </Text>
                      {queue.max_concurrent_requests && (
                        <Text>
                          <Text as="span" fontWeight="medium">
                            Max Requests:
                          </Text>{" "}
                          {queue.max_concurrent_requests}
                        </Text>
                      )}
                      {queue.closing_at && (
                        <Text>
                          <Text as="span" fontWeight="medium">
                            Closes:
                          </Text>{" "}
                          {new Date(queue.closing_at).toLocaleString()}
                        </Text>
                      )}
                      <Text>
                        <Text as="span" fontWeight="medium">
                          Queue Depth:
                        </Text>{" "}
                        {queue.depth}
                      </Text>
                    </HStack>
                  </Box>

                  <HStack spaceX={2}>
                    <DiscordChannelLink
                      channelType="office_hours"
                      resourceId={queue.id}
                      size="sm"
                      variant="outline"
                      tooltipText="Open Discord Channel"
                    />
                    {canHelpStudents && (
                      <>
                        <Button size="sm" variant="outline" onClick={() => editModal.openModal(queue)}>
                          <Icon as={BsPencil} />
                          Edit
                        </Button>
                        <PopConfirm
                          triggerLabel="Delete queue"
                          trigger={
                            <Button size="sm" variant="outline" colorPalette="red">
                              <Icon as={BsTrash} />
                              Delete
                            </Button>
                          }
                          confirmHeader="Delete Queue"
                          confirmText={`Are you sure you want to delete the queue "${queue.name}"? This action cannot be undone.`}
                          onConfirm={async () => await handleDeleteQueue(queue.id)}
                        />
                      </>
                    )}
                  </HStack>
                </Flex>
              </Box>
            ))}
        </Stack>
      )}

      {/* Modals */}
      <CreateHelpQueueModal
        isOpen={createModal.isOpen && canHelpStudents}
        onClose={createModal.closeModal}
        onSuccess={handleCreateSuccess}
      />

      <EditHelpQueueModal
        isOpen={editModal.isOpen && canHelpStudents}
        onClose={editModal.closeModal}
        onSuccess={handleEditSuccess}
        queue={editModal.modalData}
      />
    </Box>
  );
}
