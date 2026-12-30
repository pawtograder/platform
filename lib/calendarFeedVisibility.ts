/**
 * What the course calendar feed, GET /api/calendar/[course_id], may serve. Anyone with a course id
 * can read the feed without signing in, so it serves only what every enrolled student can already
 * see in the app.
 */

/**
 * Office hours only. The "events" calendar is for staff: RLS policy calendar_events_student_select
 * shows students office_hours only, and the Integrations page says the Events calendar is not shown
 * to students. No query parameter can add it to the feed.
 */
export function isFeedCalendarEvent(event: { calendar_type: string }, includeOfficeHours: boolean): boolean {
  return includeOfficeHours && event.calendar_type === "office_hours";
}

/**
 * Whether students can see an assignment at `now` (ms since the epoch): it is not archived, and its
 * release date has passed. A NULL release_date counts as released. This is the release gate of
 * get_assignments_for_student_dashboard, which lists a student's assignments, and of the redirect
 * that keeps students off an unreleased assignment's page. The feed leaves out an assignment that
 * fails it entirely: no release event and no due event. A release date that does not parse fails
 * it, since NaN is not <= now.
 */
export function isAssignmentVisibleToStudents(
  assignment: { release_date: string | null; archived_at: string | null },
  now: number
): boolean {
  if (assignment.archived_at) {
    return false;
  }
  if (assignment.release_date === null) {
    return true;
  }
  return new Date(assignment.release_date).getTime() <= now;
}
