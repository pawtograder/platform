/** The GitHub and Forgejo calls that the harness makes, and the database client that it makes them beside. */
import { createSign } from "node:crypto";
import { createClient, type SupabaseClient } from "@supabase/supabase-js";
import type { Database } from "@/utils/supabase/SupabaseTypes";
import type { Secrets } from "./config";

export type Db = SupabaseClient<Database>;

export const createDb = (apiUrl: string, serviceRoleKey: string): Db =>
  createClient<Database>(apiUrl, serviceRoleKey, { auth: { persistSession: false, autoRefreshToken: false } });

export class ProviderError extends Error {
  override name = "ProviderError";
  constructor(
    message: string,
    readonly status: number
  ) {
    super(message);
  }
}

/** Replaces every secret in `text`, and its base64 form, which is how a basic credential appears in a header. */
export function redact(text: string, secrets: readonly string[]): string {
  let out = text;
  for (const secret of secrets) {
    if (secret.length < 4) continue;
    for (const form of [secret, encodeURIComponent(secret), Buffer.from(secret).toString("base64")]) {
      out = out.replaceAll(form, "[redacted]");
    }
  }
  return out;
}

export const secretValues = (secrets: Secrets): string[] => [
  secrets.serviceRoleKey,
  secrets.anonKey,
  secrets.githubApp.privateKey,
  ...secrets.githubStudents.map((student) => student.pat),
  ...(secrets.forgejoAdmin ? [secrets.forgejoAdmin.password] : [])
];

/** PostgREST results, unwrapped. `what` names the query in the error. */
export async function must<T>(
  what: string,
  query: PromiseLike<{ data: T; error: { message: string; code?: string } | null }>
): Promise<NonNullable<T>> {
  const { data, error } = await query;
  if (error) throw new Error(`${what}: ${error.message}${error.code ? ` (${error.code})` : ""}`);
  if (data === null || data === undefined) throw new Error(`${what}: no data`);
  return data;
}

type ApiResult<T> = { status: number; body: T; headers: Headers };

async function call<T>(
  label: string,
  url: string,
  init: RequestInit,
  allow: readonly number[] = []
): Promise<ApiResult<T>> {
  // A dropped connection or an overloaded host is tried again. Only reads are, because a write may have happened.
  const attempts = (init.method ?? "GET") === "GET" ? 4 : 1;
  for (let attempt = 1; ; attempt++) {
    let response: Response;
    try {
      response = await fetch(url, { ...init, signal: AbortSignal.timeout(30_000) });
    } catch (error) {
      if (attempt < attempts) {
        await delay(attempt * 2_000);
        continue;
      }
      throw new ProviderError(`${label}: ${(error as Error).message}`, 0);
    }
    const text = await response.text();
    if (!response.ok && !allow.includes(response.status)) {
      if (attempt < attempts && (response.status === 429 || response.status >= 500)) {
        await delay(attempt * 2_000);
        continue;
      }
      throw new ProviderError(`${label}: HTTP ${response.status} ${text.slice(0, 300)}`, response.status);
    }
    let body: unknown = null;
    if (text !== "") {
      try {
        body = JSON.parse(text);
      } catch {
        body = text;
      }
    }
    return { status: response.status, body: body as T, headers: response.headers };
  }
}

export const delay = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** Calls `read` until it returns something other than null. */
export async function until<T>(
  what: string,
  read: () => Promise<T | null>,
  { timeoutMs, intervalMs = 5_000 }: { timeoutMs: number; intervalMs?: number }
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await read();
    if (value !== null) return value;
    if (Date.now() + intervalMs > deadline) {
      throw new Error(`Timed out after ${Math.round(timeoutMs / 1000)} s waiting for ${what}`);
    }
    await delay(intervalMs);
  }
}

const repoPath = (fullName: string) => fullName.split("/").map(encodeURIComponent).join("/");

// --- GitHub ------------------------------------------------------------------------------------------------------

const GITHUB_API = "https://api.github.com";

export type GithubRepo = { id: number; name: string; full_name: string; archived: boolean; default_branch: string };
export type GithubPull = {
  number: number;
  html_url: string;
  state: string;
  merged_at: string | null;
  head: { ref: string; sha: string };
  base: { ref: string };
};
export type GithubRun = {
  id: number;
  event: string;
  status: string | null;
  conclusion: string | null;
  head_sha: string;
  head_branch: string | null;
  path: string;
};

const githubHeaders = (token: string) => ({
  Accept: "application/vnd.github+json",
  Authorization: `Bearer ${token}`,
  "Content-Type": "application/json",
  "User-Agent": "staging-validation",
  "X-GitHub-Api-Version": "2022-11-28"
});

/** GitHub as one student, with their personal access token. */
export class GithubStudent {
  constructor(private readonly token: string) {}

  request<T>(method: string, path: string, body?: unknown, allow?: readonly number[]): Promise<ApiResult<T>> {
    return call<T>(
      `GitHub ${method} ${path} as a student`,
      `${GITHUB_API}${path}`,
      { method, headers: githubHeaders(this.token), body: body === undefined ? undefined : JSON.stringify(body) },
      allow
    );
  }

  /** Who the token belongs to. An installation token can't read /user, so it fails here. */
  async whoami(): Promise<{ login: string; type: string }> {
    return (await this.request<{ login: string; type: string }>("GET", "/user")).body;
  }

  async orgMembership(org: string): Promise<string | null> {
    const { status, body } = await this.request<{ state?: string }>(
      "GET",
      `/user/memberships/orgs/${encodeURIComponent(org)}`,
      undefined,
      [403, 404]
    );
    return status === 200 ? (body.state ?? null) : null;
  }

  async acceptInvitations(ownedBy: (fullName: string) => boolean): Promise<void> {
    const { body } = await this.request<{ id: number; repository: { full_name: string } }[]>(
      "GET",
      "/user/repository_invitations?per_page=100"
    );
    for (const invitation of body) {
      if (!ownedBy(invitation.repository.full_name)) continue;
      await this.request("PATCH", `/user/repository_invitations/${invitation.id}`, undefined, [404]);
    }
  }

  async mergePull(repository: string, number: number, headSha: string): Promise<string> {
    const { body } = await this.request<{ sha: string; merged: boolean }>(
      "PUT",
      `/repos/${repoPath(repository)}/pulls/${number}/merge`,
      { sha: headSha, merge_method: "merge" }
    );
    if (!body.merged) throw new Error(`${repository}#${number} did not merge`);
    return body.sha;
  }
}

/** GitHub as the App. Reads and cleanup only: nothing here pushes, so no push can pass for a student's. */
export class GithubApp {
  private token: { value: string; expiresAt: number } | null = null;

  constructor(
    private readonly credentials: Secrets["githubApp"],
    readonly org: string
  ) {}

  private jwt(): string {
    const now = Math.floor(Date.now() / 1000);
    const part = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
    const unsigned = `${part({ alg: "RS256", typ: "JWT" })}.${part({ iat: now - 60, exp: now + 540, iss: this.credentials.id })}`;
    const signature = createSign("RSA-SHA256").update(unsigned).sign(this.credentials.privateKey, "base64url");
    return `${unsigned}.${signature}`;
  }

  async installationToken(): Promise<string> {
    if (this.token && this.token.expiresAt > Date.now() + 300_000) return this.token.value;
    const headers = githubHeaders(this.jwt());
    const { body: installation } = await call<{ id: number }>(
      `GitHub App installation on ${this.org}`,
      `${GITHUB_API}/orgs/${encodeURIComponent(this.org)}/installation`,
      { headers }
    );
    const { body } = await call<{ token: string; expires_at: string }>(
      "GitHub App installation token",
      `${GITHUB_API}/app/installations/${installation.id}/access_tokens`,
      { method: "POST", headers }
    );
    this.token = { value: body.token, expiresAt: Date.parse(body.expires_at) };
    return body.token;
  }

  async request<T>(method: string, path: string, body?: unknown, allow?: readonly number[]): Promise<ApiResult<T>> {
    return call<T>(
      `GitHub ${method} ${path}`,
      `${GITHUB_API}${path}`,
      {
        method,
        headers: githubHeaders(await this.installationToken()),
        body: body === undefined ? undefined : JSON.stringify(body)
      },
      allow
    );
  }

  /** The repository, following the redirect that a rename leaves. Null when there is none. */
  async repo(fullName: string): Promise<GithubRepo | null> {
    const { status, body } = await this.request<GithubRepo>("GET", `/repos/${repoPath(fullName)}`, undefined, [404]);
    return status === 404 ? null : body;
  }

  async repoById(id: number): Promise<GithubRepo | null> {
    const { status, body } = await this.request<GithubRepo>("GET", `/repositories/${id}`, undefined, [404]);
    return status === 404 ? null : body;
  }

  async directCollaborators(fullName: string): Promise<string[]> {
    const { body } = await this.request<{ login: string }[]>(
      "GET",
      `/repos/${repoPath(fullName)}/collaborators?affiliation=direct&per_page=100`
    );
    return body.map((collaborator) => collaborator.login);
  }

  async openSeedPulls(fullName: string): Promise<GithubPull[]> {
    const { status, body } = await this.request<GithubPull[]>(
      "GET",
      `/repos/${repoPath(fullName)}/pulls?state=open&per_page=100`,
      undefined,
      [404]
    );
    return status === 404 ? [] : body.filter((pull) => /^import\/split-job-\d+$/.test(pull.head.ref));
  }

  async pull(fullName: string, number: number): Promise<GithubPull> {
    return (await this.request<GithubPull>("GET", `/repos/${repoPath(fullName)}/pulls/${number}`)).body;
  }

  async closePull(fullName: string, number: number): Promise<void> {
    await this.request("PATCH", `/repos/${repoPath(fullName)}/pulls/${number}`, { state: "closed" }, [404]);
  }

  async runs(fullName: string, headSha?: string): Promise<GithubRun[]> {
    const query = new URLSearchParams({ per_page: "100", ...(headSha ? { head_sha: headSha } : {}) });
    const { body } = await this.request<{ workflow_runs: GithubRun[] }>(
      "GET",
      `/repos/${repoPath(fullName)}/actions/runs?${query}`
    );
    return body.workflow_runs;
  }

  async deleteRepo(fullName: string): Promise<void> {
    await this.request("DELETE", `/repos/${repoPath(fullName)}`, undefined, [404]);
  }

  /**
   * Commits one file to a handout repository, as course staff would. Only handouts: a student's repository has to
   * get its commits from that student.
   */
  async commitHandoutFile(handoutRepo: string, path: string, content: string, message: string): Promise<string> {
    if (!handoutRepo.includes("-handout-")) throw new Error(`${handoutRepo} is not a handout repository`);
    const url = `/repos/${repoPath(handoutRepo)}/contents/${repoPath(path)}`;
    const { status, body: current } = await this.request<{ sha: string }>("GET", url, undefined, [404]);
    const { body } = await this.request<{ commit: { sha: string } }>("PUT", url, {
      message,
      content: Buffer.from(content).toString("base64"),
      ...(status === 200 ? { sha: current.sha } : {})
    });
    return body.commit.sha;
  }
}

// --- Forgejo -----------------------------------------------------------------------------------------------------

export type ForgejoRepo = { id: number; name: string; full_name: string; archived: boolean; default_branch: string };
export type ForgejoAccount = { id: number; login: string; login_name: string; is_admin: boolean };
export type ForgejoRun = { id: number; event: string; status: string; commit_sha: string; prettyref: string };

const basicAuth = (username: string, password: string) =>
  `Basic ${Buffer.from(`${username}:${password}`).toString("base64")}`;

/** Forgejo as its administrator. Like GithubApp, it never pushes to a student's repository. */
export class ForgejoAdmin {
  constructor(
    readonly origin: string,
    private readonly credentials: { username: string; password: string }
  ) {}

  request<T>(method: string, path: string, body?: unknown, allow?: readonly number[]): Promise<ApiResult<T>> {
    return call<T>(
      `Forgejo ${method} ${path}`,
      `${this.origin}/api/v1${path}`,
      {
        method,
        headers: {
          Authorization: basicAuth(this.credentials.username, this.credentials.password),
          "Content-Type": "application/json"
        },
        body: body === undefined ? undefined : JSON.stringify(body)
      },
      allow
    );
  }

  async version(): Promise<string> {
    return (await this.request<{ version: string }>("GET", "/version")).body.version;
  }

  async isAdmin(): Promise<boolean> {
    return (await this.request<{ is_admin: boolean }>("GET", "/user")).body.is_admin;
  }

  async repo(fullName: string): Promise<ForgejoRepo | null> {
    const { status, body } = await this.request<ForgejoRepo>("GET", `/repos/${repoPath(fullName)}`, undefined, [404]);
    return status === 404 ? null : body;
  }

  async repoById(id: number): Promise<ForgejoRepo | null> {
    const { status, body } = await this.request<ForgejoRepo>("GET", `/repositories/${id}`, undefined, [404]);
    return status === 404 ? null : body;
  }

  /** Every runner that can take this organization's jobs: the instance's own, and the organization's. */
  async onlineRunners(org: string): Promise<{ name: string; status: string; labels: string[] }[]> {
    type Runner = { name: string; status: string; labels: string[] | null };
    const paths = ["/admin/actions/runners?limit=50", `/orgs/${encodeURIComponent(org)}/actions/runners?limit=50`];
    const lists = await Promise.all(
      paths.map(async (path) => {
        const { status, body } = await this.request<Runner[]>("GET", path, undefined, [404]);
        return status === 404 || !Array.isArray(body) ? [] : body;
      })
    );
    return lists
      .flat()
      .filter((runner) => runner.status !== "offline")
      .map((runner) => ({ ...runner, labels: runner.labels ?? [] }));
  }

  async directCollaborators(fullName: string): Promise<string[]> {
    const { body } = await this.request<{ login: string }[]>(
      "GET",
      `/repos/${repoPath(fullName)}/collaborators?limit=50`
    );
    return body.map((collaborator) => collaborator.login);
  }

  async runs(fullName: string): Promise<ForgejoRun[]> {
    const { body } = await this.request<{ workflow_runs: ForgejoRun[] | null }>(
      "GET",
      `/repos/${repoPath(fullName)}/actions/runs?limit=50`
    );
    return body.workflow_runs ?? [];
  }

  /** The accounts that sign in through Pawtograder as `userId`. */
  async accountsFor(userId: string): Promise<ForgejoAccount[]> {
    const query = new URLSearchParams({ login_name: userId, limit: "50" });
    const { body } = await this.request<ForgejoAccount[]>("GET", `/admin/users?${query}`);
    // Checked again here: a server that ignored the filter would return everyone.
    return body.filter((account) => account.login_name === userId && !account.is_admin);
  }

  /** A token that can only read and write repositories, as `login` can. */
  async createStudentToken(login: string, name: string): Promise<string> {
    const { body } = await this.request<{ sha1: string }>("POST", `/users/${encodeURIComponent(login)}/tokens`, {
      name,
      scopes: ["write:repository"]
    });
    return body.sha1;
  }

  async deleteAccount(login: string): Promise<void> {
    await this.request("DELETE", `/admin/users/${encodeURIComponent(login)}?purge=true`, undefined, [404]);
  }

  async deleteRepo(fullName: string): Promise<void> {
    await this.request("DELETE", `/repos/${repoPath(fullName)}`, undefined, [404]);
  }
}
