import { AssignmentProvider } from "@/hooks/useAssignment";
import { createClientWithCaching, fetchAssignmentControllerData, getEffectiveCourseIdentity } from "@/lib/ssrUtils";
import { classScopedTableTags } from "@/lib/next-cache-tags";
import { TZDate } from "@date-fns/tz";
import { isAfter } from "date-fns";
import { headers } from "next/headers";
import { redirect } from "next/navigation";

export default async function AssignmentLayout({
  params,
  children
}: {
  params: Promise<{ course_id: string; assignment_id: string }>;
  children: React.ReactNode;
}) {
  const { course_id, assignment_id } = await params;
  const assignmentId = Number(assignment_id);

  const headersList = await headers();
  const user_id = headersList.get("X-User-ID");
  const isCbtfLockdown = headersList.get("X-CBTF-Lockdown") === "1";
  if (!user_id) {
    redirect("/");
  }
  // Validate access: an unreleased assignment is off limits to students. Honor view-as so an
  // instructor masquerading as a student gets the same release-date gate the student would.
  const role = await getEffectiveCourseIdentity(Number(course_id), user_id);
  if (!role) {
    redirect("/");
  }

  // The release date gates *enrolled students* out of an assignment. Staff are exempt because they
  // own it — including while previewing their own test submission, which no longer changes the
  // server-side role at all (it is client state), so no special case is needed here (issue #883).
  const isStaff = role.role === "instructor" || role.role === "grader";
  if (!isStaff) {
    // Send staff masquerading as an enrolled student back to the course rather than the
    // all-courses dashboard, so the view-as banner (and its exit button) stays in reach.
    const blockedDestination = role.isViewingAs ? `/course/${course_id}` : "/";
    // Tag with the class-scoped strings the `assignments` invalidation trigger actually emits.
    // The former literal `"assignment-release-date"` was emitted by nothing, so this gate —
    // which decides whether an enrolled student may open the assignment at all — held a stale
    // release_date for the full 1-hour TTL: publishing kept students redirected out, and
    // un-publishing kept it reachable.
    const client = await createClientWithCaching({
      tags: classScopedTableTags("assignments", Number(course_id))
    });
    const { data: assignment } = await client
      .from("assignments")
      .select("release_date, classes(time_zone)")
      .eq("id", assignmentId)
      .eq("class_id", Number(course_id))
      .single();
    if (!assignment) {
      redirect(blockedDestination);
    }
    if (
      assignment.release_date &&
      isAfter(
        new TZDate(assignment.release_date, assignment.classes.time_zone),
        new TZDate(new Date(), assignment.classes.time_zone)
      )
    ) {
      redirect(blockedDestination);
    }
  }

  // Never use the service-role SSR prefetch for PrairieTest-linked assignments or CBTF
  // lockdown sessions (Codex H6): students must hydrate through their authenticated browser
  // client so live RLS (window + CIDR + deny_access) is strictly enforced.
  let isPrairieTestExam = false;
  if (!isStaff && !isCbtfLockdown) {
    const ptClient = await createClientWithCaching({ revalidate: 0 });
    const { data: ptRow } = await ptClient
      .from("assignment_prairietest_exams")
      .select("enabled")
      .eq("assignment_id", assignmentId)
      .maybeSingle();
    isPrairieTestExam = Boolean(ptRow?.enabled);
  }

  // Keep instructor/grader assignment pages responsive for very large classes by
  // skipping heavyweight SSR prefetch. Students retain SSR prefetch for faster first paint,
  // except on PrairieTest exams / CBTF lockdown where client-side RLS hydration is required.
  const initialData =
    isStaff || isCbtfLockdown || isPrairieTestExam
      ? undefined
      : await fetchAssignmentControllerData(assignmentId, false);
  return (
    <AssignmentProvider assignment_id={assignmentId} initialData={initialData}>
      {children}
    </AssignmentProvider>
  );
}
