"use client";

import { Button } from "@/components/ui/button";
import { InputGroup } from "@/components/ui/input-group";
import NextLink from "next/link";
import { groupCapabilities } from "./capabilityCatalog";
import { CapabilitySwitches } from "./CapabilitySwitches";
import { StaffRolesGuide, useStaffRolesGuide } from "./StaffRolesGuide";
import { useAnnouncer } from "@/components/ui/live-announcer";
import { toaster } from "@/components/ui/toaster";
import { useCapabilityOnceLoaded } from "@/hooks/useClassProfiles";
import {
  capabilityLabel,
  deleteRoleDialogCopy,
  editableRoles,
  ROLE_CHANGE_REFUSED_MESSAGE,
  roleChangeErrorMessage,
  roleDisplayName,
  type RoleMembershipCounts
} from "@/lib/classRoles";
import { useCourseController } from "@/hooks/useCourseController";
import { useIsTableControllerReady, useTableControllerTableValues } from "@/lib/TableController";
import { createClient } from "@/utils/supabase/client";
import {
  Box,
  Container,
  Field,
  Heading,
  HStack,
  Input,
  Link,
  NativeSelect,
  Skeleton,
  Flex,
  Table,
  Text,
  VStack
} from "@chakra-ui/react";
import { useParams, usePathname, useRouter, useSearchParams } from "next/navigation";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { FiEdit2, FiHelpCircle, FiPlus, FiSearch, FiTrash2, FiUsers } from "react-icons/fi";
import { CreateRoleDialog, DeleteRoleDialog, RenameRoleDialog, type NewRole } from "./roleDialogs";
import { heldKey, type ClassRole } from "./roleTypes";

type OpenDialog = { kind: "create" } | { kind: "rename"; role: ClassRole } | { kind: "delete"; role: ClassRole };

function showRefused(description: string) {
  // A refusal is an answer, not a bug: no "Report this" action.
  toaster.error({ title: "Not saved", description, meta: { reportable: false } });
}

function membershipCountsForRole(
  enrollments: { classRoleId: number; disabled: boolean }[],
  roleId: number
): RoleMembershipCounts {
  let active = 0;
  let disabled = 0;
  for (const row of enrollments) {
    if (row.classRoleId !== roleId) continue;
    if (row.disabled) disabled += 1;
    else active += 1;
  }
  return { active, disabled };
}

export default function StaffRolesWorkspace() {
  const pathname = usePathname();
  const router = useRouter();
  const search = useSearchParams();
  const [editing, setEditing] = useState(false);
  const [editRoleId, setEditRoleId] = useState<string>("");
  const { course_id } = useParams();
  const classId = Number.parseInt(course_id as string, 10);
  const canManageRoles = useCapabilityOnceLoaded("manage_roles");
  const controller = useCourseController();
  const roleRows = useTableControllerTableValues(controller.classRoles);
  const capabilityRows = useTableControllerTableValues(controller.capabilities);
  const heldRows = useTableControllerTableValues(controller.roleCapabilities);
  const enrollments = useTableControllerTableValues(controller.userRolesWithProfiles);
  const rolesReady = useIsTableControllerReady(controller.classRoles);
  const capabilitiesReady = useIsTableControllerReady(controller.capabilities);
  const heldReady = useIsTableControllerReady(controller.roleCapabilities);
  const peopleReady = useIsTableControllerReady(controller.userRolesWithProfiles);
  const [loadError, setLoadError] = useState<string>();
  useEffect(() => {
    let active = true;
    Promise.all([
      controller.classRoles.readyPromise,
      controller.capabilities.readyPromise,
      controller.roleCapabilities.readyPromise,
      controller.userRolesWithProfiles.readyPromise
    ]).catch((error) => {
      if (active) setLoadError(error?.message ?? String(error));
    });
    return () => {
      active = false;
    };
  }, [controller]);
  const data = useMemo(
    () =>
      rolesReady && capabilitiesReady && heldReady && peopleReady
        ? {
            roles: roleRows,
            capabilities: [...capabilityRows].sort((a, b) => a.name.localeCompare(b.name)),
            held: new Set(heldRows.map((row) => heldKey(row.role_id, row.capability))),
            graders: enrollments
              .filter((row) => row.role === "grader" && !row.disabled)
              .map((row) => ({
                userRoleId: row.id,
                classRoleId: row.class_role_id!,
                name: row.profiles?.name ?? "Unnamed grader"
              }))
              .sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true })),
            roleEnrollments: enrollments
              .filter((row) => row.class_role_id != null)
              .map((row) => ({
                classRoleId: row.class_role_id!,
                disabled: row.disabled
              }))
          }
        : undefined,
    [rolesReady, capabilitiesReady, heldReady, peopleReady, roleRows, capabilityRows, heldRows, enrollments]
  );
  const announce = useAnnouncer();
  const mountedRef = useRef(true);
  const [saving, setSaving] = useState<Set<string>>(new Set());
  // Keep a saved value on screen until a fetch of that key succeeds or the controller shows it.
  const [pendingHeld, setPendingHeld] = useState<Map<string, boolean>>(new Map());
  const [movingUserRoleIds, setMovingUserRoleIds] = useState<Set<number>>(new Set());
  const [pendingMoves, setPendingMoves] = useState<Map<number, number>>(new Map());
  const [dialog, setDialog] = useState<OpenDialog | undefined>();
  const [guideOpen, setGuideOpen] = useStaffRolesGuide();
  const [nameQuery, setNameQuery] = useState("");
  // Someone just moved stays in view until the filter or search changes, so they don't vanish mid-edit.
  const [justMoved, setJustMoved] = useState<number | undefined>();

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    setPendingHeld((prev) => {
      const next = new Map(prev);
      for (const [key, value] of prev) {
        if (!saving.has(key) && data?.held.has(key) === value) next.delete(key);
      }
      return next.size === prev.size ? prev : next;
    });
    setPendingMoves((prev) => {
      const next = new Map(prev);
      for (const [id, roleId] of prev) {
        if (!movingUserRoleIds.has(id) && data?.graders.some((g) => g.userRoleId === id && g.classRoleId === roleId)) {
          next.delete(id);
        }
      }
      return next.size === prev.size ? prev : next;
    });
  }, [data, saving, movingUserRoleIds]);

  // Returns whether the fetch succeeded. When it did, the controller holds the database's current
  // value, which may differ from this page's write if another instructor changed it since.
  const refresh = useCallback(
    async (table: "classRoles" | "roleCapabilities" | "userRolesWithProfiles", key: number | string) => {
      // Broadcasts usually apply the change first. Fetch only this key if a note was missed.
      try {
        if (table === "roleCapabilities") await controller.roleCapabilities.invalidate(String(key));
        else await controller[table].invalidate(Number(key));
        return true;
      } catch {
        toaster.error({ title: "Staff roles could not be refreshed", description: "Reload the page to try again." });
        return false;
      }
    },
    [controller]
  );

  const roles = useMemo(() => editableRoles(data?.roles ?? []), [data]);
  const groups = useMemo(() => groupCapabilities(data?.capabilities ?? []), [data]);
  const selectedRole = roles.find((role) => String(role.id) === search.get("role")) ?? roles[0];
  const editRole = roles.find((role) => String(role.id) === editRoleId);
  const base = `/course/${classId}/manage/course/roles`;
  const view = pathname.endsWith("/capabilities") ? "capabilities" : pathname.endsWith("/staff") ? "staff" : "edit";
  // What a new role starts with: the insert trigger copies the default grader role's capabilities.
  const graderCapabilities = useMemo(() => {
    const grader = roles.find((role) => role.default_for === "grader");
    return new Set(
      grader
        ? (data?.capabilities ?? []).map((cap) => cap.name).filter((name) => data?.held.has(heldKey(grader.id, name)))
        : []
    );
  }, [roles, data]);

  const toggleCapability = useCallback(
    async (role: ClassRole, capability: string, turnOn: boolean) => {
      const key = heldKey(role.id, capability);
      const roleName = roleDisplayName(role);
      setSaving((prev) => new Set(prev).add(key));
      setPendingHeld((prev) => new Map(prev).set(key, turnOn));

      const supabase = createClient();
      // Ask for changed rows so a policy refusal with no error is still detected.
      const { data: written, error } = turnOn
        ? await supabase.from("role_capabilities").insert({ role_id: role.id, capability }).select("role_id")
        : await supabase
            .from("role_capabilities")
            .delete()
            .eq("role_id", role.id)
            .eq("capability", capability)
            .select("role_id");

      if (!mountedRef.current) {
        return;
      }

      const fetched = await refresh("roleCapabilities", JSON.stringify([role.id, capability]));

      // This request controls when the cell becomes usable again.
      setSaving((prev) => {
        const next = new Set(prev);
        next.delete(key);
        return next;
      });

      if (fetched || error || !written || written.length === 0) {
        setPendingHeld((prev) => {
          const next = new Map(prev);
          next.delete(key);
          return next;
        });
      }
      if (error || !written || written.length === 0) {
        const message = error ? roleChangeErrorMessage(error) : ROLE_CHANGE_REFUSED_MESSAGE;
        showRefused(message);
        announce(`${roleName}, ${capabilityLabel(capability)}: not saved. ${message}`, { priority: "assertive" });
        // The page may be out of date (another instructor changed the same role).
        return;
      }
      announce(`${roleName}: ${capabilityLabel(capability)} turned ${turnOn ? "on" : "off"}. Saved.`);
    },
    [announce, refresh]
  );

  const createRole = useCallback(
    async ({ name, capabilities, userRoleIds }: NewRole) => {
      const supabase = createClient();
      const { data: written, error } = await supabase
        .from("class_roles")
        .insert({ class_id: classId, name })
        .select("id")
        .single();
      if (error) return roleChangeErrorMessage(error);
      const roleId = written!.id;
      // The insert trigger copied the Grader role's capabilities as they are now, which may differ
      // from what this page loaded, so compare against what the new role actually holds. Ask for
      // changed rows so a policy refusal is still detected.
      const { data: copied, error: copiedError } = await supabase
        .from("role_capabilities")
        .select("capability")
        .eq("role_id", roleId);
      const held = new Set((copied ?? []).map((row) => row.capability));
      const turnOn = [...capabilities].filter((capability) => !held.has(capability));
      const turnOff = [...held].filter((capability) => !capabilities.has(capability));
      const problems: string[] = [];
      const [added, removed] = await Promise.all([
        turnOn.length
          ? supabase
              .from("role_capabilities")
              .insert(turnOn.map((capability) => ({ role_id: roleId, capability })))
              .select("capability")
          : undefined,
        turnOff.length
          ? supabase
              .from("role_capabilities")
              .delete()
              .eq("role_id", roleId)
              .in("capability", turnOff)
              .select("capability")
          : undefined
      ]);
      const capabilitiesSaved =
        !copiedError &&
        !(added && (added.error || (added.data?.length ?? 0) < turnOn.length)) &&
        !(removed && (removed.error || (removed.data?.length ?? 0) < turnOff.length));
      if (!capabilitiesSaved) problems.push("Some capability changes were not saved.");
      // Move staff only once the role holds exactly what was chosen, so nobody gets a capability the
      // instructor turned off.
      const moved =
        capabilitiesSaved && userRoleIds.length
          ? await supabase.from("user_roles").update({ class_role_id: roleId }).in("id", userRoleIds).select("id")
          : undefined;
      const movedCount = moved?.data?.length ?? 0;
      if (userRoleIds.length && movedCount < userRoleIds.length) {
        problems.push(
          capabilitiesSaved ? "Some staff members were not moved to this role." : "No staff members were moved."
        );
      }
      // One fetch per table, so a network failure shows one toast.
      try {
        await Promise.all([
          controller.classRoles.invalidate(roleId),
          controller.roleCapabilities.refetchByIds(capabilityRows.map((cap) => JSON.stringify([roleId, cap.name]))),
          userRoleIds.length ? controller.userRolesWithProfiles.refetchByIds(userRoleIds) : undefined
        ]);
      } catch {
        toaster.error({ title: "Staff roles could not be refreshed", description: "Reload the page to try again." });
      }
      if (!mountedRef.current) return undefined;
      router.push(`${base}/capabilities?role=${roleId}`);
      if (problems.length) {
        toaster.warning({
          title: `${name} created`,
          description: `${problems.join(" ")} Review the role on this page.`,
          meta: { reportable: false }
        });
      } else {
        toaster.success({
          title: `${name} created`,
          description:
            movedCount === 0
              ? "No staff members are on this role yet."
              : movedCount === 1
                ? "1 staff member was moved to this role."
                : `${movedCount} staff members were moved to this role.`
        });
      }
      announce(`${name} created.`);
      return undefined;
    },
    [classId, capabilityRows, controller, router, base, announce]
  );

  const renameRole = useCallback(
    async (role: ClassRole, name: string) => {
      const { data: written, error } = await createClient()
        .from("class_roles")
        .update({ name })
        .eq("id", role.id)
        .select("id");
      if (error) return roleChangeErrorMessage(error);
      if (!written || written.length === 0) return ROLE_CHANGE_REFUSED_MESSAGE;
      await refresh("classRoles", role.id);
      if (!mountedRef.current) return undefined;
      toaster.success({ title: `Renamed to ${name}` });
      return undefined;
    },
    [refresh]
  );

  const deleteRole = useCallback(
    async (role: ClassRole) => {
      const { data: written, error } = await createClient().from("class_roles").delete().eq("id", role.id).select("id");
      if (mountedRef.current) {
        if (error || !written || written.length === 0) {
          showRefused(error ? roleChangeErrorMessage(error) : ROLE_CHANGE_REFUSED_MESSAGE);
        } else {
          toaster.success({ title: `${role.name} deleted` });
        }
      }
      await refresh("classRoles", role.id);
    },
    [refresh]
  );

  const moveGrader = useCallback(
    async (userRoleId: number, graderName: string, classRoleId: number) => {
      const target = roles.find((role) => role.id === classRoleId);
      if (!target) return;
      setMovingUserRoleIds((prev) => new Set(prev).add(userRoleId));
      setPendingMoves((prev) => new Map(prev).set(userRoleId, classRoleId));
      // Changing class_role_id still requires an instructor in the database.
      // Only instructors currently hold manage_roles, which gates this page.
      const { data: written, error } = await createClient()
        .from("user_roles")
        .update({ class_role_id: classRoleId })
        .eq("id", userRoleId)
        .select("id");
      if (!mountedRef.current) {
        return;
      }
      const fetched = await refresh("userRolesWithProfiles", userRoleId);
      const writeOk = !error && written && written.length > 0;
      if (!writeOk) {
        const message = error ? roleChangeErrorMessage(error) : ROLE_CHANGE_REFUSED_MESSAGE;
        showRefused(message);
        announce(`${graderName}'s role was not changed. ${message}`, { priority: "assertive" });
      } else {
        toaster.success({ title: `${graderName} was moved to ${roleDisplayName(target)}` });
        announce(`${graderName} is now on ${roleDisplayName(target)}. Saved.`);
      }
      // Keep the saved selection until the controller confirms it.
      setMovingUserRoleIds((prev) => {
        const next = new Set(prev);
        next.delete(userRoleId);
        return next;
      });
      if (fetched || !writeOk) {
        setPendingMoves((prev) => {
          const next = new Map(prev);
          next.delete(userRoleId);
          return next;
        });
      }
    },
    [announce, refresh, roles]
  );

  if (canManageRoles === undefined || (!data && !loadError)) {
    return (
      <Container maxW="container.xl" py={4} aria-busy="true">
        <Heading size="lg" mb={4}>
          Staff &amp; Roles
        </Heading>
        <Skeleton height="200px" />
      </Container>
    );
  }

  if (!canManageRoles) {
    return (
      <Container maxW="container.xl" py={4}>
        <Heading size="lg" mb={2}>
          Staff &amp; Roles
        </Heading>
        <Text>Only instructors can manage staff roles. Contact your instructor if your access needs to change.</Text>
      </Container>
    );
  }

  if (!data) {
    return (
      <Container maxW="container.xl" py={4}>
        <Heading size="lg" mb={2}>
          Staff &amp; Roles
        </Heading>
        <Text role="alert" mb={3}>
          The roles for this class could not be loaded: {loadError}
        </Text>
        <Button onClick={() => window.location.reload()}>Try again</Button>
      </Container>
    );
  }

  const roleName = (roleId: number) => {
    const role = roles.find((r) => r.id === roleId);
    return role ? roleDisplayName(role) : "";
  };
  const roleParam = view === "staff" ? search.get("role") : null;
  // A role id that is gone (deleted, or an old link) falls back to all roles, as the select shows.
  const staffFilter = roleParam && roles.some((role) => String(role.id) === roleParam) ? roleParam : "all";
  const q = nameQuery.trim().toLowerCase();
  const shownGraders = data.graders.filter(
    (grader) =>
      grader.userRoleId === justMoved ||
      ((staffFilter === "all" || String(grader.classRoleId) === staffFilter) &&
        (!q || grader.name.toLowerCase().includes(q)))
  );
  const selectedMembers = selectedRole ? data.graders.filter((grader) => grader.classRoleId === selectedRole.id) : [];
  const staffCount = (n: number) => (n === 1 ? "1 staff member" : `${n} staff members`);
  const openCreate = () => {
    setGuideOpen(false);
    setDialog({ kind: "create" });
  };

  return (
    <Flex direction={{ base: "column", lg: "row" }} gap={4} pt={4}>
      <Box as="nav" aria-label="Staff & Roles" minW={{ lg: "14rem" }}>
        <VStack align="stretch">
          {[
            ["edit", "", "Create / Edit Role"],
            ["staff", "/staff", "Staff & Roles"],
            ["capabilities", "/capabilities", "Roles & Capabilities"]
          ].map(([key, suffix, label]) => (
            <Button key={key} asChild variant={view === key ? "solid" : "ghost"} justifyContent="flex-start">
              <NextLink href={`${base}${suffix}`} aria-current={view === key ? "page" : undefined}>
                {label}
              </NextLink>
            </Button>
          ))}
        </VStack>
      </Box>
      <Box borderWidth="2px" borderColor="border.muted" borderRadius="md" p={4} flex="1" minW="0">
        {guideOpen && <StaffRolesGuide onClose={() => setGuideOpen(false)} onCreate={openCreate} />}
        <HStack justify="space-between" align="center" flexWrap="wrap" gap={2} mb={2}>
          <Heading size="lg" id="staff-roles-title">
            Staff &amp; Roles
          </Heading>
          {guideOpen === false && (
            <Button size="sm" variant="ghost" onClick={() => setGuideOpen(true)}>
              <FiHelpCircle aria-hidden="true" />
              How to use Staff &amp; Roles
            </Button>
          )}
        </HStack>
        <Text color="fg.muted" mb={6}>
          Define what each staff role is allowed to do. Changes are saved automatically and take effect the next time a
          staff member loads a page. Instructors always have full access.{" "}
          <Link
            href="https://docs.pawtograder.com/staff/staff-roles"
            target="_blank"
            rel="noopener noreferrer"
            color="fg.info"
            textDecoration="underline"
          >
            Staff &amp; Roles documentation
          </Link>
        </Text>
        {view === "edit" && (
          <VStack align="stretch" gap={5}>
            <Heading as="h2" size="md">
              Create / Edit Role
            </Heading>
            <HStack gap={4} flexWrap="wrap">
              <Button size="lg" colorPalette="green" onClick={openCreate}>
                <FiPlus aria-hidden="true" />
                Create a role
              </Button>
              <Button size="lg" variant="outline" onClick={() => setEditing(true)}>
                <FiEdit2 aria-hidden="true" />
                Edit a role
              </Button>
            </HStack>
            {editing && (
              <VStack align="stretch" gap={3}>
                <NativeSelect.Root>
                  <NativeSelect.Field
                    aria-label="Role to edit"
                    value={editRoleId}
                    onChange={(e) => setEditRoleId(e.target.value)}
                  >
                    <option value="">Choose a role</option>
                    {roles.map((role) => (
                      <option key={role.id} value={role.id}>
                        {roleDisplayName(role)}
                      </option>
                    ))}
                  </NativeSelect.Field>
                  <NativeSelect.Indicator />
                </NativeSelect.Root>
                {editRole && (
                  <HStack flexWrap="wrap">
                    {editRole.default_for === null && (
                      <>
                        <Button
                          variant="outline"
                          aria-label={`Rename ${editRole.name}`}
                          onClick={() => setDialog({ kind: "rename", role: editRole })}
                        >
                          <FiEdit2 />
                          Rename
                        </Button>
                        <Button
                          variant="outline"
                          colorPalette="red"
                          aria-label={`Delete ${editRole.name}`}
                          onClick={() => setDialog({ kind: "delete", role: editRole })}
                        >
                          <FiTrash2 />
                          Delete
                        </Button>
                      </>
                    )}
                    <Button asChild variant="outline">
                      <NextLink href={`${base}/capabilities?role=${editRole.id}`}>
                        Edit capabilities for {roleDisplayName(editRole)}
                      </NextLink>
                    </Button>
                  </HStack>
                )}
              </VStack>
            )}
          </VStack>
        )}
        {view === "capabilities" && (
          <VStack align="stretch" gap={5}>
            <Heading as="h2" size="md">
              Roles &amp; Capabilities
            </Heading>
            <VStack align="stretch" gap={2}>
              <NativeSelect.Root maxW="sm">
                <NativeSelect.Field
                  aria-label="Role capabilities"
                  value={selectedRole?.id ?? ""}
                  onChange={(e) => router.replace(`${base}/capabilities?role=${e.target.value}`)}
                >
                  {roles.map((role) => (
                    <option key={role.id} value={role.id}>
                      {roleDisplayName(role)}
                    </option>
                  ))}
                </NativeSelect.Field>
                <NativeSelect.Indicator />
              </NativeSelect.Root>
              {selectedRole && (
                <HStack as="section" aria-label="Staff members on this role" gap={2} flexWrap="wrap" fontSize="sm">
                  <HStack gap={1.5} fontWeight="semibold">
                    <FiUsers aria-hidden="true" />
                    <Text>
                      {selectedMembers.length > 0 ? staffCount(selectedMembers.length) : "No staff members"} on{" "}
                      {roleDisplayName(selectedRole)}
                    </Text>
                  </HStack>
                  <Link asChild colorPalette="blue">
                    <NextLink href={`${base}/staff?role=${selectedRole.id}`}>See in Staff &amp; Roles</NextLink>
                  </Link>
                </HStack>
              )}
            </VStack>
            {groups.length === 0 && <Text>There is nothing to turn on or off yet.</Text>}
            {selectedRole && (
              <CapabilitySwitches
                groups={groups}
                roleName={roleDisplayName(selectedRole)}
                idPrefix="capability"
                isOn={(capability) => {
                  const key = heldKey(selectedRole.id, capability);
                  return pendingHeld.has(key) ? pendingHeld.get(key)! : data.held.has(key);
                }}
                isDisabled={(capability) => saving.has(heldKey(selectedRole.id, capability))}
                onChange={(capability, turnOn) => toggleCapability(selectedRole, capability, turnOn)}
              />
            )}
          </VStack>
        )}
        {view === "staff" && (
          <Box>
            <Text color="fg.muted" fontSize="sm" mb={3}>
              Assign each grader to a role. To make someone a grader or an instructor, use Course Settings &gt;
              Enrollments.
            </Text>
            {data.graders.length === 0 ? (
              <Text color="fg.muted">This class has no graders yet.</Text>
            ) : (
              <>
                <HStack gap={4} align="flex-end" flexWrap="wrap" mb={3}>
                  <Field.Root w="14rem" maxW="full">
                    <Field.Label>Filter by role</Field.Label>
                    <NativeSelect.Root size="sm">
                      <NativeSelect.Field
                        value={staffFilter}
                        onChange={(e) => {
                          setJustMoved(undefined);
                          router.replace(
                            e.target.value === "all" ? `${base}/staff` : `${base}/staff?role=${e.target.value}`
                          );
                        }}
                      >
                        <option value="all">All roles</option>
                        {roles.map((role) => (
                          <option key={role.id} value={String(role.id)}>
                            {roleDisplayName(role)}
                          </option>
                        ))}
                      </NativeSelect.Field>
                      <NativeSelect.Indicator />
                    </NativeSelect.Root>
                  </Field.Root>
                  <Field.Root flex="1" minW="12rem" maxW="20rem">
                    <Field.Label>Search by name</Field.Label>
                    <InputGroup startElement={<FiSearch aria-hidden="true" />} w="full">
                      <Input
                        size="sm"
                        placeholder="Name"
                        value={nameQuery}
                        onChange={(e) => {
                          setJustMoved(undefined);
                          setNameQuery(e.target.value);
                        }}
                      />
                    </InputGroup>
                  </Field.Root>
                </HStack>
                <Table.ScrollArea borderWidth="1px" borderRadius="md" maxW="2xl">
                  <Table.Root size="sm" aria-labelledby="staff-roles-title">
                    <Table.Header>
                      <Table.Row>
                        <Table.ColumnHeader scope="col">Grader</Table.ColumnHeader>
                        <Table.ColumnHeader scope="col">Role</Table.ColumnHeader>
                      </Table.Row>
                    </Table.Header>
                    <Table.Body>
                      {shownGraders.length === 0 && (
                        <Table.Row>
                          <Table.Cell colSpan={2} color="fg.muted">
                            No one matches.
                          </Table.Cell>
                        </Table.Row>
                      )}
                      {shownGraders.map((grader) => {
                        const pendingRoleId = pendingMoves.get(grader.userRoleId);
                        const selectedRoleId = pendingRoleId ?? grader.classRoleId;
                        return (
                          <Table.Row key={grader.userRoleId}>
                            <Table.Cell as="th" scope="row" textAlign="start" fontWeight="normal">
                              {grader.name}
                            </Table.Cell>
                            <Table.Cell>
                              <NativeSelect.Root
                                size="sm"
                                maxW="16rem"
                                disabled={movingUserRoleIds.has(grader.userRoleId)}
                              >
                                <NativeSelect.Field
                                  aria-label={`Role for ${grader.name}`}
                                  value={String(selectedRoleId)}
                                  onChange={(event) => {
                                    setJustMoved(grader.userRoleId);
                                    moveGrader(grader.userRoleId, grader.name, Number(event.target.value));
                                  }}
                                >
                                  {roles.map((role) => (
                                    <option key={role.id} value={String(role.id)}>
                                      {roleDisplayName(role)}
                                    </option>
                                  ))}
                                </NativeSelect.Field>
                                <NativeSelect.Indicator />
                              </NativeSelect.Root>
                            </Table.Cell>
                          </Table.Row>
                        );
                      })}
                    </Table.Body>
                  </Table.Root>
                </Table.ScrollArea>
              </>
            )}
          </Box>
        )}
      </Box>
      {dialog?.kind === "create" && (
        <CreateRoleDialog
          existingRoles={data.roles}
          groups={groups}
          graderCapabilities={graderCapabilities}
          graders={data.graders.map((grader) => ({
            userRoleId: grader.userRoleId,
            name: grader.name,
            roleName: roleName(grader.classRoleId)
          }))}
          onSave={createRole}
          onClose={() => setDialog(undefined)}
        />
      )}
      {dialog?.kind === "rename" && (
        <RenameRoleDialog
          role={dialog.role}
          existingRoles={data.roles}
          onSave={(name) => renameRole(dialog.role, name)}
          onClose={() => setDialog(undefined)}
        />
      )}
      {dialog?.kind === "delete" &&
        (() => {
          const counts = membershipCountsForRole(data.roleEnrollments, dialog.role.id);
          return (
            <DeleteRoleDialog
              role={dialog.role}
              copy={deleteRoleDialogCopy(counts)}
              staffHref={counts.active > 0 ? `${base}/staff?role=${dialog.role.id}` : undefined}
              onDelete={() => deleteRole(dialog.role)}
              onClose={() => setDialog(undefined)}
            />
          );
        })()}
    </Flex>
  );
}
