import { TestingCentersManager } from "@/components/admin/TestingCentersManager";
import { loadStaffWithNames } from "@/lib/cbtf/proctorAccess";
import { createClient } from "@/utils/supabase/server";
import { redirect } from "next/navigation";

export const dynamic = "force-dynamic";

export const metadata = { title: "Testing Centers" };

/** Platform admin CRUD for CBTF testing centers and their staff. */
export default async function TestingCentersPage() {
  const supabase = await createClient();
  const {
    data: { user }
  } = await supabase.auth.getUser();
  if (!user) redirect("/sign-in?redirect=/admin/testing-centers");
  // The layout checks too, but layouts and pages render in parallel; check before the service-role
  // staff lookup below.
  const { data: isAdmin } = await supabase.rpc("authorize_for_admin", {});
  if (isAdmin !== true) redirect("/course");

  const { data: centers, error } = await supabase.from("testing_centers").select("*").order("name");
  if (error) throw new Error(`Failed to load testing centers: ${error.message}`);
  const staff = await loadStaffWithNames((centers ?? []).map((c) => c.id));

  return <TestingCentersManager centers={centers ?? []} staff={staff} currentUserId={user.id} />;
}
