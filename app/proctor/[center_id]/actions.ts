"use server";

/**
 * Server actions for one testing center's proctor pages.
 *
 * `resolveCenterActorNames` fills in proctor names for audit rows the page did not know about at
 * render time (Load more, a filter change, or a Realtime event from a newly added proctor). Names
 * come from `users`, which RLS hides from center staff, so the lookup uses the service role. To keep
 * that from becoming a lookup for any Pawtograder user, it only answers for ids that are staff of
 * this center or that acted on one of its check-in events.
 */
import { loadProctorAccess, loadUserNames } from "@/lib/cbtf/proctorAccess";
import { createAdminClient } from "@/utils/supabase/client";
import { createClient } from "@/utils/supabase/server";
import type { Database } from "@/utils/supabase/SupabaseTypes";

const MAX_ACTOR_IDS = 100;
/** Event rows read per round when checking which ids acted at this center. */
const EVENT_PAGE = 1000;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export async function resolveCenterActorNames(
  centerId: number,
  actorUserIds: string[]
): Promise<Record<string, string>> {
  if (!Number.isSafeInteger(centerId) || !Array.isArray(actorUserIds)) return {};
  const ids = [...new Set(actorUserIds.filter((id): id is string => typeof id === "string" && UUID_RE.test(id)))].slice(
    0,
    MAX_ACTOR_IDS
  );
  if (ids.length === 0) return {};

  const supabase = await createClient();
  const {
    data: { user }
  } = await supabase.auth.getUser();
  if (!user) throw new Error("Not signed in");
  const access = await loadProctorAccess(supabase, user.id);
  if (!access.centers.some((c) => c.center.id === centerId)) {
    throw new Error("You do not have access to this testing center");
  }

  const admin = createAdminClient<Database>();
  const allowed = new Set<string>();

  const { data: staff, error: staffError } = await admin
    .from("testing_center_staff")
    .select("user_id")
    .eq("testing_center_id", centerId)
    .in("user_id", ids);
  if (staffError) throw new Error(`Failed to load testing center staff: ${staffError.message}`);
  for (const s of staff ?? []) allowed.add(s.user_id);

  // PostgREST has no DISTINCT, so one busy actor can fill a page. Drop the ids already found and
  // ask again until every id is accounted for or a round finds nothing new. Each round that does
  // not break removes at least one id from `remaining`, so the loop is bounded by MAX_ACTOR_IDS.
  let remaining = ids.filter((id) => !allowed.has(id));
  while (remaining.length > 0) {
    const { data: events, error: eventsError } = await admin
      .from("proctor_check_in_events")
      .select("actor_user_id")
      .eq("testing_center_id", centerId)
      .in("actor_user_id", remaining)
      .limit(EVENT_PAGE);
    if (eventsError) throw new Error(`Failed to load check-in events: ${eventsError.message}`);
    const found = new Set(
      (events ?? []).map((e) => e.actor_user_id).filter((id): id is string => typeof id === "string")
    );
    if (found.size === 0) break;
    found.forEach((id) => allowed.add(id));
    remaining = remaining.filter((id) => !found.has(id));
    if ((events ?? []).length < EVENT_PAGE) break;
  }

  return loadUserNames([...allowed]);
}
