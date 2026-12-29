// Readiness of a student's Coder workspace (CW-17 #1095, from CW-22). A workspace only counts as
// ready once every startup step has passed, so a failed clone shows up here instead of as an empty
// editor.
//
// The card talks to a WorkspaceClient. The real one calls `workspace-open` and `workspace-status`
// (#1222), which map Coder's state onto these steps:
// - `build`: the workspace build, from creation until the agent connects (pod scheduling, image
//   pull, quota). A lost or timed-out agent also fails here.
// - `clone`: the template's "Git Clone" script.
// - `editor`: the template's startup script (git identity and code-server) plus code-server's
//   health check.

import { COURSE_FEATURES, courseFeatureEffectiveEnabled } from "@/lib/courseFeatures";
import { workspaceOpen, workspaceStatus } from "@/lib/edgeFunctions";
import type { WorkspaceOpenResponse } from "@/supabase/functions/_shared/FunctionTypes.js";
import { Database } from "@/utils/supabase/SupabaseTypes";
import { SupabaseClient } from "@supabase/supabase-js";

export const WORKSPACE_STEPS = [
  { id: "build", label: "Prepare the workspace" },
  { id: "clone", label: "Clone your repository" },
  { id: "editor", label: "Start VS Code" }
] as const;

export type WorkspaceStepId = (typeof WORKSPACE_STEPS)[number]["id"];

export type WorkspaceLinkTarget = "coder" | "git_provider";

/**
 * Resolves whether a `needs_linking` reply is asking the student to sign in to Coder itself
 * (`"coder"`) or link a Git host account in Coder (`"git_provider"`). Prefers the explicit
 * `link_target` from `workspace-open`, falling back to inspecting the Coder OIDC callback's
 * `redirect` query parameter so older replies still render accurate copy.
 */
export function inferWorkspaceLinkTarget(url: string, explicit?: WorkspaceLinkTarget): WorkspaceLinkTarget {
  if (explicit === "coder" || explicit === "git_provider") return explicit;
  try {
    const parsed = new URL(url);
    if (parsed.pathname === "/api/v2/users/oidc/callback") {
      const redirect = parsed.searchParams.get("redirect") ?? "/";
      return redirect.startsWith("/external-auth/") ? "git_provider" : "coder";
    }
  } catch {
    // Non-URL string; fall back to git_provider.
  }
  return "git_provider";
}

export type WorkspaceState =
  | { status: "unavailable"; message: string }
  | { status: "not_started" }
  // `restarting`: workspace-open is stopping a broken workspace to start it again.
  | { status: "starting"; step: WorkspaceStepId; restarting?: boolean }
  | { status: "ready"; url: string }
  // `url` is set on clone failures when the Coder agent is still connected, so the student can
  // reach the workspace terminal to move a conflicting directory aside before retrying.
  | { status: "failed"; step: WorkspaceStepId; message: string; url?: string }
  // The student has to sign in to Coder or link their Git host account in Coder once, at `url`,
  // before the workspace can start.
  | { status: "needs_linking"; url: string; message: string; linkTarget?: WorkspaceLinkTarget }
  // GitHub prerequisites that must be completed before opening a GitHub workspace (not a failure).
  | { status: "needs_github_link"; message: string }
  | { status: "needs_org_invite"; message: string }
  // The student's Coder account isn't bound to their Pawtograder login; only staff can fix it.
  | { status: "account_conflict"; message: string };

export interface WorkspaceClient {
  getStatus(assignmentId: number): Promise<WorkspaceState>;
  open(assignmentId: number): Promise<WorkspaceState>;
}

export function workspaceStepLabel(step: WorkspaceStepId): string {
  return WORKSPACE_STEPS.find((s) => s.id === step)?.label ?? step;
}

function isStepId(value: unknown): value is WorkspaceStepId {
  return WORKSPACE_STEPS.some((s) => s.id === value);
}

/**
 * Maps a `workspace-open` or `workspace-status` reply onto the card's states. Throws when a reply
 * lacks what the card needs (a ready workspace with no editor link), so the card shows "Could not
 * reach your workspace" instead of a dead button.
 */
export function toWorkspaceState(res: WorkspaceOpenResponse): WorkspaceState {
  const step = isStepId(res.step) ? res.step : "build";
  switch (res.status) {
    case "unavailable":
      return { status: "unavailable", message: res.message || "Cloud workspaces are unavailable." };
    case "not_started":
      return { status: "not_started" };
    case "starting":
      return { status: "starting", step };
    case "restarting":
      return { status: "starting", step, restarting: true };
    case "ready":
      if (!res.redirect_url) throw new Error("The workspace is ready but has no editor link.");
      return { status: "ready", url: res.redirect_url };
    case "failed": {
      const canOpenWorkspace =
        step === "clone" && Boolean(res.redirect_url) && (res.agent === undefined || res.agent?.status === "connected");
      return {
        status: "failed",
        step,
        message: res.message || "The workspace could not start.",
        ...(canOpenWorkspace ? { url: res.redirect_url } : {})
      };
    }
    case "needs_linking": {
      const url = res.authenticate_url ?? res.redirect_url;
      if (!url) throw new Error("The workspace needs your account linked, but sent no link.");
      const linkTarget = inferWorkspaceLinkTarget(url, res.link_target);
      return {
        status: "needs_linking",
        url,
        message:
          res.message ||
          (linkTarget === "coder"
            ? "Sign in to Coder, then open the workspace again."
            : "Link your account in Coder, then open the workspace again."),
        linkTarget
      };
    }
    case "credentials_unavailable":
      // Nothing was built: the workspace couldn't be given its repository token. The message says
      // whether to wait or retry, and Retry opens again.
      return {
        status: "failed",
        step: "build",
        message: res.message || "The workspace couldn't be given access to your repository."
      };
    case "needs_github_link":
      // Nothing was built. The student hasn't linked GitHub in Pawtograder yet.
      return {
        status: "needs_github_link",
        message:
          res.message ||
          "Link your GitHub account in Pawtograder, then accept the course's GitHub organization invitation to open your workspace."
      };
    case "needs_org_invite":
      // Nothing was built. The student linked GitHub but hasn't accepted the org invitation yet.
      return {
        status: "needs_org_invite",
        message: res.message || "Accept the course's GitHub organization invitation, then open the workspace again."
      };
    case "account_conflict":
      return {
        status: "account_conflict",
        message: res.message || "Your Coder account can't be signed in to. Ask course staff for help."
      };
    default:
      throw new Error(`Unexpected workspace status: ${String((res as { status: unknown }).status)}`);
  }
}

/** The real client: Pawtograder's edge functions, which call Coder with the server's token. */
export function createWorkspaceClient(supabase: SupabaseClient<Database>): WorkspaceClient {
  return {
    async getStatus(assignmentId) {
      return toWorkspaceState(await workspaceStatus({ assignment_id: assignmentId }, supabase));
    },
    async open(assignmentId) {
      return toWorkspaceState(await workspaceOpen({ assignment_id: assignmentId }, supabase));
    }
  };
}

/**
 * Whether the course has cloud workspaces on. Like its SQL check, the first matching entry decides,
 * only a boolean true counts as on, and anything that isn't an array is off.
 */
export function cloudWorkspacesEnabled(features: unknown): boolean {
  return courseFeatureEffectiveEnabled(
    features as { name: string; enabled: boolean }[] | null | undefined,
    COURSE_FEATURES.CLOUD_WORKSPACES,
    false
  );
}

/**
 * The Git hosts a workspace can clone from. Mirrors `WORKSPACE_PROVIDERS` in
 * supabase/functions/_shared/CoderWorkspace.ts, which the edge functions enforce.
 */
export const WORKSPACE_GIT_PROVIDERS = ["forgejo", "github"] as const;
export type WorkspaceGitProvider = (typeof WORKSPACE_GIT_PROVIDERS)[number];

export function isWorkspaceGitProvider(value: unknown): value is WorkspaceGitProvider {
  return WORKSPACE_GIT_PROVIDERS.includes(value as WorkspaceGitProvider);
}

/** How the card names the account a student links in Coder. */
export function gitProviderLabel(provider: WorkspaceGitProvider): string {
  return provider === "github" ? "GitHub" : "Forgejo";
}

/**
 * The repositories the card would open, as a key: IDs of the student's ready repositories on a host
 * Coder can clone from, or "" when there are none. Waits for the host to finish creating the repo,
 * or the clone step fails. The IDs key the card, so a student who joins or leaves a group gets a
 * fresh card instead of the old repo's state.
 */
export function workspaceRepoKey(
  repositories: readonly { id: number; git_provider: string; is_github_ready: boolean }[] | null | undefined
): string {
  return (repositories ?? [])
    .filter((r) => isWorkspaceGitProvider(r.git_provider) && r.is_github_ready)
    .map((r) => r.id)
    .join(",");
}

/**
 * Whether to offer Open in Coder: a student (not staff viewing as one) with a ready repository on
 * Forgejo or GitHub, in a course with Cloud Workspaces on. workspace-open checks enrollment and the
 * repository again on the server.
 */
export function shouldShowWorkspace(opts: {
  isReadOnly: boolean;
  role: string | null | undefined;
  assignmentGitProvider: string | null | undefined;
  features: unknown;
  repoKey: string;
}): boolean {
  return (
    !opts.isReadOnly &&
    opts.role === "student" &&
    isWorkspaceGitProvider(opts.assignmentGitProvider) &&
    cloudWorkspacesEnabled(opts.features) &&
    opts.repoKey !== ""
  );
}
