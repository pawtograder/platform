"use client";

import { MenuContent, MenuItem, MenuRoot, MenuSeparator, MenuTrigger } from "@/components/ui/menu";
import { toaster } from "@/components/ui/toaster";
import { useGradebookColumns, useGradebookController } from "@/hooks/useGradebook";
import {
  moveColumnInLayout,
  moveGroupInLayout,
  normalizeCollapsedMode,
  type CollapsedMode,
  type GroupedColumns,
  type LayoutColumn
} from "@/lib/gradebookColumnGroups";
import { createClient } from "@/utils/supabase/client";
import type { GradebookColumnGroup } from "@/utils/supabase/DatabaseTypes";
import {
  Box,
  Button,
  chakra,
  Dialog,
  IconButton,
  Input,
  Link,
  NativeSelect,
  Portal,
  Text,
  VStack
} from "@chakra-ui/react";
import { createContext, useCallback, useContext, useMemo, useState } from "react";
import { LuArrowLeft, LuArrowRight, LuEllipsisVertical, LuPencil, LuSigma, LuTrash } from "react-icons/lu";

/** What the column header and dialogs need from the table about groups. */
export type ColumnGroupsContextValue = {
  /** The course stores its own groups (gradebook-column-groups feature). */
  enabled: boolean;
  groups: GradebookColumnGroup[];
  groupedColumns: GroupedColumns<LayoutColumn>;
};

export const ColumnGroupsContext = createContext<ColumnGroupsContextValue>({
  enabled: false,
  groups: [],
  groupedColumns: {}
});

export function useColumnGroupsContext() {
  return useContext(ColumnGroupsContext);
}

/** RPC wrappers for group writes. Each refetches columns and groups so the table updates without waiting for realtime. */
export function useColumnGroupActions() {
  const gradebookController = useGradebookController();
  const supabase = useMemo(() => createClient(), []);

  const refresh = useCallback(async () => {
    await Promise.all([
      gradebookController.gradebook_columns.refetchAll(),
      gradebookController.gradebook_column_groups.refetchAll()
    ]);
  }, [gradebookController]);

  const run = useCallback(
    async (label: string, op: () => PromiseLike<{ error: { message: string } | null }>) => {
      const { error } = await op();
      if (error) {
        toaster.error({ title: label, description: error.message });
        throw new Error(error.message);
      }
      // Realtime already delivers the change; this refetch only closes the gap if a broadcast is
      // missed, so callers (dialogs) don't wait on it.
      void refresh().catch(() => {});
    },
    [refresh]
  );

  return useMemo(
    () => ({
      reorder: (order: number[]) =>
        run("Failed to reorder columns", () =>
          supabase.rpc("gradebook_columns_reorder", { p_ordered_column_ids: order })
        ),
      setGroup: (columnIds: number[], groupId: number | null) =>
        run("Failed to change the column's group", () =>
          // A NULL group ungroups; the generated type has no `| null` for an RPC argument.
          supabase.rpc("gradebook_columns_set_group", {
            p_column_ids: columnIds,
            p_group_id: groupId as number
          })
        ),
      createGroup: (name: string, columnIds: number[]) =>
        run("Failed to create the group", () =>
          supabase.rpc("gradebook_column_group_create", {
            p_gradebook_id: gradebookController.gradebook_id,
            p_name: name,
            p_column_ids: columnIds
          })
        ),
      renameGroup: (groupId: number, name: string) =>
        run("Failed to rename the group", () =>
          supabase.from("gradebook_column_groups").update({ name }).eq("id", groupId)
        ),
      setGroupSummary: (groupId: number, summaryColumnId: number | null, collapsedMode: CollapsedMode) =>
        run("Failed to save the group's summary", () =>
          supabase
            .from("gradebook_column_groups")
            .update({ summary_column_id: summaryColumnId, collapsed_mode: collapsedMode })
            .eq("id", groupId)
        ),
      deleteGroup: (groupId: number) =>
        run("Failed to delete the group", () => supabase.from("gradebook_column_groups").delete().eq("id", groupId)),
      autoGroup: () =>
        run("Failed to auto-group columns", () =>
          supabase.rpc("gradebook_columns_auto_group", { p_gradebook_id: gradebookController.gradebook_id })
        )
    }),
    [run, supabase, gradebookController]
  );
}

/** A column's group in a form: none, an existing group, or a new one by name. */
export type GroupChoice = { kind: "none" } | { kind: "existing"; id: number } | { kind: "new"; name: string };

export function groupChoiceFor(groupId: number | null | undefined): GroupChoice {
  return groupId == null ? { kind: "none" } : { kind: "existing", id: groupId };
}

/** "New group…" picked with no name yet: a form must not save in this state. */
export function isIncompleteGroupChoice(choice: GroupChoice): boolean {
  return choice.kind === "new" && choice.name.trim() === "";
}

/** Apply a GroupChoice to one column, doing nothing when it is unchanged. */
export async function applyGroupChoice(
  actions: ReturnType<typeof useColumnGroupActions>,
  columnId: number,
  currentGroupId: number | null | undefined,
  choice: GroupChoice
) {
  if (choice.kind === "none") {
    if (currentGroupId != null) await actions.setGroup([columnId], null);
  } else if (choice.kind === "existing") {
    if (choice.id !== currentGroupId) await actions.setGroup([columnId], choice.id);
  } else {
    // The forms disable Save for a blank name; refuse here too rather than report a group that
    // was never created.
    if (isIncompleteGroupChoice(choice)) throw new Error("Name the new group before saving.");
    await actions.createGroup(choice.name.trim(), [columnId]);
  }
}

/** Group picker for the Add/Edit Column dialogs and the Move to group dialog. */
export function ColumnGroupSelect({
  value,
  onChange
}: {
  value: GroupChoice;
  onChange: (choice: GroupChoice) => void;
}) {
  const { groups } = useColumnGroupsContext();
  const sorted = useMemo(() => [...groups].sort((a, b) => a.name.localeCompare(b.name)), [groups]);
  const selectValue = value.kind === "existing" ? String(value.id) : value.kind;
  return (
    <VStack align="stretch" gap={2}>
      <NativeSelect.Root>
        <NativeSelect.Field
          id="columnGroup"
          aria-label="Group"
          value={selectValue}
          onChange={(e) => {
            const v = e.target.value;
            if (v === "none") onChange({ kind: "none" });
            else if (v === "new") onChange({ kind: "new", name: "" });
            else onChange({ kind: "existing", id: Number(v) });
          }}
        >
          <option value="none">No group</option>
          {sorted.map((g) => (
            <option key={g.id} value={g.id}>
              {g.name}
            </option>
          ))}
          <option value="new">New group…</option>
        </NativeSelect.Field>
        <NativeSelect.Indicator />
      </NativeSelect.Root>
      {value.kind === "new" && (
        <Input
          aria-label="New group name"
          placeholder="Group name"
          value={value.name}
          onChange={(e) => onChange({ kind: "new", name: e.target.value })}
        />
      )}
    </VStack>
  );
}

export function MoveToGroupDialog({
  columnId,
  columnName,
  currentGroupId,
  onClose
}: {
  columnId: number;
  columnName: string;
  currentGroupId: number | null;
  onClose: () => void;
}) {
  const actions = useColumnGroupActions();
  const [choice, setChoice] = useState<GroupChoice>(groupChoiceFor(currentGroupId));
  const [isSaving, setIsSaving] = useState(false);
  const save = async () => {
    setIsSaving(true);
    try {
      await applyGroupChoice(actions, columnId, currentGroupId, choice);
      onClose();
    } catch {
      // toasted by the action
    } finally {
      setIsSaving(false);
    }
  };
  return (
    <Dialog.Root open onOpenChange={(d) => !d.open && onClose()} size="sm" placement="center">
      <Portal>
        <Dialog.Backdrop />
        <Dialog.Positioner>
          <Dialog.Content>
            <Dialog.Header>
              <Dialog.Title>Group for &ldquo;{columnName}&rdquo;</Dialog.Title>
            </Dialog.Header>
            <Dialog.Body>
              <ColumnGroupSelect value={choice} onChange={setChoice} />
            </Dialog.Body>
            <Dialog.Footer>
              <Button variant="outline" onClick={onClose} disabled={isSaving}>
                Cancel
              </Button>
              <Button
                colorPalette="green"
                onClick={save}
                loading={isSaving}
                disabled={choice.kind === "new" && choice.name.trim() === ""}
              >
                Save
              </Button>
            </Dialog.Footer>
          </Dialog.Content>
        </Dialog.Positioner>
      </Portal>
    </Dialog.Root>
  );
}

/** New full order after a header-menu Move Left/Right, or null when the column can't move that way. */
export function useGroupAwareColumnMove(columnId: number) {
  const { enabled, groupedColumns } = useColumnGroupsContext();
  return useMemo(
    () => ({
      enabled,
      left: enabled ? moveColumnInLayout(groupedColumns, columnId, -1) : null,
      right: enabled ? moveColumnInLayout(groupedColumns, columnId, 1) : null
    }),
    [enabled, groupedColumns, columnId]
  );
}

/** Menu on a stored group's header: rename, move, delete. */
export function GroupHeaderMenu({ groupKey, groupId, name }: { groupKey: string; groupId: number; name: string }) {
  const { groupedColumns } = useColumnGroupsContext();
  const actions = useColumnGroupActions();
  const [isRenaming, setIsRenaming] = useState(false);
  const [isDeleting, setIsDeleting] = useState(false);
  const [isEditingSummary, setIsEditingSummary] = useState(false);
  const left = moveGroupInLayout(groupedColumns, groupKey, -1);
  const right = moveGroupInLayout(groupedColumns, groupKey, 1);

  return (
    <Box onClick={(e) => e.stopPropagation()} onPointerDown={(e) => e.stopPropagation()} flexShrink={0}>
      <MenuRoot>
        <MenuTrigger asChild>
          <IconButton variant="ghost" size="2xs" aria-label={`Group options for ${name}`}>
            <LuEllipsisVertical />
          </IconButton>
        </MenuTrigger>
        <MenuContent>
          <MenuItem value="rename" onClick={() => setIsRenaming(true)}>
            <LuPencil /> Rename group
          </MenuItem>
          <MenuItem value="summary" onClick={() => setIsEditingSummary(true)}>
            <LuSigma /> Summary &amp; collapsed display…
          </MenuItem>
          <MenuItem value="left" disabled={!left} onClick={() => left && actions.reorder(left).catch(() => {})}>
            <LuArrowLeft /> Move group left
          </MenuItem>
          <MenuItem value="right" disabled={!right} onClick={() => right && actions.reorder(right).catch(() => {})}>
            <LuArrowRight /> Move group right
          </MenuItem>
          <MenuSeparator />
          <MenuItem value="delete" color="fg.error" onClick={() => setIsDeleting(true)}>
            <LuTrash /> Delete group
          </MenuItem>
        </MenuContent>
      </MenuRoot>
      {isEditingSummary && (
        <GroupSummaryDialog groupId={groupId} name={name} onClose={() => setIsEditingSummary(false)} />
      )}
      {isRenaming && (
        <RenameGroupDialog
          name={name}
          onSave={(newName) => actions.renameGroup(groupId, newName)}
          onClose={() => setIsRenaming(false)}
        />
      )}
      {isDeleting && (
        <Dialog.Root open onOpenChange={(d) => !d.open && setIsDeleting(false)} size="sm" placement="center">
          <Portal>
            <Dialog.Backdrop />
            <Dialog.Positioner>
              <Dialog.Content>
                <Dialog.Header>
                  <Dialog.Title>Delete group &ldquo;{name}&rdquo;?</Dialog.Title>
                </Dialog.Header>
                <Dialog.Body>
                  <Text>Its columns stay where they are, ungrouped. No grades change.</Text>
                </Dialog.Body>
                <Dialog.Footer>
                  <Button variant="outline" onClick={() => setIsDeleting(false)}>
                    Cancel
                  </Button>
                  <Button
                    colorPalette="red"
                    onClick={() =>
                      actions
                        .deleteGroup(groupId)
                        .then(() => setIsDeleting(false))
                        .catch(() => {})
                    }
                  >
                    Delete group
                  </Button>
                </Dialog.Footer>
              </Dialog.Content>
            </Dialog.Positioner>
          </Portal>
        </Dialog.Root>
      )}
    </Box>
  );
}

function RenameGroupDialog({
  name,
  onSave,
  onClose
}: {
  name: string;
  onSave: (name: string) => Promise<void>;
  onClose: () => void;
}) {
  const [value, setValue] = useState(name);
  const [isSaving, setIsSaving] = useState(false);
  const save = async () => {
    setIsSaving(true);
    try {
      await onSave(value.trim());
      onClose();
    } catch {
      // toasted by the action (a duplicate name is the usual cause)
    } finally {
      setIsSaving(false);
    }
  };
  return (
    <Dialog.Root open onOpenChange={(d) => !d.open && onClose()} size="sm" placement="center">
      <Portal>
        <Dialog.Backdrop />
        <Dialog.Positioner>
          <Dialog.Content>
            <Dialog.Header>
              <Dialog.Title>Rename group</Dialog.Title>
            </Dialog.Header>
            <Dialog.Body>
              <Input aria-label="Group name" value={value} onChange={(e) => setValue(e.target.value)} autoFocus />
            </Dialog.Body>
            <Dialog.Footer>
              <Button variant="outline" onClick={onClose} disabled={isSaving}>
                Cancel
              </Button>
              <Button
                colorPalette="green"
                onClick={save}
                loading={isSaving}
                disabled={value.trim() === "" || value.trim() === name}
              >
                Rename
              </Button>
            </Dialog.Footer>
          </Dialog.Content>
        </Dialog.Positioner>
      </Portal>
    </Dialog.Root>
  );
}

const COLLAPSED_MODE_OPTIONS: { value: CollapsedMode; label: string; hint: string }[] = [
  {
    value: "auto",
    label: "Automatic",
    hint: "Shows the summary column when set. Without one, shows status counts (for labeled columns) or graded progress in ladder/scaled gradebooks, and the latest graded column otherwise."
  },
  {
    value: "summary_column",
    label: "Summary column",
    hint: "Shows the chosen summary column in both the student gradebook and the instructor table (even if the column lives outside the group or is pinned), falling back to Automatic if none is set."
  },
  {
    value: "counts",
    label: "Status counts",
    hint: "Shows label counts (e.g. 4/5 Met) or how many items are graded in both the student gradebook and the instructor table."
  },
  {
    value: "latest",
    label: "Latest graded column",
    hint: "Shows the latest column with a visible score for the student or any student in the instructor table."
  }
];

/**
 * What a collapsed group shows, for students and in the instructor table: a summary column (a
 * topic standing, a band count) from anywhere in the gradebook, and the collapsed mode.
 */
export function GroupSummaryDialog({ groupId, name, onClose }: { groupId: number; name: string; onClose: () => void }) {
  const { groups } = useColumnGroupsContext();
  const columns = useGradebookColumns();
  const actions = useColumnGroupActions();
  const group = groups.find((g) => g.id === groupId);
  const [summaryId, setSummaryId] = useState<string>(
    group?.summary_column_id == null ? "" : String(group.summary_column_id)
  );
  const [mode, setMode] = useState<CollapsedMode>(normalizeCollapsedMode(group?.collapsed_mode));
  const [isSaving, setIsSaving] = useState(false);
  const sorted = useMemo(() => {
    const inGroup = columns.filter((c) => c.group_id === groupId);
    const others = columns.filter((c) => c.group_id !== groupId);
    const byOrder = (a: (typeof columns)[number], b: (typeof columns)[number]) =>
      (a.sort_order ?? 0) - (b.sort_order ?? 0) || a.id - b.id;
    return { inGroup: [...inGroup].sort(byOrder), others: [...others].sort(byOrder) };
  }, [columns, groupId]);
  const save = async () => {
    setIsSaving(true);
    try {
      await actions.setGroupSummary(groupId, summaryId === "" ? null : Number(summaryId), mode);
      onClose();
    } catch {
      // toasted by the action
    } finally {
      setIsSaving(false);
    }
  };
  return (
    <Dialog.Root open onOpenChange={(d) => !d.open && onClose()} size="md" placement="center">
      <Portal>
        <Dialog.Backdrop />
        <Dialog.Positioner>
          <Dialog.Content>
            <Dialog.Header>
              <Dialog.Title>Summary for &ldquo;{name}&rdquo;</Dialog.Title>
            </Dialog.Header>
            <Dialog.Body>
              <VStack align="stretch" gap={4}>
                <Box>
                  <chakra.label htmlFor="group-summary-column" fontSize="sm" fontWeight="medium" display="block">
                    Summary column
                  </chakra.label>
                  <Text fontSize="xs" color="fg.muted" mb={1}>
                    Shown on the collapsed group header for students and in the collapsed group column of the instructor
                    table, even if the summary column lives outside this group or is pinned.{" "}
                    <Link
                      href="https://docs.pawtograder.com/staff/gradebook#column-groups"
                      target="_blank"
                      rel="noopener noreferrer"
                      color="fg.info"
                      textDecoration="underline"
                    >
                      Column groups documentation
                    </Link>
                  </Text>
                  <NativeSelect.Root size="sm">
                    <NativeSelect.Field
                      id="group-summary-column"
                      value={summaryId}
                      onChange={(e) => setSummaryId(e.target.value)}
                    >
                      <option value="">None</option>
                      {sorted.inGroup.length > 0 && (
                        <optgroup label="In this group">
                          {sorted.inGroup.map((c) => (
                            <option key={c.id} value={c.id}>
                              {c.name}
                            </option>
                          ))}
                        </optgroup>
                      )}
                      <optgroup label="Other columns">
                        {sorted.others.map((c) => (
                          <option key={c.id} value={c.id}>
                            {c.name}
                          </option>
                        ))}
                      </optgroup>
                    </NativeSelect.Field>
                    <NativeSelect.Indicator />
                  </NativeSelect.Root>
                </Box>
                <Box>
                  <chakra.label htmlFor="group-collapsed-mode" fontSize="sm" fontWeight="medium" display="block">
                    When collapsed, show
                  </chakra.label>
                  <NativeSelect.Root size="sm" mt={1}>
                    <NativeSelect.Field
                      id="group-collapsed-mode"
                      value={mode}
                      onChange={(e) => setMode(normalizeCollapsedMode(e.target.value))}
                    >
                      {COLLAPSED_MODE_OPTIONS.map((o) => (
                        <option key={o.value} value={o.value}>
                          {o.label}
                        </option>
                      ))}
                    </NativeSelect.Field>
                    <NativeSelect.Indicator />
                  </NativeSelect.Root>
                  <Text fontSize="xs" color="fg.muted" mt={1}>
                    {COLLAPSED_MODE_OPTIONS.find((o) => o.value === mode)?.hint}
                  </Text>
                </Box>
              </VStack>
            </Dialog.Body>
            <Dialog.Footer>
              <Button variant="outline" onClick={onClose} disabled={isSaving}>
                Cancel
              </Button>
              <Button colorPalette="green" onClick={save} loading={isSaving}>
                Save
              </Button>
            </Dialog.Footer>
          </Dialog.Content>
        </Dialog.Positioner>
      </Portal>
    </Dialog.Root>
  );
}
