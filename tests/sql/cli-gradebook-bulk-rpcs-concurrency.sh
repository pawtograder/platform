#!/usr/bin/env bash
# cli_bulk_update_gradebook_cells: ordering checks that need separate sessions and real commits.
# Run against a disposable, fully migrated Supabase database (never production):
#   DB_URL=postgresql://postgres:postgres@127.0.0.1:<port>/postgres tests/sql/cli-gradebook-bulk-rpcs-concurrency.sh
# Commits a small fixture in class 990201 and deletes it on exit. The class row itself stays (its
# default structures make it awkward to delete) and is reused by the next run.
#
#   1. A note-only patch that waits on a row lock keeps the score the other transaction committed.
#   2. A patch whose `expected` score is stale when it acquires the lock is a conflict, not a write.
#   3. commit -> concurrent edit -> replay of the same request id returns the stored result and
#      writes nothing.
#   4. A column turned calculated while the call waits is seen as calculated by both the
#      double-override check and the score routing (the call share-locks its target columns).
#   5. Two calls on different columns for the same student, one also changing `released`, both
#      complete: the calls take the student's recalculation locks in one order, so the release
#      trigger's public-row lock cannot interleave with the other call's private-row lock.
#   6. `recalc trigger` (enqueue_gradebook_row_recalculation_batch with the private row listed
#      before the public row) and a bulk call for the same student both complete: the helper
#      takes its locks in the same sorted order as the bulk call.
set -euo pipefail
: "${DB_URL:?set DB_URL to a disposable database}"

PSQL=(psql "$DB_URL" -X -q -v ON_ERROR_STOP=1 -t -A)
CLASS=990201
STU='00000000-0000-4000-8000-000000990211'
COL=990201
COL2=990202
REQ='33333333-3333-4333-8333-333333333333'
SVC="SET client_min_messages = error; SELECT set_config('request.jwt.claims', '{\"role\":\"service_role\"}', false) \\g /dev/null"

sql() { "${PSQL[@]}" -c "SET client_min_messages = error" -c "$1"; }
svc() { "${PSQL[@]}" <<<"$SVC
$1"; }
fail() { echo "FAIL: $*" >&2; exit 1; }

cleanup() {
  sql "DELETE FROM public.cli_gradebook_bulk_requests WHERE class_id = $CLASS;
       DELETE FROM public.gradebook_column_students WHERE class_id = $CLASS;
       DELETE FROM public.gradebook_row_recalc_state WHERE class_id = $CLASS;
       DELETE FROM public.gradebook_columns WHERE class_id = $CLASS;
       DELETE FROM public.user_roles WHERE class_id = $CLASS;
       DELETE FROM public.profiles WHERE class_id = $CLASS;
       DELETE FROM auth.users WHERE id = '00000000-0000-4000-8000-000000990201';" >/dev/null 2>&1 || echo "warning: fixture cleanup incomplete" >&2
}
TMPDIR_A=$(mktemp -d)
cleanup
trap 'cleanup; rm -rf "$TMPDIR_A"' EXIT

sql "
INSERT INTO public.classes (id, name, slug) VALUES ($CLASS, 'Bulk RPC concurrency', 'bulk-rpc-conc-$CLASS') ON CONFLICT (id) DO NOTHING;
INSERT INTO auth.users (id, email) VALUES ('00000000-0000-4000-8000-000000990201', 'bulk-conc@example.test');
INSERT INTO public.profiles (id, class_id, is_private_profile, name) VALUES
  ('$STU', $CLASS, true, 'priv'), ('00000000-0000-4000-8000-000000990221', $CLASS, false, 'pub');
INSERT INTO public.user_roles (user_id, class_id, role, private_profile_id, public_profile_id) VALUES
  ('00000000-0000-4000-8000-000000990201', $CLASS, 'student', '$STU', '00000000-0000-4000-8000-000000990221');
INSERT INTO public.gradebook_columns (id, class_id, gradebook_id, name, slug, max_score)
  SELECT $COL, $CLASS, gradebook_id, 'HW', 'bulk-conc-hw', 100 FROM public.classes WHERE id = $CLASS;
INSERT INTO public.gradebook_columns (id, class_id, gradebook_id, name, slug, max_score)
  SELECT $COL2, $CLASS, gradebook_id, 'HW 2', 'bulk-conc-hw2', 100 FROM public.classes WHERE id = $CLASS;
" >/dev/null

WHERE_CELL="WHERE gradebook_column_id = $COL AND student_id = '$STU' AND is_private"
CELL="FROM public.gradebook_column_students $WHERE_CELL"
set_score() { sql "UPDATE public.gradebook_column_students SET score = $1, score_override_note = NULL $WHERE_CELL" >/dev/null; }
bulk() { svc "SELECT public.cli_bulk_update_gradebook_cells($CLASS, '$1'::jsonb, false, ${2:-NULL});"; }

# Holds the cell's row lock for 2s, then commits score = 90.
hold_and_set_90() {
  "${PSQL[@]}" -c "BEGIN; UPDATE public.gradebook_column_students SET score = 90 $WHERE_CELL; SELECT pg_sleep(2); COMMIT;" >/dev/null
}

# 1. Lock wait + note-only patch.
set_score 70
hold_and_set_90 &
sleep 0.5
res=$(bulk "[{\"gradebook_column_id\":$COL,\"student_id\":\"$STU\",\"score_override_note\":\"late note\"}]")
wait
row=$(sql "SELECT score || '|' || coalesce(score_override_note, '') $CELL")
[[ "$row" == "90|late note" ]] || fail "note-only patch after lock wait left '$row' (result $res)"
echo "ok 1 - note-only patch kept the concurrently committed score ($row)"

# 2. Lock wait + stale expected.
set_score 70
hold_and_set_90 &
sleep 0.5
res=$(bulk "[{\"gradebook_column_id\":$COL,\"student_id\":\"$STU\",\"score\":80,\"expected\":{\"score\":70}}]")
wait
score=$(sql "SELECT score $CELL")
[[ "$score" == "90" ]] || fail "stale expected wrote score $score (result $res)"
[[ $(jq -r .conflicts <<<"$res") == 1 && $(jq -r .changed <<<"$res") == 0 ]] || fail "stale expected result $res"
echo "ok 2 - stale expected after lock wait reported as conflict, score stays $score"

# 3. commit -> concurrent edit -> replay.
set_score 70
res1=$(bulk "[{\"gradebook_column_id\":$COL,\"student_id\":\"$STU\",\"score\":80}]" "'$REQ'")
[[ $(jq -r .changed <<<"$res1") == 1 ]] || fail "first call result $res1"
set_score 95
res2=$(bulk "[{\"gradebook_column_id\":$COL,\"student_id\":\"$STU\",\"score\":80}]" "'$REQ'")
score=$(sql "SELECT score $CELL")
[[ "$score" == "95" ]] || fail "replay overwrote the newer edit: score $score"
[[ $(jq -c 'del(.replayed)' <<<"$res2") == "$(jq -c 'del(.replayed)' <<<"$res1")" && $(jq -r .replayed <<<"$res2") == true ]] \
  || fail "replay result differs: $res1 vs $res2"
echo "ok 3 - replay returned the original result ($(jq -c '{changed,enqueued,replayed}' <<<"$res2")) and kept score $score"

# 4. Column becomes calculated while the call waits on the column lock.
"${PSQL[@]}" -c "BEGIN; UPDATE public.gradebook_columns SET score_expression = '1' WHERE id = $COL; SELECT pg_sleep(2); COMMIT;" >/dev/null &
sleep 0.5
set +e
res=$(bulk "[{\"gradebook_column_id\":$COL,\"student_id\":\"$STU\",\"score\":null,\"score_override\":95,\"auto_route_score\":true}]" 2>&1)
rc=$?
set -e
wait
[[ $rc -ne 0 && "$res" == *"do not also set score_override"* ]] || fail "call did not see the column turn calculated (rc $rc: $res)"
sql "UPDATE public.gradebook_columns SET score_expression = NULL WHERE id = $COL" >/dev/null
echo "ok 4 - a column made calculated during the lock wait is rejected consistently"

# 5. Lock order between the release trigger and the batch enqueue. Session A holds the student's
#    public-row recalculation lock (as the release trigger does mid-call), then runs a release +
#    score call. Session B meanwhile runs a score-only call on another column for the same
#    student. Taken in different orders (B: private then public; A: public then private), the two
#    deadlock and PostgreSQL aborts one.
PUBKEY="hashtextextended($CLASS::text || ':' || (SELECT gradebook_id FROM public.classes WHERE id = $CLASS)::text || ':' || '$STU' || ':false', 42)::bigint"
sql "UPDATE public.gradebook_column_students SET released = false $WHERE_CELL" >/dev/null
(svc "BEGIN; SELECT pg_advisory_xact_lock($PUBKEY); SELECT pg_sleep(1.5);
      SELECT public.cli_bulk_update_gradebook_cells($CLASS, '[{\"gradebook_column_id\":$COL,\"student_id\":\"$STU\",\"score\":11,\"released\":true}]'::jsonb, false, NULL);
      SELECT pg_sleep(0.5); COMMIT;" >/dev/null 2>"$TMPDIR_A/a.err" && echo 0 >"$TMPDIR_A/a.rc" || echo 1 >"$TMPDIR_A/a.rc") &
sleep 0.5
set +e
resB=$(bulk "[{\"gradebook_column_id\":$COL2,\"student_id\":\"$STU\",\"score\":22}]" 2>&1)
rcB=$?
set -e
wait
rcA=$(cat "$TMPDIR_A/a.rc")
[[ $rcA -eq 0 && $rcB -eq 0 ]] || fail "concurrent release + score calls: A rc $rcA ($(cat "$TMPDIR_A/a.err")), B rc $rcB ($resB)"
got=$(sql "SELECT string_agg(gradebook_column_id || '=' || score, ',' ORDER BY gradebook_column_id) FROM public.gradebook_column_students WHERE student_id = '$STU' AND is_private AND gradebook_column_id IN ($COL, $COL2)")
[[ "$got" == "$COL=11,$COL2=22" ]] || fail "concurrent release + score calls wrote '$got'"
echo "ok 5 - release + score and score-only calls on one student both complete"

# 6. Session B holds the student's public-row lock (as a release trigger would) and then runs a
#    release + score bulk call. Session A meanwhile runs the enqueue that `recalc trigger` sends:
#    the private row, then the public row. Taken in input order, A holds the private lock and
#    waits for the public one while B waits for the private one.
ENQ_ROWS="ARRAY[jsonb_build_object('class_id', $CLASS, 'gradebook_id', (SELECT gradebook_id FROM public.classes WHERE id = $CLASS), 'student_id', '$STU', 'is_private', true),
                jsonb_build_object('class_id', $CLASS, 'gradebook_id', (SELECT gradebook_id FROM public.classes WHERE id = $CLASS), 'student_id', '$STU', 'is_private', false)]"
sql "DELETE FROM public.gradebook_row_recalc_state WHERE class_id = $CLASS" >/dev/null
(svc "BEGIN; SELECT pg_advisory_xact_lock($PUBKEY); SELECT pg_sleep(1.5);
      SELECT public.cli_bulk_update_gradebook_cells($CLASS, '[{\"gradebook_column_id\":$COL,\"student_id\":\"$STU\",\"score\":33,\"released\":false}]'::jsonb, false, NULL);
      SELECT pg_sleep(0.5); COMMIT;" >/dev/null 2>"$TMPDIR_A/b.err" && echo 0 >"$TMPDIR_A/b.rc" || echo 1 >"$TMPDIR_A/b.rc") &
sleep 0.5
set +e
resA=$(svc "SELECT public.enqueue_gradebook_row_recalculation_batch($ENQ_ROWS);" 2>&1)
rcA=$?
set -e
wait
rcB=$(cat "$TMPDIR_A/b.rc")
[[ $rcA -eq 0 && $rcB -eq 0 ]] || fail "recalc trigger vs bulk call: enqueue rc $rcA ($resA), bulk rc $rcB ($(cat "$TMPDIR_A/b.err"))"
[[ $(sql "SELECT score $CELL") == "33" ]] || fail "recalc trigger vs bulk call: bulk write missing"
echo "ok 6 - recalc trigger enqueue and a release + score bulk call on one student both complete"

