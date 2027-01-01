import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { createClient } from "jsr:@supabase/supabase-js@2";
import * as Sentry from "npm:@sentry/deno@10.10.0";
import * as forgejo from "../_shared/ForgejoWrapper.ts";
import * as github from "../_shared/GitHubWrapper.ts";
import {
  assertRoleLookupSucceeded,
  authenticateBearerUser,
  readBoundedJson,
  UserVisibleError,
  wrapRequestHandler
} from "../_shared/HandlerUtils.ts";
import { REQUEST_SCOPED_AUTH_OPTIONS } from "../_shared/requestScopedAuthOptions.ts";
import type { Database } from "../_shared/SupabaseTypes.d.ts";
import { type Commit, getRepositoryHeadInfo, type HeadInfoDeps } from "./headInfo.ts";

const shown = (commit: { message?: string; committer?: { date?: string } | null }): Commit => ({
  message: commit.message ?? null,
  committedAt: commit.committer?.date ?? null
});

function forgejoConfig(): forgejo.ForgejoConfig {
  const config = forgejo.forgejoConfig();
  if (!config) throw new Error("Forgejo is not configured");
  return config;
}

/** The default branch heads that Manage Groups previews before it publishes a split or merge. */
async function handleRequest(req: Request, scope: Sentry.Scope) {
  const client = createClient<Database>(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!, {
    auth: REQUEST_SCOPED_AUTH_OPTIONS
  });
  const deps: HeadInfoDeps = {
    authenticate: async (authHeader) => (await authenticateBearerUser(authHeader)).id,
    async privileges(courseId, userId) {
      scope.setTag("course_id", courseId.toString());
      // user_privileges has no row for a disabled enrollment.
      const { data, error } = await client
        .from("user_privileges")
        .select("class_id, role")
        .eq("user_id", userId)
        .or(`role.eq.admin,class_id.eq.${courseId}`);
      assertRoleLookupSucceeded(error, "Role lookup");
      return data ?? [];
    },
    async repositories(courseId, assignmentId, ids) {
      const { data, error } = await client
        .from("repositories")
        .select(
          "id, repository, git_provider, is_github_ready, provisioning_base_sha, synced_repo_sha, desired_handout_sha"
        )
        .eq("class_id", courseId)
        .eq("assignment_id", assignmentId)
        .in("id", ids);
      if (error) throw new UserVisibleError(`The repositories could not be loaded: ${error.message}`, 503);
      return data;
    },
    githubHead: async (repository, scope) => (await github.getDefaultBranchHead(repository, scope)) ?? null,
    forgejoHead: async (repository) => await forgejo.getDefaultBranchHead(forgejoConfig(), repository),
    githubCommit: async (repository, sha, scope) => shown((await github.getCommit(repository, sha, scope)).commit),
    forgejoCommit: async (repository, sha) => shown((await forgejo.getCommit(forgejoConfig(), repository, sha)).commit),
    onError(failure) {
      console.error(`[repository-head-info] ${failure.message}`, failure.details);
      const errorScope = scope.clone();
      // Spelled out, so that the check of what reaches Sentry (bugReport-identity.test.ts) can read the keys.
      const { repository_id, operation, provider, status } = failure.details;
      errorScope.setTags({ repository_id, operation, provider, status });
      Sentry.captureException(failure, errorScope);
    },
    e2e: Deno.env.get("E2E_ENABLE") === "true"
  };
  return await getRepositoryHeadInfo(() => readBoundedJson(req), req.headers.get("Authorization"), deps, scope);
}

Deno.serve((req) => wrapRequestHandler(req, handleRequest));
