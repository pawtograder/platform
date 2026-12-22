import { Box } from "@chakra-ui/react";

import React from "react";

import { BugReportIngestArm } from "@/components/bugReport/BugReportIngestArm";
import { EscalationCheckInDialog } from "@/components/help-queue/escalation-check-in-dialog";
import { FloatingHelpRequestWidget } from "@/components/help-queue/floating-help-request-widget";
import { StudentOfficeHoursAlerts } from "@/components/help-queue/student-office-hours-alerts";
import { COURSE_FEATURES, courseFeatureEnabled } from "@/lib/courseFeatures";
import { GlobalSearchProvider } from "@/components/ui/global-search";
import { NavigationProgressProvider } from "@/components/ui/navigation-progress";
import { ClassCapabilitiesProvider } from "@/hooks/useClassCapabilities";
import { CourseControllerProvider } from "@/hooks/useCourseController";
import { OfficeHoursControllerProvider } from "@/hooks/useOfficeHoursRealtime";
import { fetchCourseControllerData, getCourse, getEffectiveCourseIdentity } from "@/lib/ssrUtils";
import { getBranding } from "@/lib/branding";
import { TimeZoneProvider } from "@/lib/TimeZoneProvider";
import { headers } from "next/headers";
import { redirect } from "next/navigation";
import DynamicCourseNav from "./dynamicCourseNav";
import { ViewAsBanner } from "@/components/course/view-as-banner";
import { HelpDrawerProvider } from "@/hooks/useHelpDrawer";
import { KeyboardShortcutsProvider } from "@/hooks/useKeyboardShortcuts";

export async function generateMetadata({ params }: { params: Promise<{ course_id: string }> }) {
  const { course_id } = await params;
  const course = await getCourse(Number(course_id));
  const name = course?.course_title || course?.name || "Course";
  const brandName = getBranding().name;
  return {
    title: {
      default: `${name} · ${brandName}`,
      template: `%s · ${name} · ${brandName}`
    }
  };
}

const ProtectedLayout = async ({
  children,
  params
}: Readonly<{
  children: React.ReactNode;
  params: Promise<{ course_id: string }>;
}>) => {
  const { course_id } = await params;
  const headersList = await headers();
  const user_id = headersList.get("X-User-ID");
  if (!user_id) {
    redirect("/");
  }
  const user_role = await getEffectiveCourseIdentity(Number.parseInt(course_id), user_id);
  if (!user_role) {
    redirect("/");
  }

  // Staff pages should stream quickly even for very large classes; avoid blocking layout render
  // on a full table prefetch bundle. When an instructor is viewing as a student, skip the
  // role-keyed prefetch (it is not scoped to the target profile) and let controllers load
  // the student's data client-side.
  const shouldPrefetchCourseData = user_role.role === "student" && !user_role.isViewingAs;
  const initialData = shouldPrefetchCourseData
    ? await fetchCourseControllerData(Number.parseInt(course_id), user_role.role)
    : undefined;

  // Get course information for timezone
  const course = await getCourse(Number.parseInt(course_id));
  const courseTimeZone = course?.time_zone || "America/New_York";
  const bugReportRecording = courseFeatureEnabled(
    course?.features as { name: string; enabled: boolean }[] | null | undefined,
    COURSE_FEATURES.BUG_REPORT_RECORDING
  );

  return (
    <Box minH="100vh">
      {/* Before the controller providers: it must arm during render, ahead of their first fetch. */}
      <BugReportIngestArm courseId={Number.parseInt(course_id)} recording={bugReportRecording} />
      <NavigationProgressProvider>
        <TimeZoneProvider courseTimeZone={courseTimeZone}>
          <CourseControllerProvider
            course_id={Number.parseInt(course_id)}
            profile_id={user_role.private_profile_id}
            role={user_role.role}
            initialData={initialData}
          >
            <ClassCapabilitiesProvider>
              <OfficeHoursControllerProvider
                classId={Number.parseInt(course_id)}
                profileId={user_role.private_profile_id}
                role={user_role.role}
              >
                <HelpDrawerProvider>
                  <GlobalSearchProvider>
                    <KeyboardShortcutsProvider courseId={Number.parseInt(course_id)}>
                      <ViewAsBanner />
                      <DynamicCourseNav />
                      <Box
                        as="main"
                        id="main-content"
                        tabIndex={-1}
                        pt="0"
                        ml="0"
                        mr="0"
                        pb="80px"
                        _focusVisible={{ outline: "2px solid", outlineColor: "orange.500", outlineOffset: "2px" }}
                      >
                        {children}
                      </Box>
                      <FloatingHelpRequestWidget />
                      <EscalationCheckInDialog />
                      <StudentOfficeHoursAlerts />
                    </KeyboardShortcutsProvider>
                  </GlobalSearchProvider>
                </HelpDrawerProvider>
              </OfficeHoursControllerProvider>
            </ClassCapabilitiesProvider>
          </CourseControllerProvider>
        </TimeZoneProvider>
      </NavigationProgressProvider>
    </Box>
  );
};

export default ProtectedLayout;
