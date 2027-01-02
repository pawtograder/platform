#!/usr/bin/env bash
# Validates group splits and merges (#1278) against staging, with real GitHub and Forgejo repositories.
#
# Usage:
#   validate-group-repo-transitions-staging.sh --class-id <id> [options]
#   validate-group-repo-transitions-staging.sh --cleanup-manifest <path> [options]
#
# Options:
#   --class-id <id>             The staging test class: an empty one whose slug starts with e2e-staging-.
#   --provider <p>              github, forgejo or both (default: both).
#   --scenario <filter>         Run only matching scenarios: an ID (L1, L6) or part of a name (split-post-submission).
#   --keep-artifacts            Leave what the run creates in place, and print the command that removes it.
#   --cleanup-manifest <path>   Only remove what an earlier run left, as listed in its manifest.json.
#   --namespace <ns>            Read secrets from this Kubernetes namespace, and check the worker there: its Deployment,
#                               and whether GitHub and Forgejo accept its credentials (needs kubectl exec).
#   --app-url <url>             Default: https://staging.pawtograder.net
#   --api-url <url>             Default: https://api.staging.pawtograder.net
#   --forgejo-url <url>         Default: https://git.staging.pawtograder.net
#   -h, --help                  Show this help.
#
# Secrets come from variables that are already exported, then from --namespace, then from OpenBao (`bao login` first):
#   SUPABASE_SERVICE_ROLE_KEY, SUPABASE_ANON_KEY
#   GITHUB_APP_ID, GITHUB_PRIVATE_KEY_STRING
#   FORGEJO_ADMIN_USERNAME, FORGEJO_ADMIN_PASSWORD                          (Forgejo)
#   STAGING_GH_STUDENT1_LOGIN, STAGING_GH_STUDENT1_PAT, and the same for 2 and 3   (GitHub)
#   A Forgejo run needs no PAT. It uses the three logins, where they exist, to recognize these accounts in the class.
#
# Production hosts are always refused. Other hosts, organizations and namespaces than staging's can be allowed with
# STAGING_ALLOWED_ORIGINS, STAGING_ALLOWED_GITHUB_ORGS, STAGING_ALLOWED_FORGEJO_ORGS and STAGING_ALLOWED_NAMESPACES
# (comma-separated).
set -euo pipefail
umask 077
# Inherited from `bash -x` or SHELLOPTS, tracing would print every secret below.
set +x

usage() { sed -n '2,/^set -euo/p' "$0" | sed '$d; s/^# \{0,1\}//'; }
die() { echo "error: $*" >&2; exit 1; }

CLASS_ID="" PROVIDER=both SCENARIO="" KEEP=0 CLEANUP_MANIFEST="" NS=""
APP="${STAGING_APP_URL:-https://staging.pawtograder.net}"
API="${STAGING_API_URL:-https://api.staging.pawtograder.net}"
FJ="${STAGING_FORGEJO_URL:-https://git.staging.pawtograder.net}"
START_DIR="$PWD"

while [ $# -gt 0 ]; do
  case "$1" in
    --class-id | --provider | --scenario | --cleanup-manifest | --namespace | --app-url | --api-url | --forgejo-url)
      [ $# -ge 2 ] && [ -n "$2" ] || die "$1 needs a value. See --help." ;;
  esac
  case "$1" in
    --class-id) CLASS_ID="$2"; shift 2 ;;
    --provider) PROVIDER="$2"; shift 2 ;;
    --scenario) SCENARIO="$2"; shift 2 ;;
    --keep-artifacts) KEEP=1; shift ;;
    --cleanup-manifest) CLEANUP_MANIFEST="$2"; shift 2 ;;
    --namespace) NS="$2"; shift 2 ;;
    --app-url) APP="$2"; shift 2 ;;
    --api-url) API="$2"; shift 2 ;;
    --forgejo-url) FJ="$2"; shift 2 ;;
    -h | --help) usage; exit 0 ;;
    *) die "unknown argument: $1. See --help." ;;
  esac
done

case "$PROVIDER" in github | forgejo | both) ;; *) die "--provider must be github, forgejo or both" ;; esac
# The manifest was named from where the command was typed.
case "$CLEANUP_MANIFEST" in "" | /*) ;; *) CLEANUP_MANIFEST="$START_DIR/$CLEANUP_MANIFEST" ;; esac

cd "$(dirname "${BASH_SOURCE[0]}")/.."
# The local copy: `npx tsx` would download one where it is missing, and this check comes before any network call.
TSX=node_modules/.bin/tsx
[ -x "$TSX" ] || die "node_modules is missing. Run npm ci first."
HARNESS=tests/e2e/staging-group-transitions

# ---- Refuse anything that isn't staging, before any secret is read or host contacted ----
TARGETS="$(STAGING_APP_URL="$APP" STAGING_API_URL="$API" STAGING_FORGEJO_URL="$FJ" STAGING_NAMESPACE="$NS" \
  "$TSX" "$HARNESS/config.ts" check-target)" || exit 1
{ read -r APP; read -r API; read -r FJ; } <<<"$TARGETS"

if [ -n "$CLEANUP_MANIFEST" ]; then
  [ -z "$CLASS_ID$SCENARIO" ] && [ "$KEEP" = 0 ] \
    || die "--cleanup-manifest only removes an earlier run. Leave out --class-id, --scenario and --keep-artifacts."
else
  [[ "$CLASS_ID" =~ ^[1-9][0-9]*$ ]] || die "--class-id <id> is required, and must be a number. See --help."
fi
if [ -n "$CLEANUP_MANIFEST" ]; then
  [ -f "$CLEANUP_MANIFEST" ] || die "there is no manifest at $CLEANUP_MANIFEST"
  PROVIDER="$(node -e 'console.log(JSON.parse(require("fs").readFileSync(process.argv[1], "utf8")).provider)' \
    "$CLEANUP_MANIFEST")" || die "$CLEANUP_MANIFEST is not a manifest"
fi

export STAGING_APP_URL="$APP" STAGING_API_URL="$API" STAGING_FORGEJO_URL="$FJ" STAGING_PROVIDER="$PROVIDER"

# ---- Secrets. Never echoed, never in an argument ----
BAO=""
if [ -z "$NS" ]; then BAO="$(command -v bao || command -v vault || true)"; fi
[ -z "$NS" ] || command -v kubectl >/dev/null 2>&1 || die "--namespace needs kubectl, which is not installed"

# load <variable> <k8s secret> <k8s key> <OpenBao path> <OpenBao field>: keeps a value that is already exported.
# One that can't be found is added to MISSING, or to ABSENT while OPTIONAL is 1.
OPTIONAL=0 ABSENT=""
load() {
  local value="${!1:-}"
  if [ -z "$value" ] && [ -n "$NS" ]; then
    value="$(kubectl -n "$NS" get secret "$2" -o "jsonpath={.data.$3}" 2>/dev/null | base64 -d 2>/dev/null || true)"
  elif [ -z "$value" ] && [ -n "$BAO" ]; then
    value="$("$BAO" kv get -field="$5" "$4" 2>/dev/null || true)"
  fi
  if [ -n "$value" ]; then export "$1=$value"; elif [ "$OPTIONAL" = 1 ]; then ABSENT="$ABSENT $1"; else MISSING+=("$1"); fi
}

MISSING=()
KV=kv/apps/pawtograder-staging
load SUPABASE_SERVICE_ROLE_KEY pawtograder-jwt SERVICE_ROLE_KEY "$KV/jwt" SERVICE_ROLE_KEY
load SUPABASE_ANON_KEY pawtograder-jwt ANON_KEY "$KV/jwt" ANON_KEY
load GITHUB_APP_ID pawtograder-github-app GITHUB_APP_ID "$KV/github-app" GITHUB_APP_ID
load GITHUB_PRIVATE_KEY_STRING pawtograder-github-app GITHUB_PRIVATE_KEY_STRING "$KV/github-app" GITHUB_PRIVATE_KEY_STRING
if [ "$PROVIDER" != github ]; then
  load FORGEJO_ADMIN_USERNAME pawtograder-forgejo-admin username kv/apps/pawtograder/forgejo-staging admin_username
  load FORGEJO_ADMIN_PASSWORD pawtograder-forgejo-admin password kv/apps/pawtograder/forgejo-staging admin_password
fi
load_student() { load "$1" pawtograder-gh-test-students "$1" "$KV/gh-test-students" "$1"; }
if [ -z "$CLEANUP_MANIFEST" ]; then
  # Optional for Forgejo. The logins tell the isolation check who may stay enrolled when the class serves both providers.
  [ "$PROVIDER" != forgejo ] || OPTIONAL=1
  for n in 1 2 3; do load_student "STAGING_GH_STUDENT${n}_LOGIN"; done
  OPTIONAL=0
  [ -z "$ABSENT" ] || echo "note: not found:$ABSENT. The run stops if those students are enrolled in the class." >&2
  if [ "$PROVIDER" != forgejo ]; then
    for n in 1 2 3; do load_student "STAGING_GH_STUDENT${n}_PAT"; done
  fi
fi
if [ "${#MISSING[@]}" -gt 0 ]; then
  {
    echo "error: these secrets are missing: ${MISSING[*]}"
    if [ -n "$NS" ]; then
      echo "They are not in the secrets of namespace $NS, or you can't read them there (kubectl -n $NS get secrets)."
    elif [ -n "$BAO" ]; then
      echo "OpenBao did not return them. Sign in first: export BAO_ADDR=https://bao.work.ripley.cloud; bao login"
      echo "The GitHub test students belong at $KV/gh-test-students."
    else
      echo "Pass --namespace <ns> to read them from Kubernetes, install bao and run \`bao login\`, or export them."
    fi
  } >&2
  exit 1
fi

# ---- Only remove an earlier run ----
if [ -n "$CLEANUP_MANIFEST" ]; then
  exec "$TSX" "$HARNESS/cleanup.ts" --manifest "$CLEANUP_MANIFEST"
fi

# ---- The worker's Deployment ----
if [ -n "$NS" ]; then
  WORKER=pawtograder-handout-sync-worker
  from_worker() { kubectl -n "$NS" get deploy "$WORKER" -o "jsonpath=$1"; }
  STAGING_WORKER_IMAGE="$(from_worker '{.spec.template.spec.containers[0].image}')" \
    || die "can't read deploy/$WORKER in $NS. Is handoutSyncWorker.enabled true there?"
  STAGING_WORKER_READY_REPLICAS="$(from_worker '{.status.readyReplicas}')"
  # Names only. Their values can be secrets.
  STAGING_WORKER_ENV_NAMES="$(from_worker '{.spec.template.spec.containers[0].env[*].name}')"
  STAGING_WORKER_SHA="$(from_worker '{.spec.template.spec.containers[0].env[?(@.name=="GIT_COMMIT_SHA")].value}')"
  STAGING_WORKER_IMAGE_ID="$(kubectl -n "$NS" get pod -l app.kubernetes.io/component=handout-sync-worker \
    -o 'jsonpath={.items[0].status.containerStatuses[0].imageID}' 2>/dev/null || true)"
  # From inside the pod: no Service exposes this port. It answers 503 with the same JSON when a provider isn't ready.
  # Empty when it can't be asked, which fails the preflight.
  STAGING_WORKER_READYZ="$(kubectl -n "$NS" exec "deploy/$WORKER" -c worker -- deno eval \
    'const port = Deno.env.get("HANDOUT_SYNC_METRICS_PORT") ?? "9464";
     const answer = await fetch(`http://127.0.0.1:${port}/readyz`, { signal: AbortSignal.timeout(30000) });
     console.log(await answer.text());' 2>/dev/null || true)"
  export STAGING_WORKER_READYZ
  export STAGING_WORKER_IMAGE STAGING_WORKER_READY_REPLICAS STAGING_WORKER_ENV_NAMES STAGING_WORKER_SHA STAGING_WORKER_IMAGE_ID
fi

# ---- The run ----
RUN_TAG="e2e-1278-$(date -u +%Y%m%d-%H%M%S)-$(openssl rand -hex 3)"
RUN_DIR="test-results/staging-1278-${RUN_TAG}"
mkdir -p "$RUN_DIR"
export STAGING_RUN_TAG="$RUN_TAG" STAGING_RUN_DIR="$RUN_DIR" STAGING_CLASS_ID="$CLASS_ID" STAGING_KEEP_ARTIFACTS="$KEEP"
export STAGING_E2E_REPORT_DIR="$RUN_DIR/html-report" STAGING_E2E_JSON_REPORT="$RUN_DIR/results.json"
# Playwright empties its output directory, so it gets one of its own inside the run's.
export STAGING_E2E_OUTPUT_DIR="$RUN_DIR/artifacts"

FINISHED=0
finish() {
  local status="$1"
  [ "$FINISHED" = 0 ] || return 0
  FINISHED=1
  trap - EXIT
  # A second Ctrl-C must not stop the cleanup halfway.
  trap '' INT TERM
  set +e
  if [ -f "$RUN_DIR/manifest.json" ]; then
    if [ "$KEEP" = 1 ]; then
      echo "Kept what the run created. To remove it:"
      echo "  ./scripts/validate-group-repo-transitions-staging.sh --cleanup-manifest $RUN_DIR/manifest.json"
    else
      echo "Cleaning up $RUN_TAG. This waits for running jobs and archives, so it can take a while."
      "$TSX" "$HARNESS/cleanup.ts" --manifest "$RUN_DIR/manifest.json"
      local cleaned=$?
      [ "$cleaned" = 0 ] || [ "$status" != 0 ] || status="$cleaned"
    fi
  fi
  if ! "$TSX" "$HARNESS/report.ts"; then
    echo "The summary could not be written." >&2
    [ "$status" != 0 ] || status=1
  fi
  exit "$status"
}
trap 'finish $?' EXIT
trap 'finish 130' INT
trap 'finish 143' TERM

echo "Run $RUN_TAG against class $CLASS_ID at $APP"
"$TSX" "$HARNESS/preflight.ts"

SPECS=()
[ "$PROVIDER" = forgejo ] || SPECS+=("$HARNESS/github-live.spec.ts")
[ "$PROVIDER" = github ] || SPECS+=("$HARNESS/forgejo-live.spec.ts")
ARGS=(--config playwright.staging-group-transitions.config.ts "${SPECS[@]}")
if [[ "$SCENARIO" =~ ^[Ll]([0-9]+)$ ]]; then
  # Only that one: as a plain pattern, L1 also matches L10 and L11.
  ARGS+=(-g "\\bL${BASH_REMATCH[1]}\\b")
elif [ -n "$SCENARIO" ]; then
  ARGS+=(-g "$SCENARIO")
fi
npx playwright test "${ARGS[@]}"
