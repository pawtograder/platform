"use client";

import { Box, Dialog, Field, HStack, Icon, Input, Stack, NativeSelect, Textarea } from "@chakra-ui/react";
import { Button } from "@/components/ui/button";
import { useUpdate } from "@refinedev/core";
import { useForm } from "react-hook-form";
import { useEffect } from "react";
import { BsX } from "react-icons/bs";
import type { HelpQueue } from "@/utils/supabase/DatabaseTypes";
import { toaster } from "@/components/ui/toaster";
import { getUserFacingErrorMessage } from "@/lib/studentFacingErrorMessages";
import { useStaffErrorRole } from "@/hooks/useStaffErrorRole";
import QueueScheduleHelp from "./queueScheduleHelp";

type HelpQueueFormData = {
  name: string;
  description: string;
  queue_type: "text" | "video" | "in_person";
  available: boolean;
  is_active: boolean;
  is_demo: boolean;
  ordinal: number;
  max_concurrent_requests: number | null;
  color: string | null;
  closing_at: string | null;
};

type EditHelpQueueModalProps = {
  isOpen: boolean;
  onClose: () => void;
  onSuccess: () => void;
  queue?: HelpQueue;
};

/**
 * Modal component for editing existing help queues.
 * Allows instructors to modify all queue properties.
 */
export default function EditHelpQueueModal({ isOpen, onClose, onSuccess, queue }: EditHelpQueueModalProps) {
  const errorRole = useStaffErrorRole();
  const {
    register,
    handleSubmit,
    reset,
    formState: { errors, isSubmitting }
  } = useForm<HelpQueueFormData>();

  const { mutateAsync: updateQueue } = useUpdate();

  // Reset form when queue changes or modal opens
  useEffect(() => {
    if (isOpen && queue) {
      reset({
        name: queue.name,
        description: queue.description || "",
        queue_type: queue.queue_type,
        available: queue.available,
        is_active: queue.is_active,
        is_demo: queue.is_demo || false,
        ordinal: queue.ordinal ?? 0,
        max_concurrent_requests: queue.max_concurrent_requests,
        color: queue.color,
        closing_at: queue.closing_at ? new Date(queue.closing_at).toISOString().slice(0, 16) : null
      });
    }
  }, [isOpen, queue, reset]);

  const handleClose = () => {
    reset();
    onClose();
  };

  const onSubmit = async (data: HelpQueueFormData) => {
    if (!queue) return;

    try {
      await updateQueue({
        resource: "help_queues",
        id: queue.id,
        values: {
          name: data.name,
          description: data.description,
          queue_type: data.queue_type,
          available: data.available,
          is_active: data.is_active,
          is_demo: data.is_demo,
          ordinal: data.ordinal,
          max_concurrent_requests: data.max_concurrent_requests || null,
          color: data.color || null,
          closing_at: data.closing_at || null
        },
        successNotification: {
          message: "Help queue updated successfully",
          type: "success"
        },
        errorNotification: {
          message: "Failed to update help queue",
          type: "error"
        }
      });
      handleClose();
      onSuccess();
    } catch (error) {
      toaster.error({
        title: "Error",
        description: `Failed to update help queue: ${getUserFacingErrorMessage(error, { role: errorRole })}`
      });
    }
  };

  if (!queue) return null;

  return (
    <Dialog.Root open={isOpen} onOpenChange={({ open }) => !open && handleClose()} size="lg">
      <Dialog.Backdrop />
      <Dialog.Positioner>
        <Dialog.Content>
          <Dialog.Header>
            <Dialog.Title>Edit Help Queue</Dialog.Title>
            <Dialog.CloseTrigger asChild>
              <Button variant="ghost" colorPalette="red" size="sm">
                <Icon as={BsX} />
              </Button>
            </Dialog.CloseTrigger>
          </Dialog.Header>

          <Dialog.Body>
            <form onSubmit={handleSubmit(onSubmit)}>
              <Stack spaceY={4}>
                <Field.Root invalid={!!errors.name}>
                  <Field.Label>Queue Name</Field.Label>
                  <Input
                    {...register("name", {
                      required: "Queue name is required",
                      minLength: { value: 2, message: "Name must be at least 2 characters" }
                    })}
                    placeholder="e.g., General Help, Lab 3 Questions"
                  />
                  <Field.ErrorText>{errors.name?.message}</Field.ErrorText>
                </Field.Root>

                <Field.Root>
                  <Field.Label>Description</Field.Label>
                  <Textarea {...register("description")} placeholder="Describe what this queue is for..." rows={3} />
                  <Field.HelperText>
                    Optional description to help students understand when to use this queue
                  </Field.HelperText>
                </Field.Root>

                <QueueScheduleHelp courseId={queue.class_id} />

                <Field.Root invalid={!!errors.queue_type}>
                  <Field.Label>Queue Type</Field.Label>
                  <NativeSelect.Root>
                    <NativeSelect.Field {...register("queue_type", { required: "Queue type is required" })}>
                      <option value="text">Text Chat</option>
                      <option value="video">Video Call</option>
                      <option value="in_person">In Person</option>
                    </NativeSelect.Field>
                  </NativeSelect.Root>
                  <Field.ErrorText>{errors.queue_type?.message}</Field.ErrorText>
                  <Field.HelperText>Determines how students and TAs will interact in this queue</Field.HelperText>
                </Field.Root>

                <Field.Root>
                  <Field.Label>Max Concurrent Requests</Field.Label>
                  <Input
                    type="number"
                    min="1"
                    {...register("max_concurrent_requests", {
                      valueAsNumber: true,
                      min: { value: 1, message: "Must be at least 1" }
                    })}
                    placeholder="Leave empty for no limit"
                  />
                  <Field.HelperText>Maximum number of requests that can be open at once in this queue</Field.HelperText>
                </Field.Root>

                <Field.Root>
                  <Field.Label>Ordinal</Field.Label>
                  <Input
                    type="number"
                    min="0"
                    {...register("ordinal", {
                      valueAsNumber: true,
                      min: { value: 0, message: "Must be 0 or greater" }
                    })}
                    placeholder="0"
                  />
                  <Field.ErrorText>{errors.ordinal?.message}</Field.ErrorText>
                  <Field.HelperText>
                    Order in which this queue appears in lists. Lower numbers appear first. The system will
                    automatically adjust other queues when you change this value.
                  </Field.HelperText>
                </Field.Root>

                <Field.Root>
                  <Field.Label>Color</Field.Label>
                  <Input type="color" {...register("color")} placeholder="#3182CE" />
                  <Field.HelperText>Optional color to help distinguish this queue</Field.HelperText>
                </Field.Root>

                <Field.Root>
                  <Field.Label>Closing Time</Field.Label>
                  <Input type="datetime-local" {...register("closing_at")} />
                  <Field.HelperText>Optional time when this queue will automatically close</Field.HelperText>
                </Field.Root>

                <Box>
                  <Field.Root>
                    <Field.Label>
                      <input type="checkbox" {...register("available")} style={{ marginRight: "8px" }} />
                      Queue is available to students
                    </Field.Label>
                    <Field.HelperText>Uncheck to make this queue unavailable for new requests</Field.HelperText>
                  </Field.Root>
                </Box>

                <Box>
                  <Field.Root>
                    <Field.Label>
                      <input type="checkbox" {...register("is_active")} style={{ marginRight: "8px" }} />
                      Queue is active
                    </Field.Label>
                    <Field.HelperText>Inactive queues are hidden from students</Field.HelperText>
                  </Field.Root>
                </Box>

                <Box>
                  <Field.Root>
                    <Field.Label>
                      <input type="checkbox" {...register("is_demo")} style={{ marginRight: "8px" }} />
                      Demo queue (no notifications, no staff requirement)
                    </Field.Label>
                    <Field.HelperText>
                      Demo queues are clearly marked as NOT A REAL QUEUE and are used for testing. They do not send
                      notifications and do not require active staff to accept requests.
                    </Field.HelperText>
                  </Field.Root>
                </Box>
              </Stack>
            </form>
          </Dialog.Body>

          <Dialog.Footer>
            <HStack justify="end" gap={3}>
              <Button colorPalette="red" onClick={handleClose}>
                Cancel
              </Button>
              <Button colorPalette="green" onClick={handleSubmit(onSubmit)} loading={isSubmitting}>
                Update Queue
              </Button>
            </HStack>
          </Dialog.Footer>
        </Dialog.Content>
      </Dialog.Positioner>
    </Dialog.Root>
  );
}
