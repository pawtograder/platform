import { CenterSettingsPanel } from "@/components/proctor/CenterSettingsPanel";
import { canManageCenter, loadStaffWithNames, requireCenterAccess } from "@/lib/cbtf/proctorAccess";
import { Card, Heading, Text } from "@chakra-ui/react";

export const dynamic = "force-dynamic";

export const metadata = { title: "Center settings" };

/** Center admins and platform admins: proctor staff and desk / room / card-reader settings. */
export default async function ProctorSettingsPage({ params }: { params: Promise<{ center_id: string }> }) {
  const { center_id } = await params;
  const { user, access, entry } = await requireCenterAccess(center_id, `/proctor/${center_id}/settings`);
  if (!canManageCenter(entry.role)) {
    return (
      <Card.Root maxW="xl" mx="auto" mt={8}>
        <Card.Body>
          <Heading size="md">Center admins only</Heading>
          <Text color="fg.muted" mt={2}>
            Only center admins and platform admins can change {entry.center.name}&apos;s settings or staff.
          </Text>
        </Card.Body>
      </Card.Root>
    );
  }
  const staff = await loadStaffWithNames([entry.center.id]);
  return (
    <CenterSettingsPanel
      center={entry.center}
      staff={staff}
      currentUserId={user.id}
      isPlatformAdmin={access.isPlatformAdmin}
    />
  );
}
