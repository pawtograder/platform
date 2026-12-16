import { RequireClassCapability } from "@/components/course/require-class-capability";
import type { ReactNode } from "react";

export const metadata = {
  title: "PrairieTest Exam"
};

export default async function AssignmentPrairieTestLayout({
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
      capability={"manage_prairietest_exams"}
      fallbackHref={`/course/${course_id}/manage/assignments/${assignment_id}`}
      fallbackLabel="Go to Assignment Home"
    >
      {children}
    </RequireClassCapability>
  );
}
