"use client";

/**
 * `/admin/testing-centers`: platform admins create, edit, disable and delete CBTF testing centers and
 * manage their staff. Writes go through the platform-admin RLS policies on `testing_centers` and
 * `testing_center_staff`. The server page loads the data; changes call `router.refresh()`.
 */
import { getUserFacingErrorMessage } from "@/lib/studentFacingErrorMessages";
import { CenterStaffManager } from "@/components/proctor/CenterStaffManager";
import {
  DeskSettingsForm,
  deskSettingsFromCenter,
  normalizedLocations,
  validateDeskSettings,
  type DeskSettings
} from "@/components/proctor/DeskSettingsForm";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { toaster } from "@/components/ui/toaster";
import { assertRowDeleted, assertRowsUpdated, RefusedWriteError } from "@/lib/cbtf/checkedWrites";
import type { StaffWithUser, TestingCenterRow } from "@/lib/cbtf/display";
import { DEFAULT_HID_CONFIG } from "@/lib/cbtf/schemas";
import { createClient } from "@/utils/supabase/client";
import { Badge, Box, Card, Flex, Grid, Heading, HStack, Input, Table, Text, VStack } from "@chakra-ui/react";
import { ExternalLink, Plus, Save, Trash2, Users, X } from "lucide-react";
import NextLink from "next/link";
import { useRouter } from "next/navigation";
import { useMemo, useState } from "react";

type Binding = {
  id?: number;
  name: string;
  slug: string;
  time_zone: string;
  prairietest_center_id: string;
  prairietest_base_url: string;
  prairietest_token_key: string;
  enabled: boolean;
};

type Draft = { binding: Binding; desk: DeskSettings };

const NEW_DRAFT: Draft = {
  binding: {
    name: "",
    slug: "",
    time_zone: "America/New_York",
    prairietest_center_id: "",
    prairietest_base_url: "https://us.prairietest.com",
    prairietest_token_key: "",
    enabled: true
  },
  desk: {
    check_in_lead_minutes: 30,
    allow_late_check_in: true,
    photo_idle_clear_seconds: 60,
    locations: [],
    hid: { ...DEFAULT_HID_CONFIG }
  }
};

function draftFromCenter(c: TestingCenterRow): Draft {
  return {
    binding: {
      id: c.id,
      name: c.name,
      slug: c.slug,
      time_zone: c.time_zone,
      prairietest_center_id: c.prairietest_center_id,
      prairietest_base_url: c.prairietest_base_url,
      prairietest_token_key: c.prairietest_token_key ?? "",
      enabled: c.enabled
    },
    desk: deskSettingsFromCenter(c)
  };
}

/** Mirrors the testing_centers CHECK constraints so errors show before the round trip. */
function validateBinding(b: Binding): string | null {
  if (!b.name.trim() || b.name.trim().length > 200) return "Name is required (max 200 characters)";
  if (!/^[a-z0-9]+(-[a-z0-9]+)*$/.test(b.slug) || b.slug.length > 64)
    return "Slug must be lowercase letters, digits and single hyphens (max 64)";
  if (!b.time_zone.trim()) return "Time zone is required";
  if (!b.prairietest_center_id.trim()) return "PrairieTest center ID is required";
  if (!/^https:\/\/[^\s/?#]+(\/[^\s?#]*)?$/.test(b.prairietest_base_url)) return "PrairieTest URL must be https://";
  if (b.prairietest_token_key && !/^[A-Z0-9_]{1,64}$/.test(b.prairietest_token_key))
    return "Token key must be uppercase letters, digits and underscores";
  return null;
}

export function TestingCentersManager({
  centers,
  staff,
  currentUserId
}: {
  centers: TestingCenterRow[];
  staff: StaffWithUser[];
  currentUserId: string;
}) {
  const router = useRouter();
  const [draft, setDraft] = useState<Draft | null>(null);
  const [saving, setSaving] = useState(false);
  const [staffCenterId, setStaffCenterId] = useState<number | null>(null);

  const staffByCenter = useMemo(() => {
    const m = new Map<number, StaffWithUser[]>();
    for (const s of staff) m.set(s.testing_center_id, [...(m.get(s.testing_center_id) ?? []), s]);
    return m;
  }, [staff]);

  const draftError = draft ? (validateBinding(draft.binding) ?? validateDeskSettings(draft.desk)) : null;

  /** A refused write gets its own message; anything else goes through the shared error mapper. */
  const writeFailed = (title: string, e: unknown) => {
    if (e instanceof RefusedWriteError) toaster.error({ title, description: e.message });
    else toaster.create({ title, description: getUserFacingErrorMessage(e), type: "error" });
  };

  const save = async () => {
    if (!draft || draftError) return;
    setSaving(true);
    const b = draft.binding;
    const row = {
      name: b.name.trim(),
      slug: b.slug,
      time_zone: b.time_zone.trim(),
      prairietest_center_id: b.prairietest_center_id.trim(),
      prairietest_base_url: b.prairietest_base_url.trim(),
      prairietest_token_key: b.prairietest_token_key.trim() || null,
      enabled: b.enabled,
      check_in_lead_minutes: draft.desk.check_in_lead_minutes,
      allow_late_check_in: draft.desk.allow_late_check_in,
      photo_idle_clear_seconds: draft.desk.photo_idle_clear_seconds,
      locations_config: normalizedLocations(draft.desk),
      hid_config: draft.desk.hid
    };
    try {
      const supabase = createClient();
      if (b.id) {
        const { data, error } = await supabase.from("testing_centers").update(row).eq("id", b.id).select("id");
        if (error) throw error;
        assertRowsUpdated(data);
      } else {
        const { error } = await supabase.from("testing_centers").insert(row);
        if (error) throw error;
      }
      toaster.create({ title: b.id ? "Testing center updated" : "Testing center created", type: "success" });
      setDraft(null);
      router.refresh();
    } catch (e) {
      writeFailed("Save failed", e);
    } finally {
      setSaving(false);
    }
  };

  const setEnabled = async (c: TestingCenterRow, enabled: boolean) => {
    try {
      const { data, error } = await createClient()
        .from("testing_centers")
        .update({ enabled })
        .eq("id", c.id)
        .select("id");
      if (error) throw error;
      assertRowsUpdated(data);
      toaster.create({ title: enabled ? "Testing center enabled" : "Testing center disabled", type: "success" });
      router.refresh();
    } catch (e) {
      writeFailed("Update failed", e);
    }
  };

  const remove = async (c: TestingCenterRow) => {
    if (!confirm(`Delete ${c.name}? Its staff assignments are removed too.`)) return;
    try {
      const supabase = createClient();
      const { data, error } = await supabase.from("testing_centers").delete().eq("id", c.id).select("id");
      if (error) {
        // proctor_check_in_events references the center ON DELETE RESTRICT: audit history is kept.
        if (error.code === "23503") {
          toaster.create({
            title: "This center has check-in history",
            description: "Audit records are kept, so it cannot be deleted. Disable it instead.",
            type: "error"
          });
          return;
        }
        throw error;
      }
      await assertRowDeleted(supabase, "testing_centers", c.id, data);
      toaster.create({ title: "Testing center deleted", type: "success" });
      router.refresh();
    } catch (e) {
      writeFailed("Delete failed", e);
    }
  };

  const bindingField = (
    label: string,
    key: keyof Omit<Binding, "id" | "enabled">,
    placeholder?: string,
    help?: string
  ) =>
    draft && (
      <Box>
        <Text fontSize="sm" fontWeight="medium" mb={1}>
          {label}
        </Text>
        <Input
          size="sm"
          aria-label={label}
          placeholder={placeholder}
          value={draft.binding[key]}
          onChange={(e) => setDraft((d) => (d ? { ...d, binding: { ...d.binding, [key]: e.target.value } } : d))}
        />
        {help && (
          <Text fontSize="xs" color="fg.muted" mt={1}>
            {help}
          </Text>
        )}
      </Box>
    );

  const staffCenter = centers.find((c) => c.id === staffCenterId) ?? null;

  return (
    <VStack align="stretch" gap={6}>
      <Flex justify="space-between" align="center" wrap="wrap" gap={3}>
        <VStack align="start" gap={1}>
          <Heading size="2xl">Testing Centers</Heading>
          <Text color="fg.muted">CBTF facilities, their PrairieTest binding, check-in desk settings and staff</Text>
        </VStack>
        <Button colorPalette="blue" onClick={() => setDraft(structuredClone(NEW_DRAFT))}>
          <Plus size={16} /> New testing center
        </Button>
      </Flex>

      {draft && (
        <Card.Root borderColor="blue.emphasized" borderWidth="1px">
          <Card.Header>
            <Card.Title>{draft.binding.id ? `Edit ${draft.binding.name}` : "New testing center"}</Card.Title>
          </Card.Header>
          <Card.Body>
            <VStack align="stretch" gap={4}>
              <Grid templateColumns={{ base: "1fr", md: "repeat(2, 1fr)" }} gap={3}>
                {bindingField("Name", "name", "Khoury CBTF — West Village H")}
                {bindingField("Slug", "slug", "wvh-cbtf")}
                {bindingField("Time zone", "time_zone", "America/New_York", "IANA name")}
                {bindingField("PrairieTest center ID", "prairietest_center_id", "12")}
                {bindingField("PrairieTest base URL", "prairietest_base_url", "https://us.prairietest.com")}
                {bindingField(
                  "PrairieTest token key (optional)",
                  "prairietest_token_key",
                  "WVH",
                  "Uses the PRAIRIETEST_API_TOKEN_<KEY> edge-function secret; blank uses PRAIRIETEST_API_TOKEN."
                )}
              </Grid>
              <Checkbox
                checked={draft.binding.enabled}
                onCheckedChange={(e) =>
                  setDraft((d) => (d ? { ...d, binding: { ...d.binding, enabled: e.checked === true } } : d))
                }
              >
                Enabled (proctors can open the check-in desk)
              </Checkbox>
              <DeskSettingsForm value={draft.desk} onChange={(desk) => setDraft((d) => (d ? { ...d, desk } : d))} />
              <HStack justify="flex-end" gap={2}>
                {draftError && (
                  <Text fontSize="sm" color="red.fg">
                    {draftError}
                  </Text>
                )}
                <Button variant="ghost" onClick={() => setDraft(null)}>
                  <X size={14} /> Cancel
                </Button>
                <Button colorPalette="blue" onClick={save} loading={saving} disabled={draftError !== null}>
                  <Save size={14} /> Save
                </Button>
              </HStack>
            </VStack>
          </Card.Body>
        </Card.Root>
      )}

      <Card.Root>
        <Card.Header>
          <Card.Title>Centers</Card.Title>
        </Card.Header>
        <Card.Body>
          {centers.length === 0 ? (
            <Box textAlign="center" py={8}>
              <Text color="fg.subtle">No testing centers yet.</Text>
            </Box>
          ) : (
            <Box overflowX="auto">
              <Table.Root>
                <Table.Header>
                  <Table.Row>
                    <Table.ColumnHeader>Name</Table.ColumnHeader>
                    <Table.ColumnHeader>PrairieTest</Table.ColumnHeader>
                    <Table.ColumnHeader>Staff</Table.ColumnHeader>
                    <Table.ColumnHeader>Status</Table.ColumnHeader>
                    <Table.ColumnHeader>Actions</Table.ColumnHeader>
                  </Table.Row>
                </Table.Header>
                <Table.Body>
                  {centers.map((c) => {
                    const centerStaff = staffByCenter.get(c.id) ?? [];
                    return (
                      <Table.Row key={c.id}>
                        <Table.Cell>
                          <Text fontWeight="medium">{c.name}</Text>
                          <Text fontSize="xs" color="fg.muted">
                            {c.slug} · {c.time_zone}
                          </Text>
                        </Table.Cell>
                        <Table.Cell>
                          <Text fontSize="sm" fontFamily="mono">
                            {c.prairietest_center_id}
                            {c.prairietest_token_key ? ` · key ${c.prairietest_token_key}` : ""}
                          </Text>
                          <Text fontSize="xs" color="fg.muted" truncate maxW="240px">
                            {c.prairietest_base_url}
                          </Text>
                        </Table.Cell>
                        <Table.Cell>
                          <Text fontSize="sm">
                            {centerStaff.filter((s) => s.role === "center_admin" && !s.disabled).length} admin ·{" "}
                            {centerStaff.filter((s) => s.role === "proctor" && !s.disabled).length} proctor
                          </Text>
                        </Table.Cell>
                        <Table.Cell>
                          <Badge
                            colorPalette={c.enabled ? "green" : "orange"}
                            variant={c.enabled ? "solid" : "outline"}
                          >
                            {c.enabled ? "Enabled" : "Disabled"}
                          </Badge>
                        </Table.Cell>
                        <Table.Cell>
                          <HStack gap={2} wrap="wrap">
                            <Button size="sm" variant="outline" onClick={() => setDraft(draftFromCenter(c))}>
                              Edit
                            </Button>
                            <Button
                              size="sm"
                              variant={staffCenterId === c.id ? "solid" : "outline"}
                              onClick={() => setStaffCenterId((id) => (id === c.id ? null : c.id))}
                            >
                              <Users size={14} /> Staff
                            </Button>
                            <Button size="sm" variant="outline" onClick={() => void setEnabled(c, !c.enabled)}>
                              {c.enabled ? "Disable" : "Enable"}
                            </Button>
                            <Button size="sm" variant="ghost" asChild>
                              <NextLink href={`/proctor/${c.id}`}>
                                Desk <ExternalLink size={12} />
                              </NextLink>
                            </Button>
                            <Button
                              size="sm"
                              variant="outline"
                              colorPalette="red"
                              aria-label={`Delete testing center ${c.name}`}
                              onClick={() => void remove(c)}
                            >
                              <Trash2 size={14} />
                            </Button>
                          </HStack>
                        </Table.Cell>
                      </Table.Row>
                    );
                  })}
                </Table.Body>
              </Table.Root>
            </Box>
          )}
        </Card.Body>
      </Card.Root>

      {staffCenter && (
        <Card.Root>
          <Card.Header>
            <Card.Title>Staff — {staffCenter.name}</Card.Title>
            <Text fontSize="sm" color="fg.muted">
              Look up existing Pawtograder users by exact email or NUID.
            </Text>
          </Card.Header>
          <Card.Body>
            <CenterStaffManager
              centerId={staffCenter.id}
              staff={staffByCenter.get(staffCenter.id) ?? []}
              currentUserId={currentUserId}
              isPlatformAdmin
              onChanged={() => router.refresh()}
            />
          </Card.Body>
        </Card.Root>
      )}
    </VStack>
  );
}
