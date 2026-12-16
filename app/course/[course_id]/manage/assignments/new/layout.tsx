import { RequireClassCapability } from "@/components/course/require-class-capability";
import type { ReactNode } from "react";

export const metadata = {
  title: "New Assignment"
};

// Creating an assignment needs manage_assignments (#1010). Without it, the page says so instead of
// redirecting. manage/layout.tsx has already turned away non-staff and view-as.
export default async function NewAssignmentLayout({
  children,
  params
}: {
  children: ReactNode;
  params: Promise<{ course_id: string }>;
}) {
  const { course_id } = await params;
  return (
    <RequireClassCapability
      courseId={Number.parseInt(course_id, 10)}
      capability="manage_assignments"
      fallbackHref={`/course/${course_id}/manage/assignments`}
      fallbackLabel="Go to Manage Assignments"
    >
      {children}
    </RequireClassCapability>
  );
}
