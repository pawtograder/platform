#!/usr/bin/env bash
#
# Executable PostgreSQL 16 concurrency & capacity proof harness for
# supabase/migrations/20261229120600_atomic_assignment_group_invitation_accept.sql.
#
# Usage:
#   tests/manual/assignment_group_capacity/run.sh
#
# Starts a throwaway postgres:16 container on 127.0.0.1:${HARNESS_PORT:-55441},
# loads stubs.sql, applies the migration verbatim inside --single-transaction,
# runs deterministic SQL cases (cases.sql), and then runs multi-session concurrency
# proofs covering:
#   C1: Concurrent invitation accept + join-request approval racing on the last seat
#       (both 2-way barrier race and 10-way burst for 3 seats)
#   C2: Concurrent invitation revoke during accept (both commit orderings)
#   C3: Concurrent approver leave during join-request approval (both commit orderings)
#   C4: Lock ordering with SELECT ... FROM assignments WHERE id = ... FOR UPDATE
#       (simulating delete_assignment_with_all_data, verifying FOR SHARE on assignments
#       is taken BEFORE assignment_groups FOR UPDATE — zero AB/BA deadlocks)
#   C5: Concurrent cross-group admission hitting unique_assignment_group_member inside
#       INSERT (both RPC directions), catching unique_violation cleanly
#
# Environment knobs (all optional):
#   HARNESS_IMAGE      Docker image (default: postgres:16)
#   HARNESS_PORT       Host port on 127.0.0.1 (default: 55441)
#   HARNESS_CONTAINER  Docker container name (default: pawtograder-group-capacity-harness-$$)
#   HARNESS_KEEP=1     Leave container running on exit for inspection (default: always removed)

set -euo pipefail
export LC_ALL=C

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO="$(cd "$HERE/../../.." && pwd)"
MIGRATION="$REPO/supabase/migrations/20261229120600_atomic_assignment_group_invitation_accept.sql"

IMAGE="${HARNESS_IMAGE:-postgres:16}"
PORT="${HARNESS_PORT:-55441}"
CONTAINER="${HARNESS_CONTAINER:-pawtograder-group-capacity-harness-$$}"
CREATED_CONTAINER_ID=""
WORK="$(mktemp -d -t group-capacity-harness-XXXXXX)"

cleanup() {
  local rc=$?
  if [[ -n "${CREATED_CONTAINER_ID:-}" ]]; then
    if [ "${HARNESS_KEEP:-0}" = "1" ]; then
      echo ">> HARNESS_KEEP=1: leaving container $CONTAINER ($CREATED_CONTAINER_ID) on 127.0.0.1:$PORT"
    else
      docker rm -f "$CREATED_CONTAINER_ID" >/dev/null 2>&1 || true
    fi
  fi
  rm -rf "$WORK"
  exit "$rc"
}

trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

[ -f "$MIGRATION" ] || { echo "!! migration not found: $MIGRATION" >&2; exit 2; }

export PGPASSWORD=postgres
psql_args=(-X -q -h 127.0.0.1 -p "$PORT" -U postgres -d postgres -v ON_ERROR_STOP=1)
run_sql() { psql "${psql_args[@]}" "$@"; }
scalar()  { psql "${psql_args[@]}" -At -c "$1"; }

fail() {
  echo "FAIL: $*" >&2
  exit 1
}

wait_for_marker() {
  local file="$1" marker="$2"
  for _ in $(seq 1 100); do
    if grep -qF "$marker" "$file" 2>/dev/null; then
      return 0
    fi
    sleep 0.05
  done
  echo "!! timed out waiting for marker '$marker' in $file; contents:" >&2
  cat "$file" >&2 || true
  return 1
}

wait_for_lock_wait() {
  local app="$1" expected_wait_event="${2:-}"
  for _ in $(seq 1 100); do
    local state
    state="$(scalar "SELECT coalesce(wait_event_type, '') || ':' || coalesce(wait_event, '') FROM pg_stat_activity WHERE application_name = '$app' AND state = 'active' LIMIT 1")"
    if [[ "$state" == Lock:* ]]; then
      if [ -z "$expected_wait_event" ] || [ "$state" = "Lock:$expected_wait_event" ]; then
        return 0
      fi
    fi
    sleep 0.05
  done
  echo "!! timed out waiting for session '$app' to block on Lock:${expected_wait_event:-*}" >&2
  scalar "SELECT pid, application_name, state, wait_event_type, wait_event, query FROM pg_stat_activity WHERE application_name = '$app'" >&2 || true
  return 1
}

# Start an interactive psql session backed by a FIFO.
# Sets global variables: SESS_PID_<name>, SESS_FD_<name>, SESS_OUT_<name>, SESS_ERR_<name>.
start_session() {
  local name="$1"
  local fifo="$WORK/${name}.fifo"
  local out="$WORK/${name}.out"
  local err="$WORK/${name}.err"
  mkfifo "$fifo"
  : > "$out"
  : > "$err"
  local fd
  exec {fd}<>"$fifo"
  PGAPPNAME="$name" psql "${psql_args[@]}" -At <&"$fd" >"$out" 2>"$err" &
  local pid=$!
  eval "SESS_PID_${name}=$pid"
  eval "SESS_FD_${name}=$fd"
  eval "SESS_OUT_${name}=$out"
  eval "SESS_ERR_${name}=$err"
}

send_session() {
  local name="$1" sql="$2"
  local fd
  eval "fd=\$SESS_FD_${name}"
  printf '%s\n' "$sql" >&"$fd"
}

close_session() {
  local name="$1"
  local fd pid err
  eval "fd=\$SESS_FD_${name}"
  eval "pid=\$SESS_PID_${name}"
  eval "err=\$SESS_ERR_${name}"
  printf '\\q\n' >&"$fd" || true
  eval "exec ${fd}>&-"
  if ! wait "$pid"; then
    echo "!! session '$name' exited non-zero; stderr:" >&2
    cat "$err" >&2 || true
    return 1
  fi
}

echo ">> Starting throwaway $IMAGE as $CONTAINER on 127.0.0.1:$PORT"
CREATED_CONTAINER_ID="$(docker run -d --rm \
  --name "$CONTAINER" \
  -e POSTGRES_PASSWORD=postgres \
  -p "127.0.0.1:$PORT:5432" \
  "$IMAGE")"

printf '>> Waiting for PostgreSQL 16'
ready=0
for _ in $(seq 1 120); do
  if psql "${psql_args[@]}" -At -c 'SELECT 1' >/dev/null 2>&1; then
    ready=1
    break
  fi
  printf '.'
  sleep 0.5
done
echo
[ "$ready" = "1" ] || { echo "!! postgres never came up" >&2; docker logs "$CONTAINER" | tail -40; exit 2; }

PG_VER="$(scalar "SHOW server_version;")"
echo ">> Connected to PostgreSQL $PG_VER"

echo ">> Loading stubs.sql"
run_sql -f "$HERE/stubs.sql"

echo ">> Applying migration verbatim under --single-transaction"
run_sql --single-transaction -f "$MIGRATION"

echo ">> Running deterministic SQL cases (cases.sql)"
psql -X -h 127.0.0.1 -p "$PORT" -U postgres -d postgres -v ON_ERROR_STOP=1 -f "$HERE/cases.sql" 2>&1 \
  | sed 's/^psql:.*NOTICE:  /  /'

# ------------------------------------------------------------------------------
# Helper to seed clean concurrency fixtures
# ------------------------------------------------------------------------------
seed_uuid() {
  printf '00000000-0000-0000-0001-%012d' "$1"
}

echo ">> Running multi-session concurrency proofs"

# ==============================================================================
# C1a: Concurrent invitation accept + join-request approval racing on last seat
# ==============================================================================
run_sql <<'SQL'
INSERT INTO public.classes (id) VALUES (1001);
INSERT INTO public.profiles (id) VALUES
  ('00000000-0000-0000-0001-000000000001'),
  ('00000000-0000-0000-0001-000000000002'),
  ('00000000-0000-0000-0001-000000000003');
INSERT INTO public.assignments (id, class_id, max_group_size) VALUES (1001, 1001, 2);
INSERT INTO public.assignment_groups (id, name, class_id, assignment_id) VALUES (1001, 'c1-group', 1001, 1001);
INSERT INTO public.assignment_groups_members (assignment_group_id, profile_id, class_id, assignment_id, added_by)
VALUES (1001, '00000000-0000-0000-0001-000000000001', 1001, 1001, '00000000-0000-0000-0001-000000000001');
INSERT INTO public.assignment_group_invitations (id, assignment_group_id, inviter, invitee, class_id)
VALUES (1001, 1001, '00000000-0000-0000-0001-000000000001', '00000000-0000-0000-0001-000000000002', 1001);
INSERT INTO public.assignment_group_join_request (id, assignment_group_id, profile_id, class_id, assignment_id, status)
VALUES (1001, 1001, '00000000-0000-0000-0001-000000000003', 1001, 1001, 'pending');
SQL

start_session c1_gate
send_session c1_gate "BEGIN; SELECT 1 FROM public.assignment_groups WHERE id = 1001 FOR UPDATE; SELECT 'GATE_HELD';"
wait_for_marker "$SESS_OUT_c1_gate" "GATE_HELD"

PGAPPNAME=c1_accept psql "${psql_args[@]}" -At -c \
  "SELECT public.accept_assignment_group_invitation(1001, '00000000-0000-0000-0001-000000000002');" \
  >"$WORK/c1_accept.out" 2>"$WORK/c1_accept.err" &
pid_accept=$!

PGAPPNAME=c1_approve psql "${psql_args[@]}" -At -c \
  "SELECT public.approve_assignment_group_join_request(1001, 1001, '00000000-0000-0000-0001-000000000001');" \
  >"$WORK/c1_approve.out" 2>"$WORK/c1_approve.err" &
pid_approve=$!

wait_for_lock_wait c1_accept
wait_for_lock_wait c1_approve

send_session c1_gate "COMMIT;"
close_session c1_gate
wait "$pid_accept" "$pid_approve"

res_accept="$(cat "$WORK/c1_accept.out")"
res_approve="$(cat "$WORK/c1_approve.out")"
c1_count="$(scalar "SELECT count(*) FROM public.assignment_groups_members WHERE assignment_group_id = 1001;")"
[ "$c1_count" = "2" ] || fail "C1a expected exactly 2 members, got $c1_count (accept=$res_accept approve=$res_approve)"

c1_ok="$(scalar "SELECT coalesce(('$res_accept'::jsonb->>'ok') = 'true', false)::int + coalesce(('$res_approve'::jsonb->>'ok') = 'true', false)::int;")"
c1_full="$(scalar "SELECT coalesce(('$res_accept'::jsonb->>'error') = 'group_full', false)::int + coalesce(('$res_approve'::jsonb->>'error') = 'group_full', false)::int;")"
[ "$c1_ok" = "1" ] && [ "$c1_full" = "1" ] || fail "C1a expected 1 ok + 1 group_full, got accept=$res_accept approve=$res_approve"
echo "  PASS [C1a]: Concurrent accept + approve on last seat (1 admitted, 1 group_full, members=$c1_count/2)"

# ==============================================================================
# C1b: 10-way concurrent burst (5 accepts + 5 approvals) racing for 3 seats
# ==============================================================================
run_sql <<'SQL'
INSERT INTO public.classes (id) VALUES (1002);
INSERT INTO public.profiles (id)
SELECT ('00000000-0000-0000-0002-' || lpad(i::text, 12, '0'))::uuid
FROM generate_series(0, 10) AS i;
INSERT INTO public.assignments (id, class_id, max_group_size) VALUES (1002, 1002, 4);
INSERT INTO public.assignment_groups (id, name, class_id, assignment_id) VALUES (1002, 'c1-burst', 1002, 1002);
INSERT INTO public.assignment_groups_members (assignment_group_id, profile_id, class_id, assignment_id, added_by)
VALUES (1002, '00000000-0000-0000-0002-000000000000', 1002, 1002, '00000000-0000-0000-0002-000000000000');
INSERT INTO public.assignment_group_invitations (id, assignment_group_id, inviter, invitee, class_id)
SELECT 2000 + i, 1002, '00000000-0000-0000-0002-000000000000',
       ('00000000-0000-0000-0002-' || lpad(i::text, 12, '0'))::uuid, 1002
FROM generate_series(1, 5) AS i;
INSERT INTO public.assignment_group_join_request (id, assignment_group_id, profile_id, class_id, assignment_id, status)
SELECT 2000 + i, 1002, ('00000000-0000-0000-0002-' || lpad(i::text, 12, '0'))::uuid, 1002, 1002, 'pending'
FROM generate_series(6, 10) AS i;
SQL

start_session c1b_gate
send_session c1b_gate "BEGIN; SELECT 1 FROM public.assignment_groups WHERE id = 1002 FOR UPDATE; SELECT 'GATE_HELD';"
wait_for_marker "$SESS_OUT_c1b_gate" "GATE_HELD"

burst_pids=()
for i in 1 2 3 4 5; do
  u="$(printf '00000000-0000-0000-0002-%012d' "$i")"
  PGAPPNAME="c1b_w${i}" psql "${psql_args[@]}" -At -c \
    "SELECT public.accept_assignment_group_invitation($((2000 + i)), '$u');" \
    >"$WORK/c1b_${i}.out" 2>"$WORK/c1b_${i}.err" &
  burst_pids+=($!)
done
for i in 6 7 8 9 10; do
  PGAPPNAME="c1b_w${i}" psql "${psql_args[@]}" -At -c \
    "SELECT public.approve_assignment_group_join_request($((2000 + i)), 1002, '00000000-0000-0000-0002-000000000000');" \
    >"$WORK/c1b_${i}.out" 2>"$WORK/c1b_${i}.err" &
  burst_pids+=($!)
done
for i in $(seq 1 10); do
  wait_for_lock_wait "c1b_w${i}"
done

send_session c1b_gate "COMMIT;"
close_session c1b_gate
for p in "${burst_pids[@]}"; do wait "$p"; done

ok_cnt=0
full_cnt=0
for i in $(seq 1 10); do
  r="$(cat "$WORK/c1b_${i}.out")"
  if [[ "$r" == *'"ok": true'* ]]; then
    ok_cnt=$((ok_cnt + 1))
  elif [[ "$r" == *'"error": "group_full"'* ]]; then
    full_cnt=$((full_cnt + 1))
  else
    fail "C1b unexpected result for worker $i: $r"
  fi
done
c1b_count="$(scalar "SELECT count(*) FROM public.assignment_groups_members WHERE assignment_group_id = 1002;")"
[ "$ok_cnt" = "3" ] && [ "$full_cnt" = "7" ] && [ "$c1b_count" = "4" ] \
  || fail "C1b expected ok=3 full=7 members=4, got ok=$ok_cnt full=$full_cnt members=$c1b_count"
echo "  PASS [C1b]: 10-way concurrent accept+approve burst for 3 seats (ok=3, group_full=7, members=4/4)"

# ==============================================================================
# C2: Concurrent invitation revoke during accept (both commit orderings)
# ==============================================================================
run_sql <<'SQL'
INSERT INTO public.classes (id) VALUES (1003);
INSERT INTO public.profiles (id) VALUES
  ('00000000-0000-0000-0003-000000000001'),
  ('00000000-0000-0000-0003-000000000002'),
  ('00000000-0000-0000-0003-000000000003');
INSERT INTO public.assignments (id, class_id, max_group_size) VALUES (1003, 1003, 5);
INSERT INTO public.assignment_groups (id, name, class_id, assignment_id) VALUES (1003, 'c2-group', 1003, 1003);
INSERT INTO public.assignment_groups_members (assignment_group_id, profile_id, class_id, assignment_id, added_by)
VALUES (1003, '00000000-0000-0000-0003-000000000001', 1003, 1003, '00000000-0000-0000-0003-000000000001');
INSERT INTO public.assignment_group_invitations (id, assignment_group_id, inviter, invitee, class_id) VALUES
  (3001, 1003, '00000000-0000-0000-0003-000000000001', '00000000-0000-0000-0003-000000000002', 1003),
  (3002, 1003, '00000000-0000-0000-0003-000000000001', '00000000-0000-0000-0003-000000000003', 1003);
SQL

# C2a: Revoke commits while accept is queued on assignment_groups lock -> invitation_not_found.
start_session c2a_gate
send_session c2a_gate "BEGIN; SELECT 1 FROM public.assignment_groups WHERE id = 1003 FOR UPDATE; SELECT 'GATE_HELD';"
wait_for_marker "$SESS_OUT_c2a_gate" "GATE_HELD"

PGAPPNAME=c2a_accept psql "${psql_args[@]}" -At -c \
  "SELECT public.accept_assignment_group_invitation(3001, '00000000-0000-0000-0003-000000000002');" \
  >"$WORK/c2a_accept.out" 2>"$WORK/c2a_accept.err" &
pid_c2a=$!
wait_for_lock_wait c2a_accept

run_sql -c "DELETE FROM public.assignment_group_invitations WHERE id = 3001;"
send_session c2a_gate "COMMIT;"
close_session c2a_gate
wait "$pid_c2a"

res_c2a="$(cat "$WORK/c2a_accept.out")"
c2a_in="$(scalar "SELECT count(*) FROM public.assignment_groups_members WHERE assignment_group_id = 1003 AND profile_id = '00000000-0000-0000-0003-000000000002';")"
[[ "$res_c2a" == *'"error": "invitation_not_found"'* ]] && [ "$c2a_in" = "0" ] \
  || fail "C2a expected invitation_not_found and 0 membership, got res=$res_c2a in=$c2a_in"

# C2b: Accept locks invitation row first; concurrent revoke blocks on invitation row then sees 0 rows.
start_session c2b_accept
send_session c2b_accept "BEGIN; SELECT public.accept_assignment_group_invitation(3002, '00000000-0000-0000-0003-000000000003'); SELECT 'ACCEPT_DONE';"
wait_for_marker "$SESS_OUT_c2b_accept" "ACCEPT_DONE"

PGAPPNAME=c2b_revoke psql "${psql_args[@]}" -At -c \
  "WITH d AS (DELETE FROM public.assignment_group_invitations WHERE id = 3002 RETURNING id) SELECT count(*) FROM d;" \
  >"$WORK/c2b_revoke.out" 2>"$WORK/c2b_revoke.err" &
pid_c2b=$!
wait_for_lock_wait c2b_revoke

send_session c2b_accept "COMMIT;"
close_session c2b_accept
wait "$pid_c2b"

c2b_deleted="$(cat "$WORK/c2b_revoke.out")"
c2b_in="$(scalar "SELECT count(*) FROM public.assignment_groups_members WHERE assignment_group_id = 1003 AND profile_id = '00000000-0000-0000-0003-000000000003';")"
[ "$c2b_deleted" = "0" ] && [ "$c2b_in" = "1" ] \
  || fail "C2b expected revoke deleted=0 and member added=1, got deleted=$c2b_deleted in=$c2b_in"
echo "  PASS [C2]: Concurrent invitation revoke during accept (both orderings serialized cleanly)"

# ==============================================================================
# C3: Concurrent approver leave during join-request approval (both orderings)
# ==============================================================================
run_sql <<'SQL'
INSERT INTO public.classes (id) VALUES (1004);
INSERT INTO public.profiles (id) VALUES
  ('00000000-0000-0000-0004-000000000001'),
  ('00000000-0000-0000-0004-000000000002'),
  ('00000000-0000-0000-0004-000000000003'),
  ('00000000-0000-0000-0004-000000000004');
INSERT INTO public.assignments (id, class_id, max_group_size) VALUES (1004, 1004, 5);
INSERT INTO public.assignment_groups (id, name, class_id, assignment_id) VALUES (1004, 'c3-group', 1004, 1004);
INSERT INTO public.assignment_groups_members (assignment_group_id, profile_id, class_id, assignment_id, added_by) VALUES
  (1004, '00000000-0000-0000-0004-000000000001', 1004, 1004, '00000000-0000-0000-0004-000000000001'),
  (1004, '00000000-0000-0000-0004-000000000002', 1004, 1004, '00000000-0000-0000-0004-000000000001');
INSERT INTO public.assignment_group_join_request (id, assignment_group_id, profile_id, class_id, assignment_id, status) VALUES
  (4001, 1004, '00000000-0000-0000-0004-000000000003', 1004, 1004, 'pending'),
  (4002, 1004, '00000000-0000-0000-0004-000000000004', 1004, 1004, 'pending');
SQL

# C3a: Approver leaves while approval is blocked on assignment_groups lock.
start_session c3a_gate
send_session c3a_gate "BEGIN; SELECT 1 FROM public.assignment_groups WHERE id = 1004 FOR UPDATE; SELECT 'GATE_HELD';"
wait_for_marker "$SESS_OUT_c3a_gate" "GATE_HELD"

PGAPPNAME=c3a_approve psql "${psql_args[@]}" -At -c \
  "SELECT public.approve_assignment_group_join_request(4001, 1004, '00000000-0000-0000-0004-000000000001');" \
  >"$WORK/c3a_approve.out" 2>"$WORK/c3a_approve.err" &
pid_c3a=$!
wait_for_lock_wait c3a_approve

run_sql -c "DELETE FROM public.assignment_groups_members WHERE assignment_group_id = 1004 AND profile_id = '00000000-0000-0000-0004-000000000001';"
send_session c3a_gate "COMMIT;"
close_session c3a_gate
wait "$pid_c3a"

res_c3a="$(cat "$WORK/c3a_approve.out")"
c3a_status="$(scalar "SELECT status FROM public.assignment_group_join_request WHERE id = 4001;")"
[[ "$res_c3a" == *'"error": "not_group_member"'* ]] && [ "$c3a_status" = "pending" ] \
  || fail "C3a expected not_group_member and status=pending, got res=$res_c3a status=$c3a_status"

# C3b: Approver holds uncommitted DELETE on their membership row while approval acquires
# assignment_groups FOR UPDATE + join_request FOR UPDATE and then blocks on FOR KEY SHARE of
# approver's membership row -> approver commits -> approval returns not_group_member (no deadlock).
start_session c3b_leave
send_session c3b_leave "BEGIN; DELETE FROM public.assignment_groups_members WHERE assignment_group_id = 1004 AND profile_id = '00000000-0000-0000-0004-000000000002'; SELECT 'LEAVE_HELD';"
wait_for_marker "$SESS_OUT_c3b_leave" "LEAVE_HELD"

PGAPPNAME=c3b_approve psql "${psql_args[@]}" -At -c \
  "SELECT public.approve_assignment_group_join_request(4002, 1004, '00000000-0000-0000-0004-000000000002');" \
  >"$WORK/c3b_approve.out" 2>"$WORK/c3b_approve.err" &
pid_c3b=$!
wait_for_lock_wait c3b_approve

send_session c3b_leave "COMMIT;"
close_session c3b_leave
wait "$pid_c3b"

res_c3b="$(cat "$WORK/c3b_approve.out")"
c3b_status="$(scalar "SELECT status FROM public.assignment_group_join_request WHERE id = 4002;")"
[[ "$res_c3b" == *'"error": "not_group_member"'* ]] && [ "$c3b_status" = "pending" ] \
  || fail "C3b expected not_group_member and status=pending, got res=$res_c3b status=$c3b_status"
echo "  PASS [C3]: Concurrent approver leave during approval (both orderings -> not_group_member, no deadlock)"

# ==============================================================================
# C4: Lock ordering with SELECT ... FROM assignments WHERE id = ... FOR UPDATE
#     (simulating delete_assignment_with_all_data) — proves NO AB/BA deadlock!
# ==============================================================================
run_sql <<'SQL'
INSERT INTO public.classes (id) VALUES (1005);
INSERT INTO public.profiles (id) VALUES
  ('00000000-0000-0000-0005-000000000001'),
  ('00000000-0000-0000-0005-000000000002'),
  ('00000000-0000-0000-0005-000000000003');
-- Assignment 1005 (C4a: deleter holds assignments FOR UPDATE first)
INSERT INTO public.assignments (id, class_id, max_group_size) VALUES (1005, 1005, 5);
INSERT INTO public.assignment_groups (id, name, class_id, assignment_id) VALUES (1005, 'c4a-group', 1005, 1005);
INSERT INTO public.assignment_groups_members (assignment_group_id, profile_id, class_id, assignment_id, added_by)
VALUES (1005, '00000000-0000-0000-0005-000000000001', 1005, 1005, '00000000-0000-0000-0005-000000000001');
INSERT INTO public.assignment_group_invitations (id, assignment_group_id, inviter, invitee, class_id)
VALUES (5001, 1005, '00000000-0000-0000-0005-000000000001', '00000000-0000-0000-0005-000000000002', 1005);
INSERT INTO public.assignment_group_join_request (id, assignment_group_id, profile_id, class_id, assignment_id, status)
VALUES (5001, 1005, '00000000-0000-0000-0005-000000000003', 1005, 1005, 'pending');

-- Assignment 1006 (C4b: accept holds locks first, deleter arrives)
INSERT INTO public.assignments (id, class_id, max_group_size) VALUES (1006, 1005, 5);
INSERT INTO public.assignment_groups (id, name, class_id, assignment_id) VALUES (1006, 'c4b-group', 1005, 1006);
INSERT INTO public.assignment_groups_members (assignment_group_id, profile_id, class_id, assignment_id, added_by)
VALUES (1006, '00000000-0000-0000-0005-000000000001', 1005, 1006, '00000000-0000-0000-0005-000000000001');
INSERT INTO public.assignment_group_invitations (id, assignment_group_id, inviter, invitee, class_id)
VALUES (5002, 1006, '00000000-0000-0000-0005-000000000001', '00000000-0000-0000-0005-000000000002', 1005);

-- Assignment 1007 (C4c: approve holds locks first, deleter arrives)
INSERT INTO public.assignments (id, class_id, max_group_size) VALUES (1007, 1005, 5);
INSERT INTO public.assignment_groups (id, name, class_id, assignment_id) VALUES (1007, 'c4c-group', 1005, 1007);
INSERT INTO public.assignment_groups_members (assignment_group_id, profile_id, class_id, assignment_id, added_by)
VALUES (1007, '00000000-0000-0000-0005-000000000001', 1005, 1007, '00000000-0000-0000-0005-000000000001');
INSERT INTO public.assignment_group_join_request (id, assignment_group_id, profile_id, class_id, assignment_id, status)
VALUES (5003, 1007, '00000000-0000-0000-0005-000000000003', 1005, 1007, 'pending');
SQL

# C4a: Deleter locks assignments FOR UPDATE first. Both RPCs must block on assignments FOR SHARE
# BEFORE acquiring ANY RowShareLock/RowExclusiveLock/tuple lock on assignment_groups.
start_session c4a_del
send_session c4a_del "BEGIN; SELECT id FROM public.assignments WHERE id = 1005 FOR UPDATE; SELECT 'DEL_LOCKED';"
wait_for_marker "$SESS_OUT_c4a_del" "DEL_LOCKED"

PGAPPNAME=c4a_accept psql "${psql_args[@]}" -At -c \
  "SELECT public.accept_assignment_group_invitation(5001, '00000000-0000-0000-0005-000000000002');" \
  >"$WORK/c4a_accept.out" 2>"$WORK/c4a_accept.err" &
pid_c4a_acc=$!

PGAPPNAME=c4a_approve psql "${psql_args[@]}" -At -c \
  "SELECT public.approve_assignment_group_join_request(5001, 1005, '00000000-0000-0000-0005-000000000001');" \
  >"$WORK/c4a_approve.out" 2>"$WORK/c4a_approve.err" &
pid_c4a_app=$!

wait_for_lock_wait c4a_accept
wait_for_lock_wait c4a_approve

# Directly inspect pg_locks: neither RPC may hold a row lock (RowShareLock) on assignment_groups
# while blocked on assignments FOR SHARE!
group_locks_held="$(scalar "
  SELECT count(*)
  FROM pg_locks l
  JOIN pg_stat_activity a ON a.pid = l.pid
  WHERE a.application_name IN ('c4a_accept', 'c4a_approve')
    AND l.relation = 'public.assignment_groups'::regclass
    AND l.mode IN ('RowShareLock', 'RowExclusiveLock')
    AND l.granted;
")"
[ "$group_locks_held" = "0" ] || fail "C4a lock-order violation: RPC held row-level lock on assignment_groups before acquiring assignments FOR SHARE (count=$group_locks_held)"

# Execute delete_assignment_with_all_data deletion sequence without blocking on assignment_groups.
send_session c4a_del "
  DELETE FROM public.assignment_groups_members WHERE assignment_id = 1005;
  DELETE FROM public.assignment_group_invitations WHERE assignment_group_id = 1005;
  DELETE FROM public.assignment_group_join_request WHERE assignment_id = 1005;
  DELETE FROM public.assignment_groups WHERE assignment_id = 1005;
  DELETE FROM public.assignments WHERE id = 1005;
  COMMIT;
"
close_session c4a_del
wait "$pid_c4a_acc" "$pid_c4a_app"

res_c4a_acc="$(cat "$WORK/c4a_accept.out")"
res_c4a_app="$(cat "$WORK/c4a_approve.out")"
[[ "$res_c4a_acc" == *'"error": "invitation_not_found"'* ]] \
  || fail "C4a accept expected invitation_not_found after delete, got $res_c4a_acc"
[[ "$res_c4a_app" == *'"error": "join_request_not_found"'* ]] \
  || fail "C4a approve expected join_request_not_found after delete, got $res_c4a_app"

# C4b: Accept holds assignments FOR SHARE + assignment_groups FOR UPDATE -> deleter waits cleanly on assignments.
start_session c4b_accept
send_session c4b_accept "BEGIN; SELECT public.accept_assignment_group_invitation(5002, '00000000-0000-0000-0005-000000000002'); SELECT 'ACC_HELD';"
wait_for_marker "$SESS_OUT_c4b_accept" "ACC_HELD"

PGAPPNAME=c4b_del psql "${psql_args[@]}" -At -c "
  BEGIN;
  SELECT id FROM public.assignments WHERE id = 1006 FOR UPDATE;
  DELETE FROM public.assignment_groups_members WHERE assignment_id = 1006;
  DELETE FROM public.assignment_group_invitations WHERE assignment_group_id = 1006;
  DELETE FROM public.assignment_groups WHERE assignment_id = 1006;
  DELETE FROM public.assignments WHERE id = 1006;
  COMMIT;
" >"$WORK/c4b_del.out" 2>"$WORK/c4b_del.err" &
pid_c4b_del=$!
wait_for_lock_wait c4b_del

send_session c4b_accept "COMMIT;"
close_session c4b_accept
wait "$pid_c4b_del"

# C4c: Approve holds assignments FOR SHARE + assignment_groups FOR UPDATE -> deleter waits cleanly on assignments.
start_session c4c_approve
send_session c4c_approve "BEGIN; SELECT public.approve_assignment_group_join_request(5003, 1005, '00000000-0000-0000-0005-000000000001'); SELECT 'APP_HELD';"
wait_for_marker "$SESS_OUT_c4c_approve" "APP_HELD"

PGAPPNAME=c4c_del psql "${psql_args[@]}" -At -c "
  BEGIN;
  SELECT id FROM public.assignments WHERE id = 1007 FOR UPDATE;
  DELETE FROM public.assignment_groups_members WHERE assignment_id = 1007;
  DELETE FROM public.assignment_group_join_request WHERE assignment_id = 1007;
  DELETE FROM public.assignment_groups WHERE assignment_id = 1007;
  DELETE FROM public.assignments WHERE id = 1007;
  COMMIT;
" >"$WORK/c4c_del.out" 2>"$WORK/c4c_del.err" &
pid_c4c_del=$!
wait_for_lock_wait c4c_del

send_session c4c_approve "COMMIT;"
close_session c4c_approve
wait "$pid_c4c_del"

c4_left="$(scalar "SELECT count(*) FROM public.assignments WHERE id IN (1005, 1006, 1007);")"
[ "$c4_left" = "0" ] || fail "C4 expected all 3 assignments deleted cleanly, remaining=$c4_left"
echo "  PASS [C4]: Lock ordering verified (assignments FOR SHARE before assignment_groups FOR UPDATE; zero AB/BA deadlocks)"

# ==============================================================================
# C5: Concurrent cross-group admission hitting unique_assignment_group_member
#     inside INSERT (both RPC directions) -> clean already_in_assignment_group
# ==============================================================================
run_sql <<'SQL'
INSERT INTO public.classes (id) VALUES (1008);
INSERT INTO public.profiles (id) VALUES
  ('00000000-0000-0000-0008-000000000001'),
  ('00000000-0000-0000-0008-000000000002'),
  ('00000000-0000-0000-0008-000000000003'),
  ('00000000-0000-0000-0008-000000000004');
INSERT INTO public.assignments (id, class_id, max_group_size) VALUES (1008, 1008, 5);
INSERT INTO public.assignment_groups (id, name, class_id, assignment_id) VALUES
  (10081, 'c5-g1', 1008, 1008),
  (10082, 'c5-g2', 1008, 1008);
INSERT INTO public.assignment_groups_members (assignment_group_id, profile_id, class_id, assignment_id, added_by) VALUES
  (10081, '00000000-0000-0000-0008-000000000001', 1008, 1008, '00000000-0000-0000-0008-000000000001'),
  (10082, '00000000-0000-0000-0008-000000000002', 1008, 1008, '00000000-0000-0000-0008-000000000002');
-- Student 3 races into g1 (invite 8001) vs g2 (join request 8001)
INSERT INTO public.assignment_group_invitations (id, assignment_group_id, inviter, invitee, class_id)
VALUES (8001, 10081, '00000000-0000-0000-0008-000000000001', '00000000-0000-0000-0008-000000000003', 1008);
INSERT INTO public.assignment_group_join_request (id, assignment_group_id, profile_id, class_id, assignment_id, status)
VALUES (8001, 10082, '00000000-0000-0000-0008-000000000003', 1008, 1008, 'pending');
-- Student 4 races into g2 (join request 8002) vs g1 (invite 8002)
INSERT INTO public.assignment_group_invitations (id, assignment_group_id, inviter, invitee, class_id)
VALUES (8002, 10081, '00000000-0000-0000-0008-000000000001', '00000000-0000-0000-0008-000000000004', 1008);
INSERT INTO public.assignment_group_join_request (id, assignment_group_id, profile_id, class_id, assignment_id, status)
VALUES (8002, 10082, '00000000-0000-0000-0008-000000000004', 1008, 1008, 'pending');
SQL

# C5a: accept on g1 inserts uncommitted; approve on g2 passes EXISTS + capacity and blocks
# inside INSERT on transactionid (unique index conflict) -> accept commits -> approve catches
# unique_violation and returns already_in_assignment_group.
start_session c5a_acc
send_session c5a_acc "BEGIN; SELECT public.accept_assignment_group_invitation(8001, '00000000-0000-0000-0008-000000000003'); SELECT 'C5A_INSERTED';"
wait_for_marker "$SESS_OUT_c5a_acc" "C5A_INSERTED"

PGAPPNAME=c5a_app psql "${psql_args[@]}" -At -c \
  "SELECT public.approve_assignment_group_join_request(8001, 1008, '00000000-0000-0000-0008-000000000002');" \
  >"$WORK/c5a_app.out" 2>"$WORK/c5a_app.err" &
pid_c5a=$!
wait_for_lock_wait c5a_app transactionid

send_session c5a_acc "COMMIT;"
close_session c5a_acc
wait "$pid_c5a"

res_c5a_app="$(cat "$WORK/c5a_app.out")"
c5a_req_status="$(scalar "SELECT status FROM public.assignment_group_join_request WHERE id = 8001;")"
c5a_grp="$(scalar "SELECT assignment_group_id FROM public.assignment_groups_members WHERE assignment_id = 1008 AND profile_id = '00000000-0000-0000-0008-000000000003';")"
[[ "$res_c5a_app" == *'"error": "already_in_assignment_group"'* ]] && [ "$c5a_req_status" = "pending" ] && [ "$c5a_grp" = "10081" ] \
  || fail "C5a expected already_in_assignment_group + pending + group 10081, got res=$res_c5a_app status=$c5a_req_status grp=$c5a_grp"

# C5b: approve on g2 inserts uncommitted; accept on g1 passes EXISTS + capacity and blocks
# inside INSERT on transactionid -> approve commits -> accept catches unique_violation and
# returns already_in_assignment_group (leaving invitation intact).
start_session c5b_app
send_session c5b_app "BEGIN; SELECT public.approve_assignment_group_join_request(8002, 1008, '00000000-0000-0000-0008-000000000002'); SELECT 'C5B_INSERTED';"
wait_for_marker "$SESS_OUT_c5b_app" "C5B_INSERTED"

PGAPPNAME=c5b_acc psql "${psql_args[@]}" -At -c \
  "SELECT public.accept_assignment_group_invitation(8002, '00000000-0000-0000-0008-000000000004');" \
  >"$WORK/c5b_acc.out" 2>"$WORK/c5b_acc.err" &
pid_c5b=$!
wait_for_lock_wait c5b_acc transactionid

send_session c5b_app "COMMIT;"
close_session c5b_app
wait "$pid_c5b"

res_c5b_acc="$(cat "$WORK/c5b_acc.out")"
c5b_inv_exists="$(scalar "SELECT count(*) FROM public.assignment_group_invitations WHERE id = 8002;")"
c5b_grp="$(scalar "SELECT assignment_group_id FROM public.assignment_groups_members WHERE assignment_id = 1008 AND profile_id = '00000000-0000-0000-0008-000000000004';")"
[[ "$res_c5b_acc" == *'"error": "already_in_assignment_group"'* ]] && [ "$c5b_inv_exists" = "1" ] && [ "$c5b_grp" = "10082" ] \
  || fail "C5b expected already_in_assignment_group + inv intact + group 10082, got res=$res_c5b_acc inv=$c5b_inv_exists grp=$c5b_grp"
echo "  PASS [C5]: Concurrent cross-group admission caught unique_violation cleanly in both RPCs"

echo ">> ALL CHECKS PASSED"
