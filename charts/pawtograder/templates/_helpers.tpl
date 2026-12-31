{{/*
Expand the name of the chart.
*/}}
{{- define "pawtograder.name" -}}
{{- default .Chart.Name .Values.nameOverride | trunc 63 | trimSuffix "-" -}}
{{- end -}}

{{/*
Version-STABLE component labels: the full componentLabels set MINUS the two
chart-version-carrying lines (helm.sh/chart, app.kubernetes.io/version). Use on
a StatefulSet POD TEMPLATE so a chart-only version bump does not mutate the
template and roll the pod, while still carrying the stable common/managed labels
(app.kubernetes.io/managed-by, global.commonLabels, name/instance/component)
that policy/cost-allocation/admission selectors rely on.
Usage: {{ include "pawtograder.componentStableLabels" (dict "ctx" . "component" "postgres") }}
*/}}
{{- define "pawtograder.componentStableLabels" -}}
{{ include "pawtograder.selectorLabels" .ctx }}
app.kubernetes.io/component: {{ .component }}
app.kubernetes.io/managed-by: {{ .ctx.Release.Service }}
{{- /* commonLabels last, but strip the reserved selector keys: this label set
     goes on a StatefulSet/Deployment pod template, and the selector is immutable
     and must equal the template labels — a commonLabels override of name/
     instance/component would break that contract, so drop those keys. */}}
{{- with omit (.ctx.Values.global.commonLabels | default dict) "app.kubernetes.io/name" "app.kubernetes.io/instance" "app.kubernetes.io/component" }}
{{ toYaml . }}
{{- end }}
{{- end -}}

{{/*
Fully qualified app name. Truncated to 63 chars (DNS-1123 limit).
*/}}
{{- define "pawtograder.fullname" -}}
{{- if .Values.fullnameOverride -}}
{{- .Values.fullnameOverride | trunc 63 | trimSuffix "-" -}}
{{- else -}}
{{- $name := default .Chart.Name .Values.nameOverride -}}
{{- if contains $name .Release.Name -}}
{{- .Release.Name | trunc 63 | trimSuffix "-" -}}
{{- else -}}
{{- printf "%s-%s" .Release.Name $name | trunc 63 | trimSuffix "-" -}}
{{- end -}}
{{- end -}}
{{- end -}}

{{/*
Per-component name: <fullname>-<component>.
Usage: {{ include "pawtograder.componentName" (dict "ctx" . "component" "postgres") }}
*/}}
{{- define "pawtograder.componentName" -}}
{{- printf "%s-%s" (include "pawtograder.fullname" .ctx) .component | trunc 63 | trimSuffix "-" -}}
{{- end -}}

{{/*
Chart label string.
*/}}
{{- define "pawtograder.chart" -}}
{{- printf "%s-%s" .Chart.Name .Chart.Version | replace "+" "_" | trunc 63 | trimSuffix "-" -}}
{{- end -}}

{{/*
Common labels stamped on every resource.
*/}}
{{- define "pawtograder.labels" -}}
helm.sh/chart: {{ include "pawtograder.chart" . }}
{{ include "pawtograder.selectorLabels" . }}
{{- if .Chart.AppVersion }}
app.kubernetes.io/version: {{ .Chart.AppVersion | quote }}
{{- end }}
app.kubernetes.io/managed-by: {{ .Release.Service }}
{{- with .Values.global.commonLabels }}
{{ toYaml . }}
{{- end }}
{{- end -}}

{{/*
Selector labels.
*/}}
{{- define "pawtograder.selectorLabels" -}}
app.kubernetes.io/name: {{ include "pawtograder.name" . }}
app.kubernetes.io/instance: {{ .Release.Name }}
{{- end -}}

{{/*
Per-component labels: full label set + a component label.
Usage: {{ include "pawtograder.componentLabels" (dict "ctx" . "component" "postgres") }}
*/}}
{{- define "pawtograder.componentLabels" -}}
{{ include "pawtograder.labels" .ctx }}
app.kubernetes.io/component: {{ .component }}
{{- end -}}

{{/*
Per-component selector labels.
*/}}
{{- define "pawtograder.componentSelectorLabels" -}}
{{ include "pawtograder.selectorLabels" .ctx }}
app.kubernetes.io/component: {{ .component }}
{{- end -}}

{{/*
ServiceAccount name.
*/}}
{{- define "pawtograder.serviceAccountName" -}}
{{- if .Values.serviceAccount.create -}}
{{- default (include "pawtograder.fullname" .) .Values.serviceAccount.name -}}
{{- else -}}
{{- default "default" .Values.serviceAccount.name -}}
{{- end -}}
{{- end -}}

{{/*
Resolve a component image, applying global.imageRegistry override and
defaulting empty tags to chart appVersion.
Usage: {{ include "pawtograder.image" (dict "ctx" . "image" .Values.web.image) }}
*/}}
{{- define "pawtograder.image" -}}
{{- $registry := .ctx.Values.global.imageRegistry -}}
{{- $repo := .image.repository -}}
{{- $tag := default .ctx.Chart.AppVersion .image.tag -}}
{{- if $registry -}}
{{- printf "%s/%s:%s" $registry $repo $tag -}}
{{- else -}}
{{- printf "%s:%s" $repo $tag -}}
{{- end -}}
{{- end -}}

{{/*
The Coder workspace image: coderBootstrap.workspaces.image, or ghcr.io/pawtograder/coder-workspace at the chart appVersion.
*/}}
{{- define "pawtograder.coderWorkspaceImage" -}}
{{- .Values.coderBootstrap.workspaces.image | default (printf "ghcr.io/pawtograder/coder-workspace:%s" .Chart.AppVersion) -}}
{{- end -}}

{{/*
Merge global pod placement with per-component overrides.
Usage: {{ include "pawtograder.nodeSelector" (dict "ctx" . "component" .Values.postgres) }}
*/}}
{{- define "pawtograder.nodeSelector" -}}
{{- $merged := merge (deepCopy (default (dict) .component.nodeSelector)) (default (dict) .ctx.Values.global.nodeSelector) -}}
{{- if $merged -}}
{{ toYaml $merged }}
{{- end -}}
{{- end -}}

{{- define "pawtograder.tolerations" -}}
{{- $merged := concat (default (list) .component.tolerations) (default (list) .ctx.Values.global.tolerations) -}}
{{- if $merged -}}
{{ toYaml $merged }}
{{- end -}}
{{- end -}}

{{- define "pawtograder.affinity" -}}
{{- if .component.affinity -}}
{{ toYaml .component.affinity }}
{{- else if .ctx.Values.global.affinity -}}
{{ toYaml .ctx.Values.global.affinity }}
{{- end -}}
{{- end -}}

{{- define "pawtograder.placement" -}}
{{- with (include "pawtograder.nodeSelector" .) }}
nodeSelector:
{{- . | nindent 2 }}
{{- end }}
{{- with (include "pawtograder.tolerations" .) }}
tolerations:
{{- . | nindent 2 }}
{{- end }}
{{- with (include "pawtograder.affinity" .) }}
affinity:
{{- . | nindent 2 }}
{{- end }}
{{- end -}}

{{/*
Public URLs.
*/}}
{{- define "pawtograder.web.url" -}}
{{- printf "https://%s" .Values.global.hostname -}}
{{- end -}}

{{/*
The separate-API hostname. Default is "api.<hostname>". When
global.apiHostnameFlatten is true it instead prefixes "-api" onto the first
label — pr-123.preview.pawtograder.net -> pr-123-api.preview.pawtograder.net —
so the host stays a single label under the parent zone and is therefore covered
by a *.preview.pawtograder.net wildcard TLS cert (a wildcard spans only one
label, so the default two-label "api.pr-123.preview…" form is NOT coverable).
*/}}
{{- define "pawtograder.api.hostname" -}}
{{- if and .Values.global.apiHostnameFlatten (contains "." .Values.global.hostname) -}}
{{- $parts := splitn "." 2 .Values.global.hostname -}}
{{- printf "%s-api.%s" $parts._0 $parts._1 -}}
{{- else -}}
{{- printf "api.%s" .Values.global.hostname -}}
{{- end -}}
{{- end -}}

{{- define "pawtograder.api.url" -}}
{{- if .Values.global.apiOnSeparateHost -}}
{{- printf "https://%s" (include "pawtograder.api.hostname" .) -}}
{{- else -}}
{{- printf "https://%s" .Values.global.hostname -}}
{{- end -}}
{{- end -}}

{{/*
Per-deployment-channel public host. Each channel (.Values.channels[]) is served
on its own single-label host "<name>.<global.hostname>" so a *.<zone> wildcard
TLS cert always covers it; the channel runs web + edge-functions code against the
shared data plane, and the app redirects each course to its channel's host
(classes.deployment_channel). The host pattern is fixed (no per-channel override)
because the web middleware's hostForChannel() computes the same "<name>.<suffix>"
to drive the redirect — the chart and the app must agree on one host per channel.
The name is capped at 63 chars to match the DB CHECK on classes.deployment_channel
(a longer channel could render chart resources but never be stored / pinned to).
Usage: {{ include "pawtograder.channel.host" (dict "ctx" . "channel" $c) }}
*/}}
{{- define "pawtograder.channel.host" -}}
{{- $name := required "channels[].name is required" .channel.name -}}
{{- if not (regexMatch "^[a-z0-9]([-a-z0-9]{0,61}[a-z0-9])?$" $name) -}}
{{- fail (printf "invalid channels[].name %q: must be a DNS-1123 label, <=63 chars (lowercase alphanumeric and '-', starting/ending alphanumeric) — it becomes a resource name and host label" $name) -}}
{{- end -}}
{{- printf "%s.%s" $name .ctx.Values.global.hostname -}}
{{- end -}}

{{/*
Shared Supabase API path routes (auth / rest / realtime / storage / functions →
Kong) for an Ingress host. Used by the primary host, its TLS-SAN extraHosts, and
every deployment-channel host, so the five proxied prefixes (and their port
handling) can't drift between the three Ingresses. Caller decides whether to emit
them (the primary host omits these when global.apiOnSeparateHost).
Usage: {{ include "pawtograder.ingress.apiPaths" $ | trim | nindent 10 }}
*/}}
{{- define "pawtograder.ingress.apiPaths" -}}
{{- $kong := include "pawtograder.kong.host" . -}}
{{- $port := .Values.kong.service.port -}}
{{- range $p := (list "auth" "rest" "realtime" "storage" "functions") }}
- path: /{{ $p }}/v1
  pathType: Prefix
  backend:
    service:
      name: {{ $kong }}
      port:
        number: {{ $port }}
{{- end }}
{{- end -}}

{{/*
Internal service hostnames.
*/}}
{{- define "pawtograder.postgres.host" -}}
{{- include "pawtograder.componentName" (dict "ctx" . "component" "postgres") -}}
{{- end -}}

{{- define "pawtograder.supavisor.host" -}}
{{- include "pawtograder.componentName" (dict "ctx" . "component" "supavisor") -}}
{{- end -}}

{{- define "pawtograder.kong.host" -}}
{{- include "pawtograder.componentName" (dict "ctx" . "component" "kong") -}}
{{- end -}}

{{- define "pawtograder.auth.host" -}}
{{- include "pawtograder.componentName" (dict "ctx" . "component" "auth") -}}
{{- end -}}

{{- define "pawtograder.rest.host" -}}
{{- include "pawtograder.componentName" (dict "ctx" . "component" "rest") -}}
{{- end -}}

{{- define "pawtograder.realtime.host" -}}
{{- include "pawtograder.componentName" (dict "ctx" . "component" "realtime") -}}
{{- end -}}

{{- define "pawtograder.realtime.headless" -}}
{{- printf "%s-headless" (include "pawtograder.realtime.host" .) -}}
{{- end -}}

{{- define "pawtograder.storage.host" -}}
{{- include "pawtograder.componentName" (dict "ctx" . "component" "storage") -}}
{{- end -}}

{{- define "pawtograder.imgproxy.host" -}}
{{- include "pawtograder.componentName" (dict "ctx" . "component" "imgproxy") -}}
{{- end -}}

{{- define "pawtograder.meta.host" -}}
{{- include "pawtograder.componentName" (dict "ctx" . "component" "meta") -}}
{{- end -}}

{{- define "pawtograder.studio.host" -}}
{{- include "pawtograder.componentName" (dict "ctx" . "component" "studio") -}}
{{- end -}}

{{- define "pawtograder.edgeFunctions.host" -}}
{{- include "pawtograder.componentName" (dict "ctx" . "component" "functions") -}}
{{- end -}}

{{- define "pawtograder.web.host" -}}
{{- include "pawtograder.componentName" (dict "ctx" . "component" "web") -}}
{{- end -}}

{{- define "pawtograder.maintenance.host" -}}
{{- include "pawtograder.componentName" (dict "ctx" . "component" "maintenance") -}}
{{- end -}}

{{/* Must equal the subchart's ROOT_URL: Actions tokens carry it as their issuer. */}}
{{- define "pawtograder.forgejo.url" -}}
{{- $f := .Values.forgejo -}}
{{- $server := $f.gitea.config.server | default dict -}}
{{- $route := $f.httpRoute | default dict -}}
{{- if $server.ROOT_URL -}}
{{- trimSuffix "/" (tpl $server.ROOT_URL .) -}}
{{- else -}}
{{- $https := or (and $f.ingress.enabled (gt (len ($f.ingress.tls | default list)) 0)) (and $route.enabled $route.terminate) -}}
{{- $proto := ternary "https" ($server.PROTOCOL | default "http") $https -}}
{{- $domain := $server.DOMAIN -}}
{{- if not $domain -}}
{{- if and $route.enabled $route.hostnames -}}
{{- $domain = index $route.hostnames 0 -}}
{{- else -}}
{{- $domain = (index $f.ingress.hosts 0).host -}}
{{- end -}}
{{- end -}}
{{- printf "%s://%s" $proto (tpl $domain .) -}}
{{- end -}}
{{- end -}}

{{- define "pawtograder.forgejo.hasPawtograderSource" -}}
{{- if .Values.forgejo.enabled -}}
{{- range .Values.forgejo.gitea.oauth -}}{{- if eq .name "pawtograder" -}}true{{- end -}}{{- end -}}
{{- end -}}
{{- end -}}

{{- define "pawtograder.oauth.firstPartyRedirectURIs" -}}
{{- $s := .Values.auth.oauthServer -}}
{{- if and $s.enabled $s.autoApproveFirstParty -}}
{{- $uris := list -}}
{{- if include "pawtograder.forgejo.hasPawtograderSource" . -}}
{{- $uris = append $uris (printf "%s/user/oauth2/pawtograder/callback" (include "pawtograder.forgejo.url" .)) -}}
{{- end -}}
{{- $coderURL := "" -}}
{{- range (dig "coder" "env" list .Values.coder) -}}{{- if eq .name "CODER_ACCESS_URL" -}}{{- $coderURL = .value | default "" | trimSuffix "/" -}}{{- end -}}{{- end -}}
{{- if and .Values.coder.enabled .Values.coder.oidc.enabled $coderURL -}}
{{- $uris = append $uris (printf "%s/api/v2/users/oidc/callback" $coderURL) -}}
{{- end -}}
{{- join "," $uris -}}
{{- end -}}
{{- end -}}

{{/* Trusted Pawtograder web origins (primary host, extraHosts, and enabled web channels) for SSO sign-out returns. */}}
{{- define "pawtograder.sso.allowedReturnOriginsList" -}}
{{- $origins := list (include "pawtograder.web.url" .) -}}
{{- range (.Values.ingress.extraHosts | default list) -}}
{{- if . -}}
{{- $origins = append $origins (printf "https://%s" .) -}}
{{- end -}}
{{- end -}}
{{- range $c := (.Values.channels | default list) -}}
{{- if $c.web -}}
{{- $origins = append $origins (printf "https://%s" (include "pawtograder.channel.host" (dict "ctx" $ "channel" $c))) -}}
{{- end -}}
{{- end -}}
{{- uniq $origins | toJson -}}
{{- end -}}

{{- define "pawtograder.sso.allowedReturnOrigins" -}}
{{- join "," (include "pawtograder.sso.allowedReturnOriginsList" . | fromJsonArray) -}}
{{- end -}}

{{- define "pawtograder.coder.signOutIngressEnabled" -}}
{{- if and .Values.coder.enabled .Values.coder.oidc.enabled .Values.web.enabled .Values.coder.coder.ingress.enable .Values.coder.coder.ingress.host -}}
true
{{- end -}}
{{- end -}}

{{/* Coder's public URL, CODER_ACCESS_URL from coder.coder.env (forgejo-coder-validations requires it). */}}
{{- define "pawtograder.coder.url" -}}
{{- $url := "" -}}
{{- range .Values.coder.coder.env }}{{ if eq .name "CODER_ACCESS_URL" }}{{ $url = .value | default "" }}{{ end }}{{ end -}}
{{- trimSuffix "/" $url -}}
{{- end -}}

{{- define "pawtograder.forgejo.servicePort" -}}
{{- dig "service" "http" "port" 3000 .Values.forgejo -}}
{{- end -}}

{{/* The subchart defaults HTTP_PORT to the Service port; NetworkPolicy matches the pod's. */}}
{{- define "pawtograder.forgejo.containerPort" -}}
{{- dig "gitea" "config" "server" "HTTP_PORT" (include "pawtograder.forgejo.servicePort" . | int) .Values.forgejo -}}
{{- end -}}

{{- define "pawtograder.forgejo.http" -}}
{{- printf "%s-forgejo-http" .Release.Name -}}
{{- end -}}

{{- define "pawtograder.forgejo.adminSecret" -}}
{{- .Values.forgejo.gitea.admin.existingSecret | default (printf "%s-forgejo-admin" .Release.Name) -}}
{{- end -}}

{{/* Forgejo's Service as the release's own pods reach it. */}}
{{- define "pawtograder.forgejo.internalHost" -}}
{{- printf "%s:%v" (include "pawtograder.forgejo.http" .) (include "pawtograder.forgejo.servicePort" .) -}}
{{- end -}}

{{/* The Secret with the git worker's Forgejo account. The edge functions read its username too. */}}
{{- define "pawtograder.forgejo.gitWorkerSecret" -}}
{{- .Values.handoutSyncWorker.secretSources.forgejo | default .Values.secrets.names.edgeFunctions -}}
{{- end -}}

{{/* Not `default`: it would read 0 as unset. */}}
{{- define "pawtograder.forgejo.authSourceId" -}}
{{- $id := .Values.forgejo.authSourceId -}}
{{- if not (kindIs "invalid" $id) -}}{{- toString $id -}}{{- end -}}
{{- end -}}

{{- define "pawtograder.forgejo.webhookAllowedHostList" -}}
{{- $apiHost := include "pawtograder.api.url" . | trimPrefix "https://" -}}
{{- $hosts := concat (.Values.forgejo.webhookAllowedHosts | default list) (list $apiHost) -}}
{{- join "," (uniq $hosts) -}}
{{- end -}}

{{- define "pawtograder.appDatabase.host" -}}
{{- if eq (index .ctx.Values .app).database "pawtograder" -}}
{{- include "pawtograder.postgres.host" .ctx -}}
{{- else -}}
{{- printf "%s-%s-db" .ctx.Release.Name .app -}}
{{- end -}}
{{- end -}}

{{- define "pawtograder.appDatabase.port" -}}
{{- if eq (index .ctx.Values .app).database "pawtograder" -}}
{{- .ctx.Values.postgres.service.port -}}
{{- else -}}
{{- dig "service" "port" 5432 (index .ctx.Values (printf "%s-db" .app)) -}}
{{- end -}}
{{- end -}}

{{- define "pawtograder.appDatabase.endpoint" -}}
{{- printf "%s:%v" (include "pawtograder.appDatabase.host" .) (include "pawtograder.appDatabase.port" .) -}}
{{- end -}}

{{- define "pawtograder.appDatabase.superuser" -}}
{{- ternary "supabase_admin" "postgres" (eq (index .ctx.Values .app).database "pawtograder") -}}
{{- end -}}

{{- define "pawtograder.appDatabase.superuserSecret" -}}
{{- if eq (index .ctx.Values .app).database "pawtograder" -}}
{{- .ctx.Values.secrets.names.postgres -}}
{{- else -}}
{{- dig "settings" "existingSecret" (printf "%s-%s-db-superuser" .ctx.Release.Name .app) (index .ctx.Values (printf "%s-db" .app)) -}}
{{- end -}}
{{- end -}}

{{- define "pawtograder.appDatabase.superuserSecretKey" -}}
{{- if eq (index .ctx.Values .app).database "pawtograder" -}}
POSTGRES_PASSWORD
{{- else -}}
{{- (((index .ctx.Values (printf "%s-db" .app)).settings | default dict).superuserPassword | default dict).secretKey | default "POSTGRES_PASSWORD" -}}
{{- end -}}
{{- end -}}

{{/*
Maintenance posture (maintenance.active): the replica count a WRITER tier
renders. 0 while the posture is on, the caller's own count otherwise.

"Writer" means exactly the set scripts/maintenance.sh scales to 0 in `down`:
STABLE_WRITERS (functions web rest auth storage realtime) plus every channel
Deployment (web-<channel>, functions-<channel>). Nothing else takes this helper.
The metrics-leader Deployment, kong, supavisor, imgproxy and the Postgres
StatefulSets are not in the script's set, so they are not in the chart's either.
The posture has to render the state `down` leaves behind, no more and no less:
where the release and the live object disagree, the next apply either reverts
the live value (client-side 3-way merge) or refuses on a field kubectl owns
(server-side apply), and in a maintenance window both are outages.

Off, it prints `.replicas` through the same `{{ }}` action the templates used
before this helper existed, so a default render is byte-identical
(render-guardrails.sh asserts it).

Usage: replicas: {{ include "pawtograder.maintenance.writerReplicas" (dict "ctx" . "replicas" .Values.rest.replicas) }}
*/}}
{{- define "pawtograder.maintenance.writerReplicas" -}}
{{- if .ctx.Values.maintenance.active -}}
0
{{- else -}}
{{ .replicas }}
{{- end -}}
{{- end -}}

{{- define "pawtograder.postgres.replica.host" -}}
{{- include "pawtograder.componentName" (dict "ctx" . "component" "postgres-replica") -}}
{{- end -}}

{{/*
WAL-G environment (the WALG_ and AWS_ vars). Shared verbatim by the primary
container (runs archive_command), the base-backup sidecar, and the replica (restore_command
fallback), so wal-g behaves identically wherever it runs. Call with the root
context and nindent (see the postgres StatefulSet for a call site). S3
credentials come from secrets.names.s3 (the same secret backup.yaml uses).
*/}}
{{- define "pawtograder.walg.env" -}}
- name: WALG_S3_PREFIX
  value: {{ required "postgres.walg.s3Prefix is required when postgres.walg.enabled=true" .Values.postgres.walg.s3Prefix | quote }}
- name: WALG_COMPRESSION_METHOD
  value: {{ .Values.postgres.walg.compressionMethod | default "zstd" | quote }}
- name: AWS_REGION
  value: {{ .Values.postgres.walg.region | default "us-east-1" | quote }}
{{- if .Values.postgres.walg.s3Endpoint }}
- name: AWS_ENDPOINT
  value: {{ .Values.postgres.walg.s3Endpoint | quote }}
{{- end }}
- name: AWS_S3_FORCE_PATH_STYLE
  # `dig` (not `| default true`): sprig's `default` treats a boolean false as
  # empty and would force "true", making forcePathStyle: false impossible to
  # set. `dig` returns the actual value when the key is present — including
  # false — and only falls back to true when the key is absent.
  value: {{ dig "forcePathStyle" true .Values.postgres.walg | quote }}
- name: AWS_ACCESS_KEY_ID
  valueFrom:
    secretKeyRef:
      name: {{ .Values.secrets.names.s3 }}
      key: AWS_ACCESS_KEY_ID
- name: AWS_SECRET_ACCESS_KEY
  valueFrom:
    secretKeyRef:
      name: {{ .Values.secrets.names.s3 }}
      key: AWS_SECRET_ACCESS_KEY
{{- end -}}

{{/*
Full backups the walg-retention CronJob keeps: postgres.walg.retention.keepBackups.
Refuses anything below 1, which `wal-g delete retain` would take as "delete
every backup". No `| default`: sprig treats 0 as empty, so an explicit 0 would
quietly become the default instead of failing.
*/}}
{{- define "pawtograder.walg.retentionKeep" -}}
{{- $raw := .Values.postgres.walg.retention.keepBackups -}}
{{- /* Whole-number syntax before `int`, which would truncate 4.9 to 4, turn
     `true` into 1, and read "010" as octal 8, each then passing the >= 1
     check with a count nobody wrote. So no leading zero (which also rules out
     0). A YAML 4 arrives as a float64 and renders "4", so it still matches. */ -}}
{{- if not (regexMatch "^[1-9][0-9]*$" (toString $raw)) -}}
{{- fail (printf "postgres.walg.retention.keepBackups must be an integer >= 1 (got %v) — a fraction or boolean would be truncated to a count nobody set, and `wal-g delete retain FULL 0` deletes every base backup and all WAL." $raw) -}}
{{- end -}}
{{- $keep := int $raw -}}
{{- if lt $keep 1 -}}
{{- fail (printf "postgres.walg.retention.keepBackups must be an integer >= 1 (got %v) — `wal-g delete retain FULL 0` deletes every base backup and all WAL." $raw) -}}
{{- end -}}
{{- $keep -}}
{{- end -}}

{{/*
Postgres connection URL — pointed at supavisor by default. Components that
need the unpooled connection use pawtograder.postgres.directUrl.
*/}}
{{- define "pawtograder.postgres.url" -}}
{{- printf "postgres://postgres:$(POSTGRES_PASSWORD)@%s:%d/%s" (include "pawtograder.supavisor.host" .) (.Values.supavisor.service.port | int) .Values.postgres.database -}}
{{- end -}}

{{- define "pawtograder.postgres.directUrl" -}}
{{- printf "postgres://postgres:$(POSTGRES_PASSWORD)@%s:%d/%s" (include "pawtograder.postgres.host" .) (.Values.postgres.service.port | int) .Values.postgres.database -}}
{{- end -}}

{{/*
Image pull secrets.
*/}}
{{- define "pawtograder.imagePullSecrets" -}}
{{- with .Values.global.imagePullSecrets }}
imagePullSecrets:
{{- toYaml . | nindent 2 }}
{{- end -}}
{{- end -}}

{{/*
Pod-level securityContext. A component that defines its own
`podSecurityContext` key wins outright (set it to {} to opt a component out
entirely — postgres-style images whose entrypoints need more than the
default allows). Otherwise global.podSecurityContext applies.
Usage: {{ include "pawtograder.podSecurityContext" (dict "ctx" . "component" .Values.web) | nindent 6 }}
*/}}
{{- define "pawtograder.podSecurityContext" -}}
{{- $sc := .ctx.Values.global.podSecurityContext -}}
{{- if hasKey .component "podSecurityContext" -}}
{{- $sc = .component.podSecurityContext -}}
{{- end -}}
{{- with $sc }}
securityContext:
  {{- toYaml . | nindent 2 }}
{{- end -}}
{{- end -}}

{{/*
Container-level securityContext, same precedence rules as
pawtograder.podSecurityContext. Applied to main containers only — init
containers and hook Jobs that legitimately need root (apk/apt installs,
postgres entrypoint chown/su) are left alone.
Usage: {{ include "pawtograder.containerSecurityContext" (dict "ctx" . "component" .Values.web) | nindent 10 }}
*/}}
{{- define "pawtograder.containerSecurityContext" -}}
{{- $sc := .ctx.Values.global.containerSecurityContext -}}
{{- if hasKey .component "containerSecurityContext" -}}
{{- $sc = .component.containerSecurityContext -}}
{{- end -}}
{{- with $sc }}
securityContext:
  {{- toYaml . | nindent 2 }}
{{- end -}}
{{- end -}}

{{/*
priorityClassName — component override, else global.
Usage: {{ include "pawtograder.priorityClassName" (dict "ctx" . "component" .Values.web) | nindent 6 }}
*/}}
{{- define "pawtograder.priorityClassName" -}}
{{- $p := default .ctx.Values.global.priorityClassName .component.priorityClassName -}}
{{- with $p }}
priorityClassName: {{ . }}
{{- end -}}
{{- end -}}

{{/*
Pod affinity block. Per-component / global affinity (if set) wins — the
user opted into custom placement explicitly. Otherwise emit a soft
podAntiAffinity spreading the component's pods across nodes when its
`spreadAcrossNodes` value is true (no effect on single-node tiers).
Generalizes the pattern realtime.yaml pioneered.
Usage: {{ include "pawtograder.componentAffinity" (dict "ctx" . "component" .Values.web "name" "web") | nindent 6 }}
*/}}
{{- define "pawtograder.componentAffinity" -}}
{{- $userAffinity := include "pawtograder.affinity" (dict "ctx" .ctx "component" .component) -}}
{{- if $userAffinity }}
affinity:
  {{- $userAffinity | nindent 2 }}
{{- else if .component.spreadAcrossNodes }}
affinity:
  podAntiAffinity:
    preferredDuringSchedulingIgnoredDuringExecution:
      - weight: 100
        podAffinityTerm:
          topologyKey: kubernetes.io/hostname
          labelSelector:
            matchLabels:
              {{- include "pawtograder.componentSelectorLabels" (dict "ctx" .ctx "component" .name) | nindent 14 }}
{{- end -}}
{{- end -}}

{{/*
preStop drain hook: sleep so the kubelet's endpoint removal propagates to
kube-proxy/ingress before the process gets SIGTERM, instead of dropping
in-flight requests. Rendered only when the component sets a non-zero
preStopSleepSeconds (images without /bin/sh must keep it 0).
Usage: {{ include "pawtograder.preStop" (dict "component" .Values.web) | nindent 10 }}
*/}}
{{- define "pawtograder.preStop" -}}
{{- with .component.preStopSleepSeconds }}
lifecycle:
  preStop:
    exec:
      command: ["/bin/sh", "-c", "sleep {{ . }}"]
{{- end -}}
{{- end -}}

{{/*
Deployment rollout strategy from the component's updateStrategy value.
Usage: {{ include "pawtograder.deploymentStrategy" (dict "component" .Values.web) | nindent 2 }}
*/}}
{{- define "pawtograder.deploymentStrategy" -}}
{{- with .component.updateStrategy }}
strategy:
  {{- toYaml . | nindent 2 }}
{{- end }}
{{- /* Deployment progress deadline. Default 1200s, not the k8s default 600s:
     a chart-version bump rolls the postgres StatefulSet (its pod template
     checksums postgres-config.yaml, whose labels carry the chart version), and
     dependent tiers wait on postgres to come back — which on slow (NFS) storage
     can exceed 600s and make `helm --wait` report a false failure even though
     the rollout converges seconds later. Per-component overridable. */}}
progressDeadlineSeconds: {{ .component.progressDeadlineSeconds | default 1200 }}
{{- end -}}

{{/*
github-async-worker org-leased WALL-CLOCK RUN BUDGET (env
GITHUB_ASYNC_WORKER_ORG_SLOT_RUN_BUDGET_SECONDS, values
edgeFunctions.githubAsyncWorker.orgSlotRunBudgetSeconds).

Two helpers, defined once and used by BOTH _edge-functions-workload.tpl (which
renders the env entry) and validations.yaml (which refuses an incoherent
combination), so the value that is checked is literally the string that is
rendered. A separate copy of this arithmetic in each file is how a chart starts
validating one number and shipping another.

runBudgetRaw — the configured value as a trimmed STRING, "" when unset.
"" is the shipped default and means "let the worker derive it". `null` (an
explicit --set x=null, or a values file that blanks the key) is also "", because
a null IS an absence. 0 is NOT: it is returned as "0" so the validation below can
refuse it by name instead of it disappearing into the unset case — which is what
`default ""` would have done, 0 being falsey in a template.
*/}}
{{- define "pawtograder.asyncWorker.runBudgetRaw" -}}
{{- $v := .Values.edgeFunctions.githubAsyncWorker.orgSlotRunBudgetSeconds -}}
{{- if kindIs "invalid" $v -}}{{- else -}}{{- $v | toString | trim -}}{{- end -}}
{{- end -}}

{{/*
runBudgetCeiling — the budget's ceiling AND the worker's default for it, in
seconds, DERIVED from the isolate lifetime:

  max(120, worker.timeoutMs/1000 - 120 - 30)

which is 250 at the shipped 400000 and 330 at the 480000 production runs. It
mirrors orgSlotRunBudgetCeilingSeconds() in
supabase/functions/_shared/asyncWorkerTuning.ts, including the integer
truncation of the millisecond value (`Math.floor(ms / 1000)` there, `div` here).
The two terms are constants in that file and not knobs of their own:
PER_MESSAGE_VT_BUDGET_SECONDS (120) is the drain-out reserve one in-flight
message is modelled at, ORG_SLOT_RUN_BUDGET_MARGIN_SECONDS (30) is slack before
the runtime's kill. The Math.max floor is why a too-short isolate yields 120 and
not a negative number; the worker reports that degenerate case as an invariant.

Because the ceiling moves with worker.timeoutMs, a validation that hardcoded 330
(or 250) would be wrong for every deployment that is not the one it was written
on — production and the chart default already disagree.
*/}}
{{- define "pawtograder.asyncWorker.runBudgetCeiling" -}}
{{- max 120 (sub (div (.Values.edgeFunctions.worker.timeoutMs | int) 1000) 150) -}}
{{- end -}}

{{- define "pawtograder.cilium.portsExcept" -}}
{{- $from := 1 }}
{{- $sorted := list }}
{{- range $p := . }}{{ $sorted = append $sorted (printf "%05d" (int $p)) }}{{ end }}
{{- range $s := sortAlpha $sorted }}
{{- $p := atoi (regexReplaceAll "^0+" $s "") }}
{{- if lt $from $p }}
- { port: {{ $from | quote }}, endPort: {{ sub $p 1 }}, protocol: TCP }
{{- end }}
{{- $from = add1 $p }}
{{- end }}
{{- if le $from 65535 }}
- { port: {{ $from | quote }}, endPort: 65535, protocol: TCP }
{{- end }}
- { port: "1", endPort: 65535, protocol: UDP }
{{- end -}}

{{/*
Convert a Kubernetes quantity (1Gi / 1.5Gi / 512Mi / 65536Ki / plain bytes) to
a byte count.

Used to keep a /dev/shm sizeLimit and the monitoring that watches it derived
from ONE value: postgres.shm.sizeLimit sets the emptyDir, and the same number
becomes limit_bytes in the postgres_exporter query and the denominator of
PawtograderPostgresSharedMemoryHigh. Raising the volume therefore moves the
alert threshold with it, instead of leaving a rule that still compares against
the old ceiling.

Fractions are supported deliberately. An earlier version rejected them, which
turned a perfectly valid Kubernetes quantity into a LATENT render failure:
monitoring.enabled defaults to false, so `sizeLimit: 1.5Gi` rendered fine and
then broke the next upgrade that switched monitoring on, in a template the
operator had not touched. Accepting what Kubernetes accepts removes the trap
rather than relocating it. (Raised in review on #1021.)

validations.yaml calls this for every enabled shm volume so a malformed value
fails at render time regardless of whether monitoring is on.
*/}}
{{- define "pawtograder.quantityToBytes" -}}
{{- $v := . | toString | trim -}}
{{- $mult := 1 -}}
{{- $n := $v -}}
{{- if hasSuffix "Gi" $v -}}
{{- $mult = 1073741824 -}}{{- $n = trimSuffix "Gi" $v -}}
{{- else if hasSuffix "Mi" $v -}}
{{- $mult = 1048576 -}}{{- $n = trimSuffix "Mi" $v -}}
{{- else if hasSuffix "Ki" $v -}}
{{- $mult = 1024 -}}{{- $n = trimSuffix "Ki" $v -}}
{{- end -}}
{{- /*
  Exponent notation is accepted because Helm PRODUCES it. A bare number in a
  values file -- `sizeLimit: 1073741824`, the plain-byte form this helper
  advertises -- is parsed as a float and `toString` renders it
  "1.073741824e+09". Rejecting that broke every render, not just the monitoring
  path, once validations.yaml started calling this unconditionally.
  (Raised in review on #1021.)
*/ -}}
{{- if not (regexMatch "^[0-9]+(\\.[0-9]+)?([eE][+-]?[0-9]+)?$" $n) -}}
{{- fail (printf "pawtograder.quantityToBytes: unsupported quantity %q (want Gi/Mi/Ki or plain bytes, e.g. 1Gi, 1.5Gi, 512Mi)" $v) -}}
{{- end -}}
{{- $bytes := int64 (ceil (mulf (float64 $n) $mult)) -}}
{{- /*
  ceil, not truncate: Kubernetes rounds a positive fractional quantity UP to
  the nearest byte (resource.Quantity.Value), so truncating would disagree with
  the ceiling the kubelet actually enforces. Immaterial at realistic sizes --
  1.1Gi differs by one byte -- but a sub-byte value like `0.1` truncates to
  ZERO, and limit_bytes=0 makes the alert's used/limit division +Inf, which
  fires instantly and permanently. The positivity check below closes the rest
  of that class (an explicit 0, or a value small enough to round to nothing),
  since every consumer of this helper divides by the result.
  (Raised in review on #1021.)
*/ -}}
{{- if le (int64 $bytes) (int64 0) -}}
{{- fail (printf "pawtograder.quantityToBytes: %q resolves to %d bytes; a /dev/shm sizeLimit must be positive (the monitoring divides by it)" $v $bytes) -}}
{{- end -}}
{{- $bytes -}}
{{- end -}}

{{/* Check IPv4 overlap by comparing each pair at its shorter prefix. For IPv6,
     accept only ranges wholly inside the global unicast block, 2000::/3. */}}
{{- define "pawtograder.forgejo.webhookCidrAllowed" -}}
{{- $parts := splitList "/" . -}}
{{- if and (eq (len $parts) 2) (regexMatch "^(0|[1-9][0-9]{0,2})$" (last $parts)) -}}
  {{- $address := first $parts -}}
  {{- $prefix := atoi (last $parts) -}}
  {{- if and (ge $prefix 3) (le $prefix 128) (regexMatch "(?i)^[23][0-9a-f]{3}:[0-9a-f:]*$" $address) -}}
    true
  {{- else if and (le $prefix 32) (regexMatch "^((0|[1-9][0-9]{0,2})[.]){3}(0|[1-9][0-9]{0,2})$" $address) -}}
    {{- $number := 0 -}}
    {{- $allowed := true -}}
    {{- range (splitList "." $address) -}}
      {{- $octet := atoi . -}}
      {{- if gt $octet 255 -}}{{- $allowed = false -}}{{- end -}}
      {{- $number = add (mul $number 256) $octet -}}
    {{- end -}}
    {{- range (list "0.0.0.0/8" "10.0.0.0/8" "100.64.0.0/10" "127.0.0.0/8"
      "169.254.0.0/16" "172.16.0.0/12" "192.168.0.0/16" "224.0.0.0/3") -}}
      {{- $network := splitList "/" . -}}
      {{- $networkNumber := 0 -}}
      {{- range (splitList "." (first $network)) -}}
        {{- $networkNumber = add (mul $networkNumber 256) (atoi .) -}}
      {{- end -}}
      {{- $blockSize := 1 -}}
      {{- range until (int (sub 32 (min $prefix (atoi (last $network))))) -}}
        {{- $blockSize = mul $blockSize 2 -}}
      {{- end -}}
      {{- if eq (div $number $blockSize) (div $networkNumber $blockSize) -}}
        {{- $allowed = false -}}
      {{- end -}}
    {{- end -}}
    {{- if $allowed -}}true{{- end -}}
  {{- end -}}
{{- end -}}
{{- end -}}

{{/*
Effective handoutSyncWorkUsageRatio after applying the 0.85 default when unset.
Preserves an explicit "0" so validations.yaml can still reject it. An empty
string is refused by validations.yaml (#1025); the "" branch below only keeps
this helper safe to call on its own.
*/}}
{{- define "pawtograder.handoutSyncWorkUsageRatio" -}}
{{- $v := index .Values.monitoring.prometheusRules "handoutSyncWorkUsageRatio" -}}
{{- if or (kindIs "invalid" $v) (eq (toString $v) "") -}}0.85{{- else -}}{{ $v }}{{- end -}}
{{- end -}}
