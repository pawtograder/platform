import { ProctorCheckInDesk } from "@/components/proctor/ProctorCheckInDesk";
import { CHECK_IN_EVENT_COLUMNS, startOfTodayInZone, type CheckInEventListRow } from "@/lib/cbtf/display";
import { loadUserNames, requireCenterAccess } from "@/lib/cbtf/proctorAccess";
import { Card, Heading, Text } from "@chakra-ui/react";

export const dynamic = "force-dynamic";

export const metadata = { title: "Desk" };

export default async function ProctorDeskPage({ params }: { params: Promise<{ center_id: string }> }) {
  const { center_id } = await params;
  const { supabase, user, entry } = await requireCenterAccess(center_id, `/proctor/${center_id}`);
  const center = entry.center;

  if (!center.enabled) {
    return (
      <Card.Root maxW="xl" mx="auto" mt={8}>
        <Card.Body>
          <Heading size="md">{center.name} is disabled</Heading>
          <Text color="fg.muted" mt={2}>
            A platform admin must enable this testing center before its check-in desk can be used.
          </Text>
        </Card.Body>
      </Card.Root>
    );
  }

  const { data, error } = await supabase
    .from("proctor_check_in_events")
    .select(CHECK_IN_EVENT_COLUMNS)
    .eq("testing_center_id", center.id)
    .in("action", ["check_in", "undo_check_in"])
    .gte("created_at", startOfTodayInZone(center.time_zone))
    .order("created_at", { ascending: false })
    .limit(50);
  if (error) throw new Error(`Failed to load today's check-ins: ${error.message}`);
  const initialEvents = (data ?? []) as CheckInEventListRow[];
  const actorNames = await loadUserNames(initialEvents.map((e) => e.actor_user_id));

  return (
    <ProctorCheckInDesk
      center={center}
      initialEvents={initialEvents}
      initialActorNames={actorNames}
      currentUserId={user.id}
    />
  );
}
