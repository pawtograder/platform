/**
 * The lab sections page lists each section's upcoming meetings (#1529 review, item 8). "Today"
 * is the date where the section meets, not in the browser's zone: at 20:00 in Oakland on
 * 2026-10-19 it is already 2026-10-20 in UTC (this test's zone) and in London, and that evening's
 * Oakland meeting is still today's.
 */
import { upcomingLabMeetings } from "@/lib/sectionMeetings";

const meetings = [
  { id: 1, meeting_date: "2026-10-12", cancelled: false },
  { id: 3, meeting_date: "2026-10-26", cancelled: false },
  { id: 2, meeting_date: "2026-10-19", cancelled: false },
  { id: 4, meeting_date: "2026-11-02", cancelled: true }
];
const OAKLAND_EVENING = new Date("2026-10-20T03:00:00Z"); // 20:00 PDT on 2026-10-19

test("the browser zone differs from the section's", () => {
  expect(new Date(OAKLAND_EVENING).getDate()).toBe(20);
});

test("today is the date in the section's zone", () => {
  expect(upcomingLabMeetings(meetings, "America/Los_Angeles", OAKLAND_EVENING).map((m) => m.id)).toEqual([2, 3]);
});

test("the same instant is already the next day in London", () => {
  expect(upcomingLabMeetings(meetings, "Europe/London", OAKLAND_EVENING).map((m) => m.id)).toEqual([3]);
});
