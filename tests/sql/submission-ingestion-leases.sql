-- Disposable-database regression suite for submission ingestion leases, deferred activation, the
-- storage-deletion outbox and the fileless-submission backfill
-- (supabase/migrations/20261226110000_submission_ingestion_leases.sql,
-- 20261226110050_review_assignments_ready_submission_trigger.sql and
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

GRANT SELECT ON fx TO authenticated, anon, service_role;
GRANT EXECUTE ON FUNCTION pg_temp.ok(boolean, text) TO authenticated, anon;
GRANT EXECUTE ON FUNCTION pg_temp.expect_state(text, text, text) TO authenticated, anon;
GRANT EXECUTE ON FUNCTION pg_temp.as_user(uuid) TO authenticated, anon;
GRANT EXECUTE ON FUNCTION pg_temp.as_service() TO authenticated, anon;
GRANT EXECUTE ON FUNCTION pg_temp.u(integer) TO authenticated, anon;
GRANT EXECUTE ON FUNCTION pg_temp.p(integer) TO authenticated, anon;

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
--     the same rows). Joining a group demotes the student's active individual submission, and
--     nobody, staff included, can make an individual submission of a grouped student active again:
--     submission_set_active returns FALSE before staging's trg_guard_individual_active_when_in_group
--     (20260424200000) would raise.
DO $$
DECLARE
  v_a bigint := (SELECT v FROM fx WHERE k = 'a');
  v_ready bigint;
  v_upload bigint;
  v_push bigint;
  v_old bigint;
  v_repo bigint;
  v_group bigint;
BEGIN
  -- u(6): a grader.
  INSERT INTO auth.users (id, email) VALUES (pg_temp.u(6), 'ing-6@example.test');
  INSERT INTO public.profiles (id, class_id, is_private_profile, name)
  VALUES (pg_temp.p(11), 991201, true, 'ing-p11'), (pg_temp.p(12), 991201, false, 'ing-p12');
  INSERT INTO public.user_roles (user_id, class_id, role, private_profile_id, public_profile_id, disabled)
  VALUES (pg_temp.u(6), 991201, 'grader', pg_temp.p(11), pg_temp.p(12), false);

  SELECT id INTO v_ready FROM public.submissions
  WHERE assignment_id = v_a AND profile_id = pg_temp.p(9) AND assignment_group_id IS NULL AND is_active;
  PERFORM pg_temp.ok(v_ready IS NOT NULL, 'fixture: the student has an active individual submission (section 5)');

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
  PERFORM pg_temp.ok(NOT (SELECT is_active FROM public.submissions WHERE id = v_ready),
    'joining a group demotes the student''s active individual submission');

  PERFORM pg_temp.as_user(pg_temp.u(5));
  PERFORM pg_temp.ok(NOT public.submission_set_active(v_old),
    'a student who has joined a group cannot make an individual submission active');
  PERFORM pg_temp.ok(NOT public.submission_set_active(v_ready),
    'nor bring back the individual submission the group join demoted');
  PERFORM pg_temp.as_user(pg_temp.u(6));
  PERFORM pg_temp.ok(NOT public.submission_set_active(v_old), 'nor can a grader');
  PERFORM pg_temp.as_user(pg_temp.u(1));
  PERFORM pg_temp.ok(NOT public.submission_set_active(v_old), 'nor can an instructor');
  PERFORM pg_temp.ok(NOT public.submission_set_active(v_ready),
    'nor can an instructor bring back the demoted submission');
  PERFORM pg_temp.as_service();
  PERFORM pg_temp.ok(
    NOT EXISTS (
      SELECT 1 FROM public.submissions
      WHERE assignment_id = v_a AND profile_id = pg_temp.p(9) AND assignment_group_id IS NULL AND is_active
    ),
    'the grouped student has no active individual submission');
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

-- 6b. A redelivered webhook (or a pr-link-confirm retry) for an old fileless PR row: a row that is
--     active or graded is repaired in place and never left pending; an unused one is marked pending
--     while it syncs.
DO $$
DECLARE
  v_pr bigint := (SELECT v FROM fx WHERE k = 'a_pr');
  v_graded bigint;
  v_unused bigint;
  t uuid := gen_random_uuid();
BEGIN
  v_graded := pg_temp.sub(v_pr, pg_temp.p(7), 'old-graded7', true, 'pr', 0, now() - interval '30 days');
  PERFORM pg_temp.assign(v_graded, pg_temp.p(1));
  v_unused := pg_temp.sub(v_pr, pg_temp.p(7), 'old-unused7', false, 'pr', 0, now() - interval '29 days');
  UPDATE public.submissions SET ingestion_pending = false WHERE id IN (v_graded, v_unused);

  PERFORM pg_temp.ok(public.claim_submission_ingestion_lease(v_graded, t) = 'claimed',
    'a redelivery claims the old graded row to repair its files');
  PERFORM pg_temp.ok(NOT (SELECT ingestion_pending FROM public.submissions WHERE id = v_graded),
    'the claim does not mark an active, assigned row pending');
  -- The clone found no files: the sync throws and releases the lease.
  PERFORM pg_temp.ok(public.release_submission_ingestion_lease(v_graded, t), 'the failed sync releases the lease');
  PERFORM pg_temp.ok(
    (SELECT NOT ingestion_pending AND is_active FROM public.submissions WHERE id = v_graded),
    'the row is left as it was: active and not pending');

  t := gen_random_uuid();
  PERFORM pg_temp.ok(public.claim_submission_ingestion_lease(v_graded, t) = 'claimed', 'a later retry claims it again');
  PERFORM public.insert_submission_file_with_lease(v_graded, t, 'Main.java', 991201, false, 1, pg_temp.p(7), NULL, 'x');
  PERFORM pg_temp.ok(public.complete_submission_ingestion_lease(v_graded, t), 'a repair that finds files completes');
  PERFORM pg_temp.ok(
    (SELECT NOT ingestion_pending AND is_active FROM public.submissions WHERE id = v_graded),
    'the repaired row is still the active one and not pending');

  t := gen_random_uuid();
  PERFORM pg_temp.ok(public.claim_submission_ingestion_lease(v_unused, t) = 'claimed', 'an unused fileless row is claimed');
  PERFORM pg_temp.ok((SELECT ingestion_pending FROM public.submissions WHERE id = v_unused),
    'nothing depends on it, so it is pending while it syncs');
  PERFORM public.release_submission_ingestion_lease(v_unused, t);
END $$;

-- ---------------------------------------------------------------------------------------------
-- 7. The backfill marks only recent (but not brand-new), ungraded, fileless PR rows, and records them
-- ---------------------------------------------------------------------------------------------
DO $$
DECLARE
  v_a bigint := (SELECT v FROM fx WHERE k = 'a');
  v_hour_ago timestamptz := now() - interval '1 hour';
  v_pr_fileless bigint;
  v_pr_files bigint;
  v_pr_young bigint;
  v_ag_fileless bigint;
  v_ag_active bigint;
  v_ag_graded bigint;
  v_push_direct bigint;
  v_old bigint;
  v_upload bigint;
BEGIN
  v_pr_fileless := pg_temp.sub(v_a, pg_temp.p(7), 'bf-pr1', false, 'pr', 0, v_hour_ago);
  v_pr_files := pg_temp.sub(v_a, pg_temp.p(7), 'bf-pr2', false, 'pr', 0, v_hour_ago);
  PERFORM pg_temp.add_file(v_pr_files, 'Main.java');
  v_pr_young := pg_temp.sub(v_a, pg_temp.p(7), 'bf-pr3', false, 'pr', 0, now() - interval '5 minutes');
  v_ag_fileless := pg_temp.sub(v_a, pg_temp.p(7), 'bf-ag1', false, 'git', 21, v_hour_ago);
  v_ag_active := pg_temp.sub(v_a, pg_temp.p(7), 'bf-ag3', true, 'git', 24, v_hour_ago);
  v_ag_graded := pg_temp.sub(v_a, pg_temp.p(7), 'bf-ag2', false, 'git', 22, v_hour_ago);
  INSERT INTO public.grader_results (submission_id, errors, score, ret_code, lint_output, lint_output_format, lint_passed, class_id, profile_id)
  VALUES (v_ag_graded, '{}'::jsonb, 5, 0, '', 'text', true, 991201, pg_temp.p(7));
  v_push_direct := pg_temp.sub(v_a, pg_temp.p(7), 'bf-pd', false, 'git', 0, v_hour_ago);
  v_old := pg_temp.sub(v_a, pg_temp.p(7), 'bf-old', false, 'pr', 0, now() - interval '400 days');
  v_upload := pg_temp.sub(v_a, pg_temp.p(7), 'bf-up', false, 'upload', 23, v_hour_ago);
  UPDATE public.submissions SET ingestion_pending = false
  WHERE id IN (v_pr_fileless, v_pr_files, v_pr_young, v_ag_fileless, v_ag_active, v_ag_graded, v_push_direct, v_old, v_upload);

  PERFORM pg_temp.ok(public._backfill_pending_fileless_submissions(0) = 0, 'a zero limit marks nothing');

  PERFORM public._backfill_pending_fileless_submissions(100000);

  PERFORM pg_temp.ok((SELECT ingestion_pending FROM public.submissions WHERE id = v_pr_fileless), 'a fileless PR row is marked');
  PERFORM pg_temp.ok(NOT (SELECT ingestion_pending FROM public.submissions WHERE id = v_pr_young),
    'a PR row younger than 15 minutes is left alone (an older worker may still be writing it)');
  PERFORM pg_temp.ok(NOT (SELECT ingestion_pending FROM public.submissions WHERE id = v_ag_fileless),
    'a fileless autograder row is left alone');
  PERFORM pg_temp.ok(NOT (SELECT ingestion_pending FROM public.submissions WHERE id = v_ag_active),
    'an active fileless autograder row is left alone (nothing could finish it)');
  PERFORM pg_temp.ok(NOT (SELECT ingestion_pending FROM public.submissions WHERE id = v_pr_files), 'a row with files is left alone');
  PERFORM pg_temp.ok(NOT (SELECT ingestion_pending FROM public.submissions WHERE id = v_ag_graded), 'a row with grader results is left alone');
  PERFORM pg_temp.ok(NOT (SELECT ingestion_pending FROM public.submissions WHERE id = v_push_direct), 'a push-direct row is left alone');
  PERFORM pg_temp.ok(NOT (SELECT ingestion_pending FROM public.submissions WHERE id = v_old), 'a row older than 365 days is left alone');
  PERFORM pg_temp.ok(NOT (SELECT ingestion_pending FROM public.submissions WHERE id = v_upload), 'an upload row is left alone');

  PERFORM pg_temp.ok(
    (SELECT count(*) FROM public.submission_ingestion_pending_backfill WHERE submission_id = v_pr_fileless) = 1
    AND NOT EXISTS (
      SELECT 1 FROM public.submission_ingestion_pending_backfill
      WHERE submission_id IN (v_pr_files, v_pr_young, v_ag_fileless, v_ag_active, v_ag_graded, v_push_direct, v_old, v_upload)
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
  -- charts/pawtograder/images/migrations/migrate.sh grants anon/authenticated DML on RLS-enabled
  -- tables after migrating; these two are on its exclusion list, so the migration's REVOKE stands.
  PERFORM pg_temp.ok(NOT has_table_privilege('authenticated', 'public.submission_ingestion_leases', 'SELECT'),
    'authenticated cannot read the ingestion leases');

  PERFORM pg_temp.as_user(pg_temp.u(2));
  PERFORM pg_temp.expect_state(format('SELECT * FROM public.list_live_deferred_replacement_submissions(%s)', v_a),
    '42501', 'a student cannot list deferred replacements');
  PERFORM pg_temp.as_user(pg_temp.u(1));
  PERFORM count(*) FROM public.list_live_deferred_replacement_submissions(v_a);
  PERFORM pg_temp.as_service();
END $$;

-- ---------------------------------------------------------------------------------------------
-- 9. Readiness: bulk_assign_reviews skips a draft whose submission is not ready to grade, and a
--    signed-in user's direct insert of a review assignment on one is refused
-- ---------------------------------------------------------------------------------------------
DO $$
DECLARE
  v_srs bigint;
  v_a bigint;
  v_rubric bigint;
  v_ready bigint;
  v_sync bigint;
  v_repl bigint;
  v_upl bigint;
  v_s9 bigint;
  v_man bigint;
  v_mf bigint;
  v_repo bigint;
  v_exam bigint;
  v_batch bigint;
BEGIN
  -- u(7): a second grader, whose reviews a reassignment moves.
  INSERT INTO auth.users (id, email) VALUES (pg_temp.u(7), 'ing-7@example.test');
  INSERT INTO public.profiles (id, class_id, is_private_profile, name)
  VALUES (pg_temp.p(13), 991201, true, 'ing-p13'), (pg_temp.p(14), 991201, false, 'ing-p14');
  INSERT INTO public.user_roles (user_id, class_id, role, private_profile_id, public_profile_id, disabled)
  VALUES (pg_temp.u(7), 991201, 'grader', pg_temp.p(13), pg_temp.p(14), false);

  INSERT INTO public.assignment_self_review_settings (class_id) VALUES (991201) RETURNING id INTO v_srs;
  INSERT INTO public.assignments (
    class_id, title, slug, description, release_date, due_date, total_points, autograder_points,
    group_config, self_review_setting_id, max_late_tokens, require_tokens_before_due_date, skip_repo_setup
  ) VALUES (
    991201, 'Ingest Review HW', 'ing-rv-hw-991201', 'desc',
    now() - interval '7 days', now() + interval '7 days', 100, 0,
    'individual', v_srs, 0, true, true
  ) RETURNING id INTO v_a;

  -- p(3): ready. p(5): ready, with a newer run still syncing that will replace it. p(7): an upload
  -- with no files. p(9): ready.
  v_ready := pg_temp.sub(v_a, pg_temp.p(3), 'rv-ready', true);
  PERFORM pg_temp.add_file(v_ready, 'Main.java');
  v_sync := pg_temp.sub(v_a, pg_temp.p(5), 'rv-sync', true);
  PERFORM pg_temp.add_file(v_sync, 'Main.java');
  v_repl := public.create_submission_with_ingestion_lease(
    v_a, 991201, 'org/ing-rv5', NULL, 'rv-repl', 5, 1, gen_random_uuid(), pg_temp.p(5));
  v_upl := pg_temp.sub(v_a, pg_temp.p(7), 'rv-upl', true, 'upload', 0);
  v_s9 := pg_temp.sub(v_a, pg_temp.p(9), 'rv-s9', true);
  PERFORM pg_temp.add_file(v_s9, 'Main.java');

  -- An inactive manual row linked to an exam scan, and an inactive autograder run of p(3) that was
  -- missing required files (a workflow error, but run_number > 0).
  v_man := pg_temp.sub(v_a, pg_temp.p(7), 'rv-man', false, 'manual', 0);
  INSERT INTO public.exams (class_id, assignment_id) VALUES (991201, v_a) RETURNING id INTO v_exam;
  INSERT INTO public.exam_scan_batches (class_id, exam_id) VALUES (991201, v_exam) RETURNING id INTO v_batch;
  INSERT INTO public.exam_scanned_submissions (class_id, exam_id, batch_id, exam_index, submission_id)
  VALUES (991201, v_exam, v_batch, 0, v_man);
  v_mf := pg_temp.sub(v_a, pg_temp.p(3), 'rv-mf', false, 'git', 4);
  INSERT INTO public.repositories (class_id, assignment_id, profile_id, repository)
  VALUES (991201, v_a, pg_temp.p(3), 'org/ing-rv3')
  RETURNING id INTO v_repo;
  INSERT INTO public.workflow_run_error (class_id, repository_id, submission_id, name)
  VALUES (991201, v_repo, v_mf, 'Missing required files: Main.java');

  PERFORM pg_temp.review_of(v_ready);
  SELECT a.grading_rubric_id INTO v_rubric FROM public.assignments a WHERE a.id = v_a;

  INSERT INTO fx VALUES
    ('rv_a', v_a), ('rv_rubric', v_rubric), ('rv_ready', v_ready), ('rv_sync', v_sync), ('rv_repl', v_repl),
    ('rv_upl', v_upl), ('rv_s9', v_s9), ('rv_man', v_man), ('rv_mf', v_mf),
    ('rv_sr_ready', pg_temp.review_of(v_ready)), ('rv_sr_upl', pg_temp.review_of(v_upl));

  PERFORM pg_temp.ok(public._submission_review_unready_reason(v_ready) IS NULL, 'a run with files is ready');
  PERFORM pg_temp.ok(public._submission_review_unready_reason(v_repl) = 'ingestion_pending', 'a run still ingesting is not ready');
  PERFORM pg_temp.ok(public._submission_review_unready_reason(v_upl) = 'no_files', 'an upload with no files is not ready');
  PERFORM pg_temp.ok(public._submission_review_unready_reason(v_sync) = 'replacement_syncing',
    'a submission whose replacement is still syncing is not ready');
  PERFORM pg_temp.ok(public._submission_review_unready_reason(
      (SELECT id FROM public.submissions WHERE sha = 'push9' AND class_id = 991201)) = 'rejected_push',
    'a rejected push-direct row (section 5b) is not ready');
  PERFORM pg_temp.ok(public._submission_review_unready_reason(v_man) = 'exam_scan_unfinalized',
    'a manual row with an unfinalized exam scan is not ready');
  UPDATE public.exam_scanned_submissions SET finalized_at = now() WHERE submission_id = v_man;
  PERFORM pg_temp.ok(public._submission_review_unready_reason(v_man) IS NULL, 'once the scan is finalized it is ready');
  PERFORM pg_temp.ok(public._submission_review_unready_reason(v_mf) IS NULL,
    'a graded run missing required files is ready (it stays gradable)');
  PERFORM pg_temp.ok(public._submission_review_unready_reason(-1) IS NULL, 'a missing submission has no reason');
END $$;

-- bulk_assign_reviews, as the instructor (it is SECURITY DEFINER and reads auth.uid()).
DO $$
DECLARE
  v_a bigint := (SELECT v FROM fx WHERE k = 'rv_a');
  v_rubric bigint := (SELECT v FROM fx WHERE k = 'rv_rubric');
  v_ready bigint := (SELECT v FROM fx WHERE k = 'rv_ready');
  v_sync bigint := (SELECT v FROM fx WHERE k = 'rv_sync');
  v_repl bigint := (SELECT v FROM fx WHERE k = 'rv_repl');
  v_upl bigint := (SELECT v FROM fx WHERE k = 'rv_upl');
  v_s9 bigint := (SELECT v FROM fx WHERE k = 'rv_s9');
  v_res jsonb;
BEGIN
  PERFORM pg_temp.as_user(pg_temp.u(1));
  -- v_repl is inactive: its review would land on v_sync, the active row Phase 2 moves it to.
  v_res := public.bulk_assign_reviews(991201, v_a, v_rubric, jsonb_build_array(
    jsonb_build_object('submission_id', v_ready, 'assignee_profile_id', pg_temp.p(1), 'rubric_part_id', NULL),
    jsonb_build_object('submission_id', v_sync, 'assignee_profile_id', pg_temp.p(1), 'rubric_part_id', NULL),
    jsonb_build_object('submission_id', v_upl, 'assignee_profile_id', pg_temp.p(1), 'rubric_part_id', NULL),
    jsonb_build_object('submission_id', v_repl, 'assignee_profile_id', pg_temp.p(1), 'rubric_part_id', NULL)
  ), now() + interval '3 days');
  PERFORM pg_temp.as_service();
  PERFORM pg_temp.ok(
    (v_res->>'success')::boolean
    AND (v_res->>'assignments_created')::integer = 1
    AND (v_res->>'skipped_unready')::integer = 3
    AND (SELECT array_agg(x::bigint ORDER BY x::bigint) FROM jsonb_array_elements_text(v_res->'skipped_unready_submission_ids') x)
        = (SELECT array_agg(x ORDER BY x) FROM unnest(ARRAY[v_sync, v_upl, v_repl]) x)
    AND (v_res->>'skipped_conflicts')::integer = 0,
    'bulk_assign_reviews assigns the ready submission and skips and reports the three that are not: ' || v_res::text);
  PERFORM pg_temp.ok(
    (SELECT array_agg(ra.submission_id) FROM public.review_assignments ra
     WHERE ra.assignment_id = v_a AND ra.rubric_id = v_rubric) = ARRAY[v_ready],
    'only the ready submission has a review assignment');

  -- Reassignment: u(7) holds v_sync and v_s9. Moving both to the instructor moves only v_s9;
  -- v_sync is not ready and stays with u(7).
  PERFORM pg_temp.assign(v_sync, pg_temp.p(13));
  PERFORM pg_temp.assign(v_s9, pg_temp.p(13));
  PERFORM pg_temp.as_user(pg_temp.u(1));
  v_res := public.bulk_assign_reviews(991201, v_a, v_rubric, jsonb_build_array(
    jsonb_build_object('submission_id', v_sync, 'assignee_profile_id', pg_temp.p(1), 'rubric_part_id', NULL),
    jsonb_build_object('submission_id', v_s9, 'assignee_profile_id', pg_temp.p(1), 'rubric_part_id', NULL)
  ), now() + interval '3 days', pg_temp.p(13));
  PERFORM pg_temp.as_service();
  PERFORM pg_temp.ok(
    (v_res->>'success')::boolean
    AND (v_res->>'assignments_replaced')::integer = 1
    AND (v_res->>'assignments_created')::integer = 1
    AND (v_res->>'skipped_unready')::integer = 1
    AND v_res->'skipped_unready_submission_ids' = jsonb_build_array(v_sync),
    'a reassignment moves the ready submission and skips the one that is not: ' || v_res::text);
  PERFORM pg_temp.ok(
    (SELECT array_agg(ra.assignee_profile_id) FROM public.review_assignments ra
     WHERE ra.submission_id = v_sync AND ra.rubric_id = v_rubric) = ARRAY[pg_temp.p(13)],
    'the unready submission stays with the grader being reassigned from');
  PERFORM pg_temp.ok(
    (SELECT array_agg(ra.assignee_profile_id) FROM public.review_assignments ra
     WHERE ra.submission_id = v_s9 AND ra.rubric_id = v_rubric) = ARRAY[pg_temp.p(1)],
    'the ready submission moved to the new grader');
END $$;

-- Direct writes by a signed-in user (Assign Single Review and its edit form).
SET LOCAL ROLE authenticated;
DO $$
DECLARE
  v_a bigint := (SELECT v FROM fx WHERE k = 'rv_a');
  v_rubric bigint := (SELECT v FROM fx WHERE k = 'rv_rubric');
  v_ready bigint := (SELECT v FROM fx WHERE k = 'rv_ready');
  v_upl bigint := (SELECT v FROM fx WHERE k = 'rv_upl');
  v_sr_ready bigint := (SELECT v FROM fx WHERE k = 'rv_sr_ready');
  v_sr_upl bigint := (SELECT v FROM fx WHERE k = 'rv_sr_upl');
  v_insert text := 'INSERT INTO public.review_assignments (assignee_profile_id, submission_id, submission_review_id, '
    || 'assignment_id, rubric_id, class_id, due_date) VALUES (%L, %s, %s, %s, %s, 991201, now() + interval ''3 days'')';
BEGIN
  PERFORM pg_temp.as_user(pg_temp.u(1));
  PERFORM pg_temp.expect_state(format(v_insert, pg_temp.p(13), v_upl, v_sr_upl, v_a, v_rubric), '23514',
    'the instructor cannot assign a review of an upload with no files');
  PERFORM pg_temp.expect_state(format(v_insert, pg_temp.p(13), v_ready, v_sr_ready, v_a, v_rubric), NULL,
    'the instructor can assign a review of a ready submission');
  -- With #1547's review_assignments_direct_write_rules present, it fires first and refuses any
  -- change of submission (42501); without it, this trigger refuses the unready target.
  PERFORM pg_temp.expect_state(
    format('UPDATE public.review_assignments SET submission_id = %s WHERE submission_id = %s AND assignee_profile_id = %L',
      v_upl, v_ready, pg_temp.p(13)),
    CASE WHEN to_regprocedure('public.review_assignments_direct_write_rules()') IS NULL THEN '23514' ELSE '42501' END,
    'a review assignment cannot be moved onto a submission that is not ready');
  PERFORM pg_temp.expect_state(format('SELECT public._require_review_assignment_submission_ready(991201, %s)', v_ready), NULL,
    'the check passes for a ready submission');

  PERFORM pg_temp.as_user(pg_temp.u(2));
  PERFORM pg_temp.expect_state(format('SELECT public._require_review_assignment_submission_ready(991201, %s)', v_upl), '42501',
    'a student cannot ask whether a submission is ready');
  PERFORM pg_temp.as_service();
END $$;
RESET ROLE;
DO $$
DECLARE
  v_rubric bigint := (SELECT v FROM fx WHERE k = 'rv_rubric');
  v_ready bigint := (SELECT v FROM fx WHERE k = 'rv_ready');
  v_upl bigint := (SELECT v FROM fx WHERE k = 'rv_upl');
  v_sync bigint := (SELECT v FROM fx WHERE k = 'rv_sync');
  v_repl bigint := (SELECT v FROM fx WHERE k = 'rv_repl');
BEGIN
  PERFORM pg_temp.as_service();
  PERFORM pg_temp.ok(
    (SELECT count(*) FROM public.review_assignments WHERE submission_id = v_ready AND rubric_id = v_rubric) = 2
    AND NOT EXISTS (SELECT 1 FROM public.review_assignments WHERE submission_id = v_upl),
    'only the ready insert was written, and the refused move left the row in place');

  -- Writers that are not a signed-in user's statement are not checked: the engine, the
  -- SECURITY DEFINER functions and the service role skip or decide for themselves.
  PERFORM pg_temp.assign(v_upl, pg_temp.p(13));
  PERFORM pg_temp.ok(EXISTS (SELECT 1 FROM public.review_assignments WHERE submission_id = v_upl),
    'a direct insert outside a signed-in user''s statement is not refused');

  -- A replacement whose lease went stale no longer holds its sibling back.
  UPDATE public.submission_ingestion_leases SET leased_at = now() - interval '5 minutes' WHERE submission_id = v_repl;
  PERFORM pg_temp.ok(public._submission_review_unready_reason(v_sync) IS NULL,
    'a stale replacement lease leaves the active submission ready');

  PERFORM pg_temp.ok(NOT has_function_privilege('authenticated', 'public._submission_review_unready_reason(bigint)', 'EXECUTE'),
    'authenticated cannot call the readiness reason directly');
  PERFORM pg_temp.ok(NOT has_function_privilege('anon', 'public._require_review_assignment_submission_ready(bigint, bigint)', 'EXECUTE'),
    'anon cannot call the readiness check');
END $$;

-- ---------------------------------------------------------------------------------------------
-- 10. Only ingestion changes the ingestion columns; the drain cron's invoker is service-role only
-- ---------------------------------------------------------------------------------------------
DO $$
DECLARE
  v_a bigint := (SELECT v FROM fx WHERE k = 'rv_a');
  v_old bigint;
  v_repl bigint;
BEGIN
  -- p(9) on the review assignment: a complete older row, and a newer run still syncing that will
  -- replace the active one.
  v_old := pg_temp.sub(v_a, pg_temp.p(9), 'rv-old9', false, NULL, 1, now() - interval '1 day');
  PERFORM pg_temp.add_file(v_old, 'Main.java');
  v_repl := public.create_submission_with_ingestion_lease(
    v_a, 991201, 'org/ing-rv9', NULL, 'rv-repl9', 9, 1, gen_random_uuid(), pg_temp.p(9));
  INSERT INTO fx VALUES ('col_old9', v_old), ('col_repl9', v_repl);

  PERFORM pg_temp.ok(NOT has_function_privilege('authenticated', 'public.invoke_pending_storage_deletions_drain_background_task()', 'EXECUTE'),
    'authenticated cannot invoke the drain');
  PERFORM pg_temp.ok(has_function_privilege('service_role', 'public.invoke_pending_storage_deletions_drain_background_task()', 'EXECUTE'),
    'service_role can invoke the drain');
  IF EXISTS (SELECT 1 FROM pg_extension WHERE extname = 'pg_cron') THEN
    PERFORM pg_temp.ok(EXISTS (
        SELECT 1 FROM cron.job
        WHERE jobname = 'pending-storage-deletions-drain' AND schedule = '7-59/15 * * * *'
      ), 'the drain is scheduled every 15 minutes');
  END IF;
END $$;

SET LOCAL ROLE authenticated;
DO $$
DECLARE
  v_ready bigint := (SELECT v FROM fx WHERE k = 'rv_ready');
  v_old bigint := (SELECT v FROM fx WHERE k = 'col_old9');
  v_repl bigint := (SELECT v FROM fx WHERE k = 'col_repl9');
BEGIN
  PERFORM pg_temp.as_user(pg_temp.u(1));
  PERFORM pg_temp.expect_state(format('UPDATE public.submissions SET ingestion_pending = false WHERE id = %s', v_repl),
    '42501', 'a grader cannot mark a submission that is still syncing as ingested');
  PERFORM pg_temp.expect_state(format('UPDATE public.submissions SET ingestion_pending = true WHERE id = %s', v_ready),
    '42501', 'a grader cannot mark a submission as syncing');
  PERFORM pg_temp.expect_state(format('UPDATE public.submissions SET staff_triggered = true WHERE id = %s', v_ready),
    '42501', 'a grader cannot set staff_triggered');
  PERFORM pg_temp.expect_state(format('UPDATE public.submissions SET activate_on_ingestion_complete = true WHERE id = %s', v_ready),
    '42501', 'a grader cannot set activate_on_ingestion_complete');
  PERFORM pg_temp.expect_state(format('UPDATE public.submissions SET ingestion_leased_at = now() WHERE id = %s', v_ready),
    '42501', 'a grader cannot set ingestion_leased_at');
  PERFORM pg_temp.expect_state(format('UPDATE public.submissions SET ingestion_claimed_at = NULL WHERE id = %s', v_repl),
    '42501', 'a grader cannot clear the claim marker');
  PERFORM pg_temp.expect_state(
    format('UPDATE public.submissions SET staff_triggered = staff_triggered, activate_on_ingestion_complete = activate_on_ingestion_complete WHERE id = %s', v_ready),
    NULL, 'an update that leaves the columns as they are is allowed (a whole-row save)');

  -- submission_set_active is SECURITY DEFINER: choosing a row still cancels the sibling's deferred
  -- activation when a signed-in user calls it.
  PERFORM pg_temp.as_user(pg_temp.u(5));
  PERFORM pg_temp.ok(public.submission_set_active(v_old), 'the student chooses an older complete row');
  PERFORM pg_temp.as_service();
END $$;
RESET ROLE;

SET LOCAL ROLE service_role;
DO $$
DECLARE
  v_ready bigint := (SELECT v FROM fx WHERE k = 'rv_ready');
BEGIN
  UPDATE public.submissions SET staff_triggered = true WHERE id = v_ready;
  UPDATE public.submissions SET staff_triggered = false WHERE id = v_ready;
END $$;
RESET ROLE;

DO $$
DECLARE
  v_old bigint := (SELECT v FROM fx WHERE k = 'col_old9');
  v_repl bigint := (SELECT v FROM fx WHERE k = 'col_repl9');
  v_ready bigint := (SELECT v FROM fx WHERE k = 'rv_ready');
BEGIN
  PERFORM pg_temp.as_service();
  PERFORM pg_temp.ok((SELECT is_active FROM public.submissions WHERE id = v_old), 'the chosen row is active');
  PERFORM pg_temp.ok(NOT (SELECT activate_on_ingestion_complete FROM public.submissions WHERE id = v_repl),
    'its sibling''s deferred activation was cancelled through the guard');
  PERFORM pg_temp.ok(NOT (SELECT staff_triggered OR activate_on_ingestion_complete OR ingestion_pending FROM public.submissions WHERE id = v_ready),
    'the refused updates changed nothing, and the service role''s did');
  PERFORM pg_temp.ok((SELECT ingestion_pending AND ingestion_claimed_at IS NOT NULL FROM public.submissions WHERE id = v_repl),
    'the syncing submission is still pending and keeps its claim marker');
END $$;

-- ---------------------------------------------------------------------------------------------
-- 11. The post-deploy sweep finishes PR rows an older worker left pending with their files
-- ---------------------------------------------------------------------------------------------
DO $$
DECLARE
  v_pr bigint := (SELECT v FROM fx WHERE k = 'a_pr');
  v_a bigint := (SELECT v FROM fx WHERE k = 'a');
  v_first bigint;
  v_second bigint;
  v_young bigint;
  v_leased bigint;
  v_fileless bigint;
  v_ag bigint;
  v_base bigint;
  v_released bigint;
  t uuid := gen_random_uuid();
  t2 uuid := gen_random_uuid();
  t3 uuid := gen_random_uuid();
  v_done integer;
BEGIN
  PERFORM pg_temp.ok(NOT has_function_privilege('authenticated', 'public.clear_stale_ingestion_pending(integer, integer)', 'EXECUTE'),
    'authenticated cannot run the sweep');
  PERFORM pg_temp.ok(has_function_privilege('service_role', 'public.clear_stale_ingestion_pending(integer, integer)', 'EXECUTE'),
    'service_role can run the sweep');
  -- Finish anything else that already qualifies (rows another suite or the seed left), so the
  -- counts below are this section's rows only.
  PERFORM public.clear_stale_ingestion_pending();

  -- An older webhook called the new ingest_pr_submission, wrote the files without a lease, and never
  -- completed the lease.
  v_first := public.ingest_pr_submission(v_pr, 'org/upstream-ing3', 12, 'base3', 'head3a', 'open', pg_temp.p(3), NULL, true);
  PERFORM pg_temp.add_file(v_first, 'Main.java');
  UPDATE public.submissions SET created_at = now() - interval '20 minutes' WHERE id = v_first;
  PERFORM pg_temp.ok((SELECT ingestion_pending AND is_active FROM public.submissions WHERE id = v_first),
    'fixture: the first version is active and stranded pending');

  -- Left alone, each for another student so none displaces the first version: a row younger than
  -- 15 minutes, a row with a (stale) lease, a row with no files, and an autograder row.
  v_young := public.ingest_pr_submission(v_pr, 'org/upstream-ing7', 14, 'base7', 'head7y', 'open', pg_temp.p(7), NULL, true);
  PERFORM pg_temp.add_file(v_young, 'Main.java');
  v_leased := public.ingest_pr_submission(v_pr, 'org/upstream-ing9', 13, 'base9', 'head9', 'open', pg_temp.p(9), NULL, true);
  PERFORM public.claim_submission_ingestion_lease(v_leased, t);
  PERFORM public.insert_submission_file_with_lease(v_leased, t, 'Main.java', 991201, false, 1, pg_temp.p(9), NULL, 'x');
  UPDATE public.submission_ingestion_leases SET leased_at = now() - interval '1 hour' WHERE submission_id = v_leased;
  v_fileless := public.ingest_pr_submission(v_pr, 'org/upstream-ing1', 15, 'base1', 'head1f', 'open', pg_temp.p(1), NULL, true);
  v_ag := public.create_submission_with_ingestion_lease(v_a, 991201, 'org/ing-sweep', NULL, 'sweep-ag', 30, 1, gen_random_uuid(), pg_temp.p(5));
  PERFORM pg_temp.add_file(v_ag, 'Main.java');
  DELETE FROM public.submission_ingestion_leases WHERE submission_id = v_ag;
  -- A worker of this migration's code claimed a newer version, wrote part of its files and released
  -- its lease, as a clone that fails after a reclaim does. Only the claim marker tells that partial
  -- set from one an older worker wrote, so the sweep must leave it pending and waiting, and keep the
  -- complete version active.
  v_base := public.ingest_pr_submission(v_pr, 'org/upstream-ing13', 16, 'base13', 'head13a', 'open', pg_temp.p(13), NULL, true);
  PERFORM pg_temp.ok(public.claim_submission_ingestion_lease(v_base, t3) = 'claimed', 'fixture: the first version is claimed');
  PERFORM public.insert_submission_file_with_lease(v_base, t3, 'Main.java', 991201, false, 1, pg_temp.p(13), NULL, 'x');
  PERFORM public.complete_submission_ingestion_lease(v_base, t3);
  PERFORM pg_temp.ok((SELECT is_active AND NOT ingestion_pending FROM public.submissions WHERE id = v_base),
    'fixture: the first version is complete and active');
  v_released := public.ingest_pr_submission(v_pr, 'org/upstream-ing13', 16, 'base13', 'head13b', 'open', pg_temp.p(13), NULL, true);
  PERFORM pg_temp.ok((SELECT ingestion_claimed_at IS NULL AND activate_on_ingestion_complete AND NOT is_active
      FROM public.submissions WHERE id = v_released),
    'a new PR version waits inactive and starts with no claim marker');
  PERFORM pg_temp.ok(public.claim_submission_ingestion_lease(v_released, t2) = 'claimed', 'fixture: a worker claims the row');
  PERFORM public.insert_submission_file_with_lease(v_released, t2, 'Partial.java', 991201, false, 1, pg_temp.p(13), NULL, 'x');
  PERFORM pg_temp.ok(public.release_submission_ingestion_lease(v_released, t2), 'fixture: the worker releases its lease');
  PERFORM pg_temp.ok(
    (SELECT ingestion_pending AND ingestion_claimed_at IS NOT NULL FROM public.submissions WHERE id = v_released)
    AND NOT EXISTS (SELECT 1 FROM public.submission_ingestion_leases WHERE submission_id = v_released),
    'a released row stays pending with no lease row and keeps its claim marker');
  PERFORM pg_temp.ok((SELECT ingestion_claimed_at IS NOT NULL FROM public.submissions WHERE id = v_ag),
    'an autograder row created under a lease carries the claim marker');

  PERFORM pg_temp.ok(v_young IS NOT NULL AND v_leased IS NOT NULL AND v_fileless IS NOT NULL AND v_base IS NOT NULL
      AND v_released IS NOT NULL,
    'fixture: each PR link was the sole candidate and was confirmed');
  UPDATE public.submissions SET created_at = now() - interval '20 minutes'
  WHERE id IN (v_leased, v_fileless, v_ag, v_base, v_released);

  v_done := public.clear_stale_ingestion_pending();
  PERFORM pg_temp.ok(v_done = 1, 'the sweep finishes exactly the stranded row, got ' || v_done);
  PERFORM pg_temp.ok((SELECT NOT ingestion_pending AND is_active FROM public.submissions WHERE id = v_first),
    'the stranded first version is no longer pending and stays active');
  PERFORM pg_temp.ok(NOT EXISTS (SELECT 1 FROM public.submission_ingestion_leases WHERE submission_id = v_first),
    'the sweep leaves no lease behind');
  PERFORM pg_temp.ok((SELECT ingestion_pending FROM public.submissions WHERE id = v_young), 'a row younger than 15 minutes is left');
  PERFORM pg_temp.ok((SELECT ingestion_pending FROM public.submissions WHERE id = v_leased), 'a row with a lease is left');
  PERFORM pg_temp.ok((SELECT ingestion_pending FROM public.submissions WHERE id = v_fileless), 'a row with no files is left');
  PERFORM pg_temp.ok((SELECT ingestion_pending AND NOT is_active FROM public.submissions WHERE id = v_released),
    'a row this migration''s code claimed and released with partial files is left pending and inactive');
  PERFORM pg_temp.ok((SELECT is_active FROM public.submissions WHERE id = v_base),
    'and the complete version it would have replaced stays active');
  PERFORM pg_temp.ok((SELECT ingestion_pending AND NOT is_active FROM public.submissions WHERE id = v_ag),
    'an autograder row is left pending and inactive');

  -- A later version waits inactive behind the complete first one; the older worker strands it too.
  -- The sweep activates it, as complete_submission_ingestion_lease would have.
  v_second := public.ingest_pr_submission(v_pr, 'org/upstream-ing3', 12, 'base3', 'head3b', 'open', pg_temp.p(3), NULL, true);
  PERFORM pg_temp.ok((SELECT NOT is_active AND ingestion_pending AND activate_on_ingestion_complete FROM public.submissions WHERE id = v_second),
    'fixture: the second version waits inactive with a deferred activation');
  PERFORM pg_temp.add_file(v_second, 'Main.java');
  UPDATE public.submissions SET created_at = now() - interval '16 minutes' WHERE id = v_second;
  PERFORM pg_temp.ok(public.clear_stale_ingestion_pending() = 1, 'the sweep finishes the second version');
  PERFORM pg_temp.ok((SELECT is_active AND NOT ingestion_pending FROM public.submissions WHERE id = v_second),
    'the stranded newer version becomes the active submission');
  PERFORM pg_temp.ok(NOT (SELECT is_active FROM public.submissions WHERE id = v_first), 'the first version is demoted');
  PERFORM pg_temp.ok(public.clear_stale_ingestion_pending() = 0, 'a second sweep finds nothing');
END $$;

SELECT 'submission-ingestion-leases: all checks passed' AS result;
ROLLBACK;
