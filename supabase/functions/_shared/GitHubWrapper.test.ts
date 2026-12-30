/**
 * Unit tests for the empty-repo detection helpers that make createRepo self-healing.
 *
 * These are the decision points that turn a blank student repo into either a repair
 * (delete + regenerate) or a precise, non-retryable error — so they're worth pinning down.
 * They take an Octokit as a parameter, so we drive them with a fake `request` router.
 *
 * Run from supabase/functions:  deno test --no-check --allow-env --allow-net _shared/GitHubWrapper.test.ts
 * (--no-check: this module transitively imports octokit whose bundled types trip deno's local
 *  checker; that's pre-existing and unrelated to the logic under test.)
 */
import { assertEquals, assertRejects } from "jsr:@std/assert@^1";
import { Octokit, RequestError } from "npm:octokit";
import { isPreDispatchError } from "./GradingTag.ts";

// GitHubWrapper builds a GitHub App at import time, which requires a non-empty private key. The
// helpers under test never authenticate, so set a placeholder before importing the module (dynamic
// import so the env is set first — static imports would hoist above this).
Deno.env.set("GITHUB_PRIVATE_KEY_STRING", Deno.env.get("GITHUB_PRIVATE_KEY_STRING") || "test-placeholder-key");
const {
  archiveRepoAndLockWithOctokit,
  assertSourceForkable,
  buildArchivedGitHubRepoName,
  destinationHasContent,
  dispatchGradingWorkflow,
  assertSourceNotEmpty,
  cancelLapsedInvitation,
  computeCollaboratorRemovals,
  confirmedRemovals,
  createRepo,
  filterToDirectCollaborators,
  findPendingOrgInvitation,
  getGitHubUserIfExists,
  getTeamAndCreateIfNeeded,
  getTeamMembers,
  isArchivedGitHubRepoName,
  isGitHubArchivedRepoError,
  isGitHubRepoNameCollisionError,
  isRepoEmpty,
  isTeamAlreadyExistsError,
  isValidRepoFullName,
  classifyRepoPresence,
  listCollaboratorsOrThrowMissing,
  MissingInstallationError,
  NonRetryableGitHubError,
  NonRetryableRepoError,
  planPendingInvitation,
  publicSupabaseUrl,
  RepositoryMissingError,
  RepositoryUnreadableError,
  resolveExistingTeamSlug,
  resolveTeamIds,
  resolveTeamSlugIfExists,
  TeamMembersUnreadableError,
  TeamNotFoundError,
  toPublicSupabaseUrl
} = await import("./GitHubWrapper.ts");
const { UserVisibleError } = await import("./HandlerUtils.ts");

type Handler = (params: Record<string, unknown>) => unknown;

function fakeOctokit(handlers: Record<string, Handler>): Octokit {
  const call = async (route: string, params: Record<string, unknown>) => {
    const h = handlers[route];
    if (!h) throw new Error(`unexpected route: ${route}`);
    return await h(params);
  };
  return {
    request: call,
    // paginate returns the concatenated items; our list handlers return the array directly.
    paginate: async (route: string, params: Record<string, unknown>) => await call(route, params)
  } as unknown as Octokit;
}

function requestError(status: number, message = "error", data: unknown = {}): RequestError {
  return new RequestError(message, status, {
    request: { method: "GET", url: "https://api.github.com/x", headers: {} },
    // deno-lint-ignore no-explicit-any
    response: { status, url: "https://api.github.com/x", headers: {}, data } as any
  });
}

// GitHub's 422 for a duplicate team name: structured `code: "already_exists"` on a Team resource.
function teamAlreadyExistsError(): RequestError {
  return requestError(422, "Validation Failed", {
    errors: [{ resource: "Team", code: "already_exists", field: "name" }]
  });
}

const META_OK: Handler = () => ({ data: { default_branch: "main" } });

Deno.test("isRepoEmpty: default-branch ref resolves -> not empty", async () => {
  const octokit = fakeOctokit({
    "GET /repos/{owner}/{repo}": META_OK,
    "GET /repos/{owner}/{repo}/git/ref/{ref}": () => ({ data: { object: { sha: "abc" } } })
  });
  assertEquals(await isRepoEmpty(octokit, "org", "repo"), false);
});

Deno.test("isRepoEmpty: 409 Git Repository is empty -> empty", async () => {
  const octokit = fakeOctokit({
    "GET /repos/{owner}/{repo}": META_OK,
    "GET /repos/{owner}/{repo}/git/ref/{ref}": () => {
      throw requestError(409, "Git Repository is empty.");
    }
  });
  assertEquals(await isRepoEmpty(octokit, "org", "repo"), true);
});

Deno.test("isRepoEmpty: 404 on ref -> empty", async () => {
  const octokit = fakeOctokit({
    "GET /repos/{owner}/{repo}": META_OK,
    "GET /repos/{owner}/{repo}/git/ref/{ref}": () => {
      throw requestError(404, "Not Found");
    }
  });
  assertEquals(await isRepoEmpty(octokit, "org", "repo"), true);
});

Deno.test("isRepoEmpty: unexpected error (500) rethrows", async () => {
  const octokit = fakeOctokit({
    "GET /repos/{owner}/{repo}": META_OK,
    "GET /repos/{owner}/{repo}/git/ref/{ref}": () => {
      throw requestError(500, "Server Error");
    }
  });
  await assertRejects(() => isRepoEmpty(octokit, "org", "repo"), RequestError);
});

Deno.test("assertSourceNotEmpty: populated source resolves", async () => {
  const octokit = fakeOctokit({
    "GET /repos/{owner}/{repo}": META_OK,
    "GET /repos/{owner}/{repo}/git/ref/{ref}": () => ({ data: { object: { sha: "abc" } } })
  });
  // Should not throw.
  await assertSourceNotEmpty(octokit, "org", "template", "org/template");
});

Deno.test("assertSourceNotEmpty: empty source -> NonRetryableRepoError", async () => {
  const octokit = fakeOctokit({
    "GET /repos/{owner}/{repo}": META_OK,
    "GET /repos/{owner}/{repo}/git/ref/{ref}": () => {
      throw requestError(409, "Git Repository is empty.");
    }
  });
  const err = await assertRejects(
    () => assertSourceNotEmpty(octokit, "org", "template", "org/template"),
    NonRetryableRepoError
  );
  assertEquals(err.message.includes("empty"), true);
});

Deno.test("assertSourceNotEmpty: missing source (404 on repo) -> NonRetryableRepoError", async () => {
  const octokit = fakeOctokit({
    "GET /repos/{owner}/{repo}": () => {
      throw requestError(404, "Not Found");
    }
  });
  const err = await assertRejects(
    () => assertSourceNotEmpty(octokit, "org", "template", "org/template"),
    NonRetryableRepoError
  );
  assertEquals(err.message.includes("not found"), true);
});

// --- Telling "not yet" from "never again" on the collaborator read ---
//
// A 404 from the collaborators endpoint is ambiguous: read-after-create lag on a repo that exists
// (worth the 93s retry ladder) or a repo that is gone (where the ladder buys nothing and the
// escaping RequestError trips the org's method circuit). These pin the classification.

Deno.test("classifyRepoPresence: repo readable -> present", async () => {
  const octokit = fakeOctokit({ "GET /repos/{owner}/{repo}": META_OK });
  assertEquals(await classifyRepoPresence(octokit, "org", "repo", "all"), "present");
});

Deno.test("classifyRepoPresence: 404 on an all-repos installation -> absent", async () => {
  // Only here is a 404 proof: the installation can see every repo in the org, so there was
  // nothing to hide.
  const octokit = fakeOctokit({
    "GET /repos/{owner}/{repo}": () => {
      throw requestError(404, "Not Found");
    }
  });
  assertEquals(await classifyRepoPresence(octokit, "org", "repo", "all"), "absent");
});

Deno.test("classifyRepoPresence: 404 on a selected-repos installation -> inaccessible, NOT absent", async () => {
  // A repo we were never granted 404s exactly like a deleted one. Calling this "absent" would
  // park a LIVE repo and skip it forever after access was restored.
  const octokit = fakeOctokit({
    "GET /repos/{owner}/{repo}": () => {
      throw requestError(404, "Not Found");
    }
  });
  assertEquals(await classifyRepoPresence(octokit, "org", "repo", "selected"), "inaccessible");
});

Deno.test(
  'classifyRepoPresence: a statusless error whose message says "Not Found" -> unknown, never absent',
  async () => {
    // isGitHubNotFoundError has a `message.includes("Not Found")` fallback, so a transport/proxy
    // error or a wrapped 5xx carrying that text would otherwise be read as proof of deletion and
    // park a repo whose existence was never confirmed. This classification uses status only.
    const octokit = fakeOctokit({
      "GET /repos/{owner}/{repo}": () => {
        throw new Error("socket hang up: Not Found");
      }
    });
    assertEquals(await classifyRepoPresence(octokit, "org", "repo", "all"), "unknown");
  }
);

Deno.test("classifyRepoPresence: a wrapped 5xx mentioning Not Found -> unknown, never absent", async () => {
  const octokit = fakeOctokit({
    "GET /repos/{owner}/{repo}": () => {
      throw requestError(502, "Bad Gateway: Not Found");
    }
  });
  assertEquals(await classifyRepoPresence(octokit, "org", "repo", "all"), "unknown");
});

Deno.test("classifyRepoPresence: 404 with an undetermined installation scope -> unknown, so it retries", async () => {
  // undefined scope means the lookup failed, not that the install is "selected". Terminating here
  // would discard a permission sync (or leave a missing row unparked) because an auxiliary lookup
  // hit a 5xx or a rate limit.
  const octokit = fakeOctokit({
    "GET /repos/{owner}/{repo}": () => {
      throw requestError(404, "Not Found");
    }
  });
  assertEquals(await classifyRepoPresence(octokit, "org", "repo", undefined), "unknown");
});

Deno.test("classifyRepoPresence: probe itself fails (non-404) -> unknown, never absent", async () => {
  // "We could not find out" must never be recorded as "the repo is gone" — that would park live
  // repos during a GitHub outage.
  const octokit = fakeOctokit({
    "GET /repos/{owner}/{repo}": () => {
      throw requestError(500, "Server Error");
    }
  });
  assertEquals(await classifyRepoPresence(octokit, "org", "repo", "all"), "unknown");
});

Deno.test("listCollaboratorsOrThrowMissing: happy path returns the collaborator list", async () => {
  const octokit = fakeOctokit({
    "GET /repos/{owner}/{repo}/collaborators": () => [{ login: "student", role_name: "write" }]
  });
  const got = await listCollaboratorsOrThrowMissing(octokit, "org", "repo", async () => "all");
  assertEquals(got.length, 1);
});

Deno.test(
  "listCollaboratorsOrThrowMissing: 404 on a repo that EXISTS -> rethrows, so the ladder still retries",
  async () => {
    const octokit = fakeOctokit({
      "GET /repos/{owner}/{repo}/collaborators": () => {
        throw requestError(404, "Not Found");
      },
      "GET /repos/{owner}/{repo}": META_OK
    });
    const err = await assertRejects(
      () => listCollaboratorsOrThrowMissing(octokit, "org", "repo", async () => "all"),
      RequestError
    );
    assertEquals(err.status, 404);
  }
);

Deno.test(
  "listCollaboratorsOrThrowMissing: 404 on a repo that is GONE -> terminal RepositoryMissingError",
  async () => {
    const octokit = fakeOctokit({
      "GET /repos/{owner}/{repo}/collaborators": () => {
        throw requestError(404, "Not Found");
      },
      "GET /repos/{owner}/{repo}": () => {
        throw requestError(404, "Not Found");
      }
    });
    const err = await assertRejects(
      () => listCollaboratorsOrThrowMissing(octokit, "org", "repo", async () => "all"),
      RepositoryMissingError
    );
    assertEquals(err.fullName, "org/repo");
    // The worker branches on this to keep the failure per-row instead of tripping the org circuit.
    assertEquals(err instanceof NonRetryableGitHubError, true);
  }
);

Deno.test(
  "listCollaboratorsOrThrowMissing: 404 on a selected-repos install -> RepositoryUnreadableError, terminal but not proof",
  async () => {
    // Both endpoints 404 because the installation was never granted this repo, not because it was
    // deleted. This must be terminal — retrying cannot make an ungranted repo readable, and letting
    // a bare 404 escape would spend the ladder and then trip the ORG-WIDE circuit over one repo —
    // while still not being proof of anything about the row.
    const octokit = fakeOctokit({
      "GET /repos/{owner}/{repo}/collaborators": () => {
        throw requestError(404, "Not Found");
      },
      "GET /repos/{owner}/{repo}": () => {
        throw requestError(404, "Not Found");
      }
    });
    const err = await assertRejects(
      () => listCollaboratorsOrThrowMissing(octokit, "org", "repo", async () => "selected"),
      RepositoryUnreadableError
    );
    assertEquals(err.fullName, "org/repo");
    // Non-retryable, so the worker keeps it off the shared circuit and out of the error threshold.
    assertEquals(err instanceof NonRetryableGitHubError, true);
    // But NOT the parking error: only proven-absent repos may touch the database.
    assertEquals(err instanceof RepositoryMissingError, false);
  }
);

Deno.test(
  "listCollaboratorsOrThrowMissing: parking requires the scope to still be all-repos after the probe",
  async () => {
    // The TOCTOU: scope read as "all" before the probe, narrowed by an admin, so a live but
    // newly-deselected repo 404s. Confirming after the 404 catches it and refuses to park.
    const selections: Array<"all" | "selected"> = ["all", "selected"];
    const octokit = fakeOctokit({
      "GET /repos/{owner}/{repo}/collaborators": () => {
        throw requestError(404, "Not Found");
      },
      "GET /repos/{owner}/{repo}": () => {
        throw requestError(404, "Not Found");
      }
    });
    const err = await assertRejects(
      () => listCollaboratorsOrThrowMissing(octokit, "org", "repo", async () => selections.shift()),
      RepositoryUnreadableError
    );
    assertEquals(err instanceof RepositoryMissingError, false);
  }
);

Deno.test("listCollaboratorsOrThrowMissing: scope unreadable on confirmation -> rethrows, parks nothing", async () => {
  // Second read failed. We had one "all" and one shrug, which is not proof.
  const selections: Array<"all" | undefined> = ["all", undefined];
  const octokit = fakeOctokit({
    "GET /repos/{owner}/{repo}/collaborators": () => {
      throw requestError(404, "Not Found");
    },
    "GET /repos/{owner}/{repo}": () => {
      throw requestError(404, "Not Found");
    }
  });
  const err = await assertRejects(
    () => listCollaboratorsOrThrowMissing(octokit, "org", "repo", async () => selections.shift()),
    RequestError
  );
  assertEquals(err.status, 404);
});

Deno.test("listCollaboratorsOrThrowMissing: a rate-limited probe propagates, so the worker can back off", async () => {
  // Not "unknown": flattening it would strip Retry-After before detectRateLimitType sees it, and
  // the job would surface as a generic failure that opens the org circuit.
  const octokit = fakeOctokit({
    "GET /repos/{owner}/{repo}/collaborators": () => {
      throw requestError(404, "Not Found");
    },
    "GET /repos/{owner}/{repo}": () => {
      throw requestError(429, "Too Many Requests");
    }
  });
  const err = await assertRejects(
    () => listCollaboratorsOrThrowMissing(octokit, "org", "repo", async () => "all"),
    RequestError
  );
  assertEquals(err.status, 429);
});

Deno.test("listCollaboratorsOrThrowMissing: a 404 whose repo is PRESENT is passed through untouched", async () => {
  // The invariant that lets the whole-sync backstop be applied broadly: a 404 that was never about
  // the repo (e.g. a deleted GitHub account on a collaborator PUT) must not be reinterpreted as a
  // missing repo, or a live repo gets parked because a student deleted their account.
  const octokit = fakeOctokit({
    "GET /repos/{owner}/{repo}/collaborators": () => {
      throw requestError(404, "Not Found");
    },
    "GET /repos/{owner}/{repo}": META_OK
  });
  const err = await assertRejects(
    () => listCollaboratorsOrThrowMissing(octokit, "org", "repo", async () => "all"),
    RequestError
  );
  assertEquals(err.status, 404);
  assertEquals(err instanceof RepositoryMissingError, false);
  assertEquals(err instanceof RepositoryUnreadableError, false);
});

Deno.test("listCollaboratorsOrThrowMissing: passes affiliation through, and still classifies its 404", async () => {
  // The direct-collaborator read is the sync's second retry ladder; it needs the same in-band
  // classification, so the helper has to carry `affiliation` without losing that behaviour.
  let seenAffiliation: unknown = "unset";
  const octokit = fakeOctokit({
    "GET /repos/{owner}/{repo}/collaborators": (params) => {
      seenAffiliation = params.affiliation;
      throw requestError(404, "Not Found");
    },
    "GET /repos/{owner}/{repo}": () => {
      throw requestError(404, "Not Found");
    }
  });
  await assertRejects(
    () =>
      listCollaboratorsOrThrowMissing(octokit, "org", "repo", async () => "all", {
        affiliation: "direct"
      }),
    RepositoryMissingError
  );
  assertEquals(seenAffiliation, "direct");
});

Deno.test("listCollaboratorsOrThrowMissing: omits affiliation when not asked for", async () => {
  let seenAffiliation: unknown = "unset";
  const octokit = fakeOctokit({
    "GET /repos/{owner}/{repo}/collaborators": (params) => {
      seenAffiliation = params.affiliation;
      return [];
    }
  });
  await listCollaboratorsOrThrowMissing(octokit, "org", "repo", async () => "all");
  assertEquals(seenAffiliation, undefined);
});

Deno.test("listCollaboratorsOrThrowMissing: selection is resolved lazily, never on the happy path", async () => {
  // The resolver hits GitHub, so it must not be called when the collaborator read succeeds.
  let resolverCalls = 0;
  const octokit = fakeOctokit({
    "GET /repos/{owner}/{repo}/collaborators": () => [{ login: "student", role_name: "write" }]
  });
  await listCollaboratorsOrThrowMissing(octokit, "org", "repo", async () => {
    resolverCalls++;
    return "all";
  });
  assertEquals(resolverCalls, 0);
});

Deno.test(
  "listCollaboratorsOrThrowMissing: a resolver that cannot answer -> rethrows, terminates nothing",
  async () => {
    // fetchRepositorySelection returns undefined when it cannot read the installation — a transient
    // 5xx or rate limit. That must stay retryable: it is neither proof of deletion nor proof of a
    // selected-repos install, so it may neither park the row nor discard the job.
    const octokit = fakeOctokit({
      "GET /repos/{owner}/{repo}/collaborators": () => {
        throw requestError(404, "Not Found");
      },
      "GET /repos/{owner}/{repo}": () => {
        throw requestError(404, "Not Found");
      }
    });
    const err = await assertRejects(
      () => listCollaboratorsOrThrowMissing(octokit, "org", "repo", async () => undefined),
      RequestError
    );
    assertEquals(err.status, 404);
  }
);

Deno.test("listCollaboratorsOrThrowMissing: non-404 propagates without an existence probe", async () => {
  // No "GET /repos/{owner}/{repo}" handler: fakeOctokit throws on an unexpected route, so this
  // fails loudly if a 403 ever starts costing an extra request.
  const octokit = fakeOctokit({
    "GET /repos/{owner}/{repo}/collaborators": () => {
      throw requestError(403, "Forbidden");
    }
  });
  const err = await assertRejects(
    () => listCollaboratorsOrThrowMissing(octokit, "org", "repo", async () => "all"),
    RequestError
  );
  assertEquals(err.status, 403);
});

// --- Fork-source preflight (assertSourceForkable) ---
//
// Regression cover for the CS 4535 incident of 2026-09-09: a private handout in an org that
// forbids forking private repos made every create_repo for the assignment fail with a 403 that
// nothing classified as terminal, so the reconciler re-enqueued the rows for 8.5 hours.

Deno.test("assertSourceForkable: forkable source -> no throw", async () => {
  const octokit = fakeOctokit({
    "GET /repos/{owner}/{repo}": () => ({ data: { allow_forking: true, private: true } })
  });
  // Should not throw: private is fine as long as the org permits forking private repos.
  await assertSourceForkable(octokit, "org", "handout", "org/handout");
});

Deno.test("assertSourceForkable: private + forking disabled -> names the org policy", async () => {
  const octokit = fakeOctokit({
    "GET /repos/{owner}/{repo}": () => ({ data: { allow_forking: false, private: true } })
  });
  const err = await assertRejects(
    () => assertSourceForkable(octokit, "org", "handout", "org/handout"),
    NonRetryableRepoError
  );
  // The instructor needs both remedies, and this is the one that matches a private source.
  assertEquals(err.message.includes("does not allow forking private repositories"), true);
  assertEquals(err.message.includes("make org/handout public"), true);
});

Deno.test("assertSourceForkable: public + forking disabled -> names the repo setting", async () => {
  const octokit = fakeOctokit({
    "GET /repos/{owner}/{repo}": () => ({ data: { allow_forking: false, private: false } })
  });
  const err = await assertRejects(
    () => assertSourceForkable(octokit, "org", "handout", "org/handout"),
    NonRetryableRepoError
  );
  assertEquals(err.message.includes("forking is disabled on that repository"), true);
});

Deno.test("assertSourceForkable: missing source (404) -> NonRetryableRepoError", async () => {
  const octokit = fakeOctokit({
    "GET /repos/{owner}/{repo}": () => {
      throw requestError(404, "Not Found");
    }
  });
  const err = await assertRejects(
    () => assertSourceForkable(octokit, "org", "handout", "org/handout"),
    NonRetryableRepoError
  );
  assertEquals(err.message.includes("not found"), true);
});

Deno.test("assertSourceForkable: absent allow_forking is not treated as disabled", async () => {
  const octokit = fakeOctokit({
    "GET /repos/{owner}/{repo}": () => ({ data: { private: true } })
  });
  // If GitHub ever stops sending the field, undefined must not park every fork-mode creation.
  await assertSourceForkable(octokit, "org", "handout", "org/handout");
});

Deno.test("assertSourceForkable: a transient read failure stays retryable", async () => {
  const octokit = fakeOctokit({
    "GET /repos/{owner}/{repo}": () => {
      throw requestError(500, "Internal Server Error");
    }
  });
  // Must NOT become NonRetryableRepoError: one failed read of the source is not evidence that the
  // course is misconfigured, and parking on it would strand a healthy assignment.
  const err = await assertRejects(() => assertSourceForkable(octokit, "org", "handout", "org/handout"));
  assertEquals(err instanceof NonRetryableRepoError, false);
  assertEquals((err as RequestError).status, 500);
});

// --- Adoption probe when the fork source is unforkable (destinationHasContent) ---
//
// createRepo is idempotent: when the destination already exists with content, the create call
// 422s on the duplicate name and the repo is ADOPTED. The fork preflight runs before that, so
// without this probe an unforkable source would park an assignment whose repos were provisioned
// while forking was still allowed and whose handout was made private afterwards -- turning a
// re-run that used to succeed into a reported config error.
//
// createRepo itself resolves its own Octokit through getOctoKit(org), so it cannot be driven by
// this file's fake-request router; these cover the decision input the new branch reads.

Deno.test("destinationHasContent: existing repo with content -> true (adopt)", async () => {
  const octokit = fakeOctokit({
    "GET /repos/{owner}/{repo}": META_OK,
    "GET /repos/{owner}/{repo}/git/ref/{ref}": () => ({ data: { ref: "refs/heads/main" } })
  });
  assertEquals(await destinationHasContent(octokit, "org", "student-repo"), true);
});

Deno.test("destinationHasContent: existing but EMPTY repo -> false (do not adopt a blank repo)", async () => {
  const octokit = fakeOctokit({
    "GET /repos/{owner}/{repo}": META_OK,
    "GET /repos/{owner}/{repo}/git/ref/{ref}": () => {
      throw requestError(409, "Git Repository is empty.");
    }
  });
  // The normal path REPAIRS an empty leftover by delete+regenerate, which is impossible when the
  // source cannot be forked -- so there is nothing to adopt and the preflight error must stand.
  assertEquals(await destinationHasContent(octokit, "org", "student-repo"), false);
});

Deno.test("destinationHasContent: no such repo (404) -> false", async () => {
  const octokit = fakeOctokit({
    "GET /repos/{owner}/{repo}": () => {
      throw requestError(404, "Not Found");
    }
  });
  assertEquals(await destinationHasContent(octokit, "org", "student-repo"), false);
});

Deno.test("destinationHasContent: a transient failure propagates rather than reading as 'no'", async () => {
  const octokit = fakeOctokit({
    "GET /repos/{owner}/{repo}": () => {
      throw requestError(500, "Internal Server Error");
    }
  });
  // Swallowing this would park a repo that may well have been adoptable.
  const err = await assertRejects(() => destinationHasContent(octokit, "org", "student-repo"));
  assertEquals((err as RequestError).status, 500);
});

// --- Idempotent team creation (getTeamAndCreateIfNeeded) ---

Deno.test("isTeamAlreadyExistsError: 422 already_exists -> true", () => {
  assertEquals(isTeamAlreadyExistsError(teamAlreadyExistsError()), true);
});

Deno.test("isTeamAlreadyExistsError: 422 with 'Name must be unique' message -> true", () => {
  assertEquals(isTeamAlreadyExistsError(requestError(422, "Name must be unique for this org")), true);
});

Deno.test("isTeamAlreadyExistsError: unrelated 422 / 404 / non-RequestError -> false", () => {
  assertEquals(isTeamAlreadyExistsError(requestError(422, "Some other validation error")), false);
  assertEquals(isTeamAlreadyExistsError(requestError(404, "Not Found")), false);
  assertEquals(isTeamAlreadyExistsError(new Error("already exists")), false);
});

Deno.test("getTeamAndCreateIfNeeded: team exists -> returns it without creating", async () => {
  let posted = false;
  const octokit = fakeOctokit({
    "GET /orgs/{org}/teams/{team_slug}": () => ({ data: { id: 7, slug: "cs101-staff" } }),
    "POST /orgs/{org}/teams": () => {
      posted = true;
      return { data: { id: 999 } };
    }
  });
  const team = await getTeamAndCreateIfNeeded("org", "cs101-staff", octokit);
  assertEquals(team.data.id, 7);
  assertEquals(posted, false);
});

Deno.test("getTeamAndCreateIfNeeded: 404 then create -> returns new team", async () => {
  const octokit = fakeOctokit({
    "GET /orgs/{org}/teams/{team_slug}": () => {
      throw requestError(404, "Not Found");
    },
    "POST /orgs/{org}/teams": () => ({ data: { id: 42, slug: "cs101-staff" } })
  });
  const team = await getTeamAndCreateIfNeeded("org", "cs101-staff", octokit);
  assertEquals(team.data.id, 42);
});

// The regression: GET 404s (race / slug mismatch) but POST then 422s because the team already
// exists. Previously this threw; now it re-fetches the existing team instead.
Deno.test("getTeamAndCreateIfNeeded: 404 then 422-already-exists -> re-fetches existing team", async () => {
  let getCalls = 0;
  const octokit = fakeOctokit({
    "GET /orgs/{org}/teams/{team_slug}": () => {
      getCalls++;
      if (getCalls === 1) throw requestError(404, "Not Found");
      return { data: { id: 55, slug: "cs101-staff" } };
    },
    "POST /orgs/{org}/teams": () => {
      throw teamAlreadyExistsError();
    }
  });
  const team = await getTeamAndCreateIfNeeded("org", "cs101-staff", octokit);
  assertEquals(team.data.id, 55);
  assertEquals(getCalls, 2);
});

Deno.test("getTeamAndCreateIfNeeded: unexpected 500 on GET rethrows", async () => {
  const octokit = fakeOctokit({
    "GET /orgs/{org}/teams/{team_slug}": () => {
      throw requestError(500, "Server Error");
    }
  });
  await assertRejects(() => getTeamAndCreateIfNeeded("org", "cs101-staff", octokit), RequestError);
});

// Out-of-band team whose GitHub-normalized slug differs from the requested name: GET by the
// requested slug 404s, POST 422s, re-GET 404s, so we locate it in the org team list and return it
// under its ACTUAL slug (so callers issue subsequent member calls against the right slug).
Deno.test("getTeamAndCreateIfNeeded: 422 then slug mismatch -> resolves via org team list", async () => {
  const octokit = fakeOctokit({
    "GET /orgs/{org}/teams/{team_slug}": (p) => {
      if (p.team_slug === "cs101-staff") throw requestError(404, "Not Found");
      return { data: { id: 88, slug: p.team_slug } };
    },
    "POST /orgs/{org}/teams": () => {
      throw teamAlreadyExistsError();
    },
    "GET /orgs/{org}/teams": () => [{ id: 88, slug: "cs-101-staff", name: "cs101-staff" }]
  });
  const team = await getTeamAndCreateIfNeeded("org", "cs101-staff", octokit);
  assertEquals(team.data.id, 88);
  assertEquals(team.data.slug, "cs-101-staff");
});

// A transient (non-404) failure on the post-422 re-fetch must propagate, not be masked by the
// full-team-scan fallback.
Deno.test("getTeamAndCreateIfNeeded: 422 then non-404 on re-fetch -> rethrows", async () => {
  let getCalls = 0;
  const octokit = fakeOctokit({
    "GET /orgs/{org}/teams/{team_slug}": () => {
      getCalls++;
      if (getCalls === 1) throw requestError(404, "Not Found");
      throw requestError(500, "Server Error");
    },
    "POST /orgs/{org}/teams": () => {
      throw teamAlreadyExistsError();
    }
  });
  await assertRejects(() => getTeamAndCreateIfNeeded("org", "cs101-staff", octokit), RequestError);
});

// --- Non-creating slug resolution (resolveExistingTeamSlug) ---
// Uses a distinct org/slug per test since resolution is memoized per (org, requestedSlug).

Deno.test("resolveExistingTeamSlug: team exists under requested slug -> returns actual slug", async () => {
  const octokit = fakeOctokit({
    "GET /orgs/{org}/teams/{team_slug}": (p) => ({ data: { id: 1, slug: p.team_slug } })
  });
  assertEquals(await resolveExistingTeamSlug("org-a", "cs101-staff", octokit), "cs101-staff");
});

Deno.test("resolveExistingTeamSlug: 404 then normalized slug in org list -> returns normalized slug", async () => {
  const octokit = fakeOctokit({
    "GET /orgs/{org}/teams/{team_slug}": () => {
      throw requestError(404, "Not Found");
    },
    "GET /orgs/{org}/teams": () => [{ id: 2, slug: "cs-101-students", name: "cs101-students" }]
  });
  assertEquals(await resolveExistingTeamSlug("org-b", "cs101-students", octokit), "cs-101-students");
});

// --- Absence-reporting slug resolution (resolveTeamSlugIfExists) ---
// `resolveExistingTeamSlug` echoes the requested slug back when the team does not exist, which made
// "resolved" and "absent" indistinguishable — and every caller then fed that slug to a team endpoint
// that 404s. These pin the distinction that `syncRepoPermissions` now branches on.

Deno.test("resolveTeamSlugIfExists: team exists -> returns its actual slug", async () => {
  const octokit = fakeOctokit({
    "GET /orgs/{org}/teams/{team_slug}": (p) => ({ data: { id: 1, slug: p.team_slug } })
  });
  assertEquals(await resolveTeamSlugIfExists("org-exists", "cs101-staff", octokit), "cs101-staff");
});

Deno.test("resolveTeamSlugIfExists: team absent -> null, NOT the requested slug", async () => {
  // The whole point: an absent team must not come back as a usable-looking slug. This is the
  // neu-cs4535/fa26-students case that 500'd handout creation for a course with nobody enrolled.
  const octokit = fakeOctokit({
    "GET /orgs/{org}/teams/{team_slug}": () => {
      throw requestError(404, "Not Found");
    },
    "GET /orgs/{org}/teams": () => []
  });
  assertEquals(await resolveTeamSlugIfExists("org-absent", "fa26-students", octokit), null);
});

Deno.test("resolveTeamSlugIfExists: 404 then normalized slug in org list -> returns normalized slug", async () => {
  const octokit = fakeOctokit({
    "GET /orgs/{org}/teams/{team_slug}": () => {
      throw requestError(404, "Not Found");
    },
    "GET /orgs/{org}/teams": () => [{ id: 2, slug: "cs-101-students", name: "cs101-students" }]
  });
  assertEquals(await resolveTeamSlugIfExists("org-norm", "cs101-students", octokit), "cs-101-students");
});

Deno.test("resolveTeamSlugIfExists: a null result is not cached, so a later create is picked up", async () => {
  let teamExists = false;
  const octokit = fakeOctokit({
    "GET /orgs/{org}/teams/{team_slug}": (p) => {
      if (teamExists) return { data: { id: 3, slug: p.team_slug } };
      throw requestError(404, "Not Found");
    },
    "GET /orgs/{org}/teams": () => (teamExists ? [{ id: 3, slug: "fa26-students", name: "fa26-students" }] : [])
  });
  assertEquals(await resolveTeamSlugIfExists("org-uncached", "fa26-students", octokit), null);
  teamExists = true;
  assertEquals(await resolveTeamSlugIfExists("org-uncached", "fa26-students", octokit), "fa26-students");
});

Deno.test("resolveTeamSlugIfExists: non-404 error -> rethrows rather than reporting absence", async () => {
  // A 500 or a rate limit is "we do not know", and must not be read as "the team is gone" — that
  // would silently skip a staff grant on a repo whose team is fine.
  const octokit = fakeOctokit({
    "GET /orgs/{org}/teams/{team_slug}": () => {
      throw requestError(500, "Server Error");
    }
  });
  await assertRejects(() => resolveTeamSlugIfExists("org-5xx", "cs101-staff", octokit), RequestError);
});

Deno.test("resolveExistingTeamSlug: 404 and no match -> falls back to requested slug, not cached", async () => {
  // Team doesn't exist yet on the first call, then a later team-sync creates it. The no-match
  // fallback must NOT be cached, so the retry in the same isolate picks up the real slug.
  let teamExists = false;
  const octokit = fakeOctokit({
    "GET /orgs/{org}/teams/{team_slug}": (p) => {
      if (teamExists) return { data: { id: 3, slug: p.team_slug } };
      throw requestError(404, "Not Found");
    },
    "GET /orgs/{org}/teams": () => (teamExists ? [{ id: 3, slug: "cs101-staff", name: "cs101-staff" }] : [])
  });
  assertEquals(await resolveExistingTeamSlug("org-c", "cs101-staff", octokit), "cs101-staff");
  teamExists = true;
  assertEquals(await resolveExistingTeamSlug("org-c", "cs101-staff", octokit), "cs101-staff");
});

// Ambiguous string concatenation (org "a-b" + "-" + "c" === org "a" + "-" + "b-c") must not collide:
// each course resolves to its own team even in a warm isolate sharing the cache.
Deno.test("resolveExistingTeamSlug: distinct org/slug pairs don't collide in cache", async () => {
  const octokit = fakeOctokit({
    "GET /orgs/{org}/teams/{team_slug}": (p) => ({ data: { id: 9, slug: `${p.org}::${p.team_slug}` } })
  });
  assertEquals(await resolveExistingTeamSlug("a-b", "c", octokit), "a-b::c");
  assertEquals(await resolveExistingTeamSlug("a", "b-c", octokit), "a::b-c");
});

// A transient (non-404) error must propagate rather than trigger the team-list fallback, so callers
// don't silently sync against the wrong (fallback literal) slug on a blip.
Deno.test("resolveExistingTeamSlug: non-404 error -> rethrows", async () => {
  const octokit = fakeOctokit({
    "GET /orgs/{org}/teams/{team_slug}": () => {
      throw requestError(500, "Server Error");
    }
  });
  await assertRejects(() => resolveExistingTeamSlug("org-d", "cs101-staff", octokit), RequestError);
});

// ── Looking up a GitHub login that may no longer exist ─────────────────────
// A 404 here means "this login doesn't exist", which is a fact about one person, not a GitHub
// failure. reinviteToOrgTeam relies on getting null (not a throw) so it can re-resolve the current
// login from the stored account id before giving up. Any other status has to propagate, or a blip
// would be misread as a deleted account.
Deno.test("getGitHubUserIfExists: login exists -> returns the response", async () => {
  const octokit = fakeOctokit({
    "GET /users/{username}": () => ({ data: { id: 1234, login: "some-student" } })
  });
  const user = await getGitHubUserIfExists(octokit, "some-student");
  assertEquals(user?.data.id, 1234);
});

Deno.test("getGitHubUserIfExists: 404 -> null", async () => {
  const octokit = fakeOctokit({
    "GET /users/{username}": () => {
      throw requestError(404, "Not Found");
    }
  });
  assertEquals(await getGitHubUserIfExists(octokit, "renamed-away"), null);
});

Deno.test("getGitHubUserIfExists: non-404 error -> rethrows", async () => {
  const octokit = fakeOctokit({
    "GET /users/{username}": () => {
      throw requestError(500, "Server Error");
    }
  });
  await assertRejects(() => getGitHubUserIfExists(octokit, "some-student"), RequestError);
});

// ── Public-vs-internal Supabase origin ──────────────────────────────────────
// Edge functions reach storage through the in-cluster Kong service, so anything
// handed to the GitHub Actions runner must carry the public origin instead —
// otherwise the runner dies on "getaddrinfo ENOTFOUND pawtograder-kong".
// toPublicSupabaseUrl rebases an already-signed URL; publicSupabaseUrl supplies
// the base the runner builds its own client from (GradeResponse.supabase_url).

function withSupabaseEnv(internal: string | undefined, pub: string | undefined, fn: () => void) {
  const prevInternal = Deno.env.get("SUPABASE_URL");
  const prevPublic = Deno.env.get("SUPABASE_PUBLIC_URL");
  const set = (k: string, v: string | undefined) => (v === undefined ? Deno.env.delete(k) : Deno.env.set(k, v));
  set("SUPABASE_URL", internal);
  set("SUPABASE_PUBLIC_URL", pub);
  try {
    fn();
  } finally {
    set("SUPABASE_URL", prevInternal);
    set("SUPABASE_PUBLIC_URL", prevPublic);
  }
}

const KONG = "http://pawtograder-kong:8000";
const PUBLIC = "https://api.pawtograder.khoury.northeastern.edu";

Deno.test("publicSupabaseUrl: prefers SUPABASE_PUBLIC_URL over the in-cluster origin", () => {
  withSupabaseEnv(KONG, PUBLIC, () => assertEquals(publicSupabaseUrl(), PUBLIC));
});

// supabase.com hosting sets no SUPABASE_PUBLIC_URL because SUPABASE_URL is already public.
Deno.test("publicSupabaseUrl: falls back to SUPABASE_URL when no public origin is set", () => {
  withSupabaseEnv("https://abc.supabase.co", undefined, () =>
    assertEquals(publicSupabaseUrl(), "https://abc.supabase.co")
  );
});

Deno.test("toPublicSupabaseUrl: rebases a signed URL, preserving path and query", () => {
  withSupabaseEnv(KONG, PUBLIC, () =>
    assertEquals(
      toPublicSupabaseUrl(`${KONG}/storage/v1/object/sign/graders/a/b/archive.tgz?token=xyz`),
      `${PUBLIC}/storage/v1/object/sign/graders/a/b/archive.tgz?token=xyz`
    )
  );
});

// A trailing slash on the public origin must not produce a double slash in the path.
Deno.test("toPublicSupabaseUrl: strips trailing slashes from the public origin", () => {
  withSupabaseEnv(KONG, `${PUBLIC}/`, () =>
    assertEquals(toPublicSupabaseUrl(`${KONG}/storage/v1/x`), `${PUBLIC}/storage/v1/x`)
  );
});

// Leave anything that isn't ours alone — a GitHub tarball URL must pass through.
Deno.test("toPublicSupabaseUrl: no-op for URLs not on the internal origin", () => {
  withSupabaseEnv(KONG, PUBLIC, () =>
    assertEquals(
      toPublicSupabaseUrl("https://codeload.github.com/o/r/tar.gz/sha"),
      "https://codeload.github.com/o/r/tar.gz/sha"
    )
  );
});

// --- staff team roster: unknown must not read as empty ----------------------
//
// getTeamMembers used to return [] on 404, and that list is the only guard before
// syncRepoPermissions removes collaborators. An unreadable staff team therefore stripped
// every staff member from every repo the isolate touched.

Deno.test("getTeamMembers: returns lowercased logins", async () => {
  const octokit = fakeOctokit({
    "GET /orgs/{org}/teams/{team_slug}/members": () => [{ login: "Alice" }, { login: "BOB" }]
  });
  assertEquals(await getTeamMembers("org", "course-staff", octokit), ["alice", "bob"]);
});

Deno.test("getTeamMembers: members 404 + team absent throws TeamNotFoundError rather than returning []", async () => {
  const octokit = fakeOctokit({
    "GET /orgs/{org}/teams/{team_slug}/members": () => {
      throw requestError(404, "Not Found");
    },
    // The team itself is gone too, so this is the stable "never created" configuration and
    // callers are allowed to degrade.
    "GET /orgs/{org}/teams/{team_slug}": () => {
      throw requestError(404, "Not Found");
    }
  });
  await assertRejects(() => getTeamMembers("org", "course-staff", octokit), TeamNotFoundError);
});

// A members 404 on a team that DOES exist is transient, and it must not degrade: that is the path
// that skipped every removal while the caller recorded success, leaving a dropped student with
// write access and nothing scheduled to retry.
Deno.test("getTeamMembers: members 404 while the team exists throws TeamMembersUnreadableError", async () => {
  const octokit = fakeOctokit({
    "GET /orgs/{org}/teams/{team_slug}/members": () => {
      throw requestError(404, "Not Found");
    },
    "GET /orgs/{org}/teams/{team_slug}": () => ({ data: { slug: "course-staff" } })
  });
  const err = await assertRejects(() => getTeamMembers("org", "course-staff", octokit), TeamMembersUnreadableError);
  assertEquals(err instanceof TeamNotFoundError, false);
});

// If the probe itself fails for some other reason we still do not know which case this is, and
// unknown must not resolve to the degradable verdict.
Deno.test(
  "getTeamMembers: an inconclusive probe throws TeamMembersUnreadableError, not TeamNotFoundError",
  async () => {
    const octokit = fakeOctokit({
      "GET /orgs/{org}/teams/{team_slug}/members": () => {
        throw requestError(404, "Not Found");
      },
      "GET /orgs/{org}/teams/{team_slug}": () => {
        throw requestError(503, "Service Unavailable");
      }
    });
    await assertRejects(() => getTeamMembers("org", "course-staff", octokit), TeamMembersUnreadableError);
  }
);

Deno.test("getTeamMembers: non-404 errors propagate unchanged", async () => {
  const octokit = fakeOctokit({
    "GET /orgs/{org}/teams/{team_slug}/members": () => {
      throw requestError(500, "Server Error");
    }
  });
  const err = await assertRejects(() => getTeamMembers("org", "course-staff", octokit));
  assertEquals(err instanceof TeamNotFoundError, false);
});

Deno.test("getTeamMembers: a 404 is not remembered as an empty roster", async () => {
  // The caller caches the resolved promise, so a 404 that resolved to [] would stick for the
  // isolate's lifetime. Throwing lets the cache's .catch evict it and the next call succeed.
  let calls = 0;
  const octokit = fakeOctokit({
    "GET /orgs/{org}/teams/{team_slug}/members": () => {
      calls++;
      if (calls === 1) throw requestError(404, "Not Found");
      return [{ login: "alice" }];
    },
    "GET /orgs/{org}/teams/{team_slug}": () => {
      throw requestError(404, "Not Found");
    }
  });
  await assertRejects(() => getTeamMembers("org", "course-staff", octokit), TeamNotFoundError);
  assertEquals(await getTeamMembers("org", "course-staff", octokit), ["alice"]);
});

// --- Removals that can actually take effect (filterToDirectCollaborators) ---
// DELETE /repos/.../collaborators/{username} only revokes a DIRECT grant. Access held through a
// team or through org ownership survives it, and GitHub still answers 2xx — so every such
// "removal" was a request that changed nothing, issued serially, once per sync.

Deno.test("filterToDirectCollaborators: keeps direct collaborators", () => {
  assertEquals(filterToDirectCollaborators(["alice", "bob"], ["alice", "bob", "carol"]), ["alice", "bob"]);
});

Deno.test("filterToDirectCollaborators: drops candidates whose access is not direct", () => {
  // The measured prod case: a fresh handout repo listed 37 collaborators, none of them direct.
  // Every removal the sync computed was unremovable, and attempting them cost 63.6 seconds.
  assertEquals(filterToDirectCollaborators(["org-owner", "staff-via-team"], []), []);
});

Deno.test("filterToDirectCollaborators: compares case-insensitively", () => {
  // GitHub reports logins in display casing; the sync works in lowercase. A case mismatch here
  // would silently drop a real removal and let a dropped student keep write access.
  assertEquals(filterToDirectCollaborators(["alice"], ["Alice"]), ["alice"]);
  assertEquals(filterToDirectCollaborators(["Bob"], ["bob"]), ["Bob"]);
});

Deno.test("filterToDirectCollaborators: no candidates -> no removals", () => {
  assertEquals(filterToDirectCollaborators([], ["alice"]), []);
});

Deno.test("computeCollaboratorRemovals: an unknown roster removes nobody", () => {
  assertEquals(
    computeCollaboratorRemovals({
      existingUsernames: ["ta1", "ta2", "student"],
      desiredUsernames: [],
      staffRoster: null,
      adminExclusions: []
    }),
    []
  );
});

Deno.test("computeCollaboratorRemovals: an empty roster is a real answer and permits removal", () => {
  assertEquals(
    computeCollaboratorRemovals({
      existingUsernames: ["stale"],
      desiredUsernames: [],
      staffRoster: [],
      adminExclusions: []
    }),
    ["stale"]
  );
});

Deno.test("computeCollaboratorRemovals: keeps desired, staff and excluded admins", () => {
  assertEquals(
    computeCollaboratorRemovals({
      existingUsernames: ["student", "ta1", "orgadmin", "stale"],
      desiredUsernames: ["student"],
      staffRoster: ["ta1"],
      adminExclusions: ["orgadmin"]
    }),
    ["stale"]
  );
});

// --- Repository names the GitHub helpers can act on (isValidRepoFullName) ---
// getOctoKit / getFileFromRepo / getDefaultBranchHeadSha all take the first two slash-separated
// components and hand them to the API, so "contains a slash" is not the same question as "names a
// repository". github-repo-configure-webhook takes this value straight from an instructor's form.

Deno.test("isValidRepoFullName: owner/name is valid", () => {
  assertEquals(isValidRepoFullName("neu-cs4530/fa26-handout-ip2"), true);
  assertEquals(isValidRepoFullName("a/b"), true);
});

Deno.test("isValidRepoFullName: a missing component is not a repository", () => {
  // `autograder.grader_repo` is NULL exactly when solution-repo creation never finished; the empty
  // string is what a cleared form field sends.
  assertEquals(isValidRepoFullName(null), false);
  assertEquals(isValidRepoFullName(undefined), false);
  assertEquals(isValidRepoFullName(""), false);
  assertEquals(isValidRepoFullName("no-slash"), false);
  assertEquals(isValidRepoFullName("/"), false);
  assertEquals(isValidRepoFullName("owner/"), false);
  assertEquals(isValidRepoFullName("/repo"), false);
});

Deno.test("isValidRepoFullName: extra components are rejected rather than truncated", () => {
  // The dangerous one: the helpers would drop "/extra" and act on owner/repo, a repository the
  // instructor did not name.
  assertEquals(isValidRepoFullName("owner/repo/extra"), false);
  assertEquals(isValidRepoFullName("https://github.com/owner/repo"), false);
});

Deno.test("isValidRepoFullName: whitespace is rejected", () => {
  // Matches the "owner/repo" validation admin_upsert_github_org applies to template repo defaults:
  // a pasted value with a stray space is a typo, not a repository.
  assertEquals(isValidRepoFullName("owner /repo"), false);
  assertEquals(isValidRepoFullName(" owner/repo"), false);
  assertEquals(isValidRepoFullName("owner/repo "), false);
});

Deno.test("isValidRepoFullName: non-strings are rejected", () => {
  assertEquals(isValidRepoFullName(42), false);
  assertEquals(isValidRepoFullName({ owner: "a", repo: "b" }), false);
});

/**
 * The team sync's removal set is computed before its add loop, which is one network round-trip per
 * new member, while the queue drains envelopes for the same class team concurrently. These pin the
 * intersection that keeps a user confirmed inside that window from being deleted by the stale set.
 */
Deno.test("confirmedRemovals: keeps a user who became intended after the original read", () => {
  assertEquals(confirmedRemovals(["alice", "bob"], ["bob"]), ["alice"]);
});

Deno.test("confirmedRemovals: removes users still absent from the fresh roster", () => {
  assertEquals(confirmedRemovals(["alice", "bob"], []), ["alice", "bob"]);
  assertEquals(confirmedRemovals(["alice"], ["carol"]), ["alice"]);
});

Deno.test("confirmedRemovals: compares logins case-insensitively, as GitHub does", () => {
  assertEquals(confirmedRemovals(["Alice"], ["alice"]), []);
  assertEquals(confirmedRemovals(["alice"], ["ALICE"]), []);
});

Deno.test("confirmedRemovals: an empty candidate set stays empty", () => {
  assertEquals(confirmedRemovals([], ["alice"]), []);
});

// ---------------------------------------------------------------------------------------------
// Pending org invitations: a lapsed invitation GitHub still lists as pending must be replaced,
// not treated as a live duplicate.
// ---------------------------------------------------------------------------------------------

const OUR_TEAM = 11;
const SIBLING_TEAM = 22;
const NOW = new Date("2026-09-21T15:23:00Z");

function pendingInvite(createdAt: string, teamIds: number[]) {
  return { id: 99, createdAt, teamIds };
}

Deno.test("planPendingInvitation: no pending invitation -> attach", () => {
  assertEquals(planPendingInvitation(null, OUR_TEAM, NOW), "attach");
});

Deno.test("planPendingInvitation: live invitation carrying our team -> skip", () => {
  assertEquals(planPendingInvitation(pendingInvite("2026-09-18T10:00:00Z", [OUR_TEAM]), OUR_TEAM, NOW), "skip");
});

Deno.test("planPendingInvitation: live invitation for a sibling class only -> attach", () => {
  assertEquals(planPendingInvitation(pendingInvite("2026-09-18T10:00:00Z", [SIBLING_TEAM]), OUR_TEAM, NOW), "attach");
});

Deno.test("planPendingInvitation: 7 days old but still listed (GitHub expiry lag) -> replace", () => {
  // The production case: invited 09-14 14:58, sweep ran 09-21 15:23, GitHub still said pending.
  assertEquals(planPendingInvitation(pendingInvite("2026-09-14T14:58:09Z", [OUR_TEAM]), OUR_TEAM, NOW), "replace");
  assertEquals(planPendingInvitation(pendingInvite("2026-09-14T14:58:09Z", [SIBLING_TEAM]), OUR_TEAM, NOW), "replace");
});

Deno.test("planPendingInvitation: one minute short of 7 days is still live", () => {
  assertEquals(planPendingInvitation(pendingInvite("2026-09-14T15:24:00Z", [OUR_TEAM]), OUR_TEAM, NOW), "skip");
});

Deno.test("findPendingOrgInvitation: returns the user's invitation with its teams and creation time", async () => {
  const octokit = fakeOctokit({
    "GET /orgs/{org}/invitations": () => [
      { id: 1, login: "someone-else", team_count: 1, created_at: "2026-09-20T00:00:00Z" },
      { id: 99, login: "Student1", team_count: 2, created_at: "2026-09-14T14:58:09Z" }
    ],
    "GET /orgs/{org}/invitations/{invitation_id}/teams": (p) => {
      assertEquals(p.invitation_id, 99);
      return [{ id: OUR_TEAM }, { id: SIBLING_TEAM }];
    }
  });
  assertEquals(await findPendingOrgInvitation(octokit, "org", "student1"), {
    id: 99,
    createdAt: "2026-09-14T14:58:09Z",
    teamIds: [OUR_TEAM, SIBLING_TEAM]
  });
});

Deno.test("findPendingOrgInvitation: org-only invitation -> no teams, no second request", async () => {
  const octokit = fakeOctokit({
    "GET /orgs/{org}/invitations": () => [
      { id: 5, login: "student1", team_count: 0, created_at: "2026-09-20T00:00:00Z" }
    ]
  });
  assertEquals(await findPendingOrgInvitation(octokit, "org", "student1"), {
    id: 5,
    createdAt: "2026-09-20T00:00:00Z",
    teamIds: []
  });
});

Deno.test("findPendingOrgInvitation: no invitation for the user -> null", async () => {
  const octokit = fakeOctokit({ "GET /orgs/{org}/invitations": () => [] });
  assertEquals(await findPendingOrgInvitation(octokit, "org", "student1"), null);
});

Deno.test("findPendingOrgInvitation: unreadable list fails open -> null", async () => {
  const octokit = fakeOctokit({
    "GET /orgs/{org}/invitations": () => {
      throw requestError(500);
    }
  });
  assertEquals(await findPendingOrgInvitation(octokit, "org", "student1"), null);
});

Deno.test("cancelLapsedInvitation: deleted -> true", async () => {
  let deleted: unknown;
  const octokit = fakeOctokit({
    "DELETE /orgs/{org}/invitations/{invitation_id}": (p) => {
      deleted = p.invitation_id;
      return { status: 204 };
    }
  });
  assertEquals(
    await cancelLapsedInvitation(octokit, "org", "student1", pendingInvite("2026-09-14T00:00:00Z", [])),
    true
  );
  assertEquals(deleted, 99);
});

Deno.test("cancelLapsedInvitation: 404 (GitHub finished expiring it) -> true", async () => {
  const octokit = fakeOctokit({
    "DELETE /orgs/{org}/invitations/{invitation_id}": () => {
      throw requestError(404);
    }
  });
  assertEquals(
    await cancelLapsedInvitation(octokit, "org", "student1", pendingInvite("2026-09-14T00:00:00Z", [])),
    true
  );
});

Deno.test("cancelLapsedInvitation: any other failure -> false, so the caller does not send", async () => {
  const octokit = fakeOctokit({
    "DELETE /orgs/{org}/invitations/{invitation_id}": () => {
      throw requestError(403);
    }
  });
  assertEquals(
    await cancelLapsedInvitation(octokit, "org", "student1", pendingInvite("2026-09-14T00:00:00Z", [])),
    false
  );
});

Deno.test("resolveTeamIds: existing teams resolve to ids; teams that do not exist are skipped", async () => {
  const octokit = fakeOctokit({
    "GET /orgs/{org}/teams/{team_slug}": (p) => {
      if (p.team_slug === "a-students") return { data: { id: 1, slug: "a-students" } };
      throw requestError(404);
    },
    "GET /orgs/{org}/teams": () => []
  });
  assertEquals(await resolveTeamIds(octokit, "rt-org", ["a-students", "gone-students", "a-students"]), [1]);
});

Deno.test("resolveTeamIds: an unreadable team throws, so no partial invitation is sent", async () => {
  const octokit = fakeOctokit({
    "GET /orgs/{org}/teams/{team_slug}": () => {
      throw requestError(500);
    }
  });
  await assertRejects(() => resolveTeamIds(octokit, "rt-org-2", ["b-staff"]));
});

/**
 * MissingInstallationError exists so callers can tell "the App is not installed on this org" — a
 * configuration state identical on every call — apart from a transient failure, and report it once
 * per org instead of once per request. Reporting it per request was 2990 events for a single org.
 */
Deno.test("MissingInstallationError: carries the org and keeps the original message", () => {
  const e = new MissingInstallationError(
    "Resolve ref failed: No octokit found for pawtograder/assignment-action",
    "pawtograder"
  );
  assertEquals(e.org, "pawtograder");
  assertEquals(e.name, "MissingInstallationError");
  // The message is unchanged from the plain Error it replaces, so anything matching on text still works.
  assertEquals(e.message, "Resolve ref failed: No octokit found for pawtograder/assignment-action");
});

Deno.test("MissingInstallationError: is an Error, so existing catch-alls keep handling it", () => {
  const e = new MissingInstallationError("No octokit found for acme/thing", "acme");
  assertEquals(e instanceof Error, true);
  assertEquals(e instanceof MissingInstallationError, true);
});

// #1282: an assignment with no handout queued create_repo with a null template, and every attempt died on
// `template_repo.split("/")` with a TypeError nobody could act on.
for (const blank of [null, undefined, "", "  "]) {
  Deno.test(`createRepo: names the missing handout when template_repo is ${JSON.stringify(blank)}`, async () => {
    const error = await assertRejects(
      () => createRepo("acme", "cs101-hw1-alice", blank as unknown as string),
      UserVisibleError,
      "Cannot create acme/cs101-hw1-alice: the assignment has no handout or source repository"
    );
    assertEquals(error.status, 400);
  });
}

// dispatchGradingWorkflow through a real Octokit (its retry plugin included) whose HTTP transport is
// a fake fetch, so the test sees every request the plugin actually sends.
type SentRequest = { method: string; path: string };
function octokitWithTransport(respond: (req: SentRequest, attempt: number) => Response) {
  const sent: SentRequest[] = [];
  const fetch = (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(typeof input === "string" || input instanceof URL ? input : input.url);
    const req = { method: (init?.method ?? "GET").toUpperCase(), path: url.pathname };
    const attempt = sent.filter((r) => r.method === req.method && r.path === req.path).length;
    sent.push(req);
    return Promise.resolve(respond(req, attempt));
  };
  // Retry delays in milliseconds rather than seconds, so a retried request costs the test nothing.
  const octokit = new Octokit({ request: { fetch }, throttle: { enabled: false }, retry: { retryAfterBaseValue: 1 } });
  return { octokit, sent };
}
function json(status: number, body: unknown = {}): Response {
  return new Response(status === 204 ? null : JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" }
  });
}
const PREVIEW_SHA = "d9eb975102fb245857b4b4f7165062854958d9bf";
const immediateLimiter = () => ({ schedule: <T>(fn: () => Promise<T>) => fn() }) as never;

Deno.test("dispatchGradingWorkflow: a 502 on the dispatch is not resent, and is not marked pre-dispatch", async () => {
  const { octokit, sent } = octokitWithTransport((req, attempt) => {
    if (req.path.endsWith("/git/tags")) return attempt === 0 ? json(502) : json(201, { sha: "t" });
    if (req.path.endsWith("/git/refs")) return json(201, {});
    return json(502, { message: "Bad Gateway" });
  });
  const err = await assertRejects(() =>
    dispatchGradingWorkflow(
      octokit,
      "cs101",
      "hw1-alex",
      PREVIEW_SHA,
      "grade.yml",
      { kind: "preview", generation: 7 },
      immediateLimiter
    )
  );
  const dispatches = sent.filter((r) => r.path.endsWith("/dispatches"));
  assertEquals(dispatches.length, 1);
  // The same client does retry other requests: the tag POST's 502 was resent once.
  assertEquals(sent.filter((r) => r.path.endsWith("/git/tags")).length, 2);
  assertEquals(isPreDispatchError(err), false);
});

Deno.test("dispatchGradingWorkflow: an ordinary dispatch that gets a 502 is retried and succeeds", async () => {
  const { octokit, sent } = octokitWithTransport((req, attempt) => {
    if (req.path.endsWith("/dispatches")) return attempt === 0 ? json(502, { message: "Bad Gateway" }) : json(204);
    return json(201, {});
  });
  await dispatchGradingWorkflow(octokit, "cs101", "hw1-alex", PREVIEW_SHA, "grade.yml", { kind: "submit" }, () => {
    throw new Error("an ordinary dispatch does not use the limiter");
  });
  assertEquals(sent.filter((r) => r.path.endsWith("/dispatches")).length, 2);
});

Deno.test("dispatchGradingWorkflow: a limiter that cannot be set up sends nothing and is pre-dispatch", async () => {
  const { octokit, sent } = octokitWithTransport(() => json(201, {}));
  const err = await assertRejects(() =>
    dispatchGradingWorkflow(
      octokit,
      "cs101",
      "hw1-alex",
      PREVIEW_SHA,
      "grade.yml",
      { kind: "preview", generation: 7 },
      () => {
        throw new Error("Redis unavailable");
      }
    )
  );
  assertEquals(sent.length, 0);
  assertEquals(isPreDispatchError(err), true);
});

Deno.test("dispatchGradingWorkflow: a preview dispatches on its generation tag", async () => {
  const { octokit, sent } = octokitWithTransport((req) =>
    req.path.endsWith("/dispatches") ? json(204) : json(201, {})
  );
  await dispatchGradingWorkflow(
    octokit,
    "cs101",
    "hw1-alex",
    PREVIEW_SHA,
    "grade.yml",
    { kind: "preview", generation: 7 },
    immediateLimiter
  );
  assertEquals(
    sent.map((r) => `${r.method} ${r.path}`),
    [
      "POST /repos/cs101/hw1-alex/git/tags",
      "POST /repos/cs101/hw1-alex/git/refs",
      "POST /repos/cs101/hw1-alex/actions/workflows/grade.yml/dispatches"
    ]
  );
});

Deno.test("buildArchivedGitHubRepoName: preserves short names and caps >100-char names with FNV-1a hash", () => {
  const now = new Date("2026-12-24T19:55:13.123Z");
  assertEquals(buildArchivedGitHubRepoName("hw1-alice", now), "archived-2026-12-24T19-55-13-123Z-hw1-alice");

  // 34-char prefix + 66-char repo = exactly 100 chars (not truncated)
  const exact66 = "a".repeat(66);
  const exactResult = buildArchivedGitHubRepoName(exact66, now);
  assertEquals(exactResult.length, 100);
  assertEquals(exactResult, `archived-2026-12-24T19-55-13-123Z-${exact66}`);

  // >100 chars: truncated to 100 chars with distinct hashes for names sharing a prefix
  const longA = `cs3500-fall2026-assignment-07-really-long-group-name-alpha-${"x".repeat(30)}`;
  const longB = `cs3500-fall2026-assignment-07-really-long-group-name-alpha-${"y".repeat(30)}`;
  const resA = buildArchivedGitHubRepoName(longA, now);
  const resB = buildArchivedGitHubRepoName(longB, now);
  assertEquals(resA.length, 100);
  assertEquals(resB.length, 100);
  assertEquals(resA === resB, false);

  // With disambiguator on long name: still capped at 100 chars
  const disambig = buildArchivedGitHubRepoName(longA, now, "a1b2c3");
  assertEquals(disambig.length, 100);
  assertEquals(disambig.endsWith("-a1b2c3"), true);
});

Deno.test("isGitHubRepoNameCollisionError: matches only 422 name-collision responses", () => {
  assertEquals(
    isGitHubRepoNameCollisionError(
      requestError(422, "Validation Failed", {
        message: "Repository creation failed.",
        errors: [{ resource: "Repository", code: "already_exists", field: "name" }]
      })
    ),
    true
  );
  assertEquals(isGitHubRepoNameCollisionError(requestError(422, "name already exists on this account")), true);
  assertEquals(
    isGitHubRepoNameCollisionError(
      requestError(422, "Validation Failed", { errors: [{ field: "description", code: "invalid" }] })
    ),
    false
  );
  assertEquals(isGitHubRepoNameCollisionError(requestError(403, "name already exists")), false);
});

Deno.test("isGitHubArchivedRepoError: matches only 403 archived read-only errors", () => {
  assertEquals(isGitHubArchivedRepoError(requestError(403, "Repository was archived so is read-only.")), true);
  assertEquals(
    isGitHubArchivedRepoError(requestError(403, "HttpError", { message: "Repository was archived so is read-only." })),
    true
  );
  assertEquals(isGitHubArchivedRepoError(requestError(403, "Resource not accessible by integration")), false);
  assertEquals(isGitHubArchivedRepoError(requestError(403, "You have exceeded a secondary rate limit")), false);
  assertEquals(
    isGitHubArchivedRepoError(requestError(403, "Permission denied for repository my-org/archived-read-only-hw1")),
    false
  );
  assertEquals(isGitHubArchivedRepoError(requestError(404, "Repository was archived so is read-only.")), false);
});

Deno.test(
  "archiveRepoAndLockWithOctokit: renames then sets archived=true, issuing no collaborator or team DELETEs",
  async () => {
    const now = new Date("2026-12-24T20:00:00.000Z");
    const calls: Array<{ route: string; params: Record<string, unknown> }> = [];
    const expectedNewName = "archived-2026-12-24T20-00-00-000Z-hw1-team-alpha";

    const octokit = fakeOctokit({
      "GET /repos/{owner}/{repo}": (params) => {
        calls.push({ route: "GET repo", params });
        return { data: { full_name: "my-org/hw1-team-alpha", archived: false } };
      },
      "PATCH /repos/{owner}/{repo}": (params) => {
        calls.push({ route: "PATCH repo", params });
        return { data: { name: params.name ?? params.repo, archived: params.archived ?? false } };
      }
    });

    await archiveRepoAndLockWithOctokit(octokit, "ignored-org", "my-org/hw1-team-alpha", { now });

    // Only GET repo + two sequential PATCHes (rename, then archive). No collaborator/team routes exist on the fake.
    assertEquals(calls, [
      { route: "GET repo", params: { owner: "my-org", repo: "hw1-team-alpha" } },
      { route: "PATCH repo", params: { owner: "my-org", repo: "hw1-team-alpha", name: expectedNewName } },
      { route: "PATCH repo", params: { owner: "my-org", repo: expectedNewName, archived: true } }
    ]);
  }
);

Deno.test("archiveRepoAndLockWithOctokit: 404 on initial GET treats repo as already archived", async () => {
  const octokit = fakeOctokit({
    "GET /repos/{owner}/{repo}": () => {
      throw requestError(404, "Not Found");
    }
  });
  await archiveRepoAndLockWithOctokit(octokit, "my-org", "hw1-gone");
});

Deno.test(
  "archiveRepoAndLockWithOctokit: redirect to archived-* that is not yet archived sets archived=true without renaming again",
  async () => {
    const patches: Array<Record<string, unknown>> = [];
    const octokit = fakeOctokit({
      "GET /repos/{owner}/{repo}": () => ({
        data: {
          full_name: "my-org/archived-2026-12-24T19-59-00-000Z-hw1-alice",
          archived: false
        }
      }),
      "PATCH /repos/{owner}/{repo}": (params) => {
        patches.push(params);
        return { data: { archived: true } };
      }
    });

    await archiveRepoAndLockWithOctokit(octokit, "my-org", "hw1-alice");
    assertEquals(patches, [{ owner: "my-org", repo: "archived-2026-12-24T19-59-00-000Z-hw1-alice", archived: true }]);
  }
);

Deno.test("archiveRepoAndLockWithOctokit: redirect to already-archived archived-* repo is a no-op", async () => {
  const octokit = fakeOctokit({
    "GET /repos/{owner}/{repo}": () => ({
      data: {
        full_name: "my-org/archived-2026-12-24T19-59-00-000Z-hw1-alice",
        archived: true
      }
    })
  });

  // fakeOctokit throws on any unexpected route (including PATCH), proving no mutation occurred.
  await archiveRepoAndLockWithOctokit(octokit, "my-org", "hw1-alice");
});

Deno.test("archiveRepoAndLockWithOctokit: unexpected redirect logs and returns without mutating", async () => {
  const octokit = fakeOctokit({
    "GET /repos/{owner}/{repo}": () => ({
      data: {
        full_name: "my-org/hw1-alice-manually-renamed",
        archived: false
      }
    })
  });

  await archiveRepoAndLockWithOctokit(octokit, "my-org", "hw1-alice");
});

Deno.test(
  "archiveRepoAndLockWithOctokit: retries rename once with disambiguator on 422 collision, then archives",
  async () => {
    const now = new Date("2026-12-24T20:00:00.000Z");
    const patches: Array<Record<string, unknown>> = [];
    let renameAttempt = 0;

    const octokit = fakeOctokit({
      "GET /repos/{owner}/{repo}": () => ({
        data: { full_name: "my-org/hw1-alice", archived: false }
      }),
      "PATCH /repos/{owner}/{repo}": (params) => {
        patches.push(params);
        if ("name" in params) {
          renameAttempt++;
          if (renameAttempt === 1) {
            throw requestError(422, "Validation Failed", {
              errors: [{ resource: "Repository", field: "name", code: "already_exists" }]
            });
          }
          return { data: { name: params.name } };
        }
        return { data: { archived: true } };
      }
    });

    await archiveRepoAndLockWithOctokit(octokit, "my-org", "hw1-alice", {
      now,
      disambiguatorFactory: () => "abc123"
    });

    assertEquals(patches, [
      { owner: "my-org", repo: "hw1-alice", name: "archived-2026-12-24T20-00-00-000Z-hw1-alice" },
      { owner: "my-org", repo: "hw1-alice", name: "archived-2026-12-24T20-00-00-000Z-hw1-alice-abc123" },
      { owner: "my-org", repo: "archived-2026-12-24T20-00-00-000Z-hw1-alice-abc123", archived: true }
    ]);
  }
);

Deno.test(
  "archiveRepoAndLockWithOctokit: caps long repository names at 100 characters when renaming and archiving",
  async () => {
    const now = new Date("2026-12-24T20:00:00.000Z");
    const longRepo = `cs3500-fall2026-assignment-07-really-long-group-name-${"z".repeat(40)}`;
    const expectedName = buildArchivedGitHubRepoName(longRepo, now);
    assertEquals(expectedName.length, 100);

    const patches: Array<Record<string, unknown>> = [];
    const octokit = fakeOctokit({
      "GET /repos/{owner}/{repo}": () => ({
        data: { full_name: `my-org/${longRepo}`, archived: false }
      }),
      "PATCH /repos/{owner}/{repo}": (params) => {
        patches.push(params);
        return { data: { name: params.name ?? params.repo } };
      }
    });

    await archiveRepoAndLockWithOctokit(octokit, "my-org", longRepo, { now });

    assertEquals(patches, [
      { owner: "my-org", repo: longRepo, name: expectedName },
      { owner: "my-org", repo: expectedName, archived: true }
    ]);
  }
);

Deno.test(
  "archiveRepoAndLockWithOctokit: repo already archived at original name unarchives to rename, then re-archives",
  async () => {
    const now = new Date("2026-12-24T20:00:00.000Z");
    const expectedNewName = "archived-2026-12-24T20-00-00-000Z-hw1-locked";
    const patches: Array<Record<string, unknown>> = [];

    const octokit = fakeOctokit({
      "GET /repos/{owner}/{repo}": () => ({
        data: { full_name: "my-org/hw1-locked", archived: true }
      }),
      "PATCH /repos/{owner}/{repo}": (params) => {
        patches.push(params);
        return { data: { name: params.name ?? params.repo } };
      }
    });

    await archiveRepoAndLockWithOctokit(octokit, "my-org", "hw1-locked", { now });

    assertEquals(patches, [
      { owner: "my-org", repo: "hw1-locked", archived: false },
      { owner: "my-org", repo: "hw1-locked", name: expectedNewName },
      { owner: "my-org", repo: expectedNewName, archived: true }
    ]);
  }
);

Deno.test("archiveRepoAndLockWithOctokit: re-archives repo if rename fails after temporary unarchive", async () => {
  const patches: Array<Record<string, unknown>> = [];
  const octokit = fakeOctokit({
    "GET /repos/{owner}/{repo}": () => ({
      data: { full_name: "my-org/hw1-locked", archived: true }
    }),
    "PATCH /repos/{owner}/{repo}": (params) => {
      patches.push(params);
      if ("name" in params) {
        throw requestError(500, "Internal Server Error");
      }
      return { data: { archived: params.archived } };
    }
  });

  await assertRejects(() => archiveRepoAndLockWithOctokit(octokit, "my-org", "hw1-locked"), RequestError);
  assertEquals(patches, [
    { owner: "my-org", repo: "hw1-locked", archived: false },
    { owner: "my-org", repo: "hw1-locked", name: patches[1].name },
    { owner: "my-org", repo: "hw1-locked", archived: true }
  ]);
});

Deno.test(
  "isArchivedGitHubRepoName & archiveRepoAndLockWithOctokit: ignores manual archived-* redirects and renames repos literally starting with archived-",
  async () => {
    assertEquals(isArchivedGitHubRepoName("archived-2026-12-24T20-00-00-000Z-hw1"), true);
    assertEquals(isArchivedGitHubRepoName("archived-manually-renamed"), false);
    assertEquals(isArchivedGitHubRepoName("archived-hw1"), false);

    // Unexpected same-org redirect starting with archived- (not our timestamped format): refuse without mutating.
    const unexpectedOctokit = fakeOctokit({
      "GET /repos/{owner}/{repo}": () => ({
        data: { full_name: "my-org/archived-manually-renamed", archived: false }
      })
    });
    await archiveRepoAndLockWithOctokit(unexpectedOctokit, "my-org", "hw1-alice");

    // Legitimate repo literally named archived-hw1 gets renamed and archived normally.
    const now = new Date("2026-12-24T20:00:00.000Z");
    const patches: Array<Record<string, unknown>> = [];
    const literalOctokit = fakeOctokit({
      "GET /repos/{owner}/{repo}": () => ({
        data: { full_name: "my-org/archived-hw1", archived: false }
      }),
      "PATCH /repos/{owner}/{repo}": (params) => {
        patches.push(params);
        return { data: { name: params.name ?? params.repo } };
      }
    });
    await archiveRepoAndLockWithOctokit(literalOctokit, "my-org", "archived-hw1", { now });
    assertEquals(patches, [
      { owner: "my-org", repo: "archived-hw1", name: "archived-2026-12-24T20-00-00-000Z-archived-hw1" },
      { owner: "my-org", repo: "archived-2026-12-24T20-00-00-000Z-archived-hw1", archived: true }
    ]);
  }
);
