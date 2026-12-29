-- Regrade request notification settings (#1015, 20261223160000_help_queue_notification_overrides.sql):
-- regrade_request_notification_setting() is 'all' when not chosen for every combination of Discord
-- on the user and the class, with no row or a NULL one, and a stored choice wins; the dialog RPC
-- (including the default for a linked grader in a class with a Discord server); and who
-- notify_regrade_request_participants() notifies when a comment is added, checked against who can
-- SELECT the regrade request (disabled and demoted staff, a custom staff role and a group
-- submission included).
-- Run against a disposable, fully migrated Supabase database (never production), e.g.
--   docker exec -i supabase_db_pawtograder-platform psql -U postgres -d postgres -v ON_ERROR_STOP=1 \
--     < tests/sql/regrade-request-notifications.sql
-- Everything runs in one transaction and is rolled back. Prints "regrade-request-notifications: all
-- checks passed" at the end; any failed check raises and stops the script.
\set QUIET on
SET client_min_messages = error;
BEGIN;

CREATE FUNCTION pg_temp.ok(c boolean, msg text) RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  IF c IS NOT TRUE THEN RAISE EXCEPTION 'FAIL: %', msg; END IF;
END $$;

CREATE FUNCTION pg_temp.as_user(p_user uuid) RETURNS void LANGUAGE sql AS $$
  SELECT set_config('request.jwt.claims', json_build_object('sub', p_user, 'role', 'authenticated')::text, true);
$$;

-- Users: 1 instructor, 2 grader (the assignee), 3 student (owns the submission), 4 grader,
-- 5 student in the class, not on the submission, 6 grader on a custom staff role, 7 student in the
-- submission's group.
CREATE FUNCTION pg_temp.u(n int) RETURNS uuid LANGUAGE sql IMMUTABLE AS $$
  SELECT ('00000000-0000-4000-8000-0000009954' || lpad(n::text, 2, '0'))::uuid
$$;
CREATE FUNCTION pg_temp.p(n int) RETURNS uuid LANGUAGE sql IMMUTABLE AS $$
  SELECT ('00000000-0000-4000-8000-0000009955' || lpad(n::text, 2, '0'))::uuid
$$;
CREATE FUNCTION pg_temp.setting(n int) RETURNS text LANGUAGE sql STABLE AS $$
  SELECT public.regrade_request_notification_setting(pg_temp.u(n), 995401)::text
$$;

GRANT EXECUTE ON FUNCTION pg_temp.ok(boolean, text) TO authenticated, anon;
GRANT EXECUTE ON FUNCTION pg_temp.as_user(uuid) TO authenticated, anon;
GRANT EXECUTE ON FUNCTION pg_temp.u(int) TO authenticated, anon;

-- ---------------------------------------------------------------------------------------------
-- Fixtures
-- ---------------------------------------------------------------------------------------------
INSERT INTO auth.users (id, email)
SELECT pg_temp.u(n), 'rrn-' || n || '@example.test' FROM generate_series(1, 7) n;

INSERT INTO public.classes (id, name, slug, discord_server_id) VALUES (995401, 'RRN', 'rrn-995401', NULL);

-- Private profile p(n), public profile p(n + 50).
INSERT INTO public.profiles (id, class_id, is_private_profile, name)
SELECT pg_temp.p(n), 995401, true, 'priv' || n FROM generate_series(1, 7) n
UNION ALL
SELECT pg_temp.p(n + 50), 995401, false, 'pub' || n FROM generate_series(1, 7) n;

INSERT INTO public.user_roles (user_id, class_id, role, private_profile_id, public_profile_id) VALUES
  (pg_temp.u(1), 995401, 'instructor', pg_temp.p(1), pg_temp.p(51)),
  (pg_temp.u(2), 995401, 'grader', pg_temp.p(2), pg_temp.p(52)),
  (pg_temp.u(3), 995401, 'student', pg_temp.p(3), pg_temp.p(53)),
  (pg_temp.u(4), 995401, 'grader', pg_temp.p(4), pg_temp.p(54)),
  (pg_temp.u(5), 995401, 'student', pg_temp.p(5), pg_temp.p(55)),
  (pg_temp.u(7), 995401, 'student', pg_temp.p(7), pg_temp.p(57));

-- A custom staff role ("Head TA"): it holds graders only, on top of the default grader role.
INSERT INTO public.class_roles (id, class_id, name) VALUES (995461, 995401, 'RRN Head TA');
INSERT INTO public.user_roles (user_id, class_id, role, private_profile_id, public_profile_id, class_role_id)
VALUES (pg_temp.u(6), 995401, 'grader', pg_temp.p(6), pg_temp.p(56), 995461);
DO $$ BEGIN
  PERFORM pg_temp.ok((SELECT ur.class_role_id = 995461 AND cr.default_for IS NULL
                      FROM public.user_roles ur JOIN public.class_roles cr ON cr.id = ur.class_role_id
                      WHERE ur.user_id = pg_temp.u(6) AND ur.class_id = 995401),
                     'grader 6 sits on the custom role');
END $$;

-- The assignment, submission, rubric check and regrade request only need to exist for the comment
-- trigger and the SELECT policy; their own insert triggers and foreign keys are skipped. (A comment
-- updates the request, which re-checks the request's foreign keys, so each referenced row exists.)
SET LOCAL session_replication_role = replica;
INSERT INTO public.rubric_checks (id, rubric_criteria_id, name, ordinal, is_annotation, points, class_id, assignment_id, rubric_id)
VALUES (995441, 995442, 'RRN check', 0, false, 1, 995401, 995411, 995443);
INSERT INTO public.assignments (id, class_id, title, due_date, group_config, self_review_setting_id)
VALUES (995411, 995401, 'RRN assignment', now() + interval '7 days', 'individual', 995412);
-- A group submission: student 3 submitted for the group, student 7 is the other member.
INSERT INTO public.assignment_groups (id, assignment_id, class_id, name) VALUES (995451, 995411, 995401, 'RRN group');
INSERT INTO public.assignment_groups_members (assignment_group_id, assignment_id, class_id, profile_id, added_by)
VALUES (995451, 995411, 995401, pg_temp.p(3), pg_temp.p(3)), (995451, 995411, 995401, pg_temp.p(7), pg_temp.p(3));
INSERT INTO public.submissions (id, assignment_id, class_id, profile_id, assignment_group_id, run_attempt, run_number)
VALUES (995421, 995411, 995401, pg_temp.p(3), 995451, 1, 1);
INSERT INTO public.submission_regrade_requests (id, assignment_id, class_id, submission_id, assignee, created_by, status, rubric_check_id)
VALUES (995431, 995411, 995401, 995421, pg_temp.p(2), pg_temp.p(3), 'opened', 995441);
SET LOCAL session_replication_role = origin;

-- Earlier comments by the instructor, grader 4 (as a pseudonym) and the custom-role grader make
-- them participants.
INSERT INTO public.submission_regrade_request_comments
  (assignment_id, class_id, submission_id, submission_regrade_request_id, author, comment)
VALUES
  (995411, 995401, 995421, 995431, pg_temp.p(1), 'instructor note'),
  (995411, 995401, 995421, 995431, pg_temp.p(54), 'grader 4 note'),
  (995411, 995401, 995421, 995431, pg_temp.p(6), 'custom role grader note');

-- Who a new comment notifies (by the student, unless another author is given), and who can SELECT
-- the request. Recorded per scenario.
CREATE TEMP TABLE got (scenario text, user_id uuid);
CREATE TEMP TABLE sees (scenario text, user_id uuid, helper boolean, can_select boolean);
GRANT ALL ON got, sees TO authenticated;

CREATE FUNCTION pg_temp.comment_recipients(p_scenario text, p_author uuid DEFAULT pg_temp.p(3)) RETURNS void LANGUAGE plpgsql AS $$
DECLARE v_comment bigint;
BEGIN
  INSERT INTO public.submission_regrade_request_comments
    (assignment_id, class_id, submission_id, submission_regrade_request_id, author, comment)
  VALUES (995411, 995401, 995421, 995431, p_author, 'reply ' || p_scenario)
  RETURNING id INTO v_comment;
  INSERT INTO got
  SELECT p_scenario, n.user_id FROM public.notifications n
  WHERE n.class_id = 995401 AND n.body->>'type' = 'regrade_request' AND (n.body->>'comment_id')::bigint = v_comment;
  INSERT INTO sees (scenario, user_id, helper)
  SELECT p_scenario, pg_temp.u(i), public.user_can_see_regrade_request(pg_temp.u(i), 995431)
  FROM generate_series(1, 7) i;
END $$;

CREATE FUNCTION pg_temp.check_scenario(p_scenario text, p_expected uuid[]) RETURNS void LANGUAGE plpgsql AS $$
DECLARE v_got uuid[];
BEGIN
  SELECT coalesce(array_agg(user_id ORDER BY user_id), '{}') INTO v_got FROM got WHERE scenario = p_scenario;
  PERFORM pg_temp.ok(v_got = (SELECT coalesce(array_agg(x ORDER BY x), '{}') FROM unnest(p_expected) x),
                     p_scenario || ': recipients ' || v_got::text);
  PERFORM pg_temp.ok(NOT EXISTS (SELECT 1 FROM sees WHERE scenario = p_scenario AND helper IS DISTINCT FROM can_select),
                     p_scenario || ': user_can_see_regrade_request matches an authenticated SELECT for every user');
  PERFORM pg_temp.ok(NOT EXISTS (SELECT 1 FROM got g JOIN sees s USING (scenario, user_id)
                                 WHERE g.scenario = p_scenario AND NOT s.can_select),
                     p_scenario || ': every recipient can SELECT the regrade request');
END $$;

-- Fill sees.can_select as each user, under RLS.
CREATE FUNCTION pg_temp.record_selects(p_scenario text) RETURNS void LANGUAGE plpgsql AS $$
DECLARE i int;
BEGIN
  FOR i IN 1..7 LOOP
    PERFORM pg_temp.as_user(pg_temp.u(i));
    UPDATE sees SET can_select = EXISTS (SELECT 1 FROM public.submission_regrade_requests WHERE id = 995431)
    WHERE scenario = p_scenario AND user_id = pg_temp.u(i);
  END LOOP;
END $$;
GRANT EXECUTE ON FUNCTION pg_temp.record_selects(text) TO authenticated;

-- ---------------------------------------------------------------------------------------------
-- The setting: 'all' when not chosen, for every Discord combination (user linked or not, class
-- server or not, no row or a row with NULL); a stored 'none' wins in each. Discord never posts
-- regrade request comments, so the help request rule (none when both have Discord) does not apply.
-- ---------------------------------------------------------------------------------------------
CREATE TEMP TABLE combos (user_linked boolean, class_server boolean, has_row boolean, got text, stored_none text, help text);
DO $$
DECLARE v_linked boolean; v_server boolean; v_row boolean;
BEGIN
  FOREACH v_linked IN ARRAY ARRAY[false, true] LOOP
    FOREACH v_server IN ARRAY ARRAY[false, true] LOOP
      FOREACH v_row IN ARRAY ARRAY[false, true] LOOP
        UPDATE public.users SET discord_id = CASE WHEN v_linked THEN 'discord-rrn-2' END WHERE user_id = pg_temp.u(2);
        UPDATE public.classes SET discord_server_id = CASE WHEN v_server THEN 'guild-rrn' END WHERE id = 995401;
        DELETE FROM public.notification_preferences WHERE class_id = 995401;
        IF v_row THEN
          -- A row saved for another setting: no regrade choice, so NULL.
          INSERT INTO public.notification_preferences (user_id, class_id, discussion_notification)
          VALUES (pg_temp.u(2), 995401, 'digest');
          PERFORM pg_temp.ok((SELECT regrade_request_notification FROM public.notification_preferences
                              WHERE user_id = pg_temp.u(2) AND class_id = 995401) IS NULL,
                             'a new row without a regrade choice stores NULL, not the old column default');
        END IF;
        INSERT INTO combos (user_linked, class_server, has_row, got, help)
        VALUES (v_linked, v_server, v_row, pg_temp.setting(2),
                public.help_request_creation_notification_setting(pg_temp.u(2), 995401, NULL)::text);
        -- A stored none wins.
        INSERT INTO public.notification_preferences (user_id, class_id, regrade_request_notification)
        VALUES (pg_temp.u(2), 995401, 'none')
        ON CONFLICT (user_id, class_id) DO UPDATE SET regrade_request_notification = 'none';
        UPDATE combos SET stored_none = pg_temp.setting(2)
        WHERE user_linked = v_linked AND class_server = v_server AND has_row = v_row;
      END LOOP;
    END LOOP;
  END LOOP;
  PERFORM pg_temp.ok((SELECT count(*) FROM combos) = 8, 'all 8 combinations ran');
  PERFORM pg_temp.ok(NOT EXISTS (SELECT 1 FROM combos WHERE got IS DISTINCT FROM 'all'),
                     'not chosen: all for every combination, got ' ||
                     (SELECT string_agg(format('(linked %s, server %s, row %s) = %s', user_linked, class_server, has_row, got), '; ')
                      FROM combos WHERE got IS DISTINCT FROM 'all'));
  PERFORM pg_temp.ok(NOT EXISTS (SELECT 1 FROM combos WHERE stored_none IS DISTINCT FROM 'none'),
                     'a stored none wins for every combination');
  -- Help requests keep the Discord rule: none only when the user linked Discord and the class has a server.
  PERFORM pg_temp.ok(NOT EXISTS (SELECT 1 FROM combos
                                 WHERE help IS DISTINCT FROM CASE WHEN user_linked AND class_server THEN 'none' ELSE 'all' END),
                     'help request creation keeps the Discord default');
END $$;
-- Leave grader 2 linked, the class with a server and no rows: the case the old default muted.
UPDATE public.users SET discord_id = 'discord-rrn-2' WHERE user_id = pg_temp.u(2);
UPDATE public.classes SET discord_server_id = 'guild-rrn' WHERE id = 995401;
DELETE FROM public.notification_preferences WHERE class_id = 995401;
DO $$ BEGIN
  PERFORM pg_temp.ok(pg_temp.setting(2) = 'all' AND pg_temp.setting(1) = 'all', 'no row: all, Discord linked or not');
END $$;
INSERT INTO public.notification_preferences (user_id, class_id, regrade_request_notification)
VALUES (pg_temp.u(2), 995401, 'all'), (pg_temp.u(1), 995401, 'none');
DO $$ BEGIN
  PERFORM pg_temp.ok(pg_temp.setting(2) = 'all', 'explicit all');
  PERFORM pg_temp.ok(pg_temp.setting(1) = 'none', 'explicit none beats the all default');
END $$;

-- The dialog RPC: the caller's own setting; nobody signed in is refused.
SET LOCAL ROLE authenticated;
DO $$
DECLARE v_state text;
BEGIN
  PERFORM set_config('request.jwt.claims', '{}', true);
  BEGIN
    PERFORM public.get_my_regrade_request_notification_setting(995401);
  EXCEPTION WHEN OTHERS THEN v_state := SQLSTATE;
  END;
  PERFORM pg_temp.ok(v_state = '42501', 'get_my_regrade_request_notification_setting without a user: 42501');
  PERFORM pg_temp.as_user(pg_temp.u(2));
  PERFORM pg_temp.ok(public.get_my_regrade_request_notification_setting(995401) = 'all', 'the dialog shows grader 2''s choice');
  PERFORM pg_temp.as_user(pg_temp.u(4));
  PERFORM pg_temp.ok(public.get_my_regrade_request_notification_setting(995401) = 'all', 'the dialog shows grader 4''s default');
END $$;
RESET ROLE;
-- A grader who linked Discord, in a class with a Discord server, with no row: the dialog shows all.
DELETE FROM public.notification_preferences WHERE user_id = pg_temp.u(2) AND class_id = 995401;
SET LOCAL ROLE authenticated;
DO $$ BEGIN
  PERFORM pg_temp.as_user(pg_temp.u(2));
  PERFORM pg_temp.ok(public.get_my_regrade_request_notification_setting(995401) = 'all',
                     'the dialog shows all for a Discord-linked grader in a class with a Discord server');
END $$;
RESET ROLE;
DO $$ BEGIN
  PERFORM pg_temp.ok(NOT has_function_privilege('authenticated', 'public.regrade_request_notification_setting(uuid, bigint)', 'EXECUTE')
                     AND NOT has_function_privilege('authenticated', 'public.notification_setting_default(uuid, bigint)', 'EXECUTE')
                     AND NOT has_function_privilege('authenticated', 'public.user_can_see_regrade_request(uuid, bigint)', 'EXECUTE'),
                     'the resolvers and the visibility helper are service-role only');
END $$;
DELETE FROM public.notification_preferences WHERE class_id = 995401;

-- ---------------------------------------------------------------------------------------------
-- Who a comment notifies
-- ---------------------------------------------------------------------------------------------
-- a. Class with a Discord server; grader 2 (the assignee) linked Discord and has not chosen: notified
-- (the old default muted them, and Discord does not post the comment).
DO $$ BEGIN PERFORM pg_temp.comment_recipients('a'); END $$;
SET LOCAL ROLE authenticated;
DO $$ BEGIN PERFORM pg_temp.record_selects('a'); END $$;
RESET ROLE;
-- The custom-role grader and the group member are notified like the default grader and the owner.
DO $$ BEGIN PERFORM pg_temp.check_scenario('a', ARRAY[pg_temp.u(1), pg_temp.u(2), pg_temp.u(4), pg_temp.u(6), pg_temp.u(7)]); END $$;

-- b. The class has no Discord server: the same recipients.
UPDATE public.classes SET discord_server_id = NULL WHERE id = 995401;
DO $$ BEGIN PERFORM pg_temp.comment_recipients('b'); END $$;
SET LOCAL ROLE authenticated;
DO $$ BEGIN PERFORM pg_temp.record_selects('b'); END $$;
RESET ROLE;
DO $$ BEGIN PERFORM pg_temp.check_scenario('b', ARRAY[pg_temp.u(1), pg_temp.u(2), pg_temp.u(4), pg_temp.u(6), pg_temp.u(7)]); END $$;
UPDATE public.classes SET discord_server_id = 'guild-rrn' WHERE id = 995401;

-- c. Explicit choices: grader 2 chose all (despite Discord), the instructor chose none.
INSERT INTO public.notification_preferences (user_id, class_id, regrade_request_notification)
VALUES (pg_temp.u(2), 995401, 'all'), (pg_temp.u(1), 995401, 'none');
DO $$ BEGIN PERFORM pg_temp.comment_recipients('c'); END $$;
SET LOCAL ROLE authenticated;
DO $$ BEGIN PERFORM pg_temp.record_selects('c'); END $$;
RESET ROLE;
DO $$ BEGIN PERFORM pg_temp.check_scenario('c', ARRAY[pg_temp.u(2), pg_temp.u(4), pg_temp.u(6), pg_temp.u(7)]); END $$;

-- d. Grader 4 is disabled in the class: no longer notified (they cannot open the request).
UPDATE public.user_roles SET disabled = true WHERE user_id = pg_temp.u(4) AND class_id = 995401;
DO $$ BEGIN PERFORM pg_temp.comment_recipients('d'); END $$;
SET LOCAL ROLE authenticated;
DO $$ BEGIN PERFORM pg_temp.record_selects('d'); END $$;
RESET ROLE;
DO $$ BEGIN PERFORM pg_temp.check_scenario('d', ARRAY[pg_temp.u(2), pg_temp.u(6), pg_temp.u(7)]); END $$;

-- e. Grader 4 is enabled again but demoted to student: a student not on the submission cannot open
-- the request, so a past comment no longer makes them a recipient.
UPDATE public.user_roles SET disabled = false, role = 'student' WHERE user_id = pg_temp.u(4) AND class_id = 995401;
DO $$ BEGIN PERFORM pg_temp.comment_recipients('e'); END $$;
SET LOCAL ROLE authenticated;
DO $$ BEGIN PERFORM pg_temp.record_selects('e'); END $$;
RESET ROLE;
DO $$ BEGIN PERFORM pg_temp.check_scenario('e', ARRAY[pg_temp.u(2), pg_temp.u(6), pg_temp.u(7)]); END $$;

-- f. A staff reply (grader 2, as a pseudonym) notifies the students on the group submission and the
-- custom-role grader; the instructor chose none, and the demoted grader cannot see the request.
DO $$ BEGIN PERFORM pg_temp.comment_recipients('f', pg_temp.p(52)); END $$;
SET LOCAL ROLE authenticated;
DO $$ BEGIN PERFORM pg_temp.record_selects('f'); END $$;
RESET ROLE;
DO $$ BEGIN PERFORM pg_temp.check_scenario('f', ARRAY[pg_temp.u(3), pg_temp.u(6), pg_temp.u(7)]); END $$;

-- g. The custom-role grader is disabled: no longer notified (they cannot open the request).
UPDATE public.user_roles SET disabled = true WHERE user_id = pg_temp.u(6) AND class_id = 995401;
DO $$ BEGIN PERFORM pg_temp.comment_recipients('g'); END $$;
SET LOCAL ROLE authenticated;
DO $$ BEGIN PERFORM pg_temp.record_selects('g'); END $$;
RESET ROLE;
DO $$ BEGIN PERFORM pg_temp.check_scenario('g', ARRAY[pg_temp.u(2), pg_temp.u(7)]); END $$;

\echo regrade-request-notifications: all checks passed
ROLLBACK;
