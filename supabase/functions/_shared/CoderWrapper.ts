// Coder API calls for workspace-open (#1222). Coder v2.37.3.
//
// CODER_API_TOKEN belongs to a Coder owner. workspace-open creates users and workspaces on students'
// behalf and reads their OIDC link, and only owners may read a link (GET /debug/{user}/debug-link).

import { UserVisibleError } from "./HandlerUtils.ts";
import { redactSecret } from "./SentryScrub.ts";

// ownerToken is CODER_API_TOKEN. It survives `{ ...config, token: studentKey }`, so a call knows whose token it sent.
export type CoderConfig = { url: string; token: string; ownerToken?: string; fetch?: typeof fetch };

/** Null until the deployment sets both. */
export function coderConfig(env: { get(name: string): string | undefined } = Deno.env): CoderConfig | null {
  const url = env.get("CODER_URL")?.replace(/\/+$/, "");
  const token = env.get("CODER_API_TOKEN");
  if (!url || !token) return null;
  return { url, token, ownerToken: token };
}

export class CoderApiError extends Error {
  status: number;
  body: CoderResponse | null;
  constructor(what: string, status: number, body: CoderResponse | null, text: string) {
    super(`Coder ${what} failed: ${status} ${text.slice(0, 300)}`);
    this.status = status;
    this.body = body;
  }
}

/** Coder's error body. */
export type CoderResponse = {
  message?: string;
  detail?: string;
  validations?: { field: string; detail: string }[];
};

export type CoderUser = {
  id: string;
  username: string;
  email: string;
  login_type: string;
  status: string;
};

export type CoderTemplate = { id: string; active_version_id: string; default_ttl_ms: number };

export type CoderScript = {
  display_name: string;
  log_source_id: string;
  status?: string;
  exit_code?: number;
};

export type CoderApp = {
  slug: string;
  url?: string;
  subdomain: boolean;
  subdomain_name?: string;
  health: string;
};

export type CoderAgent = {
  id: string;
  name: string;
  status: string;
  lifecycle_state: string;
  scripts?: CoderScript[];
  apps?: CoderApp[];
};

export type CoderWorkspace = {
  id: string;
  name: string;
  owner_id: string;
  owner_name: string;
  template_active_version_id: string;
  latest_build: {
    status: string;
    transition: string;
    template_version_id: string;
    job: { error?: string };
    resources: { agents?: CoderAgent[] }[];
  };
};

export type CoderExternalAuth = {
  id: string;
  display_name: string;
  authenticate_url: string;
  authenticated: boolean;
  // Coder omits the key when it's false (`json:"optional,omitempty"`).
  optional?: boolean;
};

export type CoderAgentLog = { id: number; output: string; source_id: string; level: string };

async function coder<T>(
  config: CoderConfig,
  what: string,
  method: string,
  path: string,
  body?: unknown
): Promise<{ status: number; data: T | null; error: CoderApiError | null }> {
  const res = await (config.fetch ?? fetch)(`${config.url}/api/v2${path}`, {
    method,
    headers: { "Coder-Session-Token": config.token, "Content-Type": "application/json", Accept: "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body)
  });
  const text = await res.text();
  let parsed: unknown = null;
  try {
    parsed = text ? JSON.parse(text) : null;
  } catch {
    parsed = null;
  }
  if (res.ok) return { status: res.status, data: parsed as T, error: null };
  // A 401 on the owner's token means Coder rejected CODER_API_TOKEN itself. The common cause is
  // expiry: Coder caps an admin-minted token at CODER_MAX_ADMIN_TOKEN_LIFETIME (168h by default), so a token minted
  // without a longer lifetime stops working after a week, and every call here 401s with "API key
  // expired". Left as a CoderApiError it reached the student as a generic 500, and nothing in the
  // message told an operator to re-mint the token. Named so the logs and the student's error both
  // point at it.
  if (res.status === 401 && config.token === config.ownerToken) {
    const detail = (parsed as CoderResponse | null)?.message ?? text.slice(0, 200);
    throw new UserVisibleError(
      `Coder rejected Pawtograder's API token (CODER_API_TOKEN: ${detail}). An administrator needs to mint a new one with "coder tokens create --lifetime".`,
      502
    );
  }
  return {
    status: res.status,
    data: null,
    error: new CoderApiError(what, res.status, parsed as CoderResponse | null, text)
  };
}

async function get<T>(config: CoderConfig, what: string, path: string): Promise<T> {
  const { data, error } = await coder<T>(config, what, "GET", path);
  if (error) throw error;
  return data as T;
}

/** A user by id or username, or null if there is none. */
export async function getUser(config: CoderConfig, idOrUsername: string): Promise<CoderUser | null> {
  const { status, data, error } = await coder<CoderUser>(
    config,
    "user lookup",
    "GET",
    `/users/${encodeURIComponent(idOrUsername)}`
  );
  if (status === 404) return null;
  if (error) throw error;
  return data;
}

export async function findUserByEmail(config: CoderConfig, email: string): Promise<CoderUser | null> {
  const q = new URLSearchParams({ q: `email:${email}` });
  const { users } = await get<{ users: CoderUser[] }>(config, "user search", `/users?${q}`);
  return users.find((u) => u.email.toLowerCase() === email.toLowerCase()) ?? null;
}

/**
 * Creates an OIDC user with no password. The 409 for a taken username or email comes back as the
 * error, for the caller to decide what it means.
 */
export async function createOidcUser(
  config: CoderConfig,
  user: { username: string; email: string; name: string; organizationId: string }
): Promise<{ user: CoderUser | null; error: CoderApiError | null }> {
  const { data, error } = await coder<CoderUser>(config, "user create", "POST", "/users", {
    username: user.username,
    email: user.email,
    name: user.name,
    login_type: "oidc",
    organization_ids: [user.organizationId],
    user_status: "active"
  });
  return { user: data, error };
}

/**
 * The `sub` of the OIDC identity this user is bound to, or null before their first sign-in. Coder
 * sets the link on the first OIDC login that lands on the user and refuses any other subject after
 * that. The debug route is owner-only and Coder doesn't promise its shape between releases.
 */
export async function getBoundOidcSubject(config: CoderConfig, userId: string): Promise<string | null> {
  const { status, data, error } = await coder<{ id_token_claims?: { sub?: unknown } }>(
    config,
    "OIDC link lookup",
    "GET",
    `/debug/${encodeURIComponent(userId)}/debug-link`
  );
  // No link yet: Coder answers 500 "Failed to get user links." with sql.ErrNoRows as the detail.
  if (status === 500 && /no rows/.test(error?.body?.detail ?? "")) return null;
  if (error) throw error;
  const sub = data?.id_token_claims?.sub;
  if (typeof sub !== "string" || sub === "") {
    throw new Error("Coder OIDC link has no sub claim");
  }
  return sub;
}

export async function getOrganizationId(config: CoderConfig, name: string): Promise<string> {
  return (await get<{ id: string }>(config, "organization lookup", `/organizations/${encodeURIComponent(name)}`)).id;
}

export async function getTemplate(config: CoderConfig, organization: string, name: string): Promise<CoderTemplate> {
  return await get<CoderTemplate>(
    config,
    "template lookup",
    `/organizations/${encodeURIComponent(organization)}/templates/${encodeURIComponent(name)}`
  );
}

/** The template version's external auth providers, as the given user sees them. */
export async function getExternalAuth(
  config: CoderConfig,
  templateVersionId: string,
  userId: string
): Promise<CoderExternalAuth[]> {
  const q = new URLSearchParams({ user_id: userId });
  return await get<CoderExternalAuth[]>(
    config,
    "external auth lookup",
    `/templateversions/${encodeURIComponent(templateVersionId)}/external-auth?${q}`
  );
}

export async function getWorkspace(config: CoderConfig, id: string): Promise<CoderWorkspace | null> {
  const { status, data, error } = await coder<CoderWorkspace>(
    config,
    "workspace lookup",
    "GET",
    `/workspaces/${encodeURIComponent(id)}`
  );
  // 410: the workspace was deleted.
  if (status === 404 || status === 410) return null;
  if (error) throw error;
  return data;
}

export async function getWorkspaceByName(
  config: CoderConfig,
  owner: string,
  name: string
): Promise<CoderWorkspace | null> {
  const { status, data, error } = await coder<CoderWorkspace>(
    config,
    "workspace lookup",
    "GET",
    `/users/${encodeURIComponent(owner)}/workspace/${encodeURIComponent(name)}`
  );
  if (status === 404 || status === 410) return null;
  if (error) throw error;
  return data;
}

/** 409 (the name is taken) and 403 (external auth missing) come back as the error. */
export async function createWorkspace(
  config: CoderConfig,
  owner: string,
  request: {
    template_id: string;
    name: string;
    ttl_ms: number;
    rich_parameter_values: { name: string; value: string }[];
  }
): Promise<{ workspace: CoderWorkspace | null; error: CoderApiError | null }> {
  const { data, error } = await coder<CoderWorkspace>(
    config,
    "workspace create",
    "POST",
    `/users/${encodeURIComponent(owner)}/workspaces`,
    request
  );
  return { workspace: data, error };
}

/**
 * Starts or stops a workspace. 409 means another build is already active, which the caller decides about.
 * Without `templateVersionId`, Coder builds on the last build's template version, so a start that
 * should pick up template changes passes the template's active version.
 */
export async function postBuild(
  config: CoderConfig,
  workspaceId: string,
  transition: "start" | "stop",
  templateVersionId?: string
): Promise<CoderApiError | null> {
  const { error } = await coder(
    config,
    `workspace ${transition}`,
    "POST",
    `/workspaces/${encodeURIComponent(workspaceId)}/builds`,
    templateVersionId ? { transition, template_version_id: templateVersionId } : { transition }
  );
  return error;
}

export async function getAgentLogs(config: CoderConfig, agentId: string): Promise<CoderAgentLog[]> {
  return await get<CoderAgentLog[]>(config, "agent logs", `/workspaceagents/${encodeURIComponent(agentId)}/logs`);
}

/** The wildcard host for subdomain apps, such as `*.coder.example.com`, or "" when none is set. */
export async function getAppHost(config: CoderConfig): Promise<string> {
  return (await get<{ host: string }>(config, "app host lookup", "/applications/host")).host;
}

export type CoderApiKey = { id: string; token_name: string; expires_at: string };

/** Scope "all": v2.37.3 accepts narrower scopes, then 404s the secret write. */
export async function mintUserKey(
  config: CoderConfig,
  userId: string,
  tokenName: string,
  lifetimeMs: number
): Promise<string> {
  const { data, error } = await coder<{ key?: unknown }>(
    config,
    "API key create",
    "POST",
    `/users/${encodeURIComponent(userId)}/keys/tokens`,
    { token_name: tokenName, lifetime: lifetimeMs * 1_000_000, scope: "all" }
  );
  if (error) throw error;
  const key = data?.key;
  if (typeof key !== "string" || key.length <= 10)
    throw new Error("Coder API key create failed: no key in the response");
  redactSecret(key);
  return key;
}

/** The create response has no id: it is the key's first 10 characters. */
export function apiKeyId(key: string): string {
  return key.slice(0, 10);
}

/** The config token's own key, or null when Coder rejects the token (missing, expired or deleted). */
export async function getOwnKey(config: CoderConfig): Promise<CoderApiKey | null> {
  // Without ownerToken a 401 comes back as a status, not as the 502 meant for students.
  const { status, data, error } = await coder<CoderApiKey>(
    { ...config, ownerToken: undefined },
    "API key lookup",
    "GET",
    `/users/me/keys/${encodeURIComponent(apiKeyId(config.token))}`
  );
  if (status === 401) return null;
  if (error) throw error;
  return data;
}

/** Expired keys too: v2.37.3 leaves them out unless asked, and they still hold their names. */
export async function listUserKeys(config: CoderConfig, userId: string): Promise<CoderApiKey[]> {
  return await get<CoderApiKey[]>(
    config,
    "API key list",
    `/users/${encodeURIComponent(userId)}/keys/tokens?include_expired=true`
  );
}

export async function deleteUserKey(config: CoderConfig, userId: string, keyId: string): Promise<void> {
  const { status, error } = await coder(
    config,
    "API key delete",
    "DELETE",
    `/users/${encodeURIComponent(userId)}/keys/${encodeURIComponent(keyId)}`
  );
  if (error && status !== 404) throw error;
}

export type CoderSecret = { name: string; updated_at: string };

export async function listOwnSecrets(config: CoderConfig): Promise<CoderSecret[]> {
  return await get<CoderSecret[]>(config, "secret list", "/users/me/secrets");
}

export async function deleteOwnSecret(config: CoderConfig, name: string): Promise<void> {
  const { status, error } = await coder(
    config,
    "secret delete",
    "DELETE",
    `/users/me/secrets/${encodeURIComponent(name)}`
  );
  if (error && status !== 404) throw error;
}

export async function writeOwnSecret(
  config: CoderConfig,
  secret: { name: string; value: string; file_path: string }
): Promise<void> {
  const path = `/users/me/secrets/${encodeURIComponent(secret.name)}`;
  const patch = () =>
    coder(config, "secret update", "PATCH", path, { value: secret.value, file_path: secret.file_path });
  let res = await patch();
  if (res.status === 404) {
    res = await coder(config, "secret create", "POST", "/users/me/secrets", secret);
    if (res.status === 409) res = await patch();
  }
  if (res.error) throw res.error;
}
