// Forgejo admin API calls for the accounts (#1092) and repos (#1093) Pawtograder creates, and for grading (#1110).
//
// Admin Basic auth, not an admin token: a token can't act on other users' behalf (Forgejo answers
// 401 "auth method not allowed"), which repo provisioning (#1093) needs.

import { assertDispatchNotAborted, gradingTagForSha, type GradingTagRef, markPreDispatchError } from "./GradingTag.ts";
import { cappedArchivedName } from "./repoNames.ts";
import { impostors, readersWithoutId, type RepoReader } from "./repoReaders.ts";
import type { LeaseGuard } from "./repositoryGitLease.ts";
import { redactSecret } from "./SentryScrub.ts";

export type ForgejoConfig = {
  /** FORGEJO_URL: the instance's public identity, as stored in `git_accounts.instance_url`. */
  url: string;
  /** FORGEJO_INTERNAL_URL: where requests go when that isn't the public URL. */
  internalUrl?: string;
  authorization: string;
  authSourceId: number;
  // Where each class org's push hook delivers (forgejo-repo-webhook, #1228), when the deployment has a secret for it.
  pushHook?: { url: string; secret: string };
  fetch?: typeof fetch;
  /** The lease on the repository these calls are about. No call starts without it, and a write that outlived it throws. */
  lease?: LeaseGuard;
  /** Stops these calls, along with their own timeout. */
  signal?: AbortSignal;
};
export type ForgejoUser = { id: number; login: string; login_name: string; source_id: number };

/**
 * Null until the deployment sets all four. FORGEJO_AUTH_SOURCE_ID is the `pawtograder` login
 * source's id from `forgejo admin auth list`; Forgejo's API doesn't list login sources.
 */
export function forgejoConfig(env: { get(name: string): string | undefined } = Deno.env): ForgejoConfig | null {
  const url = env.get("FORGEJO_URL")?.replace(/\/+$/, "");
  const username = env.get("FORGEJO_ADMIN_USERNAME");
  const password = env.get("FORGEJO_ADMIN_PASSWORD");
  const authSourceId = Number(env.get("FORGEJO_AUTH_SOURCE_ID"));
  if (!url || !username || !password || !Number.isInteger(authSourceId) || authSourceId <= 0) {
    return null;
  }
  const config: ForgejoConfig = { url, authorization: "Basic " + btoa(`${username}:${password}`), authSourceId };
  const internalUrl = env.get("FORGEJO_INTERNAL_URL")?.replace(/\/+$/, "");
  if (internalUrl) config.internalUrl = internalUrl;
  // The public URL, as for grade.yml's grading_server: Forgejo refuses to deliver to a private address by default.
  const functionsUrl = (env.get("SUPABASE_PUBLIC_URL") || env.get("SUPABASE_URL"))?.replace(/\/+$/, "");
  const secret = env.get("FORGEJO_WEBHOOK_SECRET");
  if (functionsUrl && secret) config.pushHook = { url: `${functionsUrl}/functions/v1/forgejo-repo-webhook`, secret };
  return config;
}

/** The base URL for HTTP and git requests. Never compare it with a stored `instance_url`. */
export function forgejoTransportUrl(config: Pick<ForgejoConfig, "url" | "internalUrl">): string {
  return config.internalUrl ?? config.url;
}

type Env = { get(name: string): string | undefined };

/** The shortest admin password the git worker accepts when it falls back to the admin account. */
const MIN_ADMIN_SECRET_LENGTH = 12;

/**
 * The git worker's Forgejo login. FORGEJO_WORKER_USERNAME and FORGEJO_WORKER_TOKEN name an account
 * that is only in the `pawtograder-git-worker` team. A deployment without one can set
 * FORGEJO_WORKER_USE_ADMIN=true to run git as the admin, which can write to every repository.
 *
 * Never uses mintRepoToken() or revokeRepoToken(): those tokens belong to Coder workspaces.
 */
export function getForgejoWorkerAuth(env: Env = Deno.env): { username: string; secret: string } {
  const username = env.get("FORGEJO_WORKER_USERNAME");
  const secret = env.get("FORGEJO_WORKER_TOKEN");
  if (username && secret) return { username, secret };
  if (username || secret) throw new Error("Set both FORGEJO_WORKER_USERNAME and FORGEJO_WORKER_TOKEN, or neither");
  if (env.get("FORGEJO_WORKER_USE_ADMIN") !== "true") {
    throw new Error("The git worker has no Forgejo account: set FORGEJO_WORKER_USERNAME and FORGEJO_WORKER_TOKEN");
  }
  const admin = { username: env.get("FORGEJO_ADMIN_USERNAME"), secret: env.get("FORGEJO_ADMIN_PASSWORD") };
  if (!admin.username || !admin.secret) throw new Error("FORGEJO_WORKER_USE_ADMIN needs the Forgejo admin credentials");
  if (admin.secret.length < MIN_ADMIN_SECRET_LENGTH) {
    throw new Error(
      `FORGEJO_ADMIN_PASSWORD must have at least ${MIN_ADMIN_SECRET_LENGTH} characters for the git worker`
    );
  }
  return { username: admin.username, secret: admin.secret };
}

/**
 * API settings for the git worker, signed in as `getForgejoWorkerAuth()`. Null without FORGEJO_URL. The worker sends a
 * password or token with every request, so only a FORGEJO_INTERNAL_URL that names it may be plain HTTP.
 */
export function forgejoWorkerConfig(env: Env = Deno.env): ForgejoConfig | null {
  const url = env.get("FORGEJO_URL")?.replace(/\/+$/, "");
  if (!url) return null;
  const { username, secret } = getForgejoWorkerAuth(env);
  const internalUrl = env.get("FORGEJO_INTERNAL_URL")?.replace(/\/+$/, "");
  const protocol = URL.canParse(internalUrl || url) ? new URL(internalUrl || url).protocol : null;
  if (internalUrl ? protocol !== "https:" && protocol !== "http:" : protocol !== "https:") {
    throw new Error(
      internalUrl
        ? "FORGEJO_INTERNAL_URL must be an http or https URL"
        : "FORGEJO_URL must be an https URL for the git worker. To reach Forgejo over HTTP inside the cluster, set FORGEJO_INTERNAL_URL"
    );
  }
  return {
    url,
    ...(internalUrl ? { internalUrl } : {}),
    authorization: "Basic " + btoa(`${username}:${secret}`),
    // The worker never looks up or creates accounts.
    authSourceId: 0
  };
}

/**
 * Checks the git worker's Forgejo settings when it starts, so that a mistake in them stops the rollout and not the
 * first seed. Settings that are there must be usable. A deployment with Forgejo but no account for the worker
 * ("unconfigured") still syncs GitHub repositories, and only its Forgejo seeds fail.
 */
export function checkForgejoWorkerConfig(env: Env = Deno.env): "off" | "ready" | "unconfigured" {
  if (!env.get("FORGEJO_URL")) return "off";
  const hasAccount =
    env.get("FORGEJO_WORKER_USERNAME") ||
    env.get("FORGEJO_WORKER_TOKEN") ||
    env.get("FORGEJO_WORKER_USE_ADMIN") === "true";
  if (!hasAccount) return "unconfigured";
  forgejoWorkerConfig(env);
  return "ready";
}

/**
 * Asks Forgejo whether it accepts the git worker's credentials, and whose they are. Throws when it doesn't, or when they
 * belong to another account than the configured one. Needs only the `read:user` scope.
 */
export async function checkForgejoWorkerLogin(
  signal?: AbortSignal,
  env: Env = Deno.env,
  request?: typeof fetch
): Promise<"off" | "ready" | "unconfigured"> {
  const state = checkForgejoWorkerConfig(env);
  if (state !== "ready") return state;
  const config = { ...forgejoWorkerConfig(env)!, signal, ...(request ? { fetch: request } : {}) };
  const res = await forgejo(config, "GET", "/user");
  if (!res.ok) throw await statusFailure(res, "worker login");
  const { login } = (await res.json()) as { login?: string };
  if (login?.toLowerCase() !== getForgejoWorkerAuth(env).username.toLowerCase()) {
    throw new Error("Forgejo signed the git worker in as another account");
  }
  return "ready";
}

/** The accounts whose pushes are Pawtograder's own, never student work. */
export function pawtograderForgejoLogins(env: Env = Deno.env): string[] {
  return [env.get("FORGEJO_ADMIN_USERNAME"), env.get("FORGEJO_WORKER_USERNAME")].filter((l): l is string => !!l);
}

async function forgejo(config: ForgejoConfig, method: string, path: string, body?: unknown): Promise<Response> {
  const { lease, signal } = config;
  // A stalled call would hold up the rest of a sequential pass until the runtime limit.
  const timeout = AbortSignal.timeout(15_000);
  lease?.assertHeld();
  const res = await (config.fetch ?? fetch)(`${forgejoTransportUrl(config)}/api/v1${path}`, {
    method,
    headers: { Authorization: config.authorization, "Content-Type": "application/json", Accept: "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.any([timeout, ...(lease ? [lease.signal] : []), ...(signal ? [signal] : [])])
  });
  if (method !== "GET") lease?.assertHeld();
  return res;
}

// These errors go to Sentry, and Forgejo's response text can name the user ("e-mail already in use
// [email: a@b.edu]"). So only a known message is kept, never the text itself; the status stays.
const KNOWN_REASONS = [
  "e-mail already in use",
  "user already exists",
  "name is reserved",
  "this is not a template repo",
  "the repository with the same name already exists",
  "access token name has been used already",
  "user does not exist",
  "repository does not exist"
];

function reason(text: string): string {
  const lower = text.toLowerCase();
  return KNOWN_REASONS.find((known) => lower.includes(known)) ?? "unrecognized response";
}

async function failure(res: Response, what: string): Promise<Error> {
  return new Error(`Forgejo ${what} failed: ${res.status} ${reason(await res.text())}`);
}

// Forgejo caps usernames at 40 characters; 30 leaves room for a collision suffix.
export function usernameFromEmail(email: string): string {
  const local = email.split("@")[0].toLowerCase();
  const cleaned = local
    .replace(/[^a-z0-9_.-]+/g, "-")
    .replace(/^[-_.]+|[-_.]+$/g, "")
    .replace(/[-_.]{2,}/g, "-")
    .slice(0, 30)
    .replace(/[-_.]+$/g, "");
  return cleaned || "pawtograder-user";
}

/** The account bound to this Pawtograder user under the pawtograder login source, if one exists. */
export async function findAccountForUser(config: ForgejoConfig, userId: string): Promise<ForgejoUser | null> {
  const query = new URLSearchParams({ source_id: String(config.authSourceId), login_name: userId });
  const res = await forgejo(config, "GET", `/admin/users?${query}`);
  if (!res.ok) throw await failure(res, "user search");
  const users = (await res.json()) as ForgejoUser[];
  return users.find((u) => u.login_name === userId && u.source_id === config.authSourceId) ?? null;
}

/**
 * Adopts the account already bound to this user, or creates one. login_name is the Pawtograder user
 * id, which is the `sub` in Pawtograder's ID tokens, so the user's first sign-in through the
 * pawtograder login source lands on this account. The email is never used to link accounts.
 */
export async function ensureAccountForUser(
  config: ForgejoConfig,
  user: { userId: string; email: string; name: string | null }
): Promise<ForgejoUser> {
  const existing = await findAccountForUser(config, user.userId);
  if (existing) return existing;

  const base = usernameFromEmail(user.email);
  for (let attempt = 1; attempt <= 20; attempt++) {
    const username = attempt === 1 ? base : `${base}-${attempt}`;
    const res = await forgejo(config, "POST", "/admin/users", {
      username,
      email: user.email,
      full_name: user.name ?? "",
      login_name: user.userId,
      source_id: config.authSourceId,
      // Never used: the login source authenticates. Forgejo requires one anyway.
      password: crypto.randomUUID() + crypto.randomUUID(),
      must_change_password: false,
      send_notify: false,
      visibility: "private"
    });
    if (res.ok) return (await res.json()) as ForgejoUser;
    const message = await res.text();
    // A taken or reserved name gets the next suffix. "e-mail already in use" doesn't: another name won't help.
    if (res.status === 422 && /user already exists|name is reserved/i.test(message)) continue;
    throw new Error(`Forgejo user create failed: ${res.status} ${reason(message)}`);
  }
  throw new Error("No free Forgejo username after 20 attempts");
}

/**
 * A forgejo-reconciler claim older than this belonged to a pass that died; the next pass adopts what it created.
 * assignment-delete claims archive entries with the same value.
 */
export const STALE_CLAIM_MINUTES = 10;

const CODER_TOKEN_PREFIX = "pawtograder-coder-";
/** Younger tokens than this may belong to a concurrent open that hasn't stored its token yet. */
export const REPLACED_TOKEN_GRACE_MS = 10 * 60_000;

function repoTokenPrefix(repositoryId: number): string {
  return `${CODER_TOKEN_PREFIX}${repositoryId}-`;
}

/** Forgejo 400s a duplicate token name. */
export function coderTokenName(repositoryId: number, mintedAt: number): string {
  return `${repoTokenPrefix(repositoryId)}${mintedAt}-${crypto.randomUUID().slice(0, 8)}`;
}

/**
 * Forgejo tokens don't expire. A repository whose newest token is this old hasn't been opened in that time, so its
 * tokens are revoked: by the next open of another repository (revokeIdleTokens), or by the reconciler for a student
 * who doesn't open one again. Must match the interval in forgejo_repo_tokens_to_revoke.
 */
export const IDLE_TOKEN_MS = 14 * 24 * 60 * 60_000;

const CODER_TOKEN_NAME = /^pawtograder-coder-(\d+)-(\d+)-/;

function tokenMintedAt(name: string, repositoryId: number): number | null {
  const prefix = repoTokenPrefix(repositoryId);
  if (!name.startsWith(prefix)) return null;
  const at = Number(name.slice(prefix.length).split("-")[0]);
  return Number.isSafeInteger(at) ? at : null;
}

function ownerAndName(repository: string): { owner: string; name: string } {
  const [owner, name, ...rest] = repository.split("/");
  if (!owner || !name || rest.length > 0) throw new Error("Forgejo token mint failed: repository is not owner/name");
  return { owner, name };
}

export type RepoToken = { name: string; token: string };

export async function mintRepoToken(
  config: ForgejoConfig,
  login: string,
  repository: string,
  repositoryId: number,
  now: number = Date.now()
): Promise<RepoToken> {
  const { owner, name } = ownerAndName(repository);
  const tokenName = coderTokenName(repositoryId, now);
  const res = await forgejo(config, "POST", `/users/${encodeURIComponent(login)}/tokens`, {
    name: tokenName,
    scopes: ["write:repository"],
    repositories: [{ owner, name }]
  });
  if (!res.ok) throw await failure(res, "token mint");
  // Not res.json(): its SyntaxError quotes the body, which holds the token.
  let sha1: unknown;
  try {
    sha1 = (JSON.parse(await res.text()) as { sha1?: unknown })?.sha1;
  } catch {
    sha1 = undefined;
  }
  if (typeof sha1 !== "string" || !sha1) throw new Error("Forgejo token mint failed: the response has no token");
  redactSecret(sha1);
  return { name: tokenName, token: sha1 };
}

export async function revokeReplacedTokens(
  config: ForgejoConfig,
  login: string,
  repositoryId: number,
  keep: string,
  now: number = Date.now()
): Promise<number> {
  const stale = (await listCoderTokenNames(config, login)).filter((n) => {
    const at = tokenMintedAt(n, repositoryId);
    return n !== keep && at !== null && at <= now - REPLACED_TOKEN_GRACE_MS;
  });
  for (const name of stale) await deleteToken(config, login, name);
  return stale.length;
}

/**
 * Deletes this repository's tokens minted at or before `mintedBefore`. A token minted later came from a re-mint
 * after the caller's revocation claim (the student was re-enabled), so it isn't the one being revoked. Names
 * without a readable mint time are deleted: they can't be shown to be newer.
 */
export async function revokeRepoToken(
  config: ForgejoConfig,
  login: string,
  repositoryId: number,
  mintedBefore: number = Date.now()
): Promise<number> {
  const names = (await listCoderTokenNames(config, login)).filter((n) => {
    if (!n.startsWith(repoTokenPrefix(repositoryId))) return false;
    const at = tokenMintedAt(n, repositoryId);
    return at === null || at <= mintedBefore;
  });
  for (const name of names) await deleteToken(config, login, name);
  return names.length;
}

/**
 * Revokes the tokens of every repository other than `keep` whose newest token was minted IDLE_TOKEN_MS or more
 * before `now`. Returns the ids of the repositories that still have a token. A name without a readable repository
 * and mint time is left alone.
 */
export async function revokeIdleTokens(
  config: ForgejoConfig,
  login: string,
  keep: number,
  now: number = Date.now()
): Promise<Set<number>> {
  const byRepository = new Map<number, { name: string; at: number }[]>();
  for (const name of await listCoderTokenNames(config, login)) {
    const m = name.match(CODER_TOKEN_NAME);
    if (!m || !Number.isSafeInteger(Number(m[1])) || !Number.isSafeInteger(Number(m[2]))) continue;
    const id = Number(m[1]);
    const list = byRepository.get(id) ?? [];
    list.push({ name, at: Number(m[2]) });
    byRepository.set(id, list);
  }
  const live = new Set<number>();
  for (const [id, tokens] of byRepository) {
    if (id === keep || Math.max(...tokens.map((t) => t.at)) > now - IDLE_TOKEN_MS) {
      live.add(id);
      continue;
    }
    for (const t of tokens) await deleteToken(config, login, t.name);
  }
  return live;
}

async function deleteToken(config: ForgejoConfig, login: string, tokenName: string): Promise<void> {
  const path = `/users/${encodeURIComponent(login)}/tokens/${encodeURIComponent(tokenName)}`;
  const res = await forgejo(config, "DELETE", path);
  if (res.ok || res.status === 404) {
    await res.body?.cancel();
    return;
  }
  throw await failure(res, "token revoke");
}

/** One page size per attempt: a retry moves the page boundaries, so a tie that split one page from the next doesn't. */
const TOKEN_PAGE_SIZES = [50, 49, 47];

/**
 * The list is paged by offset, so a token deleted between two page reads (by another open or a reconciler pass)
 * moves the unread ones forward and the next page can miss one. Forgejo lists tokens newest first
 * (ListAccessTokensOptions.ToOrders), so a mint only pushes the unread ones back, and only a deletion can pull
 * one forward. The order is by created_unix alone, in seconds, so two tokens with the same one can come back in
 * either order, and each page query picks its own. A scan that may have missed one is read again, and a list
 * that can't be read whole is an error: callers keep their claim or leave the work to the next open.
 */
async function listCoderTokenNames(config: ForgejoConfig, login: string): Promise<string[]> {
  for (const pageSize of TOKEN_PAGE_SIZES) {
    const names = await scanCoderTokenNames(config, login, pageSize);
    if (names) return names;
  }
  throw new Error("Forgejo token list failed: it kept changing while it was read");
}

/** `ids` are Forgejo's token ids, which only grow; NaN when a response has none. */
type TokenPage = { count: string | null; names: string[]; ids: number[] } | "missing";

async function readTokenPage(config: ForgejoConfig, login: string, page: number, limit: number): Promise<TokenPage> {
  const query = new URLSearchParams({ page: String(page), limit: String(limit) });
  const res = await forgejo(config, "GET", `/users/${encodeURIComponent(login)}/tokens?${query}`);
  if (res.status === 404) {
    await res.body?.cancel();
    return "missing";
  }
  if (!res.ok) throw await failure(res, "token list");
  const tokens = (await res.json()) as { id?: number; name: string }[];
  return {
    count: res.headers.get("X-Total-Count"),
    names: tokens.map((t) => t.name),
    ids: tokens.map((t) => (typeof t.id === "number" ? t.id : NaN))
  };
}

const sameNames = (a: string[], b: string[]) =>
  a.length === b.length && [...a].sort().join("\n") === [...b].sort().join("\n");

/**
 * Null when the list may not have been read whole. A list that fits on one page is one query, so it is whole.
 * Whether it fits is decided by X-Total-Count, not by the page size asked for: Forgejo caps `limit` at
 * [api].MAX_RESPONSE_ITEMS, which an operator may set below it. A longer list is checked three ways:
 * - Each later page's X-Total-Count must match page 1's. That count was read after page 1's rows, so it catches
 *   a deletion from then on.
 * - Page 1 is read again at the end and must hold the same names. A mint lands on page 1, newest first, and so
 *   does any deletion before page 1's count that could move a token past the end of page 1. With no mint, the
 *   counts see every other deletion, so the list held the same `count` tokens throughout.
 * - So the scan must have seen `count` different names. Fewer means two pages ordered tied tokens differently,
 *   repeating one and leaving out another.
 * The order is by created_unix alone, so a token minted in the same second as the ones at a page boundary could
 * land past page 1 (#1303 review). Token ids only grow, so a later page's token with an id above all of page 1's
 * was minted during the scan, or ties more than a page of tokens to one second. Either way the scan is read
 * again. A mint that hides a token is always on a page read after it, so this sees it.
 */
async function scanCoderTokenNames(config: ForgejoConfig, login: string, pageSize: number): Promise<string[] | null> {
  const first = await readTokenPage(config, login, 1, pageSize);
  if (first === "missing") return [];
  const names = new Set<string>(first.names);
  // A full page may have more after it; so may a short one when the count says so (a capped limit).
  const longer = first.names.length >= pageSize || (first.count !== null && Number(first.count) > first.names.length);
  if (longer) {
    // Pages as long as Forgejo actually made page 1.
    const served = first.names.length;
    if (served === 0) return null;
    const newestOnPage1 = Math.max(...first.ids);
    for (let page = 2; ; page++) {
      const next = await readTokenPage(config, login, page, pageSize);
      if (next === "missing" || next.count !== first.count) return null;
      if (next.ids.some((id) => id > newestOnPage1)) return null;
      for (const name of next.names) names.add(name);
      if (next.names.length < served) break;
    }
    const again = await readTokenPage(config, login, 1, pageSize);
    if (again === "missing" || again.count !== first.count || !sameNames(again.names, first.names)) return null;
    if (first.count !== null && names.size !== Number(first.count)) return null;
  }
  return [...names].filter((name) => name.startsWith(CODER_TOKEN_PREFIX));
}

export async function revokeAllCoderTokens(config: ForgejoConfig, login: string): Promise<number> {
  const names = await listCoderTokenNames(config, login);
  for (const name of names) await deleteToken(config, login, name);
  return names.length;
}

/** A submission archive larger than the caller's limit. `bytesRead` is how far the download got. */
export class ArchiveTooLargeError extends Error {
  constructor(readonly bytesRead: number) {
    super(`Forgejo archive is over the size limit (read ${bytesRead} bytes)`);
  }
}

/**
 * The repo at `sha` as a zip with one top-level directory, the same shape as GitHub's zipball, for
 * grading (#1110). Forgejo 15.0.9 held a request for an unknown commit open for minutes, hence the
 * timeout. Throws ArchiveTooLargeError, without assembling what it read, once the archive passes maxBytes.
 *
 * The archive is written into one buffer as it arrives rather than collected as chunks and joined at
 * the end. Joining held the chunks and the joined copy at once, about twice the archive, and the edge
 * isolate is capped at 256 MB while the submission limit defaults to 120 MB. With a Content-Length
 * (and no Content-Encoding, which would make it the compressed size) the buffer is allocated once at
 * that size, and an archive declared past maxBytes is refused before any of it is read. Without one
 * the buffer grows by doubling, capped at maxBytes.
 */
export async function downloadArchive(
  config: ForgejoConfig,
  repository: string,
  sha: string,
  maxBytes: number,
  timeoutMs = 60_000
): Promise<Uint8Array> {
  const res = await (config.fetch ?? fetch)(
    `${forgejoTransportUrl(config)}/api/v1/repos/${repoPath(repository)}/archive/${encodeURIComponent(sha)}.zip`,
    {
      headers: { Authorization: config.authorization },
      signal: AbortSignal.timeout(timeoutMs)
    }
  );
  if (!res.ok) throw await failure(res, "archive download");
  if (!res.body) return new Uint8Array();
  const declared = res.headers.get("content-encoding") ? NaN : Number(res.headers.get("content-length") ?? NaN);
  const knownLength = Number.isSafeInteger(declared) && declared >= 0 ? declared : null;
  if (knownLength !== null && knownLength > maxBytes) {
    await res.body.cancel();
    throw new ArchiveTooLargeError(knownLength);
  }
  let archive = new Uint8Array(knownLength ?? Math.min(maxBytes, 1024 * 1024));
  let total = 0;
  const reader = res.body.getReader();
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    const next = total + value.length;
    if (next > maxBytes) {
      await reader.cancel();
      throw new ArchiveTooLargeError(next);
    }
    if (next > archive.length) {
      // No length, or more bytes than it declared.
      const grown = new Uint8Array(Math.min(maxBytes, Math.max(next, archive.length * 2)));
      grown.set(archive.subarray(0, total));
      archive = grown;
    }
    archive.set(value, total);
    total = next;
  }
  return total === archive.length ? archive : archive.subarray(0, total);
}

/**
 * The class's Forgejo org: forgejo_org, else the slug, lowercased like every Forgejo name Pawtograder stores. The
 * same rule as the migrations' lower(coalesce(nullif(c.forgejo_org, ''), c.slug)).
 */
export function classForgejoOrg(cls: { forgejo_org?: string | null; slug?: string | null }): string {
  return (cls.forgejo_org || cls.slug || "").toLowerCase();
}

/**
 * The repository's API path, for a plain owner/name only. The admin can call every endpoint, so a name with
 * "..", "?" or another slash, as an instructor could type into template_repo, must never reach the URL.
 */
export function repoPath(repository: string): string {
  const parts = repository.split("/");
  if (parts.length !== 2 || parts.some((p) => !/^[A-Za-z0-9_.-]+$/.test(p) || /^\.+$/.test(p))) {
    throw new Error("Not a Forgejo owner/name");
  }
  return parts.map(encodeURIComponent).join("/");
}

/**
 * Creates the private org if it doesn't exist, and otherwise accepts it only when Pawtograder's admin is its
 * sole owner. A name someone else holds, as their own user or an org they own, is refused: every student repo
 * created there would belong to them. Then gives the org its hook.
 */
export async function ensureOrg(config: ForgejoConfig, org: string): Promise<void> {
  await claimOrg(config, org);
  if (config.pushHook) await ensurePushHook(config, org, config.pushHook);
}

/** Forgejo (15.0.9) has no webhook event for a run being requested or starting. */
export const ORG_HOOK_EVENTS = ["push", "action_run_success", "action_run_failure"] as const;

/**
 * An org hook, not a system one: classes can share an instance, and an org's hook covers every repo in it,
 * including ones created later. It's matched by URL, so a pass that runs again adds nothing. A matching hook is
 * rewritten with the current secret and settings: Forgejo never returns the secret, so a rotated
 * FORGEJO_WEBHOOK_SECRET, or a hook someone turned off, would otherwise stay broken.
 * Forgejo 15.0.9's hook PATCH ignores action_run events, so a hook missing them is replaced, not patched.
 */
async function ensurePushHook(config: ForgejoConfig, org: string, hook: { url: string; secret: string }) {
  const path = `/orgs/${encodeURIComponent(org)}/hooks`;
  const hooks = await forgejo(config, "GET", `${path}?limit=50`);
  if (!hooks.ok) throw await failure(hooks, "org hooks read");
  const matching = (
    (await hooks.json()) as { id: number; events?: string[] | null; config?: { url?: string } }[]
  ).filter((h) => h.config?.url === hook.url);
  const settings = {
    active: true,
    events: [...ORG_HOOK_EVENTS],
    branch_filter: "*",
    config: { url: hook.url, content_type: "json", secret: hook.secret }
  };
  const subscribed = matching.find((h) => ORG_HOOK_EVENTS.every((e) => h.events?.includes(e)));
  const keep = subscribed ?? null;
  if (keep) {
    const res = await forgejo(config, "PATCH", `${path}/${keep.id}`, settings);
    if (!res.ok) throw await failure(res, "org hook update");
    await res.body?.cancel();
  } else {
    const created = await forgejo(config, "POST", path, { type: "forgejo", ...settings });
    if (!created.ok) throw await failure(created, "org hook create");
    await created.body?.cancel();
  }
  // Delete stale hooks only after a subscribed one exists: deleting first lost pushes when the create failed.
  for (const stale of matching) {
    if (keep && stale.id === keep.id) continue;
    const removed = await forgejo(config, "DELETE", `${path}/${stale.id}`);
    if (!removed.ok && removed.status !== 404) throw await failure(removed, "org hook replace");
    await removed.body?.cancel();
  }
}

async function claimOrg(config: ForgejoConfig, org: string): Promise<void> {
  const path = `/orgs/${encodeURIComponent(org)}`;
  let found = await forgejo(config, "GET", path);
  if (found.status === 404) {
    const res = await forgejo(config, "POST", "/orgs", { username: org, visibility: "private" });
    if (res.ok) return;
    const message = await res.text();
    if (res.status !== 422 || !/user already exists/i.test(message)) {
      throw new Error(`Forgejo org create failed: ${res.status} ${reason(message)}`);
    }
    // Either another pass created the org since the lookup, or the name is a user's: /orgs doesn't find users.
    found = await forgejo(config, "GET", path);
    if (found.status === 404) throw new Error("The Forgejo org name is taken by a user");
  }
  if (!found.ok) throw await failure(found, "org lookup");
  await found.body?.cancel();

  const me = await forgejo(config, "GET", "/user");
  if (!me.ok) throw await failure(me, "admin lookup");
  const { login: admin } = (await me.json()) as { login: string };
  const teams = await forgejo(config, "GET", `${path}/teams?limit=50`);
  if (!teams.ok) throw await failure(teams, "org teams read");
  const owners = new Set<string>();
  for (const team of (await teams.json()) as { id: number; permission: string }[]) {
    if (team.permission !== "owner") continue;
    const members = await forgejo(config, "GET", `/teams/${team.id}/members?limit=50`);
    if (!members.ok) throw await failure(members, "org owners read");
    for (const m of (await members.json()) as { login: string }[]) owners.add(m.login.toLowerCase());
  }
  if (owners.size !== 1 || !owners.has(admin.toLowerCase())) {
    throw new Error("The Forgejo org has an owner other than Pawtograder's admin");
  }
}

export type EnsuredRepo = {
  /** True only when this call created the repo (201). An adopted one may already hold student work. */
  created: boolean;
  /** For a created repo, its first commit. Null when adopted. */
  headSha: string | null;
  /**
   * The handout commit whose files the new repo was checked against. Null when adopted, or when the
   * files differ because the handout changed while the repo was being generated.
   */
  verifiedHandoutSha: string | null;
};

/**
 * Generates owner/name from the template, or adopts the repo if it already exists: a pass that died
 * after creating it, or one running at the same time. The template must be marked as a template.
 *
 * A created repo is compared with the handout before anyone gets access to it. Forgejo reports a
 * commit's own sha as its tree sha, so the comparison is of the top-level tree entries, whose modes,
 * names and object ids decide the tree sha.
 */
export async function ensureRepoFromTemplate(
  config: ForgejoConfig,
  template: string,
  owner: string,
  name: string
): Promise<EnsuredRepo> {
  const res = await forgejo(config, "POST", `/repos/${repoPath(template)}/generate`, {
    owner,
    name,
    private: true,
    git_content: true
  });
  if (res.status === 409) {
    await res.body?.cancel();
    return { created: false, headSha: null, verifiedHandoutSha: null };
  }
  if (!res.ok) throw await failure(res, "repo generate from template");
  await res.body?.cancel();
  try {
    const head = await getDefaultBranchHeadSha(config, `${owner}/${name}`);
    const handout = await getDefaultBranchHeadSha(config, template);
    if (head === null || handout === null) return { created: true, headSha: head, verifiedHandoutSha: null };
    const [made, wanted] = [
      await readTopLevelTree(config, `${owner}/${name}`, head),
      await readTopLevelTree(config, template, handout)
    ];
    return { created: true, headSha: head, verifiedHandoutSha: made !== null && made === wanted ? handout : null };
  } catch (e) {
    // The repo exists and works. Only its provenance is unknown, and that is never guessed.
    console.warn(`Could not verify a new Forgejo repo against its handout: ${e instanceof Error ? e.message : e}`);
    return { created: true, headSha: null, verifiedHandoutSha: null };
  }
}

/** The default branch's head, or null for an empty repo. */
export async function getDefaultBranchHeadSha(config: ForgejoConfig, repository: string): Promise<string | null> {
  return (await getDefaultBranchHead(config, repository))?.sha ?? null;
}

/** The default branch and its head commit, or null for an empty repo. A `ForgejoStatusError` when the repo can't be read. */
export async function getDefaultBranchHead(
  config: ForgejoConfig,
  repository: string
): Promise<{ branch: string; sha: string } | null> {
  const path = repoPath(repository);
  const repo = await forgejo(config, "GET", `/repos/${path}`);
  if (!repo.ok) throw await statusFailure(repo, "repo lookup");
  const { empty, default_branch } = (await repo.json()) as { empty?: boolean; default_branch?: string };
  if (empty || !default_branch) return null;
  const branch = await forgejo(config, "GET", `/repos/${path}/branches/${encodeURIComponent(default_branch)}`);
  if (!branch.ok) throw await failure(branch, "branch lookup");
  const { commit } = (await branch.json()) as { commit?: { id?: string } };
  return commit?.id ? { branch: default_branch, sha: commit.id } : null;
}

/**
 * Sets up a handout as a private template repo on main, and returns main's head sha. A file with
 * `content` is added, and one with null content is removed. A retry, or a handout staff made by hand, is
 * adopted: an existing repo is made private and a template, and a file already there is kept, since
 * staff may have edited it. An adopted repo with no commits gets a README, and one whose default branch
 * isn't main is refused.
 */
export async function ensureHandoutRepo(
  config: ForgejoConfig,
  repository: string,
  files: { path: string; content: string | null }[]
): Promise<string> {
  const path = repoPath(repository);
  const [org, name] = repository.split("/");
  await ensureOrg(config, org);
  const writes = [...files];
  const created = await forgejo(config, "POST", `/orgs/${encodeURIComponent(org)}/repos`, {
    name,
    private: true,
    auto_init: true,
    default_branch: "main",
    template: true
  });
  if (created.status === 409) {
    await created.body?.cancel();
    // Student repos are generated from the handout, which Forgejo allows only from a template.
    const marked = await forgejo(config, "PATCH", `/repos/${path}`, { template: true, private: true });
    if (!marked.ok) throw await failure(marked, "repo template update");
    const adopted = (await marked.json()) as { empty: boolean; default_branch: string };
    // An empty repo has no main until its first file, which Forgejo then commits to main.
    if (adopted.empty) writes.unshift({ path: "README.md", content: `# ${name}\n` });
    else if (adopted.default_branch !== "main")
      throw new Error("The existing handout repo's default branch isn't main");
  } else if (!created.ok) {
    throw await failure(created, "repo create");
  } else {
    await created.body?.cancel();
  }
  for (const file of writes) {
    const contents = `/repos/${path}/contents/${file.path.split("/").map(encodeURIComponent).join("/")}`;
    if (file.content === null) {
      const found = await forgejo(config, "GET", `${contents}?ref=main`);
      if (found.status === 404) {
        await found.body?.cancel();
        continue;
      }
      if (!found.ok) throw await failure(found, "file read");
      const { sha } = (await found.json()) as { sha: string };
      const deleted = await forgejo(config, "DELETE", contents, {
        sha,
        message: `Remove ${file.path}`,
        branch: "main"
      });
      if (!deleted.ok) throw await failure(deleted, "file delete");
      await deleted.body?.cancel();
      continue;
    }
    const bytes = new TextEncoder().encode(file.content);
    const res = await forgejo(config, "POST", contents, {
      content: btoa(String.fromCharCode(...bytes)),
      message: `Add ${file.path}`,
      branch: "main"
    });
    if (res.ok) {
      await res.body?.cancel();
      continue;
    }
    const message = await res.text();
    if (res.status !== 422 || !/file already exists/i.test(message)) {
      throw new Error(`Forgejo file create failed: ${res.status} ${reason(message)}`);
    }
  }
  return (await getCommit(config, repository, "main")).sha;
}

/** A file's text at `ref` (default branch when omitted), or null when the repo has no such file there. */
export async function readFile(
  config: ForgejoConfig,
  repository: string,
  path: string,
  ref?: string
): Promise<string | null> {
  return (await readFileEntry(config, repository, path, ref))?.content ?? null;
}

export async function readFileEntry(
  config: ForgejoConfig,
  repository: string,
  path: string,
  ref?: string
): Promise<{ content: string; sha: string } | null> {
  const file = path.split("/").map(encodeURIComponent).join("/");
  const query = ref ? `?ref=${encodeURIComponent(ref)}` : "";
  const res = await forgejo(config, "GET", `/repos/${repoPath(repository)}/contents/${file}${query}`);
  if (res.status === 404) {
    await res.body?.cancel();
    return null;
  }
  if (!res.ok) throw await failure(res, "file read");
  const { content, sha } = (await res.json()) as { content: string; sha: string };
  return {
    content: new TextDecoder().decode(Uint8Array.from(atob(content.replace(/\s/g, "")), (c) => c.charCodeAt(0))),
    sha
  };
}

export type ForgejoFileChange =
  | { operation: "create"; path: string; content: string }
  | { operation: "update"; path: string; content: string; sha: string; fromPath?: string }
  | { operation: "delete"; path: string; sha: string };

function base64(text: string): string {
  let binary = "";
  for (const byte of new TextEncoder().encode(text)) binary += String.fromCharCode(byte);
  return btoa(binary);
}

export async function changeFiles(
  config: ForgejoConfig,
  repository: string,
  changes: ForgejoFileChange[],
  message: string,
  branch = "main"
): Promise<string> {
  const res = await forgejo(config, "POST", `/repos/${repoPath(repository)}/contents`, {
    branch,
    message,
    files: changes.map((c) => ({
      operation: c.operation,
      path: c.path,
      ...(c.operation === "delete" ? {} : { content: base64(c.content) }),
      ...(c.operation === "create" ? {} : { sha: c.sha }),
      ...(c.operation === "update" && c.fromPath ? { from_path: c.fromPath } : {})
    }))
  });
  if (!res.ok) throw await failure(res, "file change");
  const body = (await res.json()) as { commit?: { sha?: string } };
  if (!body.commit?.sha) throw new Error("Forgejo file change returned no commit");
  return body.commit.sha;
}

/** The same fields of a commit that GitHub's commit API gives. */
export type ForgejoCommit = {
  sha: string;
  commit: {
    message: string;
    author?: { name?: string; date?: string } | null;
    committer?: { name?: string; date?: string } | null;
  };
};

/** The commit `ref` names, which may be a short sha; the result's `sha` is the full one. */
export async function getCommit(config: ForgejoConfig, repository: string, ref: string): Promise<ForgejoCommit> {
  const res = await forgejo(config, "GET", `/repos/${repoPath(repository)}/git/commits/${encodeURIComponent(ref)}`);
  if (!res.ok) throw await failure(res, "commit lookup");
  return (await res.json()) as ForgejoCommit;
}

/** A Forgejo call that failed with a status the caller acts on: a missing file, or a stale or racing write. */
export class ForgejoStatusError extends Error {
  constructor(
    message: string,
    readonly status: number
  ) {
    super(message);
    this.name = "ForgejoStatusError";
  }
}

async function statusFailure(res: Response, what: string): Promise<ForgejoStatusError> {
  // The status is the evidence callers act on (a definite 4xx rejection vs. an ambiguous failure),
  // so an unreadable body must not replace it with a status-less error.
  let detail: string;
  try {
    detail = reason(await res.text());
  } catch {
    detail = "(response body unreadable)";
  }
  return new ForgejoStatusError(`Forgejo ${what} failed: ${res.status} ${detail}`, res.status);
}

/** A path inside a repo, for the contents API. A "." or ".." segment, or an empty one, never reaches the URL. */
function filePath(path: string): string {
  const parts = path.split("/");
  if (parts.some((p) => p === "" || p === "." || p === "..")) throw new Error("Not a file path in the repository");
  return parts.map(encodeURIComponent).join("/");
}

function toBase64(text: string): string {
  let binary = "";
  for (const byte of new TextEncoder().encode(text)) binary += String.fromCharCode(byte);
  return btoa(binary);
}

/**
 * A file on the default branch with its blob sha, the same shape as GitHub's getFileFromRepo. A missing file
 * throws a ForgejoStatusError with status 404.
 */
export async function getRepoFile(
  config: ForgejoConfig,
  repository: string,
  path: string
): Promise<{ content: string; sha: string }> {
  const res = await forgejo(config, "GET", `/repos/${repoPath(repository)}/contents/${filePath(path)}`);
  if (!res.ok) throw await statusFailure(res, "file read");
  const body = (await res.json()) as { type?: string; content?: string | null; sha: string } | unknown[];
  if (Array.isArray(body) || body.type !== "file" || typeof body.content !== "string") {
    throw new Error("File is not a file");
  }
  const bytes = Uint8Array.from(atob(body.content.replace(/\s/g, "")), (c) => c.charCodeAt(0));
  return { content: new TextDecoder().decode(bytes), sha: body.sha };
}

/** Tree entries per page; Forgejo's default cap on a git tree page. */
const TREE_PAGE_SIZE = 1000;

/**
 * Every file on the default branch, recursively, the same shape as GitHub's listFilesInRepo. An empty repo
 * has no branch yet, so it lists nothing.
 */
export async function listRepoFiles(
  config: ForgejoConfig,
  repository: string
): Promise<{ name: string; path: string; size: number; sha: string }[]> {
  const path = repoPath(repository);
  const repo = await forgejo(config, "GET", `/repos/${path}`);
  if (!repo.ok) throw await statusFailure(repo, "repo lookup");
  const { empty, default_branch } = (await repo.json()) as { empty?: boolean; default_branch: string };
  if (empty) return [];
  // The tree API takes a commit or tree sha, so the branch is resolved first.
  const branch = await forgejo(config, "GET", `/repos/${path}/branches/${encodeURIComponent(default_branch)}`);
  if (!branch.ok) throw await statusFailure(branch, "branch lookup");
  const { commit } = (await branch.json()) as { commit: { id: string } };
  const files: { name: string; path: string; size: number; sha: string }[] = [];
  for (let page = 1; ; page++) {
    const res = await forgejo(
      config,
      "GET",
      `/repos/${path}/git/trees/${encodeURIComponent(commit.id)}?recursive=true&per_page=${TREE_PAGE_SIZE}&page=${page}`
    );
    if (!res.ok) throw await statusFailure(res, "tree read");
    const tree = (await res.json()) as {
      tree?: { path: string; type: string; size?: number; sha: string }[] | null;
      truncated?: boolean;
    };
    const entries = tree.tree ?? [];
    for (const entry of entries) {
      if (entry.type !== "blob") continue;
      files.push({ name: entry.path.split("/").pop()!, path: entry.path, size: entry.size ?? 0, sha: entry.sha });
    }
    // Forgejo marks every page but the last as truncated.
    if (!tree.truncated || entries.length === 0) return files;
  }
}

/**
 * Creates the file on the default branch, or replaces it when `sha` names the blob being replaced, the same
 * contract as GitHub's writeFileToRepo. A stale sha or a create that races an existing file throws a
 * ForgejoStatusError with Forgejo's status (409 or 422, or 404 when the file was deleted since it was read).
 */
export async function writeRepoFile(
  config: ForgejoConfig,
  repository: string,
  path: string,
  content: string,
  message: string,
  sha?: string
): Promise<{ commit_sha?: string; content_sha?: string }> {
  const res = await forgejo(config, sha ? "PUT" : "POST", `/repos/${repoPath(repository)}/contents/${filePath(path)}`, {
    content: toBase64(content),
    message,
    ...(sha ? { sha } : {})
  });
  if (!res.ok) throw await statusFailure(res, sha ? "file update" : "file create");
  const body = (await res.json()) as { commit?: { sha?: string } | null; content?: { sha?: string } | null };
  return { commit_sha: body.commit?.sha, content_sha: body.content?.sha };
}

/**
 * Runs grade.yml at `sha`, as GitHub's triggerWorkflow does: tag the commit (`gradingTagForSha`) and dispatch the
 * workflow at that tag. `config.signal` stops it. Before the dispatch is sent that is a pre-dispatch error, and after it
 * nobody knows whether Forgejo took it.
 */
export async function startGrading(
  config: ForgejoConfig,
  repository: string,
  sha: string,
  tagRef: GradingTagRef = { kind: "submit" }
): Promise<void> {
  const tag = gradingTagForSha(sha, tagRef);
  assertDispatchNotAborted(config.signal);
  try {
    await tagCommit(config, repository, tag, sha);
  } catch (err) {
    throw markPreDispatchError(err);
  }
  assertDispatchNotAborted(config.signal);
  const res = await forgejo(config, "POST", `/repos/${repoPath(repository)}/actions/workflows/grade.yml/dispatches`, {
    ref: tag
  });
  if (!res.ok) throw await statusFailure(res, "workflow dispatch");
}

/**
 * Points `tag` at `sha`. An existing tag at `sha` is reused. One at another commit is replaced, since a
 * student with write access can push the tag first, and a dispatch at it would then build their commit.
 * Forgejo's tag routes take the name unencoded, slash included (checked on 15.0.9).
 */
async function tagCommit(config: ForgejoConfig, repository: string, tag: string, sha: string): Promise<void> {
  const tags = `/repos/${repoPath(repository)}/tags`;
  for (let attempt = 0; attempt < 2; attempt++) {
    const created = await forgejo(config, "POST", tags, {
      tag_name: tag,
      target: sha,
      message: "pawtograder submission"
    });
    if (created.ok) return;
    if (created.status !== 409) throw await failure(created, "submission tag");
    const existing = await forgejo(config, "GET", `${tags}/${tag}`);
    if (!existing.ok) throw await failure(existing, "submission tag lookup");
    const { commit } = (await existing.json()) as { commit?: { sha?: string } };
    if (commit?.sha?.toLowerCase() === sha.toLowerCase()) return;
    const deleted = await forgejo(config, "DELETE", `${tags}/${tag}`);
    if (!deleted.ok && deleted.status !== 404) throw await failure(deleted, "submission tag delete");
  }
  throw new Error("The submission tag points at another commit, and was pushed again after Pawtograder replaced it");
}

/** Gives login write access, then reports whether Forgejo says they have it. */
export async function grantWrite(config: ForgejoConfig, repository: string, login: string): Promise<boolean> {
  const user = encodeURIComponent(login);
  const put = await forgejo(config, "PUT", `/repos/${repoPath(repository)}/collaborators/${user}`, {
    permission: "write"
  });
  if (!put.ok) throw await failure(put, "collaborator add");
  const res = await forgejo(config, "GET", `/repos/${repoPath(repository)}/collaborators/${user}/permission`);
  if (!res.ok) throw await failure(res, "collaborator permission read");
  const { permission } = (await res.json()) as { permission: string };
  return permission === "write" || permission === "admin";
}

/**
 * Where archiveRepo moves a repo: `archived-<timestamp>-<name>` under the same owner, the shape
 * archiveRepoAndLock produces on GitHub. Forgejo caps repo names at 100 characters. A name that has to be cut
 * ends in a hash of the whole original name instead, so two long names that share their first 60-odd
 * characters still get different destinations when they are archived in the same millisecond. The caller picks
 * this before the rename and records it, so an attempt that renames the repo and then loses the write of where
 * it went leaves the path behind instead of a repo nobody can find (#1378).
 */
export function archivedRepoName(repository: string, now = new Date()): string {
  // Refuse anything that isn't a plain owner/name here too, where the name is chosen.
  repoPath(repository);
  const [owner, name] = repository.split("/");
  return `${owner}/${cappedArchivedName(name, now)}`;
}

/**
 * True when the repo is at `repository`, which is then archived. Used for a destination an earlier attempt
 * renamed the repo to: Forgejo applies the rename and the archive flag of one PATCH as separate steps, so that
 * attempt may have moved the repo and failed before locking it.
 */
async function ensureArchivedAt(config: ForgejoConfig, repository: string): Promise<boolean> {
  const res = await forgejo(config, "GET", `/repos/${repoPath(repository)}`);
  if (res.status === 404) {
    await res.body?.cancel();
    return false;
  }
  if (!res.ok) throw await failure(res, "repo read");
  const { archived } = (await res.json()) as { archived?: boolean };
  if (archived === true) return true;
  const patch = await forgejo(config, "PATCH", `/repos/${repoPath(repository)}`, { archived: true });
  if (!patch.ok) throw await failure(patch, "repo archive");
  await patch.body?.cancel();
  return true;
}

/**
 * Locks a repo that no longer belongs to a student or group, as archiveRepoAndLock does on GitHub: removes every
 * collaborator, then renames it to `destination` so the old name is free again, and marks it archived, which
 * makes it read-only. Team access (the class's staff) stays. Returns where the repo ended up, or null when it is
 * gone: a repo missing from its old name is looked for at `destination` first, because an earlier attempt may
 * have renamed it and failed before recording that, and the retry must not conclude the repo vanished.
 */
export async function archiveRepo(
  config: ForgejoConfig,
  repository: string,
  destination: string = archivedRepoName(repository)
): Promise<string | null> {
  const path = repoPath(repository);
  const [owner] = repository.split("/");
  repoPath(destination);
  const [destinationOwner, archivedName] = destination.split("/");
  // The destination comes back from forgejo_repo_archives, so it can only ever rename the repo in place.
  if (destinationOwner !== owner) throw new Error("The Forgejo archive destination is in another owner");
  const found = await forgejo(config, "GET", `/repos/${path}`);
  if (found.status === 404) {
    await found.body?.cancel();
    // The rename comes last, once every collaborator is gone, so a repo sitting at the destination has no
    // collaborators left: an earlier attempt got that far and lost the write of where it went. It may not be
    // locked yet, which ensureArchivedAt finishes.
    return (await ensureArchivedAt(config, destination)) ? destination : null;
  }
  if (!found.ok) throw await failure(found, "repo read");
  await found.body?.cancel();
  // Every page, not just the first: a collaborator left off the list would keep write access to a repo that is
  // about to be read-only for everyone else.
  const collaborators = await listAll<{ login: string }>(config, `/repos/${path}/collaborators`, "collaborators read");
  for (const { login } of collaborators) await removeCollaborator(config, repository, login);
  const res = await forgejo(config, "PATCH", `/repos/${path}`, { name: archivedName, archived: true });
  if (res.status === 404) {
    await res.body?.cancel();
    return (await ensureArchivedAt(config, destination)) ? destination : null;
  }
  if (!res.ok) throw await failure(res, "repo archive");
  await res.body?.cancel();
  return destination;
}

export type RecentCommit = { sha: string; root: boolean };

/** Newest first, one page; Forgejo may cap it below `limit` at [api].MAX_RESPONSE_ITEMS. */
export async function listRecentCommits(
  config: ForgejoConfig,
  repository: string,
  limit = 100
): Promise<RecentCommit[] | null> {
  const res = await forgejo(
    config,
    "GET",
    `/repos/${repoPath(repository)}/commits?limit=${limit}&stat=false&verification=false&files=false`
  );
  if (res.status === 404 || res.status === 409) {
    await res.body?.cancel();
    return res.status === 404 ? null : [];
  }
  if (!res.ok) throw await failure(res, "commits read");
  return ((await res.json()) as { sha: string; parents?: unknown[] }[]).map((c) => ({
    sha: c.sha,
    root: Array.isArray(c.parents) && c.parents.length === 0
  }));
}

/**
 * Whether any commit on the default branch has ever touched `path` (e.g., to distinguish a repo
 * provisioned without `.github/workflows/grade.yml` from one where it was later deleted).
 */
export async function hasFileHistory(
  config: ForgejoConfig,
  repository: string,
  path: string,
  ref?: string
): Promise<boolean> {
  const query = new URLSearchParams({
    path,
    limit: "1",
    stat: "false",
    verification: "false",
    files: "false"
  });
  if (ref) query.set("sha", ref);
  const res = await forgejo(config, "GET", `/repos/${repoPath(repository)}/commits?${query}`);
  if (res.status === 404 || res.status === 409) {
    await res.body?.cancel();
    return false;
  }
  if (!res.ok) throw await failure(res, "file history read");
  const commits = (await res.json()) as unknown[];
  return Array.isArray(commits) && commits.length > 0;
}

type GitTreePage = {
  tree: { path: string; mode: string; type: string; sha: string }[] | null;
  truncated: boolean;
  total_count?: number;
};

/** Forgejo reports the commit's own sha as its tree sha (commits API and /git/trees), so only the entries are real. */
export async function readTopLevelTree(config: ForgejoConfig, repository: string, sha: string): Promise<string | null> {
  const path = `/repos/${repoPath(repository)}/git/trees/${encodeURIComponent(sha)}`;
  const entries: string[] = [];
  for (let page = 1; page <= 1000; page++) {
    const res = await forgejo(config, "GET", `${path}?page=${page}&per_page=1000`);
    if (res.status === 404) {
      await res.body?.cancel();
      return null;
    }
    if (!res.ok) throw await failure(res, "tree read");
    const body = (await res.json()) as GitTreePage;
    const batch = body.tree ?? [];
    entries.push(...batch.map((e) => JSON.stringify([e.mode, e.type, e.sha, e.path])));
    // Forgejo says `truncated` on the last page too when it is exactly full, so the count ends the list as well.
    const total = body.total_count;
    if (!body.truncated || batch.length === 0 || (total !== undefined && entries.length >= total)) {
      if (total !== undefined && entries.length !== total) {
        throw new Error(`Forgejo tree read failed: got ${entries.length} of ${total} entries`);
      }
      return `[${entries.sort().join(",")}]`;
    }
  }
  throw new Error("Forgejo tree read failed: the list didn't end");
}

/** Also refuses an in-flight push: Forgejo's pre-receive hook rechecks the pusher's access. */
export async function revokeCollaborators(config: ForgejoConfig, repository: string): Promise<boolean> {
  const collaborators = await listPages<{ login: string }>(
    config,
    `/repos/${repoPath(repository)}/collaborators`,
    "collaborators read",
    true
  );
  if (collaborators === null) return false;
  for (const { login } of collaborators) await removeCollaborator(config, repository, login);
  return true;
}

/** Archived, Forgejo refuses every push, even after a collaborator re-grant; archiveRepo still renames it. */
export async function lockRepo(config: ForgejoConfig, repository: string): Promise<boolean> {
  const res = await forgejo(config, "PATCH", `/repos/${repoPath(repository)}`, { archived: true });
  if (res.status === 404) {
    await res.body?.cancel();
    return false;
  }
  if (!res.ok) throw await failure(res, "repo lock");
  await res.body?.cancel();
  return true;
}

export type RefTip = { ref: string; sha: string };

/** Forgejo gives an annotated tag's commit sha, not the tag object's. */
export async function listRefTips(config: ForgejoConfig, repository: string): Promise<RefTip[] | null> {
  const path = `/repos/${repoPath(repository)}`;
  const branches = await listPages<{ name: string; commit?: { id?: string } }>(
    config,
    `${path}/branches`,
    "branches read",
    true
  );
  if (branches === null) return null;
  const tags = await listPages<{ name: string; commit?: { sha?: string } }>(config, `${path}/tags`, "tags read", true);
  if (tags === null) return null;
  return [
    ...branches.map((b) => ({ ref: `refs/heads/${b.name}`, sha: b.commit?.id ?? "" })),
    ...tags.map((t) => ({ ref: `refs/tags/${t.name}`, sha: t.commit?.sha ?? "" }))
  ];
}

/** Deletes the repo. False when it was already gone. */
export async function deleteRepo(config: ForgejoConfig, repository: string): Promise<boolean> {
  const res = await forgejo(config, "DELETE", `/repos/${repoPath(repository)}`);
  if (res.status === 404) {
    await res.body?.cancel();
    return false;
  }
  if (!res.ok) throw await failure(res, "repo deletion");
  await res.body?.cancel();
  return true;
}

// Forgejo has no "maintain", which GitHub gives the staff team. Write is the closest: staff can push, review
// and run Actions on every repo, but can't delete one, change its collaborators or edit its settings.
const STAFF_TEAM_UNITS: Record<string, "read" | "write"> = {
  "repo.code": "write",
  "repo.issues": "write",
  "repo.pulls": "write",
  "repo.releases": "write",
  "repo.wiki": "write",
  "repo.projects": "write",
  "repo.packages": "write",
  "repo.actions": "write",
  "repo.ext_issues": "read",
  "repo.ext_wiki": "read"
};

type ForgejoTeam = {
  id: number;
  name: string;
  permission: string;
  includes_all_repositories: boolean;
  can_create_org_repo?: boolean;
  units_map?: Record<string, string>;
};

/**
 * Every item of a list endpoint. A short page doesn't end the list: Forgejo caps `limit` at
 * [api].MAX_RESPONSE_ITEMS, which an operator may set below 50. So the list ends at X-Total-Count, or at an
 * empty page when Forgejo doesn't send the count.
 */
async function listPages<T>(
  config: ForgejoConfig,
  path: string,
  what: string,
  goneIsNull: boolean
): Promise<T[] | null> {
  const items: T[] = [];
  const separator = path.includes("?") ? "&" : "?";
  for (let page = 1; page <= 1000; page++) {
    const res = await forgejo(config, "GET", `${path}${separator}page=${page}&limit=50`);
    if (goneIsNull && res.status === 404) {
      await res.body?.cancel();
      return null;
    }
    if (!res.ok) throw await failure(res, what);
    const total = res.headers.get("X-Total-Count");
    const batch = (await res.json()) as T[];
    items.push(...batch);
    if (batch.length === 0 || (total !== null && items.length >= Number(total))) return items;
  }
  throw new Error(`Forgejo ${what} failed: the list didn't end`);
}

async function listAll<T>(config: ForgejoConfig, path: string, what: string): Promise<T[]> {
  return (await listPages<T>(config, path, what, false)) as T[];
}

/**
 * The id of the class's staff team in org, created if it doesn't exist. Its permission is write, and it holds
 * only the repos it's given, never every repo in the org: two classes can share an org. An existing team with
 * other settings (someone edited it by hand) is set back.
 */
export async function ensureStaffTeam(config: ForgejoConfig, org: string, name: string): Promise<number> {
  const orgPath = `/orgs/${encodeURIComponent(org)}`;
  const settings = {
    name,
    description: "Course staff. Managed by Pawtograder.",
    permission: "write",
    includes_all_repositories: false,
    can_create_org_repo: false,
    units: Object.keys(STAFF_TEAM_UNITS),
    units_map: STAFF_TEAM_UNITS
  };
  const teams = await listAll<ForgejoTeam>(config, `${orgPath}/teams`, "org teams read");
  const existing = teams.find((t) => t.name.toLowerCase() === name.toLowerCase());
  if (!existing) {
    const res = await forgejo(config, "POST", `${orgPath}/teams`, settings);
    if (!res.ok) throw await failure(res, "staff team create");
    return ((await res.json()) as ForgejoTeam).id;
  }
  // An owner team is the org's Owners, whose members own every repo in it; never repurpose it.
  if (existing.permission === "owner") throw new Error("The Forgejo staff team name belongs to the org's owners");
  if (existing.permission !== "write" || existing.includes_all_repositories || existing.can_create_org_repo) {
    const res = await forgejo(config, "PATCH", `/teams/${existing.id}`, settings);
    if (!res.ok) throw await failure(res, "staff team update");
    await res.body?.cancel();
  }
  return existing.id;
}

export const GIT_WORKER_TEAM = "pawtograder-git-worker";
const GIT_WORKER_TEAM_UNITS: Record<string, string> = {
  "repo.code": "write",
  "repo.pulls": "write",
  "repo.actions": "write"
};

/**
 * The org team that lets the git worker read and write every repo in the org, whoever it belongs to.
 * It is separate from the staff team, whose members are exactly the class's staff, and its only
 * member is `workerUsername`. Dispatching grade.yml after a seed needs write on Actions.
 */
export async function ensureGitWorkerTeam(config: ForgejoConfig, org: string, workerUsername: string): Promise<number> {
  const orgPath = `/orgs/${encodeURIComponent(org)}`;
  const settings = {
    name: GIT_WORKER_TEAM,
    description: "Pawtograder's git worker. Managed by Pawtograder.",
    permission: "write",
    includes_all_repositories: true,
    can_create_org_repo: false,
    units: Object.keys(GIT_WORKER_TEAM_UNITS),
    units_map: GIT_WORKER_TEAM_UNITS
  };
  const teams = await listAll<ForgejoTeam>(config, `${orgPath}/teams`, "org teams read");
  const existing = teams.find((t) => t.name.toLowerCase() === GIT_WORKER_TEAM);
  let id: number;
  if (!existing) {
    const res = await forgejo(config, "POST", `${orgPath}/teams`, settings);
    if (!res.ok) throw await failure(res, "git worker team create");
    id = ((await res.json()) as ForgejoTeam).id;
  } else {
    if (existing.permission === "owner") throw new Error("The Forgejo git worker team is the org's owners");
    id = existing.id;
    const units = existing.units_map ?? {};
    if (
      existing.permission !== "write" ||
      !existing.includes_all_repositories ||
      existing.can_create_org_repo ||
      Object.entries(GIT_WORKER_TEAM_UNITS).some(([unit, access]) => units[unit] !== access)
    ) {
      const res = await forgejo(config, "PATCH", `/teams/${id}`, settings);
      if (!res.ok) throw await failure(res, "git worker team update");
      await res.body?.cancel();
    }
  }
  await syncTeamMembers(config, id, [workerUsername]);
  // syncTeamMembers skips a login Forgejo doesn't know, which here means the worker has no access.
  const members = await listAll<{ login: string }>(config, `/teams/${id}/members`, "team members read");
  if (!members.some((m) => m.login.toLowerCase() === workerUsername.toLowerCase())) {
    throw new Error("The Forgejo git worker account doesn't exist");
  }
  return id;
}

/** The repo's size in KiB and whether it is archived, as Forgejo reports them. */
export async function repoSizeAndArchived(
  config: ForgejoConfig,
  repository: string
): Promise<{ sizeKib: number; archived: boolean }> {
  const res = await forgejo(config, "GET", `/repos/${repoPath(repository)}`);
  if (!res.ok) throw await failure(res, "repo read");
  const { size, archived } = (await res.json()) as { size?: unknown; archived?: unknown };
  if (typeof size !== "number") throw new Error("Forgejo didn't report the repo's size");
  return { sizeKib: size, archived: archived === true };
}

/** Who may read a class's repo besides its students. */
export type TrustedForgejoReaders = {
  /** The class's staff teams in the repo's org, by name. */
  teams: string[];
  /** The class's staff. */
  staff: RepoReader[];
  /** Pawtograder's own accounts. */
  logins: string[];
};

/**
 * Throws unless everybody who can read the repo is one of `approved` or `trusted`, or an owner of its org. A
 * collaborator who isn't is removed first, which only an account that administers the repo may do. A login that
 * belongs to another account than the recorded one is refused, not removed.
 *
 * Access through a team doesn't show among the collaborators, so the members of the repo's teams are checked too. A
 * team whose members this account can't list fails the check: its name doesn't say who is in it.
 */
export async function confirmRepoReaders(
  config: ForgejoConfig,
  repository: string,
  approved: RepoReader[],
  trusted: TrustedForgejoReaders
): Promise<void> {
  if (readersWithoutId(approved).length > 0) {
    throw new Error("An approved student's Forgejo account has no recorded id, so it can't be verified");
  }
  const repo = `/repos/${repoPath(repository)}`;
  const metadata = await forgejo(config, "GET", repo);
  if (!metadata.ok) throw await failure(metadata, "repo read");
  // The lists below leave out the readers of a public or instance-wide ("internal") repo.
  const { private: isPrivate, internal } = (await metadata.json()) as { private?: boolean; internal?: boolean };
  if (isPrivate !== true || internal === true) throw new Error("The Forgejo repo is not private");

  const lower = (names: string[]) => new Set(names.map((name) => name.toLowerCase()));
  const known = [...approved, ...trusted.staff];
  const allowed = lower([...known.map((reader) => reader.login), ...trusted.logins]);
  type Account = { login: string; id?: number };
  const extra = (people: Account[]) => people.filter(({ login }) => !allowed.has(login.toLowerCase()));
  const assertIdentities = (people: Account[]) => {
    if (impostors(people, known).length > 0) {
      throw new Error("A Forgejo login that can read the repo belongs to another account than the recorded one");
    }
  };
  const collaborators = () => listAll<Account>(config, `${repo}/collaborators`, "collaborators read");
  for (const { login } of extra(await collaborators())) await removeCollaborator(config, repository, login);
  // Read again, because a removal that was accepted isn't proof that it took effect.
  const left = await collaborators();
  if (extra(left).length > 0) {
    throw new Error(`The Forgejo repo still has ${extra(left).length} collaborators who weren't approved`);
  }
  assertIdentities(left);
  // The list shows who has an approved login only once they are on it. The others get access later, by login.
  const listed = lower(left.map(({ login }) => login));
  for (const student of approved.filter(({ login }) => !listed.has(login.toLowerCase()))) {
    const res = await forgejo(config, "GET", `/users/${encodeURIComponent(student.login)}`);
    if (!res.ok) throw await failure(res, "approved student's account read");
    const account = (await res.json()) as Account;
    if (String(account.id) !== student.accountId || account.login?.toLowerCase() !== student.login.toLowerCase()) {
      throw new Error("An approved student's Forgejo login belongs to another account than the recorded one");
    }
  }

  const trustedTeams = lower([...trusted.teams, GIT_WORKER_TEAM]);
  for (const team of await listAll<ForgejoTeam>(config, `${repo}/teams`, "repo teams read")) {
    if (team.permission === "owner") continue;
    if (!trustedTeams.has(team.name.toLowerCase())) {
      throw new Error("The Forgejo repo can be read by a team that isn't the class's staff");
    }
    const members = await verifiableTeamMembers(config, team);
    if (extra(members).length > 0) {
      throw new Error("The Forgejo staff team still has a member who isn't on the class's staff");
    }
    assertIdentities(members);
  }
}

/** The team's members. Throws, naming the team, when they can't be listed for any reason. */
async function verifiableTeamMembers(config: ForgejoConfig, team: ForgejoTeam) {
  try {
    return await listAll<{ login: string; id?: number }>(config, `/teams/${team.id}/members`, "team members read");
  } catch (cause) {
    // Losing the lease says nothing about the team.
    config.lease?.assertHeld();
    const why = cause instanceof Error ? cause.message : String(cause);
    throw new Error(
      `The members of the Forgejo team ${team.name} could not be verified, so nothing is pushed (${why}). ` +
        "The git worker's account must be able to list them.",
      { cause }
    );
  }
}

/**
 * Makes the team's members exactly `logins`: removes the departed ones, then adds the missing ones. Removals
 * go first so a failing addition can't keep a departed member on the team; the addition is retried on the
 * next pass. Names are compared case-insensitively, as Forgejo does. A login Forgejo no longer knows is
 * skipped, not fatal, so one deleted account can't keep the rest of the staff out.
 */
export async function syncTeamMembers(
  config: ForgejoConfig,
  teamId: number,
  logins: string[]
): Promise<{ added: number; removed: number }> {
  const path = `/teams/${teamId}/members`;
  const current = new Map(
    (await listAll<{ login: string }>(config, path, "team members read")).map((m) => [m.login.toLowerCase(), m.login])
  );
  const wanted = new Set(logins.map((l) => l.toLowerCase()));
  let added = 0;
  let removed = 0;
  for (const [lower, login] of current) {
    if (wanted.has(lower)) continue;
    const res = await forgejo(config, "DELETE", `${path}/${encodeURIComponent(login)}`);
    if (!res.ok && res.status !== 404) throw await failure(res, "team member remove");
    await res.body?.cancel();
    removed++;
  }
  for (const login of wanted) {
    if (current.has(login)) continue;
    const res = await forgejo(config, "PUT", `${path}/${encodeURIComponent(login)}`);
    if (res.status === 404) {
      await res.body?.cancel();
      continue;
    }
    if (!res.ok) throw await failure(res, "team member add");
    await res.body?.cancel();
    added++;
  }
  return { added, removed };
}

/**
 * Adds each of `repositories` to the team, if it isn't already there. Every one must be in `org`, the team's
 * own org. A repo that doesn't exist (a handout deleted by hand) is skipped. Repos are only ever added: like
 * GitHub, staff keep access to a repo that is no longer linked to a student.
 */
export async function grantTeamRepos(
  config: ForgejoConfig,
  teamId: number,
  org: string,
  repositories: string[]
): Promise<number> {
  const current = new Set(
    (await listAll<{ full_name: string }>(config, `/teams/${teamId}/repos`, "team repos read")).map((r) =>
      r.full_name.toLowerCase()
    )
  );
  let added = 0;
  for (const repository of repositories) {
    if (current.has(repository.toLowerCase())) continue;
    const path = repoPath(repository);
    if (repository.split("/")[0].toLowerCase() !== org.toLowerCase()) {
      throw new Error("A staff repo isn't in the class's Forgejo org");
    }
    const res = await forgejo(config, "PUT", `/teams/${teamId}/repos/${path}`);
    if (res.status === 404) {
      await res.body?.cancel();
      continue;
    }
    if (!res.ok) throw await failure(res, "team repo add");
    await res.body?.cancel();
    current.add(repository.toLowerCase());
    added++;
  }
  return added;
}

/**
 * Takes login off the repo's collaborators. Already gone is success: Forgejo answers 204 when they weren't one,
 * 404 when the repo is gone and 422 "user does not exist" when the account is.
 */
export async function removeCollaborator(config: ForgejoConfig, repository: string, login: string): Promise<void> {
  const res = await forgejo(
    config,
    "DELETE",
    `/repos/${repoPath(repository)}/collaborators/${encodeURIComponent(login)}`
  );
  if (res.ok || res.status === 404) {
    await res.body?.cancel();
    return;
  }
  const text = await res.text();
  if (res.status === 422 && reason(text) === "user does not exist") return;
  throw new Error(`Forgejo collaborator remove failed: ${res.status} ${reason(text)}`);
}
