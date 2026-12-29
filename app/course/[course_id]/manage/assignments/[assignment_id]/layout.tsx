import { AssignmentProvider } from "@/hooks/useAssignment";
import { createClientWithCaching, getUserRolesForCourse } from "@/lib/ssrUtils";
import { classScopedTableTags } from "@/lib/next-cache-tags";
import { headers } from "next/headers";
import { redirect } from "next/navigation";
import { ManageAssignmentNav } from "./ManageAssignmentNav";
import { AssignmentRepoSetupAlert, AssignmentRepoSetupProvider } from "./RepoSetupStatus";

export async function generateMetadata({ params }: { params: Promise<{ course_id: string; assignment_id: string }> }) {
  const { course_id, assignment_id } = await params;
  const client = await createClientWithCaching({
    tags: classScopedTableTags("assignments", Number(course_id))
  });
  const { data: assignment } = await client
    .from("assignments")
    .select("title")
    .eq("id", Number(assignment_id))
    .single();

  return {
    title: assignment?.title ? `Manage ${assignment.title}` : "Manage Assignment"
  };
}

/**
 * Server layout for assignment management pages
 * Pre-fetches all assignment data and validates instructor/grader access
 */
export default async function ManageAssignmentLayout({
  params,
  children
}: {
  params: Promise<{ course_id: string; assignment_id: string }>;
  children: React.ReactNode;
}) {
  const { course_id, assignment_id } = await params;
  const assignmentId = Number(assignment_id);
  const courseId = Number(course_id);

  // Validate user is authenticated
  const headersList = await headers();
  const user_id = headersList.get("X-User-ID");
  if (!user_id) {
    redirect("/");
  }

  // Validate user has grader or instructor role
  const role = await getUserRolesForCourse(courseId, user_id);
  if (!role || (role.role !== "instructor" && role.role !== "grader")) {
    redirect(`/course/${courseId}`);
  }

  // Staff assignment pages should stream fast even with large courses and many submissions.
  // Let table controllers load on-demand on the client instead of blocking layout render.
  const initialData = undefined;

  // Fetch assignment metadata for the title
  const client = await createClientWithCaching({ tags: classScopedTableTags("assignments", courseId) });
  const { data: assignment } = await client
    .from("assignments")
    .select("title, assignment_type")
    .eq("id", assignmentId)
    .eq("class_id", courseId)
    .single();

  if (!assignment) {
    redirect(`/course/${courseId}`);
  }

  return (
    <AssignmentProvider assignment_id={assignmentId} initialData={initialData}>
      {/* Repository setup runs server-side after the assignment is created; the alert keeps a
          missing handout or solution repo visible on sub-tabs while Assignment Home renders status
          inline in its summary card. */}
      <AssignmentRepoSetupProvider assignmentId={assignmentId}>
        <ManageAssignmentNav assignmentTitle={assignment.title} assignmentType={assignment.assignment_type ?? "code"}>
          <AssignmentRepoSetupAlert />
          {children}
        </ManageAssignmentNav>
      </AssignmentRepoSetupProvider>
    </AssignmentProvider>
  );
}
