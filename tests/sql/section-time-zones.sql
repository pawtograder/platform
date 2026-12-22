-- Section time zones (#986, supabase/migrations/20261222150000_section_time_zones.sql).
--
-- Run against a disposable, fully migrated Supabase database (never production), from the repo root:
--   docker exec -i supabase_db_pawtograder-platform psql -U postgres -d postgres -v ON_ERROR_STOP=1 \
--     -v cases="$(cat tests/sql/section-time-zones.cases.json)" -v zones="$(cat lib/sectionTimeZones.json)" \
--     < tests/sql/section-time-zones.sql
--
-- The lab due-date cases come from section-time-zones.cases.json, which
-- tests/unit/lab-due-date-section-time-zone.test.ts also reads, so the database and lib/labDueDate.ts
-- are held to the same expected instants. The time zone allowlist comes from
-- lib/sectionTimeZones.json, the list the client's picker offers. Everything runs in one transaction that is rolled back.
-- Prints "section-time-zones: all checks passed" at the end; any failed check raises and stops.
\set QUIET on
SET client_min_messages = error;
BEGIN;
DO $$ BEGIN PERFORM set_config('request.jwt.claims', '{"role":"service_role"}', true); END $$;

CREATE FUNCTION pg_temp.ok(c boolean, msg text) RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  IF c IS NOT TRUE THEN RAISE EXCEPTION 'FAIL: %', msg; END IF;
END $$;

-- Runs p_sql and fails unless it raises SQLSTATE p_state.
CREATE FUNCTION pg_temp.expect_state(p_sql text, p_state text, msg text) RETURNS void LANGUAGE plpgsql AS $$
DECLARE v_state text;
BEGIN
  BEGIN
    EXECUTE p_sql;
  EXCEPTION WHEN OTHERS THEN
    v_state := SQLSTATE;
  END;
  IF v_state IS DISTINCT FROM p_state THEN
    RAISE EXCEPTION 'FAIL: % (expected SQLSTATE %, got %)', msg, p_state, coalesce(v_state, 'no error');
  END IF;
END $$;

-- Switches the JWT identity; pair with SET LOCAL ROLE authenticated.
CREATE FUNCTION pg_temp.as_user(p_user uuid) RETURNS void LANGUAGE sql AS $$
  SELECT set_config('request.jwt.claims', json_build_object('sub', p_user, 'role', 'authenticated')::text, true);
$$;

GRANT EXECUTE ON FUNCTION pg_temp.ok(boolean, text) TO authenticated;
GRANT EXECUTE ON FUNCTION pg_temp.expect_state(text, text, text) TO authenticated;
GRANT EXECUTE ON FUNCTION pg_temp.as_user(uuid) TO authenticated;

CREATE TEMP TABLE fixture_cases (doc jsonb) ON COMMIT DROP;
INSERT INTO fixture_cases VALUES (:'cases'::jsonb);
CREATE TEMP TABLE allowed_zones (name text PRIMARY KEY) ON COMMIT DROP;
INSERT INTO allowed_zones SELECT jsonb_array_elements_text(:'zones'::jsonb);
GRANT SELECT ON allowed_zones TO authenticated;

-- ---------------------------------------------------------------------------------------------
-- 1. _calculate_effective_due_date reads lab times in COALESCE(lab_sections.time_zone,
--    classes.time_zone). One class, lab section, student and assignment per case.
-- ---------------------------------------------------------------------------------------------
DO $$
DECLARE
  c jsonb;
  n int := 0;
  v_class bigint;
  v_lab bigint;
  v_assignment bigint;
  v_user uuid;
  v_priv uuid;
  v_pub uuid;
  v_due timestamptz;
  v_expected timestamptz;
  v_actual timestamptz;
BEGIN
  FOR c IN SELECT jsonb_array_elements(doc -> 'cases') FROM fixture_cases LOOP
    n := n + 1;

    -- Lab sections refuse a class without start and end dates.
    INSERT INTO public.classes (name, slug, time_zone, start_date, end_date)
    VALUES ('Section TZ case ' || n, 'section-tz-' || n || '-' || md5(random()::text), c ->> 'courseTimeZone',
            '2026-01-05', '2026-12-18')
    RETURNING id INTO v_class;

    v_user := gen_random_uuid();
    v_priv := gen_random_uuid();
    v_pub := gen_random_uuid();
    INSERT INTO auth.users (id, email) VALUES (v_user, 'section-tz-' || n || '-' || left(v_user::text, 8) || '@example.test');
    INSERT INTO public.profiles (id, class_id, is_private_profile, name)
    VALUES (v_priv, v_class, true, 'student ' || n), (v_pub, v_class, false, 'student ' || n || ' (public)');

    INSERT INTO public.lab_sections (class_id, name, day_of_week, start_time, end_time, time_zone)
    VALUES (v_class, 'Lab ' || n, 'monday', TIME '00:00', (c ->> 'endTime')::time, c ->> 'labTimeZone')
    RETURNING id INTO v_lab;
    -- Replace whatever meetings the creation trigger generated with the case's own.
    DELETE FROM public.lab_section_meetings WHERE lab_section_id = v_lab;
    INSERT INTO public.lab_section_meetings (lab_section_id, class_id, meeting_date)
    SELECT v_lab, v_class, d::date FROM jsonb_array_elements_text(c -> 'meetings') d;

    INSERT INTO public.user_roles (user_id, class_id, role, private_profile_id, public_profile_id, lab_section_id)
    VALUES (v_user, v_class, 'student', v_priv, v_pub, v_lab);

    v_due := (c ->> 'dueDate')::timestamptz;
    WITH s AS (INSERT INTO public.assignment_self_review_settings (class_id) VALUES (v_class) RETURNING id)
    INSERT INTO public.assignments (class_id, title, slug, due_date, release_date, group_config,
                                    minutes_due_after_lab, self_review_setting_id)
    SELECT v_class, 'lab ' || n, 'lab-' || n, v_due, v_due - interval '30 days', 'individual',
           (c ->> 'minutesDueAfterLab')::int, s.id
    FROM s
    RETURNING id INTO v_assignment;

    v_expected := coalesce((c ->> 'expected')::timestamptz, v_due);
    v_actual := public._calculate_effective_due_date(v_assignment, v_priv);
    PERFORM pg_temp.ok(v_actual = v_expected,
      format('%s: expected %s, got %s', c ->> 'name',
             to_char(v_expected AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"'),
             to_char(v_actual AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"')));
  END LOOP;
  PERFORM pg_temp.ok(n >= 15, format('expected the shared case file to hold at least 15 cases, read %s', n));
END $$;

-- ---------------------------------------------------------------------------------------------
-- 2. time_zone accepts NULL and the allowlist, and rejects anything else on both tables, including
--    names Postgres knows but the client cannot use (Factory, localtime, posix/..., right/...).
-- ---------------------------------------------------------------------------------------------
CREATE TEMP TABLE fx (k text PRIMARY KEY, id bigint, u uuid, priv uuid, pub uuid) ON COMMIT DROP;
GRANT SELECT ON fx TO authenticated;

WITH c AS (
  INSERT INTO public.classes (name, slug, time_zone, start_date, end_date)
  VALUES ('Section TZ validation', 'section-tz-validation-' || md5(random()::text), 'America/New_York',
          '2026-01-05', '2026-12-18')
  RETURNING id
)
INSERT INTO fx (k, id) SELECT 'class', id FROM c;

DO $$
DECLARE
  v_class bigint := (SELECT id FROM fx WHERE k = 'class');
  v_lab bigint;
  v_section bigint;
  v_bad text;
BEGIN
  INSERT INTO public.lab_sections (class_id, name, day_of_week, start_time, end_time)
  VALUES (v_class, 'Boston lab', 'monday', '14:00', '15:40') RETURNING id INTO v_lab;
  PERFORM pg_temp.ok((SELECT time_zone IS NULL FROM public.lab_sections WHERE id = v_lab), 'lab time_zone defaults to NULL');

  UPDATE public.lab_sections SET time_zone = 'America/Los_Angeles' WHERE id = v_lab;
  PERFORM pg_temp.ok((SELECT time_zone FROM public.lab_sections WHERE id = v_lab) = 'America/Los_Angeles',
                     'lab accepts an IANA name');
  UPDATE public.lab_sections SET time_zone = NULL WHERE id = v_lab;
  PERFORM pg_temp.ok((SELECT time_zone IS NULL FROM public.lab_sections WHERE id = v_lab), 'lab accepts NULL');

  PERFORM pg_temp.expect_state(format('UPDATE public.lab_sections SET time_zone = %L WHERE id = %s', 'Mars/Olympus', v_lab),
                               '22023', 'lab rejects an unknown time zone on update');
  PERFORM pg_temp.expect_state(format('UPDATE public.lab_sections SET time_zone = %L WHERE id = %s', '', v_lab),
                               '22023', 'lab rejects an empty time zone');
  PERFORM pg_temp.expect_state(
    format($q$INSERT INTO public.lab_sections (class_id, name, day_of_week, start_time, time_zone)
              VALUES (%s, 'x', 'monday', '10:00', 'Pacific Time')$q$, v_class),
    '22023', 'lab rejects an unknown time zone on insert');

  -- Every allowed zone exists in Postgres and is accepted; every other Postgres zone is rejected.
  -- Together: the trigger's list is exactly lib/sectionTimeZones.json.
  PERFORM pg_temp.ok((SELECT count(*) FROM allowed_zones) >= 50, 'the allowlist was read');
  PERFORM pg_temp.ok(NOT EXISTS (SELECT 1 FROM allowed_zones a
                                 WHERE NOT EXISTS (SELECT 1 FROM pg_catalog.pg_timezone_names p WHERE p.name = a.name)),
                     format('allowed zones missing from pg_timezone_names: %s',
                            (SELECT string_agg(a.name, ', ') FROM allowed_zones a
                             WHERE NOT EXISTS (SELECT 1 FROM pg_catalog.pg_timezone_names p WHERE p.name = a.name))));
  DECLARE
    z text;
    v_accepted text[] := '{}';
    v_rejected_allowed text[] := '{}';
  BEGIN
    FOR z IN SELECT DISTINCT name FROM pg_catalog.pg_timezone_names LOOP
      BEGIN
        UPDATE public.lab_sections SET time_zone = z WHERE id = v_lab;
        IF NOT EXISTS (SELECT 1 FROM allowed_zones WHERE name = z) THEN
          v_accepted := v_accepted || z;
        END IF;
      EXCEPTION WHEN SQLSTATE '22023' THEN
        IF EXISTS (SELECT 1 FROM allowed_zones WHERE name = z) THEN
          v_rejected_allowed := v_rejected_allowed || z;
        END IF;
      END;
    END LOOP;
    PERFORM pg_temp.ok(cardinality(v_rejected_allowed) = 0,
                       format('allowed zones the trigger rejects: %s', array_to_string(v_rejected_allowed, ', ')));
    PERFORM pg_temp.ok(cardinality(v_accepted) = 0,
                       format('zones off the allowlist the trigger accepts: %s', array_to_string(v_accepted, ', ')));
  END;
  -- Factory and the posix/ copies are Postgres zone names, so only the allowlist keeps them out.
  PERFORM pg_temp.ok((SELECT count(*) FROM pg_catalog.pg_timezone_names
                      WHERE name IN ('Factory', 'posix/America/New_York')) = 2,
                     'Factory and posix/America/New_York are in pg_timezone_names');
  FOREACH v_bad IN ARRAY ARRAY['Factory', 'posix/America/New_York', 'localtime', 'right/UTC'] LOOP
    PERFORM pg_temp.expect_state(format('UPDATE public.lab_sections SET time_zone = %L WHERE id = %s', v_bad, v_lab),
                                 '22023', format('lab rejects %s', v_bad));
  END LOOP;
  UPDATE public.lab_sections SET time_zone = NULL WHERE id = v_lab;
  INSERT INTO fx (k, id) VALUES ('lab', v_lab);

  INSERT INTO public.class_sections (class_id, name) VALUES (v_class, 'Lecture') RETURNING id INTO v_section;
  INSERT INTO fx (k, id) VALUES ('section', v_section);
  PERFORM pg_temp.ok((SELECT time_zone IS NULL FROM public.class_sections WHERE id = v_section),
                     'class section time_zone defaults to NULL');
  PERFORM pg_temp.expect_state(format('UPDATE public.class_sections SET time_zone = %L WHERE id = %s', 'Mars/Olympus', v_section),
                               '22023', 'class section rejects an unknown time zone');
  PERFORM pg_temp.expect_state(
    format($q$INSERT INTO public.class_sections (class_id, name, time_zone) VALUES (%s, 'x', 'EST-ish')$q$, v_class),
    '22023', 'class section rejects an unknown time zone on insert');
  PERFORM pg_temp.expect_state(format('UPDATE public.class_sections SET time_zone = %L WHERE id = %s', 'Factory', v_section),
                               '22023', 'class section rejects Factory');
END $$;

-- ---------------------------------------------------------------------------------------------
-- 3. As users: update_class_section_time_zone is manage_roster only, blank clears, names off the
--    allowlist are rejected, and its search_path does not leak; a roster manager's direct
--    lab_sections write is held to the allowlist too.
-- ---------------------------------------------------------------------------------------------
INSERT INTO fx (k, u, priv, pub)
VALUES ('instructor', gen_random_uuid(), gen_random_uuid(), gen_random_uuid()),
       ('student', gen_random_uuid(), gen_random_uuid(), gen_random_uuid());
INSERT INTO auth.users (id, email)
SELECT u, 'section-tz-' || k || '-' || left(u::text, 8) || '@example.test' FROM fx WHERE u IS NOT NULL;
INSERT INTO public.profiles (id, class_id, is_private_profile, name)
SELECT priv, (SELECT id FROM fx WHERE k = 'class'), true, k FROM fx WHERE u IS NOT NULL
UNION ALL
SELECT pub, (SELECT id FROM fx WHERE k = 'class'), false, k || ' (public)' FROM fx WHERE u IS NOT NULL;
-- Through user_roles, whose trigger fills class_role_id; capability checks see nothing without it.
INSERT INTO public.user_roles (user_id, class_id, role, private_profile_id, public_profile_id)
SELECT u, (SELECT id FROM fx WHERE k = 'class'), k::public.app_role, priv, pub FROM fx WHERE u IS NOT NULL;

SET LOCAL ROLE authenticated;

DO $$
DECLARE
  v_section bigint := (SELECT id FROM fx WHERE k = 'section');
BEGIN
  PERFORM pg_temp.as_user((SELECT u FROM fx WHERE k = 'student'));
  PERFORM pg_temp.expect_state(format('SELECT public.update_class_section_time_zone(%s, %L)', v_section, 'America/Los_Angeles'),
                               'P0001', 'a student cannot set a class section time zone');

  PERFORM pg_temp.as_user((SELECT u FROM fx WHERE k = 'instructor'));
  PERFORM pg_temp.ok(public.update_class_section_time_zone(v_section, 'America/Los_Angeles'),
                     'an instructor can set a class section time zone');
  PERFORM pg_temp.ok((SELECT time_zone FROM public.class_sections WHERE id = v_section) = 'America/Los_Angeles',
                     'the time zone was stored');
  PERFORM pg_temp.expect_state(format('SELECT public.update_class_section_time_zone(%s, %L)', v_section, 'Mars/Olympus'),
                               '22023', 'the RPC rejects an unknown time zone');
  PERFORM pg_temp.ok((SELECT time_zone FROM public.class_sections WHERE id = v_section) = 'America/Los_Angeles',
                     'a rejected update leaves the stored time zone alone');
  PERFORM pg_temp.expect_state(format('SELECT public.update_class_section_time_zone(%s, %L)', v_section, 'Factory'),
                               '22023', 'the RPC rejects Factory, a Postgres zone off the allowlist');
  PERFORM pg_temp.ok(public.update_class_section_time_zone(v_section, '  '), 'blank clears the time zone');
  PERFORM pg_temp.ok((SELECT time_zone IS NULL FROM public.class_sections WHERE id = v_section),
                     'blank stored as NULL (course time zone)');
END $$;

-- The search_path is a function attribute, so it is restored on return.
DO $$
DECLARE
  v_before text := current_setting('search_path');
BEGIN
  PERFORM pg_temp.as_user((SELECT u FROM fx WHERE k = 'instructor'));
  PERFORM public.update_class_section_time_zone((SELECT id FROM fx WHERE k = 'section'), 'Europe/London');
  PERFORM pg_temp.ok(current_setting('search_path') = v_before,
                     format('search_path leaked: was %s, now %s', v_before, current_setting('search_path')));
END $$;

-- A roster manager writing lab_sections directly (RLS "Roster managers can update lab_sections").
DO $$
DECLARE
  v_lab bigint := (SELECT id FROM fx WHERE k = 'lab');
BEGIN
  PERFORM pg_temp.as_user((SELECT u FROM fx WHERE k = 'instructor'));
  UPDATE public.lab_sections SET time_zone = 'Europe/London' WHERE id = v_lab;
  PERFORM pg_temp.ok((SELECT time_zone FROM public.lab_sections WHERE id = v_lab) = 'Europe/London',
                     'an instructor can set an allowed lab time zone directly');
  PERFORM pg_temp.expect_state(format('UPDATE public.lab_sections SET time_zone = %L WHERE id = %s', 'Factory', v_lab),
                               '22023', 'a direct lab_sections write of Factory is rejected');
  PERFORM pg_temp.expect_state(format('UPDATE public.lab_sections SET time_zone = %L WHERE id = %s', 'posix/America/New_York', v_lab),
                               '22023', 'a direct lab_sections write of a posix/ zone is rejected');
END $$;

RESET ROLE;

DO $$ BEGIN
  PERFORM pg_temp.ok((SELECT proconfig @> ARRAY['search_path=pg_catalog, public']
                      FROM pg_proc WHERE oid = 'public.update_class_section_time_zone(bigint, text)'::regprocedure),
                     'update_class_section_time_zone sets search_path as a function attribute');
  PERFORM pg_temp.ok(NOT EXISTS (SELECT 1 FROM pg_proc
                                 WHERE oid = 'public.update_class_section_time_zone(bigint, text)'::regprocedure
                                   AND prosrc ILIKE '%SET LOCAL search_path%'),
                     'update_class_section_time_zone no longer sets search_path in its body');
END $$;

\echo section-time-zones: all checks passed
ROLLBACK;
