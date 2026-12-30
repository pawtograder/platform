import { NextRequest, NextResponse } from "next/server";
import { createClient } from "@supabase/supabase-js";
import { SERVICE_CLIENT_AUTH_OPTIONS } from "@/utils/supabase/serviceClientOptions";
import { Database } from "@/utils/supabase/SupabaseTypes";
import { generateICS, ICSEvent } from "@/lib/ics-generator";
import { withRouteMetrics } from "@/lib/routeMetrics";
import { labMeetingWindow } from "@/lib/labDueDate";
import { meetingDatesInTerm } from "@/lib/sectionMeetings";
import { isAssignmentVisibleToStudents, isFeedCalendarEvent } from "@/lib/calendarFeedVisibility";

/**
 * Parse class section meeting times string (e.g., "MWF 10:00-11:00" or "T/R 2:30pm-3:30pm")
 * Returns days of week, start time, and end time
 */
function parseClassSectionMeetingTimes(meetingTimes: string): {
  days: string[];
  startTime: string | null;
  endTime: string | null;
} {
  if (!meetingTimes?.trim()) {
    return { days: [], startTime: null, endTime: null };
  }

  // Day mapping
  const dayMap: Record<string, string> = {
    M: "monday",
    T: "tuesday",
    W: "wednesday",
    R: "thursday",
    F: "friday",
    S: "saturday",
    U: "sunday"
  };

  // Extract all days mentioned
  const days: string[] = [];
  const dayChars = new Set<string>();

  // Handle "/" separator (e.g., "T/R" means Tuesday and Thursday)
  const parts = meetingTimes.split(/\s+/);
  for (const part of parts) {
    if (part.includes("/")) {
      // Split on "/" and add each day
      const dayParts = part.split("/");
      for (const dayPart of dayParts) {
        if (dayPart in dayMap && !dayChars.has(dayPart)) {
          dayChars.add(dayPart);
          days.push(dayMap[dayPart]);
        }
      }
    } else {
      // Check each character in the part
      for (const char of part) {
        if (char in dayMap && !dayChars.has(char)) {
          dayChars.add(char);
          days.push(dayMap[char]);
        }
      }
    }
  }

  // Try multiple time pattern variations
  const timePatterns = [
    /(\d{1,2}:\d{2}[ap])\s*-\s*(\d{1,2}:\d{2}[ap])/i, // 8:00a-9:40a
    /(\d{1,2}:\d{2}[ap]m)\s*-\s*(\d{1,2}:\d{2}[ap]m)/i, // 9:00am-10:00am
    /(\d{1,2}:\d{2}\s*[ap]m)\s*-\s*(\d{1,2}:\d{2}\s*[ap]m)/i, // 9:00 am-10:00 pm
    /(\d{1,2}:\d{2})\s*-\s*(\d{1,2}:\d{2})/i, // 09:00-10:00
    /(\d{1,2}[ap])\s*-\s*(\d{1,2}[ap])/i, // 9a-10a
    /(\d{1,2}[ap]m)\s*-\s*(\d{1,2}[ap]m)/i // 9am-10am
  ];

  let timeMatch: RegExpMatchArray | null = null;
  let matchedPattern = -1;

  for (let i = 0; i < timePatterns.length; i++) {
    timeMatch = meetingTimes.match(timePatterns[i]);
    if (timeMatch) {
      matchedPattern = i;
      break;
    }
  }

  if (!timeMatch) {
    return { days, startTime: null, endTime: null };
  }

  const [, startTimeStr, endTimeStr] = timeMatch;

  // Convert to 24-hour format
  const convertTo24Hour = (timeStr: string): string => {
    let match: RegExpMatchArray | null = null;

    if (matchedPattern === 0) {
      // 8:00a format
      match = timeStr.match(/^(\d{1,2}):(\d{2})([ap])$/i);
    } else if (matchedPattern === 1) {
      // 9:00am format
      match = timeStr.match(/^(\d{1,2}):(\d{2})([ap])m$/i);
    } else if (matchedPattern === 2) {
      // 9:00 am format
      match = timeStr.match(/^(\d{1,2}):(\d{2})\s*([ap])m$/i);
    } else if (matchedPattern === 3) {
      // 09:00 format (24hr already)
      match = timeStr.match(/^(\d{1,2}):(\d{2})$/);
      if (match) {
        const [, hours, minutes] = match;
        return `${parseInt(hours).toString().padStart(2, "0")}:${minutes}`;
      }
    } else if (matchedPattern === 4) {
      // 9a format
      match = timeStr.match(/^(\d{1,2})([ap])$/i);
      if (match) {
        const [, hours, ampm] = match;
        let hour = parseInt(hours);
        if (ampm.toLowerCase() === "p" && hour !== 12) {
          hour += 12;
        } else if (ampm.toLowerCase() === "a" && hour === 12) {
          hour = 0;
        }
        return `${hour.toString().padStart(2, "0")}:00`;
      }
    } else if (matchedPattern === 5) {
      // 9am format
      match = timeStr.match(/^(\d{1,2})([ap])m$/i);
      if (match) {
        const [, hours, ampm] = match;
        let hour = parseInt(hours);
        if (ampm.toLowerCase() === "p" && hour !== 12) {
          hour += 12;
        } else if (ampm.toLowerCase() === "a" && hour === 12) {
          hour = 0;
        }
        return `${hour.toString().padStart(2, "0")}:00`;
      }
    }

    if (!match) {
      return timeStr; // Return as-is if we can't parse
    }

    const [, hours, minutes, ampm] = match;
    let hour = parseInt(hours);

    if (ampm && ampm.toLowerCase() === "p" && hour !== 12) {
      hour += 12;
    } else if (ampm && ampm.toLowerCase() === "a" && hour === 12) {
      hour = 0;
    }

    return `${hour.toString().padStart(2, "0")}:${minutes || "00"}`;
  };

  const startTime = convertTo24Hour(startTimeStr);
  const endTime = convertTo24Hour(endTimeStr);

  return { days, startTime, endTime };
}

/**
 * Handle CORS preflight requests
 */
async function optionsHandler() {
  return new NextResponse(null, {
    status: 204,
    headers: {
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Allow-Methods": "GET, OPTIONS",
      "Access-Control-Allow-Headers": "Content-Type"
    }
  });
}

/**
 * Generate ICS calendar feed for a course
 * GET /api/calendar/[course_id]?classSection={id}&labSection={id}&includeOfficeHours=false
 *
 * Anyone with the URL can read the feed, without signing in, so it serves only what every enrolled
 * student can see (lib/calendarFeedVisibility.ts): office hours, released assignments, and the
 * chosen sections' meetings. The staff-only events calendar is never served.
 */
async function getHandler(request: NextRequest, { params }: { params: Promise<{ course_id: string }> }) {
  try {
    const { course_id } = await params;
    const courseId = parseInt(course_id);
    if (isNaN(courseId)) {
      return NextResponse.json({ error: "Invalid course ID" }, { status: 400 });
    }

    // Parse query parameters
    const searchParams = request.nextUrl.searchParams;
    const classSectionId = searchParams.get("classSection");
    const labSectionId = searchParams.get("labSection");
    const includeOfficeHours = searchParams.get("includeOfficeHours") !== "false"; // Default to true
    // One instant for the release gate, so the query and the filter below agree.
    const now = Date.now();

    // Create service role client for public access (bypasses RLS)
    const supabase = createClient<Database>(
      process.env.NEXT_PUBLIC_SUPABASE_URL!,
      process.env.SUPABASE_SERVICE_ROLE_KEY!,
      { auth: SERVICE_CLIENT_AUTH_OPTIONS }
    );

    // Fetch course to get timezone and dates
    const { data: course, error: courseError } = await supabase
      .from("classes")
      .select("id, name, time_zone, start_date, end_date")
      .eq("id", courseId)
      .eq("archived", false)
      .single();

    if (courseError || !course) {
      return NextResponse.json({ error: "Course not found" }, { status: 404 });
    }

    const timezone = course.time_zone || "America/New_York";
    const calendarName = course.name || `Course ${courseId}`;

    // Fetch all data in parallel
    const [calendarEventsResult, assignmentsResult, labSectionsResult, labMeetingsResult, classSectionsResult] =
      await Promise.all([
        // Calendar events: office hours only. The staff-only events calendar stays in the database.
        supabase
          .from("calendar_events")
          .select("*")
          .eq("class_id", courseId)
          .eq("calendar_type", "office_hours")
          .order("start_time", { ascending: true }),

        // Released assignments (excluding lab-based due dates). The loop below applies the same gate.
        supabase
          .from("assignments")
          .select(
            "id, title, description, release_date, due_date, minutes_due_after_lab, archived_at, updated_at, created_at"
          )
          .eq("class_id", courseId)
          .is("archived_at", null)
          .or(`release_date.is.null,release_date.lte."${new Date(now).toISOString()}"`)
          .is("minutes_due_after_lab", null), // Exclude lab-based assignments

        // Lab sections (if labSection param provided)
        labSectionId
          ? supabase.from("lab_sections").select("*").eq("class_id", courseId).eq("id", parseInt(labSectionId)).single()
          : Promise.resolve({ data: null, error: null }),

        // Lab section meetings (if labSection param provided)
        labSectionId
          ? supabase
              .from("lab_section_meetings")
              .select("*")
              .eq("class_id", courseId)
              .eq("lab_section_id", parseInt(labSectionId))
              .eq("cancelled", false)
              .order("meeting_date", { ascending: true })
          : Promise.resolve({ data: [], error: null }),

        // Class sections (if classSection param provided)
        classSectionId
          ? supabase
              .from("class_sections")
              .select("*")
              .eq("class_id", courseId)
              .eq("id", parseInt(classSectionId))
              .single()
          : Promise.resolve({ data: null, error: null })
      ]);

    if (calendarEventsResult.error) {
      console.error("Error fetching calendar events:", calendarEventsResult.error);
    }
    if (assignmentsResult.error) {
      console.error("Error fetching assignments:", assignmentsResult.error);
    }

    // The queries already filter; filtering again here keeps the rule in one tested place.
    const calendarEvents = (calendarEventsResult.data || []).filter((event) =>
      isFeedCalendarEvent(event, includeOfficeHours)
    );
    const assignments = (assignmentsResult.data || []).filter((assignment) =>
      isAssignmentVisibleToStudents(assignment, now)
    );
    const labSection = labSectionsResult.data;
    const labMeetings = labMeetingsResult.data || [];
    const classSection = classSectionsResult.data;

    // Build ICS events array
    const icsEvents: ICSEvent[] = [];

    // 1. Add office hours
    for (const event of calendarEvents) {
      icsEvents.push({
        uid: event.uid,
        title: event.title,
        description: event.description || undefined,
        startTime: event.start_time,
        endTime: event.end_time,
        location: event.location || undefined,
        allDay: false,
        timezone
      });
    }

    // 2. Add assignment release dates (all-day events)
    for (const assignment of assignments) {
      if (assignment.release_date) {
        icsEvents.push({
          uid: `assignment-release-${assignment.id}`,
          title: `Released: ${assignment.title}`,
          description: assignment.description || undefined,
          startTime: assignment.release_date,
          endTime: assignment.release_date,
          location: undefined,
          allDay: true,
          timezone
        });
      }
    }

    // 3. Add assignment due dates (timed events)
    for (const assignment of assignments) {
      if (assignment.due_date) {
        icsEvents.push({
          uid: `assignment-due-${assignment.id}`,
          title: `Due: ${assignment.title}`,
          description: assignment.description || undefined,
          startTime: assignment.due_date,
          endTime: assignment.due_date,
          location: undefined,
          allDay: false,
          timezone
        });
      }
    }

    // 4. Add lab section meetings (if labSection param provided)
    if (labSection && labMeetings.length > 0) {
      for (const meeting of labMeetings) {
        if (meeting.cancelled) continue;

        // The section's times are wall-clock times where it meets, which can differ from the
        // course's zone (an Oakland lab in a Boston course, #986). labMeetingWindow converts them
        // the way the lab-based deadline does, DST edges included.
        // Null when the meeting cannot be placed (no start time, or a stored zone TZDate does not
        // know): skip that meeting, not the whole feed.
        const meetingWindow = labMeetingWindow(meeting.meeting_date, labSection, timezone);
        if (!meetingWindow) continue;

        icsEvents.push({
          uid: `lab-meeting-${meeting.id}`,
          title: labSection.name,
          description: meeting.notes || labSection.description || undefined,
          startTime: meetingWindow.start.toISOString(),
          endTime: meetingWindow.end.toISOString(),
          location: labSection.meeting_location || undefined,
          allDay: false,
          timezone: meetingWindow.timeZone
        });
      }
    }

    // 5. Add class section meetings (if classSection param provided)
    if (classSection && classSection.meeting_times && course.start_date && course.end_date) {
      // Parse meeting_times string (e.g., "MWF 10:00-11:00" or "T/R 2:30pm-3:30pm")
      const parsed = parseClassSectionMeetingTimes(classSection.meeting_times);

      if (parsed.days.length > 0 && parsed.startTime && parsed.endTime) {
        // meeting_times is wall-clock time where the section meets, read with the same fallback,
        // DST rules and skip-what-cannot-be-placed rule as lab meetings.
        const meetingTimes = {
          start_time: parsed.startTime,
          end_time: parsed.endTime,
          time_zone: classSection.time_zone
        };
        // At most 200 meetings, to keep the feed bounded.
        for (const meetingDate of meetingDatesInTerm(course.start_date, course.end_date, parsed.days, 200)) {
          const meetingWindow = labMeetingWindow(meetingDate, meetingTimes, timezone);
          if (!meetingWindow) continue;

          icsEvents.push({
            uid: `class-meeting-${classSection.id}-${meetingDate}`,
            title: classSection.name,
            description: undefined,
            startTime: meetingWindow.start.toISOString(),
            endTime: meetingWindow.end.toISOString(),
            location: classSection.meeting_location || undefined,
            allDay: false,
            timezone: meetingWindow.timeZone
          });
        }
      }
    }

    // Generate ICS content
    const icsContent = generateICS(icsEvents, calendarName, timezone);

    // Find most recent update time for Last-Modified header, over what the feed serves
    const updateTimes: Date[] = [];
    if (calendarEvents.length > 0) {
      updateTimes.push(...calendarEvents.map((e) => new Date(e.updated_at)));
    }
    for (const assignment of assignments) {
      updateTimes.push(new Date(assignment.updated_at || assignment.created_at));
      // An assignment enters the feed when it is released, which can be after its last edit.
      if (assignment.release_date) {
        updateTimes.push(new Date(assignment.release_date));
      }
    }
    if (labMeetings.length > 0) {
      updateTimes.push(...labMeetings.map((m) => new Date(m.updated_at || m.created_at)));
    }
    // A section edit, such as a time zone change, moves its events without touching any meeting.
    if (labSection) {
      updateTimes.push(new Date(labSection.updated_at || labSection.created_at));
    }
    if (classSection) {
      updateTimes.push(new Date(classSection.updated_at || classSection.created_at));
    }
    const validUpdateTimes = updateTimes.map((d) => d.getTime()).filter(Number.isFinite);
    const lastModified = validUpdateTimes.length > 0 ? new Date(Math.max(...validUpdateTimes)) : new Date();

    // Return ICS file with proper headers
    return new NextResponse(icsContent, {
      status: 200,
      headers: {
        "Content-Type": "text/calendar; charset=utf-8",
        "Cache-Control": "public, s-maxage=300, stale-while-revalidate=60",
        "Last-Modified": lastModified.toUTCString(),
        "Access-Control-Allow-Origin": "*",
        "Access-Control-Allow-Methods": "GET, OPTIONS",
        "Access-Control-Allow-Headers": "Content-Type"
      }
    });
  } catch (error) {
    console.error("Error generating ICS calendar:", error);
    return NextResponse.json({ error: "Internal server error" }, { status: 500 });
  }
}

// web_http_* instrumentation. The `route` label is the hardcoded parameterized
// pattern, never the request path — see lib/routeMetrics.ts.
export const OPTIONS = withRouteMetrics("/api/calendar/[course_id]", optionsHandler, "OPTIONS");
export const GET = withRouteMetrics("/api/calendar/[course_id]", getHandler);
