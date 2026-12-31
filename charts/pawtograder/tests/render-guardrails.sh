#!/usr/bin/env bash
# Guard-rail render tests for charts/pawtograder/templates/validations.yaml.
#
# PRODUCTION-READINESS §4 hardened the chart to REFUSE a `helm template`/install
# whose values combination is dangerous in a durable environment (e2e bypasses,
# plaintext/non-recoverable secrets, seeding, resetOnDrift, floating image tags,
# an unauthenticated Studio ingress). Those guards are the safety net that keeps
# a staging-shaped values file from reaching prod — this script asserts they
# actually fire, so a refactor of validations.yaml can't silently disarm them.
#
# Each case renders the chart with a clean production baseline plus one
# dangerous override, and asserts the render FAILS with the expected message.
# It also asserts the clean baseline renders, and that ephemeral tiers still
# permit the flags a durable tier refuses.
#
# Usage:  charts/pawtograder/tests/render-guardrails.sh
# Requires: helm 3.x on PATH. Run from anywhere (paths are resolved below).

set -uo pipefail

CHART="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
"$CHART/scripts/build-deps.sh" --if-missing "$CHART" || { echo "FAIL could not fetch $CHART's subcharts" >&2; exit 1; }
FAILED=0
ERRFILE="$(mktemp)"
OUTFILE="$(mktemp)"
trap 'rm -f "$ERRFILE" "$OUTFILE"' EXIT

# A production values set that renders clean. Each guard test adds ONE
# dangerous override on top so the only reason a render can fail is that guard.
BASE=(
  --set global.environment=production
  --set global.hostname=pawtograder.example.com
  --set postgres.persistence.storageClass=fast
  --set web.image.tag=v1.0.0
  --set edgeFunctions.image.tag=v1.0.0
  --set migrations.image.tag=v1.0.0
  --set backup.enabled=false
  --set storage.backend=file
  --set studio.enabled=false
  # One web replica, and the workflow-metrics gap acknowledged. Chart 0.3.18
  # added a guard that refuses monitoring.enabled with no metrics leader of
  # either kind, and roughly a dozen cases below enable monitoring to exercise a
  # guard that has nothing to do with workflow metrics.
  #
  # Pinning to one replica used to be enough to keep that rule dormant. It is
  # not any more, and that was the bug: the rule was gated on replicas > 1, so
  # the single most ordinary install — monitoring on, one replica, no leader —
  # slipped through silently. The acknowledgement is the honest way to say "this
  # case is not about workflow metrics". Every case that actually exercises the
  # rule sets it back to false after this (helm's last-`--set`-wins), so nothing
  # is masked.
  --set web.replicas=1
  --set monitoring.allowMissingWorkflowMetrics=true
)

render() { helm template t "$CHART" "${BASE[@]}" "$@" >/dev/null 2>"$ERRFILE"; }

# assert_refused "<label>" "<expected substring>" <extra --set args...>
assert_refused() {
  local label="$1" want="$2"; shift 2
  if render "$@"; then
    echo "FAIL [$label]: render SUCCEEDED but the guard should have refused it"
    FAILED=1
  elif ! grep -qF "$want" "$ERRFILE"; then
    echo "FAIL [$label]: refused, but message missing expected text: $want"
    echo "       got: $(grep -oiE 'Error:.*' "$ERRFILE" | head -1)"
    FAILED=1
  else
    echo "ok   [$label]"
  fi
}

# assert_renders "<label>" <extra --set args...>
assert_renders() {
  local label="$1"; shift
  if render "$@"; then
    echo "ok   [$label]"
  else
    echo "FAIL [$label]: render was REFUSED but should have succeeded"
    echo "       got: $(grep -oiE 'Error:.*' "$ERRFILE" | head -1)"
    FAILED=1
  fi
}

# assert_rendered_contains "<label>" "<template>" "<expected substring>" <extra --set args...>
# Renders one template with --show-only and asserts the output contains the
# expected text — used to lock in a hardening detail (securityContext, SA-token
# opt-out) that lives in a rendered manifest rather than in a guard `fail`.
assert_rendered_contains() {
  local label="$1" template="$2" want="$3"; shift 3
  if ! helm template t "$CHART" "${BASE[@]}" "$@" --show-only "$template" >"$OUTFILE" 2>"$ERRFILE"; then
    echo "FAIL [$label]: render was REFUSED but should have succeeded"
    echo "       got: $(grep -oiE 'Error:.*' "$ERRFILE" | head -1)"
    FAILED=1
  elif ! grep -qF "$want" "$OUTFILE"; then
    echo "FAIL [$label]: rendered, but missing expected text: $want"
    FAILED=1
  else
    echo "ok   [$label]"
  fi
}

# assert_rendered_lacks "<label>" "<template>" "<forbidden substring>" <extra --set args...>
# Inverse of assert_rendered_contains: the render must SUCCEED and must NOT contain
# the substring. Used to prove a manifest is absent in a mode where it would be
# actively harmful, rather than merely unused.
assert_rendered_lacks() {
  local label="$1" template="$2" forbidden="$3"; shift 3
  if ! helm template t "$CHART" "${BASE[@]}" "$@" --show-only "$template" >"$OUTFILE" 2>"$ERRFILE"; then
    echo "FAIL [$label]: render was REFUSED but should have succeeded"
    echo "       got: $(grep -oiE 'Error:.*' "$ERRFILE" | head -1)"
    FAILED=1
  elif grep -qF "$forbidden" "$OUTFILE"; then
    echo "FAIL [$label]: rendered, but still contains: $forbidden"
    FAILED=1
  else
    echo "ok   [$label]"
  fi
}

# assert_edge_envfrom_optional "<label>" "<template>" <extra --set args...>
# Every Secret listed in edgeFunctions.envFromSecrets must render optional: true.
# envFrom is one-shot and all-or-nothing: a single absent Secret puts the whole
# edge tier (grading included) into CreateContainerConfigError with no
# self-heal, so a missing integration Secret must never gate startup. This
# asserts the property directly on the rendered manifest so nothing — a flag, a
# refactor — can quietly make those Secrets mandatory again.
assert_edge_envfrom_optional() {
  local label="$1" template="$2"; shift 2
  local a=guardrail-envfrom-a b=guardrail-envfrom-b
  if ! helm template t "$CHART" "${BASE[@]}" \
      --set "edgeFunctions.envFromSecrets={$a,$b}" \
      "$@" --show-only "$template" >"$OUTFILE" 2>"$ERRFILE"; then
    echo "FAIL [$label]: render was REFUSED but should have succeeded"
    echo "       got: $(grep -oiE 'Error:.*' "$ERRFILE" | head -1)"
    FAILED=1
    return
  fi
  local secret bad=0
  for secret in "$a" "$b"; do
    # The secretRef name line, then the line right after it, which must be the
    # optional field. Anything else (absent, or optional: false) fails.
    if ! grep -A1 -F "name: $secret" "$OUTFILE" | grep -qF "optional: true"; then
      echo "FAIL [$label]: envFrom secretRef $secret does not render optional: true"
      bad=1
    fi
  done
  # Nothing else in this workload may be mandatory either, except the in-cluster
  # Redis URL, which is deliberately optional: false (documented in the tpl) and
  # only renders for a non-external redis.provider.
  #
  # The exception has to be applied, not just described: the previous form scanned
  # the whole manifest for the field, so any call site rendering with
  # redis.provider=internal or shared would have failed on the one mandatory
  # reference the chart intends. Pair the field with the secretRef name on the line
  # above it and drop pawtograder-redis, which also keeps this anchored to the field
  # rather than the tpl's explanatory comments (they mention the string).
  # Captured rather than tested with `grep -q -v`: those two flags together are not portable
  # (ugrep reports no match where GNU grep reports one), and a guardrail that silently inverts on
  # a different grep is worse than no guardrail. A non-empty capture is the violation, and it
  # doubles as the failure output.
  local mandatory
  mandatory="$(grep -B1 -E '^[[:space:]]*optional: false' "$OUTFILE" \
                | grep -E '^[[:space:]]*name:' \
                | grep -vF 'name: pawtograder-redis' || true)"
  if [ -n "$mandatory" ]; then
    echo "FAIL [$label]: rendered a mandatory envFrom secretRef (optional: false)"
    echo "$mandatory"
    bad=1
  fi
  if [ "$bad" -ne 0 ]; then FAILED=1; else echo "ok   [$label]"; fi
}

# assert_env_value "<label>" "<template>" "<ENV_NAME>" "<expected value>" <extra --set args...>
# Pins one container env var to an exact rendered value, matched by NAME then the
# `value:` line immediately below it.
#
# Matching on the name is the whole point here rather than pedantry: the two eszip
# budgets both render 268435456 at the current defaults (a 256Mi cache and a 256Mi
# cold-load allowance are the same number of bytes), so a bare grep for the number
# passes even if the two are swapped, or if one is left behind at 512Mi while the
# other supplies the match. Anchor to the name and the adjacent line.
assert_env_value() {
  local label="$1" template="$2" envname="$3" want="$4"; shift 4
  if ! helm template t "$CHART" "${BASE[@]}" "$@" --show-only "$template" >"$OUTFILE" 2>"$ERRFILE"; then
    echo "FAIL [$label]: render was REFUSED but should have succeeded"
    echo "       got: $(grep -oiE 'Error:.*' "$ERRFILE" | head -1)"
    FAILED=1
    return
  fi
  local got
  got="$(grep -A1 -E "^[[:space:]]*- name: ${envname}\$" "$OUTFILE" \
          | grep -E '^[[:space:]]*value:' \
          | head -1 | sed -E 's/^[[:space:]]*value:[[:space:]]*"?([^"]*)"?[[:space:]]*$/\1/')"
  if [ -z "$got" ]; then
    echo "FAIL [$label]: $envname is not rendered in $template at all"
    FAILED=1
  elif [ "$got" != "$want" ]; then
    echo "FAIL [$label]: $envname rendered $got, expected $want"
    FAILED=1
  else
    echo "ok   [$label]"
  fi
}

# assert_env_absent "<label>" "<template>" "<ENV_NAME>" <extra --set args...>
# The inverse of assert_env_value: asserts the render SUCCEEDS and does not emit
# the named env var at all.
#
# Absence is a real assertion for exactly one knob in this chart. The org-leased
# run budget defaults to EMPTY and is rendered conditionally, because
# asyncWorkerTuning.ts reads a present-but-empty variable as a botched edit and
# fails it safe to the 120s floor — so `value: ""` for an untouched deployment
# would cut every drain to two minutes, and assert_env_value cannot tell "not
# rendered" from "rendered empty" (it fails on both).
assert_env_absent() {
  local label="$1" template="$2" envname="$3"; shift 3
  if ! helm template t "$CHART" "${BASE[@]}" "$@" --show-only "$template" >"$OUTFILE" 2>"$ERRFILE"; then
    echo "FAIL [$label]: render was REFUSED but should have succeeded"
    echo "       got: $(grep -oiE 'Error:.*' "$ERRFILE" | head -1)"
    FAILED=1
    return
  fi
  if grep -qE "^[[:space:]]*- name: ${envname}\$" "$OUTFILE"; then
    echo "FAIL [$label]: $envname is rendered in $template but should be absent"
    echo "       got: $(grep -A1 -E "^[[:space:]]*- name: ${envname}\$" "$OUTFILE" | tr '\n' ' ')"
    FAILED=1
  else
    echo "ok   [$label]"
  fi
}

# assert_hpa_utilization "<label>" "<memory|cpu>" "<expected>" <extra --set args...>
# Pins one HPA resource metric's averageUtilization, keyed on the RESOURCE NAME.
#
# The HPA renders `averageUtilization` once per metric, so the field name alone is
# ambiguous — memory and cpu both produce a line spelled identically. Anchor on the
# `name: <resource>` line and read the averageUtilization from the following lines
# of that metric block, so a memory assertion cannot be satisfied by the cpu target.
assert_hpa_utilization() {
  local label="$1" resource="$2" want="$3"; shift 3
  if ! helm template t "$CHART" "${BASE[@]}" \
      --set edgeFunctions.autoscaling.enabled=true \
      "$@" --show-only templates/edge-functions-hpa.yaml >"$OUTFILE" 2>"$ERRFILE"; then
    echo "FAIL [$label]: render was REFUSED but should have succeeded"
    echo "       got: $(grep -oiE 'Error:.*' "$ERRFILE" | head -1)"
    FAILED=1
    return
  fi
  local got
  got="$(grep -A4 -E "^[[:space:]]*name: ${resource}\$" "$OUTFILE" \
          | grep -E '^[[:space:]]*averageUtilization:' \
          | head -1 | sed -E 's/^[[:space:]]*averageUtilization:[[:space:]]*//')"
  if [ -z "$got" ]; then
    echo "FAIL [$label]: no averageUtilization found for resource $resource"
    FAILED=1
  elif [ "$got" != "$want" ]; then
    echo "FAIL [$label]: $resource averageUtilization rendered $got, expected $want"
    FAILED=1
  else
    echo "ok   [$label]"
  fi
}


# assert_web_render_unchanged
# templates/_web-workload.tpl is shared by templates/web.yaml (the production web
# tier) and templates/web-channels.yaml (the live canary channel). Chart 0.3.18
# parameterized it — a `config` arg for the pod shape, a `workflowLeader` arg, a
# `refreshIntervalSeconds` arg — so a dedicated metrics-leader Deployment could
# reuse the exact same pod spec. That refactor is only safe if it is a NO-OP for
# the two pre-existing call sites.
#
# It is not a stylistic concern. A single byte of difference in those manifests is
# a full rolling restart of every prod web replica plus the canary on a deploy
# that was advertised as purely additive, and the ONLY ungated item in that
# change (everything else sits behind web.metricsLeader.enabled, default false).
#
# So: render both templates from the chart as it exists in git at the merge base
# and from the working tree, against every consumer values file, and require the
# bytes to match. Note that emitted `#` YAML comments count — if you reword the
# explanatory comment next to an env var, this fires. That is deliberate: the
# check is only trustworthy if it is exact, and a comment reword is trivially
# reverted or moved into a {{/* */}} template comment, which is not emitted.
#
# ONE normalization is applied before comparing: the `helm.sh/chart:
# pawtograder-<version>` label, which every manifest carries and which changes on
# every chart bump by construction. That label is genuinely part of the pod
# template, so a chart-version bump DOES roll every Deployment in this chart —
# that is pre-existing behaviour of the chart and true of any release, not
# something a template refactor can cause or avoid. Comparing it would make the
# assertion fail on the version bump and never on the thing it exists to catch.
# Nothing else is normalized; emitted `#` YAML comments and whitespace are
# compared exactly.
#
# Skipped (not failed) when git or the base ref is unavailable, so the script
# still runs from a tarball; CI runs it from a checkout, where it does execute.
WEB_RENDER_BASE_REF="${WEB_RENDER_BASE_REF:-2b8defc1}"
assert_web_render_unchanged() {
  local label="web.yaml + web-channels.yaml render byte-identically to $WEB_RENDER_BASE_REF"
  local repo
  repo="$(cd "$CHART/../.." && pwd)"
  if ! command -v git >/dev/null 2>&1 || ! git -C "$repo" rev-parse --verify --quiet "$WEB_RENDER_BASE_REF^{commit}" >/dev/null; then
    echo "skip [$label]: git or base ref $WEB_RENDER_BASE_REF unavailable"
    return
  fi
  local tmp base_chart
  tmp="$(mktemp -d)"
  base_chart="$tmp/base/charts/pawtograder"
  mkdir -p "$tmp/base"
  if ! git -C "$repo" archive "$WEB_RENDER_BASE_REF" charts/pawtograder | tar -x -C "$tmp/base" 2>/dev/null; then
    echo "skip [$label]: could not export the chart at $WEB_RENDER_BASE_REF"
    rm -rf "$tmp"
    return
  fi
  # git archive leaves out the gitignored subcharts; fetch the base's own pins.
  if ! "$CHART/scripts/build-deps.sh" "$base_chart"; then
    echo "FAIL [$label]: could not fetch the chart's dependencies at $WEB_RENDER_BASE_REF"
    FAILED=1
    rm -rf "$tmp"
    return
  fi

  # Values files this chart is actually consumed with. Anything under examples/
  # is in scope; the real production overlay lives in the prod-charts repo and is
  # included when that checkout is present next to this one.
  local -a vsets=()
  local f
  for f in "$CHART"/examples/values-*.yaml; do
    [ -e "$f" ] && vsets+=("$f")
  done
  # The branding skin is only meaningful layered on a base overlay.
  vsets+=("$CHART/examples/values-staging.yaml,$CHART/examples/values-tartangrader.yaml")
  vsets+=("")   # chart defaults
  local prod_overlay="$repo/../prod-charts/values/values-prod.yaml"
  if [ -f "$prod_overlay" ]; then
    vsets+=("$prod_overlay")
    # ...and the same overlay with the new leader turned on, which is the state
    # production is meant to end up in. Enabling the leader must ALSO leave the
    # web/channel manifests untouched, or flipping that gate is a web restart.
    vsets+=("$prod_overlay|--set web.metricsLeader.enabled=true")
  fi

  # Pins that make the shipped example overlays render at all (they carry
  # deliberate REPLACE_ME placeholders), plus the rule-4 acknowledgement so a
  # values file that has not yet adopted the leader still renders on both sides.
  # The pre-refactor chart ignores unknown values keys, so these are inert there.
  local -a pins=(
    --set monitoring.prometheusRules.labels.release=kps
    --set web.image.tag=v1.0.0
    --set edgeFunctions.image.tag=v1.0.0
    --set migrations.image.tag=v1.0.0
    --set postgres.persistence.storageClass=fast
    --set postgres.walg.s3Prefix=s3://b/walg
    --set backup.enabled=false
    --set monitoring.allowMissingWorkflowMetrics=true
  )

  # Chart version on each side, for the label normalization described above.
  local base_ver head_ver
  base_ver="$(awk '/^version:/ { print $2; exit }' "$base_chart/Chart.yaml")"
  head_ver="$(awk '/^version:/ { print $2; exit }' "$CHART/Chart.yaml")"

  local bad=0 n=0 vs tmpl
  for vs in "${vsets[@]}"; do
    local -a args=() extra=()
    local files="${vs%%|*}" over="" IFS_SAVE
    case "$vs" in *"|"*) over="${vs#*|}" ;; esac
    # shellcheck disable=SC2206
    [ -n "$over" ] && extra=($over)
    local ff
    IFS=',' read -ra ffs <<< "$files"
    for ff in "${ffs[@]}"; do [ -n "$ff" ] && args+=(-f "$ff"); done
    for tmpl in web.yaml web-channels.yaml; do
      local a="$tmp/a" b="$tmp/b"
      helm template pawtograder "$base_chart" "${args[@]}" "${pins[@]}" "${extra[@]}" \
        --namespace pawtograder-prod --show-only "templates/$tmpl" >"$a" 2>"$a.err"
      local rca=$?
      helm template pawtograder "$CHART" "${args[@]}" "${pins[@]}" "${extra[@]}" \
        --namespace pawtograder-prod --show-only "templates/$tmpl" >"$b" 2>"$b.err"
      local rcb=$?
      sed -i "s/pawtograder-${base_ver}/pawtograder-CHARTVERSION/g" "$a"
      sed -i "s/pawtograder-${head_ver}/pawtograder-CHARTVERSION/g" "$b"
      n=$((n + 1))
      if [ "$rca" -ne "$rcb" ]; then
        echo "FAIL [$label]: $tmpl with '${vs:-<defaults>}' changed render status ($rca -> $rcb)"
        head -1 "$b.err"
        bad=1
      elif [ "$rca" -eq 0 ] && ! cmp -s "$a" "$b"; then
        echo "FAIL [$label]: $tmpl differs with values '${vs:-<defaults>}'"
        diff -u "$a" "$b" | head -40
        bad=1
      fi
    done
  done
  rm -rf "$tmp"
  if [ "$bad" -ne 0 ]; then FAILED=1; else echo "ok   [$label] ($n renders compared)"; fi
}

echo "== baseline =="
assert_renders "clean production baseline renders"

echo "== any-environment guards =="
assert_refused "invalid environment value" \
  "global.environment must be one of" --set global.environment=bogus
assert_refused "metrics leader on multi-replica web" \
  "web.workflowMetricsLeader requires web.replicas=1" \
  --set web.workflowMetricsLeader=true --set web.replicas=2
assert_refused "studio ingress without auth" \
  "exposes full database control" \
  --set studio.enabled=true --set studio.ingressEnabled=true
assert_refused "replica without wal-g" \
  "requires postgres.walg.enabled=true" \
  --set postgres.replica.enabled=true --set postgres.replica.persistence.storageClass=lp

# Monitoring with an externally managed database. Every DB-derived series comes
# from the postgres_exporter SIDECAR in the chart-managed Postgres StatefulSet, so
# postgres.enabled=false leaves no collector — and since this PR the `metrics` edge
# function no longer gathers them (it cost 77.7% of all DB execution time, scraped
# once per functions pod). The PawtograderPostgresExporter* self-health rules are
# gated on postgres.enabled too, so nothing would report the absence. The guard
# must refuse that combination, and the acknowledgement must clear it.
assert_refused "monitoring without the chart's postgres (no collector)" \
  "ships NO database metrics collector" \
  --set monitoring.enabled=true --set postgres.enabled=false \
  --set monitoring.prometheusRules.labels.release=kps
assert_renders "monitoring without postgres is allowed once an external exporter is declared" \
  --set monitoring.enabled=true --set postgres.enabled=false \
  --set monitoring.externalPostgresExporter=true \
  --set monitoring.prometheusRules.labels.release=kps
# ...and in that mode the chart must NOT ship its own exporter Service/ServiceMonitor:
# they select the sidecar's pod, which does not exist, so they would sit permanently
# "down" and mask the operator's real exporter. The queries.yaml ConfigMap SHOULD
# still render — it is worth mounting into an external exporter to keep the metric
# names the dashboards and alert rules expect.
assert_rendered_lacks "external-exporter mode ships no dangling exporter Service/ServiceMonitor" \
  templates/monitoring.yaml "9187" \
  --set monitoring.enabled=true --set postgres.enabled=false \
  --set monitoring.externalPostgresExporter=true \
  --set monitoring.prometheusRules.labels.release=kps
assert_rendered_contains "external-exporter mode still ships queries.yaml to mount" \
  templates/postgres-exporter-queries.yaml "queries.yaml: |" \
  --set monitoring.enabled=true --set postgres.enabled=false \
  --set monitoring.externalPostgresExporter=true \
  --set monitoring.prometheusRules.labels.release=kps

echo "== staging + production guards =="
assert_refused "secrets.create in production" \
  "renders plaintext secret material" --set secrets.create=true
assert_refused "resetOnDrift in production" \
  "DESTROYS ALL APPLICATION DATA" --set migrations.resetOnDrift=true
assert_refused "walg without base backup" \
  "PITR silently cannot restore" \
  --set postgres.walg.enabled=true --set postgres.walg.baseBackup.enabled=false \
  --set postgres.walg.s3Prefix=s3://b/walg
assert_refused "prometheus rules without ruleSelector labels" \
  "every backup/ESO/cert alert is inert" \
  --set monitoring.enabled=true

echo "== staging tier: durable guards fire, production-only guards do not =="
# staging is a durable tier: helm's last---set-wins retiers the production
# baseline to staging, so the durable (staging+prod) guards must still bite,
# while the production-only pins (image tags, storageClass, e2e/seed) relax.
assert_refused "secrets.create in staging" \
  "renders plaintext secret material" \
  --set global.environment=staging --set secrets.create=true
assert_refused "resetOnDrift in staging" \
  "DESTROYS ALL APPLICATION DATA" \
  --set global.environment=staging --set migrations.resetOnDrift=true
assert_refused "blank prometheusRules label value in staging" \
  "matches no ruleSelector" \
  --set global.environment=staging --set monitoring.enabled=true \
  --set monitoring.prometheusRules.labels.release=""
assert_renders "web e2e allowed on staging" \
  --set global.environment=staging --set web.e2e.enabled=true
assert_renders "seed allowed on staging" \
  --set global.environment=staging --set seed.enabled=true
assert_renders "empty image tag + storageClass allowed on staging" \
  --set global.environment=staging --set web.image.tag="" \
  --set postgres.persistence.storageClass=""

echo "== production-only guards =="
assert_refused "web e2e bypass" \
  "enable privileged test-only code paths" --set web.e2e.enabled=true
assert_refused "edge e2e mockGitHub" \
  "enable privileged test-only code paths" --set edgeFunctions.e2e.mockGitHub=true
assert_refused "edge e2e enabled" \
  "enable privileged test-only code paths" --set edgeFunctions.e2e.enabled=true
assert_refused "secrets.autogenerate" \
  "non-recoverable key material" --set secrets.autogenerate=true
assert_refused "seed enabled" \
  "loads demo classes" --set seed.enabled=true
assert_refused "floating web image tag (latest)" \
  "is a floating tag" --set web.image.tag=latest
assert_refused "floating edge image tag (-latest suffix)" \
  "is a floating tag" --set edgeFunctions.image.tag=canary-latest
assert_refused "empty web image tag (appVersion fallback)" \
  "silently fall back to Chart.AppVersion" --set web.image.tag=""
assert_refused "floating migrations image tag (latest)" \
  "is a floating tag" --set migrations.image.tag=latest
assert_refused "empty migrations image tag (appVersion fallback)" \
  "silently fall back to Chart.AppVersion" --set migrations.image.tag=""
assert_refused "empty postgres storageClass (cluster default)" \
  "node loss = data loss" --set postgres.persistence.storageClass=""
assert_refused "blank prometheusRules label value" \
  "matches no ruleSelector" \
  --set monitoring.enabled=true --set monitoring.prometheusRules.labels.release=""

echo "== ephemeral tiers still permit what durable tiers refuse =="
# resetOnDrift is a legitimate dev/preview convenience; the guard must NOT fire
# there. (migrate.sh independently re-checks the tier at runtime.)
assert_renders "resetOnDrift allowed on dev" \
  --set global.environment=dev --set migrations.resetOnDrift=true
assert_renders "seed allowed on dev" \
  --set global.environment=dev --set seed.enabled=true
# Empty tag (appVersion fallback) and default storage class are fine on
# ephemeral tiers — only production must pin.
assert_renders "empty image tag + storageClass allowed on dev" \
  --set global.environment=dev --set web.image.tag="" \
  --set postgres.persistence.storageClass=""

echo "== backup / monitoring guards permit the safe combinations =="
# walg with base backup on (the default) is fine.
assert_renders "walg with base backup renders" \
  --set postgres.walg.enabled=true --set postgres.walg.baseBackup.enabled=true \
  --set postgres.walg.s3Prefix=s3://b/walg
# walg WITHOUT base backup is a legitimate ephemeral-tier convenience, so the
# guard must NOT fire there.
assert_renders "walg without base backup allowed on dev" \
  --set global.environment=dev --set postgres.walg.enabled=true \
  --set postgres.walg.baseBackup.enabled=false --set postgres.walg.s3Prefix=s3://b/walg
# A ruleSelector label, or the explicit opt-out, clears the PrometheusRule guard.
assert_renders "prometheus rules with ruleSelector label renders" \
  --set monitoring.enabled=true --set monitoring.prometheusRules.labels.release=kps
assert_renders "prometheus rules allowUnselectedRules renders" \
  --set monitoring.enabled=true --set monitoring.prometheusRules.allowUnselectedRules=true

echo "== walg retention CronJob =="
WALG_ON=(--set postgres.walg.enabled=true --set postgres.walg.s3Prefix=s3://b/walg)
assert_rendered_contains "walg-retention keeps 8 by default" \
  templates/walg-retention.yaml "KEEP=8" "${WALG_ON[@]}"
assert_rendered_contains "walg-retention keepBackups overrides" \
  templates/walg-retention.yaml "KEEP=4" "${WALG_ON[@]}" --set postgres.walg.retention.keepBackups=4
# 0 is the dangerous value (`retain FULL 0` deletes every backup), and the one
# sprig's `default` would have quietly swapped for the default.
assert_refused "walg-retention keepBackups=0 is refused" "must be an integer >= 1" \
  "${WALG_ON[@]}" --set postgres.walg.retention.keepBackups=0
assert_refused "walg-retention keepBackups non-integer is refused" "must be an integer >= 1" \
  "${WALG_ON[@]}" --set postgres.walg.retention.keepBackups=abc
# `int` would truncate these to 4 and 1, and read "010" as octal 8.
assert_refused "walg-retention keepBackups fraction is refused" "must be an integer >= 1" \
  "${WALG_ON[@]}" --set-json postgres.walg.retention.keepBackups=4.9
assert_refused "walg-retention keepBackups boolean is refused" "must be an integer >= 1" \
  "${WALG_ON[@]}" --set-json postgres.walg.retention.keepBackups=true
assert_refused "walg-retention keepBackups leading zero is refused" "must be an integer >= 1" \
  "${WALG_ON[@]}" --set-string postgres.walg.retention.keepBackups=010
assert_rendered_contains "walg-retention keepBackups 10 stays 10" \
  templates/walg-retention.yaml "KEEP=10" "${WALG_ON[@]}" --set postgres.walg.retention.keepBackups=10
assert_rendered_contains "walg-retention orders by sentinel time" \
  templates/walg-retention.yaml 'FULL "${KEEP}" --use-sentinel-time' "${WALG_ON[@]}"
assert_rendered_contains "walg-retention inherits postgres tolerations" \
  templates/walg-retention.yaml "key: dedicated-db" "${WALG_ON[@]}" \
  --set 'postgres.tolerations[0].key=dedicated-db' --set 'postgres.tolerations[0].operator=Exists'
assert_rendered_contains "walg-retention inherits global nodeSelector" \
  templates/walg-retention.yaml "pool: s3" "${WALG_ON[@]}" --set global.nodeSelector.pool=s3
# 0.4.1 moved the count out of the sidecar. The old key must be refused, not
# ignored, or an overlay that still sets it looks like it controls retention.
assert_refused "baseBackup.keepBackups is refused" "removed in chart 0.4.1" \
  "${WALG_ON[@]}" --set postgres.walg.baseBackup.keepBackups=4
# The CronJob is now the only prune; without it the bucket grows forever.
assert_refused "walg retention disabled in production" "nothing prunes WAL-G" \
  "${WALG_ON[@]}" --set postgres.walg.retention.enabled=false
assert_renders "walg retention disabled allowed on dev" \
  --set global.environment=dev "${WALG_ON[@]}" --set postgres.walg.retention.enabled=false
if helm template t "$CHART" "${BASE[@]}" "${WALG_ON[@]}" --show-only templates/postgres-statefulset.yaml 2>/dev/null \
    | grep -q "wal-g delete"; then
  echo "FAIL [base-backup sidecar no longer prunes]: postgres-statefulset still renders wal-g delete"
  FAILED=1
else
  echo "ok   [base-backup sidecar no longer prunes]"
fi
# The point of the CronJob: changing retention must not touch the primary's pod
# template, or the StatefulSet restarts Postgres.
sts_a="$(helm template t "$CHART" "${BASE[@]}" "${WALG_ON[@]}" --show-only templates/postgres-statefulset.yaml 2>/dev/null)"
sts_b="$(helm template t "$CHART" "${BASE[@]}" "${WALG_ON[@]}" --set postgres.walg.retention.keepBackups=3 \
  --set postgres.walg.retention.schedule="5 * * * *" --show-only templates/postgres-statefulset.yaml 2>/dev/null)"
if [ -n "$sts_a" ] && [ "$sts_a" = "$sts_b" ]; then
  echo "ok   [walg-retention changes leave the postgres StatefulSet byte-identical]"
else
  echo "FAIL [walg-retention changes leave the postgres StatefulSet byte-identical]: it differs or did not render"
  FAILED=1
fi

echo "== backup retention tiers (chart 0.3.28) =="
BACKUP_ON=(--set backup.enabled=true --set backup.s3.endpoint=https://s3.example.com
  --set backup.image.tag=v1.0.0)
# The removed key must be refused, not ignored: ignoring it is how a retention
# change used to look applied while the bucket kept its old rule.
assert_refused "backup.retentionDays is refused" \
  "backup.retentionDays was removed in chart 0.3.28" \
  "${BACKUP_ON[@]}" --set backup.retentionDays=30
assert_refused "backup.retention.dailyDays=0 is refused" \
  "backup.retention.dailyDays must be >= 1" \
  "${BACKUP_ON[@]}" --set backup.retention.dailyDays=0
assert_refused "negative backup.retention.monthlyDays is refused" \
  "backup.retention.monthlyDays must be a whole number of days" \
  "${BACKUP_ON[@]}" --set backup.retention.monthlyDays=-1
# sprig's int turns these into 0, the documented "off" value — a typo must not
# silently drop a tier.
assert_refused "typo in backup.retention.monthlyDays is refused" \
  "backup.retention.monthlyDays must be a whole number of days" \
  "${BACKUP_ON[@]}" --set-string backup.retention.monthlyDays=9O
assert_refused "word in backup.retention.legacyRootDays is refused" \
  "backup.retention.legacyRootDays must be a whole number of days" \
  "${BACKUP_ON[@]}" --set-string backup.retention.legacyRootDays=thirty
assert_rendered_contains "backup uploads under daily/" templates/backup.yaml \
  'upload "s3/${S3_BUCKET}/daily/$(basename "$FILE")"' "${BACKUP_ON[@]}"
assert_rendered_contains "backup reconciles lifecycle by import" templates/backup.yaml \
  'mc ilm rule import' "${BACKUP_ON[@]}"
assert_rendered_contains "legacy root rule on by default" templates/backup.yaml \
  'pawtograder-legacy-root' "${BACKUP_ON[@]}"
assert_rendered_lacks "legacyRootDays=0 drops the root rule" templates/backup.yaml \
  'pawtograder-legacy-root' "${BACKUP_ON[@]}" --set backup.retention.legacyRootDays=0
# monthlyDays=0 (the default) must drop BOTH halves of the tier: an upload with
# no rule would keep monthly dumps forever.
assert_rendered_lacks "monthlyDays=0: no monthly rule" templates/backup.yaml \
  'pawtograder-monthly' "${BACKUP_ON[@]}"
assert_rendered_lacks "monthlyDays=0: no monthly upload" templates/backup.yaml \
  '/monthly/$(basename' "${BACKUP_ON[@]}"
assert_rendered_contains "monthlyDays>0: monthly rule" templates/backup.yaml \
  'pawtograder-monthly' "${BACKUP_ON[@]}" --set backup.retention.monthlyDays=90
assert_rendered_contains "monthlyDays>0: monthly upload" templates/backup.yaml \
  '/monthly/$(basename' "${BACKUP_ON[@]}" --set backup.retention.monthlyDays=90
# A bare .dump can be a truncated copy upload() failed to delete; only the
# marker written after the size check may count the month as covered.
assert_rendered_contains "monthly coverage keys off the .verified marker" templates/backup.yaml \
  "grep -q '\.dump\.verified\$'" "${BACKUP_ON[@]}" --set backup.retention.monthlyDays=90
assert_rendered_contains "backup-verify reads daily/ first" templates/backup-verify.yaml \
  'LATEST=$(newest daily/)' "${BACKUP_ON[@]}"
assert_rendered_contains "restore drill reads daily/ first" templates/backup-restore-drill.yaml \
  'LATEST=$(newest daily/)' "${BACKUP_ON[@]}" --set backup.restoreDrill.enabled=true

# The lifecycle planner embedded in backup.yaml decides which of the bucket's
# rules survive the nightly import, so a mistake there deletes ops' rules or
# lets an expiry rule override the tiers. Run the RENDERED planner against
# canned `mc ilm rule export --json` documents.
#
# Needs python3 (the job itself runs the planner with the image's python3), but
# no YAML library: the planner is cut out of the block scalar with awk, and the
# BACKUP_LIFECYCLE value is a double-quoted YAML scalar that is also a JSON
# string. Without python3 this FAILS under CI and is skipped locally.
echo "== backup lifecycle planner =="
PLANNER_DIR="$(mktemp -d)"
if ! command -v python3 >/dev/null 2>&1; then
  if [ -n "${CI:-}" ]; then
    echo "FAIL [planner]: python3 not on PATH — the lifecycle planner cases cannot run"; FAILED=1
  else
    echo "skip [planner]: python3 not on PATH"
  fi
elif helm template t "$CHART" "${BASE[@]}" "${BACKUP_ON[@]}" --set backup.retention.dailyDays=7 --set backup.retention.monthlyDays=90 \
     --set backup.retention.legacyRootDays=30 --show-only templates/backup.yaml >"$PLANNER_DIR/r.yaml" 2>"$ERRFILE" \
   && awk '/<<'"'"'PY'"'"'$/ { on=1; next }
           on && /^ *PY$/ { exit }
           on { if (!ind) { match($0, /^ */); ind=RLENGTH } print substr($0, ind+1) }' \
        "$PLANNER_DIR/r.yaml" >"$PLANNER_DIR/planner.py" \
   && grep -A1 -- '- name: BACKUP_LIFECYCLE' "$PLANNER_DIR/r.yaml" | sed -n 's/^ *value: //p' \
        | python3 -c 'import json, sys; print(json.loads(sys.stdin.read()))' >"$PLANNER_DIR/lifecycle.json" \
   && [ -s "$PLANNER_DIR/planner.py" ] && [ -s "$PLANNER_DIR/lifecycle.json" ]
then
  BACKUP_LIFECYCLE="$(cat "$PLANNER_DIR/lifecycle.json")"
  export BACKUP_LIFECYCLE
  OWNED='{"Expiration":{"Days":7},"Filter":{"Prefix":"daily/"},"ID":"pawtograder-daily","Status":"Enabled"},{"Expiration":{"Days":90},"Filter":{"Prefix":"monthly/"},"ID":"pawtograder-monthly","Status":"Enabled"},{"Expiration":{"Days":30},"Filter":{"Prefix":"pawtograder-"},"ID":"pawtograder-legacy-root","Status":"Enabled"}'
  NONCUR='{"ID":"ops-noncurrent","NoncurrentVersionExpiration":{"NoncurrentDays":1},"Status":"Enabled"}'
  exported() { printf '{"status":"success","config":{"Rules":[%s]}}' "$1"; }
  # assert_plan "<label>" <want-exit> "<export doc>" [<merged must contain>] [<merged must NOT contain>]
  assert_plan() {
    local label="$1" want="$2" doc="$3" has="${4:-}" lacks="${5:-}" rc=0
    python3 "$PLANNER_DIR/planner.py" plan "$doc" >"$OUTFILE" 2>"$ERRFILE" || rc=$?
    if [ "$rc" != "$want" ]; then
      echo "FAIL [planner: $label]: exit $rc, want $want ($(tr '\n' ' ' <"$ERRFILE" | cut -c1-200))"; FAILED=1
    elif [ -n "$has" ] && ! grep -qF "$has" "$OUTFILE"; then
      echo "FAIL [planner: $label]: merged config is missing $has"; FAILED=1
    elif [ -n "$lacks" ] && grep -qF "$lacks" "$OUTFILE"; then
      echo "FAIL [planner: $label]: merged config still contains $lacks"; FAILED=1
    else
      echo "ok   [planner: $label]"
    fi
  }
  assert_plan "in sync is a no-op" 0 "$(exported "$OWNED,$NONCUR")"
  assert_plan "reordered keys, Prefix under And, empty defaults: still in sync" 0 \
    "$(exported '{"Status":"Enabled","ID":"pawtograder-daily","Filter":{"And":{"Prefix":"daily/"}},"Expiration":{"Days":7,"ExpiredObjectDeleteMarker":false}},{"Expiration":{"Days":90},"Filter":{"Prefix":"monthly/"},"ID":"pawtograder-monthly","Status":"Enabled"},{"Expiration":{"Days":30},"Filter":{"Prefix":"pawtograder-"},"ID":"pawtograder-legacy-root","Status":"Enabled"}')"
  assert_plan "no lifecycle config: import ours" 10 \
    '{"status":"error","error":{"cause":{"error":{"Code":"NoSuchLifecycleConfiguration"}}}}' '"pawtograder-daily"'
  assert_plan "0.3.27 bucket-wide days rule removed, ops noncurrent rule kept" 10 \
    "$(exported '{"Expiration":{"Days":30},"ID":"old","Status":"Enabled"},'"$NONCUR")" '"ops-noncurrent"' '"ID": "old"'
  assert_plan "bucket-wide DATE expiry removed" 10 \
    "$(exported "$OWNED"',{"Expiration":{"Date":"2027-01-01T00:00:00Z"},"Filter":{"Prefix":""},"ID":"dated","Status":"Enabled"}')" \
    '"pawtograder-monthly"' '"dated"'
  assert_plan "expiry on a prefix covering monthly/ removed" 10 \
    "$(exported "$OWNED"',{"Expiration":{"Days":3},"Filter":{"Prefix":"mon"},"ID":"short","Status":"Enabled"}')" '' '"short"'
  assert_plan "expiry on a prefix INSIDE monthly/ removed" 10 \
    "$(exported "$OWNED"',{"Expiration":{"Days":3},"Filter":{"Prefix":"monthly/pawtograder-2025"},"ID":"inner","Status":"Enabled"}')" '' '"inner"'
  assert_plan "expiry on an unrelated prefix kept" 0 \
    "$(exported "$OWNED"',{"Expiration":{"Days":3},"Filter":{"Prefix":"scratch/"},"ID":"other","Status":"Enabled"}')"
  # S3 ignores a disabled rule, and ops disable rules to stage or debug them.
  assert_plan "DISABLED overlapping expiry kept" 0 \
    "$(exported "$OWNED"',{"Expiration":{"Days":3},"ID":"staged","Status":"Disabled"}')"
  # One rule may carry both actions; only the current-version Expiration
  # conflicts, so the noncurrent action must survive under the same ID.
  assert_plan "bucket-wide Expiration + Noncurrent rule: Expiration dropped, noncurrent kept" 10 \
    "$(exported '{"Expiration":{"Days":30},"NoncurrentVersionExpiration":{"NoncurrentDays":1},"ID":"combo","Status":"Enabled"}')" \
    '{"NoncurrentVersionExpiration": {"NoncurrentDays": 1}, "ID": "combo", "Status": "Enabled"}' '"Days": 30}, "NoncurrentVersionExpiration"'
  assert_plan "split rule is in sync on the next run" 0 \
    "$(exported "$OWNED"',{"NoncurrentVersionExpiration":{"NoncurrentDays":1},"ID":"combo","Status":"Enabled"}')"
  assert_plan "tag-filtered expiry kept (dumps are never tagged)" 0 \
    "$(exported "$OWNED"',{"Expiration":{"Days":3},"Filter":{"Tag":{"Key":"tmp","Value":"1"}},"ID":"tagged","Status":"Enabled"}')"
  assert_plan "owned rule that gained a tag condition is drift" 10 \
    "$(exported '{"Expiration":{"Days":7},"Filter":{"And":{"Prefix":"daily/","Tags":[{"Key":"k","Value":"v"}]}},"ID":"pawtograder-daily","Status":"Enabled"},{"Expiration":{"Days":90},"Filter":{"Prefix":"monthly/"},"ID":"pawtograder-monthly","Status":"Enabled"},{"Expiration":{"Days":30},"Filter":{"Prefix":"pawtograder-"},"ID":"pawtograder-legacy-root","Status":"Enabled"}')" \
    '' '"Tags"'
  assert_plan "owned rule with the wrong days is drift" 10 \
    "$(exported "${OWNED/\"Days\":7/\"Days\":30}")" '"Days": 7'
  assert_plan "AccessDenied export stops instead of importing" 1 \
    '{"status":"error","error":{"cause":{"error":{"Code":"AccessDenied"}}}}'
  assert_plan "non-JSON export stops instead of importing" 1 'mc: <ERROR> dial tcp: connection refused'
  # check: the read-back must hold the WHOLE merged config, ops rules included.
  MERGED_DOC="{\"Rules\":[$OWNED,$NONCUR]}"
  if python3 "$PLANNER_DIR/planner.py" check "$MERGED_DOC" "$(exported "$NONCUR,$OWNED")"; then
    echo "ok   [planner: check passes on a full read-back]"
  else echo "FAIL [planner: check rejected a matching read-back]"; FAILED=1; fi
  if python3 "$PLANNER_DIR/planner.py" check "$MERGED_DOC" "$(exported "$OWNED")"; then
    echo "FAIL [planner: check passed although the server dropped the ops rule]"; FAILED=1
  else echo "ok   [planner: check fails when the server drops an ops rule]"; fi
else
  echo "FAIL [planner]: could not render backup.yaml or extract the planner"
  echo "       got: $(grep -oiE 'Error:.*' "$ERRFILE" | head -1)"
  FAILED=1
fi
rm -rf "$PLANNER_DIR"

# assert_exporter_metric "<block>" "<column>" [<label>...]
# postgres_exporter names every custom metric `<block key>_<column name>`, so the
# queries.yaml block key and the column name TOGETHER are the metric name that
# Grafana panels and alert rules query — a block rename that looks like tidying
# silently blanks a dashboard.
#
# The four metrics pinned below moved off the `metrics` edge function, which
# Prometheus scraped once per functions pod (32 replicas in prod, ~1.07
# scrapes/sec, 77.7% of all database execution time). Their block/column splits
# were chosen to land on the pre-existing names, not for elegance — hence e.g.
# block `pawtograder_db_dead` + column `tuples`. Label names are pinned too:
# panels legend on them and alert rules can match on them.
assert_exporter_metric() {
  local block="$1" column="$2"; shift 2
  local label="exporter metric ${block}_${column}"
  if ! helm template t "$CHART" "${BASE[@]}" \
      --set monitoring.enabled=true --set monitoring.prometheusRules.labels.release=kps \
      --show-only templates/postgres-exporter-queries.yaml >"$OUTFILE" 2>"$ERRFILE"; then
    echo "FAIL [$label]: render was REFUSED but should have succeeded"
    echo "       got: $(grep -oiE 'Error:.*' "$ERRFILE" | head -1)"
    FAILED=1
    return
  fi
  # Slice this block's stanza out of the embedded queries.yaml: queries.yaml is a
  # YAML literal inside the ConfigMap, so blocks sit at exactly 4 spaces and the
  # next 4-space key ends the stanza. Anchoring on the exact key keeps
  # `pawtograder_db_buffer_cache` from matching `pawtograder_db_buffer_cache_total`.
  local stanza
  stanza="$(awk -v b="    $block:" '
    $0 == b { inb = 1; next }
    inb && /^    [^ ]/ { exit }
    inb { print }
  ' "$OUTFILE")"
  if [ -z "$stanza" ]; then
    echo "FAIL [$label]: queries.yaml has no block named '$block'"
    FAILED=1
    return
  fi
  local bad=0
  if ! printf '%s\n' "$stanza" | grep -qE "^        - $column:$"; then
    echo "FAIL [$label]: block '$block' declares no column '$column'"
    bad=1
  fi
  local lbl
  for lbl in "$@"; do
    # The column key, then the two lines under it (usage, description). A LABEL
    # column must render usage: "LABEL" so the exporter turns it into a label
    # rather than a second metric.
    if ! printf '%s\n' "$stanza" | grep -A2 -E "^        - $lbl:$" | grep -qF 'usage: "LABEL"'; then
      echo "FAIL [$label]: block '$block' does not expose '$lbl' as a LABEL"
      bad=1
    fi
  done
  if [ "$bad" -ne 0 ]; then FAILED=1; else echo "ok   [$label]"; fi
}

echo "== postgres_exporter metric names moved off the edge function are pinned =="
assert_exporter_metric pawtograder_db_buffer_cache bytes relname
assert_exporter_metric pawtograder_db_buffer_cache_total used_bytes
assert_exporter_metric pawtograder_db_dead tuples relname
assert_exporter_metric pawtograder_vacuum alert check severity table_name

# assert_exporter_all_master
# Every custom query block in the exporter's queries.yaml must set `master: true`.
#
# The sidecar runs PG_EXPORTER_AUTO_DISCOVER_DATABASES=true, so without it a
# block runs once per discovered database. Every query in that file is either
# cluster-wide (pg_stat_statements, pg_buffercache, pg_settings,
# pg_stat_replication) or specific to the application database (public.classes,
# public.submissions, public.help_requests, the pawtograder_* functions), so
# per-database execution is wrong in all of them.
#
# Latent on the currently deployed supabase/postgres 17.4.x: the discovery query
# excludes templates, and prod has only `postgres`, `template0` and `template1`,
# so nothing is discovered (prod pg_exporter_last_scrape_error is 0, one `server`
# label value). On 17.6.x and later Supabase adds `_supabase` and
# `storage_vectors`, and then four of these blocks error once per discovered
# database on every scrape and pawtograder_table_sizes runs against the wrong
# databases — so this is a prerequisite for the next Postgres image bump. It also
# guards worse than noise: the `server` label is only host:port
# (parseFingerprint, no database name), so databases on one instance are
# indistinguishable by label, and the first query that returns a row from a
# second database yields a duplicate label set — which makes the exporter return
# HTTP 500 for the WHOLE /metrics endpoint, taking down all postgres metrics.
#
# Blanket assertion on purpose. A future block that genuinely means something
# different per database is fine, but it has to be added to ALLOW_NO_MASTER here
# with a reason, so the decision is deliberate and reviewable instead of a
# forgotten default.
assert_exporter_all_master() {
  local label="every exporter query block sets master: true"
  # Blocks legitimately exempt (per-database by design). Space-separated.
  local ALLOW_NO_MASTER=""
  if ! helm template t "$CHART" "${BASE[@]}" \
      --set monitoring.enabled=true --set monitoring.prometheusRules.labels.release=kps \
      --show-only templates/postgres-exporter-queries.yaml >"$OUTFILE" 2>"$ERRFILE"; then
    echo "FAIL [$label]: render was REFUSED but should have succeeded"
    echo "       got: $(grep -oiE 'Error:.*' "$ERRFILE" | head -1)"
    FAILED=1
    return
  fi
  # Slice out just the queries.yaml literal: starts after `queries.yaml: |` and
  # ends at the next document separator. Keeps the 4-space block scan below from
  # straying into the Service/ServiceMonitor manifests further down the file.
  local queries
  queries="$(awk '
    /^  queries\.yaml: \|$/ { inq = 1; next }
    inq && /^---$/ { exit }
    inq { print }
  ' "$OUTFILE")"
  if [ -z "$queries" ]; then
    echo "FAIL [$label]: could not find the queries.yaml literal in the rendered ConfigMap"
    FAILED=1
    return
  fi
  # One line per block: "<name> <has_master>". A 4-space key with no value opens
  # a block; `master: true` at 6 spaces belongs to the block currently open.
  local report
  report="$(printf '%s\n' "$queries" | awk '
    /^    [a-z_]+:$/ { if (blk != "") print blk, has; blk = substr($1, 1, length($1) - 1); has = 0; next }
    /^      master: true$/ { has = 1 }
    END { if (blk != "") print blk, has }
  ')"
  local nblocks bad=0 name flag
  nblocks="$(printf '%s\n' "$report" | grep -c . || true)"
  if [ "$nblocks" -lt 10 ]; then
    echo "FAIL [$label]: only parsed $nblocks query blocks — the scan looks broken, not the file"
    FAILED=1
    return
  fi
  while read -r name flag; do
    [ -z "$name" ] && continue
    if [ "$flag" != "1" ] && ! printf ' %s ' "$ALLOW_NO_MASTER" | grep -qF " $name "; then
      echo "FAIL [$label]: block '$name' does not set master: true (and is not in ALLOW_NO_MASTER)"
      bad=1
    fi
  done <<EOF
$report
EOF
  if [ "$bad" -ne 0 ]; then FAILED=1; else echo "ok   [$label] ($nblocks blocks)"; fi
}

assert_exporter_all_master

# assert_no_liveness_probe "<label>" "<template>" <extra --set args...>
# The postgres primary and its replica must render NO livenessProbe, and must
# still render a readinessProbe.
#
# On 2026-08-27 the hardcoded liveness probes killed BOTH pods during a transient
# NetApp NFS stall caused by network maintenance — the primary at 14:02:44 and
# postgres-replica-0 at 17:18:18. Each template carried periodSeconds 10 /
# timeoutSeconds 5 with failureThreshold unset, so both inherited the Kubernetes
# default of 3 and had only ~30s of tolerance. The shutdown checkpoint one second
# after the primary was killed flushed 1397 buffers in 0.122s (sync 0.002s), so
# storage was already healthy: the probe's patience ran out about a second before
# the problem cleared itself. Each misfire cost the 4GB warm buffer pool, every
# connection, and a hard exit of all three realtime pods.
#
# Restarting a single-writer Postgres cannot fix external storage, so waiting is
# strictly better. Loosening was rejected because pg_isready ALSO exits non-zero
# during crash recovery ("rejecting connections"), and on this ~29 GB database WAL
# replay can outlast any sane liveness window — the probe would then kill the pod
# mid-recovery, each kill leaving more WAL to replay than the last.
#
# This assertion exists so that cannot be silently undone. Readiness is asserted
# present in the same breath, because removing THAT would be the opposite mistake:
# it is the non-destructive half of the signal. Rationale lives in
# templates/postgres-statefulset.yaml.
assert_no_liveness_probe() {
  local label="$1" template="$2"; shift 2
  if ! helm template t "$CHART" "${BASE[@]}" "$@" --show-only "$template" >"$OUTFILE" 2>"$ERRFILE"; then
    echo "FAIL [$label]: render was REFUSED but should have succeeded"
    echo "       got: $(grep -oiE 'Error:.*' "$ERRFILE" | head -1)"
    FAILED=1
    return
  fi
  local bad=0
  if grep -qE '^[[:space:]]*livenessProbe:' "$OUTFILE"; then
    echo "FAIL [$label]: $template renders a livenessProbe — see the note above and in postgres-statefulset.yaml"
    bad=1
  fi
  if ! grep -qE '^[[:space:]]*readinessProbe:' "$OUTFILE"; then
    echo "FAIL [$label]: $template renders NO readinessProbe — that is the half we must keep"
    bad=1
  fi
  if [ "$bad" -ne 0 ]; then FAILED=1; else echo "ok   [$label]"; fi
}

echo "== postgres liveness probes stay removed (2026-08-27 incident) =="
assert_no_liveness_probe "postgres primary has no livenessProbe, keeps readinessProbe" \
  templates/postgres-statefulset.yaml
assert_no_liveness_probe "postgres replica has no livenessProbe, keeps readinessProbe" \
  templates/postgres-replica.yaml \
  --set postgres.replica.enabled=true \
  --set postgres.replica.persistence.storageClass=lp \
  --set postgres.walg.enabled=true \
  --set postgres.walg.s3Prefix=s3://b/walg

echo "== rendered hardening (redis securityContext, smtp-relay SA token) =="
assert_rendered_contains "internal redis pod runs non-root with a securityContext" \
  templates/redis.yaml "runAsNonRoot: true" \
  --set redis.provider=internal
assert_rendered_contains "smtp-relay does not automount the SA token" \
  templates/smtp-relay.yaml "automountServiceAccountToken: false" \
  --set auth.smtp.enabled=true --set auth.smtp.relay.enabled=true \
  --set auth.smtp.relay.downstream=lxc.example.edu:2525

# ---------------------------------------------------------------------------
# Handout sync worker (templates/handout-sync-worker*.yaml). This pod holds the
# GitHub App private key and the service-role key while running git against
# student-controlled repositories, so its spec §8.5 hardening is pinned here
# rather than trusted to survive edits. Each property below is one line in the
# manifest that a refactor could drop without anything else failing.
# ---------------------------------------------------------------------------
echo "== handout sync worker: hardening, env allowlist, egress =="
HSW=(--set handoutSyncWorker.enabled=true
     --set 'handoutSyncWorker.networkPolicy.clusterCIDRs={10.244.0.0/16,10.96.0.0/12}')
HSW_T=templates/handout-sync-worker.yaml
HSW_NP=templates/handout-sync-worker-networkpolicy.yaml

# Off by default: the template renders nothing at all, which --show-only
# reports as an error, so check the full render instead.
if helm template t "$CHART" "${BASE[@]}" 2>"$ERRFILE" | grep -q 'component: handout-sync-worker'; then
  echo "FAIL [worker is off by default]: a default render contains handout-sync-worker objects"
  FAILED=1
else
  echo "ok   [worker is off by default]"
fi
for want in "automountServiceAccountToken: false" "readOnlyRootFilesystem: true" \
            "allowPrivilegeEscalation: false" "runAsNonRoot: true" "runAsUser: 10001" \
            "type: RuntimeDefault" 'drop: ["ALL"]' "sizeLimit: 32Gi" "enableServiceLinks: false" \
            "terminationGracePeriodSeconds: 300" "path: /healthz"; do
  assert_rendered_contains "worker renders: $want" "$HSW_T" "$want" "${HSW[@]}"
done
# The allowlist is the point: envFrom would hand the pod every credential in
# the edge functions Secret (Discord, Canvas, LLM, SMTP, ...).
assert_rendered_lacks "worker never envFroms a Secret" "$HSW_T" "envFrom:" "${HSW[@]}"
for gone in GITHUB_OAUTH_CLIENT_SECRET GITHUB_WEBHOOK_SECRET END_TO_END_SECRET \
            SUPABASE_DB_URL POSTGRES_PASSWORD SUPABASE_ANON_KEY; do
  assert_rendered_lacks "worker env omits $gone" "$HSW_T" "name: $gone" "${HSW[@]}"
done
assert_rendered_contains "worker image tag follows the edge functions tag" "$HSW_T" \
  "handout-sync-worker:v1.0.0" "${HSW[@]}"
assert_rendered_contains "worker is a maintenance writer (replicas 0 under the posture)" "$HSW_T" \
  "replicas: 0" "${HSW[@]}" --set maintenance.enabled=true --set maintenance.active=true

assert_rendered_contains "worker passes the shutdown grace to the process" "$HSW_T" \
  "HANDOUT_SYNC_SHUTDOWN_GRACE_SECONDS" "${HSW[@]}"
assert_refused "worker refuses a grace period that cannot cover the shutdown wait" \
  "terminationGracePeriodSeconds=250 is below shutdownGraceSeconds (240) + 30" \
  "${HSW[@]}" --set handoutSyncWorker.terminationGracePeriodSeconds=250
assert_refused "worker refuses a shutdown wait as long as a job" \
  "shutdownGraceSeconds=900 is not below jobDeadlineSeconds" \
  "${HSW[@]}" --set handoutSyncWorker.shutdownGraceSeconds=900 \
  --set handoutSyncWorker.terminationGracePeriodSeconds=1000
assert_refused "worker refuses a heartbeat that cannot miss a beat" \
  "must be at least 5 and at most half of visibilityTimeoutSeconds" \
  "${HSW[@]}" --set handoutSyncWorker.heartbeatSeconds=90
assert_refused "worker refuses a size ceiling /work cannot hold three times" \
  "does not fit in the 40% of workSizeLimit=10Gi" \
  "${HSW[@]}" --set handoutSyncWorker.workSizeLimit=10Gi
# Codex R1 (PR #1181). The budget is per in-flight job, and a repository seed is
# the largest: source, target, and handout objects with pack scratch, so
# concurrency x 3 x maxRepoKib. Counting one job, or 2 x, must not come back.
assert_refused "worker disk budget scales with concurrency" \
  "handoutSyncWorker.concurrency=8 x 3 x maxRepoKib=2097152 (49152 MiB) does not fit" \
  "${HSW[@]}" --set handoutSyncWorker.concurrency=8
assert_refused "worker disk budget refuses the old 70% mark at the shipped concurrency" \
  "(12288 MiB) does not fit in the 30% of workSizeLimit=32Gi (9830 MiB)" \
  "${HSW[@]}" --set handoutSyncWorker.workEvictPercent=70
assert_renders "worker disk budget: 8 jobs fit once /work is sized for them" \
  "${HSW[@]}" --set handoutSyncWorker.concurrency=8 --set handoutSyncWorker.workSizeLimit=128Gi
# 29Gi leaves 11878 MiB, which held 2 x (8192 MiB) but not 3 x; 31Gi leaves 12697.
assert_refused "worker disk budget is 3 x maxRepoKib, not 2 x" \
  "concurrency=2 x 3 x maxRepoKib=2097152 (12288 MiB) does not fit in the 40% of workSizeLimit=29Gi (11878 MiB)" \
  "${HSW[@]}" --set handoutSyncWorker.workSizeLimit=29Gi
assert_renders "worker disk budget: a /work just above 3 x maxRepoKib is accepted" \
  "${HSW[@]}" --set handoutSyncWorker.workSizeLimit=31Gi
# (The shipped examples are checked against it after MAINT_PROD_PINS, below.)
assert_refused "worker refuses a floating image tag in production" \
  "handoutSyncWorker.image.tag=\"main-latest\" is a floating tag" \
  "${HSW[@]}" --set handoutSyncWorker.image.tag=main-latest

# Egress (D2). Plain form: 443 only to addresses outside the cluster ranges.
assert_refused "plain egress policy refuses an empty clusterCIDRs" \
  "handoutSyncWorker.networkPolicy.clusterCIDRs is empty" \
  --set handoutSyncWorker.enabled=true
assert_rendered_contains "plain egress policy excepts the cluster ranges from 443" "$HSW_NP" \
  "10.96.0.0/12" "${HSW[@]}"
# Cilium form replaces, never joins, the plain one: allow rules union, so the
# plain policy's wide 443 rule would make the FQDN list meaningless.
assert_rendered_contains "cilium egress policy narrows 443 to GitHub by FQDN" "$HSW_NP" \
  'matchName: "codeload.github.com"' --set handoutSyncWorker.enabled=true \
  --set handoutSyncWorker.networkPolicy.cilium.enabled=true
assert_rendered_lacks "cilium mode renders no plain NetworkPolicy beside it" "$HSW_NP" \
  "kind: NetworkPolicy" --set handoutSyncWorker.enabled=true \
  --set handoutSyncWorker.networkPolicy.cilium.enabled=true
# Codex R1 (PR #1181). Every 443 ipBlock carries the private and cluster ranges
# as `except`, and the API server rejects an exception outside its parent CIDR,
# so the plain form accepts only the per-family catch-alls.
assert_refused "plain egress refuses a narrow externalCIDRs entry" \
  'externalCIDRs entry "140.82.112.0/20" is not 0.0.0.0/0 or ::/0' \
  "${HSW[@]}" --set 'handoutSyncWorker.networkPolicy.externalCIDRs={140.82.112.0/20}'
assert_refused "plain egress refuses an empty externalCIDRs (no peers = every destination)" \
  "handoutSyncWorker.networkPolicy.externalCIDRs is empty" \
  "${HSW[@]}" --set 'handoutSyncWorker.networkPolicy.externalCIDRs=null'
assert_rendered_contains "plain egress accepts both catch-alls" "$HSW_NP" \
  "cidr: ::/0" "${HSW[@]}" --set 'handoutSyncWorker.networkPolicy.externalCIDRs={0.0.0.0/0,::/0}'
assert_renders "cilium form ignores externalCIDRs" \
  --set handoutSyncWorker.enabled=true --set handoutSyncWorker.networkPolicy.cilium.enabled=true \
  --set 'handoutSyncWorker.networkPolicy.externalCIDRs={140.82.112.0/20}'

# --allow-net: the chart, not the image, grants the worker's
# JavaScript its network access, host by host. In a cluster whose CNI does not
# enforce NetworkPolicy this list is the only limit on that side.
assert_rendered_contains "worker args grant --allow-net host by host" "$HSW_T" \
  '"--allow-net=t-pawtograder-kong:8000,api.github.com:443,0.0.0.0:9464"' "${HSW[@]}"
assert_rendered_lacks "worker args never grant a bare --allow-net" "$HSW_T" '"--allow-net"' "${HSW[@]}"
assert_rendered_contains "worker --allow-net derives the internal Redis host" "$HSW_T" \
  ',pawtograder-redis:6379' "${HSW[@]}" --set redis.provider=internal
assert_rendered_contains "worker --allow-net carries the Sentry and extra hosts" "$HSW_T" \
  ',o1.ingest.sentry.io:443,example.org:8443"' "${HSW[@]}" \
  --set handoutSyncWorker.allowNet.sentry=o1.ingest.sentry.io:443 \
  --set 'handoutSyncWorker.allowNet.extraHosts={example.org:8443}'
assert_refused "worker refuses an --allow-net entry that is not host:port" \
  'handoutSyncWorker.allowNet: "*" is not host:port' \
  "${HSW[@]}" --set 'handoutSyncWorker.allowNet.extraHosts={*}'
HSW_DOCKERFILE="$CHART/images/handout-sync-worker/Dockerfile"
if awk '/^ENTRYPOINT/,/\]$/' "$HSW_DOCKERFILE" | grep -q -- '--allow-net'; then
  echo "FAIL [worker image grants no --allow-net of its own]: the ENTRYPOINT in $HSW_DOCKERFILE has one"
  FAILED=1
elif ! grep -qx 'CMD \[\]' "$HSW_DOCKERFILE"; then
  echo "FAIL [worker image grants no --allow-net of its own]: CMD is not empty, so the image starts without the chart's args"
  FAILED=1
else
  echo "ok   [worker image grants no --allow-net of its own]"
fi

# CodeRabbit PR #1181: Cilium FQDN allowlist must never render `toFQDNs: null`
# with an unrestricted TCP 443 rule, and Cilium mode must preserve the
# private-address restriction on TCP 443 via egressDeny.
HSW_CILIUM=(--set handoutSyncWorker.enabled=true
            --set handoutSyncWorker.networkPolicy.cilium.enabled=true)
assert_refused "cilium egress refuses an empty combined FQDN list (empty arrays)" \
  "cilium.fqdns and cilium.extraFQDNs are both empty" \
  "${HSW_CILIUM[@]}" --set-json 'handoutSyncWorker.networkPolicy.cilium.fqdns=[]' \
  --set-json 'handoutSyncWorker.networkPolicy.cilium.extraFQDNs=[]'
assert_refused "cilium egress refuses an empty combined FQDN list (null)" \
  "cilium.fqdns and cilium.extraFQDNs are both empty" \
  "${HSW_CILIUM[@]}" --set handoutSyncWorker.networkPolicy.cilium.fqdns=null \
  --set handoutSyncWorker.networkPolicy.cilium.extraFQDNs=null
assert_refused "cilium egress refuses whitespace-only FQDN entries" \
  "cilium.fqdns contains an empty or whitespace-only entry" \
  "${HSW_CILIUM[@]}" --set-json 'handoutSyncWorker.networkPolicy.cilium.fqdns=["   "]'
assert_refused "cilium egress refuses empty extraFQDNs entries" \
  "cilium.extraFQDNs contains an empty or whitespace-only entry" \
  "${HSW_CILIUM[@]}" --set-json 'handoutSyncWorker.networkPolicy.cilium.extraFQDNs=[""]'
assert_rendered_contains "cilium egress accepts FQDNs supplied via extraFQDNs alone" "$HSW_NP" \
  'matchName: "github.com"' "${HSW_CILIUM[@]}" \
  --set-json 'handoutSyncWorker.networkPolicy.cilium.fqdns=[]' \
  --set-json 'handoutSyncWorker.networkPolicy.cilium.extraFQDNs=["github.com"]'
assert_rendered_contains "cilium egress emits egressDeny for private off-cluster addresses" "$HSW_NP" \
  "egressDeny:" "${HSW_CILIUM[@]}"
for cidr in 10.0.0.0/8 172.16.0.0/12 192.168.0.0/16 100.64.0.0/10 169.254.0.0/16 127.0.0.0/8 fc00::/7 fe80::/10 ::1/128; do
  assert_rendered_contains "cilium egressDeny always denies $cidr on TCP 443" "$HSW_NP" \
    "cidr: $cidr" "${HSW_CILIUM[@]}"
done
assert_rendered_contains "cilium egress preserves DNS, Kong, and shared Redis alongside egressDeny" "$HSW_NP" \
  'port: "6379"' "${HSW_CILIUM[@]}" --set redis.provider=shared
assert_rendered_contains "cilium extraEgress private TCP 443 CIDR is carved out of egressDeny" "$HSW_NP" \
  "except:" "${HSW_CILIUM[@]}" \
  --set-json 'handoutSyncWorker.networkPolicy.cilium.extraEgress=[{"toCIDR":["192.168.50.20/32"],"toPorts":[{"ports":[{"port":"443","protocol":"TCP"}]}]}]'
assert_rendered_lacks "cilium extraEgress private non-443 CIDR is NOT carved out of TCP 443 egressDeny" "$HSW_NP" \
  "except:" "${HSW_CILIUM[@]}" \
  --set-json 'handoutSyncWorker.networkPolicy.cilium.extraEgress=[{"toCIDR":["192.168.50.20/32"],"toPorts":[{"ports":[{"port":"8443","protocol":"TCP"}]}]}]'
assert_refused "cilium extraEgress refuses a catch-all IPv4 supernet on TCP 443" \
  "is broader than private range" "${HSW_CILIUM[@]}" \
  --set-json 'handoutSyncWorker.networkPolicy.cilium.extraEgress=[{"toCIDR":["0.0.0.0/0"]}]'
assert_refused "cilium extraEgress refuses a catch-all IPv6 supernet on TCP 443" \
  "is broader than an IPv6 private range" "${HSW_CILIUM[@]}" \
  --set-json 'handoutSyncWorker.networkPolicy.cilium.extraEgress=[{"toCIDR":["::/0"]}]'
assert_refused "cilium extraEgress refuses toCIDRSet with except inside a private range on TCP 443" \
  "must not combine \`except\` with TCP 443 access" "${HSW_CILIUM[@]}" \
  --set-json 'handoutSyncWorker.networkPolicy.cilium.extraEgress=[{"toCIDRSet":[{"cidr":"192.168.50.0/24","except":["192.168.50.1/32"]}]}]'

# The generic aging rule must exclude handout_sync, or one stuck sync pages twice.
assert_rendered_contains "handout_sync has its own aging rule" templates/prometheus-rules.yaml \
  'queue="handout_sync"}[15m])) * 60 < -0.5' \
  --set monitoring.enabled=true --set monitoring.prometheusRules.labels.release=kps

# Review round 2 (2026-11-01). Each case below failed on the round-1 chart.
MON=(--set monitoring.enabled=true --set monitoring.prometheusRules.labels.release=kps)

# (1) "443 outside the cluster" must not mean "443 to the LAN". The clusterCIDRs
# are only the pod/service ranges; the network around a self-hosted cluster
# usually sits on private addresses outside them. These are hardcoded in the
# template, so no values file can drop one.
for cidr in 10.0.0.0/8 172.16.0.0/12 192.168.0.0/16 100.64.0.0/10 169.254.0.0/16 127.0.0.0/8; do
  assert_rendered_contains "plain egress 443 rule always excepts $cidr" "$HSW_NP" \
    "$cidr" "${HSW[@]}" --set 'handoutSyncWorker.networkPolicy.clusterCIDRs={172.31.0.0/16}'
done

# (2) Worker ingress is the worker policy's job, not the release-wide one's:
# without networkPolicy.enabled (staging) nothing else restricts it, and with it
# the same-release rule would open every worker port to web, edge and Studio.
assert_rendered_contains "worker policy restricts ingress as well as egress" "$HSW_NP" \
  'policyTypes: ["Ingress", "Egress"]' "${HSW[@]}"
assert_rendered_contains "worker ingress admits only the metrics port" "$HSW_NP" \
  "port: metrics" "${HSW[@]}" "${MON[@]}"
assert_rendered_contains "worker admits no ingress at all when monitoring is off" "$HSW_NP" \
  "ingress: []" "${HSW[@]}"
# Both release-wide allow rules must leave the worker out (two matches).
if [ "$(helm template t "$CHART" "${BASE[@]}" --set networkPolicy.enabled=true "${HSW[@]}" "${MON[@]}" \
        --show-only templates/networkpolicy.yaml 2>"$ERRFILE" | grep -c 'values: \[handout-sync-worker\]')" = 2 ]; then
  echo "ok   [release-wide same-release and monitoring rules leave the worker out]"
else
  echo "FAIL [release-wide same-release and monitoring rules leave the worker out]: expected the NotIn exclusion on both"
  FAILED=1
fi
# Codex R1 (PR #1181). With the worker's own policy off, nothing else admits
# Prometheus, so the release-wide rules must select the worker again.
if helm template t "$CHART" "${BASE[@]}" --set networkPolicy.enabled=true "${HSW[@]}" "${MON[@]}" \
     --set handoutSyncWorker.networkPolicy.enabled=false \
     --show-only templates/networkpolicy.yaml >"$OUTFILE" 2>"$ERRFILE" \
   && ! grep -q 'handout-sync-worker' "$OUTFILE" && grep -q 'allow-monitoring' "$OUTFILE"; then
  echo "ok   [worker policy off: release-wide rules no longer exclude the worker]"
else
  echo "FAIL [worker policy off: release-wide rules no longer exclude the worker]: exclusion still rendered, or render failed"
  FAILED=1
fi
assert_rendered_contains "cilium worker policy restricts ingress to the monitoring namespace" "$HSW_NP" \
  "k8s:io.cilium.k8s.namespace.labels.kubernetes.io/metadata.name" \
  --set handoutSyncWorker.enabled=true --set handoutSyncWorker.networkPolicy.cilium.enabled=true "${MON[@]}"
assert_refused "worker ingress refuses an empty monitoring namespace selector" \
  "networkPolicy.monitoringNamespaceSelector must be non-empty" \
  "${HSW[@]}" "${MON[@]}" --set networkPolicy.monitoringNamespaceSelector=null

# (5) Threshold validation that a zero slipped through, plus the cross-checks.
assert_refused "a zero handout_sync drain floor is refused" \
  "handoutSyncDrainMessagesPerMinute=0 must be above 0" \
  "${MON[@]}" --set monitoring.prometheusRules.handoutSyncDrainMessagesPerMinute=0
# Codex R1 (PR #1181): `default 3` read a deliberate 0 as unset.
assert_rendered_contains "a zero handout_sync DLQ growth threshold is kept" templates/prometheus-rules.yaml \
  'queue="handout_sync_dlq"})[1h:5m]) > 0' \
  "${MON[@]}" --set monitoring.prometheusRules.handoutSyncDlqGrowthPerHour=0
assert_rendered_contains "handout_sync DLQ growth threshold defaults to 3 when unset" templates/prometheus-rules.yaml \
  'queue="handout_sync_dlq"})[1h:5m]) > 3' \
  "${MON[@]}" --set monitoring.prometheusRules.handoutSyncDlqGrowthPerHour=null
assert_refused "a zero /work usage ratio is refused" \
  "handoutSyncWorkUsageRatio=0 must be in (0, 1]" \
  "${MON[@]}" --set monitoring.prometheusRules.handoutSyncWorkUsageRatio=0
assert_refused "a /work usage ratio at or below the cache eviction mark is refused" \
  "is not above handoutSyncWorker.workEvictPercent" \
  "${HSW[@]}" "${MON[@]}" --set monitoring.prometheusRules.handoutSyncWorkUsageRatio=0.6
# Empty is refused outright (#1025) rather than read as "use the default":
# blanking a threshold looks like switching its alert off and changes nothing.
# Deleting the key (null, below) is the way to ask for the default.
assert_refused "empty /work usage ratio is refused, not defaulted" \
  "monitoring.prometheusRules.handoutSyncWorkUsageRatio is empty" \
  "${HSW[@]}" "${MON[@]}" --set-string 'monitoring.prometheusRules.handoutSyncWorkUsageRatio='
assert_refused "null /work usage ratio applies 0.85 default before eviction-mark check" \
  "handoutSyncWorkUsageRatio=0.85 is not above handoutSyncWorker.workEvictPercent (90%)" \
  "${HSW[@]}" "${MON[@]}" --set handoutSyncWorker.workSizeLimit=128Gi \
  --set handoutSyncWorker.workEvictPercent=90 \
  --set monitoring.prometheusRules.handoutSyncWorkUsageRatio=null
assert_rendered_contains "null /work usage ratio defaults to 0.85 with default eviction mark" \
  templates/prometheus-rules.yaml '}) > 0.85' \
  "${HSW[@]}" "${MON[@]}" --set monitoring.prometheusRules.handoutSyncWorkUsageRatio=null
assert_rendered_contains "worker ephemeral-storage request is derived from /work + /tmp" "$HSW_T" \
  "ephemeral-storage: 33024Mi" "${HSW[@]}"
assert_refused "a hand-set ephemeral-storage request is refused" \
  "resources.requests.ephemeral-storage is computed by the chart" \
  "${HSW[@]}" --set 'handoutSyncWorker.resources.requests.ephemeral-storage=5Gi'

# (6) processEnvelope injects DLQ failures when NODE_ENV != production and
# INJECT_DLQ_FAILURE=1. The worker pins the first and refuses the second.
assert_rendered_contains "worker pins NODE_ENV=production" "$HSW_T" \
  "name: NODE_ENV" "${HSW[@]}"
assert_refused "worker refuses INJECT_DLQ_FAILURE in extraEnv" \
  "handoutSyncWorker.extraEnv must not set INJECT_DLQ_FAILURE" \
  "${HSW[@]}" --set 'handoutSyncWorker.extraEnv[0].name=INJECT_DLQ_FAILURE' \
  --set-string 'handoutSyncWorker.extraEnv[0].value=1'
# Codex R2 (PR #1181): extraEnv cannot override chart-managed vars validated by
# coherence checks, storage sizes must be positive whole Gi/Mi, and maxRepoKib
# must be a positive integer.
assert_refused "worker refuses chart-managed HANDOUT_SYNC_CONCURRENCY in extraEnv" \
  "handoutSyncWorker.extraEnv must not set chart-managed HANDOUT_SYNC_CONCURRENCY" \
  "${HSW[@]}" --set 'handoutSyncWorker.extraEnv[0].name=HANDOUT_SYNC_CONCURRENCY' \
  --set-string 'handoutSyncWorker.extraEnv[0].value=8'
assert_refused "worker refuses fractional tmpSizeLimit (0.5Gi)" \
  "handoutSyncWorker.tmpSizeLimit=\"0.5Gi\" must be a positive whole number of Gi or Mi" \
  "${HSW[@]}" --set handoutSyncWorker.tmpSizeLimit=0.5Gi
assert_refused "worker refuses fractional workSizeLimit (20.5Gi)" \
  "handoutSyncWorker.workSizeLimit=\"20.5Gi\" must be a positive whole number of Gi or Mi" \
  "${HSW[@]}" --set handoutSyncWorker.workSizeLimit=20.5Gi
assert_refused "worker refuses zero maxRepoKib" \
  "handoutSyncWorker.maxRepoKib=0 must be a positive integer" \
  "${HSW[@]}" --set handoutSyncWorker.maxRepoKib=0
assert_refused "worker refuses negative maxRepoKib" \
  "handoutSyncWorker.maxRepoKib=-1 must be a positive integer" \
  "${HSW[@]}" --set handoutSyncWorker.maxRepoKib=-1
assert_refused "worker refuses non-numeric maxRepoKib" \
  "handoutSyncWorker.maxRepoKib=abc must be a positive integer" \
  "${HSW[@]}" --set-string handoutSyncWorker.maxRepoKib=abc
echo "== edge-function envFrom Secrets are never mandatory =="
assert_edge_envfrom_optional "edge-functions deployment envFrom is optional" \
  templates/edge-functions.yaml
assert_edge_envfrom_optional "edge-function channels envFrom is optional" \
  templates/edge-functions-channels.yaml \
  --set 'channels[0].name=canary' \
  --set 'channels[0].web.image.tag=v1.0.0' \
  --set 'channels[0].web.hostname=canary.pawtograder.example.com' \
  --set 'channels[0].edgeFunctions.image.tag=v1.0.0' \
  --set channelWildcardTlsSecret=wildcard-tls

# The eszip cache is a load-INDEPENDENT term in per-pod RSS, so it sets the FLOOR
# the memory-target HPA measures against the request. At 512Mi that floor sat at
# ~992Mi against prod's 1Gi request, i.e. ~100% before any load, and the HPA
# pinned at maxReplicas 32 with CPU at 5% — see the note on eszipCacheMaxMb in
# values.yaml. 2026-08-28 halved it to 256Mi. Pin the rendered BYTES so a future
# edit cannot quietly restore 512 and re-pin the autoscaler: this is a number
# whose regression is invisible in behaviour for hours (the floor climbs with
# cache warmth after each deploy) and then permanent.
echo "== edge-function eszip byte budgets are pinned (HPA floor, 2026-08-28) =="
assert_env_value "eszip cache renders 256Mi in bytes" \
  templates/edge-functions.yaml EDGE_ESZIP_CACHE_MAX_BYTES 268435456
assert_env_value "eszip cold-load allowance renders 256Mi in bytes" \
  templates/edge-functions.yaml EDGE_ESZIP_COLD_LOAD_MAX_BYTES 268435456

# The budget assertion is the thing that makes the four terms safe to tune at all,
# so prove it still REFUSES rather than trusting that it would. 2650Mi is the exact
# sum at the current defaults (256 + 256 + 8 x 256 + 90), so one MiB below it is
# the tightest possible negative case and it also pins the arithmetic itself.
assert_refused "memory budget refuses a limit one MiB below the computed sum" \
  "+ ~90Mi Deno host = 2650Mi" \
  --set edgeFunctions.resources.limits.memory=2649Mi
assert_renders "memory budget accepts a limit exactly equal to the computed sum" \
  --set edgeFunctions.resources.limits.memory=2650Mi
# eszipColdLoadHeadroomMb must still cover the largest bundle in the image. It is
# NOT reduced alongside the cache: halving the cache makes cold reads MORE frequent.
assert_refused "cold-load allowance below the largest bundle is refused" \
  "below the 64Mi needed to cover the largest bundle" \
  --set edgeFunctions.eszipColdLoadHeadroomMb=32

# github-async-worker drain tuning. The DEFAULTS are the assertion that matters
# most: 4 / 300 are the values that were hardcoded in processBatch() before they
# became tunable, so a chart upgrade must change nothing on its own. If either
# default drifts, an install silently gets a different pgmq fan-out or visibility
# timeout than the one that was measured on 2026-09-07 (58 create_repo messages,
# 88 minutes to drain, 20 of 58 re-read against the 300s timeout).
echo "== github-async-worker drain tuning: defaults, overrides, and BOTH batch ceilings =="
assert_env_value "drain concurrency defaults to today's hardcoded 4" \
  templates/edge-functions.yaml GITHUB_ASYNC_WORKER_DRAIN_CONCURRENCY 4
assert_env_value "visibility timeout defaults to today's hardcoded 300s" \
  templates/edge-functions.yaml GITHUB_ASYNC_WORKER_VISIBILITY_TIMEOUT_SECONDS 300
# An explicit override has to actually reach the pod, and ALL THREE numbers have
# to move together: 8 x 120 = 960 is the smallest visibility timeout AND the
# smallest isolate lifetime the invariants allow at 8.
# NOTE the graceful-drain trio. An earlier version of this array stopped at
# worker.timeoutMs, and this suite then asserted that 8/960/960000 RENDERS —
# blessing a configuration that a rollout kills at the 410s default
# --graceful-exit-timeout, i.e. 550s short of the modelled batch, which is the
# same lost-archive redelivery from the shutdown path instead of the runtime.
TUNE8=(
  --set edgeFunctions.githubAsyncWorker.drainConcurrency=8
  --set edgeFunctions.githubAsyncWorker.visibilityTimeoutSeconds=960
  --set edgeFunctions.worker.timeoutMs=960000
  --set edgeFunctions.gracefulExitTimeoutSeconds=970
  --set edgeFunctions.terminationGracePeriodSeconds=990
)
assert_env_value "drain concurrency is settable" \
  templates/edge-functions.yaml GITHUB_ASYNC_WORKER_DRAIN_CONCURRENCY 8 \
  "${TUNE8[@]}"
assert_env_value "visibility timeout is settable" \
  templates/edge-functions.yaml GITHUB_ASYNC_WORKER_VISIBILITY_TIMEOUT_SECONDS 960 \
  "${TUNE8[@]}"
# Ceiling 1: the visibility timeout must cover a whole batch of `n`, not one
# message. Raising concurrency alone is the change that LOOKS like a throughput
# fix and actually multiplies mid-flight redeliveries, so it is refused outright.
assert_refused "raising concurrency without raising the visibility timeout is refused" \
  "requires visibilityTimeoutSeconds >= 960" \
  --set edgeFunctions.githubAsyncWorker.drainConcurrency=8
assert_refused "a partially-raised visibility timeout is still refused" \
  "requires visibilityTimeoutSeconds >= 720" \
  --set edgeFunctions.githubAsyncWorker.drainConcurrency=6 \
  --set edgeFunctions.githubAsyncWorker.visibilityTimeoutSeconds=719
# Ceiling 2: the ISOLATE LIFETIME (worker.timeoutMs, 400s by default) must also
# cover the modelled batch. This is a config-coherence rule — budgeting a batch
# longer than the isolate that runs it cannot hold as advice, because an overrun
# would skip the archive calls — and it is NOT a claim that isolates are being
# truncated today (that was measured and retracted). A raised concurrency plus a
# raised visibility timeout with the lifetime left at 400s is the incoherent
# combination this chart's example used to recommend.
assert_refused "8/960 with the default 400s isolate lifetime is refused" \
  "requires edgeFunctions.worker.timeoutMs >= 960000" \
  --set edgeFunctions.githubAsyncWorker.drainConcurrency=8 \
  --set edgeFunctions.githubAsyncWorker.visibilityTimeoutSeconds=960
assert_refused "8/960/960000 with the default 410s graceful exit is refused" \
  "gracefulExitTimeoutSeconds=410 is below edgeFunctions.worker.timeoutMs" \
  --set edgeFunctions.githubAsyncWorker.drainConcurrency=8 \
  --set edgeFunctions.githubAsyncWorker.visibilityTimeoutSeconds=960 \
  --set edgeFunctions.worker.timeoutMs=960000
assert_renders "8/960 renders once the isolate lifetime AND the drain cover the batch" \
  "${TUNE8[@]}"
# The same trap one step down, and the fix that does not touch concurrency at
# all: 4 x 120 = 480 needs BOTH timeouts, because the model's 480s budget for a
# batch of 4 does not fit the 400s lifetime. (Only the exact 4/300 pair below is
# exempt from that arithmetic.)
assert_refused "raising only the visibility timeout at n=4 still leaves the isolate too short" \
  "requires edgeFunctions.worker.timeoutMs >= 480000" \
  --set edgeFunctions.githubAsyncWorker.visibilityTimeoutSeconds=480
assert_refused "4/480/480000 without the matching graceful exit is refused" \
  "gracefulExitTimeoutSeconds=410 is below edgeFunctions.worker.timeoutMs" \
  --set edgeFunctions.githubAsyncWorker.visibilityTimeoutSeconds=480 \
  --set edgeFunctions.worker.timeoutMs=480000
assert_renders "4/480 renders with a 480s isolate lifetime and a 490/510 drain" \
  --set edgeFunctions.githubAsyncWorker.visibilityTimeoutSeconds=480 \
  --set edgeFunctions.worker.timeoutMs=480000 \
  --set edgeFunctions.gracefulExitTimeoutSeconds=490 \
  --set edgeFunctions.terminationGracePeriodSeconds=510
assert_renders "concurrency 6 renders at exactly 6 x 120s on both ceilings" \
  --set edgeFunctions.githubAsyncWorker.drainConcurrency=6 \
  --set edgeFunctions.githubAsyncWorker.visibilityTimeoutSeconds=720 \
  --set edgeFunctions.worker.timeoutMs=720000 \
  --set edgeFunctions.gracefulExitTimeoutSeconds=730 \
  --set edgeFunctions.terminationGracePeriodSeconds=750

# The shutdown-path rules on their own, independent of this worker: they are
# properties of the edge tier, and the defaults (410 >= 400, 430 >= 10 + 410)
# satisfy both, so these refuse nothing that exists today.
echo "== edge-function shutdown path must outlive the isolate =="
assert_renders "the default graceful-drain trio renders" \
  --set edgeFunctions.enabled=true
assert_refused "a graceful exit below the isolate lifetime is refused" \
  "gracefulExitTimeoutSeconds=300 is below edgeFunctions.worker.timeoutMs (400000ms = 400s)" \
  --set edgeFunctions.gracefulExitTimeoutSeconds=300
assert_refused "a SIGKILL backstop below preStop + graceful exit is refused" \
  "the graceful exit is decorative" \
  --set edgeFunctions.terminationGracePeriodSeconds=419
assert_refused "a raised isolate lifetime with the default graceful exit is refused" \
  "gracefulExitTimeoutSeconds=410 is below edgeFunctions.worker.timeoutMs (900000ms = 900s)" \
  --set edgeFunctions.worker.timeoutMs=900000

# The metrics coupling, now enforced at render time rather than only asserted for
# the renders this suite happens to exercise: a raised worker lifetime with the
# default 400s top bucket puts everything in the newly-permitted range into +Inf.
echo "== edge metrics buckets must reach the worker lifetime (render-time) =="
assert_refused "raising the worker lifetime with default buckets is refused when metrics are on" \
  "below edgeFunctions.worker.timeoutMs (960s)" \
  --set edgeFunctions.metrics.enabled=true \
  --set edgeFunctions.worker.timeoutMs=960000 \
  --set edgeFunctions.gracefulExitTimeoutSeconds=970 \
  --set edgeFunctions.terminationGracePeriodSeconds=990
assert_renders "the same render is accepted with a strictly-increasing list reaching 960" \
  --set edgeFunctions.metrics.enabled=true \
  "${TUNE8[@]}" \
  --set 'edgeFunctions.metrics.buckets={0.05,0.1,0.25,0.5,1,2,5,10,30,60,120,300,400,960}'
# Checking only the LAST element was not enough: main.ts's histogramBuckets
# rejects a non-positive or non-strictly-increasing list and silently falls back
# to its own default (ending at 400s), so a list that merely ENDS at 960 would be
# discarded at boot and the 400-960s range would land in +Inf regardless. The
# rule now validates the same three properties, in the same order, as main.ts.
assert_refused "a list that ends high but is not strictly increasing is refused" \
  "is not strictly increasing" \
  --set edgeFunctions.metrics.enabled=true \
  "${TUNE8[@]}" \
  --set 'edgeFunctions.metrics.buckets={0.05,1,0.5,960}'
assert_refused "a repeated bucket bound is refused (strictly, not merely non-decreasing)" \
  "is not greater than the previous" \
  --set edgeFunctions.metrics.enabled=true \
  "${TUNE8[@]}" \
  --set 'edgeFunctions.metrics.buckets={0.05,1,1,960}'
assert_refused "a zero bucket bound is refused" \
  "is not positive" \
  --set edgeFunctions.metrics.enabled=true \
  "${TUNE8[@]}" \
  --set 'edgeFunctions.metrics.buckets={0,1,2,960}'
assert_refused "a negative bucket bound is refused" \
  "is not positive" \
  --set edgeFunctions.metrics.enabled=true \
  "${TUNE8[@]}" \
  --set 'edgeFunctions.metrics.buckets={-1,1,2,960}'
# ...and the buckets are inert with metrics off, so the rule must not fire there.
assert_renders "buckets shorter than the lifetime are tolerated with metrics off" \
  "${TUNE8[@]}"
# ...but the EXACT legacy pair (4, 300) violates both ceilings and must keep
# rendering: it is what was hardcoded in the worker, so every install is already
# running it and refusing it would refuse every upgrade. The exemption is that
# pair ONLY. It used to be gated on `n > 4`, which let 4/60 and 1/60 through — a
# 60s timeout re-serves a ~280s create_repo four times over while it is still in
# flight, which is strictly worse than the status quo it was grandfathering.
assert_renders "the exact legacy pair 4/300 still renders" \
  --set edgeFunctions.githubAsyncWorker.drainConcurrency=4 \
  --set edgeFunctions.githubAsyncWorker.visibilityTimeoutSeconds=300
assert_refused "4/60 is refused (not covered by the legacy exemption)" \
  "requires visibilityTimeoutSeconds >= 480" \
  --set edgeFunctions.githubAsyncWorker.drainConcurrency=4 \
  --set edgeFunctions.githubAsyncWorker.visibilityTimeoutSeconds=60
assert_refused "1/60 is refused (not covered by the legacy exemption)" \
  "requires visibilityTimeoutSeconds >= 120" \
  --set edgeFunctions.githubAsyncWorker.drainConcurrency=1 \
  --set edgeFunctions.githubAsyncWorker.visibilityTimeoutSeconds=60
# Bounds. 0 is the dangerous one: it drains NOTHING while the lease is held and
# every heartbeat stays green, which reads as a hung queue rather than as a
# misconfiguration.
assert_refused "drain concurrency 0 is refused" \
  "would drain NOTHING" \
  --set edgeFunctions.githubAsyncWorker.drainConcurrency=0
assert_refused "drain concurrency above the 8 ceiling is refused" \
  "is outside 1-8" \
  --set edgeFunctions.githubAsyncWorker.drainConcurrency=16 \
  --set edgeFunctions.githubAsyncWorker.visibilityTimeoutSeconds=1800
assert_refused "a visibility timeout below the 60s floor is refused" \
  "is outside 60-1800" \
  --set edgeFunctions.githubAsyncWorker.visibilityTimeoutSeconds=30
assert_refused "a visibility timeout above the 1800s ceiling is refused" \
  "is outside 60-1800" \
  --set edgeFunctions.githubAsyncWorker.visibilityTimeoutSeconds=3600
# A non-numeric value must be refused here rather than left to the runtime clamp:
# the pod would come up on the default and the deploy would not do what it says.
assert_refused "a non-numeric drain concurrency is refused" \
  "must be an integer 1-8" \
  --set edgeFunctions.githubAsyncWorker.drainConcurrency=four
assert_refused "a non-numeric visibility timeout is refused" \
  "must be an integer 60-1800" \
  --set edgeFunctions.githubAsyncWorker.visibilityTimeoutSeconds=5m

# The HPA controller applies a default 10% tolerance, so a target of 100 is a dead
# band of 90-110%. The edge tier's load-independent floor sat inside that band,
# which wedged scaling in BOTH directions: it could not scale down (needs <90%) and
# at 109% under load it could not scale up (needs >110%). 80 puts the band at
# 72-88%, between the measured ~56% floor and ~146% loaded peak. Pin it so the
# value cannot drift back to a number whose dead band swallows the floor.
echo "== edge-function HPA targets are pinned (dead-band sizing, 2026-08-28) =="
assert_hpa_utilization "memory target renders 80, not 100" memory 80
assert_hpa_utilization "cpu target renders 200" cpu 200

# -----------------------------------------------------------------------------
# Workflow-metrics leader (chart 0.3.18)
# -----------------------------------------------------------------------------
# A prod-shaped install: monitoring on, several web replicas. Under those values
# the four workflow gauge families have no producer unless a leader exists, which
# is what the guards below are about.
LEADER_BASE=(
  --set monitoring.enabled=true
  --set monitoring.prometheusRules.labels.release=kps
  --set web.replicas=3
  # Undo the baseline acknowledgement: this block is where rule 4 is under test.
  --set monitoring.allowMissingWorkflowMetrics=false
)

echo "== metrics-leader validations =="
# Rule 1: the two leader mechanisms are mutually exclusive. Pinned at replicas=1
# so the pre-existing replicas>1 guard cannot be the thing that refuses it —
# otherwise this case would pass for the wrong reason.
assert_refused "both leader mechanisms at once" \
  "mutually exclusive" \
  --set monitoring.enabled=true --set monitoring.prometheusRules.labels.release=kps \
  --set web.replicas=1 --set web.metricsLeader.enabled=true --set web.workflowMetricsLeader=true
# Rule 2: without monitoring there is no METRICS_SCRAPE_TOKEN, so /api/metrics
# 503s and the leader is a pod that costs memory and does nothing.
assert_refused "metrics leader without monitoring" \
  "requires monitoring.enabled=true" \
  --set web.metricsLeader.enabled=true
# Rule 3: the leader IS the web image and reuses the web pod shape.
assert_refused "metrics leader without the web tier" \
  "requires web.enabled=true" \
  --set monitoring.enabled=true --set monitoring.prometheusRules.labels.release=kps \
  --set web.enabled=false --set web.metricsLeader.enabled=true
# Rule 4: monitoring + an enabled web tier + no leader = nine permanently empty
# panels. This one is a BREAKING upgrade for installs already in that state, so
# the message must name the exact values that clear it; assert on both.
assert_refused "multi-replica web with monitoring and no leader" \
  "exports NO workflow metrics" "${LEADER_BASE[@]}"
assert_refused "rule 4 names the leader value that fixes it" \
  "web.metricsLeader.enabled: true" "${LEADER_BASE[@]}"
assert_refused "rule 4 names the escape hatch" \
  "monitoring.allowMissingWorkflowMetrics: true" "${LEADER_BASE[@]}"
# ...and at ONE replica, which is the case the rule used to skip. Nothing sets
# METRICS_WORKFLOW_REFRESH_LEADER here either, the web ServiceMonitor scrapes
# happily, and every workflow family stays empty — the silent configuration the
# rule exists to catch, previously reachable without acknowledging anything.
assert_refused "single-replica web with monitoring and no leader" \
  "exports NO workflow metrics" \
  --set monitoring.enabled=true --set monitoring.prometheusRules.labels.release=kps \
  --set web.replicas=1 --set monitoring.allowMissingWorkflowMetrics=false
# The single-replica remedy is the flag, and the message must say so.
assert_refused "rule 4 names the single-replica remedy" \
  "set \`web.workflowMetricsLeader: true\`" \
  --set monitoring.enabled=true --set monitoring.prometheusRules.labels.release=kps \
  --set web.replicas=1 --set monitoring.allowMissingWorkflowMetrics=false

echo "== metrics-leader renders =="
assert_renders "prod shape with the dedicated leader renders" \
  "${LEADER_BASE[@]}" --set web.metricsLeader.enabled=true
assert_renders "prod shape without a leader renders once acknowledged" \
  "${LEADER_BASE[@]}" --set monitoring.allowMissingWorkflowMetrics=true
# The single-pod flag is NOT deprecated: on one replica it is strictly better
# than a dedicated leader (no extra pod) and must keep working.
assert_renders "single-replica install may still use web.workflowMetricsLeader" \
  --set monitoring.enabled=true --set monitoring.prometheusRules.labels.release=kps \
  --set web.replicas=1 --set web.workflowMetricsLeader=true \
  --set monitoring.allowMissingWorkflowMetrics=false

# The absence alert must render for EITHER leader mechanism. It used to be gated
# on the dedicated Deployment alone, which left single-replica installs with no
# coverage at all: if that web target is not scraped, the refresh-errors counter
# is absent too, so neither rule in the group can fire.
assert_rendered_contains "stale alert renders for the in-web leader" \
  templates/prometheus-rules.yaml "alert: PawtograderWorkflowMetricsStale" \
  --set monitoring.enabled=true --set monitoring.prometheusRules.labels.release=kps \
  --set web.replicas=1 --set web.workflowMetricsLeader=true \
  --set monitoring.allowMissingWorkflowMetrics=false
assert_rendered_contains "stale alert names the in-web mechanism" \
  templates/prometheus-rules.yaml "web.workflowMetricsLeader, single-replica mode" \
  --set monitoring.enabled=true --set monitoring.prometheusRules.labels.release=kps \
  --set web.replicas=1 --set web.workflowMetricsLeader=true \
  --set monitoring.allowMissingWorkflowMetrics=false
assert_rendered_contains "stale alert names the dedicated mechanism" \
  templates/prometheus-rules.yaml "web.metricsLeader.enabled" \
  "${LEADER_BASE[@]}" --set web.metricsLeader.enabled=true
# With no leader at all the absence alert is meaningless — absence IS the
# configured state — so it must not render.
assert_rendered_lacks "no stale alert without a leader" \
  templates/prometheus-rules.yaml "alert: PawtograderWorkflowMetricsStale" \
  "${LEADER_BASE[@]}" --set monitoring.allowMissingWorkflowMetrics=true

echo "== the leader env vars land on the leader and NOWHERE else =="
assert_env_value "leader renders METRICS_WORKFLOW_REFRESH_LEADER=true" \
  templates/web-metrics-leader.yaml METRICS_WORKFLOW_REFRESH_LEADER true \
  "${LEADER_BASE[@]}" --set web.metricsLeader.enabled=true
assert_env_value "leader renders the refresh interval" \
  templates/web-metrics-leader.yaml METRICS_WORKFLOW_REFRESH_INTERVAL_SECONDS 300 \
  "${LEADER_BASE[@]}" --set web.metricsLeader.enabled=true
assert_env_value "refresh interval is settable" \
  templates/web-metrics-leader.yaml METRICS_WORKFLOW_REFRESH_INTERVAL_SECONDS 60 \
  "${LEADER_BASE[@]}" --set web.metricsLeader.enabled=true \
  --set web.metricsLeader.refreshIntervalSeconds=60
# The whole point of the dedicated leader is that the ordinary web replicas are
# NOT leaders. If this leaks into web.yaml, three pods refresh the same RPCs and
# every workflow gauge reads 4x under sum().
assert_rendered_lacks "web.yaml carries no leader env" \
  templates/web.yaml "METRICS_WORKFLOW_REFRESH_LEADER" \
  "${LEADER_BASE[@]}" --set web.metricsLeader.enabled=true
assert_rendered_lacks "web.yaml carries no refresh-interval env" \
  templates/web.yaml "METRICS_WORKFLOW_REFRESH_INTERVAL_SECONDS" \
  "${LEADER_BASE[@]}" --set web.metricsLeader.enabled=true
# A channel must never become a second leader; web-channels.yaml hard-codes false.
assert_rendered_lacks "channels carry no leader env" \
  templates/web-channels.yaml "METRICS_WORKFLOW_REFRESH_LEADER" \
  "${LEADER_BASE[@]}" --set web.metricsLeader.enabled=true \
  --set 'channels[0].name=canary' \
  --set 'channels[0].web.image.tag=v1.0.0' \
  --set 'channels[0].web.hostname=canary.pawtograder.example.com' \
  --set channelWildcardTlsSecret=wildcard-tls

echo "== leader pod shape: exactly one replica, Recreate rollout =="
# Both are structural, not tuning. Two leaders double the DB load and double-count
# every global gauge; RollingUpdate briefly runs two leaders on every deploy,
# which is the same failure on a timer. `replicas` is deliberately not a value.
assert_rendered_contains "leader renders replicas: 1" \
  templates/web-metrics-leader.yaml "replicas: 1" \
  "${LEADER_BASE[@]}" --set web.metricsLeader.enabled=true
assert_rendered_contains "leader renders strategy type Recreate" \
  templates/web-metrics-leader.yaml "type: Recreate" \
  "${LEADER_BASE[@]}" --set web.metricsLeader.enabled=true
# ...and NOT a rollingUpdate block: a deep merge of web's updateStrategy over the
# leader's would leave maxSurge/maxUnavailable attached to type: Recreate, which
# the apiserver rejects outright.
assert_rendered_lacks "leader renders no rollingUpdate block" \
  templates/web-metrics-leader.yaml "rollingUpdate" \
  "${LEADER_BASE[@]}" --set web.metricsLeader.enabled=true
# `replicas` must not be reachable as a value: if someone adds the key later,
# this catches it before two leaders reach a cluster.
assert_rendered_contains "web.metricsLeader.replicas is not a knob" \
  templates/web-metrics-leader.yaml "replicas: 1" \
  "${LEADER_BASE[@]}" --set web.metricsLeader.enabled=true \
  --set web.metricsLeader.replicas=4

echo "== leader component label keeps it off every user-traffic path =="
# The distinct component label is the ONLY thing separating the leader from the
# web tier: same image, same port, same Service shape. If the leader's Service
# selector ever says component: web it silently joins the ingress backend's
# endpoints and starts serving students.
assert_rendered_contains "leader Service selects component metrics-leader" \
  templates/web-metrics-leader.yaml "app.kubernetes.io/component: metrics-leader" \
  "${LEADER_BASE[@]}" --set web.metricsLeader.enabled=true
assert_rendered_lacks "leader manifest never claims component web" \
  templates/web-metrics-leader.yaml "app.kubernetes.io/component: web" \
  "${LEADER_BASE[@]}" --set web.metricsLeader.enabled=true
assert_rendered_contains "web Service still selects component web" \
  templates/web.yaml "app.kubernetes.io/component: web" \
  "${LEADER_BASE[@]}" --set web.metricsLeader.enabled=true
assert_rendered_lacks "web manifest never claims component metrics-leader" \
  templates/web.yaml "app.kubernetes.io/component: metrics-leader" \
  "${LEADER_BASE[@]}" --set web.metricsLeader.enabled=true

echo "== leader ServiceMonitor =="
assert_rendered_contains "leader ServiceMonitor selects component metrics-leader" \
  templates/monitoring.yaml "app.kubernetes.io/component: metrics-leader" \
  "${LEADER_BASE[@]}" --set web.metricsLeader.enabled=true
# Toggleable like serviceMonitors.storage, and absent entirely without a leader.
# The toggle now needs the acknowledgement too — see the assert_refused below.
assert_rendered_lacks "no leader ServiceMonitor when the toggle is off" \
  templates/monitoring.yaml "component: metrics-leader" \
  "${LEADER_BASE[@]}" --set web.metricsLeader.enabled=true \
  --set monitoring.serviceMonitors.metricsLeader=false \
  --set monitoring.allowUnscrapedMetricsLeader=true
# A leader nobody scrapes exports NOTHING: refreshWorkflowMetrics() runs only
# while /api/metrics is being served, so with no ServiceMonitor the pod is
# healthy and the dashboard is empty. Same outcome as having no leader at all,
# one setting further along, and it must be refused the same way.
assert_refused "leader enabled with its ServiceMonitor switched off" \
  "renders a metrics leader that NOTHING SCRAPES" \
  "${LEADER_BASE[@]}" --set web.metricsLeader.enabled=true \
  --set monitoring.serviceMonitors.metricsLeader=false
assert_rendered_lacks "no leader ServiceMonitor without a leader" \
  templates/monitoring.yaml "component: metrics-leader" \
  "${LEADER_BASE[@]}" --set monitoring.allowMissingWorkflowMetrics=true

echo "== _web-workload.tpl refactor is a no-op for web.yaml and web-channels.yaml =="
assert_web_render_unchanged

# assert_edge_metrics_buckets
# EDGE_METRICS_BUCKETS is a histogram definition rendered from a values list, and
# a histogram whose bounds are not strictly increasing is not a histogram:
# histogram_quantile() consumes the cumulative _bucket series and returns
# plausible-looking garbage rather than failing, so a bad list is invisible at
# every layer above this one.
#
# The second half is the one that actually bites. edgeFunctions.worker.timeoutMs
# is the worker LIFETIME (400s by default). If the top FINITE bucket sits below
# that, every request that runs to the worker timeout lands in +Inf, and every
# quantile above wherever the real mass ends becomes an extrapolation off the last
# finite bound -- p95 and p99 stop meaning anything at exactly the moment the tier
# is in trouble. Raising worker.timeoutMs without extending the buckets is the
# realistic way to get there, which is why this is asserted rather than commented,
# and why the check is derived from the rendered timeout rather than hard-coded.
assert_edge_metrics_buckets() {
  local label="EDGE_METRICS_BUCKETS is monotonic and covers worker.timeoutMs"
  if ! helm template t "$CHART" "${BASE[@]}" \
      --set edgeFunctions.metrics.enabled=true \
      "$@" --show-only templates/edge-functions.yaml >"$OUTFILE" 2>"$ERRFILE"; then
    echo "FAIL [$label]: render was REFUSED but should have succeeded"
    echo "       got: $(grep -oiE 'Error:.*' "$ERRFILE" | head -1)"
    FAILED=1
    return
  fi
  local buckets timeout_ms
  buckets="$(grep -A1 -E '^[[:space:]]*- name: EDGE_METRICS_BUCKETS$' "$OUTFILE" \
              | grep -E '^[[:space:]]*value:' \
              | head -1 | sed -E 's/^[[:space:]]*value:[[:space:]]*"?([^"]*)"?[[:space:]]*$/\1/')"
  timeout_ms="$(grep -A1 -E '^[[:space:]]*- name: EDGE_WORKER_TIMEOUT_MS$' "$OUTFILE" \
              | grep -E '^[[:space:]]*value:' \
              | head -1 | sed -E 's/^[[:space:]]*value:[[:space:]]*"?([^"]*)"?[[:space:]]*$/\1/')"
  if [ -z "$buckets" ]; then
    echo "FAIL [$label]: EDGE_METRICS_BUCKETS is not rendered at all"
    FAILED=1
    return
  fi
  if [ -z "$timeout_ms" ]; then
    echo "FAIL [$label]: EDGE_WORKER_TIMEOUT_MS is not rendered, so the top bucket cannot be checked"
    FAILED=1
    return
  fi
  local prev="" top="" b
  local bad=0
  IFS=',' read -ra _BUCKETS <<< "$buckets"
  for b in "${_BUCKETS[@]}"; do
    b="$(echo "$b" | tr -d '[:space:]')"
    if [ -z "$b" ] || ! echo "$b" | grep -qE '^[0-9]+(\.[0-9]+)?$'; then
      echo "FAIL [$label]: bucket bound $(printf '%q' "$b") is not a positive number"
      bad=1
      break
    fi
    if [ -n "$prev" ] && ! awk -v a="$prev" -v c="$b" 'BEGIN{exit !(c>a)}'; then
      echo "FAIL [$label]: buckets are not strictly increasing ($prev then $b) in: $buckets"
      bad=1
      break
    fi
    prev="$b"
    top="$b"
  done
  if [ "$bad" -ne 0 ]; then FAILED=1; return; fi
  if ! awk -v top="$top" -v ms="$timeout_ms" 'BEGIN{exit !(top >= ms/1000)}'; then
    echo "FAIL [$label]: top finite bucket ${top}s is below worker.timeoutMs (${timeout_ms}ms)."
    echo "       Every request that hits the worker timeout would land in +Inf and the upper"
    echo "       quantiles would be an extrapolation. Extend edgeFunctions.metrics.buckets."
    FAILED=1
  else
    echo "ok   [$label]"
  fi
}

echo "== edge metrics histogram buckets =="
assert_edge_metrics_buckets
# A raised worker timeout with the default bucket list must be caught, not
# silently produce unusable quantiles.
FAILED_BEFORE="$FAILED"
FAILED=0
assert_edge_metrics_buckets --set edgeFunctions.worker.timeoutMs=900000 >/dev/null 2>&1
if [ "$FAILED" -eq 0 ]; then
  echo "FAIL [buckets shorter than the worker lifetime are refused]: the check passed but should have failed"
  FAILED=1
else
  echo "ok   [buckets shorter than the worker lifetime are refused]"
  FAILED=0
fi
FAILED="$FAILED_BEFORE"

# The gate must actually gate: no EDGE_METRICS_BUCKETS consumer without it, but
# the env var itself renders either way (the collector reads EDGE_METRICS, not
# the presence of the bucket list) so a values-only flip needs no pod respec
# beyond the one variable.
assert_env_value "EDGE_METRICS off by default" \
  templates/edge-functions.yaml EDGE_METRICS 0
assert_env_value "EDGE_METRICS on when enabled" \
  templates/edge-functions.yaml EDGE_METRICS 1 \
  --set edgeFunctions.metrics.enabled=true

echo "== WS-APP business metrics come from postgres_exporter, not the web tier =="
# postgres_exporter names a series <block>_<column>, so the block name and the
# column name TOGETHER are the metric name the dashboard queries. Renaming
# either half silently blanks six panels on app-business.json, and nothing else
# in this repo connects the two. These four assertions are that connection.
assert_rendered_contains "submissions block emits pawtograder_submissions_created_total" \
  templates/postgres-exporter-queries.yaml "pawtograder_submissions_created:" \
  --set monitoring.enabled=true --set web.metricsLeader.enabled=true \
  --set monitoring.prometheusRules.labels.release=kps
assert_rendered_contains "grading block emits pawtograder_grading_actions_total" \
  templates/postgres-exporter-queries.yaml "pawtograder_grading_actions:" \
  --set monitoring.enabled=true --set web.metricsLeader.enabled=true \
  --set monitoring.prometheusRules.labels.release=kps
# assert_grading_actions_source
# The grading-actions block must read the trigger-maintained counter columns on
# class_metrics_totals, never a live COUNT(*) over the comment tables. A COUNT(*)
# is not monotonic: delete_assignment_with_all_data() hard-deletes all three
# comment tables and submission_reviews, and unrelease_all_grading_reviews_for_-
# assignment() flips released back to false in bulk. Prometheus reads either
# decrease as a counter RESET and renders the next scrape as a spike the size of
# the whole remaining total — on panels that sum across kinds, so it corrupts the
# stat and the topk table too, not just the by-kind series. See
# supabase/migrations/20260904140000_grading_action_counters.sql.
#
# cache_seconds must be ABSENT from this block. It is now a one-row-per-class
# read, and a cached counter is worse than a slow one: 300s of freeze makes
# rate(...[1m]) alternate between zero and five minutes of increment in one
# sample.
assert_grading_actions_source() {
  local label="grading-actions block reads the monotonic counter columns"
  if ! helm template t "$CHART" "${BASE[@]}" \
      --set monitoring.enabled=true --set web.metricsLeader.enabled=true \
      --set monitoring.prometheusRules.labels.release=kps \
      --show-only templates/postgres-exporter-queries.yaml >"$OUTFILE" 2>"$ERRFILE"; then
    echo "FAIL [$label]: render was REFUSED but should have succeeded"
    FAILED=1
    return
  fi
  local stanza
  stanza="$(awk -v b="    pawtograder_grading_actions:" '
    $0 == b { inb = 1; next }
    inb && /^    [^ ]/ { exit }
    inb { print }
  ' "$OUTFILE")"
  local bad=0
  local col
  for col in grading_actions_comment_total grading_actions_rubric_check_total grading_actions_release_total public.class_metrics_totals; do
    if ! printf '%s\n' "$stanza" | grep -qF "$col"; then
      echo "FAIL [$label]: block does not read $col"
      bad=1
    fi
  done
  if printf '%s\n' "$stanza" | grep -qE 'COUNT\(\*\)|UNION ALL'; then
    echo "FAIL [$label]: block still scans the comment tables"
    bad=1
  fi
  if printf '%s\n' "$stanza" | grep -qF "cache_seconds"; then
    echo "FAIL [$label]: block sets cache_seconds; a cached counter breaks short-window rate()"
    bad=1
  fi
  if [ "$bad" -ne 0 ]; then FAILED=1; else echo "ok   [$label]"; fi
}
assert_grading_actions_source

echo "== storage-api /metrics must stay OFF on this image =="
# PROMETHEUS_METRICS_ENABLED registers GET /metrics on storage-api's main app,
# and handleMetricsRequest then writes the reply without returning it, so
# fastify double-writes the head on the first scrape: ERR_HTTP_HEADERS_SENT ->
# uncaughtException -> PID 1 exits. Setting the flag does not yield metrics, it
# crashloops the storage tier on the scrape interval (staging, 2026-09-04).
#
# So the flag must never render, and the ServiceMonitor must not render by
# default either -- without the flag it is a permanently-DOWN 404 target.
assert_rendered_lacks "storage never sets PROMETHEUS_METRICS_ENABLED (crashloops the pod)" \
  templates/storage.yaml "PROMETHEUS_METRICS_ENABLED" \
  --set monitoring.enabled=true --set web.metricsLeader.enabled=true \
  --set monitoring.prometheusRules.labels.release=kps

# assert_no_storage_servicemonitor
# Whole-chart render: with monitoring fully on, there must be no storage
# ServiceMonitor. Anchored on the ServiceMonitor kind so the storage Service and
# Deployment (which legitimately render) cannot satisfy or defeat it.
assert_no_storage_servicemonitor() {
  local label="no storage ServiceMonitor by default"
  if ! helm template t "$CHART" "${BASE[@]}" \
      --set monitoring.enabled=true --set web.metricsLeader.enabled=true \
      --set monitoring.prometheusRules.labels.release=kps \
      >"$OUTFILE" 2>"$ERRFILE"; then
    echo "FAIL [$label]: render was REFUSED but should have succeeded"
    FAILED=1
    return
  fi
  if awk '/^kind: ServiceMonitor$/{sm=1} /^  name: t-pawtograder-storage$/{if(sm)found=1} /^---$/{sm=0} END{exit !found}' "$OUTFILE"; then
    echo "FAIL [$label]: a storage ServiceMonitor rendered; without the flag it is a permanent 404 target"
    FAILED=1
    return
  fi
  # Sanity: the same render must still contain OTHER ServiceMonitors, or the
  # assertion above would pass simply because monitoring did not render at all.
  if ! grep -qE '^kind: ServiceMonitor$' "$OUTFILE"; then
    echo "FAIL [$label]: no ServiceMonitors at all; assertion is not testing anything"
    FAILED=1
    return
  fi
  echo "ok   [$label]"
}
assert_no_storage_servicemonitor

# Opt-in still works, for a deploy that scrapes the admin app or runs a fixed
# image. The toggle is the documented escape hatch, so it must not rot.
#
# NOT assert_rendered_contains "kind: ServiceMonitor": monitoring.yaml renders
# several of them, so that would pass whether or not the storage one appeared.
assert_storage_servicemonitor_optin() {
  local label="storage ServiceMonitor renderable on explicit opt-in"
  if ! helm template t "$CHART" "${BASE[@]}" \
      --set monitoring.enabled=true --set web.metricsLeader.enabled=true \
      --set monitoring.prometheusRules.labels.release=kps \
      --set monitoring.serviceMonitors.storage=true \
      >"$OUTFILE" 2>"$ERRFILE"; then
    echo "FAIL [$label]: render was REFUSED but should have succeeded"
    FAILED=1
    return
  fi
  if awk '/^kind: ServiceMonitor$/{sm=1} /^  name: t-pawtograder-storage$/{if(sm)found=1} /^---$/{sm=0} END{exit !found}' "$OUTFILE"; then
    echo "ok   [$label]"
  else
    echo "FAIL [$label]: opt-in did not render a storage ServiceMonitor; the escape hatch is broken"
    FAILED=1
  fi
}
assert_storage_servicemonitor_optin

echo "== edge /metrics demuxer must not re-emit a decoded body as encoded =="
# assert_edge_metrics_encoding
# Source-shape assertion (like assert_grading_actions_source above), on
# images/edge-functions/main.ts rather than on a render. A functional test needs
# the real runtime image AND a reachable Postgres for the metrics worker to
# return 200, so it cannot run in chart CI, but the regression it guards took
# down the whole edge target once already and would do so silently again.
#
# The bug: the append path did `await res.text()` and reused the worker's
# headers. Prometheus scrapes with `Accept-Encoding: gzip` and the request is
# forwarded verbatim, so the worker's body arrives gzip-encoded; .text() decoded
# DEFLATE bytes as UTF-8 (every bad byte -> U+FFFD) and shipped the mojibake
# under the inherited `content-encoding: gzip`. Prometheus: `gzip: invalid
# header`, target DOWN, and every pawtograder_* queue series off that same
# endpoint went with it. Plain curl sends no Accept-Encoding, so the manual test
# passed.
assert_edge_metrics_encoding() {
  local label="append path handles content-encoding" bad=0
  local src="$CHART/images/edge-functions/main.ts"
  if [ ! -f "$src" ]; then
    echo "FAIL [$label]: $src not found"
    FAILED=1
    return
  fi
  # The rewrite must drop content-encoding, since what it returns is plaintext.
  if ! grep -qE 'headers\.delete\("content-encoding"\)' "$src"; then
    echo "FAIL [$label]: rewrite does not delete content-encoding; a gzip scrape will be corrupted"
    bad=1
  fi
  # ...and it must actually decode a gzip body rather than stringifying it.
  if ! grep -qF 'DecompressionStream("gzip")' "$src"; then
    echo "FAIL [$label]: no gzip decode path; res.text() on an encoded body yields U+FFFD mojibake"
    bad=1
  fi
  # An encoding it cannot decode must pass the response through untouched. Match
  # the CONTROL FLOW, not the log line: a branch that keeps the diagnostic but
  # loses its `return res` would corrupt exactly the bodies this is protecting,
  # and a message-only grep cannot tell the difference. Require `return res`
  # within the few lines following the diagnostic, before the branch closes.
  if ! awk '
      /unsupported content-encoding/ { seen = 1; n = 0; next }
      seen {
        n++
        if ($0 ~ /return res;/) { found = 1; exit }
        if (n > 4 || $0 ~ /^[[:space:]]*}[[:space:]]*$/) { seen = 0 }
      }
      END { exit !found }
    ' "$src"; then
    echo "FAIL [$label]: unsupported-encoding branch does not return res; the response would be corrupted"
    bad=1
  fi
  if [ "$bad" -ne 0 ]; then FAILED=1; else echo "ok   [$label]"; fi
}
assert_edge_metrics_encoding

echo "== the Postgres primary must not roll for unrelated monitoring changes =="
# postgres-statefulset.yaml stamps checksum/config on the PRIMARY's pod template
# so that a change to the postgres_exporter queries actually restarts the sidecar
# that reads them at startup. It used to hash the whole of monitoring.yaml, which
# renders every ServiceMonitor in the chart — so ANY unrelated monitoring object
# moved the hash and rolled the database.
#
# That is not hypothetical. Turning on web.metricsLeader adds a Deployment, a
# Service and a ServiceMonitor, touches nothing Postgres reads, and took auth,
# storage and realtime through a ~60s crash-loop on Khoury prod (2026-09-04)
# because of this annotation.
#
# The invariant, in both directions:
#   1. flipping web.metricsLeader must NOT change the primary's checksum
#   2. a real exporter-query change MUST still change it (or the sidecar would
#      silently serve stale queries, which is the bug the annotation exists for)
assert_primary_checksum_scope() {
  local label="metrics-leader toggle does not roll the Postgres primary"
  local base_sum leader_sum queries_sum
  primary_checksum() {
    helm template t "$CHART" "${BASE[@]}" \
      --set monitoring.enabled=true \
      --set monitoring.prometheusRules.labels.release=kps \
      "$@" --show-only templates/postgres-statefulset.yaml 2>/dev/null \
      | awk '/checksum\/config:/ { print $2; exit }'
  }
  base_sum=$(primary_checksum --set web.metricsLeader.enabled=false)
  leader_sum=$(primary_checksum --set web.metricsLeader.enabled=true)
  if [ -z "$base_sum" ]; then
    echo "FAIL [$label]: could not read checksum/config from the primary StatefulSet"
    FAILED=1
    return
  fi
  if [ "$base_sum" != "$leader_sum" ]; then
    echo "FAIL [$label]: enabling web.metricsLeader changed the primary's checksum/config"
    echo "       leader off: $base_sum"
    echo "       leader on:  $leader_sum"
    echo "       => the annotation is hashing something broader than the exporter queries;"
    echo "          this rolls the DATABASE for a monitoring-only change."
    FAILED=1
    return
  fi
  echo "ok   [$label]"

  # Direction 2: the annotation must still do its actual job. Narrowing the hash
  # is only correct if a REAL exporter-query change still restarts the sidecar —
  # otherwise this "fix" would trade a spurious restart for a silently stale
  # exporter, which is the failure the annotation exists to prevent.
  #
  # There is no values knob that alters queries.yaml, so drive it from the
  # template itself: copy the chart, perturb the rendered ConfigMap content, and
  # require the checksum to move. A values-based probe would silently no-op (and
  # did, in review) because the flag it set does not exist in the chart.
  local label2="a real exporter-query change still rolls the primary"
  local tmpchart
  tmpchart=$(mktemp -d)
  cp -r "$CHART/." "$tmpchart/"
  if ! sed -i 's/Heap size only (no indexes)/Heap size only (no indexes) GUARDRAIL-PROBE/' \
       "$tmpchart/templates/postgres-exporter-queries.yaml" \
     || ! grep -q "GUARDRAIL-PROBE" "$tmpchart/templates/postgres-exporter-queries.yaml"; then
    echo "FAIL [$label2]: could not perturb postgres-exporter-queries.yaml (anchor text moved?)"
    FAILED=1
    rm -rf "$tmpchart"
    return
  fi
  queries_sum=$(helm template t "$tmpchart" "${BASE[@]}" \
    --set monitoring.enabled=true \
    --set monitoring.prometheusRules.labels.release=kps \
    --set web.metricsLeader.enabled=false \
    --show-only templates/postgres-statefulset.yaml 2>/dev/null \
    | awk '/checksum\/config:/ { print $2; exit }')
  rm -rf "$tmpchart"
  if [ -z "$queries_sum" ]; then
    echo "FAIL [$label2]: perturbed chart did not render a checksum"
    FAILED=1
  elif [ "$queries_sum" = "$base_sum" ]; then
    echo "FAIL [$label2]: changing a query left checksum/config at $base_sum"
    echo "       => the exporter ConfigMap is no longer in the hash; the sidecar"
    echo "          would keep serving its old queries after an upgrade."
    FAILED=1
  else
    echo "ok   [$label2]"
  fi
}
assert_primary_checksum_scope

echo "== Kong must bound the CLIENT REQUEST headers, not just upstream responses =="
# nginx defaults large_client_header_buffers to "4 8k", and Kong re-skins the
# resulting 400 as its own JSON, so an oversized Cookie reads as an application
# error. On a channels install the auth cookie is parent-zone scoped and reaches
# the api host on every navigation and wss handshake, and @supabase/ssr's 3180 B
# chunking puts a three-chunk session at 6.4-9.5 KB -- past the default.
# Khoury prod, 2026-09-11: 8100 B passed, 8200 B 400'd with x-kong-request-id.
# (That was HTTP/2. Over HTTP/1.1, which wss uses, the ingress's own 8k default
# bites first and must be raised in the deployment's ingress.annotations; #1065.)
#
# Pin the VALUE, not just the name: the regression this guards against is someone
# restoring the "4 8k" default, and an env var set to the broken value is present
# in the render exactly as much as one set to the working value.
assert_env_value "kong pins large_client_header_buffers above the 8k default" \
  templates/kong.yaml KONG_NGINX_HTTP_LARGE_CLIENT_HEADER_BUFFERS "4 16k"

echo

echo "== per-org leaseholders must ship OFF and refuse incoherent budgets =="
# This is a SECOND scaling axis to drainConcurrency: that one sizes a single
# leaseholder's batch inside one 256MiB isolate, these size how many
# leaseholders exist (one isolate, one GitHub org each). The knobs are only
# meaningful together, and every rule below has a way of failing SILENTLY in
# production if the chart does not catch it here.
#
# Shipping OFF is the load-bearing default: globalCap 0 selects the
# single-leaseholder path that ran before 2026-09-13, so upgrading the chart
# changes nothing until an operator opts in — exactly the property
# drainConcurrency's own defaults were chosen for.
assert_env_value "per-org leaseholders ship disabled" \
  templates/edge-functions.yaml GITHUB_ASYNC_WORKER_ORG_SLOT_GLOBAL_CAP 0
assert_env_value "orgSlotMaxPerOrg defaults to 1" \
  templates/edge-functions.yaml GITHUB_ASYNC_WORKER_ORG_SLOT_MAX_PER_ORG 1
assert_env_value "orgSlotLeaseTtlSeconds defaults to 60" \
  templates/edge-functions.yaml GITHUB_ASYNC_WORKER_ORG_SLOT_LEASE_TTL_SECONDS 60

# The recommended prod pair must actually render, or the documentation in
# values.yaml is advice that cannot be taken.
assert_env_value "recommended prod cap renders" \
  templates/edge-functions.yaml GITHUB_ASYNC_WORKER_ORG_SLOT_GLOBAL_CAP 8 \
  --set edgeFunctions.githubAsyncWorker.orgSlotGlobalCap=8 \
  --set edgeFunctions.githubAsyncWorker.orgSlotMaxPerOrg=2

# maxPerOrg x drainConcurrency is in-flight work against ONE org's content
# limiter (40 concurrent / 40 per minute, shared with org invitations and
# handout syncs). The 40/min RESERVOIR is the binding constraint, and the
# symptom is students' org invitations convoying behind repo creations —
# nothing about it looks like a queue problem.
#
# The ceiling was 8 until 2026-09-14 and is now 16, so this case is 4 x 8 = 32.
# The product ceiling is deliberately not drainConcurrency's own maximum of 8:
# that bounds one isolate's batch, this bounds one org's share of a rate limit.
assert_refused "refuses more than 16 in flight for one org" \
  "in flight for a SINGLE org" \
  --set edgeFunctions.githubAsyncWorker.orgSlotGlobalCap=8 \
  --set edgeFunctions.githubAsyncWorker.orgSlotMaxPerOrg=4 \
  --set edgeFunctions.githubAsyncWorker.drainConcurrency=8 \
  --set edgeFunctions.githubAsyncWorker.visibilityTimeoutSeconds=960 \
  --set edgeFunctions.worker.timeoutMs=960000 \
  --set edgeFunctions.gracefulExitTimeoutSeconds=1000 \
  --set edgeFunctions.terminationGracePeriodSeconds=1030

# A per-org ceiling above the fleet-wide cap can never be reached, so the value
# claims a concurrency the deploy cannot deliver.
assert_refused "refuses maxPerOrg above globalCap" \
  "exceeds orgSlotGlobalCap=1" \
  --set edgeFunctions.githubAsyncWorker.orgSlotGlobalCap=1 \
  --set edgeFunctions.githubAsyncWorker.orgSlotMaxPerOrg=2

# The lease must not outlive the messages it holds: pgmq would re-serve the
# batch while this leaseholder still believes it owns the org's slot.
assert_refused "refuses a lease TTL above the visibility timeout" \
  "exceeds visibilityTimeoutSeconds" \
  --set edgeFunctions.githubAsyncWorker.orgSlotGlobalCap=8 \
  --set edgeFunctions.githubAsyncWorker.orgSlotLeaseTtlSeconds=290 \
  --set edgeFunctions.githubAsyncWorker.visibilityTimeoutSeconds=280 \
  --set edgeFunctions.githubAsyncWorker.drainConcurrency=2

# Coherence is checked ONLY when the feature is on. A disabled deployment
# carrying leftover values must still render, or every install that ever
# experimented with this is wedged at upgrade time by numbers with no effect.
assert_renders "disabled deployment ignores incoherent org-slot values" \
  --set edgeFunctions.githubAsyncWorker.orgSlotGlobalCap=0 \
  --set edgeFunctions.githubAsyncWorker.orgSlotMaxPerOrg=2

echo

echo "== queue alerts must not page on a healthy bulk release =="

# ---------------------------------------------------------------------------
# Queue drain-rate guard (PawtograderQueueOldestMessageAging,
# PawtograderAsyncQueueStuck).
#
# Both alerts fire on a level -- oldest-message age, queue depth -- and both
# were paging on healthy assignment releases, because a bulk enqueue of N
# messages draining at rate R drives age to N/R and holds depth above the
# threshold for N/R minutes no matter how healthy the workers are. The fix
# subtracts the case "the queue is demonstrably draining" using the labelled
# pawtograder_queue_depth gauge.
#
# The property these tests protect is the JOIN OPERATOR. `unless` and `and`
# render almost identically and a reviewer reading a diff will not feel the
# difference, but they fail in opposite directions when the right-hand side is
# missing -- which it IS, every time, in the window between the chart upgrade
# and the edge-function rollout that first emits pawtograder_queue_depth:
#
#   `and`    -> empty right side makes the whole expression empty, the critical
#               alert SILENTLY STOPS FIRING, and nothing reports that it has.
#   `unless` -> empty right side subtracts nothing and the alert behaves exactly
#               as it did before the guard existed: noisy, but loud.
#
# Nothing else in the repository would notice the swap, so it is asserted here.

# assert_alert_uses_unless "<label>" "<alertname>" <extra --set args...>
# Renders prometheus-rules.yaml, extracts just the expr block of one alert (from
# its `- alert:` line to the following `for:`), and asserts the block joins its
# two halves with `unless` and contains no `and` operator at all. Scoped to the
# expr block on purpose: `and` is an ordinary English word and the surrounding
# comments and annotations are full of it.
assert_alert_uses_unless() {
  local label="$1" alert="$2"; shift 2
  if ! helm template t "$CHART" "${BASE[@]}" \
      --set monitoring.enabled=true --set monitoring.prometheusRules.labels.release=kps \
      "$@" --show-only templates/prometheus-rules.yaml >"$OUTFILE" 2>"$ERRFILE"; then
    echo "FAIL [$label]: render was REFUSED but should have succeeded"
    echo "       got: $(grep -oiE 'Error:.*' "$ERRFILE" | head -1)"
    FAILED=1
    return
  fi
  local expr
  expr="$(awk -v want="$alert" '
    $0 ~ ("- alert: " want "$") { inblk = 1; next }
    inblk && /^[[:space:]]*for:/ { inblk = 0 }
    inblk { print }
  ' "$OUTFILE")"
  if [ -z "$expr" ]; then
    echo "FAIL [$label]: no expr block found for alert $alert"
    FAILED=1
  elif ! printf '%s\n' "$expr" | grep -Eq '^[[:space:]]*unless[[:space:]]*$'; then
    echo "FAIL [$label]: $alert does not join its halves with \`unless\`"
    FAILED=1
  elif printf '%s\n' "$expr" | grep -Ewq 'and'; then
    echo "FAIL [$label]: $alert uses the \`and\` operator — an absent"
    echo "       pawtograder_queue_depth would then silence the alert instead of"
    echo "       degrading to its pre-guard behaviour. It must be \`unless\`."
    FAILED=1
  else
    echo "ok   [$label]"
  fi
}

assert_alert_uses_unless "aging alert subtracts the draining case with unless" \
  PawtograderQueueOldestMessageAging
assert_alert_uses_unless "stuck alert subtracts the draining case with unless" \
  PawtograderAsyncQueueStuck
assert_alert_uses_unless "handout_sync aging alert subtracts the draining case with unless" \
  PawtograderHandoutSyncQueueAging

# The guard is only a guard if it reads the labelled depth gauge. The per-queue
# depth gauges (pawtograder_async_queue_size and friends) are separate metric
# NAMES with no `queue` label and cannot be joined to the age series at all, so
# a "simplification" back to one of those names would render, parse, and never
# match anything.
assert_rendered_contains "aging guard reads the labelled depth gauge" \
  templates/prometheus-rules.yaml \
  'deriv(pawtograder_queue_depth{namespace="default", queue!~".*_dlq|async_calls_low_priority|handout_sync"}[15m])' \
  --namespace default --set monitoring.enabled=true --set monitoring.prometheusRules.labels.release=kps
assert_rendered_contains "stuck guard reads the labelled depth gauge" \
  templates/prometheus-rules.yaml \
  'deriv(pawtograder_queue_depth{namespace="default", queue="async_calls"}[15m])' \
  --namespace default --set monitoring.enabled=true --set monitoring.prometheusRules.labels.release=kps

# deriv() returns a PER-SECOND rate and draining is a FALLING gauge, so the
# comparison has to be scaled by 60 and negative. Drop the minus sign and the
# guard suppresses every queue that is filling instead of every queue that is
# emptying — the exact inversion of the intended behaviour, and still valid
# PromQL.
assert_rendered_contains "drain floor is negative and scaled to per-minute" \
  templates/prometheus-rules.yaml '[15m])) * 60 < -2' \
  --set monitoring.enabled=true --set monitoring.prometheusRules.labels.release=kps

# The floor is a value, not a literal, so an operator whose real stalls drift
# faster than 2 msg/min can raise it without editing the template.
assert_rendered_contains "drain floor is configurable" \
  templates/prometheus-rules.yaml '[15m])) * 60 < -5' \
  --set monitoring.enabled=true --set monitoring.prometheusRules.labels.release=kps \
  --set monitoring.prometheusRules.queueDrainMessagesPerMinute=5

# The DLQ and low-priority exclusions predate the drain guard and must survive
# it on BOTH halves of the expression. A DLQ is never drained on a schedule and
# async_calls_low_priority is starved by design, so either one included here
# produces a permanent critical that gets silenced — taking the live queues with
# it. The right-hand side carries the same matcher so the two sides produce the
# same label set; `unless` joins on the full label set and silently subtracts
# nothing if they diverge.
assert_rendered_contains "aging alert still excludes DLQs and low-priority on both sides" \
  templates/prometheus-rules.yaml \
  'pawtograder_queue_depth{namespace="default", queue!~".*_dlq|async_calls_low_priority|handout_sync"}' \
  --namespace default --set monitoring.enabled=true --set monitoring.prometheusRules.labels.release=kps

# The `queue` label values in metrics/index.ts must be IDENTICAL between the two
# arrays that feed pawtograder_queue_oldest_message_seconds and
# pawtograder_queue_depth. `unless` matches on the full label set, so one
# renamed string does not error, does not warn, and does not break a dashboard —
# it just quietly stops suppressing, and the release pages come back. Nothing
# else in the build compares these two lists.
assert_queue_label_parity() {
  local label="$1"
  local src="$CHART/../../supabase/functions/metrics/index.ts"
  if [ ! -f "$src" ]; then
    echo "FAIL [$label]: cannot find $src"
    FAILED=1
    return
  fi
  # Slice each array literal, then pull its queue names. Entries are not all on
  # one line — prettier wraps the longer ones — so this reads the block, not the
  # line.
  queue_names_in() {
    awk -v decl="$1" '
      index($0, "const " decl) { inblk = 1 }
      inblk && /^[[:space:]]*\];/ { inblk = 0 }
      inblk && /queue:[[:space:]]*"/ { print }
    ' "$src" | grep -oE 'queue:[[:space:]]*"[a-z_]+"' | grep -oE '"[a-z_]+"' | sort
  }
  local ages depths
  ages="$(queue_names_in queueOldestSeconds)"
  depths="$(queue_names_in queueDepths)"
  if [ -z "$ages" ] || [ -z "$depths" ]; then
    echo "FAIL [$label]: could not extract both queue label lists from metrics/index.ts"
    FAILED=1
  elif [ "$ages" != "$depths" ]; then
    echo "FAIL [$label]: queue label sets differ between the age and depth gauges"
    diff <(printf '%s\n' "$ages") <(printf '%s\n' "$depths") | sed 's/^/       /'
    FAILED=1
  else
    echo "ok   [$label]"
  fi
}

assert_queue_label_parity "queue labels match between the age and depth gauges"

# PawtograderAsyncQueueBacklog (> 1000 for 5m) shares the blind spot and was
# left unguarded on purpose: at a depth of 1000 even a healthy ~8 msg/min drain
# needs over two hours, which is a capacity signal worth paging on regardless of
# worker health, and no scheduled release comes close to the threshold. That
# decision only survives if the argument for it does — helm renders YAML
# comments through to the manifest, so the note is assertable.
assert_rendered_contains "backlog alert documents why it has no drain guard" \
  templates/prometheus-rules.yaml \
  "SAME structural blind spot as PawtograderAsyncQueueStuck" \
  --set monitoring.enabled=true --set monitoring.prometheusRules.labels.release=kps

# The behavioural half of this lives in promrules-unit.sh, which evaluates the
# rendered PromQL against series shaped like the 2026-09-13 release and the
# 2026-09-07 stall. The assertions above pin the rule's TEXT; only that suite
# pins what it DOES. Assert it is present and runnable, because a text-only
# guard that silently lost its behavioural counterpart is the weaker half.
assert_promrules_suite_present() {
  local label="$1"
  if [ ! -x "$CHART/tests/promrules-unit.sh" ]; then
    echo "FAIL [$label]: charts/pawtograder/tests/promrules-unit.sh is missing or not executable"
    FAILED=1
  elif [ ! -f "$CHART/tests/promrules-unit.yaml" ]; then
    echo "FAIL [$label]: charts/pawtograder/tests/promrules-unit.yaml is missing"
    FAILED=1
  elif [ ! -f "$CHART/tests/promrules-unit-extreme.yaml" ]; then
    echo "FAIL [$label]: charts/pawtograder/tests/promrules-unit-extreme.yaml is missing"
    FAILED=1
  else
    echo "ok   [$label]"
  fi
}

# The drain-floor CEILING lives in two places: validations.yaml refuses anything
# above it, and promrules-unit.sh renders a scenario AT it to prove the last
# permitted value still discriminates. Raise the bound and forget the suite, and
# the suite keeps evaluating the old value — passing, while the range it claims
# to cover has grown past the measurement behind it. The two numbers have to
# move together, so they are compared here.
assert_drain_ceiling_agreement() {
  local label="$1"
  local bound runner
  bound="$(grep -oE 'is outside 1-[0-9]+ messages/minute' "$CHART/templates/validations.yaml" \
    | grep -oE '[0-9]+ messages' | grep -oE '^[0-9]+')"
  runner="$(grep -oE '^EXTREME_FLOOR=[0-9]+' "$CHART/tests/promrules-unit.sh" | grep -oE '[0-9]+$')"
  if [ -z "$bound" ] || [ -z "$runner" ]; then
    echo "FAIL [$label]: could not read the ceiling from validations.yaml ($bound)"
    echo "       or EXTREME_FLOOR from promrules-unit.sh ($runner)"
    FAILED=1
  elif [ "$bound" != "$runner" ]; then
    echo "FAIL [$label]: validations.yaml permits up to $bound msg/min but"
    echo "       promrules-unit.sh only evaluates $runner. The ceiling grew past"
    echo "       the value the behavioural suite proves still works — re-measure"
    echo "       the drain and move EXTREME_FLOOR with the bound."
    FAILED=1
  else
    echo "ok   [$label]"
  fi
}

assert_drain_ceiling_agreement "the drain-floor ceiling and its proof are the same number"

assert_promrules_suite_present "the promtool behaviour suite is present and runnable"

# A threshold that cannot page is worse than no threshold. Every
# monitoring.prometheusRules number is interpolated verbatim into PromQL or into
# a `for:` duration, and nothing between values.yaml and Prometheus type-checks
# it: the chart renders, the CRD accepts it, `kubectl apply` succeeds, and
# Prometheus refuses the RULE GROUP — taking every alert in it off duty with the
# only evidence in the operator's log. That is the same silent-loss shape the
# `unless` operator above was chosen to avoid, reached through the values file.
assert_refused "refuses a non-numeric drain floor" \
  "must be a plain non-negative number" \
  --set monitoring.enabled=true --set monitoring.prometheusRules.labels.release=kps \
  --set monitoring.prometheusRules.queueDrainMessagesPerMinute=fast
assert_refused "refuses a negative drain floor" \
  "must be a plain non-negative number" \
  --set monitoring.enabled=true --set monitoring.prometheusRules.labels.release=kps \
  --set monitoring.prometheusRules.queueDrainMessagesPerMinute=-2

# Both bounds are the guard losing its discrimination, in opposite directions.
# At 0 the floor suppresses every queue that is moving at all, the 0.66 msg/min
# 2026-09-07 stall included. Above 7 it is above the slowest healthy window ever
# measured (7.27 msg/min, 2026-09-13), so it matches nothing and silently
# restores the release pages — which is exactly what promrules-unit.sh's third
# negative control demonstrates by mutating the floor to a value no drain can
# reach.
assert_refused "refuses a drain floor of zero" \
  "is outside 1-7" \
  --set monitoring.enabled=true --set monitoring.prometheusRules.labels.release=kps \
  --set monitoring.prometheusRules.queueDrainMessagesPerMinute=0
assert_refused "refuses a drain floor above every measured healthy drain" \
  "is outside 1-7" \
  --set monitoring.enabled=true --set monitoring.prometheusRules.labels.release=kps \
  --set monitoring.prometheusRules.queueDrainMessagesPerMinute=20

# The band is narrow (0.66 stall to 7.27 healthy), so fractional floors have to
# work or the only tuning available is a 1-in-7 step.
assert_renders "permits a fractional drain floor" \
  --set monitoring.enabled=true --set monitoring.prometheusRules.labels.release=kps \
  --set monitoring.prometheusRules.queueDrainMessagesPerMinute=1.5

# The same class of typo on the DURATION thresholds. An unquoted 10m in YAML is
# the string the rule needs; an unquoted 10 is an integer, and a bare integer is
# not a valid Prometheus duration — `for: 5` is refused by the operator.
assert_refused "refuses a bare integer where a duration is required" \
  "must be a Prometheus duration" \
  --set monitoring.enabled=true --set monitoring.prometheusRules.labels.release=kps \
  --set monitoring.prometheusRules.postgresUnavailableFor=5

# ...and on a pre-existing numeric threshold, to prove the guard covers the
# class rather than only the value this change added.
assert_refused "refuses a non-numeric value on a pre-existing threshold" \
  "must be a plain non-negative number" \
  --set monitoring.enabled=true --set monitoring.prometheusRules.labels.release=kps \
  --set monitoring.prometheusRules.queueOldestSeconds=twenty

# EMPTY is not an off switch for any threshold (#1025). Before this guard an
# empty value was skipped by the shape check and reached the rule as `> ` with
# no operand (Prometheus rejects the whole group), as a cast 0 (divf/int64: the
# alert fires permanently), or as the rule's own `| default` (blanking changed
# nothing). The key list is read from values.yaml rather than copied from
# validations.yaml, so a threshold added to values.yaml without being added to
# the validator goes red here instead of shipping unguarded.
PR_VALUES_KEYS="$(awk '/^  prometheusRules:/{f=1;next} f&&/^  [A-Za-z]/{f=0} f&&/^    [A-Za-z0-9]+:/{print}' "$CHART/values.yaml")"
PR_NUMERIC_KEYS="$(printf '%s\n' "$PR_VALUES_KEYS" | awk '$2 ~ /^[0-9]+(\.[0-9]+)?$/ {sub(":","",$1); print $1}')"
PR_DURATION_KEYS="$(printf '%s\n' "$PR_VALUES_KEYS" | awk '$2 ~ /^([0-9]+(ms|[smhdwy]))+$/ {sub(":","",$1); print $1}')"
if [ "$(printf '%s\n' "$PR_NUMERIC_KEYS" | grep -c .)" -lt 23 ] || [ "$(printf '%s\n' "$PR_DURATION_KEYS" | grep -c .)" -lt 3 ]; then
  echo "FAIL [prometheusRules threshold keys extracted from values.yaml]: found too few — the awk scrape no longer matches the values layout"
  FAILED=1
fi
for k in $PR_NUMERIC_KEYS; do
  assert_refused "refuses an empty $k" \
    "monitoring.prometheusRules.$k is empty" \
    --set monitoring.enabled=true --set monitoring.prometheusRules.labels.release=kps \
    --set-string "monitoring.prometheusRules.$k="
done
for k in $PR_DURATION_KEYS; do
  assert_refused "refuses an empty $k" \
    "monitoring.prometheusRules.$k must be a Prometheus duration" \
    --set monitoring.enabled=true --set monitoring.prometheusRules.labels.release=kps \
    --set-string "monitoring.prometheusRules.$k="
done

# ABSENT differs by rule. A rule with `| default N` renders the shipped number,
# so deleting the key is a legitimate way to say "use the default". A rule with
# no fallback renders the same broken operand as empty, so deleting it is refused.
assert_renders "a deleted threshold whose rule has a default renders" \
  --set monitoring.enabled=true --set monitoring.prometheusRules.labels.release=kps \
  --set monitoring.prometheusRules.queueOldestSeconds=null \
  --set monitoring.prometheusRules.discordCircuitOpenFor=null
for k in connectionUsagePercentWarning connectionUsagePercentCritical sharedMemoryPercentWarning sharedMemoryPercentCritical postgrestSchemaCacheLoadsPerHour replicationLagBytesWarning; do
  assert_refused "refuses a deleted $k (its rule has no fallback)" \
    "monitoring.prometheusRules.$k must be set to a number" \
    --set monitoring.enabled=true --set monitoring.prometheusRules.labels.release=kps \
    --set "monitoring.prometheusRules.$k=null"
done

# Gated on the rules actually rendering. A deployment that emits no
# PrometheusRule must not fail an upgrade over numbers with no effect — the same
# rule the org-slot coherence checks follow, and the reason an install that once
# experimented with a value is not wedged by it forever.
assert_renders "a monitoring-disabled deployment ignores a garbage threshold" \
  --set monitoring.enabled=false \
  --set monitoring.prometheusRules.queueDrainMessagesPerMinute=fast

# Helm parses YAML numbers as float64, so the shipped replicationLagBytesWarning
# (104857600) stringifies as 1.048576e+08. PromQL accepts that literal and the
# rule casts with int64 anyway, but the shape check has to allow what PromQL
# allows rather than what looks tidy in values.yaml — the default values file
# must render, and it did not on the first attempt at this guard.
assert_renders "the shipped defaults pass their own threshold validation" \
  --set monitoring.enabled=true --set monitoring.prometheusRules.labels.release=kps

echo

echo "== the pgmq msg_id cliff guard =="

# ---------------------------------------------------------------------------
# pgmq msg_id vs the 2^53 client-side cliff.
#
# msg_id is a bigint and PostgREST emits it exactly -- a preview round-trip
# returned 9007199254740993 (2^53+1) byte-for-byte -- but JSON.parse in the
# workers rounds anything above 2^53, so pgmq_public.archive /
# pgmq_public.delete get an id one off from the message that was processed:
# silent work loss, or infinite redelivery.
#
# Nothing organic goes there (the busiest prod sequence was at 137,603 on
# 2026-09-13, moving ~7 msg/h -- order 10^11 years from the cliff), so the
# alerts watch for a sequence that was SET: a restore, a migration, a backfill,
# a manual ALTER SEQUENCE ... RESTART WITH. That is why the thresholds are not
# a fraction of the ceiling, and why the bounds below exist.
# ---------------------------------------------------------------------------

# The metric name and its label. Block key + column name TOGETHER are the metric
# name the alert expr queries; `queue` must be a LABEL or there is nothing to
# join to the depth/age series and nothing to name the queue in the page.
assert_exporter_metric pawtograder_queue_msg_id last_value queue

# assert_msgid_query_shape
# Three properties of the SQL itself. Scoped to the `query: |` text of the
# pawtograder_queue_msg_id block rather than the whole rendered file, because
# helm passes YAML comments through and the block's own comment names the
# rewrite it is warning against -- a file-wide grep would match the warning and
# report the bug it exists to prevent.
#
#   ANCHORED STRIP. The label value must be the sequence name with `q_` and
#   `_msg_id_seq` removed by an anchored regexp. The obvious rewrite, an
#   unanchored replace() of `q_`, renders, runs, and returns garbage for exactly
#   the DLQ queues: `q_` occurs a second time inside every `..._dlq_msg_id_seq`,
#   so q_async_calls_dlq_msg_id_seq comes out as `async_calls_dlmsg_id_seq`.
#   That label matches no pawtograder_queue_depth series and no alert selector,
#   and nothing else in the build would notice.
#
#   ZERO-FILL. pg_sequences.last_value is NULL for a sequence nextval() has
#   never touched, and two prod queues are in that state
#   (async_calls_low_priority, gradebook_row_recalculate_dlq, both confirmed
#   NULL on 2026-09-13). Without COALESCE those series vanish rather than
#   reading 0, and an absent series is indistinguishable from a healthy one.
#
#   ONE ROW PER LABEL SET. A duplicate `queue` label does not mis-rank a panel;
#   it makes the exporter's registry return HTTP 500 for the whole /metrics
#   endpoint. The GROUP BY is what keeps that impossible if the schema filter is
#   ever widened.
assert_msgid_query_shape() {
  local label="msg_id query shape"
  if ! helm template t "$CHART" "${BASE[@]}" \
      --set monitoring.enabled=true --set monitoring.prometheusRules.labels.release=kps \
      --show-only templates/postgres-exporter-queries.yaml >"$OUTFILE" 2>"$ERRFILE"; then
    echo "FAIL [$label]: render was REFUSED but should have succeeded"
    echo "       got: $(grep -oiE 'Error:.*' "$ERRFILE" | head -1)"
    FAILED=1
    return
  fi
  # The `query: |` literal of this block only: from the block key to the next
  # 6-space key (master:/metrics:) that closes it.
  local q
  q="$(awk '
    $0 == "    pawtograder_queue_msg_id:" { inb = 1; next }
    inb && $0 == "      query: |" { inq = 1; next }
    inq && /^      [^ ]/ { exit }
    inq { print }
  ' "$OUTFILE")"
  if [ -z "$q" ]; then
    echo "FAIL [$label]: no query text found for block pawtograder_queue_msg_id"
    FAILED=1
    return
  fi
  local bad=0
  if ! printf '%s\n' "$q" | grep -qF '^q_(.*)_msg_id_seq$'; then
    echo "FAIL [$label]: the queue label is not stripped by the anchored regexp"
    echo "       an unanchored replace() of 'q_' mangles every *_dlq queue name"
    bad=1
  fi
  if printf '%s\n' "$q" | grep -qE '[^_]replace\(sequencename'; then
    echo "FAIL [$label]: the queue label uses an unanchored replace(sequencename, ...)"
    echo "       q_async_calls_dlq_msg_id_seq becomes 'async_calls_dlmsg_id_seq',"
    echo "       which joins to no pawtograder_queue_depth series"
    bad=1
  fi
  if ! printf '%s\n' "$q" | grep -qF 'COALESCE(last_value, 0)'; then
    echo "FAIL [$label]: last_value is not zero-filled — a never-used sequence is"
    echo "       NULL, and its series would be absent rather than 0"
    bad=1
  fi
  if ! printf '%s\n' "$q" | grep -qE '^\s*GROUP BY'; then
    echo "FAIL [$label]: the query does not GROUP BY the queue label — two rows with"
    echo "       the same label set 500 the entire /metrics endpoint"
    bad=1
  fi
  if [ "$bad" -ne 0 ]; then FAILED=1; else echo "ok   [$label]"; fi
}

assert_msgid_query_shape

# Both rules render against the metric the exporter actually emits. A typo here
# is a rule that parses, loads, and never matches anything.
assert_rendered_contains "msg_id warning alert reads the exporter's sequence gauge" \
  templates/prometheus-rules.yaml \
  'max by (namespace, queue) (pawtograder_queue_msg_id_last_value{namespace="default"}) > 1e+12' \
  --namespace default --set monitoring.enabled=true --set monitoring.prometheusRules.labels.release=kps
assert_rendered_contains "msg_id critical alert sits one doubling below 2^53" \
  templates/prometheus-rules.yaml \
  'max by (namespace, queue) (pawtograder_queue_msg_id_last_value{namespace="default"}) > 4.503599627370496e+15' \
  --namespace default --set monitoring.enabled=true --set monitoring.prometheusRules.labels.release=kps

# Both thresholds are values, not literals.
assert_rendered_contains "msg_id warning threshold is configurable" \
  templates/prometheus-rules.yaml '> 2000000000000' \
  --set monitoring.enabled=true --set monitoring.prometheusRules.labels.release=kps \
  --set monitoring.prometheusRules.queueMsgIdWarning=2000000000000
assert_rendered_contains "msg_id critical threshold is configurable" \
  templates/prometheus-rules.yaml '> 5000000000000000' \
  --set monitoring.enabled=true --set monitoring.prometheusRules.labels.release=kps \
  --set monitoring.prometheusRules.queueMsgIdCritical=5000000000000000

# The durable fix is a note, not code, and a note only survives if something
# asserts it. Same precedent as the backlog alert's no-drain-guard rationale
# above: helm renders YAML comments through to the manifest, so it is assertable.
assert_rendered_contains "msg_id alert records the durable fix it is not doing" \
  templates/prometheus-rules.yaml \
  "Returning it as TEXT from" \
  --set monitoring.enabled=true --set monitoring.prometheusRules.labels.release=kps

# Shape, same class as the drain floor.
assert_refused "refuses a non-numeric msg_id threshold" \
  "must be a plain non-negative number" \
  --set monitoring.enabled=true --set monitoring.prometheusRules.labels.release=kps \
  --set monitoring.prometheusRules.queueMsgIdWarning=huge

# BELOW the band: at 1000 this is a capacity threshold on a number that grows,
# so it fires on ordinary enqueueing, gets silenced or raised, and stops watching
# for the set it was built to catch.
assert_refused "refuses a msg_id warning inside the range traffic can reach" \
  "is below 1e9" \
  --set monitoring.enabled=true --set monitoring.prometheusRules.labels.release=kps \
  --set monitoring.prometheusRules.queueMsgIdWarning=1000

# AT the cliff: a warning that only fires once ids have already stopped
# round-tripping has no lead time on the damage it describes.
assert_refused "refuses a msg_id warning at the 2^53 cliff itself" \
  "is at or above 2^53" \
  --set monitoring.enabled=true --set monitoring.prometheusRules.labels.release=kps \
  --set monitoring.prometheusRules.queueMsgIdWarning=9007199254740992

# PAST the cliff: a critical there pages about a loss that has already happened.
assert_refused "refuses a msg_id critical past the 2^53 cliff" \
  "is above 2^53" \
  --set monitoring.enabled=true --set monitoring.prometheusRules.labels.release=kps \
  --set monitoring.prometheusRules.queueMsgIdCritical=90071992547409920

# Collapsed tiers: if critical is not above warning, every warning is also a page
# and the ticket tier does not exist.
assert_refused "refuses a msg_id critical at or below the warning" \
  "is not above queueMsgIdWarning" \
  --set monitoring.enabled=true --set monitoring.prometheusRules.labels.release=kps \
  --set monitoring.prometheusRules.queueMsgIdCritical=1000000000

# The tier order is checked against what RENDERS. With the warning key deleted
# the rule falls back to `| default 1e12`; the check used to skip the comparison
# whenever the warning was blank, so a critical below that default slipped
# through and every msg_id warning would also page (#1025).
assert_refused "refuses a msg_id critical below the warning's rendered default" \
  "is not above queueMsgIdWarning" \
  --set monitoring.enabled=true --set monitoring.prometheusRules.labels.release=kps \
  --set monitoring.prometheusRules.queueMsgIdWarning=null \
  --set monitoring.prometheusRules.queueMsgIdCritical=500000000000

# A value inside the band must still be accepted -- the bounds are a band, not a
# pin, and an operator who wants more lead time has to be able to take it.
assert_renders "permits a msg_id warning inside the band" \
  --set monitoring.enabled=true --set monitoring.prometheusRules.labels.release=kps \
  --set monitoring.prometheusRules.queueMsgIdWarning=2000000000000

echo

echo "== the per-org in-flight ceiling is a RANGE (raised 8 -> 16, 2026-09-14) =="
# orgSlotMaxPerOrg was pinned at 2 (8 in flight at the shipped drainConcurrency
# of 4), which was simultaneously the measured recommendation AND the hard
# ceiling — so a deployment whose create_repo is slow had no way to ask for
# more. The ceiling is now 4 / 16 in flight. What must stay true:
#
#   * the new maximum actually renders, or the range is a lie;
#   * one past it is still refused, or there is no ceiling at all;
#   * the maxPerOrg x drainConcurrency product is still enforced, at 16 rather
#     than 8 — the two constraints are independent and only the product moved;
#   * and the SHIPPED DEFAULTS still pass their own validation, which is the
#     property that keeps "higher values are expressible" from quietly becoming
#     "higher values are what you get".

# The new maximum renders AND reaches the container. A range check that passes
# while the value is dropped on the floor guards nothing.
assert_env_value "the new maxPerOrg maximum renders and reaches the pod" \
  templates/edge-functions.yaml GITHUB_ASYNC_WORKER_ORG_SLOT_MAX_PER_ORG 4 \
  --set edgeFunctions.githubAsyncWorker.orgSlotGlobalCap=8 \
  --set edgeFunctions.githubAsyncWorker.orgSlotMaxPerOrg=4

# One past the ceiling. 5 x 4 = 20 in flight would also trip the product rule,
# but the RANGE rule runs first and is the one being pinned here.
assert_refused "refuses maxPerOrg one past the new ceiling" \
  "is outside 1-4" \
  --set edgeFunctions.githubAsyncWorker.orgSlotGlobalCap=8 \
  --set edgeFunctions.githubAsyncWorker.orgSlotMaxPerOrg=5

# The product ceiling moved WITH the range, not instead of it: 16 in flight is
# now legal (this is the case that used to be refused), and 24 is not. Both
# halves matter — asserting only the refusal would pass even if the ceiling had
# never moved.
assert_renders "permits exactly 16 in flight for one org" \
  --set edgeFunctions.githubAsyncWorker.orgSlotGlobalCap=8 \
  --set edgeFunctions.githubAsyncWorker.orgSlotMaxPerOrg=2 \
  --set edgeFunctions.githubAsyncWorker.drainConcurrency=8 \
  --set edgeFunctions.githubAsyncWorker.visibilityTimeoutSeconds=960 \
  --set edgeFunctions.worker.timeoutMs=960000 \
  --set edgeFunctions.gracefulExitTimeoutSeconds=1000 \
  --set edgeFunctions.terminationGracePeriodSeconds=1030

assert_refused "enforces the product ceiling at the new value, not the new range" \
  "above the 16 ceiling" \
  --set edgeFunctions.githubAsyncWorker.orgSlotGlobalCap=8 \
  --set edgeFunctions.githubAsyncWorker.orgSlotMaxPerOrg=3 \
  --set edgeFunctions.githubAsyncWorker.drainConcurrency=8 \
  --set edgeFunctions.githubAsyncWorker.visibilityTimeoutSeconds=960 \
  --set edgeFunctions.worker.timeoutMs=960000 \
  --set edgeFunctions.gracefulExitTimeoutSeconds=1000 \
  --set edgeFunctions.terminationGracePeriodSeconds=1030

# THE SHIPPED DEFAULTS STILL PASS THEIR OWN VALIDATION. Raising a bound is the
# classic way to ship a values.yaml that the chart's own rules reject on the
# next unrelated render, and nothing else here renders the chart with no --set
# at all.
assert_renders "the shipped defaults pass the raised validation unchanged" \
  --set global.environment=production
assert_env_value "the shipped default is still 1, not the new ceiling" \
  templates/edge-functions.yaml GITHUB_ASYNC_WORKER_ORG_SLOT_MAX_PER_ORG 1

# The documented recommendation is also still only a recommendation: 2 is what
# values.yaml tells an operator to use and it must keep rendering, distinct
# from the 4 the range now permits.
assert_env_value "the recommended value (2) is unchanged by the raised ceiling" \
  templates/edge-functions.yaml GITHUB_ASYNC_WORKER_ORG_SLOT_MAX_PER_ORG 2 \
  --set edgeFunctions.githubAsyncWorker.orgSlotGlobalCap=8 \
  --set edgeFunctions.githubAsyncWorker.orgSlotMaxPerOrg=2

echo

echo

echo "== continuous refill must ship ON and stay switchable without a code deploy =="
# Continuous refill changes the org-leased drain SHAPE: n messages kept in
# flight with the shortfall claimed as each settles, instead of a batch drained
# and re-claimed. It ships on, because the batch shape measured 5.20 effective
# concurrency of a possible 8.
#
# The property this guards is the ROLLBACK PATH. Before this knob, undoing the
# drain shape meant orgSlotGlobalCap: 0, which also switches off per-org
# leaseholders and gives back the cross-org throughput that is already working
# in production. A kill switch that cannot be reached, or that is not actually
# wired to the pod, is not a rollback path at all.

assert_env_value "continuous refill ships ON" \
  templates/edge-functions.yaml GITHUB_ASYNC_WORKER_ORG_SLOT_CONTINUOUS_REFILL 1

# The OFF position must render AND reach the container. This is the assertion
# that makes it a kill switch rather than a comment: a range check that passes
# while the value is dropped on the floor rolls nothing back.
assert_env_value "continuous refill can be switched OFF and reaches the pod" \
  templates/edge-functions.yaml GITHUB_ASYNC_WORKER_ORG_SLOT_CONTINUOUS_REFILL 0 \
  --set edgeFunctions.githubAsyncWorker.orgSlotContinuousRefill=0

# Turning refill off must NOT require giving up per-org leaseholders — that is
# the entire reason the knob exists, so pin the combination explicitly.
assert_env_value "refill OFF keeps per-org leaseholders ON" \
  templates/edge-functions.yaml GITHUB_ASYNC_WORKER_ORG_SLOT_GLOBAL_CAP 8 \
  --set edgeFunctions.githubAsyncWorker.orgSlotGlobalCap=8 \
  --set edgeFunctions.githubAsyncWorker.orgSlotMaxPerOrg=2 \
  --set edgeFunctions.githubAsyncWorker.orgSlotContinuousRefill=0

# A string boolean is the failure mode this knob is typed against: Boolean("false")
# is true in JS, so "false" would fail OPEN and the switch would not switch.
assert_refused "refuses a string boolean, which would fail OPEN at runtime" \
  "must be the integer 0 or 1" \
  --set-string edgeFunctions.githubAsyncWorker.orgSlotContinuousRefill=false

# Out of range: 2 is not "extra on". There is no low-water-mark parameter for an
# intermediate value to mean, so the range is binary on purpose.
assert_refused "refuses a value outside the binary range" \
  "is outside 0-1" \
  --set edgeFunctions.githubAsyncWorker.orgSlotContinuousRefill=2

echo

echo "== the org-leased run budget is settable, and its range MOVES with the isolate lifetime =="
# GITHUB_ASYNC_WORKER_ORG_SLOT_RUN_BUDGET_SECONDS is when a leaseholder stops
# claiming new messages and lets the ones in flight finish, so that
# EDGE_WORKER_TIMEOUT_MS cannot kill the isolate mid-message and hand the work
# back to pgmq as a redelivery.
#
# Two properties are guarded here, and the second is the one that needs a render
# test rather than a reading of the template:
#
#   1. The knob is REACHABLE through the chart at all. It shipped without a
#      values entry, which meant every Helm-managed deployment was pinned to the
#      derived default and the only way to shorten the budget was to hand-edit
#      the Deployment — i.e. off the supported path entirely.
#   2. The accepted range is DERIVED from edgeFunctions.worker.timeoutMs
#      (120 .. lifetime-150), not a constant. The A/B below renders the same 330
#      against two lifetimes and gets opposite answers; a rule that hardcoded
#      either endpoint would pass one of those cases wrongly.

# Unset is the shipped default, and unset must render NO entry. A rendered ""
# is not an absence: the worker reads it as a botched edit and fails it safe to
# the 120s floor, so an untouched deployment would silently stop claiming after
# two minutes.
assert_env_absent "the run budget ships unset, so the worker derives it" \
  templates/edge-functions.yaml GITHUB_ASYNC_WORKER_ORG_SLOT_RUN_BUDGET_SECONDS
assert_env_absent "an explicitly emptied value is still an absence, not a rendered empty string" \
  templates/edge-functions.yaml GITHUB_ASYNC_WORKER_ORG_SLOT_RUN_BUDGET_SECONDS \
  --set-string edgeFunctions.githubAsyncWorker.orgSlotRunBudgetSeconds=
assert_env_absent "an explicit null is an absence too" \
  templates/edge-functions.yaml GITHUB_ASYNC_WORKER_ORG_SLOT_RUN_BUDGET_SECONDS \
  --set edgeFunctions.githubAsyncWorker.orgSlotRunBudgetSeconds=null

# An in-range value has to reach the CONTAINER, not merely survive validation:
# a knob that renders nothing is the defect this whole section exists for.
assert_env_value "a shortened budget reaches the pod" \
  templates/edge-functions.yaml GITHUB_ASYNC_WORKER_ORG_SLOT_RUN_BUDGET_SECONDS 180 \
  --set edgeFunctions.githubAsyncWorker.orgSlotRunBudgetSeconds=180
# ...including with the feature actually on, which is the only configuration
# where the budget does anything.
assert_env_value "a shortened budget reaches the pod with per-org leaseholders enabled" \
  templates/edge-functions.yaml GITHUB_ASYNC_WORKER_ORG_SLOT_RUN_BUDGET_SECONDS 200 \
  --set edgeFunctions.githubAsyncWorker.orgSlotGlobalCap=8 \
  --set edgeFunctions.githubAsyncWorker.orgSlotMaxPerOrg=2 \
  --set edgeFunctions.githubAsyncWorker.orgSlotRunBudgetSeconds=200
# The ceiling is inclusive and is the same number the worker would have derived
# for itself, so spelling out the default explicitly must be accepted.
assert_env_value "the derived default may be written out explicitly (400s lifetime)" \
  templates/edge-functions.yaml GITHUB_ASYNC_WORKER_ORG_SLOT_RUN_BUDGET_SECONDS 250 \
  --set edgeFunctions.githubAsyncWorker.orgSlotRunBudgetSeconds=250

# One second past the ceiling is a budget that intends to still be claiming when
# the runtime kills the isolate — the defect — so it is REFUSED rather than
# clamped. Clamping would be worse than useless here: the ceiling IS the
# default, so an operator who typed 600 would get exactly what not setting the
# variable gives them, reported and inert.
assert_refused "one second past the derived ceiling is refused" \
  "exceeds the 250s ceiling derived from edgeFunctions.worker.timeoutMs=400000" \
  --set edgeFunctions.githubAsyncWorker.orgSlotRunBudgetSeconds=251
# The refusal must name the OTHER value, because the number alone is not wrong —
# the pairing is. Same contract as the drainConcurrency/timeoutMs rules above.
assert_refused "the refusal names the coupled remedy, not just the bound" \
  "raise edgeFunctions.worker.timeoutMs to >= 401000" \
  --set edgeFunctions.githubAsyncWorker.orgSlotRunBudgetSeconds=251

# THE A/B THAT PINS THE DERIVATION. 330 is production's budget (it runs
# EDGE_WORKER_TIMEOUT_MS=480000). Against the chart's 400s lifetime the same
# number is 80s too long, and the rule has to say so.
assert_refused "production's 330s budget is refused against the chart's 400s lifetime" \
  "orgSlotRunBudgetSeconds=330 exceeds the 250s ceiling" \
  --set edgeFunctions.githubAsyncWorker.orgSlotRunBudgetSeconds=330
LIFETIME480=(
  --set edgeFunctions.worker.timeoutMs=480000
  --set edgeFunctions.gracefulExitTimeoutSeconds=490
  --set edgeFunctions.terminationGracePeriodSeconds=510
)
assert_env_value "the same 330s budget renders once the isolate lives 480s" \
  templates/edge-functions.yaml GITHUB_ASYNC_WORKER_ORG_SLOT_RUN_BUDGET_SECONDS 330 \
  "${LIFETIME480[@]}" \
  --set edgeFunctions.githubAsyncWorker.orgSlotRunBudgetSeconds=330
assert_refused "the ceiling still binds at the raised lifetime, one second higher" \
  "exceeds the 330s ceiling derived from edgeFunctions.worker.timeoutMs=480000" \
  "${LIFETIME480[@]}" \
  --set edgeFunctions.githubAsyncWorker.orgSlotRunBudgetSeconds=331
# And the floor of the derivation: max(120, lifetime-150) never goes negative,
# so a very short isolate collapses the range to the single value 120 rather
# than producing a nonsense bound.
assert_env_value "a short isolate collapses the range to the 120s floor" \
  templates/edge-functions.yaml GITHUB_ASYNC_WORKER_ORG_SLOT_RUN_BUDGET_SECONDS 120 \
  --set edgeFunctions.worker.timeoutMs=200000 \
  --set edgeFunctions.githubAsyncWorker.orgSlotRunBudgetSeconds=120
assert_refused "a short isolate refuses anything above that floor" \
  "exceeds the 120s ceiling derived from edgeFunctions.worker.timeoutMs=200000" \
  --set edgeFunctions.worker.timeoutMs=200000 \
  --set edgeFunctions.githubAsyncWorker.orgSlotRunBudgetSeconds=121

# Below the floor is the silent-stall failure: a leaseholder past its deadline
# before it has claimed anything drains nothing while every liveness signal
# stays green.
assert_refused "a budget below one message's modelled cost is refused" \
  "orgSlotRunBudgetSeconds=119 is below the 120s floor" \
  --set edgeFunctions.githubAsyncWorker.orgSlotRunBudgetSeconds=119
# 0 must be refused BY NAME and not swallowed as "unset". 0 is falsey in a
# template, so a `default ""` normalisation would have made an operator's 0
# render as the derived 250 with no complaint.
assert_refused "zero is refused as a value, not silently read as unset" \
  "orgSlotRunBudgetSeconds=0 is below the 120s floor" \
  --set edgeFunctions.githubAsyncWorker.orgSlotRunBudgetSeconds=0
# Non-integers: the runtime would fail these safe to 120s, which is a real
# behaviour change the operator did not ask for. Refuse at render time instead.
assert_refused "a non-numeric budget is refused" \
  "must be an integer number of seconds or empty" \
  --set-string edgeFunctions.githubAsyncWorker.orgSlotRunBudgetSeconds=off
assert_refused "a fractional budget is refused" \
  "must be an integer number of seconds or empty" \
  --set-string edgeFunctions.githubAsyncWorker.orgSlotRunBudgetSeconds=180.5

echo

echo "== maintenance.active renders exactly the fence maintenance.sh down leaves =="

# ---------------------------------------------------------------------------
# maintenance.active: the release carries the maintenance posture, so a
# Postgres-restarting `helm upgrade` can run inside a window without lifting
# the fence (docs/operations/planned-maintenance.md, "Deploying a
# Postgres-restarting release in a window").
#
# The posture is only safe if it agrees with scripts/maintenance.sh field for
# field. Where the release and the live object differ, a client-side 3-way merge
# reverts the live value (writers come back while the primary is rolling), and
# server-side apply refuses on a field kubectl owns (the upgrade fails mid-window).
# So the writer set, the CronJob set and the page backend are READ FROM THE
# SCRIPT below, not restated here. Add a tier to STABLE_WRITERS or a CronJob to
# SUSPEND_CRONJOBS without teaching the chart about it, and this fails.
# ---------------------------------------------------------------------------
MAINT_SH="$CHART/scripts/maintenance.sh"
# The script's own array/scalar assignments, evaluated in a subshell so nothing
# else in it runs. Each is a single line of literals; anything fancier and the
# eval would be the wrong tool, which is itself worth failing on.
maint_sh_value() {
  local line
  line="$(grep -E "^$1=" "$MAINT_SH" | head -1)"
  [ -n "$line" ] || return 1
  ( eval "${line%%#*}"; eval "printf '%s\n' \"\${$1[@]}\"" )
}
mapfile -t MAINT_WRITERS < <(maint_sh_value STABLE_WRITERS)
mapfile -t MAINT_CRONJOBS < <(maint_sh_value SUSPEND_CRONJOBS)
MAINT_SH_PORT="$(maint_sh_value MAINT_PORT | tr -d '"')"

# assert_maintenance_posture "<label>" <extra helm args...>
# Renders the WHOLE chart as release `pawtograder` (the script's default RELEASE,
# so every <release>-<x> name it derives lines up) with the posture on, and checks:
#   - every Deployment/StatefulSet the script's discover_writers() would select
#     (component in STABLE_WRITERS, or web-*/functions-*) renders replicas: 0.
#     The one exception is functions under autoscaling, which must render NO
#     replicas (templates/edge-functions.yaml says why); the script's live 0
#     then holds.
#   - no HorizontalPodAutoscaler at all.
#   - every <release>-<SUSPEND_CRONJOBS> CronJob renders suspend: true.
#   - the primary web host's "/" and every channel host's "/" route to
#     <release>-maintenance on MAINT_PORT, the exact value the script patches in.
#   - the Postgres StatefulSets render byte-identically to the posture off.
# At least one writer, one CronJob and one Ingress must be seen, so an empty or
# broken render cannot pass by having nothing to check.
assert_maintenance_posture() {
  local label="$1"; shift
  local rel=pawtograder
  if [ "${#MAINT_WRITERS[@]}" -eq 0 ] || [ "${#MAINT_CRONJOBS[@]}" -eq 0 ] || [ -z "$MAINT_SH_PORT" ]; then
    echo "FAIL [$label]: could not read STABLE_WRITERS / SUSPEND_CRONJOBS / MAINT_PORT from $MAINT_SH"
    FAILED=1
    return
  fi
  if ! helm template "$rel" "$CHART" -n pawtograder-prod "$@" \
      --set maintenance.enabled=true --set maintenance.active=true >"$OUTFILE" 2>"$ERRFILE"; then
    echo "FAIL [$label]: render was REFUSED but should have succeeded"
    echo "       got: $(grep -oiE 'Error:.*' "$ERRFILE" | head -1)"
    FAILED=1
    return
  fi
  local stable_re cron_re
  stable_re="$(IFS='|'; echo "${MAINT_WRITERS[*]}")"
  cron_re="$(printf "${rel}-%s|" "${MAINT_CRONJOBS[@]}")"; cron_re="${cron_re%|}"
  # One line per document: kind, metadata.name, component label, spec.replicas
  # ("-" when absent), spec.suspend ("-" when absent). Top-level fields only:
  # metadata/spec children sit at exactly two spaces.
  local docs
  docs="$(awk '
    function flush() { if (kind != "") print kind, name, (comp == "" ? "-" : comp), rep, sus
                       kind = ""; name = ""; comp = ""; rep = "-"; sus = "-"; sect = "" }
    BEGIN { rep = "-"; sus = "-" }
    /^---/ { flush(); next }
    /^kind: / { kind = $2; next }
    /^[a-z]/ { sect = $1; next }
    sect == "metadata:" && /^  name: / && name == "" { name = $2 }
    sect == "metadata:" && /app\.kubernetes\.io\/component: / && comp == "" { comp = $2 }
    sect == "spec:" && /^  replicas: / { rep = $2 }
    sect == "spec:" && /^  suspend: / { sus = $2 }
    END { flush() }' "$OUTFILE")"
  local bad=0 writers=0 crons=0 kind name comp rep sus
  while read -r kind name comp rep sus; do
    case "$kind" in
      Deployment | StatefulSet)
        if [[ "$comp" =~ ^(${stable_re})$ || "$comp" == web-* || "$comp" == functions-* ]]; then
          writers=$((writers + 1))
          if [ "$rep" = "0" ]; then :
          elif [ "$comp" = "functions" ] && [ "$rep" = "-" ]; then :
          else
            echo "FAIL [$label]: $kind/$name ($comp) renders replicas $rep, not 0"; bad=1
          fi
        fi ;;
      HorizontalPodAutoscaler)
        echo "FAIL [$label]: HorizontalPodAutoscaler/$name is rendered; maintenance.sh deletes it"; bad=1 ;;
      CronJob)
        if [[ "$name" =~ ^(${cron_re})$ ]]; then
          crons=$((crons + 1))
          [ "$sus" = "true" ] || { echo "FAIL [$label]: CronJob/$name renders suspend $sus, not true"; bad=1; }
        fi ;;
    esac
  done <<<"$docs"
  # The script scales `functions` whether or not an HPA exists, so it must be
  # here at 0 or unrendered, never at a count, and it must be in the render.
  grep -qE '^Deployment [^ ]+ functions ' <<<"$docs" \
    || { echo "FAIL [$label]: no functions Deployment rendered to check"; bad=1; }
  [ "$writers" -gt 0 ] || { echo "FAIL [$label]: no writer workloads found to check"; bad=1; }
  [ "$crons" -gt 0 ] || { echo "FAIL [$label]: none of ${MAINT_CRONJOBS[*]} rendered to check"; bad=1; }

  # Page backend: the "/" path of the primary Ingress's rules[0], and of each
  # channel Ingress, must be the script's value exactly. `- path: /$` matches
  # "/" only, never an API path like /rest/v1/.
  local want_backend="${rel}-maintenance:${MAINT_SH_PORT}" ing got n_ing=0
  for ing in templates/ingress.yaml templates/ingress-channels.yaml; do
    helm template "$rel" "$CHART" -n pawtograder-prod "$@" \
      --set maintenance.enabled=true --set maintenance.active=true \
      --show-only "$ing" >"$OUTFILE.ing" 2>/dev/null || continue
    # Every "/" path in the channel Ingresses; only the FIRST in the primary one
    # (rules[0]; the api host's "/" is Kong, and extraHosts stay on web, as the
    # script leaves them).
    got="$(grep -A6 -E '^[[:space:]]*- path: /$' "$OUTFILE.ing" \
            | awk '/^[[:space:]]*name: / { n = $2 } /^[[:space:]]*number: / { print n ":" $2 }')"
    [ "$ing" = templates/ingress.yaml ] && got="$(head -1 <<<"$got")"
    while read -r b; do
      [ -n "$b" ] || continue
      n_ing=$((n_ing + 1))
      [ "$b" = "$want_backend" ] || { echo "FAIL [$label]: $ing routes \"/\" to $b, not $want_backend"; bad=1; }
    done <<<"$got"
  done
  rm -f "$OUTFILE.ing"
  [ "$n_ing" -gt 0 ] || { echo "FAIL [$label]: no web-host \"/\" backend found to check"; bad=1; }

  # And the posture leaves Postgres alone, byte for byte.
  local pg
  for pg in templates/postgres-statefulset.yaml templates/postgres-replica.yaml; do
    helm template "$rel" "$CHART" -n pawtograder-prod "$@" --show-only "$pg" >"$OUTFILE.off" 2>/dev/null || continue
    helm template "$rel" "$CHART" -n pawtograder-prod "$@" \
      --set maintenance.enabled=true --set maintenance.active=true \
      --show-only "$pg" >"$OUTFILE.on" 2>/dev/null
    cmp -s "$OUTFILE.off" "$OUTFILE.on" || { echo "FAIL [$label]: $pg changes under maintenance.active"; bad=1; }
  done
  rm -f "$OUTFILE.off" "$OUTFILE.on"

  if [ "$bad" -ne 0 ]; then FAILED=1; else echo "ok   [$label] ($writers writers, $crons CronJobs, $n_ing page backends)"; fi
}

# The shipped overlays, pinned just enough to render (the same pins the restart
# gate's PROD_FIXUPS uses for the prod examples). Staging carries the canary
# channel (web + functions) and the functions HPA; preview has autoscaling off,
# so functions renders an explicit 0 there (audit-partitions is switched on so
# the case has a CronJob to check); prod has the backup drill CronJobs.
MAINT_PROD_PINS=(
  --set monitoring.prometheusRules.labels.release=prometheus
  --set postgres.persistence.storageClass=gate
  --set postgres.walg.s3Prefix=s3://gate/wal-g
  --set backup.s3.endpoint=https://s3.gate.invalid
  --set web.image.tag=v0.0.0-gate
  --set edgeFunctions.image.tag=v0.0.0-gate
  --set migrations.image.tag=v0.0.0-gate
  --set backup.image.tag=v0.0.0-gate
)
assert_maintenance_posture "posture: staging overlay (HPA + canary channel)" \
  -f "$CHART/examples/values-staging.yaml"
assert_maintenance_posture "posture: preview overlay (functions without an HPA)" \
  -f "$CHART/examples/values-preview.yaml" --set auditPartitions.enabled=true --set seed.enabled=false
assert_maintenance_posture "posture: prod overlay (backup drill CronJobs)" \
  -f "$CHART/examples/values-prod.yaml" "${MAINT_PROD_PINS[@]}"
MAINT_PROD_OVERLAY="$CHART/../../../prod-charts/values/values-prod.yaml"
if [ -f "$MAINT_PROD_OVERLAY" ]; then
  assert_maintenance_posture "posture: prod-charts overlay (real production values)" \
    -f "$MAINT_PROD_OVERLAY" "${MAINT_PROD_PINS[@]}"
fi

# Codex R1 (PR #1181): the shipped overlays, with the worker on, must pass the
# worker's concurrency-scaled disk budget (templates/handout-sync-worker.yaml).
for vf in values-staging.yaml values-prod.yaml values-prod-noeso.yaml values-preview.yaml \
          values-forgejo-coder.yaml values-tartangrader.yaml; do
  pins=(); layers=(-f "$CHART/examples/$vf")
  case "$vf" in
    values-prod.yaml|values-prod-noeso.yaml) pins=("${MAINT_PROD_PINS[@]}") ;;
    # A branding skin: it is only ever layered on an environment's overlay.
    values-tartangrader.yaml) layers=(-f "$CHART/examples/values-staging.yaml" "${layers[@]}") ;;
  esac
  if helm template pawtograder "$CHART" -n pawtograder-prod "${layers[@]}" "${pins[@]}" \
      --set handoutSyncWorker.enabled=true --show-only "$HSW_T" >"$OUTFILE" 2>"$ERRFILE" \
     && grep -q 'name: HANDOUT_SYNC_CONCURRENCY' "$OUTFILE"; then
    echo "ok   [shipped examples/$vf passes the worker disk budget]"
  else
    echo "FAIL [shipped examples/$vf passes the worker disk budget]: $(grep -oiE 'Error:.*' "$ERRFILE" | head -1)"
    FAILED=1
  fi
done
# Codex R1 (PR #1181). validations.yaml refuses an in-window upgrade that would
# CREATE a writer `down` never recorded (it would come up at 0 and `up` would not
# restore it). That guard uses lookup, which `helm template` cannot exercise, so
# pin its writer list to the script's instead: a tier in STABLE_WRITERS but not
# in $stable (handout-sync-worker was) can be first enabled inside the window.
VALIDATIONS_STABLE="$(awk '/\$stable := list/{p=1} p{print} p&&/-}}/{exit}' "$CHART/templates/validations.yaml" \
  | grep -oE '"component" "[^"]+"' | awk -F'"' '{print $4}' | sort | tr '\n' ' ')"
MAINT_STABLE="$(printf '%s\n' "${MAINT_WRITERS[@]}" | sort | tr '\n' ' ')"
if [ -n "$MAINT_STABLE" ] && [ "$VALIDATIONS_STABLE" = "$MAINT_STABLE" ]; then
  echo "ok   [validations.yaml \$stable writers match maintenance.sh STABLE_WRITERS]"
else
  echo "FAIL [validations.yaml \$stable writers match maintenance.sh STABLE_WRITERS]: chart=[$VALIDATIONS_STABLE] script=[$MAINT_STABLE]"
  FAILED=1
fi

# Off is off: no marker, the HPA back, nothing suspended. (Byte-identity of the
# whole default render is proved against the previous chart, not here.)
assert_rendered_lacks "posture off: no maintenance-active marker on the Ingress" \
  templates/ingress.yaml "pawtograder.io/maintenance-active"
assert_rendered_contains "posture off: the functions HPA renders" \
  templates/edge-functions-hpa.yaml "kind: HorizontalPodAutoscaler" \
  --set edgeFunctions.autoscaling.enabled=true
assert_rendered_lacks "posture off: audit-partitions is not suspended" \
  templates/audit-partitions.yaml "suspend:"

# Refusals.
assert_refused "posture: active without the page is refused" \
  "maintenance.active=true requires maintenance.enabled=true" \
  --set maintenance.active=true
assert_refused "posture: active with the API on the web host is refused" \
  "maintenance.active=true requires global.apiOnSeparateHost=true" \
  --set maintenance.active=true --set maintenance.enabled=true --set global.apiOnSeparateHost=false
assert_refused "posture: active with a page port maintenance.sh does not patch is refused" \
  "maintenance.active=true requires maintenance.service.port=8080" \
  --set maintenance.active=true --set maintenance.enabled=true --set maintenance.service.port=9090
assert_refused "posture: active with no chart Ingress is refused" \
  "maintenance.active=true requires ingress.enabled=true" \
  --set maintenance.active=true --set maintenance.enabled=true --set ingress.enabled=false
assert_refused "posture: active with the seed hook enabled is refused" \
  "maintenance.active=true is refused with seed.enabled=true" \
  --set maintenance.active=true --set maintenance.enabled=true --set seed.enabled=true
assert_refused "posture: active with web disabled is refused" \
  "maintenance.active=true requires web.enabled=true" \
  --set maintenance.active=true --set maintenance.enabled=true --set web.enabled=false
assert_refused "posture: active with ingress.extraHosts aliases is refused" \
  "maintenance.active=true is refused while ingress.extraHosts is set" \
  --set maintenance.active=true --set maintenance.enabled=true --set 'ingress.extraHosts[0]=alias.example.com'
assert_refused "posture: a user-supplied posture marker annotation is refused" \
  "ingress.annotations must not set pawtograder.io/maintenance-active" \
  --set-string 'ingress.annotations.pawtograder\.io/maintenance-active=true'

echo "== kong metrics listener =="
KONG_MON=(--set monitoring.enabled=true --set monitoring.prometheusRules.labels.release=kps)
assert_rendered_contains "kong: metricsListener=admin keeps the admin API for /metrics" \
  templates/kong.yaml '"0.0.0.0:8001"' "${KONG_MON[@]}"
assert_rendered_contains "kong: metricsListener=status serves /metrics from the status API" \
  templates/kong.yaml '"0.0.0.0:8100"' "${KONG_MON[@]}" --set kong.metricsListener=status
assert_rendered_lacks "kong: metricsListener=status turns the admin API off" \
  templates/kong.yaml '"0.0.0.0:8001"' "${KONG_MON[@]}" --set kong.metricsListener=status
assert_rendered_contains "kong: the ServiceMonitor follows the status port" \
  templates/monitoring.yaml "port: status-metrics" "${KONG_MON[@]}" --set kong.metricsListener=status
assert_refused "kong: an unknown metricsListener is refused" \
  "kong.metricsListener must be admin or status" --set kong.metricsListener=bogus

echo "== forgejo runner and coder: isolation and the job namespace =="
# These components need the release named pawtograder.
APPS=(-n pawtograder -f "$CHART/examples/values-forgejo-coder.yaml")
apps() { helm template pawtograder "$CHART" "${APPS[@]}" "$@" 2>"$ERRFILE"; }
apps_refused() {
  local label="$1" want="$2"; shift 2
  if apps "$@" >/dev/null; then
    echo "FAIL [$label]: render SUCCEEDED but the guard should have refused it"; FAILED=1
  elif ! grep -qF "$want" "$ERRFILE"; then
    echo "FAIL [$label]: refused, but message missing expected text: $want"
    echo "       got: $(grep -oiE 'Error:.*' "$ERRFILE" | head -1)"; FAILED=1
  else
    echo "ok   [$label]"
  fi
}
apps_has() {
  local label="$1" expect="$2" want="$3"; shift 3
  if ! apps "$@" >"$OUTFILE"; then
    echo "FAIL [$label]: render was REFUSED but should have succeeded"
    echo "       got: $(grep -oiE 'Error:.*' "$ERRFILE" | head -1)"; FAILED=1
  elif grep -qF -- "$want" "$OUTFILE"; then
    if [ "$expect" = yes ]; then echo "ok   [$label]"; else echo "FAIL [$label]: rendered, but contains: $want"; FAILED=1; fi
  else
    if [ "$expect" = no ]; then echo "ok   [$label]"; else echo "FAIL [$label]: rendered, but missing: $want"; FAILED=1; fi
  fi
}
WS_NS=(--set coderBootstrap.workspaceNamespace=pawtograder-ws
  --set coder.coder.serviceAccount.workspacePerms=false
  --set 'coder.coder.serviceAccount.workspaceNamespaces[0].name=pawtograder-ws'
  --set 'coder.coder.serviceAccount.workspaceNamespaces[0].workspacePerms=true')

apps_has "apps: the shipped overlay renders" yes "kind: Deployment"

# The git worker on Forgejo (#1278). The forgejo-coder overlay is the one that enables Forgejo.
# apps_block: like apps_has, but matches across lines, with every run of whitespace as one space.
apps_block() {
  local label="$1" expect="$2" want="$3" flat; shift 3
  if ! apps "$@" >"$OUTFILE"; then
    echo "FAIL [$label]: render was REFUSED but should have succeeded"
    echo "       got: $(grep -oiE 'Error:.*' "$ERRFILE" | head -1)"; FAILED=1; return
  fi
  flat="$(tr -s ' \n' ' ' <"$OUTFILE")"
  if [[ "$flat" == *"$want"* ]]; then
    if [ "$expect" = yes ]; then echo "ok   [$label]"; else echo "FAIL [$label]: rendered, but contains: $want"; FAILED=1; fi
  else
    if [ "$expect" = no ]; then echo "ok   [$label]"; else echo "FAIL [$label]: rendered, but missing: $want"; FAILED=1; fi
  fi
}
FJ_W=(--set handoutSyncWorker.enabled=true --show-only "$HSW_T")
FJ_NP=(--set handoutSyncWorker.enabled=true --show-only "$HSW_NP")
FJ_CNP=("${FJ_NP[@]}" --set handoutSyncWorker.networkPolicy.cilium.enabled=true)
apps_block "forgejo on: the worker gets FORGEJO_INTERNAL_URL" yes \
  '- name: FORGEJO_INTERNAL_URL value: "http://pawtograder-forgejo-http:3000"' "${FJ_W[@]}"
apps_has "forgejo on: --allow-net adds exactly the Forgejo Service" yes \
  '"--allow-net=pawtograder-kong:8000,api.github.com:443,0.0.0.0:9464,pawtograder-forgejo-http:3000"' \
  "${FJ_W[@]}" --set redis.provider=none
for key in FORGEJO_WORKER_USERNAME FORGEJO_WORKER_TOKEN; do
  apps_block "forgejo on: $key is one allowlisted, optional Secret key" yes \
    "- name: $key valueFrom: secretKeyRef: name: pawtograder-forgejo-git-worker key: $key optional: true" \
    "${FJ_W[@]}" --set handoutSyncWorker.secretSources.forgejo=pawtograder-forgejo-git-worker
done
apps_has "forgejo on: the worker has no site-admin credentials by default" no "name: FORGEJO_ADMIN_" "${FJ_W[@]}"
apps_has "forgejo on: the admin fallback is off by default" no "name: FORGEJO_WORKER_USE_ADMIN" "${FJ_W[@]}"
apps_block "forgejo on: useAdmin opts in to the admin fallback" yes \
  '- name: FORGEJO_WORKER_USE_ADMIN value: "true" - name: FORGEJO_ADMIN_USERNAME valueFrom:' \
  "${FJ_W[@]}" --set handoutSyncWorker.forgejo.useAdmin=true
apps_has "forgejo on: the edge functions never get the worker's token" no "name: FORGEJO_WORKER_TOKEN" \
  --show-only templates/edge-functions.yaml
apps_has "forgejo on: the edge functions get the worker's username" yes "name: FORGEJO_WORKER_USERNAME" \
  --show-only templates/edge-functions.yaml
apps_block "forgejo on: plain egress admits this release's Forgejo by name and instance" yes \
  '- podSelector: matchLabels: app.kubernetes.io/instance: pawtograder app.kubernetes.io/name: forgejo ports: - { port: 3000, protocol: TCP }' \
  "${FJ_NP[@]}"
apps_block "forgejo on: cilium egress admits this release's Forgejo by name and instance" yes \
  'app.kubernetes.io/instance: "pawtograder" app.kubernetes.io/name: "forgejo" toPorts: - ports: - { port: "3000", protocol: TCP }' \
  "${FJ_CNP[@]}"
apps_refused "forgejo on: extraEnv cannot replace a chart-managed FORGEJO_ variable" \
  "FORGEJO_INTERNAL_URL" --set handoutSyncWorker.enabled=true \
  --set 'handoutSyncWorker.extraEnv[0].name=FORGEJO_INTERNAL_URL' \
  --set 'handoutSyncWorker.extraEnv[0].value=http://elsewhere.example'
# Forgejo off (BASE), including with useAdmin left on: nothing may be left behind.
assert_rendered_lacks "forgejo off: no FORGEJO_ env on the worker" "$HSW_T" "name: FORGEJO_" \
  "${HSW[@]}" --set handoutSyncWorker.forgejo.useAdmin=true
assert_rendered_lacks "forgejo off: no Forgejo host in --allow-net" "$HSW_T" "forgejo-http" "${HSW[@]}"
assert_rendered_lacks "forgejo off: no Forgejo egress in the plain policy" "$HSW_NP" ": forgejo" "${HSW[@]}"
assert_rendered_lacks "forgejo off: no Forgejo egress in the cilium policy" "$HSW_NP" ': "forgejo"' "${HSW_CILIUM[@]}"
apps_refused "apps: Coder token rotation needs its Secret in envFromSecrets" \
  "pawtograder-coder-api in edgeFunctions.envFromSecrets" --set coderTokenRotation.enabled=true
apps_has "apps: Coder token rotation may restart only the functions Deployments" yes \
  'resourceNames: ["pawtograder-functions"]' --set coderTokenRotation.enabled=true \
  --set 'edgeFunctions.envFromSecrets={pawtograder-coder-api}'
apps_refused "apps: postgres-meta reachable from jobs is refused" \
  "stops their pods reaching postgres-meta" --set meta.enabled=true
apps_refused "apps: Studio reachable from jobs is refused" \
  "stops their pods reaching Studio" --set studio.enabled=true
apps_refused "apps: Kong's admin API reachable from jobs is refused" \
  "stops their pods reaching Kong's admin API" --set monitoring.enabled=true --set kong.metricsListener=admin \
  --set monitoring.allowMissingWorkflowMetrics=true
apps_refused "apps: coder alone is refused too" \
  "stops their pods reaching postgres-meta" --set meta.enabled=true --set forgejoRunner.enabled=false
apps_has "apps: metrics from Kong's status API pass the guard" yes '"0.0.0.0:8100"' \
  --set monitoring.enabled=true --set monitoring.allowMissingWorkflowMetrics=true
apps_has "apps: meta and Studio are allowed with the Cilium deny" yes "kind: CiliumNetworkPolicy" \
  --set meta.enabled=true --set studio.enabled=true --set networkPolicy.cilium.enabled=true
apps_has "apps: meta and Studio are allowed when egress is asserted enforced" yes "name: pawtograder-forgejo-runner-jobs" \
  --set meta.enabled=true --set networkPolicy.cniEnforcesEgress=true --set networkPolicy.enabled=true
apps_refused "apps: cniEnforcesEgress without the job egress policy is refused" \
  "renders no egress policy for job pods" \
  --set networkPolicy.cniEnforcesEgress=true --set networkPolicy.enabled=true --set forgejoRunner.networkPolicy.enabled=false
apps_refused "apps: cniEnforcesEgress without the workspace egress policy is refused" \
  "renders no egress policy for Coder workspaces" --set networkPolicy.cniEnforcesEgress=true
apps_has "apps: no Cilium policy unless asked" no "kind: CiliumNetworkPolicy"
apps_has "apps: the Cilium deny for job pods goes in the job namespace" yes "namespace: pawtograder-actions" \
  --set networkPolicy.cilium.enabled=true --show-only templates/forgejo-coder-cilium.yaml
apps_has "apps: the Cilium deny for workspaces goes in the workspace namespace" yes "namespace: pawtograder-ws" \
  --set networkPolicy.cilium.enabled=true "${WS_NS[@]}" --show-only templates/forgejo-coder-cilium.yaml
apps_has "apps: the Cilium deny leaves only Forgejo's HTTP port open in the release" yes \
  '{ port: "3001", endPort: 65535, protocol: TCP }' --set networkPolicy.cilium.enabled=true --show-only templates/forgejo-coder-cilium.yaml
apps_refused "apps: the Cilium deny needs a matchLabels ingress controller selector" \
  "needs networkPolicy.ingressControllerNamespaceSelector as matchLabels only" \
  --set networkPolicy.cilium.enabled=true --set networkPolicy.ingressControllerNamespaceSelector.matchLabels=null \
  --set 'networkPolicy.ingressControllerNamespaceSelector.matchExpressions[0].key=x' \
  --set 'networkPolicy.ingressControllerNamespaceSelector.matchExpressions[0].operator=Exists'

apps_refused "runner: no tokenSecret is refused" \
  "forgejoRunner.dispatcher.tokenSecret must name a Secret" --set forgejoRunner.dispatcher.tokenSecret=
apps_refused "runner: no jobNamespace is refused" \
  "forgejoRunner.jobNamespace must name an existing namespace other than pawtograder" --set forgejoRunner.jobNamespace=
apps_refused "runner: jobs in the release namespace are refused" \
  "forgejoRunner.jobNamespace must name an existing namespace other than pawtograder" --set forgejoRunner.jobNamespace=pawtograder
apps_refused "runner: jobs in the workspace namespace are refused" \
  "keep them apart" "${WS_NS[@]}" --set forgejoRunner.jobNamespace=pawtograder-ws
apps_refused "runner: a malformed org name is refused" \
  "isn't a Forgejo organization name" --set 'forgejoRunner.dispatcher.orgs={cs3500,bad/org}'
apps_has "runner: orgs reach the dispatcher" yes '{ name: ORGS, value: "cs3500,cs2500" }' \
  --set 'forgejoRunner.dispatcher.orgs={cs3500,cs2500}' --show-only templates/forgejo-runner.yaml
apps_has "runner: the dispatcher never mounts the Forgejo admin password" no "pawtograder-forgejo-admin" \
  --show-only templates/forgejo-runner.yaml
apps_has "runner: Forgejo admits job pods from the job namespace" yes \
  "matchLabels: { kubernetes.io/metadata.name: pawtograder-actions }" \
  --set networkPolicy.enabled=true --show-only templates/networkpolicy.yaml
label="runner: the dispatcher's Role and RoleBinding exist only in the job namespace"
if ! apps --show-only templates/forgejo-runner.yaml >"$OUTFILE"; then
  echo "FAIL [$label]: render was REFUSED"; FAILED=1
else
  rbac_ns="$(awk '/^---/ { k = "" } /^kind: Role(Binding)?$/ { k = $2 } k && /^  namespace:/ { print k, $2; k = "" }' "$OUTFILE" | sort | uniq | tr '\n' ' ')"
  if [ "$rbac_ns" = "Role pawtograder-actions RoleBinding pawtograder-actions " ]; then echo "ok   [$label]"
  else echo "FAIL [$label]: got $rbac_ns"; FAILED=1; fi
fi

echo

echo "== forgejo runner: action mirrors and capacity against the job namespace quota =="
SVC_URL='DEFAULT_ACTIONS_URL: "http://pawtograder-forgejo-http.pawtograder.svc:3000"'
apps_has "mirrors: bare uses: names resolve against Forgejo's Service by default" yes "$SVC_URL" \
  --show-only templates/forgejo-actions-mirrors.yaml
apps_has "mirrors: Forgejo reads DEFAULT_ACTIONS_URL from the chart's ConfigMap" yes \
  "name: pawtograder-forgejo-actions" --show-only charts/forgejo/templates/gitea/deployment.yaml
apps_has "mirrors: the hook Job renders" yes "name: pawtograder-forgejo-action-mirrors" \
  --show-only templates/forgejo-actions-mirrors.yaml
apps_has "mirrors: the hook authenticates with its token, not the admin password" no "pawtograder-forgejo-admin" \
  --show-only templates/forgejo-actions-mirrors.yaml
apps_has "mirrors: with the runner off, bare names resolve against upstreamURL" yes 'DEFAULT_ACTIONS_URL: "https://github.com"' \
  --set forgejoRunner.enabled=false --show-only templates/forgejo-actions-mirrors.yaml
apps_has "mirrors: with the runner off, there's no hook" no "kind: Job" \
  --set forgejoRunner.enabled=false --show-only templates/forgejo-actions-mirrors.yaml
apps_has "mirrors: source=upstream resolves against upstreamURL" yes 'DEFAULT_ACTIONS_URL: "https://code.example.com"' \
  --set forgejoRunner.actions.source=upstream --set forgejoRunner.actions.upstreamURL=https://code.example.com/ \
  --show-only templates/forgejo-actions-mirrors.yaml
apps_has "mirrors: source=upstream renders no hook" no "kind: Job" \
  --set forgejoRunner.actions.source=upstream --show-only templates/forgejo-actions-mirrors.yaml
apps_refused "mirrors: an unknown source is refused" \
  "forgejoRunner.actions.source must be mirrors or upstream" --set forgejoRunner.actions.source=cache
apps_refused "mirrors: an upstreamURL that isn't a URL is refused" \
  "must be an http(s) URL" --set forgejoRunner.actions.source=upstream --set forgejoRunner.actions.upstreamURL=github.com
apps_refused "mirrors: setting DEFAULT_ACTIONS_URL in Forgejo's config is refused" \
  "the chart sets it from forgejoRunner.actions" --set forgejo.gitea.config.actions.DEFAULT_ACTIONS_URL=https://github.com
NO_ACTIONS_ENV="$(mktemp)"
cat >"$NO_ACTIONS_ENV" <<'YAML'
forgejo:
  gitea:
    additionalConfigFromEnvs:
      - name: FORGEJO__DATABASE__PASSWD
        valueFrom:
          secretKeyRef: { name: pawtograder-forgejo-db, key: PGPASSWORD }
      - name: FORGEJO__WEBHOOK__ALLOWED_HOST_LIST
        valueFrom:
          configMapKeyRef: { name: pawtograder-forgejo-webhook, key: ALLOWED_HOST_LIST }
YAML
apps_refused "mirrors: an overlay that drops the DEFAULT_ACTIONS_URL env entry is refused" \
  "must keep the chart's FORGEJO__ACTIONS__DEFAULT_ACTIONS_URL entry" -f "$NO_ACTIONS_ENV"
rm -f "$NO_ACTIONS_ENV"
apps_refused "mirrors: no tokenSecret is refused" \
  "needs forgejoRunner.actions.tokenSecret" --set forgejoRunner.actions.tokenSecret=
apps_refused "mirrors: an empty list is refused" \
  "leaves every bare uses: name unresolvable" --set forgejoRunner.actions.mirrors=null
# --set on a list index replaces the whole list, so each case spells out its entries.
M0=(--set 'forgejoRunner.actions.mirrors[0].repo=actions/checkout' --set 'forgejoRunner.actions.mirrors[0].ref=v4')
apps_refused "mirrors: a repo without an owner is refused" \
  "must be owner/name" --set 'forgejoRunner.actions.mirrors[0].repo=checkout' --set 'forgejoRunner.actions.mirrors[0].ref=v4'
apps_refused "mirrors: the same repo twice is refused" "lists Actions/Checkout twice" "${M0[@]}" \
  --set 'forgejoRunner.actions.mirrors[1].repo=Actions/Checkout' --set 'forgejoRunner.actions.mirrors[1].ref=v4'
apps_refused "mirrors: a mirror without a ref is refused" \
  "needs a ref" --set 'forgejoRunner.actions.mirrors[0].repo=actions/checkout'
apps_refused "mirrors: an ssh upstream is refused" "give the upstream's http(s) clone URL" "${M0[@]}" \
  --set 'forgejoRunner.actions.mirrors[0].url=git@github.com:actions/checkout'
apps_has "mirrors: a url override reaches the hook" yes 'https://code.example.com/mirrors/checkout.git' "${M0[@]}" \
  --set 'forgejoRunner.actions.mirrors[0].url=https://code.example.com/mirrors/checkout.git' \
  --show-only templates/forgejo-actions-mirrors.yaml
apps_refused "mirrors: a malformed interval is refused" \
  "must be a duration such as 8h" --set forgejoRunner.actions.mirrorInterval=8hours

apps_has "quota: capacity within the quota renders" yes "kind: Deployment" --set forgejoRunner.capacity=4 \
  --set forgejoRunner.quota.pods=4 --set forgejoRunner.quota.requests\\.cpu=4 --set forgejoRunner.quota.limits\\.memory=16Gi
apps_has "quota: milli-units add up exactly" yes "kind: Deployment" --set forgejoRunner.capacity=10 \
  --set forgejoRunner.resources.requests.cpu=100m --set forgejoRunner.quota.requests\\.cpu=1
apps_refused "quota: capacity over requests.cpu is refused, naming what fits" \
  "forgejoRunner.capacity=4 doesn't fit forgejoRunner.quota.requests.cpu=3: 4 jobs × 1. At most 3 fit" \
  --set forgejoRunner.capacity=4 --set forgejoRunner.quota.requests\\.cpu=3
apps_refused "quota: capacity over limits.memory is refused" \
  "doesn't fit forgejoRunner.quota.limits.memory=15Gi: 4 jobs × 4Gi. At most 3 fit" \
  --set forgejoRunner.capacity=4 --set forgejoRunner.quota.limits\\.memory=15Gi
apps_refused "quota: capacity over pods is refused" \
  "is more job pods than forgejoRunner.quota.pods=1" --set forgejoRunner.quota.pods=1
apps_refused "quota: a quota on a value job pods don't declare is refused" \
  "forgejoRunner.resources.limits.ephemeral-storage is empty" \
  --set forgejoRunner.resources.limits.ephemeral-storage=null --set forgejoRunner.quota.limits\\.ephemeral-storage=100Gi
apps_refused "quota: an unknown key is refused" \
  "forgejoRunner.quota.services isn't a key the chart checks" --set forgejoRunner.quota.services=3
apps_refused "quota: an unreadable quantity is refused" \
  "isn't a quantity the chart can read" --set forgejoRunner.quota.requests\\.cpu=four
label="mirrors: nothing renders with Forgejo off"
if ! helm template t "$CHART" "${BASE[@]}" >"$OUTFILE" 2>"$ERRFILE"; then echo "FAIL [$label]: render was REFUSED"; FAILED=1
elif grep -qF "forgejo-actions" "$OUTFILE"; then echo "FAIL [$label]: rendered forgejo-actions objects"; FAILED=1
else echo "ok   [$label]"; fi

echo

echo "== backups of Forgejo and Coder (#1192) =="
# backup-apps.yaml renders one CronJob per enabled app; verify and the restore drill
# check each app's newest set. The overlay runs both apps on this chart's Postgres.
BK=(--set backup.enabled=true --set backup.s3.endpoint=https://s3.example.com)
BK_OWN_FORGEJO=(--set forgejo.database=own --set forgejo-db.enabled=true
  --set forgejo.gitea.config.database.HOST=pawtograder-forgejo-db:5432)
BK_OWN_CODER=(--set coder.database=own --set coder-db.enabled=true
  --set 'coder.coder.env[0].name=CODER_PG_CONNECTION_URL'
  --set 'coder.coder.env[0].value=postgres://coder@pawtograder-coder-db:5432/coder?sslmode=disable')
BK_NO_FORGEJO=(--set forgejo.enabled=false --set forgejoRunner.enabled=false)
BK_NO_CODER=(--set coder.enabled=false)
BK_ONLY=(--show-only templates/backup-apps.yaml)

apps_has "backups: Forgejo gets a backup CronJob" yes "name: pawtograder-backup-forgejo" "${BK[@]}" "${BK_ONLY[@]}"
apps_has "backups: Coder gets a backup CronJob" yes "name: pawtograder-backup-coder" "${BK[@]}" "${BK_ONLY[@]}"
apps_has "backups: the app backups run on backup.schedule" yes 'schedule: "17 3 * * *"' "${BK[@]}" \
  --set 'backup.schedule=17 3 * * *' "${BK_ONLY[@]}"
apps_has "backups: the app sets land under daily/, which the retention tiers cover" yes \
  's3/${S3_BUCKET}/$1/forgejo-${TS}.${f#*:}' "${BK[@]}" "${BK_ONLY[@]}"
apps_has "backups: the monthly tier copies app sets too" yes "monthly/coder-\${TS:0:6}" "${BK[@]}" \
  --set backup.retention.monthlyDays=90 "${BK_ONLY[@]}"
apps_has "backups: off with backup.enabled=false" no "pawtograder-backup-forgejo" --set backup.enabled=false
apps_has "backups: Forgejo off renders no Forgejo backup" no "pawtograder-backup-forgejo" "${BK[@]}" "${BK_NO_FORGEJO[@]}"
apps_has "backups: Coder off renders no Coder backup" no "pawtograder-backup-coder" "${BK[@]}" "${BK_NO_CODER[@]}"
apps_has "backups: both off render no app backup" no "backup-forgejo" "${BK[@]}" "${BK_NO_FORGEJO[@]}" "${BK_NO_CODER[@]}"
apps_has "backups: both off still back up Pawtograder" yes "name: pawtograder-backup" "${BK[@]}" \
  "${BK_NO_FORGEJO[@]}" "${BK_NO_CODER[@]}" --show-only templates/backup.yaml
apps_has "backups: Forgejo on pawtograder dumps from this chart's Postgres" yes "value: pawtograder-postgres" \
  "${BK[@]}" "${BK_NO_CODER[@]}" "${BK_ONLY[@]}"
apps_has "backups: Forgejo on pawtograder dumps as supabase_admin" yes "value: supabase_admin" \
  "${BK[@]}" "${BK_NO_CODER[@]}" "${BK_ONLY[@]}"
apps_has "backups: Forgejo on own dumps from forgejo-db" yes "value: pawtograder-forgejo-db" \
  "${BK[@]}" "${BK_NO_CODER[@]}" "${BK_OWN_FORGEJO[@]}" "${BK_ONLY[@]}"
apps_has "backups: Forgejo on own dumps with forgejo-db's superuser" yes "name: pawtograder-forgejo-db-superuser" \
  "${BK[@]}" "${BK_NO_CODER[@]}" "${BK_OWN_FORGEJO[@]}" "${BK_ONLY[@]}"
apps_has "backups: Forgejo on own no longer dumps from this chart's Postgres" no "value: pawtograder-postgres" \
  "${BK[@]}" "${BK_NO_CODER[@]}" "${BK_OWN_FORGEJO[@]}" "${BK_ONLY[@]}"
apps_has "backups: Coder on pawtograder dumps from this chart's Postgres" yes "value: pawtograder-postgres" \
  "${BK[@]}" "${BK_NO_FORGEJO[@]}" "${BK_ONLY[@]}"
apps_has "backups: Coder on own dumps from coder-db" yes "value: pawtograder-coder-db" \
  "${BK[@]}" "${BK_NO_FORGEJO[@]}" "${BK_OWN_CODER[@]}" "${BK_ONLY[@]}"
apps_has "backups: the dump uses <app>-db.image, which is at least the server's Postgres" yes \
  "image: ghcr.io/pawtograder/mirror/postgres:18.6" "${BK[@]}" "${BK_ONLY[@]}"
apps_has "backups: Forgejo's backup mounts its repository volume read-only" yes "claimName: gitea-shared-storage" \
  "${BK[@]}" "${BK_ONLY[@]}"
apps_has "backups: Forgejo's backup runs on Forgejo's node (RWO volume)" yes "app.kubernetes.io/name: forgejo" \
  "${BK[@]}" "${BK_ONLY[@]}"
apps_has "backups: Forgejo's backup takes Forgejo's tolerations" yes "key: forgejo-only" "${BK[@]}" \
  --set 'forgejo.tolerations[0].key=forgejo-only' --set 'forgejo.tolerations[0].operator=Exists' "${BK_ONLY[@]}"
apps_has "backups: Forgejo's backup follows persistence.claimName" yes "claimName: repos" "${BK[@]}" \
  --set forgejo.persistence.claimName=repos "${BK_ONLY[@]}"
apps_has "backups: Forgejo's repositories are copied with git, not as files" yes \
  'git clone --quiet --mirror --no-local "$1" "$2"' "${BK[@]}" "${BK_ONLY[@]}"
apps_has "backups: the repository copy keeps Forgejo's config, HEAD and hooks" yes \
  "for f in config HEAD description hooks; do" "${BK[@]}" "${BK_ONLY[@]}"
apps_has "backups: the repository copy runs on Forgejo's image" yes \
  "image: ghcr.io/pawtograder/mirror/forgejo/forgejo:15.0.9-rootless" "${BK[@]}" "${BK_NO_CODER[@]}" "${BK_ONLY[@]}"
apps_has "backups: the archive takes the repositories from the git copies" yes \
  '--transform "s,^scratch/repositories,./$ROOT,S"' "${BK[@]}" "${BK_ONLY[@]}"
apps_has "backups: the archive follows repository.ROOT" yes "ROOT=repos" "${BK[@]}" \
  --set forgejo.gitea.config.repository.ROOT=/data/repos "${BK_ONLY[@]}"
apps_has "backups: the archive leaves out Forgejo's live queues by name" yes "-path /data/queues" \
  "${BK[@]}" "${BK_ONLY[@]}"
apps_has "backups: no tar exit status is accepted" no 'RC=$?' "${BK[@]}" "${BK_ONLY[@]}"
apps_has "backups: the dump waits for its database server first" yes 'pg_isready -q -t 2 && break' \
  "${BK[@]}" "${BK_ONLY[@]}"
apps_has "backups: a repository git can't read is left out, and fails the run after the upload" yes \
  'DEFERRED_FAILURE="repositories git could not read were left out of the set:' "${BK[@]}" "${BK_ONLY[@]}"
apps_has "backups: a set missing a repository gets no monthly copy" yes 'incomplete set: no monthly copy from it' \
  "${BK[@]}" "${BK_NO_CODER[@]}" --set backup.retention.monthlyDays=90 "${BK_ONLY[@]}"
apps_has "backups: Coder's backup has no repository step" no "broken-repositories" "${BK[@]}" "${BK_NO_FORGEJO[@]}" \
  "${BK_ONLY[@]}"
if apps "${BK[@]}" "${BK_ONLY[@]}" >"$OUTFILE"; then
  label="backups: Forgejo's pg_dump runs before the repository copy, and that before the archive"
  dump_line=$(grep -n 'pg_dump -Fc > /scratch/forgejo.dump' "$OUTFILE" | head -1 | cut -d: -f1)
  git_line=$(grep -n 'git clone --quiet --mirror' "$OUTFILE" | head -1 | cut -d: -f1)
  tar_line=$(grep -n 'tar -C / --no-recursion' "$OUTFILE" | head -1 | cut -d: -f1)
  if [ -n "$dump_line" ] && [ -n "$git_line" ] && [ -n "$tar_line" ] \
    && [ "$dump_line" -lt "$git_line" ] && [ "$git_line" -lt "$tar_line" ]; then echo "ok   [$label]"
  else echo "FAIL [$label]: pg_dump at line ${dump_line:-none}, git at ${git_line:-none}, tar at ${tar_line:-none}"; FAILED=1; fi
  label="backups: an incomplete set's marker is uploaded before the set itself"
  marker_line=$(grep -nF 'upload /scratch/broken-repositories "s3/${S3_BUCKET}/daily/forgejo-${TS}.incomplete"' "$OUTFILE" | head -1 | cut -d: -f1)
  daily_line=$(grep -n '^ *upload_all daily$' "$OUTFILE" | head -1 | cut -d: -f1)
  if [ -n "$marker_line" ] && [ -n "$daily_line" ] && [ "$marker_line" -lt "$daily_line" ]; then echo "ok   [$label]"
  else echo "FAIL [$label]: marker upload at line ${marker_line:-none}, daily upload at ${daily_line:-none}"; FAILED=1; fi
fi
apps_has "backups: Coder's backup uploads no incomplete marker" no ".incomplete" "${BK[@]}" "${BK_NO_FORGEJO[@]}" \
  "${BK_ONLY[@]}"
if apps "${BK[@]}" --show-only templates/backup.yaml >"$OUTFILE"; then
  label="backups: Pawtograder's own dump waits for its database server first"
  wait_line=$(grep -n 'pg_isready -q -t 2 && break' "$OUTFILE" | head -1 | cut -d: -f1)
  dump_line=$(grep -n 'pg_dump -Fc > "$FILE"' "$OUTFILE" | head -1 | cut -d: -f1)
  if [ -n "$wait_line" ] && [ -n "$dump_line" ] && [ "$wait_line" -lt "$dump_line" ]; then echo "ok   [$label]"
  else echo "FAIL [$label]: pg_isready at line ${wait_line:-none}, pg_dump at ${dump_line:-none}"; FAILED=1; fi
fi
apps_has "backups: Pawtograder's dump waits a bounded number of times" yes 'for i in $(seq 1 30); do pg_isready' \
  "${BK[@]}" --show-only templates/backup.yaml
apps_has "backups: Pawtograder's dump waits with backups on and the apps off" yes 'pg_isready -q -t 2 && break' \
  "${BK[@]}" "${BK_NO_FORGEJO[@]}" "${BK_NO_CODER[@]}" --show-only templates/backup.yaml
apps_has "backups: verify fails on an incomplete Forgejo set, naming its repositories" yes \
  'forgejo-${APP_TS} is incomplete: its backup left out these repositories:' "${BK[@]}" \
  --show-only templates/backup-verify.yaml
apps_has "backups: verify prints the incomplete set's list" yes \
  'mc cat "s3/${S3_BUCKET}/daily/forgejo-${APP_TS}.incomplete"' "${BK[@]}" --show-only templates/backup-verify.yaml
apps_has "backups: verify has no incomplete check with Forgejo off" no ".incomplete" "${BK[@]}" "${BK_NO_FORGEJO[@]}" \
  --show-only templates/backup-verify.yaml
apps_has "backups: verify checks Forgejo's newest dump" yes 'daily/forgejo-${APP_TS}.dump' "${BK[@]}" \
  --show-only templates/backup-verify.yaml
apps_has "backups: verify requires Forgejo's archive beside its dump" yes 'has no forgejo-${APP_TS}.tar.gz beside it' \
  "${BK[@]}" --show-only templates/backup-verify.yaml
apps_has "backups: verify checks Coder's newest dump" yes 'daily/coder-${APP_TS}.dump' "${BK[@]}" \
  --show-only templates/backup-verify.yaml
apps_has "backups: verify skips Forgejo when it is off" no "daily/forgejo-" "${BK[@]}" "${BK_NO_FORGEJO[@]}" \
  --show-only templates/backup-verify.yaml
apps_has "backups: verify skips Coder when it is off" no "daily/coder-" "${BK[@]}" "${BK_NO_CODER[@]}" \
  --show-only templates/backup-verify.yaml
apps_has "backups: verify looks for the repositories under repository.ROOT" yes "for want in ./repos/" "${BK[@]}" \
  --set forgejo.gitea.config.repository.ROOT=/data/repos --show-only templates/backup-verify.yaml
apps_has "backups: verify drops trailing slashes from repository.ROOT" yes "for want in ./repos/ " "${BK[@]}" \
  --set forgejo.gitea.config.repository.ROOT=/data/repos// --show-only templates/backup-verify.yaml
apps_has "backups: verify collapses repeated slashes in repository.ROOT" yes "for want in ./git/repos/ " "${BK[@]}" \
  --set forgejo.gitea.config.repository.ROOT=/data//git//repos --show-only templates/backup-verify.yaml
apps_has "backups: the archive follows a repository.ROOT with repeated slashes" yes "ROOT=git/repos" "${BK[@]}" \
  --set forgejo.gitea.config.repository.ROOT=/data//git/repos/ "${BK_ONLY[@]}"
DRILL=(--set backup.restoreDrill.enabled=true --show-only templates/backup-restore-drill.yaml)
apps_has "backups: the drill restores Forgejo's dump" yes "name: restore-drill-forgejo" "${BK[@]}" "${DRILL[@]}"
apps_has "backups: the drill restores Coder's dump" yes "name: restore-drill-coder" "${BK[@]}" "${DRILL[@]}"
apps_has "backups: the drill fails on any app restore error" yes "pg_restore --exit-on-error --no-owner --no-acl -d forgejo" \
  "${BK[@]}" "${DRILL[@]}"
apps_has "backups: the drill matches Forgejo's repositories against the archive" yes \
  "is in the database but not in the archive" "${BK[@]}" "${DRILL[@]}"
apps_has "backups: the drill reports repositories only in the archive" yes \
  "is in the archive but not in the database" "${BK[@]}" "${DRILL[@]}"
apps_has "backups: the drill runs git fsck on every repository in the archive" yes \
  'GIT_DIR="$repo" git fsck --connectivity-only --no-dangling --no-progress' "${BK[@]}" "${DRILL[@]}"
apps_has "backups: the drill extracts the repositories under repository.ROOT" yes \
  'ROOT=/scratch/forgejo-data/repos' "${BK[@]}" --set forgejo.gitea.config.repository.ROOT=/data/repos "${DRILL[@]}"
apps_has "backups: the drill has no Forgejo step with Forgejo off" no "restore-drill-forgejo" "${BK[@]}" \
  "${BK_NO_FORGEJO[@]}" "${DRILL[@]}"
apps_has "backups: the drill fetches no archive with Forgejo off" no "forgejo.tar.gz" "${BK[@]}" \
  "${BK_NO_FORGEJO[@]}" "${DRILL[@]}"
apps_has "backups: the drill fails on an incomplete Forgejo set, naming its repositories" yes \
  'forgejo-${APP_TS} is incomplete: its backup left out these repositories:' "${BK[@]}" "${DRILL[@]}"
apps_has "backups: the drill has no incomplete check with Forgejo off" no ".incomplete" "${BK[@]}" \
  "${BK_NO_FORGEJO[@]}" "${DRILL[@]}"
if apps "${BK[@]}" "${DRILL[@]}" >"$OUTFILE"; then
  label="backups: the drill rejects an incomplete set before fetching its archive"
  marker_line=$(grep -nF 'grep -qxF "forgejo-${APP_TS}.incomplete"' "$OUTFILE" | head -1 | cut -d: -f1)
  fetch_line=$(grep -nF 'mc cp "s3/${S3_BUCKET}/daily/forgejo-${APP_TS}.tar.gz"' "$OUTFILE" | head -1 | cut -d: -f1)
  if [ -n "$marker_line" ] && [ -n "$fetch_line" ] && [ "$marker_line" -lt "$fetch_line" ]; then echo "ok   [$label]"
  else echo "FAIL [$label]: marker check at line ${marker_line:-none}, archive fetch at ${fetch_line:-none}"; FAILED=1; fi
fi
# An incomplete Forgejo set fails its Job once (podFailurePolicy on the upload
# container's exit code); other failures keep exit 1 and backoffLimit's retries.
apps_has "backups: an incomplete Forgejo set fails the Job without a retry" yes "action: FailJob" \
  "${BK[@]}" "${BK_NO_CODER[@]}" "${BK_ONLY[@]}"
apps_has "backups: the no-retry rule matches the upload container only" yes "containerName: upload" \
  "${BK[@]}" "${BK_NO_CODER[@]}" "${BK_ONLY[@]}"
apps_has "backups: other upload failures still exit 1, which is retried" yes "DEFERRED_EXIT=1" \
  "${BK[@]}" "${BK_ONLY[@]}"
apps_has "backups: the upload exits with the code it chose" yes 'exit "$DEFERRED_EXIT"' "${BK[@]}" "${BK_ONLY[@]}"
apps_has "backups: Coder's backup has no podFailurePolicy" no "podFailurePolicy" "${BK[@]}" "${BK_NO_FORGEJO[@]}" \
  "${BK_ONLY[@]}"
if apps "${BK[@]}" "${BK_NO_CODER[@]}" "${BK_ONLY[@]}" >"$OUTFILE"; then
  label="backups: the incomplete set's exit code is the one podFailurePolicy fails on, and not 1"
  policy_code=$(grep -A6 'podFailurePolicy:' "$OUTFILE" | sed -n 's/^ *values: \[\([0-9]*\)\]$/\1/p' | head -1)
  script_code=$(grep -A6 'if \[ -s /scratch/broken-repositories \]; then' "$OUTFILE" \
    | sed -n 's/^ *DEFERRED_EXIT=\([0-9]*\)$/\1/p' | head -1)
  if [ -n "$policy_code" ] && [ "$policy_code" = "$script_code" ] && [ "$policy_code" != 1 ]; then echo "ok   [$label]"
  else echo "FAIL [$label]: podFailurePolicy ${policy_code:-none}, script ${script_code:-none}"; FAILED=1; fi
  label="backups: the Job with podFailurePolicy keeps restartPolicy Never"
  if grep -q '^ *restartPolicy: Never$' "$OUTFILE"; then echo "ok   [$label]"
  else echo "FAIL [$label]: no restartPolicy: Never"; FAILED=1; fi
fi
label="backups: the chart's kubeVersion has podFailurePolicy on by default (1.26 and later)"
kube_min=$(sed -n 's/^kubeVersion: ">=1\.\([0-9]*\)\..*/\1/p' "$CHART/Chart.yaml")
if [ -n "$kube_min" ] && [ "$kube_min" -ge 26 ]; then echo "ok   [$label]"
else echo "FAIL [$label]: kubeVersion minimum 1.${kube_min:-unknown}"; FAILED=1; fi
# repository.ROOT is matched as a plain string. With /data/git/repos[1].v2,
# "[1]" read as a pattern matches "1", and "." matches any character.
ODD_ROOT=(--set 'forgejo.gitea.config.repository.ROOT=/data/git/repos[1].v2')
apps_has "backups: the drill lists the archive's repositories without sed on the root" no 'sed -n "s,^${ROOT}' \
  "${BK[@]}" "${DRILL[@]}"
if apps "${BK[@]}" "${ODD_ROOT[@]}" "${DRILL[@]}" >"$OUTFILE"; then
  label="backups: the drill matches a repository root with [ and . literally"
  ODD_DIR=$(mktemp -d)
  printf '%s\n' ./ ./git/ './git/repos[1].v2/' './git/repos[1].v2/alice/' './git/repos[1].v2/alice/course.git/' \
    './git/repos[1].v2/alice/course.git/HEAD' './git/repos[1].v2/alice/course.wiki.git/' './git/repos[1].v2/bob/a.b.git/' \
    './git/repos1xv2/eve/decoy.git/' ./gitea/conf/app.ini >"$ODD_DIR/forgejo.list"
  # The drill's own two lines, run on that list.
  {
    grep -m1 '^ *ROOT="\./git/repos\[1\]\.v2"$' "$OUTFILE"
    grep -A1 -m1 '^ *REPO_ROOT="$ROOT" ' "$OUTFILE"
  } | sed -e "s,/work/forgejo.list,$ODD_DIR/forgejo.list," -e "s,/tmp/archive-repos,$ODD_DIR/out," >"$ODD_DIR/run.sh"
  got=$(bash "$ODD_DIR/run.sh" && tr '\n' ' ' <"$ODD_DIR/out")
  if [ "$got" = "alice/course bob/a.b " ]; then echo "ok   [$label]"
  else echo "FAIL [$label]: got '${got}', want 'alice/course bob/a.b '"; FAILED=1; fi
  rm -rf "$ODD_DIR"
fi
if apps "${BK[@]}" "${ODD_ROOT[@]}" "${BK_ONLY[@]}" >"$OUTFILE"; then
  label="backups: the archive leaves out a repository root with [ and . by its own name only"
  ODD_DIR=$(mktemp -d)
  mkdir -p "$ODD_DIR/data/git/repos[1].v2/alice" "$ODD_DIR/data/git/repos1xv2" "$ODD_DIR/data/gitea"
  # The backup's ROOT and ROOT_PATTERN lines, then the same -path test it runs.
  {
    grep -m1 '^ *ROOT=git/repos\[1\]\.v2$' "$OUTFILE"
    grep -m1 '^ *ROOT_PATTERN=' "$OUTFILE"
    echo "cd '$ODD_DIR' && find data -mindepth 1 -path \"data/\$ROOT_PATTERN\" -prune -o -print | sort"
  } >"$ODD_DIR/run.sh"
  got=$(bash "$ODD_DIR/run.sh" | tr '\n' ' ')
  if [ "$got" = "data/git data/git/repos1xv2 data/gitea " ]; then echo "ok   [$label]"
  else echo "FAIL [$label]: got '${got}'"; FAILED=1; fi
  rm -rf "$ODD_DIR"
fi
apps_has "backups: the drill restores on own-mode's image" yes "image: ghcr.io/pawtograder/mirror/postgres:18.6" \
  "${BK[@]}" "${BK_OWN_CODER[@]}" "${DRILL[@]}"
apps_has "backups: a failed app backup pages like Pawtograder's" yes \
  'job_name=~"pawtograder-backup-((forgejo|coder)-)?[0-9].*"' "${BK[@]}" --set monitoring.enabled=true \
  --set monitoring.allowMissingWorkflowMetrics=true --set monitoring.prometheusRules.allowUnselectedRules=true \
  --show-only templates/prometheus-rules.yaml
apps_refused "backups: Forgejo without a volume claim is refused" \
  "backup.enabled with forgejo on needs Forgejo's /data on a PersistentVolumeClaim" "${BK[@]}" \
  --set forgejo.persistence.enabled=false
apps_refused "backups: repositories outside /data are refused" \
  "forgejo.gitea.config.repository.ROOT must be under /data" "${BK[@]}" \
  --set forgejo.gitea.config.repository.ROOT=/repos
# --set-json, because --set reads \ and , itself.
apps_refused "backups: a repository root with \\ is refused" \
  "forgejo.gitea.config.repository.ROOT=/data/git/a\\b contains '\\'" "${BK[@]}" \
  --set-json 'forgejo.gitea.config.repository.ROOT="/data/git/a\\b"'
apps_refused "backups: a repository root with & is refused" \
  "forgejo.gitea.config.repository.ROOT=/data/git/a&b contains '&'" "${BK[@]}" \
  --set-json 'forgejo.gitea.config.repository.ROOT="/data/git/a&b"'
apps_refused "backups: a repository root with , is refused" \
  "forgejo.gitea.config.repository.ROOT=/data/git/a,b contains ','" "${BK[@]}" \
  --set-json 'forgejo.gitea.config.repository.ROOT="/data/git/a,b"'
apps_refused "backups: a repository root with a space is refused" \
  "forgejo.gitea.config.repository.ROOT=/data/git/a b contains ' '" "${BK[@]}" \
  --set-json 'forgejo.gitea.config.repository.ROOT="/data/git/a b"'
apps_refused "backups: a repository root with \$ is refused" \
  "forgejo.gitea.config.repository.ROOT=/data/git/\$HOME contains '\$'" "${BK[@]}" \
  --set-json 'forgejo.gitea.config.repository.ROOT="/data/git/$HOME"'
apps_has "backups: a repository root with + @ - _ still renders" yes 'ROOT=git/a+b@c-d_e' "${BK[@]}" \
  --set forgejo.gitea.config.repository.ROOT=/data/git/a+b@c-d_e "${BK_ONLY[@]}"
apps_has "backups: a repository root with [ and . still renders" yes 'ROOT=git/repos[1].v2' "${BK[@]}" \
  "${ODD_ROOT[@]}" "${BK_ONLY[@]}"
apps_has "backups: Forgejo off doesn't check repository.ROOT" no "pawtograder-backup-forgejo" "${BK[@]}" \
  "${BK_NO_FORGEJO[@]}" --set-json 'forgejo.gitea.config.repository.ROOT="/data/git/a,b"'
apps_refused "backups: a dump image older than this chart's Postgres is refused" \
  "pg_dump 16 can't dump postgres.image (Postgres 17)" "${BK[@]}" --set forgejo-db.image.tag=16.4
apps_has "backups: own mode dumps with its own server's image, whatever postgres.image is" yes \
  "image: ghcr.io/pawtograder/mirror/postgres:16.4" "${BK[@]}" "${BK_NO_CODER[@]}" "${BK_OWN_FORGEJO[@]}" \
  --set forgejo-db.image.tag=16.4 "${BK_ONLY[@]}"
apps_refused "backups: a dump image outside global.imageRegistry is refused" \
  "global.imageRegistry=reg.example.com doesn't reach the forgejo backup's image" "${BK[@]}" "${BK_NO_CODER[@]}" \
  --set forgejoRunner.enabled=false --set global.imageRegistry=reg.example.com

# Production: Forgejo or Coder on without these backups is refused. The overlay keeps
# Forgejo's files in object storage; BK_LOCAL puts them back on the volume.
BK_PROD=("${BASE[@]}" -n pawtograder -f "$CHART/examples/values-forgejo-coder.yaml"
  --set forgejo.persistence.storageClass=fast --set coderBootstrap.workspaces.storageClass=fast
  --set coderBootstrap.workspaces.image=ghcr.io/pawtograder/coder-workspace:v1.0.0)
BK_LOCAL=(--set forgejo.gitea.config.storage.STORAGE_TYPE=local)
bk_prod() {
  local label="$1" want="$2"; shift 2
  if helm template pawtograder "$CHART" "${BK_PROD[@]}" "$@" >/dev/null 2>"$ERRFILE"; then
    if [ -z "$want" ]; then echo "ok   [$label]"; else echo "FAIL [$label]: render SUCCEEDED but the guard should have refused it"; FAILED=1; fi
  elif [ -z "$want" ]; then
    echo "FAIL [$label]: render was REFUSED but should have succeeded"
    echo "       got: $(grep -oiE 'Error:.*' "$ERRFILE" | head -1)"; FAILED=1
  elif ! grep -qF "$want" "$ERRFILE"; then
    echo "FAIL [$label]: refused, but message missing expected text: $want"
    echo "       got: $(grep -oiE 'Error:.*' "$ERRFILE" | head -1)"; FAILED=1
  else
    echo "ok   [$label]"
  fi
}
bk_prod "backups: production with Forgejo and Coder and no backups is refused" \
  "forgejo and coder on with backup.enabled=false"
bk_prod "backups: production with Forgejo alone and no backups is refused" \
  "forgejo on with backup.enabled=false" "${BK_NO_CODER[@]}"
bk_prod "backups: production with Coder alone and no backups is refused" \
  "coder on with backup.enabled=false" "${BK_NO_FORGEJO[@]}"
bk_prod "backups: production with Forgejo on own and no backups is refused" \
  "forgejo and coder on with backup.enabled=false" "${BK_OWN_FORGEJO[@]}" --set forgejo-db.storage.className=fast
bk_prod "backups: production with backups but no verify is refused" \
  "backup.verify.enabled=false" "${BK[@]}" --set backup.verify.enabled=false
bk_prod "backups: production with a floating dump image is refused" \
  'forgejo-db.image.tag="latest": the forgejo backup dumps with this image' "${BK[@]}" "${BK_LOCAL[@]}" \
  --set forgejo-db.image.tag=latest
bk_prod "backups: production with backups on renders" "" "${BK[@]}" "${BK_LOCAL[@]}"
bk_prod "backups: production with both apps on own and backups on renders" "" "${BK[@]}" "${BK_LOCAL[@]}" \
  "${BK_OWN_FORGEJO[@]}" "${BK_OWN_CODER[@]}" --set forgejo-db.storage.className=fast --set coder-db.storage.className=fast
# Forgejo data outside /data, which the backup doesn't copy.
BK_OUTSIDE="keeps Forgejo data outside its /data volume"
bk_prod "backups: production with Forgejo on object storage is refused" "$BK_OUTSIDE (storage.STORAGE_TYPE=minio)" \
  "${BK[@]}"
bk_prod "backups: production with Forgejo's LFS alone on object storage is refused" "$BK_OUTSIDE (lfs.STORAGE_TYPE=minio)" \
  "${BK[@]}" "${BK_LOCAL[@]}" --set forgejo.gitea.config.lfs.STORAGE_TYPE=minio
bk_prod "backups: production with attachments on a named storage section is refused" \
  "$BK_OUTSIDE (storage.attachments.STORAGE_TYPE=azureblob)" "${BK[@]}" "${BK_LOCAL[@]}" \
  --set 'forgejo.gitea.config.storage\.attachments.STORAGE_TYPE=azureblob'
bk_prod "backups: production with avatars on object storage is refused" "$BK_OUTSIDE (picture.AVATAR_STORAGE_TYPE=minio)" \
  "${BK[@]}" "${BK_LOCAL[@]}" --set forgejo.gitea.config.picture.AVATAR_STORAGE_TYPE=minio
bk_prod "backups: production with packages on another local path is refused" "$BK_OUTSIDE (packages.PATH=/packages)" \
  "${BK[@]}" "${BK_LOCAL[@]}" --set forgejo.gitea.config.packages.PATH=/packages
bk_prod "backups: production with APP_DATA_PATH off the volume is refused" "$BK_OUTSIDE (server.APP_DATA_PATH=/var/lib/forgejo)" \
  "${BK[@]}" "${BK_LOCAL[@]}" --set forgejo.gitea.config.server.APP_DATA_PATH=/var/lib/forgejo
bk_prod "backups: production with object storage renders once it's confirmed backed up" "" "${BK[@]}" \
  --set backup.forgejoExternalStorageBackedUp=true
bk_prod "backups: production with local storage under /data renders" "" "${BK[@]}" "${BK_LOCAL[@]}" \
  --set forgejo.gitea.config.lfs.PATH=/data/lfs --set forgejo.gitea.config.lfs.STORAGE_TYPE=local
bk_prod "backups: production with Forgejo off ignores its storage settings" "" "${BK[@]}" "${BK_NO_FORGEJO[@]}"
apps_has "backups: outside production, Forgejo on object storage still renders" yes "pawtograder-backup-forgejo" \
  "${BK[@]}" "${BK_ONLY[@]}"
assert_renders "backups: production with neither app needs no app backup" --set backup.enabled=false
apps_has "backups: outside production, no backups is still allowed" yes "kind: Deployment" --set backup.enabled=false
echo

echo "== pg_hba keeps shared-mode Forgejo and Coder roles out of other databases =="

APP_HBA_OWN_CODER=(
  --set coder.database=own --set coder-db.enabled=true
  --set 'coder.coder.env[0].name=CODER_PG_CONNECTION_URL'
  --set 'coder.coder.env[0].value=postgres://coder@pawtograder-coder-db:5432/coder?sslmode=disable'
)
APP_HBA_OWN_FORGEJO=(
  --set forgejo.database=own --set forgejo-db.enabled=true
  --set forgejo.gitea.config.database.HOST=pawtograder-forgejo-db:5432
)
assert_app_hba() {
  local label="$1" apps="$2"; shift 2
  local want="" got app cidr
  if ! helm template pawtograder "$CHART" "$@" --show-only templates/postgres-config.yaml >"$OUTFILE" 2>"$ERRFILE"; then
    echo "FAIL [$label]: render was REFUSED but should have succeeded"
    echo "       got: $(grep -oiE 'Error:.*' "$ERRFILE" | head -1)"
    FAILED=1
    return
  fi
  if [ -n "$apps" ]; then
    for app in ${apps//,/ }; do
      for cidr in 10.0.0.0/8 172.16.0.0/12 192.168.0.0/16; do
        want+="host $app $app $cidr md5"$'\n'
      done
    done
    want+="host all $apps 0.0.0.0/0 reject"$'\n'"host all $apps ::/0 reject"$'\n'
  fi
  got="$(awk '
    /^  pg_hba\.conf: \|/ { on=1; next }
    on && /^  [^ ]/       { exit }
    on && /^    local /   { exit }
    on && !/^    #/       { $1=$1; print }
  ' "$OUTFILE")"
  if ! grep -q '^    local   all             all  ' "$OUTFILE"; then
    echo "FAIL [$label]: pg_hba.conf has no 'local all all' line to anchor the comparison"
    FAILED=1
  elif [ "$got" != "${want%$'\n'}" ]; then
    echo "FAIL [$label]: lines ahead of 'local all all' are not the expected app lines"
    echo "       want: $(printf '%s' "${want%$'\n'}" | tr '\n' '|')"
    echo "       got:  $(printf '%s' "$got" | tr '\n' '|')"
    FAILED=1
  elif [ -z "$apps" ] && grep -q 'reject' "$OUTFILE"; then
    echo "FAIL [$label]: no app is in shared mode, but pg_hba.conf has a reject line"
    FAILED=1
  else
    echo "ok   [$label]"
  fi
}
assert_app_hba "app hba: default render has no app lines" ""
assert_app_hba "app hba: production baseline has no app lines" "" "${BASE[@]}"
assert_app_hba "app hba: Forgejo and Coder shared get own-database lines and a reject" \
  "forgejo,coder" -f "$CHART/examples/values-forgejo-coder.yaml"
assert_app_hba "app hba: only Forgejo shared names only forgejo" \
  "forgejo" -f "$CHART/examples/values-forgejo-coder.yaml" "${APP_HBA_OWN_CODER[@]}"
assert_app_hba "app hba: only Coder shared names only coder" \
  "coder" -f "$CHART/examples/values-forgejo-coder.yaml" "${APP_HBA_OWN_FORGEJO[@]}"
assert_app_hba "app hba: both apps on own servers render no app lines" \
  "" -f "$CHART/examples/values-forgejo-coder.yaml" "${APP_HBA_OWN_CODER[@]}" "${APP_HBA_OWN_FORGEJO[@]}"
assert_app_hba "app hba: Coder shared but disabled renders no app lines" \
  "" -f "$CHART/examples/values-forgejo-coder.yaml" "${APP_HBA_OWN_FORGEJO[@]}" \
  --set coder.enabled=false --set coderBootstrap.enabled=false

apps_has "app nologin: both apps shared, no NOLOGIN step" no "shared-nologin" \
  --show-only templates/app-databases.yaml
apps_has "app nologin: Forgejo on own gets a NOLOGIN step" yes "name: forgejo-shared-nologin" \
  "${APP_HBA_OWN_FORGEJO[@]}" --show-only templates/app-databases.yaml
apps_has "app nologin: Forgejo on own leaves Coder's login alone" no "coder-shared-nologin" \
  "${APP_HBA_OWN_FORGEJO[@]}" --show-only templates/app-databases.yaml
apps_has "app nologin: Coder turned off gets a NOLOGIN step" yes "name: coder-shared-nologin" \
  --set coder.enabled=false --set coderBootstrap.enabled=false --show-only templates/app-databases.yaml
apps_has "app nologin: the step targets this chart's Postgres" yes "ALTER ROLE %I NOLOGIN" \
  "${APP_HBA_OWN_CODER[@]}" --show-only templates/app-databases.yaml

echo

echo "== SSO client Secrets from OpenBao =="

SSO_ES=(--set forgejoCoderSecrets.externalSecret.enabled=true
  --set forgejoCoderSecrets.externalSecret.forgejoPath=apps/t/forgejo
  --set forgejoCoderSecrets.externalSecret.coderPath=apps/t/coder
  --set forgejoCoderSecrets.externalSecret.forgejoOAuthPath=apps/t/forgejo-oauth
  --set forgejoCoderSecrets.externalSecret.coderOIDCPath=apps/t/coder-oidc
  --set forgejoCoderSecrets.externalSecret.coderExternalAuthPath=apps/t/coder-external-auth)
SSO_ONLY=(--show-only templates/forgejo-coder-externalsecrets.yaml)
apps_has "sso: Forgejo's client syncs from its path" yes "key: apps/t/forgejo-oauth" "${SSO_ES[@]}" "${SSO_ONLY[@]}"
apps_has "sso: Forgejo's Secret keeps the key/secret names the login source reads" yes "secretKey: secret" \
  "${SSO_ES[@]}" "${SSO_ONLY[@]}"
apps_has "sso: Coder's client syncs from its path" yes "key: apps/t/coder-oidc" "${SSO_ES[@]}" "${SSO_ONLY[@]}"
apps_has "sso: Coder's Secret carries CODER_OIDC_CLIENT_SECRET" yes "secretKey: CODER_OIDC_CLIENT_SECRET" \
  "${SSO_ES[@]}" "${SSO_ONLY[@]}"
label="sso: client Secrets outlive their ExternalSecrets, the apps' passwords don't"
if ! apps "${SSO_ES[@]}" "${SSO_ONLY[@]}" >"$OUTFILE"; then
  echo "FAIL [$label]: render was REFUSED"; FAILED=1
elif [ "$(grep -c 'creationPolicy: Orphan' "$OUTFILE")" -ne 3 ] || [ "$(grep -c 'creationPolicy: Owner' "$OUTFILE")" -ne 4 ]; then
  echo "FAIL [$label]: want 3 Orphan (forgejo-oauth, coder-oidc, coder-external-auth) and 4 Owner"; FAILED=1
else echo "ok   [$label]"; fi
apps_has "sso: no Coder client ExternalSecret with coder.oidc off" no "name: pawtograder-coder-oidc" \
  "${SSO_ES[@]}" --set coder.oidc.enabled=false "${SSO_ONLY[@]}"
apps_has "sso: no client ExternalSecrets without their paths" no "-oauth" \
  "${SSO_ES[@]}" --set forgejoCoderSecrets.externalSecret.forgejoOAuthPath= \
  --set forgejoCoderSecrets.externalSecret.coderOIDCPath= "${SSO_ONLY[@]}"
apps_refused "sso: a client path that holds Coder's passwords is refused" \
  'coderOIDCPath is "apps/t/coder", which also holds an app'"'"'s passwords' \
  "${SSO_ES[@]}" --set forgejoCoderSecrets.externalSecret.coderOIDCPath=apps/t/coder
apps_refused "sso: a client path that holds Forgejo's passwords is refused" \
  'forgejoOAuthPath is "apps/t/forgejo", which also holds an app'"'"'s passwords' \
  "${SSO_ES[@]}" --set forgejoCoderSecrets.externalSecret.forgejoOAuthPath=apps/t/forgejo
apps_refused "sso: the same path spelled with slashes is still refused" \
  'coderOIDCPath is "/apps/t/coder/", which also holds an app'"'"'s passwords' \
  "${SSO_ES[@]}" --set forgejoCoderSecrets.externalSecret.coderOIDCPath=/apps/t/coder/
apps_refused "sso: one path for both clients is refused" "forgejoOAuthPath and coderOIDCPath must differ" \
  "${SSO_ES[@]}" --set forgejoCoderSecrets.externalSecret.coderOIDCPath=apps/t/forgejo-oauth
apps_refused "external auth: a client path that holds Coder's passwords is refused" \
  'coderExternalAuthPath is "apps/t/coder", which also holds an app'"'"'s passwords' \
  "${SSO_ES[@]}" --set forgejoCoderSecrets.externalSecret.coderExternalAuthPath=apps/t/coder
apps_refused "external auth: sharing Coder's OIDC client path is refused" \
  "coderOIDCPath and coderExternalAuthPath must differ" \
  "${SSO_ES[@]}" --set forgejoCoderSecrets.externalSecret.coderExternalAuthPath=/apps/t/coder-oidc/
label="external auth: staging syncs Coder's GitHub client from its own OpenBao path"
if ! helm template pawtograder "$CHART" -n pawtograder-staging -f "$CHART/examples/values-staging.yaml" \
  >"$OUTFILE" 2>"$ERRFILE"; then
  echo "FAIL [$label]: render was REFUSED: $(grep -oiE 'Error:.*' "$ERRFILE" | head -1)"; FAILED=1
elif ! grep -qF "key: apps/pawtograder/coder-external-auth-staging" "$OUTFILE" \
  || ! grep -qF 'CODER_EXTERNAL_AUTH_0_TYPE: "github"' "$OUTFILE"; then
  echo "FAIL [$label]: missing the ExternalSecret path or the github provider"; FAILED=1
else echo "ok   [$label]"; fi
label="sso: staging syncs both clients from OpenBao and turns on Coder's OIDC"
if ! helm template pawtograder "$CHART" -n pawtograder-staging -f "$CHART/examples/values-staging.yaml" \
  >"$OUTFILE" 2>"$ERRFILE"; then
  echo "FAIL [$label]: render was REFUSED: $(grep -oiE 'Error:.*' "$ERRFILE" | head -1)"; FAILED=1
elif ! grep -qF "key: apps/pawtograder/forgejo-oauth-staging" "$OUTFILE" \
  || ! grep -qF "key: apps/pawtograder/coder-oidc-staging" "$OUTFILE" \
  || ! grep -qF "CODER_OIDC_ISSUER_URL" "$OUTFILE" \
  || ! grep -qF "GOTRUE_OAUTH_SERVER_ENABLED" "$OUTFILE"; then
  echo "FAIL [$label]: missing a client ExternalSecret, Coder's OIDC settings or GoTrue's OAuth server"; FAILED=1
else echo "ok   [$label]"; fi

echo

echo "== forgejo runner: token Secrets from OpenBao =="
ES=templates/forgejo-coder-externalsecrets.yaml
RUNNER_ES=("${SSO_ES[@]}" --set forgejoCoderSecrets.externalSecret.runnerPath=apps/t/forgejo-runner)
apps_has "runner ES: the dispatcher token Secret syncs from runnerPath" yes "property: dispatcher_token" \
  "${RUNNER_ES[@]}" --show-only "$ES"
apps_has "runner ES: it targets forgejoRunner.dispatcher.tokenSecret by its full name" yes "name: pawtograder-forgejo-runner-token" \
  "${RUNNER_ES[@]}" --show-only "$ES"
apps_has "runner ES: the mirror hook's token syncs too" yes "property: mirror_token" \
  "${RUNNER_ES[@]}" --show-only "$ES"
apps_has "runner ES: the other Secrets keep their pawtograder-<name> names" yes "name: pawtograder-forgejo-oauth" \
  "${RUNNER_ES[@]}" --show-only "$ES"
apps_has "runner ES: without runnerPath the token Secrets stay hand-made" no "pawtograder-forgejo-runner-token" \
  "${SSO_ES[@]}" --show-only "$ES"
apps_has "runner ES: source=upstream syncs no mirror token" no "property: mirror_token" \
  "${RUNNER_ES[@]}" --set forgejoRunner.actions.source=upstream --show-only "$ES"
apps_has "runner ES: with the runner off, no token Secrets" no "property: dispatcher_token" \
  "${RUNNER_ES[@]}" --set forgejoRunner.enabled=false --show-only "$ES"
apps_refused "runner ES: one Secret for both tokens is refused" "name the same Secret" \
  "${RUNNER_ES[@]}" --set forgejoRunner.actions.tokenSecret=pawtograder-forgejo-runner-token
for k in forgejoPath coderPath forgejoOAuthPath coderOIDCPath coderExternalAuthPath; do
  p="$(printf '%s\n' "${SSO_ES[@]}" | sed -n "s|^forgejoCoderSecrets.externalSecret.$k=||p")"
  apps_refused "runner ES: runnerPath equal to $k is refused" "the same path as $k" \
    "${SSO_ES[@]}" --set "forgejoCoderSecrets.externalSecret.runnerPath=/$p/"
done
label="runner ES: staging adds the Forgejo login source and syncs both runner tokens"
if ! helm template pawtograder "$CHART" -n pawtograder-staging -f "$CHART/examples/values-staging.yaml" \
  --set forgejoRunner.image.tag=staging-test >"$OUTFILE" 2>"$ERRFILE"; then
  echo "FAIL [$label]: render was REFUSED: $(grep -oiE 'Error:.*' "$ERRFILE" | head -1)"; FAILED=1
elif ! grep -qF "key: apps/pawtograder/forgejo-runner-staging" "$OUTFILE" \
  || ! grep -qF "property: mirror_token" "$OUTFILE" \
  || ! grep -qF -- "--name \"pawtograder\" --provider \"openidConnect\"" "$OUTFILE"; then
  echo "FAIL [$label]: missing a runner token ExternalSecret or the pawtograder login source"; FAILED=1
else echo "ok   [$label]"; fi

echo

echo "== Coder template variables =="

# The CLI parses each --variable as CSV, so a JSON value (quotes, commas) fails
# to parse ("bare \" in non-quoted-field") or splits. Variables must go through
# --variables-file, with every value a JSON string literal that decodes to the
# string Terraform expects; the JSON-typed ones must decode again to JSON.
apps_has "variables: push uses no --variable flag" no "--variable " \
  --show-only templates/coder-bootstrap.yaml
apps_has "variables: push reads the variables file" yes '--variables-file "$vars"' \
  --show-only templates/coder-bootstrap.yaml
label="variables: every value is a string, JSON ones decode"
if ! apps "${WS_NS[@]}" --set-json 'coderBootstrap.workspaces.imagePullSecrets=[{"name":"a"},{"name":"b"}]' \
  --show-only templates/coder-bootstrap.yaml >"$OUTFILE"; then
  echo "FAIL [$label]: render was REFUSED"; FAILED=1
elif msg="$(python3 - "$OUTFILE" <<'PYCHECK'
import json, re, sys
text = open(sys.argv[1]).read()
m = re.search(r"<<'VARS'\n(.*?)\n\s*VARS\n", text, re.S)
if not m:
    sys.exit("no variables heredoc")
vals = {}
for line in m.group(1).splitlines():
    k, _, v = line.strip().partition(": ")
    vals[k] = json.loads(v)
    if not isinstance(vals[k], str):
        sys.exit(f"{k} is not a string")
for k in ("node_selector", "tolerations", "image_pull_secrets", "node_affinity"):
    json.loads(vals[k])
if vals["namespace"] != "pawtograder-ws":
    sys.exit("namespace is " + vals["namespace"])
if json.loads(vals["image_pull_secrets"]) != [{"name": "a"}, {"name": "b"}]:
    sys.exit("image_pull_secrets was split or mangled")
PYCHECK
)"; then
  echo "ok   [$label]"
else
  echo "FAIL [$label]: $msg"; FAILED=1
fi
echo

echo "== Coder template schedule =="

apps_has "edge functions: CODER_URL is Coder's access URL" yes 'value: "https://coder.example.com"' \
  --show-only templates/edge-functions.yaml
apps_has "edge functions: no CODER_URL without Coder" no "name: CODER_URL" \
  --set coder.enabled=false --set coderBootstrap.enabled=false --show-only templates/edge-functions.yaml
apps_has "coder oidc: email comes from the coder_email claim" yes 'CODER_OIDC_EMAIL_FIELD: "coder_email"' \
  --set coder.oidc.enabled=true --show-only templates/app-databases.yaml
apps_has "coder oidc: that claim is read from the access token" yes 'CODER_OIDC_ACCESS_TOKEN_CLAIMS: "true"' \
  --set coder.oidc.enabled=true --show-only templates/app-databases.yaml

apps_has "schedule: workspaces stop after 1h by default" yes "--default-ttl '1h'" \
  --show-only templates/coder-bootstrap.yaml
apps_has "template: the GitHub provider reaches the template, and Forgejo's token still comes from a Coder secret" yes \
  'github_external_auth_id: "github"' --show-only templates/coder-bootstrap.yaml
apps_refused "template: the removed externalAuthId setting is refused" \
  "coderBootstrap.workspaces.externalAuthId was removed" --set coderBootstrap.workspaces.externalAuthId=forgejo
apps_has "template: workspaces default to the chart's coder-workspace image" yes \
  "image: \"ghcr.io/pawtograder/coder-workspace:$(awk '/^appVersion:/ {gsub(/"/, "", $2); print $2; exit}' "$CHART/Chart.yaml")\"" \
  --show-only templates/coder-bootstrap.yaml
apps_has "template: a workspace image override is passed through" yes 'image: "registry.school.edu/ws:1"' \
  --set coderBootstrap.workspaces.image=registry.school.edu/ws:1 --show-only templates/coder-bootstrap.yaml
APPS_PROD=("${BASE[@]}" --set forgejo.persistence.storageClass=fast --set coderBootstrap.workspaces.storageClass=fast
  --set backup.enabled=true --set backup.s3.endpoint=https://s3.example.com
  --set forgejo.gitea.config.storage.STORAGE_TYPE=local)
apps_has "template: production takes the default workspace image's appVersion tag" yes \
  'image: "ghcr.io/pawtograder/coder-workspace:' "${APPS_PROD[@]}" --show-only templates/coder-bootstrap.yaml
apps_refused "template: production refuses an untagged workspace image" \
  "coderBootstrap.workspaces.image's tag=\"\"" "${APPS_PROD[@]}" --set coderBootstrap.workspaces.image=registry.school.edu/ws
apps_refused "template: arm64 workspaces need their own image" \
  "coderBootstrap.workspaces.arch=arm64 needs coderBootstrap.workspaces.image" --set coderBootstrap.workspaces.arch=arm64
apps_refused "template: arm64 refuses our amd64 image at an explicit tag" \
  "coderBootstrap.workspaces.arch=arm64 needs coderBootstrap.workspaces.image" --set coderBootstrap.workspaces.arch=arm64 \
  --set coderBootstrap.workspaces.image=ghcr.io/pawtograder/coder-workspace:staging-latest
apps_refused "template: arm64 refuses our amd64 image by digest" \
  "coderBootstrap.workspaces.arch=arm64 needs coderBootstrap.workspaces.image" --set coderBootstrap.workspaces.arch=arm64 \
  --set coderBootstrap.workspaces.image=ghcr.io/pawtograder/coder-workspace:1.2.3@sha256:0000000000000000000000000000000000000000000000000000000000000000
apps_has "template: arm64 renders with its own image" yes 'arch: "arm64"' \
  --set coderBootstrap.workspaces.arch=arm64 --set coderBootstrap.workspaces.image=registry.school.edu/ws:1 \
  --show-only templates/coder-bootstrap.yaml
apps_has "template: repo_url is pinned to Forgejo's public URL" yes 'forgejo_url: "https://git.example.com"' \
  --show-only templates/coder-bootstrap.yaml
apps_has "template: the pin follows Forgejo's ROOT_URL" yes 'forgejo_url: "https://code.school.edu/git"' \
  --set forgejo.gitea.config.server.ROOT_URL=https://code.school.edu/git/ --show-only templates/coder-bootstrap.yaml
apps_has "template: the clone script ships with the template" yes "path: kubernetes/clone.sh" \
  --show-only templates/coder-bootstrap.yaml

apps_has "schedule: a fractional duration renders" yes "--default-ttl '1.5h'" \
  --set coderBootstrap.schedule.defaultTTL=1.5h --show-only templates/coder-bootstrap.yaml
apps_has "schedule: Go's largest whole-hour duration renders" yes "--default-ttl '2562047h'" \
  --set coderBootstrap.schedule.defaultTTL=2562047h --show-only templates/coder-bootstrap.yaml
apps_refused "schedule: a duration past time.Duration is refused" \
  "coderBootstrap.schedule.defaultTTL=\"999999999999h\" is longer than Coder accepts" \
  --set coderBootstrap.schedule.defaultTTL=999999999999h
apps_refused "schedule: a duration that adds up past time.Duration is refused" \
  "coderBootstrap.schedule.activityBump=\"2562047h60m\" is longer than Coder accepts" \
  --set coderBootstrap.schedule.activityBump=2562047h60m
apps_refused "schedule: a dormancy under a minute is refused" \
  "coderBootstrap.schedule.dormancyThreshold=\"30s\" must be 0 (off) or at least 1m" \
  --set coderBootstrap.schedule.dormancyThreshold=30s
apps_has "schedule: a one-minute dormancy renders" yes "--dormancy-threshold '1m'" \
  --set coderBootstrap.schedule.dormancyThreshold=1m --show-only templates/coder-bootstrap.yaml
apps_refused "schedule: a malformed duration is still refused" \
  "must be a duration such as 2h" --set coderBootstrap.schedule.defaultTTL=1.h
label="schedule: TTL and dormancy are separate edits"
if ! apps --show-only templates/coder-bootstrap.yaml >"$OUTFILE"; then
  echo "FAIL [$label]: render was REFUSED"; FAILED=1
elif [ "$(grep -c 'templates edit' "$OUTFILE")" -ne 2 ] \
  || grep -A2 -e "--default-ttl" "$OUTFILE" | grep -q -e "--dormancy"; then
  echo "FAIL [$label]: expected two edits, with no dormancy flag in the TTL edit"; FAILED=1
else echo "ok   [$label]"; fi

echo

echo "== Coder external auth: GitHub =="
EA=(--set coder.externalAuth.github.enabled=true)
EA_ES=(--set forgejoCoderSecrets.externalSecret.enabled=true
  --set forgejoCoderSecrets.externalSecret.forgejoPath=apps/pawtograder/forgejo-test
  --set forgejoCoderSecrets.externalSecret.coderPath=apps/pawtograder/coder-test)
apps_has "external auth: off renders no provider" no "CODER_EXTERNAL_AUTH_0" \
  --set coder.externalAuth.github.enabled=false --show-only templates/app-databases.yaml
apps_has "external auth: off renders no ExternalSecret for it" no "pawtograder-coder-external-auth" \
  --set coder.externalAuth.github.enabled=false "${EA_ES[@]}" --show-only templates/forgejo-coder-externalsecrets.yaml
apps_has "external auth: a github provider" yes 'CODER_EXTERNAL_AUTH_0_TYPE: "github"' "${EA[@]}" \
  --show-only templates/app-databases.yaml
apps_has "external auth: Coder's own defaults set the URLs" no "CODER_EXTERNAL_AUTH_0_AUTH_URL" "${EA[@]}" \
  --show-only templates/app-databases.yaml
apps_has "external auth: Coder's own defaults set the regex and scopes" no "CODER_EXTERNAL_AUTH_0_REGEX" "${EA[@]}" \
  --show-only templates/app-databases.yaml
apps_has "external auth: the id is configurable" yes 'CODER_EXTERNAL_AUTH_0_ID: "gh-school"' "${EA[@]}" \
  --set coder.externalAuth.github.id=gh-school \
  --show-only templates/app-databases.yaml
apps_has "external auth: the template gets the provider id" yes 'github_external_auth_id: "gh-school"' "${EA[@]}" \
  --set coder.externalAuth.github.id=gh-school --show-only templates/coder-bootstrap.yaml
apps_has "external auth: the edge functions get the provider id" yes "value: \"gh-school\"" "${EA[@]}" \
  --set coder.externalAuth.github.id=gh-school --show-only templates/edge-functions.yaml
apps_has "external auth: off tells the edge functions nothing" no "CODER_GITHUB_AUTH_ID" \
  --set coder.externalAuth.github.enabled=false --show-only templates/edge-functions.yaml
apps_has "external auth: off declares no provider in the template" yes 'github_external_auth_id: ""' \
  --set coder.externalAuth.github.enabled=false --show-only templates/coder-bootstrap.yaml
apps_has "external auth: the ExternalSecret maps OpenBao's client to Coder's env" yes \
  "secretKey: CODER_EXTERNAL_AUTH_0_CLIENT_SECRET" "${EA[@]}" "${EA_ES[@]}" \
  --set forgejoCoderSecrets.externalSecret.coderExternalAuthPath=apps/pawtograder/coder-external-auth-test \
  --show-only templates/forgejo-coder-externalsecrets.yaml
apps_refused "external auth: with the ExternalSecret, the OpenBao path is required" \
  "coderExternalAuthPath is required with coder.externalAuth.github.enabled" "${EA[@]}" "${EA_ES[@]}"
apps_has "external auth: without Forgejo still renders" yes 'CODER_EXTERNAL_AUTH_0_TYPE: "github"' "${EA[@]}" \
  --set forgejo.enabled=false --set forgejoRunner.enabled=false --show-only templates/app-databases.yaml
apps_has "external auth: ignored with Coder off" no "CODER_EXTERNAL_AUTH_0" "${EA[@]}" --set coder.enabled=false \
  --show-only templates/app-databases.yaml
apps_refused "external auth: the removed Forgejo provider is refused" \
  "coder.externalAuth.forgejo was removed" --set coder.externalAuth.forgejo.enabled=true
apps_refused "external auth: an id that isn't a path segment is refused" \
  "coder.externalAuth.github.id must be lowercase letters" "${EA[@]}" --set coder.externalAuth.github.id=GitHub/x
apps_refused "external auth: an overlay dropping the Secret from envFrom is refused" \
  "coder.coder.envFrom is missing pawtograder-coder-external-auth" "${EA[@]}" \
  --set 'coder.coder.envFrom[0].configMapRef.name=pawtograder-coder-env' \
  --set 'coder.coder.envFrom[1].secretRef.name=pawtograder-coder-db' \
  --set 'coder.coder.envFrom[2].secretRef.name=pawtograder-coder-oidc'
apps_refused "external auth: another provider 0 in coder.coder.env is refused" \
  "coder.coder.env sets CODER_EXTERNAL_AUTH_0_ID" "${EA[@]}" \
  --set 'coder.coder.env[3].name=CODER_EXTERNAL_AUTH_0_ID' --set 'coder.coder.env[3].value=gitlab'
# first-owner runs its own coderd from pawtograder-coder-env, so it needs the provider's client id too
# (staging crash-looped on "client_id must be provided" when only coderd's envFrom had it).
apps_refused "external auth: a first-owner without the Secret is refused" \
  "first-owner envFrom is missing pawtograder-coder-external-auth" "${EA[@]}" \
  --set-json 'coder.coder.initContainers=[{"name":"first-owner","image":"ghcr.io/pawtograder/mirror/coder/coder:v2.37.3","command":["true"],"envFrom":[{"configMapRef":{"name":"pawtograder-coder-env"}},{"secretRef":{"name":"pawtograder-coder-db"}},{"secretRef":{"name":"pawtograder-coder-oidc","optional":true}}]}]'

echo

echo "== Forgejo admin API settings for the edge functions =="
EF=(--show-only templates/edge-functions.yaml)
for pair in FORGEJO_ADMIN_USERNAME:username FORGEJO_ADMIN_PASSWORD:password; do
  var="${pair%%:*}" key="${pair#*:}"
  label="forgejo env: $var comes from pawtograder-forgejo-admin key $key, optional"
  if ! apps "${EF[@]}" >"$OUTFILE"; then
    echo "FAIL [$label]: render was REFUSED: $(grep -oiE 'Error:.*' "$ERRFILE" | head -1)"; FAILED=1
  elif ! grep -A5 -e "- name: $var\$" "$OUTFILE" | tr -d ' ' | tr '\n' '|' \
    | grep -qF "secretKeyRef:|name:pawtograder-forgejo-admin|key:$key|optional:true"; then
    echo "FAIL [$label]: want valueFrom.secretKeyRef {pawtograder-forgejo-admin, $key, optional: true}"; FAILED=1
  else echo "ok   [$label]"; fi
done
apps_has "forgejo env: the admin Secret follows gitea.admin.existingSecret" yes "name: fj-admin" \
  --set forgejo.gitea.admin.existingSecret=fj-admin "${EF[@]}"
for flag in --set --set-string; do
  label="forgejo env: FORGEJO_AUTH_SOURCE_ID comes from forgejo.authSourceId ($flag)"
  if ! apps "$flag" forgejo.authSourceId=7 "${EF[@]}" >"$OUTFILE"; then
    echo "FAIL [$label]: render was REFUSED: $(grep -oiE 'Error:.*' "$ERRFILE" | head -1)"; FAILED=1
  elif ! grep -A1 -e "- name: FORGEJO_AUTH_SOURCE_ID\$" "$OUTFILE" | grep -qF 'value: "7"'; then
    echo "FAIL [$label]: want FORGEJO_AUTH_SOURCE_ID=\"7\""; FAILED=1
  else echo "ok   [$label]"; fi
done
apps_has "forgejo env: FORGEJO_URL is still there" yes 'value: "https://git.example.com"' "${EF[@]}"
assert_rendered_lacks "forgejo env: no admin credentials with Forgejo off" \
  templates/edge-functions.yaml "FORGEJO_ADMIN_USERNAME"
assert_rendered_lacks "forgejo env: no auth source id with Forgejo off, even when set" \
  templates/edge-functions.yaml "FORGEJO_AUTH_SOURCE_ID" --set forgejo.authSourceId=1
apps_refused "forgejo env: no auth source id with Coder on is refused" \
  "forgejo.authSourceId is required with forgejo.enabled and coder.enabled" --set forgejo.authSourceId=
apps_refused "forgejo env: auth source id 0 is refused" \
  'forgejo.authSourceId="0" must be a positive integer' --set forgejo.authSourceId=0
apps_refused "forgejo env: a negative auth source id is refused" \
  'forgejo.authSourceId="-1" must be a positive integer' --set forgejo.authSourceId=-1
apps_refused "forgejo env: a non-numeric auth source id is refused" \
  'forgejo.authSourceId="pawtograder" must be a positive integer' --set-string forgejo.authSourceId=pawtograder
apps_refused "forgejo env: a bad auth source id is refused with Coder off too" \
  'forgejo.authSourceId="1.5" must be a positive integer' --set-string forgejo.authSourceId=1.5 \
  --set coder.enabled=false
apps_has "forgejo env: Coder off renders without an auth source id" no "FORGEJO_AUTH_SOURCE_ID" \
  --set coder.enabled=false --set forgejo.authSourceId= "${EF[@]}"
for var in FORGEJO_URL FORGEJO_ADMIN_USERNAME FORGEJO_ADMIN_PASSWORD FORGEJO_AUTH_SOURCE_ID; do
  apps_refused "forgejo env: edgeFunctions.extraEnv setting $var is refused" \
    "edgeFunctions.extraEnv sets $var, which the chart sets itself" \
    --set "edgeFunctions.extraEnv[0].name=$var" --set 'edgeFunctions.extraEnv[0].value=x'
done
apps_has "forgejo env: other extraEnv names still render" yes "name: MALLOC_ARENA_MAX" \
  --set 'edgeFunctions.extraEnv[0].name=MALLOC_ARENA_MAX' --set 'edgeFunctions.extraEnv[0].value=2' "${EF[@]}"
assert_renders "forgejo env: extraEnv may set them with Forgejo off" \
  --set 'edgeFunctions.extraEnv[0].name=FORGEJO_URL' --set 'edgeFunctions.extraEnv[0].value=x'

echo

echo "== Forgejo webhook ALLOWED_HOST_LIST =="
WH=(--show-only templates/forgejo-webhook.yaml)
apps_has "webhook: external plus the API host by name" yes \
  'ALLOWED_HOST_LIST: "external,api.pawtograder.example.com"' "${WH[@]}"
apps_has "webhook: [] allows the API host alone" yes 'ALLOWED_HOST_LIST: "api.pawtograder.example.com"' \
  --set-json 'forgejo.webhookAllowedHosts=[]' "${WH[@]}"
apps_has "webhook: the API host follows global.apiOnSeparateHost" yes \
  'ALLOWED_HOST_LIST: "external,pawtograder.example.com"' --set global.apiOnSeparateHost=false \
  --set-json 'forgejo.gitea.oauth=[{"name":"pawtograder","provider":"openidConnect","existingSecret":"pawtograder-forgejo-oauth","autoDiscoverUrl":"https://pawtograder.example.com/auth/v1/.well-known/openid-configuration"}]' \
  "${WH[@]}"
apps_has "webhook: an extra exact host and a CIDR are kept" yes \
  'ALLOWED_HOST_LIST: "external,hooks.example.org,203.0.113.0/24,2001:db8::/32,api.pawtograder.example.com"' \
  --set-json 'forgejo.webhookAllowedHosts=["external","hooks.example.org","203.0.113.0/24","2001:db8::/32"]' "${WH[@]}"
apps_has "webhook: Forgejo reads it from the ConfigMap" yes "name: FORGEJO__WEBHOOK__ALLOWED_HOST_LIST" \
  --show-only charts/forgejo/templates/gitea/deployment.yaml
apps_has "webhook: a bare public address is kept" yes \
  'ALLOWED_HOST_LIST: "external,203.0.113.5,2001:db8::1,api.pawtograder.example.com"' \
  --set-json 'forgejo.webhookAllowedHosts=["external","203.0.113.5","2001:db8::1"]' "${WH[@]}"
apps_has "webhook: a host name of hex letters is not read as an address" yes \
  'ALLOWED_HOST_LIST: "external,cafe.feed,dead,api.pawtograder.example.com"' \
  --set-json 'forgejo.webhookAllowedHosts=["external","cafe.feed","dead"]' "${WH[@]}"
for host in '0.0.0.0/0' '11.0.0.1/7' '127.0.0.0/8' '169.254.0.0/16' '::/0' 'fc00::/7' 'fe80::/10' '::ffff:127.0.0.1/128' '10.0.0.5' '127.0.0.1' '169.254.169.254' '0.0.0.0' '::1' 'fd00::1' 'fe80::1' '::ffff:127.0.0.1' '::ffff:10.0.0.5' private Private loopback ' LOOPBACK ' '*' '*.example.com' 'hook?.example.org' 'hook[ab].example.org' 'external,private' ' private '; do
  apps_refused "webhook: $host in webhookAllowedHosts is refused" \
    "forgejo.webhookAllowedHosts can't contain \"$host\"" --set-json "forgejo.webhookAllowedHosts=[\"external\",\"$host\"]"
done
apps_refused "webhook: setting ALLOWED_HOST_LIST in the subchart config is refused" \
  'forgejo.gitea.config.webhook.ALLOWED_HOST_LIST="*" would be overridden' \
  --set-string 'forgejo.gitea.config.webhook.ALLOWED_HOST_LIST=*'
apps_refused "webhook: an overlay dropping the env entry is refused" \
  "must keep the chart's FORGEJO__WEBHOOK__ALLOWED_HOST_LIST entry" \
  --set-json 'forgejo.gitea.additionalConfigFromEnvs=[{"name":"FORGEJO__DATABASE__PASSWD","valueFrom":{"secretKeyRef":{"name":"pawtograder-forgejo-db","key":"PGPASSWORD"}}},{"name":"FORGEJO__ACTIONS__DEFAULT_ACTIONS_URL","valueFrom":{"configMapKeyRef":{"name":"pawtograder-forgejo-actions","key":"DEFAULT_ACTIONS_URL"}}}]'
label="webhook: no ALLOWED_HOST_LIST with Forgejo off"
if ! helm template t "$CHART" "${BASE[@]}" >"$OUTFILE" 2>"$ERRFILE"; then
  echo "FAIL [$label]: render was REFUSED: $(grep -oiE 'Error:.*' "$ERRFILE" | head -1)"; FAILED=1
elif grep -qF "ALLOWED_HOST_LIST" "$OUTFILE"; then
  echo "FAIL [$label]: rendered, but contains ALLOWED_HOST_LIST"; FAILED=1
else echo "ok   [$label]"; fi
label="webhook: staging allows its API host and sets its auth source id"
if ! helm template pawtograder "$CHART" -n pawtograder-staging -f "$CHART/examples/values-staging.yaml" \
  >"$OUTFILE" 2>"$ERRFILE"; then
  echo "FAIL [$label]: render was REFUSED: $(grep -oiE 'Error:.*' "$ERRFILE" | head -1)"; FAILED=1
elif ! grep -qF 'ALLOWED_HOST_LIST: "external,api.staging.pawtograder.net"' "$OUTFILE" \
  || ! grep -qF -- "- name: FORGEJO_AUTH_SOURCE_ID" "$OUTFILE"; then
  echo "FAIL [$label]: missing the API host in ALLOWED_HOST_LIST or FORGEJO_AUTH_SOURCE_ID"; FAILED=1
else echo "ok   [$label]"; fi

echo

echo "== Sentry overrides (edgeFunctions.sentry / web.sentry) =="
assert_rendered_lacks "sentry: edgeFunctions omits SENTRY_DSN by default" \
  templates/edge-functions.yaml "name: SENTRY_DSN"
assert_rendered_lacks "sentry: web omits SENTRY_ENVIRONMENT by default" \
  templates/web.yaml "name: SENTRY_ENVIRONMENT"
assert_rendered_contains "sentry: edgeFunctions.sentry.dsn renders SENTRY_DSN" \
  templates/edge-functions.yaml 'value: "https://key@sentry.example.com/1"' \
  --set-string 'edgeFunctions.sentry.dsn=https://key@sentry.example.com/1'
assert_rendered_contains "sentry: edgeFunctions.sentry preserves extraEnv entries" \
  templates/edge-functions.yaml "name: CUSTOM_EDGE_VAR" \
  --set-string 'edgeFunctions.sentry.dsn=https://key@sentry.example.com/1' \
  --set-string 'edgeFunctions.extraEnv[0].name=CUSTOM_EDGE_VAR' \
  --set-string 'edgeFunctions.extraEnv[0].value=kept'
label="sentry: edgeFunctions.extraEnv SENTRY_DSN wins without duplicate key"
if ! helm template t "$CHART" "${BASE[@]}" \
  --set-string 'edgeFunctions.sentry.dsn=https://key@sentry.example.com/1' \
  --set-string 'edgeFunctions.extraEnv[0].name=SENTRY_DSN' \
  --set-string 'edgeFunctions.extraEnv[0].value=https://override@sentry.example.com/2' \
  --show-only templates/edge-functions.yaml >"$OUTFILE" 2>"$ERRFILE"; then
  echo "FAIL [$label]: render was REFUSED: $(grep -oiE 'Error:.*' "$ERRFILE" | head -1)"; FAILED=1
elif [ "$(grep -cF "name: SENTRY_DSN" "$OUTFILE")" -ne 1 ] \
  || ! grep -qF "https://override@sentry.example.com/2" "$OUTFILE"; then
  echo "FAIL [$label]: expected a single SENTRY_DSN entry from extraEnv"; FAILED=1
else echo "ok   [$label]"; fi
assert_rendered_contains "sentry: web.sentry.environment renders SENTRY_ENVIRONMENT" \
  templates/web.yaml 'value: "preview"' \
  --set-string 'web.sentry.environment=preview'
assert_rendered_contains "sentry: web.sentry preserves extraEnv entries" \
  templates/web.yaml "name: CUSTOM_WEB_VAR" \
  --set-string 'web.sentry.environment=preview' \
  --set-string 'web.extraEnv[0].name=CUSTOM_WEB_VAR' \
  --set-string 'web.extraEnv[0].value=kept'
label="sentry: web.extraEnv SENTRY_ENVIRONMENT wins without duplicate key"
if ! helm template t "$CHART" "${BASE[@]}" \
  --set-string 'web.sentry.environment=preview' \
  --set-string 'web.extraEnv[0].name=SENTRY_ENVIRONMENT' \
  --set-string 'web.extraEnv[0].value=custom-env' \
  --show-only templates/web.yaml >"$OUTFILE" 2>"$ERRFILE"; then
  echo "FAIL [$label]: render was REFUSED: $(grep -oiE 'Error:.*' "$ERRFILE" | head -1)"; FAILED=1
elif [ "$(grep -cF "name: SENTRY_ENVIRONMENT" "$OUTFILE")" -ne 1 ] \
  || ! grep -qF "custom-env" "$OUTFILE"; then
  echo "FAIL [$label]: expected a single SENTRY_ENVIRONMENT entry from extraEnv"; FAILED=1
else echo "ok   [$label]"; fi
label="sentry: values-staging sets web SENTRY_ENVIRONMENT=staging"
if ! helm template pawtograder "$CHART" -n pawtograder-staging -f "$CHART/examples/values-staging.yaml" \
  --show-only templates/web.yaml >"$OUTFILE" 2>"$ERRFILE"; then
  echo "FAIL [$label]: render was REFUSED: $(grep -oiE 'Error:.*' "$ERRFILE" | head -1)"; FAILED=1
elif ! grep -qF "name: SENTRY_ENVIRONMENT" "$OUTFILE" \
  || ! grep -qF 'value: "staging"' "$OUTFILE"; then
  echo "FAIL [$label]: expected SENTRY_ENVIRONMENT=staging in staging web Deployment"; FAILED=1
else echo "ok   [$label]"; fi

echo

echo "== Coordinated SSO sign-out (Forgejo + Coder) =="
assert_rendered_lacks "sso sign-out: non-SSO prod baseline emits no SSO_ env vars on web" \
  templates/web.yaml "name: SSO_"
label="sso sign-out: non-SSO prod baseline renders no coder-signout Ingress"
if ! helm template t "$CHART" "${BASE[@]}" >"$OUTFILE" 2>"$ERRFILE"; then
  echo "FAIL [$label]: render was REFUSED: $(grep -oiE 'Error:.*' "$ERRFILE" | head -1)"; FAILED=1
elif grep -qF "coder-signout" "$OUTFILE"; then
  echo "FAIL [$label]: rendered, but contains coder-signout"; FAILED=1
else echo "ok   [$label]"; fi
apps_has "sso sign-out: web gets SSO_FORGEJO_URL" yes 'value: "https://git.example.com"' \
  --show-only templates/web.yaml
apps_has "sso sign-out: web gets SSO_CODER_URL" yes 'value: "https://coder.example.com"' \
  --set coder.oidc.enabled=true --show-only templates/web.yaml
apps_has "sso sign-out: web gets SSO_CODER_SIGNOUT_URL" yes 'value: "https://coder.example.com/pawtograder-signout"' \
  --set coder.oidc.enabled=true --show-only templates/web.yaml
apps_has "sso sign-out: web gets SSO_CODER_INTERNAL_URL" yes 'name: SSO_CODER_INTERNAL_URL' \
  --set coder.oidc.enabled=true --show-only templates/web.yaml
apps_has "sso sign-out: coder-signout Ingress routes exact /pawtograder-signout to web" yes 'path: /pawtograder-signout' \
  --set coder.oidc.enabled=true --show-only templates/coder-signout-ingress.yaml
apps_has "sso sign-out: coder-signout Ingress strips cert-manager issuer annotations" no 'cert-manager.io/' \
  --set coder.oidc.enabled=true \
  --set 'coder.coder.ingress.annotations.cert-manager\.io/cluster-issuer=letsencrypt-prod' \
  --show-only templates/coder-signout-ingress.yaml
label="sso sign-out: coder-signout Ingress merges proxy-buffer overrides without duplicate YAML keys"
if ! apps --set coder.oidc.enabled=true \
  --set 'coder.coder.ingress.annotations.nginx\.ingress\.kubernetes\.io/proxy-buffer-size=32k' \
  --show-only templates/coder-signout-ingress.yaml >"$OUTFILE"; then
  echo "FAIL [$label]: render was REFUSED: $(grep -oiE 'Error:.*' "$ERRFILE" | head -1)"; FAILED=1
elif [ "$(grep -cF 'nginx.ingress.kubernetes.io/proxy-buffer-size:' "$OUTFILE")" -ne 1 ] \
  || ! grep -qF 'nginx.ingress.kubernetes.io/proxy-buffer-size: 32k' "$OUTFILE" \
  || ! grep -qF 'nginx.ingress.kubernetes.io/proxy-buffers-number: "8"' "$OUTFILE"; then
  echo "FAIL [$label]: expected single merged proxy-buffer-size=32k and default proxy-buffers-number=8"; FAILED=1
else echo "ok   [$label]"; fi
apps_has "sso sign-out: no coder-signout Ingress when coder.oidc.enabled=false" no 'name: pawtograder-coder-signout' \
  --set coder.oidc.enabled=false
apps_has "sso sign-out: Forgejo header.tmpl carries sign-out handler even when signInRedirect=false" yes 'window.__pawtograderSignInRedirect = false;' \
  --set forgejo.signInRedirect=false --show-only templates/forgejo-templates.yaml
apps_has "sso sign-out: Forgejo pod template carries header-template-revision annotation to roll on upgrade" yes 'pawtograder.net/forgejo-header-template-revision: "2"' \
  --show-only charts/forgejo/templates/gitea/deployment.yaml
label="sso sign-out: staging wires Coder Ingress, Forgejo template origins (incl. canary), and web SSO envs"
if ! helm template pawtograder "$CHART" -n pawtograder-staging -f "$CHART/examples/values-staging.yaml" \
  >"$OUTFILE" 2>"$ERRFILE"; then
  echo "FAIL [$label]: render was REFUSED: $(grep -oiE 'Error:.*' "$ERRFILE" | head -1)"; FAILED=1
elif ! grep -qF 'name: pawtograder-coder-signout' "$OUTFILE" \
  || ! grep -qF 'value: "https://coder.staging.pawtograder.net/pawtograder-signout"' "$OUTFILE" \
  || ! grep -qF 'value: "https://staging.pawtograder.net,https://canary.staging.pawtograder.net"' "$OUTFILE" \
  || ! grep -qF 'window.__pawtograderSignOutOrigins = ["https://staging.pawtograder.net","https://canary.staging.pawtograder.net"];' "$OUTFILE"; then
  echo "FAIL [$label]: missing Coder signout Ingress, web SSO envs, or Forgejo allowed return origins"; FAILED=1
else echo "ok   [$label]"; fi

echo

if [ "$FAILED" -ne 0 ]; then
  echo "GUARD-RAIL TESTS FAILED"
  exit 1
fi
echo "All guard-rail render tests passed."
