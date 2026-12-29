import { RequireClassCapability } from "@/components/course/require-class-capability";
import type { ReactNode } from "react";

export const metadata = {
  title: "Bulk Assign Reviews"
};

// Bulk Assign only changes grading assignments, so it needs manage_review_assignments (#1010). Without it, the
// page says so instead of redirecting. Grading Assignments itself stays readable: a grader without the
// capability sees their own assignments there, read-only.
// manage/layout.tsx has already turned away non-staff and view-as.
export default async function BulkAssignLayout({
  children,
  params
}: {
  children: ReactNode;
  params: Promise<{ course_id: string; assignment_id: string }>;
}) {
  const { course_id, assignment_id } = await params;
  return (
    <RequireClassCapability
      courseId={Number.parseInt(course_id, 10)}
      capability={"manage_review_assignments"}
      fallbackHref={`/course/${course_id}/manage/assignments/${assignment_id}/reviews`}
      fallbackLabel="Go to Grading Assignments"
    >
      {children}
    </RequireClassCapability>
  );
}
