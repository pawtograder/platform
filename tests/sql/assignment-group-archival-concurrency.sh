#!/usr/bin/env bash
# Locking between two sessions in 20261231130000_assignment_group_archival_and_lineage.sql (#1278).
# Run against a disposable, fully migrated Supabase database (never production), with psql:
#   DB_URL=postgresql://postgres:postgres@127.0.0.1:<port>/postgres tests/sql/assignment-group-archival-concurrency.sh
# or with the database container's psql (DB_NAME defaults to postgres):
#   DB_CONTAINER=supabase_db_<project> tests/sql/assignment-group-archival-concurrency.sh
# Commits its fixture in class 994002 and leaves it there, so it runs once per database: reset the
# database to run it again. Takes about 10 seconds: each race has its own group, so they run at once. CI does
# not run it, for the same reason as deadline-regrade-apply-race.sh.
# Each session runs as the role the statement has in production: authenticated for RPCs and grading, and
# service_role for the writes edge functions make.
#
#   1. Copies in opposite directions between two assignments both finish.
#   2. Two students join one Forgejo group at once; both get in.
#   3. A student joins while the last member leaves. The join waits, then is refused: the group is archived.
#   4. The last member leaves while a student joins. The departure waits, then finds the group not empty.
#   5. Both members leave at once. The group is archived once, with the one who left last.
#   6. Two groups whose names differ only in case are created at once. One is refused.
#   7. The last member leaves while staff score, comment, open a regrade request or release grades. Whichever
#      comes second waits. A write that was first is in the archived review; one that was second is refused, and
#      releasing skips the group.
#   8. One of two members leaves while a grader edits the review. Neither waits for the other in a circle.
#   9. The last member leaves while a newer submission is promoted, by promote_push_direct_submission or
#      apply_deadline_regrade. Whichever comes second waits. A promotion that was first is what the archived group
#      keeps; one that was second is refused, and the active submission stays.
#  10. The last member of a group without submissions leaves while a fork of its repository is recorded. Whichever
#      comes second waits. A fork that was first keeps the group, archived; one that was second is refused.
#  11. The last member leaves while the group's repository is marked ready. Whichever comes second waits. When the
#      archiving was first the repository stays unready; when it was second it removes every collaborator.
#  12. A student accepts an invitation, or is approved, while a grader edits the group's review. As in 8, neither waits
#      for the other in a circle. When the last member's departure is first, the accept waits for it and is refused.
#  13. A join request is rejected or withdrawn while it is approved, or while the last member leaves. Whoever gets the
#      request first wins, also when the other one holds the group already: neither waits for the other in a circle. A
#      decided request stays with the archived group.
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

OUT="$(mktemp -d)"
trap 'rm -rf "$OUT"' EXIT

[[ "$(sql "SELECT count(*) FROM public.classes WHERE id = 994002")" == 0 ]] ||
  fail "class 994002 exists: this script already ran on this database; reset it first"

user() { printf '00000000-0000-4000-8000-0000009942%02d' "$1"; }
priv() { printf '00000000-0000-4000-9000-0000009942%02d' "$1"; }

# User 0 is the instructor, 1 to 8 are students.
"${PSQL[@]}" >/dev/null <<SQL
SET client_min_messages = error;
CREATE FUNCTION pg_temp.u(kind text, n integer) RETURNS uuid LANGUAGE sql AS \$\$
  SELECT format('00000000-0000-4000-%s-0000009942%s', kind, lpad(n::text, 2, '0'))::uuid \$\$;
INSERT INTO public.classes (id, name, slug, github_org, time_zone, features)
VALUES (994002, 'Group archive race', 'group-race-994002', 'race-org', 'UTC', '[{"name": "cloud-workspaces", "enabled": true}]');
INSERT INTO auth.users (id, email) SELECT pg_temp.u('8000', n), 'group-race-' || n || '@example.test' FROM generate_series(0, 8) n;
INSERT INTO public.profiles (id, class_id, is_private_profile, name)
SELECT pg_temp.u('9000', n), 994002, true, 'p' || n FROM generate_series(0, 8) n
UNION ALL SELECT pg_temp.u('a000', n), 994002, false, 'pub' || n FROM generate_series(0, 8) n;
INSERT INTO public.user_roles (user_id, class_id, role, private_profile_id, public_profile_id)
SELECT pg_temp.u('8000', n), 994002, (CASE WHEN n = 0 THEN 'instructor' ELSE 'student' END)::public.app_role,
       pg_temp.u('9000', n), pg_temp.u('a000', n) FROM generate_series(0, 8) n;
INSERT INTO public.assignment_self_review_settings (id, class_id) VALUES (994002, 994002);
INSERT INTO public.assignments (id, class_id, title, slug, due_date, group_config, repo_mode, protect_block_force_push,
                                git_provider, template_repo, self_review_setting_id)
SELECT 994010 + n, 994002, 'Race ' || n, 'race-' || n, now() + interval '7 days', 'groups',
       (CASE WHEN n = 3 THEN 'template_only_staff' ELSE 'none' END)::public.assignment_repo_mode, n = 3,
       CASE WHEN n = 3 THEN 'forgejo' ELSE 'github' END, CASE WHEN n = 3 THEN 'group-race-994002/handout' END, 994002
FROM generate_series(1, 4) n;
INSERT INTO public.assignment_groups (id, assignment_id, class_id, name) VALUES
  (994021, 994011, 994002, 'one'), (994022, 994012, 994002, 'two'), (994023, 994013, 994002, 'forgejo'),
  (994024, 994014, 994002, 'join-late'), (994025, 994014, 994002, 'join-first'), (994026, 994014, 994002, 'both-leave');
INSERT INTO public.assignment_groups_members (id, assignment_group_id, assignment_id, class_id, profile_id, added_by)
SELECT v.id, v.grp, ag.assignment_id, 994002, pg_temp.u('9000', v.n), pg_temp.u('9000', 0)
FROM (VALUES (994031, 994021, 1), (994032, 994022, 2), (994034, 994024, 1), (994035, 994025, 2), (994036, 994026, 3), (994037, 994026, 4)) v(id, grp, n)
JOIN public.assignment_groups ag ON ag.id = v.grp;
INSERT INTO public.submissions (assignment_id, class_id, assignment_group_id, sha, repository, run_attempt, run_number)
SELECT 994014, 994002, g, 'sha-' || g, 'race-org/x', 1, 1 FROM generate_series(994024, 994026) g;

-- Races 7 and 8: assignment, group, membership and submission 9940<n>, one set per race.
INSERT INTO public.assignments (id, class_id, title, slug, due_date, group_config, repo_mode, protect_block_force_push, self_review_setting_id)
SELECT 994040 + n, 994002, 'Review race ' || n, 'review-race-' || n, now() + interval '7 days', 'groups', 'none', false, 994002
FROM generate_series(1, 9) n;
INSERT INTO public.assignment_groups (id, assignment_id, class_id, name)
SELECT 994040 + n, 994040 + n, 994002, 'graded' FROM generate_series(1, 9) n;
INSERT INTO public.assignment_groups_members (id, assignment_group_id, assignment_id, class_id, profile_id, added_by)
SELECT 994040 + n, 994040 + n, 994040 + n, 994002, pg_temp.u('9000', 1), pg_temp.u('9000', 0) FROM generate_series(1, 9) n
UNION ALL SELECT 994050, 994049, 994049, 994002, pg_temp.u('9000', 2), pg_temp.u('9000', 0);
INSERT INTO public.submissions (id, assignment_id, class_id, assignment_group_id, sha, repository, run_attempt, run_number)
SELECT 994040 + n, 994040 + n, 994002, 994040 + n, 'review-sha-' || n, 'race-org/x', 1, 1 FROM generate_series(1, 9) n;

-- Race 9: assignment, group, membership, repository and active submission 99406<n>, and the submission to promote,
-- 99407<n>. 1 and 2 are for promote_push_direct_submission. 3 and 4 are for apply_deadline_regrade, so theirs is a
-- graded preview, with a batch and a candidate 99406<n>.
INSERT INTO public.assignments (id, class_id, title, slug, due_date, group_config, repo_mode, protect_block_force_push, self_review_setting_id)
SELECT 994060 + n, 994002, 'Promotion race ' || n, 'promotion-race-' || n, now() + interval '7 days', 'groups', 'none', false, 994002
FROM generate_series(1, 4) n;
INSERT INTO public.assignment_groups (id, assignment_id, class_id, name)
SELECT 994060 + n, 994060 + n, 994002, 'promoted' FROM generate_series(1, 4) n;
INSERT INTO public.assignment_groups_members (id, assignment_group_id, assignment_id, class_id, profile_id, added_by)
SELECT 994060 + n, 994060 + n, 994060 + n, 994002, pg_temp.u('9000', 1), pg_temp.u('9000', 0) FROM generate_series(1, 4) n;
INSERT INTO public.repositories (id, class_id, assignment_id, assignment_group_id, repository, is_github_ready)
SELECT 994060 + n, 994002, 994060 + n, 994060 + n, 'race-org/promotion-' || n, true FROM generate_series(3, 4) n;
INSERT INTO public.submissions (id, assignment_id, class_id, assignment_group_id, sha, repository, run_attempt, run_number, created_at)
SELECT 994060 + n, 994060 + n, 994002, 994060 + n, 'active-sha-' || n, 'race-org/x', 1, 1, now() - interval '3 days' FROM generate_series(1, 4) n;
BEGIN;
SET LOCAL pawtograder.insert_inactive_submission = 'on';
INSERT INTO public.submissions (id, assignment_id, class_id, assignment_group_id, sha, repository, run_attempt, run_number, is_staged)
SELECT 994070 + n, 994060 + n, 994002, 994060 + n, 'newer-sha-' || n, 'race-org/x', 1, 1, n > 2 FROM generate_series(1, 4) n;
COMMIT;
INSERT INTO public.grader_results (class_id, submission_id, score, max_score, lint_passed, lint_output, lint_output_format)
SELECT 994002, 994070 + n, 95, 100, true, '', 'text' FROM generate_series(3, 4) n;
INSERT INTO public.deadline_regrade_batches (id, class_id, assignment_id, created_by, old_due_date, new_due_date, status)
SELECT 994060 + n, 994002, 994060 + n, pg_temp.u('9000', 0), now() - interval '2 days', now() + interval '7 days', 'open'
FROM generate_series(3, 4) n;
INSERT INTO public.deadline_regrade_candidates
  (id, batch_id, class_id, assignment_id, assignment_group_id, repository_id, repository, sha, pushed_at,
   current_submission_id, staged_submission_id, staged_score, staged_status)
SELECT 994060 + n, 994060 + n, 994002, 994060 + n, 994060 + n, 994060 + n, 'race-org/promotion-' || n, 'newer-sha-' || n,
       now() - interval '1 day', 994060 + n, 994070 + n, 95, 'graded'
FROM generate_series(3, 4) n;

-- Races 10 and 11: assignment, group, membership and repository 99408<n>. 1 and 2 are upstreams, forked by assignment
-- 994085. 3 and 4 have a submission, so they are archived, and a repository that was created but isn't ready.
INSERT INTO public.assignments (id, class_id, title, slug, due_date, group_config, repo_mode, source_assignment_id, protect_block_force_push, self_review_setting_id)
SELECT 994080 + n, 994002, 'Repository race ' || n, 'repository-race-' || n, now() + interval '7 days', 'groups', 'none', NULL::bigint, false, 994002
FROM generate_series(1, 4) n;
INSERT INTO public.assignments (id, class_id, title, slug, due_date, group_config, repo_mode, source_assignment_id, protect_block_force_push, self_review_setting_id)
VALUES (994085, 994002, 'Fork race', 'fork-race', now() + interval '7 days', 'groups', 'fork_from_prior_assignment', 994081, true, 994002);
INSERT INTO public.assignment_groups (id, assignment_id, class_id, name)
SELECT 994080 + n, 994080 + n, 994002, 'upstream' FROM generate_series(1, 4) n
UNION ALL SELECT 994084 + n, 994085, 994002, 'fork-' || n FROM generate_series(1, 2) n;
INSERT INTO public.assignment_groups_members (id, assignment_group_id, assignment_id, class_id, profile_id, added_by)
SELECT 994080 + n, 994080 + n, 994080 + n, 994002, pg_temp.u('9000', 6 + (n + 1) % 2), pg_temp.u('9000', 0) FROM generate_series(1, 4) n;
INSERT INTO public.repositories (id, class_id, assignment_id, assignment_group_id, repository, is_github_ready, synced_repo_sha)
SELECT 994080 + n, 994002, 994080 + n, 994080 + n, 'race-org/repository-' || n, n < 3, 'made' FROM generate_series(1, 4) n;
INSERT INTO public.submissions (assignment_id, class_id, assignment_group_id, sha, repository, run_attempt, run_number)
SELECT 994080 + n, 994002, 994080 + n, 'repository-sha-' || n, 'race-org/x', 1, 1 FROM generate_series(3, 4) n;

-- Race 12: assignment, group, membership, submission, and student 8's invitation or request 99409<n>.
INSERT INTO public.assignments (id, class_id, title, slug, due_date, group_config, repo_mode, protect_block_force_push, self_review_setting_id)
SELECT 994090 + n, 994002, 'Accept race ' || n, 'accept-race-' || n, now() + interval '7 days', 'groups', 'none', false, 994002
FROM generate_series(1, 3) n;
INSERT INTO public.assignment_groups (id, assignment_id, class_id, name)
SELECT 994090 + n, 994090 + n, 994002, 'joined' FROM generate_series(1, 3) n;
INSERT INTO public.assignment_groups_members (id, assignment_group_id, assignment_id, class_id, profile_id, added_by)
SELECT 994090 + n, 994090 + n, 994090 + n, 994002, pg_temp.u('9000', 1), pg_temp.u('9000', 0) FROM generate_series(1, 3) n;
INSERT INTO public.submissions (id, assignment_id, class_id, assignment_group_id, sha, repository, run_attempt, run_number)
SELECT 994090 + n, 994090 + n, 994002, 994090 + n, 'joined-sha-' || n, 'race-org/x', 1, 1 FROM generate_series(1, 3) n;
INSERT INTO public.assignment_group_invitations (id, assignment_group_id, class_id, inviter, invitee)
SELECT n, n, 994002, pg_temp.u('9000', 1), pg_temp.u('9000', 8) FROM (VALUES (994091), (994093)) v(n);
INSERT INTO public.assignment_group_join_request (id, assignment_group_id, assignment_id, class_id, profile_id, status)
VALUES (994092, 994092, 994092, 994002, pg_temp.u('9000', 8), 'pending');

-- Race 13: assignment, group, membership, submission and student 8's request 99410<n>.
INSERT INTO public.assignments (id, class_id, title, slug, due_date, group_config, repo_mode, protect_block_force_push, self_review_setting_id)
SELECT 994100 + n, 994002, 'Decision race ' || n, 'decision-race-' || n, now() + interval '7 days', 'groups', 'none', false, 994002
FROM generate_series(1, 6) n;
INSERT INTO public.assignment_groups (id, assignment_id, class_id, name)
SELECT 994100 + n, 994100 + n, 994002, 'asked' FROM generate_series(1, 6) n;
INSERT INTO public.assignment_groups_members (id, assignment_group_id, assignment_id, class_id, profile_id, added_by)
SELECT 994100 + n, 994100 + n, 994100 + n, 994002, pg_temp.u('9000', 1), pg_temp.u('9000', 0) FROM generate_series(1, 6) n;
INSERT INTO public.submissions (id, assignment_id, class_id, assignment_group_id, sha, repository, run_attempt, run_number)
SELECT 994100 + n, 994100 + n, 994002, 994100 + n, 'asked-sha-' || n, 'race-org/x', 1, 1 FROM generate_series(1, 6) n;
INSERT INTO public.assignment_group_join_request (id, assignment_group_id, assignment_id, class_id, profile_id, status)
SELECT 994100 + n, 994100 + n, 994100 + n, 994002, pg_temp.u('9000', 8), 'pending' FROM generate_series(1, 6) n;
SQL

# Statements of one user in one transaction, which stays open for $3 more seconds. $4 is the role and $5 the
# session's name. With $6, waits first until the session of that name has its locks and sleeps. Prints the
# result, or the error with its SQLSTATE.
session() {
  local user="$1" statement="$2" hold="${3:-0}" role="${4:-authenticated}" name="${5:-group-race}" after="${6:-}"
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
SELECT set_config('request.jwt.claims', '{"sub":"$(user "$user")","role":"$role"}', true) \\g /dev/null
SET LOCAL ROLE $role;
$statement;
SELECT pg_sleep($hold) \\g /dev/null
COMMIT;
SELECT 'committed';
SQL
}
# race <name> <user A> <A> <user B> <B> [role A] [role B]. Runs A, which keeps its locks for 2 seconds, and B once
# A has them. Leaves their output in $OUT/<name>.a and .b.
race() {
  session "$2" "$3" 2 "${6:-authenticated}" "race-$1-a" >"$OUT/$1.a" &
  local a=$!
  session "$4" "$5" 0 "${7:-authenticated}" "race-$1-b" "race-$1-a" >"$OUT/$1.b"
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
    IF EXISTS (SELECT 1 FROM pg_stat_activity WHERE application_name LIKE 'race-%') THEN
      v_started := true;
      v_idle := 0;
    ELSE
      v_idle := v_idle + 1;
    END IF;
    EXIT WHEN v_started AND v_idle > 20;
    INSERT INTO waited
    SELECT substring(b.application_name FROM '^race-(.*)-b$')
    FROM pg_stat_activity b
    JOIN pg_stat_activity a ON a.pid = ANY (pg_blocking_pids(b.pid)) AND a.application_name = regexp_replace(b.application_name, '-b$', '-a')
    WHERE b.application_name LIKE 'race-%-b'
    ON CONFLICT DO NOTHING;
    PERFORM pg_sleep(0.05);
  END LOOP;
END $$;
SELECT name FROM waited;
SQL
}
waited() { grep -qx "$1" "$OUT/waited" && echo yes || echo no; }
first() { head -n 1 "$OUT/$1"; }
last() { tail -n 1 "$OUT/$1"; }
join() { echo "INSERT INTO public.assignment_groups_members (assignment_group_id, assignment_id, class_id, profile_id, added_by) SELECT id, assignment_id, class_id, '$(priv "$2")', '$(priv "$2")' FROM public.assignment_groups WHERE id = $1"; }
leave() { echo "SELECT public.leave_assignment_group($1)->>'group_outcome'"; }

# The writes of race 7, on submission $1. Assignment and group have the same id.
score() { echo "UPDATE public.submission_reviews SET tweak = 5 WHERE id = (SELECT grading_review_id FROM public.submissions WHERE id = $1)"; }
comment() { echo "INSERT INTO public.submission_comments (submission_id, class_id, author, comment, points, submission_review_id) SELECT id, class_id, '$(priv 0)', 'raced', 3, grading_review_id FROM public.submissions WHERE id = $1"; }
regrade() { echo "INSERT INTO public.submission_regrade_requests (submission_id, class_id, assignment_id, created_by, assignee, status, submission_review_id) SELECT id, class_id, assignment_id, '$(priv 1)', '$(priv 0)', 'resolved', grading_review_id FROM public.submissions WHERE id = $1"; }
release() { echo "SELECT 'released ' || public.release_all_grading_reviews_for_assignment($1)"; }
# What each write leaves behind on submission $1.
left_by() {
  case "$1" in
    score) echo "(SELECT tweak = 5 AND total_score = 5 FROM public.submission_reviews WHERE id = (SELECT grading_review_id FROM public.submissions WHERE id = $2))" ;;
    comment) echo "EXISTS (SELECT 1 FROM public.submission_comments WHERE submission_id = $2)" ;;
    regrade) echo "EXISTS (SELECT 1 FROM public.submission_regrade_requests WHERE submission_id = $2)" ;;
    release) echo "(SELECT released FROM public.submission_reviews WHERE id = (SELECT grading_review_id FROM public.submissions WHERE id = $2))" ;;
  esac
}
WRITES=(score comment regrade release)

# The promotions of race 9, of submission $1 + 10 in group $1.
push_direct() { echo "SELECT public.promote_push_direct_submission($(($1 + 10)), $1, 0, true)"; }
# With the comparison the review page shows.
deadline_regrade() { echo "SELECT public.apply_deadline_regrade(c.candidate_id, c.current_submission_id, c.current_score, c.staged_submission_id, c.staged_score, true, c.current_state)->>'status' FROM public.deadline_regrade_comparisons($1) c"; }
# Race 10: records the fork of upstream $1 for group $2. Race 11: marks repository $1 ready.
fork_of() { echo "INSERT INTO public.repositories (class_id, assignment_id, assignment_group_id, repository, fork_upstream_repository) SELECT 994002, 994085, $2, 'race-org/fork-$2', repository FROM (VALUES ('race-org/repository-' || ($1 - 994080))) v(repository)"; }
ready() { echo "SELECT 'ready ' || public.mark_repository_github_ready($1)"; }
# Race 12: student 8 accepts invitation $1, or member 1 approves their request $1. The edge functions' calls.
accept() { echo "SELECT 'accept ' || coalesce(r->>'error', 'ok') FROM public.accept_assignment_group_invitation($1, '$(priv 8)') r"; }
approve() { echo "SELECT 'approve ' || coalesce(r->>'error', 'ok') FROM public.approve_assignment_group_join_request($1, 994002, '$(priv 1)') r"; }
# Race 13: member 1 rejects request $1, or student 8 withdraws it. The group page's own updates.
reject() { echo "UPDATE public.assignment_group_join_request SET status = 'rejected', decision_maker = '$(priv 1)' WHERE id = $1"; }
withdraw() { echo "UPDATE public.assignment_group_join_request SET status = 'withdrawn' WHERE id = $1"; }
# $3, after locking group $1 and sleeping a second, as role $2: what $3 does when it is overtaken between its two locks.
after_group_lock() { echo "RESET ROLE; DO \$\$ BEGIN PERFORM 1 FROM public.assignment_groups WHERE id = $1 FOR NO KEY UPDATE; PERFORM pg_sleep(1); END \$\$; SET LOCAL ROLE $2; $3"; }
request() { sql "SELECT coalesce((SELECT status::text FROM public.assignment_group_join_request WHERE id = $1), 'gone') || ' ' || (SELECT count(*) FROM public.assignment_groups_members WHERE assignment_group_id = $1 AND profile_id = '$(priv 8)')"; }
active() { sql "SELECT string_agg(id::text, ',') FROM public.submissions WHERE assignment_group_id = $1 AND is_active"; }

# 1. Each round starts both copies together, several times, so they overlap at different points.
for round in 1 2 3 4 5 6; do
  session 0 "SELECT 'x' FROM public.copy_groups_from_assignment(994002, 994011, 994012)" >"$OUT/copy-a-$round" &
  session 0 "SELECT 'x' FROM public.copy_groups_from_assignment(994002, 994012, 994011)" >"$OUT/copy-b-$round" &
  wait
done
eq "copies in opposite directions all commit" "$(cat "$OUT"/copy-* | grep -c '^committed$')" 12

watch_races >"$OUT/waited" &
race both-join 5 "$(join 994023 5)" 6 "$(join 994023 6)" service_role service_role &
race late-join 1 "$(leave 994034)" 5 "$(join 994024 5)" authenticated service_role &
race late-leave 6 "$(join 994025 6)" 2 "$(leave 994035)" service_role authenticated &
race both-leave 3 "$(leave 994036)" 4 "$(leave 994037)" &
# Assignment 3 creates repositories, so its names must differ by more than case.
race names 0 "INSERT INTO public.assignment_groups (assignment_id, class_id, name) VALUES (994013, 994002, 'Same')" \
  0 "INSERT INTO public.assignment_groups (assignment_id, class_id, name) VALUES (994013, 994002, 'same')" service_role service_role &
for n in 0 1 2 3; do
  write="${WRITES[n]}"
  # Edge functions and RPCs write regrade requests; clients can't insert them.
  role=authenticated
  [[ "$write" != regrade ]] || role=service_role
  race "$write-first" 0 "$("$write" $((994041 + n)))" 1 "$(leave $((994041 + n)))" "$role" authenticated &
  race "$write-second" 1 "$(leave $((994045 + n)))" 0 "$("$write" $((994045 + n)))" authenticated "$role" &
done
race member-leaves 2 "$(leave 994050)" 0 "$(score 994049)" &
# Wait before the promotion races: release-first and apply-first both write class_metrics_totals for
# class 994002 while holding pg_sleep open, which is an unrelated test-harness collision. Start a
# fresh watch_races for the second wave because the first one exits after the first wave finishes.
wait
watch_races >>"$OUT/waited" &
race push-first 0 "$(push_direct 994061)" 1 "$(leave 994061)" service_role authenticated &
race push-second 1 "$(leave 994062)" 0 "$(push_direct 994062)" authenticated service_role &
race apply-first 0 "$(deadline_regrade 994063)" 1 "$(leave 994063)" &
race apply-second 1 "$(leave 994064)" 0 "$(deadline_regrade 994064)" &
wait
# On their own as well: they write class_metrics_totals and queue messages for the class too.
watch_races >>"$OUT/waited" &
race fork-first 0 "$(fork_of 994081 994085)" 6 "$(leave 994081)" service_role authenticated &
race fork-second 7 "$(leave 994082)" 0 "$(fork_of 994082 994086)" authenticated service_role &
race ready-first 0 "$(ready 994083)" 6 "$(leave 994083)" service_role authenticated &
race ready-second 7 "$(leave 994084)" 0 "$(ready 994084)" authenticated service_role &
wait
watch_races >>"$OUT/waited" &
race accept-graded 8 "$(accept 994091)" 0 "$(score 994091)" service_role authenticated &
race approve-graded 1 "$(approve 994092)" 0 "$(score 994092)" service_role authenticated &
race accept-late 1 "$(leave 994093)" 8 "$(accept 994093)" authenticated service_role &
wait
watch_races >>"$OUT/waited" &
race approve-overtaken 1 "$(after_group_lock 994101 service_role "$(approve 994101)")" 1 "$(reject 994101)" service_role authenticated &
race approve-first 1 "$(approve 994102)" 1 "$(reject 994102)" service_role authenticated &
race reject-first 1 "$(reject 994103)" 1 "$(approve 994103)" authenticated service_role &
race leave-overtaken 1 "$(after_group_lock 994104 authenticated "$(leave 994104)")" 1 "$(reject 994104)" &
race leave-first 1 "$(leave 994105)" 8 "$(withdraw 994105)" &
race withdraw-first 8 "$(withdraw 994106)" 1 "$(leave 994106)" &
wait

# 2.
eq "both students join the Forgejo group" "$(last both-join.a) $(last both-join.b)" "committed committed"
eq "the group has both" "$(sql "SELECT count(*) FROM public.assignment_groups_members WHERE assignment_group_id = 994023")" 2

# 3.
eq "the last member's departure archives the group" "$(first late-join.a)" archived
grep -q '23514.*archived' "$OUT/late-join.b" || fail "the late join was not refused: $(cat "$OUT/late-join.b")"
eq "the join that is refused waited for the departure" "$(waited "late-join")" yes

# 4.
eq "a departure that waited for a join finds the group not empty" "$(first late-leave.b)" not_empty
eq "the group stays active with the new member" "$(sql "SELECT archived_at IS NULL FROM public.assignment_groups WHERE id = 994025")" t

# 5.
eq "of two departures at once, the second archives" "$(first both-leave.a) $(first both-leave.b)" "not_empty archived"
eq "the snapshot has the member who left last" \
  "$(sql "SELECT former_member_profile_ids FROM public.assignment_group_archive_snapshots WHERE assignment_group_id = 994026")" "{$(priv 4)}"

# 6.
grep -q '23505' "$OUT/names.b" || fail "two names that differ only in case were both accepted: $(cat "$OUT/names.b")"
echo "PASS: names that differ only in case can't be created at once"

# 7.
for n in 0 1 2 3; do
  write="${WRITES[n]}"
  eq "$write first: it commits, and the archiving waits for it" \
    "$(last "$write-first.a") $(waited "$write-first") $(first "$write-first.b") $(last "$write-first.b")" "committed yes archived committed"
  eq "$write first: the archived review has it" "$(sql "SELECT $(left_by "$write" $((994041 + n)))")" t
  eq "$write second: it waits for the archiving" \
    "$(first "$write-second.a") $(last "$write-second.a") $(waited "$write-second")" "archived committed yes"
  if [[ "$write" == release ]]; then
    eq "release second: it skips the archived group" "$(first release-second.b) $(last release-second.b)" "released 0 committed"
  else
    grep -q '23514.*belongs to an archived group' "$OUT/$write-second.b" || fail "$write after archiving was not refused: $(cat "$OUT/$write-second.b")"
    echo "PASS: $write second: it is refused"
  fi
  eq "$write second: the archived review doesn't have it" "$(sql "SELECT coalesce($(left_by "$write" $((994045 + n))), false)")" f
done

# 8. The departure recalculates the group's reviews when it commits, so it needs the row the grader holds.
eq "a member leaves a group that stays while its review is edited" \
  "$(first member-leaves.a) $(last member-leaves.a) $(last member-leaves.b) $(waited "member-leaves")" "not_empty committed committed no"
eq "the edit is in the recalculated review" "$(sql "SELECT $(left_by score 994049)")" t

# 9.
for promotion in push:994061:promoted apply:994063:applied; do
  IFS=: read -r name group status <<<"$promotion"
  eq "$name first: it promotes, and the archiving waits for it" \
    "$(first "$name-first.a") $(last "$name-first.a") $(waited "$name-first") $(first "$name-first.b") $(last "$name-first.b")" \
    "$status committed yes archived committed"
  eq "$name first: the archived group keeps the promoted submission" "$(active "$group")" "$((group + 10))"
  eq "$name second: it waits for the archiving" \
    "$(first "$name-second.a") $(last "$name-second.a") $(waited "$name-second")" "archived committed yes"
  eq "$name second: the archived group's active submission stays" "$(active $((group + 1)))" "$((group + 1))"
done
eq "push second: it returns archived_group" "$(first push-second.b) $(last push-second.b)" "archived_group committed"
grep -q '23514.*Cannot promote a late commit for an archived group' "$OUT/apply-second.b" ||
  fail "the late commit was not refused: $(cat "$OUT/apply-second.b")"
echo "PASS: apply second: it is refused"
eq "apply second: the candidate is still pending and its preview still staged" \
  "$(sql "SELECT c.decision || ' ' || s.is_staged FROM public.deadline_regrade_candidates c JOIN public.submissions s ON s.id = c.staged_submission_id WHERE c.id = 994064")" "pending true"

# 10.
eq "fork first: it is recorded, and the departure waits and archives the upstream group" \
  "$(last fork-first.a) $(waited fork-first) $(first fork-first.b) $(last fork-first.b)" "committed yes archived committed"
eq "fork first: the upstream keeps its repository, which the fork names" \
  "$(sql "SELECT count(*) FROM public.repositories up JOIN public.repositories f ON f.fork_upstream_repository = up.repository WHERE up.id = 994081 AND up.assignment_group_id = 994081 AND f.assignment_group_id = 994085")" 1
eq "fork second: it waits for the departure, which deletes the upstream group" \
  "$(first fork-second.a) $(last fork-second.a) $(waited fork-second)" "deleted committed yes"
grep -q '23514.*Upstream repository race-org/repository-2 no longer exists' "$OUT/fork-second.b" ||
  fail "the fork of a deleted repository was not refused: $(cat "$OUT/fork-second.b")"
eq "fork second: it is refused, and nothing is recorded" \
  "$(sql "SELECT count(*) FROM public.repositories WHERE id = 994082 OR assignment_group_id = 994086")" 0

# 11.
eq "ready first: the repository is marked ready, and the archiving waits for it" \
  "$(first ready-first.a) $(last ready-first.a) $(waited ready-first) $(first ready-first.b) $(last ready-first.b)" \
  "ready true committed yes archived committed"
eq "ready first: the archiving then queues the removal of every collaborator" \
  "$(sql "SELECT count(*) > 0 FROM pgmq.q_async_calls WHERE message->>'method' = 'sync_repo_permissions' AND message->'args'->>'repo' = 'repository-3' AND message->'args'->'githubUsernames' = '[]'")" t
eq "ready second: it waits for the archiving, and does nothing" \
  "$(first ready-second.a) $(last ready-second.a) $(waited ready-second) $(first ready-second.b) $(last ready-second.b)" \
  "archived committed yes ready false committed"
eq "ready second: the repository stays unready" "$(sql "SELECT is_github_ready FROM public.repositories WHERE id = 994084")" f

# 12.
for join in accept:994091 approve:994092; do
  IFS=: read -r name group <<<"$join"
  eq "$name: a student joins a group while its review is edited" \
    "$(first "$name-graded.a") $(last "$name-graded.a") $(last "$name-graded.b")" "$name ok committed committed"
  eq "$name: the edit is in the recalculated review" "$(sql "SELECT $(left_by score "$group")")" t
done
eq "an accept that waited for the last member's departure is refused" \
  "$(first accept-late.a) $(last accept-late.a) $(waited accept-late) $(first accept-late.b)" "archived committed yes accept group_archived"
eq "nobody joined the archived group" \
  "$(sql "SELECT count(*) FROM public.assignment_groups_members WHERE assignment_group_id = 994093")" 0

# 13. 40P01 would be in the output of the session that lost.
[[ -z "$(grep -l 40P01 "$OUT"/*.a "$OUT"/*.b || true)" ]] || fail "deadlock: $(grep -h 40P01 "$OUT"/*.a "$OUT"/*.b)"
echo "PASS: no race ended in a deadlock"
eq "a rejection that overtakes an approval commits without waiting for it, and the approval sees it" \
  "$(last approve-overtaken.b) $(waited approve-overtaken) $(first approve-overtaken.a) $(last approve-overtaken.a) $(request 994101)" \
  "committed no approve join_request_not_pending committed rejected 0"
eq "approval first: the rejection waits, and changes nothing" \
  "$(first approve-first.a) $(last approve-first.a) $(waited approve-first) $(last approve-first.b) $(request 994102)" \
  "approve ok committed yes committed approved 1"
eq "rejection first: the approval waits, and lets nobody in" \
  "$(last reject-first.a) $(waited reject-first) $(first reject-first.b) $(last reject-first.b) $(request 994103)" \
  "committed yes approve join_request_not_pending committed rejected 0"
eq "a rejection that overtakes the last member's departure commits without waiting for it, and stays as history" \
  "$(last leave-overtaken.b) $(waited leave-overtaken) $(first leave-overtaken.a) $(last leave-overtaken.a) $(request 994104)" \
  "committed no archived committed rejected 0"
eq "departure first: the withdrawal waits, and finds the pending request gone" \
  "$(first leave-first.a) $(last leave-first.a) $(waited leave-first) $(last leave-first.b) $(request 994105)" \
  "archived committed yes committed gone 0"
eq "withdrawal first: the departure waits, and the archived group keeps the request" \
  "$(last withdraw-first.a) $(waited withdraw-first) $(first withdraw-first.b) $(last withdraw-first.b) $(request 994106)" \
  "committed yes archived committed withdrawn 0"
echo "assignment-group-archival-concurrency: all checks passed"
