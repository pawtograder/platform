-- #986: lab and class sections can meet in a different time zone than their course.
--
-- lab_sections.start_time/end_time are plain `time` values and class_sections.meeting_times is
-- free text, so neither carries a zone. Until now every consumer read them in classes.time_zone.
-- A course that runs labs on two campuses (Boston and Oakland in CS2000) got Oakland labs three
-- hours off, and so got lab-based deadlines three hours off as well.
--
-- Each section gets a nullable IANA time_zone. NULL means "same as the course", so existing rows
-- keep their current meaning. Some courses typed Oakland lab times in Boston-local time to work
-- around this bug; those rows are deliberately left alone. An instructor who sets the zone on such
-- a section must also correct its times.
--
-- Consumers that apply COALESCE(section.time_zone, classes.time_zone):
--   lab_sections:   _calculate_effective_due_date (below), lib/labDueDate.ts sectionTimeZone() and
--                   its callers, hooks/useCalendarEvents.tsx, app/api/calendar/[course_id]/route.ts.
--   class_sections: app/api/calendar/[course_id]/route.ts, which is the only place that turns
--                   meeting_times into instants. Nothing computes deadlines from class sections.

-- Each migration file runs in one transaction (psql --single-transaction in the deploy image, and
-- the supabase CLI). The ADD COLUMNs below are metadata-only but take ACCESS EXCLUSIVE on
-- lab_sections and class_sections, which can queue behind the hourly SIS sync and then block
-- every reader behind them. Wait at most 5 seconds for a lock, then fail and retry the deploy.
SET LOCAL lock_timeout = '5s';

ALTER TABLE public.lab_sections ADD COLUMN time_zone text;
ALTER TABLE public.class_sections ADD COLUMN time_zone text;

COMMENT ON COLUMN public.lab_sections.time_zone IS
  'IANA time zone that start_time and end_time are in. NULL means the course time zone (classes.time_zone).';
COMMENT ON COLUMN public.class_sections.time_zone IS
  'IANA time zone that meeting_times is in. NULL means the course time zone (classes.time_zone).';

-- time_zone must be on the section time zone allowlist, lib/sectionTimeZones.json, which the
-- section time zone picker offers: every US zone in the IANA country table and a curated set of
-- others. A NULL zone inherits classes.time_zone, which this does not restrict. Postgres knows names the client cannot compute with: `Factory`
-- and the `posix/` copies of every zone are in pg_timezone_names, and each turns TZDate into NaN,
-- so checking pg_timezone_names alone let a roster manager (any role with manage_roster can write
-- lab_sections directly) break every subscriber's calendar feed.
-- tests/unit/section-time-zone-allowlist.test.tsx fails unless this array matches the JSON file,
-- and tests/sql/section-time-zones.sql checks every entry exists in pg_timezone_names and that
-- nothing else is accepted. NULL (the course time zone) is allowed. To add a zone, change both.
CREATE FUNCTION public.sections_validate_time_zone()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = ''
AS $$
BEGIN
  IF NEW.time_zone IS NULL THEN
    RETURN NEW;
  END IF;
  IF NOT NEW.time_zone = ANY (ARRAY[
    'America/New_York', 'America/Detroit', 'America/Kentucky/Louisville',
    'America/Kentucky/Monticello', 'America/Indiana/Indianapolis', 'America/Indiana/Vincennes',
    'America/Indiana/Winamac', 'America/Indiana/Marengo', 'America/Indiana/Petersburg',
    'America/Indiana/Vevay', 'America/Chicago', 'America/Indiana/Tell_City', 'America/Indiana/Knox',
    'America/Menominee', 'America/North_Dakota/Center', 'America/North_Dakota/New_Salem',
    'America/North_Dakota/Beulah', 'America/Denver', 'America/Boise', 'America/Phoenix',
    'America/Los_Angeles', 'America/Anchorage', 'America/Juneau', 'America/Sitka',
    'America/Metlakatla', 'America/Yakutat', 'America/Nome', 'America/Adak', 'Pacific/Honolulu',
    'America/Puerto_Rico', 'America/St_Johns', 'America/Halifax', 'America/Toronto',
    'America/Winnipeg', 'America/Regina', 'America/Edmonton', 'America/Vancouver',
    'America/Mexico_City', 'America/Bogota', 'America/Lima', 'America/Santiago',
    'America/Sao_Paulo', 'America/Argentina/Buenos_Aires', 'Europe/London', 'Europe/Dublin',
    'Europe/Lisbon', 'Europe/Madrid', 'Europe/Paris', 'Europe/Amsterdam', 'Europe/Berlin',
    'Europe/Zurich', 'Europe/Rome', 'Europe/Stockholm', 'Europe/Athens', 'Europe/Helsinki',
    'Europe/Istanbul', 'Africa/Lagos', 'Africa/Cairo', 'Africa/Johannesburg', 'Africa/Nairobi',
    'Asia/Jerusalem', 'Asia/Dubai', 'Asia/Karachi', 'Asia/Kolkata', 'Asia/Dhaka', 'Asia/Bangkok',
    'Asia/Singapore', 'Asia/Hong_Kong', 'Asia/Shanghai', 'Asia/Manila', 'Asia/Seoul', 'Asia/Tokyo',
    'Australia/Perth', 'Australia/Adelaide', 'Australia/Brisbane', 'Australia/Sydney',
    'Pacific/Auckland', 'UTC'
  ]::text[]) THEN
    RAISE EXCEPTION 'Unsupported time zone: %', NEW.time_zone
      USING ERRCODE = '22023', HINT = 'Pick one of the time zones the section time zone picker offers.';
  END IF;
  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION public.sections_validate_time_zone() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.sections_validate_time_zone() TO service_role;

-- `UPDATE OF time_zone` fires only when the statement names the column, so the hourly SIS sync,
-- which never writes time_zone, does not pay for the check.
CREATE TRIGGER lab_sections_validate_time_zone
  BEFORE INSERT OR UPDATE OF time_zone ON public.lab_sections
  FOR EACH ROW EXECUTE FUNCTION public.sections_validate_time_zone();

CREATE TRIGGER class_sections_validate_time_zone
  BEFORE INSERT OR UPDATE OF time_zone ON public.class_sections
  FOR EACH ROW EXECUTE FUNCTION public.sections_validate_time_zone();

-- Lab sections are edited through the table (the "Roster managers can update lab_sections"
-- policy), so time_zone needs nothing more. class_sections has no write policy on purpose (see
-- 20260920120000_instructor_rename_class_sections.sql): sis_crn and the canvas_* ids must stay out
-- of instructors' reach. This RPC is the time-zone counterpart of update_class_section_name and is
-- gated the same way.
CREATE OR REPLACE FUNCTION public.update_class_section_time_zone(
    p_class_section_id bigint,
    p_time_zone text
)
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
-- A function attribute, not SET LOCAL in the body, so the setting is restored when the function
-- returns instead of lasting for the rest of the caller's transaction.
SET search_path = pg_catalog, public
AS $$
DECLARE
    v_class_id bigint;
    -- Blank means "use the course time zone".
    v_time_zone text := NULLIF(trim(p_time_zone), '');
BEGIN
    SELECT class_id INTO v_class_id
    FROM public.class_sections
    WHERE id = p_class_section_id;

    IF v_class_id IS NULL THEN
        RAISE EXCEPTION 'Class section not found';
    END IF;

    -- The class comes from the row being edited, never from a parameter.
    IF v_class_id NOT IN (SELECT public.user_class_ids_with_capability('manage_roster')) THEN
        RAISE EXCEPTION 'Access denied: manage_roster is required for this course';
    END IF;

    -- class_sections_validate_time_zone rejects names off the allowlist. IS DISTINCT FROM keeps a
    -- no-op save from bumping updated_at and broadcasting, as in update_class_section_name.
    UPDATE public.class_sections
    SET time_zone = v_time_zone,
        updated_at = now()
    WHERE id = p_class_section_id
      AND time_zone IS DISTINCT FROM v_time_zone;

    RETURN true;
END;
$$;

REVOKE ALL ON FUNCTION public.update_class_section_time_zone(bigint, text) FROM public;
REVOKE ALL ON FUNCTION public.update_class_section_time_zone(bigint, text) FROM anon;
GRANT EXECUTE ON FUNCTION public.update_class_section_time_zone(bigint, text) TO authenticated;

COMMENT ON FUNCTION public.update_class_section_time_zone(bigint, text) IS
'Sets the time zone a class section meets in (NULL or blank = the course time zone). Needs manage_roster in the owning course; time_zone is the only field it can change.';

-- Same body as 20261015120000_lock_down_security_definer_functions.sql, except that the lab's
-- wall-clock end time is read in the lab section's own time zone when it has one.
-- lib/labDueDate.ts mirrors this; keep them in step.
CREATE OR REPLACE FUNCTION public._calculate_effective_due_date(assignment_id_param bigint, student_profile_id_param uuid)
 RETURNS timestamp with time zone
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
AS $function$
DECLARE
    assignment_record RECORD;
    student_lab_section_id bigint;
    most_recent_lab_meeting_date date;
    lab_section_record RECORD;
    course_record RECORD;
    lab_based_due_date timestamp with time zone;
    lab_meeting_timestamp timestamp with time zone;
    lab_end_time time;
    lab_time_zone text;
BEGIN
    -- Get assignment details
    SELECT * INTO assignment_record
    FROM public.assignments
    WHERE id = assignment_id_param;

    IF NOT FOUND THEN
        RAISE EXCEPTION 'Assignment with id % not found', assignment_id_param;
    END IF;

    -- If assignment doesn't use lab-based scheduling, return original due date
    IF assignment_record.minutes_due_after_lab IS NULL THEN
        RETURN assignment_record.due_date;
    END IF;

    -- Get student's lab section for this class
    SELECT lab_section_id INTO student_lab_section_id
    FROM public.user_roles
    WHERE private_profile_id = student_profile_id_param
    AND class_id = assignment_record.class_id
    AND lab_section_id IS NOT NULL;

    -- If student is not in a lab section, fall back to original due date
    IF student_lab_section_id IS NULL THEN
        RETURN assignment_record.due_date;
    END IF;

    -- Get lab section details (for end_time and time_zone)
    SELECT * INTO lab_section_record
    FROM public.lab_sections
    WHERE id = student_lab_section_id;

    IF NOT FOUND THEN
        RAISE EXCEPTION 'Lab section with id % not found', student_lab_section_id;
    END IF;

    -- Get course details (for time_zone)
    SELECT * INTO course_record
    FROM public.classes
    WHERE id = assignment_record.class_id;

    IF NOT FOUND THEN
        RAISE EXCEPTION 'Class with id % not found', assignment_record.class_id;
    END IF;

    -- end_time is nullable, and concatenating a NULL into the meeting timestamp below would
    -- NULL the whole comparison, match no meeting, and silently skip the lab offset. A section
    -- with no recorded end time is treated as ending at the end of its meeting day, which is
    -- what the assignment form's Lab Section Due Date Preview already shows.
    lab_end_time := COALESCE(lab_section_record.end_time, TIME '23:59:59');

    -- The lab's times are wall-clock times where the lab meets (#986).
    lab_time_zone := COALESCE(lab_section_record.time_zone, course_record.time_zone);

    -- Find the most recent lab section meeting before the assignment's original due date
    -- Convert meeting date + lab section end time to timestamp in the lab's time zone
    SELECT meeting_date INTO most_recent_lab_meeting_date
    FROM public.lab_section_meetings lsm
    WHERE lsm.lab_section_id = student_lab_section_id
    AND (
        (lsm.meeting_date::text || ' ' || lab_end_time::text)::timestamp AT TIME ZONE lab_time_zone
    ) <= assignment_record.due_date
    AND NOT lsm.cancelled
    ORDER BY lsm.meeting_date DESC
    LIMIT 1;

    -- If no lab meeting found before due date, fall back to original due date
    IF most_recent_lab_meeting_date IS NULL THEN
        RETURN assignment_record.due_date;
    END IF;

    -- Combine meeting date with lab section end time and apply the lab's time zone
    lab_meeting_timestamp := (
        most_recent_lab_meeting_date::text || ' ' || lab_end_time::text
    )::timestamp AT TIME ZONE lab_time_zone;

    -- Calculate lab-based due date
    lab_based_due_date := lab_meeting_timestamp
                         + (assignment_record.minutes_due_after_lab * INTERVAL '1 minute');

    -- Return the lab-based due date
    RETURN lab_based_due_date;
END;
$function$;

REVOKE ALL ON FUNCTION public._calculate_effective_due_date(bigint, uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public._calculate_effective_due_date(bigint, uuid) TO service_role;
