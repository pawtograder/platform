// Rotates the edge functions' CODER_API_TOKEN (#1448). Run by templates/coder-token-rotation.yaml.
//
// Nothing is deleted until the new token is in the Secret, every functions pod has restarted onto
// it and Coder still accepts it. Any earlier failure exits non-zero with the old token still valid.
// A token minted by a failed run is left behind and deleted by the next run that succeeds.
import { readFileSync } from "node:fs";

// The runbook's name, so the first run also deletes a hand-minted token.
const PREFIX = "pawtograder-edge-functions";
const SA = "/var/run/secrets/kubernetes.io/serviceaccount";

const env = (name) => {
  const v = process.env[name];
  if (!v) throw new Error(`${name} is not set`);
  return v;
};

async function call(base, headers, method, path, body, contentType = "application/json") {
  const res = await fetch(base + path, {
    method,
    headers: { ...headers, Accept: "application/json", "Content-Type": contentType },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(30_000)
  });
  const text = await res.text();
  let json = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    // Not JSON, such as a proxy's error page: ok() reports the text.
  }
  return { status: res.status, json, text };
}

function ok(res, what, statuses = [200, 201]) {
  if (!statuses.includes(res.status)) throw new Error(`${what}: ${res.status} ${res.text.slice(0, 300)}`);
  return res.json;
}

async function main() {
  const ns = env("NAMESPACE");
  const secretName = env("SECRET");
  const deployments = env("DEPLOYMENTS").split(/\s+/).filter(Boolean);
  const hours = /^(\d+)h$/.exec(env("TOKEN_LIFETIME"))?.[1];
  if (!hours) throw new Error(`TOKEN_LIFETIME must be whole hours, such as 8760h, not ${process.env.TOKEN_LIFETIME}`);
  const rolloutMs = Number(process.env.ROLLOUT_TIMEOUT_SECONDS || 900) * 1000;
  const kubeApi = process.env.KUBE_API || "https://kubernetes.default.svc";
  const kubeToken = readFileSync(process.env.KUBE_TOKEN_FILE || `${SA}/token`, "utf-8").trim();
  const kube = (method, path, body, ct) => call(kubeApi, { Authorization: `Bearer ${kubeToken}` }, method, path, body, ct);
  const coderApi = `${env("CODER_URL").replace(/\/+$/, "")}/api/v2`;
  const coder = (token, method, path, body) =>
    call(coderApi, token ? { "Coder-Session-Token": token } : {}, method, path, body);

  const secretPath = `/api/v1/namespaces/${ns}/secrets/${secretName}`;
  const existing = await kube("GET", secretPath);
  if (existing.status !== 404) {
    const owners = ok(existing, `read Secret ${secretName}`).metadata.ownerReferences ?? [];
    // ESO with creationPolicy Owner would put its own value back at the next refresh.
    if (owners.length) {
      const by = owners.map((o) => `${o.kind}/${o.name}`).join(", ");
      throw new Error(
        `Secret ${secretName} is owned by ${by}, which would overwrite the token. Remove that owner first (docs/operations/forgejo-coder.md, "Coder API token")`
      );
    }
  }

  const verify = async (token, when) => {
    const me = ok(await coder(token, "GET", "/users/me"), `new token ${when}`);
    if (!me.roles?.some((r) => r.name === "owner")) throw new Error(`new token ${when}: ${me.username} is not an owner`);
  };

  const session = ok(
    await coder(null, "POST", "/users/login", { email: env("ADMIN_EMAIL"), password: env("ADMIN_PASSWORD") }),
    "Coder login"
  ).session_token;
  try {
    const name = `${PREFIX}-${new Date().toISOString().replace(/\D/g, "").slice(0, 12)}`;
    const { key } = ok(
      await coder(session, "POST", "/users/me/keys/tokens", { token_name: name, lifetime: Number(hours) * 3600e9 }),
      `mint ${name}`
    );
    // A key is "<10-character id>-<secret>".
    const id = key.slice(0, 10);
    await verify(key, "after minting");
    console.log(`minted ${name} (${id})`);

    if (existing.status === 404) {
      ok(
        await kube("POST", `/api/v1/namespaces/${ns}/secrets`, {
          metadata: { name: secretName },
          stringData: { CODER_API_TOKEN: key }
        }),
        `create Secret ${secretName}`
      );
    } else {
      ok(
        await kube("PATCH", secretPath, { stringData: { CODER_API_TOKEN: key } }, "application/merge-patch+json"),
        `write Secret ${secretName}`
      );
    }
    console.log(`wrote Secret ${secretName}`);

    // envFrom is read at container start, so only pods created after the write hold the new token.
    const restartedAt = new Date().toISOString();
    for (const d of deployments) {
      const patch = { spec: { template: { metadata: { annotations: { "kubectl.kubernetes.io/restartedAt": restartedAt } } } } };
      ok(
        await kube("PATCH", `/apis/apps/v1/namespaces/${ns}/deployments/${d}`, patch, "application/strategic-merge-patch+json"),
        `restart ${d}`
      );
    }
    for (const d of deployments) {
      const deadline = Date.now() + rolloutMs;
      for (;;) {
        const dep = ok(await kube("GET", `/apis/apps/v1/namespaces/${ns}/deployments/${d}`), `read ${d}`);
        const s = dep.status ?? {};
        if (s.conditions?.some((c) => c.reason === "ProgressDeadlineExceeded")) throw new Error(`${d}: rollout stalled`);
        // kubectl rollout status's test: no old pods left and every new one available.
        const updated = s.updatedReplicas ?? 0;
        if (
          (s.observedGeneration ?? 0) >= dep.metadata.generation &&
          updated >= (dep.spec.replicas ?? 1) &&
          (s.replicas ?? 0) <= updated &&
          (s.availableReplicas ?? 0) >= updated
        )
          break;
        if (Date.now() > deadline) throw new Error(`${d}: not rolled out after ${rolloutMs / 1000}s`);
        await new Promise((r) => setTimeout(r, 5000));
      }
      console.log(`${d} rolled out`);
    }
    await verify(key, "after the restart");

    const keys = ok(await coder(session, "GET", "/users/me/keys/tokens?include_expired=true"), "list tokens");
    for (const k of keys) {
      if (k.id === id || !k.token_name.startsWith(PREFIX)) continue;
      ok(await coder(session, "DELETE", `/users/me/keys/${k.id}`), `delete ${k.token_name}`, [204, 404]);
      console.log(`deleted ${k.token_name} (${k.id})`);
    }
  } finally {
    await coder(session, "POST", "/users/logout").catch(() => {});
  }
}

main().catch((e) => {
  console.error(`rotation failed, old tokens kept: ${e.message}`);
  process.exitCode = 1;
});
