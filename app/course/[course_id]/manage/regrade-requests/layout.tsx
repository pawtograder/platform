import { RequireClassCapability } from "@/components/course/require-class-capability";
import type { ReactNode } from "react";

// All regrade requests needs handle_regrades (#1010). Without it, the page says so instead of
// showing requests the viewer can't act on. manage/layout.tsx has already turned away non-staff.
export default async function CourseRegradeRequestsLayout({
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
      capability="handle_regrades"
      fallbackHref={`/course/${course_id}`}
      fallbackLabel="Go to course home"
    >
      {children}
    </RequireClassCapability>
  );
}
