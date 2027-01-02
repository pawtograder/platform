/**
 * Whether the git hosts accept the worker's own credentials, for `/readyz` (docs/operations/handout-sync-worker.md).
 * Nothing about a credential leaves this file: a host's error is reduced to "error" and its HTTP status.
 */
import { checkForgejoWorkerLogin } from "../_shared/ForgejoWrapper.ts";
import { checkGitHubAppLogin } from "../_shared/GitHubWrapper.ts";

/** "off": the deployment has no Forgejo. "unconfigured": the worker has no credentials. "error": they don't work now. */
export type GitHubReadiness = "ready" | "unconfigured" | "error";
export type ForgejoReadiness = "ready" | "off" | "unconfigured" | "error";
export interface ProviderReadiness {
  github: GitHubReadiness;
  forgejo: ForgejoReadiness;
}

/** Each asks the host who the worker is signed in as, and throws when it doesn't say. */
export interface ProviderChecks {
  github(signal: AbortSignal): Promise<Exclude<GitHubReadiness, "error">>;
  forgejo(signal: AbortSignal): Promise<Exclude<ForgejoReadiness, "error">>;
}

/** How long an answer is kept, so that asking /readyz often doesn't ask the hosts often. */
export const READY_TTL_MS = 60_000;
/** Shorter, so that a repaired credential shows soon. */
export const NOT_READY_TTL_MS = 10_000;
const CHECK_TIMEOUT_MS = 10_000;

export class ProviderReadinessCache {
  #answer: { value: ProviderReadiness; until: number } | null = null;
  #running: Promise<ProviderReadiness> | null = null;
  readonly #checks: ProviderChecks;

  constructor(
    private readonly log: (event: { msg: string } & Record<string, unknown>) => void,
    checks: Partial<ProviderChecks> = {},
    private readonly timeoutMs = CHECK_TIMEOUT_MS
  ) {
    this.#checks = {
      github: checkGitHubAppLogin,
      forgejo: (signal) => checkForgejoWorkerLogin(signal),
      ...checks
    };
  }

  /** Requests that come at the same time share one check. Never throws. */
  get(): Promise<ProviderReadiness> {
    if (this.#answer && Date.now() < this.#answer.until) return Promise.resolve(this.#answer.value);
    return (this.#running ??= this.#check().finally(() => (this.#running = null)));
  }

  async #check(): Promise<ProviderReadiness> {
    const [github, forgejo] = await Promise.all([
      this.#one("github", this.#checks.github),
      this.#one("forgejo", this.#checks.forgejo)
    ]);
    const value = { github, forgejo };
    this.#answer = { value, until: Date.now() + (providersReady(value) ? READY_TTL_MS : NOT_READY_TTL_MS) };
    return value;
  }

  async #one<T extends string>(provider: string, check: (signal: AbortSignal) => Promise<T>): Promise<T | "error"> {
    const timeout = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        check(timeout.signal),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => {
            reject(new Error("timed out"));
            timeout.abort();
          }, this.timeoutMs);
        })
      ]);
    } catch (e) {
      // Not the message: it can quote the request.
      const status = (e as { status?: unknown } | null)?.status;
      this.log({ msg: "provider check failed", provider, status: typeof status === "number" ? status : null });
      return "error";
    } finally {
      clearTimeout(timer);
    }
  }
}

/** Whether the worker can seed repositories on every host the deployment has. */
export const providersReady = ({ github, forgejo }: ProviderReadiness): boolean =>
  github === "ready" && (forgejo === "ready" || forgejo === "off");
