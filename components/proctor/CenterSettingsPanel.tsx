"use client";

/**
 * `/proctor/[center_id]/settings`. Desk settings are saved with `update_testing_center_desk_settings`,
 * the only write a center admin has on `testing_centers`: it cannot touch the PrairieTest binding or
 * enable/disable the center (those are on /admin/testing-centers).
 */
import { getUserFacingErrorMessage } from "@/lib/studentFacingErrorMessages";
import { Button } from "@/components/ui/button";
import { toaster } from "@/components/ui/toaster";
import type { StaffWithUser, TestingCenterRow } from "@/lib/cbtf/display";
import { createClient } from "@/utils/supabase/client";
import { Badge, Card, Flex, Heading, Text, VStack } from "@chakra-ui/react";
import { Save } from "lucide-react";
import { useRouter } from "next/navigation";
import { useState } from "react";
import { ApiTokensManager } from "./ApiTokensManager";
import { CenterStaffManager } from "./CenterStaffManager";
import {
  DeskSettingsForm,
  deskSettingsFromCenter,
  normalizedLocations,
  validateDeskSettings
} from "./DeskSettingsForm";

export function CenterSettingsPanel({
  center,
  staff,
  currentUserId,
  isPlatformAdmin
}: {
  center: TestingCenterRow;
  staff: StaffWithUser[];
  currentUserId: string;
  isPlatformAdmin: boolean;
}) {
  const router = useRouter();
  const [settings, setSettings] = useState(() => deskSettingsFromCenter(center));
  const [saving, setSaving] = useState(false);
  const error = validateDeskSettings(settings);

  const save = async () => {
    if (error) return;
    setSaving(true);
    try {
      const { error: rpcError } = await createClient().rpc("update_testing_center_desk_settings", {
        p_testing_center_id: center.id,
        p_check_in_lead_minutes: settings.check_in_lead_minutes,
        p_allow_late_check_in: settings.allow_late_check_in,
        p_photo_idle_clear_seconds: settings.photo_idle_clear_seconds,
        p_locations_config: normalizedLocations(settings),
        p_hid_config: settings.hid
      });
      if (rpcError) throw rpcError;
      toaster.create({ title: "Desk settings saved", type: "success" });
      router.refresh();
    } catch (e) {
      toaster.create({
        title: "Could not save desk settings",
        description: getUserFacingErrorMessage(e),
        type: "error"
      });
    } finally {
      setSaving(false);
    }
  };

  return (
    <VStack align="stretch" gap={4} maxW="5xl" mx="auto">
      <Flex justify="space-between" align="center" wrap="wrap" gap={2}>
        <div>
          <Heading size="lg">{center.name} settings</Heading>
          <Text fontSize="sm" color="fg.muted">
            PrairieTest center {center.prairietest_center_id} · {center.time_zone}
          </Text>
        </div>
        {!center.enabled && <Badge colorPalette="orange">Disabled</Badge>}
      </Flex>

      <Card.Root>
        <Card.Header>
          <Card.Title>Staff</Card.Title>
          <Text fontSize="sm" color="fg.muted">
            {isPlatformAdmin
              ? "Add proctors and center admins."
              : "Add, disable or remove proctors. Center admins are managed by a platform admin."}
          </Text>
        </Card.Header>
        <Card.Body>
          <CenterStaffManager
            centerId={center.id}
            staff={staff}
            currentUserId={currentUserId}
            isPlatformAdmin={isPlatformAdmin}
            onChanged={() => router.refresh()}
          />
        </Card.Body>
      </Card.Root>

      <Card.Root>
        <Card.Header>
          <Card.Title>Desk settings</Card.Title>
        </Card.Header>
        <Card.Body>
          <DeskSettingsForm value={settings} onChange={setSettings} />
          <Flex justify="flex-end" align="center" gap={3} mt={4}>
            {error && (
              <Text fontSize="sm" color="red.fg">
                {error}
              </Text>
            )}
            <Button colorPalette="blue" onClick={save} loading={saving} disabled={error !== null}>
              <Save size={14} /> Save settings
            </Button>
          </Flex>
        </Card.Body>
      </Card.Root>

      <Card.Root>
        <Card.Header>
          <Card.Title>PrairieTest API tokens</Card.Title>
          <Text fontSize="sm" color="fg.muted">
            PrairieTest&apos;s check-in screen uses a token to turn a card swipe into the student&apos;s email and NUID.
            Every lookup is logged.
          </Text>
        </Card.Header>
        <Card.Body>
          <ApiTokensManager centerId={center.id} timeZone={center.time_zone} />
        </Card.Body>
      </Card.Root>
    </VStack>
  );
}
