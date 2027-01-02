"use client";

import { Alert } from "@/components/ui/alert";
import { useCourse } from "@/hooks/useCourseController";
import type { CourseGradingReminderSettingsRow, StaffMemberOption } from "@/lib/gradingAutomation";
import { createClient } from "@/utils/supabase/client";
import { Badge, Container, Heading, HStack, Link, Tabs, Text, VStack } from "@chakra-ui/react";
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
  const [staffCapabilitiesLoaded, setStaffCapabilitiesLoaded] = useState(false);
  const [staffLoadError, setStaffLoadError] = useState<string | null>(null);
  const [reminderSettings, setReminderSettings] = useState<CourseGradingReminderSettingsRow | null>(null);
  const [reminderStatusLoaded, setReminderStatusLoaded] = useState(false);
  const [reminderStatusError, setReminderStatusError] = useState(false);

  useEffect(() => {
    if (!Number.isFinite(courseId)) return;
    let cancelled = false;
    setStaffLoaded(false);
    setStaffCapabilitiesLoaded(false);
    setStaffLoadError(null);
    setReminderStatusLoaded(false);
    setReminderStatusError(false);
    (async () => {
      const [gradingRolesRes, reminderRes] = await Promise.all([
        supabase
          .from("class_roles")
          .select("id, role_capabilities!inner(capability)")
          .eq("class_id", courseId)
          .eq("role_capabilities.capability", "grade_submissions"),
        supabase.from("course_grading_reminder_settings").select("*").eq("class_id", courseId).maybeSingle()
      ]);
      if (cancelled) return;
      if (reminderRes.error) {
        // Say so on the tab rather than hide the badge, which reads as "no reminders". The
        // Reminders tab loads its own copy and reports it through handleSettingsChanged.
        setReminderStatusError(true);
      } else {
        setReminderSettings(reminderRes.data);
        setReminderStatusLoaded(true);
      }

      // PostgREST returns at most 1,000 rows per request, so page through active staff. A
      // truncated list would make the Reminders tab drop valid CC and Reply-To choices.
      const PAGE_SIZE = 1000;
      const allStaffRows: Array<{
        private_profile_id: string;
        role: string;
        class_role_id: number | null;
        profiles: { name: string | null } | { name: string | null }[] | null;
      }> = [];
      for (let from = 0; ; from += PAGE_SIZE) {
        const pageRes = await supabase
          .from("user_roles")
          .select("private_profile_id, role, class_role_id, profiles!user_roles_private_profile_id_fkey(name)")
          .eq("class_id", courseId)
          .eq("disabled", false)
          .in("role", ["instructor", "grader"])
          .order("private_profile_id", { ascending: true })
          .range(from, from + PAGE_SIZE - 1);
        if (cancelled) return;
        if (pageRes.error) {
          setStaffLoadError("Could not load course staff members. Refresh the page to retry.");
          return;
        }
        const page = pageRes.data ?? [];
        allStaffRows.push(...page);
        if (page.length < PAGE_SIZE) break;
      }

      // Without the capability lookup the staff list is still right for the Reminders tab; only
      // the grading-eligibility checks in the Profiles tab need it, and they treat unknown
      // eligibility as unverified rather than as ineligible.
      const gradingRoleIds = gradingRolesRes.error ? null : new Set((gradingRolesRes.data ?? []).map((r) => r.id));
      const mapped: StaffMemberOption[] = allStaffRows
        .map((row) => {
          const profile = Array.isArray(row.profiles) ? row.profiles[0] : row.profiles;
          return {
            private_profile_id: row.private_profile_id,
            role: row.role,
            name: (profile?.name as string | null)?.trim() || row.private_profile_id.slice(0, 8),
            can_grade_submissions:
              gradingRoleIds === null ? undefined : row.class_role_id != null && gradingRoleIds.has(row.class_role_id)
          };
        })
        .sort((a, b) => a.name.localeCompare(b.name));
      setStaffOptions(mapped);
      setStaffLoaded(true);
      if (gradingRolesRes.error) {
        setStaffLoadError(
          "Could not load staff grading permissions. Refresh the page before saving a profile with a restricted grader subset."
        );
      } else {
        setStaffCapabilitiesLoaded(true);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [courseId, supabase]);

  const handleSettingsChanged = useCallback((settings: CourseGradingReminderSettingsRow | null) => {
    setReminderSettings(settings);
    setReminderStatusLoaded(true);
    setReminderStatusError(false);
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
            Manage reusable course grading profiles and course-wide before-due and overdue grading reminders.{" "}
            <Link
              href="https://docs.pawtograder.com/staff/assignments/grading-assignments#grading-automation"
              target="_blank"
              rel="noopener noreferrer"
              variant="underline"
              color="fg.info"
            >
              Grading automation documentation
            </Link>
            .
          </Text>
        </VStack>

        {staffLoadError && (
          <Alert status="warning" title="Staff list incomplete">
            <Text fontSize="sm">{staffLoadError}</Text>
          </Alert>
        )}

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
                {!reminderStatusLoaded && reminderStatusError && (
                  <Badge
                    size="xs"
                    colorPalette="orange"
                    title="The reminder settings could not be loaded. Open this tab or refresh the page to retry."
                  >
                    Unknown
                  </Badge>
                )}
              </HStack>
            </Tabs.Trigger>
          </Tabs.List>

          <Tabs.Content value="profiles" pt={4}>
            <GradingProfilesTab
              courseId={courseId}
              staffOptions={staffOptions}
              staffLoaded={staffLoaded && staffCapabilitiesLoaded}
            />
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
