import { userHasClassCapability } from "@/lib/ssrUtils";
import { redirect } from "next/navigation";

export const metadata = {
  title: "Grading Assignment Defaults"
};

// Managing grading assignment defaults needs manage_review_assignments (#1010); without it, back
// to the course home page. manage/layout.tsx has already turned away non-staff and view-as.
export default async function GradingAssignmentDefaultsLayout({
  children,
  params
}: {
  children: React.ReactNode;
  params: Promise<{ course_id: string }>;
}) {
  const { course_id } = await params;
  if (!(await userHasClassCapability(Number.parseInt(course_id, 10), "manage_review_assignments"))) {
    redirect(`/course/${course_id}`);
  }
  return <>{children}</>;
}
