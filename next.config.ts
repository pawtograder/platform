import type { NextConfig } from "next";
import path from "node:path";
import { withSentryConfig } from "@sentry/nextjs";

// An E2E build (never production: the chart refuses E2E_ENABLE there) needs a DSN, or the SDK
// never starts and the bug reporter's specs capture no envelopes. When the build sets none, use
// the stub those specs listen on (STUB_SENTRY_DSN in tests/e2e/bugReport/stubSentry.ts). This
// keeps the specs independent of the workflow file, which pull_request_target reads from the
// default branch.
if (process.env.E2E_ENABLE === "true" && !process.env.NEXT_PUBLIC_SENTRY_DSN && !process.env.NEXT_PUBLIC_BUGSINK_DSN) {
  process.env.NEXT_PUBLIC_SENTRY_DSN = "http://e2epublickey@127.0.0.1:54399/1";
}

const bundlingProfile = process.env.NEXT_BUNDLING_PROFILE ?? "worker";
const useLegacyWebpackTweaks = bundlingProfile === "legacy";
const useWebpackBuildWorker = bundlingProfile === "worker";
const disableSentryBundlingPlugin = process.env.NEXT_DISABLE_SENTRY === "1";
const isCi = process.env.CI === "1" || process.env.CI === "true";
const sentryBuildProfile = process.env.SENTRY_BUILD_PROFILE ?? (isCi ? "ci-fast" : "full");
const useFastSentryBuildProfile = sentryBuildProfile === "ci-fast";
const disableSentryComponentAnnotation =
  process.env.SENTRY_DISABLE_COMPONENT_ANNOTATION === "1" || useFastSentryBuildProfile;
const disableSentryRouteManifestInjection =
  process.env.SENTRY_DISABLE_ROUTE_MANIFEST_INJECTION === "1" || useFastSentryBuildProfile;
// Bugsink implements the source map upload endpoints that sentry-cli uses
// (chunk-upload, artifactbundle/assemble) but not the release API, so
// create/finalize 404 there. SENTRY_URL used to imply Bugsink; now that the
// target is self-hosted Sentry, which has the release API, a build still
// uploading to Bugsink says so explicitly with SENTRY_IS_BUGSINK=1.
const usingBugsink = process.env.SENTRY_IS_BUGSINK === "1";
const disableSentryReleaseCreate = process.env.SENTRY_DISABLE_RELEASE_CREATE === "1" || usingBugsink;
const disableSentryReleaseFinalize = process.env.SENTRY_DISABLE_RELEASE_FINALIZE === "1" || usingBugsink;
// The deploy step is part of that same unimplemented release API. It also has to
// be disabled explicitly: on Vercel the bundler plugin fills `release.deploy` in
// from VERCEL_TARGET_ENV whenever we leave it undefined, and then runs
// `sentry-cli releases deploys <version> new` after the upload regardless of
// whether `create` ran. Against Bugsink the release does not exist, so the deploy
// fails with "Release not found" and `errorHandler` turns that into a red build.
const disableSentryReleaseDeploy = process.env.SENTRY_DISABLE_RELEASE_DEPLOY === "1" || disableSentryReleaseCreate;
// Only `undefined` re-arms that auto-detection, so switching the deploy off means
// handing the plugin a value it reads as "set, but falsy". The published type
// admits an options object and nothing else, hence the cast.
const suppressedSentryDeploy = null as unknown as undefined;
const disableSentrySourcemaps =
  process.env.SENTRY_DISABLE_SOURCEMAPS === "1" || (useFastSentryBuildProfile && !process.env.SENTRY_AUTH_TOKEN);
const useSentryRunAfterProductionCompileHook = process.env.SENTRY_USE_RUN_AFTER_PRODUCTION_COMPILE === "1";

const optimizePackageImports = [
  "@chakra-ui/react",
  "@ark-ui/react",
  "@monaco-editor/react",
  "recharts",
  "@tabler/icons-react",
  "react-icons",
  "lucide-react",
  "date-fns",
  "lodash-es",
  "@uiw/react-md-editor",
  "react-markdown"
];

const nextConfig: NextConfig = {
  distDir: process.env.NEXT_DIST_DIR || ".next",
  output: process.env.NEXT_OUTPUT_STANDALONE === "true" ? "standalone" : undefined,
  // Shared cross-replica cache. The default Next cache is per-instance, so with
  // >1 web replica `revalidateTag()` only invalidates the pod that handled the
  // request and the others serve stale data. `cache-handler.cjs` backs the
  // cache with the shared in-cluster Redis (REDIS_URL); it degrades to a
  // per-process in-memory Map when REDIS_URL is unset, so local/dev builds are
  // unaffected. `cacheMaxMemorySize: 0` disables Next's extra default in-memory
  // layer in favour of the handler. Force-include the handler + ioredis in the
  // standalone trace so `node server.js` can require them at runtime.
  cacheHandler: path.join(process.cwd(), "cache-handler.cjs"),
  cacheMaxMemorySize: 0,
  outputFileTracingIncludes: {
    "/**": ["./cache-handler.cjs"]
  },
  images: {
    // Keep optimized local assets (header logos) cached for 24h instead of Next.js's 60s
    // default. In Next.js 15.3.6, `fetchInternalImage` passes the caller's TCP socket to
    // `MockedResponse` inside `ResponseCache.batcher`: if an uncached/revalidating browser
    // request aborts mid-navigation, `hasStreamed` never settles and that `(url, w, q, mime)`
    // cache key deadlocks for the lifetime of the server process.
    minimumCacheTTL: 86400
  },
  env: {
    // Build-time constant for the bug reporter's E2E-only hooks (the localStorage route
    // policy and the recorder harness page). Client bundles can't read E2E_ENABLE, so it is
    // inlined here; a build without E2E_ENABLE=true compiles those hooks out.
    BUG_REPORT_E2E: process.env.E2E_ENABLE === "true" ? "true" : "false"
  },
  experimental: {
    optimizePackageImports,
    ...(useWebpackBuildWorker ? { webpackBuildWorker: true } : {}),
    // Re-enable client-side Router Cache for dynamic layouts.
    //
    // Next 15 dropped `staleTimes.dynamic` from the Next-14 default of 30s
    // to 0, which means *every* client-side navigation re-fetches dynamic
    // RSC segments. Our `app/course/[course_id]/layout.tsx` is dynamic
    // because it reads `headers()` (to pull the middleware-injected
    // `X-User-ID` for the per-course role check + course-controller
    // initial-data fetch). With `dynamic: 0`, the discussion-perf trace
    // showed a stable ~4 s click-to-content gap on every thread nav,
    // dominated by re-shipping the entire `CourseControllerInitialData`
    // (profiles, user_roles, all discussion_threads, tags, lab sections,
    // …) as part of the layout RSC payload on each request.
    //
    // 30s is the old Next-14 default — restoring it lets a session of
    // intra-course navigations reuse the cached layout while still
    // picking up role / enrollment changes within a minute on idle. The
    // server-side fetch cache (see `createClientWithCaching` in
    // `lib/ssrUtils.ts`) plus its trigger-based tag revalidation still
    // governs how quickly data writes propagate; staleTimes only
    // controls how often the client re-asks the server for the same
    // logical segment.
    staleTimes: {
      dynamic: 30,
      static: 300
    }
  },
  ...(useLegacyWebpackTweaks
    ? {
        // Keep legacy memory-optimized webpack behavior available via NEXT_BUNDLING_PROFILE=legacy.
        webpack: (config, { isServer, dev }) => {
          if (config.cache && !dev) {
            config.cache = {
              ...config.cache,
              maxMemoryGenerations: 1
            };
          }

          if (!isServer) {
            config.optimization = {
              ...config.optimization,
              moduleIds: "deterministic",
              splitChunks: {
                chunks: "all",
                maxInitialRequests: 25,
                maxAsyncRequests: 30,
                cacheGroups: {
                  default: false,
                  monaco: {
                    name: "monaco-editor",
                    test: /[\\/]node_modules[\\/](@monaco-editor|monaco-editor|monaco-yaml)[\\/]/,
                    priority: 20,
                    reuseExistingChunk: true,
                    enforce: true
                  },
                  chakra: {
                    name: "chakra-ui",
                    test: /[\\/]node_modules[\\/]@chakra-ui[\\/]/,
                    priority: 15,
                    reuseExistingChunk: true,
                    enforce: true
                  },
                  charts: {
                    name: "charts",
                    test: /[\\/]node_modules[\\/](recharts|@chakra-ui\/charts)[\\/]/,
                    priority: 10,
                    reuseExistingChunk: true,
                    enforce: true
                  },
                  mdEditor: {
                    name: "md-editor",
                    test: /[\\/]node_modules[\\/]@uiw[\\/]react-md-editor[\\/]/,
                    priority: 10,
                    reuseExistingChunk: true,
                    enforce: true
                  },
                  mathjs: {
                    name: "mathjs",
                    test: /[\\/]node_modules[\\/]mathjs[\\/]/,
                    priority: 10,
                    reuseExistingChunk: true,
                    enforce: true
                  }
                }
              }
            };
          }

          if (config.optimization?.minimizer) {
            config.optimization.minimizer = config.optimization.minimizer.map((plugin: unknown) => {
              if (!plugin || typeof plugin !== "object" || !("constructor" in plugin)) {
                return plugin;
              }

              const pluginName = plugin.constructor.name;

              if (pluginName === "SwcMinify") {
                return plugin;
              }

              if (pluginName === "TerserPlugin") {
                const terserPlugin = plugin as {
                  options?: { parallel?: boolean; terserOptions?: { compress?: { passes?: number } } };
                };
                if (terserPlugin.options) {
                  terserPlugin.options.parallel = false;
                  if (terserPlugin.options.terserOptions?.compress) {
                    terserPlugin.options.terserOptions.compress.passes = 1;
                  }
                }
                return plugin;
              }

              if (pluginName === "CssMinimizerPlugin") {
                const cssPlugin = plugin as { options?: { parallel?: boolean } };
                if (cssPlugin.options) {
                  cssPlugin.options.parallel = false;
                }
                return plugin;
              }

              return plugin;
            });
          }

          if (config.resolve) {
            config.resolve.cache = false;
          }

          return config;
        }
      }
    : {})
};

// Skip Sentry webpack integration when DSN is unset (local dev) or explicitly disabled (CI speed).
// NEXT_PUBLIC_BUGSINK_DSN is the pre-rename name, still honored for one release.
const sentryDsnVariable = process.env.NEXT_PUBLIC_SENTRY_DSN
  ? "NEXT_PUBLIC_SENTRY_DSN"
  : process.env.NEXT_PUBLIC_BUGSINK_DSN
    ? "NEXT_PUBLIC_BUGSINK_DSN"
    : undefined;
if (sentryDsnVariable === "NEXT_PUBLIC_BUGSINK_DSN") {
  // eslint-disable-next-line no-console -- one-release deprecation notice
  console.warn("NEXT_PUBLIC_BUGSINK_DSN is deprecated and will stop working next release; set NEXT_PUBLIC_SENTRY_DSN");
}
const hasSentryDsn = sentryDsnVariable !== undefined;

const sentryConfig = {
  // The client already sends to `tunnel: "/api/tunnel"` (instrumentation-client.ts), a route
  // that checks the envelope's DSN before forwarding. The plugin's own tunnel route would add a
  // second, unchecked path to the ingest host.
  tunnelRoute: false,
  // `||` not `??`: the Dockerfile passes these through as ARGs that default to "".
  org: process.env.SENTRY_ORG || "pawtograder",
  project: process.env.SENTRY_PROJECT || "pawtograder-web",
  // Keep Sentry enabled in CI while reducing build-time-only instrumentation overhead.
  routeManifestInjection: disableSentryRouteManifestInjection ? false : true,
  reactComponentAnnotation: {
    enabled: !disableSentryComponentAnnotation
  },
  sourcemaps: {
    disable: disableSentrySourcemaps
  },
  // Upload maps for EVERY client chunk, not just the per-route ones.
  //
  // The SDK default is false, and `getWebpackPluginOptions` then narrows the
  // client upload to `static/chunks/pages/**` + `static/chunks/app/**`. Shared
  // and vendor chunks — `static/chunks/*`, where monaco, react, chakra and all
  // our shared components live — are excluded. Measured against the live
  // 146759be release: route chunks 163/261 covered (62%), shared+vendor 2/406
  // (0.5%). So page-level crashes symbolicated and library-level ones never
  // did, which is why the Monaco `toUrl` worker bug had to be diagnosed from
  // minified frames plus the monaco-editor source.
  //
  // Cost: those shared chunks are ~28.5 MB of JS per build plus their maps,
  // roughly 9x the client-side upload volume. That is only safe because Bugsink
  // now vacuums. It has no retention of its own — MAX_STORED_FILE_BYTES and
  // MAX_STORED_FILE_COUNT both default to None — and unbounded artifact growth
  // is exactly what filled its PVC and took error ingestion down for 3.7 days
  // in September. The daily `bugsink-vacuum` CronJob (k8s repo,
  // apps/bugsink/vacuum-cronjob.yaml) is what keeps this bounded; if that ever
  // goes away, turn this back off at the same time.
  widenClientFileUpload: true,
  useRunAfterProductionCompileHook: useSentryRunAfterProductionCompileHook,
  release: {
    create: !disableSentryReleaseCreate,
    finalize: !disableSentryReleaseFinalize,
    ...(disableSentryReleaseDeploy ? { deploy: suppressedSentryDeploy } : {})
  },
  // …but with `create: false`, `release.deploy` above never reaches the bundler
  // plugin. `withSentryConfig` resolves no release name when creation is off (it
  // avoids baking a git hash into an otherwise deterministic build), and
  // `getWebpackPluginOptions` answers a nameless release by discarding every
  // release option we passed in favour of a hardcoded
  // `{ inject: false, create: false, finalize: false }` — `deploy` dropped with
  // the rest. The plugin then sees `deploy: undefined`, restores its Vercel
  // default, and annotates a deploy onto a release that was never created.
  // `unstable_sentryWebpackPluginOptions` is spread over the computed options
  // last, so it is the only way into that branch. Mirror the hardcoded block so
  // the override changes nothing but the deploy.
  ...(disableSentryReleaseCreate
    ? {
        unstable_sentryWebpackPluginOptions: {
          release: { inject: false, create: false, finalize: false, deploy: suppressedSentryDeploy }
        }
      }
    : {}),
  // Quiet for local dev, but never while actually uploading source maps: the
  // build runs inside Docker where CI is unset, and the upload report is the
  // only evidence the upload happened at all.
  silent: !isCi && !process.env.SENTRY_AUTH_TOKEN,
  // A failed upload is otherwise only a log line: the plugin keeps compiling and
  // the build goes green having shipped no source maps. Build 730 did exactly
  // that for ~20 minutes. If a token was supplied then uploading was the point,
  // so make failure fatal; without one, nothing changes.
  ...(process.env.SENTRY_AUTH_TOKEN
    ? {
        errorHandler: (err: Error) => {
          throw err;
        }
      }
    : {}),
  disableLogger: true,
  telemetry: false
};

const sentryPluginEnabled = hasSentryDsn && !disableSentryBundlingPlugin;

// An auth token means this build intends to upload source maps, so anything that
// would quietly turn the upload into a no-op is an error. A build that reports
// "uploading" and then ships minified stack traces is the exact failure this
// change exists to remove. The Dockerfile pre-checks the same conditions to fail
// before spending a build, but the guards belong here too: the upload runs for
// any `npm run build`, not only the containerized one.
if (process.env.SENTRY_AUTH_TOKEN && !disableSentrySourcemaps) {
  // The only symbolication target is the self-hosted Sentry named by SENTRY_URL;
  // there is no sentry.io account. The bundler plugin normalizes a nullish URL to
  // https://sentry.io, so a token without a URL hands private maps to a third party.
  if (!process.env.SENTRY_URL) {
    throw new Error(
      "SENTRY_AUTH_TOKEN is set but SENTRY_URL is empty: refusing to upload source maps to sentry.io. " +
        "Set SENTRY_URL to the self-hosted Sentry base URL, or unset SENTRY_AUTH_TOKEN to skip the upload."
    );
  }
  // `withSentryConfig` is what installs the uploader, and the DSN is what turns it
  // on. Without the DSN nothing uploads — and nothing reports errors either, so
  // there would be no minified trace to symbolicate in the first place.
  if (!sentryPluginEnabled) {
    throw new Error(
      "SENTRY_AUTH_TOKEN is set but the Sentry bundler plugin is disabled " +
        `(${hasSentryDsn ? "NEXT_DISABLE_SENTRY=1" : "NEXT_PUBLIC_SENTRY_DSN is empty"}), so no source maps ` +
        "would be uploaded. Pass the DSN the app reports errors to, or unset SENTRY_AUTH_TOKEN to skip the upload."
    );
  }
}

export default sentryPluginEnabled ? withSentryConfig(nextConfig, sentryConfig) : nextConfig;
