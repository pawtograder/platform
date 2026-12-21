import { CenterAuditLog } from "@/components/proctor/CenterAuditLog";
import { canManageCenter, loadStaffNames, loadUserNames, requireCenterAccess } from "@/lib/cbtf/proctorAccess";

export const dynamic = "force-dynamic";

export const metadata = { title: "Audit log" };

export default async function ProctorAuditPage({ params }: { params: Promise<{ center_id: string }> }) {
  const { center_id } = await params;
  const { supabase, entry } = await requireCenterAccess(center_id, `/proctor/${center_id}/audit`);
  // Names for the "Proctor" column: current staff plus anyone who acted recently (a platform admin,
  // or removed staff). Access was checked above, so the service-role name lookup is scoped. Names
  // only: no colleague emails or NUIDs reach this page. Rows whose actor account was deleted carry
  // `actor_name_snapshot` instead.
  const [staffNames, recentActors] = await Promise.all([
    loadStaffNames([entry.center.id]),
    supabase
      .from("proctor_check_in_events")
      .select("actor_user_id")
      .eq("testing_center_id", entry.center.id)
      .not("actor_user_id", "is", null)
      .order("created_at", { ascending: false })
      .limit(1000)
  ]);
  const actorNames = {
    ...(await loadUserNames((recentActors.data ?? []).map((r) => r.actor_user_id))),
    ...staffNames
  };
  return (
    <CenterAuditLog
      centerId={entry.center.id}
      centerName={entry.center.name}
      timeZone={entry.center.time_zone}
      actorNames={actorNames}
      fullHistory={canManageCenter(entry.role)}
    />
  );
}
