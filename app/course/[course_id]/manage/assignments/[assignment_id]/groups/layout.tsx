import { RequireClassCapability } from "@/components/course/require-class-capability";
import type { ReactNode } from "react";

export const metadata = {
  title: "Manage Groups"
};

// Manage Groups needs manage_groups or publish_groups (#1010). Without it, the page says so instead of redirecting.
// manage/layout.tsx has already turned away non-staff and view-as.
export default async function GroupsLayout({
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
      capability={["manage_groups", "publish_groups"]}
      fallbackHref={`/course/${course_id}/manage/assignments/${assignment_id}`}
      fallbackLabel="Go to Assignment Home"
    >
      {children}
    </RequireClassCapability>
  );
}
