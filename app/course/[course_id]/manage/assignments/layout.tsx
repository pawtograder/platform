import { RequireClassCapability } from "@/components/course/require-class-capability";
import { Box } from "@chakra-ui/react";
import type { ReactNode } from "react";
import { MANAGE_ASSIGNMENTS_CAPABILITIES } from "../course/roles/capabilityCatalog";

export const metadata = {
  title: "Manage Assignments"
};

// Manage Assignments needs at least one of its capabilities (#1010), the same rule that shows its
// tab in the course nav. Without one, the page says so instead of showing empty tools.
export default async function ManageAssignmentsLayout({
  children,
  params
}: {
  children: ReactNode;
  params: Promise<{ course_id: string }>;
}) {
  const { course_id } = await params;
  return (
    <Box>
      <RequireClassCapability
        courseId={Number.parseInt(course_id, 10)}
        capability={MANAGE_ASSIGNMENTS_CAPABILITIES}
        fallbackHref={`/course/${course_id}`}
        fallbackLabel="Go to course home"
      >
        {children}
      </RequireClassCapability>
    </Box>
  );
}
