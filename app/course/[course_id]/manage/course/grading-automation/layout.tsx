import { userHasClassCapability } from "@/lib/ssrUtils";
import { redirect } from "next/navigation";

export const metadata = {
  title: "Grading Automation"
};

export default async function GradingAutomationLayout({
  children,
  params
}: {
  children: React.ReactNode;
  params: Promise<{ course_id: string }>;
}) {
  const { course_id } = await params;
  const parsedCourseId = Number.parseInt(course_id, 10);
  if (
    !Number.isFinite(parsedCourseId) ||
    !(await userHasClassCapability(parsedCourseId, "manage_review_assignments"))
  ) {
    redirect(`/course/${course_id}`);
  }
  return <>{children}</>;
}
