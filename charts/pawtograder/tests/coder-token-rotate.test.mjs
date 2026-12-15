// files/coder-token-rotate.mjs against a fake Coder and Kubernetes API.
// Run: node --test charts/pawtograder/tests/coder-token-rotate.test.mjs
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

const SCRIPT = new URL("../files/coder-token-rotate.mjs", import.meta.url).pathname;
const NEW_KEY = "newkey0001-secretsecretsecret";

async function rotate({ owners = [], roles = ["owner"], rollsOut = true } = {}) {
  const state = {
    tokens: [
      { id: "oldkey0001", token_name: "pawtograder-edge-functions-20261208" },
      { id: "otherkey01", token_name: "someone-else" }
    ],
    secret: { metadata: { name: "pawtograder-coder-api", ownerReferences: owners }, data: {} },
    restarted: [],
    deleted: []
  };
  const server = createServer(async (req, res) => {
    let body = "";
    for await (const c of req) body += c;
    const send = (status, json) => res.writeHead(status).end(json === undefined ? "" : JSON.stringify(json));
    const r = `${req.method} ${req.url}`;
    if (r === "POST /coder/api/v2/users/login") return send(201, { session_token: "session" });
    if (r === "POST /coder/api/v2/users/logout") return send(200, {});
    if (r === "POST /coder/api/v2/users/me/keys/tokens") {
      state.tokens.push({ id: NEW_KEY.slice(0, 10), token_name: JSON.parse(body).token_name });
      return send(201, { key: NEW_KEY });
    }
    if (r === "GET /coder/api/v2/users/me") return send(200, { username: "admin", roles: roles.map((name) => ({ name })) });
    if (r.startsWith("GET /coder/api/v2/users/me/keys/tokens")) return send(200, state.tokens);
    if (req.method === "DELETE") return state.deleted.push(req.url.split("/").pop()), send(204);
    if (r === "GET /kube/api/v1/namespaces/ns/secrets/pawtograder-coder-api") return send(200, state.secret);
    if (r === "PATCH /kube/api/v1/namespaces/ns/secrets/pawtograder-coder-api") {
      state.secret.stringData = JSON.parse(body).stringData;
      return send(200, state.secret);
    }
    const dep = /deployments\/(.+)$/.exec(req.url)?.[1];
    if (req.method === "PATCH" && dep) return state.restarted.push(dep), send(200, {});
    if (dep) {
      const n = rollsOut ? 2 : 1;
      return send(200, {
        metadata: { generation: 2 },
        spec: { replicas: 2 },
        status: { observedGeneration: 2, replicas: 2, updatedReplicas: n, availableReplicas: n }
      });
    }
    send(500, { message: `unexpected ${r}` });
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const tokenFile = join(mkdtempSync(join(tmpdir(), "rotate-")), "token");
  writeFileSync(tokenFile, "sa-token");
  const run = await new Promise((resolve) =>
    execFile(
      process.execPath,
      [SCRIPT],
      {
        env: {
          NAMESPACE: "ns",
          SECRET: "pawtograder-coder-api",
          DEPLOYMENTS: "pawtograder-functions pawtograder-functions-canary",
          TOKEN_LIFETIME: "8760h",
          ROLLOUT_TIMEOUT_SECONDS: "0",
          KUBE_API: `${base}/kube`,
          KUBE_TOKEN_FILE: tokenFile,
          CODER_URL: `${base}/coder/`,
          ADMIN_EMAIL: "admin@example.com",
          ADMIN_PASSWORD: "pw"
        }
      },
      (error, stdout, stderr) => resolve({ code: error?.code ?? 0, out: stdout + stderr })
    )
  );
  server.close();
  return { ...run, state };
}

test("writes the new token, restarts every Deployment, then deletes only older edge-functions tokens", async () => {
  const { code, out, state } = await rotate();
  assert.equal(code, 0, out);
  assert.deepEqual(state.secret.stringData, { CODER_API_TOKEN: NEW_KEY });
  assert.deepEqual(state.restarted, ["pawtograder-functions", "pawtograder-functions-canary"]);
  assert.deepEqual(state.deleted, ["oldkey0001"]);
  assert.doesNotMatch(out, /secretsecret/);
});

test("refuses a Secret an ExternalSecret owns, before minting", async () => {
  const { code, out, state } = await rotate({ owners: [{ kind: "ExternalSecret", name: "pawtograder-coder-api" }] });
  assert.equal(code, 1);
  assert.match(out, /owned by ExternalSecret\/pawtograder-coder-api/);
  assert.equal(state.tokens.length, 2);
});

test("keeps the old token when the new one is not an owner's", async () => {
  const { code, out, state } = await rotate({ roles: ["member"] });
  assert.equal(code, 1);
  assert.match(out, /not an owner/);
  assert.equal(state.secret.stringData, undefined);
  assert.deepEqual(state.deleted, []);
});

test("keeps the old token when a Deployment does not roll out", async () => {
  const { code, out, state } = await rotate({ rollsOut: false });
  assert.equal(code, 1);
  assert.match(out, /pawtograder-functions: not rolled out/);
  assert.deepEqual(state.deleted, []);
});
