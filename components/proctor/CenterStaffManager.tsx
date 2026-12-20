"use client";

/**
 * Staff of one testing center: find an existing Pawtograder user by exact email or NUID
 * (proctor-staff-lookup), add them, change role, disable, or remove.
 *
 * Writes go straight to `testing_center_staff` and RLS decides: a platform admin may do anything; a
 * center admin may manage only `proctor` rows of their center and never their own row. The UI hides
 * what RLS would refuse. The list is loaded by the server page; `onChanged` re-renders it.
 */
import { getUserFacingErrorMessage } from "@/lib/studentFacingErrorMessages";
import { Button } from "@/components/ui/button";
import { toaster } from "@/components/ui/toaster";
import { assertRowDeleted, assertRowsUpdated, RefusedWriteError } from "@/lib/cbtf/checkedWrites";
import { ROLE_LABELS, type StaffWithUser, type TestingCenterStaffRole } from "@/lib/cbtf/display";
import { proctorStaffLookup } from "@/lib/edgeFunctions";
import type { ProctorStaffLookupResponse } from "@/supabase/functions/_shared/FunctionTypes";
import { createClient } from "@/utils/supabase/client";
import { Badge, Box, Flex, HStack, Input, NativeSelect, Table, Text, VStack } from "@chakra-ui/react";
import { Search, Trash2, UserPlus } from "lucide-react";
import { useState } from "react";

export function CenterStaffManager({
  centerId,
  staff,
  currentUserId,
  isPlatformAdmin,
  onChanged
}: {
  centerId: number;
  staff: StaffWithUser[];
  currentUserId: string;
  isPlatformAdmin: boolean;
  onChanged: () => void;
}) {
  const [query, setQuery] = useState("");
  const [searching, setSearching] = useState(false);
  const [found, setFound] = useState<ProctorStaffLookupResponse | null>(null);
  const [notFound, setNotFound] = useState(false);
  const [newRole, setNewRole] = useState<TestingCenterStaffRole>("proctor");
  const [busyId, setBusyId] = useState<number | "add" | null>(null);

  const canEdit = (s: StaffWithUser) => isPlatformAdmin || (s.role === "proctor" && s.user_id !== currentUserId);

  const fail = (title: string, e: unknown) => {
    if (e instanceof RefusedWriteError) toaster.error({ title, description: e.message });
    else toaster.create({ title, description: getUserFacingErrorMessage(e), type: "error" });
  };

  const search = async () => {
    const q = query.trim();
    if (!q) return;
    setSearching(true);
    setFound(null);
    setNotFound(false);
    try {
      const res = await proctorStaffLookup({ testing_center_id: centerId, query: q }, createClient());
      if (res.user) setFound(res);
      else setNotFound(true);
    } catch (e) {
      fail("Lookup failed", e);
    } finally {
      setSearching(false);
    }
  };

  const add = async () => {
    if (!found?.user) return;
    if (!isPlatformAdmin && found.user.user_id === currentUserId) {
      toaster.create({ title: "You cannot change your own assignment", type: "warning" });
      return;
    }
    setBusyId("add");
    try {
      const { error } = await createClient()
        .from("testing_center_staff")
        .insert({
          testing_center_id: centerId,
          user_id: found.user.user_id,
          role: isPlatformAdmin ? newRole : "proctor"
        });
      if (error) throw error;
      toaster.create({ title: "Staff member added", type: "success" });
      setFound(null);
      setQuery("");
      onChanged();
    } catch (e) {
      fail("Could not add staff member", e);
    } finally {
      setBusyId(null);
    }
  };

  const update = async (s: StaffWithUser, patch: { role?: TestingCenterStaffRole; disabled?: boolean }) => {
    setBusyId(s.id);
    try {
      const { data, error } = await createClient()
        .from("testing_center_staff")
        .update(patch)
        .eq("id", s.id)
        .select("id");
      if (error) throw error;
      assertRowsUpdated(data);
      toaster.create({ title: "Staff member updated", type: "success" });
      onChanged();
    } catch (e) {
      fail("Could not update staff member", e);
    } finally {
      setBusyId(null);
    }
  };

  const remove = async (s: StaffWithUser) => {
    if (!confirm(`Remove ${s.name ?? s.email ?? "this user"} from this testing center?`)) return;
    setBusyId(s.id);
    try {
      const supabase = createClient();
      const { data, error } = await supabase.from("testing_center_staff").delete().eq("id", s.id).select("id");
      if (error) throw error;
      await assertRowDeleted(supabase, "testing_center_staff", s.id, data);
      toaster.create({ title: "Staff member removed", type: "success" });
      onChanged();
    } catch (e) {
      fail("Could not remove staff member", e);
    } finally {
      setBusyId(null);
    }
  };

  return (
    <VStack align="stretch" gap={3}>
      <form
        onSubmit={(e) => {
          e.preventDefault();
          void search();
        }}
      >
        <HStack gap={2}>
          <Input
            size="sm"
            aria-label="Exact email or NUID"
            placeholder="Exact email or NUID of an existing Pawtograder user"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            autoComplete="off"
          />
          <Button size="sm" type="submit" loading={searching} disabled={!query.trim()}>
            <Search size={14} /> Find
          </Button>
        </HStack>
      </form>
      {notFound && (
        <Text fontSize="sm" color="fg.muted">
          No Pawtograder account matches. They must sign in to Pawtograder once before they can be added.
        </Text>
      )}
      {found?.user && (
        <Flex
          gap={2}
          align="center"
          wrap="wrap"
          borderWidth="1px"
          borderColor="blue.emphasized"
          rounded="md"
          p={2}
          justify="space-between"
        >
          <Box>
            <Text fontWeight="medium">{found.user.name ?? "(no name)"}</Text>
            <Text fontSize="xs" color="fg.muted">
              {found.user.email ?? ""}
            </Text>
          </Box>
          {found.assignment ? (
            <Badge>
              Already {ROLE_LABELS[found.assignment.role]}
              {found.assignment.disabled ? " (disabled)" : ""}
            </Badge>
          ) : (
            <HStack gap={2}>
              {isPlatformAdmin && (
                <NativeSelect.Root size="sm" width="auto">
                  <NativeSelect.Field
                    aria-label="Role for new staff member"
                    value={newRole}
                    onChange={(e) => setNewRole(e.target.value as TestingCenterStaffRole)}
                  >
                    <option value="proctor">Proctor</option>
                    <option value="center_admin">Center admin</option>
                  </NativeSelect.Field>
                  <NativeSelect.Indicator />
                </NativeSelect.Root>
              )}
              <Button size="sm" colorPalette="blue" onClick={add} loading={busyId === "add"}>
                <UserPlus size={14} /> Add {isPlatformAdmin ? "" : "as proctor"}
              </Button>
            </HStack>
          )}
        </Flex>
      )}

      {staff.length === 0 ? (
        <Text fontSize="sm" color="fg.muted">
          No staff assigned yet.
        </Text>
      ) : (
        <Box overflowX="auto">
          <Table.Root size="sm">
            <Table.Header>
              <Table.Row>
                <Table.ColumnHeader>Name</Table.ColumnHeader>
                <Table.ColumnHeader>Role</Table.ColumnHeader>
                <Table.ColumnHeader>Status</Table.ColumnHeader>
                <Table.ColumnHeader>Actions</Table.ColumnHeader>
              </Table.Row>
            </Table.Header>
            <Table.Body>
              {staff.map((s) => {
                const editable = canEdit(s);
                return (
                  <Table.Row key={s.id}>
                    <Table.Cell>
                      <Text fontWeight="medium">
                        {s.name ?? "(no name)"}
                        {s.user_id === currentUserId ? " (you)" : ""}
                      </Text>
                      <Text fontSize="xs" color="fg.muted">
                        {s.email ?? ""}
                      </Text>
                    </Table.Cell>
                    <Table.Cell>
                      {isPlatformAdmin ? (
                        <NativeSelect.Root size="xs" width="auto" disabled={busyId === s.id}>
                          <NativeSelect.Field
                            aria-label={`Role for ${s.name ?? s.email ?? "staff member"}`}
                            value={s.role}
                            onChange={(e) => void update(s, { role: e.target.value as TestingCenterStaffRole })}
                          >
                            <option value="proctor">Proctor</option>
                            <option value="center_admin">Center admin</option>
                          </NativeSelect.Field>
                          <NativeSelect.Indicator />
                        </NativeSelect.Root>
                      ) : (
                        <Badge variant="subtle">{ROLE_LABELS[s.role]}</Badge>
                      )}
                    </Table.Cell>
                    <Table.Cell>
                      <Badge colorPalette={s.disabled ? "orange" : "green"}>{s.disabled ? "Disabled" : "Active"}</Badge>
                    </Table.Cell>
                    <Table.Cell>
                      {editable ? (
                        <HStack gap={2}>
                          <Button
                            size="xs"
                            variant="outline"
                            loading={busyId === s.id}
                            onClick={() => void update(s, { disabled: !s.disabled })}
                          >
                            {s.disabled ? "Enable" : "Disable"}
                          </Button>
                          <Button
                            size="xs"
                            variant="outline"
                            colorPalette="red"
                            aria-label={`Remove ${s.name ?? s.email ?? "staff member"}`}
                            disabled={busyId === s.id}
                            onClick={() => void remove(s)}
                          >
                            <Trash2 size={14} />
                          </Button>
                        </HStack>
                      ) : (
                        <Text fontSize="xs" color="fg.subtle">
                          Platform admin only
                        </Text>
                      )}
                    </Table.Cell>
                  </Table.Row>
                );
              })}
            </Table.Body>
          </Table.Root>
        </Box>
      )}
    </VStack>
  );
}
