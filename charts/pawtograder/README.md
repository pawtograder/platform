# pawtograder Helm chart

Self-hosted [pawtograder](https://pawtograder.net) — bundles the Next.js web
app together with the Supabase services it depends on:

| Component     | Image                                                    | Default replicas |
| ------------- | -------------------------------------------------------- | ---------------- |
| postgres      | `supabase/postgres:17`                                   | 1 (StatefulSet)  |
| supavisor     | `supabase/supavisor`                                     | 2                |
| gotrue (auth) | `supabase/gotrue`                                        | 2                |
| postgrest     | `postgrest/postgrest`                                    | 2                |
| realtime      | `supabase/realtime` (clustered)                          | 3 (StatefulSet)  |
| storage-api   | `supabase/storage-api`                                   | 2                |
| imgproxy      | `darthsim/imgproxy`                                      | 1                |
| postgres-meta | `supabase/postgres-meta`                                 | 1                |
| studio        | `supabase/studio`                                        | 1                |
| edge-runtime  | `ghcr.io/pawtograder/edge-functions` (built per release) | 2                |
| kong          | `kong:3`                                                 | 2                |
| web (Next.js) | `ghcr.io/pawtograder/web` (built per release)            | 2                |

The chart is environment-agnostic. Cluster-specific concerns (ingress class,
storage class, node selectors, secret backend) come from a values overlay you
maintain alongside your deployment.

## Quick start (kind / single-node)

The chart needs ~15 secret values in the `pawtograder-jwt` Secret —
HS256 JWT secret, anon + service-role tokens, asymmetric JWK sets,
realtime encryption key, pg-meta crypto key, pgsodium root key, plus
supavisor's four distinct secrets when supavisor is enabled. Trying to
hand-craft these via `--set` flags is error-prone. Use the helper:

```sh
# 1. Generate the full JWT bundle into a .env file
npx tsx scripts/GenerateJwtKeys.ts --env > .secrets/pawtograder-jwt.env

# 2. Create the Secret from that file (along with the postgres + S3
#    Secrets you provision however you like).
kubectl create namespace pawtograder
kubectl -n pawtograder create secret generic pawtograder-jwt \
  --from-env-file=.secrets/pawtograder-jwt.env
kubectl -n pawtograder create secret generic pawtograder-postgres \
  --from-literal=POSTGRES_PASSWORD=$(openssl rand -base64 32) \
  --from-literal=PAWTOGRADER_PASSWORD=$(openssl rand -base64 32)
kubectl -n pawtograder create secret generic pawtograder-s3 \
  --from-literal=AWS_ACCESS_KEY_ID=$S3_KEY \
  --from-literal=AWS_SECRET_ACCESS_KEY=$S3_SECRET

# 3. Install with secrets.create=false (default) — the chart reads the
#    pre-existing Secrets above.
helm install pawtograder oci://ghcr.io/pawtograder/charts/pawtograder \
  --version 0.1.0 \
  --namespace pawtograder \
  --set global.hostname=pawtograder.example.com \
  --set ingress.className=nginx \
  --set postgres.persistence.storageClass=local-path \
  --set storage.backend=s3 \
  --set storage.s3.endpoint=https://s3.example.com \
  --set storage.s3.bucket=pawtograder
```

For ephemeral previews you can flip the chart's in-cluster autogenerate
path on with `--set secrets.autogenerate=true` — a pre-install hook
mints the JWT bundle + postgres passwords + e2e tokens inside the
cluster. See `secrets-bootstrap-script.yaml` for what gets generated.
Never use autogenerate in production: keys aren't recoverable, and
upgrades that recreate the namespace lose them.

`--set secrets.create=true` plus inline `--set secrets.values.*` flags
is also supported for evaluation but expects you to hand-feed all ~15
JWT bundle values; production deployments should provision Secrets
out-of-band (External Secrets Operator, sealed-secrets, SOPS-encrypted
manifests) as shown above.

## Deploying staging

`charts/pawtograder/examples/values-staging.yaml` is the canonical
long-lived deployment overlay (durable Postgres, HA-ish stateless tier,
S3 backups, ExternalSecrets out of OpenBao). It assumes:

- A dedicated `tier: prod-staging` node pool with a matching `NoSchedule`
  taint.
- An ingress controller answering on `nginx` ingressClass with
  cert-manager wired to `letsencrypt-prod`.
- DNS records for `staging.pawtograder.net`,
  `api.staging.pawtograder.net`, and `studio.staging.pawtograder.net`
  pointing at the ingress LB.
- S3 buckets `pawtograder-staging-backups` and
  `pawtograder-staging-storage` on `s3.talos.ripley.cloud`.

### One-time: provision OpenBao + ExternalSecrets

Populate the bundles the chart's ExternalSecrets read from
(`kv/apps/pawtograder-staging/*`):

```sh
# JWT bundle (all ~15 supabase-internal tokens / keys). `bao kv put @file`
# expects JSON, so convert the dotenv output through jq first.
npx tsx scripts/GenerateJwtKeys.ts --env > /tmp/pawtograder-staging-jwt.env
jq -Rn '[inputs
  | select(test("^[^#=]+="))
  | capture("^(?<key>[^=]+)=(?<value>.*)$")
] | from_entries' /tmp/pawtograder-staging-jwt.env \
  | bao kv put kv/apps/pawtograder-staging/jwt -
rm /tmp/pawtograder-staging-jwt.env

# App integration bundles. Each command prompts for the values it expects,
# or reads from a --env-file. See the script's --list output.
scripts/setup-openbao-edge-functions.sh --bundle github-app --env staging
scripts/setup-openbao-edge-functions.sh --bundle discord    --env staging
scripts/setup-openbao-edge-functions.sh --bundle canvas     --env staging
scripts/setup-openbao-edge-functions.sh --bundle llm        --env staging
scripts/setup-openbao-edge-functions.sh --bundle sentry     --env staging
scripts/setup-openbao-edge-functions.sh --bundle e2e        --env staging

# SMTP for GoTrue mail (signup confirm / magic link / recovery). All creds,
# including SMTP_ADMIN_EMAIL (the From: address), live in this bundle —
# nothing baked into chart values. SMTP_PASS, not SMTP_PASSWORD.
bao kv put kv/apps/pawtograder-staging/smtp \
  SMTP_HOST='<smtp-host>' \
  SMTP_PORT='587' \
  SMTP_USER='<smtp-username>' \
  SMTP_PASS='<smtp-password>' \
  SMTP_ADMIN_EMAIL='noreply@staging.pawtograder.net'

# Postgres + S3 + Studio basic-auth Secrets (chart doesn't manage these)
kubectl -n pawtograder-staging create secret generic pawtograder-postgres \
  --from-literal=POSTGRES_PASSWORD=$(openssl rand -base64 32) \
  --from-literal=PAWTOGRADER_PASSWORD=$(openssl rand -base64 32)
kubectl -n pawtograder-staging create secret generic pawtograder-s3 \
  --from-literal=AWS_ACCESS_KEY_ID=$S3_KEY \
  --from-literal=AWS_SECRET_ACCESS_KEY=$S3_SECRET
htpasswd -nbB admin "$STUDIO_PASS" | kubectl -n pawtograder-staging \
  create secret generic pawtograder-studio-auth --from-file=auth=/dev/stdin
```

OAuth provider credentials (GitHub, Microsoft/Azure) ride in the
`pawtograder-web` bundle — `GITHUB_OAUTH_CLIENT_ID` /
`GITHUB_OAUTH_CLIENT_SECRET`, `AZURE_OAUTH_CLIENT_ID` /
`AZURE_OAUTH_CLIENT_SECRET`. Use `bao kv patch kv/apps/pawtograder-staging/web …`
to add them without clobbering the rest of that bundle, then flip
`auth.external.<provider>.enabled: true` in the values overlay.

Apply the ExternalSecret manifests in the namespace so ESO syncs each
OpenBao bundle into the matching K8s Secret name.

### Deploy or redeploy

```sh
scripts/redeploy-staging.sh
```

That script uninstalls any existing release, drops the Postgres PVC
(staging data is disposable), waits for the namespace to settle, then
runs `helm upgrade --install` with the values file above. Re-run any
time you want a clean slate — it's idempotent on a missing release.

## Required Secrets when `secrets.create=false`

| Secret name (default)        | Required keys                                                                                                                                                                                                                                                |
| ---------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `pawtograder-postgres`       | `POSTGRES_PASSWORD`, `PAWTOGRADER_PASSWORD`                                                                                                                                                                                                                  |
| `pawtograder-jwt`            | `JWT_SECRET`, `ANON_KEY`, `SERVICE_ROLE_KEY`, `JWT_PRIVATE_JWKS`, `JWT_PUBLIC_JWKS`, `JWT_REALTIME_JWKS`, `JWT_SIGNING_JWK` + `MCP_JWT_SECRET` (MCP/CLI only), `REALTIME_ENC_KEY`, `PG_META_CRYPTO_KEY`, `PGSODIUM_ROOT_KEY` (+ `SUPAVISOR_SECRET_KEY_BASE`, `SUPAVISOR_VAULT_ENC_KEY`, `SUPAVISOR_API_JWT_SECRET`, `SUPAVISOR_METRICS_JWT_SECRET` if `supavisor.enabled=true`) |
| `pawtograder-smtp`           | `SMTP_HOST`, `SMTP_PORT`, `SMTP_USER`, `SMTP_PASS`, `SMTP_ADMIN_EMAIL` (if `auth.smtp.enabled=true`; also mount into `edgeFunctions.envFromSecrets` to enable notification email)                                                                                                                                                          |
| `pawtograder-s3`             | `AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY` (if S3 storage)                                                                                                                                                                                                 |
| `pawtograder-web`            | Optional. Mounted via envFrom into the web pod. Use this for GitHub App, Discord, Canvas, LLM credentials, etc.                                                                                                                                              |
| `pawtograder-edge-functions` | Optional. Same idea, mounted into the edge-runtime pod.                                                                                                                                                                                                      |

The full set of keys consumed from `pawtograder-jwt`:

- `JWT_SECRET` — HS256 secret used by GoTrue, PostgREST, Realtime, Kong, the
  edge runtime, and the bootstrap superuser's `app.jwt_secret` GUC. **Size
  at ≥ 48 raw bytes (≥ 64 base64 chars).** HS256 itself only needs ≥ 32
  bytes, but realtime also reuses this value as Phoenix's `secret_key_base`
  (via `realtime.yaml`), which `Plug.Crypto` requires to be ≥ 64 bytes.
  The autogenerate path uses `randomBytes(48).toString("base64")` for
  exactly this reason; the Quick-start shows `openssl rand -base64 48`.
  If you set this below 64 chars, GoTrue/PostgREST/Kong/edge run fine but
  realtime crash-loops with "secret_key_base is too short."
- `ANON_KEY`, `SERVICE_ROLE_KEY` — long-lived HS256 JWTs (`role=anon` and
  `role=service_role`) signed with `JWT_SECRET`.
- `JWT_PRIVATE_JWKS` — JSON array of private JWKs for asymmetric session
  signing (consumed by GoTrue as `GOTRUE_JWT_KEYS`).
- `JWT_PUBLIC_JWKS` — JWK Set object `{"keys":[…]}` of public material for
  PostgREST / storage-api verification.
- `JWT_REALTIME_JWKS` — EC-only JWK Set (Joken can't accept `oct` JWK maps);
  Realtime falls back to `JWT_SECRET` for HS256 verification.
- `JWT_SIGNING_JWK` — **required for MCP and the CLI** (together with
  `MCP_JWT_SECRET`, below), optional otherwise. The
  single EC private JWK (a bare JWK object, *not* a set) that
  `_shared/MCPAuth.ts` signs short-lived per-user RLS JWTs with, using ES256. It
  must be the **same EC entry that appears in `JWT_PRIVATE_JWKS`** — its public
  half has to be in `JWT_PUBLIC_JWKS` or PostgREST rejects every token minted
  with it.

  The edge-functions container receives it as `JWT_SECRET`, which is confusing
  but deliberate: that is the env var MCPAuth reads, and it is the *only*
  consumer of `JWT_SECRET` inside the edge runtime. It is **not** the HS256
  shared secret the rest of the stack uses — pointing it there is why MCP and
  the CLI did not work on self-hosted installs before this key existed.

  Where it comes from, by install type:

  - **`secrets.autogenerate=true`** — handled for you, including on upgrade, where
    the bootstrap Job extracts the key from the `JWT_PRIVATE_JWKS` already in the
    namespace rather than generating a new one.
  - **`secrets.create=true`** — set `secrets.values.jwt.signingJwk`.
    `GenerateJwtKeys.ts --helm-values` emits it.
  - **ESO / OpenBao** — `GenerateJwtKeys.ts` emits `JWT_SIGNING_JWK` into the JWT
    bundle, and `examples/externalsecrets/pawtograder-jwt.yaml` maps it. A bundle
    provisioned *before* this key existed does not have it: add it to the OpenBao
    path with the extraction below, then force an ESO sync.
  - **SealedSecrets / hand-made Secrets** — add it yourself with the extraction
    below (`kubeseal --merge-into` adds one key without re-sealing the rest).

  Because the `secretKeyRef` is `optional: true`, until the key is present the
  edge tier runs normally and only MCP/CLI fail. Extract it from the JWKS you
  already have:

  ```bash
  kubectl -n <ns> get secret pawtograder-jwt \
    -o jsonpath='{.data.JWT_PRIVATE_JWKS}' | base64 -d \
    | jq -c '(if type=="array" then . else .keys end)
             | map(select(.kty=="EC" and .crv=="P-256" and .d)) | .[0]'
  ```

  Then add that JSON as `JWT_SIGNING_JWK` on the same Secret and restart the
  functions Deployment. Users authenticate the CLI against
  `https://api.<hostname>/functions/v1/cli` (with `apiOnSeparateHost`, the
  default) — the app shows the exact URL for your deployment in the **user menu →
  API Tokens**, alongside the MCP server URL for Claude Desktop.
- `MCP_JWT_SECRET` — **also required for MCP and the CLI**, optional otherwise.
  The HMAC secret (≥ 32 chars) that signs the long-lived `mcp_` API tokens
  themselves. `JWT_SIGNING_JWK` signs the short-lived per-user JWTs a token is
  exchanged for; this signs the token. MCP/CLI need both: with only the JWK,
  creating an API token fails with `MCP_JWT_SECRET must be set and at least 32
  characters`. It is a plain random string with no relationship to any other
  key, so unlike `JWT_SIGNING_JWK` there is nothing to extract — just generate
  one. Rotating it revokes every API token users have issued.

  - **`secrets.autogenerate=true`** — handled for you; the bootstrap Job
    backfills it into an existing `pawtograder-jwt` on upgrade.
  - **`secrets.create=true`** — set `secrets.values.jwt.mcpJwtSecret`
    (`GenerateJwtKeys.ts --helm-values` emits it).
  - **ESO / OpenBao** — `GenerateJwtKeys.ts` emits `MCP_JWT_SECRET` into the JWT
    bundle and `examples/externalsecrets/pawtograder-jwt.yaml` maps it. For a
    bundle provisioned earlier:
    `bao kv patch <path> MCP_JWT_SECRET="$(openssl rand -hex 32)"`, then force
    an ESO sync.
  - **SealedSecrets / hand-made Secrets** — add the key yourself.

  Restart the functions Deployment afterwards; the edge runtime reads it from
  `pawtograder-jwt` via an optional `secretKeyRef`, like `JWT_SIGNING_JWK`.
- `REALTIME_ENC_KEY` — AES-128 (exactly 16 bytes) for realtime tenant
  secret encryption.
- `PG_META_CRYPTO_KEY` — AES-256 (base64) shared between postgres-meta and
  Studio for encrypting saved DB connection strings.
- `PGSODIUM_ROOT_KEY` — 32-byte hex; mounted as a file into the postgres
  pod for `pgsodium` server-secret-key initialization.
- `SUPAVISOR_*` — distinct per-purpose secrets used only when supavisor is
  enabled (Phoenix endpoint key, Vault encryption, API JWT, metrics JWT —
  each has its own length / role requirement; do not reuse one value
  across all four).

`ANON_KEY` and `SERVICE_ROLE_KEY` are JWTs signed with `JWT_SECRET`. Generate
the entire bundle (private/public/realtime JWKs, anon + service-role tokens,
realtime/pg-meta/pgsodium keys, postgres passwords) using the helper script
in `scripts/GenerateJwtKeys.ts` (or any JWT library) with claims:

### Integration credentials via OpenBao + ESO

`pawtograder-web` carries Next.js / GoTrue runtime secrets (OAuth client
credentials, LTI, Discord webhook public keys, web-only LLM config).
`pawtograder-edge-functions` carries every external-integration secret the edge
runtime consumes — GitHub App, AWS Chime, Discord bot, Canvas, SIS, SMTP,
MCP/LLM, Upstash Redis, Sentry, and a `misc` catch-all. Two ways to provision
them:

1. **OpenBao + External Secrets Operator** (recommended for staging/prod).
   One operator step per integration ("bundle") per environment:

   ```sh
   # Web-app bundle (GoTrue OAuth, LTI, Discord public keys, etc.)
   scripts/setup-openbao-edge-functions.sh \
     --env production \
     --bundle web \
     --from-file .secrets/web-production.env

   # github-app bundle for edge functions
   scripts/setup-openbao-edge-functions.sh \
     --env preview \
     --bundle github-app \
     --from-file .secrets/github-app-preview.env

   # aws-chime bundle (only if you use Chime in this env)
   scripts/setup-openbao-edge-functions.sh \
     --env preview \
     --bundle aws-chime \
     --from-file .secrets/aws-chime-preview.env

   # list all bundles + their documented keys
   scripts/setup-openbao-edge-functions.sh --list
   ```

   `.env` files use the literal env-var names as keys (e.g.
   `GITHUB_APP_ID=…`, `DISCORD_BOT_TOKEN=…`). All keys are optional; the
   script warns about missing documented keys and about unknown keys
   (typically a typo or wrong `--bundle`). Multi-line values like the
   GitHub App PEM use a `_FILE` suffix:

   ```sh
   GITHUB_APP_ID=123456
   GITHUB_OAUTH_CLIENT_ID=Iv1.abc
   GITHUB_PRIVATE_KEY_STRING_FILE=/abs/path/to/private-key.pem
   ```

   Then enable in chart values, listing only the bundles you've populated:

   ```yaml
   secrets:
     externalSecret:
       enabled: true
       env: production
       webBundles:
         - web
       edgeFunctionsBundles:
         - github-app
         - aws-chime
   ```

   The chart renders one `ExternalSecret` per target Secret. Each has a
   `dataFrom: extract` entry per bundle. ESO syncs web bundles into
   `pawtograder-web` and edge bundles into `pawtograder-edge-functions` with
   `creationPolicy: Owner`. Adding a new env var to an existing bundle is
   "edit the script's `BUNDLE_KEYS`, rerun the script" — no chart change.

   When `externalSecret.enabled=true` the chart's stub-generation path
   (for E2E previews) is automatically suppressed so ESO is the
   unambiguous owner.

2. **Hand-provisioned Secrets** (sealed-secrets, `kubectl create`, etc.).
   Just make sure `pawtograder-web` and/or `pawtograder-edge-functions` exist in
   the release namespace with whichever env vars your deploy uses. The web and
   edge pods mount those Secrets by name; optional integrations tolerate missing
   keys until their feature path is used.

```json
{ "iss": "supabase", "ref": "pawtograder", "role": "anon",         "iat": <now>, "exp": <far-future> }
{ "iss": "supabase", "ref": "pawtograder", "role": "service_role", "iat": <now>, "exp": <far-future> }
```

The `web` and `edge-functions` images are built by the pawtograder release
pipeline and tagged with the chart's `appVersion`. Override `web.image.tag`
and `edgeFunctions.image.tag` to pin to a different release.

## Build-time vs runtime env vars (Next.js)

`NEXT_PUBLIC_*` vars are inlined into the client bundle at build time. The
chart cannot override them. Build the web image with build-args matching the
hostname and anon key you'll deploy with:

```sh
docker build \
  --build-arg NEXT_PUBLIC_PAWTOGRADER_WEB_URL=https://staging.pawtograder.net \
  --build-arg NEXT_PUBLIC_SUPABASE_URL=https://api.staging.pawtograder.net \
  --build-arg NEXT_PUBLIC_SUPABASE_ANON_KEY=$ANON_JWT \
  -t ghcr.io/pawtograder/web:$VERSION .
```

### Source map upload (optional)

Every web bundle carries injected debug IDs, but a stack trace in Sentry stays
minified until the matching source maps are uploaded. That upload is off unless
the build is given somewhere to send them:

```sh
docker build \
  --build-arg NEXT_PUBLIC_PAWTOGRADER_WEB_URL=https://staging.pawtograder.net \
  --build-arg NEXT_PUBLIC_SENTRY_DSN=$SENTRY_DSN \
  --build-arg SENTRY_URL=https://sentry.example.edu \
  --build-arg SENTRY_ORG=pawtograder \
  --build-arg SENTRY_PROJECT=pawtograder-web \
  --build-arg SENTRY_UPLOAD_ID=$(date +%s) \
  --secret id=sentry_auth_token,env=SENTRY_AUTH_TOKEN \
  -t ghcr.io/pawtograder/web:$VERSION .
```

- **`sentry_auth_token`** is a BuildKit secret, never a build-arg, so it stays out
  of the image layers and `docker history`. Create it in the Sentry UI (it needs
  `project:releases`).
- **`NEXT_PUBLIC_SENTRY_DSN`** is what enables the bundler plugin that does the
  upload, so it is required here even though it is otherwise about runtime error
  reporting. Without it there are no reported errors to symbolicate, so a token
  without a DSN is a misconfiguration and fails the build rather than reporting an
  upload that never happens.
- **`SENTRY_URL`** — your Sentry base URL. Required whenever the token is
  present: the bundler plugin reads a missing URL as sentry.io, so the build
  fails rather than shipping your source maps to a third party.
- **`SENTRY_ORG`** / **`SENTRY_PROJECT`** — the org and project slugs the maps
  and release belong to (default `pawtograder` / `pawtograder-web`).
- **`SENTRY_IS_BUGSINK=1`** — only if the target is still a Bugsink. It skips
  release create, finalize, and deploy, which Bugsink does not implement; Bugsink
  also ignores `SENTRY_ORG` and rejects an unknown `SENTRY_PROJECT`.
- **`SENTRY_UPLOAD_ID`** — cache key for the layer that performs the upload.
  BuildKit deliberately leaves secret *contents* out of the build cache, so
  without a value that changes per build, a layer built before the token existed
  can be replayed afterwards and upload nothing. Any changing non-secret value
  works; in CI use the run id plus the run attempt, since re-running a run keeps
  the same run id. The build refuses a token without one.

Pass none of these and the build behaves exactly as it did before: maps are
generated, debug IDs are injected, and the upload step is skipped with
`sentry: no auth token supplied, skipping source map upload` in the log.

## Deployment skinning / branding

Self-hosted deployments can re-brand the app — service name, tagline, logos, and
accent color — **without rebuilding the web image**. Unlike the `NEXT_PUBLIC_*`
build-time vars above, branding is delivered as **plain runtime env vars** that
the app reads server-side on every request (`lib/branding.ts`) and hands to the
client via a React context. The same published `ghcr.io/pawtograder/web` image
therefore renders whatever branding the chart injects.

Configure it under `web.branding`:

```yaml
web:
  branding:
    name: "PawtograderNext" # titles, headings, wordmarks
    description: "…" # <meta name="description">
    tagline: "…" # line under the wordmark on auth screens
    logoLight: "/Logo-Light.png" # bundled path OR absolute https:// URL
    logoDark: "/Logo-Dark.png" # bundled path OR absolute https:// URL
    favicon: "/favicon.svg" # browser-tab icon; bundled path OR https:// URL
    colorPalette: "teal" # accent: gray|red|orange|yellow|green|teal|blue|cyan|purple|pink
```

Any field left blank keeps its built-in Pawtograder default. The staging overlay
([`examples/values-staging.yaml`](./examples/values-staging.yaml)) uses this to
run staging as **PawtograderNext** with a teal accent.

### Logos & favicon: bake into the image (no asset hosting)

Custom logos and the favicon can be provided two ways:

- **Absolute `https://` URL** to an externally hosted asset — logos render with a
  plain `<img>` (no `next.config` image-host allow-listing needed), and the
  favicon is set via `<link rel="icon">`.
- **Baked into the image (recommended — avoids hosting mess).** Drop your files
  into the repo's [`public/branding/`](../../public/branding/) directory before
  `docker build`; everything under `public/` is copied into the web image and
  served at `/branding/*`. Then point the values at those paths:

  ```yaml
  web:
    branding:
      name: "TartanGrader"
      logoLight: "/branding/logo-light.png"
      logoDark: "/branding/logo-dark.png"
      favicon: "/branding/favicon.png"
      colorPalette: "red"
  ```

  The same published image still re-skins per deployment from the env vars; the
  assets just need to be present inside it. A complete worked example (CMU-themed
  **TartanGrader**, with assets shipped under `public/branding/tartangrader-*`)
  lives in
  [`examples/values-tartangrader.yaml`](./examples/values-tartangrader.yaml).

The default favicon is the bundled `public/favicon.ico` (the app reads the
favicon from `web.branding.favicon` via root-layout metadata; the former
`app/favicon.ico` / `app/icon.svg` file-convention icons were moved to `public/`
so a single, override-able `<link rel="icon">` is emitted).

### Single sign-on (SSO)

The sign-in page renders one button per provider in `web.branding.ssoProviders`
(in order). Leaving it empty keeps the historical default — a single
**Continue with Microsoft (Northeastern Login)** button. Configuring SSO is a
**two-part** job: the **button** (frontend) and the **provider** (GoTrue) must
both be set up, or the button errors on click.

**1. Buttons (frontend):**

```yaml
web:
  branding:
    ssoProviders:
      - provider: google # Supabase/GoTrue OAuth provider id
        label: "Continue with Google" # button text
        icon: google # microsoft|github|google|apple|discord|gitlab|slack|twitch|linkedin|sso|generic
      - provider: azure
        label: "Continue with Microsoft"
        icon: microsoft
        scopes: "email User.Read" # optional OAuth scopes
```

Allowed `provider` values: `apple, azure, bitbucket, discord, facebook, figma,
github, gitlab, google, kakao, keycloak, linkedin_oidc, notion, slack_oidc,
spotify, twitch, workos, zoom`. The server action validates the provider and
re-reads its scopes from config (never from the client form). To show **no** SSO
buttons (email-only), set `BRAND_SSO_PROVIDERS: "[]"` via `web.extraEnv`.

**2. Provider (GoTrue):** enable each provider and supply its OAuth client
id/secret (stored in the `pawtograder-web` Secret). `github`, `azure`, and
`discord` have first-class blocks; everything else uses the generic
`auth.externalProviders` list:

```yaml
auth:
  external:
    github: { enabled: true } # reads GITHUB_OAUTH_CLIENT_ID / _SECRET
    azure:
      enabled: true # reads AZURE_OAUTH_CLIENT_ID / _SECRET
      # Optional: pin sign-in to one Entra directory. Unset, GoTrue talks to
      # login.microsoftonline.com/common and accepts an ID token from any
      # issuer — including personal Microsoft accounts.
      url: https://login.microsoftonline.com/<tenant-id>
  externalProviders:
    - name: google # -> GOTRUE_EXTERNAL_GOOGLE_*
      enabled: true # reads GOOGLE_OAUTH_CLIENT_ID / _SECRET from the web Secret
    - name: keycloak
      enabled: true
      url: https://sso.example.edu/realms/main # some providers require an issuer URL
      # clientIdKey / clientSecretKey override the default <NAME>_OAUTH_CLIENT_ID/_SECRET keys
```

Each enabled provider's redirect URI defaults to the API gateway origin +
`/auth/v1/callback`. That origin depends on `global.apiOnSeparateHost`:

- **Separate API host (default, `apiOnSeparateHost: true`):**
  `https://api.<hostname>/auth/v1/callback`
- **Path-based routing (`apiOnSeparateHost: false`, API shares the web host):**
  `https://<hostname>/auth/v1/callback`

Register that exact URL in the provider's OAuth app (override per provider with
`redirectUri` if your topology differs). Microsoft/Entra matches it
character-for-character and rejects a mismatch with `AADSTS50011` at the
*consent* screen — after the client id has already been accepted — so a wrong
value here looks like a working button that dead-ends on Microsoft's side. Put the client id/secret in the
`pawtograder-web` Secret under the `<NAME>_OAUTH_CLIENT_ID` /
`<NAME>_OAUTH_CLIENT_SECRET` keys (e.g. `GOOGLE_OAUTH_CLIENT_ID`). A complete
worked example (Google + Microsoft + GitHub) is in
[`examples/values-tartangrader.yaml`](./examples/values-tartangrader.yaml).

### Custom email templates

GoTrue's transactional emails (invite / confirmation / recovery / magic-link /
email-change) can be branded per deployment. Enable it with:

```yaml
auth:
  mailer:
    templates:
      enabled: true
```

This runs a tiny `mail-templates` sidecar in the auth pod that serves the
template HTML on `127.0.0.1`, and points GoTrue's `GOTRUE_MAILER_TEMPLATES_*`
at it. A sidecar is required because GoTrue's mailer fetches templates over
**http(s) only — there is no `file://` support**, so a bare ConfigMap mount
does not work. If a fetch ever fails, GoTrue falls back to its built-in
default template, so email delivery degrades gracefully.

Defaults are the chart-bundled files under
[`email-templates/`](./email-templates); their links route through the web
app's own `/auth/*` pages via `token_hash` (e.g.
`{{ .SiteURL }}/auth/reset-password?token_hash={{ .TokenHash }}&type=email`).
The confirmation link also carries `redirect_to={{ .RedirectTo }}`, which sends
someone who signed up partway through a sign-in (such as an OAuth consent
request) back to it, so keep that parameter in an override.
Override any body with raw HTML via `auth.mailer.templates.files.<name>`
(`invite`, `confirmation`, `recovery`, `magicLink`, `emailChange`), and set
custom subject lines via `auth.mailer.templates.subjects.<name>` (empty →
GoTrue's default subject). Bodies are Go `html/template` with GoTrue's
variables (`{{ .ConfirmationURL }}`, `{{ .TokenHash }}`, `{{ .SiteURL }}`,
`{{ .Email }}`, `{{ .NewEmail }}`, …).

## Deploying production

Start from `examples/values-prod.yaml` — it is a documented template, not a
deployable file: copy it into your deployment repo and fill in the hostname,
storage classes, S3 endpoints, alert labels, and pinned image tags. The full
gap analysis that drove the production hardening (and the items still
deferred — automatic postgres failover, per-service metrics auth) lives in
[PRODUCTION-READINESS.md](./PRODUCTION-READINESS.md).

**Read the chart version before you upgrade.** A patch bump (`0.3.26` →
`0.3.27`) leaves Postgres running. A minor or major bump (`0.3.x` → `0.4.0`)
is the only kind allowed to restart it. Not every one does, so check the
release's PR for the restart-gate notice before booking a maintenance window.
CI enforces the rule; see
[Chart versions and Postgres restarts](../../docs/operations/planned-maintenance.md#chart-versions-and-postgres-restarts).

Key mechanics:

- **`global.environment: production` arms render-time guard rails**
  (`templates/validations.yaml`): the chart refuses to render with e2e
  bypasses, `secrets.create`/`autogenerate`, `seed.enabled`,
  `migrations.resetOnDrift`, floating or unpinned image tags, an empty
  `postgres.persistence.storageClass`, unset/blank PrometheusRule labels, or
  a Studio ingress without basic-auth. Staging arms a smaller subset.
- **NetworkPolicies** (`networkPolicy.enabled=true`): default-deny ingress
  to every release pod, with allows for intra-release traffic, the ingress
  controller's namespace (→ web/kong/studio), and the monitoring namespace.
- **PDBs, zero-downtime rollouts, preStop drains, soft node-spread, and
  baseline security contexts** are chart defaults — see
  `podDisruptionBudget`, per-component `updateStrategy` /
  `terminationGracePeriodSeconds` / `spreadAcrossNodes`, and
  `global.podSecurityContext` / `global.containerSecurityContext` in
  values.yaml.
- **Backups verify themselves**: the backup CronJob dumps in `pg_dump -Fc`
  format, validates the archive TOC before AND size-checks after upload,
  and a weekly `backup-verify` CronJob re-downloads the newest object,
  re-parses its TOC, and fails if the newest backup is older than 48 h.
  Restore with `pg_restore --clean --if-exists --no-owner --no-acl -d <db> <file>`.
  Both jobs stage the dump on a per-pod ephemeral PVC, sized by
  `backup.scratchSize` (30Gi default) on `backup.scratchStorageClass` — the
  dump must fit whole, since its TOC is verified locally before upload. Size
  this for your database and point it at a cheap tier; leaving it on node
  ephemeral storage is what makes a nightly backup fail part-written and put
  the whole node under DiskPressure. Point it at NETWORK storage — it falls
  back to `postgres.persistence.storageClass`, which is node-local on some
  installs. Because a retained Job keeps its pod and each pod keeps its claim,
  `backup.successfulJobsHistoryLimit` defaults to 1 (failures keep 3); turn
  both down under a namespace storage quota.
  Point `backup.image` at `ghcr.io/pawtograder/backup` (published by
  `release-images.yml` from `charts/pawtograder/images/backup/Dockerfile`) —
  supabase/postgres with a SHA-pinned `mc` baked in. Pin the tag: in
  production an empty or floating `backup.image.tag` is refused, because the
  image is only pulled on the nightly run and would otherwise fail at 04:00
  rather than at deploy time. The jobs fall back to installing `mc` at runtime
  when it isn't on PATH, but that fetch is a third-party dependency on the one
  run that has to work: it broke production on 2026-09-12 when MinIO archived
  the open-source `mc` project and `dl.min.io` began returning 410 for every
  binary. Tag it like the other Pawtograder images (release version or
  `<branch>-<sha>`), *not* with the Postgres version — `release-images.yml`
  publishes it as `backup:<version>`. What tracks `postgres.image.tag` is the
  Dockerfile's `FROM`, so `pg_dump` still matches the server it dumps.
- **Web images are environment-specific**: `NEXT_PUBLIC_*` values (incl. the
  cluster's anon key) are baked at build time. Build prod images via
  `release-images.yml` `workflow_dispatch` with the prod hostname/namespace
  inputs before the first deploy.

## Forgejo and Coder (optional)

The chart can also run [Forgejo](https://forgejo.org) (git hosting and Actions) and [Coder](https://coder.com) (Cloud Workspaces) in the release's namespace. Both are off by default; with them off, the chart renders exactly as without this section. `examples/values-forgejo-coder.yaml` turns everything on; layer it, with your hosts, on top of the environment's values file.

| Value | What it adds |
| --- | --- |
| `forgejo.enabled` | Forgejo (subchart, upstream `forgejo-helm/forgejo`) |
| `forgejo-db.enabled` | A separate Postgres for Forgejo (`groundhog2k/postgres`), Service `pawtograder-forgejo-db`; only with `forgejo.database=own` |
| `forgejoRunner.enabled` | Forgejo Actions jobs, one pod per job (`templates/forgejo-runner.yaml`) |
| `coder.enabled` | Coder (subchart, upstream `helm.coder.com/v2`), plus the post-install hook that creates its first owner and pushes `files/coder-templates/*` |
| `coder-db.enabled` | A separate Postgres for Coder, Service `pawtograder-coder-db`; only with `coder.database=own` |

`global.nodeSelector`, `tolerations`, `affinity` and `priorityClassName` apply to the chart's own new pods (the `app-databases` Job, the Coder bootstrap hook, the Actions dispatcher and job pods, and Coder workspaces through `coderBootstrap.workspaces`), but not to the subcharts. For each one that's set globally, give every enabled subchart the same key (`forgejo.<key>`, `coder.coder.<key>`, `forgejo-db.<key>`, `coder-db.<key>`) with every global node selector label and toleration in it; the render fails otherwise. Workspaces take only `nodeAffinity`; a `podAffinity` or `podAntiAffinity` that would reach them fails the render, and `coderBootstrap.workspaces.affinity` overrides the global one.

The Forgejo subchart builds its image from `global.imageRegistry`, but `forgejo.image.fullOverride` and the other subcharts and full image references don't use it. So with it set, point `forgejo.image.fullOverride` (if you set one) at a full image reference under that registry, and point `forgejo-db.image.registry`, `coder-db.image.registry`, `coder.coder.image.repo` (and the `first-owner` init container with it), `coderBootstrap.workspaces.image` and `forgejoRunner.image.repository` at that registry; the render fails otherwise. Without internet egress, also bake `code-server` into the workspace image, at the version in `coderBootstrap.workspaces.codeServerVersion` or with that value set to `""`: otherwise the template downloads that release from GitHub on a workspace's first start. coderd's provisioner also runs `terraform init` for the template's pinned providers (`coder/coder` 2.19.0, `hashicorp/kubernetes` 3.4.0), so provide a provider mirror too. For example, bake them into a Coder image under a `filesystem_mirror` and point `TF_CLI_CONFIG_FILE` in `coder.coder.env` at that CLI config. Workspace pods pull with `coderBootstrap.workspaces.imagePullSecrets`, which names Secrets in the workspace namespace.

The release must be named `pawtograder`: subchart values name `pawtograder-*` Secrets and ConfigMaps, and a render with another name fails.

The subcharts aren't committed. `Chart.lock` pins them, and `scripts/build-deps.sh` fetches them into `charts/` (gitignored). CI runs it before every helm command; run it yourself before `helm template`, `lint` or `upgrade` against a checkout, which otherwise fail with "found in Chart.yaml, but missing in charts/ directory" even with every component off. The published OCI chart already contains them. Their images (Forgejo, Coder, both Postgres servers, and the Coder workspace image in `files/coder-templates`) are pulled from `ghcr.io/pawtograder/mirror`, which `.github/workflows/mirror-third-party.yml` fills from `.github/mirror.yaml`. To change a tag, add it to `.github/mirror.yaml`, let the workflow run on `staging`, then update the value here. The subcharts come from the same mirror (`oci://ghcr.io/pawtograder/mirror/charts`). To move one to a new version, add it to `.github/mirror.yaml` first, then edit `Chart.yaml` and run `helm dependency update charts/pawtograder`.

### Databases

Each app has a `database` value. `pawtograder` (the default) uses this chart's Postgres, with the `*-db` release left off. `own` runs a separate Postgres for the app, so enable its `*-db` alongside it. Either way the app gets its own role and database, created by the `pawtograder-app-databases-<revision>` Job on every install and upgrade.

The app's own settings name the server, so that changing it rolls the app's pods: `forgejo.gitea.config.database.HOST` and the `CODER_PG_CONNECTION_URL` entry in `coder.coder.env`. The defaults point at `pawtograder-postgres:5432`. With `database: own` they become `pawtograder-forgejo-db:5432` and `postgres://coder@pawtograder-coder-db:5432/coder?sslmode=disable`, and with a non-default `service.port` they take that port. The render fails, naming the expected value, when one doesn't match its `database` mode. Switching an existing app between the two connects it to an empty database; move the data first.

**Backups.** With `backup.enabled`, each enabled app gets a nightly CronJob beside Pawtograder's dump: `pawtograder-backup-forgejo` and `pawtograder-backup-coder`. They run on `backup.schedule` and write to the same bucket under the same `daily/` and `monthly/` prefixes, so `backup.retention` applies to them as it does to Pawtograder's dump. Each one dumps the app's database with `pg_dump -Fc`, in either `database` mode, connecting as the server's superuser the way the `app-databases` Job does. The dump runs on `<app>-db.image`, the Postgres image the chart runs for `own`, because `pg_dump` must be at least as new as the server it dumps. In `pawtograder` mode the render fails when that image is an older major version than `postgres.image`.

Forgejo's job then copies Forgejo's `/data` volume and uploads both files as `daily/forgejo-<TS>.dump` and `daily/forgejo-<TS>.tar.gz`. The two share `<TS>` and make one restore point. Forgejo keeps running during the backup. The database is dumped first. Then each repository, wikis included, is copied with `git clone --mirror --no-local`, which reads one snapshot of its refs and packs the objects they reach, so a push or a `git gc` running at the same time can't tear the copy. Forgejo's `config`, `HEAD`, `description` and hooks are copied over the clone's, so a restored repository has the layout Forgejo gave it. Last, the rest of the volume is archived with the repository copies in place of the repository root: `app.ini` (with the `SECRET_KEY` that encrypts some database columns), avatars, and attachments and LFS objects kept on the volume. Any `tar` or `find` error fails the job. A repository git can't read (a corrupt one) is left out of the set: the job uploads `daily/forgejo-<TS>.incomplete`, listing the omitted paths, then the rest of the set, gives the set no monthly copy, and fails, naming the repositories. That failure isn't retried: the upload container exits 120, and the Job's `podFailurePolicy` fails the Job at once, because another pod would fail on the same repository and upload another whole set. Any other failure is retried in a new pod, up to `backoffLimit: 2`. The archive leaves out paths that Forgejo rewrites while it runs and doesn't need after a restore: `queues`, `indexers` (Forgejo rebuilds the issue index), `repo-archive`, `tmp`, `sessions` and `log` at the top of `/data`, and `lost+found`.

The repository copies are taken after the dump, so they hold every repository the dump names, and pushes made during those minutes can leave them a little ahead of the database. One window remains: a repository created, renamed or deleted while the backup runs can end up on one side only. The restore drill reports it, and fails the set when the database names a repository the archive lacks. The next night's set doesn't have the gap.

The volume is ReadWriteOnce, so the job runs on the node where Forgejo's pod runs (pod affinity, plus `forgejo.nodeSelector` and `forgejo.tolerations`) and mounts the volume read-only. While Forgejo is scaled to 0, the job waits and then fails at `backup.activeDeadlineSeconds`. `backup.scratchSize` must hold Forgejo's dump, the repository copies and the archive together, about twice the volume's size plus the dump. The render fails when Forgejo's `/data` isn't a PersistentVolumeClaim, or when `repository.ROOT` is outside it or contains anything but letters, digits and `. _ / + @ [ ] -`, which is all the job's script can carry into the archive. The archive and the dumps contain secrets and student work: store them with the same care as Pawtograder's dumps.

A failed app backup fires `PawtograderBackupJobFailed`. `backup-verify` checks each app's newest dump the way it checks Pawtograder's (a readable TOC, at most 48 hours old). It also checks that Forgejo's dump has its archive beside it, holding the repository root and `app.ini`, and that the set has no `.incomplete` file. So a missing, empty, stale or incomplete app backup fails it, and an incomplete one is reported with the omitted paths. With `backup.restoreDrill.enabled`, the drill also restores each app's newest dump into a throwaway Postgres on `<app>-db.image`. The drill fails on any restore error or when the restored database has no users. For Forgejo it fails at once on an incomplete set, naming the omitted paths. Otherwise it extracts the repositories from the archive and runs `git fsck --connectivity-only` on each one, and fails when any of them is broken or when a repository in the restored database is missing from the archive.

With `global.environment: production`, the render fails when Forgejo or Coder is on without `backup.enabled` (which needs this chart's Postgres) and `backup.verify.enabled`, or when `<app>-db.image` has a floating tag. It also fails when Forgejo keeps data off its volume, because the backup doesn't copy it: a `STORAGE_TYPE` other than `local` in any section of `forgejo.gitea.config` (`storage`, `lfs`, `attachment`, `packages`, a `storage.<name>` section, or `picture`'s avatar storage), or a storage path outside `/data`. That covers the object storage in `examples/values-forgejo-coder.yaml`. Keep those files on the volume, or back the storage up separately (a versioned, replicated bucket) and set `backup.forgejoExternalStorageBackedUp: true` to confirm.

**Restoring Forgejo.** Restore both files of one set: the database from one night and the repositories from another don't match. List the sets with `mc ls <bucket>/daily/forgejo-`. A set with a `forgejo-<TS>.incomplete` file beside its `.dump` and `.tar.gz` is incomplete: its run couldn't read the repositories that file lists (`mc cat <bucket>/daily/forgejo-<TS>.incomplete`), and they are not in its archive, wikis included. Such a set is kept only for salvage, for example to extract one repository's files from its archive. Don't restore it; the pod below refuses it and prints the list. Pick the newest set without that file. Then:

1. Stop the nightly job and Forgejo: `kubectl patch cronjob pawtograder-backup-forgejo -p '{"spec":{"suspend":true}}'` and `kubectl scale deployment/pawtograder-forgejo --replicas=0`. Suspending the CronJob doesn't stop a backup Job that has already started, and that Job would go on copying the volume while the pod below rewrites it. Such a Job can be between two attempts with no pod at all: after a pod fails, Kubernetes waits before it starts the next one. So the commands below find the backup Jobs by their labels, which every Job from the CronJob carries, scheduled or started by hand (`kubectl create job --from`). They delete each Job that hasn't finished (one without a `Complete` or `Failed` condition) and wait until its pods are gone. Finished Jobs stay: `PawtograderBackupJobFailed` reads the failed ones.

   ```sh
   sel=app.kubernetes.io/component=backup-forgejo,app.kubernetes.io/instance=pawtograder
   unfinished() {
     listing=$(kubectl get jobs -l "$sel" -o jsonpath='{range .items[*]}{.metadata.name}{" "}{.status.conditions[?(@.status=="True")].type}{"\n"}{end}') &&
       printf '%s\n' "$listing" | awk 'NF && $0 !~ / (Complete|Failed)( |$)/ { print $1 }'
   }
   for job in $(unfinished); do
     kubectl delete job "$job" --cascade=foreground --wait --ignore-not-found
   done
   left=$(unfinished) && echo "unfinished backup Jobs: $left" || echo "couldn't list the backup Jobs: don't restore yet"
   kubectl get pods -l "$sel" --field-selector=status.phase!=Succeeded,status.phase!=Failed
   kubectl get pods -l app.kubernetes.io/name=forgejo,app.kubernetes.io/instance=pawtograder
   ```

   Go on only when the last three commands print `unfinished backup Jobs: ` with no name after it, then `No resources found` twice. If the Jobs can't be listed (for example, your account may not list Jobs), the line says so instead, and the restore has to wait until it can. The last one is Forgejo's own pod: `kubectl scale` returns before it has stopped, and it lists a pod that is still terminating, so repeat it until the pod is gone. To let a backup finish instead, run everything but the loop, then repeat the last three commands until they print that. A deleted run can leave part of a set in `daily/`, such as a dump without its archive. Don't pick that set: the pod below refuses a set without its archive.
2. Run the pod below in the release's namespace, as Forgejo's uid, with Forgejo's claim mounted the way the backup job mounts it: at its root, or with `subPath` set to `forgejo.persistence.subPath` when that value is set. It recreates the `forgejo` database from the dump, then replaces everything on the volume with the archive. Before it changes anything, it checks that the set is complete and waits up to two minutes for the database; when either check fails it exits with an error and nothing is changed. Wait for it to finish (`kubectl logs -f app-restore`), then delete it. `activeDeadlineSeconds` stops it after four hours; raise it for a volume that takes longer to download. A restore stopped partway leaves the database or the volume half restored: run the pod again, since it starts over from the top. Its two labels are the release's, so the chart's NetworkPolicies (`networkPolicy.enabled`) let it reach the database in either mode. They assume the chart's name and a release called `pawtograder`: with `nameOverride` set, use that value for `app.kubernetes.io/name`, and use your release's name for `app.kubernetes.io/instance`.
3. `kubectl scale deployment/pawtograder-forgejo --replicas=1`. Once it's up, run the admin tasks `resync_all_hooks` and `check_repo_stats` (Site Administration → Dashboard, or `POST /api/v1/admin/cron/<task>` as an admin). Then resume the CronJob (`"suspend":false`).

A repository created between the dump and the repository copy is on the volume but not in the database. Site Administration → Repositories → Unadopted Repositories lists it, to adopt or delete. One deleted or renamed in that window is in the database without its files; the drill names it, and you can delete it in Site Administration → Repositories, or restore the previous night's set.

```yaml
apiVersion: v1
kind: Pod
metadata:
  name: app-restore
  labels:
    app.kubernetes.io/name: pawtograder # nameOverride, if set
    app.kubernetes.io/instance: pawtograder # the release's name
spec:
  restartPolicy: Never
  activeDeadlineSeconds: 14400
  # Forgejo's uid and group (forgejo.containerSecurityContext).
  securityContext: { runAsUser: 1000, runAsGroup: 1000, fsGroup: 1000 }
  containers:
    - name: restore
      image: ghcr.io/pawtograder/backup:<tag> # backup.image: it has mc and pg_restore
      env:
        - { name: APP, value: forgejo }
        - { name: SET, value: "s3/<backup.s3.bucket>/daily/forgejo-<TS>" }
        - { name: S3_ENDPOINT, value: "<backup.s3.endpoint>" }
        - { name: AWS_ACCESS_KEY_ID, valueFrom: { secretKeyRef: { name: pawtograder-s3, key: AWS_ACCESS_KEY_ID } } }
        - { name: AWS_SECRET_ACCESS_KEY, valueFrom: { secretKeyRef: { name: pawtograder-s3, key: AWS_SECRET_ACCESS_KEY } } }
        # database: pawtograder. For own: PGHOST pawtograder-<app>-db, PGUSER postgres,
        # PGPASSWORD from pawtograder-<app>-db-superuser.
        - { name: PGHOST, value: pawtograder-postgres }
        # postgres.service.port, or <app>-db.service.port for own.
        - { name: PGPORT, value: "5432" }
        - { name: PGUSER, value: supabase_admin }
        - { name: PGPASSWORD, valueFrom: { secretKeyRef: { name: pawtograder-postgres, key: POSTGRES_PASSWORD } } }
      command:
        - bash
        - -c
        - |
          set -euo pipefail
          export MC_CONFIG_DIR=/tmp/mc
          mc alias set s3 "$S3_ENDPOINT" "$AWS_ACCESS_KEY_ID" "$AWS_SECRET_ACCESS_KEY" >/dev/null
          if [ "$APP" = forgejo ]; then
            LISTING=$(mc ls "$SET.")
            if grep -q '\.incomplete$' <<<"$LISTING"; then
              echo "refusing $SET: incomplete, it left out these repositories:"
              mc cat "$SET.incomplete"
              exit 1
            fi
            mc stat "$SET.tar.gz" >/dev/null
          fi
          for i in $(seq 1 30); do pg_isready -q -t 2 && break; sleep 2; done
          pg_isready -t 2 || { echo "the database at $PGHOST doesn't answer: nothing was changed"; exit 1; }
          mc cp -q "$SET.dump" /restore/app.dump
          psql -v ON_ERROR_STOP=1 -d postgres \
            -c "DROP DATABASE IF EXISTS $APP WITH (FORCE)" -c "CREATE DATABASE $APP OWNER $APP"
          pg_restore --exit-on-error --no-owner --no-acl --role="$APP" -d "$APP" /restore/app.dump
          echo "database $APP restored from $SET.dump"
          if [ "$APP" = forgejo ]; then
            find /data -mindepth 1 -maxdepth 1 ! -name lost+found -exec rm -rf {} +
            mc cat "$SET.tar.gz" | tar -xzf - -C /data
            echo "volume restored from $SET.tar.gz"
          fi
      volumeMounts:
        # Forgejo only. With forgejo.persistence.subPath set, add subPath: <that value>.
        # The archive holds that directory, not the claim's root.
        - { name: data, mountPath: /data }
        - { name: restore, mountPath: /restore }
  volumes:
    - name: data # Forgejo only
      persistentVolumeClaim: { claimName: gitea-shared-storage } # forgejo.persistence.claimName
    - name: restore
      emptyDir: {}
```

**Restoring Coder.** Coder's backup is its database. Suspend `pawtograder-backup-coder`, and stop the unfinished Coder backup Jobs with the commands in step 1 above, with `sel=app.kubernetes.io/component=backup-coder,app.kubernetes.io/instance=pawtograder` and without the last command, which checks Forgejo's pod; a Coder backup left running would dump the database while it's being restored. Then run `kubectl scale deployment/coder --replicas=0` and repeat `kubectl get pods -l app.kubernetes.io/name=coder,app.kubernetes.io/instance=pawtograder` until it prints `No resources found` (workspace pods are labelled `coder-workspace`, so they don't count). Then run the same pod with `APP` set to `coder`, `SET` to a `daily/coder-<TS>` set, the connection settings for Coder's server, and no `data` volume. Then scale Coder back to 1 and resume the CronJob. Workspaces created after `<TS>` are no longer in Coder's database, but their pods and home volumes stay in the cluster: delete them with `kubectl`.

**Coder home volumes aren't backed up.** Each workspace keeps the student's files on its own home volume. Nothing copies those volumes, and Coder deletes a workspace's volume with the workspace. Students must push their work to Forgejo: only pushed work is graded, and only pushed work survives a lost volume or a deleted workspace.

The same physical backup ties the three databases together. A point-in-time restore of `pawtograder-postgres` for a Pawtograder incident ([`docs/operations/point-in-time-recovery.md`](../../docs/operations/point-in-time-recovery.md)) also rewinds the `forgejo` and `coder` databases to the restore target, but not what those apps keep outside Postgres. Afterwards Forgejo's database no longer matches the repositories on its volume: repositories created and pushes made after the target are on disk, while the database is missing them or describes their older state. Coder's database no longer lists workspaces created after the target, but their pods and home volumes stay in the cluster. Before restoring the shared server, stop Forgejo and Coder, and plan to reconcile them afterwards, or put them on `own` so a Pawtograder restore leaves them alone.

With `global.environment: production`, the render requires a named, replicated StorageClass for each volume these components add, as it already does for `postgres.persistence.storageClass`: `forgejo.persistence.storageClass`, `forgejo-db.storage.className`, `coder-db.storage.className` and `coderBootstrap.workspaces.storageClass`.

Sharing this chart's Postgres puts Git and Coder downtime on every Postgres restart, and their connections count against `postgres.config.max_connections`. Move to `own` if either becomes a problem.

In `pawtograder` mode the chart also puts lines at the top of `pg_hba.conf` that let the `forgejo` and `coder` roles log in only to their own database and reject them on every other database on the server, Pawtograder's included. Without them, either role's password would open a session on Pawtograder's database, because Postgres grants CONNECT to every role by default. `pg_hba.conf` is part of the primary's `checksum/config`, so an upgrade that changes which apps are in `pawtograder` mode restarts `pawtograder-postgres`, and the standby if there is one. That covers turning an app on or off and moving it between `pawtograder` and `own`. Schedule such an upgrade as a Postgres restart ([Chart versions and Postgres restarts](../../docs/operations/planned-maintenance.md#chart-versions-and-postgres-restarts)). With both apps off or both on `own`, `pg_hba.conf` is unchanged.

An app that leaves `pawtograder` mode leaves its role behind on this chart's Postgres, and the reject lines go with the mode. So while either app is on, the `app-databases` Job also runs `ALTER ROLE ... NOLOGIN` there for each app that isn't in `pawtograder` mode, whether it's on `own` or off. Moving the app back runs `ALTER ROLE ... LOGIN` again. With both apps off the Job doesn't run, so after turning off the last app, run `ALTER ROLE <app> NOLOGIN` on `pawtograder-postgres` yourself, or drop the role and its database once nothing needs them.

### Secrets

Pre-create these alongside the ones under "Required Secrets" (or sync them with ESO):

| Secret | Keys | Needed for |
| --- | --- | --- |
| `pawtograder-forgejo-admin` | `username`, `password` | Forgejo's admin account (`admin` is reserved), which the edge functions also sign in as (`FORGEJO_ADMIN_USERNAME`, `FORGEJO_ADMIN_PASSWORD`) |
| `pawtograder-forgejo-db` | `PGPASSWORD` | Forgejo's database role |
| `pawtograder-forgejo-db-superuser` | `POSTGRES_PASSWORD` | `forgejo-db` (`forgejo.database=own` only) |
| `forgejoRunner.dispatcher.tokenSecret` (e.g. `pawtograder-forgejo-runner-token`) | `token` | The Actions dispatcher; created after Forgejo is up (see "Actions runner") |
| `forgejoRunner.actions.tokenSecret` (e.g. `pawtograder-forgejo-mirror-token`) | `token` | The action mirror hook; created after Forgejo is up (see "Action mirrors") |
| `pawtograder-coder-admin` | `email`, `username`, `password` | Coder's first owner |
| `pawtograder-coder-db` | `PGPASSWORD` | Coder's database role |
| `pawtograder-coder-db-superuser` | `POSTGRES_PASSWORD` | `coder-db` (`coder.database=own` only) |
| `pawtograder-forgejo-oauth` | `key`, `secret` | "Sign in with Pawtograder" on Forgejo; written by `scripts/setup-sso-clients.sh`, directly or through OpenBao |
| `pawtograder-coder-oidc` | `CODER_OIDC_CLIENT_ID`, `CODER_OIDC_CLIENT_SECRET` | "Sign in with Pawtograder" on Coder; written by `scripts/setup-sso-clients.sh`, directly or through OpenBao |

Keep database passwords alphanumeric; Coder's connection settings don't escape them. To rotate `pawtograder-forgejo-db` or `pawtograder-coder-db`: change the Secret, run `helm upgrade --wait --wait-for-jobs` (the `app-databases` Job sets the role's new password, and without both flags the upgrade returns before the Job finishes), then `kubectl rollout restart deployment/pawtograder-forgejo deployment/coder`. The apps read the password only at startup, and neither subchart restarts on a Secret change. Don't let Reloader restart them on the Secret alone: it would do so before the role's password changes.

With External Secrets Operator, set `forgejoCoderSecrets.externalSecret.enabled` and point `forgejoPath` / `coderPath` at one OpenBao path per app; the chart then renders ExternalSecrets for the enabled apps' admin and database Secrets. It doesn't render the `*-superuser` Secrets, which only `database: own` uses. `scripts/setup-openbao-forgejo-coder.sh --env <env> --coder-email <email>` writes both paths with generated passwords. `examples/values-staging.yaml` runs this way. For the "Sign in with Pawtograder" clients, also set `forgejoOAuthPath` and `coderOIDCPath` (`client_id`, `client_secret`). The chart then renders `pawtograder-forgejo-oauth` and, with `coder.oidc.enabled`, `pawtograder-coder-oidc` from those paths, and `scripts/setup-sso-clients.sh` writes to them instead of writing the Secrets itself. Each needs its own path: the script's `kv put` replaces the whole secret, so the render fails when one matches `forgejoPath` or `coderPath`. These two ExternalSecrets use `creationPolicy: Orphan`, so removing a path or turning `externalSecret` off leaves the Secret in place, and Forgejo's init container still finds it. Delete the Secret by hand once nothing signs in with it. The runner's two tokens can only be minted once Forgejo is up, so they get a path of their own, `runnerPath`. While Forgejo is up, `scripts/setup-forgejo-runner-tokens.sh --env <env> --forgejo-url <url>` creates a site-admin bot (`forgejo-actions-bot`) and mints its `write:admin` dispatcher token and its `write:organization,write:repository` mirror token. It writes them to `apps/pawtograder/forgejo-runner-<env>` as `dispatcher_token` and `mirror_token`. With `runnerPath` set and the runner on, the chart syncs them into `forgejoRunner.dispatcher.tokenSecret` and `forgejoRunner.actions.tokenSecret` (key `token`). `runnerPath` can't match any of the other paths, `coderExternalAuthPath` included. Without it, create those Secrets by hand (see "Actions runner" and "Action mirrors").

The runner image is built from `images/forgejo-runner` by `.github/workflows/release-images.yml` as `ghcr.io/pawtograder/forgejo-runner:<tag>`, with the same tags as the other images.

### Forgejo

Forgejo's public URL comes from the first `forgejo.ingress.hosts` entry: the subchart builds `ROOT_URL` from it (https when the ingress has `tls`, otherwise `gitea.config.server.PROTOCOL`, unless `gitea.config.server.ROOT_URL` is set), and the edge functions get the same URL, derived the same way, as `FORGEJO_URL`. Forgejo Actions job tokens carry `<ROOT_URL>api/actions` as their issuer; a job asks for one with `enable-openid-connect: true`. `validateOIDCToken` doesn't read `FORGEJO_URL` yet, so the edge functions still only accept GitHub's tokens: grading from Forgejo Actions needs the follow-up that teaches it this issuer. With the runner on, bare `uses:` names (`actions/checkout@v4`) resolve against mirrors in Forgejo itself; see "Action mirrors" below. Self-registration is off; accounts are provisioned, or, if you turn it on, created on first sign-in with Pawtograder (see below).

Git is HTTPS only, since SSH is disabled for ingress-only clusters. An overlay that extends `forgejo.gitea.additionalConfigFromEnvs`, for instance with S3 credentials as in the example, has to keep the chart's `FORGEJO__DATABASE__PASSWD`, `FORGEJO__ACTIONS__DEFAULT_ACTIONS_URL` and `FORGEJO__WEBHOOK__ALLOWED_HOST_LIST` entries, and mustn't set `FORGEJO__DATABASE__HOST`, which would override `gitea.config.database.HOST`; the render fails otherwise.

The edge functions create students' Forgejo accounts and act on their behalf through Forgejo's admin API, signed in with admin Basic auth. With Forgejo on, the chart gives them four variables: `FORGEJO_URL`, `FORGEJO_ADMIN_USERNAME` and `FORGEJO_ADMIN_PASSWORD` (keys `username` and `password` of `forgejo.gitea.admin.existingSecret`, `pawtograder-forgejo-admin`, the Secret Forgejo's admin account comes from), and `FORGEJO_AUTH_SOURCE_ID` from `forgejo.authSourceId`. The two Secret references are optional, so a missing Secret leaves the Forgejo features off rather than stopping every edge function; a pod started before the Secret existed needs a restart to pick it up. The functions skip the Forgejo work until all four are set. `forgejo.authSourceId` is the id of the `pawtograder` login source, which new accounts are bound to. Forgejo's API can't list login sources, so read it from the ID column of the `pawtograder` row:

```bash
kubectl -n "$NS" exec deploy/pawtograder-forgejo -c forgejo -- forgejo admin auth list
```

On a fresh install with no `gitea.ldap` entries and `pawtograder` first in `gitea.oauth` it's 1, since the init container adds LDAP sources before OAuth ones and ids are never reused. The init container updates the source in place on later starts, so the id doesn't change. With Coder on, the render fails until `forgejo.authSourceId` is set, and it fails on anything but a positive integer. `edgeFunctions.extraEnv` can't set any of the four names while Forgejo is on: the later entry would win and hide the chart's.

Forgejo refuses to deliver a webhook to a private address unless its `[webhook] ALLOWED_HOST_LIST` allows it, and the default, `external`, doesn't. The delivery then fails with the error shown only in the hook's recent deliveries and Forgejo's log. Hooks for `forgejo-repo-webhook` go to `<api url>/functions/v1/forgejo-repo-webhook` (the edge functions' `SUPABASE_PUBLIC_URL`), and from inside the cluster the API host can resolve to a private address, such as an internal load balancer. So the chart sets `ALLOWED_HOST_LIST` to `forgejo.webhookAllowedHosts` (`[external]`) plus the API host by name, for example `external,api.staging.pawtograder.net`. Forgejo allows a listed name without checking its address, so this reaches only what the ingress already serves. Students can add webhooks to their own repositories, so the render refuses `private`, `loopback`, commas and wildcard patterns in `forgejo.webhookAllowedHosts`: each would let a hook send requests to Services inside the cluster. IPv4 CIDRs must avoid private, shared, loopback, link-local, and reserved address ranges. IPv6 CIDRs must stay inside `2000::/3`. The in-cluster Kong address (`SUPABASE_URL`) isn't allowed either, so don't point hooks at it. Set `forgejo.webhookAllowedHosts: []` to allow the API host alone, which also stops hooks to outside services. The subchart can't template its config from this chart's values, so the list reaches Forgejo through the `pawtograder-forgejo-webhook` ConfigMap and `additionalConfigFromEnvs`, and the render fails when `forgejo.gitea.config.webhook.ALLOWED_HOST_LIST` is set directly. Forgejo reads the list at startup: after changing it or the API host, run `kubectl rollout restart deployment/pawtograder-forgejo`.

Forgejo workspace tokens don't expire on their own. The reconciler revokes a token when its student leaves the repository's class, or when no workspace open has re-minted it for 14 days. A student's next open of another repository also revokes the tokens they haven't used for 14 days and deletes the Coder secret of each repository left without a token. Opening a workspace from Pawtograder mints a new token, so a student who comes back to an old repository gets working credentials. A workspace started from Coder's dashboard keeps the secret it has, which may hold a revoked token.

When deleting a platform user with Forgejo workspace tokens, first disable their course roles and leave their Forgejo git account in place. The reconciler revokes the remote tokens and removes their `forgejo_repo_tokens` rows; verify no rows remain for that user before deleting them. The user deletion is blocked while any token cleanup record remains, including when revocation fails.

### Actions runner

Every Actions job runs in a pod of its own, so it works where Docker-in-Docker isn't allowed. The runner labels (`ubuntu-latest`, `ubuntu-24.04` and `ubuntu-22.04`, all `:host`) mean the job runs directly in that pod, with the toolchain baked into `images/forgejo-runner`: JDK 21, Maven, Python 3, Node 22 and git. Build it for `linux/amd64`, push it, and set `forgejoRunner.image` (and `forgejoRunner.imagePullSecrets` if the registry needs auth; `global.imagePullSecrets` can't be used with Forgejo on). Job and dispatcher pods are pinned to `kubernetes.io/arch: <forgejoRunner.arch>` (`amd64`); change it only along with the image's platform. Forgejo must serve plain HTTP (`gitea.config.server.PROTOCOL: http`, TLS at the ingress), since the runner reaches it through its Service. Each job pod's `ephemeral-storage` limit caps everything it writes, including outside the `/data` work directory.

A dispatcher Deployment polls Forgejo for waiting jobs. For each one it registers an ephemeral runner, then starts a pod in `forgejoRunner.jobNamespace` that runs `forgejo-runner one-job` for that job alone, with that runner's token mounted from a Secret the pod owns. Forgejo deletes an ephemeral runner after its one job and won't give it a second one, and the dispatcher deletes finished pods (their Secret goes with them). Job pods are owned by the runner's ConfigMap in the job namespace, so turning `forgejoRunner` off or uninstalling deletes running jobs too, rather than leaving them running outside the runner NetworkPolicy. Nothing carries over between jobs: no shared work directory, no cache, no long-lived runner credential. Job pods get no service account token or service-link environment variables, run as uid 1000 with all capabilities dropped, and are killed after `forgejoRunner.podDeadlineSeconds`. At most `forgejoRunner.capacity` run at once.

This is the flow Forgejo 15 added ephemeral runners and `one-job --handle` for (upstream's `examples/on-demand` in the runner repo is the same loop for a single host); upstream ships no Kubernetes operator, and its Kubernetes example needs privileged Docker-in-Docker.

The dispatcher holds a Forgejo access token and a Role that can create pods and Secrets; job pods never see either. A pod can mount any Secret in its namespace, so that Role exists only in `forgejoRunner.jobNamespace`, which must be a namespace other than the release's, and the dispatcher has no Role in the release's namespace. The chart doesn't create the job namespace; create it before you enable the runner. The chart puts the job pods' ServiceAccount, Role, RoleBinding, ConfigMap and NetworkPolicy there. `forgejoRunner.imagePullSecrets` names Secrets that both the dispatcher and the job pods pull with, so create them in both namespaces.

The token lives in a Secret (key `token`) named by `forgejoRunner.dispatcher.tokenSecret`, which the render requires, so install in two steps. First install with `forgejoRunner.enabled: false` and wait for Forgejo. Then create the token and its Secret, and enable the runner:

```bash
TOKEN=$(kubectl -n "$NS" exec deploy/pawtograder-forgejo -c forgejo -- \
  forgejo admin user generate-access-token --username <user> --token-name actions-dispatcher --scopes <scope> --raw)
kubectl -n "$NS" create secret generic pawtograder-forgejo-runner-token --from-literal=token="$TOKEN"
```

With `forgejoRunner.dispatcher.orgs` empty, the dispatcher uses Forgejo's admin API and runs jobs from every repository, so `<user>` must be a site admin and `<scope>` is `write:admin`. With `orgs` set to the organizations whose jobs it should run, it registers runners in each organization instead (`/orgs/<org>/actions/runners`, which Forgejo 15 serves to the organization's owners). Then `<user>` can be an ordinary account that owns those organizations, and `<scope>` is `write:organization`; a site admin's token is never needed. Each new organization has to be added to `orgs`, with that account made an owner. The dispatcher polls the organizations in order, so a busy one listed first can use all of `forgejoRunner.capacity`.

`forgejoRunner.networkPolicy` limits job pods to DNS, Forgejo and the public internet (`privateCidrs` excluded; add exceptions under `extraEgress`), but only on a CNI that enforces NetworkPolicy. See "Isolating jobs and workspaces" below for what the render requires before it runs jobs.

### Action mirrors

Forgejo resolves a bare `uses:` name such as `actions/checkout@v4` against its `[actions] DEFAULT_ACTIONS_URL`, and every job clones its actions afresh, since the runner's cache is off and each job gets a new work directory. With `DEFAULT_ACTIONS_URL` on github.com, a GitHub outage would stop grading. So with the runner on, the chart points `DEFAULT_ACTIONS_URL` at Forgejo's own Service, `http://pawtograder-forgejo-http.<release namespace>.svc:3000`, and a post-install and post-upgrade hook, `pawtograder-forgejo-action-mirrors`, keeps a pull mirror in Forgejo of each entry in `forgejoRunner.actions.mirrors`. The defaults, `actions/checkout` and `pawtograder/assignment-action`, are all that the grade workflow below uses. A mirror keeps its upstream owner and name, because that's the path a bare name asks for: `actions/checkout` lives in an `actions` organization and `pawtograder/assignment-action` in `pawtograder`. Mirrors are public, so job pods clone them without credentials. Forgejo pulls each one from upstream every `forgejoRunner.actions.mirrorInterval` (8h), and jobs use whatever Forgejo already has, so a GitHub outage delays new upstream tags, not grading. To pick up a new tag sooner, use "Synchronize now" in the mirror's settings. The chart uses the Service rather than Forgejo's `self` value, which means the public `ROOT_URL`: job pods reach that only through the ingress, which their egress rules may not allow.

The hook creates a missing organization or mirror and leaves an existing mirror alone apart from its interval. Then, for each entry, it checks that `ref` resolves over the Service without credentials, the way a job clones it. It fails, and the install or upgrade with it, when a repository of that name exists but isn't a mirror, mirrors another `url`, is private, or lacks `ref`. It needs github.com only to create a mirror, so only an upgrade that adds one depends on GitHub being up. It authenticates with the `token` in the Secret named by `forgejoRunner.actions.tokenSecret`, which the render requires. Make the token for an account that can create organizations, or that owns `actions` and `pawtograder` if they already exist, with scopes `write:organization` and `write:repository`:

```bash
TOKEN=$(kubectl -n "$NS" exec deploy/pawtograder-forgejo -c forgejo -- \
  forgejo admin user generate-access-token --username <user> --token-name action-mirrors --scopes write:organization,write:repository --raw)
kubectl -n "$NS" create secret generic pawtograder-forgejo-mirror-token --from-literal=token="$TOKEN"
```

A bare name that isn't in the list doesn't resolve: the job fails at `git clone` with "not found". Add the action to `forgejoRunner.actions.mirrors` (with `url` when it isn't on GitHub), or write its full URL in the workflow (`uses: https://github.com/<owner>/<repo>@<ref>`), which bypasses the mirrors and depends on that host again. `forgejoRunner.actions.source: upstream` turns the mirrors off and sends bare names to `forgejoRunner.actions.upstreamURL` (`https://github.com`); with the runner off, the chart uses `upstreamURL` either way. Mirrors are the default with the runner on because nothing in a course depends on bare names reaching GitHub, and keeping grading independent of github.com is the reason to mirror at all.

Forgejo reads `DEFAULT_ACTIONS_URL` at startup from the `pawtograder-forgejo-actions` ConfigMap, through the `FORGEJO__ACTIONS__DEFAULT_ACTIONS_URL` entry in `forgejo.gitea.additionalConfigFromEnvs`. After changing `source`, `upstreamURL` or `forgejoRunner.enabled`, run `kubectl rollout restart deployment/pawtograder-forgejo`. The render fails when `forgejo.gitea.config.actions.DEFAULT_ACTIONS_URL` is set, since the env entry would override it, and when an overlay drops that entry.

### Grade workflow on Forgejo

The grade workflow lives in each course's handout repositories, not in this chart, as it does on GitHub. `examples/forgejo-grade.yml` is the Forgejo version of the stock `grade.yml` in [pawtograder/template-assignment-handout](https://github.com/pawtograder/template-assignment-handout/blob/main/.github/workflows/grade.yml). Creating a Forgejo assignment with the autograder on puts it at `.github/workflows/grade.yml` in the handout (template) repository, with `grading_server` set to the edge functions' `SUPABASE_PUBLIC_URL`. Forgejo reads `.github/workflows` when a repository has no `.forgejo/workflows`. The handout gets its copy from `supabase/functions/_shared/forgejoGradeWorkflow.ts`, and a test keeps the two files the same, so change both together. Grading from it still needs the edge-function follow-up described under "Forgejo". It differs from the GitHub file in four ways:

- `enable-openid-connect: true`, since Forgejo ignores `permissions: id-token: write`.
- `concurrency: { cancel-in-progress: false }`. Without a `concurrency` key, a push cancels that workflow's waiting and running runs on the branch, so a student who pushes twice in a minute loses the first grading run. In the load test below, 15 of 20 runs were cancelled this way before the key was added.
- No `actions/setup-*` steps, which would download a JDK, Python or Node from GitHub on every run. The runner image already has JDK 21, Maven, Python 3 with pip, Node 22 and git; a course that needs another toolchain should have it baked into the image it runs on.
- `action_ref` and `action_repository` as literals, because the runner leaves `github.action_ref` and `github.action_repository` empty in `with:` and the action refuses empty values.

### Sizing capacity

Each job pod requests `forgejoRunner.resources.requests` (1 CPU, 2Gi) and may use up to its limits (2 CPU, 4Gi). At most `forgejoRunner.capacity` (2) run at once, and the rest wait in Forgejo's queue. Job pods are the only pods in `forgejoRunner.jobNamespace`, so that namespace's ResourceQuota is what bounds them. For each key in the quota, `floor(quota / per-job value)` jobs fit; capacity is the smallest of those. The dispatcher and the mirror hook run in the release's namespace, so they need no headroom in it. If the quota also covers other namespaces, as a per-team budget does, use the part left over for jobs. Set the result in `forgejoRunner.quota`, in the quota's own keys, and the render refuses a `capacity` that doesn't fit, naming how many do:

```yaml
forgejoRunner:
  capacity: 6 # limits.cpu, limits.memory and pods each allow 6; the requests allow 8
  quota: { requests.cpu: "8", requests.memory: 16Gi, limits.cpu: "12", limits.memory: 24Gi, pods: "6" }
```

A capacity above the quota doesn't fail jobs: the dispatcher's pod create is refused, and the job waits in Forgejo's queue while the dispatcher retries on each poll. A capacity below it leaves quota unused.

How long the queue gets depends on how long a grading job takes. The Cloud team's lab measured 35 seconds cold and 16 seconds warm for a small Java assignment, peaking at 3.4 cores, so a 2-CPU limit slows it. At a minute per job, 200 pushes spread over the last hour before a deadline are 200 job-minutes of work: at capacity 2 the last job finishes about 100 minutes after the first push, having waited about 40, while capacity 4 keeps up. `tests/forgejo-actions-load.sh --dry-run --pushes 200 --minutes 60 --job-seconds 60 --capacity 4` prints that estimate without touching anything.

To measure rather than estimate, run the load test against a sandbox install before a real deadline. It creates M private repositories in an organization, installs a workflow (a `sleep` by default, or the course's own with `--workflow`), pushes N commits round-robin over T minutes through Forgejo's API, waits for every run, and reports queue wait (run start minus run creation), job duration and peak concurrency, all from Forgejo's API:

```bash
kubectl -n "$NS" port-forward svc/pawtograder-forgejo-http 3000:3000 &
FORGEJO_TOKEN=<token with write:organization, write:repository> \
  charts/pawtograder/tests/forgejo-actions-load.sh --url http://localhost:3000 \
  --repos 50 --pushes 200 --minutes 60 --job-seconds 60 --out /tmp/load.tsv
charts/pawtograder/tests/forgejo-actions-load.sh --url http://localhost:3000 --repos 50 --cleanup
```

Against Forgejo 15.0.9 and a forgejo-runner 13.2.0 in Docker, 20 pushes to 5 repositories over one minute with 15-second jobs took 2.7 minutes at capacity 2, with a p50 queue wait of 41 seconds and a maximum of 89. At capacity 4 they took 1.5 minutes, with a maximum wait of 18 seconds. Both matched the script's estimate.

### Coder

Coder serves on `coder.coder.ingress.host`, with workspace apps on one-label subdomains of `wildcardHost`. Until a Coder deployment has its first user, anyone who reaches it can create that user and become owner. So the Coder pod's `first-owner` init container (`coder.coder.initContainers`) runs a second coderd bound to `127.0.0.1`, which nothing outside the pod can reach. It creates the owner from `pawtograder-coder-admin` before the real coderd starts, so neither the Ingress nor the Service nor the pod IP ever serves Coder without an owner. It adds a coderd startup to every Coder pod start. An overlay that sets `initContainers` must keep that entry, with the same image as `coder.coder.image`; the render fails otherwise. Set `CODER_ACCESS_URL` and `CODER_WILDCARD_ACCESS_URL` in `coder.coder.env`, keeping its `CODER_PG_CONNECTION_URL` entry; the pushed template serves VS Code on a subdomain, so the render fails without the wildcard host and URL. Without `coder.oidc.enabled`, password login is the only sign-in method: signups close after the first owner, and Coder's built-in GitHub login is turned off. `pawtograder-coder-admin` is the owner's password of record: when the bootstrap hook can't log in with it, it resets the owner's password to it (`coder reset-password`, straight against Coder's database), so change it there, not in Coder.

`workspace-open` creates students' Coder users and workspaces and reads their OIDC link with `CODER_API_TOKEN`, a Coder owner's API token (the `coder-api` bundle, `scripts/setup-openbao-edge-functions.sh`; `CODER_URL` comes from `CODER_ACCESS_URL`). Mint it as the owner with an explicit lifetime: `coder tokens create --lifetime 8760h --name pawtograder-edge-functions-<date>`. Coder caps the lifetime of a token an admin mints at `CODER_MAX_ADMIN_TOKEN_LIFETIME`, which the chart sets from `coder.maxAdminTokenLifetime` (default `8760h`, where Coder's own default is 168h). `coder tokens create` with no `--lifetime` gets Coder's default lifetime, 168h, and asking for longer than the cap fails with `lifetime must be less than <cap>`, so mint against a coderd that already has the raised cap. coderd reads the cap at startup, and a ConfigMap change doesn't restart it, so run `kubectl -n <namespace> rollout restart deploy/coder` after the upgrade that sets or changes `coder.maxAdminTokenLifetime`. The token expires on its own schedule whatever the cap is, and every call `workspace-open` makes starts failing once it does, so re-mint it before the expiry under a new name (Coder refuses a name that's already taken), update the `coder-api` secret (with External Secrets, wait until the synced Kubernetes Secret holds the new token), restart the edge functions and wait for each rollout to finish (`kubectl -n <namespace> rollout restart deploy/pawtograder-functions`, then the same for every `pawtograder-functions-<channel>` Deployment, which reads the same Secret; Reloader does this for you when it is on), and only then delete the old token with `coder tokens remove <old name>`. An expired or revoked token makes Coder answer 401, which `workspace-open` reports as a 502 that names `CODER_API_TOKEN`, in both the student's error and the function logs. `coderTokenRotation.enabled` adds a monthly CronJob that does this whole rotation, writing Secret `<release>-coder-api` itself, so nothing else may own that Secret. With `monitoring.prometheusRules.enabled`, the chart alerts on the token's expiry and on Coder rejecting it. Both are in [docs/operations/forgejo-coder.md](../../docs/operations/forgejo-coder.md#coder-api-token).

The hook also sets each pushed template's schedule from `coderBootstrap.schedule` with `coder templates edit`, on every install and upgrade, so a change made in Coder's UI lasts only until the next upgrade. A template that `coder templates push` creates never stops its workspaces. The chart's defaults stop a new workspace 1 hour after it starts (`defaultTTL`), and while the agent reports a connection (VS Code in the browser, `coder ssh`, port forwarding) Coder keeps moving the stop to at least 1 hour out (`activityBump`). Coder copies the template's `defaultTTL` into a workspace when it creates it, so changing the value doesn't reach existing workspaces, and without a Premium license a workspace owner can change or turn off their own workspace's autostop. A stopped workspace frees its CPU and memory but keeps its home volume, and the storage quota that volume uses. `dormancyThreshold` (mark a workspace dormant after that long without use) and `dormancyAutoDeletion` (delete a dormant workspace, home volume included, after that long) are Premium features: they're `0` (off) by default. With either set on a Coder without the license, the hook still sets `defaultTTL` and `activityBump`, then fails.

Every workspace runs code-server `coderBootstrap.workspaces.codeServerVersion` (4.143.1). On a workspace's first start, the template downloads that release into `~/.local/lib` on the home volume, unless the image's `code-server` is already that version; later starts reuse it. A changed value reaches a workspace when it moves to the newly pushed template version (`coder update`, or Update in Coder's UI), as any template change does. Set it to `""` to use whatever code-server the image ships.

A workspace works on one repository, the `repo_url` parameter, fixed at creation: `<Forgejo URL>/<owner>/<repository>`, optionally ending in `.git`, where the repository name doesn't start with a dot. Coder accepts an empty value at creation (template import needs the validation to allow it), and such a workspace fails its "Git Clone" step. With `forgejo.enabled`, the Forgejo URL is Forgejo's public URL (the edge functions' `FORGEJO_URL`, see "Forgejo" above), and Coder refuses any other host; without it, any `https://` host is accepted. The template's "Git Clone" startup script (`clone.sh`) clones it into `/home/coder/<repository name without .git>` on the first start, and VS Code opens that folder. The clone is made in a new hidden directory beside it and renamed into place, so the folder never holds a partial clone. On later starts it keeps that folder when it is a git checkout whose origin is `repo_url`, ignoring a trailing `/` or `.git` and the case of the scheme and host, so the student's work survives and nothing is cloned again. That includes the checkout of an empty repository. Any other folder at that path (a symbolic link, not a git checkout, or a checkout of another repository) fails the step with a message naming it, and the script changes nothing in it: the student moves it aside and restarts. git authenticates with a Forgejo token that workspace-open mints for the student, scoped to this one repository, for both the clone and later pushes. workspace-open stores it as one of the student's Coder user secrets just before it creates or starts the workspace, and Coder writes it to `/home/coder/.git-credentials-<owner>--<repository>` as the workspace starts. `clone.sh` points git's `store` credential helper at that file for the Forgejo host only, so pushes made with it report the student as the pusher. The file is per repository because Coder applies every secret of the owner to every workspace. A token reaches a running workspace only through a restart, which workspace-open does when it opens a stopped or failed workspace. The template writes `git.useIntegratedAskPass: false` to code-server's machine settings on the first start, so VS Code's own askpass doesn't replace the helper for pushes from the Source Control view. The same file sets `chat.disableAIFeatures: true` and `github.copilot.enable: {"*": false}`, so Copilot chat and completions start off, since some courses require work done without AI. Without the file the clone fails straight away, naming it. A clone that doesn't finish within 5 minutes (an unreachable server) is stopped and fails, and git never prompts for a password. Startup sets git's `user.name` from `/home/coder/.git-name` (which workspace-open stores as a Coder secret because Coder's OIDC sign-in sets the owner's full name to the email from Pawtograder's ID token), falling back to the Coder owner's name or username when empty or an email. It sets `user.email` from `/home/coder/.git-email`, which workspace-open stores the same way, because a repository-scoped Forgejo token can't read the account's address. Without that file, `user.email` is the Coder owner's email. When the clone fails, the build still succeeds, but the agent's lifecycle ends in `start_error`, and the "Git Clone" script reports `exit_failure`, with a `Git Clone failed: …` line and git's output in the agent's logs. Workspace pods reach Forgejo through its public URL (the ingress controller), not the Forgejo Service.

`images/coder-workspace` is the workspace image: the Actions runner's toolchain (`images/forgejo-runner`: JDK 21, Maven, Python 3, Node 22 and git) on the same base, plus code-server `coderBootstrap.workspaces.codeServerVersion`, so tests that pass in a workspace pass in the grader. Change the two Dockerfiles together. `release-images.yml` builds it for `linux/amd64` and publishes it as `ghcr.io/pawtograder/coder-workspace`, with the same tags as the other images, and `coderBootstrap.workspaces.image` defaults to the chart's appVersion of it. A packaged chart's appVersion is a published tag. A chart installed from a source checkout has appVersion `0.0.1`, which isn't published, so its workspaces can't pull the default image: set `coderBootstrap.workspaces.image` to a published tag, such as `ghcr.io/pawtograder/coder-workspace:staging-latest` (what `values-staging.yaml` uses) or a release's `ghcr.io/pawtograder/coder-workspace:<version>`. To use another build, set `coderBootstrap.workspaces.image` to a full reference, built for `coderBootstrap.workspaces.arch`. An `arch` other than `amd64` needs one: the render fails while the image is `ghcr.io/pawtograder/coder-workspace` at any tag or digest.

Workspace pods (`files/coder-templates/kubernetes`) run under runc as uid 1000, without privileges or a service account token, and declare requests and limits. They are created in the release's namespace, and the Role the Coder subchart creates lets coderd manage pods, PVCs and Deployments there, Pawtograder's included. Where that matters, put workspaces in a namespace of their own: set `coderBootstrap.workspaceNamespace`, which the pushed templates use (only new workspaces move: an existing workspace keeps its home volume and its pod in the old namespace, so set this before creating workspaces, or recreate them; while workspace home volumes remain in the release's namespace, `helm upgrade` fails unless that namespace is also listed with `workspacePerms: true`, so coderd can still manage them), list it under `coder.coder.serviceAccount.workspaceNamespaces` as `{name: <namespace>, workspacePerms: true}` (the pinned Coder chart fails to render a bare string there), and set `coder.coder.serviceAccount.workspacePerms: false` so coderd keeps no Role in the release's namespace. The render fails if either is missing.

### Sign in with Pawtograder

Pawtograder can be the identity provider for Forgejo and Coder, through Supabase Auth's OAuth 2.1 server. GoTrue issues the ID tokens and sends the browser to the web app's consent page (`/oauth/consent`). By default, sign-in only reaches accounts that already exist. Account creation on first sign-in is off in both apps. With it on, anyone who can sign in to Pawtograder gets a Forgejo account, and a Coder account with workspace compute. Forgejo binds the new account to the `pawtograder` login source, and Coder gives it login type `oidc`. `examples/values-forgejo-coder.yaml` turns on sign-in and shows, commented out, the two settings that turn on account creation. `tests/e2e/forgejo-coder` runs the journeys end to end.

| Value | What it does |
| --- | --- |
| `auth.oauthServer.enabled` | GoTrue's OAuth server, and Kong routes for the OIDC endpoints that apps call without an `apikey` (discovery, JWKS, `oauth/authorize`, `oauth/token`, `oauth/userinfo`). The consent API stays behind `key-auth`. |
| `forgejo.gitea.oauth` | A `pawtograder` login source with `provider: openidConnect`, `existingSecret: pawtograder-forgejo-oauth` and `autoDiscoverUrl` set to `<api url>/auth/v1/.well-known/openid-configuration`; the render fails on any other URL. `gitea.config.oauth2_client.ENABLE_AUTO_REGISTRATION: true` creates a Forgejo account on first sign-in; leave it unset to provision accounts. |
| `coder.oidc.enabled` | `CODER_OIDC_*` in `pawtograder-coder-env`, issuer `<api url>/auth/v1`. The client ID and secret come from `pawtograder-coder-oidc`; Coder leaves OIDC off until that Secret exists. |
| `coder.oidc.allowSignups` | `CODER_OIDC_ALLOW_SIGNUPS`, `false` by default. `true` creates a Coder account, with workspace compute, on first sign-in. |
| `auth.oauthServer.autoApproveFirstParty` | `false` by default. `true` skips the consent page when the sign-in goes to this release's Forgejo (`<forgejo url>/user/oauth2/pawtograder/callback`) or Coder (`https://<coder host>/api/v2/users/oidc/callback`). The web app gets those exact URLs as `OAUTH_FIRST_PARTY_REDIRECT_URIS` and approves on the student's behalf only when the request's `redirect_uri` is one of them. It matches the callback, not the client's name or ID: GoTrue sends the code only to a registered callback, so a client that copies the name `Coder` still gets the consent page. The render refuses it with `allowDynamicRegistration`, since anyone could then register a client on those callbacks. Any page can now send a signed-in user through Forgejo's or Coder's sign-in without a click, which creates an account only where account creation on first sign-in is on. Turning it on adds an env var to the web pods, so they roll. GoTrue stores each approval as that user's consent, so turning it off again shows the consent page only to users who were never approved; to show it to everyone, re-run `scripts/setup-sso-clients.sh` (new clients have no stored consents) or delete the clients' rows from `auth.oauth_consents`. |
| `forgejo.signInRedirect` | `true` by default. With the `pawtograder` login source set, Forgejo's `/user/login` follows its only "Sign in with pawtograder" link, so a student who isn't signed in to Forgejo goes straight to Pawtograder. It stays on the page when Forgejo shows an error there, such as after Deny on the consent page, a failed token exchange or a wrong password. `/user/login?password_login=1` shows the page as usual, for local accounts such as the admin. The `<release>-forgejo-templates` ConfigMap holds `files/forgejo/header.tmpl` whenever the `pawtograder` login source is configured (handling coordinated SSO sign-out even when `signInRedirect` is `false`, and only auto-redirecting `/user/login` when `signInRedirect` is `true`), and `forgejo.initPreScript` copies it to Forgejo's `custom/templates/custom/header.tmpl` at each start (or deletes it when no `pawtograder` source is set). It's copied rather than mounted, because a mount inside `/data` makes the container runtime create `/data/gitea` as root on a fresh volume, and Forgejo's setup then can't write its config. An overlay that sets `forgejo.extraVolumes`, `extraInitVolumeMounts` or `initPreScript` replaces the chart's, so the render fails whenever Forgejo is on and the volume, its init mount at `/pawtograder-templates` or the copy step (with its delete branch) is missing. Nothing rolls Forgejo when `forgejo.signInRedirect` or the allowed return origins change in the ConfigMap, so restart Forgejo after changing those values; changes to `files/forgejo/header.tmpl` roll Forgejo automatically when `forgejo.gitea.podAnnotations["pawtograder.net/forgejo-header-template-revision"]` is bumped. |

Coordinated SSO sign-out: when `forgejo.gitea.oauth` includes the `pawtograder` login source or `coder.oidc.enabled` is true, the chart passes `SSO_FORGEJO_URL`, `SSO_CODER_URL`, `SSO_ALLOWED_RETURN_ORIGINS` (primary web host, `ingress.extraHosts`, and enabled web channels) and, when Coder's Ingress is enabled, `SSO_CODER_SIGNOUT_URL` + `SSO_CODER_INTERNAL_URL` to the web pods, and renders `<release>-coder-signout` Ingress routing `<coder host>/pawtograder-signout` (`pathType: Exact`) to `pawtograder-web`. Signing out of Pawtograder clears Pawtograder's Supabase session first, hops through `<coder host>/pawtograder-signout` (revoking the Coder session via `POST /api/v2/users/logout` with the `Coder-Session-Token` header and clearing Coder's cookies), hops through `<forgejo url>/?pawtograder_signout=1` (`header.tmpl` executes same-origin `POST /user/logout` with Forgejo's CSRF token), and returns to `/sign-in`. Open Coder workspace tabs on `*.workspaces-*` carry a 1-minute signed app token that cannot renew once the Coder session is revoked.

Clients are registered by an admin; dynamic registration stays off. To turn this on for a release:

1. Deploy with `auth.oauthServer.enabled: true` and `coder.oidc.enabled: true`.
2. Run `scripts/setup-sso-clients.sh --api-url <api url> --forgejo-url <forgejo url> --coder-url <coder url>`. It registers both clients, writes the two Secrets, restarts Forgejo and Coder, then revokes the release's old clients: those with this release's callback URL, or the client ID in its Secret. Clients that other releases registered on the same GoTrue are left alone. If a revoke fails, setup still finishes and the script exits non-zero. Leave out the URL of an app the release doesn't install. For an app whose URL you pass, the script fails before changing anything if that app's Deployment is missing, since the app would keep its old client. Re-running it replaces the clients: it revokes an app's old client only after that app has rolled out with the new one. When an ExternalSecret owns an app's Secret (`forgejoCoderSecrets.externalSecret.forgejoOAuthPath` / `coderOIDCPath`), the script writes the client to that ExternalSecret's OpenBao path (mount `BAO_MOUNT`, default `kv`) with `bao` or `vault`, forces a sync, and restarts the app only once the Secret holds the new client ID (`SYNC_TIMEOUT`, default 120 s). The clients are named `Forgejo` and `Coder`. Don't rename them or register them by hand: the access token hook finds Coder's client by that name and its callback.
3. Deploy with `forgejo.gitea.oauth` set. Forgejo's init container needs `pawtograder-forgejo-oauth`, so it has to exist before this step.

`DISABLE_REGISTRATION: true` doesn't block account creation through this login source: Forgejo gates OAuth auto-registration only on `ENABLE_AUTO_REGISTRATION`. GoTrue requires PKCE on every authorization request. Forgejo and Coder both send it, but a Forgejo login source added with `forgejo admin auth add-oauth` against a running server sends no PKCE on its first sign-in. The subchart's init container adds the source before Forgejo starts, so this chart avoids that.

ID tokens carry `sub`, `email`, `email_verified` and `name`. Pawtograder users have no name in their auth metadata, so `name` is the email. The token has no `nickname` or `preferred_username`, so the example sets `oauth2_client.USERNAME: userid` and Forgejo names each account after the user's `sub`. `USERNAME: email` takes the part before `@`, so `alex@school-a.edu` and `alex@school-b.edu` both get `alex`; with `ACCOUNT_LINKING: disabled`, the second one's first sign-in fails with a 500. Course roles aren't in the token, so they can't map to Forgejo teams or Coder groups yet.

#### Rotating the signing key

GoTrue (v2.186.0) signs ID and access tokens with the one key in `JWT_PRIVATE_JWKS` whose `key_ops` include `sign`, puts its `kid` in the header, and publishes every asymmetric key in that list at `/auth/v1/.well-known/jwks.json` (`Cache-Control: max-age=600`). Keys are keyed by `kid`, so a new key needs a new `kid`; a repeated one silently replaces the old key. Neither app needs a restart for a rotation:

- Coder verifies the ID token (and, with access-token claims on, the access token) only in its login callback, through go-oidc, which refetches JWKS when it sees an unknown `kid`. Signed-in sessions aren't re-verified.
- Forgejo's `openidConnect` source decodes the ID token and checks `iss`, `aud` and `exp`, but not the signature, so it never reads JWKS. It trusts the token because it came from the token endpoint over TLS.

Pawtograder's own services read the keys from the `pawtograder-jwt` Secret, not from JWKS: PostgREST (`JWT_PUBLIC_JWKS`), Storage, Realtime (`JWT_REALTIME_JWKS`), and the edge functions (`JWT_SIGNING_JWK`). Each reads them at startup, and the chart doesn't roll them when the Secret changes. To rotate:

1. Add the new key to `JWT_PRIVATE_JWKS` with `key_ops: ["verify"]` and a new `kid`, and add its public half to `JWT_PUBLIC_JWKS` and `JWT_REALTIME_JWKS`. Restart auth, rest, storage and realtime.
2. Wait at least 10 minutes, for caches of the JWKS response.
3. Move `sign` to the new key, leave the old one as `["verify"]`, point `JWT_SIGNING_JWK` at the new key, and restart auth and the edge functions.
4. Keep the old key for longer than the longest token lifetime (`GOTRUE_JWT_EXP`, 1h by default; ID tokens are fixed at 1h), so about 2h.
5. Remove the old key from all three and restart the same services. A session still holding an old access token gets one 401 and recovers by refreshing.

### Cloning private repositories

Coder's one external auth slot serves GitHub. A second provider needs an enterprise license, and the slot is worth more to GitHub than to Forgejo: Pawtograder runs Forgejo and can mint a student's token through its admin API, but on GitHub it could only push as a bot, which `handoutSyncPush` classifies as handout machinery and never turns into a submission. Forgejo workspaces therefore get their token as a Coder user secret that `workspace-open` writes (see "Coder" above), and never link anything.

With `coder.externalAuth.github.enabled`, `pawtograder-coder-env` gets a `github`-type provider 0 (`CODER_EXTERNAL_AUTH_0_*`, ID `coder.externalAuth.github.id`, default `github`). Coder defaults this type's authorize, token, validate and regex settings to github.com's, so the chart sets only the ID, type and display name. Each student links GitHub in Coder once, at `<coder url>/external-auth/github`. Because they already authorize the same App when they sign in to Pawtograder, the grant may cover it with no consent screen at all. Coder stores the token, refreshes it, and hands it to the workspace's git through the agent's `GIT_ASKPASS`. It's a different thing from signing in to Coder with Pawtograder (`coder.oidc`): neither needs the other.

The client ID and secret come from `pawtograder-coder-external-auth` (`CODER_EXTERNAL_AUTH_0_CLIENT_ID`, `CODER_EXTERNAL_AUTH_0_CLIENT_SECRET`). With `forgejoCoderSecrets.externalSecret.enabled`, an ExternalSecret syncs it from `forgejoCoderSecrets.externalSecret.coderExternalAuthPath` (properties `client_id`, `client_secret`). Like the SSO clients' ExternalSecret, it uses `creationPolicy: Orphan`, so the client survives the path being removed. A `kv put` replaces the whole secret, so the render refuses a path that is also `forgejoPath`, `coderPath`, `forgejoOAuthPath`, `coderOIDCPath` or `runnerPath`. The render also fails with an overlay's `coder.coder.envFrom` missing the Secret, with `coder.coder.env` setting its own provider 0, and with the removed `coder.externalAuth.forgejo` still set.

coderd exits at startup when a provider has no client ID, so wire the App before turning the provider on:

1. Add `https://<coder url>/external-auth/github/callback` to the Pawtograder GitHub App's callback URLs. The App already carries Contents read and write, which covers clone and push, and a user-to-server token reaches the repositories both the App and the student can access, so an org install plus org membership is enough.
2. Write the App's client ID and secret to `<prefix>/coder-external-auth-<env>` in OpenBao as `client_id` and `client_secret`.
3. Deploy with `coder.externalAuth.github.enabled: true` and `coderExternalAuthPath` set. Coder reads the client ID only at startup, so wait until `kubectl -n <namespace> get secret pawtograder-coder-external-auth -o jsonpath='{.data.CODER_EXTERNAL_AUTH_0_CLIENT_ID}' | base64 -d` prints the GitHub App's client ID, then `kubectl -n <namespace> rollout restart deploy/coder`. The Coder subchart doesn't roll its pod when `pawtograder-coder-env` changes.

The workspace template declares the provider with `optional = true`, so an unlinked GitHub account never blocks a Forgejo workspace. Coder refuses to create a workspace from a template that declares a provider without `optional` until the owner has linked it, returning 403 with the validation `{"field": "external_auth", "detail": "<id>"}` even when an admin creates the workspace for the student; `workspace-open`'s own check against `templateversions/{id}/external-auth` carries that load instead. `repo_url` accepts a repository on Forgejo's public URL or on `github_url` (`https://github.com` by default). For a GitHub repository the clone script has no credentials file, so it checks the link with `coder external-auth access-token` and leaves the token itself to `GIT_ASKPASS`. With `coder.externalAuth.github.enabled` off, the edge functions get no `CODER_GITHUB_AUTH_ID` and `workspace-open` refuses a GitHub repository before creating anything. Coder and GitHub work without Forgejo too: `workspace-open` then refuses only Forgejo repositories, with a 503.

Upgrading from a release that ran the removed `coder.externalAuth.forgejo`: that provider left a Secret `pawtograder-coder-external-auth` holding `CODER_EXTERNAL_AUTH_0_CLIENT_ID` and `CODER_EXTERNAL_AUTH_0_CLIENT_SECRET`, and coderd still mounts it through the optional `pawtograder-coder-external-auth` `envFrom` entry in `coder.coder.envFrom`. With the new provider off, coderd reads a provider 0 that has no ID and exits at startup with `external auth provider "" doesn't have a valid id` (this is what broke staging in #1357). Remove `coder.externalAuth.forgejo` from your values in any case: the render refuses it. Unless you're turning on `coder.externalAuth.github`, also clean up the Secret before the upgrade, which waits for Coder to become healthy: with an ExternalSecret managing the Secret, clear `forgejoCoderSecrets.externalSecret.coderExternalAuthPath` and `kubectl -n <namespace> delete externalsecret pawtograder-coder-external-auth`, since its `Orphan` policy would otherwise leave the Secret in place; then `kubectl -n <namespace> delete secret pawtograder-coder-external-auth`. Run the upgrade after that.

### NetworkPolicy

With `networkPolicy.enabled`, the chart adds the same rules for Forgejo, Coder and their `*-db` Postgres, whose subchart pods the chart's own policies don't select: ingress only from this release's pods and, for Forgejo and Coder, the ingress controller, plus `networkPolicy.monitoringNamespaceSelector` to Forgejo's HTTP port when `monitoring.enabled` and `forgejo.gitea.metrics.enabled` are both on. Job pods in `forgejoRunner.jobNamespace` may reach Forgejo's HTTP port and nothing else in the release, and Forgejo or Coder may reach this chart's Postgres when they use it. That workspace policy has `helm.sh/resource-policy: keep`. Terraform creates workspace pods, so no release object owns them, and they keep running after `coder.enabled` goes off or the release is uninstalled; the policy stays to keep them confined. Remove them with `kubectl -n <workspace namespace> delete pod -l app.kubernetes.io/name=coder-workspace --wait`. The namespace is `coderBootstrap.workspaceNamespace`, or the release's. Check that `kubectl -n <workspace namespace> get pod -l app.kubernetes.io/name=coder-workspace` lists nothing before you delete `pawtograder-apps-coder-workspaces` there. Coder workspace pods, in whichever namespace they run, take no ingress; Coder then relays their traffic over each agent's outbound connection. Their egress is limited like the Actions jobs': DNS, the ingress controller's namespace (agents connect through `CODER_ACCESS_URL`), and the internet minus `coderBootstrap.workspaces.networkPolicy.privateCidrs`. If the access URL resolves to a private address that isn't the in-cluster ingress controller, allow it under `extraEgress`. Each workspace may write `coderBootstrap.workspaces.ephemeralStorageLimit` (4Gi) outside its home volume.

### Isolating jobs and workspaces

Actions job pods and Coder workspaces run code that students write, and a workspace gives them a shell. These pods don't carry the release's labels, so the release's own NetworkPolicies don't cover them, and only their egress policies constrain them: `forgejoRunner.networkPolicy` for job pods and the workspace policy under `networkPolicy.enabled`. Those are Kubernetes NetworkPolicies, so they hold only on a CNI that enforces them and only while no other policy allows the pods more. Cilium unions the allows of every policy that selects a pod, so one cluster-wide allow undoes them. Without that limit, a job or workspace can reach every Service in the cluster, and three in this release have no authentication of their own:

- `meta` (postgres-meta) connects as `postgres`, and its `POST /query` runs any SQL, including changes to grades.
- `studio` has no login inside the cluster; its basic auth is only on the Ingress.
- With `monitoring.enabled` and `kong.metricsListener: admin`, Kong's admin API listens on `:8001`, and its `POST /config` replaces every route.

So the render refuses `forgejoRunner.enabled` or `coder.enabled` unless one of these holds:

1. `meta.enabled` and `studio.enabled` are `false`, and Kong's admin API is off (`monitoring.enabled: false`, or `kong.metricsListener: status`, which serves Kong's metrics from its read-only status API). `examples/values-forgejo-coder.yaml` does this.
2. `networkPolicy.cilium.enabled: true`, described below.
3. `networkPolicy.cniEnforcesEgress: true`, which asserts that the CNI enforces the chart's egress NetworkPolicies and that nothing else allows these pods more. The render then also requires those policies (`forgejoRunner.networkPolicy.enabled`, and `networkPolicy.enabled` for workspaces).

| Control | Enforced by | What it does |
| --- | --- | --- |
| Job pod and workspace NetworkPolicies | the CNI, if it enforces them and nothing allows more | allow DNS, Forgejo (jobs) or coderd and the ingress controller (workspaces), and the internet minus `privateCidrs` |
| `networkPolicy.cilium.enabled` | Cilium `egressDeny`, which wins over any allow | denies every pod in another namespace except kube-dns (and, for workspaces, the ingress controller's namespace), every release pod other than Forgejo's HTTP port or coderd's 8080/8443, every other pod in the job or workspace namespace, every node port but 80 and 443 (the kube-apiserver, kubelet and etcd among them), and `privateCidrs` |
| `forgejoRunner.jobNamespace` | Kubernetes RBAC | the dispatcher can create pods, and so mount Secrets, only in the job namespace |
| Job pod and workspace specs | the kubelet | no service account token, uid 1000, all capabilities dropped |
| The guard above | `helm template` / `helm upgrade` | refuses the apps while nothing above covers meta, Studio and Kong's admin API |

`networkPolicy.cilium.enabled` renders a `CiliumNetworkPolicy` named `pawtograder-forgejo-jobs-egress-deny` in the job namespace and `pawtograder-coder-workspaces-egress-deny` in the workspace namespace, modeled on `pawtograder-ci-egress-deny` in [`docs/operations/manifests/preview-isolation.yaml`](../../docs/operations/manifests/preview-isolation.yaml). Like the workspace NetworkPolicy, the workspace one has `helm.sh/resource-policy: keep`. It needs Cilium and a deploy credential that can manage `ciliumnetworkpolicies.cilium.io` in both namespaces; where only cluster admins can, apply the output of `helm template ... --show-only templates/forgejo-coder-cilium.yaml` through them instead, and keep it in step with the chart. Because a deny wins, `extraEgress` can't reopen an address inside `privateCidrs`; to let these pods reach a LAN host, take its range out of `privateCidrs`. With coder on, `networkPolicy.ingressControllerNamespaceSelector` must be `matchLabels` only, since the deny rules exempt that namespace by its labels.

To check the deny from a job pod or workspace terminal: `pawtograder-meta.<release namespace>.svc:8080`, `pawtograder-postgres.<release namespace>.svc:5432` and `kubernetes.default.svc:443` time out, while Forgejo (from a job) or coderd (from a workspace) and `api.github.com:443` connect. Repeat it with an allow-all egress NetworkPolicy added to the job or workspace namespace; the results must not change.

Ripley runs Cilium, and a probe pod there showed the runner NetworkPolicy isn't enforced. The Ripley install as configured is not safe for real students. With meta, Studio and Kong's admin API off the render accepts it, but job pods and workspaces can still reach Postgres's port, the other release pods, and whatever else on the cluster and the LAN Ripley's policies allow. Don't give it real students until the Cilium deny is in place and passes the check above.

## Realtime sizing

The chart sizes realtime for ~600 concurrent websocket connections out of the
box (3 pods × ~1 GiB each). Raise `realtime.replicas` to scale further; pods
discover each other through the headless Service for fan-out across the
cluster.

## Postgres standby

The chart can run an optional streaming standby (`postgres.replica`) backed by
WAL-G archiving (`postgres.walg`). It is a warm manual failover target and
read-only service, not automatic HA: promotion is operator-driven to avoid
split-brain against the shared WAL archive. See
[`docs/operations/point-in-time-recovery.md`](../../docs/operations/point-in-time-recovery.md).

## Required postgres extensions

The chart uses the `supabase/postgres:17` image, which already ships every
extension pawtograder relies on (pgmq, pg_cron, pg_net, pg_graphql, pgaudit,
plpgsql, plpgsql_check, pg_tle, supautils, timescaledb). These are listed in
`postgres.sharedPreloadLibraries`; do not remove items unless you also remove
their consumers in the migration set.

## Migrations

A pre-install / pre-upgrade Helm hook runs the migrations Job, which connects
to postgres and applies `supabase/migrations/*` in order. The image must be
prebuilt with the migration files baked in; reference it via
`migrations.image`.

## Audit-table partitions

Pawtograder's `audit` table is partitioned by date and requires the
`audit_maintain_partitions()` SQL function to run periodically. The chart
ships an `auditPartitions` CronJob (default: 03:00 UTC daily) that calls it.
Disable via `auditPartitions.enabled=false` only if you handle this elsewhere.

## Values reference

See [`values.yaml`](./values.yaml) for the full set of values, organized by
component. Common knobs:

```yaml
global:
  hostname: pawtograder.example.com
  apiOnSeparateHost: true # api.<hostname> vs path-based
  nodeSelector: {} # default placement for every pod
  tolerations: []
  imagePullSecrets: []

ingress:
  enabled: true
  className: ""
  tls:
    enabled: true
    secretName: pawtograder-tls

postgres:
  persistence:
    storageClass: ""
    size: 50Gi
  resources: { ... }

realtime:
  replicas: 3
  spreadAcrossNodes: true # podAntiAffinity hint
```

## Handout sync worker

`handoutSyncWorker` (default off) runs the git-based handout sync from
[`docs/operations/handout-sync-worker.md`](../../docs/operations/handout-sync-worker.md) as its own
Deployment: plain Deno plus a pinned git, built from
`images/handout-sync-worker/Dockerfile`. It differs from the edge functions in
ways an operator has to know about:

- Its environment is an allowlist of `secretKeyRef`s, not `envFrom`. If the
  GitHub App keys live outside `pawtograder-edge-functions`, name that Secret in
  `handoutSyncWorker.secretSources.github`.
- With `forgejo.enabled` it also runs git on this release's Forgejo, as the
  account in `FORGEJO_WORKER_USERNAME` and `FORGEJO_WORKER_TOKEN`. Put both keys
  in a Secret of their own and name it in `handoutSyncWorker.secretSources.forgejo`.
  The default is `secrets.names.edgeFunctions`, which gives the edge functions
  the token too. The chart adds Forgejo's Service to the worker's `--allow-net`
  and egress policy.
- Enabling it requires its image tag to exist. `release-images.yml` checks this
  for the staging deploy, and for the chart release when a shipped values file
  enables the worker. A deploy from your own values is not checked: a missing
  image shows up as an ImagePullBackOff on this Deployment.
- It ships its own ingress and egress policy. Ingress admits only the metrics
  port from the monitoring namespace; HTTPS egress never reaches private
  (RFC 1918, CGNAT, link-local) addresses. The plain `NetworkPolicy` form needs
  `handoutSyncWorker.networkPolicy.clusterCIDRs`; the `CiliumNetworkPolicy` form
  (`networkPolicy.cilium.enabled`) narrows HTTPS to GitHub by FQDN instead.
  Any other public HTTPS host the worker must reach (Sentry, Upstash) goes in
  `handoutSyncWorker.networkPolicy.cilium.extraFQDNs` (when Cilium is enabled;
  the plain `NetworkPolicy` already permits public TCP 443). If the endpoint has
  a private address, add an explicit allow rule in
  `handoutSyncWorker.networkPolicy.extraEgress` (plain `NetworkPolicy`) or
  `handoutSyncWorker.networkPolicy.cilium.extraEgress` (`CiliumNetworkPolicy`).
- `/work` is a 32Gi `emptyDir` per pod (3 × `maxRepoKib` per concurrent job,
  above the cache eviction mark), and the chart sets the pod's
  `ephemeral-storage` request to `/work` plus `/tmp`, so nodes need the disk.
- On SIGTERM it waits up to `shutdownGraceSeconds` (240s) for in-flight syncs,
  then aborts them; their messages redeliver after the visibility timeout and
  converge. `terminationGracePeriodSeconds` (300s) is the backstop above that.

## Monitoring (metrics + logs)

Gated behind `monitoring.enabled` (default `false`). When enabled, the
chart emits Prometheus Operator CRs and Grafana-discoverable ConfigMaps
that the cluster's observability stack picks up — it does **not** deploy
Prometheus or Grafana itself.

### Cluster prerequisites

- A Prometheus instance managed by `prometheus-operator` (kube-prometheus-stack
  works out of the box). Its `serviceMonitorSelector` must permit
  `ServiceMonitor` CRs in this namespace.
- Grafana with the `kiwigrid/k8s-sidecar` discovery sidecar (kps-grafana ships
  it). Dashboards are mounted from any namespace via
  `grafana_dashboard: "1"` ConfigMaps.

### What gets scraped

| Component        | Path / port              | Auth                                     |
|------------------|--------------------------|------------------------------------------|
| postgres         | `:9187 /metrics` (sidecar) | none (ClusterIP, in-pod sidecar)         |
| storage-api      | `:5000 /metrics`         | none (already exposes Prometheus format) |
| edge-functions   | `:9000 /metrics`         | none                                     |
| auth (GoTrue)    | `:9100 /metrics`         | `GOTRUE_METRICS_EXPORTER=prometheus` (separate port; `:9999` is the API) |
| kong             | `:8001 /metrics` (admin), or `:8100 /metrics` (status) with `kong.metricsListener: status` | none. The admin API also accepts `POST /config`, which replaces Kong's routes; the status API is read-only |
| realtime         | `:4000 /metrics`         | HS256 JWT in `pawtograder-jwt:REALTIME_METRICS_BEARER` |
| supavisor        | `:4000 /metrics`         | HS256 JWT in `pawtograder-jwt:SUPAVISOR_METRICS_BEARER` |
| web (Next.js)    | `:3000 /api/metrics`     | bearer in `pawtograder-jwt:METRICS_SCRAPE_TOKEN` |
| metrics-leader   | `:3000 /api/metrics`     | same bearer (only when `web.metricsLeader.enabled`) |
| handout-sync-worker | `:9464 /metrics`       | none: no Kong route, no Ingress (only when `handoutSyncWorker.enabled`) |

### Workflow metrics and the metrics leader

The four `web_workflow_*` families behind the workflow panels on the
**App Business** dashboard are DB-derived global aggregates: every pod that
refreshes them runs the same `metrics_workflow_*` RPCs over the same rows and
exports the same values. So exactly one pod in the release may hold
`METRICS_WORKFLOW_REFRESH_LEADER`, or the queries multiply and `sum()`
over-counts. There are two ways to arrange that, and which one is right is
purely a function of `web.replicas`:

| `web.replicas` | Use | Why |
|---|---|---|
| 1 | `web.workflowMetricsLeader: true` | Free. No extra pod, no extra memory, and `templates/validations.yaml` refuses the flag above one replica so it cannot silently start double-counting. Correct for previews and small single-replica installs. **Not deprecated.** |
| > 1 | `web.metricsLeader.enabled: true` | Renders `templates/web-metrics-leader.yaml`: a dedicated 1-replica Deployment running the same web image, under component `metrics-leader`, with its own Service and ServiceMonitor. |

Setting both is refused. So is `monitoring.enabled: true` with
`web.replicas > 1` and neither — that combination ships a dashboard with nine
permanently empty panels, which reads exactly like "no workflow runs happened".
Acknowledge it deliberately with `monitoring.allowMissingWorkflowMetrics: true`
if you do not want the metrics.

Two things about the leader Deployment are structural rather than tuning:

- **`replicas` is not exposed as a value.** It is the literal `1`. A second
  replica doubles the query load on `public.workflow_runs` and double-counts
  every gauge — the precise failure the workload exists to prevent.
- **The rollout strategy is `Recreate`.** RollingUpdate would run two leaders for
  the few seconds of every deploy. A few seconds of gauge staleness is free
  against the 300s default refresh interval.

The `metrics-leader` component label is what keeps the pod off every
user-traffic path: the web Service, the Ingress backend, the web ServiceMonitor,
the `allow-ingress-controller` NetworkPolicy, the PDB, web pod anti-affinity and
the `helm test` smoke job all select `component: web` or the web Service by name.
The release-wide `allow-monitoring` NetworkPolicy does include it, so it is
scrapeable. No metric relabeling is configured, and none is needed: a prom-client
labelled gauge that was never `.set()` emits zero samples, so ordinary web pods
contribute nothing to a `sum()` over the workflow families by construction.

Independently of scrape frequency, the app throttles the actual DB refresh to
`web.metricsLeader.refreshIntervalSeconds` (rendered as
`METRICS_WORKFLOW_REFRESH_INTERVAL_SECONDS`, default 300). That is the only bound
that survives a second Prometheus, a hand-edited ServiceMonitor, or a `curl` loop
against `/api/metrics`. A failed refresh does not arm the throttle, so a database
blip is retried on the next scrape rather than backed off for five minutes.

The postgres exporter ships custom queries that surface pawtograder-specific
gauges (active submissions per class, help_request queue depth, total class
count, top-20 statements, table sizes). See
`templates/monitoring.yaml` for the full query set; dashboards reference
these metric names directly.

### Dashboards

Seven dashboards land in the Grafana **Pawtograder** folder when
`monitoring.enabled=true`:

| UID                              | Title              | Covers                                    |
|----------------------------------|--------------------|-------------------------------------------|
| `pawtograder-stack-overview`     | Stack Overview     | pod readiness, restart-count, error rate, p95 latency |
| `pawtograder-postgres`           | Postgres Deep Dive | cache hit, replication lag, top statements, table sizes |
| `pawtograder-realtime`           | Realtime Fanout    | connection churn, broadcast rate, Erlang VM load |
| `pawtograder-edge-functions`     | Edge Functions     | per-function RPS / p95 / errors           |
| `pawtograder-app-business`       | App Business       | submissions/min, grading actions, queue depth, per-class views |
| `pawtograder-rate-limiting`      | Rate Limiting & Queues | GitHub Bottleneck backpressure, circuit-breaker state, async worker + dead-letter queue depths |
| `pawtograder-edge-soak`          | Edge Soak / Resilience | edge HPA scaling, per-pod memory / OOMKills, worker cancel/kill events, function errors + throughput |

Toggle individual dashboards via `monitoring.dashboards.{stackOverview,
postgresDeepDive, realtimeFanout, edgeFunctions, appBusiness, rateLimiting,
edgeSoak}: false` if your platform team owns them out-of-band.

### Logs

Log collection is **cluster-level**, not chart-level — DaemonSets and
their `pods/log` RBAC are inherently cluster-scoped, so a per-PR helm
release can't install them. The pawtograder chart contributes nothing
for log shipping; instead, the cluster runs:

- One **Loki** single-binary StatefulSet at `loki.monitoring:3100`
- One **Alloy** DaemonSet across every node, scoped (by namespace regex)
  to `pawtograder-.*|monitoring`. Onboard a new app by extending the
  regex in `monitoring/alloy-config`.

Both are deployed separately at the cluster level (the operator's
`k8s/apps/monitoring/` directory or equivalent — not in this chart).
Querying:

```logql
{namespace="pawtograder-preview-pr-741"}
{namespace=~"pawtograder-.*", component="realtime"} |= "error"
{namespace="pawtograder-preview-pr-741", level="error"}
```

The Alloy pipeline best-effort parses pino-style JSON (level, msg) and
promotes `level` as a Loki label. Pod labels — `component` and
`instance` — are joined onto every line by the discovery relabel. To
get the most out of log queries from the web app, structure your
console output as JSON (e.g. pino).

### Secrets

When `monitoring.enabled=true`, these additional keys are required in
`pawtograder-jwt`:

| Key                          | Purpose                                  | Generated by      |
|------------------------------|------------------------------------------|-------------------|
| `REALTIME_METRICS_BEARER`    | Scrapes `realtime:/metrics`              | autogenerate / `GenerateJwtKeys.ts` |
| `SUPAVISOR_METRICS_BEARER`   | Scrapes `supavisor:/metrics` (if enabled)| autogenerate / `GenerateJwtKeys.ts` |
| `METRICS_SCRAPE_TOKEN`       | Scrapes `web:/api/metrics`               | autogenerate / `GenerateJwtKeys.ts` |

Both `secrets.autogenerate=true` and `scripts/GenerateJwtKeys.ts` emit
these alongside the existing key bundle.

### App-level metrics

The Next.js web app uses `prom-client`. Custom counters/histograms live in
`lib/metrics.ts` and are exposed at `/api/metrics` (Node-runtime route,
bearer-gated). Helpers:

```ts
import { timeHttp, timeRpc, getMetrics } from "@/lib/metrics";

// Wrap a route handler — observes web_http_request_duration_seconds.
export async function POST(req: NextRequest) {
  return timeHttp("/api/discord/webhook", "POST", () => handler(req));
}

// Increment business counters as events happen.
const m = await getMetrics();
m?.submissionCreated.inc({ class_id: String(classId) });
```

Default Node metrics (`process_*`, `nodejs_*`, GC, event loop lag) are
auto-collected under the `web_` prefix.

## Compatibility

- Kubernetes >= 1.27
- Helm >= 3.14
- Tested with the supabase/postgres 17.x line.

## License

GPL-3.0-only. See [LICENSE](../../LICENSE).
