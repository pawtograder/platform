{{/*
Edge functions (Deno edge-runtime) Service + Deployment, parameterized so the
stable channel and any extra deployment channels (.Values.channels) render from
one definition.

Usage:
  {{ include "pawtograder.edgeFunctions.workload" (dict "ctx" . "component" "functions" "image" .Values.edgeFunctions.image "replicas" .Values.edgeFunctions.replicas "autoscaling" .Values.edgeFunctions.autoscaling.enabled) }}

Args:
  ctx          root context (.)
  component    component label + name suffix: "functions" for stable, "functions-<channel>" for a channel
  image        image dict ({ repository, tag, pullPolicy })
  replicas     replica count (used when autoscaling is false)
  autoscaling  when true, omit replicas (an HPA owns it — stable only)

All other config is shared from .Values.edgeFunctions; channels differ only by
name, labels, image, and replicas, and target the same Postgres/auth/storage.
*/}}
{{/*
Guardrail: the edge-function container memory budget is a SUM, and every
production incident on this tier has come from reconciling fewer than three of
them. 2026-08-11 counted only the isolates (maxParallelism x per-isolate limit)
and OOM-killed 21 of 24 pods. 2026-08-19 counted isolates + host but not the
demuxer's eszip cache, which grows to eszipCacheMaxMb, and OOM-killed pods again.

So the sum is asserted at render time rather than documented and hoped for:

    eszipCacheMaxMb + eszipColdLoadHeadroomMb
      + (maxParallelism x worker.memoryLimitMb) + ~90Mi host
      <= resources.limits.memory

The host term is measured, not guessed: a freshly started pod with an empty
cache sits at ~87Mi. It also absorbs the pawtograder_edge_* metrics collector
added in chart 0.3.18: its state is bounded at image-build time to one
fixed-size numeric array plus a <=32-entry status map per allowlisted function,
~85KB total for ~56 functions. That is inside the rounding error of the ~90Mi
host term, so it is NOT a separate line in this sum -- recorded here so the next
person reconciling these numbers finds it accounted for rather than discovering
it.

The cold-load term covers bundle buffers that residentBytes does NOT count: a
bundle being read for a cache miss, and one the LRU evicted or refused while a
worker creation still holds it. main.ts narrows that window to the duration of
create(), but it cannot be zero, and a burst of cold requests for distinct
functions is exactly when it is largest.

maxParallelism is REQUIRED rather than defaulted-to-zero. Left unset the runtime
derives it from CPU count, which cannot be known at render time; treating that as
zero made this assertion accept the very combinations the values documentation
says it rejects, which is worse than not having it.

One deliberate gap remains: a limit that is not an integer number of Gi/Mi is
skipped rather than mis-parsed -- a guardrail that silently computes the wrong
number is worse than one that admits it cannot.
*/}}
{{- define "pawtograder.edgeFunctions.assertMemoryBudget" -}}
{{- $ef := .Values.edgeFunctions -}}
{{- $limit := "" -}}
{{- if $ef.resources -}}
{{- if $ef.resources.limits -}}
{{- $limit = $ef.resources.limits.memory | default "" | toString -}}
{{- end -}}
{{- end -}}
{{- $limitMi := 0 -}}
{{- if hasSuffix "Gi" $limit -}}
{{- $limitMi = mul (trimSuffix "Gi" $limit | int) 1024 -}}
{{- else if hasSuffix "Mi" $limit -}}
{{- $limitMi = trimSuffix "Mi" $limit | int -}}
{{- end -}}
{{- $cacheMi := $ef.eszipCacheMaxMb | int -}}
{{- if le $cacheMi 0 -}}
{{- fail (printf "edgeFunctions.eszipCacheMaxMb must be a positive number of MiB (got %v). Zero or negative would be counted as-is by this assertion while main.ts substitutes its own 512Mi default, so the process would reserve memory the budget never accounted for." $ef.eszipCacheMaxMb) -}}
{{- end -}}
{{/* Every one of these is rendered into the environment AND has a fallback in
     main.ts of the shape `Number(env) || default`. A zero, negative or
     non-numeric value therefore renders as configured, is counted as configured
     (or as nothing) here, and is then silently replaced by the runtime with its
     own default -- so the process runs on a number this assertion never saw.
     worker.memoryLimitMb is the one that breaks the memory budget directly: at
     0 the isolate term vanishes from the sum while eight workers still reserve
     8 x 256Mi. The other four are not budget terms, but the same divergence
     makes them worth rejecting in the same place rather than leaving one
     validated knob beside four unvalidated ones. */}}
{{- range $knob, $value := dict "worker.memoryLimitMb" $ef.worker.memoryLimitMb "worker.timeoutMs" $ef.worker.timeoutMs "worker.cpuSoftMs" $ef.worker.cpuSoftMs "worker.cpuHardMs" $ef.worker.cpuHardMs "worker.lowMemoryMultiplier" $ef.worker.lowMemoryMultiplier -}}
{{- if le ($value | int) 0 -}}
{{- fail (printf "edgeFunctions.%s must be a positive number (got %v). main.ts falls back to its own default for anything non-positive, so the container would run on a value this budget assertion never counted." $knob $value) -}}
{{- end -}}
{{- end -}}
{{- $perIsolateMi := $ef.worker.memoryLimitMb | int -}}
{{- $par := $ef.maxParallelism | toString -}}
{{- if or (eq $par "") (le ($par | int) 0) -}}
{{- fail (printf "edgeFunctions.maxParallelism must be set to a positive integer (got %q). Left unset the runtime derives it from CPU count, which cannot be known at render time -- so the isolate term of the memory budget could not be checked and this assertion would pass configurations it documents as rejected. Set it explicitly; 8 is the chart default and what production runs." $par) -}}
{{- end -}}
{{- $isolatesMi := mul ($par | int) $perIsolateMi -}}
{{- $hostMi := 90 -}}
{{- $coldMi := $ef.eszipColdLoadHeadroomMb | int -}}
{{- if le $coldMi 0 -}}
{{- fail (printf "edgeFunctions.eszipColdLoadHeadroomMb must be a positive number of MiB (got %v). Same reason as eszipCacheMaxMb: main.ts would substitute its own 256Mi default and the process would reserve memory this assertion did not count." $ef.eszipColdLoadHeadroomMb) -}}
{{- end -}}
{{/* The cold-load semaphore charges a bundle's FULL size, so an allowance smaller
     than the largest bundle in the image cannot bound it -- an oversized bundle is
     admitted alone and overshoots by (size - allowance). 64Mi covers the largest
     bundle measured in this image (58.4MiB); if the bundles grow past that, this
     minimum and the sizing note in values.yaml both need revisiting. */}}
{{- $minColdMi := 64 -}}
{{- if lt $coldMi $minColdMi -}}
{{- fail (printf "edgeFunctions.eszipColdLoadHeadroomMb is %dMi, below the %dMi needed to cover the largest bundle in the image (58.4MiB measured). Below that the cold-load semaphore cannot enforce the ceiling this assertion certifies: the read allocates the whole bundle regardless of the allowance." $coldMi $minColdMi) -}}
{{- end -}}
{{- $needMi := add $cacheMi $coldMi $isolatesMi $hostMi -}}
{{- if and (gt $limitMi 0) (gt $needMi $limitMi) -}}
{{- fail (printf "edgeFunctions memory budget does not fit inside resources.limits.memory (%s = %dMi): eszipCacheMaxMb %dMi + eszipColdLoadHeadroomMb %dMi + isolates %dMi (maxParallelism %s x worker.memoryLimitMb %dMi) + ~%dMi Deno host = %dMi. Raise the limit, or lower eszipCacheMaxMb / maxParallelism. This exact sum is what OOM-killed production on 2026-08-11 and again on 2026-08-19; see the notes above these values." $limit $limitMi $cacheMi $coldMi $isolatesMi (or $par "unset") $perIsolateMi $hostMi $needMi) -}}
{{- end -}}
{{- end -}}

{{- define "pawtograder.edgeFunctions.workload" -}}
{{- $ctx := .ctx -}}
{{- include "pawtograder.edgeFunctions.assertMemoryBudget" $ctx -}}
{{- $component := .component -}}
{{- $image := .image -}}
{{- $name := include "pawtograder.componentName" (dict "ctx" $ctx "component" $component) -}}
apiVersion: v1
kind: Service
metadata:
  name: {{ $name }}
  namespace: {{ $ctx.Release.Namespace }}
  labels:
    {{- include "pawtograder.componentLabels" (dict "ctx" $ctx "component" $component) | nindent 4 }}
spec:
  type: ClusterIP
  ports:
    - name: http
      port: {{ $ctx.Values.edgeFunctions.service.port }}
      targetPort: http
  selector:
    {{- include "pawtograder.componentSelectorLabels" (dict "ctx" $ctx "component" $component) | nindent 4 }}
---
# The functions image is built upstream from this chart by the pawtograder
# release pipeline: it copies supabase/functions/ on top of supabase/edge-runtime
# and pins a deno cache. We just point edge-runtime at /home/deno/functions.
apiVersion: apps/v1
kind: Deployment
metadata:
  name: {{ $name }}
  namespace: {{ $ctx.Release.Namespace }}
  labels:
    {{- include "pawtograder.componentLabels" (dict "ctx" $ctx "component" $component) | nindent 4 }}
  {{- if $ctx.Values.edgeFunctions.reloader.enabled }}
  annotations:
    # Stakater Reloader: roll this Deployment when a referenced Secret changes.
    # The edge-functions env (incl. GITHUB_PRIVATE_KEY_STRING) comes from a
    # SealedSecret applied OUTSIDE helm, so a rotation does NOT change the pod
    # template — without this annotation the pods keep the stale value until a
    # manual `kubectl rollout restart`. Requires the Reloader controller to be
    # installed cluster-wide; harmless (ignored) if it is not.
    reloader.stakater.com/auto: "true"
  {{- end }}
spec:
  {{- if not .autoscaling }}
  replicas: {{ .replicas }}
  {{- end }}
  {{- include "pawtograder.deploymentStrategy" (dict "component" $ctx.Values.edgeFunctions) | nindent 2 }}
  selector:
    matchLabels:
      {{- include "pawtograder.componentSelectorLabels" (dict "ctx" $ctx "component" $component) | nindent 6 }}
  template:
    metadata:
      labels:
        {{- include "pawtograder.componentLabels" (dict "ctx" $ctx "component" $component) | nindent 8 }}
    spec:
      serviceAccountName: {{ include "pawtograder.serviceAccountName" $ctx }}
      {{- include "pawtograder.imagePullSecrets" $ctx | nindent 6 }}
      {{- include "pawtograder.priorityClassName" (dict "ctx" $ctx "component" $ctx.Values.edgeFunctions) | nindent 6 }}
      {{- include "pawtograder.podSecurityContext" (dict "ctx" $ctx "component" $ctx.Values.edgeFunctions) | nindent 6 }}
      terminationGracePeriodSeconds: {{ $ctx.Values.edgeFunctions.terminationGracePeriodSeconds | default 30 }}
      containers:
        - name: functions
          image: {{ include "pawtograder.image" (dict "ctx" $ctx "image" $image) }}
          imagePullPolicy: {{ $image.pullPolicy }}
          {{- include "pawtograder.containerSecurityContext" (dict "ctx" $ctx "component" $ctx.Values.edgeFunctions) | nindent 10 }}
          {{- include "pawtograder.preStop" (dict "component" $ctx.Values.edgeFunctions) | nindent 10 }}
          ports:
            - name: http
              containerPort: {{ $ctx.Values.edgeFunctions.service.port }}
          command: ["edge-runtime"]
          # NOTE: --no-verify-jwt isn't supported by edge-runtime (as of v1.74.0);
          # JWT verification (or lack thereof) is handled inside main.ts.
          args:
            - start
            - --main-service
            - /home/deno/functions/main
            - -p
            - "{{ $ctx.Values.edgeFunctions.service.port }}"
            - --policy
            - {{ $ctx.Values.edgeFunctions.policy | quote }}
            {{- with $ctx.Values.edgeFunctions.gracefulExitTimeoutSeconds }}
            # On SIGTERM (scale-down / rolling deploy / node drain) edge-runtime
            # stops new intake and lets in-flight handlers finish for up to this
            # many seconds before forcibly terminating, then exits (immediately if
            # idle). Sized >= worker.timeoutMs so the longest request can complete;
            # terminationGracePeriodSeconds is the SIGKILL backstop above it.
            - --graceful-exit-timeout
            - {{ . | quote }}
            {{- end }}
            {{- if $ctx.Values.edgeFunctions.maxParallelism }}
            # Cap on simultaneous isolates; under per_request this bounds max
            # concurrent requests/pod (excess queue via --request-wait-timeout).
            - --max-parallelism
            - {{ $ctx.Values.edgeFunctions.maxParallelism | quote }}
            {{- end }}
            {{- with $ctx.Values.edgeFunctions.beforeUnload }}
            # EarlyDrop: retire+recycle a per_worker isolate at this % of a
            # resource limit so memory is reclaimed before the hard cap (default
            # 90% is too late under bursty load). ~50% mirrors supabase.com.
            - --dispatch-beforeunload-memory-ratio
            - {{ .memoryRatio | quote }}
            - --dispatch-beforeunload-cpu-ratio
            - {{ .cpuRatio | quote }}
            - --dispatch-beforeunload-wall-clock-ratio
            - {{ .wallClockRatio | quote }}
            {{- end }}
          env:
            - name: SUPABASE_URL
              value: "http://{{ include "pawtograder.kong.host" $ctx }}:{{ $ctx.Values.kong.service.port }}"
            # Public-facing origin for storage signed URLs that are consumed
            # OUTSIDE the cluster (e.g. grader tarballs handed to the GitHub
            # Actions runner). SUPABASE_URL points at the in-cluster Kong
            # service, which external consumers can't resolve; GitHubWrapper's
            # toPublicSupabaseUrl() rebases signed URLs onto this origin.
            - name: SUPABASE_PUBLIC_URL
              value: {{ include "pawtograder.api.url" $ctx | quote }}
            - name: SUPABASE_ANON_KEY
              valueFrom:
                secretKeyRef:
                  name: {{ $ctx.Values.secrets.names.jwt }}
                  key: ANON_KEY
            - name: SUPABASE_SERVICE_ROLE_KEY
              valueFrom:
                secretKeyRef:
                  name: {{ $ctx.Values.secrets.names.jwt }}
                  key: SERVICE_ROLE_KEY
            # POSTGRES_PASSWORD MUST come before SUPABASE_DB_URL so the
            # `$(POSTGRES_PASSWORD)` reference below substitutes — k8s only
            # interpolates env vars defined earlier in the same container.
            - name: POSTGRES_PASSWORD
              valueFrom:
                secretKeyRef:
                  name: {{ $ctx.Values.secrets.names.postgres }}
                  key: POSTGRES_PASSWORD
            - name: SUPABASE_DB_URL
              value: "postgres://postgres:$(POSTGRES_PASSWORD)@{{ include "pawtograder.postgres.host" $ctx }}:{{ $ctx.Values.postgres.service.port }}/{{ $ctx.Values.postgres.database }}"
            - name: VERIFY_JWT
              value: {{ $ctx.Values.edgeFunctions.verifyJwt | quote }}
            # Per-isolate worker limits read by the main.ts demuxer.
            - name: EDGE_WORKER_MEMORY_LIMIT_MB
              value: {{ $ctx.Values.edgeFunctions.worker.memoryLimitMb | quote }}
            - name: EDGE_WORKER_TIMEOUT_MS
              value: {{ $ctx.Values.edgeFunctions.worker.timeoutMs | quote }}
            - name: EDGE_WORKER_CPU_SOFT_MS
              value: {{ $ctx.Values.edgeFunctions.worker.cpuSoftMs | quote }}
            - name: EDGE_WORKER_CPU_HARD_MS
              value: {{ $ctx.Values.edgeFunctions.worker.cpuHardMs | quote }}
            - name: EDGE_WORKER_LOW_MEMORY_MULTIPLIER
              value: {{ $ctx.Values.edgeFunctions.worker.lowMemoryMultiplier | quote }}
            # Byte budget for the demuxer's resident eszip cache. This is the
            # THIRD term in the container's memory budget, alongside
            # maxParallelism x worker.memoryLimitMb — see values.yaml.
            - name: EDGE_ESZIP_CACHE_MAX_BYTES
              value: {{ mul $ctx.Values.edgeFunctions.eszipCacheMaxMb 1048576 | quote }}
            # Enforced at runtime by main.ts, not just budgeted here: a semaphore
            # holds these bytes from before a cold read until create() returns.
            - name: EDGE_ESZIP_COLD_LOAD_MAX_BYTES
              value: {{ mul $ctx.Values.edgeFunctions.eszipColdLoadHeadroomMb 1048576 | quote }}
            # Per-request pawtograder_edge_* metrics, collected by main.ts and
            # appended to the metrics function's /metrics response. A RUNTIME
            # switch, not a build-time constant, so it is flipped by a values
            # change rather than an image rebuild. Default off: the deploy plan
            # ships this dark to prod and enables it in a later, separate deploy
            # so the cardinality delta has a single attributable cause.
            - name: EDGE_METRICS
              value: {{ ternary "1" "0" $ctx.Values.edgeFunctions.metrics.enabled | quote }}
            # github-async-worker pgmq drain tuning, read by
            # supabase/functions/_shared/asyncWorkerTuning.ts. Defaults (4 / 300)
            # are the values that were hardcoded in the worker until 2026-09-07,
            # when a 58-message create_repo burst took 88 minutes to drain and
            # re-read 20 of those 58 against the 300s timeout. The two are
            # COUPLED — visibilityTimeoutSeconds must cover a whole batch of
            # drainConcurrency (x120s/message) — and validations.yaml enforces
            # that whenever concurrency is raised. See values.yaml.
            - name: GITHUB_ASYNC_WORKER_DRAIN_CONCURRENCY
              value: {{ $ctx.Values.edgeFunctions.githubAsyncWorker.drainConcurrency | quote }}
            - name: GITHUB_ASYNC_WORKER_VISIBILITY_TIMEOUT_SECONDS
              value: {{ $ctx.Values.edgeFunctions.githubAsyncWorker.visibilityTimeoutSeconds | quote }}
            # Per-org leaseholders. A SECOND scaling axis to the two above: those
            # make one leaseholder's batch bigger inside a single 256MiB isolate,
            # these run more leaseholders, one isolate each, one GitHub org each.
            # globalCap 0 = off, which is the shipped default, so this renders the
            # pre-2026-09-13 behaviour until an operator sets it. Rendered as
            # explicit `env` (an `env` entry beats `envFrom`), so envFromSecrets
            # cannot override them — same rule as the two knobs above.
            - name: GITHUB_ASYNC_WORKER_ORG_SLOT_GLOBAL_CAP
              value: {{ $ctx.Values.edgeFunctions.githubAsyncWorker.orgSlotGlobalCap | quote }}
            - name: GITHUB_ASYNC_WORKER_ORG_SLOT_MAX_PER_ORG
              value: {{ $ctx.Values.edgeFunctions.githubAsyncWorker.orgSlotMaxPerOrg | quote }}
            - name: GITHUB_ASYNC_WORKER_ORG_SLOT_LEASE_TTL_SECONDS
              value: {{ $ctx.Values.edgeFunctions.githubAsyncWorker.orgSlotLeaseTtlSeconds | quote }}
            # Continuous-refill KILL SWITCH, 1 = on (shipped). Only meaningful on
            # the org-leased path. It exists so the drain SHAPE can be rolled
            # back without a code deploy and without setting orgSlotGlobalCap: 0,
            # which would also give up per-org leaseholders.
            - name: GITHUB_ASYNC_WORKER_ORG_SLOT_CONTINUOUS_REFILL
              value: {{ $ctx.Values.edgeFunctions.githubAsyncWorker.orgSlotContinuousRefill | quote }}
            # Wall-clock run budget for one org-leased drain: when a leaseholder
            # stops claiming and lets the in-flight messages finish, so
            # EDGE_WORKER_TIMEOUT_MS above cannot kill the isolate mid-message.
            # Default and ceiling are the same number and both are DERIVED from
            # worker.timeoutMs, so only DOWN is useful and the chart leaves the
            # default to the worker: RENDERED ONLY WHEN SET, because a present-
            # but-empty variable is read as a botched edit and fails safe to the
            # 120s floor. validations.yaml refuses anything outside
            # 120..ceiling(worker.timeoutMs) before it reaches this line.
            {{- $runBudget := include "pawtograder.asyncWorker.runBudgetRaw" $ctx }}
            {{- if ne $runBudget "" }}
            - name: GITHUB_ASYNC_WORKER_ORG_SLOT_RUN_BUDGET_SECONDS
              value: {{ $runBudget | quote }}
            {{- end }}
            # Latency histogram bounds in seconds. The top finite bucket must be
            # >= worker.timeoutMs/1000 or every request that hits the worker
            # timeout lands in +Inf and the upper quantiles become an
            # extrapolation; render-guardrails.sh asserts that.
            - name: EDGE_METRICS_BUCKETS
              value: {{ join "," $ctx.Values.edgeFunctions.metrics.buckets | quote }}
            # JWT_SECRET here is NOT the deployment's HS256 shared secret. The
            # only consumer inside the edge runtime is _shared/MCPAuth.ts, which
            # mints short-lived per-user RLS JWTs for MCP and the CLI — with
            # ES256, so it needs the EC *private JWK* (a JSON object), not the
            # base64 random string GoTrue/PostgREST/Realtime/Kong share. Feeding
            # it the shared secret is why MCP and the CLI have never worked on
            # any self-hosted install: MCPAuth rejects it at
            # `secret.startsWith("{")`.
            #
            # JWT_SIGNING_JWK holds the `pawtograder-session-v1` EC entry from
            # JWT_PRIVATE_JWKS alone. Its public half is already in
            # JWT_PUBLIC_JWKS, which PostgREST verifies against (rest.yaml), so
            # tokens minted with it validate without any further wiring.
            #
            # optional: true is deliberate. Externally-managed Secrets
            # (ESO/OpenBao/SealedSecrets) need this key added by hand, and a
            # missing *required* secretKeyRef crash-loops the entire edge tier.
            # Optional degrades to exactly the pre-existing behavior instead:
            # every function keeps working and only MCP/CLI fail, with
            # MCPAuth's "JWT_SECRET must be set" pointing at the cause.
            # Nothing else in this container reads JWT_SECRET and
            # edgeFunctions.verifyJwt is false, so repointing it is safe.
            - name: JWT_SECRET
              valueFrom:
                secretKeyRef:
                  name: {{ $ctx.Values.secrets.names.jwt }}
                  key: JWT_SIGNING_JWK
                  optional: true
            # MCP_JWT_SECRET is the OTHER half of MCP/CLI auth: the HMAC secret
            # that signs the long-lived `mcp_` API tokens themselves (JWT_SECRET
            # above signs the short-lived per-user JWTs a token is exchanged
            # for). Without it, creating an API token fails with
            # "MCP_JWT_SECRET must be set". Optional for the same reason as
            # JWT_SECRET: a missing key degrades MCP/CLI only.
            - name: MCP_JWT_SECRET
              valueFrom:
                secretKeyRef:
                  name: {{ $ctx.Values.secrets.names.jwt }}
                  key: MCP_JWT_SECRET
                  optional: true
            # Sentry identity, consumed by supabase/functions/_shared/SentryContext.ts. ENVIRONMENT was
            # previously unset for edge functions, so Sentry labelled their events by whatever each
            # Sentry.init happened to pass — the same deploy reported some events as "development" and
            # others as "production". Bind it to the one value the chart already validates against.
            - name: ENVIRONMENT
              value: {{ $ctx.Values.global.environment | quote }}
            - name: DEPLOY_KIND
              value: {{ $ctx.Values.global.environment | quote }}
            # The image tag is the closest thing to a build identity the chart knows (previews use
            # pr-<n>-<short_sha>), so it doubles as the Sentry release when nothing more precise is set.
            {{- with $ctx.Values.edgeFunctions.image.tag }}
            - name: RELEASE_VERSION
              value: {{ . | quote }}
            {{- end }}
            {{- with $ctx.Values.global.deploy.branch }}
            - name: DEPLOY_BRANCH
              value: {{ . | quote }}
            {{- end }}
            {{- with $ctx.Values.global.deploy.pr }}
            - name: DEPLOY_PR
              value: {{ . | quote }}
            {{- end }}
            {{- with $ctx.Values.global.deploy.runId }}
            - name: DEPLOY_RUN_ID
              value: {{ . | quote }}
            {{- end }}
            {{- with $ctx.Values.global.deploy.runAttempt }}
            - name: DEPLOY_RUN_ATTEMPT
              value: {{ . | quote }}
            {{- end }}
            {{- with $ctx.Values.global.deploy.commit }}
            - name: GIT_COMMIT_SHA
              value: {{ . | quote }}
            {{- end }}
            {{- if and $ctx.Values.edgeFunctions.sentry $ctx.Values.edgeFunctions.sentry.dsn }}
            {{- $hasSentryDsnInExtra := false }}
            {{- range $ctx.Values.edgeFunctions.extraEnv }}
            {{- if eq .name "SENTRY_DSN" }}{{- $hasSentryDsnInExtra = true }}{{- end }}
            {{- end }}
            {{- if not $hasSentryDsnInExtra }}
            - name: SENTRY_DSN
              value: {{ $ctx.Values.edgeFunctions.sentry.dsn | quote }}
            {{- end }}
            {{- end }}
            {{- $emailEnabled := $ctx.Values.edgeFunctions.email.enabled }}
            {{- if or (kindIs "bool" $emailEnabled) $emailEnabled }}
            # Explicit switch for notification email, consumed by
            # supabase/functions/_shared/emailTransportConfig.ts. Leave unset to infer from
            # SMTP_HOST (the historical behavior). Set "true" wherever email is meant to work: the
            # processor then REFUSES loudly if SMTP config is missing, rather than treating an
            # unconfigured mailer as an empty queue and deferring the backlog forever.
            #
            # `kindIs "bool"` first, NOT a bare `with`/`if`: Go templates treat the boolean false as
            # empty, so `enabled: false` -- the natural reading of a key named `enabled` -- would
            # skip this block entirely and never render EMAIL_ENABLED. The runtime would then fall
            # back to inferring from SMTP_HOST, which the SMTP Secret now supplies, and the
            # deployment would send mail from an environment the operator had just switched off.
            - name: EMAIL_ENABLED
              value: {{ $emailEnabled | toString | quote }}
            {{- end }}
            {{- if $ctx.Values.edgeFunctions.e2e.enabled }}
            - name: E2E_ENABLE
              value: "true"
            {{- end }}
            {{- if $ctx.Values.edgeFunctions.e2e.mockGitHub }}
            - name: E2E_MOCK_GITHUB
              value: "true"
            {{- end }}
            {{- if $ctx.Values.forgejo.enabled }}
            - name: FORGEJO_URL
              value: {{ include "pawtograder.forgejo.url" $ctx | quote }}
            # optional: a missing required secretKeyRef would stop the whole edge tier.
            - name: FORGEJO_ADMIN_USERNAME
              valueFrom:
                secretKeyRef:
                  name: {{ include "pawtograder.forgejo.adminSecret" $ctx }}
                  key: username
                  optional: true
            - name: FORGEJO_ADMIN_PASSWORD
              valueFrom:
                secretKeyRef:
                  name: {{ include "pawtograder.forgejo.adminSecret" $ctx }}
                  key: password
                  optional: true
            # The git worker's account, never its token: forgejo-reconciler puts the account in the
            # pawtograder-git-worker team, and the push hook ignores what it pushes.
            - name: FORGEJO_WORKER_USERNAME
              valueFrom:
                secretKeyRef:
                  name: {{ include "pawtograder.forgejo.gitWorkerSecret" $ctx }}
                  key: FORGEJO_WORKER_USERNAME
                  optional: true
            {{- with include "pawtograder.forgejo.authSourceId" $ctx }}
            - name: FORGEJO_AUTH_SOURCE_ID
              value: {{ . | quote }}
            {{- end }}
            {{- end }}
            {{- if $ctx.Values.coder.enabled }}
            # workspace-open (#1222) calls Coder here and builds the student's links from it.
            - name: CODER_URL
              value: {{ include "pawtograder.coder.url" $ctx | quote }}
            {{- with $ctx.Values.coder.externalAuth.github }}
            {{- if .enabled }}
            # The id workspace-open looks for when a GitHub repository needs its link.
            - name: CODER_GITHUB_AUTH_ID
              value: {{ .id | quote }}
            {{- end }}
            {{- end }}
            {{- end }}
            {{- with $ctx.Values.edgeFunctions.extraEnv }}
            {{- toYaml . | nindent 12 }}
            {{- end }}
          envFrom:
            - secretRef:
                name: {{ $ctx.Values.secrets.names.edgeFunctions }}
                optional: true
            {{- if $ctx.Values.edgeFunctions.envFromSecrets }}
            # These are always optional: true, deliberately and permanently. envFrom is one-shot
            # and all-or-nothing: if any named Secret is absent when the pod starts, the kubelet
            # fails the container with CreateContainerConfigError and never retries the lookup on
            # its own, so the ENTIRE edge tier — grading included — stays down until an operator
            # notices. A list like this one inevitably names Secrets that are not guaranteed to
            # exist in every environment (per-tier integrations, an ESO sync that lags a fresh
            # install), and one absent Secret must not take the tier offline.
            #
            # The trade-off is real: a pod that boots before a Secret has synced runs WITHOUT
            # those variables for its whole life, with nothing to re-read them later. That is how
            # notification email went dark and stayed dark. Detect that case instead of trying to
            # prevent it here — edgeFunctions.email.enabled makes missing SMTP config a loud
            # runtime failure, and Reloader (edgeFunctions.reloader) rolls the Deployment when a
            # referenced Secret changes. Secrets that genuinely must gate startup get their own
            # explicit `optional: false` secretRef (see pawtograder-redis below), not a
            # chart-wide switch over a list of unrelated names.
            {{- end }}
            {{- range $ctx.Values.edgeFunctions.envFromSecrets }}
            - secretRef:
                name: {{ . }}
                optional: true
            {{- end }}
            {{- if ne ($ctx.Values.redis.provider | default "external") "external" }}
            # In-cluster Redis URL (REDIS_URL): for provider=shared it's synced
            # from a secret store by templates/redis-externalsecret.yaml; for
            # provider=internal it's written by templates/redis-secret.yaml
            # alongside the chart's own Redis. The Redis.ts factory picks the
            # ioredis branch when REDIS_URL is present (preferred over any
            # UPSTASH_* in pawtograder-edge-functions). REQUIRED, not optional:
            # envFrom is one-shot, so a pod booted before the secret synced would
            # run WITHOUT REDIS_URL forever and silently fall back to per-isolate
            # Bottleneck limiters — the exact cross-replica rate-limiter
            # coordination loss this wiring exists to prevent. A late sync only
            # delays start (self-healing), which is preferable to silent
            # degradation across the whole edge gateway.
            - secretRef:
                name: pawtograder-redis
                optional: false
            {{- end }}
          readinessProbe:
            tcpSocket:
              port: http
            initialDelaySeconds: 5
            periodSeconds: 5
          livenessProbe:
            tcpSocket:
              port: http
            initialDelaySeconds: 30
            periodSeconds: 30
            failureThreshold: 4
          resources:
            {{- toYaml $ctx.Values.edgeFunctions.resources | nindent 12 }}
      {{- with (include "pawtograder.nodeSelector" (dict "ctx" $ctx "component" $ctx.Values.edgeFunctions)) }}
      nodeSelector:
        {{- . | nindent 8 }}
      {{- end }}
      {{- with (include "pawtograder.tolerations" (dict "ctx" $ctx "component" $ctx.Values.edgeFunctions)) }}
      tolerations:
        {{- . | nindent 8 }}
      {{- end }}
      {{- include "pawtograder.componentAffinity" (dict "ctx" $ctx "component" $ctx.Values.edgeFunctions "name" $component) | nindent 6 }}
{{- end -}}
