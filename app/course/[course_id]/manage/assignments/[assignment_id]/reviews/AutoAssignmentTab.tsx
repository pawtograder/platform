"use client";

import { ReportBlock } from "@/components/bugReport/ReportBlock";
import { Alert } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import Link from "@/components/ui/link";
import { Switch } from "@/components/ui/switch";
import { toaster } from "@/components/ui/toaster";
import {
  ASSIGNEE_POOL_OPTIONS,
  type AssigneePool,
  type AssignmentAutoAssignCoverage,
  type AssignmentGradingPolicyRow,
  type CourseGradingProfileRow,
  formatHoursDuration,
  isStaffEligibleForPool,
  MAX_REVIEW_DUE_HOURS,
  poolLabel,
  type StaffMemberOption,
  validateGraderSubsetForPool
} from "@/lib/gradingAutomation";
import { createClient } from "@/utils/supabase/client";
import {
  Badge,
  Box,
  Card,
  Field,
  Grid,
  Heading,
  HStack,
  Input,
  NativeSelect,
  Separator,
  Text,
  VStack
} from "@chakra-ui/react";
import { Select } from "chakra-react-select";
import { useCallback, useEffect, useMemo, useState } from "react";
import { FiPlay } from "react-icons/fi";

interface AutoAssignmentTabProps {
  courseId: number;
  assignmentId: number;
  onAssignmentsUpdated?: () => void;
}

type SelectOption = { value: string; label: string };

type AssignmentSummary = {
  id: number;
  title: string;
  due_date: string;
  grading_rubric_id: number | null;
  minutes_due_after_lab: number | null;
  repo_mode: string;
  assignment_type: string;
};

type FormSnapshot = {
  enabled: boolean;
  sourceMode: "profile" | "custom";
  selectedProfileId: string;
  customPool: AssigneePool;
  customSubsetIds: string[];
  customDueHoursInput: string;
  excludeFromReminders: boolean;
};

type RunAutoAssignResult = {
  status: "ok" | "partial" | "skipped" | "waiting_config" | "error";
  assigned_count?: number;
  unassigned_count?: number;
  skipped_not_due_count?: number;
  reason?: string;
  error?: string | null;
};

function formatTimestamp(ts: string | null | undefined): string {
  if (!ts) return "Never";
  try {
    return new Date(ts).toLocaleString();
  } catch {
    return ts;
  }
}

export default function AutoAssignmentTab({ courseId, assignmentId, onAssignmentsUpdated }: AutoAssignmentTabProps) {
  const supabase = useMemo(() => createClient(), []);
  const [loading, setLoading] = useState(true);
  const [hydrated, setHydrated] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [runningNow, setRunningNow] = useState(false);
  const [clearingTombstones, setClearingTombstones] = useState(false);

  const [assignment, setAssignment] = useState<AssignmentSummary | null>(null);
  const [profiles, setProfiles] = useState<CourseGradingProfileRow[]>([]);
  const [staffOptions, setStaffOptions] = useState<StaffMemberOption[]>([]);
  const [savedPolicy, setSavedPolicy] = useState<AssignmentGradingPolicyRow | null>(null);
  const [activeSubmissionsCount, setActiveSubmissionsCount] = useState<number>(0);
  const [assignedReviewsCount, setAssignedReviewsCount] = useState<number>(0);
  const [disabledGraderReviewCount, setDisabledGraderReviewCount] = useState<number>(0);
  const [tombstonedSubmissionCount, setTombstonedSubmissionCount] = useState<number>(0);
  const [rubricChecksCount, setRubricChecksCount] = useState<number>(0);

  // Editable form state
  const [enabled, setEnabled] = useState(false);
  const [sourceMode, setSourceMode] = useState<"profile" | "custom">("profile");
  const [selectedProfileId, setSelectedProfileId] = useState<string>("");
  const [customPool, setCustomPool] = useState<AssigneePool>("graders");
  const [customSubsetIds, setCustomSubsetIds] = useState<string[]>([]);
  const [customDueHoursInput, setCustomDueHoursInput] = useState("72");
  const [excludeFromReminders, setExcludeFromReminders] = useState(false);
  const [initialSnapshot, setInitialSnapshot] = useState<FormSnapshot | null>(null);

  const applyCoverage = useCallback((coverage: AssignmentAutoAssignCoverage | null) => {
    setActiveSubmissionsCount(coverage?.eligible_submission_count ?? 0);
    setAssignedReviewsCount(coverage?.assigned_submission_count ?? 0);
    setDisabledGraderReviewCount(coverage?.disabled_grader_review_count ?? 0);
    setTombstonedSubmissionCount(coverage?.tombstoned_submission_count ?? 0);
    setRubricChecksCount(coverage?.rubric_checks_count ?? 0);
  }, []);

  const loadData = useCallback(async () => {
    setLoading(true);
    setLoadError(null);
    try {
      const [assignmentRes, policyRes, profilesRes, gradingRolesRes, coverageRes] = await Promise.all([
        supabase
          .from("assignments")
          .select("id, title, due_date, grading_rubric_id, minutes_due_after_lab, repo_mode, assignment_type")
          .eq("id", assignmentId)
          .eq("class_id", courseId)
          .single(),
        supabase
          .from("assignment_grading_policies")
          .select("*")
          .eq("assignment_id", assignmentId)
          .eq("class_id", courseId)
          .maybeSingle(),
        supabase
          .from("course_grading_profiles")
          .select("*")
          .eq("class_id", courseId)
          .order("is_default", { ascending: false })
          .order("name", { ascending: true }),
        supabase
          .from("class_roles")
          .select("id, role_capabilities!inner(capability)")
          .eq("class_id", courseId)
          .eq("role_capabilities.capability", "grade_submissions"),
        supabase.rpc("get_assignment_auto_assign_coverage", { p_assignment_id: assignmentId })
      ]);

      if (assignmentRes.error) throw assignmentRes.error;
      if (policyRes.error) throw policyRes.error;
      if (profilesRes.error) throw profilesRes.error;
      if (gradingRolesRes.error) throw gradingRolesRes.error;
      if (coverageRes.error) throw coverageRes.error;

      // PostgREST returns at most 1,000 rows per request, so page through active staff.
      const PAGE_SIZE = 1000;
      const allStaffRows: Array<{
        private_profile_id: string;
        role: string;
        class_role_id: number | null;
        profiles: { name: string | null } | { name: string | null }[] | null;
      }> = [];
      for (let from = 0; ; from += PAGE_SIZE) {
        const staffPageRes = await supabase
          .from("user_roles")
          .select("private_profile_id, role, class_role_id, profiles!user_roles_private_profile_id_fkey(name)")
          .eq("class_id", courseId)
          .eq("disabled", false)
          .in("role", ["instructor", "grader"])
          .order("private_profile_id", { ascending: true })
          .range(from, from + PAGE_SIZE - 1);
        if (staffPageRes.error) throw staffPageRes.error;
        const page = staffPageRes.data ?? [];
        allStaffRows.push(...page);
        if (page.length < PAGE_SIZE) break;
      }

      const loadedAssignment = assignmentRes.data as AssignmentSummary;
      const loadedPolicy = policyRes.data;
      const loadedProfiles = profilesRes.data ?? [];
      const gradingRoleIds = new Set((gradingRolesRes.data ?? []).map((r) => r.id));

      setAssignment(loadedAssignment);
      setSavedPolicy(loadedPolicy);
      setProfiles(loadedProfiles);

      const mappedStaff: StaffMemberOption[] = allStaffRows
        .map((row) => {
          const profile = Array.isArray(row.profiles) ? row.profiles[0] : row.profiles;
          return {
            private_profile_id: row.private_profile_id,
            role: row.role,
            name: (profile?.name as string | null)?.trim() || row.private_profile_id.slice(0, 8),
            can_grade_submissions: row.class_role_id != null && gradingRoleIds.has(row.class_role_id)
          };
        })
        .sort((a, b) => a.name.localeCompare(b.name));
      setStaffOptions(mappedStaff);

      // Hydrate form state from saved policy or sensible defaults
      let hydratedSnapshot: FormSnapshot;
      if (loadedPolicy) {
        const nextSourceMode: "profile" | "custom" = loadedPolicy.profile_id != null ? "profile" : "custom";
        const nextSelectedProfileId =
          loadedPolicy.profile_id != null
            ? String(loadedPolicy.profile_id)
            : loadedProfiles[0]
              ? String(loadedProfiles[0].id)
              : "";
        hydratedSnapshot = {
          enabled: loadedPolicy.enabled,
          sourceMode: nextSourceMode,
          selectedProfileId: nextSelectedProfileId,
          customPool: loadedPolicy.assignee_pool as AssigneePool,
          customSubsetIds: loadedPolicy.grader_subset_profile_ids ?? [],
          customDueHoursInput: String(loadedPolicy.review_due_hours),
          excludeFromReminders: loadedPolicy.exclude_from_reminders
        };
      } else {
        const defaultProf = loadedProfiles.find((p) => p.is_default) ?? loadedProfiles[0] ?? null;
        hydratedSnapshot = {
          enabled: false,
          sourceMode: defaultProf ? "profile" : "custom",
          selectedProfileId: defaultProf ? String(defaultProf.id) : "",
          customPool: "graders",
          customSubsetIds: [],
          customDueHoursInput: "72",
          excludeFromReminders: false
        };
      }
      setEnabled(hydratedSnapshot.enabled);
      setSourceMode(hydratedSnapshot.sourceMode);
      setSelectedProfileId(hydratedSnapshot.selectedProfileId);
      setCustomPool(hydratedSnapshot.customPool);
      setCustomSubsetIds(hydratedSnapshot.customSubsetIds);
      setCustomDueHoursInput(hydratedSnapshot.customDueHoursInput);
      setExcludeFromReminders(hydratedSnapshot.excludeFromReminders);
      setInitialSnapshot(hydratedSnapshot);

      applyCoverage((coverageRes.data as unknown as AssignmentAutoAssignCoverage | null) ?? null);
      setHydrated(true);
    } catch (err) {
      setLoadError(err instanceof Error ? err.message : "Failed to load auto-assignment settings.");
    } finally {
      setLoading(false);
    }
  }, [applyCoverage, assignmentId, courseId, supabase]);

  // Refreshes the run statistics and coverage after Run Now without resetting unsaved policy edits.
  // Returns false (after telling the user) if either read failed, so stale numbers are not passed
  // off as current.
  const refreshRunStatus = useCallback(async (): Promise<boolean> => {
    const [policyRes, coverageRes] = await Promise.all([
      supabase.from("assignment_grading_policies").select("*").eq("assignment_id", assignmentId).maybeSingle(),
      supabase.rpc("get_assignment_auto_assign_coverage", { p_assignment_id: assignmentId })
    ]);
    if (!policyRes.error) {
      setSavedPolicy(policyRes.data);
    }
    if (!coverageRes.error) {
      applyCoverage((coverageRes.data as unknown as AssignmentAutoAssignCoverage | null) ?? null);
    }
    const refreshError = policyRes.error ?? coverageRes.error;
    if (refreshError) {
      toaster.warning({
        title: "Could not refresh automation status",
        description: `${refreshError.message} The counts shown may be out of date; reload the tab to retry.`
      });
      return false;
    }
    return true;
  }, [applyCoverage, assignmentId, supabase]);

  useEffect(() => {
    void loadData();
  }, [loadData]);

  const staffSelectOptions: SelectOption[] = useMemo(() => {
    const eligibleStaff = staffOptions.filter((s) => isStaffEligibleForPool(s, customPool));
    const base = eligibleStaff.map((s) => ({
      value: s.private_profile_id,
      label: `${s.name} (${s.role})`
    }));
    const eligibleIds = new Set(base.map((o) => o.value));
    const allStaffById = new Map(staffOptions.map((s) => [s.private_profile_id, s]));
    for (const savedId of customSubsetIds) {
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
  }, [staffOptions, customPool, customSubsetIds]);

  const selectedCustomSubsetOptions = useMemo(
    () => staffSelectOptions.filter((opt) => customSubsetIds.includes(opt.value)),
    [staffSelectOptions, customSubsetIds]
  );

  const selectedProfile = useMemo(
    () => profiles.find((p) => String(p.id) === selectedProfileId) ?? null,
    [profiles, selectedProfileId]
  );

  const hasUnsavedChanges = useMemo(() => {
    if (!initialSnapshot) return false;
    if (enabled !== initialSnapshot.enabled) return true;
    if (excludeFromReminders !== initialSnapshot.excludeFromReminders) return true;
    if (sourceMode !== initialSnapshot.sourceMode) return true;

    if (sourceMode === "profile") {
      if (selectedProfileId !== initialSnapshot.selectedProfileId) return true;
    } else {
      if (customPool !== initialSnapshot.customPool) return true;
      if (customDueHoursInput !== initialSnapshot.customDueHoursInput) return true;
      if (customSubsetIds.length !== initialSnapshot.customSubsetIds.length) return true;
      const a = [...customSubsetIds].sort();
      const b = [...initialSnapshot.customSubsetIds].sort();
      if (a.some((v, idx) => v !== b[idx])) return true;
    }
    return false;
  }, [
    initialSnapshot,
    enabled,
    excludeFromReminders,
    sourceMode,
    selectedProfileId,
    customPool,
    customDueHoursInput,
    customSubsetIds
  ]);

  const handleSave = async () => {
    const useProfile = sourceMode === "profile";
    if (enabled && useProfile && !selectedProfile) {
      toaster.error({
        title: "Profile required",
        description: "Select a course grading profile or switch to a custom policy."
      });
      return;
    }

    const trimmedDueHours = customDueHoursInput.trim();
    const parsedDueHours = trimmedDueHours === "" ? Number.NaN : Number(trimmedDueHours);
    if (
      !useProfile &&
      (!Number.isInteger(parsedDueHours) || parsedDueHours < 0 || parsedDueHours > MAX_REVIEW_DUE_HOURS)
    ) {
      toaster.error({
        title: "Invalid review due offset",
        description: `Review due offset must be an integer between 0 and ${MAX_REVIEW_DUE_HOURS} hours.`
      });
      return;
    }

    if (enabled && !useProfile) {
      const subsetError = validateGraderSubsetForPool(customSubsetIds, customPool, staffOptions);
      if (subsetError) {
        toaster.error({
          title: "Invalid grader subset",
          description: subsetError
        });
        return;
      }
    }

    // A disabled policy in profile mode with no profile selected still stores an inline offset;
    // fall back to the saved one rather than sending an unparsable input.
    const resolvedDueHours =
      useProfile && selectedProfile
        ? selectedProfile.review_due_hours
        : Number.isInteger(parsedDueHours) && parsedDueHours >= 0 && parsedDueHours <= MAX_REVIEW_DUE_HOURS
          ? parsedDueHours
          : (savedPolicy?.review_due_hours ?? 72);

    setSaving(true);
    try {
      const payload = {
        assignment_id: assignmentId,
        class_id: courseId,
        enabled,
        profile_id: useProfile && selectedProfile ? selectedProfile.id : null,
        assignee_pool: useProfile && selectedProfile ? selectedProfile.assignee_pool : customPool,
        grader_subset_profile_ids:
          useProfile && selectedProfile ? selectedProfile.grader_subset_profile_ids : customSubsetIds,
        review_due_hours: resolvedDueHours,
        exclude_from_reminders: excludeFromReminders,
        last_error: null
      };

      const { data, error } = await supabase
        .from("assignment_grading_policies")
        .upsert(payload, { onConflict: "assignment_id" })
        .select("*")
        .single();

      if (error) throw error;
      setSavedPolicy(data);
      setInitialSnapshot({
        enabled,
        sourceMode,
        selectedProfileId,
        customPool,
        customSubsetIds: [...customSubsetIds],
        customDueHoursInput,
        excludeFromReminders
      });
      toaster.success({ title: "Auto-assignment policy saved" });
    } catch (err) {
      toaster.error({
        title: "Save failed",
        description: err instanceof Error ? err.message : "Could not save auto-assignment policy."
      });
    } finally {
      setSaving(false);
    }
  };

  const handleRunNow = async () => {
    setRunningNow(true);
    try {
      const { data, error } = await supabase.rpc("run_auto_assign_reviews_for_assignment", {
        p_assignment_id: assignmentId
      });
      if (error) throw error;

      const res = data as RunAutoAssignResult | null;
      if (!res) {
        toaster.info({ title: "Auto-assign completed" });
      } else if (res.status === "ok") {
        const assigned = res.assigned_count ?? 0;
        const skippedNotDue = res.skipped_not_due_count ?? 0;
        toaster.success({
          title: assigned > 0 ? `Assigned ${assigned} review${assigned === 1 ? "" : "s"}` : "No new reviews to assign",
          description:
            skippedNotDue > 0
              ? `${skippedNotDue} active submission${skippedNotDue === 1 ? "" : "s"} still before effective due date.`
              : assigned > 0
                ? "New review assignments are now visible in the Reviews tab."
                : "All eligible submissions past their due date are already assigned or completed."
        });
      } else if (res.status === "partial") {
        toaster.warning({
          title: `Assigned ${res.assigned_count ?? 0}, ${res.unassigned_count ?? 0} unassigned`,
          description: res.error ?? "Some submissions could not be matched to a conflict-free grader."
        });
      } else if (res.status === "waiting_config" || res.status === "error") {
        toaster.error({
          title: "Auto-assign could not complete",
          description: res.error ?? "Check assignment rubric and grader pool settings."
        });
      } else {
        toaster.info({
          title: "Auto-assign skipped",
          description:
            res.reason === "policy_disabled"
              ? "Enable and save the auto-assignment policy first."
              : (res.reason ?? "Nothing to process.")
        });
      }

      await refreshRunStatus();
      onAssignmentsUpdated?.();
    } catch (err) {
      toaster.error({
        title: "Run failed",
        description: err instanceof Error ? err.message : "Could not run auto-assignment."
      });
    } finally {
      setRunningNow(false);
    }
  };

  // Removes this assignment's "manually unassigned" records so automation assigns those
  // submissions again. Refreshes only the status and counts, leaving unsaved form edits alone.
  const handleClearTombstones = async () => {
    setClearingTombstones(true);
    try {
      const { data, error } = await supabase.rpc("clear_auto_assign_review_tombstones", {
        p_assignment_id: assignmentId
      });
      if (error) throw error;
      const cleared = data ?? 0;
      toaster.success({
        title: "Auto-assignment resumed",
        description:
          cleared > 0
            ? "Those submissions will be assigned on the next automatic run, or now with Run Auto-Assign Now."
            : "There were no manually unassigned submissions to resume."
      });
      await refreshRunStatus();
    } catch (err) {
      toaster.error({
        title: "Could not resume auto-assignment",
        description: err instanceof Error ? err.message : "Could not clear manually unassigned submissions."
      });
    } finally {
      setClearingTombstones(false);
    }
  };

  if (loading) {
    return (
      <Box py={6}>
        <Text fontSize="sm" color="fg.muted">
          Loading auto-assignment settings…
        </Text>
      </Box>
    );
  }

  if (loadError && !hydrated) {
    return (
      <Box py={4}>
        <Alert status="error" title="Could not load auto-assignment settings">
          <HStack justify="space-between" w="100%">
            <Text fontSize="sm">{loadError}</Text>
            <Button size="xs" variant="outline" onClick={() => void loadData()}>
              Retry
            </Button>
          </HStack>
        </Alert>
      </Box>
    );
  }

  const deadlinePassed = assignment?.due_date ? new Date(assignment.due_date).getTime() <= Date.now() : false;

  return (
    <VStack align="stretch" gap={4} pt={2}>
      {loadError && (
        <Alert status="error" title="Could not load auto-assignment settings">
          <HStack justify="space-between" w="100%">
            <Text fontSize="sm">{loadError}</Text>
            <Button size="xs" variant="outline" onClick={() => void loadData()}>
              Retry
            </Button>
          </HStack>
        </Alert>
      )}

      <Grid templateColumns={{ base: "1fr", lg: "2fr 1fr" }} gap={6} alignItems="start">
        {/* Left: Policy configuration */}
        <Card.Root>
          <Card.Header>
            <HStack justify="space-between" wrap="wrap" gap={2}>
              <VStack align="flex-start" gap={0}>
                <Heading size="md">Auto-Assignment Policy</Heading>
                <Text fontSize="sm" color="fg.muted">
                  Automatically distribute grading reviews after each student&rsquo;s effective due date passes.{" "}
                  <Link
                    href="https://docs.pawtograder.com/staff/assignments/grading-assignments#auto-assignment"
                    target="_blank"
                    rel="noopener noreferrer"
                    variant="underline"
                    color="fg.info"
                  >
                    Auto-assignment guide
                  </Link>
                  .
                </Text>
              </VStack>
              <Badge colorPalette={enabled ? "green" : "gray"} size="md">
                {enabled ? "Enabled" : "Off"}
              </Badge>
            </HStack>
          </Card.Header>
          <Card.Body>
            <VStack align="stretch" gap={5}>
              <Switch checked={enabled} onCheckedChange={(e) => setEnabled(Boolean(e.checked))} disabled={saving}>
                Automatically assign grading reviews after deadline
              </Switch>

              <Field.Root>
                <Field.Label>Configuration source</Field.Label>
                <HStack gap={2} wrap="wrap">
                  <Button
                    size="sm"
                    variant={sourceMode === "profile" ? "solid" : "outline"}
                    colorPalette={sourceMode === "profile" ? "blue" : "gray"}
                    onClick={() => {
                      setSourceMode("profile");
                      if (!selectedProfileId && profiles[0]) {
                        setSelectedProfileId(String(profiles[0].id));
                      }
                    }}
                    disabled={saving}
                  >
                    Use a course grading profile
                  </Button>
                  <Button
                    size="sm"
                    variant={sourceMode === "custom" ? "solid" : "outline"}
                    colorPalette={sourceMode === "custom" ? "blue" : "gray"}
                    onClick={() => setSourceMode("custom")}
                    disabled={saving}
                  >
                    Custom policy for this assignment
                  </Button>
                </HStack>
              </Field.Root>

              {sourceMode === "profile" ? (
                <VStack align="stretch" gap={3}>
                  {profiles.length === 0 ? (
                    <Alert status="info" title="No course grading profiles yet">
                      <VStack align="flex-start" gap={2}>
                        <Text fontSize="sm">
                          Create a reusable grading profile in Course Settings, or switch to a custom policy for this
                          assignment.
                        </Text>
                        <Link href={`/course/${courseId}/manage/course/grading-automation`}>
                          Manage Course Grading Profiles →
                        </Link>
                      </VStack>
                    </Alert>
                  ) : (
                    <>
                      <Field.Root>
                        <Field.Label>Course grading profile</Field.Label>
                        <ReportBlock>
                          <NativeSelect.Root disabled={saving}>
                            <NativeSelect.Field
                              value={selectedProfileId}
                              onChange={(e) => setSelectedProfileId(e.target.value)}
                            >
                              {profiles.map((p) => (
                                <option key={p.id} value={String(p.id)}>
                                  {p.name}
                                  {p.is_default ? " (Course Default)" : ""}
                                </option>
                              ))}
                            </NativeSelect.Field>
                            <NativeSelect.Indicator />
                          </NativeSelect.Root>
                        </ReportBlock>
                      </Field.Root>

                      {selectedProfile && (
                        <Box p={3} borderWidth="1px" borderRadius="md" bg="bg.subtle">
                          <VStack align="stretch" gap={1.5} fontSize="sm">
                            <HStack justify="space-between">
                              <Text color="fg.muted">Assignee pool</Text>
                              <Text fontWeight="medium">{poolLabel(selectedProfile.assignee_pool)}</Text>
                            </HStack>
                            <HStack justify="space-between">
                              <Text color="fg.muted">Grader subset</Text>
                              <Text fontWeight="medium">
                                {selectedProfile.grader_subset_profile_ids.length > 0
                                  ? `${selectedProfile.grader_subset_profile_ids.length} selected grader(s)`
                                  : "All eligible in pool"}
                              </Text>
                            </HStack>
                            <HStack justify="space-between">
                              <Text color="fg.muted">Review due offset</Text>
                              <Text fontWeight="medium">+{formatHoursDuration(selectedProfile.review_due_hours)}</Text>
                            </HStack>
                            <Separator my={1} />
                            <HStack justify="space-between" wrap="wrap" gap={2}>
                              <Text fontSize="xs" color="fg.muted">
                                Live-linked: future runs pick up profile edits automatically.
                              </Text>
                              <Link href={`/course/${courseId}/manage/course/grading-automation`}>
                                Manage profiles →
                              </Link>
                            </HStack>
                          </VStack>
                        </Box>
                      )}
                    </>
                  )}
                </VStack>
              ) : (
                <VStack align="stretch" gap={4} p={3} borderWidth="1px" borderRadius="md">
                  <Field.Root required>
                    <Field.Label>Assignee pool</Field.Label>
                    <NativeSelect.Root disabled={saving}>
                      <NativeSelect.Field
                        value={customPool}
                        onChange={(e) => setCustomPool(e.target.value as AssigneePool)}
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
                      {ASSIGNEE_POOL_OPTIONS.find((opt) => opt.value === customPool)?.description}
                    </Field.HelperText>
                  </Field.Root>

                  <Field.Root>
                    <Field.Label>Limit to specific graders (optional)</Field.Label>
                    <Box w="100%">
                      <Select<SelectOption, true>
                        isMulti
                        isDisabled={saving}
                        options={staffSelectOptions}
                        value={selectedCustomSubsetOptions}
                        placeholder="All eligible graders in pool (leave empty to include all)"
                        onChange={(selected) => setCustomSubsetIds(selected.map((opt) => opt.value))}
                      />
                    </Box>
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
                        value={customDueHoursInput}
                        onChange={(e) => setCustomDueHoursInput(e.target.value)}
                        disabled={saving}
                      />
                      <Text fontSize="sm" color="fg.muted">
                        {formatHoursDuration(Number(customDueHoursInput))}
                      </Text>
                    </HStack>
                    <Field.HelperText>
                      Graders get at least this many hours, counted from the latest of when the review is assigned, the
                      student&apos;s effective deadline, and when the submission arrived.
                    </Field.HelperText>
                  </Field.Root>
                </VStack>
              )}

              <Separator />

              <Checkbox
                checked={excludeFromReminders}
                onCheckedChange={(e) => setExcludeFromReminders(Boolean(e.checked))}
                disabled={saving}
              >
                Exclude this assignment from course grading reminders (before-due and overdue)
              </Checkbox>

              <HStack justify="space-between" wrap="wrap" gap={2}>
                <Text fontSize="xs" color="fg.muted">
                  Respects lab-section due dates, student extensions, grading conflicts, and late submissions.
                </Text>
                <Button colorPalette="green" loading={saving} onClick={() => void handleSave()}>
                  Save Policy
                </Button>
              </HStack>
            </VStack>
          </Card.Body>
        </Card.Root>

        {/* Right: Automation Status & Manual Run */}
        <VStack align="stretch" gap={4}>
          <Card.Root>
            <Card.Header>
              <Heading size="sm">Automation Status</Heading>
            </Card.Header>
            <Card.Body>
              <VStack align="stretch" gap={3} fontSize="sm">
                <HStack justify="space-between" align="flex-start">
                  <Text color="fg.muted">Deadline</Text>
                  <VStack align="flex-end" gap={0.5}>
                    <Text fontWeight="medium">{formatTimestamp(assignment?.due_date)}</Text>
                    <HStack gap={1}>
                      <Badge size="xs" colorPalette={deadlinePassed ? "green" : "blue"}>
                        {deadlinePassed ? "Passed" : "Upcoming"}
                      </Badge>
                      {assignment?.minutes_due_after_lab != null && (
                        <Badge size="xs" colorPalette="purple">
                          Lab-based
                        </Badge>
                      )}
                    </HStack>
                  </VStack>
                </HStack>

                <HStack justify="space-between">
                  <Text color="fg.muted">Grading rubric</Text>
                  <Badge
                    size="xs"
                    colorPalette={assignment?.grading_rubric_id && rubricChecksCount > 0 ? "green" : "orange"}
                  >
                    {!assignment?.grading_rubric_id
                      ? "Not set"
                      : rubricChecksCount > 0
                        ? `Ready (${rubricChecksCount} check${rubricChecksCount === 1 ? "" : "s"})`
                        : "Empty (0 checks)"}
                  </Badge>
                </HStack>

                <HStack justify="space-between">
                  <Text color="fg.muted">Assigned / Active submissions</Text>
                  <Text fontWeight="medium">
                    {assignedReviewsCount} / {activeSubmissionsCount}
                  </Text>
                </HStack>

                {tombstonedSubmissionCount > 0 && (
                  <HStack justify="space-between" align="flex-start" gap={2}>
                    <Text fontSize="xs" color="fg.muted">
                      {tombstonedSubmissionCount} manually unassigned submission
                      {tombstonedSubmissionCount === 1 ? "" : "s"} will not be re-assigned automatically, including
                      later resubmissions by the same student or group. Reviews removed before auto-assignment was
                      turned on count too.
                    </Text>
                    <Button
                      size="xs"
                      variant="outline"
                      onClick={() => void handleClearTombstones()}
                      loading={clearingTombstones}
                      disabled={clearingTombstones}
                    >
                      Resume auto-assignment
                    </Button>
                  </HStack>
                )}

                {disabledGraderReviewCount > 0 && (
                  <Alert status="warning" title="Disabled grader has open reviews">
                    <Text fontSize="xs">
                      {disabledGraderReviewCount} incomplete review
                      {disabledGraderReviewCount === 1 ? " is" : "s are"} assigned to a disabled staff member and must
                      be reassigned manually.
                    </Text>
                  </Alert>
                )}

                <Separator />

                <HStack justify="space-between">
                  <Text color="fg.muted">Last run</Text>
                  <Text fontWeight="medium">{formatTimestamp(savedPolicy?.last_run_at)}</Text>
                </HStack>

                {savedPolicy?.last_run_at && (
                  <HStack justify="space-between">
                    <Text color="fg.muted">Last run result</Text>
                    <Text fontWeight="medium">
                      {savedPolicy.last_assigned_count} assigned, {savedPolicy.last_unassigned_count} unassigned
                    </Text>
                  </HStack>
                )}

                {savedPolicy?.last_error && (
                  <Alert status="warning" title="Attention needed">
                    <ReportBlock>
                      <Text fontSize="xs">{savedPolicy.last_error}</Text>
                    </ReportBlock>
                  </Alert>
                )}

                {(!assignment?.grading_rubric_id || rubricChecksCount === 0) && (
                  <Alert status="info" title="No grading rubric checks yet">
                    <Text fontSize="xs">
                      Add at least one check to this assignment&rsquo;s grading rubric before auto-assignment runs.
                      Autograder-only assignments with empty placeholder rubrics are skipped automatically.
                    </Text>
                  </Alert>
                )}

                <Separator />

                <Button
                  variant="outline"
                  colorPalette="blue"
                  loading={runningNow}
                  disabled={
                    !savedPolicy?.enabled ||
                    hasUnsavedChanges ||
                    !assignment?.grading_rubric_id ||
                    rubricChecksCount === 0
                  }
                  onClick={() => void handleRunNow()}
                >
                  <FiPlay /> Run Auto-Assign Now
                </Button>

                {hasUnsavedChanges && (
                  <Text fontSize="xs" color="fg.muted">
                    Save your policy changes before running auto-assignment manually.
                  </Text>
                )}
                {!hasUnsavedChanges && !savedPolicy?.enabled && (
                  <Text fontSize="xs" color="fg.muted">
                    Enable and save auto-assignment to run now or on the 5-minute schedule.
                  </Text>
                )}
              </VStack>
            </Card.Body>
          </Card.Root>
        </VStack>
      </Grid>
    </VStack>
  );
}
