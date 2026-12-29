"use client";

import { ReportBlock } from "@/components/bugReport/ReportBlock";
import { Alert } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import {
  DialogActionTrigger,
  DialogBody,
  DialogCloseTrigger,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogRoot,
  DialogTitle
} from "@/components/ui/dialog";
import { toaster } from "@/components/ui/toaster";
import {
  ASSIGNEE_POOL_OPTIONS,
  type AssigneePool,
  type CourseGradingProfileRow,
  formatHoursDuration,
  isStaffEligibleForPool,
  MAX_REVIEW_DUE_HOURS,
  poolLabel,
  type StaffMemberOption,
  validateGraderSubsetForPool,
  validateGradingProfileDraft
} from "@/lib/gradingAutomation";
import { createClient } from "@/utils/supabase/client";
import {
  Badge,
  Box,
  Card,
  Field,
  Heading,
  HStack,
  Input,
  NativeSelect,
  Table,
  Text,
  Textarea,
  VStack
} from "@chakra-ui/react";
import { Select } from "chakra-react-select";
import { useCallback, useEffect, useMemo, useState } from "react";
import { FiEdit2, FiPlus, FiTrash2 } from "react-icons/fi";

interface GradingProfilesTabProps {
  courseId: number;
  staffOptions: StaffMemberOption[];
  staffLoaded?: boolean;
  onProfilesChanged?: () => void;
}

type SelectOption = { value: string; label: string };

const EMPTY_DRAFT = {
  name: "",
  description: "",
  is_default: false,
  assignee_pool: "graders" as AssigneePool,
  grader_subset_profile_ids: [] as string[],
  review_due_hours: 72
};

export default function GradingProfilesTab({
  courseId,
  staffOptions,
  staffLoaded = true,
  onProfilesChanged
}: GradingProfilesTabProps) {
  const supabase = useMemo(() => createClient(), []);
  const [profiles, setProfiles] = useState<CourseGradingProfileRow[]>([]);
  const [usageCounts, setUsageCounts] = useState<Map<number, number>>(new Map());
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);

  const [editorOpen, setEditorOpen] = useState(false);
  const [editingProfile, setEditingProfile] = useState<CourseGradingProfileRow | null>(null);
  const [draft, setDraft] = useState(EMPTY_DRAFT);
  const [dueHoursInput, setDueHoursInput] = useState("72");
  const [saving, setSaving] = useState(false);

  const [deleteTarget, setDeleteTarget] = useState<CourseGradingProfileRow | null>(null);
  const [deleting, setDeleting] = useState(false);

  const loadProfiles = useCallback(async () => {
    setLoading(true);
    setLoadError(null);
    try {
      const profilesRes = await supabase
        .from("course_grading_profiles")
        .select("*")
        .eq("class_id", courseId)
        .order("is_default", { ascending: false })
        .order("name", { ascending: true });
      if (profilesRes.error) throw profilesRes.error;

      // Paginate through all linked assignment policies (PostgREST caps each response at 1,000 rows)
      // so profile deletion warnings always show exact affected assignment counts.
      const counts = new Map<number, number>();
      const PAGE_SIZE = 1000;
      for (let from = 0; ; from += PAGE_SIZE) {
        const policiesRes = await supabase
          .from("assignment_grading_policies")
          .select("profile_id")
          .eq("class_id", courseId)
          .not("profile_id", "is", null)
          .order("assignment_id", { ascending: true })
          .range(from, from + PAGE_SIZE - 1);
        if (policiesRes.error) throw policiesRes.error;
        const page = policiesRes.data ?? [];
        for (const row of page) {
          if (row.profile_id != null) {
            counts.set(row.profile_id, (counts.get(row.profile_id) ?? 0) + 1);
          }
        }
        if (page.length < PAGE_SIZE) break;
      }

      setProfiles(profilesRes.data ?? []);
      setUsageCounts(counts);
    } catch (err) {
      setLoadError(err instanceof Error ? err.message : "Failed to load grading profiles.");
    } finally {
      setLoading(false);
    }
  }, [courseId, supabase]);

  useEffect(() => {
    void loadProfiles();
  }, [loadProfiles]);

  const staffSelectOptions: SelectOption[] = useMemo(() => {
    const eligibleStaff = staffOptions.filter((s) => isStaffEligibleForPool(s, draft.assignee_pool));
    const base = eligibleStaff.map((s) => ({
      value: s.private_profile_id,
      label: `${s.name} (${s.role})`
    }));
    const eligibleIds = new Set(base.map((o) => o.value));
    const allStaffById = new Map(staffOptions.map((s) => [s.private_profile_id, s]));
    for (const savedId of draft.grader_subset_profile_ids) {
      if (!eligibleIds.has(savedId)) {
        const known = allStaffById.get(savedId);
        base.push({
          value: savedId,
          label: known
            ? `${known.name} (${known.role} — ineligible for pool)`
            : `${savedId.slice(0, 8)}… (inactive/removed)`
        });
      }
    }
    return base;
  }, [staffOptions, draft.assignee_pool, draft.grader_subset_profile_ids]);

  const selectedGraderOptions = useMemo(
    () => staffSelectOptions.filter((opt) => draft.grader_subset_profile_ids.includes(opt.value)),
    [staffSelectOptions, draft.grader_subset_profile_ids]
  );

  const openCreate = () => {
    setEditingProfile(null);
    setDraft({
      ...EMPTY_DRAFT,
      is_default: profiles.length === 0
    });
    setDueHoursInput("72");
    setEditorOpen(true);
  };

  const openEdit = (profile: CourseGradingProfileRow) => {
    setEditingProfile(profile);
    setDraft({
      name: profile.name,
      description: profile.description ?? "",
      is_default: profile.is_default,
      assignee_pool: profile.assignee_pool as AssigneePool,
      grader_subset_profile_ids: profile.grader_subset_profile_ids ?? [],
      review_due_hours: profile.review_due_hours
    });
    setDueHoursInput(String(profile.review_due_hours));
    setEditorOpen(true);
  };

  const handleSave = async () => {
    const trimmedHours = dueHoursInput.trim();
    const parsedHours = trimmedHours === "" ? Number.NaN : Number(trimmedHours);
    const nextDraft = {
      ...draft,
      review_due_hours: Number.isFinite(parsedHours) ? parsedHours : -1
    };
    const subsetValidationError =
      nextDraft.grader_subset_profile_ids.length > 0 && !staffLoaded
        ? "Staff grading permissions could not be verified. Refresh the page before saving a restricted grader subset."
        : staffLoaded
          ? validateGraderSubsetForPool(nextDraft.grader_subset_profile_ids, nextDraft.assignee_pool, staffOptions)
          : null;
    const validationError = validateGradingProfileDraft(nextDraft) ?? subsetValidationError;
    if (validationError) {
      toaster.error({ title: "Invalid grading profile", description: validationError });
      return;
    }

    setSaving(true);
    try {
      const payload = {
        class_id: courseId,
        name: nextDraft.name.trim(),
        description: nextDraft.description.trim() || null,
        is_default: nextDraft.is_default,
        assignee_pool: nextDraft.assignee_pool,
        grader_subset_profile_ids: nextDraft.grader_subset_profile_ids,
        review_due_hours: nextDraft.review_due_hours
      };
      if (editingProfile) {
        const { data, error } = await supabase
          .from("course_grading_profiles")
          .update(payload)
          .eq("id", editingProfile.id)
          .eq("class_id", courseId)
          .select("id")
          .maybeSingle();
        if (error) throw error;
        if (!data) {
          throw new Error(
            "Grading profile could not be updated. It may have been deleted or you no longer have permission."
          );
        }
        toaster.success({ title: "Grading profile updated" });
      } else {
        const { data, error } = await supabase
          .from("course_grading_profiles")
          .insert(payload)
          .select("id")
          .maybeSingle();
        if (error) throw error;
        if (!data) {
          throw new Error("Grading profile could not be created. Check that you have permission to manage reviews.");
        }
        toaster.success({ title: "Grading profile created" });
      }
      setEditorOpen(false);
      await loadProfiles();
      onProfilesChanged?.();
    } catch (err) {
      const message = err instanceof Error ? err.message : "Failed to save grading profile.";
      toaster.error({ title: "Save failed", description: message });
    } finally {
      setSaving(false);
    }
  };

  const handleDelete = async () => {
    if (!deleteTarget) return;
    setDeleting(true);
    try {
      const { data, error } = await supabase
        .from("course_grading_profiles")
        .delete()
        .eq("id", deleteTarget.id)
        .eq("class_id", courseId)
        .select("id")
        .maybeSingle();
      if (error) throw error;
      if (!data) {
        throw new Error(
          "Grading profile could not be deleted. It may have already been removed or you lack permission."
        );
      }
      toaster.success({ title: "Grading profile deleted" });
      setDeleteTarget(null);
      await loadProfiles();
      onProfilesChanged?.();
    } catch (err) {
      toaster.error({
        title: "Delete failed",
        description: err instanceof Error ? err.message : "Failed to delete grading profile."
      });
    } finally {
      setDeleting(false);
    }
  };

  const linkedCountForDelete = deleteTarget ? (usageCounts.get(deleteTarget.id) ?? 0) : 0;

  return (
    <VStack align="stretch" gap={4}>
      <HStack justify="space-between" wrap="wrap" gap={3}>
        <VStack align="flex-start" gap={0}>
          <Heading size="md">Saved Grading Profiles</Heading>
          <Text fontSize="sm" color="fg.muted">
            Link assignments to a profile from their Reviews tab. If one profile is marked as the course default, newly
            created assignments adopt it automatically.
          </Text>
        </VStack>
        <Button colorPalette="green" onClick={openCreate}>
          <FiPlus /> New Profile
        </Button>
      </HStack>

      {loadError && (
        <Alert status="error" title="Could not load grading profiles">
          <HStack justify="space-between" w="100%">
            <Text fontSize="sm">{loadError}</Text>
            <Button size="xs" variant="outline" onClick={() => void loadProfiles()}>
              Retry
            </Button>
          </HStack>
        </Alert>
      )}

      <Card.Root>
        <Card.Body p={0}>
          {loading ? (
            <Box p={6}>
              <Text color="fg.muted" fontSize="sm">
                Loading grading profiles…
              </Text>
            </Box>
          ) : profiles.length === 0 ? (
            <VStack p={8} gap={2} align="center">
              <Text fontWeight="medium">No grading profiles yet</Text>
              <Text fontSize="sm" color="fg.muted" textAlign="center" maxW="md">
                Create named profiles (for example, &ldquo;Homework&rdquo;, &ldquo;Lab Checkoff&rdquo;, or
                &ldquo;Project&rdquo;) so instructors can reuse grader pools and review due dates across assignments.
              </Text>
              <Button size="sm" mt={2} colorPalette="green" onClick={openCreate}>
                <FiPlus /> Create First Profile
              </Button>
            </VStack>
          ) : (
            <Table.Root variant="outline" size="sm">
              <Table.Header>
                <Table.Row>
                  <Table.ColumnHeader>Name</Table.ColumnHeader>
                  <Table.ColumnHeader>Pool &amp; Graders</Table.ColumnHeader>
                  <Table.ColumnHeader>Review Due Offset</Table.ColumnHeader>
                  <Table.ColumnHeader>Used By</Table.ColumnHeader>
                  <Table.ColumnHeader textAlign="end">Actions</Table.ColumnHeader>
                </Table.Row>
              </Table.Header>
              <Table.Body>
                {profiles.map((profile) => {
                  const usedCount = usageCounts.get(profile.id) ?? 0;
                  const subsetCount = profile.grader_subset_profile_ids?.length ?? 0;
                  return (
                    <Table.Row key={profile.id}>
                      <Table.Cell>
                        <VStack align="flex-start" gap={0.5}>
                          <HStack gap={2}>
                            <ReportBlock>
                              <Text fontWeight="semibold">{profile.name}</Text>
                            </ReportBlock>
                            {profile.is_default && (
                              <Badge colorPalette="green" size="sm">
                                Course Default
                              </Badge>
                            )}
                          </HStack>
                          {profile.description && (
                            <ReportBlock>
                              <Text fontSize="xs" color="fg.muted">
                                {profile.description}
                              </Text>
                            </ReportBlock>
                          )}
                        </VStack>
                      </Table.Cell>
                      <Table.Cell>
                        <VStack align="flex-start" gap={0.5}>
                          <Text fontSize="sm">{poolLabel(profile.assignee_pool)}</Text>
                          <Text fontSize="xs" color="fg.muted">
                            {subsetCount > 0 ? `Subset: ${subsetCount} selected grader(s)` : "All eligible in pool"}
                          </Text>
                        </VStack>
                      </Table.Cell>
                      <Table.Cell>
                        <Text fontSize="sm">+{formatHoursDuration(profile.review_due_hours)}</Text>
                      </Table.Cell>
                      <Table.Cell>
                        <Text fontSize="sm" color={usedCount > 0 ? "fg" : "fg.muted"}>
                          {usedCount} {usedCount === 1 ? "assignment" : "assignments"}
                        </Text>
                      </Table.Cell>
                      <Table.Cell textAlign="end">
                        <HStack justify="flex-end" gap={1}>
                          <Button
                            size="xs"
                            variant="outline"
                            onClick={() => openEdit(profile)}
                            aria-label={`Edit ${profile.name}`}
                          >
                            <FiEdit2 /> Edit
                          </Button>
                          <Button
                            size="xs"
                            variant="outline"
                            colorPalette="red"
                            onClick={() => setDeleteTarget(profile)}
                            aria-label={`Delete ${profile.name}`}
                          >
                            <FiTrash2 /> Delete
                          </Button>
                        </HStack>
                      </Table.Cell>
                    </Table.Row>
                  );
                })}
              </Table.Body>
            </Table.Root>
          )}
        </Card.Body>
      </Card.Root>

      {/* Create / Edit Profile Dialog */}
      <DialogRoot open={editorOpen} onOpenChange={(e) => !saving && setEditorOpen(e.open)} size="lg">
        <DialogContent>
          <DialogHeader>
            <DialogTitle>{editingProfile ? "Edit Grading Profile" : "New Grading Profile"}</DialogTitle>
            <DialogCloseTrigger />
          </DialogHeader>
          <DialogBody>
            <VStack align="stretch" gap={4}>
              <Field.Root required>
                <Field.Label>Profile name</Field.Label>
                <Input
                  value={draft.name}
                  onChange={(e) => setDraft((prev) => ({ ...prev, name: e.target.value }))}
                  placeholder="e.g. Homework, Lab Checkoff, Term Project"
                  disabled={saving}
                />
              </Field.Root>

              <Field.Root>
                <Field.Label>Description (optional)</Field.Label>
                <Textarea
                  rows={2}
                  value={draft.description}
                  onChange={(e) => setDraft((prev) => ({ ...prev, description: e.target.value }))}
                  placeholder="Short note about when to use this profile"
                  disabled={saving}
                />
              </Field.Root>

              <Checkbox
                checked={draft.is_default}
                onCheckedChange={(e) => setDraft((prev) => ({ ...prev, is_default: Boolean(e.checked) }))}
                disabled={saving}
              >
                Mark as course default (newly created assignments automatically adopt this profile)
              </Checkbox>

              <Field.Root required>
                <Field.Label>Assignee pool</Field.Label>
                <NativeSelect.Root disabled={saving}>
                  <NativeSelect.Field
                    value={draft.assignee_pool}
                    onChange={(e) => setDraft((prev) => ({ ...prev, assignee_pool: e.target.value as AssigneePool }))}
                  >
                    {ASSIGNEE_POOL_OPTIONS.map((opt) => (
                      <option key={opt.value} value={opt.value}>
                        {opt.label}
                      </option>
                    ))}
                  </NativeSelect.Field>
                  <NativeSelect.Indicator />
                </NativeSelect.Root>
                <Field.HelperText>
                  {ASSIGNEE_POOL_OPTIONS.find((opt) => opt.value === draft.assignee_pool)?.description}
                </Field.HelperText>
              </Field.Root>

              <Field.Root>
                <Field.Label>Limit to specific graders (optional)</Field.Label>
                <Box w="100%">
                  <Select<SelectOption, true>
                    isMulti
                    isDisabled={saving}
                    options={staffSelectOptions}
                    value={selectedGraderOptions}
                    placeholder="All eligible graders in pool (leave empty to include all)"
                    onChange={(selected) =>
                      setDraft((prev) => ({
                        ...prev,
                        grader_subset_profile_ids: selected.map((opt) => opt.value)
                      }))
                    }
                  />
                </Box>
                <Field.HelperText>
                  Leave empty to rotate across every active staff member in the chosen pool. Grading conflicts are
                  always respected.
                </Field.HelperText>
              </Field.Root>

              <Field.Root required>
                <Field.Label>Review due date offset (hours)</Field.Label>
                <HStack gap={3}>
                  <Input
                    type="number"
                    min={0}
                    max={MAX_REVIEW_DUE_HOURS}
                    step={1}
                    maxW="160px"
                    value={dueHoursInput}
                    onChange={(e) => setDueHoursInput(e.target.value)}
                    disabled={saving}
                  />
                  <Text fontSize="sm" color="fg.muted">
                    {formatHoursDuration(Number(dueHoursInput))}
                  </Text>
                </HStack>
                <Field.HelperText>
                  Graders get at least this many hours, counted from the latest of when the review is assigned, the
                  student&apos;s effective deadline, and when the submission arrived.
                </Field.HelperText>
              </Field.Root>

              {editingProfile && (
                <Alert status="info" title="Live-linked profile">
                  Changes apply automatically to future auto-assignments on linked assignments. Existing review
                  assignments are never modified.
                </Alert>
              )}
            </VStack>
          </DialogBody>
          <DialogFooter>
            <DialogActionTrigger asChild>
              <Button variant="outline" disabled={saving}>
                Cancel
              </Button>
            </DialogActionTrigger>
            <Button colorPalette="green" loading={saving} onClick={() => void handleSave()}>
              {editingProfile ? "Save Changes" : "Create Profile"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </DialogRoot>

      {/* Delete Confirmation Dialog */}
      <DialogRoot open={!!deleteTarget} onOpenChange={(e) => !deleting && !e.open && setDeleteTarget(null)}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Delete Grading Profile</DialogTitle>
            <DialogCloseTrigger />
          </DialogHeader>
          <DialogBody>
            <VStack align="stretch" gap={3}>
              <Text>
                Delete profile{" "}
                <ReportBlock>
                  <strong>{deleteTarget?.name}</strong>
                </ReportBlock>
                ?
              </Text>
              {linkedCountForDelete > 0 && (
                <Alert status="warning" title="Assignments linked to this profile">
                  {linkedCountForDelete} {linkedCountForDelete === 1 ? "assignment is" : "assignments are"} currently
                  linked to this profile. Deleting it will turn off auto-assignment on those assignments until you link
                  another profile or set a custom policy.
                </Alert>
              )}
            </VStack>
          </DialogBody>
          <DialogFooter>
            <DialogActionTrigger asChild>
              <Button variant="outline" disabled={deleting}>
                Cancel
              </Button>
            </DialogActionTrigger>
            <Button colorPalette="red" loading={deleting} onClick={() => void handleDelete()}>
              Delete Profile
            </Button>
          </DialogFooter>
        </DialogContent>
      </DialogRoot>
    </VStack>
  );
}
