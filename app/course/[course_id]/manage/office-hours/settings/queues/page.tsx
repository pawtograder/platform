"use client";

import { useCapability } from "@/hooks/useClassProfiles";
import HelpQueueManagement from "../../helpQueueManagement";
import { Box, Button, Field, Heading, HStack, Input, Link, Stack, Text, Textarea } from "@chakra-ui/react";
import { getErrorMessage } from "@/lib/errorMessage";
import { useCourseController } from "@/hooks/useCourseController";
import { useCourseFeature } from "@/hooks/useCourseFeatures";
import { COURSE_FEATURES } from "@/lib/courseFeatures";
import { useUpdate } from "@refinedev/core";
import { useForm } from "react-hook-form";
import { useEffect, useState } from "react";
import { DEFAULT_QUEUE_HEALTH_THRESHOLDS } from "@/hooks/useQueueHealth";
import { parseQueueHealthThresholds } from "@/lib/queueHealthThresholds";
import { useCourse } from "@/hooks/useCourseController";
import { toaster } from "@/components/ui/toaster";
import { useStaffErrorRole } from "@/hooks/useStaffErrorRole";

type OfficeHoursDescriptionFormData = {
  office_hours_description: string;
};

type QueueHealthFormData = {
  waiting_red: number;
  oldest_wait_red_minutes: number;
};

/**
 * Thresholds set by manage_office_hours holders for the red numbers on the staff queue cards. Each class has its own.
 */
function QueueHealthColorsSection({ classId }: { classId: number | undefined }) {
  const canManageOfficeHours = useCapability("manage_office_hours");
  const {
    register,
    handleSubmit,
    reset,
    formState: { isSubmitting, isDirty, errors }
  } = useForm<QueueHealthFormData>({ defaultValues: DEFAULT_QUEUE_HEALTH_THRESHOLDS });
  const { mutateAsync: updateCourse } = useUpdate();
  const [loaded, setLoaded] = useState(false);

  // The limits come from the course, which the classes realtime update keeps current.
  const course = useCourse();
  useEffect(() => {
    if (!course) return;
    reset(parseQueueHealthThresholds(course.office_hours_health_thresholds), { keepDirtyValues: true });
    setLoaded(true);
  }, [course, reset]);

  const onSubmit = async (data: QueueHealthFormData) => {
    if (classId === undefined || !canManageOfficeHours) return;
    try {
      await updateCourse({
        resource: "classes",
        id: classId,
        values: {
          office_hours_health_thresholds: {
            waiting_red: Number(data.waiting_red),
            oldest_wait_red_minutes: Number(data.oldest_wait_red_minutes)
          }
        }
      });
      reset(data);
      toaster.success({ title: "Queue health colors saved" });
    } catch {
      toaster.error({ title: "Could not save queue health colors" });
    }
  };

  const rule = {
    required: "Required",
    min: { value: 1, message: "Must be at least 1" },
    max: { value: 10000, message: "Too large" }
  };

  return (
    <Box mb={6} p={4} borderWidth="1px" borderColor="border.muted" rounded="md" bg="bg.panel">
      <Heading size="md" mb={1}>
        Queue Health Colors
      </Heading>
      <Text fontSize="sm" color="fg.muted" mb={4}>
        On the staff queue cards, a number turns red when it reaches these limits.{" "}
        <Link
          href="https://docs.pawtograder.com/staff/office-hours/queue-configuration#queue-health-colors"
          target="_blank"
          rel="noopener noreferrer"
          color="fg.info"
          textDecoration="underline"
        >
          Queue configuration documentation
        </Link>
      </Text>
      <form noValidate onSubmit={handleSubmit(onSubmit)}>
        <Stack spaceY={3}>
          <HStack gap={4} align="flex-start" wrap="wrap">
            <Field.Root invalid={!!errors.waiting_red} w="auto">
              {/* Requests, not students: one request can have several students on it, and the
                  health numbers count open requests. */}
              <Field.Label>Requests waiting</Field.Label>
              <Input
                type="number"
                min={1}
                width="120px"
                disabled={!loaded || !canManageOfficeHours}
                {...register("waiting_red", { ...rule, valueAsNumber: true })}
              />
              <Field.HelperText>Turns red at this many or more.</Field.HelperText>
              <Field.ErrorText>{errors.waiting_red?.message}</Field.ErrorText>
            </Field.Root>
            <Field.Root invalid={!!errors.oldest_wait_red_minutes} w="auto">
              <Field.Label>Oldest wait (minutes)</Field.Label>
              <Input
                type="number"
                min={1}
                width="120px"
                disabled={!loaded || !canManageOfficeHours}
                {...register("oldest_wait_red_minutes", { ...rule, valueAsNumber: true })}
              />
              <Field.HelperText>Turns red at this long or more.</Field.HelperText>
              <Field.ErrorText>{errors.oldest_wait_red_minutes?.message}</Field.ErrorText>
            </Field.Root>
          </HStack>
          <Box>
            <Button
              type="submit"
              colorPalette="green"
              loading={isSubmitting}
              disabled={!isDirty || !loaded || !canManageOfficeHours}
            >
              Save Colors
            </Button>
          </Box>
        </Stack>
      </form>
    </Box>
  );
}

export default function QueuesSettingsPage() {
  const errorRole = useStaffErrorRole();
  const courseController = useCourseController();
  const course = courseController?.course;
  const queueHealthOn = useCourseFeature(COURSE_FEATURES.OFFICE_HOURS_QUEUE_HEALTH, false);

  const {
    register,
    handleSubmit,
    reset,
    formState: { isSubmitting }
  } = useForm<OfficeHoursDescriptionFormData>();

  const { mutateAsync: updateCourse } = useUpdate();

  // Reset form when course data loads
  useEffect(() => {
    if (course) {
      reset(
        {
          office_hours_description: course.office_hours_description || ""
        },
        {
          keepDirtyValues: true
        }
      );
    }
  }, [course, reset]);

  const onSubmit = async (data: OfficeHoursDescriptionFormData) => {
    if (!course) return;

    // refine's success/errorNotification options do nothing here (no notificationProvider), so report
    // the outcome with the toaster directly. Catching also keeps react-hook-form from rethrowing.
    try {
      await updateCourse({
        resource: "classes",
        id: course.id,
        values: {
          office_hours_description: data.office_hours_description || null
        }
      });
      toaster.success({ title: "Office hours description updated successfully" });
    } catch (error) {
      toaster.error({
        title: "Failed to update office hours description",
        description: getErrorMessage(error, { role: errorRole })
      });
    }
  };

  return (
    <Stack spaceY={6}>
      <Box>
        <Heading size="lg" mb={4}>
          Queue Settings
        </Heading>
        <Box mb={6} p={4} borderWidth="1px" borderColor="border.muted" rounded="md" bg="bg.panel">
          <Field.Root>
            <Field.Label>Office Hours Description</Field.Label>
            <form onSubmit={handleSubmit(onSubmit)}>
              <Stack spaceY={3}>
                <Textarea
                  {...register("office_hours_description")}
                  placeholder="Enter a description that will be shown to students when they access office hours..."
                  rows={6}
                />
                <Field.HelperText>
                  This description will be displayed at the top of the office hours page for all students. Use markdown
                  formatting.
                </Field.HelperText>
                <Box>
                  <Button type="submit" colorPalette="green" loading={isSubmitting}>
                    Save Description
                  </Button>
                </Box>
              </Stack>
            </form>
          </Field.Root>
        </Box>
      </Box>

      {queueHealthOn && <QueueHealthColorsSection classId={course?.id} />}

      <Box>
        <Heading size="lg" mb={4}>
          Help Queues
        </Heading>
        <HelpQueueManagement />
      </Box>
    </Stack>
  );
}
