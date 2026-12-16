"use client";

import { ReportBlock } from "@/components/bugReport/ReportBlock";
import { Alert } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { toaster } from "@/components/ui/toaster";
import { useAssignmentController, useRubrics } from "@/hooks/useAssignment";
import { useCourse, useUserRolesWithProfiles } from "@/hooks/useCourseController";
import { invalidateAssignmentPrairieTestExamCache } from "@/hooks/usePrairieTestExam";
import { buildCbtfExamStartPath } from "@/lib/prairietest/requestIp";
import { appendTimezoneOffset, toDateTimeLocalValue } from "@/lib/utils";
import { createClient } from "@/utils/supabase/client";
import type { Database } from "@/utils/supabase/SupabaseTypes";
import {
  Badge,
  Box,
  CardBody,
  CardHeader,
  CardRoot,
  CardTitle,
  Checkbox,
  Code,
  Container,
  Field,
  Flex,
  Heading,
  HStack,
  Input,
  NativeSelectField,
  NativeSelectRoot,
  Spinner,
  Switch,
  Table,
  Text,
  VStack
} from "@chakra-ui/react";
import { Select } from "chakra-react-select";
import Link from "next/link";
import { useParams } from "next/navigation";
import { useCallback, useEffect, useMemo, useState } from "react";
import { LuCheck } from "react-icons/lu";

type ExamBinding = Database["public"]["Tables"]["assignment_prairietest_exams"]["Row"];
type AttemptRow = Database["public"]["Tables"]["prairietest_exam_attempts"]["Row"];
type AllowAccessRow = Database["public"]["Tables"]["prairietest_allow_access"]["Row"];
type OverrideRow = Database["public"]["Tables"]["assignment_prairietest_overrides"]["Row"];

interface ReadinessSummary {
  active_students: number;
  provisioned_students: number;
  submissions_with_answer_keys: number;
  missing_students_count: number;
  missing_students_sample: string[];
}

const PAGE_SIZE = 500;

async function fetchAllPages<T>(
  queryPage: (from: number, to: number) => PromiseLike<{ data: T[] | null; error: { message: string } | null }>
): Promise<{ data: T[]; error: string | null }> {
  const rows: T[] = [];
  for (let offset = 0; ; offset += PAGE_SIZE) {
    const { data, error } = await queryPage(offset, offset + PAGE_SIZE - 1);
    if (error) {
      return { data: rows, error: error.message };
    }
    const batch = data ?? [];
    rows.push(...batch);
    if (batch.length < PAGE_SIZE) {
      break;
    }
  }
  return { data: rows, error: null };
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function attemptBadgePalette(state: string): string {
  switch (state) {
    case "active":
      return "green";
    case "submitted":
      return "blue";
    case "expired":
      return "purple";
    case "waiting_for_submission":
      return "orange";
    case "revoked":
      return "red";
    default:
      return "gray";
  }
}

export default function AssignmentPrairieTestPage() {
  const { course_id, assignment_id } = useParams();
  const classId = Number.parseInt(course_id as string, 10);
  const assignmentId = Number.parseInt(assignment_id as string, 10);

  const { assignment } = useAssignmentController();
  const course = useCourse();
  const timezone = course?.time_zone || "America/New_York";
  const rubrics = useRubrics();
  const roles = useUserRolesWithProfiles();

  const candidateReleaseRubrics = useMemo(
    () => (rubrics ?? []).filter((r) => r.review_round === "grading-review" || r.review_round === "code-walk"),
    [rubrics]
  );

  const activeStudents = useMemo(
    () =>
      roles
        .filter((r) => r.role === "student" && !r.disabled && r.private_profile_id)
        .map((r) => ({
          profileId: r.private_profile_id as string,
          name: r.profiles?.name ?? "Unknown student"
        }))
        .sort((a, b) => a.name.localeCompare(b.name)),
    [roles]
  );

  const studentNameByProfile = useMemo(() => {
    const map = new Map<string, string>();
    for (const s of activeStudents) {
      map.set(s.profileId, s.name);
    }
    return map;
  }, [activeStudents]);

  // Binding form state
  const [binding, setBinding] = useState<ExamBinding | null>(null);
  const [examUuid, setExamUuid] = useState("");
  const [releaseRubricId, setReleaseRubricId] = useState<string>("");
  const [freezeOnStart, setFreezeOnStart] = useState(true);
  const [provisionedExam, setProvisionedExam] = useState(false);
  const [enabled, setEnabled] = useState(true);

  // Operational state
  const [attempts, setAttempts] = useState<AttemptRow[]>([]);
  const [allowRows, setAllowRows] = useState<AllowAccessRow[]>([]);
  const [overrides, setOverrides] = useState<OverrideRow[]>([]);
  const [frozenBySubmission, setFrozenBySubmission] = useState<Map<number, string | null>>(new Map());
  const [readiness, setReadiness] = useState<ReadinessSummary | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);

  // Override form state
  const [overrideStudent, setOverrideStudent] = useState<{ label: string; value: string } | null>(null);
  const [overrideBypassCidr, setOverrideBypassCidr] = useState(true);
  const [overrideCidrsInput, setOverrideCidrsInput] = useState("");
  const [overrideStart, setOverrideStart] = useState("");
  const [overrideEnd, setOverrideEnd] = useState("");
  const [overrideReason, setOverrideReason] = useState("");

  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);

  const isNoRepo = assignment?.repo_mode === "none";

  const customStartUrl = useMemo(() => {
    if (!Number.isFinite(classId) || !Number.isFinite(assignmentId)) return "";
    const configuredOrigin = (process.env.NEXT_PUBLIC_PAWTOGRADER_WEB_URL || "").replace(/\/$/, "");
    const origin = configuredOrigin || (typeof window !== "undefined" ? window.location.origin : "");
    return `${origin}${buildCbtfExamStartPath(classId, assignmentId)}`;
  }, [classId, assignmentId]);

  const handleCopyStartUrl = async () => {
    if (!customStartUrl) return;
    try {
      await navigator.clipboard.writeText(customStartUrl);
      toaster.success({ title: "PrairieTest Start URL copied to clipboard" });
    } catch {
      toaster.error({ title: "Copy failed", description: "Select and copy the Start URL manually." });
    }
  };

  const load = useCallback(async () => {
    if (!Number.isFinite(assignmentId) || !Number.isFinite(classId)) return;
    setLoading(true);
    setLoadError(null);
    const supabase = createClient();

    const [bindingRes, attemptsRes, overridesRes, readinessRes] = await Promise.all([
      supabase.from("assignment_prairietest_exams").select("*").eq("assignment_id", assignmentId).maybeSingle(),
      fetchAllPages<AttemptRow>((from, to) =>
        supabase
          .from("prairietest_exam_attempts")
          .select("*")
          .eq("assignment_id", assignmentId)
          .order("updated_at", { ascending: false })
          .order("id", { ascending: false })
          .range(from, to)
      ),
      fetchAllPages<OverrideRow>((from, to) =>
        supabase
          .from("assignment_prairietest_overrides")
          .select("*")
          .eq("assignment_id", assignmentId)
          .order("updated_at", { ascending: false })
          .order("id", { ascending: false })
          .range(from, to)
      ),
      // Aggregate RPC avoids PostgREST 1,000-row truncation on large courses (Codex H10)
      supabase.rpc("get_assignment_prairietest_readiness", {
        p_assignment_id: assignmentId
      })
    ]);

    const errors: string[] = [];
    if (bindingRes.error) errors.push(`binding: ${bindingRes.error.message}`);
    if (attemptsRes.error) errors.push(`attempts: ${attemptsRes.error}`);
    if (overridesRes.error) errors.push(`overrides: ${overridesRes.error}`);
    if (readinessRes.error) errors.push(`readiness: ${readinessRes.error.message}`);

    const b = bindingRes.data ?? null;
    setBinding(b);
    if (b) {
      setExamUuid(b.exam_uuid);
      setReleaseRubricId(String(b.release_rubric_id));
      setFreezeOnStart(b.freeze_submission_on_exam_start);
      setProvisionedExam(b.hide_submission_until_exam_access && b.disallow_student_uploads);
      setEnabled(b.enabled);
    }

    const loadedAttempts = attemptsRes.data ?? [];
    setAttempts(loadedAttempts);
    setOverrides(overridesRes.data ?? []);

    if (readinessRes.data && typeof readinessRes.data === "object" && !Array.isArray(readinessRes.data)) {
      setReadiness(readinessRes.data as unknown as ReadinessSummary);
    } else {
      setReadiness(null);
    }

    // Fetch frozen status only for submissions referenced by loaded attempts (in bounded chunks of 100)
    const attemptSubIds = Array.from(
      new Set(loadedAttempts.map((a) => a.submission_id).filter((id): id is number => id != null))
    );
    const frozenMap = new Map<number, string | null>();
    for (let i = 0; i < attemptSubIds.length; i += 100) {
      const chunk = attemptSubIds.slice(i, i + 100);
      const { data: subChunk, error: subErr } = await supabase
        .from("submissions")
        .select("id, frozen_at")
        .in("id", chunk);
      if (subErr) {
        errors.push(`submissions: ${subErr.message}`);
      } else {
        for (const s of subChunk ?? []) {
          frozenMap.set(s.id, s.frozen_at);
        }
      }
    }
    setFrozenBySubmission(frozenMap);

    if (b) {
      const allowRes = await fetchAllPages<AllowAccessRow>((from, to) =>
        supabase
          .from("prairietest_allow_access")
          .select("*")
          .eq("class_id", classId)
          .eq("exam_uuid", b.exam_uuid)
          .is("resolved_profile_id", null)
          .order("updated_at", { ascending: false })
          .order("id", { ascending: false })
          .range(from, to)
      );
      if (allowRes.error) {
        errors.push(`allow_access: ${allowRes.error}`);
      }
      setAllowRows(allowRes.data);
    } else {
      setAllowRows([]);
    }

    if (errors.length > 0) {
      setLoadError(errors.join("; "));
    }
    setLoading(false);
  }, [assignmentId, classId]);

  // Select default release rubric ONLY once when no binding exists and none is picked yet (Codex H2)
  useEffect(() => {
    if (!binding && candidateReleaseRubrics.length > 0) {
      setReleaseRubricId((prev) => prev || String(candidateReleaseRubrics[0].id));
    }
  }, [binding, candidateReleaseRubrics]);

  useEffect(() => {
    void load();
  }, [load]);

  const handleSaveBinding = async (e: React.FormEvent) => {
    e.preventDefault();
    const trimmedUuid = examUuid.trim();
    if (!UUID_RE.test(trimmedUuid)) {
      toaster.error({ title: "Invalid Exam UUID", description: "Paste the UUID from PrairieTest (xxxxxxxx-xxxx-…)." });
      return;
    }
    const parsedRubricId = Number.parseInt(releaseRubricId, 10);
    if (!Number.isFinite(parsedRubricId)) {
      toaster.error({
        title: "Release rubric required",
        description: "Select either the grading review or a code-walk rubric."
      });
      return;
    }
    if (provisionedExam && !isNoRepo) {
      toaster.error({
        title: "No-repository mode required",
        description: "Instructor-provisioned unique exams require assignment repo_mode = 'none'."
      });
      return;
    }

    setSaving(true);
    try {
      const supabase = createClient();
      const { error } = await supabase.rpc("upsert_assignment_prairietest_exam", {
        p_assignment_id: assignmentId,
        p_exam_uuid: trimmedUuid,
        p_release_rubric_id: parsedRubricId,
        p_freeze_submission_on_exam_start: freezeOnStart,
        p_hide_submission_until_exam_access: provisionedExam,
        p_disallow_student_uploads: provisionedExam,
        p_enabled: enabled
      });
      if (error) {
        toaster.error({ title: "Failed to save PrairieTest exam link", description: error.message });
      } else {
        invalidateAssignmentPrairieTestExamCache(assignmentId);
        toaster.success({ title: "PrairieTest exam link saved" });
        await load();
      }
    } finally {
      setSaving(false);
    }
  };

  const handleDeleteBinding = async () => {
    if (!window.confirm("Unlink this assignment from PrairieTest?")) return;
    setSaving(true);
    try {
      const supabase = createClient();
      const { error } = await supabase.rpc("delete_assignment_prairietest_exam", {
        p_assignment_id: assignmentId,
        p_force: false
      });
      if (error) {
        toaster.error({ title: "Could not unlink exam", description: error.message });
      } else {
        invalidateAssignmentPrairieTestExamCache(assignmentId);
        toaster.success({ title: "PrairieTest exam link removed" });
        setBinding(null);
        setExamUuid("");
        await load();
      }
    } finally {
      setSaving(false);
    }
  };

  const handleReconcile = async () => {
    setSaving(true);
    try {
      const supabase = createClient();
      const { data, error } = await supabase.rpc("reconcile_prairietest_attempts", { p_assignment_id: assignmentId });
      if (error) {
        toaster.error({ title: "Reconciliation failed", description: error.message });
      } else {
        toaster.success({
          title: "Reconciliation complete",
          description: typeof data === "object" && data ? JSON.stringify(data) : undefined
        });
        await load();
      }
    } finally {
      setSaving(false);
    }
  };

  const handleUnfreeze = async (submissionId: number) => {
    if (!window.confirm(`Unfreeze submission #${submissionId}? Newer commits/uploads may then become active.`)) return;
    setSaving(true);
    try {
      const supabase = createClient();
      const { error } = await supabase.rpc("unfreeze_submission", { p_submission_id: submissionId });
      if (error) {
        toaster.error({ title: "Failed to unfreeze submission", description: error.message });
      } else {
        toaster.success({ title: `Submission #${submissionId} unfrozen` });
        await load();
      }
    } finally {
      setSaving(false);
    }
  };

  const handleSaveOverride = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!overrideStudent) {
      toaster.error({ title: "Select a student" });
      return;
    }
    if ((overrideStart && !overrideEnd) || (!overrideStart && overrideEnd)) {
      toaster.error({
        title: "Incomplete manual window",
        description: "Provide both a start and end time, or leave both blank."
      });
      return;
    }
    const cidrs = overrideCidrsInput
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);

    setSaving(true);
    try {
      const supabase = createClient();
      const { data: userRes } = await supabase.auth.getUser();
      if (!userRes.user) {
        toaster.error({ title: "Not authenticated" });
        return;
      }
      const startIso = overrideStart ? appendTimezoneOffset(overrideStart, timezone) : null;
      const endIso = overrideEnd ? appendTimezoneOffset(overrideEnd, timezone) : null;

      const { error } = await supabase.from("assignment_prairietest_overrides").upsert(
        {
          class_id: classId,
          assignment_id: assignmentId,
          profile_id: overrideStudent.value,
          bypass_cidr: overrideBypassCidr,
          override_cidr_blocks: cidrs.length > 0 ? cidrs : null,
          manual_access_start: startIso,
          manual_access_end: endIso,
          reason: overrideReason.trim() || null,
          created_by: userRes.user.id
        },
        { onConflict: "assignment_id,profile_id" }
      );
      if (error) {
        toaster.error({ title: "Failed to save override", description: error.message });
      } else {
        toaster.success({ title: `Saved override for ${overrideStudent.label}` });
        setOverrideStudent(null);
        setOverrideBypassCidr(true);
        setOverrideCidrsInput("");
        setOverrideStart("");
        setOverrideEnd("");
        setOverrideReason("");
        await load();
      }
    } finally {
      setSaving(false);
    }
  };

  const handleDeleteOverride = async (id: number) => {
    if (!window.confirm("Delete this DAS/manual override? Active manual-only access will end immediately.")) return;
    setSaving(true);
    try {
      const supabase = createClient();
      const { error } = await supabase.from("assignment_prairietest_overrides").delete().eq("id", id);
      if (error) {
        toaster.error({ title: "Failed to delete override", description: error.message });
      } else {
        toaster.success({ title: "Override removed" });
        await load();
      }
    } finally {
      setSaving(false);
    }
  };

  const unmatchedAllowRows = useMemo(() => allowRows.filter((r) => !r.resolved_profile_id), [allowRows]);
  const missingProvisionedCount = readiness ? readiness.missing_students_count : null;

  return (
    <Container maxW="6xl" py={4}>
      <VStack align="stretch" gap={6}>
        <Flex justify="space-between" align="center" flexWrap="wrap" gap={3}>
          <Box>
            <Heading size="lg">PrairieTest CBTF Exam</Heading>
            <Text fontSize="sm" color="fg.muted">
              Link this assignment&apos;s self-review to a PrairieTest exam, monitor CBTF sessions, and manage DAS
              overrides.
            </Text>
          </Box>
          <Button asChild size="sm" variant="outline">
            <Link href={`/course/${classId}/manage/course/prairietest`}>Course Webhook Settings</Link>
          </Button>
        </Flex>

        {loadError && (
          <Alert status="error" title="Some PrairieTest data could not be loaded">
            <Text fontSize="xs" mt={1}>
              {loadError}
            </Text>
          </Alert>
        )}

        {loading && !assignment ? (
          <Flex justify="center" py={10}>
            <Spinner />
          </Flex>
        ) : (
          <>
            <CardRoot>
              <CardHeader>
                <Flex justify="space-between" align="center">
                  <CardTitle>Exam Binding Configuration</CardTitle>
                  {binding && (
                    <Badge colorPalette={binding.enabled ? "green" : "gray"}>
                      {binding.enabled ? "Linked & Enabled" : "Paused"}
                    </Badge>
                  )}
                </Flex>
              </CardHeader>
              <CardBody>
                <Box as="form" onSubmit={handleSaveBinding}>
                  <VStack align="stretch" gap={4}>
                    {!assignment?.self_review_rubric_id && (
                      <Alert
                        status="warning"
                        title="No self-review rubric configured yet. Create a self-review rubric on the Configure Rubric page before linking to PrairieTest."
                      />
                    )}
                    <Field.Root>
                      <Field.Label>PrairieTest Custom Start URL</Field.Label>
                      <HStack gap={2} flexWrap="wrap">
                        <Code p={2} borderRadius="md" fontSize="xs" wordBreak="break-all" flex="1">
                          {customStartUrl}
                        </Code>
                        <Button type="button" size="sm" variant="outline" onClick={() => void handleCopyStartUrl()}>
                          Copy Start URL
                        </Button>
                      </HStack>
                      <Field.HelperText>
                        Paste this URL into PrairieTest&apos;s <strong>Custom start URL</strong> field for this exam.
                        After CBTF check-in, PrairieTest redirects students here and Pawtograder launches them straight
                        into their proctored self-review.
                      </Field.HelperText>
                    </Field.Root>

                    <Field.Root required>
                      <Field.Label>PrairieTest Exam UUID</Field.Label>
                      <Input
                        placeholder="e.g. f76d939a-08a9-455b-b12d-72e48577e112"
                        value={examUuid}
                        onChange={(e) => setExamUuid(e.target.value)}
                      />
                      <Field.HelperText>
                        Copied from PrairieTest&apos;s exam settings. Each exam UUID maps 1:1 to one assignment in this
                        course.
                      </Field.HelperText>
                    </Field.Root>

                    <Field.Root required>
                      <Field.Label>Graded &amp; Released By Rubric</Field.Label>
                      <NativeSelectRoot>
                        <NativeSelectField value={releaseRubricId} onChange={(e) => setReleaseRubricId(e.target.value)}>
                          <option value="">Select a grading or code-walk rubric…</option>
                          {candidateReleaseRubrics.map((r) => (
                            <option key={r.id} value={String(r.id)}>
                              {r.name} ({r.review_round})
                            </option>
                          ))}
                        </NativeSelectField>
                      </NativeSelectRoot>
                      <Field.HelperText>
                        The self-review rubric (and unique exam submission) stays hidden after the student&apos;s CBTF
                        window ends until their review on this rubric is released.
                      </Field.HelperText>
                    </Field.Root>

                    <Checkbox.Root
                      checked={freezeOnStart}
                      onCheckedChange={(d) => setFreezeOnStart(Boolean(d.checked))}
                    >
                      <Checkbox.HiddenInput />
                      <Checkbox.Control>
                        <LuCheck />
                      </Checkbox.Control>
                      <Checkbox.Label>
                        Freeze active submission on CBTF check-in (later pushes are recorded inactive)
                      </Checkbox.Label>
                    </Checkbox.Root>

                    <Checkbox.Root
                      checked={provisionedExam}
                      disabled={!isNoRepo}
                      onCheckedChange={(d) => setProvisionedExam(Boolean(d.checked))}
                    >
                      <Checkbox.HiddenInput />
                      <Checkbox.Control>
                        <LuCheck />
                      </Checkbox.Control>
                      <Checkbox.Label>
                        Instructor-provisioned unique exam (hide submission until CBTF access &amp; disable student
                        uploads; requires no-repository mode)
                      </Checkbox.Label>
                    </Checkbox.Root>

                    {provisionedExam && (
                      <Box p={3} bg="bg.subtle" borderRadius="md" borderWidth="1px">
                        <Text fontSize="xs" color="fg.muted" mb={1}>
                          Provision per-student exam files and staff-only criterion answer keys via the Operator CLI:
                        </Text>
                        <Code fontSize="xs" p={1.5} display="block">
                          pawtograder submissions import-exam --class {classId} --assignment {assignmentId} --manifest
                          manifest.json --dry-run
                        </Code>
                      </Box>
                    )}

                    <Switch.Root checked={enabled} onCheckedChange={(d) => setEnabled(Boolean(d.checked))}>
                      <Switch.HiddenInput />
                      <Switch.Control>
                        <Switch.Thumb />
                      </Switch.Control>
                      <Switch.Label fontSize="sm">Exam link enabled</Switch.Label>
                    </Switch.Root>

                    <HStack gap={2}>
                      <Button type="submit" colorPalette="blue" size="sm" loading={saving}>
                        {binding ? "Update Exam Link" : "Link PrairieTest Exam"}
                      </Button>
                      {binding && (
                        <Button
                          type="button"
                          colorPalette="red"
                          variant="outline"
                          size="sm"
                          loading={saving}
                          onClick={() => void handleDeleteBinding()}
                        >
                          Unlink Exam
                        </Button>
                      )}
                    </HStack>
                  </VStack>
                </Box>
              </CardBody>
            </CardRoot>

            {binding?.hide_submission_until_exam_access && (
              <CardRoot>
                <CardHeader>
                  <CardTitle>Unique Exam Provisioning Readiness</CardTitle>
                </CardHeader>
                <CardBody>
                  {readiness ? (
                    <VStack align="stretch" gap={2}>
                      <HStack gap={4} flexWrap="wrap">
                        <Badge colorPalette={missingProvisionedCount === 0 ? "green" : "orange"} size="md">
                          Submissions: {readiness.provisioned_students} / {readiness.active_students} active students
                        </Badge>
                        <Badge colorPalette="blue" size="md">
                          Submissions with answer keys: {readiness.submissions_with_answer_keys}
                        </Badge>
                      </HStack>
                      {missingProvisionedCount != null && missingProvisionedCount > 0 && (
                        <Text fontSize="xs" color="fg.muted">
                          Missing provisioned submission ({missingProvisionedCount}):{" "}
                          {(readiness.missing_students_sample ?? []).slice(0, 15).join(", ")}
                          {missingProvisionedCount > 15 ? "…" : ""}
                        </Text>
                      )}
                    </VStack>
                  ) : (
                    <Text fontSize="sm" color="fg.muted">
                      Readiness metrics unavailable. Refresh to retry.
                    </Text>
                  )}
                </CardBody>
              </CardRoot>
            )}

            {binding && (
              <>
                <CardRoot>
                  <CardHeader>
                    <Flex justify="space-between" align="center" flexWrap="wrap" gap={2}>
                      <Box>
                        <CardTitle>CBTF Exam Sessions &amp; Attempts ({attempts.length})</CardTitle>
                        <Text fontSize="xs" color="fg.muted">
                          Tracks durable student attempts bound to frozen submissions and isolated self-reviews.
                        </Text>
                      </Box>
                      <HStack gap={2}>
                        <Button size="sm" variant="outline" loading={saving} onClick={() => void handleReconcile()}>
                          Reconcile Waiting Attempts
                        </Button>
                        <Button size="sm" variant="outline" loading={loading} onClick={() => void load()}>
                          Refresh
                        </Button>
                      </HStack>
                    </Flex>
                  </CardHeader>
                  <CardBody>
                    <VStack align="stretch" gap={4}>
                      {unmatchedAllowRows.length > 0 && (
                        <Alert
                          status="warning"
                          title={`${unmatchedAllowRows.length} PrairieTest allow_access session(s) could not be matched to a student in this course`}
                        >
                          <Text fontSize="xs" mt={1}>
                            Unmatched UIDs:{" "}
                            <ReportBlock>{unmatchedAllowRows.map((r) => r.user_uid).join(", ")}</ReportBlock>
                          </Text>
                        </Alert>
                      )}

                      {attempts.length === 0 ? (
                        <Text fontSize="sm" color="fg.muted">
                          No students have checked in for this exam yet.
                        </Text>
                      ) : (
                        <Box overflowX="auto">
                          <Table.Root size="sm" variant="outline">
                            <Table.Header>
                              <Table.Row>
                                <Table.ColumnHeader>Student</Table.ColumnHeader>
                                <Table.ColumnHeader>State</Table.ColumnHeader>
                                <Table.ColumnHeader>Effective Window</Table.ColumnHeader>
                                <Table.ColumnHeader>Reopens</Table.ColumnHeader>
                                <Table.ColumnHeader>Bound Submission</Table.ColumnHeader>
                              </Table.Row>
                            </Table.Header>
                            <Table.Body>
                              {attempts.map((a) => {
                                const frozenAt = a.submission_id ? frozenBySubmission.get(a.submission_id) : null;
                                return (
                                  <Table.Row key={a.id}>
                                    <Table.Cell fontWeight="medium">
                                      {studentNameByProfile.get(a.student_profile_id) ?? a.student_profile_id}
                                    </Table.Cell>
                                    <Table.Cell>
                                      <HStack gap={1.5}>
                                        <Badge colorPalette={attemptBadgePalette(a.state)}>{a.state}</Badge>
                                        {a.completion_source && (
                                          <Text fontSize="xs" color="fg.muted">
                                            ({a.completion_source})
                                          </Text>
                                        )}
                                      </HStack>
                                    </Table.Cell>
                                    <Table.Cell fontSize="xs">
                                      {new Date(a.effective_start).toLocaleString()} →{" "}
                                      {new Date(a.effective_end).toLocaleString()}
                                    </Table.Cell>
                                    <Table.Cell fontSize="xs">{a.reopen_count}</Table.Cell>
                                    <Table.Cell>
                                      {a.submission_id ? (
                                        <HStack gap={2}>
                                          <Link
                                            href={`/course/${classId}/assignments/${assignmentId}/submissions/${a.submission_id}/files`}
                                            style={{ textDecoration: "underline", fontSize: "0.75rem" }}
                                          >
                                            Submission #{a.submission_id}
                                          </Link>
                                          {frozenAt && (
                                            <>
                                              <Badge size="xs" colorPalette="cyan">
                                                Frozen
                                              </Badge>
                                              <Button
                                                size="xs"
                                                variant="ghost"
                                                onClick={() => void handleUnfreeze(a.submission_id!)}
                                              >
                                                Unfreeze
                                              </Button>
                                            </>
                                          )}
                                        </HStack>
                                      ) : (
                                        <Text fontSize="xs" color="fg.error">
                                          Missing submission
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
                  </CardBody>
                </CardRoot>

                <CardRoot>
                  <CardHeader>
                    <CardTitle>DAS &amp; Manual Access Overrides ({overrides.length})</CardTitle>
                    <Text fontSize="xs" color="fg.muted">
                      Grant CIDR bypasses, alternate testing-room IP ranges, or manual exam windows for DAS students or
                      emergency webhook recovery.
                    </Text>
                  </CardHeader>
                  <CardBody>
                    <VStack align="stretch" gap={5}>
                      <Box
                        as="form"
                        onSubmit={handleSaveOverride}
                        p={4}
                        borderWidth="1px"
                        borderRadius="md"
                        bg="bg.subtle"
                      >
                        <VStack align="stretch" gap={3}>
                          <Field.Root required>
                            <Field.Label>Student</Field.Label>
                            <Box w="100%">
                              <Select
                                isClearable
                                placeholder="Select student…"
                                value={overrideStudent}
                                options={activeStudents.map((s) => ({ label: s.name, value: s.profileId }))}
                                onChange={(opt) =>
                                  setOverrideStudent((opt as { label: string; value: string } | null) ?? null)
                                }
                              />
                            </Box>
                          </Field.Root>

                          <Checkbox.Root
                            checked={overrideBypassCidr}
                            onCheckedChange={(d) => setOverrideBypassCidr(Boolean(d.checked))}
                          >
                            <Checkbox.HiddenInput />
                            <Checkbox.Control>
                              <LuCheck />
                            </Checkbox.Control>
                            <Checkbox.Label>Bypass CIDR check (allow from any IP address)</Checkbox.Label>
                          </Checkbox.Root>

                          <Field.Root>
                            <Field.Label>Additional Allowed CIDR Blocks (optional, comma-separated)</Field.Label>
                            <Input
                              placeholder="e.g. 192.17.180.0/24, 130.126.247.14/32"
                              value={overrideCidrsInput}
                              onChange={(e) => setOverrideCidrsInput(e.target.value)}
                            />
                          </Field.Root>

                          <Flex gap={3} flexWrap="wrap">
                            <Field.Root flex="1" minW="220px">
                              <Field.Label>Manual Window Start ({timezone}, optional)</Field.Label>
                              <Input
                                type="datetime-local"
                                value={overrideStart}
                                onChange={(e) => setOverrideStart(e.target.value)}
                              />
                            </Field.Root>
                            <Field.Root flex="1" minW="220px">
                              <Field.Label>Manual Window End ({timezone}, optional)</Field.Label>
                              <Input
                                type="datetime-local"
                                value={overrideEnd}
                                onChange={(e) => setOverrideEnd(e.target.value)}
                              />
                            </Field.Root>
                          </Flex>

                          <Field.Root>
                            <Field.Label>Reason (staff only)</Field.Label>
                            <Input
                              placeholder="e.g. DAS testing center accommodation"
                              value={overrideReason}
                              onChange={(e) => setOverrideReason(e.target.value)}
                            />
                          </Field.Root>

                          <Box>
                            <Button type="submit" colorPalette="blue" size="sm" loading={saving}>
                              Save Override
                            </Button>
                          </Box>
                        </VStack>
                      </Box>

                      {overrides.length > 0 && (
                        <Box overflowX="auto">
                          <Table.Root size="sm" variant="outline">
                            <Table.Header>
                              <Table.Row>
                                <Table.ColumnHeader>Student</Table.ColumnHeader>
                                <Table.ColumnHeader>CIDR Policy</Table.ColumnHeader>
                                <Table.ColumnHeader>Manual Window</Table.ColumnHeader>
                                <Table.ColumnHeader>Reason</Table.ColumnHeader>
                                <Table.ColumnHeader>Actions</Table.ColumnHeader>
                              </Table.Row>
                            </Table.Header>
                            <Table.Body>
                              {overrides.map((o) => (
                                <Table.Row key={o.id}>
                                  <Table.Cell fontWeight="medium">
                                    {studentNameByProfile.get(o.profile_id) ?? o.profile_id}
                                  </Table.Cell>
                                  <Table.Cell fontSize="xs">
                                    {o.bypass_cidr ? (
                                      <Badge colorPalette="purple">Bypass CIDR</Badge>
                                    ) : o.override_cidr_blocks && o.override_cidr_blocks.length > 0 ? (
                                      <Code fontSize="xs">{o.override_cidr_blocks.join(", ")}</Code>
                                    ) : (
                                      "Standard"
                                    )}
                                  </Table.Cell>
                                  <Table.Cell fontSize="xs">
                                    {o.manual_access_start && o.manual_access_end
                                      ? `${new Date(o.manual_access_start).toLocaleString()} → ${new Date(o.manual_access_end).toLocaleString()}`
                                      : "Uses PrairieTest window"}
                                  </Table.Cell>
                                  <Table.Cell fontSize="xs">
                                    <ReportBlock>{o.reason ?? "—"}</ReportBlock>
                                  </Table.Cell>
                                  <Table.Cell>
                                    <HStack gap={1}>
                                      <Button
                                        size="xs"
                                        variant="ghost"
                                        onClick={() => {
                                          setOverrideStudent({
                                            label: studentNameByProfile.get(o.profile_id) ?? o.profile_id,
                                            value: o.profile_id
                                          });
                                          setOverrideBypassCidr(o.bypass_cidr);
                                          setOverrideCidrsInput((o.override_cidr_blocks ?? []).join(", "));
                                          setOverrideStart(toDateTimeLocalValue(o.manual_access_start, timezone));
                                          setOverrideEnd(toDateTimeLocalValue(o.manual_access_end, timezone));
                                          setOverrideReason(o.reason ?? "");
                                        }}
                                      >
                                        Edit
                                      </Button>
                                      <Button
                                        size="xs"
                                        colorPalette="red"
                                        variant="ghost"
                                        onClick={() => void handleDeleteOverride(o.id)}
                                      >
                                        Remove
                                      </Button>
                                    </HStack>
                                  </Table.Cell>
                                </Table.Row>
                              ))}
                            </Table.Body>
                          </Table.Root>
                        </Box>
                      )}
                    </VStack>
                  </CardBody>
                </CardRoot>
              </>
            )}
          </>
        )}
      </VStack>
    </Container>
  );
}
