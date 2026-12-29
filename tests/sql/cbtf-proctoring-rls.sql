-- CBTF proctoring RBAC / RLS checks (20261220120000_cbtf_proctoring.sql).
-- Run against a disposable, fully migrated Supabase database (never production), e.g.
--   docker exec -i supabase_db_pawtograder-platform psql -U postgres -d postgres -v ON_ERROR_STOP=1 \
--     < tests/sql/cbtf-proctoring-rls.sql
-- Everything runs in one transaction and is rolled back. Prints "cbtf-proctoring-rls: all checks
-- passed" at the end; any failed check raises and stops the script.
\set QUIET on
SET client_min_messages = error;
BEGIN;
DO $$ BEGIN PERFORM set_config('request.jwt.claims', '{"role":"service_role"}', true); END $$;

-- ---------------------------------------------------------------------------------------------
-- Helpers (granted to the client roles because migrations revoke EXECUTE from PUBLIC by default)
-- ---------------------------------------------------------------------------------------------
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

-- Runs a DML statement and returns how many rows it changed.
CREATE FUNCTION pg_temp.affected(p_sql text) RETURNS bigint LANGUAGE plpgsql AS $$
DECLARE n bigint;
BEGIN
  EXECUTE p_sql;
  GET DIAGNOSTICS n = ROW_COUNT;
  RETURN n;
END $$;

-- Switches the JWT identity; pair with SET LOCAL ROLE authenticated.
CREATE FUNCTION pg_temp.as_user(p_user uuid) RETURNS void LANGUAGE sql AS $$
  SELECT set_config('request.jwt.claims', json_build_object('sub', p_user, 'role', 'authenticated')::text, true);
$$;

-- Simulates Realtime's join check: with realtime.topic set to the channel, can the caller read a
-- message on it? (Realtime sets realtime.topic per join; fixture triggers that call realtime.send
-- leave it set to some other channel, so always set it explicitly.)
CREATE FUNCTION pg_temp.can_join(p_topic text) RETURNS boolean LANGUAGE plpgsql AS $$
DECLARE v boolean;
BEGIN
  PERFORM set_config('realtime.topic', p_topic, true);
  SELECT EXISTS (SELECT 1 FROM realtime.messages m WHERE m.topic = p_topic) INTO v;
  PERFORM set_config('realtime.topic', '', true);
  RETURN v;
END $$;

-- Fixed ids used below.
CREATE FUNCTION pg_temp.u(p_name text) RETURNS uuid LANGUAGE sql IMMUTABLE AS $$
  SELECT ('00000000-0000-4000-8000-' || lpad(
    CASE p_name
      WHEN 'admin' THEN '1' WHEN 'ca_a' THEN '2' WHEN 'ca_a2' THEN '3' WHEN 'proc_a' THEN '4'
      WHEN 'proc_a2' THEN '5' WHEN 'ca_b' THEN '6' WHEN 'proc_b' THEN '7' WHEN 'student' THEN '8'
      WHEN 'instructor' THEN '9' WHEN 'newbie' THEN '10' WHEN 'proc_a_off' THEN '11' WHEN 'newbie2' THEN '12'
      WHEN 'gone' THEN '13'
    END, 12, '0'))::uuid
$$;

GRANT EXECUTE ON FUNCTION pg_temp.ok(boolean, text) TO authenticated, anon;
GRANT EXECUTE ON FUNCTION pg_temp.expect_state(text, text, text) TO authenticated, anon;
GRANT EXECUTE ON FUNCTION pg_temp.affected(text) TO authenticated, anon;
GRANT EXECUTE ON FUNCTION pg_temp.as_user(uuid) TO authenticated, anon;
GRANT EXECUTE ON FUNCTION pg_temp.u(text) TO authenticated, anon;
GRANT EXECUTE ON FUNCTION pg_temp.can_join(text) TO authenticated, anon;

-- ---------------------------------------------------------------------------------------------
-- Fixtures
-- ---------------------------------------------------------------------------------------------
INSERT INTO auth.users (id, email)
SELECT pg_temp.u(n), 'cbtf-' || n || '@example.test'
FROM unnest(ARRAY['admin', 'ca_a', 'ca_a2', 'proc_a', 'proc_a2', 'ca_b', 'proc_b', 'student', 'instructor',
                  'newbie', 'proc_a_off', 'newbie2']) n;
-- A former proctor whose account is deleted below. Created in public.users only, so no sign-up
-- trigger gives it course rows that would have to be removed first.
INSERT INTO public.users (user_id, email, name) VALUES (pg_temp.u('gone'), 'cbtf-gone@example.test', 'Gone Proctor');
DO $$ BEGIN
  PERFORM pg_temp.ok((SELECT count(*) FROM public.users WHERE email LIKE 'cbtf-%@example.test') = 13,
                     'public.users rows created for fixture auth users');
END $$;

-- One course: a platform admin (admin row), an instructor, and a student.
INSERT INTO public.classes (id, name, slug) VALUES (990501, 'CBTF RLS', 'cbtf-rls-990501');
INSERT INTO public.profiles (id, class_id, is_private_profile, name)
SELECT ('00000000-0000-4000-8000-0000009905' || lpad(n::text, 2, '0'))::uuid, 990501, n % 2 = 1, 'p' || n
FROM generate_series(1, 6) n;
INSERT INTO public.user_roles (user_id, class_id, role, private_profile_id, public_profile_id) VALUES
  (pg_temp.u('admin'), 990501, 'admin', '00000000-0000-4000-8000-000000990501', '00000000-0000-4000-8000-000000990502'),
  (pg_temp.u('instructor'), 990501, 'instructor', '00000000-0000-4000-8000-000000990503', '00000000-0000-4000-8000-000000990504'),
  (pg_temp.u('student'), 990501, 'student', '00000000-0000-4000-8000-000000990505', '00000000-0000-4000-8000-000000990506');

INSERT INTO public.testing_centers (id, slug, name, prairietest_center_id) VALUES
  (990601, 'cbtf-a', 'Center A', 'pt-a'),
  (990602, 'cbtf-b', 'Center B', 'pt-b');

INSERT INTO public.testing_center_staff (testing_center_id, user_id, role, disabled) VALUES
  (990601, pg_temp.u('ca_a'), 'center_admin', false),
  (990601, pg_temp.u('ca_a2'), 'center_admin', false),
  (990601, pg_temp.u('proc_a'), 'proctor', false),
  (990601, pg_temp.u('proc_a2'), 'proctor', false),
  (990601, pg_temp.u('proc_a_off'), 'proctor', true),
  (990602, pg_temp.u('ca_b'), 'center_admin', false),
  (990602, pg_temp.u('proc_b'), 'proctor', false);

INSERT INTO public.proctor_check_in_events
  (id, testing_center_id, actor_user_id, action, method, outcome, prairietest_reservation_id, student_uid)
VALUES
  (990701, 990601, pg_temp.u('proc_a'), 'check_in', 'card_tap', 'success', 'res_a1', 'stu1@northeastern.edu'),
  (990702, 990601, pg_temp.u('proc_a'), 'lookup_rejected', 'card_tap', 'rejected', NULL, NULL),
  (990703, 990602, pg_temp.u('proc_b'), 'check_in', 'card_tap', 'success', 'res_b1', 'stu2@northeastern.edu');

-- Older than the 24-hour proctor window; and a recent row by a proctor whose account is deleted below.
INSERT INTO public.proctor_check_in_events
  (id, testing_center_id, actor_user_id, actor_name_snapshot, actor_email_snapshot, action, method, outcome, created_at)
VALUES
  (990704, 990601, pg_temp.u('proc_a'), 'Proc A', 'cbtf-proc_a@example.test', 'lookup_ok', 'card_tap', 'success',
   now() - interval '2 days'),
  (990705, 990601, pg_temp.u('gone'), 'Gone Proctor', 'cbtf-gone@example.test', 'check_in', 'card_tap', 'success',
   now() - interval '1 hour');

INSERT INTO public.proctor_staff_lookup_events
  (id, testing_center_id, actor_user_id, actor_name_snapshot, actor_email_snapshot, query_kind, matched_user_id, outcome)
VALUES
  (990801, 990601, pg_temp.u('ca_a'), 'CA A', 'cbtf-ca_a@example.test', 'email', pg_temp.u('gone'), 'found'),
  (990802, 990602, pg_temp.u('ca_b'), 'CA B', 'cbtf-ca_b@example.test', 'nuid', NULL, 'not_found');

-- Realtime messages on each center's channel and one unrelated topic.
INSERT INTO realtime.messages (topic, extension, payload, event, private) VALUES
  ('cbtf-center:990601', 'broadcast', '{}', 'check_in_event', true),
  ('cbtf-center:990602', 'broadcast', '{}', 'check_in_event', true),
  ('cbtf-center:not-a-number', 'broadcast', '{}', 'check_in_event', true);

-- ---------------------------------------------------------------------------------------------
-- Schema constraints (as postgres)
-- ---------------------------------------------------------------------------------------------
DO $$ BEGIN
  PERFORM pg_temp.expect_state($q$UPDATE public.testing_centers SET hid_config = '{"version":1}' WHERE id = 990601$q$,
                               '23514', 'hid_config CHECK rejects an incomplete config');
END $$;

-- Omitting any one hid_config key must be strictly false (a NULL would pass a CHECK).
DO $$
DECLARE
  full_cfg constant jsonb := '{"version":1,"min_length":6,"max_length":64,"max_inter_key_ms":50,"terminator":"Enter","strip_prefix":"","strip_suffix":"","debounce_ms":3000}';
  k text;
BEGIN
  PERFORM pg_temp.ok(public.cbtf_hid_config_is_valid(full_cfg) IS TRUE, 'the default hid_config is valid');
  FOREACH k IN ARRAY ARRAY['version', 'min_length', 'max_length', 'max_inter_key_ms', 'terminator',
                           'strip_prefix', 'strip_suffix', 'debounce_ms'] LOOP
    PERFORM pg_temp.ok(public.cbtf_hid_config_is_valid(full_cfg - k) IS FALSE,
                       format('hid_config without %s is false, not NULL', k));
    PERFORM pg_temp.ok(public.cbtf_hid_config_is_valid(jsonb_set(full_cfg, ARRAY[k], 'null')) IS FALSE,
                       format('hid_config with %s = null is false, not NULL', k));
    PERFORM pg_temp.expect_state(
      format($q$UPDATE public.testing_centers SET hid_config = %L::jsonb WHERE id = 990601$q$, full_cfg - k),
      '23514', format('hid_config CHECK rejects a config without %s', k));
  END LOOP;
  PERFORM pg_temp.ok(public.cbtf_hid_config_is_valid(jsonb_set(full_cfg, '{min_length}', '"6"')) IS FALSE,
                     'hid_config: a string min_length is false, not an error');
  PERFORM pg_temp.ok(public.cbtf_hid_config_is_valid(NULL) IS FALSE, 'hid_config NULL is false');
  PERFORM pg_temp.ok(public.cbtf_hid_config_is_valid('[]') IS FALSE, 'hid_config array is false');
  PERFORM pg_temp.ok(public.cbtf_json_is_int_between(NULL, 0, 1) IS FALSE, 'int_between NULL is false');
  PERFORM pg_temp.ok(public.cbtf_json_is_int_between('"5"', 0, 10) IS FALSE, 'int_between string is false');
  PERFORM pg_temp.ok(public.cbtf_json_is_int_between('5.5', 0, 10) IS FALSE, 'int_between fraction is false');
  PERFORM pg_temp.ok(public.cbtf_json_is_int_between('5', 0, 10) IS TRUE, 'int_between in range is true');
  PERFORM pg_temp.ok(public.cbtf_locations_config_is_valid('[]') IS TRUE, 'empty locations_config is valid');
  PERFORM pg_temp.ok(public.cbtf_locations_config_is_valid(NULL) IS FALSE, 'locations_config NULL is false');
  PERFORM pg_temp.ok(public.cbtf_locations_config_is_valid('[{"id":"a"}]') IS FALSE, 'location without name is false');
  PERFORM pg_temp.ok(public.cbtf_locations_config_is_valid('[{"name":"A"}]') IS FALSE, 'location without id is false');
  PERFORM pg_temp.ok(public.cbtf_locations_config_is_valid('[{"id":null,"name":"A"}]') IS FALSE, 'location with null id is false');
  PERFORM pg_temp.ok(public.cbtf_locations_config_is_valid('{}') IS FALSE, 'locations_config object is false');
  PERFORM pg_temp.expect_state($q$UPDATE public.testing_centers SET locations_config = '[{"id":"a"}]' WHERE id = 990601$q$,
                               '23514', 'locations_config CHECK rejects a location without a name');
END $$;

DO $$ BEGIN
  PERFORM pg_temp.expect_state($q$UPDATE public.testing_centers SET locations_config = '[{"id":"a","name":"A"},{"id":"a","name":"B"}]' WHERE id = 990601$q$,
                               '23514', 'locations_config CHECK rejects duplicate ids');
  PERFORM pg_temp.expect_state($q$UPDATE public.testing_centers SET time_zone = 'Mars/Olympus' WHERE id = 990601$q$,
                               '22023', 'unknown time zone rejected');
  PERFORM pg_temp.expect_state($q$UPDATE public.testing_centers SET slug = 'Bad Slug' WHERE id = 990601$q$,
                               '23514', 'slug format CHECK');
  PERFORM pg_temp.expect_state($q$UPDATE public.testing_centers SET prairietest_base_url = 'http://insecure.example' WHERE id = 990601$q$,
                               '23514', 'prairietest_base_url must be https');
  PERFORM pg_temp.expect_state(format($q$INSERT INTO public.proctor_check_in_events (testing_center_id, actor_user_id, action, method, outcome)
                                        VALUES (990601, %L, 'check_in', 'manual_nuid', 'success')$q$, pg_temp.u('proc_a')),
                               '23514', 'successful manual check-in needs manual_verification_reason');
  PERFORM pg_temp.expect_state($q$UPDATE public.proctor_check_in_events SET proctor_note = 'x' WHERE id = 990701$q$,
                               '42501', 'check-in events are append-only, even for the table owner');
  PERFORM pg_temp.expect_state($q$INSERT INTO public.proctor_staff_lookup_events (testing_center_id, query_kind, outcome) VALUES (990601, 'name', 'found')$q$,
                               '23514', 'staff lookup query_kind is email or nuid');
  PERFORM pg_temp.expect_state($q$INSERT INTO public.proctor_staff_lookup_events (testing_center_id, query_kind, outcome) VALUES (990601, 'email', 'maybe')$q$,
                               '23514', 'staff lookup outcome is found, not_found or rate_limited');
  PERFORM pg_temp.ok(NOT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public'
      AND table_name IN ('testing_centers', 'testing_center_staff', 'proctor_check_in_events',
                         'proctor_staff_lookup_events', 'proctor_rate_limits')
      AND (column_name ILIKE '%photo%' AND column_name <> 'photo_idle_clear_seconds'
           OR column_name ILIKE '%serial%')
  ), 'no photo or raw card serial columns');
END $$;

-- ---------------------------------------------------------------------------------------------
-- Append-only audit logs (as postgres, the table owner)
-- ---------------------------------------------------------------------------------------------
DO $$
DECLARE
  t text;
BEGIN
  PERFORM pg_temp.ok(current_setting('pawtograder.cbtf_retention_purge', true) IS DISTINCT FROM 'on', 'purge GUC starts off');
  FOREACH t IN ARRAY ARRAY['proctor_check_in_events', 'proctor_staff_lookup_events'] LOOP
    PERFORM pg_temp.expect_state(format('DELETE FROM public.%I', t), '42501', format('%s: DELETE refused', t));
    PERFORM pg_temp.expect_state(format('TRUNCATE public.%I', t), '42501', format('%s: TRUNCATE refused', t));
    PERFORM pg_temp.expect_state(format('UPDATE public.%I SET created_at = now()', t), '42501', format('%s: UPDATE refused', t));
    PERFORM pg_temp.expect_state(format('UPDATE public.%I SET actor_user_id = NULL', t), '42501',
                                 format('%s: a direct UPDATE of actor_user_id is refused (only the FK action may null it)', t));
  END LOOP;
END $$;

-- The retention purge exception: transaction-local, DELETE and TRUNCATE only, never UPDATE. Run in a
-- subtransaction that is rolled back, so the fixtures survive and the setting does not leak.
DO $$
DECLARE
  n bigint;
BEGIN
  BEGIN
    PERFORM set_config('pawtograder.cbtf_retention_purge', 'on', true);
    n := pg_temp.affected($q$DELETE FROM public.proctor_check_in_events WHERE id = 990704$q$);
    PERFORM pg_temp.ok(n = 1, 'purge GUC on: an old check-in event can be deleted');
    n := pg_temp.affected($q$DELETE FROM public.proctor_staff_lookup_events WHERE id = 990802$q$);
    PERFORM pg_temp.ok(n = 1, 'purge GUC on: a staff lookup event can be deleted');
    PERFORM pg_temp.expect_state($q$UPDATE public.proctor_check_in_events SET outcome = 'error' WHERE id = 990701$q$,
                                 '42501', 'purge GUC on: UPDATE is still refused');
    TRUNCATE public.proctor_staff_lookup_events;
    TRUNCATE public.proctor_check_in_events;
    PERFORM pg_temp.ok(NOT EXISTS (SELECT 1 FROM public.proctor_check_in_events)
                       AND NOT EXISTS (SELECT 1 FROM public.proctor_staff_lookup_events),
                       'purge GUC on: TRUNCATE is allowed');
    RAISE EXCEPTION USING ERRCODE = 'P0001', MESSAGE = 'cbtf_purge_probe_rollback';
  EXCEPTION WHEN raise_exception THEN
    IF SQLERRM <> 'cbtf_purge_probe_rollback' THEN RAISE; END IF;
  END;
  PERFORM pg_temp.ok(current_setting('pawtograder.cbtf_retention_purge', true) IS DISTINCT FROM 'on',
                     'purge GUC is rolled back with its subtransaction');
  PERFORM pg_temp.ok((SELECT count(*) FROM public.proctor_check_in_events WHERE id BETWEEN 990701 AND 990705) = 5
                     AND (SELECT count(*) FROM public.proctor_staff_lookup_events WHERE id IN (990801, 990802)) = 2,
                     'fixtures restored after the purge probe');
END $$;

-- Deleting a former proctor's account: actor_user_id becomes NULL, the snapshots stay.
DO $$ BEGIN
  PERFORM pg_temp.ok(pg_temp.affected(format('DELETE FROM public.users WHERE user_id = %L', pg_temp.u('gone'))) = 1,
                     'a proctor with audit history can be deleted');
  PERFORM pg_temp.ok((SELECT actor_user_id IS NULL AND actor_name_snapshot = 'Gone Proctor'
                             AND actor_email_snapshot = 'cbtf-gone@example.test' AND action = 'check_in'
                      FROM public.proctor_check_in_events WHERE id = 990705),
                     'check-in event keeps the actor snapshots with actor_user_id NULL');
  PERFORM pg_temp.ok((SELECT matched_user_id IS NULL AND actor_user_id = pg_temp.u('ca_a') AND outcome = 'found'
                      FROM public.proctor_staff_lookup_events WHERE id = 990801),
                     'staff lookup event keeps its actor when the matched user is deleted');
END $$;

-- ---------------------------------------------------------------------------------------------
-- Per-proctor rate limit (as postgres; the RPC is service-role only)
-- ---------------------------------------------------------------------------------------------
DO $$
DECLARE
  results boolean[] := ARRAY[]::boolean[];
  i int;
BEGIN
  FOR i IN 1..4 LOOP
    results := results || public.consume_proctor_rate_limit(pg_temp.u('proc_a'), 'rls_test_endpoint', 3, 3600);
  END LOOP;
  PERFORM pg_temp.ok(results = ARRAY[true, true, true, false], format('limit 3: allowed three, refused the fourth (%s)', results));
  PERFORM pg_temp.ok((SELECT request_count FROM public.proctor_rate_limits
                      WHERE actor_user_id = pg_temp.u('proc_a') AND endpoint = 'rls_test_endpoint') = 3,
                     'a refused request is not counted past the limit');
  PERFORM pg_temp.ok(public.consume_proctor_rate_limit(pg_temp.u('proc_a'), 'rls_other_endpoint', 3, 3600),
                     'limits are per endpoint');
  PERFORM pg_temp.ok(public.consume_proctor_rate_limit(pg_temp.u('proc_a2'), 'rls_test_endpoint', 3, 3600),
                     'limits are per actor');
  PERFORM pg_temp.expect_state($q$SELECT public.consume_proctor_rate_limit(NULL, 'x', 3)$q$, '22023', 'actor required');
  PERFORM pg_temp.expect_state(format($q$SELECT public.consume_proctor_rate_limit(%L, 'x', 0)$q$, pg_temp.u('proc_a')), '22023', 'limit must be positive');
  PERFORM pg_temp.expect_state(format($q$SELECT public.consume_proctor_rate_limit(%L, 'x', 3, 0)$q$, pg_temp.u('proc_a')), '22023', 'window must be positive');
  PERFORM pg_temp.ok((SELECT count(*) FROM public.proctor_rate_limits
                      WHERE window_start <> to_timestamp(floor(extract(epoch FROM now()) / 3600) * 3600)
                        AND endpoint LIKE 'rls_%') = 0,
                     'windows are aligned to a fixed bucket');
END $$;

-- Concurrency: the cap holds because the increment is a single conditional upsert. Prove the WHERE
-- guard directly: with the row already at the limit, the upsert returns no row.
DO $$
DECLARE v int;
BEGIN
  INSERT INTO public.proctor_rate_limits AS rl (actor_user_id, endpoint, window_start, request_count)
  VALUES (pg_temp.u('proc_b'), 'rls_guard', to_timestamp(0), 5)
  ON CONFLICT (actor_user_id, endpoint, window_start) DO NOTHING;
  INSERT INTO public.proctor_rate_limits AS rl (actor_user_id, endpoint, window_start, request_count)
  VALUES (pg_temp.u('proc_b'), 'rls_guard', to_timestamp(0), 1)
  ON CONFLICT (actor_user_id, endpoint, window_start) DO UPDATE
    SET request_count = rl.request_count + 1 WHERE rl.request_count < 5
  RETURNING rl.request_count INTO v;
  PERFORM pg_temp.ok(v IS NULL, 'the guarded upsert refuses a full window');
  DELETE FROM public.proctor_rate_limits WHERE endpoint = 'rls_guard';
END $$;

-- ---------------------------------------------------------------------------------------------
-- Platform admin
-- ---------------------------------------------------------------------------------------------
SET LOCAL ROLE authenticated;
DO $$ BEGIN PERFORM pg_temp.as_user(pg_temp.u('admin')); END $$;
DO $$ BEGIN
  PERFORM pg_temp.ok((SELECT count(*) FROM public.testing_centers WHERE id IN (990601, 990602)) = 2, 'admin sees both centers');
  PERFORM pg_temp.ok((SELECT count(*) FROM public.testing_center_staff WHERE testing_center_id IN (990601, 990602)) = 7, 'admin sees all staff');
  PERFORM pg_temp.ok((SELECT count(*) FROM public.proctor_check_in_events WHERE id BETWEEN 990701 AND 990705) = 5,
                     'admin sees all events, including ones older than 24 hours');
  PERFORM pg_temp.ok(ARRAY(SELECT id FROM public.proctor_staff_lookup_events WHERE id IN (990801, 990802) ORDER BY id) = ARRAY[990801::bigint, 990802],
                     'admin sees every staff lookup event');
  PERFORM pg_temp.expect_state($q$SELECT 1 FROM public.proctor_rate_limits$q$, '42501', 'admin (authenticated) has no privilege on proctor_rate_limits');
  PERFORM pg_temp.expect_state(format($q$SELECT public.consume_proctor_rate_limit(%L, 'x', 5)$q$, pg_temp.u('admin')),
                               '42501', 'admin (authenticated) cannot call consume_proctor_rate_limit');
  PERFORM pg_temp.ok(pg_temp.can_join('cbtf-center:990601') AND pg_temp.can_join('cbtf-center:990602'), 'admin can join every center channel');

  PERFORM pg_temp.ok(pg_temp.affected($q$INSERT INTO public.testing_centers (id, slug, name, prairietest_center_id) VALUES (990603, 'cbtf-c', 'Center C', 'pt-c')$q$) = 1,
                     'admin creates a center');
  PERFORM pg_temp.ok(pg_temp.affected($q$UPDATE public.testing_centers SET name = 'Center C2', prairietest_center_id = 'pt-c2', prairietest_token_key = 'CENTER_C', enabled = false WHERE id = 990603$q$) = 1,
                     'admin updates every column, including the PrairieTest binding');
  PERFORM pg_temp.ok(pg_temp.affected(format($q$INSERT INTO public.testing_center_staff (testing_center_id, user_id, role) VALUES (990603, %L, 'center_admin'), (990603, %L, 'proctor')$q$,
                                             pg_temp.u('newbie'), pg_temp.u('newbie2'))) = 2,
                     'admin assigns a center_admin and a proctor');
  PERFORM pg_temp.ok((SELECT assigned_by FROM public.testing_center_staff WHERE testing_center_id = 990603 AND user_id = pg_temp.u('newbie')) = pg_temp.u('admin'),
                     'assigned_by is filled from auth.uid()');
  PERFORM pg_temp.ok(pg_temp.affected(format($q$UPDATE public.testing_center_staff SET role = 'proctor' WHERE testing_center_id = 990603 AND user_id = %L$q$, pg_temp.u('newbie'))) = 1,
                     'admin demotes a center_admin');
  PERFORM pg_temp.ok(pg_temp.affected(format($q$UPDATE public.testing_center_staff SET role = 'center_admin' WHERE testing_center_id = 990603 AND user_id = %L$q$, pg_temp.u('newbie2'))) = 1,
                     'admin promotes a proctor');
  PERFORM pg_temp.ok(pg_temp.affected($q$DELETE FROM public.testing_center_staff WHERE testing_center_id = 990603$q$) = 2, 'admin removes staff');
  PERFORM pg_temp.ok(pg_temp.affected($q$DELETE FROM public.testing_centers WHERE id = 990603$q$) = 1, 'admin deletes a center');

  PERFORM pg_temp.ok((SELECT (public.update_testing_center_desk_settings(990602, p_check_in_lead_minutes => 20)).check_in_lead_minutes) = 20,
                     'admin can use the desk settings RPC on any center');
  PERFORM pg_temp.expect_state(format($q$INSERT INTO public.proctor_check_in_events (testing_center_id, actor_user_id, action, method, outcome) VALUES (990601, %L, 'check_in', 'card_tap', 'success')$q$, pg_temp.u('admin')),
                               '42501', 'admin cannot insert check-in events from a client');
END $$;

-- ---------------------------------------------------------------------------------------------
-- center_admin of Center A
-- ---------------------------------------------------------------------------------------------
DO $$ BEGIN PERFORM pg_temp.as_user(pg_temp.u('ca_a')); END $$;
DO $$
DECLARE
  r public.testing_centers;
  k text;
BEGIN
  PERFORM pg_temp.ok(ARRAY(SELECT public.user_testing_center_ids('center_admin')) = ARRAY[990601::bigint], 'ca_a is center_admin of A only');
  PERFORM pg_temp.ok(ARRAY(SELECT id FROM public.testing_centers ORDER BY id) = ARRAY[990601::bigint], 'ca_a sees only Center A');
  PERFORM pg_temp.ok((SELECT count(*) FROM public.testing_center_staff) = 5
                     AND NOT EXISTS (SELECT 1 FROM public.testing_center_staff WHERE testing_center_id <> 990601),
                     'ca_a sees only Center A staff (including the disabled proctor)');
  PERFORM pg_temp.ok(ARRAY(SELECT id FROM public.proctor_check_in_events ORDER BY id) = ARRAY[990701::bigint, 990702, 990704, 990705],
                     'ca_a sees all Center A events, including ones older than 24 hours');
  PERFORM pg_temp.ok(ARRAY(SELECT id FROM public.proctor_staff_lookup_events ORDER BY id) = ARRAY[990801::bigint],
                     'ca_a sees only Center A staff lookups');
  PERFORM pg_temp.expect_state($q$INSERT INTO public.proctor_staff_lookup_events (testing_center_id, query_kind, outcome) VALUES (990601, 'email', 'found')$q$,
                               '42501', 'ca_a cannot insert staff lookup events');
  PERFORM pg_temp.expect_state($q$DELETE FROM public.proctor_staff_lookup_events$q$, '42501', 'ca_a cannot delete staff lookup events');

  -- Proctor management in A.
  PERFORM pg_temp.ok(pg_temp.affected(format($q$INSERT INTO public.testing_center_staff (testing_center_id, user_id, role, assigned_by) VALUES (990601, %L, 'proctor', %L)$q$,
                                             pg_temp.u('newbie'), pg_temp.u('admin'))) = 1,
                     'ca_a adds a proctor to A');
  PERFORM pg_temp.ok((SELECT assigned_by FROM public.testing_center_staff WHERE testing_center_id = 990601 AND user_id = pg_temp.u('newbie')) = pg_temp.u('ca_a'),
                     'assigned_by cannot be spoofed');
  PERFORM pg_temp.ok(pg_temp.affected(format($q$UPDATE public.testing_center_staff SET disabled = true WHERE testing_center_id = 990601 AND user_id = %L$q$, pg_temp.u('newbie'))) = 1,
                     'ca_a disables a proctor in A');
  PERFORM pg_temp.ok(pg_temp.affected(format($q$DELETE FROM public.testing_center_staff WHERE testing_center_id = 990601 AND user_id = %L$q$, pg_temp.u('newbie'))) = 1,
                     'ca_a removes a proctor from A');

  -- Boundaries.
  PERFORM pg_temp.expect_state(format($q$INSERT INTO public.testing_center_staff (testing_center_id, user_id, role) VALUES (990601, %L, 'center_admin')$q$, pg_temp.u('newbie')),
                               '42501', 'ca_a cannot add a center_admin');
  PERFORM pg_temp.expect_state(format($q$INSERT INTO public.testing_center_staff (testing_center_id, user_id, role) VALUES (990602, %L, 'proctor')$q$, pg_temp.u('newbie')),
                               '42501', 'ca_a cannot add staff to Center B');
  PERFORM pg_temp.expect_state(format($q$INSERT INTO public.testing_center_staff (testing_center_id, user_id, role) VALUES (990602, %L, 'proctor')$q$, pg_temp.u('ca_a')),
                               '42501', 'ca_a cannot add themselves to Center B');
  PERFORM pg_temp.ok(pg_temp.affected(format($q$UPDATE public.testing_center_staff SET disabled = true WHERE user_id = %L$q$, pg_temp.u('ca_a'))) = 0,
                     'ca_a cannot edit their own row');
  PERFORM pg_temp.ok(pg_temp.affected(format($q$DELETE FROM public.testing_center_staff WHERE user_id = %L$q$, pg_temp.u('ca_a'))) = 0,
                     'ca_a cannot delete their own row');
  PERFORM pg_temp.expect_state(format($q$UPDATE public.testing_center_staff SET role = 'center_admin' WHERE user_id = %L$q$, pg_temp.u('proc_a2')),
                               '42501', 'ca_a cannot promote a proctor');
  PERFORM pg_temp.expect_state(format($q$UPDATE public.testing_center_staff SET testing_center_id = 990602 WHERE user_id = %L$q$, pg_temp.u('proc_a2')),
                               '42501', 'ca_a cannot move a proctor to Center B');
  PERFORM pg_temp.ok(pg_temp.affected(format($q$UPDATE public.testing_center_staff SET role = 'proctor' WHERE user_id = %L$q$, pg_temp.u('ca_a2'))) = 0,
                     'ca_a cannot demote another center_admin');
  PERFORM pg_temp.ok(pg_temp.affected(format($q$UPDATE public.testing_center_staff SET disabled = true WHERE user_id = %L$q$, pg_temp.u('ca_a2'))) = 0,
                     'ca_a cannot disable another center_admin');
  PERFORM pg_temp.ok(pg_temp.affected(format($q$DELETE FROM public.testing_center_staff WHERE user_id = %L$q$, pg_temp.u('ca_a2'))) = 0,
                     'ca_a cannot remove another center_admin');
  PERFORM pg_temp.ok(pg_temp.affected(format($q$UPDATE public.testing_center_staff SET disabled = true WHERE user_id = %L$q$, pg_temp.u('proc_b'))) = 0,
                     'ca_a cannot modify Center B staff');
  PERFORM pg_temp.ok(pg_temp.affected(format($q$DELETE FROM public.testing_center_staff WHERE user_id = %L$q$, pg_temp.u('proc_b'))) = 0,
                     'ca_a cannot remove Center B staff');

  -- Center settings: only through the RPC, never the PrairieTest binding.
  PERFORM pg_temp.ok(pg_temp.affected($q$UPDATE public.testing_centers SET prairietest_center_id = 'hijack' WHERE id = 990601$q$) = 0,
                     'ca_a cannot update prairietest_center_id directly');
  PERFORM pg_temp.ok(pg_temp.affected($q$UPDATE public.testing_centers SET check_in_lead_minutes = 5 WHERE id = 990601$q$) = 0,
                     'ca_a cannot update centers directly at all');
  PERFORM pg_temp.expect_state($q$INSERT INTO public.testing_centers (slug, name, prairietest_center_id) VALUES ('rogue', 'Rogue', 'pt-rogue')$q$,
                               '42501', 'ca_a cannot create centers');
  PERFORM pg_temp.ok(pg_temp.affected($q$DELETE FROM public.testing_centers WHERE id = 990601$q$) = 0, 'ca_a cannot delete centers');

  r := public.update_testing_center_desk_settings(
    990601, 45, false, 120,
    '[{"id":"loc_wvh_102","name":"WVH 102"},{"id":"loc_wvh_108","name":"WVH 108"}]'::jsonb,
    '{"version":1,"min_length":8,"max_length":20,"max_inter_key_ms":40,"terminator":"Tab","strip_prefix":";","strip_suffix":"?","debounce_ms":2000}'::jsonb);
  PERFORM pg_temp.ok(r.check_in_lead_minutes = 45 AND r.allow_late_check_in = false AND r.photo_idle_clear_seconds = 120
                     AND jsonb_array_length(r.locations_config) = 2 AND r.hid_config ->> 'terminator' = 'Tab',
                     'ca_a updates desk settings for A');
  PERFORM pg_temp.ok(r.prairietest_center_id = 'pt-a' AND r.prairietest_base_url = 'https://us.prairietest.com'
                     AND r.prairietest_token_key IS NULL AND r.enabled = true,
                     'desk settings RPC leaves the PrairieTest binding and enabled alone');
  r := public.update_testing_center_desk_settings(990601, p_photo_idle_clear_seconds => 30);
  PERFORM pg_temp.ok(r.photo_idle_clear_seconds = 30 AND r.check_in_lead_minutes = 45 AND r.hid_config ->> 'terminator' = 'Tab',
                     'NULL arguments keep current values');
  PERFORM pg_temp.expect_state($q$SELECT public.update_testing_center_desk_settings(990601, 241)$q$, '22023', 'lead minutes bound');
  PERFORM pg_temp.expect_state($q$SELECT public.update_testing_center_desk_settings(990601, p_photo_idle_clear_seconds => 5)$q$, '22023', 'idle seconds bound');
  PERFORM pg_temp.expect_state($q$SELECT public.update_testing_center_desk_settings(990601, p_hid_config => '{"version":1,"min_length":30,"max_length":10,"max_inter_key_ms":50,"terminator":"Enter","strip_prefix":"","strip_suffix":"","debounce_ms":0}')$q$,
                               '22023', 'hid_config validated');
  PERFORM pg_temp.expect_state($q$SELECT public.update_testing_center_desk_settings(990601, p_locations_config => '{"id":"x"}')$q$,
                               '22023', 'locations_config validated');
  PERFORM pg_temp.expect_state($q$SELECT public.update_testing_center_desk_settings(990601, p_locations_config => '[{"id":"x"}]')$q$,
                               '22023', 'RPC rejects a location without a name');
  -- The RPC rejects a hid_config missing any one key.
  FOREACH k IN ARRAY ARRAY['version', 'min_length', 'max_length', 'max_inter_key_ms', 'terminator',
                           'strip_prefix', 'strip_suffix', 'debounce_ms'] LOOP
    PERFORM pg_temp.expect_state(
      format($q$SELECT public.update_testing_center_desk_settings(990601, p_hid_config => %L::jsonb)$q$,
             '{"version":1,"min_length":6,"max_length":64,"max_inter_key_ms":50,"terminator":"Enter","strip_prefix":"","strip_suffix":"","debounce_ms":3000}'::jsonb - k),
      '22023', format('RPC rejects a hid_config without %s', k));
  END LOOP;
  PERFORM pg_temp.expect_state($q$SELECT public.update_testing_center_desk_settings(990602, 10)$q$, '42501', 'ca_a cannot change Center B settings');
  PERFORM pg_temp.expect_state($q$SELECT public.update_testing_center_desk_settings(NULL, 10)$q$, '42501', 'NULL center id refused');

  -- Events are service-role only.
  PERFORM pg_temp.expect_state(format($q$INSERT INTO public.proctor_check_in_events (testing_center_id, actor_user_id, action, method, outcome) VALUES (990601, %L, 'check_in', 'card_tap', 'success')$q$, pg_temp.u('ca_a')),
                               '42501', 'ca_a cannot insert events');
  PERFORM pg_temp.expect_state($q$UPDATE public.proctor_check_in_events SET outcome = 'error' WHERE id = 990701$q$, '42501', 'ca_a cannot update events');
  PERFORM pg_temp.expect_state($q$DELETE FROM public.proctor_check_in_events WHERE id = 990701$q$, '42501', 'ca_a cannot delete events');
END $$;

-- center_admin of B sees only B.
DO $$ BEGIN PERFORM pg_temp.as_user(pg_temp.u('ca_b')); END $$;
DO $$ BEGIN
  PERFORM pg_temp.ok(ARRAY(SELECT id FROM public.testing_centers) = ARRAY[990602::bigint], 'ca_b sees only Center B');
  PERFORM pg_temp.ok(ARRAY(SELECT id FROM public.proctor_check_in_events) = ARRAY[990703::bigint], 'ca_b sees only Center B events');
  PERFORM pg_temp.ok(ARRAY(SELECT id FROM public.proctor_staff_lookup_events) = ARRAY[990802::bigint], 'ca_b sees only Center B staff lookups');
  PERFORM pg_temp.ok(pg_temp.can_join('cbtf-center:990602') AND NOT pg_temp.can_join('cbtf-center:990601'), 'ca_b joins only the Center B channel');
  PERFORM pg_temp.ok(pg_temp.affected(format($q$UPDATE public.testing_center_staff SET disabled = true WHERE user_id = %L$q$, pg_temp.u('proc_a'))) = 0,
                     'ca_b cannot modify Center A staff');
END $$;

-- ---------------------------------------------------------------------------------------------
-- proctor of Center A
-- ---------------------------------------------------------------------------------------------
DO $$ BEGIN PERFORM pg_temp.as_user(pg_temp.u('proc_a')); END $$;
DO $$ BEGIN
  PERFORM pg_temp.ok(ARRAY(SELECT public.user_testing_center_ids('proctor')) = ARRAY[990601::bigint], 'proc_a staffs A');
  PERFORM pg_temp.ok(NOT EXISTS (SELECT public.user_testing_center_ids('center_admin')), 'proc_a is not a center_admin');
  PERFORM pg_temp.ok(ARRAY(SELECT id FROM public.testing_centers) = ARRAY[990601::bigint], 'proc_a sees Center A only');
  PERFORM pg_temp.ok((SELECT count(*) FROM public.testing_center_staff) = 5
                     AND NOT EXISTS (SELECT 1 FROM public.testing_center_staff WHERE testing_center_id <> 990601),
                     'proc_a sees Center A staff only');
  PERFORM pg_temp.ok(ARRAY(SELECT id FROM public.proctor_check_in_events ORDER BY id) = ARRAY[990701::bigint, 990702, 990705],
                     'proc_a sees Center A events from the last 24 hours only');
  PERFORM pg_temp.ok(NOT EXISTS (SELECT 1 FROM public.proctor_check_in_events WHERE id = 990704),
                     'proc_a cannot read a Center A event older than 24 hours');
  PERFORM pg_temp.ok(NOT EXISTS (SELECT 1 FROM public.proctor_staff_lookup_events), 'proc_a sees no staff lookups');
  PERFORM pg_temp.expect_state($q$SELECT 1 FROM public.proctor_rate_limits$q$, '42501', 'proc_a has no privilege on proctor_rate_limits');
  PERFORM pg_temp.expect_state(format($q$SELECT public.consume_proctor_rate_limit(%L, 'proctor_lookup_card', 1000000)$q$, pg_temp.u('proc_a')),
                               '42501', 'proc_a cannot call consume_proctor_rate_limit');
  PERFORM pg_temp.expect_state($q$TRUNCATE public.proctor_check_in_events$q$, '42501', 'proc_a cannot truncate events');

  PERFORM pg_temp.ok(pg_temp.affected($q$UPDATE public.testing_centers SET name = 'x' WHERE id = 990601$q$) = 0, 'proc_a cannot update the center');
  PERFORM pg_temp.expect_state($q$SELECT public.update_testing_center_desk_settings(990601, 10)$q$, '42501', 'proc_a cannot call the desk settings RPC');
  PERFORM pg_temp.expect_state(format($q$INSERT INTO public.testing_center_staff (testing_center_id, user_id, role) VALUES (990601, %L, 'proctor')$q$, pg_temp.u('newbie')),
                               '42501', 'proc_a cannot add staff');
  PERFORM pg_temp.ok(pg_temp.affected(format($q$UPDATE public.testing_center_staff SET disabled = true WHERE user_id = %L$q$, pg_temp.u('proc_a2'))) = 0,
                     'proc_a cannot modify other staff');
  PERFORM pg_temp.ok(pg_temp.affected(format($q$UPDATE public.testing_center_staff SET role = 'center_admin' WHERE user_id = %L$q$, pg_temp.u('proc_a'))) = 0,
                     'proc_a cannot promote themselves');
  PERFORM pg_temp.ok(pg_temp.affected(format($q$DELETE FROM public.testing_center_staff WHERE user_id = %L$q$, pg_temp.u('proc_a2'))) = 0,
                     'proc_a cannot remove staff');
  PERFORM pg_temp.expect_state(format($q$INSERT INTO public.proctor_check_in_events (testing_center_id, actor_user_id, action, method, outcome) VALUES (990601, %L, 'check_in', 'card_tap', 'success')$q$, pg_temp.u('proc_a')),
                               '42501', 'proc_a cannot insert events');
  PERFORM pg_temp.expect_state($q$UPDATE public.proctor_check_in_events SET outcome = 'error' WHERE id = 990701$q$, '42501', 'proc_a cannot update events');
  PERFORM pg_temp.expect_state($q$DELETE FROM public.proctor_check_in_events WHERE id = 990701$q$, '42501', 'proc_a cannot delete events');
  PERFORM pg_temp.expect_state($q$SELECT actor_email_snapshot FROM public.proctor_check_in_events$q$, '42501', 'proc_a cannot select actor_email_snapshot');

  PERFORM pg_temp.ok(pg_temp.can_join('cbtf-center:990601'), 'proc_a can join the Center A channel');
  PERFORM pg_temp.ok(NOT pg_temp.can_join('cbtf-center:990602'), 'proc_a cannot join the Center B channel');
  PERFORM pg_temp.ok(NOT pg_temp.can_join('cbtf-center:not-a-number'), 'malformed cbtf topic is refused without a cast error');
END $$;

-- A disabled proctor has no access.
DO $$ BEGIN PERFORM pg_temp.as_user(pg_temp.u('proc_a_off')); END $$;
DO $$ BEGIN
  PERFORM pg_temp.ok(NOT EXISTS (SELECT public.user_testing_center_ids()), 'disabled proctor staffs nothing');
  PERFORM pg_temp.ok(NOT EXISTS (SELECT 1 FROM public.testing_centers), 'disabled proctor sees no centers');
  PERFORM pg_temp.ok(NOT EXISTS (SELECT 1 FROM public.testing_center_staff), 'disabled proctor sees no staff');
  PERFORM pg_temp.ok(NOT EXISTS (SELECT 1 FROM public.proctor_check_in_events), 'disabled proctor sees no events');
  PERFORM pg_temp.ok(NOT EXISTS (SELECT 1 FROM public.proctor_staff_lookup_events), 'disabled proctor sees no staff lookups');
  PERFORM pg_temp.ok(NOT pg_temp.can_join('cbtf-center:990601'), 'disabled proctor cannot join the Center A channel');
END $$;

-- ---------------------------------------------------------------------------------------------
-- Student and course instructor with no testing center role
-- ---------------------------------------------------------------------------------------------
DO $$ BEGIN PERFORM pg_temp.as_user(pg_temp.u('student')); END $$;
DO $$ BEGIN
  PERFORM pg_temp.ok(NOT EXISTS (SELECT 1 FROM public.testing_centers), 'student sees no centers');
  PERFORM pg_temp.ok(NOT EXISTS (SELECT 1 FROM public.testing_center_staff), 'student sees no staff');
  PERFORM pg_temp.ok(NOT EXISTS (SELECT 1 FROM public.proctor_check_in_events), 'student sees no events');
  PERFORM pg_temp.ok(NOT EXISTS (SELECT 1 FROM public.proctor_staff_lookup_events), 'student sees no staff lookups');
  PERFORM pg_temp.expect_state($q$SELECT 1 FROM public.proctor_rate_limits$q$, '42501', 'student has no privilege on proctor_rate_limits');
  PERFORM pg_temp.ok(NOT pg_temp.can_join('cbtf-center:990601') AND NOT pg_temp.can_join('cbtf-center:990602'), 'student cannot join any center channel');
  PERFORM pg_temp.expect_state($q$INSERT INTO public.testing_centers (slug, name, prairietest_center_id) VALUES ('s', 'S', 'pt-s')$q$, '42501', 'student cannot create centers');
  PERFORM pg_temp.ok(pg_temp.affected($q$UPDATE public.testing_centers SET name = 'x'$q$) = 0, 'student cannot update centers');
  PERFORM pg_temp.ok(pg_temp.affected($q$DELETE FROM public.testing_centers$q$) = 0, 'student cannot delete centers');
  PERFORM pg_temp.expect_state(format($q$INSERT INTO public.testing_center_staff (testing_center_id, user_id, role) VALUES (990601, %L, 'proctor')$q$, pg_temp.u('student')),
                               '42501', 'student cannot add themselves as a proctor');
  PERFORM pg_temp.ok(pg_temp.affected($q$UPDATE public.testing_center_staff SET disabled = true$q$) = 0, 'student cannot update staff');
  PERFORM pg_temp.ok(pg_temp.affected($q$DELETE FROM public.testing_center_staff$q$) = 0, 'student cannot delete staff');
  PERFORM pg_temp.expect_state(format($q$INSERT INTO public.proctor_check_in_events (testing_center_id, actor_user_id, action, method, outcome) VALUES (990601, %L, 'check_in', 'card_tap', 'success')$q$, pg_temp.u('student')),
                               '42501', 'student cannot insert events');
  PERFORM pg_temp.expect_state($q$SELECT public.update_testing_center_desk_settings(990601, 10)$q$, '42501', 'student cannot call the desk settings RPC');
END $$;

DO $$ BEGIN PERFORM pg_temp.as_user(pg_temp.u('instructor')); END $$;
DO $$ BEGIN
  PERFORM pg_temp.ok(NOT EXISTS (SELECT 1 FROM public.testing_centers), 'instructor sees no centers');
  PERFORM pg_temp.ok(NOT EXISTS (SELECT 1 FROM public.testing_center_staff), 'instructor sees no staff');
  PERFORM pg_temp.ok(NOT EXISTS (SELECT 1 FROM public.proctor_check_in_events), 'instructor sees no events');
  PERFORM pg_temp.ok(NOT pg_temp.can_join('cbtf-center:990601'), 'instructor cannot join a center channel');
  PERFORM pg_temp.expect_state($q$INSERT INTO public.testing_centers (slug, name, prairietest_center_id) VALUES ('i', 'I', 'pt-i')$q$, '42501', 'instructor cannot create centers');
  PERFORM pg_temp.ok(pg_temp.affected($q$UPDATE public.testing_centers SET name = 'x'$q$) = 0, 'instructor cannot update centers');
  PERFORM pg_temp.expect_state(format($q$INSERT INTO public.testing_center_staff (testing_center_id, user_id, role) VALUES (990601, %L, 'proctor')$q$, pg_temp.u('newbie')),
                               '42501', 'instructor cannot add staff');
  PERFORM pg_temp.ok(pg_temp.affected($q$DELETE FROM public.testing_center_staff$q$) = 0, 'instructor cannot delete staff');
  PERFORM pg_temp.expect_state(format($q$INSERT INTO public.proctor_check_in_events (testing_center_id, actor_user_id, action, method, outcome) VALUES (990601, %L, 'check_in', 'card_tap', 'success')$q$, pg_temp.u('instructor')),
                               '42501', 'instructor cannot insert events');
  PERFORM pg_temp.expect_state($q$SELECT public.update_testing_center_desk_settings(990601, 10)$q$, '42501', 'instructor cannot call the desk settings RPC');
END $$;

-- ---------------------------------------------------------------------------------------------
-- anon
-- ---------------------------------------------------------------------------------------------
RESET ROLE;
SET LOCAL ROLE anon;
DO $$ BEGIN PERFORM set_config('request.jwt.claims', '{"role":"anon"}', true); END $$;
DO $$ BEGIN
  PERFORM pg_temp.expect_state($q$SELECT public.user_testing_center_ids()$q$, '42501', 'anon cannot execute user_testing_center_ids');
  PERFORM pg_temp.expect_state($q$SELECT public.update_testing_center_desk_settings(990601, 10)$q$, '42501', 'anon cannot execute update_testing_center_desk_settings');
  PERFORM pg_temp.expect_state($q$SELECT 1 FROM public.testing_centers$q$, '42501', 'anon has no privilege on testing_centers');
  PERFORM pg_temp.expect_state($q$SELECT 1 FROM public.testing_center_staff$q$, '42501', 'anon has no privilege on testing_center_staff');
  PERFORM pg_temp.expect_state($q$SELECT 1 FROM public.proctor_check_in_events$q$, '42501', 'anon has no privilege on proctor_check_in_events');
  PERFORM pg_temp.expect_state($q$SELECT 1 FROM public.proctor_staff_lookup_events$q$, '42501', 'anon has no privilege on proctor_staff_lookup_events');
  PERFORM pg_temp.expect_state($q$SELECT 1 FROM public.proctor_rate_limits$q$, '42501', 'anon has no privilege on proctor_rate_limits');
  PERFORM pg_temp.expect_state($q$SELECT public.consume_proctor_rate_limit('00000000-0000-4000-8000-000000000004', 'x', 5)$q$,
                               '42501', 'anon cannot execute consume_proctor_rate_limit');
END $$;
RESET ROLE;

-- Function privileges from the catalog, independent of the session role.
DO $$ BEGIN
  PERFORM pg_temp.ok(NOT has_function_privilege('anon', 'public.user_testing_center_ids(public.testing_center_staff_role)', 'EXECUTE'), 'catalog: anon lacks EXECUTE on user_testing_center_ids');
  PERFORM pg_temp.ok(NOT has_function_privilege('anon', 'public.update_testing_center_desk_settings(bigint, integer, boolean, integer, jsonb, jsonb)', 'EXECUTE'), 'catalog: anon lacks EXECUTE on the RPC');
  PERFORM pg_temp.ok(has_function_privilege('authenticated', 'public.user_testing_center_ids(public.testing_center_staff_role)', 'EXECUTE'), 'catalog: authenticated has EXECUTE on user_testing_center_ids');
  PERFORM pg_temp.ok(has_function_privilege('authenticated', 'public.update_testing_center_desk_settings(bigint, integer, boolean, integer, jsonb, jsonb)', 'EXECUTE'), 'catalog: authenticated has EXECUTE on the RPC');
  PERFORM pg_temp.ok(NOT has_table_privilege('authenticated', 'public.proctor_check_in_events', 'INSERT, UPDATE, DELETE, TRUNCATE'), 'catalog: authenticated cannot write events');
  PERFORM pg_temp.ok(NOT has_table_privilege('authenticated', 'public.proctor_staff_lookup_events', 'INSERT, UPDATE, DELETE, TRUNCATE')
                     AND NOT has_table_privilege('anon', 'public.proctor_staff_lookup_events', 'SELECT, INSERT, UPDATE, DELETE, TRUNCATE'),
                     'catalog: clients cannot write staff lookup events');
  PERFORM pg_temp.ok(NOT has_table_privilege('authenticated', 'public.proctor_rate_limits', 'SELECT, INSERT, UPDATE, DELETE, TRUNCATE')
                     AND NOT has_table_privilege('anon', 'public.proctor_rate_limits', 'SELECT, INSERT, UPDATE, DELETE, TRUNCATE'),
                     'catalog: clients have no privilege on proctor_rate_limits');
  PERFORM pg_temp.ok(NOT has_table_privilege('service_role', 'public.proctor_check_in_events', 'UPDATE, TRUNCATE')
                     AND NOT has_table_privilege('service_role', 'public.proctor_staff_lookup_events', 'UPDATE, TRUNCATE'),
                     'catalog: the service role cannot UPDATE or TRUNCATE the audit logs');
  PERFORM pg_temp.ok(NOT has_function_privilege('authenticated', 'public.consume_proctor_rate_limit(uuid, text, integer, integer)', 'EXECUTE')
                     AND NOT has_function_privilege('anon', 'public.consume_proctor_rate_limit(uuid, text, integer, integer)', 'EXECUTE')
                     AND has_function_privilege('service_role', 'public.consume_proctor_rate_limit(uuid, text, integer, integer)', 'EXECUTE'),
                     'catalog: consume_proctor_rate_limit is service-role only');
  -- Every function in this migration pins search_path = ''.
  PERFORM pg_temp.ok(NOT EXISTS (
    SELECT 1 FROM pg_proc p JOIN pg_namespace ns ON ns.oid = p.pronamespace
    WHERE ns.nspname = 'public'
      AND p.proname IN ('cbtf_json_is_int_between', 'cbtf_hid_config_is_valid', 'cbtf_locations_config_is_valid',
                        'testing_centers_validate_time_zone', 'testing_center_staff_set_assigned_by',
                        'cbtf_audit_log_immutable', 'user_testing_center_ids', 'update_testing_center_desk_settings',
                        'consume_proctor_rate_limit')
      AND NOT (coalesce(p.proconfig, ARRAY[]::text[]) @> ARRAY['search_path=""'])
  ), 'catalog: every CBTF function sets search_path to empty');
  PERFORM pg_temp.ok(NOT has_table_privilege('authenticated', 'public.testing_centers', 'TRUNCATE')
                     AND NOT has_table_privilege('authenticated', 'public.testing_center_staff', 'TRUNCATE'), 'catalog: authenticated cannot TRUNCATE (bypasses RLS)');
END $$;

\echo 'cbtf-proctoring-rls: all checks passed'
ROLLBACK;
