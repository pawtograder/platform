import { CenterAuditLog } from "@/components/proctor/CenterAuditLog";
import { loadStaffWithNames, loadUserNames, requireCenterAccess } from "@/lib/cbtf/proctorAccess";

export const dynamic = "force-dynamic";

export const metadata = { title: "Audit log" };

export default async function ProctorAuditPage({ params }: { params: Promise<{ center_id: string }> }) {
  const { center_id } = await params;
  const { supabase, entry } = await requireCenterAccess(center_id, `/proctor/${center_id}/audit`);
  // Names for the "Proctor" column: current staff plus anyone who acted recently (a platform admin,
  // or removed staff). Access was checked above, so the service-role name lookup is scoped.
  const [staff, recentActors] = await Promise.all([
    loadStaffWithNames([entry.center.id]),
    supabase
      .from("proctor_check_in_events")
      .select("actor_user_id")
      .eq("testing_center_id", entry.center.id)
      .order("created_at", { ascending: false })
      .limit(1000)
  ]);
  const actorNames = {
    ...(await loadUserNames((recentActors.data ?? []).map((r) => r.actor_user_id))),
    ...Object.fromEntries(staff.map((s) => [s.user_id, s.name ?? s.email ?? "Unknown"]))
  };
  return (
    <CenterAuditLog
      centerId={entry.center.id}
      centerName={entry.center.name}
      timeZone={entry.center.time_zone}
      actorNames={actorNames}
    />
  );
}
