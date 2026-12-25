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
  acquireCreateRepoLease,
  ArchiveLeaseLostError,
  archiveRepoAndLockWithOctokit,
  assertSourceForkable,
  buildArchivedGitHubRepoName,
  checkAdoptableDestination,
  CreateRepoLeaseLostError,
  PermissionSyncLeaseBusyError,
  decodeClaimedPendingArchivePayload,
  destinationHasContent,
  dispatchGradingWorkflow,
  drainPendingArchiveWithClaimer,
  assertSourceNotEmpty,
  cancelLapsedInvitation,
  computeCollaboratorRemovals,
  confirmedRemovals,
  filterToDirectCollaborators,
  findPendingOrgInvitation,
  getGitHubUserIfExists,
  getTeamAndCreateIfNeeded,
  getTeamMembers,
  isGitHubArchivedRepoError,
  isGitHubRepoNameCollisionError,
  isRepoEmpty,
  isStudentsTeam,
  isStudentsTeamSlug,
  isTeamAlreadyExistsError,
  isValidRepoFullName,
  classifyRepoPresence,
  listCollaboratorsOrThrowMissing,
  MissingInstallationError,
  NonRetryableGitHubError,
  NonRetryableRepoError,
  PendingArchiveInFlightError,
  SupersededCreateRepoError,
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

Deno.test("destinationHasContent: archived repo or redirected archived rename -> false (never adopt)", async () => {
  const archivedOctokit = fakeOctokit({
    "GET /repos/{owner}/{repo}": () => ({
      data: { default_branch: "main", archived: true, full_name: "org/student-repo" }
    })
  });
  assertEquals(await destinationHasContent(archivedOctokit, "org", "student-repo"), false);

  const redirectedOctokit = fakeOctokit({
    "GET /repos/{owner}/{repo}": () => ({
      data: {
        default_branch: "main",
        archived: true,
        full_name: "org/archived-2026-12-24T20-00-00-000Z-student-repo"
      }
    })
  });
  assertEquals(await destinationHasContent(redirectedOctokit, "org", "student-repo"), false);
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

Deno.test("buildArchivedGitHubRepoName: preserves short names and truncates >100-char names with FNV-1a hash", () => {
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

Deno.test(
  "isStudentsTeamSlug and isStudentsTeam: matches *-students by slug or configured name and preserves *-staff",
  () => {
    assertEquals(isStudentsTeamSlug("cs2500-f26-students"), true);
    assertEquals(isStudentsTeamSlug("CS2500-F26-STUDENTS"), true);
    assertEquals(isStudentsTeamSlug("cs2500-f26-staff"), false);
    assertEquals(isStudentsTeamSlug("instructors"), false);
    assertEquals(isStudentsTeam({ slug: "cs101-students-2", name: "cs101-students" }), true);
    assertEquals(isStudentsTeam({ slug: "cs101-staff-2", name: "cs101-staff" }), false);
  }
);

Deno.test(
  "archiveRepoAndLockWithOctokit: queries only direct collaborators, revokes *-students teams (by slug or name), preserves *-staff, and sets archived=true",
  async () => {
    const now = new Date("2026-12-24T20:00:00.000Z");
    const calls: Array<{ route: string; params: Record<string, unknown> }> = [];

    const octokit = fakeOctokit({
      "GET /repos/{owner}/{repo}": (params) => {
        calls.push({ route: "GET repo", params });
        return { data: { id: 101, archived: false, created_at: "2026-12-01T00:00:00Z" } };
      },
      "GET /repos/{owner}/{repo}/collaborators": (params) => {
        calls.push({ route: "GET collaborators", params });
        assertEquals(params.affiliation, "direct");
        assertEquals(params.per_page, 100);
        return [{ login: "alice" }, { login: "bob" }];
      },
      "GET /repos/{owner}/{repo}/teams": (params) => {
        calls.push({ route: "GET teams", params });
        assertEquals(params.per_page, 100);
        return [
          { slug: "cs2500-f26-staff", name: "cs2500-f26-staff" },
          { slug: "cs2500-f26-students", name: "cs2500-f26-students" },
          { slug: "cs2500-f26-students-2", name: "cs2500-f26-students" },
          { slug: "other-team", name: "other-team" }
        ];
      },
      "DELETE /repos/{owner}/{repo}/collaborators/{username}": (params) => {
        calls.push({ route: "DELETE collaborator", params });
        return { status: 204 };
      },
      "DELETE /orgs/{org}/teams/{team_slug}/repos/{owner}/{repo}": (params) => {
        calls.push({ route: "DELETE team", params });
        return { status: 204 };
      },
      "PATCH /repos/{owner}/{repo}": (params) => {
        calls.push({ route: "PATCH repo", params });
        return { status: 200 };
      }
    });

    await archiveRepoAndLockWithOctokit(octokit, "ignored-org", "my-org/hw1-team-alpha", {
      now,
      skipIfCreatedAfter: new Date("2026-12-24T19:59:00.000Z")
    });

    const deletedUsers = calls
      .filter((c) => c.route === "DELETE collaborator")
      .map((c) => c.params.username)
      .sort();
    assertEquals(deletedUsers, ["alice", "bob"]);

    const deletedTeams = calls
      .filter((c) => c.route === "DELETE team")
      .map((c) => c.params.team_slug)
      .sort();
    assertEquals(deletedTeams, ["cs2500-f26-students", "cs2500-f26-students-2"]);

    const patches = calls.filter((c) => c.route === "PATCH repo");
    assertEquals(patches.length, 1);
    assertEquals(patches[0].params, {
      owner: "my-org",
      repo: "hw1-team-alpha",
      name: "archived-2026-12-24T20-00-00-000Z-hw1-team-alpha",
      archived: true
    });
  }
);

Deno.test(
  "archiveRepoAndLockWithOctokit: handout/solution repo with zero direct collaborators and only staff team issues no DELETEs",
  async () => {
    const now = new Date("2026-12-24T20:00:00.000Z");
    const routes: string[] = [];

    const octokit = fakeOctokit({
      "GET /repos/{owner}/{repo}": () => {
        routes.push("GET repo");
        return { data: { archived: false, created_at: "2026-12-01T00:00:00Z" } };
      },
      "GET /repos/{owner}/{repo}/collaborators": (params) => {
        routes.push(`GET collaborators:${params.affiliation}`);
        return [];
      },
      "GET /repos/{owner}/{repo}/teams": () => {
        routes.push("GET teams");
        return [{ slug: "cs2500-f26-staff" }];
      },
      "PATCH /repos/{owner}/{repo}": (params) => {
        routes.push(`PATCH repo:${params.archived}`);
        return { status: 200 };
      }
    });

    await archiveRepoAndLockWithOctokit(octokit, "my-org", "hw1-solution", { now });
    assertEquals(routes.sort(), ["GET collaborators:direct", "GET repo", "GET teams", "PATCH repo:true"]);
  }
);

Deno.test(
  "archiveRepoAndLockWithOctokit: treats redirect to already-archived canonical full_name as already archived",
  async () => {
    let mutated = false;
    const octokit = fakeOctokit({
      "GET /repos/{owner}/{repo}": () => ({
        data: {
          archived: true,
          created_at: "2026-12-01T00:00:00Z",
          full_name: "my-org/archived-2026-12-24T19-59-00-000Z-hw1-alice"
        }
      }),
      "GET /repos/{owner}/{repo}/collaborators": () => [{ login: "alice" }],
      "GET /repos/{owner}/{repo}/teams": () => [{ slug: "cs2500-students" }],
      "PATCH /repos/{owner}/{repo}": () => {
        mutated = true;
        return { status: 200 };
      },
      "DELETE /repos/{owner}/{repo}/collaborators/{username}": () => {
        mutated = true;
        return { status: 204 };
      }
    });

    await archiveRepoAndLockWithOctokit(octokit, "my-org", "hw1-alice");
    assertEquals(mutated, false);
  }
);

Deno.test(
  "archiveRepoAndLockWithOctokit: throws on unexpected redirect to non-archived or non-archive-prefixed repo",
  async () => {
    let mutated = false;
    const octokit = fakeOctokit({
      "GET /repos/{owner}/{repo}": () => ({
        data: {
          archived: false,
          created_at: "2026-12-01T00:00:00Z",
          full_name: "my-org/hw1-alice-manually-renamed"
        }
      }),
      "GET /repos/{owner}/{repo}/collaborators": () => [{ login: "alice" }],
      "GET /repos/{owner}/{repo}/teams": () => [{ slug: "cs2500-students" }],
      "PATCH /repos/{owner}/{repo}": () => {
        mutated = true;
        return { status: 200 };
      },
      "DELETE /repos/{owner}/{repo}/collaborators/{username}": () => {
        mutated = true;
        return { status: 204 };
      }
    });

    await assertRejects(
      () => archiveRepoAndLockWithOctokit(octokit, "my-org", "hw1-alice"),
      Error,
      "unexpectedly redirected"
    );
    assertEquals(mutated, false);
  }
);

Deno.test(
  "archiveRepoAndLockWithOctokit: skips repo recreated after archive when skipIfCreatedAfter is set",
  async () => {
    let mutated = false;
    const octokit = fakeOctokit({
      "GET /repos/{owner}/{repo}": () => ({
        data: { id: 202, archived: false, created_at: "2026-12-24T20:01:00.000Z" }
      }),
      "GET /repos/{owner}/{repo}/collaborators": () => [{ login: "alice" }],
      "GET /repos/{owner}/{repo}/teams": () => [{ slug: "cs2500-students" }],
      "DELETE /repos/{owner}/{repo}/collaborators/{username}": () => {
        mutated = true;
        return { status: 204 };
      },
      "PATCH /repos/{owner}/{repo}": () => {
        mutated = true;
        return { status: 200 };
      }
    });

    await archiveRepoAndLockWithOctokit(octokit, "my-org", "hw1-recreated", {
      skipIfCreatedAfter: new Date("2026-12-24T20:00:00.000Z")
    });
    assertEquals(mutated, false);
  }
);

Deno.test(
  "archiveRepoAndLockWithOctokit: expectedRepoId skips replacement with different ID and archives matching orphan ID",
  async () => {
    let mutated = false;
    const mismatchOctokit = fakeOctokit({
      "GET /repos/{owner}/{repo}": () => ({
        data: { id: 9999, archived: false, created_at: "2026-12-24T20:05:00.000Z", full_name: "my-org/hw1-orphan" }
      }),
      "GET /repos/{owner}/{repo}/collaborators": () => [{ login: "bob" }],
      "GET /repos/{owner}/{repo}/teams": () => [],
      "DELETE /repos/{owner}/{repo}/collaborators/{username}": () => {
        mutated = true;
        return { status: 204 };
      },
      "PATCH /repos/{owner}/{repo}": () => {
        mutated = true;
        return { status: 200 };
      }
    });
    await archiveRepoAndLockWithOctokit(mismatchOctokit, "my-org", "hw1-orphan", { expectedRepoId: 1234 });
    assertEquals(mutated, false);

    let patched = false;
    const matchOctokit = fakeOctokit({
      "GET /repos/{owner}/{repo}": () => ({
        data: { id: 1234, archived: false, created_at: "2026-12-24T20:05:00.000Z", full_name: "my-org/hw1-orphan" }
      }),
      "GET /repos/{owner}/{repo}/collaborators": () => [],
      "GET /repos/{owner}/{repo}/teams": () => [],
      "PATCH /repos/{owner}/{repo}": () => {
        patched = true;
        return { status: 200 };
      }
    });
    await archiveRepoAndLockWithOctokit(matchOctokit, "my-org", "hw1-orphan", { expectedRepoId: 1234 });
    assertEquals(patched, true);
  }
);

Deno.test(
  "archiveRepoAndLockWithOctokit: still archives late stale orphan when no replacement owner sets skipIfCreatedAfter",
  async () => {
    let patched = false;
    const octokit = fakeOctokit({
      "GET /repos/{owner}/{repo}": () => ({
        data: { id: 203, archived: false, created_at: "2026-12-24T20:01:00.000Z" }
      }),
      "GET /repos/{owner}/{repo}/collaborators": () => [],
      "GET /repos/{owner}/{repo}/teams": () => [],
      "PATCH /repos/{owner}/{repo}": () => {
        patched = true;
        return { status: 200 };
      }
    });

    await archiveRepoAndLockWithOctokit(octokit, "my-org", "hw1-stale-orphan");
    assertEquals(patched, true);
  }
);

Deno.test(
  "archiveRepoAndLockWithOctokit: treats confirmed 404 on GET /repos/{owner}/{repo} as already archived",
  async () => {
    const octokit = fakeOctokit({
      "GET /repos/{owner}/{repo}": () => {
        throw requestError(404, "Not Found");
      },
      "GET /repos/{owner}/{repo}/collaborators": () => {
        throw requestError(404, "Not Found");
      },
      "GET /repos/{owner}/{repo}/teams": () => {
        throw requestError(404, "Not Found");
      }
    });

    await archiveRepoAndLockWithOctokit(octokit, "my-org", "gone-repo");
  }
);

Deno.test(
  "archiveRepoAndLockWithOctokit: does not swallow a teams-endpoint 404 when the repository itself exists",
  async () => {
    let patched = false;
    const octokit = fakeOctokit({
      "GET /repos/{owner}/{repo}": () => ({ data: { archived: false, created_at: "2026-12-01T00:00:00Z" } }),
      "GET /repos/{owner}/{repo}/collaborators": () => [{ login: "alice" }],
      "GET /repos/{owner}/{repo}/teams": () => {
        throw requestError(404, "Not Found");
      },
      "PATCH /repos/{owner}/{repo}": () => {
        patched = true;
        return { status: 200 };
      }
    });

    await assertRejects(() => archiveRepoAndLockWithOctokit(octokit, "my-org", "live-repo"), RequestError);
    assertEquals(patched, false);
  }
);

Deno.test("archiveRepoAndLockWithOctokit: retries once with disambiguator on 422 name collision", async () => {
  const now = new Date("2026-12-24T20:00:00.000Z");
  const patchedNames: string[] = [];

  const octokit = fakeOctokit({
    "GET /repos/{owner}/{repo}": () => ({ data: { archived: false, created_at: "2026-12-01T00:00:00Z" } }),
    "GET /repos/{owner}/{repo}/collaborators": () => [],
    "GET /repos/{owner}/{repo}/teams": () => [],
    "PATCH /repos/{owner}/{repo}": (params) => {
      patchedNames.push(String(params.name));
      if (patchedNames.length === 1) {
        throw requestError(422, "Validation Failed", {
          message: "Repository creation failed.",
          errors: [{ resource: "Repository", field: "name", code: "already_exists" }]
        });
      }
      return { status: 200 };
    }
  });

  await archiveRepoAndLockWithOctokit(octokit, "my-org", "hw1-alice", {
    now,
    disambiguatorFactory: () => "deadbe"
  });

  assertEquals(patchedNames, [
    "archived-2026-12-24T20-00-00-000Z-hw1-alice",
    "archived-2026-12-24T20-00-00-000Z-hw1-alice-deadbe"
  ]);
});

Deno.test(
  "archiveRepoAndLockWithOctokit: temporarily unarchives already-archived repo to revoke access and rename",
  async () => {
    const now = new Date("2026-12-24T20:00:00.000Z");
    let isArchived = true;
    const actions: string[] = [];

    const octokit = fakeOctokit({
      "GET /repos/{owner}/{repo}": () => ({ data: { archived: isArchived, created_at: "2026-12-01T00:00:00Z" } }),
      "GET /repos/{owner}/{repo}/collaborators": () => [{ login: "alice" }],
      "GET /repos/{owner}/{repo}/teams": () => [{ slug: "cs2500-students" }, { slug: "cs2500-staff" }],
      "DELETE /repos/{owner}/{repo}/collaborators/{username}": (params) => {
        if (isArchived) {
          throw requestError(403, "Repository was archived so is read-only.", {
            message: "Repository was archived so is read-only."
          });
        }
        actions.push(`delete-user:${params.username}`);
        return { status: 204 };
      },
      "DELETE /orgs/{org}/teams/{team_slug}/repos/{owner}/{repo}": (params) => {
        if (isArchived) {
          throw requestError(403, "Repository was archived so is read-only.", {
            message: "Repository was archived so is read-only."
          });
        }
        actions.push(`delete-team:${params.team_slug}`);
        return { status: 204 };
      },
      "PATCH /repos/{owner}/{repo}": (params) => {
        isArchived = Boolean(params.archived);
        actions.push(`patch:${params.name ?? ""}:archived=${isArchived}`);
        return { status: 200 };
      }
    });

    await archiveRepoAndLockWithOctokit(octokit, "my-org", "hw1-alice", { now });

    assertEquals(actions[0], "patch::archived=false");
    assertEquals(actions.includes("delete-user:alice"), true);
    assertEquals(actions.includes("delete-team:cs2500-students"), true);
    assertEquals(actions.includes("delete-team:cs2500-staff"), false);
    assertEquals(actions[actions.length - 1], "patch:archived-2026-12-24T20-00-00-000Z-hw1-alice:archived=true");
    assertEquals(isArchived, true);
  }
);

Deno.test(
  "archiveRepoAndLockWithOctokit: re-archives best-effort after an ambiguous failure on unarchive PATCH",
  async () => {
    const archivedStates: boolean[] = [];

    const octokit = fakeOctokit({
      "GET /repos/{owner}/{repo}": () => ({ data: { archived: true, created_at: "2026-12-01T00:00:00Z" } }),
      "GET /repos/{owner}/{repo}/collaborators": () => [{ login: "alice" }],
      "GET /repos/{owner}/{repo}/teams": () => [],
      "PATCH /repos/{owner}/{repo}": (params) => {
        archivedStates.push(Boolean(params.archived));
        if (archivedStates.length === 1) {
          throw requestError(502, "Bad Gateway");
        }
        return { status: 200 };
      }
    });

    await assertRejects(() => archiveRepoAndLockWithOctokit(octokit, "my-org", "hw1-alice"), RequestError);
    assertEquals(archivedStates, [false, true]);
  }
);

Deno.test(
  "archiveRepoAndLockWithOctokit: latches repo identity change and halts remaining queued revocations",
  async () => {
    let getCount = 0;
    const deletedUsers: string[] = [];
    let patched = false;
    let renewCount = 0;

    const octokit = fakeOctokit({
      "GET /repos/{owner}/{repo}": () => {
        getCount++;
        return {
          data: {
            // Initial GET (1) and pre-revocation recheck (2) see 901; mid-revocation recheck (3)
            // after lease renewal sees replacement repo 999.
            id: getCount <= 2 ? 901 : 999,
            archived: false,
            created_at: "2026-12-01T00:00:00Z",
            full_name: "my-org/hw1-alice"
          }
        };
      },
      "GET /repos/{owner}/{repo}/collaborators": () => [
        { login: "u1" },
        { login: "u2" },
        { login: "u3" },
        { login: "u4" },
        { login: "u5" },
        { login: "u6" }
      ],
      "GET /repos/{owner}/{repo}/teams": () => [],
      "DELETE /repos/{owner}/{repo}/collaborators/{username}": (params) => {
        deletedUsers.push(String(params.username));
        return { status: 204 };
      },
      "PATCH /repos/{owner}/{repo}": () => {
        patched = true;
        return { status: 200 };
      }
    });

    await archiveRepoAndLockWithOctokit(octokit, "my-org", "hw1-alice", {
      concurrency: 1,
      ensureLease: async () => {
        renewCount++;
        // Call 1 = pre-revocation check, Call 2 = u1, Call 3 = u2 (trigger renewal so identity
        // check detects replacement repo and latches repoConfirmedGone).
        return renewCount === 3;
      }
    });
    // Only u1 was deleted before renewal detected identity change on u2; u2..u6 and PATCH never ran.
    assertEquals(deletedUsers, ["u1"]);
    assertEquals(patched, false);
  }
);

Deno.test(
  "archiveRepoAndLockWithOctokit: skips best-effort recovery PATCH when lease is lost or repo identity changed",
  async () => {
    const patches: Array<Record<string, unknown>> = [];
    let leaseCalls = 0;

    const octokit = fakeOctokit({
      "GET /repos/{owner}/{repo}": () => ({
        data: { id: 801, archived: true, created_at: "2026-12-01T00:00:00Z", full_name: "my-org/hw1-alice" }
      }),
      "GET /repos/{owner}/{repo}/collaborators": () => [{ login: "alice" }],
      "GET /repos/{owner}/{repo}/teams": () => [],
      "PATCH /repos/{owner}/{repo}": (params) => {
        patches.push(params);
        return { status: 200 };
      }
    });

    await assertRejects(
      () =>
        archiveRepoAndLockWithOctokit(octokit, "my-org", "hw1-alice", {
          ensureLease: async () => {
            leaseCalls++;
            if (leaseCalls === 1) {
              // First check before unarchive PATCH succeeds.
              return false;
            }
            // Lease lost before collaborator revocation: must abort WITHOUT sending recovery archived=true PATCH!
            throw new ArchiveLeaseLostError("my-org/hw1-alice");
          }
        }),
      ArchiveLeaseLostError
    );
    // Only the initial unarchive PATCH ran; NO recovery archived=true PATCH was issued after lease loss.
    assertEquals(patches.length, 1);
    assertEquals(patches[0].archived, false);
  }
);

Deno.test("archiveRepoAndLockWithOctokit: re-archives best-effort if unarchived recovery fails mid-way", async () => {
  let isArchived = true;
  let patchCount = 0;

  const octokit = fakeOctokit({
    "GET /repos/{owner}/{repo}": () => ({ data: { archived: isArchived, created_at: "2026-12-01T00:00:00Z" } }),
    "GET /repos/{owner}/{repo}/collaborators": () => [{ login: "alice" }],
    "GET /repos/{owner}/{repo}/teams": () => [],
    "DELETE /repos/{owner}/{repo}/collaborators/{username}": () => {
      if (isArchived) {
        throw requestError(403, "Repository was archived so is read-only.");
      }
      throw requestError(500, "GitHub unavailable");
    },
    "PATCH /repos/{owner}/{repo}": (params) => {
      patchCount++;
      isArchived = Boolean(params.archived);
      return { status: 200 };
    }
  });

  await assertRejects(() => archiveRepoAndLockWithOctokit(octokit, "my-org", "hw1-alice"), RequestError);
  assertEquals(patchCount, 2);
  assertEquals(isArchived, true);
});

Deno.test("isGitHubArchivedRepoError and isGitHubRepoNameCollisionError classify errors accurately", () => {
  assertEquals(isGitHubArchivedRepoError(requestError(403, "Repository was archived so is read-only.")), true);
  assertEquals(isGitHubArchivedRepoError(requestError(403, "Forbidden")), false);
  assertEquals(isGitHubArchivedRepoError(requestError(404, "Repository was archived so is read-only.")), false);
  assertEquals(
    isGitHubRepoNameCollisionError(
      requestError(422, "Validation Failed", { errors: [{ field: "name", code: "already_exists" }] })
    ),
    true
  );
  assertEquals(isGitHubRepoNameCollisionError(requestError(422, "Validation Failed", { errors: [] })), false);
});

Deno.test("drainPendingArchiveWithClaimer: returns 'none' immediately when no archive is pending", async () => {
  const octokit = fakeOctokit({});
  const drained = await drainPendingArchiveWithClaimer(octokit, "my-org", "hw1-alice", {
    claim: async () => ({ status: "none" }),
    finish: async () => {
      throw new Error("finish should not be called");
    }
  });
  assertEquals(drained, "none");
});

Deno.test(
  "drainPendingArchiveWithClaimer: throws SupersededCreateRepoError when superseded by a newer archive",
  async () => {
    const octokit = fakeOctokit({});
    await assertRejects(
      () =>
        drainPendingArchiveWithClaimer(octokit, "my-org", "hw1-alice", {
          claim: async () => ({ status: "superseded" }),
          finish: async () => {
            throw new Error("finish should not be called");
          }
        }),
      SupersededCreateRepoError,
      "superseded"
    );
  }
);

Deno.test(
  "drainPendingArchiveWithClaimer: throws PendingArchiveInFlightError when an archive is currently in flight",
  async () => {
    const octokit = fakeOctokit({});
    await assertRejects(
      () =>
        drainPendingArchiveWithClaimer(octokit, "my-org", "hw1-alice", {
          claim: async () => ({ status: "in_flight" }),
          finish: async () => {
            throw new Error("finish should not be called");
          }
        }),
      PendingArchiveInFlightError,
      "in flight"
    );
  }
);

Deno.test(
  "drainPendingArchiveWithClaimer: honors expected_repo_ids fence when draining constrained compensating archives",
  async () => {
    let mutated = false;
    const finished: boolean[] = [];
    const octokit = fakeOctokit({
      "GET /repos/{owner}/{repo}": () => ({
        // Replacement repo has ID 7777, while the compensating archive only targeted old orphan ID 1111.
        data: { id: 7777, archived: false, created_at: "2026-12-24T20:05:00.000Z", full_name: "my-org/hw1-alice" }
      }),
      "GET /repos/{owner}/{repo}/collaborators": () => [{ login: "bob" }],
      "GET /repos/{owner}/{repo}/teams": () => [],
      "DELETE /repos/{owner}/{repo}/collaborators/{username}": () => {
        mutated = true;
        return { status: 204 };
      },
      "PATCH /repos/{owner}/{repo}": () => {
        mutated = true;
        return { status: 200 };
      }
    });

    // Without verified ownership of occupying repo 7777, the conflict is dead-lettered (preserving
    // the block across retries without retiring the claim or mutating 7777) AND NonRetryableRepoError
    // blocks adopting the unverified repository.
    const deadLettered: Array<{ observedRepoId?: number }> = [];
    await assertRejects(
      () =>
        drainPendingArchiveWithClaimer(octokit, "my-org", "hw1-alice", {
          claim: async () => ({
            status: "claimed",
            main_claims: [{ msg_id: 9, read_ct: 1 }],
            low_priority_claims: [],
            claim_vt: "2026-12-24T20:02:00.000Z",
            enqueued_at: "2026-12-24T19:59:00.000Z",
            expected_repo_ids: [1111]
          }),
          finish: async (_m, _l, _vt, archive) => {
            finished.push(archive);
            return true;
          },
          deadLetter: async (_m, _l, _vt, _reason, observedRepoId) => {
            deadLettered.push({ observedRepoId });
            return true;
          },
          nowMs: () => Date.parse("2026-12-24T20:00:00.000Z")
        }),
      NonRetryableRepoError
    );

    assertEquals(mutated, false);
    assertEquals(finished, []);
    assertEquals(deadLettered, [{ observedRepoId: 7777 }]);

    // When the creator verifies ownership (`knownOwnedRepoId: 7777`), draining retires the stale
    // archive and permits continuing into adoption of the caller's own repository.
    const drainedOwned = await drainPendingArchiveWithClaimer(octokit, "my-org", "hw1-alice", {
      knownOwnedRepoId: 7777,
      claim: async () => ({
        status: "claimed",
        main_claims: [{ msg_id: 10, read_ct: 1 }],
        low_priority_claims: [],
        claim_vt: "2026-12-24T20:02:00.000Z",
        enqueued_at: "2026-12-24T19:59:00.000Z",
        expected_repo_ids: [1111]
      }),
      finish: async (_m, _l, _vt, archive) => {
        finished.push(archive);
        return true;
      },
      nowMs: () => Date.parse("2026-12-24T20:00:00.000Z")
    });
    assertEquals(drainedOwned, "retired_owned");
    assertEquals(mutated, false);
    assertEquals(finished, [true]);
  }
);

Deno.test(
  "drainPendingArchiveWithClaimer: archives old repo and completes claimed messages before creation",
  async () => {
    const finished: Array<{
      main: Array<{ msg_id: number; read_ct: number }>;
      low: Array<{ msg_id: number; read_ct: number }>;
      claimVt: string;
      archive: boolean;
    }> = [];
    let patched = false;

    const octokit = fakeOctokit({
      "GET /repos/{owner}/{repo}": () => ({ data: { archived: false, created_at: "2026-12-01T00:00:00Z" } }),
      "GET /repos/{owner}/{repo}/collaborators": () => [{ login: "alice" }],
      "GET /repos/{owner}/{repo}/teams": () => [],
      "DELETE /repos/{owner}/{repo}/collaborators/{username}": () => ({ status: 204 }),
      "PATCH /repos/{owner}/{repo}": () => {
        patched = true;
        return { status: 200 };
      }
    });

    const drained = await drainPendingArchiveWithClaimer(octokit, "my-org", "hw1-alice", {
      claim: async () => ({
        status: "claimed",
        main_claims: [],
        low_priority_claims: [{ msg_id: 42, read_ct: 1 }],
        claim_vt: "2026-12-24T20:02:00.000Z",
        enqueued_at: "2026-12-24T19:59:00.000Z"
      }),
      finish: async (main, low, claimVt, archive) => {
        finished.push({ main, low, claimVt, archive });
        return true;
      },
      nowMs: () => Date.parse("2026-12-24T20:00:00.000Z")
    });

    assertEquals(drained, "freed");
    assertEquals(patched, true);
    assertEquals(finished, [
      {
        main: [],
        low: [{ msg_id: 42, read_ct: 1 }],
        claimVt: "2026-12-24T20:02:00.000Z",
        archive: true
      }
    ]);
  }
);

Deno.test(
  "drainPendingArchiveWithClaimer: renews lease mid-archive and uses renewed claim_vt on finalization",
  async () => {
    let clockMs = Date.parse("2026-12-24T20:00:00.000Z");
    const renewedFrom: string[] = [];
    const finishedVts: string[] = [];

    const octokit = fakeOctokit({
      "GET /repos/{owner}/{repo}": () => ({
        data: { id: 501, archived: false, created_at: "2026-12-01T00:00:00Z", full_name: "my-org/hw1-alice" }
      }),
      "GET /repos/{owner}/{repo}/collaborators": () => [{ login: "alice" }],
      "GET /repos/{owner}/{repo}/teams": () => [],
      "DELETE /repos/{owner}/{repo}/collaborators/{username}": () => {
        // Simulate a slow revocation pushing us into the <45s renewal margin before PATCH.
        clockMs = Date.parse("2026-12-24T20:01:30.000Z");
        return { status: 204 };
      },
      "PATCH /repos/{owner}/{repo}": () => ({ status: 200 })
    });

    const drained = await drainPendingArchiveWithClaimer(octokit, "my-org", "hw1-alice", {
      claim: async () => ({
        status: "claimed",
        main_claims: [],
        low_priority_claims: [{ msg_id: 42, read_ct: 1 }],
        claim_vt: "2026-12-24T20:02:00.000Z",
        enqueued_at: "2026-12-24T19:59:00.000Z"
      }),
      renew: async (_main, _low, oldVt) => {
        renewedFrom.push(oldVt);
        return "2026-12-24T20:03:30.000Z";
      },
      finish: async (_main, _low, claimVt) => {
        finishedVts.push(claimVt);
        return true;
      },
      nowMs: () => clockMs
    });

    assertEquals(drained, "freed");
    assertEquals(renewedFrom, ["2026-12-24T20:02:00.000Z"]);
    assertEquals(finishedVts, ["2026-12-24T20:03:30.000Z"]);
  }
);

Deno.test(
  "drainPendingArchiveWithClaimer: aborts before PATCH and retires stale archive when repo ID changed to a replacement",
  async () => {
    let patched = false;
    let getCount = 0;
    const finishedArchiveFlags: boolean[] = [];

    const octokit = fakeOctokit({
      "GET /repos/{owner}/{repo}": () => {
        getCount++;
        return {
          data: {
            // Second GET (identity re-check after renewal) sees a different GitHub repo ID.
            id: getCount === 1 ? 601 : 999,
            archived: false,
            created_at: "2026-12-01T00:00:00Z",
            full_name: "my-org/hw1-alice"
          }
        };
      },
      "GET /repos/{owner}/{repo}/collaborators": () => [],
      "GET /repos/{owner}/{repo}/teams": () => [],
      "PATCH /repos/{owner}/{repo}": () => {
        patched = true;
        return { status: 200 };
      }
    });

    const deadLetteredIds: Array<number | undefined> = [];
    await assertRejects(
      () =>
        drainPendingArchiveWithClaimer(octokit, "my-org", "hw1-alice", {
          claim: async () => ({
            status: "claimed",
            main_claims: [],
            low_priority_claims: [{ msg_id: 42, read_ct: 1 }],
            claim_vt: "2026-12-24T20:02:00.000Z",
            enqueued_at: "2026-12-24T19:59:00.000Z"
          }),
          renew: async () => "2026-12-24T20:03:30.000Z",
          finish: async (_m, _l, _vt, archive) => {
            finishedArchiveFlags.push(archive);
            return true;
          },
          deadLetter: async (_m, _l, _vt, _reason, observedRepoId) => {
            deadLetteredIds.push(observedRepoId);
            return true;
          },
          nowMs: () => Date.parse("2026-12-24T20:01:30.000Z")
        }),
      NonRetryableRepoError
    );
    assertEquals(patched, false);
    assertEquals(finishedArchiveFlags, []);
    assertEquals(deadLetteredIds, [999]);
  }
);

Deno.test(
  "drainPendingArchiveWithClaimer: throws PendingArchiveInFlightError when claim lease expires before finalization",
  async () => {
    const octokit = fakeOctokit({
      "GET /repos/{owner}/{repo}": () => ({ data: { id: 701, archived: false, created_at: "2026-12-01T00:00:00Z" } }),
      "GET /repos/{owner}/{repo}/collaborators": () => [],
      "GET /repos/{owner}/{repo}/teams": () => [],
      "PATCH /repos/{owner}/{repo}": () => ({ status: 200 })
    });

    await assertRejects(
      () =>
        drainPendingArchiveWithClaimer(octokit, "my-org", "hw1-alice", {
          claim: async () => ({
            status: "claimed",
            main_claims: [],
            low_priority_claims: [{ msg_id: 42, read_ct: 1 }],
            claim_vt: "2026-12-24T20:02:00.000Z",
            enqueued_at: "2026-12-24T19:59:00.000Z"
          }),
          finish: async () => false,
          nowMs: () => Date.parse("2026-12-24T20:00:00.000Z")
        }),
      PendingArchiveInFlightError,
      "in flight"
    );
  }
);

Deno.test("drainPendingArchiveWithClaimer: releases claimed messages and rethrows when archiving fails", async () => {
  const finished: Array<{
    main: Array<{ msg_id: number; read_ct: number }>;
    low: Array<{ msg_id: number; read_ct: number }>;
    claimVt: string;
    archive: boolean;
  }> = [];

  const octokit = fakeOctokit({
    "GET /repos/{owner}/{repo}": () => {
      throw requestError(500, "GitHub unavailable");
    },
    "GET /repos/{owner}/{repo}/collaborators": () => [],
    "GET /repos/{owner}/{repo}/teams": () => []
  });

  await assertRejects(
    () =>
      drainPendingArchiveWithClaimer(octokit, "my-org", "hw1-alice", {
        claim: async () => ({
          status: "claimed",
          main_claims: [{ msg_id: 7, read_ct: 1 }],
          low_priority_claims: [{ msg_id: 42, read_ct: 1 }],
          claim_vt: "2026-12-24T20:02:00.000Z",
          enqueued_at: "2026-12-24T19:59:00.000Z"
        }),
        finish: async (main, low, claimVt, archive) => {
          finished.push({ main, low, claimVt, archive });
          return true;
        }
      }),
    RequestError
  );

  assertEquals(finished, [
    {
      main: [{ msg_id: 7, read_ct: 1 }],
      low: [{ msg_id: 42, read_ct: 1 }],
      claimVt: "2026-12-24T20:02:00.000Z",
      archive: false
    }
  ]);
});

Deno.test(
  "drainPendingArchiveWithClaimer: throws NonRetryableRepoError when an earlier archive was dead-lettered",
  async () => {
    let githubCalls = 0;
    const octokit = fakeOctokit({
      "GET /repos/{owner}/{repo}": () => {
        githubCalls++;
        return { id: 1, full_name: "my-org/hw1-alice", archived: false };
      }
    });

    await assertRejects(
      () =>
        drainPendingArchiveWithClaimer(octokit, "my-org", "hw1-alice", {
          claim: async () => ({ status: "dead_lettered", enqueued_at: "2026-12-24T19:00:00.000Z" }),
          finish: async () => {
            throw new Error("finish must not be called for dead_lettered");
          }
        }),
      NonRetryableRepoError,
      "dead-lettered"
    );
    assertEquals(githubCalls, 0);
  }
);

Deno.test("decodeClaimedPendingArchivePayload: preserves dead_lettered and all claim statuses", () => {
  assertEquals(decodeClaimedPendingArchivePayload(null), { status: "none" });
  assertEquals(decodeClaimedPendingArchivePayload({ status: "superseded" }), { status: "superseded" });
  assertEquals(decodeClaimedPendingArchivePayload({ status: "in_flight" }), { status: "in_flight" });
  assertEquals(
    decodeClaimedPendingArchivePayload({ status: "dead_lettered", enqueued_at: "2026-12-24T19:00:00.000Z" }),
    { status: "dead_lettered", enqueued_at: "2026-12-24T19:00:00.000Z" }
  );
  assertEquals(decodeClaimedPendingArchivePayload({ status: "dead_lettered" }), {
    status: "dead_lettered",
    enqueued_at: null
  });
  assertEquals(
    decodeClaimedPendingArchivePayload({
      status: "claimed",
      main_claims: [{ msg_id: 1, read_ct: 2 }],
      low_priority_claims: [],
      claim_vt: "2026-12-24T20:00:00.000Z",
      enqueued_at: "2026-12-24T19:50:00.000Z",
      expected_repo_ids: [42]
    }),
    {
      status: "claimed",
      main_claims: [{ msg_id: 1, read_ct: 2 }],
      low_priority_claims: [],
      claim_vt: "2026-12-24T20:00:00.000Z",
      enqueued_at: "2026-12-24T19:50:00.000Z",
      expected_repo_ids: [42]
    }
  );
});

Deno.test(
  "archiveRepoAndLockWithOctokit: revokes remaining student access and locks redirects to legacy ISO and numeric archived renames",
  async () => {
    for (const legacyName of ["archived-2026-12-24T18-30-00-123Z-hw1-alice", "archived-1735000000000-hw1-alice"]) {
      const patches: Array<{ owner: string; repo: string; archived?: boolean; name?: string }> = [];
      const removedCollaborators: Array<{ repo: string; username: string }> = [];
      const removedTeams: Array<{ repo: string; team_slug: string }> = [];
      const octokit = fakeOctokit({
        "GET /repos/{owner}/{repo}": () => ({
          data: {
            id: 88,
            full_name: `my-org/${legacyName}`,
            archived: false
          }
        }),
        "PATCH /repos/{owner}/{repo}": (params) => {
          patches.push({
            owner: String(params.owner),
            repo: String(params.repo),
            archived: params.archived as boolean | undefined,
            name: params.name as string | undefined
          });
          return { data: { id: 88, full_name: `my-org/${legacyName}`, archived: true } };
        },
        "GET /repos/{owner}/{repo}/collaborators": (params) => (params.repo === legacyName ? [{ login: "alice" }] : []),
        "GET /repos/{owner}/{repo}/teams": (params) =>
          params.repo === legacyName
            ? [
                { slug: "cs101-students", name: "cs101-students" },
                { slug: "cs101-staff", name: "cs101-staff" }
              ]
            : [],
        "DELETE /repos/{owner}/{repo}/collaborators/{username}": (params) => {
          removedCollaborators.push({ repo: String(params.repo), username: String(params.username) });
          return { data: {} };
        },
        "DELETE /orgs/{org}/teams/{team_slug}/repos/{owner}/{repo}": (params) => {
          removedTeams.push({ repo: String(params.repo), team_slug: String(params.team_slug) });
          return { data: {} };
        }
      });

      await archiveRepoAndLockWithOctokit(octokit, "my-org", "hw1-alice");
      assertEquals(removedCollaborators, [{ repo: legacyName, username: "alice" }]);
      assertEquals(removedTeams, [{ repo: legacyName, team_slug: "cs101-students" }]);
      assertEquals(patches, [
        {
          owner: "my-org",
          repo: legacyName,
          archived: true,
          name: undefined
        }
      ]);
    }
  }
);

Deno.test("checkAdoptableDestination: distinguishes archived_in_place, redirect, empty, and adoptable", async () => {
  const archivedOctokit = fakeOctokit({
    "GET /repos/{owner}/{repo}": () => ({
      data: { id: 1, full_name: "my-org/hw1-alice", archived: true, default_branch: "main" }
    })
  });
  assertEquals(await checkAdoptableDestination(archivedOctokit, "my-org", "hw1-alice"), "archived_in_place");

  const redirectOctokit = fakeOctokit({
    "GET /repos/{owner}/{repo}": () => ({
      data: { id: 1, full_name: "my-org/archived-20261224-hw1-alice", archived: true, default_branch: "main" }
    })
  });
  assertEquals(await checkAdoptableDestination(redirectOctokit, "my-org", "hw1-alice"), "redirect");

  const emptyOctokit = fakeOctokit({
    "GET /repos/{owner}/{repo}": () => ({
      data: { id: 1, full_name: "my-org/hw1-alice", archived: false, default_branch: "main" }
    }),
    "GET /repos/{owner}/{repo}/git/ref/{ref}": () => {
      throw requestError(409, "Git Repository is empty.");
    }
  });
  assertEquals(await checkAdoptableDestination(emptyOctokit, "my-org", "hw1-alice"), "empty");

  const liveOctokit = fakeOctokit({
    "GET /repos/{owner}/{repo}": () => ({
      data: { id: 1, full_name: "my-org/hw1-alice", archived: false, default_branch: "main" }
    }),
    "GET /repos/{owner}/{repo}/git/ref/{ref}": () => ({ data: { object: { sha: "abc" } } })
  });
  assertEquals(await checkAdoptableDestination(liveOctokit, "my-org", "hw1-alice"), "adoptable");

  // Default branch ref 404s, but another branch exists -> MUST be "adoptable" (never delete work!)
  const otherBranchOctokit = fakeOctokit({
    "GET /repos/{owner}/{repo}": () => ({
      data: { id: 1, full_name: "my-org/hw1-alice", archived: false, default_branch: "main", size: 12 }
    }),
    "GET /repos/{owner}/{repo}/git/ref/{ref}": () => {
      throw requestError(404, "Not Found");
    },
    "GET /repos/{owner}/{repo}/branches": () => ({ data: [{ name: "dev" }] })
  });
  assertEquals(await checkAdoptableDestination(otherBranchOctokit, "my-org", "hw1-alice"), "adoptable");

  // Default branch ref 404s, zero branches/tags, size > 0 -> ambiguous, must throw retryable Error
  const ambiguousOctokit = fakeOctokit({
    "GET /repos/{owner}/{repo}": () => ({
      data: { id: 1, full_name: "my-org/hw1-alice", archived: false, default_branch: "main", size: 4 }
    }),
    "GET /repos/{owner}/{repo}/git/ref/{ref}": () => {
      throw requestError(404, "Not Found");
    },
    "GET /repos/{owner}/{repo}/branches": () => ({ data: [] }),
    "GET /repos/{owner}/{repo}/tags": () => ({ data: [] })
  });
  await assertRejects(() => checkAdoptableDestination(ambiguousOctokit, "my-org", "hw1-alice"), Error);

  // Default branch ref 404s, zero branches/tags, size === 0 -> confirmed "empty"
  const confirmedEmptyOctokit = fakeOctokit({
    "GET /repos/{owner}/{repo}": () => ({
      data: { id: 1, full_name: "my-org/hw1-alice", archived: false, default_branch: "main", size: 0 }
    }),
    "GET /repos/{owner}/{repo}/git/ref/{ref}": () => {
      throw requestError(404, "Not Found");
    },
    "GET /repos/{owner}/{repo}/branches": () => ({ data: [] }),
    "GET /repos/{owner}/{repo}/tags": () => ({ data: [] })
  });
  assertEquals(await checkAdoptableDestination(confirmedEmptyOctokit, "my-org", "hw1-alice"), "empty");
});

Deno.test(
  "archiveRepoAndLockWithOctokit: propagates PATCH 404 when repository is still readable (unauthorized rename)",
  async () => {
    const octokit = fakeOctokit({
      "GET /repos/{owner}/{repo}": () => ({
        data: { id: 1, full_name: "my-org/hw1-alice", archived: false }
      }),
      "GET /repos/{owner}/{repo}/collaborators": () => [],
      "GET /repos/{owner}/{repo}/teams": () => [],
      "PATCH /repos/{owner}/{repo}": () => {
        throw requestError(404, "Not Found");
      }
    });

    await assertRejects(() => archiveRepoAndLockWithOctokit(octokit, "my-org", "hw1-alice"), RequestError);
  }
);

Deno.test(
  "archiveRepoAndLockWithOctokit: propagates unarchive PATCH 404 when archived repo is still readable",
  async () => {
    let getCalls = 0;
    const octokit = fakeOctokit({
      "GET /repos/{owner}/{repo}": () => {
        getCalls++;
        return {
          data: { id: 1, full_name: "my-org/hw1-alice", archived: true }
        };
      },
      "GET /repos/{owner}/{repo}/collaborators": () => [],
      "GET /repos/{owner}/{repo}/teams": () => [],
      "PATCH /repos/{owner}/{repo}": () => {
        throw requestError(404, "Not Found");
      }
    });

    await assertRejects(() => archiveRepoAndLockWithOctokit(octokit, "my-org", "hw1-alice"), RequestError);
    // 1) initial metadata GET, 2) forced pre-unarchive identity revalidation GET, 3) post-404 presence probe GET
    assertEquals(getCalls, 3);
  }
);

Deno.test(
  "archiveRepoAndLockWithOctokit: accepts unarchive PATCH 404 when follow-up GET confirms repo is gone",
  async () => {
    let getCalls = 0;
    const octokit = fakeOctokit({
      "GET /repos/{owner}/{repo}": () => {
        getCalls++;
        if (getCalls === 1) {
          return {
            data: { id: 1, full_name: "my-org/hw1-alice", archived: true }
          };
        }
        throw requestError(404, "Not Found");
      },
      "GET /repos/{owner}/{repo}/collaborators": () => [],
      "GET /repos/{owner}/{repo}/teams": () => [],
      "PATCH /repos/{owner}/{repo}": () => {
        throw requestError(404, "Not Found");
      }
    });

    await archiveRepoAndLockWithOctokit(octokit, "my-org", "hw1-alice");
    assertEquals(getCalls, 2);
  }
);

Deno.test("acquireCreateRepoLease: renews active lease and releases cleanly", async () => {
  const calls: Array<{ name: string; args: Record<string, unknown> }> = [];
  const fakeClient = {
    rpc: async (name: string, args: Record<string, unknown>) => {
      calls.push({ name, args });
      if (name === "acquire_github_repo_create_lease") {
        return { data: "lease-uuid-1", error: null };
      }
      if (name === "renew_github_repo_create_lease") {
        return { data: true, error: null };
      }
      return { data: true, error: null };
    }
  };

  const lease = await acquireCreateRepoLease(fakeClient, "my-org", "hw1-alice", "2026-12-24T00:00:00Z", {
    ttlSeconds: 300,
    renewIntervalMs: 60_000
  });
  try {
    assertEquals(lease.leaseId, "lease-uuid-1");
    await lease.ensureLease(true);
  } finally {
    await lease.release();
  }

  assertEquals(
    calls.map((c) => c.name),
    ["acquire_github_repo_create_lease", "renew_github_repo_create_lease", "release_github_repo_create_lease"]
  );
});

Deno.test("acquireCreateRepoLease: throws CreateRepoLeaseLostError when renewal fails", async () => {
  const fakeClient = {
    rpc: async (name: string) => {
      if (name === "acquire_github_repo_create_lease") {
        return { data: "lease-uuid-2", error: null };
      }
      if (name === "renew_github_repo_create_lease") {
        return { data: false, error: null };
      }
      return { data: true, error: null };
    }
  };

  const lease = await acquireCreateRepoLease(fakeClient, "my-org", "hw1-alice", "2026-12-24T00:00:00Z", {
    ttlSeconds: 300,
    renewIntervalMs: 60_000
  });
  try {
    await assertRejects(() => lease.ensureLease(true), CreateRepoLeaseLostError);
  } finally {
    await lease.release();
  }
});

Deno.test(
  "archiveRepoAndLockWithOctokit: rejects 404 when installation selection is not 'all' and accepts when 'all'",
  async () => {
    const octokit = fakeOctokit({
      "GET /repos/{owner}/{repo}": () => {
        throw requestError(404, "Not Found");
      },
      "GET /repos/{owner}/{repo}/collaborators": () => [],
      "GET /repos/{owner}/{repo}/teams": () => []
    });

    await assertRejects(
      () =>
        archiveRepoAndLockWithOctokit(octokit, "my-org", "hw1-alice", {
          resolveSelection: async () => "selected"
        }),
      RequestError
    );
    await assertRejects(
      () =>
        archiveRepoAndLockWithOctokit(octokit, "my-org", "hw1-alice", {
          resolveSelection: async () => undefined
        }),
      RequestError
    );
    await archiveRepoAndLockWithOctokit(octokit, "my-org", "hw1-alice", {
      resolveSelection: async () => "all"
    });
  }
);

Deno.test(
  "archiveRepoAndLockWithOctokit: propagates collaborator/team DELETE 404 when grant still exists and accepts when confirmed gone",
  async () => {
    // 1) Collaborator DELETE 404 while GET /collaborators/{username} still returns 204 -> must reject
    const collabStillPresent = fakeOctokit({
      "GET /repos/{owner}/{repo}": () => ({ data: { id: 1, full_name: "my-org/hw1-alice", archived: false } }),
      "GET /repos/{owner}/{repo}/collaborators": () => [{ login: "alice" }],
      "GET /repos/{owner}/{repo}/teams": () => [],
      "DELETE /repos/{owner}/{repo}/collaborators/{username}": () => {
        throw requestError(404, "Not Found");
      },
      "GET /repos/{owner}/{repo}/collaborators/{username}": () => ({ status: 204 })
    });
    await assertRejects(() => archiveRepoAndLockWithOctokit(collabStillPresent, "my-org", "hw1-alice"), RequestError);

    // 2) Team DELETE 404 while GET /teams/{team_slug}/repos/{owner}/{repo} still returns 204 -> must reject
    const teamStillPresent = fakeOctokit({
      "GET /repos/{owner}/{repo}": () => ({ data: { id: 1, full_name: "my-org/hw1-alice", archived: false } }),
      "GET /repos/{owner}/{repo}/collaborators": () => [],
      "GET /repos/{owner}/{repo}/teams": () => [{ slug: "cs101-students" }],
      "DELETE /orgs/{org}/teams/{team_slug}/repos/{owner}/{repo}": () => {
        throw requestError(404, "Not Found");
      },
      "GET /orgs/{org}/teams/{team_slug}/repos/{owner}/{repo}": () => ({ status: 204 })
    });
    await assertRejects(() => archiveRepoAndLockWithOctokit(teamStillPresent, "my-org", "hw1-alice"), RequestError);

    // 3) Both DELETE 404s confirmed absent by follow-up GETs -> succeeds and archives
    let patched = false;
    const confirmedGone = fakeOctokit({
      "GET /repos/{owner}/{repo}": () => ({ data: { id: 1, full_name: "my-org/hw1-alice", archived: false } }),
      "GET /repos/{owner}/{repo}/collaborators": () => [{ login: "alice" }],
      "GET /repos/{owner}/{repo}/teams": () => [{ slug: "cs101-students" }],
      "DELETE /repos/{owner}/{repo}/collaborators/{username}": () => {
        throw requestError(404, "Not Found");
      },
      "GET /repos/{owner}/{repo}/collaborators/{username}": () => {
        throw requestError(404, "Not Found");
      },
      "DELETE /orgs/{org}/teams/{team_slug}/repos/{owner}/{repo}": () => {
        throw requestError(404, "Not Found");
      },
      "GET /orgs/{org}/teams/{team_slug}/repos/{owner}/{repo}": () => {
        throw requestError(404, "Not Found");
      },
      "PATCH /repos/{owner}/{repo}": () => {
        patched = true;
        return { status: 200 };
      }
    });
    await archiveRepoAndLockWithOctokit(confirmedGone, "my-org", "hw1-alice", {
      resolveSelection: async () => "all"
    });
    assertEquals(patched, true);
  }
);

Deno.test(
  "archiveRepoAndLockWithOctokit: heartbeat aborts stalled in-flight GitHub mutation when lease renewal fails",
  async () => {
    let deleteStarted = false;
    let deleteSignalAborted = false;
    let patchCalled = false;

    const octokit = fakeOctokit({
      "GET /repos/{owner}/{repo}": () => ({ data: { id: 42, full_name: "my-org/hw1-stalled", archived: false } }),
      "GET /repos/{owner}/{repo}/collaborators": () => [{ login: "alice" }],
      "GET /repos/{owner}/{repo}/teams": () => [],
      "DELETE /repos/{owner}/{repo}/collaborators/{username}": (params) => {
        deleteStarted = true;
        const signal = (params as { request?: { signal?: AbortSignal } }).request?.signal;
        if (!signal) {
          throw new Error("Expected AbortSignal on lease-guarded DELETE request");
        }
        return new Promise((_resolve, reject) => {
          signal.addEventListener("abort", () => {
            deleteSignalAborted = true;
            reject(new DOMException("Aborted", "AbortError"));
          });
        });
      },
      "PATCH /repos/{owner}/{repo}": () => {
        patchCalled = true;
        return { status: 200 };
      }
    });

    await assertRejects(
      () =>
        archiveRepoAndLockWithOctokit(octokit, "my-org", "hw1-stalled", {
          leaseRenewIntervalMs: 15,
          ensureLease: async () => {
            if (deleteStarted) {
              throw new ArchiveLeaseLostError("my-org/hw1-stalled");
            }
            return false;
          }
        }),
      ArchiveLeaseLostError
    );

    assertEquals(deleteSignalAborted, true);
    assertEquals(patchCalled, false);
  }
);

Deno.test(
  "acquireCreateRepoLease: aborts handle.signal with CreateRepoLeaseLostError when heartbeat renewal fails",
  async () => {
    let renewCount = 0;
    let releasedId: unknown = null;
    const fakeClient = {
      rpc: (name: string, args: Record<string, unknown>) => {
        if (name === "acquire_github_repo_create_lease") {
          return Promise.resolve({ data: "lease-uuid-1", error: null });
        }
        if (name === "renew_github_repo_create_lease") {
          renewCount += 1;
          return Promise.resolve({ data: false, error: null });
        }
        if (name === "release_github_repo_create_lease") {
          releasedId = args.p_lease_id;
          return Promise.resolve({ data: true, error: null });
        }
        return Promise.resolve({ data: null, error: null });
      }
    };

    const lease = await acquireCreateRepoLease(fakeClient, "my-org", "hw1-sync", undefined, {
      leaseKind: "permission_sync",
      renewIntervalMs: 15
    });
    try {
      await new Promise<void>((resolve) => {
        if (lease.signal.aborted) {
          resolve();
          return;
        }
        lease.signal.addEventListener("abort", () => resolve(), { once: true });
      });
      assertEquals(lease.signal.aborted, true);
      assertEquals(lease.signal.reason instanceof CreateRepoLeaseLostError, true);
      assertEquals(renewCount >= 1, true);
      await assertRejects(() => lease.ensureLease(true), CreateRepoLeaseLostError);
    } finally {
      await lease.release();
    }
    assertEquals(releasedId, "lease-uuid-1");
  }
);

Deno.test(
  "archiveRepoAndLockWithOctokit: revalidates repository identity once across concurrent mutations after a heartbeat renewal during initial reads",
  async () => {
    const routes: string[] = [];
    let getRepoCalls = 0;
    let leaseCalls = 0;
    let renewedDuringReads = false;

    const octokit = fakeOctokit({
      "GET /repos/{owner}/{repo}": () => {
        getRepoCalls += 1;
        routes.push(`GET repo:${getRepoCalls}`);
        if (getRepoCalls === 1) {
          return {
            data: { id: 1001, full_name: "my-org/hw1-hb-race", archived: false, created_at: "2026-12-01T00:00:00Z" }
          };
        }
        // Replacement repository now occupies the name!
        return {
          data: { id: 2002, full_name: "my-org/hw1-hb-race", archived: false, created_at: "2026-12-25T00:00:00Z" }
        };
      },
      "GET /repos/{owner}/{repo}/collaborators": async () => {
        routes.push("GET collaborators");
        // Stall long enough for the 15ms heartbeat to renew while initial reads are in flight.
        await new Promise((r) => setTimeout(r, 50));
        renewedDuringReads = leaseCalls >= 1;
        return [{ login: "alice" }];
      },
      "GET /repos/{owner}/{repo}/teams": () => {
        routes.push("GET teams");
        return [{ slug: "cs2500-f26-students" }];
      },
      "DELETE /repos/{owner}/{repo}/collaborators/{username}": () => {
        routes.push("DELETE collaborator");
        return { status: 204 };
      },
      "DELETE /orgs/{org}/teams/{team_slug}/repos/{owner}/{repo}": () => {
        routes.push("DELETE team");
        return { status: 204 };
      },
      "PATCH /repos/{owner}/{repo}": () => {
        routes.push("PATCH repo");
        return { status: 200 };
      }
    });

    await archiveRepoAndLockWithOctokit(octokit, "my-org", "hw1-hb-race", {
      leaseRenewIntervalMs: 15,
      ensureLease: () => {
        leaseCalls += 1;
        // First renewal comes from the heartbeat during the stalled collaborator list;
        // subsequent calls from guardMutationLease return false (already renewed).
        return Promise.resolve(leaseCalls === 1);
      }
    });

    assertEquals(renewedDuringReads, true);
    assertEquals(getRepoCalls, 2);
    assertEquals(routes.includes("DELETE collaborator"), false);
    assertEquals(routes.includes("DELETE team"), false);
    assertEquals(routes.includes("PATCH repo"), false);
  }
);

Deno.test(
  "acquireCreateRepoLease: retries busy permission_sync lease and throws PermissionSyncLeaseBusyError when contended",
  async () => {
    let attempts = 0;
    const busyClient = {
      rpc: (name: string) => {
        if (name === "acquire_github_repo_create_lease") {
          attempts += 1;
          return Promise.resolve({ data: null, error: null });
        }
        return Promise.resolve({ data: null, error: null });
      }
    };

    await assertRejects(
      () =>
        acquireCreateRepoLease(busyClient, "my-org", "hw1-busy", undefined, {
          leaseKind: "permission_sync",
          busyRetryDelaysMs: [5, 5]
        }),
      PermissionSyncLeaseBusyError
    );
    assertEquals(attempts, 3);

    // Succeeds when the contending lease clears on retry
    let retryAttempts = 0;
    let releasedId: unknown = null;
    const recoveringClient = {
      rpc: (name: string, args: Record<string, unknown>) => {
        if (name === "acquire_github_repo_create_lease") {
          retryAttempts += 1;
          return Promise.resolve({ data: retryAttempts === 2 ? "lease-recovered" : null, error: null });
        }
        if (name === "release_github_repo_create_lease") {
          releasedId = args.p_lease_id;
          return Promise.resolve({ data: true, error: null });
        }
        return Promise.resolve({ data: true, error: null });
      }
    };
    const lease = await acquireCreateRepoLease(recoveringClient, "my-org", "hw1-recover", undefined, {
      leaseKind: "permission_sync",
      busyRetryDelaysMs: [5, 5]
    });
    try {
      assertEquals(lease.leaseId, "lease-recovered");
      assertEquals(retryAttempts, 2);
    } finally {
      await lease.release();
    }
    assertEquals(releasedId, "lease-recovered");
  }
);

Deno.test(
  "archiveRepoAndLockWithOctokit: identity recheck rejects unexpected manual rename and unlocked legacy redirect, but accepts locked archived redirect",
  async () => {
    const runRecheckWithTarget = async (recheckFullName: string, recheckArchived: boolean) => {
      let getCalls = 0;
      let leaseCalls = 0;
      const mutations: string[] = [];
      const octokit = fakeOctokit({
        "GET /repos/{owner}/{repo}": () => {
          getCalls += 1;
          if (getCalls === 1) {
            return {
              data: { id: 505, full_name: "my-org/hw1-redir", archived: false, created_at: "2026-12-01T00:00:00Z" }
            };
          }
          return {
            data: { id: 505, full_name: recheckFullName, archived: recheckArchived, created_at: "2026-12-01T00:00:00Z" }
          };
        },
        "GET /repos/{owner}/{repo}/collaborators": () => [{ login: "alice" }],
        "GET /repos/{owner}/{repo}/teams": () => [],
        "DELETE /repos/{owner}/{repo}/collaborators/{username}": () => {
          mutations.push("DELETE collaborator");
          return { status: 204 };
        },
        "PATCH /repos/{owner}/{repo}": () => {
          mutations.push("PATCH repo");
          return { status: 200 };
        }
      });
      await archiveRepoAndLockWithOctokit(octokit, "my-org", "hw1-redir", {
        ensureLease: () => {
          leaseCalls += 1;
          return Promise.resolve(leaseCalls === 1);
        }
      });
      return mutations;
    };

    // Unexpected manual rename must throw rather than silently treating as already archived.
    await assertRejects(
      () => runRecheckWithTarget("my-org/manual-rename-hw1", false),
      Error,
      "unexpectedly redirected"
    );

    // Unlocked legacy archive redirect must throw so a retry locks it read-only.
    await assertRejects(
      () => runRecheckWithTarget("my-org/archived-2026-12-24t18-30-00-123z-hw1-redir", false),
      Error,
      "unlocked legacy archive"
    );

    // Already-locked archived redirect cleanly stops without further mutations.
    const lockedMutations = await runRecheckWithTarget("my-org/archived-2026-12-24t18-30-00-123z-hw1-redir", true);
    assertEquals(lockedMutations, []);
  }
);

Deno.test(
  "archiveRepoAndLockWithOctokit: rechecks repository identity before issuing any DELETE even without lease renewal",
  async () => {
    let getRepoCalls = 0;
    const mutations: string[] = [];
    const octokit = fakeOctokit({
      "GET /repos/{owner}/{repo}": () => {
        getRepoCalls += 1;
        if (getRepoCalls === 1) {
          return {
            data: { id: 1001, full_name: "my-org/hw1-pag-race", archived: false, created_at: "2026-12-01T00:00:00Z" }
          };
        }
        // Repository replaced while collaborator/team pagination ran (without any lease renewal).
        return {
          data: { id: 2002, full_name: "my-org/hw1-pag-race", archived: false, created_at: "2026-12-25T00:00:00Z" }
        };
      },
      "GET /repos/{owner}/{repo}/collaborators": () => [{ login: "alice" }],
      "GET /repos/{owner}/{repo}/teams": () => [{ slug: "cs2500-f26-students" }],
      "DELETE /repos/{owner}/{repo}/collaborators/{username}": () => {
        mutations.push("DELETE collaborator");
        return { status: 204 };
      },
      "DELETE /orgs/{org}/teams/{team_slug}/repos/{owner}/{repo}": () => {
        mutations.push("DELETE team");
        return { status: 204 };
      },
      "PATCH /repos/{owner}/{repo}": () => {
        mutations.push("PATCH repo");
        return { status: 200 };
      }
    });

    const identityMismatchRef: { mismatched?: boolean; observedRepoId?: number } = {};
    await archiveRepoAndLockWithOctokit(octokit, "my-org", "hw1-pag-race", {
      expectedRepoIds: [1001],
      identityMismatchRef
    });

    assertEquals(getRepoCalls, 2);
    assertEquals(mutations, []);
    assertEquals(identityMismatchRef, { mismatched: true, observedRepoId: 2002 });
  }
);

Deno.test(
  "archiveRepoAndLockWithOctokit: invokes onObservedRepoId before issuing any destructive DELETE or PATCH",
  async () => {
    const events: string[] = [];
    const octokit = fakeOctokit({
      "GET /repos/{owner}/{repo}": () => ({
        data: { id: 4242, full_name: "my-org/hw1-pin", archived: false, created_at: "2026-12-01T00:00:00Z" }
      }),
      "GET /repos/{owner}/{repo}/collaborators": () => [{ login: "alice" }],
      "GET /repos/{owner}/{repo}/teams": () => [],
      "DELETE /repos/{owner}/{repo}/collaborators/{username}": () => {
        events.push("DELETE collaborator");
        return { status: 204 };
      },
      "PATCH /repos/{owner}/{repo}": () => {
        events.push("PATCH repo");
        return { status: 200 };
      }
    });

    await archiveRepoAndLockWithOctokit(octokit, "my-org", "hw1-pin", {
      onObservedRepoId: async (repoId) => {
        events.push(`PIN:${repoId}`);
      }
    });

    assertEquals(events, ["PIN:4242", "DELETE collaborator", "PATCH repo"]);
  }
);

Deno.test(
  "acquireCreateRepoLease aborts its signal and rejects ensureLease when a renewal RPC stalls past expiry",
  async () => {
    let renewCalls = 0;
    let releaseCalls = 0;
    const stalledClient = {
      rpc: (name: string) => {
        if (name === "acquire_github_repo_create_lease") {
          return Promise.resolve({ data: "lease-stalled", error: null });
        }
        if (name === "renew_github_repo_create_lease") {
          renewCalls += 1;
          // Intentionally never settles to simulate a hung RPC past lease expiry.
          return new Promise<{ data: unknown; error: { message: string } | null }>(() => {});
        }
        if (name === "release_github_repo_create_lease") {
          releaseCalls += 1;
          return Promise.resolve({ data: true, error: null });
        }
        return Promise.resolve({ data: null, error: null });
      }
    };

    const handle = await acquireCreateRepoLease(stalledClient, "my-org", "hw1-stalled", undefined, {
      ttlSeconds: 0.08,
      renewIntervalMs: 25,
      leaseKind: "permission_sync"
    });
    try {
      assertEquals(handle.signal.aborted, false);
      // Force an ensureLease call whose renewal RPC hangs; the independent expiry deadline must
      // abort the signal and reject ensureLease once the 80ms lease TTL elapses.
      await assertRejects(() => handle.ensureLease(true), CreateRepoLeaseLostError);
      assertEquals(handle.signal.aborted, true);
      assertEquals(renewCalls >= 1, true);
    } finally {
      await handle.release();
    }
    assertEquals(releaseCalls, 1);
  }
);
