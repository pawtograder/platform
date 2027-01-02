#!/usr/bin/env bash
#
# The git worker (supabase/functions/handout-sync-worker/main.ts) for local development and CI.
#
#   npm run worker:git              # Deno on this machine, in the foreground
#   npm run worker:git -- --start   # the production image, in the background; waits for /healthz
#   npm run worker:git -- --stop    # stop and remove that container
#
# It takes whatever is queued in handout_sync and repository_seed on that Supabase, leftover test rows included.
#
# The worker needs git 2.43 or later and exits at startup with an older one. --start brings its own.
#
# Settings come from .env.local (GIT_WORKER_ENV_FILE to use another file). SUPABASE_URL, and FORGEJO_URL or
# FORGEJO_INTERNAL_URL if set, also decide which hosts the worker may connect to; a variable set in the
# shell wins over the file. The production flags live in charts/pawtograder/images/handout-sync-worker/
# Dockerfile and in the chart, which this script doesn't touch.

set -euo pipefail

REPO="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
ENV_FILE="${GIT_WORKER_ENV_FILE:-$REPO/.env.local}"
CONTAINER="${GIT_WORKER_CONTAINER:-pawtograder-git-worker}"
IMAGE="${GIT_WORKER_IMAGE:-pawtograder-git-worker:local}"
METRICS_PORT="${HANDOUT_SYNC_METRICS_PORT:-9464}"
CONCURRENCY="${HANDOUT_SYNC_CONCURRENCY:-1}"

die() { echo "[git-worker] ERROR: $*" >&2; exit 1; }

setting() {
  local v="${!1:-}"
  [ -n "$v" ] || v="$(sed -n "s/^$1=//p" "$ENV_FILE" | tail -n 1 | tr -d "\"'\r")"
  printf '%s' "$v"
}

# http(s)://host[:port][/path] -> host:port
host_port() {
  local rest="${1#*://}" port=80
  rest="${rest%%/*}"
  case "$1" in https://*) port=443 ;; esac
  case "$rest" in *:*) printf '%s' "$rest" ;; *) printf '%s:%s' "$rest" "$port" ;; esac
}

allow_net() {
  local supabase forgejo hosts
  supabase="$(setting SUPABASE_URL)"
  [ -n "$supabase" ] || die "SUPABASE_URL is not set in $ENV_FILE"
  hosts="$(host_port "$supabase"),api.github.com:443,0.0.0.0:$METRICS_PORT"
  forgejo="$(setting FORGEJO_INTERNAL_URL)"
  [ -n "$forgejo" ] || forgejo="$(setting FORGEJO_URL)"
  [ -z "$forgejo" ] || hosts+=",$(host_port "$forgejo")"
  printf '%s' "$hosts"
}

run_on_host() {
  local net work
  command -v deno >/dev/null || die "deno is not installed; use --start to run the worker's image instead"
  net="$(allow_net)"
  work="${HANDOUT_SYNC_WORK_DIR:-${TMPDIR:-/tmp}/pawtograder-git-worker}"
  mkdir -p "$work"
  export HANDOUT_SYNC_WORK_DIR="$work" HANDOUT_SYNC_METRICS_PORT="$METRICS_PORT" HANDOUT_SYNC_CONCURRENCY="$CONCURRENCY"
  # --allow-run without a list, as in the image: the worker signals git's process group, which needs it.
  exec deno run --no-lock --no-prompt --env-file="$ENV_FILE" \
    --allow-env --allow-run --allow-sys=hostname,osRelease "--allow-net=$net" \
    "--allow-read=$REPO/supabase/functions,$work,/tmp" "--allow-write=$work,/tmp" \
    "$REPO/supabase/functions/handout-sync-worker/main.ts"
}

start_container() {
  local net i
  net="$(allow_net)"
  docker build --network host -t "$IMAGE" -f "$REPO/charts/pawtograder/images/handout-sync-worker/Dockerfile" "$REPO"
  docker rm -f "$CONTAINER" >/dev/null 2>&1 || true
  # Host networking, so the file's 127.0.0.1 URLs work. This user, so the file can stay private. Otherwise
  # confined like the pod: read-only root, no capabilities, /work and /tmp the only writable paths.
  docker run -d --name "$CONTAINER" --network host --user "$(id -u):$(id -g)" \
    --read-only --cap-drop ALL --security-opt no-new-privileges \
    --tmpfs "/work:uid=$(id -u),gid=$(id -g),mode=0700" --tmpfs "/tmp:mode=1777" \
    -v "$ENV_FILE:/run/git-worker.env:ro" \
    -e "HANDOUT_SYNC_METRICS_PORT=$METRICS_PORT" -e "HANDOUT_SYNC_CONCURRENCY=$CONCURRENCY" \
    "$IMAGE" "--allow-net=$net" --env-file=/run/git-worker.env /app/functions/handout-sync-worker/main.ts >/dev/null
  for i in $(seq 1 30); do
    if curl -fsS -o /dev/null --noproxy '*' "http://127.0.0.1:$METRICS_PORT/healthz" 2>/dev/null; then
      echo "[git-worker] $CONTAINER is healthy (http://127.0.0.1:$METRICS_PORT/metrics)"
      return 0
    fi
    [ "$(docker inspect -f '{{.State.Running}}' "$CONTAINER" 2>/dev/null)" = true ] || break
    sleep 1
  done
  docker logs --tail 50 "$CONTAINER" >&2 || true
  die "$CONTAINER did not become healthy"
}

case "${1:-}" in
  --stop) docker rm -f "$CONTAINER" >/dev/null 2>&1 || true; exit 0 ;;
  "" | --start) ;;
  *) die "unknown argument '$1' (expected --start or --stop)" ;;
esac
[ -f "$ENV_FILE" ] || die "$ENV_FILE does not exist"
if [ "${1:-}" = --start ]; then start_container; else run_on_host; fi
