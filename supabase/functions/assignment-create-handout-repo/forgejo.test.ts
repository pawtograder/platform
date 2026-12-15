/**
 * The Forgejo branch of assignment-create-handout-repo (#1441). Forgejo is a small in-memory fake behind
 * config.fetch, so the test can check what Forgejo holds once the create call returns.
 *
 * Run from supabase/functions:
 *   deno test --no-check --allow-read --allow-env --allow-net assignment-create-handout-repo/forgejo.test.ts
 */
import { assert, assertEquals } from "jsr:@std/assert@^1";
import * as Sentry from "npm:@sentry/deno@10.10.0";
import type { ForgejoConfig } from "../_shared/ForgejoWrapper.ts";
import { createForgejoHandout, type ForgejoHandoutAssignment } from "./forgejo.ts";

const ADMIN = "pawtograder";

type Team = { id: number; name: string; permission: string; members: Set<string>; repos: Set<string> };

/** The Forgejo endpoints ensureHandoutRepo, getCommit and the staff-team helpers call. */
function fakeForgejo(opts: { failTeamCreate?: boolean } = {}) {
  const repos = new Set<string>();
  const teams: Team[] = [{ id: 1, name: "Owners", permission: "owner", members: new Set([ADMIN]), repos: new Set() }];
  const json = (body: unknown, status = 200) =>
    new Response(JSON.stringify(body), {
      status,
      headers: { "Content-Type": "application/json", "X-Total-Count": String(Array.isArray(body) ? body.length : 0) }
    });
  const empty = (status: number) => new Response(null, { status });
  const fetch = ((input: string | URL | Request, init?: RequestInit) => {
    const method = init?.method ?? "GET";
    const url = new URL(String(input));
    const path = decodeURIComponent(url.pathname.replace(/^\/api\/v1/, ""));
    const page = Number(url.searchParams.get("page") ?? "1");
    const list = (items: unknown[]) => json(page > 1 ? [] : items);
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    let m: RegExpMatchArray | null;
    const respond = (): Response => {
      if (method === "GET" && path === "/user") return json({ login: ADMIN });
      if (method === "GET" && (m = path.match(/^\/orgs\/([^/]+)$/))) return json({ username: m[1] });
      if (method === "GET" && /^\/orgs\/[^/]+\/teams$/.test(path))
        return list(
          teams.map((t) => ({ id: t.id, name: t.name, permission: t.permission, includes_all_repositories: false }))
        );
      if (method === "POST" && /^\/orgs\/[^/]+\/teams$/.test(path)) {
        if (opts.failTeamCreate) return json({ message: "boom" }, 500);
        const team = {
          id: teams.length + 1,
          name: body.name,
          permission: body.permission,
          members: new Set<string>(),
          repos: new Set<string>()
        };
        teams.push(team);
        return json({ id: team.id, name: team.name, permission: team.permission }, 201);
      }
      if ((m = path.match(/^\/teams\/(\d+)\/members(?:\/([^/]+))?$/))) {
        const team = teams.find((t) => t.id === Number(m![1]))!;
        if (method === "GET") return list([...team.members].map((login) => ({ login })));
        if (method === "PUT") return team.members.add(m[2]), empty(204);
        if (method === "DELETE") return team.members.delete(m[2]), empty(204);
      }
      if ((m = path.match(/^\/teams\/(\d+)\/repos(?:\/([^/]+\/[^/]+))?$/))) {
        const team = teams.find((t) => t.id === Number(m![1]))!;
        if (method === "GET") return list([...team.repos].map((full_name) => ({ full_name })));
        if (method === "PUT") {
          if (!repos.has(m[2])) return json({ message: "repo not found" }, 404);
          team.repos.add(m[2]);
          return empty(204);
        }
      }
      if (method === "POST" && (m = path.match(/^\/orgs\/([^/]+)\/repos$/))) {
        repos.add(`${m[1]}/${body.name}`);
        return json({ full_name: `${m[1]}/${body.name}` }, 201);
      }
      if (method === "POST" && /^\/repos\/[^/]+\/[^/]+\/contents\//.test(path)) return json({}, 201);
      if (method === "GET" && /^\/repos\/[^/]+\/[^/]+\/git\/commits\//.test(path))
        return json({
          sha: "0123456789abcdef",
          commit: { message: "Add grade.yml\n", author: { name: "Pawtograder" } }
        });
      throw new Error(`unexpected Forgejo request: ${method} ${path}`);
    };
    return Promise.resolve(respond());
  }) as typeof globalThis.fetch;
  return { fetch, repos, teams };
}

const assignment: ForgejoHandoutAssignment = {
  id: 96,
  class_id: 149,
  slug: "hw1",
  repo_mode: "template_only_staff",
  has_autograder: true,
  classes: { slug: "cs4535", forgejo_org: null }
};

/**
 * The service-role client calls the Forgejo branch makes. forgejo_staff_teams lists the class's team with its
 * staff and its saved handout, as the SQL does: nothing until template_repo is saved.
 */
function fakeSupabase() {
  const state = { templateRepo: null as string | null, recorded: [] as Record<string, unknown>[] };
  const client = {
    from(table: string) {
      if (table === "assignments") {
        return {
          update(values: { template_repo: string }) {
            const chain = {
              eq: () => chain,
              select: () => {
                state.templateRepo = values.template_repo;
                return Promise.resolve({ data: [{ id: assignment.id }], error: null });
              }
            };
            return chain;
          }
        };
      }
      if (table === "assignment_handout_commits") return { upsert: () => Promise.resolve({ error: null }) };
      throw new Error(`unexpected table ${table}`);
    },
    rpc(name: string, args: Record<string, unknown>) {
      if (name === "forgejo_staff_teams") {
        assertEquals(args.p_class_id, assignment.class_id);
        const rows = state.templateRepo
          ? [
              {
                class_id: assignment.class_id,
                org: "cs4535",
                team: "cs4535-staff",
                logins: ["prof", "ta"],
                repositories: [state.templateRepo]
              }
            ]
          : [];
        return Promise.resolve({ data: rows, error: null });
      }
      if (name === "record_forgejo_staff_team") {
        state.recorded.push(args);
        return Promise.resolve({ data: null, error: null });
      }
      throw new Error(`unexpected rpc ${name}`);
    }
  } as unknown as Parameters<typeof createForgejoHandout>[0];
  return { client, state };
}

Deno.test("Forgejo handout: the class staff team holds the new handout when the create call returns", async () => {
  const forgejo = fakeForgejo();
  const config: ForgejoConfig = {
    url: "https://git.example.edu",
    authorization: "Basic eA==",
    authSourceId: 3,
    fetch: forgejo.fetch
  };
  const { client, state } = fakeSupabase();
  const scope = new Sentry.Scope();

  const result = await createForgejoHandout(client, config, assignment, "https://db.example.edu", scope);

  assertEquals(result, { repo_name: "cs4535-handout-hw1", org_name: "cs4535", repo_mode: "template_only_staff" });
  assertEquals(state.templateRepo, "cs4535/cs4535-handout-hw1");
  const staff = forgejo.teams.find((t) => t.name === "cs4535-staff");
  assert(staff, "the class staff team exists");
  assertEquals(staff.permission, "write");
  assertEquals([...staff.repos], ["cs4535/cs4535-handout-hw1"]);
  assertEquals([...staff.members].sort(), ["prof", "ta"]);
  assertEquals(state.recorded.length, 1);
  assertEquals(scope.getScopeData().tags.handout_staff_grant_failed, undefined);
});

Deno.test("Forgejo handout: a failed staff grant is reported and the handout is still returned", async () => {
  // The handout and template_repo exist by then, and the reconciler's staff-team step grants it on its next
  // pass, so failing the create call would only make staff retry something that already worked.
  const forgejo = fakeForgejo({ failTeamCreate: true });
  const config: ForgejoConfig = {
    url: "https://git.example.edu",
    authorization: "Basic eA==",
    authSourceId: 3,
    fetch: forgejo.fetch
  };
  const { client, state } = fakeSupabase();
  const scope = new Sentry.Scope();

  const result = await createForgejoHandout(client, config, assignment, "https://db.example.edu", scope);

  assertEquals(result.repo_name, "cs4535-handout-hw1");
  assertEquals(state.templateRepo, "cs4535/cs4535-handout-hw1");
  assert(forgejo.repos.has("cs4535/cs4535-handout-hw1"));
  assertEquals(scope.getScopeData().tags.handout_staff_grant_failed, "true");
});
