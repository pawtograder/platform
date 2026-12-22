-- Per-queue help request creation notification overrides (#1015,
-- 20261222145000_help_queue_notification_overrides.sql): the effective-setting rule for every
-- combination of override and class-wide preference, the only_active_queue check, who
-- create_help_request_notification() notifies (on creation, and which watchers get later updates),
-- the digest's batch function, the write RPC's authorization, RLS, one preferences row per user and
-- class, and the cascade when a queue is deleted.
-- Run against a disposable, fully migrated Supabase database (never production), e.g.
--   docker exec -i supabase_db_pawtograder-platform psql -U postgres -d postgres -v ON_ERROR_STOP=1 \
--     < tests/sql/help-queue-notification-overrides.sql
-- Everything runs in one transaction and is rolled back. Prints "help-queue-notification-overrides:
-- all checks passed" at the end; any failed check raises and stops the script.
\set QUIET on
SET client_min_messages = error;
BEGIN;

CREATE FUNCTION pg_temp.ok(c boolean, msg text) RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  IF c IS NOT TRUE THEN RAISE EXCEPTION 'FAIL: %', msg; END IF;
END $$;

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

CREATE FUNCTION pg_temp.as_user(p_user uuid) RETURNS void LANGUAGE sql AS $$
  SELECT set_config('request.jwt.claims', json_build_object('sub', p_user, 'role', 'authenticated')::text, true);
$$;

-- Users: 1 instructor, 2 grader (Discord linked), 3 student, 4 instructor of another class,
-- 5 instructor with no preferences row at all, 6 and 7 students.
CREATE FUNCTION pg_temp.u(n int) RETURNS uuid LANGUAGE sql IMMUTABLE AS $$
  SELECT ('00000000-0000-4000-8000-0000009951' || lpad(n::text, 2, '0'))::uuid
$$;
CREATE FUNCTION pg_temp.p(n int) RETURNS uuid LANGUAGE sql IMMUTABLE AS $$
  SELECT ('00000000-0000-4000-8000-0000009952' || lpad(n::text, 2, '0'))::uuid
$$;

-- Who create_help_request_notification() notifies for a help request in p_queue.
CREATE FUNCTION pg_temp.recipients(p_queue bigint) RETURNS uuid[] LANGUAGE plpgsql AS $$
DECLARE v_before bigint; v_out uuid[];
BEGIN
  SELECT coalesce(max(id), 0) INTO v_before FROM public.notifications;
  PERFORM public.create_help_request_notification(
    995101, 'help_request', 0, p_queue, 'q', NULL, 'Student', p_action => 'created');
  SELECT coalesce(array_agg(user_id ORDER BY user_id), '{}') INTO v_out
  FROM public.notifications WHERE id > v_before AND class_id = 995101;
  RETURN v_out;
END $$;

GRANT EXECUTE ON FUNCTION pg_temp.ok(boolean, text) TO authenticated, anon;
GRANT EXECUTE ON FUNCTION pg_temp.expect_state(text, text, text) TO authenticated, anon;
GRANT EXECUTE ON FUNCTION pg_temp.as_user(uuid) TO authenticated, anon;
GRANT EXECUTE ON FUNCTION pg_temp.u(int) TO authenticated, anon;

-- ---------------------------------------------------------------------------------------------
-- Fixtures
-- ---------------------------------------------------------------------------------------------
INSERT INTO auth.users (id, email)
SELECT pg_temp.u(n), 'hqno-' || n || '@example.test' FROM generate_series(1, 7) n;
UPDATE public.users SET discord_id = 'discord-hqno-2' WHERE user_id = pg_temp.u(2);

-- 995101 has a Discord server; 995102 does not.
INSERT INTO public.classes (id, name, slug, discord_server_id) VALUES
  (995101, 'HQNO', 'hqno-995101', 'guild-hqno-995101'),
  (995102, 'HQNO other', 'hqno-995102', NULL);

-- Private profile p(n), public profile p(n + 50).
INSERT INTO public.profiles (id, class_id, is_private_profile, name)
SELECT pg_temp.p(n), CASE WHEN n = 4 THEN 995102 ELSE 995101 END, true, 'priv' || n FROM generate_series(1, 7) n
UNION ALL
SELECT pg_temp.p(n + 50), CASE WHEN n = 4 THEN 995102 ELSE 995101 END, false, 'pub' || n FROM generate_series(1, 7) n;

INSERT INTO public.user_roles (user_id, class_id, role, private_profile_id, public_profile_id) VALUES
  (pg_temp.u(1), 995101, 'instructor', pg_temp.p(1), pg_temp.p(51)),
  (pg_temp.u(2), 995101, 'grader', pg_temp.p(2), pg_temp.p(52)),
  (pg_temp.u(3), 995101, 'student', pg_temp.p(3), pg_temp.p(53)),
  (pg_temp.u(4), 995102, 'instructor', pg_temp.p(4), pg_temp.p(54)),
  (pg_temp.u(5), 995101, 'instructor', pg_temp.p(5), pg_temp.p(55)),
  (pg_temp.u(6), 995101, 'student', pg_temp.p(6), pg_temp.p(56)),
  (pg_temp.u(7), 995101, 'student', pg_temp.p(7), pg_temp.p(57));

INSERT INTO public.help_queues (id, class_id, name, description, depth, ordinal) VALUES
  (995111, 995101, 'Lab queue', '', 0, 0),
  (995112, 995101, 'Instructor OH', '', 0, 1),
  (995113, 995102, 'Other class queue', '', 0, 0);

-- ---------------------------------------------------------------------------------------------
-- Defaults (no override, no class-wide preference)
-- ---------------------------------------------------------------------------------------------
DO $$ BEGIN
  PERFORM pg_temp.ok(public.help_request_creation_notification_setting(pg_temp.u(1), 995101, 995111) = 'all',
                     'default without Discord is all');
  PERFORM pg_temp.ok(public.help_request_creation_notification_setting(pg_temp.u(2), 995101, 995111) = 'none',
                     'default with Discord linked, in a class with a Discord server, is none');
  PERFORM pg_temp.ok(pg_temp.recipients(995111) = ARRAY[pg_temp.u(1), pg_temp.u(5)],
                     'defaults: the two instructors without Discord are notified, the Discord grader and the student are not');
END $$;

-- users.discord_id is global: grader 2 may have linked Discord for another course. In a class with
-- no Discord server, Discord carries nothing, so the default is all.
UPDATE public.classes SET discord_server_id = NULL WHERE id = 995101;
DO $$ BEGIN
  PERFORM pg_temp.ok(public.help_request_creation_notification_setting(pg_temp.u(2), 995101, 995111) = 'all',
                     'Discord linked, but the class has no Discord server: default is all');
  PERFORM pg_temp.ok(pg_temp.u(2) = ANY (pg_temp.recipients(995111)),
                     'Discord linked, class without a Discord server: notified on creation');
  PERFORM pg_temp.ok((SELECT b.notify FROM public.should_notify_help_request_creation_batch(
                        ARRAY[pg_temp.u(2)], ARRAY[995101::bigint], ARRAY[995111::bigint]) b),
                     'Discord linked, class without a Discord server: the digest keeps the item');
END $$;
SET LOCAL ROLE authenticated;
DO $$ BEGIN
  PERFORM pg_temp.as_user(pg_temp.u(2));
  PERFORM pg_temp.ok(public.get_my_help_request_creation_notification_setting(995101) = 'all',
                     'Discord linked, class without a Discord server: the dialog shows all');
END $$;
RESET ROLE;
UPDATE public.classes SET discord_server_id = 'guild-hqno-995101' WHERE id = 995101;

-- A preferences row without a help request choice (NULL) follows the default too.
INSERT INTO public.notification_preferences (user_id, class_id, discussion_notification)
VALUES (pg_temp.u(2), 995101, 'digest');
DO $$ BEGIN
  PERFORM pg_temp.ok((SELECT help_request_creation_notification FROM public.notification_preferences
                      WHERE user_id = pg_temp.u(2) AND class_id = 995101) IS NULL,
                     'a row saved without a help request choice stores NULL');
  PERFORM pg_temp.ok(public.help_request_creation_notification_setting(pg_temp.u(2), 995101, 995111) = 'none',
                     'NULL follows the default (Discord linked, class with a Discord server: none)');
  UPDATE public.classes SET discord_server_id = NULL WHERE id = 995101;
  PERFORM pg_temp.ok(public.help_request_creation_notification_setting(pg_temp.u(2), 995101, 995111) = 'all',
                     'NULL keeps following the default when it changes (no Discord server: all)');
  UPDATE public.classes SET discord_server_id = 'guild-hqno-995101' WHERE id = 995101;
END $$;
DELETE FROM public.notification_preferences WHERE user_id = pg_temp.u(2) AND class_id = 995101;

-- ---------------------------------------------------------------------------------------------
-- The write RPC: authorization
-- ---------------------------------------------------------------------------------------------
SET LOCAL ROLE authenticated;

DO $$ BEGIN
  PERFORM set_config('request.jwt.claims', '{"role":"authenticated"}', true);
  PERFORM pg_temp.expect_state($q$SELECT public.set_help_queue_notification_override(995111, 'none')$q$, '42501',
                               'no auth.uid() is refused');
  PERFORM pg_temp.as_user(pg_temp.u(3));
  PERFORM pg_temp.expect_state($q$SELECT public.set_help_queue_notification_override(995111, 'none')$q$, '42501',
                               'a student is refused');
  PERFORM pg_temp.as_user(pg_temp.u(4));
  PERFORM pg_temp.expect_state($q$SELECT public.set_help_queue_notification_override(995111, 'none')$q$, '42501',
                               'staff of another class are refused');
  PERFORM pg_temp.as_user(pg_temp.u(1));
  PERFORM pg_temp.expect_state($q$SELECT public.set_help_queue_notification_override(-1, 'none')$q$, '42501',
                               'a missing queue is refused like a foreign one');
  PERFORM pg_temp.expect_state($q$INSERT INTO public.help_queue_notification_overrides (user_id, class_id, help_queue_id, setting) VALUES (pg_temp.u(1), 995101, 995111, 'none')$q$,
                               '42501', 'no direct INSERT');
  PERFORM pg_temp.expect_state($q$SELECT public.help_request_creation_notification_setting(pg_temp.u(1), 995101, 995111)$q$,
                               '42501', 'authenticated cannot call the setting function');
  PERFORM pg_temp.expect_state($q$SELECT * FROM public.should_notify_help_request_creation_batch(ARRAY[pg_temp.u(1)], ARRAY[995101::bigint], ARRAY[995111::bigint])$q$,
                               '42501', 'authenticated cannot call the batch function');
END $$;

-- ---------------------------------------------------------------------------------------------
-- The four override x class-wide preference combinations, for instructor 1 on the Lab queue
-- ---------------------------------------------------------------------------------------------
RESET ROLE;

-- Class-wide 'all', no override -> all (Lab and Instructor OH both notify).
INSERT INTO public.notification_preferences (user_id, class_id, help_request_creation_notification)
VALUES (pg_temp.u(1), 995101, 'all');
DO $$ BEGIN
  PERFORM pg_temp.ok(public.help_request_creation_notification_setting(pg_temp.u(1), 995101, 995111) = 'all',
                     'class all + no override = all');
  PERFORM pg_temp.ok(pg_temp.u(1) = ANY (pg_temp.recipients(995111)), 'class all + no override: notified');
END $$;

-- Class-wide 'all', override 'none' on Lab -> Lab silent, Instructor OH still notifies.
SET LOCAL ROLE authenticated;
DO $$ BEGIN
  PERFORM pg_temp.as_user(pg_temp.u(1));
  PERFORM public.set_help_queue_notification_override(995111, 'none');
END $$;
RESET ROLE;
DO $$ BEGIN
  PERFORM pg_temp.ok((SELECT class_id FROM public.help_queue_notification_overrides
                      WHERE user_id = pg_temp.u(1) AND help_queue_id = 995111) = 995101,
                     'the override takes the queue''s class');
  PERFORM pg_temp.ok(public.help_request_creation_notification_setting(pg_temp.u(1), 995101, 995111) = 'none',
                     'class all + override none = none');
  PERFORM pg_temp.ok(NOT (pg_temp.u(1) = ANY (pg_temp.recipients(995111))), 'class all + override none: not notified on Lab');
  PERFORM pg_temp.ok(pg_temp.u(1) = ANY (pg_temp.recipients(995112)), 'class all + override none: still notified on the other queue');
END $$;

-- Class-wide 'none', override 'all' on Lab -> Lab notifies, Instructor OH silent.
UPDATE public.notification_preferences SET help_request_creation_notification = 'none', updated_at = now()
WHERE user_id = pg_temp.u(1) AND class_id = 995101;
SET LOCAL ROLE authenticated;
DO $$ BEGIN
  PERFORM pg_temp.as_user(pg_temp.u(1));
  PERFORM public.set_help_queue_notification_override(995111, 'all');
END $$;
RESET ROLE;
DO $$ BEGIN
  PERFORM pg_temp.ok((SELECT count(*) FROM public.help_queue_notification_overrides WHERE user_id = pg_temp.u(1)) = 1,
                     'setting again updates the one row');
  PERFORM pg_temp.ok(public.help_request_creation_notification_setting(pg_temp.u(1), 995101, 995111) = 'all',
                     'class none + override all = all');
  PERFORM pg_temp.ok(pg_temp.u(1) = ANY (pg_temp.recipients(995111)), 'class none + override all: notified on Lab');
  PERFORM pg_temp.ok(NOT (pg_temp.u(1) = ANY (pg_temp.recipients(995112))), 'class none + override all: not notified on the other queue');
END $$;

-- Class-wide 'none', override removed (NULL) -> none everywhere.
SET LOCAL ROLE authenticated;
DO $$ BEGIN
  PERFORM pg_temp.as_user(pg_temp.u(1));
  PERFORM public.set_help_queue_notification_override(995111, NULL);
  PERFORM pg_temp.ok((SELECT count(*) FROM public.help_queue_notification_overrides) = 0,
                     'a NULL setting removes the override');
END $$;
RESET ROLE;
DO $$ BEGIN
  PERFORM pg_temp.ok(public.help_request_creation_notification_setting(pg_temp.u(1), 995101, 995111) = 'none',
                     'class none + no override = none');
  PERFORM pg_temp.ok(NOT (pg_temp.u(1) = ANY (pg_temp.recipients(995111))), 'class none + no override: not notified');
END $$;

-- An override also replaces the Discord default: grader 2 has no preferences row.
SET LOCAL ROLE authenticated;
DO $$ BEGIN
  PERFORM pg_temp.as_user(pg_temp.u(2));
  PERFORM public.set_help_queue_notification_override(995112, 'all');
END $$;
RESET ROLE;
DO $$ BEGIN
  PERFORM pg_temp.ok(pg_temp.u(2) = ANY (pg_temp.recipients(995112)), 'Discord default none + override all: notified');
  PERFORM pg_temp.ok(NOT (pg_temp.u(2) = ANY (pg_temp.recipients(995111))), 'Discord default none elsewhere: not notified');
END $$;

-- A disabled grader is not notified even with an 'all' override, by either path.
UPDATE public.user_roles SET disabled = true WHERE user_id = pg_temp.u(2) AND class_id = 995101;
DO $$ BEGIN
  PERFORM pg_temp.ok(NOT (pg_temp.u(2) = ANY (pg_temp.recipients(995112))), 'disabled grader with override all: not notified');
  PERFORM pg_temp.ok(NOT (SELECT b.notify FROM public.should_notify_help_request_creation_batch(
                            ARRAY[pg_temp.u(2)], ARRAY[995101::bigint], ARRAY[995112::bigint]) b),
                     'disabled grader with override all: the digest drops the item');
END $$;
UPDATE public.user_roles SET disabled = false WHERE user_id = pg_temp.u(2) AND class_id = 995101;

-- ---------------------------------------------------------------------------------------------
-- only_active_queue as an override
-- ---------------------------------------------------------------------------------------------
SET LOCAL ROLE authenticated;
DO $$ BEGIN
  PERFORM pg_temp.as_user(pg_temp.u(5));
  PERFORM public.set_help_queue_notification_override(995111, 'only_active_queue');
END $$;
RESET ROLE;
DO $$ BEGIN
  PERFORM pg_temp.ok(NOT (pg_temp.u(5) = ANY (pg_temp.recipients(995111))), 'only_active_queue, not working: not notified');
  INSERT INTO public.help_queue_assignments (help_queue_id, class_id, ta_profile_id) VALUES (995111, 995101, pg_temp.p(5));
  PERFORM pg_temp.ok(pg_temp.u(5) = ANY (pg_temp.recipients(995111)), 'only_active_queue, working this queue: notified');
  PERFORM pg_temp.ok(pg_temp.u(5) = ANY (pg_temp.recipients(995112)), 'no override on the other queue: class default all');
END $$;

-- ---------------------------------------------------------------------------------------------
-- The digest's batch function agrees with the recipients above
-- ---------------------------------------------------------------------------------------------
DO $$
DECLARE v jsonb;
BEGIN
  SELECT jsonb_object_agg(b.user_id::text || '|' || b.class_id || '|' || b.help_queue_id, b.notify) INTO v
  FROM public.should_notify_help_request_creation_batch(
    ARRAY[pg_temp.u(1), pg_temp.u(1), pg_temp.u(2), pg_temp.u(2), pg_temp.u(5), pg_temp.u(5), pg_temp.u(5), pg_temp.u(5)],
    ARRAY[995101, 995101, 995101, 995101, 995101, 995101, 995101, 995102]::bigint[],
    ARRAY[995111, 995112, 995111, 995112, 995111, 995112, -1, 995112]::bigint[]) b;
  PERFORM pg_temp.ok(v = jsonb_build_object(
    pg_temp.u(1) || '|995101|995111', false, pg_temp.u(1) || '|995101|995112', false,
    pg_temp.u(2) || '|995101|995111', false, pg_temp.u(2) || '|995101|995112', true,
    pg_temp.u(5) || '|995101|995111', true, pg_temp.u(5) || '|995101|995112', true),
    'batch decisions match create_help_request_notification; a missing queue, and a queue that is not in '
    'the notification''s class, are left out: ' || v::text);
END $$;

-- ---------------------------------------------------------------------------------------------
-- get_my_help_request_creation_notification_setting: the class-wide value the dialog shows
-- ---------------------------------------------------------------------------------------------
SET LOCAL ROLE authenticated;
DO $$ BEGIN
  PERFORM set_config('request.jwt.claims', '{"role":"authenticated"}', true);
  PERFORM pg_temp.expect_state($q$SELECT public.get_my_help_request_creation_notification_setting(995101)$q$, '42501',
                               'no auth.uid() is refused');
  PERFORM pg_temp.as_user(pg_temp.u(2));
  PERFORM pg_temp.ok(public.get_my_help_request_creation_notification_setting(995101) = 'none',
                     'Discord-linked grader with no preferences row: none, not all');
  PERFORM pg_temp.as_user(pg_temp.u(5));
  PERFORM pg_temp.ok(public.get_my_help_request_creation_notification_setting(995101) = 'all',
                     'no Discord and no preferences row: all, and the Lab queue override does not leak into it');
  PERFORM pg_temp.as_user(pg_temp.u(1));
  PERFORM pg_temp.ok(public.get_my_help_request_creation_notification_setting(995101) = 'none',
                     'a saved row wins over the default');
END $$;
RESET ROLE;

-- One preferences row per user and class, saved as the dialog saves it: an upsert on
-- (user_id, class_id) that writes only the changed columns.
DO $$ BEGIN
  PERFORM pg_temp.expect_state($q$INSERT INTO public.notification_preferences (user_id, class_id, help_request_creation_notification) VALUES (pg_temp.u(1), 995101, 'only_active_queue')$q$,
                               '23505', 'a second row for the same user and class is refused');
END $$;
SET LOCAL ROLE authenticated;
DO $$ BEGIN
  PERFORM pg_temp.as_user(pg_temp.u(1));
  INSERT INTO public.notification_preferences (user_id, class_id, discussion_notification)
  VALUES (pg_temp.u(1), 995101, 'digest')
  ON CONFLICT (user_id, class_id) DO UPDATE SET discussion_notification = EXCLUDED.discussion_notification;
  PERFORM pg_temp.ok((SELECT help_request_creation_notification::text || '/' || discussion_notification::text
                      FROM public.notification_preferences WHERE user_id = pg_temp.u(1) AND class_id = 995101) = 'none/digest',
                     'the upsert merged the changed field and kept the help request setting another save stored');
END $$;
RESET ROLE;

-- ---------------------------------------------------------------------------------------------
-- Watchers of a private request get later updates only while they can still see it
-- ---------------------------------------------------------------------------------------------
-- A private request created by student 3 with student 7 as a member. Watchers: instructor 1 and
-- grader 2 (staff), students 3 and 7 (on the request), student 6 (not on it).
CREATE FUNCTION pg_temp.watcher_recipients(p_request bigint) RETURNS uuid[] LANGUAGE plpgsql AS $$
DECLARE v_before bigint; v_out uuid[];
BEGIN
  SELECT coalesce(max(id), 0) INTO v_before FROM public.notifications;
  PERFORM public.create_help_request_notification(
    995101, 'help_request', p_request, 995112, 'Instructor OH', pg_temp.p(3), 'Student', p_status => 'in_progress',
    p_is_private => true, p_action => 'status_changed');
  SELECT coalesce(array_agg(user_id ORDER BY user_id), '{}') INTO v_out
  FROM public.notifications WHERE id > v_before AND class_id = 995101;
  RETURN v_out;
END $$;

DO $$
DECLARE v_request bigint; v_got uuid[];
BEGIN
  INSERT INTO public.help_requests (class_id, help_queue, request, is_private, created_by)
  VALUES (995101, 995112, 'private question', true, pg_temp.p(3))
  RETURNING id INTO v_request;
  INSERT INTO public.help_request_students (help_request_id, profile_id, class_id)
  VALUES (v_request, pg_temp.p(3), 995101), (v_request, pg_temp.p(7), 995101)
  ON CONFLICT DO NOTHING;
  INSERT INTO public.help_request_watchers (user_id, help_request_id, class_id, enabled)
  SELECT pg_temp.u(n), v_request, 995101, true FROM unnest(ARRAY[1, 2, 3, 6, 7]) n
  ON CONFLICT (user_id, help_request_id) DO UPDATE SET enabled = true;

  v_got := pg_temp.watcher_recipients(v_request);
  PERFORM pg_temp.ok(v_got = ARRAY[pg_temp.u(1), pg_temp.u(2), pg_temp.u(3), pg_temp.u(7)],
                     'staff watchers and the students on the request are notified; a student not on it is not: '
                     || v_got::text);

  UPDATE public.user_roles SET disabled = true WHERE user_id = pg_temp.u(2) AND class_id = 995101;
  PERFORM pg_temp.ok(NOT (pg_temp.u(2) = ANY (pg_temp.watcher_recipients(v_request))),
                     'a disabled grader watching the private request is not notified');
  UPDATE public.user_roles SET disabled = false, role = 'student' WHERE user_id = pg_temp.u(2) AND class_id = 995101;
  PERFORM pg_temp.ok(NOT (pg_temp.u(2) = ANY (pg_temp.watcher_recipients(v_request))),
                     'a grader demoted to student, not on the private request, is not notified');
  UPDATE public.user_roles SET role = 'grader' WHERE user_id = pg_temp.u(2) AND class_id = 995101;

  UPDATE public.user_roles SET disabled = true WHERE user_id = pg_temp.u(7) AND class_id = 995101;
  PERFORM pg_temp.ok(NOT (pg_temp.u(7) = ANY (pg_temp.watcher_recipients(v_request))),
                     'a disabled student member is not notified');
  UPDATE public.user_roles SET disabled = false WHERE user_id = pg_temp.u(7) AND class_id = 995101;

  UPDATE public.help_requests SET is_private = false WHERE id = v_request;
  PERFORM pg_temp.ok(pg_temp.u(6) = ANY (pg_temp.watcher_recipients(v_request)),
                     'once the request is public, a student of the class watching it is notified');
END $$;

-- ---------------------------------------------------------------------------------------------
-- RLS: each staff member reads only their own overrides
-- ---------------------------------------------------------------------------------------------
SET LOCAL ROLE authenticated;
DO $$ BEGIN
  PERFORM pg_temp.as_user(pg_temp.u(2));
  PERFORM pg_temp.ok((SELECT array_agg(help_queue_id) FROM public.help_queue_notification_overrides) = ARRAY[995112::bigint],
                     'grader 2 sees only their own override');
  PERFORM pg_temp.as_user(pg_temp.u(1));
  PERFORM pg_temp.ok((SELECT count(*) FROM public.help_queue_notification_overrides) = 0,
                     'instructor 1 does not see other staff''s overrides');
  PERFORM pg_temp.as_user(pg_temp.u(3));
  PERFORM pg_temp.ok((SELECT count(*) FROM public.help_queue_notification_overrides) = 0, 'a student sees none');
END $$;
RESET ROLE;

-- A staff member who loses the staff role keeps the row but can no longer read it.
UPDATE public.user_roles SET role = 'student' WHERE user_id = pg_temp.u(2) AND class_id = 995101;
SET LOCAL ROLE authenticated;
DO $$ BEGIN
  PERFORM pg_temp.as_user(pg_temp.u(2));
  PERFORM pg_temp.ok((SELECT count(*) FROM public.help_queue_notification_overrides) = 0,
                     'a demoted grader no longer reads their override');
  PERFORM pg_temp.expect_state($q$SELECT public.set_help_queue_notification_override(995112, 'none')$q$, '42501',
                               'a demoted grader cannot write');
END $$;
RESET ROLE;
DO $$ BEGIN
  PERFORM pg_temp.ok(NOT (pg_temp.u(2) = ANY (pg_temp.recipients(995112))), 'a demoted grader with override all: not notified');
  PERFORM pg_temp.ok(NOT (SELECT b.notify FROM public.should_notify_help_request_creation_batch(
                            ARRAY[pg_temp.u(2)], ARRAY[995101::bigint], ARRAY[995112::bigint]) b),
                     'a demoted grader with override all: the digest drops the item');
END $$;

-- ---------------------------------------------------------------------------------------------
-- Deleting a queue deletes its overrides
-- ---------------------------------------------------------------------------------------------
DO $$ BEGIN
  PERFORM pg_temp.ok((SELECT count(*) FROM public.help_queue_notification_overrides WHERE help_queue_id = 995111) = 1,
                     'precondition: one override on the Lab queue');
  DELETE FROM public.help_queue_assignments WHERE help_queue_id = 995111;
  DELETE FROM public.help_queues WHERE id = 995111;
  PERFORM pg_temp.ok((SELECT count(*) FROM public.help_queue_notification_overrides WHERE help_queue_id = 995111) = 0,
                     'deleting the queue deleted its override');
  PERFORM pg_temp.ok((SELECT count(*) FROM public.help_queue_notification_overrides WHERE help_queue_id = 995112) = 1,
                     'overrides on other queues remain');
END $$;

\echo help-queue-notification-overrides: all checks passed
ROLLBACK;
