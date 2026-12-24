"use client";

import { Alert } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Switch } from "@/components/ui/switch";
import { toaster } from "@/components/ui/toaster";
import {
  type CourseGradingReminderSettingsRow,
  type CourseReminderSummary,
  formatHoursDuration,
  MAX_OVERDUE_GRACE_HOURS,
  MAX_OVERDUE_INTERVAL_HOURS,
  MAX_UPCOMING_HOURS,
  MIN_OVERDUE_INTERVAL_HOURS,
  MIN_UPCOMING_HOURS,
  REMINDER_CC_MODE_OPTIONS,
  type ReminderCcMode,
  resolveReminderSettingsDraft,
  type StaffMemberOption,
  validateReminderSettingsDraft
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

interface GradingRemindersTabProps {
  courseId: number;
  courseName: string;
  staffOptions: StaffMemberOption[];
  staffLoaded: boolean;
  onSettingsChanged?: (settings: CourseGradingReminderSettingsRow | null) => void;
}

type SelectOption = { value: string; label: string };

const DEFAULT_SETTINGS = {
  upcoming_enabled: false,
  upcoming_hours_before: 24,
  upcoming_cc_mode: "none" as ReminderCcMode,
  overdue_enabled: false,
  overdue_interval_hours: 24,
  overdue_grace_hours: 0,
  overdue_cc_mode: "none" as ReminderCcMode,
  cc_staff_profile_ids: [] as string[],
  reply_to_profile_id: null as string | null
};

function formatTimestamp(ts: string | null | undefined): string {
  if (!ts) return "Never";
  try {
    return new Date(ts).toLocaleString();
  } catch {
    return ts;
  }
}

export default function GradingRemindersTab({
  courseId,
  courseName,
  staffOptions,
  staffLoaded,
  onSettingsChanged
}: GradingRemindersTabProps) {
  const supabase = useMemo(() => createClient(), []);
  const [loading, setLoading] = useState(true);
  const [hydrated, setHydrated] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [summaryError, setSummaryError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  const [savedRow, setSavedRow] = useState<CourseGradingReminderSettingsRow | null>(null);
  const [summary, setSummary] = useState<CourseReminderSummary | null>(null);

  const [upcomingEnabled, setUpcomingEnabled] = useState(DEFAULT_SETTINGS.upcoming_enabled);
  const [upcomingHoursInput, setUpcomingHoursInput] = useState(String(DEFAULT_SETTINGS.upcoming_hours_before));
  const [upcomingCcMode, setUpcomingCcMode] = useState<ReminderCcMode>(DEFAULT_SETTINGS.upcoming_cc_mode);

  const [overdueEnabled, setOverdueEnabled] = useState(DEFAULT_SETTINGS.overdue_enabled);
  const [overdueIntervalInput, setOverdueIntervalInput] = useState(String(DEFAULT_SETTINGS.overdue_interval_hours));
  const [overdueGraceInput, setOverdueGraceInput] = useState(String(DEFAULT_SETTINGS.overdue_grace_hours));
  const [overdueCcMode, setOverdueCcMode] = useState<ReminderCcMode>(DEFAULT_SETTINGS.overdue_cc_mode);

  const [ccStaffIds, setCcStaffIds] = useState<string[]>(DEFAULT_SETTINGS.cc_staff_profile_ids);
  const [replyToProfileId, setReplyToProfileId] = useState<string | null>(DEFAULT_SETTINGS.reply_to_profile_id);

  const loadData = useCallback(async () => {
    setLoading(true);
    setLoadError(null);
    setSummaryError(null);
    try {
      const [settingsRes, summaryRes] = await Promise.all([
        supabase.from("course_grading_reminder_settings").select("*").eq("class_id", courseId).maybeSingle(),
        supabase.rpc("get_course_grading_reminder_summary", { p_class_id: courseId })
      ]);
      if (settingsRes.error) throw settingsRes.error;

      const row = settingsRes.data;
      setSavedRow(row);
      onSettingsChanged?.(row);

      if (row) {
        setUpcomingEnabled(row.upcoming_enabled);
        setUpcomingHoursInput(String(row.upcoming_hours_before));
        setUpcomingCcMode(row.upcoming_cc_mode as ReminderCcMode);
        setOverdueEnabled(row.overdue_enabled);
        setOverdueIntervalInput(String(row.overdue_interval_hours));
        setOverdueGraceInput(String(row.overdue_grace_hours));
        setOverdueCcMode(row.overdue_cc_mode as ReminderCcMode);
        setCcStaffIds(row.cc_staff_profile_ids ?? []);
        setReplyToProfileId(row.reply_to_profile_id);
      } else {
        setUpcomingEnabled(DEFAULT_SETTINGS.upcoming_enabled);
        setUpcomingHoursInput(String(DEFAULT_SETTINGS.upcoming_hours_before));
        setUpcomingCcMode(DEFAULT_SETTINGS.upcoming_cc_mode);
        setOverdueEnabled(DEFAULT_SETTINGS.overdue_enabled);
        setOverdueIntervalInput(String(DEFAULT_SETTINGS.overdue_interval_hours));
        setOverdueGraceInput(String(DEFAULT_SETTINGS.overdue_grace_hours));
        setOverdueCcMode(DEFAULT_SETTINGS.overdue_cc_mode);
        setCcStaffIds([]);
        setReplyToProfileId(null);
      }

      if (summaryRes.error) {
        setSummary(null);
        setSummaryError(
          summaryRes.error.message ||
            "Could not load reminder delivery summary. You can still edit and save reminder settings."
        );
      } else {
        setSummary((summaryRes.data as unknown as CourseReminderSummary | null) ?? null);
      }
      setHydrated(true);
    } catch (err) {
      setLoadError(err instanceof Error ? err.message : "Failed to load reminder settings.");
    } finally {
      setLoading(false);
    }
  }, [courseId, onSettingsChanged, supabase]);

  useEffect(() => {
    void loadData();
  }, [loadData]);

  const activeStaffIds = useMemo(() => new Set(staffOptions.map((s) => s.private_profile_id)), [staffOptions]);

  const inactiveCcCount = useMemo(
    () => (staffLoaded ? ccStaffIds.filter((id) => !activeStaffIds.has(id)).length : 0),
    [staffLoaded, ccStaffIds, activeStaffIds]
  );

  const hasInactiveReplyTo = useMemo(
    () => Boolean(staffLoaded && replyToProfileId && !activeStaffIds.has(replyToProfileId)),
    [staffLoaded, replyToProfileId, activeStaffIds]
  );

  const staffSelectOptions: SelectOption[] = useMemo(
    () =>
      staffOptions.map((s) => ({
        value: s.private_profile_id,
        label: `${s.name} (${s.role})`
      })),
    [staffOptions]
  );

  const selectedCcOptions = useMemo(
    () => staffSelectOptions.filter((opt) => ccStaffIds.includes(opt.value)),
    [staffSelectOptions, ccStaffIds]
  );

  const needsSelectedStaff =
    (upcomingEnabled && upcomingCcMode === "selected_staff") || (overdueEnabled && overdueCcMode === "selected_staff");

  const handleSave = async () => {
    // Drop any staff IDs that have since been disabled or removed so saving is never blocked.
    const sanitizedCcIds = staffLoaded ? ccStaffIds.filter((id) => activeStaffIds.has(id)) : ccStaffIds;
    const sanitizedReplyTo =
      replyToProfileId && (!staffLoaded || activeStaffIds.has(replyToProfileId)) ? replyToProfileId : null;

    const parseStrictNumber = (raw: string) => (raw.trim() === "" ? Number.NaN : Number(raw.trim()));

    const draft = resolveReminderSettingsDraft(
      {
        upcoming_enabled: upcomingEnabled,
        upcoming_hours_before: parseStrictNumber(upcomingHoursInput),
        upcoming_cc_mode: upcomingCcMode,
        overdue_enabled: overdueEnabled,
        overdue_interval_hours: parseStrictNumber(overdueIntervalInput),
        overdue_grace_hours: parseStrictNumber(overdueGraceInput),
        overdue_cc_mode: overdueCcMode,
        cc_staff_profile_ids: sanitizedCcIds,
        reply_to_profile_id: sanitizedReplyTo
      },
      {
        upcoming_hours_before: savedRow?.upcoming_hours_before ?? DEFAULT_SETTINGS.upcoming_hours_before,
        overdue_interval_hours: savedRow?.overdue_interval_hours ?? DEFAULT_SETTINGS.overdue_interval_hours,
        overdue_grace_hours: savedRow?.overdue_grace_hours ?? DEFAULT_SETTINGS.overdue_grace_hours
      }
    );
    const validationError = validateReminderSettingsDraft(draft);
    if (validationError) {
      toaster.error({ title: "Invalid reminder settings", description: validationError });
      return;
    }

    setSaving(true);
    try {
      if (savedRow) {
        const changedFields: Partial<typeof draft> = {};
        if (draft.upcoming_enabled !== savedRow.upcoming_enabled) {
          changedFields.upcoming_enabled = draft.upcoming_enabled;
        }
        if (draft.upcoming_hours_before !== savedRow.upcoming_hours_before) {
          changedFields.upcoming_hours_before = draft.upcoming_hours_before;
        }
        if (draft.upcoming_cc_mode !== savedRow.upcoming_cc_mode) {
          changedFields.upcoming_cc_mode = draft.upcoming_cc_mode;
        }
        if (draft.overdue_enabled !== savedRow.overdue_enabled) {
          changedFields.overdue_enabled = draft.overdue_enabled;
        }
        if (draft.overdue_interval_hours !== savedRow.overdue_interval_hours) {
          changedFields.overdue_interval_hours = draft.overdue_interval_hours;
        }
        if (draft.overdue_grace_hours !== savedRow.overdue_grace_hours) {
          changedFields.overdue_grace_hours = draft.overdue_grace_hours;
        }
        if (draft.overdue_cc_mode !== savedRow.overdue_cc_mode) {
          changedFields.overdue_cc_mode = draft.overdue_cc_mode;
        }
        if ((draft.reply_to_profile_id ?? null) !== (savedRow.reply_to_profile_id ?? null)) {
          changedFields.reply_to_profile_id = draft.reply_to_profile_id;
        }
        const savedCcSorted = [...(savedRow.cc_staff_profile_ids ?? [])].sort();
        const draftCcSorted = [...draft.cc_staff_profile_ids].sort();
        if (
          savedCcSorted.length !== draftCcSorted.length ||
          savedCcSorted.some((id, idx) => id !== draftCcSorted[idx])
        ) {
          changedFields.cc_staff_profile_ids = draft.cc_staff_profile_ids;
        }

        if (Object.keys(changedFields).length === 0) {
          toaster.success({ title: "Grading reminder settings saved" });
          await loadData();
          return;
        }

        const result = await supabase
          .from("course_grading_reminder_settings")
          .update(changedFields)
          .eq("class_id", courseId)
          .select("class_id")
          .maybeSingle();
        if (result.error) throw result.error;
        if (!result.data) {
          throw new Error("Reminder settings could not be saved. Check that you have permission to manage reviews.");
        }
      } else {
        const result = await supabase
          .from("course_grading_reminder_settings")
          .insert({ class_id: courseId, ...draft })
          .select("class_id")
          .maybeSingle();
        if (result.error) throw result.error;
        if (!result.data) {
          throw new Error("Reminder settings could not be saved. Check that you have permission to manage reviews.");
        }
      }
      toaster.success({ title: "Grading reminder settings saved" });
      await loadData();
    } catch (err) {
      toaster.error({
        title: "Save failed",
        description: err instanceof Error ? err.message : "Failed to save reminder settings."
      });
    } finally {
      setSaving(false);
    }
  };

  const replyToName = useMemo(() => {
    if (!replyToProfileId) return "Default Pawtograder sender";
    const found = staffOptions.find((s) => s.private_profile_id === replyToProfileId);
    return found ? `${found.name} (${found.role})` : "Selected course staff";
  }, [replyToProfileId, staffOptions]);

  const ccSummaryLabel = (mode: ReminderCcMode) => {
    if (mode === "none") return "None";
    if (mode === "instructors") return "All active course instructors";
    if (selectedCcOptions.length === 0) return "Selected course staff (none selected)";
    return selectedCcOptions.map((o) => o.label).join(", ");
  };

  if (loading) {
    return (
      <Box py={6}>
        <Text fontSize="sm" color="fg.muted">
          Loading reminder settings…
        </Text>
      </Box>
    );
  }

  if (loadError && !hydrated) {
    return (
      <Box py={4}>
        <Alert status="error" title="Could not load reminder settings">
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

  return (
    <VStack align="stretch" gap={4}>
      {loadError && (
        <Alert status="error" title="Could not load reminder settings">
          <HStack justify="space-between" w="100%">
            <Text fontSize="sm">{loadError}</Text>
            <Button size="xs" variant="outline" onClick={() => void loadData()}>
              Retry
            </Button>
          </HStack>
        </Alert>
      )}

      {summaryError && (
        <Alert status="warning" title="Could not load reminder summary">
          <HStack justify="space-between" w="100%">
            <Text fontSize="sm">{summaryError} Settings remain editable and can still be saved.</Text>
            <Button size="xs" variant="outline" onClick={() => void loadData()}>
              Retry
            </Button>
          </HStack>
        </Alert>
      )}

      {(inactiveCcCount > 0 || hasInactiveReplyTo) && (
        <Alert status="warning" title="Inactive staff removed on next save">
          <Text fontSize="sm">
            {inactiveCcCount > 0 &&
              `${inactiveCcCount} previously selected CC staff member${inactiveCcCount === 1 ? " is" : "s are"} no longer active. `}
            {hasInactiveReplyTo && "The previously selected Reply-To staff member is no longer active. "}
            Inactive staff are already skipped during delivery and will be cleared when you save.
          </Text>
        </Alert>
      )}

      <Grid templateColumns={{ base: "1fr", lg: "3fr 2fr" }} gap={6} alignItems="start">
        {/* Left column: Settings */}
        <Card.Root>
          <Card.Body>
            <VStack align="stretch" gap={5}>
              {/* Before-Due (Upcoming) Section */}
              <VStack align="stretch" gap={3}>
                <HStack justify="space-between">
                  <Heading size="sm">Before-Due Grading Reminders</Heading>
                  <Badge colorPalette={upcomingEnabled ? "green" : "gray"}>{upcomingEnabled ? "On" : "Off"}</Badge>
                </HStack>
                <Switch
                  checked={upcomingEnabled}
                  onCheckedChange={(e) => setUpcomingEnabled(Boolean(e.checked))}
                  disabled={saving}
                >
                  Send upcoming digest before review due dates
                </Switch>
                <Text fontSize="xs" color="fg.muted">
                  Emails each grader once with a summary of incomplete reviews due within the lead window below.
                </Text>

                {upcomingEnabled && (
                  <VStack align="stretch" gap={3} pl={2} borderLeftWidth="2px" borderColor="border.muted">
                    <Field.Root required>
                      <Field.Label>Remind before due date (hours)</Field.Label>
                      <HStack gap={3}>
                        <Input
                          type="number"
                          min={MIN_UPCOMING_HOURS}
                          max={MAX_UPCOMING_HOURS}
                          step={1}
                          maxW="150px"
                          value={upcomingHoursInput}
                          onChange={(e) => setUpcomingHoursInput(e.target.value)}
                          disabled={saving}
                        />
                        <Text fontSize="sm" color="fg.muted">
                          {formatHoursDuration(Number(upcomingHoursInput))} before due
                        </Text>
                      </HStack>
                      <Field.HelperText>
                        1–{MAX_UPCOMING_HOURS} hours (up to 14 days). E.g. 24 = 1 day, 48 = 2 days.
                      </Field.HelperText>
                    </Field.Root>

                    <Field.Root>
                      <Field.Label>CC on before-due reminders</Field.Label>
                      <NativeSelect.Root disabled={saving}>
                        <NativeSelect.Field
                          value={upcomingCcMode}
                          onChange={(e) => setUpcomingCcMode(e.target.value as ReminderCcMode)}
                        >
                          {REMINDER_CC_MODE_OPTIONS.map((opt) => (
                            <option key={opt.value} value={opt.value}>
                              {opt.label}
                            </option>
                          ))}
                        </NativeSelect.Field>
                        <NativeSelect.Indicator />
                      </NativeSelect.Root>
                    </Field.Root>
                  </VStack>
                )}
              </VStack>

              <Separator />

              {/* Overdue Section */}
              <VStack align="stretch" gap={3}>
                <HStack justify="space-between">
                  <Heading size="sm">Overdue Grading Reminders</Heading>
                  <Badge colorPalette={overdueEnabled ? "orange" : "gray"}>{overdueEnabled ? "On" : "Off"}</Badge>
                </HStack>
                <Switch
                  checked={overdueEnabled}
                  onCheckedChange={(e) => setOverdueEnabled(Boolean(e.checked))}
                  disabled={saving}
                >
                  Send recurring digests for overdue grading reviews
                </Switch>
                <Text fontSize="xs" color="fg.muted">
                  Sends one consolidated course digest per grader listing all incomplete reviews past their due date
                  (across non-excluded, unarchived assignments within the last 30 days).
                </Text>

                {overdueEnabled && (
                  <VStack align="stretch" gap={3} pl={2} borderLeftWidth="2px" borderColor="border.muted">
                    <Field.Root required>
                      <Field.Label>Repeat reminder every (hours)</Field.Label>
                      <HStack gap={3}>
                        <Input
                          type="number"
                          min={MIN_OVERDUE_INTERVAL_HOURS}
                          max={MAX_OVERDUE_INTERVAL_HOURS}
                          step={1}
                          maxW="150px"
                          value={overdueIntervalInput}
                          onChange={(e) => setOverdueIntervalInput(e.target.value)}
                          disabled={saving}
                        />
                        <Text fontSize="sm" color="fg.muted">
                          Every {formatHoursDuration(Number(overdueIntervalInput))}
                        </Text>
                      </HStack>
                      <Field.HelperText>
                        1–{MAX_OVERDUE_INTERVAL_HOURS} hours (up to 28 days). Throttled per grader.
                      </Field.HelperText>
                    </Field.Root>

                    <Field.Root>
                      <Field.Label>Grace period after review due date (hours)</Field.Label>
                      <HStack gap={3}>
                        <Input
                          type="number"
                          min={0}
                          max={MAX_OVERDUE_GRACE_HOURS}
                          step={1}
                          maxW="150px"
                          value={overdueGraceInput}
                          onChange={(e) => setOverdueGraceInput(e.target.value)}
                          disabled={saving}
                        />
                        <Text fontSize="sm" color="fg.muted">
                          {formatHoursDuration(Number(overdueGraceInput))}
                        </Text>
                      </HStack>
                    </Field.Root>

                    <Field.Root>
                      <Field.Label>CC on overdue reminders</Field.Label>
                      <NativeSelect.Root disabled={saving}>
                        <NativeSelect.Field
                          value={overdueCcMode}
                          onChange={(e) => setOverdueCcMode(e.target.value as ReminderCcMode)}
                        >
                          {REMINDER_CC_MODE_OPTIONS.map((opt) => (
                            <option key={opt.value} value={opt.value}>
                              {opt.label}
                            </option>
                          ))}
                        </NativeSelect.Field>
                        <NativeSelect.Indicator />
                      </NativeSelect.Root>
                    </Field.Root>
                  </VStack>
                )}
              </VStack>

              <Separator />

              {/* Shared course-staff CC & Reply-To */}
              <VStack align="stretch" gap={3}>
                <Heading size="sm">Course Staff Recipients &amp; Reply-To</Heading>
                <Text fontSize="xs" color="fg.muted">
                  Only active instructors and graders enrolled in this course can be selected for CC or Reply-To.
                </Text>

                {needsSelectedStaff && (
                  <Field.Root required>
                    <Field.Label>Selected course staff to CC</Field.Label>
                    <Box w="100%">
                      <Select<SelectOption, true>
                        isMulti
                        isDisabled={saving}
                        options={staffSelectOptions}
                        value={selectedCcOptions}
                        placeholder="Select active instructors or graders..."
                        onChange={(selected) => setCcStaffIds(selected.map((opt) => opt.value))}
                      />
                    </Box>
                  </Field.Root>
                )}

                <Field.Root>
                  <Field.Label>Reply-To (optional, course staff only)</Field.Label>
                  <NativeSelect.Root disabled={saving}>
                    <NativeSelect.Field
                      value={replyToProfileId ?? ""}
                      onChange={(e) => setReplyToProfileId(e.target.value || null)}
                    >
                      <option value="">None (default Pawtograder sender)</option>
                      {staffOptions.map((s) => (
                        <option key={s.private_profile_id} value={s.private_profile_id}>
                          {s.name} ({s.role})
                        </option>
                      ))}
                    </NativeSelect.Field>
                    <NativeSelect.Indicator />
                  </NativeSelect.Root>
                </Field.Root>
              </VStack>

              <HStack justify="flex-end">
                <Button colorPalette="green" loading={saving} onClick={() => void handleSave()}>
                  Save Reminder Settings
                </Button>
              </HStack>
            </VStack>
          </Card.Body>
        </Card.Root>

        {/* Right column: Status & Sample Previews */}
        <VStack align="stretch" gap={4}>
          <Card.Root>
            <Card.Body>
              <VStack align="stretch" gap={2}>
                <Heading size="sm">Current Course Status</Heading>
                <Text fontSize="sm">
                  <strong>
                    Due soon (within {savedRow?.upcoming_hours_before ?? DEFAULT_SETTINGS.upcoming_hours_before}h):
                  </strong>{" "}
                  {summary
                    ? `${summary.upcoming_grader_count} grader(s), ${summary.upcoming_review_count} review(s) across ${summary.upcoming_assignment_count} assignment(s)`
                    : "—"}
                </Text>
                <Text fontSize="sm">
                  <strong>Currently overdue:</strong>{" "}
                  {summary
                    ? `${summary.overdue_grader_count} grader(s), ${summary.overdue_review_count} review(s) across ${summary.overdue_assignment_count} assignment(s)`
                    : "—"}
                </Text>
                {(summary?.disabled_grader_review_count ?? 0) > 0 && (
                  <Alert status="warning" title="Ineligible or conflicted graders have open reviews">
                    <Text fontSize="xs">
                      {summary?.disabled_grader_review_count} incomplete review
                      {summary?.disabled_grader_review_count === 1 ? " is" : "s are"} assigned to disabled staff, roles
                      without grading permission, or graders with a conflict of interest and will not receive reminders.
                      Reassign them from each assignment&rsquo;s Reviews tab.
                    </Text>
                  </Alert>
                )}
                <Separator my={1} />
                <Text fontSize="xs" color="fg.muted">
                  Last checked: {formatTimestamp(savedRow?.last_checked_at)}
                </Text>
                <Text fontSize="xs" color="fg.muted">
                  Last before-due batch sent: {formatTimestamp(savedRow?.last_upcoming_sent_at)}
                </Text>
                <Text fontSize="xs" color="fg.muted">
                  Last overdue batch sent: {formatTimestamp(savedRow?.last_overdue_sent_at)}
                </Text>
              </VStack>
            </Card.Body>
          </Card.Root>

          <Card.Root>
            <Card.Body>
              <VStack align="stretch" gap={3}>
                <Heading size="sm">Sample Digest Preview</Heading>
                <Box p={3} borderWidth="1px" borderRadius="md" bg="bg.subtle" fontSize="xs">
                  <VStack align="stretch" gap={1}>
                    <Text>
                      <strong>Subject:</strong> Upcoming grading due soon — {courseName}
                    </Text>
                    <Text>
                      <strong>CC:</strong> {ccSummaryLabel(upcomingCcMode)}
                    </Text>
                    <Text>
                      <strong>Reply-To:</strong> {replyToName}
                    </Text>
                    <Separator my={1} />
                    <Text whiteSpace="pre-line">
                      {`Hello,\n\nYou have 4 incomplete grading reviews due within the next ${Number(upcomingHoursInput) || 24} hours in ${courseName}:\n\n- HW 4: 3 incomplete reviews (earliest due Tomorrow 5:00 PM America/New_York)\n- Lab 5: 1 incomplete review (earliest due Tomorrow 11:00 AM America/New_York)\n\nPlease visit Pawtograder to finish your remaining reviews before the deadline.`}
                    </Text>
                  </VStack>
                </Box>
                <Box p={3} borderWidth="1px" borderRadius="md" bg="bg.subtle" fontSize="xs">
                  <VStack align="stretch" gap={1}>
                    <Text>
                      <strong>Subject:</strong> Overdue grading reminder — {courseName}
                    </Text>
                    <Text>
                      <strong>CC:</strong> {ccSummaryLabel(overdueCcMode)}
                    </Text>
                    <Text>
                      <strong>Reply-To:</strong> {replyToName}
                    </Text>
                    <Separator my={1} />
                    <Text whiteSpace="pre-line">
                      {`Hello,\n\nYou have 3 overdue grading reviews in ${courseName}:\n\n- HW 3: 2 overdue reviews (oldest due Dec 20, 5:00 PM America/New_York)\n- Lab 4: 1 overdue review (oldest due Dec 21, 11:00 AM America/New_York)\n\nPlease visit Pawtograder to complete your overdue reviews as soon as possible.`}
                    </Text>
                  </VStack>
                </Box>
              </VStack>
            </Card.Body>
          </Card.Root>
        </VStack>
      </Grid>
    </VStack>
  );
}
