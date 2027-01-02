#!/usr/bin/env bash
# Locking between two sessions in 20261231140000_repository_seeding_and_git_leases.sql (#1278).
# Run against a disposable, fully migrated Supabase database (never production), with psql:
#   DB_URL=postgresql://postgres:postgres@127.0.0.1:<port>/postgres tests/sql/repository-seeding-concurrency.sh
# or with the database container's psql (DB_NAME defaults to postgres):
#   DB_CONTAINER=supabase_db_<project> tests/sql/repository-seeding-concurrency.sh
# Commits its fixture in class 994003 and leaves it there, so it runs once per database: reset the database to
# run it again. It turns group_repo_transitions_enabled on, and puts it back when it ends. Takes about 20
# seconds: each race has its own assignment, so they run at once. CI does not run it, because it commits.
#
# In every race the session that comes second waits for the first.
#   1. A worker leases a group's repository for a seed job while a student joins. Lease first: the join is
#      refused with 55P03. Join first: the job is cancelled and the worker gets no lease.
#   2. The same for a student's own repository, when the student joins a group.
#   3. Two workers want one repository. The second gets no lease.
#   4. A seed job is published while its repository becomes ready. Either way it ends up pending with one
#      message.
#   5. A seed job is published while its repository is added, not ready. The job is bound to it.
#   6. A repository is leased while its assignment is deleted. Lease first: deleting is refused with 55006.
#      Deletion first: no lease.
#   7. Students move between two groups in opposite directions, several times. No deadlock.
#   8. A worker leases a repository for a seed job while a recipient's enrollment is disabled, for a group and for
#      a student. Lease first: 55P03. Disabling first: the job is cancelled and the worker gets no lease.
#   9. A dropped student is enrolled again while they join the group in another transaction, which the enrollment
#      change can't see. The worker gets no lease until both are committed, and then the job is cancelled.
#  10. A repository is deleted while its lease is renewed, after the old expiry. Deleting is refused with 55006.
#  11. seed_repair_sweep runs while the assignment is deleted: either first, and with both waiting for the same
#      repository. No deadlock, and nothing is left.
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

[[ "$(sql "SELECT count(*) FROM public.classes WHERE id = 994003")" == 0 ]] ||
  fail "class 994003 exists: this script already ran on this database; reset it first"

OUT="$(mktemp -d)"
FLAG="$(sql "SELECT value FROM public.system_settings WHERE key = 'group_repo_transitions_enabled'")"
trap 'rm -rf "$OUT"; sql "UPDATE public.system_settings SET value = '"'$FLAG'"' WHERE key = '"'group_repo_transitions_enabled'"'"' EXIT
sql "UPDATE public.system_settings SET value = 'true' WHERE key = 'group_repo_transitions_enabled'"

priv() { printf '00000000-0000-4000-9000-0000009943%02d' "$1"; }

# User 0 is the instructor, 1 to 3 are students. Each race n has assignment 994100+n, with a source group
# 994200+n, a target group 994300+n (student 1), and repositories 994400+n (source) and 994500+n (target).
# In races 3 and 4 the target is student 2's own repository; race 11 has no target repository yet. Changing an
# enrollment locks all of the student's groups, so assignments 13 to 16 each have their own student: 4 and 5 in the
# target group, 6 and 7 with their own repository. Student 8 is dropped.
"${PSQL[@]}" >/dev/null <<'SQL'
SET client_min_messages = error;
BEGIN;
CREATE FUNCTION pg_temp.u(kind text, n integer) RETURNS uuid LANGUAGE sql AS $$
  SELECT format('00000000-0000-4000-%s-0000009943%s', kind, lpad(n::text, 2, '0'))::uuid WHERE n IS NOT NULL $$;
-- The student whose own repository is the target of race n.
CREATE FUNCTION pg_temp.solo(n integer) RETURNS integer LANGUAGE sql AS $$
  SELECT CASE WHEN n IN (3, 4) THEN 2 WHEN n = 15 THEN 6 WHEN n = 16 THEN 7 END $$;
INSERT INTO public.classes (id, name, slug, github_org, time_zone) VALUES (994003, 'Seed race', 'seed-race-994003', 'seed-race-org', 'UTC');
INSERT INTO auth.users (id, email) SELECT pg_temp.u('8000', n), 'seed-race-' || n || '@example.test' FROM generate_series(0, 8) n;
INSERT INTO public.profiles (id, class_id, is_private_profile, name)
SELECT pg_temp.u('9000', n), 994003, true, 'p' || n FROM generate_series(0, 8) n
UNION ALL SELECT pg_temp.u('a000', n), 994003, false, 'pub' || n FROM generate_series(0, 8) n;
INSERT INTO public.user_roles (user_id, class_id, role, private_profile_id, public_profile_id, disabled)
SELECT pg_temp.u('8000', n), 994003, (CASE WHEN n = 0 THEN 'instructor' ELSE 'student' END)::public.app_role,
       pg_temp.u('9000', n), pg_temp.u('a000', n), n = 8 FROM generate_series(0, 8) n;
INSERT INTO public.assignment_self_review_settings (id, class_id) VALUES (994003, 994003);
INSERT INTO public.assignments (id, class_id, title, slug, due_date, release_date, group_config, repo_mode, template_repo, self_review_setting_id)
SELECT 994100 + n, 994003, 'Seed race ' || n, 'seed-race-' || n, now() + interval '7 days', now() + interval '1 day', 'both',
       'template_only_staff', 'seed-race-org/handout-' || n, 994003 FROM generate_series(1, 21) n;
INSERT INTO public.assignment_group_transitions (id, class_id, assignment_id, transition_type, actor_user_id)
SELECT 994100 + n, 994003, 994100 + n, 'split_to_groups', pg_temp.u('8000', 0) FROM generate_series(1, 21) n;
INSERT INTO public.assignment_groups (id, assignment_id, class_id, name)
SELECT 994200 + n, 994100 + n, 994003, 'source' FROM generate_series(1, 21) n
UNION ALL SELECT 994300 + n, 994100 + n, 994003, 'target' FROM generate_series(1, 21) n;
INSERT INTO public.assignment_groups_members (assignment_group_id, assignment_id, class_id, profile_id, added_by)
SELECT 994300 + n, 994100 + n, 994003, pg_temp.u('9000', CASE n WHEN 13 THEN 4 WHEN 14 THEN 5 ELSE 1 END), pg_temp.u('9000', 0)
FROM generate_series(1, 21) n WHERE n NOT IN (15, 16)
-- For race 7: a member of the other group.
UNION ALL SELECT 994212, 994112, 994003, pg_temp.u('9000', 2), pg_temp.u('9000', 0);
INSERT INTO public.repositories (id, class_id, assignment_id, assignment_group_id, repository, is_github_ready)
SELECT 994400 + n, 994003, 994100 + n, 994200 + n, 'seed-race-org/source-' || n, true FROM generate_series(1, 21) n;
INSERT INTO public.repositories (id, class_id, assignment_id, assignment_group_id, profile_id, repository, is_github_ready)
SELECT 994500 + n, 994003, 994100 + n, CASE WHEN pg_temp.solo(n) IS NULL THEN 994300 + n END, pg_temp.u('9000', pg_temp.solo(n)),
       'seed-race-org/target-' || n, n NOT IN (6, 7) FROM generate_series(1, 21) n WHERE n <> 11;
INSERT INTO public.repository_seed_jobs (id, class_id, assignment_id, transition_id, git_provider, source_repository_id, target_repository_id,
  target_group_id, target_profile_id, approved_recipient_profile_ids, mode, status)
SELECT 994600 + n, 994003, 994100 + n, 994100 + n, 'github', 994400 + n, 994500 + n, CASE WHEN pg_temp.solo(n) IS NULL THEN 994300 + n END,
       pg_temp.u('9000', pg_temp.solo(n)), ARRAY[pg_temp.u('9000', coalesce(pg_temp.solo(n), CASE n WHEN 13 THEN 4 WHEN 14 THEN 5 ELSE 1 END))], 'seed_main',
       CASE WHEN n BETWEEN 18 AND 20 THEN 'cancelled' ELSE 'pending' END
FROM generate_series(1, 21) n WHERE n <= 5 OR (n >= 13 AND n <> 17);
-- As publishing does. seed_repair_sweep queues a pending job that has no message, and race 11 runs it meanwhile.
SELECT public._enqueue_repository_seed_job(id) FROM public.repository_seed_jobs WHERE class_id = 994003 AND status = 'pending' ORDER BY id;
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
    EXIT WHEN '$after' = '' OR EXISTS (SELECT 1 FROM pg_stat_activity WHERE application_name = '$after' AND wait_event = 'PgSleep');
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
  session "$2" 2 "seed-race-$1-a" >"$OUT/$1.a" &
  local a=$!
  session "$3" 0 "seed-race-$1-b" "seed-race-$1-a" >"$OUT/$1.b"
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
    IF EXISTS (SELECT 1 FROM pg_stat_activity WHERE application_name LIKE 'seed-race-%') THEN
      v_started := true;
      v_idle := 0;
    ELSE
      v_idle := v_idle + 1;
    END IF;
    EXIT WHEN v_started AND v_idle > 20;
    INSERT INTO waited
    SELECT substring(b.application_name FROM '^seed-race-(.*)-b$')
    FROM pg_stat_activity b
    JOIN pg_stat_activity a ON a.pid = ANY (pg_blocking_pids(b.pid)) AND a.application_name = regexp_replace(b.application_name, '-b$', '-a')
    WHERE b.application_name LIKE 'seed-race-%-b'
    ON CONFLICT DO NOTHING;
    PERFORM pg_sleep(0.05);
  END LOOP;
END $$;
SELECT name FROM waited;
SQL
}

lease() { echo "SELECT public.acquire_repository_git_lease($((994500 + $1)), gen_random_uuid(), 'seed_repo_from_source', 120, $((994600 + $1)))"; }
join() { echo "INSERT INTO public.assignment_groups_members (assignment_group_id, assignment_id, class_id, profile_id, added_by) VALUES ($((994300 + $1)), $((994100 + $1)), 994003, '$(priv 2)', '$(priv 0)')"; }
# What publishing does: the target lock, then a job whose status depends on the repository it sees.
publish() {
  cat <<SQL
SELECT public._seed_target_lock($((994100 + $1)), 'github', $((994300 + $1)), NULL) \\g /dev/null
INSERT INTO public.repository_seed_jobs (id, class_id, assignment_id, transition_id, git_provider, source_repository_id, target_repository_id,
  target_group_id, approved_recipient_profile_ids, mode, status)
SELECT $((994600 + $1)), 994003, $((994100 + $1)), $((994100 + $1)), 'github', $((994400 + $1)), r.id, $((994300 + $1)), ARRAY['$(priv 1)'::uuid],
       'seed_main', CASE WHEN r.id IS NULL THEN 'waiting_for_target' WHEN r.is_github_ready THEN 'pending' ELSE 'waiting_for_repo' END
FROM (SELECT 1) one LEFT JOIN public.repositories r ON r.assignment_group_id = $((994300 + $1));
SELECT public._enqueue_repository_seed_job(id) FROM public.repository_seed_jobs WHERE id = $((994600 + $1)) AND status = 'pending' \\g /dev/null
SELECT status FROM public.repository_seed_jobs WHERE id = $((994600 + $1))
SQL
}
ready() { echo "UPDATE public.repositories SET is_github_ready = true WHERE id = $((994500 + $1))"; }
add_repo() { echo "INSERT INTO public.repositories (id, class_id, assignment_id, assignment_group_id, repository) VALUES ($((994500 + $1)), 994003, $((994100 + $1)), $((994300 + $1)), 'seed-race-org/target-$1')"; }
delete_assignment() { echo "SELECT public.delete_assignment_with_all_data($((994100 + $1)), 994003)->>'success'"; }
move() { echo "UPDATE public.assignment_groups_members SET assignment_group_id = 994212 + 100 - (assignment_group_id - 994212) WHERE assignment_id = 994112 AND profile_id = '$(priv "$1")'"; }
disable() { echo "UPDATE public.user_roles SET disabled = $2 WHERE private_profile_id = '$(priv "$1")'"; }
# A job whose repository is ready but that was never woken, for the sweep.
strand() { sql "UPDATE public.repository_seed_jobs SET status = 'waiting_for_target', target_repository_id = NULL WHERE id = $((994600 + $1))"; }
SWEEP="SELECT public.seed_repair_sweep()"
job() { sql "SELECT status || ' ' || (SELECT count(*) FROM pgmq.q_repository_seed WHERE message->>'seed_job_id' = '$((994600 + $1))') FROM public.repository_seed_jobs WHERE id = $((994600 + $1))"; }
out() { paste -sd' ' "$OUT/$1"; }

watch_races >"$OUT/waited" &
race lease-group "$(lease 1)" "$(join 1)" &
race join-group "$(join 2)" "$(lease 2)" &
race lease-solo "$(lease 3)" "$(join 3)" &
race join-solo "$(join 4)" "$(lease 4)" &
race lease-lease "$(lease 5)" "$(lease 5)" &
race publish-ready "$(publish 6)" "$(ready 6)" &
race ready-publish "$(ready 7)" "$(publish 7)" &
race lease-delete "SELECT public.acquire_repository_git_lease(994509, gen_random_uuid(), 'sync_repo_to_handout')" "$(delete_assignment 9)" &
race delete-lease "$(delete_assignment 10)" "SELECT public.acquire_repository_git_lease(994510, gen_random_uuid(), 'sync_repo_to_handout')" &
race publish-add "$(publish 11)" "$(add_repo 11)" &
race lease-disable-group "$(lease 13)" "$(disable 4 true)" &
race disable-lease-group "$(disable 5 true)" "$(lease 14)" &
race lease-disable-solo "$(lease 15)" "$(disable 6 true)" &
race disable-lease-solo "$(disable 7 true)" "$(lease 16)" &
race enroll-join "$(disable 8 false)" "INSERT INTO public.assignment_groups_members (assignment_group_id, assignment_id, class_id, profile_id, added_by)
  VALUES (994321, 994121, 994003, '$(priv 8)', '$(priv 0)'); $(lease 21)" &
{
  # The lease is live when it is renewed. The old expiry has passed when the repository is deleted, and the renewal
  # is not committed yet.
  sql "SELECT public.acquire_repository_git_lease(994517, '$(priv 0)', 'sync_repo_to_handout', 5)" >"$OUT/renew-delete.lease"
  session "SELECT public.renew_repository_git_lease(994517, '$(priv 0)', 120)" 8 seed-race-renew-delete-a >"$OUT/renew-delete.a" &
  renewal=$!
  session "SELECT pg_sleep(5.5) \\g /dev/null
SELECT public.delete_repository_rows(ARRAY[994517])" 0 seed-race-renew-delete-b seed-race-renew-delete-a >"$OUT/renew-delete.b"
  wait "$renewal"
} &
{
  # Medium #12: lease renewal blocked behind a FOR SHARE holder must re-check expiry AFTER acquiring FOR UPDATE.
  sql "SELECT public.acquire_repository_git_lease(994508, '$(priv 0)', 'sync_repo_to_handout', 1)" >"$OUT/renew-expiry.lease"
  session "SELECT 1 FROM public.repository_git_leases WHERE repository_id = 994508 FOR SHARE \\g /dev/null
SELECT 'shared'" 2.2 seed-race-renew-expiry-a >"$OUT/renew-expiry.a" &
  sharer=$!
  session "SELECT public.renew_repository_git_lease(994508, '$(priv 0)', 120)" 0 seed-race-renew-expiry-b seed-race-renew-expiry-a >"$OUT/renew-expiry.b"
  wait "$sharer"
} &
{
  # One after the other, because a sweep wakes every waiting job.
  strand 18
  race sweep-delete "$SWEEP" "$(delete_assignment 18)"
  strand 19
  race delete-sweep "$(delete_assignment 19)" "$SWEEP"
  # Deleting waits for the repository first. A sweep that locked the job before the repository would deadlock with it.
  strand 20
  session "SELECT 1 FROM public.repositories WHERE id = 994520 FOR UPDATE \\g /dev/null
SELECT 'held'" 3 seed-race-both-wait-a >"$OUT/both-wait.a" &
  holder=$!
  session "$(delete_assignment 20)" 0 seed-race-both-wait-b seed-race-both-wait-a >"$OUT/both-wait.b" &
  deletion=$!
  session "SELECT pg_sleep(1) \\g /dev/null
$SWEEP" 0 seed-race-both-wait-sweep seed-race-both-wait-a >"$OUT/both-wait.sweep"
  wait "$holder" "$deletion"
} &
for round in 1 2 3 4 5 6; do
  session "$(move 1)" 0 "move-1" >"$OUT/move-1-$round" &
  one=$!
  session "$(move 2)" 0 "move-2" >"$OUT/move-2-$round" &
  wait "$one" $!
done
wait

for name in lease-group join-group lease-solo join-solo lease-lease publish-ready ready-publish lease-delete delete-lease publish-add \
  lease-disable-group disable-lease-group lease-disable-solo disable-lease-solo renew-delete renew-expiry sweep-delete delete-sweep both-wait; do
  grep -qx "$name" "$OUT/waited" || fail "$name: the second session did not wait for the first: $(out "$name.a") / $(out "$name.b")"
done
echo "PASS: in every race the second session waits"

# 1 and 2.
for target in group solo; do
  n=1; [[ "$target" == group ]] || n=3
  eq "$target: the first worker gets the lease" "$(out "lease-$target.a")" "t committed"
  has "$target: a join after the lease is refused" '55P03' "lease-$target.b"
  eq "$target: the job stays" "$(job $n)" "pending 1"
  eq "$target: a join before the lease commits" "$(out "join-$target.a")" "committed"
  eq "$target: the worker then gets no lease" "$(out "join-$target.b")" "f committed"
  eq "$target: the job is cancelled" "$(job $((n + 1)))" "cancelled 1"
done
# 3.
eq "of two workers one gets the lease" "$(out lease-lease.a) $(out lease-lease.b)" "t committed f committed"
# 4 and 5.
eq "publish first: the job waits for the repository" "$(out publish-ready.a)" "waiting_for_repo committed"
eq "publish first: becoming ready then wakes it once" "$(job 6)" "pending 1"
eq "ready first: the job is published pending, once" "$(out ready-publish.b) $(job 7)" "pending committed pending 1"
eq "publish first: the job waits for a target" "$(out publish-add.a)" "waiting_for_target committed"
eq "an unready repository then binds it" "$(job 11) $(sql "SELECT target_repository_id FROM public.repository_seed_jobs WHERE id = 994611")" "waiting_for_repo 0 994511"
# 6.
has "lease first: deleting the assignment is refused" '55006' lease-delete.b
eq "deletion first: no lease" "$(out delete-lease.a) $(out delete-lease.b)" "true committed f committed"
# 7.
eq "opposite moves all commit" "$(cat "$OUT"/move-* | grep -c '^committed$')" 12
# 8.
for target in group solo; do
  n=13; [[ "$target" == group ]] || n=15
  eq "$target: the worker gets the lease before the enrollment change" "$(out "lease-disable-$target.a")" "t committed"
  has "$target: disabling the enrollment after the lease is refused" '55P03' "lease-disable-$target.b"
  eq "$target: the job stays" "$(job $n)" "pending 1"
  eq "$target: disabling before the lease commits" "$(out "disable-lease-$target.a")" "committed"
  eq "$target: the worker then gets no lease" "$(out "disable-lease-$target.b")" "f committed"
  eq "$target: the job is cancelled" "$(job $((n + 1)))" "cancelled 1"
done
# 9. The second session does not wait here.
eq "enrolled while joining: no lease, and the job stays" "$(out enroll-join.a) $(out enroll-join.b) $(job 21)" "committed f committed pending 1"
eq "once both are committed the job is cancelled" "$(sql "$(lease 21)") $(job 21)" "f cancelled 1"
# 10.
eq "the lease is renewed" "$(out renew-delete.lease) $(out renew-delete.a)" "t t committed"
has "deleting its repository is then refused" '55006' renew-delete.b
eq "the renewed lease stays" "$(sql "SELECT count(*) FROM public.repository_git_leases WHERE repository_id = 994517 AND leased_until > now()")" 1
# 10b. Medium #12: renewal waiting behind FOR SHARE until past expiry MUST return false.
eq "expired lease renewal behind FOR SHARE is rejected" "$(out renew-expiry.lease) $(out renew-expiry.a) $(out renew-expiry.b)" "t shared committed f committed"
# 11.
eq "sweep first: it wakes the job, which is then deleted" "$(out sweep-delete.a) $(out sweep-delete.b)" "1 committed true committed"
eq "deletion first: the sweep finds nothing" "$(out delete-sweep.a) $(out delete-sweep.b)" "true committed 0 committed"
eq "both waiting: no deadlock" "$(out both-wait.a) $(out both-wait.b) $(out both-wait.sweep)" "held committed true committed 0 committed"
eq "the jobs and their messages are gone" "$(sql "SELECT (SELECT count(*) FROM public.repository_seed_jobs WHERE id BETWEEN 994618 AND 994620)
  + (SELECT count(*) FROM pgmq.q_repository_seed WHERE message->>'seed_job_id' IN ('994618', '994619', '994620'))")" 0
echo "repository-seeding-concurrency: all checks passed"
