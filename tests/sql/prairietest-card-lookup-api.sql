-- PrairieTest card-lookup API: token RLS, RPC authorization, the token check, and the audit log
-- (20261221030000_prairietest_card_lookup_api.sql), and per-token photo access
-- (20261221050000_prairietest_card_lookup_photos.sql).
-- Run against a disposable, fully migrated Supabase database (never production), e.g.
--   docker exec -i supabase_db_pawtograder-platform psql -U postgres -d postgres -v ON_ERROR_STOP=1 \
--     < tests/sql/prairietest-card-lookup-api.sql
-- Everything runs in one transaction and is rolled back. Prints "prairietest-card-lookup-api: all
-- checks passed" at the end; any failed check raises and stops the script.
\set QUIET on
SET client_min_messages = error;
BEGIN;
DO $$ BEGIN PERFORM set_config('request.jwt.claims', '{"role":"service_role"}', true); END $$;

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

CREATE FUNCTION pg_temp.u(p_name text) RETURNS uuid LANGUAGE sql IMMUTABLE AS $$
  SELECT ('00000000-0000-4000-8000-' || lpad(
    CASE p_name
      WHEN 'admin' THEN '1' WHEN 'ca_a' THEN '2' WHEN 'proc_a' THEN '3' WHEN 'ca_b' THEN '4' WHEN 'student' THEN '5'
    END, 12, '0'))::uuid
$$;

CREATE FUNCTION pg_temp.hash(p_token text) RETURNS text LANGUAGE sql IMMUTABLE AS $$
  SELECT encode(sha256(convert_to(p_token, 'UTF8')), 'hex')
$$;

-- Tokens minted below, shared across DO blocks (pg_temp is per session).
CREATE TABLE pg_temp.minted (name text PRIMARY KEY, id uuid, token text);

GRANT EXECUTE ON FUNCTION pg_temp.ok(boolean, text) TO authenticated, anon;
GRANT EXECUTE ON FUNCTION pg_temp.expect_state(text, text, text) TO authenticated, anon;
GRANT EXECUTE ON FUNCTION pg_temp.as_user(uuid) TO authenticated, anon;
GRANT EXECUTE ON FUNCTION pg_temp.u(text) TO authenticated, anon;
GRANT EXECUTE ON FUNCTION pg_temp.hash(text) TO authenticated, anon;
GRANT ALL ON pg_temp.minted TO authenticated, anon;

-- ---------------------------------------------------------------------------------------------
-- Fixtures
-- ---------------------------------------------------------------------------------------------
INSERT INTO auth.users (id, email)
SELECT pg_temp.u(n), 'ptapi-' || n || '@example.test'
FROM unnest(ARRAY['admin', 'ca_a', 'proc_a', 'ca_b', 'student']) n;

INSERT INTO public.classes (id, name, slug) VALUES (990901, 'PT API', 'pt-api-990901');
INSERT INTO public.profiles (id, class_id, is_private_profile, name)
SELECT ('00000000-0000-4000-8000-0000009909' || lpad(n::text, 2, '0'))::uuid, 990901, n % 2 = 1, 'p' || n
FROM generate_series(1, 4) n;
INSERT INTO public.user_roles (user_id, class_id, role, private_profile_id, public_profile_id) VALUES
  (pg_temp.u('admin'), 990901, 'admin', '00000000-0000-4000-8000-000000990901', '00000000-0000-4000-8000-000000990902'),
  (pg_temp.u('student'), 990901, 'student', '00000000-0000-4000-8000-000000990903', '00000000-0000-4000-8000-000000990904');

INSERT INTO public.testing_centers (id, slug, name, prairietest_center_id) VALUES
  (990911, 'ptapi-a', 'API Center A', 'ptapi-a'),
  (990912, 'ptapi-b', 'API Center B', 'ptapi-b');

INSERT INTO public.testing_center_staff (testing_center_id, user_id, role) VALUES
  (990911, pg_temp.u('ca_a'), 'center_admin'),
  (990911, pg_temp.u('proc_a'), 'proctor'),
  (990912, pg_temp.u('ca_b'), 'center_admin');

-- ---------------------------------------------------------------------------------------------
-- create_testing_center_api_token
-- ---------------------------------------------------------------------------------------------
SET LOCAL ROLE authenticated;

DO $$
DECLARE r jsonb;
BEGIN
  PERFORM pg_temp.as_user(pg_temp.u('ca_a'));
  r := public.create_testing_center_api_token(990911, '  PrairieTest prod  ', NULL);
  PERFORM pg_temp.ok((r ->> 'token') ~ '^ptc_[0-9a-f]{40}$', 'token is ptc_ + 40 hex');
  PERFORM pg_temp.ok(r ->> 'token_prefix' = left(r ->> 'token', 12), 'token_prefix is the first 12 characters');
  INSERT INTO pg_temp.minted VALUES ('a_open', (r ->> 'id')::uuid, r ->> 'token');

  r := public.create_testing_center_api_token(990911, 'Office only', ARRAY['203.0.113.0/24', '2001:db8::/48']::cidr[]);
  INSERT INTO pg_temp.minted VALUES ('a_cidr', (r ->> 'id')::uuid, r ->> 'token');

  r := public.create_testing_center_api_token(990911, 'With photos', NULL, p_allow_photo => true);
  INSERT INTO pg_temp.minted VALUES ('a_photo', (r ->> 'id')::uuid, r ->> 'token');

  PERFORM pg_temp.expect_state($q$SELECT public.create_testing_center_api_token(990912, 'x', NULL)$q$, '42501',
                               'a center admin cannot mint for another center');
  PERFORM pg_temp.expect_state($q$SELECT public.create_testing_center_api_token(990911, '   ', NULL)$q$, '22023',
                               'blank label is refused');

  PERFORM pg_temp.as_user(pg_temp.u('proc_a'));
  PERFORM pg_temp.expect_state($q$SELECT public.create_testing_center_api_token(990911, 'x', NULL)$q$, '42501',
                               'a proctor cannot mint');
  PERFORM pg_temp.as_user(pg_temp.u('student'));
  PERFORM pg_temp.expect_state($q$SELECT public.create_testing_center_api_token(990911, 'x', NULL)$q$, '42501',
                               'a student cannot mint');

  PERFORM pg_temp.as_user(pg_temp.u('admin'));
  r := public.create_testing_center_api_token(990912, 'Admin minted', NULL);
  INSERT INTO pg_temp.minted VALUES ('b_admin', (r ->> 'id')::uuid, r ->> 'token');
END $$;

-- ---------------------------------------------------------------------------------------------
-- RLS and column grants on tokens
-- ---------------------------------------------------------------------------------------------
DO $$ BEGIN
  PERFORM pg_temp.as_user(pg_temp.u('ca_a'));
  PERFORM pg_temp.ok((SELECT count(*) FROM public.testing_center_api_tokens) = 3, 'center admin A sees only A''s three tokens');
  PERFORM pg_temp.ok((SELECT array_agg(name ORDER BY name) FROM pg_temp.minted m
                      JOIN public.testing_center_api_tokens t ON t.id = m.id WHERE t.allow_photo) = ARRAY['a_photo'],
                     'allow_photo is readable by authenticated, false by default, true only when asked for');
  PERFORM pg_temp.ok((SELECT label FROM public.testing_center_api_tokens WHERE id = (SELECT id FROM pg_temp.minted WHERE name = 'a_open')) = 'PrairieTest prod',
                     'label is trimmed');
  PERFORM pg_temp.ok((SELECT created_by FROM public.testing_center_api_tokens WHERE id = (SELECT id FROM pg_temp.minted WHERE name = 'a_open')) = pg_temp.u('ca_a'),
                     'created_by is the caller');
  PERFORM pg_temp.expect_state('SELECT token_hash FROM public.testing_center_api_tokens', '42501',
                               'token_hash is not readable by authenticated');
  PERFORM pg_temp.expect_state($q$UPDATE public.testing_center_api_tokens SET revoked_at = NULL$q$, '42501',
                               'no direct UPDATE');
  PERFORM pg_temp.expect_state($q$INSERT INTO public.testing_center_api_tokens (testing_center_id, label, token_hash, token_prefix) VALUES (990911, 'x', repeat('a', 64), 'ptc_aaaaaaaa')$q$,
                               '42501', 'no direct INSERT');
  PERFORM pg_temp.expect_state('DELETE FROM public.testing_center_api_tokens', '42501', 'no direct DELETE');

  PERFORM pg_temp.as_user(pg_temp.u('proc_a'));
  PERFORM pg_temp.ok((SELECT count(*) FROM public.testing_center_api_tokens) = 0, 'a proctor sees no tokens');
  PERFORM pg_temp.as_user(pg_temp.u('student'));
  PERFORM pg_temp.ok((SELECT count(*) FROM public.testing_center_api_tokens) = 0, 'a student sees no tokens');
  PERFORM pg_temp.as_user(pg_temp.u('admin'));
  PERFORM pg_temp.ok((SELECT count(*) FROM public.testing_center_api_tokens) = 4, 'a platform admin sees every token');
END $$;

-- The service-role-only token check is not callable by clients.
DO $$ BEGIN
  PERFORM pg_temp.as_user(pg_temp.u('ca_a'));
  PERFORM pg_temp.expect_state($q$SELECT * FROM public.authenticate_testing_center_api_token(repeat('a', 64), NULL)$q$,
                               '42501', 'authenticated cannot call authenticate_testing_center_api_token');
END $$;

RESET ROLE;

-- ---------------------------------------------------------------------------------------------
-- authenticate_testing_center_api_token (as the service role would)
-- ---------------------------------------------------------------------------------------------
DO $$
DECLARE
  open_tok text := (SELECT token FROM pg_temp.minted WHERE name = 'a_open');
  cidr_tok text := (SELECT token FROM pg_temp.minted WHERE name = 'a_cidr');
  rec record;
BEGIN
  SELECT * INTO rec FROM public.authenticate_testing_center_api_token(pg_temp.hash(open_tok), NULL);
  PERFORM pg_temp.ok(rec.testing_center_id = 990911 AND rec.ip_allowed AND rec.center_enabled,
                     'open token: allowed from anywhere');
  PERFORM pg_temp.ok((rec.hid_config ->> 'version') = '1', 'hid_config is returned');
  PERFORM pg_temp.ok(rec.allow_photo IS FALSE, 'a token minted without p_allow_photo may not ask for photos');
  PERFORM pg_temp.ok((SELECT allow_photo FROM public.authenticate_testing_center_api_token(
                        pg_temp.hash((SELECT token FROM pg_temp.minted WHERE name = 'a_photo')), NULL)),
                     'a token minted with p_allow_photo => true may ask for photos');
  PERFORM pg_temp.ok((SELECT last_used_at IS NOT NULL FROM public.testing_center_api_tokens WHERE id = rec.token_id),
                     'last_used_at is set on an accepted call');

  PERFORM pg_temp.ok((SELECT ip_allowed FROM public.authenticate_testing_center_api_token(pg_temp.hash(cidr_tok), '203.0.113.77')),
                     'cidr token: IPv4 address inside the network');
  PERFORM pg_temp.ok((SELECT ip_allowed FROM public.authenticate_testing_center_api_token(pg_temp.hash(cidr_tok), '2001:db8:0:1::5')),
                     'cidr token: IPv6 address inside the network');
  PERFORM pg_temp.ok(NOT (SELECT ip_allowed FROM public.authenticate_testing_center_api_token(pg_temp.hash(cidr_tok), '198.51.100.1')),
                     'cidr token: address outside');
  PERFORM pg_temp.ok(NOT (SELECT ip_allowed FROM public.authenticate_testing_center_api_token(pg_temp.hash(cidr_tok), NULL)),
                     'cidr token: unknown address is refused');
  PERFORM pg_temp.ok(NOT (SELECT ip_allowed FROM public.authenticate_testing_center_api_token(pg_temp.hash(cidr_tok), 'garbage')),
                     'cidr token: unparseable address is refused, not an error');
  PERFORM pg_temp.ok(NOT EXISTS (SELECT 1 FROM public.authenticate_testing_center_api_token(pg_temp.hash('ptc_unknown'), NULL)),
                     'unknown token: no row');

  UPDATE public.testing_centers SET enabled = false WHERE id = 990911;
  PERFORM pg_temp.ok(NOT (SELECT center_enabled FROM public.authenticate_testing_center_api_token(pg_temp.hash(open_tok), NULL)),
                     'disabled center is reported');
  UPDATE public.testing_centers SET enabled = true WHERE id = 990911;
END $$;

-- ---------------------------------------------------------------------------------------------
-- revoke_testing_center_api_token
-- ---------------------------------------------------------------------------------------------
SET LOCAL ROLE authenticated;
DO $$
DECLARE
  a_open uuid := (SELECT id FROM pg_temp.minted WHERE name = 'a_open');
  b_admin uuid := (SELECT id FROM pg_temp.minted WHERE name = 'b_admin');
BEGIN
  PERFORM pg_temp.as_user(pg_temp.u('ca_a'));
  PERFORM pg_temp.expect_state(format('SELECT public.revoke_testing_center_api_token(%L)', b_admin), '42501',
                               'a center admin cannot revoke another center''s token');
  PERFORM pg_temp.expect_state(format('SELECT public.revoke_testing_center_api_token(%L)', gen_random_uuid()), '42501',
                               'an unknown token id raises the same error');
  PERFORM pg_temp.as_user(pg_temp.u('proc_a'));
  PERFORM pg_temp.expect_state(format('SELECT public.revoke_testing_center_api_token(%L)', a_open), '42501',
                               'a proctor cannot revoke');
  PERFORM pg_temp.as_user(pg_temp.u('ca_a'));
  PERFORM pg_temp.ok(public.revoke_testing_center_api_token(a_open), 'center admin revokes their token');
  PERFORM pg_temp.ok(NOT public.revoke_testing_center_api_token(a_open), 'revoking again returns false');
  PERFORM pg_temp.ok((SELECT revoked_by FROM public.testing_center_api_tokens WHERE id = a_open) = pg_temp.u('ca_a'),
                     'revoked_by is the caller');
END $$;
RESET ROLE;

DO $$ BEGIN
  PERFORM pg_temp.ok(NOT EXISTS (
    SELECT 1 FROM public.authenticate_testing_center_api_token(pg_temp.hash((SELECT token FROM pg_temp.minted WHERE name = 'a_open')), NULL)),
    'a revoked token no longer authenticates');
END $$;

-- ---------------------------------------------------------------------------------------------
-- Audit log: RLS and immutability
-- ---------------------------------------------------------------------------------------------
INSERT INTO public.testing_center_api_lookup_events
  (id, testing_center_id, token_id, outcome, outcome_code, card_fingerprint, student_sis_user_id, student_uid, request_ip)
VALUES
  (990921, 990911, (SELECT id FROM pg_temp.minted WHERE name = 'a_cidr'), 'success', 'found', 'fp_0123456789ab',
   1234567, 'husky.j@northeastern.edu', '203.0.113.77'),
  (990922, 990912, (SELECT id FROM pg_temp.minted WHERE name = 'b_admin'), 'rejected', 'card_not_found', NULL, NULL, NULL, NULL);
-- photo_returned is insertable despite the immutability triggers, and defaults to false.
INSERT INTO public.testing_center_api_lookup_events
  (id, testing_center_id, token_id, outcome, outcome_code, student_uid, photo_returned)
VALUES
  (990923, 990911, (SELECT id FROM pg_temp.minted WHERE name = 'a_photo'), 'success', 'found',
   'husky.j@northeastern.edu', true),
  (990924, 990911, (SELECT id FROM pg_temp.minted WHERE name = 'a_cidr'), 'rejected', 'photo_not_permitted', NULL, false);

DO $$ BEGIN
  PERFORM pg_temp.ok((SELECT NOT photo_returned FROM public.testing_center_api_lookup_events WHERE id = 990921),
                     'photo_returned defaults to false');
  PERFORM pg_temp.ok((SELECT photo_returned FROM public.testing_center_api_lookup_events WHERE id = 990923),
                     'photo_returned can be recorded');
END $$;

DO $$ BEGIN
  PERFORM pg_temp.expect_state($q$INSERT INTO public.testing_center_api_lookup_events (testing_center_id, token_id, outcome, outcome_code) VALUES (990911, (SELECT id FROM pg_temp.minted WHERE name = 'a_cidr'), 'success', 'Not A Code')$q$,
                               '23514', 'outcome_code format is checked');
  PERFORM pg_temp.expect_state($q$UPDATE public.testing_center_api_lookup_events SET outcome = 'error' WHERE id = 990921$q$,
                               '42501', 'events cannot be updated, even by postgres');
  PERFORM pg_temp.expect_state($q$DELETE FROM public.testing_center_api_lookup_events WHERE id = 990921$q$,
                               '42501', 'events cannot be deleted without the retention GUC');
  PERFORM pg_temp.expect_state($q$TRUNCATE public.testing_center_api_lookup_events$q$,
                               '42501', 'events cannot be truncated');
  PERFORM pg_temp.ok(NOT has_table_privilege('service_role', 'public.testing_center_api_lookup_events', 'UPDATE'),
                     'service_role has no UPDATE on events');
  PERFORM pg_temp.ok(NOT has_function_privilege('anon', 'public.create_testing_center_api_token(bigint, text, cidr[], boolean)', 'EXECUTE')
                     AND NOT has_function_privilege('anon', 'public.revoke_testing_center_api_token(uuid)', 'EXECUTE')
                     AND NOT has_function_privilege('anon', 'public.authenticate_testing_center_api_token(text, text)', 'EXECUTE')
                     AND NOT has_function_privilege('authenticated', 'public.authenticate_testing_center_api_token(text, text)', 'EXECUTE'),
                     'catalog: anon cannot call the RPCs; authenticated cannot call the token check');
  PERFORM pg_temp.ok(has_function_privilege('authenticated', 'public.create_testing_center_api_token(bigint, text, cidr[], boolean)', 'EXECUTE'),
                     'catalog: authenticated can call create_testing_center_api_token');
  PERFORM pg_temp.ok((SELECT count(*) FROM pg_proc p JOIN pg_namespace ns ON ns.oid = p.pronamespace
                      WHERE ns.nspname = 'public' AND p.proname = 'create_testing_center_api_token') = 1,
                     'catalog: exactly one create_testing_center_api_token (the old signature is gone)');
  PERFORM pg_temp.ok(has_column_privilege('authenticated', 'public.testing_center_api_tokens', 'allow_photo', 'SELECT')
                     AND NOT has_column_privilege('authenticated', 'public.testing_center_api_tokens', 'token_hash', 'SELECT'),
                     'catalog: authenticated reads allow_photo but not token_hash');
END $$;

SET LOCAL ROLE authenticated;
DO $$ BEGIN
  PERFORM pg_temp.as_user(pg_temp.u('ca_a'));
  PERFORM pg_temp.ok((SELECT array_agg(id ORDER BY id) FROM public.testing_center_api_lookup_events)
                     = ARRAY[990921::bigint, 990923, 990924],
                     'center admin A sees only A''s events');
  PERFORM pg_temp.expect_state($q$INSERT INTO public.testing_center_api_lookup_events (testing_center_id, token_id, outcome, outcome_code) VALUES (990911, (SELECT id FROM pg_temp.minted WHERE name = 'a_cidr'), 'success', 'found')$q$,
                               '42501', 'clients cannot write events');
  PERFORM pg_temp.as_user(pg_temp.u('proc_a'));
  PERFORM pg_temp.ok((SELECT count(*) FROM public.testing_center_api_lookup_events) = 0, 'a proctor sees no API events');
  PERFORM pg_temp.as_user(pg_temp.u('admin'));
  PERFORM pg_temp.ok((SELECT count(*) FROM public.testing_center_api_lookup_events WHERE id IN (990921, 990922, 990923, 990924)) = 4,
                     'a platform admin sees every center''s events');
END $$;
RESET ROLE;

-- The per-token rate limit reuses consume_proctor_rate_limit with the token id as the actor.
DO $$
DECLARE tok uuid := (SELECT id FROM pg_temp.minted WHERE name = 'a_cidr');
BEGIN
  PERFORM pg_temp.ok(public.consume_proctor_rate_limit(tok, 'prairietest_card_lookup', 2, 60), 'first call within limit');
  PERFORM pg_temp.ok(public.consume_proctor_rate_limit(tok, 'prairietest_card_lookup', 2, 60), 'second call within limit');
  PERFORM pg_temp.ok(NOT public.consume_proctor_rate_limit(tok, 'prairietest_card_lookup', 2, 60), 'third call over the limit');
END $$;

-- Every new function pins search_path.
DO $$ BEGIN
  PERFORM pg_temp.ok(NOT EXISTS (
    SELECT 1 FROM pg_proc p JOIN pg_namespace ns ON ns.oid = p.pronamespace
    WHERE ns.nspname = 'public'
      AND p.proname IN ('create_testing_center_api_token', 'revoke_testing_center_api_token',
                        'authenticate_testing_center_api_token')
      AND NOT (coalesce(p.proconfig, ARRAY[]::text[]) @> ARRAY['search_path=""'])
  ), 'catalog: every new function sets search_path to empty');
END $$;

\echo 'prairietest-card-lookup-api: all checks passed'
ROLLBACK;
