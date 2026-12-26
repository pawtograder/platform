-- Disposable-database regression suite for submission ingestion leases, deferred activation, the
-- storage-deletion outbox and the fileless-submission backfill
-- (supabase/migrations/20261226110000_submission_ingestion_leases.sql and
-- 20261226110100_backfill_pending_fileless_submissions.sql).
--
-- Run against a disposable, fully migrated Supabase database (never production), e.g.
--   docker exec -i <supabase_db_container> psql -U postgres -d postgres -v ON_ERROR_STOP=1 \
--     < tests/sql/submission-ingestion-leases.sql
-- Everything runs in one transaction and is rolled back. Prints
-- "submission-ingestion-leases: all checks passed" at the end; any failed check raises and stops
-- the script.
\set QUIET on
\set ON_ERROR_STOP on
SET client_min_messages = error;
BEGIN;
DO $$ BEGIN PERFORM set_config('request.jwt.claims', '{"role":"service_role"}', true); END $$;

-- ---------------------------------------------------------------------------------------------
-- Helpers
-- ---------------------------------------------------------------------------------------------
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

CREATE FUNCTION pg_temp.as_service() RETURNS void LANGUAGE sql AS $$
  SELECT set_config('request.jwt.claims', '{"role":"service_role"}', true);
$$;

CREATE FUNCTION pg_temp.u(p_idx integer) RETURNS uuid LANGUAGE sql IMMUTABLE AS $$
  SELECT ('00000000-0000-4000-8000-0000000092' || lpad(p_idx::text, 2, '0'))::uuid
$$;

CREATE FUNCTION pg_temp.p(p_idx integer) RETURNS uuid LANGUAGE sql IMMUTABLE AS $$
  SELECT ('00000000-0000-4000-8000-0000009921' || lpad(p_idx::text, 2, '0'))::uuid
$$;

-- Inserts an autograder-style submission. p_active = false inserts it inactive through the
-- insert hook's GUC, the way create_submission_with_ingestion_lease does.
CREATE FUNCTION pg_temp.sub(
  p_assignment bigint, p_profile uuid, p_sha text, p_active boolean,
  p_via text DEFAULT NULL, p_run_number bigint DEFAULT 1, p_created timestamptz DEFAULT now()
) RETURNS bigint LANGUAGE plpgsql AS $$
DECLARE v_id bigint;
BEGIN
  IF NOT p_active THEN
    PERFORM set_config('pawtograder.insert_inactive_submission', 'on', true);
  END IF;
  INSERT INTO public.submissions (
    assignment_id, class_id, profile_id, repository, sha, head_sha, pr_number, run_number, run_attempt,
    submitted_via, is_active, created_at
  ) VALUES (
    p_assignment, 991201, p_profile, 'org/ing-' || p_sha, p_sha,
    CASE WHEN p_via = 'pr' THEN p_sha END, CASE WHEN p_via = 'pr' THEN 42 END,
    p_run_number, 1, p_via, p_active, p_created
  ) RETURNING id INTO v_id;
  PERFORM set_config('pawtograder.insert_inactive_submission', '', true);
  RETURN v_id;
END $$;

CREATE FUNCTION pg_temp.add_file(p_submission bigint, p_name text) RETURNS void LANGUAGE sql AS $$
  INSERT INTO public.submission_files (submission_id, name, profile_id, contents, class_id, is_binary, file_size)
  SELECT s.id, p_name, s.profile_id, 'x', s.class_id, false, 1
  FROM public.submissions s WHERE s.id = p_submission;
$$;

-- The submission's review for the assignment's grading rubric (created, with the rubric, if
-- missing).
CREATE FUNCTION pg_temp.review_of(p_submission bigint) RETURNS bigint LANGUAGE plpgsql AS $$
DECLARE
  v_a bigint;
  v_rubric bigint;
  v_id bigint;
BEGIN
  SELECT s.assignment_id INTO v_a FROM public.submissions s WHERE s.id = p_submission;
  SELECT a.grading_rubric_id INTO v_rubric FROM public.assignments a WHERE a.id = v_a;
  IF v_rubric IS NULL THEN
    INSERT INTO public.rubrics (assignment_id, class_id, name, review_round)
    VALUES (v_a, 991201, 'Grading Rubric', 'grading-review')
    RETURNING id INTO v_rubric;
    UPDATE public.assignments SET grading_rubric_id = v_rubric WHERE id = v_a;
  END IF;
  INSERT INTO public.submission_reviews (submission_id, rubric_id, class_id, name, total_score, total_autograde_score, tweak)
  VALUES (p_submission, v_rubric, 991201, 'Grading', 0, 0, 0)
  ON CONFLICT (submission_id, rubric_id) DO UPDATE SET tweak = public.submission_reviews.tweak
  RETURNING id INTO v_id;
  RETURN v_id;
END $$;

-- A grading review assignment of the submission for p_assignee, written directly (as a SECURITY
-- DEFINER writer or the engine would).
CREATE FUNCTION pg_temp.assign(p_submission bigint, p_assignee uuid) RETURNS bigint LANGUAGE plpgsql AS $$
DECLARE
  v_review bigint := pg_temp.review_of(p_submission);
  v_id bigint;
BEGIN
  INSERT INTO public.review_assignments (
    assignee_profile_id, submission_id, submission_review_id, assignment_id, rubric_id, class_id, due_date
  )
  SELECT p_assignee, s.id, sr.id, s.assignment_id, sr.rubric_id, s.class_id, now() + interval '3 days'
  FROM public.submissions s
  JOIN public.submission_reviews sr ON sr.id = v_review
  WHERE s.id = p_submission
  RETURNING id INTO v_id;
  RETURN v_id;
END $$;

CREATE TEMP TABLE fx (k text PRIMARY KEY, v bigint) ON COMMIT DROP;

GRANT SELECT ON fx TO authenticated, anon;
GRANT EXECUTE ON FUNCTION pg_temp.ok(boolean, text) TO authenticated, anon;
GRANT EXECUTE ON FUNCTION pg_temp.expect_state(text, text, text) TO authenticated, anon;
GRANT EXECUTE ON FUNCTION pg_temp.as_user(uuid) TO authenticated, anon;
GRANT EXECUTE ON FUNCTION pg_temp.as_service() TO authenticated, anon;

-- ---------------------------------------------------------------------------------------------
-- Fixtures: one class, an instructor and four students, two assignments due in a week
-- ---------------------------------------------------------------------------------------------
INSERT INTO auth.users (id, email)
SELECT pg_temp.u(n), 'ing-' || n || '@example.test'
FROM generate_series(1, 5) n;

INSERT INTO public.classes (id, name, slug, time_zone)
VALUES (991201, 'CS Ingestion Leases', 'cs-ing-991201', 'America/New_York');

INSERT INTO public.profiles (id, class_id, is_private_profile, name)
SELECT pg_temp.p(n), 991201, n % 2 = 1, 'ing-p' || n
FROM generate_series(1, 10) n;

INSERT INTO public.user_roles (user_id, class_id, role, private_profile_id, public_profile_id, disabled) VALUES
  (pg_temp.u(1), 991201, 'instructor', pg_temp.p(1), pg_temp.p(2),  false),
  (pg_temp.u(2), 991201, 'student',    pg_temp.p(3), pg_temp.p(4),  false),
  (pg_temp.u(3), 991201, 'student',    pg_temp.p(5), pg_temp.p(6),  false),
  (pg_temp.u(4), 991201, 'student',    pg_temp.p(7), pg_temp.p(8),  false),
  (pg_temp.u(5), 991201, 'student',    pg_temp.p(9), pg_temp.p(10), false);

DO $$
DECLARE
  v_srs bigint;
  v_a bigint;
  v_pr bigint;
BEGIN
  INSERT INTO public.assignment_self_review_settings (class_id) VALUES (991201) RETURNING id INTO v_srs;

  INSERT INTO public.assignments (
    class_id, title, slug, description, release_date, due_date, total_points, autograder_points,
    group_config, self_review_setting_id, max_late_tokens, require_tokens_before_due_date, skip_repo_setup
  ) VALUES (
    991201, 'Ingest HW', 'ing-hw-991201', 'desc',
    now() - interval '7 days', now() + interval '7 days', 100, 0,
    'individual', v_srs, 0, true, true
  ) RETURNING id INTO v_a;

  INSERT INTO public.assignment_self_review_settings (class_id) VALUES (991201) RETURNING id INTO v_srs;
  INSERT INTO public.assignments (
    class_id, title, slug, description, release_date, due_date, total_points, autograder_points,
    group_config, self_review_setting_id, max_late_tokens, require_tokens_before_due_date, skip_repo_setup
  ) VALUES (
    991201, 'Ingest PR HW', 'ing-pr-hw-991201', 'desc',
    now() - interval '7 days', now() + interval '7 days', 100, 0,
    'individual', v_srs, 0, true, true
  ) RETURNING id INTO v_pr;

  INSERT INTO fx VALUES ('a', v_a), ('a_pr', v_pr);
END $$;

-- ---------------------------------------------------------------------------------------------
-- 1. Autograder lease lifecycle and deferred activation
-- ---------------------------------------------------------------------------------------------
DO $$
DECLARE
  v_a bigint := (SELECT v FROM fx WHERE k = 'a');
  v_old bigint;
  v_new bigint;
  t1 uuid := gen_random_uuid();
  t2 uuid := gen_random_uuid();
  r record;
BEGIN
  v_old := pg_temp.sub(v_a, pg_temp.p(3), 'old1', true);
  PERFORM pg_temp.add_file(v_old, 'Main.java');

  v_new := public.create_submission_with_ingestion_lease(
    v_a, 991201, 'org/ing-new1', NULL, 'new1', 2, 1, t1, pg_temp.p(3)
  );
  SELECT * INTO r FROM public.submissions WHERE id = v_new;
  PERFORM pg_temp.ok(r.is_active = false AND r.ingestion_pending AND r.activate_on_ingestion_complete,
    'create_submission_with_ingestion_lease inserts inactive, pending, with deferred activation');
  PERFORM pg_temp.ok((SELECT is_active FROM public.submissions WHERE id = v_old),
    'the previous active submission stays active while the new one ingests');
  PERFORM pg_temp.ok(EXISTS (SELECT 1 FROM public.submission_ingestion_leases WHERE submission_id = v_new AND lease_token = t1),
    'the lease row is created with the caller''s token');

  PERFORM pg_temp.ok(public.claim_submission_ingestion_lease(v_new, t2) = 'in_progress',
    'a second worker cannot claim a live lease');
  PERFORM pg_temp.ok(NOT public.insert_submission_file_with_lease(v_new, t2, 'A.java', 991201, false, 1, pg_temp.p(3), NULL, 'x'),
    'a file write with the wrong token is refused');
  PERFORM pg_temp.ok(public.insert_submission_file_with_lease(v_new, t1, 'A.java', 991201, false, 1, pg_temp.p(3), NULL, 'x'),
    'a file write with the lease token succeeds');
  PERFORM pg_temp.ok(NOT public.renew_submission_ingestion_lease(v_new, t2), 'renew with the wrong token fails');
  PERFORM pg_temp.ok(public.renew_submission_ingestion_lease(v_new, t1), 'renew with the lease token succeeds');

  PERFORM pg_temp.ok(EXISTS (SELECT 1 FROM public.list_live_deferred_replacement_submissions(v_a) d WHERE d.id = v_new),
    'a live deferred replacement is listed');

  PERFORM pg_temp.ok(NOT public.complete_submission_ingestion_lease(v_new, t2), 'complete with the wrong token fails');
  PERFORM pg_temp.ok(public.complete_submission_ingestion_lease(v_new, t1), 'complete with the lease token succeeds');
  SELECT * INTO r FROM public.submissions WHERE id = v_new;
  PERFORM pg_temp.ok(r.is_active AND NOT r.ingestion_pending AND NOT r.activate_on_ingestion_complete AND r.ingestion_leased_at IS NULL,
    'completion activates the new submission and clears its ingestion state');
  PERFORM pg_temp.ok(NOT (SELECT is_active FROM public.submissions WHERE id = v_old), 'completion demotes the old one');
  PERFORM pg_temp.ok(NOT EXISTS (SELECT 1 FROM public.submission_ingestion_leases WHERE submission_id = v_new),
    'completion deletes the lease');
  PERFORM pg_temp.ok(NOT EXISTS (SELECT 1 FROM public.list_live_deferred_replacement_submissions(v_a) d WHERE d.id = v_new),
    'a completed submission is no longer listed');
  PERFORM pg_temp.ok(public.claim_submission_ingestion_lease(v_new, t2) = 'already_complete',
    'a completed submission with files cannot be claimed again');

  INSERT INTO fx VALUES ('s3_active', v_new);
END $$;

-- ---------------------------------------------------------------------------------------------
-- 2. A stale lease is reclaimed after 120 seconds; release lets the next worker in at once
-- ---------------------------------------------------------------------------------------------
DO $$
DECLARE
  v_a bigint := (SELECT v FROM fx WHERE k = 'a');
  v_sub bigint;
  t1 uuid := gen_random_uuid();
  t2 uuid := gen_random_uuid();
  t3 uuid := gen_random_uuid();
BEGIN
  v_sub := public.create_submission_with_ingestion_lease(
    v_a, 991201, 'org/ing-stale', NULL, 'stale1', 3, 1, t1, pg_temp.p(5)
  );
  PERFORM pg_temp.ok(public.claim_submission_ingestion_lease(v_sub, t2) = 'in_progress', 'a fresh lease is live');

  UPDATE public.submission_ingestion_leases SET leased_at = now() - interval '121 seconds' WHERE submission_id = v_sub;
  PERFORM pg_temp.ok(public.claim_submission_ingestion_lease(v_sub, t2) = 'reclaimed', 'a lease idle for 121 s is reclaimed');
  PERFORM pg_temp.ok(NOT public.insert_submission_file_with_lease(v_sub, t1, 'B.java', 991201, false, 1, pg_temp.p(5), NULL, 'x'),
    'the killed worker''s token no longer writes files');

  PERFORM pg_temp.ok(NOT public.release_submission_ingestion_lease(v_sub, t1), 'release with a superseded token fails');
  PERFORM pg_temp.ok(public.release_submission_ingestion_lease(v_sub, t2), 'release with the lease token succeeds');
  PERFORM pg_temp.ok((SELECT ingestion_pending FROM public.submissions WHERE id = v_sub), 'a released submission stays pending');
  PERFORM pg_temp.ok(public.claim_submission_ingestion_lease(v_sub, t3) = 'claimed', 'the next worker claims at once');

  UPDATE public.submission_ingestion_leases SET leased_at = now() - interval '121 seconds' WHERE submission_id = v_sub;
  PERFORM pg_temp.ok(NOT EXISTS (SELECT 1 FROM public.list_live_deferred_replacement_submissions(v_a) d WHERE d.id = v_sub),
    'a stale lease is not listed as a live replacement');
END $$;

-- ---------------------------------------------------------------------------------------------
-- 3. The newest completion wins regardless of completion order
-- ---------------------------------------------------------------------------------------------
DO $$
DECLARE
  v_a bigint := (SELECT v FROM fx WHERE k = 'a');
  v_base bigint;
  v_older bigint;
  v_newer bigint;
  t_older uuid := gen_random_uuid();
  t_newer uuid := gen_random_uuid();
BEGIN
  v_base := pg_temp.sub(v_a, pg_temp.p(7), 'base7', true);
  PERFORM pg_temp.add_file(v_base, 'Main.java');
  v_older := public.create_submission_with_ingestion_lease(v_a, 991201, 'org/ing-o7', NULL, 'older7', 4, 1, t_older, pg_temp.p(7));
  v_newer := public.create_submission_with_ingestion_lease(v_a, 991201, 'org/ing-n7', NULL, 'newer7', 5, 1, t_newer, pg_temp.p(7));

  PERFORM public.complete_submission_ingestion_lease(v_newer, t_newer);
  PERFORM pg_temp.ok((SELECT is_active FROM public.submissions WHERE id = v_newer), 'the newer run activates');
  PERFORM pg_temp.ok(NOT (SELECT activate_on_ingestion_complete FROM public.submissions WHERE id = v_older),
    'the newer run cancels the older run''s deferred activation');

  PERFORM public.complete_submission_ingestion_lease(v_older, t_older);
  PERFORM pg_temp.ok(NOT (SELECT is_active FROM public.submissions WHERE id = v_older), 'the older run completes inactive');
  PERFORM pg_temp.ok((SELECT is_active FROM public.submissions WHERE id = v_newer), 'the newer run stays active');
END $$;

-- ---------------------------------------------------------------------------------------------
-- 4. Rejections: delete through the outbox; a missing-files run stays gradable
-- ---------------------------------------------------------------------------------------------
DO $$
DECLARE
  v_a bigint := (SELECT v FROM fx WHERE k = 'a');
  v_active bigint := (SELECT v FROM fx WHERE k = 's3_active');
  v_rej bigint;
  v_miss bigint;
  t uuid := gen_random_uuid();
  t_miss uuid := gen_random_uuid();
  r record;
BEGIN
  v_rej := public.create_submission_with_ingestion_lease(v_a, 991201, 'org/ing-rej', NULL, 'rej1', 6, 1, t, pg_temp.p(3));
  PERFORM public.insert_submission_file_with_lease(v_rej, t, 'big.bin', 991201, true, 10, pg_temp.p(3), NULL, NULL,
    'application/octet-stream', 'classes/991201/profiles/x/submissions/' || v_rej || '/files/' || t || '/big.bin');

  PERFORM pg_temp.expect_state(
    format('SELECT public.delete_rejected_submission_with_lease(%s, %L::uuid)', v_rej, gen_random_uuid()),
    '55P03', 'deleting a rejected submission without its lease raises lock_not_available');

  PERFORM pg_temp.ok(public.delete_rejected_submission_with_lease(v_rej, t), 'the lease holder deletes the rejected submission');
  PERFORM pg_temp.ok(NOT EXISTS (SELECT 1 FROM public.submissions WHERE id = v_rej), 'the rejected submission is gone');
  PERFORM pg_temp.ok(EXISTS (
    SELECT 1 FROM public.pending_storage_deletions
    WHERE submission_id_ref = v_rej AND bucket = 'submission-files' AND storage_key LIKE '%/big.bin'
  ), 'its binary Storage key is queued in the outbox');
  PERFORM pg_temp.ok((SELECT is_active FROM public.submissions WHERE id = v_active),
    'the student''s active submission is untouched by the rejection');

  -- (#1543 review L1) Grading automation assigned the rejected submission before the rollback, and
  -- an older tombstone names it: both go, and the delete records no new tombstone.
  t := gen_random_uuid();
  v_rej := public.create_submission_with_ingestion_lease(v_a, 991201, 'org/ing-rej3', NULL, 'rej3', 10, 1, t, pg_temp.p(3));
  PERFORM pg_temp.assign(v_rej, pg_temp.p(1));
  INSERT INTO public.auto_assign_review_tombstones (submission_id, rubric_id, assignment_id, class_id, suppressed_at)
  SELECT v_rej, a.grading_rubric_id, v_a, 991201, now() - interval '1 hour'
  FROM public.assignments a WHERE a.id = v_a;
  PERFORM pg_temp.ok(public.delete_rejected_submission_with_lease(v_rej, t),
    'a rejected submission that automation assigned is deleted');
  PERFORM pg_temp.ok(NOT EXISTS (SELECT 1 FROM public.review_assignments WHERE submission_id = v_rej),
    'its review assignments are gone');
  PERFORM pg_temp.ok(NOT EXISTS (SELECT 1 FROM public.auto_assign_review_tombstones WHERE submission_id = v_rej),
    'no tombstone is left for it, old or new');
  PERFORM pg_temp.ok(COALESCE(current_setting('pawtograder.suppress_auto_assign_tombstone', true), '0') <> '1',
    'the tombstone suppression is switched off again');

  v_miss := public.create_submission_with_ingestion_lease(v_a, 991201, 'org/ing-miss', NULL, 'miss1', 7, 1, t_miss, pg_temp.p(3));
  PERFORM pg_temp.expect_state(
    format('SELECT public.record_missing_required_files_rejection(%s, %L::uuid, %L)', v_miss, gen_random_uuid(), 'missing'),
    '55P03', 'recording the missing-files rejection without the lease raises');
  PERFORM public.record_missing_required_files_rejection(v_miss, t_miss, 'Missing required files: Main.java');
  SELECT * INTO r FROM public.submissions WHERE id = v_miss;
  PERFORM pg_temp.ok(r.is_active AND NOT r.ingestion_pending AND NOT r.activate_on_ingestion_complete AND r.ingestion_leased_at IS NULL,
    'a missing-files run finishes ingestion and becomes the active submission, so it stays gradable');
  PERFORM pg_temp.ok(EXISTS (
    SELECT 1 FROM public.grader_results
    WHERE submission_id = v_miss AND ret_code = 101 AND score = 0
      AND errors->>'error' = 'Missing required files: Main.java'
  ), 'the placeholder grader result names the missing files');
  PERFORM pg_temp.ok(NOT EXISTS (SELECT 1 FROM public.submission_ingestion_leases WHERE submission_id = v_miss),
    'the lease is released');
  PERFORM pg_temp.ok(NOT (SELECT is_active FROM public.submissions WHERE id = v_active),
    'the previous active submission is replaced, as when the run was inserted active');
  PERFORM pg_temp.ok(r.grading_review_id IS NULL OR EXISTS (
    SELECT 1 FROM public.submission_reviews sr WHERE sr.id = r.grading_review_id AND sr.submission_id = v_miss
  ), 'its grading review is kept for hand grading');
  PERFORM pg_temp.ok(
    (SELECT count(*) FROM public.submissions
     WHERE assignment_id = v_a AND profile_id = pg_temp.p(3) AND assignment_group_id IS NULL AND is_active) = 1,
    'the student has exactly one active submission');

  -- A missing-files run that finishes after a newer run is active records its result and stays
  -- inactive, the same rule as complete_submission_ingestion_lease.
  t_miss := gen_random_uuid();
  t := gen_random_uuid();
  v_miss := public.create_submission_with_ingestion_lease(v_a, 991201, 'org/ing-miss2', NULL, 'miss2', 11, 1, t_miss, pg_temp.p(3));
  v_rej := public.create_submission_with_ingestion_lease(v_a, 991201, 'org/ing-after2', NULL, 'after2', 12, 1, t, pg_temp.p(3));
  PERFORM public.insert_submission_file_with_lease(v_rej, t, 'Main.java', 991201, false, 1, pg_temp.p(3), NULL, 'x');
  PERFORM pg_temp.ok(public.complete_submission_ingestion_lease(v_rej, t), 'fixture: the newer run completes');
  PERFORM public.record_missing_required_files_rejection(v_miss, t_miss, 'Missing required files: Main.java');
  PERFORM pg_temp.ok(NOT (SELECT is_active FROM public.submissions WHERE id = v_miss)
    AND (SELECT is_active FROM public.submissions WHERE id = v_rej),
    'an older missing-files run does not displace a newer active submission');
  PERFORM pg_temp.ok(EXISTS (SELECT 1 FROM public.grader_results WHERE submission_id = v_miss AND ret_code = 101),
    'its placeholder grader result is still recorded');

  -- A submission with grading data is never deleted as a rejection.
  v_rej := public.create_submission_with_ingestion_lease(v_a, 991201, 'org/ing-rej2', NULL, 'rej2', 8, 1, t, pg_temp.p(3));
  UPDATE public.submission_reviews SET total_score = 3 WHERE submission_id = v_rej;
  IF FOUND THEN
    PERFORM pg_temp.expect_state(
      format('SELECT public.delete_rejected_submission_with_lease(%s, %L::uuid)', v_rej, t),
      '23514', 'a rejected submission with grading data is refused');
  END IF;
END $$;

-- ---------------------------------------------------------------------------------------------
-- 5. submission_set_active refuses a row still ingesting and cancels deferred activation
-- ---------------------------------------------------------------------------------------------
DO $$
DECLARE
  v_a bigint := (SELECT v FROM fx WHERE k = 'a');
  v_ready bigint;
  v_pending bigint;
  t uuid := gen_random_uuid();
BEGIN
  v_ready := pg_temp.sub(v_a, pg_temp.p(9), 'ready9', false);
  PERFORM pg_temp.add_file(v_ready, 'Main.java');
  v_pending := public.create_submission_with_ingestion_lease(v_a, 991201, 'org/ing-p9', NULL, 'pend9', 9, 1, t, pg_temp.p(9));

  PERFORM pg_temp.as_user(pg_temp.u(5));
  PERFORM pg_temp.ok(NOT public.submission_set_active(v_pending), 'a pending submission cannot be made active');
  PERFORM pg_temp.ok(public.submission_set_active(v_ready), 'the student selects a complete submission');
  PERFORM pg_temp.as_service();

  PERFORM pg_temp.ok((SELECT is_active FROM public.submissions WHERE id = v_ready), 'the selected submission is active');
  PERFORM pg_temp.ok(NOT (SELECT activate_on_ingestion_complete FROM public.submissions WHERE id = v_pending),
    'a manual selection cancels the sibling''s deferred activation');

  PERFORM public.complete_submission_ingestion_lease(v_pending, t);
  PERFORM pg_temp.ok((SELECT is_active FROM public.submissions WHERE id = v_ready),
    'the manual selection survives the sibling''s completion');
END $$;

-- 5b. Rows with nothing to grade are refused even for staff (the switcher and commit history hide
--     the same rows). An individual row of a student who has joined a group is refused to the
--     student and to staff without grade_submissions; staff who can grade may still choose it.
DO $$
DECLARE
  v_a bigint := (SELECT v FROM fx WHERE k = 'a');
  v_ready bigint;
  v_upload bigint;
  v_push bigint;
  v_old bigint;
  v_repo bigint;
  v_group bigint;
  v_role bigint;
BEGIN
  -- u(6): a grader on a custom role that cannot grade (grade_submissions taken off, as in
  -- tests/sql/grading-automation.sql).
  INSERT INTO auth.users (id, email) VALUES (pg_temp.u(6), 'ing-6@example.test');
  INSERT INTO public.profiles (id, class_id, is_private_profile, name)
  VALUES (pg_temp.p(11), 991201, true, 'ing-p11'), (pg_temp.p(12), 991201, false, 'ing-p12');
  INSERT INTO public.user_roles (user_id, class_id, role, private_profile_id, public_profile_id, disabled)
  VALUES (pg_temp.u(6), 991201, 'grader', pg_temp.p(11), pg_temp.p(12), false);
  INSERT INTO public.class_roles (class_id, name) VALUES (991201, 'Ing Coordinator') RETURNING id INTO v_role;
  DELETE FROM public.role_capabilities WHERE role_id = v_role AND capability = 'grade_submissions';
  UPDATE public.user_roles SET class_role_id = v_role WHERE user_id = pg_temp.u(6) AND class_id = 991201;

  SELECT id INTO v_ready FROM public.submissions
  WHERE assignment_id = v_a AND profile_id = pg_temp.p(9) AND assignment_group_id IS NULL AND is_active;

  v_upload := pg_temp.sub(v_a, pg_temp.p(9), 'upl9', false, 'upload', 0);
  v_push := pg_temp.sub(v_a, pg_temp.p(9), 'push9', false, 'git', 0);
  PERFORM pg_temp.add_file(v_push, 'Main.java');
  v_old := pg_temp.sub(v_a, pg_temp.p(9), 'old9', false);
  PERFORM pg_temp.add_file(v_old, 'Main.java');
  INSERT INTO public.repositories (class_id, assignment_id, profile_id, repository)
  VALUES (991201, v_a, pg_temp.p(9), 'org/ing-push9')
  RETURNING id INTO v_repo;
  INSERT INTO public.workflow_run_error (class_id, repository_id, submission_id, name)
  VALUES (991201, v_repo, v_push, 'push rejected');

  PERFORM pg_temp.as_user(pg_temp.u(1));
  PERFORM pg_temp.ok(NOT public.submission_set_active(v_upload), 'an upload with no files cannot be made active');
  PERFORM pg_temp.ok(NOT public.submission_set_active(v_push), 'a rejected push-direct submission cannot be made active');
  PERFORM pg_temp.as_service();

  INSERT INTO public.assignment_groups (class_id, assignment_id, name)
  VALUES (991201, v_a, 'ing-g9')
  RETURNING id INTO v_group;
  INSERT INTO public.assignment_groups_members (assignment_group_id, assignment_id, class_id, profile_id, added_by)
  VALUES (v_group, v_a, 991201, pg_temp.p(9), pg_temp.p(1));

  PERFORM pg_temp.as_user(pg_temp.u(5));
  PERFORM pg_temp.ok(NOT public.submission_set_active(v_old),
    'a student who has joined a group cannot make an individual submission active');
  PERFORM pg_temp.as_user(pg_temp.u(6));
  PERFORM pg_temp.ok(NOT public.submission_set_active(v_old),
    'nor can a grader whose role lacks grade_submissions');
  PERFORM pg_temp.as_service();
  PERFORM pg_temp.ok(NOT (SELECT is_active FROM public.submissions WHERE id = v_old), 'the refused row stays inactive');
  PERFORM pg_temp.ok((SELECT is_active FROM public.submissions WHERE id = v_ready), 'the student''s active row is untouched');

  PERFORM pg_temp.as_user(pg_temp.u(1));
  PERFORM pg_temp.ok(public.submission_set_active(v_old),
    'staff who can grade (the instructor holds grade_submissions) can still make it active');
  PERFORM pg_temp.ok(NOT public.submission_set_active(v_upload), 'the override does not extend to a fileless upload');
  PERFORM pg_temp.as_service();
  PERFORM pg_temp.ok((SELECT is_active FROM public.submissions WHERE id = v_old)
    AND NOT (SELECT is_active FROM public.submissions WHERE id = v_ready),
    'the chosen row is active and the student''s other individual row is demoted');
END $$;

-- ---------------------------------------------------------------------------------------------
-- 6. ingest_pr_submission: pending versions, deferred activation once a version has files
-- ---------------------------------------------------------------------------------------------
DO $$
DECLARE
  v_pr bigint := (SELECT v FROM fx WHERE k = 'a_pr');
  v_first bigint;
  v_second bigint;
  t uuid := gen_random_uuid();
  r record;
BEGIN
  v_first := public.ingest_pr_submission(v_pr, 'org/upstream-ing', 11, 'base1', 'head1', 'open', pg_temp.p(5), NULL, true);
  SELECT * INTO r FROM public.submissions WHERE id = v_first;
  PERFORM pg_temp.ok(r.is_active AND r.ingestion_pending AND NOT r.activate_on_ingestion_complete,
    'the first PR version is active and pending until its files land');

  PERFORM pg_temp.ok(public.ingest_pr_submission(v_pr, 'org/upstream-ing', 11, 'base1', 'head1', 'open', pg_temp.p(5), NULL, true) = v_first,
    'a redelivered head returns the same submission');

  PERFORM pg_temp.ok(public.claim_submission_ingestion_lease(v_first, t) = 'claimed', 'the webhook claims the new version');
  PERFORM public.insert_submission_file_with_lease(v_first, t, 'Main.java', 991201, false, 1, pg_temp.p(5), NULL, 'x');
  PERFORM public.complete_submission_ingestion_lease(v_first, t);
  PERFORM pg_temp.ok(NOT (SELECT ingestion_pending FROM public.submissions WHERE id = v_first), 'completion clears pending');

  v_second := public.ingest_pr_submission(v_pr, 'org/upstream-ing', 11, 'base1', 'head2', 'open', pg_temp.p(5), NULL, true);
  SELECT * INTO r FROM public.submissions WHERE id = v_second;
  PERFORM pg_temp.ok(NOT r.is_active AND r.ingestion_pending AND r.activate_on_ingestion_complete,
    'a later version waits inactive while a complete version is active');
  PERFORM pg_temp.ok((SELECT is_active FROM public.submissions WHERE id = v_first), 'the complete version stays active');

  t := gen_random_uuid();
  PERFORM pg_temp.ok(public.claim_submission_ingestion_lease(v_second, t) = 'claimed', 'the later version is claimed');
  PERFORM public.insert_submission_file_with_lease(v_second, t, 'Main.java', 991201, false, 1, pg_temp.p(5), NULL, 'y');
  PERFORM public.complete_submission_ingestion_lease(v_second, t);
  PERFORM pg_temp.ok((SELECT is_active FROM public.submissions WHERE id = v_second), 'the later version activates on completion');
  PERFORM pg_temp.ok(NOT (SELECT is_active FROM public.submissions WHERE id = v_first), 'the earlier version is demoted');
END $$;

-- ---------------------------------------------------------------------------------------------
-- 7. The backfill marks only recent, ungraded, fileless PR and autograder rows, and records them
-- ---------------------------------------------------------------------------------------------
DO $$
DECLARE
  v_a bigint := (SELECT v FROM fx WHERE k = 'a');
  v_pr_fileless bigint;
  v_pr_files bigint;
  v_ag_fileless bigint;
  v_ag_graded bigint;
  v_push_direct bigint;
  v_old bigint;
  v_upload bigint;
BEGIN
  v_pr_fileless := pg_temp.sub(v_a, pg_temp.p(7), 'bf-pr1', false, 'pr', 0);
  v_pr_files := pg_temp.sub(v_a, pg_temp.p(7), 'bf-pr2', false, 'pr', 0);
  PERFORM pg_temp.add_file(v_pr_files, 'Main.java');
  v_ag_fileless := pg_temp.sub(v_a, pg_temp.p(7), 'bf-ag1', false, 'git', 21);
  v_ag_graded := pg_temp.sub(v_a, pg_temp.p(7), 'bf-ag2', false, 'git', 22);
  INSERT INTO public.grader_results (submission_id, errors, score, ret_code, lint_output, lint_output_format, lint_passed, class_id, profile_id)
  VALUES (v_ag_graded, '{}'::jsonb, 5, 0, '', 'text', true, 991201, pg_temp.p(7));
  v_push_direct := pg_temp.sub(v_a, pg_temp.p(7), 'bf-pd', false, 'git', 0);
  v_old := pg_temp.sub(v_a, pg_temp.p(7), 'bf-old', false, 'pr', 0, now() - interval '400 days');
  v_upload := pg_temp.sub(v_a, pg_temp.p(7), 'bf-up', false, 'upload', 23);
  UPDATE public.submissions SET ingestion_pending = false
  WHERE id IN (v_pr_fileless, v_pr_files, v_ag_fileless, v_ag_graded, v_push_direct, v_old, v_upload);

  PERFORM pg_temp.ok(public._backfill_pending_fileless_submissions(0) = 0, 'a zero limit marks nothing');

  PERFORM public._backfill_pending_fileless_submissions(100000);

  PERFORM pg_temp.ok((SELECT ingestion_pending FROM public.submissions WHERE id = v_pr_fileless), 'a fileless PR row is marked');
  PERFORM pg_temp.ok((SELECT ingestion_pending FROM public.submissions WHERE id = v_ag_fileless), 'a fileless autograder row is marked');
  PERFORM pg_temp.ok(NOT (SELECT ingestion_pending FROM public.submissions WHERE id = v_pr_files), 'a row with files is left alone');
  PERFORM pg_temp.ok(NOT (SELECT ingestion_pending FROM public.submissions WHERE id = v_ag_graded), 'a row with grader results is left alone');
  PERFORM pg_temp.ok(NOT (SELECT ingestion_pending FROM public.submissions WHERE id = v_push_direct), 'a push-direct row is left alone');
  PERFORM pg_temp.ok(NOT (SELECT ingestion_pending FROM public.submissions WHERE id = v_old), 'a row older than 365 days is left alone');
  PERFORM pg_temp.ok(NOT (SELECT ingestion_pending FROM public.submissions WHERE id = v_upload), 'an upload row is left alone');

  PERFORM pg_temp.ok(
    (SELECT count(*) FROM public.submission_ingestion_pending_backfill WHERE submission_id IN (v_pr_fileless, v_ag_fileless)) = 2
    AND NOT EXISTS (
      SELECT 1 FROM public.submission_ingestion_pending_backfill
      WHERE submission_id IN (v_pr_files, v_ag_graded, v_push_direct, v_old, v_upload)
    ),
    'exactly the marked rows are recorded in the audit table');

  -- The undo statement from the migration header restores exactly the marked rows.
  UPDATE public.submissions s
  SET ingestion_pending = false
  FROM public.submission_ingestion_pending_backfill b
  WHERE b.submission_id = s.id
    AND s.ingestion_pending = true
    AND NOT EXISTS (SELECT 1 FROM public.submission_ingestion_leases l WHERE l.submission_id = s.id);
  PERFORM pg_temp.ok(NOT (SELECT ingestion_pending FROM public.submissions WHERE id = v_pr_fileless), 'the undo restores the row');
END $$;

-- ---------------------------------------------------------------------------------------------
-- 8. Privileges: lease RPCs are service-role only; the replacement list needs staff
-- ---------------------------------------------------------------------------------------------
DO $$
DECLARE
  v_a bigint := (SELECT v FROM fx WHERE k = 'a');
BEGIN
  PERFORM pg_temp.ok(NOT has_function_privilege('authenticated', 'public.claim_submission_ingestion_lease(bigint, uuid, integer)', 'EXECUTE'),
    'authenticated cannot claim leases');
  PERFORM pg_temp.ok(NOT has_function_privilege('authenticated', 'public.delete_rejected_submission_with_lease(bigint, uuid)', 'EXECUTE'),
    'authenticated cannot delete rejected submissions');
  PERFORM pg_temp.ok(NOT has_function_privilege('authenticated', 'public._backfill_pending_fileless_submissions(integer)', 'EXECUTE'),
    'authenticated cannot run the backfill');
  PERFORM pg_temp.ok(NOT has_table_privilege('authenticated', 'public.pending_storage_deletions', 'SELECT'),
    'authenticated cannot read the outbox');

  PERFORM pg_temp.as_user(pg_temp.u(2));
  PERFORM pg_temp.expect_state(format('SELECT * FROM public.list_live_deferred_replacement_submissions(%s)', v_a),
    '42501', 'a student cannot list deferred replacements');
  PERFORM pg_temp.as_user(pg_temp.u(1));
  PERFORM count(*) FROM public.list_live_deferred_replacement_submissions(v_a);
  PERFORM pg_temp.as_service();
END $$;

SELECT 'submission-ingestion-leases: all checks passed' AS result;
ROLLBACK;
