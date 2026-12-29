import { RequireClassCapability } from "@/components/course/require-class-capability";
import { createClient } from "@/utils/supabase/server";
import type { GradebookRecordsForStudent } from "@/hooks/useGradebook";
import GradebookLayoutClient from "./GradebookLayoutClient";

async function GradebookLayoutWithData({
  classId,
  hasValidCourseIdSegment,
  children
}: {
  classId: number;
  hasValidCourseIdSegment: boolean;
  children: React.ReactNode;
}) {
  let initialGradebookRecords: GradebookRecordsForStudent[] | null = null;

  if (hasValidCourseIdSegment && !Number.isNaN(classId)) {
    try {
      const supabase = await createClient();
      const { data, error } = await supabase.rpc("get_gradebook_records_for_all_students", {
        p_class_id: classId
      });
      if (!error && data != null && Array.isArray(data)) {
        initialGradebookRecords = data as GradebookRecordsForStudent[];
      }
    } catch {
      initialGradebookRecords = null;
    }
  }

  return <GradebookLayoutClient initialGradebookRecords={initialGradebookRecords}>{children}</GradebookLayoutClient>;
}

export default async function ManageGradebookLayout({
  children,
  params
}: {
  children: React.ReactNode;
  params: Promise<{ course_id: string }>;
}) {
  const { course_id } = await params;

  // Reject partially numeric segments (parseInt("123foo", 10) === 123).
  const hasValidCourseIdSegment = course_id != null && /^\d+$/.test(course_id);
  const classId = hasValidCourseIdSegment ? Number.parseInt(course_id, 10) : Number.NaN;

  // The staff gradebook needs manage_gradebook (#1010). Without it, show NoAccessPage instead of
  // silently redirecting, before any scores are fetched. manage/layout.tsx has already turned away
  // non-staff and view-as.
  return (
    <RequireClassCapability
      courseId={classId}
      capability="manage_gradebook"
      fallbackHref={`/course/${course_id}`}
      fallbackLabel="Go to Course Home"
    >
      <GradebookLayoutWithData classId={classId} hasValidCourseIdSegment={hasValidCourseIdSegment}>
        {children}
      </GradebookLayoutWithData>
    </RequireClassCapability>
  );
}
