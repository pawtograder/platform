/** Provider selection shared by `khouryCardProvider.ts` and `prairieTestProvider.ts`. */

/**
 * Hosts a local Supabase stack's `SUPABASE_URL` uses: loopback when the function runs on the host,
 * and the Supabase CLI's own Kong aliases inside its edge-runtime container (`supabase functions
 * serve` sets `SUPABASE_URL=http://kong:8000` and ignores `SUPABASE_*` in the env file). A deployed
 * cluster's Kong is `pawtograder-kong`, which is not on this list.
 */
const LOCAL_SUPABASE_HOSTS = new Set(["127.0.0.1", "localhost", "kong", "api.supabase.internal"]);

function isLocalSupabaseUrl(raw: string | undefined): boolean {
  if (!raw) return false;
  try {
    const url = new URL(raw.trim());
    return url.protocol === "http:" && LOCAL_SUPABASE_HOSTS.has(url.hostname);
  } catch {
    return false;
  }
}

/**
 * True only for a local or CI E2E stack: `E2E_ENABLE === "true"`, `END_TO_END_SECRET` set,
 * `SUPABASE_URL` a local stack's (`isLocalSupabaseUrl`), and `SUPABASE_PUBLIC_URL` unset. Deployed staging and preview
 * environments also set `E2E_ENABLE=true`, but they reach Supabase at a cluster hostname
 * (`http://pawtograder-kong:8000`) and always set `SUPABASE_PUBLIC_URL`, so they never qualify.
 */
export function isLocalE2EStack(): boolean {
  return (
    Deno.env.get("E2E_ENABLE") === "true" &&
    Boolean(Deno.env.get("END_TO_END_SECRET")) &&
    isLocalSupabaseUrl(Deno.env.get("SUPABASE_URL")) &&
    !Deno.env.get("SUPABASE_PUBLIC_URL")?.trim()
  );
}

/**
 * Which provider `<envName>` selects. An explicit "http" or "fake" (or one of `extraKinds`, which
 * only `KHOURY_CARD_PROVIDER` passes) is honored and any other value throws. When it is unset, a
 * local E2E stack (`isLocalE2EStack`) gets "fake", since under `pull_request_target` a PR runs the
 * default branch's workflow env. Everywhere else, including staging and previews, an unset provider
 * fails closed.
 */
export function resolveCbtfProviderKind(envName: string): "http" | "fake";
export function resolveCbtfProviderKind<E extends string>(
  envName: string,
  extraKinds: readonly E[]
): "http" | "fake" | E;
export function resolveCbtfProviderKind(envName: string, extraKinds: readonly string[] = []): string {
  const which = Deno.env.get(envName)?.trim().toLowerCase();
  if (which === "http" || which === "fake" || (which && extraKinds.includes(which))) return which;
  if (which) {
    const allowed = ["http", "fake", ...extraKinds].map((k) => `'${k}'`).join(", ");
    throw new Error(`${envName}='${which}' is not supported. Use one of ${allowed}.`);
  }
  if (isLocalE2EStack()) return "fake";
  throw new Error(
    `${envName} is not set. Set it to 'http' for a real deployment, or explicitly to 'fake' for tests and local development.`
  );
}

/**
 * True when the edge runtime says it is a production deployment. The chart sets both `ENVIRONMENT`
 * and `DEPLOY_KIND` from `global.environment` (dev | preview | staging | production;
 * `_edge-functions-workload.tpl`), and `SentryContext.ts` reads the same pair. Either one saying
 * "production" counts.
 */
export function isProductionDeployment(): boolean {
  return ["ENVIRONMENT", "DEPLOY_KIND"].some((k) => Deno.env.get(k)?.trim().toLowerCase() === "production");
}
