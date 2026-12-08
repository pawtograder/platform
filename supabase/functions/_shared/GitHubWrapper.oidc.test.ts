/**
 * Unit tests for validateOIDCToken's issuer allowlist and audience check: which job tokens can create submissions.
 *
 * Run from supabase/functions:  deno test --no-check --allow-env --allow-net _shared/GitHubWrapper.oidc.test.ts
 * (--no-check: GitHubWrapper transitively imports octokit, whose bundled types trip deno's checker.)
 */
import { assertEquals, assertInstanceOf, assertRejects } from "jsr:@std/assert@^1";
import { create, getNumericDate } from "https://deno.land/x/djwt@v3.0.2/mod.ts";
import { JobTokenRejectedError, UserVisibleError } from "./HandlerUtils.ts";

// GitHubWrapper builds a GitHub App at import time, which needs a non-empty private key.
Deno.env.set("GITHUB_PRIVATE_KEY_STRING", Deno.env.get("GITHUB_PRIVATE_KEY_STRING") || "test-placeholder-key");
const { assertJobTokenMatchesRepository, findActorUserId, validateOIDCToken } = await import("./GitHubWrapper.ts");
// Callers accept only GitHub unless they opt in; the Forgejo cases below opt in.
const validateEither = (token: string) => validateOIDCToken(token, ["github", "forgejo"]);

const GITHUB_JWKS_URL = "https://token.actions.githubusercontent.com/.well-known/jwks";
const FORGEJO_URL = "https://git.example.edu";
const FORGEJO_JWKS_URL = `${FORGEJO_URL}/api/actions/.well-known/keys`;

async function signingKey(kid: string) {
  const pair = await crypto.subtle.generateKey(
    { name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" },
    true,
    ["sign", "verify"]
  );
  const jwk = { ...(await crypto.subtle.exportKey("jwk", pair.publicKey)), kid, alg: "RS256", use: "sig" };
  return { kid, privateKey: pair.privateKey, jwk };
}

function sign(key: { kid: string; privateKey: CryptoKey }, claims: Record<string, unknown>) {
  const now = getNumericDate(0);
  return create(
    { alg: "RS256", typ: "JWT", kid: key.kid },
    { iat: now, nbf: now, exp: now + 3600, ...claims },
    key.privateKey
  );
}

// Claim shapes taken from real tokens: Forgejo 15.0.9 for a run dispatched on a pawtograder-submit tag.
const forgejoClaims = {
  iss: `${FORGEJO_URL}/api/actions`,
  aud: `${FORGEJO_URL}/demo-class`,
  sub: "repo:demo-class/hw1-student1:ref:refs/tags/pawtograder-submit/fbb8271",
  actor: "pawtograder",
  event_name: "workflow_dispatch",
  ref: "refs/tags/pawtograder-submit/fbb8271",
  ref_type: "tag",
  repository: "demo-class/hw1-student1",
  repository_owner: "demo-class",
  run_id: "4",
  run_attempt: "1",
  sha: "fbb8271",
  workflow_ref: "demo-class/hw1-student1/.github/workflows/grade.yml@refs/tags/pawtograder-submit/fbb8271"
};
const githubClaims = {
  ...forgejoClaims,
  iss: "https://token.actions.githubusercontent.com",
  aud: "https://github.com/demo-class",
  actor: "pawtograder[bot]"
};

/** Serves the given key sets by URL for the duration of `fn`, and records every URL fetched. */
async function withJwks(byUrl: Record<string, { jwk: JsonWebKey }[]>, fn: (fetched: string[]) => Promise<void>) {
  const realFetch = globalThis.fetch;
  const fetched: string[] = [];
  globalThis.fetch = ((input: string | URL | Request) => {
    const url = input instanceof Request ? input.url : String(input);
    fetched.push(url);
    const keys = byUrl[url];
    if (!keys) throw new Error(`unexpected fetch: ${url}`);
    return Promise.resolve(new Response(JSON.stringify({ keys: keys.map((k) => k.jwk) })));
  }) as typeof fetch;
  try {
    await fn(fetched);
  } finally {
    globalThis.fetch = realFetch;
  }
}

/** SecurityError keeps a fixed message and puts the reason in `details`. */
async function assertSecurityError(fn: () => Promise<unknown>, reason: string) {
  const err = await assertRejects(fn);
  // wrapRequestHandler reports this type to Sentry even on endpoints that mute other denials.
  assertInstanceOf(err, JobTokenRejectedError);
  assertEquals(err.details.startsWith(reason), true);
}

const assertUntrustedIssuer = (fn: () => Promise<unknown>) => assertSecurityError(fn, "Untrusted OIDC token issuer");

async function withForgejoUrl(value: string | undefined, fn: () => Promise<void>) {
  const previous = Deno.env.get("FORGEJO_URL");
  if (value === undefined) Deno.env.delete("FORGEJO_URL");
  else Deno.env.set("FORGEJO_URL", value);
  try {
    await fn();
  } finally {
    if (previous === undefined) Deno.env.delete("FORGEJO_URL");
    else Deno.env.set("FORGEJO_URL", previous);
  }
}

Deno.test("validateOIDCToken: GitHub token verifies against GitHub's keys -> provider github", async () => {
  const key = await signingKey("gh-1");
  await withForgejoUrl(undefined, () =>
    withJwks({ [GITHUB_JWKS_URL]: [key] }, async (fetched) => {
      const claims = await validateOIDCToken(await sign(key, githubClaims));
      assertEquals(claims.provider, "github");
      assertEquals(claims.repository, "demo-class/hw1-student1");
      assertEquals(fetched, [GITHUB_JWKS_URL]);
    })
  );
});

Deno.test("validateOIDCToken: GitHub enterprise issuer under the GitHub host still uses GitHub's keys", async () => {
  const key = await signingKey("gh-ent");
  await withJwks({ [GITHUB_JWKS_URL]: [key] }, async (fetched) => {
    const claims = await validateOIDCToken(
      await sign(key, { ...githubClaims, iss: "https://token.actions.githubusercontent.com/some-enterprise" })
    );
    assertEquals(claims.provider, "github");
    assertEquals(fetched, [GITHUB_JWKS_URL]);
  });
});

Deno.test("validateOIDCToken: Forgejo token verifies when FORGEJO_URL is set -> provider forgejo", async () => {
  const key = await signingKey("fj-1");
  // A trailing slash, as an operator might write it, must not change the issuer we expect.
  await withForgejoUrl(`${FORGEJO_URL}/`, () =>
    withJwks({ [FORGEJO_JWKS_URL]: [key] }, async (fetched) => {
      const claims = await validateEither(await sign(key, forgejoClaims));
      assertEquals(claims.provider, "forgejo");
      assertEquals(claims.actor, "pawtograder");
      assertEquals(claims.workflow_ref, forgejoClaims.workflow_ref);
      assertEquals(fetched, [FORGEJO_JWKS_URL]);
    })
  );
});

Deno.test("validateOIDCToken: a Forgejo repository comes back lowercased; a GitHub one keeps its case", async () => {
  const key = await signingKey("fj-1");
  const cased = { repository: "Demo-Class/HW1-Student1", repository_owner: "Demo-Class" };
  await withForgejoUrl(FORGEJO_URL, () =>
    withJwks({ [FORGEJO_JWKS_URL]: [key] }, async () => {
      const claims = await validateEither(
        await sign(key, { ...forgejoClaims, ...cased, aud: `${FORGEJO_URL}/Demo-Class` })
      );
      assertEquals(claims.repository, "demo-class/hw1-student1");
    })
  );
  const ghKey = await signingKey("gh-1");
  await withForgejoUrl(undefined, () =>
    withJwks({ [GITHUB_JWKS_URL]: [ghKey] }, async () => {
      const claims = await validateOIDCToken(
        await sign(ghKey, { ...githubClaims, ...cased, aud: "https://github.com/Demo-Class" })
      );
      assertEquals(claims.repository, "Demo-Class/HW1-Student1");
    })
  );
});

Deno.test("validateOIDCToken: Forgejo token is rejected when FORGEJO_URL is unset, before any fetch", async () => {
  const key = await signingKey("fj-1");
  await withForgejoUrl(undefined, () =>
    withJwks({ [FORGEJO_JWKS_URL]: [key] }, async (fetched) => {
      await assertUntrustedIssuer(() => sign(key, forgejoClaims).then(validateOIDCToken));
      assertEquals(fetched, []);
    })
  );
});

Deno.test("validateOIDCToken: an issuer that isn't configured is rejected, before any fetch", async () => {
  const key = await signingKey("evil-1");
  await withForgejoUrl(FORGEJO_URL, () =>
    withJwks({}, async (fetched) => {
      for (const iss of [
        "https://git.attacker.example/api/actions",
        "https://token.actions.githubusercontent.com.attacker.example",
        `${FORGEJO_URL}/api/actions/extra`,
        undefined,
        123,
        [`${FORGEJO_URL}/api/actions`]
      ]) {
        await assertUntrustedIssuer(() => sign(key, { ...forgejoClaims, iss }).then(validateOIDCToken));
      }
      assertEquals(fetched, []);
    })
  );
});

Deno.test("validateOIDCToken: Forgejo issuer with a kid that isn't in Forgejo's key set -> rejected", async () => {
  const published = await signingKey("fj-1");
  const attacker = await signingKey("attacker-kid");
  await withForgejoUrl(FORGEJO_URL, () =>
    withJwks({ [FORGEJO_JWKS_URL]: [published] }, async () => {
      await assertRejects(() => sign(attacker, forgejoClaims).then(validateEither), Error, "No public key found");
    })
  );
});

Deno.test("validateOIDCToken: Forgejo issuer signed by a different key under a published kid -> rejected", async () => {
  const published = await signingKey("fj-1");
  const attacker = await signingKey("fj-1");
  await withForgejoUrl(FORGEJO_URL, () =>
    withJwks({ [FORGEJO_JWKS_URL]: [published] }, async () => {
      await assertRejects(() => sign(attacker, forgejoClaims).then(validateEither), Error, "signature does not match");
    })
  );
});

Deno.test("validateOIDCToken: a token claiming GitHub's issuer but signed by Forgejo's key -> rejected", async () => {
  const forgejoKey = await signingKey("fj-1");
  const githubKey = await signingKey("gh-1");
  await withForgejoUrl(FORGEJO_URL, () =>
    withJwks({ [GITHUB_JWKS_URL]: [githubKey], [FORGEJO_JWKS_URL]: [forgejoKey] }, async () => {
      await assertRejects(() => sign(forgejoKey, githubClaims).then(validateOIDCToken), Error, "No public key found");
    })
  );
});

Deno.test("validateOIDCToken: a token claiming Forgejo's issuer but signed by GitHub's key -> rejected", async () => {
  const forgejoKey = await signingKey("fj-1");
  const githubKey = await signingKey("gh-1");
  await withForgejoUrl(FORGEJO_URL, () =>
    withJwks({ [GITHUB_JWKS_URL]: [githubKey], [FORGEJO_JWKS_URL]: [forgejoKey] }, async () => {
      await assertRejects(() => sign(githubKey, forgejoClaims).then(validateEither), Error, "No public key found");
    })
  );
});

Deno.test("validateOIDCToken: HS256 or alg none under a published kid -> rejected", async () => {
  const published = await signingKey("gh-1");
  const hmacKey = await crypto.subtle.generateKey({ name: "HMAC", hash: "SHA-256" }, true, ["sign", "verify"]);
  const now = getNumericDate(0);
  const claims = { iat: now, nbf: now, exp: now + 3600, ...githubClaims };
  await withJwks({ [GITHUB_JWKS_URL]: [published] }, async () => {
    const hs256 = await create({ alg: "HS256", typ: "JWT", kid: "gh-1" }, claims, hmacKey);
    await assertRejects(() => validateOIDCToken(hs256), Error, "does not match the key's algorithm");
    const unsigned = await create({ alg: "none", typ: "JWT", kid: "gh-1" }, claims, null);
    await assertRejects(() => validateOIDCToken(unsigned), Error, "does not allow a key");
  });
});

Deno.test("validateOIDCToken: a token expired by more than the one-hour leeway -> rejected", async () => {
  const key = await signingKey("gh-1");
  const twoHoursAgo = getNumericDate(-2 * 3600);
  await withJwks({ [GITHUB_JWKS_URL]: [key] }, async () => {
    await assertRejects(
      () =>
        sign(key, { ...githubClaims, iat: twoHoursAgo - 60, nbf: twoHoursAgo - 60, exp: twoHoursAgo }).then(
          validateOIDCToken
        ),
      Error,
      "expired"
    );
  });
});

Deno.test("validateOIDCToken: GitHub token with an audience other than the owner's URL -> rejected", async () => {
  const key = await signingKey("gh-1");
  await withJwks({ [GITHUB_JWKS_URL]: [key] }, async () => {
    for (const aud of [
      "sts.amazonaws.com",
      "https://github.com/other-class",
      `${FORGEJO_URL}/demo-class`,
      undefined,
      ["https://github.com/demo-class"]
    ]) {
      await assertSecurityError(
        () => sign(key, { ...githubClaims, aud }).then(validateOIDCToken),
        "Unexpected OIDC token audience"
      );
    }
  });
});

Deno.test("validateOIDCToken: Forgejo token with GitHub's audience for the same owner -> rejected", async () => {
  const key = await signingKey("fj-1");
  await withForgejoUrl(FORGEJO_URL, () =>
    withJwks({ [FORGEJO_JWKS_URL]: [key] }, async () => {
      await assertSecurityError(
        () => sign(key, { ...forgejoClaims, aud: "https://github.com/demo-class" }).then(validateEither),
        "Unexpected OIDC token audience"
      );
    })
  );
});

Deno.test("validateOIDCToken: owner case differences in the audience are accepted", async () => {
  const key = await signingKey("gh-1");
  await withJwks({ [GITHUB_JWKS_URL]: [key] }, async () => {
    const claims = await validateOIDCToken(await sign(key, { ...githubClaims, aud: "https://github.com/Demo-Class" }));
    assertEquals(claims.provider, "github");
  });
});

Deno.test("validateOIDCToken: only the owner is case-insensitive, not a FORGEJO_URL path", async () => {
  const key = await signingKey("fj-1");
  const base = `${FORGEJO_URL}/Forge`;
  const claims = { ...forgejoClaims, iss: `${base}/api/actions` };
  await withForgejoUrl(base, () =>
    withJwks({ [`${base}/api/actions/.well-known/keys`]: [key] }, async () => {
      await assertSecurityError(
        () => sign(key, { ...claims, aud: `${FORGEJO_URL}/forge/demo-class` }).then(validateEither),
        "Unexpected OIDC token audience"
      );
      const verified = await validateEither(await sign(key, { ...claims, aud: `${base}/Demo-Class` }));
      assertEquals(verified.provider, "forgejo");
    })
  );
});

Deno.test(
  "validateOIDCToken: a Forgejo token is rejected by default even with FORGEJO_URL set, before any fetch",
  async () => {
    const key = await signingKey("fj-1");
    await withForgejoUrl(FORGEJO_URL, () =>
      withJwks({ [FORGEJO_JWKS_URL]: [key] }, async (fetched) => {
        await assertSecurityError(
          () => sign(key, forgejoClaims).then(validateOIDCToken),
          "OIDC token provider not accepted here"
        );
        assertEquals(fetched, []);
      })
    );
  }
);

/** A client whose repositories lookup returns `rows`, recording the repository it was asked for. */
/** Answers the `repositories` lookup with `rows` and the `assignments` (handout) lookup with `handouts`. */
function repositoriesClient(
  rows: { git_provider: string }[],
  error: { message: string } | null = null,
  handouts: { git_provider: string }[] = []
) {
  const asked: unknown[] = [];
  const queryFor = (table: string, result: { git_provider: string }[]) => {
    const query = {
      select: () => query,
      eq: (column: string, value: unknown) => {
        asked.push([table, column, value]);
        return query;
      },
      then: (done: (result: { data: { git_provider: string }[] | null; error: unknown }) => void) =>
        done({ data: error ? null : result, error })
    };
    return query;
  };
  const client = {
    from: (table: string) => {
      if (table === "repositories") return queryFor(table, rows);
      assertEquals(table, "assignments");
      return queryFor(table, handouts);
    }
  };
  return { client: client as unknown as Parameters<typeof assertJobTokenMatchesRepository>[0], asked };
}

Deno.test(
  "assertJobTokenMatchesRepository: a token is accepted only for a repository on its own provider",
  async () => {
    const github = { git_provider: "github" };
    const forgejo = { git_provider: "forgejo" };
    const cases: [
      provider: "github" | "forgejo",
      rows: { git_provider: string }[],
      handouts: { git_provider: string }[],
      accepted: boolean
    ][] = [
      ["github", [github], [], true],
      ["github", [], [], true], // grader and E2E repositories have no row and are no assignment's handout
      ["github", [forgejo], [], false],
      ["forgejo", [forgejo], [], true],
      ["forgejo", [github], [], false],
      ["forgejo", [], [], false],
      // A name is unique per provider (#1093), so it can be on both hosts.
      ["github", [github, forgejo], [], true],
      ["forgejo", [github, forgejo], [], true],
      // A handout has no row and takes its assignment's provider (#1440).
      ["forgejo", [], [forgejo], true],
      ["github", [], [forgejo], false],
      ["github", [], [github], true],
      ["forgejo", [], [github], false]
    ];
    for (const [provider, rows, handouts, accepted] of cases) {
      const { client, asked } = repositoriesClient(rows, null, handouts);
      const check = () => assertJobTokenMatchesRepository(client, { repository: "demo-class/hw1-student1", provider });
      if (accepted) {
        await check();
      } else {
        const err = await assertRejects(check);
        assertInstanceOf(err, JobTokenRejectedError);
        assertEquals(err.reason, "provider");
      }
      const expected: unknown[] = [["repositories", "repository", "demo-class/hw1-student1"]];
      if (rows.length === 0) expected.push(["assignments", "template_repo", "demo-class/hw1-student1"]);
      assertEquals(asked, expected);
    }
  }
);

Deno.test("assertJobTokenMatchesRepository: a failed lookup is an error, not a rejection", async () => {
  const { client } = repositoriesClient([], { message: "502 from PostgREST" });
  const err = await assertRejects(() =>
    assertJobTokenMatchesRepository(client, { repository: "demo-class/hw1-student1", provider: "github" })
  );
  assertInstanceOf(err, UserVisibleError);
});

/** A client that answers one lookup on `table` with `row`, recording the filters it was given. */
function actorClient(table: string, row: { user_id: string } | null) {
  const asked: unknown[] = [];
  let queried = false;
  const query = {
    select: () => query,
    eq: (column: string, value: unknown) => (asked.push(["eq", column, value]), query),
    ilike: (column: string, value: unknown) => (asked.push(["ilike", column, value]), query),
    maybeSingle: () => Promise.resolve({ data: row, error: null })
  };
  const client = {
    from: (name: string) => {
      queried = true;
      assertEquals(name, table);
      return query;
    }
  };
  return {
    client: client as unknown as Parameters<typeof findActorUserId>[0],
    asked,
    queried: () => queried
  };
}

Deno.test("findActorUserId: a Forgejo actor is the account with that login on the configured instance", async () => {
  const { client, asked } = actorClient("git_accounts", { user_id: "u-1" });
  assertEquals(
    await findActorUserId(client, { actor: "pat.lee", provider: "forgejo" }, "https://git.example.edu"),
    "u-1"
  );
  assertEquals(asked, [
    ["eq", "provider", "forgejo"],
    ["eq", "instance_url", "https://git.example.edu"],
    ["eq", "login", "pat.lee"]
  ]);
});

Deno.test(
  "findActorUserId: with FORGEJO_URL unset, a Forgejo actor matches nobody and nothing is queried",
  async () => {
    const { client, queried } = actorClient("git_accounts", { user_id: "u-1" });
    assertEquals(await findActorUserId(client, { actor: "pat.lee", provider: "forgejo" }, undefined), null);
    assertEquals(queried(), false);
  }
);

Deno.test("findActorUserId: an unknown Forgejo login matches nobody", async () => {
  const { client } = actorClient("git_accounts", null);
  assertEquals(
    await findActorUserId(client, { actor: "forgejo-admin", provider: "forgejo" }, "https://git.example.edu"),
    null
  );
});

Deno.test("findActorUserId: a GitHub actor is still looked up by GitHub username", async () => {
  const { client, asked } = actorClient("users", { user_id: "u-2" });
  assertEquals(
    await findActorUserId(client, { actor: "PatLee", provider: "github" }, "https://git.example.edu"),
    "u-2"
  );
  assertEquals(asked, [["ilike", "github_username", "PatLee"]]);
});
