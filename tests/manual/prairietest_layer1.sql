-- Proof harness for the PrairieTest CBTF integration, Layer 1 (migration 20261216120000_prairietest_cbtf_self_reviews.sql).
--
-- Run from the repo root against a migrated local Supabase. Everything happens in one transaction
-- that ends in ROLLBACK, so it leaves no fixtures behind, and it builds its own classes, users and
-- assignments, so it needs no seed data:
--
--   psql postgresql://postgres:postgres@127.0.0.1:54322/postgres \
--     -v ON_ERROR_STOP=1 -f tests/manual/prairietest_layer1.sql
--
-- now() is fixed for the whole transaction, so "before", "during" and "after" an exam window are
-- produced by moving the window around now() rather than by waiting. Users are impersonated the
-- way PostgREST does it: SET LOCAL ROLE authenticated plus request.jwt.claims and request.headers
-- (the X-Forwarded-For address is what prairietest_request_ip() reads).
--
-- The run ends with one line per check and raises if any failed.

\set ON_ERROR_STOP on
\pset pager off
\timing off

BEGIN;
SET LOCAL client_min_messages = error;
\o /dev/null

CREATE TEMP TABLE pt_results (ord serial, name text, ok boolean, detail text) ON COMMIT DROP;
CREATE TEMP TABLE fx (k text PRIMARY KEY, v text) ON COMMIT DROP;
CREATE TEMP TABLE pt_bcast (ord serial, channel text, payload jsonb) ON COMMIT DROP;
GRANT ALL ON pt_bcast TO authenticated, service_role;
GRANT SELECT ON fx TO authenticated;
GRANT ALL ON SEQUENCE pt_bcast_ord_seq TO authenticated, service_role;

-- Capture Realtime broadcasts instead of sending them (rolled back with everything else).
CREATE OR REPLACE FUNCTION public.safe_broadcast(p_payload jsonb, p_event text, p_channel text, p_private boolean)
RETURNS void LANGUAGE sql AS $$ INSERT INTO pg_temp.pt_bcast (channel, payload) VALUES (p_channel, p_payload); $$;

CREATE FUNCTION pg_temp.ok(p_name text, p_ok boolean, p_detail text DEFAULT NULL) RETURNS void
LANGUAGE sql AS $$ INSERT INTO pg_temp.pt_results (name, ok, detail) VALUES (p_name, COALESCE(p_ok, false), p_detail); $$;

CREATE FUNCTION pg_temp.fx(p_k text) RETURNS text LANGUAGE sql STABLE AS $$ SELECT v FROM pg_temp.fx WHERE k = p_k $$;
GRANT EXECUTE ON FUNCTION pg_temp.fx(text) TO authenticated;

-- Impersonation. Call, then SET LOCAL ROLE authenticated; RESET ROLE afterwards.
CREATE FUNCTION pg_temp.act_as(p_user uuid, p_ip text) RETURNS void LANGUAGE sql AS $$
  SELECT set_config('request.jwt.claims', json_build_object('sub', p_user, 'role', 'authenticated')::text, true),
         set_config('request.headers', CASE WHEN p_ip IS NULL THEN '{}' ELSE json_build_object('x-forwarded-for', p_ip || ', 10.255.0.1')::text END, true);
$$;
CREATE FUNCTION pg_temp.as_service() RETURNS void LANGUAGE sql AS $$
  SELECT set_config('request.jwt.claims', '{"role":"service_role"}', true),
         set_config('request.headers', '{}', true);
$$;

CREATE FUNCTION pg_temp.mk_user(p_email text, p_class bigint, p_role public.app_role) RETURNS uuid
LANGUAGE plpgsql AS $$
DECLARE
  v_uid uuid := gen_random_uuid();
  v_priv uuid;
  v_pub uuid;
BEGIN
  INSERT INTO auth.users (id, email, instance_id, aud, role) VALUES (v_uid, p_email, '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated');
  INSERT INTO public.profiles (name, class_id, is_private_profile) VALUES (p_email, p_class, true) RETURNING id INTO v_priv;
  INSERT INTO public.profiles (name, class_id, is_private_profile) VALUES ('anon ' || p_email, p_class, false) RETURNING id INTO v_pub;
  INSERT INTO public.user_roles (user_id, class_id, role, private_profile_id, public_profile_id) VALUES (v_uid, p_class, p_role, v_priv, v_pub);
  INSERT INTO pg_temp.fx VALUES (p_email || ':uid', v_uid::text), (p_email || ':profile', v_priv::text);
  RETURN v_uid;
END;
$$;

-- An assignment with a self-review rubric (one required check, so an unannotated review is
-- incomplete), a grading-review rubric and a code-walk rubric.
CREATE FUNCTION pg_temp.mk_assignment(p_key text, p_class bigint, p_repo_mode public.assignment_repo_mode, p_groups boolean)
RETURNS bigint LANGUAGE plpgsql AS $$
DECLARE
  v_setting bigint;
  v_a bigint;
  v_self bigint;
  v_grading bigint;
  v_cw bigint;
  v_part bigint;
  v_crit bigint;
  v_check bigint;
  v_cw_part bigint;
  v_cw_crit bigint;
BEGIN
  INSERT INTO public.assignment_self_review_settings (class_id, enabled, deadline_offset) VALUES (p_class, true, 2) RETURNING id INTO v_setting;
  INSERT INTO public.assignments (class_id, title, slug, due_date, release_date, group_config, self_review_setting_id, repo_mode,
                                  protect_block_force_push)
  VALUES (p_class, p_key, p_key, now() - interval '1 day', now() - interval '10 days',
          CASE WHEN p_groups THEN 'groups' ELSE 'individual' END::public.assignment_group_mode, v_setting, p_repo_mode,
          p_repo_mode <> 'none')
  RETURNING id INTO v_a;

  INSERT INTO public.rubrics (name, class_id, assignment_id, review_round, hide_unless_assigned)
  VALUES (p_key || ' self review', p_class, v_a, 'self-review', false) RETURNING id INTO v_self;
  INSERT INTO public.rubric_parts (class_id, rubric_id, name, ordinal, assignment_id) VALUES (p_class, v_self, 'Part', 1, v_a) RETURNING id INTO v_part;
  INSERT INTO public.rubric_criteria (rubric_id, name, total_points, is_additive, class_id, rubric_part_id, assignment_id, ordinal, min_checks_per_submission)
  VALUES (v_self, 'Find the bug', 10, true, p_class, v_part, v_a, 1, 1) RETURNING id INTO v_crit;
  INSERT INTO public.rubric_checks (rubric_criteria_id, name, ordinal, is_annotation, points, class_id, is_required, assignment_id, rubric_id)
  VALUES (v_crit, 'Bug located', 1, false, 10, p_class, true, v_a, v_self) RETURNING id INTO v_check;

  INSERT INTO public.rubrics (name, class_id, assignment_id, review_round) VALUES (p_key || ' grading', p_class, v_a, 'grading-review') RETURNING id INTO v_grading;
  INSERT INTO public.rubrics (name, class_id, assignment_id, review_round) VALUES (p_key || ' code walk', p_class, v_a, 'code-walk') RETURNING id INTO v_cw;
  INSERT INTO public.rubric_parts (class_id, rubric_id, name, ordinal, assignment_id) VALUES (p_class, v_cw, 'CW part', 1, v_a) RETURNING id INTO v_cw_part;
  INSERT INTO public.rubric_criteria (rubric_id, name, total_points, is_additive, class_id, rubric_part_id, assignment_id, ordinal)
  VALUES (v_cw, 'Explains fix', 5, true, p_class, v_cw_part, v_a, 1) RETURNING id INTO v_cw_crit;

  UPDATE public.assignments SET self_review_rubric_id = v_self, grading_rubric_id = v_grading WHERE id = v_a;

  INSERT INTO pg_temp.fx VALUES
    (p_key, v_a::text), (p_key || ':self_rubric', v_self::text), (p_key || ':grading_rubric', v_grading::text),
    (p_key || ':cw_rubric', v_cw::text), (p_key || ':check', v_check::text), (p_key || ':crit', v_crit::text),
    (p_key || ':cw_crit', v_cw_crit::text);
  RETURN v_a;
END;
$$;

CREATE FUNCTION pg_temp.event(p_id text, p_type text, p_created timestamptz, p_data jsonb) RETURNS jsonb
LANGUAGE sql AS $$
  SELECT jsonb_build_object('id', p_id, 'api_version', '2023-07-18', 'created', p_created, 'type', p_type, 'data', p_data);
$$;

CREATE FUNCTION pg_temp.allow(p_class bigint, p_id text, p_created timestamptz, p_uid text, p_exam text,
                              p_start timestamptz, p_end timestamptz, p_cidrs text[]) RETURNS jsonb
LANGUAGE sql AS $$
  SELECT public.apply_prairietest_webhook_event(
    p_class, p_id, 'allow_access', p_created,
    pg_temp.event(p_id, 'allow_access', p_created, jsonb_build_object(
      'user_uid', p_uid, 'user_uin', '123', 'exam_uuid', p_exam,
      'start', p_start, 'end', p_end, 'cidr_blocks', to_jsonb(p_cidrs))));
$$;

-- ---------------------------------------------------------------------------------------------
-- Fixtures
-- ---------------------------------------------------------------------------------------------

DO $fixtures$
DECLARE
  v_a bigint;
  v_b bigint;
  v_uc1 bigint;
  v_uc2 bigint;
  v_b_exam bigint;
  v_group bigint;
  v_sub bigint;
BEGIN
  INSERT INTO public.classes (name, slug) VALUES ('PT Harness A', 'pt-harness-a') RETURNING id INTO v_a;
  INSERT INTO public.classes (name, slug) VALUES ('PT Harness B', 'pt-harness-b') RETURNING id INTO v_b;
  INSERT INTO pg_temp.fx VALUES ('class_a', v_a::text), ('class_b', v_b::text);

  PERFORM pg_temp.mk_user('pt-instructor@harness.test', v_a, 'instructor');
  PERFORM pg_temp.mk_user('pt-grader@harness.test', v_a, 'grader');
  PERFORM pg_temp.mk_user('alice@harness.test', v_a, 'student');
  PERFORM pg_temp.mk_user('bob@harness.test', v_a, 'student');
  PERFORM pg_temp.mk_user('carol@harness.test', v_a, 'student');
  PERFORM pg_temp.mk_user('dave@harness.test', v_a, 'student');
  PERFORM pg_temp.mk_user('erin@harness.test', v_b, 'student');

  -- Use Case 1: group code assignment, Alice and Bob in one group.
  v_uc1 := pg_temp.mk_assignment('uc1', v_a, 'template_only_staff', true);
  INSERT INTO public.assignment_groups (name, class_id, assignment_id) VALUES ('g1', v_a, v_uc1) RETURNING id INTO v_group;
  INSERT INTO public.assignment_groups_members (assignment_group_id, class_id, assignment_id, profile_id, added_by)
  SELECT v_group, v_a, v_uc1, pg_temp.fx(n || ':profile')::uuid, pg_temp.fx('pt-instructor@harness.test:profile')::uuid
  FROM unnest(ARRAY['alice@harness.test', 'bob@harness.test']) n;
  INSERT INTO public.submissions (assignment_id, class_id, assignment_group_id, sha, repository, run_attempt, run_number)
  VALUES (v_uc1, v_a, v_group, 'sha-uc1-1', 'org/uc1-g1', 1, 1) RETURNING id INTO v_sub;
  INSERT INTO pg_temp.fx VALUES ('uc1:group', v_group::text), ('uc1:sub1', v_sub::text);

  -- Use Case 2: instructor-provisioned exam (repo_mode none), individual.
  v_uc2 := pg_temp.mk_assignment('uc2', v_a, 'none', false);

  -- A second class with its own exam, for per-class expiry.
  v_b_exam := pg_temp.mk_assignment('bexam', v_b, 'template_only_staff', false);
  INSERT INTO public.submissions (assignment_id, class_id, profile_id, sha, repository, run_attempt, run_number)
  VALUES (v_b_exam, v_b, pg_temp.fx('erin@harness.test:profile')::uuid, 'sha-b-1', 'org/b-erin', 1, 1) RETURNING id INTO v_sub;
  INSERT INTO pg_temp.fx VALUES ('bexam:sub1', v_sub::text);
END
$fixtures$;

-- Link the exams (service role, as the CLI or an Edge Function would).
SELECT pg_temp.as_service();
SELECT public.upsert_assignment_prairietest_exam(pg_temp.fx('uc1')::bigint, '11111111-1111-1111-1111-111111111111', pg_temp.fx('uc1:cw_rubric')::bigint) IS NOT NULL AS linked_uc1 \gset
SELECT public.upsert_assignment_prairietest_exam(pg_temp.fx('uc2')::bigint, '22222222-2222-2222-2222-222222222222', pg_temp.fx('uc2:cw_rubric')::bigint, true, true, true) IS NOT NULL AS linked_uc2 \gset
SELECT public.upsert_assignment_prairietest_exam(pg_temp.fx('bexam')::bigint, '33333333-3333-3333-3333-333333333333', pg_temp.fx('bexam:grading_rubric')::bigint) IS NOT NULL AS linked_b \gset

SELECT pg_temp.ok('binding: self-review rubric forced to hide_unless_assigned',
  (SELECT hide_unless_assigned FROM public.rubrics WHERE id = pg_temp.fx('uc1:self_rubric')::bigint));
SELECT pg_temp.ok('binding: linking an exam creates the course config row',
  EXISTS (SELECT 1 FROM public.course_prairietest_configs WHERE class_id = pg_temp.fx('class_a')::bigint));

DO $$ BEGIN
  PERFORM public.upsert_assignment_prairietest_exam(pg_temp.fx('uc2')::bigint, '11111111-1111-1111-1111-111111111111', pg_temp.fx('uc2:cw_rubric')::bigint);
  PERFORM set_config('pt.out', 'accepted', true);
EXCEPTION WHEN unique_violation THEN PERFORM set_config('pt.out', 'refused', true); END $$;
SELECT pg_temp.ok('binding: one assignment per (class, exam_uuid)', current_setting('pt.out') = 'refused');

DO $$ BEGIN
  PERFORM public.upsert_assignment_prairietest_exam(pg_temp.fx('uc1')::bigint, '11111111-1111-1111-1111-111111111111', pg_temp.fx('uc1:self_rubric')::bigint);
  PERFORM set_config('pt.out', 'accepted', true);
EXCEPTION WHEN invalid_parameter_value THEN PERFORM set_config('pt.out', 'refused', true); END $$;
SELECT pg_temp.ok('binding: release rubric must be grading-review or code-walk', current_setting('pt.out') = 'refused');

DO $$ BEGIN
  PERFORM public.upsert_assignment_prairietest_exam(pg_temp.fx('uc1')::bigint, '11111111-1111-1111-1111-111111111111', pg_temp.fx('uc1:cw_rubric')::bigint, true, true, false);
  PERFORM set_config('pt.out', 'accepted', true);
EXCEPTION WHEN invalid_parameter_value THEN PERFORM set_config('pt.out', 'refused', true); END $$;
SELECT pg_temp.ok('binding: hidden submissions need repo_mode none', current_setting('pt.out') = 'refused');

-- ---------------------------------------------------------------------------------------------
-- 1. Review identity: no shared self-review is pre-created for an exam assignment
-- ---------------------------------------------------------------------------------------------
SELECT pg_temp.ok('identity: the pre-link submission keeps its shared grading review (owner NULL)',
  EXISTS (SELECT 1 FROM public.submission_reviews sr WHERE sr.submission_id = pg_temp.fx('uc1:sub1')::bigint
          AND sr.rubric_id = pg_temp.fx('uc1:grading_rubric')::bigint AND sr.review_owner_profile_id IS NULL));

-- ---------------------------------------------------------------------------------------------
-- 2. Webhooks: check-in, group freeze, per-student reviews, duplicates, ordering
-- ---------------------------------------------------------------------------------------------
-- Before check-in, from the CBTF network: the self-review rubric is hidden.
SELECT pg_temp.act_as(pg_temp.fx('alice@harness.test:uid')::uuid, '10.1.4.5');
SET LOCAL ROLE authenticated;
SELECT count(*) AS n FROM public.rubrics WHERE id = pg_temp.fx('uc1:self_rubric')::bigint \gset before_
SELECT count(*) AS n FROM public.rubric_checks WHERE rubric_id = pg_temp.fx('uc1:self_rubric')::bigint \gset beforechecks_
RESET ROLE;
SELECT pg_temp.ok('rls before: the self-review rubric is hidden before check-in', :before_n = 0 AND :beforechecks_n = 0);

SELECT pg_temp.as_service();
SELECT pg_temp.allow(pg_temp.fx('class_a')::bigint, 'evt-alice-1', now() - interval '5 minutes', '  Alice@Harness.test ',
  '11111111-1111-1111-1111-111111111111', now() - interval '10 minutes', now() + interval '50 minutes', ARRAY['10.1.0.0/16']) AS r \gset
SELECT pg_temp.ok('webhook: allow_access for Alice applied and started her attempt',
  (:'r'::jsonb)->>'status' = 'applied' AND (:'r'::jsonb)->>'action' = 'started', :'r');
SELECT pg_temp.ok('webhook: user_uid normalized to lower(btrim())',
  EXISTS (SELECT 1 FROM public.prairietest_allow_access WHERE user_uid = 'alice@harness.test'));
SELECT pg_temp.ok('freeze: the group''s active submission is frozen on the first member''s check-in',
  (SELECT frozen_at IS NOT NULL AND is_active FROM public.submissions WHERE id = pg_temp.fx('uc1:sub1')::bigint));

SELECT pg_temp.allow(pg_temp.fx('class_a')::bigint, 'evt-bob-1', now() - interval '4 minutes', 'bob@harness.test',
  '11111111-1111-1111-1111-111111111111', now() - interval '10 minutes', now() + interval '50 minutes', ARRAY['10.1.0.0/16']) AS r \gset
SELECT pg_temp.ok('identity: each group member gets an isolated self-review on the same frozen submission',
  (SELECT count(DISTINCT review_owner_profile_id) FROM public.submission_reviews
   WHERE submission_id = pg_temp.fx('uc1:sub1')::bigint AND rubric_id = pg_temp.fx('uc1:self_rubric')::bigint) = 2
  AND NOT EXISTS (SELECT 1 FROM public.submission_reviews WHERE submission_id = pg_temp.fx('uc1:sub1')::bigint
                  AND rubric_id = pg_temp.fx('uc1:self_rubric')::bigint AND review_owner_profile_id IS NULL));
SELECT pg_temp.ok('scheduling: exam review assignments are deadline_source prairietest, due at access_end, hard deadline',
  (SELECT bool_and(ra.deadline_source = 'prairietest' AND ra.due_date = now() + interval '50 minutes' AND ra.hard_deadline)
   FROM public.review_assignments ra JOIN public.prairietest_exam_attempts pea ON pea.review_assignment_id = ra.id
   WHERE pea.assignment_id = pg_temp.fx('uc1')::bigint));

INSERT INTO fx SELECT 'alice:review', submission_review_id::text FROM public.prairietest_exam_attempts
  WHERE assignment_id = pg_temp.fx('uc1')::bigint AND student_profile_id = pg_temp.fx('alice@harness.test:profile')::uuid;
INSERT INTO fx SELECT 'bob:review', submission_review_id::text FROM public.prairietest_exam_attempts
  WHERE assignment_id = pg_temp.fx('uc1')::bigint AND student_profile_id = pg_temp.fx('bob@harness.test:profile')::uuid;
INSERT INTO fx SELECT 'alice:ra', review_assignment_id::text FROM public.prairietest_exam_attempts
  WHERE assignment_id = pg_temp.fx('uc1')::bigint AND student_profile_id = pg_temp.fx('alice@harness.test:profile')::uuid;

SELECT pg_temp.ok('realtime: Alice''s review goes to the graders channel and her own channel only',
  EXISTS (SELECT 1 FROM pt_bcast WHERE channel = 'submission:' || pg_temp.fx('uc1:sub1') || ':profile_id:' || pg_temp.fx('alice@harness.test:profile')
          AND payload->'row_ids' @> to_jsonb(ARRAY[pg_temp.fx('alice:review')::bigint]))
  AND NOT EXISTS (SELECT 1 FROM pt_bcast WHERE channel = 'submission:' || pg_temp.fx('uc1:sub1') || ':profile_id:' || pg_temp.fx('bob@harness.test:profile')
          AND payload->'row_ids' @> to_jsonb(ARRAY[pg_temp.fx('alice:review')::bigint])));

SELECT pg_temp.allow(pg_temp.fx('class_a')::bigint, 'evt-alice-1', now() - interval '5 minutes', 'alice@harness.test',
  '11111111-1111-1111-1111-111111111111', now() - interval '10 minutes', now() + interval '50 minutes', ARRAY['10.1.0.0/16']) AS r \gset
SELECT pg_temp.ok('webhook: a redelivered event id is a duplicate', (:'r'::jsonb)->>'status' = 'duplicate', :'r');

SELECT pg_temp.allow(pg_temp.fx('class_a')::bigint, 'evt-alice-0', now() - interval '30 minutes', 'alice@harness.test',
  '11111111-1111-1111-1111-111111111111', now() - interval '10 minutes', now() + interval '5 minutes', ARRAY['10.1.0.0/16']) AS r \gset
SELECT pg_temp.ok('webhook: an older event is ignored_stale and does not shorten the window',
  (:'r'::jsonb)->>'status' = 'ignored_stale'
  AND (SELECT access_end FROM public.prairietest_allow_access WHERE user_uid = 'alice@harness.test') = now() + interval '50 minutes', :'r');

SELECT pg_temp.allow(pg_temp.fx('class_a')::bigint, 'evt-alice-0a', now() - interval '5 minutes', 'alice@harness.test',
  '11111111-1111-1111-1111-111111111111', now() - interval '10 minutes', now() + interval '6 minutes', ARRAY['10.1.0.0/16']) AS r \gset
SELECT pg_temp.ok('webhook: equal created time, smaller event id loses the tie-break', (:'r'::jsonb)->>'status' = 'ignored_stale', :'r');
SELECT pg_temp.allow(pg_temp.fx('class_a')::bigint, 'evt-alice-1z', now() - interval '5 minutes', 'alice@harness.test',
  '11111111-1111-1111-1111-111111111111', now() - interval '10 minutes', now() + interval '55 minutes', ARRAY['10.1.0.0/16']) AS r \gset
SELECT pg_temp.ok('webhook: equal created time, larger event id wins the tie-break and moves the window',
  (:'r'::jsonb)->>'status' = 'applied' AND (:'r'::jsonb)->>'action' = 'window_updated'
  AND (SELECT due_date FROM public.review_assignments WHERE id = pg_temp.fx('alice:ra')::bigint) = now() + interval '55 minutes', :'r');

SELECT pg_temp.allow(pg_temp.fx('class_a')::bigint, 'evt-ghost', now(), 'nobody@harness.test',
  '11111111-1111-1111-1111-111111111111', now() - interval '1 minute', now() + interval '1 hour', ARRAY['10.1.0.0/16']) AS r \gset
SELECT pg_temp.ok('webhook: an unknown student is unmatched_user', (:'r'::jsonb)->>'status' = 'unmatched_user', :'r');
SELECT pg_temp.allow(pg_temp.fx('class_a')::bigint, 'evt-noexam', now(), 'alice@harness.test',
  '99999999-9999-9999-9999-999999999999', now() - interval '1 minute', now() + interval '1 hour', ARRAY['10.1.0.0/16']) AS r \gset
SELECT pg_temp.ok('webhook: an unlinked exam is unmatched_exam', (:'r'::jsonb)->>'status' = 'unmatched_exam', :'r');
SELECT pg_temp.ok('webhook: every delivery is logged once with its status',
  (SELECT count(*) FROM public.prairietest_webhook_events WHERE class_id = pg_temp.fx('class_a')::bigint) = 7
  AND (SELECT status FROM public.prairietest_webhook_events WHERE event_id = 'evt-ghost') = 'unmatched_user');

-- Missing submission: Dave (no submission) checks in for the provisioned exam; publishing binds him.
SELECT pg_temp.allow(pg_temp.fx('class_a')::bigint, 'evt-dave-1', now() - interval '1 minute', 'dave@harness.test',
  '22222222-2222-2222-2222-222222222222', now() - interval '5 minutes', now() + interval '1 hour', ARRAY['10.1.0.0/16']) AS r \gset
SELECT pg_temp.ok('webhook: no submission yet -> missing_submission, attempt waiting',
  (:'r'::jsonb)->>'status' = 'missing_submission' AND (:'r'::jsonb)->>'attempt_state' = 'waiting_for_submission', :'r');

-- ---------------------------------------------------------------------------------------------
-- 3. Freeze
-- ---------------------------------------------------------------------------------------------
INSERT INTO public.submissions (assignment_id, class_id, assignment_group_id, sha, repository, run_attempt, run_number)
VALUES (pg_temp.fx('uc1')::bigint, pg_temp.fx('class_a')::bigint, pg_temp.fx('uc1:group')::bigint, 'sha-uc1-2', 'org/uc1-g1', 2, 2)
RETURNING id AS sub2, is_active AS sub2_active \gset
INSERT INTO fx VALUES ('uc1:sub2', :'sub2');
SELECT pg_temp.ok('freeze: a push after the freeze is recorded inactive; the frozen submission stays active',
  NOT :'sub2_active'::boolean AND (SELECT is_active FROM public.submissions WHERE id = pg_temp.fx('uc1:sub1')::bigint));
SELECT pg_temp.ok('freeze: submission_promote_to_active reports superseded and changes nothing',
  public.submission_promote_to_active(pg_temp.fx('uc1:sub2')::bigint) = 'superseded'
  AND (SELECT is_active FROM public.submissions WHERE id = pg_temp.fx('uc1:sub1')::bigint));
DO $$ BEGIN
  UPDATE public.submissions SET is_active = false WHERE id = pg_temp.fx('uc1:sub1')::bigint;
  PERFORM set_config('pt.out', 'accepted', true);
EXCEPTION WHEN object_not_in_prerequisite_state THEN PERFORM set_config('pt.out', 'refused', true); END $$;
SELECT pg_temp.ok('freeze: no path can deactivate a frozen submission', current_setting('pt.out') = 'refused');

SELECT pg_temp.act_as(pg_temp.fx('pt-instructor@harness.test:uid')::uuid, '192.0.2.10');
SET LOCAL ROLE authenticated;
DO $$ BEGIN
  PERFORM public.submission_set_active(pg_temp.fx('uc1:sub2')::bigint);
  PERFORM set_config('pt.out', 'accepted', true);
EXCEPTION WHEN object_not_in_prerequisite_state THEN PERFORM set_config('pt.out', 'refused', true); END $$;
DO $$ BEGIN
  UPDATE public.submissions SET frozen_at = NULL WHERE id = pg_temp.fx('uc1:sub1')::bigint;
  PERFORM set_config('pt.out2', 'accepted', true);
EXCEPTION WHEN insufficient_privilege THEN PERFORM set_config('pt.out2', 'refused', true); END $$;
RESET ROLE;
SELECT pg_temp.ok('freeze: staff "make active" is refused while frozen', current_setting('pt.out') = 'refused');
SELECT pg_temp.ok('freeze: staff cannot clear frozen_at with a direct update', current_setting('pt.out2') = 'refused');

-- ---------------------------------------------------------------------------------------------
-- 4. Scheduling isolation
-- ---------------------------------------------------------------------------------------------
UPDATE public.assignments SET due_date = due_date + interval '3 days' WHERE id = pg_temp.fx('uc1')::bigint;
INSERT INTO public.assignment_due_date_exceptions (class_id, assignment_id, student_id, creator_id, hours, minutes, tokens_consumed)
VALUES (pg_temp.fx('class_a')::bigint, pg_temp.fx('uc1')::bigint, pg_temp.fx('alice@harness.test:profile')::uuid,
        pg_temp.fx('pt-instructor@harness.test:profile')::uuid, 24, 0, 0);
SELECT pg_temp.ok('scheduling: due-date change and extension leave the exam deadline alone',
  (SELECT due_date FROM public.review_assignments WHERE id = pg_temp.fx('alice:ra')::bigint) = now() + interval '55 minutes');

-- ---------------------------------------------------------------------------------------------
-- 5. RLS during the exam
-- ---------------------------------------------------------------------------------------------
-- Alice, from the CBTF network.
SELECT pg_temp.act_as(pg_temp.fx('alice@harness.test:uid')::uuid, '10.1.4.5');
SET LOCAL ROLE authenticated;
SELECT count(*) AS n FROM public.rubrics WHERE id = pg_temp.fx('uc1:self_rubric')::bigint \gset rubric_
SELECT count(*) AS n FROM public.rubric_checks WHERE rubric_id = pg_temp.fx('uc1:self_rubric')::bigint \gset checks_
SELECT count(*) AS n FROM public.submission_reviews WHERE id = pg_temp.fx('alice:review')::bigint \gset own_
SELECT count(*) AS n FROM public.submission_reviews WHERE id = pg_temp.fx('bob:review')::bigint \gset bobs_
SELECT public.has_active_prairietest_access(pg_temp.fx('uc1')::bigint) AS v \gset active_
INSERT INTO public.submission_comments (class_id, submission_id, submission_review_id, author, comment, rubric_check_id, points)
VALUES (pg_temp.fx('class_a')::bigint, pg_temp.fx('uc1:sub1')::bigint, pg_temp.fx('alice:review')::bigint,
        pg_temp.fx('alice@harness.test:profile')::uuid, 'Off by one here', pg_temp.fx('uc1:check')::bigint, 10)
RETURNING id AS alice_comment \gset
DO $$ BEGIN
  INSERT INTO public.submission_comments (class_id, submission_id, submission_review_id, author, comment)
  VALUES (pg_temp.fx('class_a')::bigint, pg_temp.fx('uc1:sub1')::bigint, pg_temp.fx('bob:review')::bigint,
          pg_temp.fx('alice@harness.test:profile')::uuid, 'writing into Bob''s review');
  PERFORM set_config('pt.out', 'accepted', true);
EXCEPTION WHEN insufficient_privilege THEN PERFORM set_config('pt.out', 'refused', true); END $$;
RESET ROLE;
INSERT INTO fx VALUES ('alice:comment', :'alice_comment');
SELECT pg_temp.ok('rls during: Alice sees the self-review rubric and its checks', :rubric_n = 1 AND :checks_n = 1);
SELECT pg_temp.ok('rls during: has_active_prairietest_access is true from the CBTF network', :'active_v'::boolean);
SELECT pg_temp.ok('rls during: Alice sees her own review and not Bob''s', :own_n = 1 AND :bobs_n = 0);
SELECT pg_temp.ok('rls during: Alice can annotate her own review', :'alice_comment' IS NOT NULL);
SELECT pg_temp.ok('rls during: Alice cannot write into Bob''s review', current_setting('pt.out') = 'refused');
SELECT pg_temp.ok('realtime: Alice''s comment reaches only her own user channel',
  EXISTS (SELECT 1 FROM pt_bcast WHERE channel = 'submission:' || pg_temp.fx('uc1:sub1') || ':profile_id:' || pg_temp.fx('alice@harness.test:profile')
          AND payload->>'row_id' = pg_temp.fx('alice:comment'))
  AND NOT EXISTS (SELECT 1 FROM pt_bcast WHERE channel = 'submission:' || pg_temp.fx('uc1:sub1') || ':profile_id:' || pg_temp.fx('bob@harness.test:profile')
          AND payload->>'row_id' = pg_temp.fx('alice:comment')));

-- Bob, teammate, cannot read Alice's annotation, even once her review and comment are released
-- (which is what lets a group member read a shared review's comments). A-B control: with the
-- isolation policy dropped (inside this transaction), the existing policies would show it to him.
UPDATE public.submission_reviews SET released = true WHERE id = pg_temp.fx('alice:review')::bigint;
UPDATE public.submission_comments SET released = true WHERE id = pg_temp.fx('alice:comment')::bigint;
SELECT pg_temp.act_as(pg_temp.fx('bob@harness.test:uid')::uuid, '10.1.4.6');
SET LOCAL ROLE authenticated;
SELECT count(*) AS n FROM public.submission_comments WHERE id = pg_temp.fx('alice:comment')::bigint \gset bobsees_
SELECT count(*) AS n FROM public.submission_reviews WHERE id = pg_temp.fx('alice:review')::bigint \gset bobseesreview_
RESET ROLE;
SAVEPOINT isolation_control;
DROP POLICY "PrairieTest per-student review isolation" ON public.submission_comments;
DROP POLICY "PrairieTest per-student review isolation" ON public.submission_reviews;
SELECT pg_temp.act_as(pg_temp.fx('bob@harness.test:uid')::uuid, '10.1.4.6');
SET LOCAL ROLE authenticated;
SELECT count(*) AS n FROM public.submission_comments WHERE id = pg_temp.fx('alice:comment')::bigint \gset bobcontrol_
SELECT count(*) AS n FROM public.submission_reviews WHERE id = pg_temp.fx('alice:review')::bigint \gset bobcontrolreview_
RESET ROLE;
ROLLBACK TO SAVEPOINT isolation_control;
UPDATE public.submission_reviews SET released = false WHERE id = pg_temp.fx('alice:review')::bigint;
UPDATE public.submission_comments SET released = false WHERE id = pg_temp.fx('alice:comment')::bigint;
SELECT pg_temp.ok('rls isolation: Bob cannot read Alice''s released self-review or its comment',
  :bobsees_n = 0 AND :bobseesreview_n = 0);
SELECT pg_temp.ok('rls isolation control: without the isolation policies the existing ones would show them to Bob',
  :bobcontrol_n = 1 AND :bobcontrolreview_n = 1, format('comment=%s review=%s', :bobcontrol_n, :bobcontrolreview_n));

-- Alice from the wrong network.
SELECT pg_temp.act_as(pg_temp.fx('alice@harness.test:uid')::uuid, '198.51.100.7');
SET LOCAL ROLE authenticated;
SELECT count(*) AS n FROM public.rubrics WHERE id = pg_temp.fx('uc1:self_rubric')::bigint \gset wrongip_
DO $$ BEGIN
  INSERT INTO public.submission_comments (class_id, submission_id, submission_review_id, author, comment)
  VALUES (pg_temp.fx('class_a')::bigint, pg_temp.fx('uc1:sub1')::bigint, pg_temp.fx('alice:review')::bigint,
          pg_temp.fx('alice@harness.test:profile')::uuid, 'from home');
  PERFORM set_config('pt.out', 'accepted', true);
EXCEPTION WHEN insufficient_privilege THEN PERFORM set_config('pt.out', 'refused', true); END $$;
UPDATE public.submission_comments SET comment = 'edited from home' WHERE id = pg_temp.fx('alice:comment')::bigint;
RESET ROLE;
SELECT pg_temp.ok('rls wrong network: rubric hidden, comment insert refused', :wrongip_n = 0 AND current_setting('pt.out') = 'refused');
SELECT pg_temp.ok('rls wrong network: comment update changes nothing',
  (SELECT comment FROM public.submission_comments WHERE id = pg_temp.fx('alice:comment')::bigint) = 'Off by one here');

-- No address at all fails closed.
SELECT pg_temp.act_as(pg_temp.fx('alice@harness.test:uid')::uuid, NULL);
SET LOCAL ROLE authenticated;
SELECT public.has_active_prairietest_access(pg_temp.fx('uc1')::bigint) AS v \gset noip_
RESET ROLE;
SELECT pg_temp.ok('rls: an unknown request address fails closed', NOT :'noip_v'::boolean);

-- DAS: bypass_cidr lets Carol in from anywhere during a manual window, and the manual window
-- starts her attempt through the override trigger. Carol has no submission on uc1 (not in the
-- group), so she waits for one.
SELECT pg_temp.as_service();
INSERT INTO public.assignment_prairietest_overrides (class_id, assignment_id, profile_id, bypass_cidr, manual_access_start, manual_access_end, reason, created_by)
VALUES (pg_temp.fx('class_a')::bigint, pg_temp.fx('uc1')::bigint, pg_temp.fx('carol@harness.test:profile')::uuid, true,
        now() - interval '5 minutes', now() + interval '1 hour', 'DAS: remote', pg_temp.fx('pt-instructor@harness.test:uid')::uuid);
SELECT pg_temp.act_as(pg_temp.fx('carol@harness.test:uid')::uuid, '203.0.113.9');
SET LOCAL ROLE authenticated;
SELECT public.has_active_prairietest_access(pg_temp.fx('uc1')::bigint) AS v \gset das_
RESET ROLE;
SELECT pg_temp.ok('DAS: bypass_cidr + manual window grants access from any network', :'das_v'::boolean);
SELECT pg_temp.ok('DAS: the manual window drives the attempt (waiting: Carol has no submission)',
  (SELECT state FROM public.prairietest_exam_attempts WHERE assignment_id = pg_temp.fx('uc1')::bigint
   AND student_profile_id = pg_temp.fx('carol@harness.test:profile')::uuid) = 'waiting_for_submission');

-- C3 regression: Carol had a manual-only window before any submission existed. Now a submission
-- arrives (first as ingestion_pending = true -> must NOT bind [C2], then completed -> binds and
-- transitions her waiting attempt to active!).
INSERT INTO public.submissions (class_id, assignment_id, profile_id, repository, sha, run_number, run_attempt, ordinal, is_active, ingestion_pending)
VALUES (pg_temp.fx('class_a')::bigint, pg_temp.fx('uc1')::bigint, pg_temp.fx('carol@harness.test:profile')::uuid,
        'org/carol', 'c00001', 1, 1, 1, true, true)
RETURNING id AS carol_pending_sub \gset
SELECT pg_temp.ok('C2: a push-direct submission with ingestion_pending=true is NOT bound or frozen yet',
  (SELECT state FROM public.prairietest_exam_attempts WHERE assignment_id = pg_temp.fx('uc1')::bigint
   AND student_profile_id = pg_temp.fx('carol@harness.test:profile')::uuid) = 'waiting_for_submission'
  AND (SELECT frozen_at IS NULL FROM public.submissions WHERE id = :carol_pending_sub));

-- Simulate rejected pending push (deactivated) followed by accepted push completing ingestion.
UPDATE public.submissions SET is_active = false WHERE id = :carol_pending_sub;
INSERT INTO public.submissions (class_id, assignment_id, profile_id, repository, sha, run_number, run_attempt, ordinal, is_active, ingestion_pending)
VALUES (pg_temp.fx('class_a')::bigint, pg_temp.fx('uc1')::bigint, pg_temp.fx('carol@harness.test:profile')::uuid,
        'org/carol', 'c00002', 2, 1, 2, true, true)
RETURNING id AS carol_accepted_sub \gset
UPDATE public.submissions SET ingestion_pending = false WHERE id = :carol_accepted_sub;
SELECT pg_temp.ok('C2+C3: completing ingestion binds Carol''s manual-only waiting attempt and freezes the accepted submission',
  (SELECT state = 'active' AND submission_id = :carol_accepted_sub FROM public.prairietest_exam_attempts
   WHERE assignment_id = pg_temp.fx('uc1')::bigint AND student_profile_id = pg_temp.fx('carol@harness.test:profile')::uuid)
  AND (SELECT frozen_at IS NOT NULL FROM public.submissions WHERE id = :carol_accepted_sub));

-- H1+H2 regression: clearing Carol's manual window with no PrairieTest session revokes her active
-- attempt; re-adding a future manual window reopens it!
UPDATE public.assignment_prairietest_overrides SET manual_access_start = NULL, manual_access_end = NULL
WHERE assignment_id = pg_temp.fx('uc1')::bigint AND profile_id = pg_temp.fx('carol@harness.test:profile')::uuid;
SELECT pg_temp.ok('H1: clearing a manual-only window closes the active attempt',
  (SELECT state = 'revoked' FROM public.prairietest_exam_attempts
   WHERE assignment_id = pg_temp.fx('uc1')::bigint AND student_profile_id = pg_temp.fx('carol@harness.test:profile')::uuid));
UPDATE public.assignment_prairietest_overrides
SET manual_access_start = now() - interval '5 minutes', manual_access_end = now() + interval '1 hour', updated_at = now() + interval '1 second'
WHERE assignment_id = pg_temp.fx('uc1')::bigint AND profile_id = pg_temp.fx('carol@harness.test:profile')::uuid;
SELECT pg_temp.ok('H1+H3: restoring a manual window reopens Carol''s revoked attempt',
  (SELECT state = 'active' AND reopen_count >= 1 FROM public.prairietest_exam_attempts
   WHERE assignment_id = pg_temp.fx('uc1')::bigint AND student_profile_id = pg_temp.fx('carol@harness.test:profile')::uuid));

-- ---------------------------------------------------------------------------------------------
-- 6. Completion: validation for students, bypass only for expiry
-- ---------------------------------------------------------------------------------------------
-- Bob has not annotated: a voluntary completion must be refused by rubric validation.
SELECT pg_temp.act_as(pg_temp.fx('bob@harness.test:uid')::uuid, '10.1.4.6');
SET LOCAL ROLE authenticated;
DO $$ BEGIN
  UPDATE public.review_assignments SET completed_at = now(), completed_by = pg_temp.fx('bob@harness.test:profile')::uuid
  WHERE submission_review_id = pg_temp.fx('bob:review')::bigint;
  PERFORM set_config('pt.out', 'accepted', true);
EXCEPTION WHEN OTHERS THEN PERFORM set_config('pt.out', 'refused:' || SQLSTATE, true); END $$;
DO $$ BEGIN
  UPDATE public.review_assignments SET completed_at = now(), completion_source = 'expired'
  WHERE submission_review_id = pg_temp.fx('bob:review')::bigint;
  PERFORM set_config('pt.out2', 'accepted', true);
EXCEPTION WHEN insufficient_privilege THEN PERFORM set_config('pt.out2', 'refused', true); END $$;
RESET ROLE;
SELECT pg_temp.ok('completion: an incomplete voluntary completion is still validated (refused)', current_setting('pt.out') LIKE 'refused%', current_setting('pt.out'));
SELECT pg_temp.ok('completion: a student cannot claim completion_source expired', current_setting('pt.out2') = 'refused');

-- Alice annotated the required check, so she can submit voluntarily.
SELECT pg_temp.act_as(pg_temp.fx('alice@harness.test:uid')::uuid, '10.1.4.5');
SET LOCAL ROLE authenticated;
UPDATE public.review_assignments SET completed_at = now(), completed_by = pg_temp.fx('alice@harness.test:profile')::uuid
WHERE id = pg_temp.fx('alice:ra')::bigint;
DO $$ BEGIN
  INSERT INTO public.submission_comments (class_id, submission_id, submission_review_id, author, comment)
  VALUES (pg_temp.fx('class_a')::bigint, pg_temp.fx('uc1:sub1')::bigint, pg_temp.fx('alice:review')::bigint,
          pg_temp.fx('alice@harness.test:profile')::uuid, 'after submitting');
  PERFORM set_config('pt.out', 'accepted', true);
EXCEPTION WHEN insufficient_privilege THEN PERFORM set_config('pt.out', 'refused', true); END $$;
RESET ROLE;
SELECT pg_temp.ok('completion: Alice''s voluntary completion records the attempt as submitted (student)',
  (SELECT state = 'submitted' AND completion_source = 'student' FROM public.prairietest_exam_attempts
   WHERE review_assignment_id = pg_temp.fx('alice:ra')::bigint));
SELECT pg_temp.ok('rls: no new comments once the review is completed', current_setting('pt.out') = 'refused');

-- ---------------------------------------------------------------------------------------------
-- 7. Expiry, one class at a time, and reopening
-- ---------------------------------------------------------------------------------------------
-- A window that has not started yet: the attempt exists, but nothing is visible until start.
SELECT pg_temp.as_service();
SELECT pg_temp.allow(pg_temp.fx('class_b')::bigint, 'evt-erin-0', now() - interval '3 minutes', 'erin@harness.test',
  '33333333-3333-3333-3333-333333333333', now() + interval '1 hour', now() + interval '2 hours', ARRAY['10.2.0.0/16']) AS r \gset
SELECT pg_temp.act_as(pg_temp.fx('erin@harness.test:uid')::uuid, '10.2.1.1');
SET LOCAL ROLE authenticated;
SELECT count(*) AS n FROM public.rubrics WHERE id = pg_temp.fx('bexam:self_rubric')::bigint \gset erinfuture_
SELECT public.has_active_prairietest_access(pg_temp.fx('bexam')::bigint) AS v \gset erinfutureaccess_
RESET ROLE;
SELECT pg_temp.ok('rls before start: a future PrairieTest window shows nothing yet',
  :erinfuture_n = 0 AND NOT :'erinfutureaccess_v'::boolean, :'r');

SELECT pg_temp.as_service();
SELECT pg_temp.allow(pg_temp.fx('class_b')::bigint, 'evt-erin-1', now() - interval '2 minutes', 'erin@harness.test',
  '33333333-3333-3333-3333-333333333333', now() - interval '10 minutes', now() + interval '40 minutes', ARRAY['10.2.0.0/16']) AS r \gset
SELECT pg_temp.ok('webhook: class B check-in (individual submission) applied', (:'r'::jsonb)->>'status' = 'applied', :'r');

-- Time passes: both windows are over (Bob in class A, unanswered; Erin in class B).
UPDATE public.prairietest_exam_attempts SET effective_end = now() - interval '1 second'
WHERE state = 'active' AND assignment_id IN (pg_temp.fx('uc1')::bigint, pg_temp.fx('bexam')::bigint);
SELECT public.expire_prairietest_exam_attempts() AS r \gset
SELECT pg_temp.ok('expiry: active attempts in two classes expire in one run (per-class statements)',
  (:'r'::jsonb)->>'classes' = '2' AND (:'r'::jsonb)->>'expired' = '3', :'r');
SELECT pg_temp.ok('expiry: Bob''s unanswered review is closed as expired, completed_by NULL, gradable',
  (SELECT ra.completion_source = 'expired' AND ra.completed_by IS NULL AND ra.completed_at IS NOT NULL
          AND sr.completed_at IS NOT NULL AND sr.completed_by IS NULL
   FROM public.review_assignments ra JOIN public.submission_reviews sr ON sr.id = ra.submission_review_id
   WHERE sr.id = pg_temp.fx('bob:review')::bigint));
SELECT pg_temp.ok('expiry: Alice''s submitted attempt is left as submitted',
  (SELECT state FROM public.prairietest_exam_attempts WHERE review_assignment_id = pg_temp.fx('alice:ra')::bigint) = 'submitted');

SELECT pg_temp.act_as(pg_temp.fx('bob@harness.test:uid')::uuid, '10.1.4.6');
SET LOCAL ROLE authenticated;
SELECT count(*) AS n FROM public.rubrics WHERE id = pg_temp.fx('uc1:self_rubric')::bigint \gset bobafter_
RESET ROLE;
SELECT pg_temp.ok('rls after: the rubric is still visible while the PrairieTest window itself is open', :bobafter_n = 1);

-- A proctor extends Bob's window with a strictly newer event: the expired attempt reopens with his
-- review intact.
SELECT pg_temp.as_service();
SELECT pg_temp.allow(pg_temp.fx('class_a')::bigint, 'evt-bob-2', now() - interval '1 minute', 'bob@harness.test',
  '11111111-1111-1111-1111-111111111111', now() - interval '10 minutes', now() + interval '20 minutes', ARRAY['10.1.0.0/16']) AS r \gset
SELECT pg_temp.ok('reopen: a newer allow_access with a future end reopens an expired attempt',
  (:'r'::jsonb)->>'action' = 'reopened'
  AND (SELECT state = 'active' AND reopen_count = 1 AND completed_at IS NULL FROM public.prairietest_exam_attempts
       WHERE submission_review_id = pg_temp.fx('bob:review')::bigint)
  AND (SELECT completed_at IS NULL AND completion_source IS NULL FROM public.review_assignments
       WHERE submission_review_id = pg_temp.fx('bob:review')::bigint)
  AND (SELECT submission_review_id FROM public.prairietest_exam_attempts WHERE submission_review_id = pg_temp.fx('bob:review')::bigint)
      = pg_temp.fx('bob:review')::bigint, :'r');

-- Revocation: a newer event whose window already ended.
SELECT pg_temp.allow(pg_temp.fx('class_a')::bigint, 'evt-bob-3', now(), 'bob@harness.test',
  '11111111-1111-1111-1111-111111111111', now() - interval '10 minutes', now() - interval '1 second', ARRAY['10.1.0.0/16']) AS r \gset
SELECT pg_temp.ok('revoke: a newer event ending in the past revokes the active attempt',
  (:'r'::jsonb)->>'action' = 'revoked'
  AND (SELECT completion_source FROM public.review_assignments WHERE submission_review_id = pg_temp.fx('bob:review')::bigint) = 'revoked', :'r');

-- H6 regression: replaying Erin's already-expired window at the same revision via reconcile keeps it
-- expired (never turns natural expiry into revoked).
SELECT public.reconcile_prairietest_attempts(pg_temp.fx('bexam')::bigint) AS r \gset
SELECT pg_temp.ok('H6: replaying an unchanged elapsed window via reconcile keeps it expired (not revoked)',
  (SELECT state = 'expired' AND completion_source = 'expired' FROM public.prairietest_exam_attempts
   WHERE assignment_id = pg_temp.fx('bexam')::bigint AND student_profile_id = pg_temp.fx('erin@harness.test:profile')::uuid));

-- H2 regression: manual override extending beyond PrairieTest external window keeps effective_end
-- at the wider manual end even when an external update arrives with an earlier end.
INSERT INTO public.assignment_prairietest_overrides (class_id, assignment_id, profile_id, bypass_cidr, manual_access_start, manual_access_end, reason, created_by)
VALUES (pg_temp.fx('class_b')::bigint, pg_temp.fx('bexam')::bigint, pg_temp.fx('erin@harness.test:profile')::uuid, false,
        now() - interval '1 minute', now() + interval '3 hours', 'Extended time', pg_temp.fx('pt-instructor@harness.test:uid')::uuid);
SELECT pg_temp.allow(pg_temp.fx('class_b')::bigint, 'evt-erin-2', now() + interval '1 second', 'erin@harness.test',
  '33333333-3333-3333-3333-333333333333', now() - interval '10 minutes', now() + interval '30 minutes', ARRAY['10.2.0.0/16']) AS r \gset
SELECT pg_temp.ok('H2: effective_end stays at the wider manual window when a shorter external event arrives',
  (SELECT state = 'active' AND effective_end > now() + interval '2 hours' FROM public.prairietest_exam_attempts
   WHERE assignment_id = pg_temp.fx('bexam')::bigint AND student_profile_id = pg_temp.fx('erin@harness.test:profile')::uuid), :'r');
DELETE FROM public.assignment_prairietest_overrides
WHERE assignment_id = pg_temp.fx('bexam')::bigint AND profile_id = pg_temp.fx('erin@harness.test:profile')::uuid;
SELECT pg_temp.ok('H1: deleting the manual override falls back to the remaining external window end',
  (SELECT state = 'active' AND effective_end < now() + interval '1 hour' FROM public.prairietest_exam_attempts
   WHERE assignment_id = pg_temp.fx('bexam')::bigint AND student_profile_id = pg_temp.fx('erin@harness.test:profile')::uuid));

-- ---------------------------------------------------------------------------------------------
-- 8. After the exam: hidden until the release rubric (code walk) is released
-- ---------------------------------------------------------------------------------------------
UPDATE public.prairietest_allow_access SET access_start = now() - interval '2 hours', access_end = now() - interval '1 hour'
WHERE user_uid = 'alice@harness.test';
SELECT pg_temp.act_as(pg_temp.fx('alice@harness.test:uid')::uuid, '198.51.100.7');
SET LOCAL ROLE authenticated;
SELECT count(*) AS n FROM public.rubrics WHERE id = pg_temp.fx('uc1:self_rubric')::bigint \gset after1_
SELECT count(*) AS n FROM public.submission_comments WHERE id = pg_temp.fx('alice:comment')::bigint \gset aftercomment1_
RESET ROLE;
SELECT pg_temp.ok('rls after window: rubric and annotations hidden until release', :after1_n = 0 AND :aftercomment1_n = 0);

-- Releasing the grading review is not the release rubric (code walk) and must not reopen anything.
UPDATE public.submission_reviews SET released = true
WHERE submission_id = pg_temp.fx('uc1:sub1')::bigint AND rubric_id = pg_temp.fx('uc1:grading_rubric')::bigint AND review_owner_profile_id IS NULL;
SELECT pg_temp.act_as(pg_temp.fx('alice@harness.test:uid')::uuid, '198.51.100.7');
SET LOCAL ROLE authenticated;
SELECT count(*) AS n FROM public.rubrics WHERE id = pg_temp.fx('uc1:self_rubric')::bigint \gset after2_
RESET ROLE;
SELECT pg_temp.ok('release: releasing the grading review does not leak a code-walk-bound exam', :after2_n = 0);

UPDATE public.submission_reviews SET released = true
WHERE submission_id = pg_temp.fx('uc1:sub1')::bigint AND rubric_id = pg_temp.fx('uc1:cw_rubric')::bigint AND review_owner_profile_id IS NULL;
SELECT pg_temp.act_as(pg_temp.fx('alice@harness.test:uid')::uuid, '198.51.100.7');
SET LOCAL ROLE authenticated;
SELECT count(*) AS n FROM public.rubrics WHERE id = pg_temp.fx('uc1:self_rubric')::bigint \gset after3_
SELECT count(*) AS n FROM public.submission_comments WHERE id = pg_temp.fx('alice:comment')::bigint \gset aftercomment3_
DO $$ BEGIN
  INSERT INTO public.submission_comments (class_id, submission_id, submission_review_id, author, comment)
  VALUES (pg_temp.fx('class_a')::bigint, pg_temp.fx('uc1:sub1')::bigint, pg_temp.fx('alice:review')::bigint,
          pg_temp.fx('alice@harness.test:profile')::uuid, 'after release');
  PERFORM set_config('pt.out', 'accepted', true);
EXCEPTION WHEN insufficient_privilege THEN PERFORM set_config('pt.out', 'refused', true); END $$;
RESET ROLE;
SELECT pg_temp.ok('release: releasing the code walk shows Alice her rubric and annotations, read-only',
  :after3_n = 1 AND :aftercomment3_n = 1 AND current_setting('pt.out') = 'refused');

-- ---------------------------------------------------------------------------------------------
-- 9. Global CBTF lockdown
-- ---------------------------------------------------------------------------------------------
SELECT pg_temp.as_service();
SELECT public.apply_prairietest_webhook_event(pg_temp.fx('class_b')::bigint, 'evt-deny-1', 'deny_access', now() - interval '1 minute',
  pg_temp.event('evt-deny-1', 'deny_access', now() - interval '1 minute', jsonb_build_object(
    'deny_uuid', '44444444-4444-4444-4444-444444444444', 'start', now() - interval '1 hour', 'end', now() + interval '2 hours',
    'cidr_blocks', jsonb_build_array('10.9.0.0/16')))) AS r \gset
SELECT pg_temp.ok('deny_access: applied (from another course)', (:'r'::jsonb)->>'status' = 'applied', :'r');
-- Dave has a live window for the provisioned exam from 10.9.x (published below binds it).
UPDATE public.prairietest_allow_access SET cidr_blocks = ARRAY['10.9.0.0/16']::cidr[] WHERE user_uid = 'dave@harness.test';

SELECT pg_temp.act_as(pg_temp.fx('carol@harness.test:uid')::uuid, '10.9.3.3');
SET LOCAL ROLE authenticated;
SELECT public.is_request_in_cbtf_deny_list() AS v \gset carol_denied_
SELECT count(*) AS n FROM public.assignments WHERE class_id = pg_temp.fx('class_a')::bigint \gset carol_assign_
SELECT count(*) AS n FROM public.discussion_threads \gset carol_threads_
SELECT count(*) AS n FROM public.assignments WHERE id = pg_temp.fx('uc1')::bigint \gset carol_das_exam_
RESET ROLE;
SELECT pg_temp.act_as(pg_temp.fx('carol@harness.test:uid')::uuid, '192.0.2.44');
SET LOCAL ROLE authenticated;
SELECT count(*) AS n FROM public.assignments WHERE class_id = pg_temp.fx('class_a')::bigint \gset carol_home_
RESET ROLE;
SELECT pg_temp.act_as(pg_temp.fx('pt-grader@harness.test:uid')::uuid, '10.9.3.4');
SET LOCAL ROLE authenticated;
SELECT count(*) AS n FROM public.assignments WHERE class_id = pg_temp.fx('class_a')::bigint \gset grader_cbtf_
RESET ROLE;
-- Carol's only live access is her DAS window on uc1 (bypass_cidr), so that is all she sees.
SELECT pg_temp.ok('deny_access: a student on a CBTF address sees only the exam she holds live access to',
  :'carol_denied_v'::boolean AND :carol_assign_n = 1 AND :carol_home_n > 1, format('cbtf=%s home=%s', :carol_assign_n, :carol_home_n));
SELECT pg_temp.ok('deny_access: the visible one is her DAS exam; other student tables are empty',
  :carol_das_exam_n = 1 AND :carol_threads_n = 0);
SELECT pg_temp.ok('deny_access: staff bypass the lockdown', :grader_cbtf_n = :carol_home_n);

SELECT pg_temp.act_as(pg_temp.fx('carol@harness.test:uid')::uuid, NULL);
SET LOCAL ROLE authenticated;
SELECT public.get_cbtf_middleware_state('10.9.3.3') AS s \gset carol_mw_
RESET ROLE;
SELECT pg_temp.ok('middleware: get_cbtf_middleware_state reports the lockdown for a student',
  (:'carol_mw_s'::jsonb)->>'denied' = 'true', :'carol_mw_s');

-- ---------------------------------------------------------------------------------------------
-- 10. Use Case 2: provisioned exam, hidden submission, staff-only answer keys
-- ---------------------------------------------------------------------------------------------
-- H4 regression: missing staged blob must fail and leave no partial submission behind.
SELECT pg_temp.act_as(pg_temp.fx('pt-instructor@harness.test:uid')::uuid, '192.0.2.10');
SET LOCAL ROLE authenticated;
DO $$ BEGIN
  PERFORM public.publish_provisioned_exam_submission(
    pg_temp.fx('uc2')::bigint, pg_temp.fx('dave@harness.test:profile')::uuid,
    jsonb_build_array(
      jsonb_build_object('name', 'src/Exam.java', 'contents', 'class Exam {}'),
      jsonb_build_object('name', 'diagram.pdf', 'is_binary', true, 'mime_type', 'application/pdf', 'file_size', 1024,
        'storage_key', 'classes/' || pg_temp.fx('class_a') || '/staging/exam-imports/imp1/' || pg_temp.fx('dave@harness.test:profile') || '/diagram.pdf')),
    '[]'::jsonb, 'digest-missing');
  PERFORM set_config('pt.out', 'accepted', true);
EXCEPTION WHEN invalid_parameter_value THEN
  DECLARE v_hint text; BEGIN
    GET STACKED DIAGNOSTICS v_hint = PG_EXCEPTION_HINT;
    PERFORM set_config('pt.out', 'refused:' || v_hint, true);
  END;
END $$;
RESET ROLE;
SELECT pg_temp.ok('H4: missing staged binary object rolls back publication cleanly',
  current_setting('pt.out') = 'refused:staged_object_missing'
  AND NOT EXISTS (SELECT 1 FROM public.submissions WHERE assignment_id = pg_temp.fx('uc2')::bigint AND profile_id = pg_temp.fx('dave@harness.test:profile')::uuid),
  current_setting('pt.out'));

-- Stage the real object in storage.objects so H4 existence + size validation passes.
INSERT INTO storage.objects (bucket_id, name, metadata)
VALUES ('submission-files',
        'classes/' || pg_temp.fx('class_a') || '/staging/exam-imports/imp1/' || pg_temp.fx('dave@harness.test:profile') || '/diagram.pdf',
        jsonb_build_object('size', 1024, 'mimetype', 'application/pdf'));

SELECT pg_temp.act_as(pg_temp.fx('pt-instructor@harness.test:uid')::uuid, '192.0.2.10');
SET LOCAL ROLE authenticated;
SELECT public.publish_provisioned_exam_submission(
  pg_temp.fx('uc2')::bigint, pg_temp.fx('dave@harness.test:profile')::uuid,
  jsonb_build_array(
    jsonb_build_object('name', 'src/Exam.java', 'contents', 'class Exam { int f() { return 1; } }'),
    jsonb_build_object('name', 'diagram.pdf', 'is_binary', true, 'mime_type', 'application/pdf', 'file_size', 1024,
      'storage_key', 'classes/' || pg_temp.fx('class_a') || '/staging/exam-imports/imp1/' || pg_temp.fx('dave@harness.test:profile') || '/diagram.pdf')),
  jsonb_build_array(jsonb_build_object('rubric_criteria_id', pg_temp.fx('uc2:cw_crit')::bigint, 'content', 'Bug on line 1', 'metadata', jsonb_build_object('line', 1))),
  'digest-1') AS r \gset
RESET ROLE;
SELECT pg_temp.ok('provision: publish creates the submission, files and answer key, and binds Dave''s waiting attempt',
  (:'r'::jsonb)->>'status' = 'created' AND (:'r'::jsonb)->>'files' = '2' AND (:'r'::jsonb)->>'answer_keys' = '1'
  AND (:'r'::jsonb)->>'attempt_state' = 'active', :'r');
INSERT INTO fx VALUES ('uc2:sub', (:'r'::jsonb)->>'submission_id');

SELECT pg_temp.act_as(pg_temp.fx('pt-instructor@harness.test:uid')::uuid, '192.0.2.10');
SET LOCAL ROLE authenticated;
SELECT public.publish_provisioned_exam_submission(pg_temp.fx('uc2')::bigint, pg_temp.fx('dave@harness.test:profile')::uuid,
  '[]'::jsonb, '[]'::jsonb, 'digest-1') AS r \gset
DO $$ BEGIN
  PERFORM public.publish_provisioned_exam_submission(pg_temp.fx('uc2')::bigint, pg_temp.fx('dave@harness.test:profile')::uuid,
    jsonb_build_array(jsonb_build_object('name', 'x.txt', 'contents', 'v2')), '[]'::jsonb, 'digest-2', true, false);
  PERFORM set_config('pt.out', 'accepted', true);
EXCEPTION WHEN object_not_in_prerequisite_state THEN PERFORM set_config('pt.out', 'refused', true); END $$;
RESET ROLE;
SELECT pg_temp.ok('provision: retrying the same import digest is a no-op', (:'r'::jsonb)->>'status' = 'skip', :'r');
SELECT pg_temp.ok('provision: replacing after the student started is refused without force', current_setting('pt.out') = 'refused');

-- Dave in the CBTF, during his window: sees his exam files; never the answer key.
SELECT pg_temp.act_as(pg_temp.fx('dave@harness.test:uid')::uuid, '10.9.7.7');
SET LOCAL ROLE authenticated;
SELECT count(*) AS n FROM public.submissions WHERE id = pg_temp.fx('uc2:sub')::bigint \gset dave_sub_during_
SELECT count(*) AS n FROM public.submission_files WHERE submission_id = pg_temp.fx('uc2:sub')::bigint \gset dave_files_during_
SELECT count(*) AS n FROM public.submission_criterion_answer_keys \gset dave_keys_during_
SELECT count(*) AS n FROM public.assignments WHERE id = pg_temp.fx('uc2')::bigint \gset dave_exam_assign_
SELECT count(*) AS n FROM public.assignments WHERE id = pg_temp.fx('uc1')::bigint \gset dave_other_assign_
SELECT public.can_access_submission_storage_path('classes/' || pg_temp.fx('class_a') || '/staging/exam-imports/imp1/' || pg_temp.fx('dave@harness.test:profile') || '/diagram.pdf') AS v \gset dave_blob_during_
SELECT public.get_cbtf_middleware_state('10.9.7.7') AS s \gset dave_mw_
RESET ROLE;
SELECT pg_temp.ok('UC2 during: Dave sees his exam submission and both files', :dave_sub_during_n = 1 AND :dave_files_during_n = 2);
SELECT pg_temp.ok('UC2 during: the staged exam blob is readable through storage RLS', :'dave_blob_during_v'::boolean);
SELECT pg_temp.ok('deny_access: the exam he holds access to stays visible, other assignments do not',
  :dave_exam_assign_n = 1 AND :dave_other_assign_n = 0);
SELECT pg_temp.ok('middleware: Dave''s active exam is listed with its submission, review_assignment_id, and submission_review_id (Codex H6)',
  (:'dave_mw_s'::jsonb)->'active_exams'->0->>'submission_id' = pg_temp.fx('uc2:sub')
  AND ((:'dave_mw_s'::jsonb)->'active_exams'->0->>'review_assignment_id') IS NOT NULL
  AND ((:'dave_mw_s'::jsonb)->'active_exams'->0->>'submission_review_id') IS NOT NULL, :'dave_mw_s');
SELECT pg_temp.ok('answer keys: 0 rows for the student during the exam', :dave_keys_during_n = 0);

-- Before/after his window (from home): hidden.
UPDATE public.prairietest_allow_access SET access_start = now() + interval '1 day', access_end = now() + interval '1 day 1 hour'
WHERE user_uid = 'dave@harness.test';
SELECT pg_temp.act_as(pg_temp.fx('dave@harness.test:uid')::uuid, '192.0.2.99');
SET LOCAL ROLE authenticated;
SELECT count(*) AS n FROM public.submissions WHERE id = pg_temp.fx('uc2:sub')::bigint \gset dave_sub_before_
SELECT count(*) AS n FROM public.submission_files WHERE submission_id = pg_temp.fx('uc2:sub')::bigint \gset dave_files_before_
SELECT public.can_access_submission_storage_path('classes/' || pg_temp.fx('class_a') || '/staging/exam-imports/imp1/' || pg_temp.fx('dave@harness.test:profile') || '/diagram.pdf') AS v \gset dave_blob_before_
DO $$ BEGIN
  PERFORM public.create_no_repo_submission(pg_temp.fx('uc2')::bigint, NULL);
  PERFORM set_config('pt.out', 'accepted', true);
EXCEPTION WHEN insufficient_privilege THEN PERFORM set_config('pt.out', 'refused', true); END $$;
RESET ROLE;
SELECT pg_temp.ok('UC2 outside the window: submission, files and blob hidden from the student',
  :dave_sub_before_n = 0 AND :dave_files_before_n = 0 AND NOT :'dave_blob_before_v'::boolean);
SELECT pg_temp.ok('UC2: students cannot upload to a provisioned exam', current_setting('pt.out') = 'refused');

UPDATE public.submission_reviews SET released = true
WHERE submission_id = pg_temp.fx('uc2:sub')::bigint AND rubric_id = pg_temp.fx('uc2:cw_rubric')::bigint AND review_owner_profile_id IS NULL;
SELECT pg_temp.act_as(pg_temp.fx('dave@harness.test:uid')::uuid, '192.0.2.99');
SET LOCAL ROLE authenticated;
SELECT count(*) AS n FROM public.submission_files WHERE submission_id = pg_temp.fx('uc2:sub')::bigint \gset dave_files_released_
SELECT count(*) AS n FROM public.submission_criterion_answer_keys \gset dave_keys_released_
RESET ROLE;
SELECT pg_temp.act_as(pg_temp.fx('pt-grader@harness.test:uid')::uuid, '192.0.2.10');
SET LOCAL ROLE authenticated;
SELECT count(*) AS n FROM public.submission_criterion_answer_keys WHERE submission_id = pg_temp.fx('uc2:sub')::bigint \gset grader_keys_
RESET ROLE;
SELECT pg_temp.ok('UC2 after release: files readable again', :dave_files_released_n = 2);
SELECT pg_temp.ok('answer keys: still 0 rows for the student after release; graders see them',
  :dave_keys_released_n = 0 AND :grader_keys_n = 1);

-- ---------------------------------------------------------------------------------------------
-- 11. Rubric editor guard for answer keys
-- ---------------------------------------------------------------------------------------------
-- The code-walk rubric of uc2 as update_rubric_full_with_report input, with its only criterion removed.
SELECT jsonb_build_object(
  'id', r.id, 'class_id', r.class_id, 'assignment_id', r.assignment_id, 'review_round', r.review_round,
  'name', r.name, 'description', r.description, 'is_private', r.is_private, 'cap_score_to_assignment_points', false,
  'hide_unless_assigned', r.hide_unless_assigned,
  'parts', (SELECT jsonb_agg(jsonb_build_object('id', p.id, 'name', p.name, 'description', p.description,
                                                'ordinal', p.ordinal, 'criteria', '[]'::jsonb))
            FROM public.rubric_parts p WHERE p.rubric_id = r.id)
) AS rubric_json
FROM public.rubrics r WHERE r.id = pg_temp.fx('uc2:cw_rubric')::bigint \gset

SELECT set_config('pt.rubric', :'rubric_json', true) IS NOT NULL AS set_ \gset
SELECT pg_temp.act_as(pg_temp.fx('pt-instructor@harness.test:uid')::uuid, '192.0.2.10');
SET LOCAL ROLE authenticated;
SELECT public.preview_rubric_check_deletions(pg_temp.fx('uc2:cw_rubric')::bigint, ARRAY[]::bigint[], ARRAY[pg_temp.fx('uc2:cw_crit')::bigint]) AS p \gset preview_
DO $$ BEGIN
  PERFORM public.update_rubric_full_with_report(current_setting('pt.rubric')::jsonb);
  PERFORM set_config('pt.out', 'accepted', true);
EXCEPTION WHEN foreign_key_violation THEN
  DECLARE v_hint text; BEGIN
    GET STACKED DIAGNOSTICS v_hint = PG_EXCEPTION_HINT;
    PERFORM set_config('pt.out', 'refused:' || v_hint, true);
  END;
END $$;
SELECT public.update_rubric_full_with_report(current_setting('pt.rubric')::jsonb,
  p_confirm_delete_answer_key_criteria_ids => ARRAY[pg_temp.fx('uc2:cw_crit')::bigint]) AS r \gset confirmed_
RESET ROLE;
SELECT pg_temp.ok('rubric guard: preview lists the criterion with its answer key',
  (:'preview_p'::jsonb)->'answer_key_criteria'->0->>'answer_key_count' = '1', :'preview_p');
SELECT pg_temp.ok('rubric guard: deleting a criterion with answer keys is refused (hint rubric_criteria_answer_keys_in_use)',
  current_setting('pt.out') = 'refused:rubric_criteria_answer_keys_in_use', current_setting('pt.out'));
SELECT pg_temp.ok('rubric guard: confirmed deletion removes the keys and reports the count',
  (:'confirmed_r'::jsonb)->>'deleted_answer_keys_count' = '1'
  AND NOT EXISTS (SELECT 1 FROM public.submission_criterion_answer_keys WHERE submission_id = pg_temp.fx('uc2:sub')::bigint),
  :'confirmed_r');

-- ---------------------------------------------------------------------------------------------
-- 12. Shared reviews keep working; unfreezing never moves an exam attempt
-- ---------------------------------------------------------------------------------------------
-- bulk_assign_reviews upserts the shared grading review (ON CONFLICT on the partial index).
SELECT pg_temp.act_as(pg_temp.fx('pt-instructor@harness.test:uid')::uuid, '192.0.2.10');
SET LOCAL ROLE authenticated;
SELECT public.bulk_assign_reviews(pg_temp.fx('class_a')::bigint, pg_temp.fx('uc1')::bigint, pg_temp.fx('uc1:grading_rubric')::bigint,
  jsonb_build_array(jsonb_build_object('assignee_profile_id', pg_temp.fx('pt-grader@harness.test:profile'),
                                       'submission_id', pg_temp.fx('uc1:sub1')::bigint, 'rubric_part_id', NULL)),
  now() + interval '7 days') AS r \gset bulk_
RESET ROLE;
SELECT pg_temp.ok('identity: bulk_assign_reviews still assigns the shared grading review',
  (:'bulk_r'::jsonb)->>'success' = 'true'
  AND (SELECT count(*) FROM public.submission_reviews WHERE submission_id = pg_temp.fx('uc1:sub1')::bigint
       AND rubric_id = pg_temp.fx('uc1:grading_rubric')::bigint) = 1, :'bulk_r');

-- Staff unfreeze, then the newer push becomes active. The deferred deactivation trigger moves the
-- grader's assignment to the successor but leaves both exam review assignments, and the attempts,
-- on the frozen submission.
SELECT pg_temp.act_as(pg_temp.fx('pt-instructor@harness.test:uid')::uuid, '192.0.2.10');
SET LOCAL ROLE authenticated;
SELECT public.unfreeze_submission(pg_temp.fx('uc1:sub1')::bigint) AS r \gset unfreeze_
RESET ROLE;
SELECT public.submission_promote_to_active(pg_temp.fx('uc1:sub2')::bigint) AS promoted \gset
SET CONSTRAINTS ALL IMMEDIATE;
SELECT pg_temp.ok('unfreeze: staff unfreeze, after which promotion succeeds',
  (:'unfreeze_r'::jsonb)->>'was_frozen' = 'true' AND :'promoted' = 'promoted');
SELECT pg_temp.ok('deactivation: the grader''s shared assignment follows the new active submission',
  (SELECT submission_id FROM public.review_assignments WHERE rubric_id = pg_temp.fx('uc1:grading_rubric')::bigint
   AND assignee_profile_id = pg_temp.fx('pt-grader@harness.test:profile')::uuid) = pg_temp.fx('uc1:sub2')::bigint);
SELECT pg_temp.ok('deactivation: exam review assignments and attempts stay bound to the frozen submission',
  (SELECT bool_and(ra.submission_id = pg_temp.fx('uc1:sub1')::bigint AND pea.submission_id = pg_temp.fx('uc1:sub1')::bigint)
   FROM public.prairietest_exam_attempts pea JOIN public.review_assignments ra ON ra.id = pea.review_assignment_id
   WHERE pea.assignment_id = pg_temp.fx('uc1')::bigint
     AND pea.student_profile_id IN (pg_temp.fx('alice@harness.test:profile')::uuid, pg_temp.fx('bob@harness.test:profile')::uuid))
  AND NOT EXISTS (SELECT 1 FROM public.submission_reviews WHERE submission_id = pg_temp.fx('uc1:sub2')::bigint
                  AND review_owner_profile_id IS NOT NULL));

-- ---------------------------------------------------------------------------------------------
-- 12b. Batch-1 Codex regression checks (C2/H1, C3, C4, H3, H10)
-- ---------------------------------------------------------------------------------------------
-- C2/H1: Student exam state RPC returns authoritative server_now + attempt payload.
SELECT pg_temp.act_as(pg_temp.fx('dave@harness.test:uid')::uuid, '192.0.2.99');
SET LOCAL ROLE authenticated;
SELECT public.get_student_prairietest_exam_state(pg_temp.fx('uc2')::bigint) AS st \gset dave_state_
RESET ROLE;
SELECT pg_temp.ok('C2/H1: get_student_prairietest_exam_state returns authoritative server_now and attempt',
  (:'dave_state_st'::jsonb)->>'server_now' IS NOT NULL
  AND ((:'dave_state_st'::jsonb)->>'enabled')::boolean = true
  AND (:'dave_state_st'::jsonb)->'attempt'->>'submission_id' = pg_temp.fx('uc2:sub'),
  :'dave_state_st');

-- H10: Assignment readiness aggregate RPC returns counts without 1,000-row PostgREST truncation.
SELECT pg_temp.act_as(pg_temp.fx('pt-instructor@harness.test:uid')::uuid, '192.0.2.10');
SET LOCAL ROLE authenticated;
SELECT public.get_assignment_prairietest_readiness(pg_temp.fx('uc2')::bigint) AS rd \gset uc2_ready_
RESET ROLE;
SELECT pg_temp.ok('H10: get_assignment_prairietest_readiness reports exact roster, provisioned, and missing counts',
  ((:'uc2_ready_rd'::jsonb)->>'active_students')::int = 4
  AND ((:'uc2_ready_rd'::jsonb)->>'provisioned_students')::int = 1
  AND ((:'uc2_ready_rd'::jsonb)->>'missing_students_count')::int = 3,
  :'uc2_ready_rd');

-- C3: Unrelated override edit (reason/CIDR only) followed by reconcile MUST NOT reopen a submitted attempt.
UPDATE public.assignment_prairietest_overrides
SET manual_access_start = now() - interval '5 minutes',
    manual_access_end = now() + interval '45 minutes'
WHERE assignment_id = pg_temp.fx('uc1')::bigint
  AND profile_id = pg_temp.fx('carol@harness.test:profile')::uuid;
SELECT public.prairietest_reconcile_profile(pg_temp.fx('uc1')::bigint, pg_temp.fx('carol@harness.test:profile')::uuid) AS r \gset carol_reopen_
UPDATE public.prairietest_exam_attempts
SET state = 'submitted', completed_at = now(), completion_source = 'student'
WHERE assignment_id = pg_temp.fx('uc1')::bigint
  AND student_profile_id = pg_temp.fx('carol@harness.test:profile')::uuid;
UPDATE public.assignment_prairietest_overrides
SET reason = 'Updated accommodation note only', bypass_cidr = true
WHERE assignment_id = pg_temp.fx('uc1')::bigint
  AND profile_id = pg_temp.fx('carol@harness.test:profile')::uuid;
SELECT pg_temp.act_as(pg_temp.fx('pt-instructor@harness.test:uid')::uuid, '192.0.2.10');
SET LOCAL ROLE authenticated;
SELECT public.reconcile_prairietest_attempts(pg_temp.fx('uc1')::bigint) AS r \gset c3_rec_
RESET ROLE;
SELECT pg_temp.ok('C3: reason-only override edit + reconcile does NOT reopen Carol''s submitted attempt',
  (SELECT state FROM public.prairietest_exam_attempts
   WHERE assignment_id = pg_temp.fx('uc1')::bigint
     AND student_profile_id = pg_temp.fx('carol@harness.test:profile')::uuid) = 'submitted',
  :'c3_rec_r');

-- H3: exam_uuid is persisted on attempts; unlinking without force refuses when any historical attempt exists,
-- and relinking to a DIFFERENT exam_uuid is refused while historical attempts exist.
SELECT pg_temp.ok('H3: exam_uuid is persisted on durable attempts',
  (SELECT exam_uuid::text FROM public.prairietest_exam_attempts WHERE assignment_id = pg_temp.fx('uc2')::bigint)
    = '22222222-2222-2222-2222-222222222222');
SELECT pg_temp.act_as(pg_temp.fx('pt-instructor@harness.test:uid')::uuid, '192.0.2.10');
SET LOCAL ROLE authenticated;
DO $$ BEGIN
  PERFORM public.delete_assignment_prairietest_exam(pg_temp.fx('uc2')::bigint, false);
  PERFORM set_config('pt.out', 'accepted', true);
EXCEPTION WHEN object_not_in_prerequisite_state THEN PERFORM set_config('pt.out', 'refused', true); END $$;
RESET ROLE;
SELECT pg_temp.ok('H3: unlinking without force is refused when historical attempts exist', current_setting('pt.out') = 'refused', current_setting('pt.out'));

SELECT pg_temp.act_as(pg_temp.fx('pt-instructor@harness.test:uid')::uuid, '192.0.2.10');
SET LOCAL ROLE authenticated;
SELECT public.delete_assignment_prairietest_exam(pg_temp.fx('uc2')::bigint, true) AS _unlinked \gset
DO $$ BEGIN
  PERFORM public.upsert_assignment_prairietest_exam(
    pg_temp.fx('uc2')::bigint, '99999999-9999-9999-9999-999999999999'::uuid,
    pg_temp.fx('uc2:cw_rubric')::bigint, true, true, true, true);
  PERFORM set_config('pt.out', 'accepted', true);
EXCEPTION WHEN object_not_in_prerequisite_state THEN PERFORM set_config('pt.out', 'refused', true); END $$;
-- Re-link original exam_uuid succeeds
SELECT public.upsert_assignment_prairietest_exam(
  pg_temp.fx('uc2')::bigint, '22222222-2222-2222-2222-222222222222'::uuid,
  pg_temp.fx('uc2:cw_rubric')::bigint, true, true, true, true) AS _relinked \gset
RESET ROLE;
SELECT pg_temp.ok('H3: relinking to a different exam_uuid is refused while historical attempts exist',
  current_setting('pt.out') = 'refused', current_setting('pt.out'));

-- C4: Unique exam provisioning rejects students belonging to an assignment group.
DO $$
DECLARE
  v_grp_id bigint;
  v_hint text;
BEGIN
  INSERT INTO public.assignment_groups (class_id, assignment_id, name)
  VALUES (pg_temp.fx('class_a')::bigint, pg_temp.fx('uc2')::bigint, 'uc2-group-test')
  RETURNING id INTO v_grp_id;
  INSERT INTO public.assignment_groups_members (class_id, assignment_id, assignment_group_id, profile_id, added_by)
  VALUES (pg_temp.fx('class_a')::bigint, pg_temp.fx('uc2')::bigint, v_grp_id, pg_temp.fx('alice@harness.test:profile')::uuid, pg_temp.fx('pt-instructor@harness.test:profile')::uuid);

  PERFORM pg_temp.act_as(pg_temp.fx('pt-instructor@harness.test:uid')::uuid, '192.0.2.10');
  SET LOCAL ROLE authenticated;
  BEGIN
    PERFORM public.publish_provisioned_exam_submission(
      pg_temp.fx('uc2')::bigint, pg_temp.fx('alice@harness.test:profile')::uuid,
      jsonb_build_array(jsonb_build_object('name', 'Exam.java', 'contents', 'class E {}')),
      '[]'::jsonb, 'digest-group-reject');
    PERFORM set_config('pt.out', 'accepted', true);
  EXCEPTION WHEN invalid_parameter_value THEN
    GET STACKED DIAGNOSTICS v_hint = PG_EXCEPTION_HINT;
    PERFORM set_config('pt.out', 'refused:' || v_hint, true);
  END;
  RESET ROLE;
  DELETE FROM public.assignment_groups_members WHERE assignment_group_id = v_grp_id;
  DELETE FROM public.assignment_groups WHERE id = v_grp_id;
END $$;
SELECT pg_temp.ok('C4: publish_provisioned_exam_submission rejects grouped students',
  current_setting('pt.out') = 'refused:group_provisioning_not_supported', current_setting('pt.out'));

-- ---------------------------------------------------------------------------------------------
-- 13. Delete paths and the create-submission rollback helper
-- ---------------------------------------------------------------------------------------------
INSERT INTO public.submission_criterion_answer_keys (class_id, submission_id, rubric_criteria_id, content)
VALUES (pg_temp.fx('class_a')::bigint, pg_temp.fx('uc1:sub1')::bigint, pg_temp.fx('uc1:cw_crit')::bigint, 'key on uc1');
SELECT public.release_prairietest_exam_submission(pg_temp.fx('uc2:sub')::bigint) AS r \gset
SELECT pg_temp.ok('rollback helper: releases the attempt bound to a just-created submission',
  (:'r'::jsonb)->>'attempts_released' = '1'
  AND (SELECT state FROM public.prairietest_exam_attempts WHERE assignment_id = pg_temp.fx('uc2')::bigint) = 'waiting_for_submission', :'r');

-- delete_assignment_with_all_data refuses assignments with released reviews; take them back first.
UPDATE public.submission_reviews sr SET released = false
FROM public.submissions s WHERE s.id = sr.submission_id AND s.assignment_id = pg_temp.fx('uc1')::bigint AND sr.released;
DO $$ BEGIN
  PERFORM public.delete_assignment_with_all_data(pg_temp.fx('uc1')::bigint, pg_temp.fx('class_a')::bigint, false, NULL);
  PERFORM set_config('pt.out', 'deleted', true);
EXCEPTION WHEN OTHERS THEN PERFORM set_config('pt.out', 'failed:' || SQLSTATE || ' ' || SQLERRM, true); END $$;
SELECT pg_temp.ok('delete path: delete_assignment_with_all_data removes an exam assignment with attempts, frozen submissions and answer keys',
  current_setting('pt.out') = 'deleted'
  AND NOT EXISTS (SELECT 1 FROM public.prairietest_exam_attempts WHERE assignment_id = pg_temp.fx('uc1')::bigint),
  current_setting('pt.out'));

-- ---------------------------------------------------------------------------------------------
-- Report
-- ---------------------------------------------------------------------------------------------
\o
\echo
SELECT CASE WHEN ok THEN 'PASS' ELSE 'FAIL' END AS result, name, CASE WHEN ok THEN NULL ELSE detail END AS detail
FROM pt_results ORDER BY ord;

SELECT count(*) FILTER (WHERE ok) AS passed, count(*) FILTER (WHERE NOT ok) AS failed FROM pt_results \gset
\echo :passed passed, :failed failed
DO $$ BEGIN
  IF (SELECT count(*) FROM pg_temp.pt_results WHERE NOT ok) > 0 THEN
    RAISE EXCEPTION 'PrairieTest Layer 1 harness: % check(s) failed', (SELECT count(*) FROM pg_temp.pt_results WHERE NOT ok);
  END IF;
END $$;

ROLLBACK;
