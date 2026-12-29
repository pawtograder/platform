"use client";

import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Field } from "@/components/ui/field";
import { InputGroup } from "@/components/ui/input-group";
import { ROLE_NAME_MAX_LENGTH, roleNameProblem } from "@/lib/classRoles";
import { Box, Dialog, HStack, Input, Portal, Text, VStack } from "@chakra-ui/react";
import NextLink from "next/link";
import { useState } from "react";
import { FiSearch } from "react-icons/fi";
import type { CapabilityGroup } from "./capabilityCatalog";
import { CapabilitySwitches } from "./CapabilitySwitches";
import type { ClassRole } from "./roleTypes";

/** A grader the New role dialog can move onto the new role. */
export type PickableGrader = { userRoleId: number; name: string; roleName: string };

/** What the New role dialog asks the page to create. */
export type NewRole = { name: string; capabilities: Set<string>; userRoleIds: number[] };

/**
 * Creates a role in one step: its name, its capabilities (starting from the Grader role's) and,
 * optionally, the staff members to move onto it. `onSave` returns an error sentence to show under
 * the name, or undefined when the role was created (the page then opens it).
 */
export function CreateRoleDialog({
  existingRoles,
  groups,
  graderCapabilities,
  graders,
  onSave,
  onClose
}: {
  existingRoles: ClassRole[];
  groups: CapabilityGroup[];
  graderCapabilities: ReadonlySet<string>;
  graders: PickableGrader[];
  onSave: (role: NewRole) => Promise<string | undefined>;
  onClose: () => void;
}) {
  const [name, setName] = useState("");
  const [problem, setProblem] = useState<string | undefined>();
  const [isSaving, setIsSaving] = useState(false);
  const [capabilities, setCapabilities] = useState(() => new Set(graderCapabilities));
  const [picked, setPicked] = useState<Set<number>>(new Set());
  const [query, setQuery] = useState("");
  const q = query.trim().toLowerCase();
  const shown = q ? graders.filter((grader) => grader.name.toLowerCase().includes(q)) : graders;

  const submit = async (event: React.FormEvent) => {
    event.preventDefault();
    const found = roleNameProblem(name, existingRoles);
    if (found) {
      setProblem(found);
      return;
    }
    setIsSaving(true);
    let saveError: string | undefined;
    try {
      saveError = await onSave({ name: name.trim(), capabilities, userRoleIds: [...picked] });
    } finally {
      // The dialog can't be dismissed while saving, so the flag must clear even if onSave throws.
      setIsSaving(false);
    }
    if (saveError) {
      setProblem(saveError);
      return;
    }
    onClose();
  };

  return (
    <Dialog.Root
      open
      size="lg"
      scrollBehavior="inside"
      closeOnEscape={!isSaving}
      closeOnInteractOutside={!isSaving}
      onOpenChange={(details) => !details.open && !isSaving && onClose()}
    >
      <Portal>
        <Dialog.Backdrop />
        <Dialog.Positioner>
          <Dialog.Content>
            {/* display: contents keeps the body scrolling inside the dialog. */}
            <form onSubmit={submit} noValidate style={{ display: "contents" }}>
              <Dialog.Header>
                <Dialog.Title>New role</Dialog.Title>
              </Dialog.Header>
              <Dialog.Body>
                <VStack align="stretch" gap={6}>
                  <Field label="Role name" required invalid={!!problem} errorText={problem}>
                    <Input
                      value={name}
                      maxLength={ROLE_NAME_MAX_LENGTH}
                      autoComplete="off"
                      placeholder="For example, Head TA"
                      onChange={(event) => {
                        setName(event.target.value);
                        setProblem(undefined);
                      }}
                    />
                  </Field>
                  <Box as="section" aria-labelledby="new-role-capabilities">
                    <Text fontWeight="medium" id="new-role-capabilities">
                      Capabilities
                    </Text>
                    <Text fontSize="sm" color="fg.muted" mb={3}>
                      New roles start with the capabilities of the default role: Grader. Adjust them below as needed.
                    </Text>
                    <VStack align="stretch" gap={3}>
                      <CapabilitySwitches
                        groups={groups}
                        roleName={name.trim() || "New role"}
                        idPrefix="new-role"
                        inDialog
                        isOn={(capability) => capabilities.has(capability)}
                        onChange={(capability, turnOn) =>
                          setCapabilities((prev) => {
                            const next = new Set(prev);
                            if (turnOn) next.add(capability);
                            else next.delete(capability);
                            return next;
                          })
                        }
                      />
                    </VStack>
                  </Box>
                  <Box as="section" aria-labelledby="new-role-staff">
                    <Text fontWeight="medium" id="new-role-staff">
                      Staff members{" "}
                      <Text as="span" fontWeight="normal" color="fg.muted">
                        (optional)
                      </Text>
                    </Text>
                    <Text fontSize="sm" color="fg.muted" mb={2}>
                      Selected staff members will be moved to this role. This can also be done later in Staff &amp;
                      Roles.
                    </Text>
                    {graders.length === 0 ? (
                      <Text fontSize="sm" color="fg.muted">
                        This class has no graders yet.
                      </Text>
                    ) : (
                      <>
                        <InputGroup startElement={<FiSearch aria-hidden="true" />} w="full" mb={2}>
                          <Input
                            size="sm"
                            aria-label="Search by name"
                            placeholder="Search by name"
                            value={query}
                            onChange={(event) => setQuery(event.target.value)}
                          />
                        </InputGroup>
                        <VStack
                          align="stretch"
                          gap={0}
                          borderWidth="1px"
                          borderRadius="md"
                          maxH="14rem"
                          overflowY="auto"
                          role="group"
                          aria-label="Staff members to move"
                        >
                          {shown.map((grader) => (
                            <HStack
                              key={grader.userRoleId}
                              justify="space-between"
                              px={3}
                              py={1.5}
                              borderBottomWidth="1px"
                              borderColor="border.muted"
                            >
                              <Checkbox
                                checked={picked.has(grader.userRoleId)}
                                onCheckedChange={(details) =>
                                  setPicked((prev) => {
                                    const next = new Set(prev);
                                    if (details.checked === true) next.add(grader.userRoleId);
                                    else next.delete(grader.userRoleId);
                                    return next;
                                  })
                                }
                              >
                                {grader.name}
                              </Checkbox>
                              <Text fontSize="sm" color="fg.muted">
                                {grader.roleName}
                              </Text>
                            </HStack>
                          ))}
                          {shown.length === 0 && (
                            <Text fontSize="sm" color="fg.muted" px={3} py={2}>
                              No staff members match this search.
                            </Text>
                          )}
                        </VStack>
                        <Text fontSize="sm" color="fg.muted" mt={1} aria-live="polite">
                          {picked.size > 0 ? `${picked.size} selected` : ""}
                        </Text>
                      </>
                    )}
                  </Box>
                </VStack>
              </Dialog.Body>
              <Dialog.Footer>
                <HStack gap={3} justify="flex-end">
                  <Button variant="outline" onClick={onClose} disabled={isSaving}>
                    Cancel
                  </Button>
                  <Button type="submit" colorPalette="green" loading={isSaving}>
                    Create role
                  </Button>
                </HStack>
              </Dialog.Footer>
            </form>
          </Dialog.Content>
        </Dialog.Positioner>
      </Portal>
    </Dialog.Root>
  );
}

/**
 * Renames a custom role. `onSave` returns an error sentence to show under the field, or undefined
 * when the name was saved (the dialog then closes).
 */
export function RenameRoleDialog({
  role,
  existingRoles,
  onSave,
  onClose
}: {
  role: ClassRole;
  existingRoles: ClassRole[];
  onSave: (name: string) => Promise<string | undefined>;
  onClose: () => void;
}) {
  const [name, setName] = useState(role.name);
  const [problem, setProblem] = useState<string | undefined>();
  const [isSaving, setIsSaving] = useState(false);

  const submit = async (event: React.FormEvent) => {
    event.preventDefault();
    const found = roleNameProblem(name, existingRoles, role.id);
    if (found) {
      setProblem(found);
      return;
    }
    setIsSaving(true);
    let saveError: string | undefined;
    try {
      saveError = await onSave(name.trim());
    } finally {
      // The dialog can't be dismissed while saving, so the flag must clear even if onSave throws.
      setIsSaving(false);
    }
    if (saveError) {
      setProblem(saveError);
      return;
    }
    onClose();
  };

  return (
    <Dialog.Root
      open
      closeOnEscape={!isSaving}
      closeOnInteractOutside={!isSaving}
      onOpenChange={(details) => !details.open && !isSaving && onClose()}
    >
      <Portal>
        <Dialog.Backdrop />
        <Dialog.Positioner>
          <Dialog.Content>
            <form onSubmit={submit} noValidate>
              <Dialog.Header>
                <Dialog.Title>Rename {role.name}</Dialog.Title>
              </Dialog.Header>
              <Dialog.Body>
                <Field label="Role name" required invalid={!!problem} errorText={problem}>
                  <Input
                    value={name}
                    maxLength={ROLE_NAME_MAX_LENGTH}
                    autoComplete="off"
                    onChange={(event) => {
                      setName(event.target.value);
                      setProblem(undefined);
                    }}
                  />
                </Field>
              </Dialog.Body>
              <Dialog.Footer>
                <HStack gap={3} justify="flex-end">
                  <Button variant="outline" onClick={onClose} disabled={isSaving}>
                    Cancel
                  </Button>
                  <Button type="submit" colorPalette="green" loading={isSaving}>
                    Rename
                  </Button>
                </HStack>
              </Dialog.Footer>
            </form>
          </Dialog.Content>
        </Dialog.Positioner>
      </Portal>
    </Dialog.Root>
  );
}

/**
 * Confirms deleting a custom role. A role staff members (or removed graders) are on can't be
 * deleted; when staff members are on it, `staffHref` links to them in Staff & Roles.
 */
export function DeleteRoleDialog({
  role,
  copy,
  staffHref,
  onDelete,
  onClose
}: {
  role: ClassRole;
  copy: { blocked: boolean; description: string };
  staffHref?: string;
  onDelete: () => Promise<void>;
  onClose: () => void;
}) {
  const [isDeleting, setIsDeleting] = useState(false);
  const { blocked, description } = copy;

  return (
    <Dialog.Root
      open
      closeOnEscape={!isDeleting}
      closeOnInteractOutside={!isDeleting}
      onOpenChange={(details) => !details.open && !isDeleting && onClose()}
      role="alertdialog"
    >
      <Portal>
        <Dialog.Backdrop />
        <Dialog.Positioner>
          <Dialog.Content>
            <Dialog.Header>
              <Dialog.Title>Delete {role.name}?</Dialog.Title>
            </Dialog.Header>
            <Dialog.Body>
              <Dialog.Description>{description}</Dialog.Description>
            </Dialog.Body>
            <Dialog.Footer>
              <HStack gap={3} justify="flex-end">
                {blocked && staffHref && (
                  <Button asChild variant="outline">
                    <NextLink href={staffHref} onClick={onClose}>
                      Go to Staff &amp; Roles
                    </NextLink>
                  </Button>
                )}
                <Button variant="outline" onClick={onClose} disabled={isDeleting}>
                  {blocked ? "Close" : "Cancel"}
                </Button>
                {!blocked && (
                  <Button
                    colorPalette="red"
                    loading={isDeleting}
                    onClick={async () => {
                      setIsDeleting(true);
                      try {
                        await onDelete();
                      } finally {
                        setIsDeleting(false);
                      }
                      onClose();
                    }}
                  >
                    Delete role
                  </Button>
                )}
              </HStack>
            </Dialog.Footer>
          </Dialog.Content>
        </Dialog.Positioner>
      </Portal>
    </Dialog.Root>
  );
}
