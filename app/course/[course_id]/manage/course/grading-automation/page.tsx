"use client";

import { useCourse } from "@/hooks/useCourseController";
import type { CourseGradingReminderSettingsRow, StaffMemberOption } from "@/lib/gradingAutomation";
import { createClient } from "@/utils/supabase/client";
import { Badge, Container, Heading, HStack, Tabs, Text, VStack } from "@chakra-ui/react";
import { useParams } from "next/navigation";
import { useCallback, useEffect, useMemo, useState } from "react";
import GradingProfilesTab from "./GradingProfilesTab";
import GradingRemindersTab from "./GradingRemindersTab";

export default function GradingAutomationPage() {
  const { course_id } = useParams();
  const courseId = Number.parseInt(String(course_id), 10);
  const course = useCourse();
  const supabase = useMemo(() => createClient(), []);

  const [staffOptions, setStaffOptions] = useState<StaffMemberOption[]>([]);
  const [staffLoaded, setStaffLoaded] = useState(false);
  const [reminderSettings, setReminderSettings] = useState<CourseGradingReminderSettingsRow | null>(null);
  const [reminderStatusLoaded, setReminderStatusLoaded] = useState(false);

  useEffect(() => {
    if (!Number.isFinite(courseId)) return;
    let cancelled = false;
    setStaffLoaded(false);
    setReminderStatusLoaded(false);
    (async () => {
      const [staffRes, reminderRes] = await Promise.all([
        supabase
          .from("user_roles")
          .select("private_profile_id, role, profiles!user_roles_private_profile_id_fkey(name)")
          .eq("class_id", courseId)
          .eq("disabled", false)
          .in("role", ["instructor", "grader"]),
        supabase.from("course_grading_reminder_settings").select("*").eq("class_id", courseId).maybeSingle()
      ]);
      if (cancelled) return;
      if (staffRes.data) {
        const mapped: StaffMemberOption[] = staffRes.data
          .map((row) => {
            const profile = Array.isArray(row.profiles) ? row.profiles[0] : row.profiles;
            return {
              private_profile_id: row.private_profile_id,
              role: row.role,
              name: (profile?.name as string | null)?.trim() || row.private_profile_id.slice(0, 8)
            };
          })
          .sort((a, b) => a.name.localeCompare(b.name));
        setStaffOptions(mapped);
        setStaffLoaded(true);
      }
      if (!reminderRes.error) {
        setReminderSettings(reminderRes.data);
        setReminderStatusLoaded(true);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [courseId, supabase]);

  const handleSettingsChanged = useCallback((settings: CourseGradingReminderSettingsRow | null) => {
    setReminderSettings(settings);
    setReminderStatusLoaded(true);
  }, []);

  if (!Number.isFinite(courseId)) {
    return (
      <Container maxW="container.xl" py={4}>
        <Heading size="lg">Grading Automation</Heading>
        <Text color="fg.error" mt={2}>
          Invalid course id.
        </Text>
      </Container>
    );
  }

  const remindersActive = Boolean(reminderSettings?.upcoming_enabled || reminderSettings?.overdue_enabled);
  const courseName = course?.name || course?.course_title || `Course ${courseId}`;

  return (
    <Container maxW="container.xl" py={4}>
      <VStack align="stretch" gap={4}>
        <VStack align="flex-start" gap={1}>
          <Heading size="lg">Grading Automation</Heading>
          <Text fontSize="sm" color="fg.muted" maxW="3xl">
            Manage reusable course grading profiles and course-wide before-due and overdue grading reminders.
          </Text>
        </VStack>

        <Tabs.Root defaultValue="profiles" variant="enclosed" lazyMount>
          <Tabs.List>
            <Tabs.Trigger value="profiles">Grading Profiles</Tabs.Trigger>
            <Tabs.Trigger value="reminders">
              <HStack gap={2}>
                <Text>Grading Reminders</Text>
                {reminderStatusLoaded && (
                  <Badge size="xs" colorPalette={remindersActive ? "green" : "gray"}>
                    {remindersActive ? "On" : "Off"}
                  </Badge>
                )}
              </HStack>
            </Tabs.Trigger>
          </Tabs.List>

          <Tabs.Content value="profiles" pt={4}>
            <GradingProfilesTab courseId={courseId} staffOptions={staffOptions} />
          </Tabs.Content>

          <Tabs.Content value="reminders" pt={4}>
            <GradingRemindersTab
              courseId={courseId}
              courseName={courseName}
              staffOptions={staffOptions}
              staffLoaded={staffLoaded}
              onSettingsChanged={handleSettingsChanged}
            />
          </Tabs.Content>
        </Tabs.Root>
      </VStack>
    </Container>
  );
}
