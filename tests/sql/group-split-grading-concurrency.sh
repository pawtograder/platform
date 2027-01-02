#!/usr/bin/env bash
# Locking between two sessions in 20261231150000_group_split_grading_continuity.sql (#1278).
# Run against a disposable, fully migrated Supabase database (never production), with psql:
#   DB_URL=postgresql://postgres:postgres@127.0.0.1:<port>/postgres tests/sql/group-split-grading-concurrency.sh
# or with the database container's psql (DB_NAME defaults to postgres):
#   DB_CONTAINER=supabase_db_<project> tests/sql/group-split-grading-concurrency.sh
# Commits its fixture in class 994004, and removes it when it ends, however it ends. Until then it turns
# group_repo_transitions_enabled on, and stops the cron jobs that would sweep the seed jobs or read the queues.
# Takes about a minute: each race has its own assignment, so many run at once. CI does not run it, because it
# commits.
#
# In every race the session that comes second waits for the first, except where it says otherwise.
#   1. Two runs claim one generation. One gets it.
#   2. A run finishes the seed submission while a student submits. The student's submission wins in either order.
#   3. A worker whose lease expired finishes while another takes the submission over. Its token is refused.
#   4. The same as 2 for a push-direct assignment.
#   5. The assignment is deleted while a run finishes, and after its job and submission reference each other. No
#      foreign key is violated, and nothing is left.
#   6. Two workers reserve one dispatch. One gets it.
#   7. A student joins the target while a dispatch is reserved. Join first: it is not reserved.
#   8. A worker renews its expired lease while seed_repair_sweep runs. Renewal first: the sweep doesn't wait, and leaves
#      the run alone. Sweep first: the run is shut out.
#   9. Another worker takes an expired lease over while an instructor retries. The same.
#  10. A student force-pushes back to an old commit while a seed is activated (push-direct). Whichever commits first
#      stays, because the other was decided before it.
#      Two seeds of one target are activated: the one ordered later stays, though it had read the version before the
#      other was activated. And a request cleans up after an instructor's retry gave its row to the next request.
#  11. A student's enrollment is disabled while the seed of their own repository is reserved, or activated.
#  12. A late commit is promoted while its preview is offered to a seed. The preview is refused without waiting: a
#      session that held the counter and waited for the preview would deadlock with the promotion.
#  13. A new generation is claimed while the old one's submission is passed off as the new run's.
#  14. A seed pull request is recorded as merged while the caller's lease is renewed, has expired, or is another's.
#  15. The same merge is reported twice, and the caller that got the first answer died. The second asks for the
#      handout sync again, and it is queued once.
#  16. A webhook looks up the submission of a push while staff choose another one by hand. Lookup first: the push is
#      noted. Staff first: it is not, because its submission is no longer active.
#  17. Two webhooks create the submission of one commit. The second is refused, tries again, gets 0 and no error, and its push
#      is recorded.
#  18. One delivery of a run creates the submission while another is rejected before it has one. Submission first: the
#      rejection leaves the dispatch alone. Rejection first: the dispatch fails, and no submission is created.
#  19. The same after a delivery has withdrawn its submission, and before it reports the rejection: another one creates a
#      replacement.
set -euo pipefail
if [[ -n "${DB_URL:-}" ]]; then
  PSQL=(psql "$DB_URL" -X -q -v ON_ERROR_STOP=1 -v VERBOSITY=verbose -t -A)
elif [[ -n "${DB_CONTAINER:-}" ]]; then
  PSQL=(docker exec -i "$DB_CONTAINER" psql -U postgres -d "${DB_NAME:-postgres}" -X -q -v ON_ERROR_STOP=1 -v VERBOSITY=verbose -t -A)
else
  echo "set DB_URL or DB_CONTAINER to a disposable database" >&2
  exit 1
fi
fail() { echo "FAIL: $*" >&2; exit 1; }
sql() { "${PSQL[@]}" -c "SET client_min_messages = error" -c "$1"; }
eq() { [[ "$2" == "$3" ]] || fail "$1: expected '$3', got '$2'"; echo "PASS: $1"; }
has() { grep -q "$2" "$OUT/$3" || fail "$1: $(cat "$OUT/$3")"; echo "PASS: $1"; }

# Removes everything in class 994004. The delete path of assignments breaks the references between seed jobs and
# submissions in both directions. The rest goes in rounds, until nothing refers to it any more.
remove_fixture() {
  "${PSQL[@]}" >/dev/null <<'SQL'
SET client_min_messages = error;
SET lock_timeout = '10s';
BEGIN;
DELETE FROM public.repository_git_leases l USING public.repositories r WHERE r.id = l.repository_id AND r.class_id = 994004;
-- An unfinished job, or one that is grading, keeps its assignment.
UPDATE public.repository_seed_jobs SET status = 'failed', submission_dispatch_status = 'failed' WHERE class_id = 994004;
DO $$
DECLARE
  v_name text;
  v_rows bigint;
  v_deleted bigint;
  v_blocked text;
BEGIN
  PERFORM public.delete_assignment_with_all_data(a.id, a.class_id) FROM public.assignments a WHERE a.class_id = 994004;
  -- A class and its gradebook refer to each other.
  UPDATE public.classes SET gradebook_id = NULL WHERE id = 994004;
  LOOP
    v_deleted := 0;
    v_blocked := NULL;
    FOR v_name IN
      SELECT c.oid::regclass::text FROM pg_class c
      JOIN pg_attribute a ON a.attrelid = c.oid AND a.attname = 'class_id' AND NOT a.attisdropped
      WHERE c.relnamespace = 'public'::regnamespace AND c.relkind IN ('r', 'p') AND NOT c.relispartition
    LOOP
      BEGIN
        EXECUTE format('DELETE FROM %s WHERE class_id = 994004', v_name);
        GET DIAGNOSTICS v_rows = ROW_COUNT;
        v_deleted := v_deleted + v_rows;
      EXCEPTION WHEN foreign_key_violation THEN
        v_blocked := concat_ws('; ', v_blocked, sqlerrm);
      END;
    END LOOP;
    EXIT WHEN v_deleted = 0;
  END LOOP;
  IF v_blocked IS NOT NULL THEN
    RAISE EXCEPTION 'rows of class 994004 are left: %', v_blocked;
  END IF;
END $$;
DELETE FROM public.classes WHERE id = 994004;
-- A new user is enrolled in the demo class, too.
CREATE TEMP TABLE demo_profiles ON COMMIT DROP AS
SELECT unnest(ARRAY[private_profile_id, public_profile_id]) AS id FROM public.user_roles WHERE user_id::text LIKE '00000000-0000-4000-8000-0000009944__';
DELETE FROM public.gradebook_column_students WHERE student_id IN (SELECT id FROM demo_profiles);
DELETE FROM public.user_roles WHERE user_id::text LIKE '00000000-0000-4000-8000-0000009944__';
DELETE FROM public.profiles WHERE id IN (SELECT id FROM demo_profiles);
DELETE FROM public.users WHERE user_id::text LIKE '00000000-0000-4000-8000-0000009944__';
DELETE FROM auth.users WHERE id::text LIKE '00000000-0000-4000-8000-0000009944__';
-- Last, because the deletes above queue messages too, some of them for the demo class.
DELETE FROM public.gradebook_row_recalc_state WHERE student_id IN (SELECT id FROM demo_profiles);
DELETE FROM public.audit WHERE coalesce(new, old)->>'id' IN (SELECT id::text FROM demo_profiles)
  OR coalesce(new, old)->>'student_id' IN (SELECT id::text FROM demo_profiles);
DO $$
DECLARE
  v_name text;
BEGIN
  FOR v_name IN SELECT format('%I.%I', n.nspname, c.relname) FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
                WHERE n.nspname = 'pgmq' AND c.relkind = 'r' AND c.relname ~ '^[qa]_' LOOP
    EXECUTE format($q$
      WITH gone AS (
        DELETE FROM %s WHERE message->>'class_id' = '994004' OR message->'args'->>'userId' LIKE '00000000-0000-4000-8000-0000009944__'
          OR message->>'student_id' IN (SELECT id::text FROM demo_profiles) RETURNING message->>'log_id' AS log_id
      ) DELETE FROM public.api_gateway_calls c USING gone WHERE c.id::text = gone.log_id$q$, v_name);
  END LOOP;
END $$;
COMMIT;
SQL
}

# A run that was killed leaves its rows.
remove_fixture || fail "could not remove the rows of an earlier run"
OUT="$(mktemp -d)"
FLAG="$(sql "SELECT value FROM public.system_settings WHERE key = 'group_repo_transitions_enabled'")"
CRON_JOBS="$(sql "SELECT string_agg(jobid::text, ',') FROM cron.job WHERE active AND jobname IN ('seed-repair-sweep', 'invoke-github-async-worker-every-minute')")"
cron_active() { [[ -z "$CRON_JOBS" ]] || sql "SELECT cron.alter_job(j, active := $1) FROM unnest(ARRAY[$CRON_JOBS]) j" >/dev/null; }
cleanup() {
  local status=$?
  trap - EXIT
  # The sessions of a failed run may still hold locks. Each ends by itself within seconds.
  wait
  sql "UPDATE public.system_settings SET value = '$FLAG' WHERE key = 'group_repo_transitions_enabled'" || status=1
  cron_active true || status=1
  remove_fixture || { echo "FAIL: the fixture of class 994004 was not removed" >&2; status=1; }
  rm -rf "$OUT"
  exit "$status"
}
trap cleanup EXIT
cron_active false
sql "UPDATE public.system_settings SET value = 'true' WHERE key = 'group_repo_transitions_enabled'"

priv() { printf '00000000-0000-4000-9000-0000009944%02d' "$1"; }

# User 0 is the instructor, 1 to 30 and 90 are students. Each race n has assignment 995100+n, a target group 995300+n
# with student n (18 to 21: the student alone), repositories 995400+n (source) and 995500+n (target), and a completed
# seed job 995600+n whose commit is 'seed-sha', ordered an hour ago (24 to 27: one that waits for its pull request).
# 28 and 29 have a second job 995700+n, whose commit is 'seed-b-sha', ordered half an hour ago.
# The class has no gradebook columns: submissions to different assignments of a class can deadlock with each other and
# with the gradebook worker on the rows that queue a recalculation, which isn't what these races are about.
"${PSQL[@]}" >/dev/null <<'SQL'
SET client_min_messages = error;
BEGIN;
CREATE FUNCTION pg_temp.u(kind text, n integer) RETURNS uuid LANGUAGE sql AS $$
  SELECT format('00000000-0000-4000-%s-0000009944%s', kind, lpad(n::text, 2, '0'))::uuid $$;
CREATE FUNCTION pg_temp.solo(n integer) RETURNS boolean LANGUAGE sql AS $$ SELECT n BETWEEN 18 AND 21 $$;
INSERT INTO public.classes (id, name, slug, github_org, time_zone) VALUES (994004, 'Split race', 'split-race-994004', 'split-race-org', 'UTC');
INSERT INTO auth.users (id, email) SELECT pg_temp.u('8000', n), 'split-race-' || n || '@example.test' FROM (SELECT generate_series(0, 34) UNION SELECT 90) u(n);
INSERT INTO public.profiles (id, class_id, is_private_profile, name)
SELECT pg_temp.u('9000', n), 994004, true, 'p' || n FROM (SELECT generate_series(0, 34) UNION SELECT 90) u(n)
UNION ALL SELECT pg_temp.u('a000', n), 994004, false, 'pub' || n FROM (SELECT generate_series(0, 34) UNION SELECT 90) u(n);
INSERT INTO public.user_roles (user_id, class_id, role, private_profile_id, public_profile_id)
SELECT pg_temp.u('8000', n), 994004, (CASE WHEN n = 0 THEN 'instructor' ELSE 'student' END)::public.app_role,
       pg_temp.u('9000', n), pg_temp.u('a000', n) FROM (SELECT generate_series(0, 34) UNION SELECT 90) u(n);
INSERT INTO public.assignment_self_review_settings (id, class_id) VALUES (994004, 994004);
INSERT INTO public.assignments (id, class_id, title, slug, due_date, release_date, group_config, repo_mode, template_repo, latest_template_sha, self_review_setting_id)
SELECT 995100 + n, 994004, 'Split race ' || n, 'split-race-' || n, now() + interval '7 days', now() + interval '1 day', 'both',
       'template_only_staff', 'split-race-org/handout-' || n, 'handout-2', 994004 FROM generate_series(1, 34) n;
DELETE FROM public.gradebook_column_students WHERE class_id = 994004;
DELETE FROM public.gradebook_columns WHERE class_id = 994004;
INSERT INTO public.assignment_group_transitions (id, class_id, assignment_id, transition_type, actor_user_id)
SELECT 995100 + n, 994004, 995100 + n, 'split_to_groups', pg_temp.u('8000', 0) FROM generate_series(1, 34) n;
INSERT INTO public.assignment_groups (id, assignment_id, class_id, name)
SELECT 995200 + n, 995100 + n, 994004, 'source' FROM generate_series(1, 34) n
UNION ALL SELECT 995300 + n, 995100 + n, 994004, 'target' FROM generate_series(1, 34) n;
INSERT INTO public.assignment_groups_members (assignment_group_id, assignment_id, class_id, profile_id, added_by)
SELECT 995300 + n, 995100 + n, 994004, pg_temp.u('9000', n), pg_temp.u('9000', 0) FROM generate_series(1, 34) n WHERE NOT pg_temp.solo(n);
INSERT INTO public.repositories (id, class_id, assignment_id, assignment_group_id, profile_id, repository, is_github_ready)
SELECT 995400 + n, 994004, 995100 + n, 995200 + n, NULL, 'split-race-org/source-' || n, true FROM generate_series(1, 34) n
UNION ALL SELECT 995500 + n, 994004, 995100 + n, CASE WHEN NOT pg_temp.solo(n) THEN 995300 + n END, CASE WHEN pg_temp.solo(n) THEN pg_temp.u('9000', n) END,
       'split-race-org/target-' || n, true FROM generate_series(1, 34) n;
INSERT INTO public.repository_seed_jobs (id, class_id, assignment_id, transition_id, git_provider, source_repository_id, target_repository_id,
  target_group_id, target_profile_id, approved_recipient_profile_ids, mode, status, result_sha, pr_number, effective_handout_sha, seed_ordered_at,
  completed_at, trigger_submission)
SELECT 995600 + n, 994004, 995100 + n, 995100 + n, 'github', 995400 + n, 995500 + n, CASE WHEN NOT pg_temp.solo(n) THEN 995300 + n END,
       CASE WHEN pg_temp.solo(n) THEN pg_temp.u('9000', n) END, ARRAY[pg_temp.u('9000', n)], 'seed_main', CASE WHEN n BETWEEN 24 AND 27 THEN 'pr_opened' ELSE 'completed' END,
       CASE WHEN n NOT BETWEEN 24 AND 27 THEN 'seed-sha' END, CASE WHEN n BETWEEN 24 AND 27 THEN 12 END, 'handout-1', now() - interval '1 hour',
       CASE WHEN n NOT BETWEEN 24 AND 27 THEN now() - interval '1 hour' END, true FROM generate_series(1, 34) n;
INSERT INTO public.repository_seed_jobs (id, class_id, assignment_id, transition_id, git_provider, source_repository_id, target_repository_id,
  target_group_id, approved_recipient_profile_ids, mode, status, result_sha, effective_handout_sha, seed_ordered_at, completed_at, trigger_submission)
SELECT 995700 + n, class_id, assignment_id, transition_id, git_provider, source_repository_id, target_repository_id, target_group_id,
       approved_recipient_profile_ids, mode, status, 'seed-b-sha', effective_handout_sha, now() - interval '30 minutes', now() - interval '30 minutes', true
FROM public.repository_seed_jobs j, generate_series(28, 29) n WHERE j.id = 995600 + n;
-- The student of 16 and 17 pushed two commits before the seed, the second of which is active.
INSERT INTO public.submissions (assignment_id, class_id, assignment_group_id, repository_id, repository, sha, run_number, run_attempt, submitted_via, created_at)
SELECT 995100 + n, 994004, 995300 + n, 995500 + n, 'split-race-org/target-' || n, sha, 0, 0, 'git', now() - age
FROM (VALUES ('old-sha', interval '3 hours'), ('mid-sha', interval '2 hours')) v(sha, age), generate_series(16, 17) n ORDER BY n, age DESC;
-- The student of 22 pushed a commit in the window of an extension, and its preview is graded.
INSERT INTO public.repository_check_runs (class_id, repository_id, assignment_group_id, sha, commit_message, created_at, status)
VALUES (994004, 995522, 995322, 'late-sha', 'work', now() - interval '30 minutes', '{"created_by": "github push by student"}');
SELECT public._deadline_regrade_enumerate(995122, 994004, now() - interval '1 hour', NULL, '{}'::bigint[]);
INSERT INTO public.submissions (assignment_id, class_id, assignment_group_id, repository_id, repository, sha, run_number, run_attempt, is_staged, staged_generation)
SELECT 995122, 994004, 995322, 995522, 'split-race-org/target-22', 'late-sha', 5, 1, true, (public.regrade_reserve_preview_run(995522, 'late-sha')->>'generation')::integer;
INSERT INTO public.grader_results (submission_id, class_id, assignment_group_id, score, max_score, lint_output, lint_output_format, lint_passed)
SELECT id, 994004, 995322, 80, 100, '', 'text', true FROM public.submissions WHERE repository_id = 995522;
SELECT public.regrade_finalize_preview_result(id) FROM public.grader_results WHERE class_id = 994004;
COMMIT;
SQL

# Statements of the service role in one transaction, which stays open for $2 more seconds. $3 is the session's
# name. With $4, waits first until the session of that name has its locks and sleeps. Prints the results, or
# the error with its SQLSTATE.
session() {
  local statement="$1" hold="$2" name="$3" after="${4:-}"
  "${PSQL[@]}" 2>&1 <<SQL || true
SET client_min_messages = error;
SET deadlock_timeout = '200ms';
SET application_name = '$name';
DO \$\$
BEGIN
  FOR i IN 1..200 LOOP
    EXIT WHEN '$after' = '' OR EXISTS (SELECT 1 FROM pg_stat_activity WHERE datname = current_database() AND application_name = '$after' AND wait_event = 'PgSleep');
    IF i = 200 THEN RAISE EXCEPTION '$after never reached its sleep'; END IF;
    PERFORM pg_sleep(0.05);
    PERFORM pg_stat_clear_snapshot();
  END LOOP;
END \$\$;
BEGIN;
SET LOCAL ROLE service_role;
$statement;
SELECT pg_sleep($hold) \\g /dev/null
COMMIT;
SELECT 'committed';
SQL
}
# race <name> <A> <B>. Runs A, which keeps its locks for 2 seconds, and B once A has them. Leaves their output
# in $OUT/<name>.a and .b.
race() {
  session "$2" 2 "split-race-$1-a" >"$OUT/$1.a" &
  local a=$!
  session "$3" 0 "split-race-$1-b" "split-race-$1-a" >"$OUT/$1.b"
  wait "$a"
}
# Prints the name of every race whose B waited for a lock A held, once the races are over.
watch_races() {
  "${PSQL[@]}" <<'SQL'
SET client_min_messages = error;
CREATE TEMP TABLE waited (name text PRIMARY KEY);
DO $$
DECLARE
  v_started boolean := false;
  v_idle integer := 0;
BEGIN
  FOR i IN 1..600 LOOP
    PERFORM pg_stat_clear_snapshot();
    IF EXISTS (SELECT 1 FROM pg_stat_activity WHERE datname = current_database() AND application_name LIKE 'split-race-%') THEN
      v_started := true;
      v_idle := 0;
    ELSE
      v_idle := v_idle + 1;
    END IF;
    EXIT WHEN v_started AND v_idle > 20;
    INSERT INTO waited
    SELECT substring(b.application_name FROM '^split-race-(.*)-b$')
    FROM pg_stat_activity b
    JOIN pg_stat_activity a ON a.pid = ANY (pg_blocking_pids(b.pid)) AND a.application_name = regexp_replace(b.application_name, '-b$', '-a')
    WHERE b.datname = current_database() AND b.application_name LIKE 'split-race-%-b'
    ON CONFLICT DO NOTHING;
    PERFORM pg_sleep(0.05);
  END LOOP;
END $$;
SELECT name FROM waited;
SQL
}

token() { printf '00000000-0000-4000-b000-0000009944%02d' "$1"; }
reserve() { echo "SELECT public.seed_reserve_grading_dispatch($((995600 + $1)))->>'ok'"; }
# The functions below act for generation $GEN, or 1, and run $RUN, or 100.
claim() { echo "SELECT coalesce(r->>'reason', r->>'ok') FROM public.seed_claim_dispatch_run($((995600 + $1)), ${GEN:-1}, $((995500 + $1)), 'seed-sha', $2, 1) r"; }
# create <race> <sha> <token> [seed job]. The submission of run 100, or of the student's own run 7.
create() {
  echo "SELECT public.create_submission_with_ingestion_lease(p_assignment_id => $((995100 + $1)), p_class_id => 994004, p_repository => 'split-race-org/target-$1',
    p_repository_id => $((995500 + $1)), p_sha => '$2', p_run_number => $([[ -n "${4:-}" ]] && echo 100 || echo 7), p_run_attempt => 1, p_lease_token => '$(token "$3")',
    p_assignment_group_id => $((995300 + $1)), p_staff_triggered => $([[ -n "${4:-}" ]] && echo true || echo false), p_seed_job_id => ${4:-NULL}) IS NOT NULL"
}
owner() { if (($1 >= 18 && $1 <= 21)); then echo "p_profile_id => '$(priv "$1")'"; else echo "p_assignment_group_id => $((995300 + $1))"; fi; }
push() {
  echo "SELECT public.create_push_direct_submission_row(p_assignment_id => $((995100 + $1)), p_class_id => 994004, p_repository => 'split-race-org/target-$1',
    p_repository_id => $((995500 + $1)), p_sha => '$2', $(owner "$1"), p_staff_triggered => $([[ -n "${3:-}" ]] && echo true || echo false),
    p_seed_job_id => ${3:-NULL}$([[ -n "${3:-}" ]] && echo ", p_seed_generation => ${GEN:-1}, p_seed_claim_token => '$(token "${REQUEST:-$1}")'")) IS NOT NULL"
}
# take <race> [request]: a push-direct request claims the race's job, or $JOB. The functions below act for $REQUEST, or the race's.
take() { echo "SELECT coalesce(r->>'reason', r->>'ok') FROM public.seed_claim_push_direct_ingestion(${JOB:-$((995600 + $1))}, ${GEN:-1}, '$(token "${2:-$1}")') r"; }
clean() { echo "SELECT concat_ws(' ', r->>'deleted', r->>'recorded', r->>'reason') FROM public.cleanup_failed_seed_push_direct_submission(${JOB:-$((995600 + $1))}, ${GEN:-1}, '$(token "${REQUEST:-$1}")', $SUB, 'broken') r"; }
sub_id() { echo "(SELECT max(id) FROM public.submissions WHERE repository_id = $((995500 + $1)) AND sha = '$2')"; }
finish() { echo "SELECT r->>'reason' FROM public.complete_seed_submission_ingestion_lease($SUB, '$(token "$2")', $((995600 + $1)), ${GEN:-1}, ${RUN:-100}, 1) r"; }
# activate <race> [student promotion version]
activate() { echo "SELECT r->>'reason' FROM public.activate_seed_push_direct_submission(${JOB:-$((995600 + $1))}, ${GEN:-1}, $SUB, ${2:-NULL}, '$(token "${REQUEST:-$1}")') r"; }
delete_assignment() { echo "SELECT public.delete_assignment_with_all_data($((995100 + $1)), 994004)->>'success'"; }
join() { echo "INSERT INTO public.assignment_groups_members (assignment_group_id, assignment_id, class_id, profile_id, added_by) VALUES ($((995300 + $1)), $((995100 + $1)), 994004, '$(priv 90)', '$(priv 0)')"; }
renew() { echo "SELECT public.renew_submission_ingestion_lease($SUB, '$(token "$1")')"; }
reclaim() { echo "SELECT public.claim_submission_ingestion_lease($SUB, '$(token "$1")')"; }
# promote <race> <sha> <promotion version>, decided when the race's newest submission was the last.
promote() { echo "SELECT public.promote_push_direct_submission($(sub_id "$1" "$2"), (SELECT max(id) FROM public.submissions WHERE repository_id = $((995500 + $1))), $3)"; }
# lookup <race> <sha> <push event id>: a webhook finds the submission of a push. Prints whether it is active.
lookup() {
  echo "SELECT r.is_active FROM public.lookup_push_direct_submission_for_event($((995100 + $1)), $((995500 + $1)), 'split-race-org/target-$1', '$2', $((995300 + $1)), NULL, '$3', true) r"
}
disable() { echo "UPDATE public.user_roles SET disabled = true WHERE private_profile_id = '$(priv "$1")'"; }
as_instructor() { echo "SELECT set_config('request.jwt.claims', '{\"sub\":\"00000000-0000-4000-8000-000000994400\",\"role\":\"authenticated\"}', true) \\g /dev/null"; }
select_by_hand() { as_instructor; echo "SELECT public.submission_set_active($(sub_id "$1" "$2"))"; }
reserve_again() { echo "SELECT set_config('request.jwt.claims', '', true) \\g /dev/null"; reserve "$1"; }
# reject <race>: a delivery of the run is rejected before it has a submission.
reject() { echo "SELECT public.seed_mark_grading_dispatch_outcome($((995600 + $1)), 1, 'failed', 'broken', p_only_if_unclaimed_submission => true)"; }
retry() { as_instructor; echo "SELECT public.retry_repository_seed_dispatch($((995600 + $1)))->>'dispatch_generation'"; }
# merged <race> [lease token]
merged() {
  echo "SELECT concat_ws(' ', coalesce(r->>'status', ''), r->>'reason', 'replay=' || (r->>'already_reconciled'), 'sync=' || (r->>'should_enqueue_handout_sync'))
    FROM public.reconcile_seed_pull_request_closed($((995600 + $1)), $((995500 + $1)), 12, true, 'merge-sha', true, NULL, $([[ -n "${2:-}" ]] && echo "'$(token "$2")'" || echo NULL), 'main') r"
}
git_lease() { echo "SELECT public.acquire_repository_git_lease($((995500 + $1)), '$(token "$2")', 'reconcile_seed_pr')"; }
sync() { echo "SELECT public.enqueue_post_seed_handout_sync($((995500 + $1)))"; }
# age <race>: its dispatch was reserved 16 minutes ago, and its worker's last heartbeat is 3 minutes old.
age() {
  sql "UPDATE public.repository_seed_jobs SET reserved_at = now() - interval '16 minutes' WHERE id = $((995600 + $1));
    UPDATE public.submission_ingestion_leases SET leased_at = now() - interval '3 minutes' WHERE submission_id = ${SUBS[$1]}"
}
status() { sql "SELECT status FROM public.repository_seed_jobs WHERE id = $((995600 + $1))"; }
job() { sql "SELECT concat_ws(' ', submission_dispatch_status, dispatch_generation, claimed_run_id, submission_dispatch_error) FROM public.repository_seed_jobs WHERE id = $((995600 + $1))"; }
# The commits of a race's active submissions.
active() { sql "SELECT string_agg(sha, ',') FROM public.submissions WHERE repository_id = $((995500 + $1)) AND is_active"; }
left() { sql "SELECT (SELECT count(*) FROM public.repository_seed_jobs WHERE id = $((995600 + $1))) + (SELECT count(*) FROM public.submissions WHERE assignment_id = $((995100 + $1)))
  + (SELECT count(*) FROM public.assignments WHERE id = $((995100 + $1)))"; }
out() { paste -sd' ' "$OUT/$1"; }

# Before the races: run 100 has claimed and is writing the submission of 2, 3, 4, 8, 9, 12 to 15 and 23; 5, 6, 16,
# 17, 20, 21 and 28 to 30 are push-direct: a request has claimed the job and stored the files. 28 and 29 have one for each job.
declare -A SUBS WITHDRAWN
{
  echo "SET client_min_messages = error;"
  echo "$(reserve 1);"
  for n in 2 3 4 8 9 12 13 14 15 23; do
    echo "$(reserve $n); $(claim $n 100); $(create $n seed-sha $n $((995600 + n)));"
  done
  for n in 5 6 16 17 20 21 28 29 30; do
    echo "$(reserve $n); $(take $n); $(push $n seed-sha $((995600 + n)));"
  done
  for n in 31 32 33 34; do echo "$(reserve $n); $(claim $n 100);"; done
  for n in 28 29; do
    echo "$(reserve $((n + 100))); $(JOB=$((995700 + n)) take $n $((n + 50))); $(REQUEST=$((n + 50)) push $n seed-b-sha $((995700 + n)));"
  done
  echo "INSERT INTO public.submission_files (submission_id, name, contents, class_id, assignment_group_id, profile_id)
    SELECT id, 'Main.java', 'x', class_id, assignment_group_id, profile_id FROM public.submissions
    WHERE class_id = 994004 AND submitted_via = 'git' AND seed_job_id IS NOT NULL;"
} | "${PSQL[@]}" >/dev/null
while IFS='|' read -r n id; do SUBS[$n]="$id"; done < <(sql "SELECT repository_id - 995500, id FROM public.submissions WHERE class_id = 994004 AND sha = 'seed-sha'")
sql "UPDATE public.submission_ingestion_leases SET leased_at = now() - interval '3 minutes' WHERE submission_id = ${SUBS[4]}"
# Deleting is refused while a run is at work, so seed_repair_sweep has given up on run 100 of race 9.
sql "UPDATE public.repository_seed_jobs SET submission_dispatch_status = 'dispatch_uncertain' WHERE id = 995609"

sql "INSERT INTO public.repository_git_leases (repository_id, owner_token, operation, leased_until)
  SELECT 995500 + n, ('00000000-0000-4000-b000-0000009944' || n)::uuid, 'reconcile_seed_pr', clock_timestamp() + CASE n WHEN 24 THEN interval '10 minutes' ELSE interval '-1 minute' END
  FROM generate_series(24, 26) n"

# 8, by themselves: the sweep sees every job of the database.
watch_races >"$OUT/waited-sweep" &
age 12
race renew-sweep "$(SUB=${SUBS[12]} renew 12)" "SELECT public.seed_repair_sweep()"
age 13
race sweep-renew "SELECT public.seed_repair_sweep()" "$(SUB=${SUBS[13]} renew 13)"
wait

for n in 14 15 23; do age $n; done
# An instructor retried the grading of 23. The worker of 30 stopped waiting, so its grading can be retried once
# the claim of its request has expired.
sql "UPDATE public.repository_seed_jobs SET submission_dispatch_status = 'not_requested' WHERE id = 995623;
  UPDATE public.repository_seed_jobs SET submission_dispatch_status = 'dispatch_uncertain' WHERE id = 995630"
LATE="$(sub_id 22 late-sha)"
watch_races >"$OUT/waited-most" &
race claim-claim "$(claim 1 100)" "$(claim 1 101)" &
race student-finish "$(create 2 student-sha 52)" "$(SUB=${SUBS[2]} finish 2 2)" &
race finish-student "$(SUB=${SUBS[3]} finish 3 3)" "$(create 3 student-sha 53)" &
race takeover-finish "SELECT public.claim_submission_ingestion_lease(${SUBS[4]}, '$(token 54)')" "$(SUB=${SUBS[4]} finish 4 4)" &
race student-activate "$(push 5 student-sha)" "$(SUB=${SUBS[5]} activate 5)" &
race activate-student "$(SUB=${SUBS[6]} activate 6)" "$(push 6 student-sha)" &
race reserve-reserve "$(reserve 7)" "$(reserve 7)" &
race finish-delete "$(SUB=${SUBS[8]} finish 8 8)" "$(delete_assignment 8)" &
race join-reserve "$(join 10)" "$(reserve 10)" &
race reserve-join "$(reserve 11)" "$(join 11)" &
race delete-finish "$(delete_assignment 9)" "$(SUB=${SUBS[9]} finish 9 9)" &
race reclaim-retry "$(SUB=${SUBS[14]} reclaim 64)" "$(retry 14)" &
race retry-reclaim "$(retry 15)" "$(SUB=${SUBS[15]} reclaim 65)" &
wait
# The request of 30 may still be at work for 10 minutes after its claim, so nobody takes its job over until then.
FRESH_RETRY="$("${PSQL[@]}" 2>&1 <<<"BEGIN; $(retry 30); COMMIT;" || true)"
FRESH_JOB="$(job 30)"
sql "UPDATE public.repository_seed_jobs SET push_direct_claimed_at = now() - interval '11 minutes' WHERE id = 995630"
# In two rounds: with more sessions than this, one may start after the sleep it waits for is over.
watch_races >"$OUT/waited-rest" &
race promote-activate "$(promote 16 old-sha 0)" "$(SUB=${SUBS[16]} activate 16 0)" &
race activate-promote "$(SUB=${SUBS[17]} activate 17 0)" "$(promote 17 old-sha 0)" &
race seed-a-b "$(SUB=${SUBS[28]} activate 28 0)" "$(SUB="$(sub_id 28 seed-b-sha)" JOB=995728 REQUEST=78 activate 28 0)" &
race seed-b-a "$(SUB="$(sub_id 29 seed-b-sha)" JOB=995729 REQUEST=79 activate 29 0)" "$(SUB=${SUBS[29]} activate 29 0)" &
race retake-clean "$(retry 30); $(reserve_again 30); $(GEN=3 take 30 80)" "$(SUB=${SUBS[30]} clean 30)" &
race reserve-disable "$(reserve 18)" "$(disable 18)" &
race disable-reserve "$(disable 19)" "$(reserve 19)" &
race activate-disable "$(SUB=${SUBS[20]} activate 20 0)" "$(disable 20)" &
race disable-activate "$(disable 21)" "$(SUB=${SUBS[21]} activate 21 0)" &
# apply_deadline_regrade locks the preview first and the counter later. The sleep is between the two.
race regrade-activate "SELECT id FROM public.submissions WHERE id = $LATE FOR UPDATE \\g /dev/null
SELECT pg_sleep(2) \\g /dev/null
$(as_instructor)
SELECT public.apply_deadline_regrade(x.candidate_id, x.current_submission_id, x.current_score, x.staged_submission_id, x.staged_score, true, x.current_state)->>'status'
FROM public.deadline_regrade_candidates c, public.deadline_regrade_comparisons(c.batch_id) x WHERE c.repository_id = 995522 AND x.candidate_id = c.id" \
  "$(reserve 22); $(take 22); $(SUB="$LATE" activate 22 0)" &
race rollover-finish "$(reserve 23); $(GEN=2 claim 23 200)" "$(SUB=${SUBS[23]} GEN=2 RUN=200 finish 23 23)" &
race renew-merge "SELECT public.renew_repository_git_lease(995524, '$(token 24)')" "$(merged 24 24)" &
race merge-lease "$(merged 25 25)" "$(git_lease 25 75)" &
race lease-merge "$(git_lease 26 76)" "$(merged 26 26)" &
race merge-merge "$(merged 27)" "$(merged 27)" &
wait
# Run 100 of 33 and 34 withdraws its submission, and is now deleting the stored files.
for n in 33 34; do
  sql "$(create $n seed-sha $n $((995600 + n)))" >/dev/null
  WITHDRAWN[$n]="$(sql "SELECT public.delete_rejected_submission_with_lease($(sub_id $n seed-sha), '$(token $n)')") $(job $n)"
done
watch_races >"$OUT/waited-sync" &
race sync-sync "$(sync 27)" "$(sync 27)" &
race create-reject "$(create 31 seed-sha 31 995631)" "$(reject 31)" &
race reject-create "$(reject 32)" "$(create 32 seed-sha 32 995632)" &
race replace-reject "$(create 33 seed-sha 83 995633)" "$(reject 33)" &
race reject-replace "$(reject 34)" "$(create 34 seed-sha 84 995634)" &
wait
cat "$OUT"/waited-* >"$OUT/waited"

for name in claim-claim student-finish finish-student takeover-finish student-activate activate-student reserve-reserve finish-delete delete-finish join-reserve reserve-join \
  sweep-renew retry-reclaim promote-activate activate-promote reserve-disable disable-reserve activate-disable disable-activate rollover-finish seed-a-b seed-b-a retake-clean renew-merge merge-lease lease-merge \
  merge-merge sync-sync create-reject reject-create replace-reject reject-replace; do
  grep -qx "$name" "$OUT/waited" || fail "$name: the second session did not wait for the first: $(out "$name.a") / $(out "$name.b")"
done
for name in renew-sweep reclaim-retry regrade-activate; do
  ! grep -qx "$name" "$OUT/waited" || fail "$name: the second session waited for the first: $(out "$name.a") / $(out "$name.b")"
done
echo "PASS: the second session waits exactly in the races where it should"

# 1.
eq "one of two runs claims" "$(out claim-claim.a) $(out claim-claim.b) $(job 1)" "true committed claimed_by_another_run committed ingesting 1 100"
# 2.
eq "student first: the seed submission does not replace theirs" "$(out student-finish.a) $(out student-finish.b)" "t committed superseded_by_newer_submission committed"
eq "and stays inactive, with the grading done" "$(active 2) $(job 2)" " completed 1 100 superseded_by_newer_submission"
sql "SELECT public.complete_submission_ingestion_lease($(sub_id 2 student-sha), '$(token 52)')" >/dev/null
eq "the student's becomes active when it is written" "$(active 2)" "student-sha"
eq "seed first: it becomes active" "$(out finish-student.a) $(out finish-student.b) $(active 3)" "activated committed t committed seed-sha"
sql "SELECT public.complete_submission_ingestion_lease($(sub_id 3 student-sha), '$(token 53)')" >/dev/null
eq "until the student's is written" "$(active 3) $(job 3)" "student-sha completed 1 100"
# 3.
eq "the token of the expired lease is refused" "$(out takeover-finish.a) $(out takeover-finish.b) $(active 4) $(job 4)" "reclaimed committed lease_lost committed  ingesting 1 100"
eq "the new owner finishes the same submission" "$(sql "$(SUB=${SUBS[4]} finish 4 54)") $(active 4) $(job 4)" "activated seed-sha completed 1 100"
# 4.
eq "push-direct, student first: theirs stays active" "$(out student-activate.a) $(out student-activate.b) $(active 5) $(job 5)" \
  "t committed superseded_by_newer_submission committed student-sha completed 1 superseded_by_newer_submission"
eq "push-direct, seed first: the student's then replaces it" "$(out activate-student.a) $(out activate-student.b) $(active 6) $(job 6)" "activated committed t committed student-sha completed 1"
# 5.
eq "a run finishes, then the assignment is deleted" "$(out finish-delete.a) $(out finish-delete.b) $(left 8)" "activated committed true committed 0"
eq "the assignment is deleted, then the run finds nothing" "$(out delete-finish.a) $(out delete-finish.b) $(left 9)" "true committed job_not_found committed 0"
# 6.
eq "one of two workers reserves" "$(out reserve-reserve.a) $(out reserve-reserve.b) $(job 7)" "true committed false committed reserved 1"
# 7.
eq "join first: nothing is reserved" "$(out join-reserve.a) $(out join-reserve.b) $(job 10)" "committed false committed failed 0 target_membership_changed"
eq "reserve first: the claim finds the change" "$(out reserve-join.a) $(out reserve-join.b) $(sql "$(claim 11 100)") $(job 11)" \
  "true committed committed recipients_changed failed 1 target_membership_changed"
# 8.
eq "renewal first: the sweep leaves the run alone" "$(out renew-sweep.a) $(out renew-sweep.b) $(job 12)" "t committed 0 committed ingesting 1 100"
eq "and the run finishes" "$(sql "$(SUB=${SUBS[12]} finish 12 12)") $(active 12)" "activated seed-sha"
eq "sweep first: the run is shut out" "$(out sweep-renew.a) $(out sweep-renew.b) $(job 13)" "0 committed t committed dispatch_uncertain 2 Grading dispatch timed out before completion; ready for instructor retry"
eq "and can't finish" "$(sql "$(SUB=${SUBS[13]} finish 13 13)") $(active 13)" "stale_run "
# 9.
has "takeover first: the instructor can't retry" '55000.*its status is ingesting' reclaim-retry.b
eq "and the new worker finishes" "$(out reclaim-retry.a) $(sql "$(SUB=${SUBS[14]} finish 14 64)") $(active 14)" "reclaimed committed activated seed-sha"
eq "retry first: the run is shut out" "$(out retry-reclaim.a) $(out retry-reclaim.b) $(job 15) $(sql "$(SUB=${SUBS[15]} finish 15 65)")" "2 committed reclaimed committed not_requested 2 stale_run"
# 10.
eq "force push first: the seed does not replace the commit it chose" "$(out promote-activate.a) $(out promote-activate.b) $(active 16) $(job 16)" \
  "promoted committed superseded_by_newer_submission committed old-sha completed 1 superseded_by_newer_submission"
eq "seed first: a promotion decided before it is refused" "$(out activate-promote.a) $(out activate-promote.b) $(active 17) $(job 17)" "activated committed superseded committed seed-sha completed 1"
eq "one decided after it is not" "$(sql "$(promote 17 old-sha "public.push_direct_promotion_version($(sub_id 17 old-sha))")") $(active 17)" "promoted old-sha"
eq "seed A first: seed B, which read the version before, still replaces it" "$(out seed-a-b.a) $(out seed-a-b.b) $(active 28) $(job 28) $(job 128)" \
  "activated committed activated committed seed-b-sha completed 1 completed 1"
eq "seed B first: seed A does not replace it" "$(out seed-b-a.a) $(out seed-b-a.b) $(active 29) $(job 29) $(job 129)" \
  "activated committed superseded_by_newer_submission committed seed-b-sha completed 1 superseded_by_newer_submission completed 1"
eq "the versions count two activations, and no choice of a student" "$(sql "SELECT string_agg(concat_ws(' ', version, student_promotion_version, student_promoted_at), ',' ORDER BY assignment_id)
  FROM public.push_direct_promotion_versions WHERE assignment_id IN (995128, 995129)")" "2 0,1 0"
grep -q '55000.*its status is dispatch_uncertain' <<<"$FRESH_RETRY" || fail "a fresh claim is not taken over: $FRESH_RETRY"
eq "a fresh claim is not taken over, although the dispatch is uncertain" "$FRESH_JOB" "dispatch_uncertain 1"
eq "a request that lost its claim doesn't remove the row the next one took over" "$(out retake-clean.a) $(out retake-clean.b) $(job 30) $(sql "SELECT count(*) FROM public.submissions WHERE id = ${SUBS[30]}")" \
  "2 true true committed false false claim_lost committed ingesting 3 1"
# 16, in the repositories of 16 and 17, where old-sha is active now.
watch_races >"$OUT/waited-note" &
race note-select "$(lookup 16 old-sha x:old:t1)" "$(select_by_hand 16 seed-sha)" &
race select-note "$(select_by_hand 17 seed-sha)" "$(lookup 17 old-sha x:old:t1)" &
wait
for name in note-select select-note; do
  grep -qx "$name" "$OUT/waited-note" || fail "$name: the second session did not wait for the first: $(out "$name.a") / $(out "$name.b")"
done
notes() { sql "SELECT (SELECT string_agg(e.key, ',' ORDER BY e.value::bigint) FROM jsonb_each(record_only_push_events) e) FROM public.push_direct_promotion_versions WHERE assignment_id = $((995100 + $1))"; }
eq "lookup first: the push is noted before staff choose another submission" "$(out note-select.a) $(out note-select.b) $(active 16) $(notes 16)" "t committed t committed seed-sha x:old:t1"
eq "so a delivery that finds it inactive leaves what they chose" "$(sql "SELECT public.promote_push_direct_submission(s.id, (SELECT max(id) FROM public.submissions), public.push_direct_promotion_version(s.id), false, NULL, 'x:old:t1') FROM public.submissions s WHERE s.id = $(sub_id 16 old-sha)") $(active 16) $(notes 16)" "promoted seed-sha "
eq "staff first: the lookup sees their choice and notes nothing" "$(out select-note.a) $(out select-note.b) $(active 17) $(notes 17)" "t committed f committed seed-sha "
# 17, in the repository of 7. $2: the version that the webhook read. Prints 1 for a new submission, 0 for a lost race, and -1
# if the version has changed.
create_raced() {
  echo "SELECT sign(public.create_push_direct_submission_row(p_assignment_id => 995107, p_class_id => 994004, p_repository => 'split-race-org/target-7',
    p_repository_id => 995507, p_sha => 'raced-sha', $(owner 7), p_push_event_id => '$1', p_expected_promotion_version => $2))"
}
watch_races >"$OUT/waited-create" &
race create-create "$(create_raced x:raced:t1 0)" "$(create_raced x:raced:t2 0)"
wait
grep -qx create-create "$OUT/waited-create" || fail "create-create: the second session did not wait for the first: $(out create-create.a) / $(out create-create.b)"
raced() { sql "SELECT concat_ws(' ', (SELECT count(*) FROM public.submissions WHERE repository_id = 995507 AND sha = 'raced-sha'), version, student_promotion_version, array_to_string(student_push_event_ids, ','))
  FROM public.push_direct_promotion_versions WHERE assignment_id = 995107"; }
eq "one of two webhooks creates the submission, and the other is refused" "$(out create-create.a) $(out create-create.b) $(active 7) $(raced)" "1 committed -1 committed raced-sha 1 1 0 x:raced:t1"
eq "it tries again and loses, and both pushes are recorded" "$(sql "$(create_raced x:raced:t2 1)") $(active 7) $(raced)" "0 raced-sha 1 1 0 x:raced:t1,x:raced:t2"
# 11.
eq "reserve first: the claim finds the student gone" "$(out reserve-disable.a) $(out reserve-disable.b) $(sql "$(claim 18 100)") $(job 18)" \
  "true committed committed recipients_changed failed 1 target_membership_changed"
eq "disabling first: nothing is reserved" "$(out disable-reserve.a) $(out disable-reserve.b) $(job 19)" "committed false committed failed 0 target_membership_changed"
eq "activation first: the student is disabled afterwards" "$(out activate-disable.a) $(out activate-disable.b) $(active 20) $(job 20)" "activated committed committed seed-sha completed 1"
eq "disabling first: nothing is activated" "$(out disable-activate.a) $(out disable-activate.b) $(active 21) $(job 21)" "committed recipients_changed committed  failed 1 target_membership_changed"
# 12.
eq "the preview is refused, and promoted" "$(out regrade-activate.a) $(out regrade-activate.b) $(active 22) $(job 22)" "applied committed true true not_gradable committed late-sha ingesting 1"
# 13.
eq "the old submission is not the new run's" "$(out rollover-finish.a) $(out rollover-finish.b) $(active 23) $(job 23)" "true true committed submission_mismatch committed  ingesting 2 200"
eq "nor can the old run finish" "$(sql "$(SUB=${SUBS[23]} finish 23 23)")" "stale_run"
# 14.
eq "with the lease it just renewed, the merge is recorded" "$(out renew-merge.a) $(out renew-merge.b)" "t committed completed sync=true committed"
eq "with an expired lease it is not, and another can take it" "$(out merge-lease.a) $(out merge-lease.b) $(status 25)" "pr_opened lease_not_held committed t committed pr_opened"
eq "whose owner then records it" "$(sql "$(merged 25)") / $(sql "$(merged 25 75)")" "pr_opened lease_not_held / completed sync=true"
eq "nor with the token of a lease that was taken" "$(out lease-merge.a) $(out lease-merge.b) $(status 26)" "t committed pr_opened lease_not_held committed pr_opened"
# 15.
eq "the second report asks for the sync again" "$(out merge-merge.a) $(out merge-merge.b)" "completed sync=true committed completed replay=true sync=true committed"
eq "it is queued once" "$(out sync-sync.a) $(out sync-sync.b) $(sql "SELECT count(*) FROM (SELECT message FROM pgmq.q_async_calls UNION ALL SELECT message FROM pgmq.q_handout_sync) q
  WHERE message->>'method' = 'sync_repo_to_handout' AND message->>'repo_id' = '995527' AND message->'shadow' IS DISTINCT FROM 'true'")" "t committed f committed 1"
eq "and then no longer asked for" "$(sql "$(merged 27)")" "completed replay=true sync=false"
# 18.
eq "one delivery has the submission: the other's rejection leaves the run to it" "$(out create-reject.a) $(out create-reject.b) $(job 31)" "t committed f committed ingesting 1 100"
eq "and it finishes" "$(sql "$(SUB="$(sub_id 31 seed-sha)" finish 31 31)") $(active 31) $(job 31)" "activated seed-sha completed 1 100"
has "rejection first: the other delivery gets no submission" '22023' reject-create.b
eq "and the dispatch has failed" "$(out reject-create.a) $(job 32) $(sql "SELECT count(*) FROM public.submissions WHERE repository_id = 995532")" "t committed failed 1 100 broken 0"
# 19.
eq "a delivery withdraws its submission, and the run stays open" "${WITHDRAWN[33]} / ${WITHDRAWN[34]}" "t ingesting 1 100 / t ingesting 1 100"
eq "another creates a replacement first: the rejection leaves the run to it" "$(out replace-reject.a) $(out replace-reject.b) $(job 33)" "t committed f committed ingesting 1 100"
eq "and it finishes the replacement" "$(sql "$(SUB="$(sub_id 33 seed-sha)" finish 33 83)") $(active 33) $(job 33)" "activated seed-sha completed 1 100"
has "rejection first: no replacement is created" '22023' reject-replace.b
eq "and the dispatch has failed, without a submission" "$(out reject-replace.a) $(job 34) $(sql "SELECT count(*) FROM public.submissions WHERE repository_id = 995534")" "t committed failed 1 100 broken 0"
echo "group-split-grading-concurrency: all checks passed"
