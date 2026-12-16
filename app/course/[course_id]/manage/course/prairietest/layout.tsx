import { RequireClassCapability } from "@/components/course/require-class-capability";
import type { ReactNode } from "react";

export const metadata = {
  title: "PrairieTest Integration"
};

export default async function PrairieTestCourseLayout({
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
      capability={"manage_prairietest_exams"}
      fallbackHref={`/course/${course_id}`}
      fallbackLabel="Back to Course"
    >
      {children}
    </RequireClassCapability>
  );
}
