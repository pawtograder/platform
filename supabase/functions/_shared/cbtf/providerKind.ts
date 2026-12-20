/** Provider selection shared by `khouryCardProvider.ts` and `prairieTestProvider.ts`. */

/**
 * Which provider `<envName>` selects. An explicit "http" or "fake" is honored and any other value
 * throws. When it is unset, an E2E deployment (`E2E_ENABLE === "true"` and `END_TO_END_SECRET`
 * set, never the case in staging or production) gets "fake", since under `pull_request_target`
 * a PR runs the default branch's workflow env; everything else fails closed.
 */
export function resolveCbtfProviderKind(envName: string): "http" | "fake" {
  const which = Deno.env.get(envName)?.trim().toLowerCase();
  if (which === "http" || which === "fake") return which;
  if (which) throw new Error(`${envName}='${which}' is not supported. Use 'http' or 'fake'.`);
  if (Deno.env.get("E2E_ENABLE") === "true" && Boolean(Deno.env.get("END_TO_END_SECRET"))) return "fake";
  throw new Error(
    `${envName} is not set. Set it to 'http' for a real deployment, or explicitly to 'fake' for tests and local development.`
  );
}
