# Seed for Next's incremental build cache (.next/cache), supplied as an IMAGE
# rather than a BuildKit cache mount.
#
# A `--mount=type=cache` lives in the builder's local state, and CI here creates
# a fresh `docker-container` buildx builder on every run (both the
# pawtograder-ci runner set and Khoury's pawtograder-infra-runner-set), so such
# a mount is empty every time and buys nothing. A registry image is pulled, so
# it survives an ephemeral builder.
#
# Defaults to the `next-cache-empty` stage below, which is what a clean build
# gets: BuildKit resolves `FROM ${NEXT_CACHE_IMAGE}` to a STAGE when the value
# names one, and to a registry image otherwise. So this is a no-op unless a
# caller passes a published cache image.
ARG NEXT_CACHE_IMAGE=next-cache-empty

FROM node:22-bookworm-slim AS deps
WORKDIR /app
COPY package.json package-lock.json ./
# Retry npm ci to absorb transient download flakes — particularly the
# `supabase` dev-dep's postinstall script, which fetches the supabase CLI
# tarball from github.com/releases and occasionally truncates mid-stream
# (Z_DATA_ERROR: incorrect header check). The retries here cover both
# npm's own fetcher (npm config) and the postinstall scripts (outer loop).
RUN npm config set fetch-retries 5 \
 && npm config set fetch-retry-mintimeout 10000 \
 && npm config set fetch-retry-maxtimeout 60000 \
 && success=0 \
 && for i in 1 2 3; do \
      if npm ci; then success=1; break; fi; \
      echo "npm ci attempt $i failed; sleeping 10s"; \
      sleep 10; \
    done \
 && test "$success" -eq 1

# Empty fallback, so a build that passes no NEXT_CACHE_IMAGE still resolves.
# Reuses the node base that deps already pulled, so it costs a mkdir, not a pull.
FROM node:22-bookworm-slim AS next-cache-empty
RUN mkdir -p /next-cache

FROM ${NEXT_CACHE_IMAGE} AS next-cache

FROM node:22-bookworm-slim AS builder
WORKDIR /app

# node:22-bookworm-slim ships no system CA bundle at all — /etc/ssl/certs is
# empty and ca-certificates is not installed. Node does not care, because it has
# its own CA list compiled in, which is why `npm ci` has always worked and why
# nothing noticed. sentry-cli is a native libcurl binary, not Node, so it reads
# the system bundle and without it every source map upload dies with curl error
# 60 "unable to get local issuer certificate" — see build 730, which uploaded
# nothing and still went green.
#
# apt over http needs no CA itself, so this bootstraps cleanly. Retries because
# this builds on a network that has already eaten one package mirror.
RUN apt-get -o Acquire::Retries=3 update \
 && apt-get -o Acquire::Retries=3 install -y --no-install-recommends ca-certificates \
 && rm -rf /var/lib/apt/lists/* \
 && test -s /etc/ssl/certs/ca-certificates.crt

COPY --from=deps /app/node_modules ./node_modules
COPY . .

# Restore the previous build's .next/cache. This does NOT make the layer cache
# hit -- `COPY . .` above already invalidates everything below it on any source
# change, which is exactly why layer caching cannot speed this build up. What it
# does is let `npm run build` reuse Next's own per-module compilation cache, so
# only the modules that actually changed are recompiled.
COPY --from=next-cache /next-cache ./.next/cache

# Build-time args that Next.js inlines into the client bundle
ARG NEXT_PUBLIC_SUPABASE_URL=""
ARG NEXT_PUBLIC_SUPABASE_ANON_KEY=""
ARG NEXT_PUBLIC_GITHUB_OAUTH_CLIENT_ID=""
ARG NEXT_PUBLIC_PAWTOGRADER_WEB_URL=""
ARG NEXT_PUBLIC_SENTRY_DSN=""
# Pre-rename name of NEXT_PUBLIC_SENTRY_DSN, still honored (with a warning) for one release.
ARG NEXT_PUBLIC_BUGSINK_DSN=""
# Sentry environment for browser events (e.g. "preview"). Server-side code reads
# SENTRY_ENVIRONMENT at runtime; the browser bundle only sees NEXT_PUBLIC_* values.
ARG NEXT_PUBLIC_SENTRY_ENVIRONMENT=""
ARG NEXT_PUBLIC_POSTHOG_KEY=""
ARG NEXT_PUBLIC_POSTHOG_HOST=""
ARG NEXT_PUBLIC_POSTHOG_UI_HOST=""
ARG NEXT_PUBLIC_ENABLE_SIGNUPS=""
ARG NEXT_PUBLIC_GIT_COMMIT_SHA=""
# A/B deployment channels (see utils/channels.ts). PAWTOGRADER_CHANNEL identifies
# the build's channel ("" => stable). CHANNEL_HOST_SUFFIX enables per-course
# host-redirect routing in middleware and also derives the cross-channel auth
# cookie scope (".<suffix>"). Both empty by default => routing disabled.
ARG NEXT_PUBLIC_PAWTOGRADER_CHANNEL=""
ARG NEXT_PUBLIC_CHANNEL_HOST_SUFFIX=""
ARG SENTRY_RELEASE=""
# Source map upload target. Set SENTRY_URL to the self-hosted Sentry base URL to
# upload there (and SENTRY_IS_BUGSINK=1 if that is still a Bugsink, which lacks
# the release API); leave it empty to skip upload entirely. sentry.io is never a
# valid target — a token without a URL is an error, not a silent upload to the
# SaaS endpoint. The auth token is NOT an ARG — it arrives as a BuildKit secret below.
ARG SENTRY_URL=""
ARG SENTRY_IS_BUGSINK=""
ARG SENTRY_ORG=""
ARG SENTRY_PROJECT=""
# Cache key for the build layer that performs the upload. BuildKit deliberately
# leaves secret *contents* out of the cache key, and both image workflows import
# and export layer caches, so a build of the same commit that ran before the
# token was wired can otherwise be replayed from cache — reusing the layer and
# skipping the upload permanently. Any non-secret value that changes when the
# upload configuration changes works (a token fingerprint, the CI run id);
# builds that mount sentry_auth_token are required to pass one.
ARG SENTRY_UPLOAD_ID=""
ARG SUPABASE_URL=""

ENV NEXT_PUBLIC_SUPABASE_URL=$NEXT_PUBLIC_SUPABASE_URL \
    NEXT_PUBLIC_SUPABASE_ANON_KEY=$NEXT_PUBLIC_SUPABASE_ANON_KEY \
    NEXT_PUBLIC_GITHUB_OAUTH_CLIENT_ID=$NEXT_PUBLIC_GITHUB_OAUTH_CLIENT_ID \
    NEXT_PUBLIC_PAWTOGRADER_WEB_URL=$NEXT_PUBLIC_PAWTOGRADER_WEB_URL \
    NEXT_PUBLIC_SENTRY_DSN=$NEXT_PUBLIC_SENTRY_DSN \
    NEXT_PUBLIC_BUGSINK_DSN=$NEXT_PUBLIC_BUGSINK_DSN \
    NEXT_PUBLIC_SENTRY_ENVIRONMENT=$NEXT_PUBLIC_SENTRY_ENVIRONMENT \
    NEXT_PUBLIC_POSTHOG_KEY=$NEXT_PUBLIC_POSTHOG_KEY \
    NEXT_PUBLIC_POSTHOG_HOST=$NEXT_PUBLIC_POSTHOG_HOST \
    NEXT_PUBLIC_POSTHOG_UI_HOST=$NEXT_PUBLIC_POSTHOG_UI_HOST \
    NEXT_PUBLIC_ENABLE_SIGNUPS=$NEXT_PUBLIC_ENABLE_SIGNUPS \
    NEXT_PUBLIC_GIT_COMMIT_SHA=$NEXT_PUBLIC_GIT_COMMIT_SHA \
    NEXT_PUBLIC_PAWTOGRADER_CHANNEL=$NEXT_PUBLIC_PAWTOGRADER_CHANNEL \
    NEXT_PUBLIC_CHANNEL_HOST_SUFFIX=$NEXT_PUBLIC_CHANNEL_HOST_SUFFIX \
    SENTRY_RELEASE=$SENTRY_RELEASE \
    SENTRY_URL=$SENTRY_URL \
    SENTRY_IS_BUGSINK=$SENTRY_IS_BUGSINK \
    SENTRY_ORG=$SENTRY_ORG \
    SENTRY_PROJECT=$SENTRY_PROJECT \
    SENTRY_UPLOAD_ID=$SENTRY_UPLOAD_ID \
    SUPABASE_URL=$SUPABASE_URL \
    NEXT_TELEMETRY_DISABLED=1 \
    NEXT_OUTPUT_STANDALONE=true

# Fail fast if critical build arg is missing
RUN test -n "$NEXT_PUBLIC_PAWTOGRADER_WEB_URL" \
    || (echo "ERROR: NEXT_PUBLIC_PAWTOGRADER_WEB_URL build arg is required" && exit 1)

# The Sentry auth token is a BuildKit secret, not an ARG, so it never lands in
# an image layer or `docker history`. The mount is optional: without a token the
# bundler plugin still emits and injects debug IDs, it just skips the upload.
# Empty ARGs are unset rather than exported as "" — the plugin only falls back to
# sentry.io when SENTRY_URL is nullish, and "" would be treated as a real URL.
RUN --mount=type=secret,id=sentry_auth_token \
    set -eu; \
    [ -n "${SENTRY_URL:-}" ] || unset SENTRY_URL; \
    [ -n "${SENTRY_ORG:-}" ] || unset SENTRY_ORG; \
    [ -n "${SENTRY_PROJECT:-}" ] || unset SENTRY_PROJECT; \
    if [ -s /run/secrets/sentry_auth_token ]; then \
      if [ -z "${SENTRY_URL:-}" ]; then \
        echo "ERROR: sentry_auth_token was supplied without SENTRY_URL. The bundler" >&2; \
        echo "       plugin treats a missing URL as sentry.io, so this would ship" >&2; \
        echo "       private source maps to the SaaS endpoint. Pass the Sentry base" >&2; \
        echo "       URL as SENTRY_URL, or drop the secret to skip the upload." >&2; \
        exit 1; \
      fi; \
      if [ -z "${NEXT_PUBLIC_SENTRY_DSN:-}${NEXT_PUBLIC_BUGSINK_DSN:-}" ]; then \
        echo "ERROR: sentry_auth_token was supplied without NEXT_PUBLIC_SENTRY_DSN." >&2; \
        echo "       The DSN is what enables the bundler plugin that performs the" >&2; \
        echo "       upload, so without it this build would report an upload and" >&2; \
        echo "       send nothing. It is also what makes the app report the errors" >&2; \
        echo "       the maps would symbolicate." >&2; \
        exit 1; \
      fi; \
      if [ -z "${SENTRY_UPLOAD_ID:-}" ]; then \
        echo "ERROR: sentry_auth_token was supplied without SENTRY_UPLOAD_ID. Secret" >&2; \
        echo "       contents are not part of the BuildKit cache key, so this layer" >&2; \
        echo "       could be served from a cached build that skipped the upload." >&2; \
        echo "       Pass any non-secret value that changes with the upload config" >&2; \
        echo "       (a token fingerprint, the CI run id) as SENTRY_UPLOAD_ID." >&2; \
        exit 1; \
      fi; \
      SENTRY_AUTH_TOKEN="$(cat /run/secrets/sentry_auth_token)"; \
      export SENTRY_AUTH_TOKEN; \
      echo "sentry: uploading source maps to $SENTRY_URL (project ${SENTRY_PROJECT:-pawtograder-web}, upload id $SENTRY_UPLOAD_ID)"; \
    else \
      echo "sentry: no auth token supplied, skipping source map upload"; \
    fi; \
    NODE_OPTIONS=--max-old-space-size=8000 npm run build

# Next always writes .next/cache, but make that explicit so the export stage
# below cannot fail on a configuration that skips it.
RUN mkdir -p /app/.next/cache

# Publishable cache image: nothing but the cache directory, on scratch. Push
# this to a `:<branch>` tag and feed it back as NEXT_CACHE_IMAGE next run.
#
# Build it with `--target next-cache-export` in the SAME job as the web build:
# the builder still holds this run's layers, so it exports the cache directory
# without recompiling anything.
FROM scratch AS next-cache-export
COPY --from=builder /app/.next/cache /next-cache

FROM node:22-bookworm-slim AS runner
WORKDIR /app
ENV NODE_ENV=production PORT=3000 HOSTNAME=0.0.0.0 NEXT_TELEMETRY_DISABLED=1

# Non-root user for security
RUN groupadd --system --gid 1001 appgroup \
    && useradd --system --uid 1001 --gid appgroup appuser

# Copy standalone server + static assets + public files
COPY --from=builder --chown=appuser:appgroup /app/.next/standalone ./
COPY --from=builder --chown=appuser:appgroup /app/.next/static ./.next/static
COPY --from=builder --chown=appuser:appgroup /app/public ./public

USER appuser
EXPOSE 3000
CMD ["node", "server.js"]
