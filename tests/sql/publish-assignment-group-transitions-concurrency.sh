#!/usr/bin/env bash
# Locking between sessions in 20261231160000_publish_assignment_group_transitions.sql (#1278).
# Run against a disposable, fully migrated Supabase database (never production), with psql:
#   DB_URL=postgresql://postgres:postgres@127.0.0.1:<port>/postgres tests/sql/publish-assignment-group-transitions-concurrency.sh
# or with the database container's psql (DB_NAME defaults to postgres):
#   DB_CONTAINER=supabase_db_<project> tests/sql/publish-assignment-group-transitions-concurrency.sh
# Commits its fixture in class 994005, and removes it when it ends, however it ends. Until then it turns
# group_repo_transitions_enabled on. Takes about a minute: each race has its own assignment, so they run at once.
# CI does not run it, because it commits.
#
# Every publish merges group red (students 1 and 2) into group blue (3 and 4), and copies red's repository. Except
# in the last three, the session that comes second waits for the first.
#   1. The same publish twice: one publishes, the other returns the same response.
#   2. A publish and staff choosing another active submission, for the source and for the target. Publish first: the
#      archived source refuses, the target accepts. Choice first: the publish is stale.
#   3. The same with a new submission.
#   4. A publish and a student leaving the source group. Publish first: they are not a member any more. Leaving
#      first: the publish is stale.
#   5. The same with an instructor moving a student from the source to the target.
#   6. A grader has written to a review of the source group. The publish waits for them and then archives it.
#   7. A lock is held for longer than a publish waits: a submission to the source, the assignment's advisory lock, a
#      group that takes no part, the seed lock of the target, and a seed job of the target. Each time the publish gives
#      up with 55P03, 'busy', after about 5 seconds, and nothing has changed.
#   8. A lock that only a late step needs, after every other lock is held, and one that archiving the source group needs.
#      Again the publish gives up after about 5 seconds, and nothing has changed.
#   9. 27 rounds of two publishes, two graders and some of the writers above at the same moment. No publish is in a
#      deadlock, and nobody is in two groups.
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
has() { grep -q -- "$2" "$OUT/$3" || fail "$1: $(cat "$OUT/$3")"; echo "PASS: $1"; }

remove_fixture() {
  "${PSQL[@]}" >/dev/null <<'SQL'
SET client_min_messages = error;
SET lock_timeout = '10s';
BEGIN;
DELETE FROM public.repository_git_leases l USING public.repositories r WHERE r.id = l.repository_id AND r.class_id = 994005;
-- An unfinished job, or one that is grading, keeps its assignment.
UPDATE public.repository_seed_jobs SET status = 'failed', submission_dispatch_status = 'failed' WHERE class_id = 994005;
DO $$
DECLARE
  v_name text;
  v_rows bigint;
  v_deleted bigint;
  v_blocked text;
BEGIN
  PERFORM public.delete_assignment_with_all_data(a.id, a.class_id) FROM public.assignments a WHERE a.class_id = 994005;
  -- A class and its gradebook refer to each other.
  UPDATE public.classes SET gradebook_id = NULL WHERE id = 994005;
  LOOP
    v_deleted := 0;
    v_blocked := NULL;
    FOR v_name IN
      SELECT c.oid::regclass::text FROM pg_class c
      JOIN pg_attribute a ON a.attrelid = c.oid AND a.attname = 'class_id' AND NOT a.attisdropped
      WHERE c.relnamespace = 'public'::regnamespace AND c.relkind IN ('r', 'p') AND NOT c.relispartition
    LOOP
      BEGIN
        EXECUTE format('DELETE FROM %s WHERE class_id = 994005', v_name);
        GET DIAGNOSTICS v_rows = ROW_COUNT;
        v_deleted := v_deleted + v_rows;
      EXCEPTION WHEN foreign_key_violation THEN
        v_blocked := concat_ws('; ', v_blocked, sqlerrm);
      END;
    END LOOP;
    EXIT WHEN v_deleted = 0;
  END LOOP;
  IF v_blocked IS NOT NULL THEN
    RAISE EXCEPTION 'rows of class 994005 are left: %', v_blocked;
  END IF;
END $$;
DELETE FROM public.classes WHERE id = 994005;
-- A new user is enrolled in the demo class, too.
CREATE TEMP TABLE demo_profiles ON COMMIT DROP AS
SELECT unnest(ARRAY[private_profile_id, public_profile_id]) AS id FROM public.user_roles WHERE user_id::text LIKE '00000000-0000-4000-8000-00009945____';
DELETE FROM public.gradebook_column_students WHERE student_id IN (SELECT id FROM demo_profiles);
DELETE FROM public.user_roles WHERE user_id::text LIKE '00000000-0000-4000-8000-00009945____';
DELETE FROM public.profiles WHERE id IN (SELECT id FROM demo_profiles);
DELETE FROM public.users WHERE user_id::text LIKE '00000000-0000-4000-8000-00009945____';
DELETE FROM auth.users WHERE id::text LIKE '00000000-0000-4000-8000-00009945____';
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
        DELETE FROM %s WHERE message->>'class_id' = '994005' OR message->'args'->>'userId' LIKE '00000000-0000-4000-8000-00009945____'
          OR message->>'student_id' IN (SELECT id::text FROM demo_profiles) RETURNING message->>'log_id' AS log_id
      ) DELETE FROM public.api_gateway_calls c USING gone WHERE c.id::text = gone.log_id$q$, v_name);
  END LOOP;
END $$;
COMMIT;
SQL
}

# The gradebook worker may still be recalculating these students, and then one of the two ends in a deadlock. The
# removal is one transaction, so it can start over.
remove_fixture_retrying() {
  local attempt
  for attempt in 1 2 3 4 5; do
    if remove_fixture; then return 0; fi
    echo "INFO: removing the fixture failed (attempt $attempt of 5)" >&2
    sleep 2
  done
  return 1
}

# A run that was killed leaves its rows.
remove_fixture_retrying || fail "could not remove the rows of an earlier run"
OUT="$(mktemp -d)"
FLAG="$(sql "SELECT value FROM public.system_settings WHERE key = 'group_repo_transitions_enabled'")"
cleanup() {
  local status=$?
  trap - EXIT
  # Sessions that are still open when a check fails.
  sql "SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE application_name LIKE 'transition-race-%'" >/dev/null || true
  wait
  sql "UPDATE public.system_settings SET value = '$FLAG' WHERE key = 'group_repo_transitions_enabled'" || status=1
  remove_fixture_retrying || { echo "FAIL: the fixture of class 994005 was not removed" >&2; status=1; }
  rm -rf "$OUT"
  exit "$status"
}
trap cleanup EXIT
sql "UPDATE public.system_settings SET value = 'true' WHERE key = 'group_repo_transitions_enabled'"

RACES=47
# The last race of the final part. The two after it are for part 8.
STORM_LAST=45
uid() { printf '00000000-0000-4000-8000-00009945%04d' "$1"; }
priv() { printf '00000000-0000-4000-9000-00009945%04d' "$1"; }

# User 0 is the instructor. Race n has its own students 10n+1 to 10n+4, because a publish locks their gradebook
# rows. It has assignment 995100+n, groups red 995200+n and blue 995300+n, with repositories of the same ids, and each group has an older submission (996200+n, 996300+n) and
# the active one (997200+n, 997300+n).
"${PSQL[@]}" -v races="$RACES" >/dev/null <<'SQL'
SET client_min_messages = error;
BEGIN;
CREATE TEMP TABLE people AS SELECT 0 AS n UNION ALL SELECT r * 10 + s FROM generate_series(1, :races) r, generate_series(1, 4) s;
CREATE FUNCTION pg_temp.u(kind text, n integer) RETURNS uuid LANGUAGE sql AS $$
  SELECT format('00000000-0000-4000-%s-00009945%s', kind, lpad(n::text, 4, '0'))::uuid $$;
INSERT INTO public.classes (id, name, slug, github_org, time_zone) VALUES (994005, 'Transition race', 'transition-race-994005', 'transition-race-org', 'UTC');
INSERT INTO auth.users (id, email) SELECT pg_temp.u('8000', n), 'transition-race-' || n || '@example.test' FROM people;
INSERT INTO public.profiles (id, class_id, is_private_profile, name)
SELECT pg_temp.u('9000', n), 994005, true, 'p' || n FROM people
UNION ALL SELECT pg_temp.u('a000', n), 994005, false, 'pub' || n FROM people;
INSERT INTO public.user_roles (user_id, class_id, role, private_profile_id, public_profile_id)
SELECT pg_temp.u('8000', n), 994005, (CASE n WHEN 0 THEN 'instructor' ELSE 'student' END)::public.app_role,
       pg_temp.u('9000', n), pg_temp.u('a000', n) FROM people;
INSERT INTO public.assignment_self_review_settings (id, class_id) VALUES (994005, 994005);
INSERT INTO public.assignments (id, class_id, title, slug, due_date, release_date, group_config, repo_mode, template_repo, self_review_setting_id)
SELECT 995100 + n, 994005, 'Transition race ' || n, 'transition-race-' || n, now() + interval '7 days', now() + interval '1 day', 'both',
       'template_only_staff', 'transition-race-org/handout-' || n, 994005 FROM generate_series(1, :races) n;
-- Creating an assignment gives it its one grading rubric.
DO $$ BEGIN
  ASSERT (SELECT bool_and(grading_rubric_id IS NOT NULL) FROM public.assignments WHERE class_id = 994005), 'an assignment without a grading rubric';
END $$;
INSERT INTO public.assignment_groups (id, assignment_id, class_id, name)
SELECT g.base + n, 995100 + n, 994005, g.name FROM generate_series(1, :races) n, (VALUES (995200, 'red'), (995300, 'blue')) g(base, name);
INSERT INTO public.assignment_groups_members (assignment_group_id, assignment_id, class_id, profile_id, added_by)
SELECT CASE WHEN s <= 2 THEN 995200 ELSE 995300 END + n, 995100 + n, 994005, pg_temp.u('9000', n * 10 + s), pg_temp.u('9000', 0)
FROM generate_series(1, :races) n, generate_series(1, 4) s;
INSERT INTO public.repositories (id, class_id, assignment_id, assignment_group_id, repository, is_github_ready)
SELECT g.id, 994005, g.assignment_id, g.id, 'transition-race-org/repo-' || g.id, true FROM public.assignment_groups g WHERE g.class_id = 994005;
COMMIT;
-- One statement each: the newer one becomes the active one.
INSERT INTO public.submissions (id, assignment_id, class_id, assignment_group_id, repository_id, repository, sha, run_number, run_attempt)
SELECT r.id + 1000, r.assignment_id, r.class_id, r.assignment_group_id, r.id, r.repository, repeat('1', 40), 1, 1 FROM public.repositories r WHERE r.class_id = 994005;
INSERT INTO public.submissions (id, assignment_id, class_id, assignment_group_id, repository_id, repository, sha, run_number, run_attempt)
SELECT r.id + 2000, r.assignment_id, r.class_id, r.assignment_group_id, r.id, r.repository, repeat('2', 40), 2, 1 FROM public.repositories r WHERE r.class_id = 994005;
SQL
eq "the newer submissions are active" "$(sql "SELECT count(*) FROM public.submissions WHERE class_id = 994005 AND is_active AND id > 997000")" $((RACES * 2))

# Statements of user $1 (or "postgres", as the submission and grading functions write) in one transaction, which stays open for
# $3 more seconds. $4 is the session's name. With $5, waits first until the session of that name has its locks and
# sleeps. Prints the results, or the error with its SQLSTATE.
session() {
  local user="$1" statement="$2" hold="$3" name="transition-race-$4" after="${5:+transition-race-$5}" login=""
  [[ "$user" == postgres ]] ||
    login="SET LOCAL ROLE authenticated; SELECT set_config('request.jwt.claims', '{\"sub\": \"$(uid "$user")\", \"role\": \"authenticated\"}', true) \\g /dev/null"
  "${PSQL[@]}" 2>&1 <<SQL || true
SET client_min_messages = error;
SET deadlock_timeout = '200ms';
SET application_name = '$name';
SELECT 'pid ' || pg_backend_pid();
DO \$\$
BEGIN
  FOR i IN 1..200 LOOP
    EXIT WHEN '$after' = '' OR EXISTS (SELECT 1 FROM pg_stat_activity WHERE application_name = '$after' AND wait_event = 'PgSleep' AND query LIKE '%held%');
    IF i = 200 THEN RAISE EXCEPTION '$after never reached its sleep'; END IF;
    PERFORM pg_sleep(0.05);
    PERFORM pg_stat_clear_snapshot();
  END LOOP;
END \$\$;
BEGIN;
$login
$statement;
RESET ROLE;
SELECT clock_timestamp() AS done \\gset
SELECT pg_sleep($hold) AS held \\g /dev/null
COMMIT;
SELECT 'committed';
SQL
}
# race <name> <user A> <A> <user B> <B> [<hold>]. Runs A, which keeps its locks for 2 seconds, and B once A has them.
# Leaves their output in $OUT/<name>.a and .b, and B's duration in .ms.
race() {
  session "$2" "$3" "${6:-2}" "$1-a" >"$OUT/$1.a" &
  local a=$! start
  session "$4" "SELECT clock_timestamp() AS began \\gset
$5;
SELECT 'waited' WHERE clock_timestamp() - :'began'::timestamptz > interval '1 second'" 0 "$1-b" "$1-a" >"$OUT/$1.b"
  wait "$a"
}
out() { grep -v '^pid ' "$OUT/$1" | paste -sd' '; }

# The merge of race n, as the page shows it before the race.
publish() {
  cat <<SQL
SELECT r->>'idempotent_replay' || ' ' || (r#>>'{transitions,0,transition_id}') FROM public.publish_assignment_group_transitions(994005, $((995100 + $1)), '[{
  "client_transition_id": "$(printf '00000000-0000-4000-b000-0000009945%02d' "$1")", "request_fingerprint": "race", "transition_type": "merge_to_group",
  "source_group_ids": [$((995200 + $1))], "target_group_id": $((995300 + $1)), "target_member_ids": ["$(priv $((10 * $1 + 1)))", "$(priv $((10 * $1 + 2)))"],
  "expected_source_rosters": {"$((995200 + $1))": ["$(priv $((10 * $1 + 1)))", "$(priv $((10 * $1 + 2)))"]}, "expected_target_rosters": {"$((995300 + $1))": ["$(priv $((10 * $1 + 3)))", "$(priv $((10 * $1 + 4)))"]},
  "expected_active_submission_ids": {"group:$((995200 + $1))": $((997200 + $1)), "group:$((995300 + $1))": $((997300 + $1))},
  "preview_target_shas": {"group:$((995300 + $1))": "$(printf '4%.0s' {1..40})"},
  "seed_repos": true, "sources": [{"source_repository_id": $((995200 + $1)), "selected_sha": "$(printf '2%.0s' {1..40})", "selection_mode": "active_submission",
    "source_submission_id": $((997200 + $1)), "target_destinations": [{"target_group_id": $((995300 + $1)), "mode": "import_branch"}]}]}]') r
SQL
}
activate() { echo "SELECT public.submission_set_active($((996000 + $1)))"; } # 200+n: red, 300+n: blue
submit() {
  echo "INSERT INTO public.submissions (assignment_id, class_id, assignment_group_id, repository_id, repository, sha, run_number, run_attempt)
  SELECT r.assignment_id, r.class_id, r.assignment_group_id, r.id, r.repository, repeat('3', 40), 3, 1 FROM public.repositories r WHERE r.id = $((995000 + $1))"
}
leave() { echo "SELECT (public.leave_assignment_group((SELECT id FROM public.assignment_groups_members WHERE assignment_id = $((995100 + $1)) AND profile_id = '$(priv $((10 * $1 + 1)))')) IS NOT NULL)"; }
move() { echo "SELECT (public.instructor_move_student_between_groups(994005, $((995100 + $1)), '$(priv $((10 * $1 + 1)))', $((995200 + $1)), $((995300 + $1))) IS NOT NULL)"; }
grade() { echo "UPDATE public.submission_reviews SET tweak = 1 WHERE submission_id = $((997000 + $1))"; }

race twice 0 "$(publish 1)" 0 "$(publish 1)" &
race publish-activate-source 0 "$(publish 2)" 0 "$(activate 202)" &
race activate-source-publish 0 "$(activate 203)" 0 "$(publish 3)" &
race publish-activate-target 0 "$(publish 4)" 0 "$(activate 304)" &
race activate-target-publish 0 "$(activate 305)" 0 "$(publish 5)" &
race publish-submit-source 0 "$(publish 6)" postgres "$(submit 206)" &
race submit-source-publish postgres "$(submit 207)" 0 "$(publish 7)" &
race submit-target-publish postgres "$(submit 308)" 0 "$(publish 8)" &
race publish-leave 0 "$(publish 9)" 91 "$(leave 9)" &
race leave-publish 101 "$(leave 10)" 0 "$(publish 10)" &
race publish-move 0 "$(publish 11)" 0 "$(move 11)" &
race move-publish 0 "$(move 12)" 0 "$(publish 12)" &
race grade-publish postgres "$(grade 213)" 0 "$(publish 13)" &
wait
# For 26 to 29: a third group, and a copy into blue that waits for its repository. Its recipients are blue's members.
sql "INSERT INTO public.assignment_groups (id, assignment_id, class_id, name) VALUES (995926, 995126, 994005, 'green');
WITH t AS (
  INSERT INTO public.assignment_group_transitions (class_id, assignment_id, client_transition_id, request_fingerprint, transition_type, actor_user_id, source_group_ids, target_group_ids, affected_profile_ids, snapshot_members)
  VALUES (994005, 995129, gen_random_uuid(), 'earlier', 'merge_to_group', '$(uid 0)', '{995229}', '{995329}', '{}', '[]') RETURNING id)
INSERT INTO public.repository_seed_jobs (class_id, assignment_id, transition_id, git_provider, source_repository_id, target_repository_id, target_group_id, approved_recipient_profile_ids, mode, source_sha, status)
SELECT 994005, 995129, t.id, 'github', 995229, 995329, 995329, ARRAY['$(priv 293)', '$(priv 294)']::uuid[], 'import_branch', repeat('2', 40), 'waiting_for_repo' FROM t"
# Everything of the assignment of race n that a publish writes.
state() {
  sql "SELECT md5(concat_ws('|', (SELECT jsonb_agg(to_jsonb(g) ORDER BY g.id) FROM public.assignment_groups g WHERE g.assignment_id = a),
    (SELECT jsonb_agg(to_jsonb(m) ORDER BY m.id) FROM public.assignment_groups_members m WHERE m.assignment_id = a),
    (SELECT jsonb_agg(to_jsonb(t) ORDER BY t.id) FROM public.assignment_group_transitions t WHERE t.assignment_id = a),
    (SELECT jsonb_agg(to_jsonb(j) ORDER BY j.id) FROM public.repository_seed_jobs j WHERE j.assignment_id = a),
    (SELECT count(*) FROM pgmq.q_repository_seed q JOIN public.repository_seed_jobs j ON j.id::text = q.message->>'seed_job_id' WHERE j.assignment_id = a)))
  FROM (SELECT $((995100 + $1)) AS a) x"
}
for n in 26 27 28 29 46 47; do state "$n" >"$OUT/state-$n"; done
# The publish of race n must end 4.5 to 7 seconds after it began: session A holds its lock for 9.
busy() {
  local n="$1" name="$2" lock="$3" start ms
  session postgres "$lock" 9 "$name-a" >"$OUT/$name.a" &
  local a=$!
  for _ in $(seq 100); do
    [[ "$(sql "SELECT count(*) FROM pg_stat_activity WHERE application_name = 'transition-race-$name-a' AND wait_event = 'PgSleep' AND query LIKE '%held%'")" == 1 ]] && break
    sleep 0.05
  done
  start="$(date +%s%3N)"
  session 0 "$(publish "$n")" 0 "$name-b" >"$OUT/$name.b"
  ms=$(($(date +%s%3N) - start))
  echo "$ms" >"$OUT/$name.ms"
  wait "$a"
}
race busy postgres "$(submit 225)" 0 "$(publish 25)" 7 &
busy 26 busy-group "SELECT 1 FROM public.assignment_groups WHERE id = 995926 FOR NO KEY UPDATE" &
busy 27 busy-assignment "SELECT pg_advisory_xact_lock(hashtextextended('assignment_group_transitions:995127', 0))" &
busy 28 busy-target "SELECT public._seed_target_lock(995128, 'github', 995328, NULL)" &
busy 29 busy-job "SELECT 1 FROM public.repository_seed_jobs WHERE assignment_id = 995129 FOR UPDATE" &
# Adding student 461 to blue checks the foreign key to their profile, which no step before that locks.
busy 46 busy-late "SELECT 1 FROM public.profiles WHERE id = '$(priv 461)' FOR UPDATE" &
# What somebody who writes a review of red holds. It lets the publish lock the group as a member change would.
busy 47 busy-archive "SELECT 1 FROM public.assignment_groups WHERE id = 995247 FOR KEY SHARE" &
wait

committed() { [[ "$(out "$1")" == *committed ]] || fail "$1: $(out "$1")"; }
for name in twice publish-activate-source activate-source-publish publish-activate-target activate-target-publish publish-submit-source submit-source-publish \
  submit-target-publish publish-leave leave-publish publish-move move-publish grade-publish busy busy-group busy-assignment busy-target busy-job busy-late busy-archive; do
  committed "$name.a"
done
echo "PASS: every first session commits"

id() { sql "SELECT id FROM public.assignment_group_transitions WHERE assignment_id = $((995100 + $1))"; }
# 1.
eq "twice: one publishes" "$(out twice.a)" "false $(id 1) committed"
eq "twice: the other waits and returns the same" "$(out twice.b)" "true $(id 1) waited committed"
eq "twice: one job" "$(sql "SELECT count(*) FROM public.repository_seed_jobs WHERE assignment_id = 995101")" 1
# 2.
eq "source: an archived group's submission can't be changed" "$(out publish-activate-source.b)" "f waited committed"
has "source: choosing another submission first makes the publish stale" 'P0001.*different active submission' activate-source-publish.b
eq "target: another submission can be chosen afterwards" "$(out publish-activate-target.b)" "t waited committed"
has "target: choosing another submission first makes the publish stale" 'P0001.*different active submission' activate-target-publish.b
# 3.
has "source: an archived group takes no new submission" '23514.*archived group' publish-submit-source.b
has "source: a new submission first makes the publish stale" 'P0001.*different active submission' submit-source-publish.b
has "target: a new submission first makes the publish stale" 'P0001.*different active submission' submit-target-publish.b
# 4 and 5.
has "a student who was moved can't leave the old group" '42501.*not a member' publish-leave.b
has "a student leaves first: the publish is stale" 'P0001.*members of group' leave-publish.b
has "nobody can be moved out of the archived group" '23514.*is archived' publish-move.b
has "a student is moved first: the publish is stale" 'P0001.*members of group' move-publish.b
# 6.
eq "the publish waits for the grader" "$(out grade-publish.b)" "false $(id 13) waited committed"
# 7.
has "a publish gives up when it can't have the submitter" '55P03.*Someone is submitting' busy.b
eq "and leaves nothing behind" "$(id 25)" ""
# 7 and 8.
for race in "26 busy-group a group that takes no part" "27 busy-assignment the assignment's advisory lock" "28 busy-target the seed lock of the target" "29 busy-job a seed job of the target" \
  "46 busy-late the profile of a student who moves" "47 busy-archive the source group, by a grader"; do
  read -r n name what <<<"$race"
  who="changing"
  [[ "$name" == busy-archive ]] && who="submitting to or grading"
  has "$what is held: the publish gives up" "55P03.*Someone is $who" "$name.b"
  has "$what is held: it is busy" 'DETAIL:  busy' "$name.b"
  ms="$(cat "$OUT/$name.ms")"
  [[ "$ms" -ge 4500 && "$ms" -le 7000 ]] || fail "$what is held: the publish took $ms ms"
  echo "PASS: $what is held: it took $ms ms"
  eq "$what is held: nothing has changed" "$(state "$n")" "$(cat "$OUT/state-$n")"
done

# 9. Two publishes and a grader in every round, and one kind of the writers that make a publish stale. Each starts
# within a fifth of a second.
storm() {
  session "$1" "SELECT pg_sleep(random() * 0.2) \\g /dev/null
$2" 0 "storm-$3" >"$OUT/storm-$3" &
}
round() {
  local n="$1"
  storm 0 "$(publish "$n")" "$n-publish"
  storm 0 "$(publish "$n")" "$n-again"
  storm postgres "$(grade $((200 + n)))" "$n-grade1"
  storm postgres "$(grade $((300 + n)))" "$n-grade2"
  case $((n % 4)) in
    0) storm 0 "$(activate $((200 + n)))" "$n-source"; storm 0 "$(activate $((300 + n)))" "$n-target" ;;
    1) storm postgres "$(submit $((200 + n)))" "$n-submit1"; storm postgres "$(submit $((300 + n)))" "$n-submit2" ;;
    2) storm $((10 * n + 1)) "$(leave "$n")" "$n-leave" ;;
  esac
  wait
}
# Six at a time: the rounds share no assignment and no student.
for n in $(seq 14 24) $(seq 30 "$STORM_LAST"); do
  round "$n" &
  while [[ "$(jobs -rp | wc -l)" -ge 6 ]]; do wait -n; done
done
wait
# Writers that don't publish can deadlock with each other: submission_review_recalculate_dependent_columns_statement
# locks gradebook rows in no particular order. What matters here is that a publish is never in the cycle.
for file in $(grep -l '40P01' "$OUT"/* || true); do
  for pid in $(grep -oE '[Pp]rocess [0-9]+' "$file" | grep -oE '[0-9]+' | sort -u); do
    if grep -lx "pid $pid" "$OUT"/*-publish.b "$OUT"/publish-*.a "$OUT"/storm-*-publish "$OUT"/storm-*-again >/dev/null; then
      fail "a publish is in a deadlock: $(cat "$file")"
    fi
  done
  echo "INFO: a deadlock between other writers: $(basename "$file")"
done
echo "PASS: no publish is ever in a deadlock"
eq "every student is in one group at most" "$(sql "SELECT count(*) FROM (SELECT 1 FROM public.assignment_groups_members WHERE class_id = 994005 GROUP BY assignment_id, profile_id HAVING count(*) > 1) d")" 0
eq "no archived group has members" "$(sql "SELECT count(*) FROM public.assignment_groups_members m JOIN public.assignment_groups g ON g.id = m.assignment_group_id WHERE g.class_id = 994005 AND g.archived_at IS NOT NULL")" 0
eq "no submitter has two active submissions" "$(sql "SELECT count(*) FROM (SELECT 1 FROM public.submissions WHERE class_id = 994005 AND is_active GROUP BY assignment_id, assignment_group_id, profile_id HAVING count(*) > 1) d")" 0
# A publish counts once it is committed: deferred triggers run after it has printed its result, and can still fail. One
# that didn't commit must have failed as a publish may: the preview is stale (P0001), something is busy (55P03), a unique
# key was taken (23505), or the two were not serializable (40001).
PUBLISHED=0
for file in "$OUT"/storm-*-publish "$OUT"/storm-*-again; do
  result="$(grep -E '^(false|true) [0-9]+$' "$file" || true)"
  if grep -qx committed "$file"; then
    [[ -n "$result" ]] || fail "a publish committed without a result: $(cat "$file")"
    [[ "$result" != false\ * ]] || PUBLISHED=$((PUBLISHED + 1))
  else
    states="$(sed -nE 's/^(ERROR|FATAL|PANIC):  ([0-9A-Z]{5}):.*/\2/p' "$file" | sort -u)"
    [[ -n "$states" ]] || fail "a publish neither committed nor failed: $(cat "$file")"
    for code in $states; do
      case "$code" in
        P0001 | 55P03 | 23505 | 40001) ;;
        *) fail "a publish failed with an unexpected $code: $(cat "$file")" ;;
      esac
    done
  fi
done
echo "PASS: every publish commits, or fails as it may"
eq "every publish that committed is there" "$(sql "SELECT count(*) FROM public.assignment_group_transitions t WHERE t.assignment_id BETWEEN 995114 AND 995124 OR t.assignment_id BETWEEN 995130 AND $((995100 + STORM_LAST))")" "$PUBLISHED"
[[ "$PUBLISHED" -gt 0 ]] || fail "no publish of the last part succeeded, so it tested nothing"
echo "INFO: $PUBLISHED of 27 rounds published; $(cat "$OUT"/storm-* | grep -o 'ERROR:  [0-9A-Z]*: .*' | sed -E 's/Submission [0-9]+/Submission n/' | sort | uniq -c | tr '\n' ';')"
echo "publish-assignment-group-transitions-concurrency: all checks passed"
