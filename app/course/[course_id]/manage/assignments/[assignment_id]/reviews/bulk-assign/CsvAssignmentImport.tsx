"use client";

import { Alert } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Switch } from "@/components/ui/switch";
import { toaster } from "@/components/ui/toaster";
import { loadCsvResolutionContext } from "@/lib/csvReviewAssignmentContext";
import { describeBulkAssignSkips } from "@/lib/gradingAutomation";
import { getUserFacingErrorMessage } from "@/lib/studentFacingErrorMessages";
import {
  MAX_CSV_FILE_BYTES,
  parseAssignmentCsv,
  resolveCsvAssignments,
  type CsvAssignmentRow,
  type CsvResolution,
  type CsvResolutionContext,
  type CsvRowResult,
  type CsvRowStatus
} from "@/supabase/functions/_shared/csvReviewAssignment";
import { createClient } from "@/utils/supabase/client";
import type { Rubric } from "@/utils/supabase/DatabaseTypes";
import type { Json } from "@/utils/supabase/SupabaseTypes";
import { Badge, Box, Field, Fieldset, Heading, HStack, Input, Table, Text, VStack } from "@chakra-ui/react";
import { TZDate } from "@date-fns/tz";
import * as Sentry from "@sentry/nextjs";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";

const PREVIEW_PAGE_SIZE = 50;

const STATUS_LABEL: Record<CsvRowStatus, { label: string; palette: string }> = {
  ready: { label: "Will assign", palette: "green" },
  duplicate: { label: "Duplicate", palette: "gray" },
  already_assigned: { label: "Already assigned", palette: "blue" },
  stale_assignment: { label: "On superseded submission", palette: "orange" },
  error: { label: "Error", palette: "red" }
};

/** `datetime-local` value for an ISO instant, in the course's time zone. */
function toLocalInput(iso: string, timeZone: string): string {
  if (!iso) return "";
  return new Date(iso).toLocaleString("sv-SE", { timeZone }).replace(" ", "T").slice(0, 16);
}

/** ISO instant for a `datetime-local` value read in the course's time zone. */
function fromLocalInput(value: string, timeZone: string): string {
  const [date, time] = value.split("T");
  const [year, month, day] = (date ?? "").split("-").map(Number);
  const [hour, minute] = (time ?? "00:00").split(":").map(Number);
  return new TZDate(year!, month! - 1, day!, hour ?? 0, minute ?? 0, 0, 0, timeZone).toISOString();
}

/** Same drafts and same existing-review side effects (deadline/reopen), in any order. */
function samePlan(a: CsvResolution, b: CsvResolution): boolean {
  const draftKey = (d: CsvResolution["drafts"][number]) =>
    `${d.assignee_profile_id}:${d.submission_id}:${d.rubric_part_id}`;
  const left = a.drafts.map(draftKey).sort();
  const right = b.drafts.map(draftKey).sort();
  if (left.length !== right.length || !left.every((k, i) => k === right[i])) return false;

  const impactKey = (r: CsvRowResult) =>
    `${r.line}:${Boolean(r.updates_existing_review)}:${Boolean(r.reopens_completed_review)}:${r.existing_due_date ?? ""}`;
  const leftImpacts = a.rows
    .filter((r) => r.status === "ready")
    .map(impactKey)
    .sort();
  const rightImpacts = b.rows
    .filter((r) => r.status === "ready")
    .map(impactKey)
    .sort();
  return leftImpacts.length === rightImpacts.length && leftImpacts.every((k, i) => k === rightImpacts[i]);
}

function rowBadge(row: CsvRowResult): { label: string; palette: string } {
  if (row.status === "ready" && row.reopens_completed_review) {
    return { label: "Will reopen completed", palette: "orange" };
  }
  if (row.status === "ready" && row.updates_existing_review) {
    return { label: "Will update existing", palette: "yellow" };
  }
  return STATUS_LABEL[row.status];
}

/**
 * CSV import on Bulk Assign Grading: `student_email,grader_email[,rubric_part]` rows, resolved by the
 * resolver `pawtograder reviews assign --csv` uses, previewed row by row, then written through
 * `bulk_assign_reviews`.
 */
export default function CsvAssignmentImport({
  classId,
  assignmentId,
  assignmentRepoMode,
  rubric,
  gradingRoleIds,
  rolesReady,
  timeZone,
  defaultDueDate,
  onAssigned
}: {
  classId: number;
  assignmentId: number;
  assignmentRepoMode?: string | null;
  rubric: Rubric | undefined;
  gradingRoleIds: ReadonlySet<number>;
  rolesReady: boolean;
  timeZone: string;
  defaultDueDate: string;
  onAssigned: () => void;
}) {
  const supabase = useMemo(() => createClient(), []);
  const fileRef = useRef<HTMLInputElement>(null);
  const [rows, setRows] = useState<CsvAssignmentRow[] | null>(null);
  const [fileErrors, setFileErrors] = useState<string[]>([]);
  const [ignoredColumns, setIgnoredColumns] = useState<string[]>([]);
  const [lastContext, setLastContext] = useState<CsvResolutionContext | null>(null);
  const [resolution, setResolution] = useState<CsvResolution | null>(null);
  const [resolvedRubricId, setResolvedRubricId] = useState<number | null>(null);
  const [isResolving, setIsResolving] = useState(false);
  const [isAssigning, setIsAssigning] = useState(false);
  const [dueDate, setDueDate] = useState<string>(defaultDueDate);
  const [includeManualPlaceholders, setIncludeManualPlaceholders] = useState<boolean>(false);
  const [page, setPage] = useState<number>(0);

  const loadAndResolve = useCallback(
    async (
      csvRows: CsvAssignmentRow[],
      options?: { dueDate?: string; includeManualPlaceholders?: boolean }
    ): Promise<{ context: CsvResolutionContext; resolution: CsvResolution } | null> => {
      if (!rubric) return null;
      const targetDueDate = options?.dueDate ?? dueDate;
      const targetIncludeStubs = options?.includeManualPlaceholders ?? includeManualPlaceholders;
      const context = await loadCsvResolutionContext(supabase, {
        classId,
        assignmentId,
        rubricId: rubric.id,
        gradingRoleIds,
        assignmentRepoMode,
        includeManualPlaceholders: targetIncludeStubs,
        dueDate: targetDueDate || null
      });
      return { context, resolution: resolveCsvAssignments(csvRows, context) };
    },
    [supabase, classId, assignmentId, assignmentRepoMode, rubric, gradingRoleIds, dueDate, includeManualPlaceholders]
  );

  const preview = useCallback(
    async (csvRows: CsvAssignmentRow[], options?: { dueDate?: string; includeManualPlaceholders?: boolean }) => {
      setIsResolving(true);
      try {
        const loaded = await loadAndResolve(csvRows, options);
        setLastContext(loaded?.context ?? null);
        setResolution(loaded?.resolution ?? null);
        setResolvedRubricId(rubric?.id ?? null);
        setPage(0);
      } catch (err) {
        Sentry.captureException(err);
        toaster.error({
          title: "Could not check the CSV",
          description: getUserFacingErrorMessage(err)
        });
        setLastContext(null);
        setResolution(null);
      } finally {
        setIsResolving(false);
      }
    },
    [loadAndResolve, rubric?.id]
  );

  // Recompute deadline/placeholder previews immediately without another network round-trip when
  // the staff member edits the due date or toggles placeholder stubs on an already-loaded CSV.
  useEffect(() => {
    if (!rows || !lastContext) return;
    setResolution(
      resolveCsvAssignments(rows, {
        ...lastContext,
        dueDate: dueDate || null,
        includeManualPlaceholders
      })
    );
  }, [rows, lastContext, dueDate, includeManualPlaceholders]);

  const onFileChange = useCallback(
    async (file: File | undefined) => {
      setResolution(null);
      setLastContext(null);
      setRows(null);
      setFileErrors([]);
      setIgnoredColumns([]);
      setPage(0);
      if (!file) return;
      if (file.size > MAX_CSV_FILE_BYTES) {
        setFileErrors([
          `The CSV file is too large (${(file.size / (1024 * 1024)).toFixed(2)} MB); maximum size is ${Math.round(
            MAX_CSV_FILE_BYTES / (1024 * 1024)
          )} MB.`
        ]);
        return;
      }
      const parsed = parseAssignmentCsv(await file.text());
      setIgnoredColumns(parsed.ignored_columns);
      if (parsed.errors.length > 0) {
        setFileErrors(parsed.errors);
        return;
      }
      if (parsed.rows.length === 0) {
        setFileErrors(["The CSV has a header but no rows"]);
        return;
      }
      setRows(parsed.rows);
      await preview(parsed.rows);
    },
    [preview]
  );

  const assign = useCallback(async () => {
    if (!rows || !resolution || !rubric) return;
    setIsAssigning(true);
    try {
      // Checked again against current data, so nothing assigned meanwhile is assigned twice and the
      // instructor confirms what is actually written (including any newly completed reviews).
      const freshLoaded = await loadAndResolve(rows);
      if (!freshLoaded) return;
      const fresh = freshLoaded.resolution;
      if (!samePlan(fresh, resolution)) {
        setLastContext(freshLoaded.context);
        setResolution(fresh);
        setPage(0);
        toaster.create({
          type: "warning",
          title: "The preview changed",
          description:
            "Assignments, review completions, or enrollments changed since the preview. Review the updated rows and confirm again."
        });
        return;
      }
      if (fresh.drafts.length === 0) {
        toaster.create({ type: "info", title: "Nothing to assign", description: "No row resolved to new work." });
        return;
      }
      const { data, error } = await supabase.rpc("bulk_assign_reviews", {
        p_class_id: classId,
        p_assignment_id: assignmentId,
        p_rubric_id: rubric.id,
        p_draft_assignments: fresh.drafts as unknown as Json,
        p_due_date: dueDate,
        p_skip_covered_slots: true
      });
      if (error) throw error;
      const result = data as {
        success: boolean;
        error?: string;
        assignments_created?: number;
        assignments_updated?: number;
        skipped_auto_assigned?: number;
        skipped_already_covered?: number;
        skipped_conflicts?: number;
        skipped_retargets?: number;
        skipped_unready?: number;
      };
      if (!result?.success) {
        throw new Error(result?.error || "bulk_assign_reviews reported a failure");
      }
      toaster.success({
        title: "Review assignments created",
        description:
          `Created ${result.assignments_created ?? 0}, updated ${result.assignments_updated ?? 0} ` +
          `from ${fresh.drafts.length} CSV assignment(s).`
      });
      const skipWarning = describeBulkAssignSkips(result);
      if (skipWarning) toaster.create({ type: "warning", title: "Some rows were skipped", description: skipWarning });
      onAssigned();
      await preview(rows);
    } catch (err) {
      Sentry.captureException(err);
      toaster.error({
        title: "Error creating review assignments",
        description: getUserFacingErrorMessage(err)
      });
    } finally {
      setIsAssigning(false);
    }
  }, [rows, resolution, rubric, loadAndResolve, supabase, classId, assignmentId, dueDate, onAssigned, preview]);

  const stale = resolution !== null && resolvedRubricId !== (rubric?.id ?? null);
  const existingUpdateRows = useMemo(
    () => (resolution?.rows ?? []).filter((r) => r.status === "ready" && r.updates_existing_review),
    [resolution]
  );
  const reopenedCount = useMemo(
    () => existingUpdateRows.filter((r) => r.reopens_completed_review).length,
    [existingUpdateRows]
  );

  const totalRows = resolution?.rows.length ?? 0;
  const totalPages = Math.max(1, Math.ceil(totalRows / PREVIEW_PAGE_SIZE));
  const safePage = Math.min(page, totalPages - 1);
  const pageStart = safePage * PREVIEW_PAGE_SIZE;
  const visibleRows = resolution ? resolution.rows.slice(pageStart, pageStart + PREVIEW_PAGE_SIZE) : [];

  return (
    <Fieldset.Root borderColor="border.emphasized" borderWidth={1} borderRadius="md" p={2}>
      <Fieldset.Legend>
        <Heading size="md">Import from CSV</Heading>
      </Fieldset.Legend>
      <Fieldset.Content m={0}>
        <VStack align="stretch" gap={2}>
          <Text fontSize="sm" maxW="2xl">
            Assign specific graders to specific students with a CSV whose header row is{" "}
            <code>student_email,grader_email</code>, optionally with a <code>rubric_part</code> column (a part name,
            bare id, or <code>id:&lt;number&gt;</code> from the rubric chosen above; leave it out to assign the whole
            rubric). A group submission is assigned once, even if several of its members are listed. Rows that are
            already assigned to the same grader are left alone, so importing the same file again creates nothing new.
            The command-line equivalent is <code>pawtograder reviews assign --csv</code>.
          </Text>
          <HStack align="flex-end" gap={4} wrap="wrap">
            <Field.Root maxW="sm">
              <Field.Label>CSV file</Field.Label>
              <Input
                ref={fileRef}
                type="file"
                accept=".csv,text/csv"
                p={1.5}
                disabled={!rubric || !rolesReady || isResolving || isAssigning}
                onChange={(e) => {
                  const file = e.target.files?.[0];
                  e.target.value = "";
                  void onFileChange(file);
                }}
              />
              {!rolesReady && <Field.HelperText>Loading class roles…</Field.HelperText>}
            </Field.Root>
            <Field.Root maxW="xs">
              <Field.Label>Review due date ({timeZone})</Field.Label>
              <Input
                type="datetime-local"
                value={toLocalInput(dueDate, timeZone)}
                onChange={(e) => setDueDate(e.target.value ? fromLocalInput(e.target.value, timeZone) : "")}
              />
            </Field.Root>
            {rows && (
              <Button variant="outline" size="sm" onClick={() => void preview(rows)} loading={isResolving}>
                Check again
              </Button>
            )}
          </HStack>

          {assignmentRepoMode !== "no_submission" && (
            <Field.Root>
              <Switch
                checked={includeManualPlaceholders}
                onCheckedChange={(e) => setIncludeManualPlaceholders(e.checked)}
                disabled={isResolving || isAssigning}
              >
                Include manual placeholder stubs (students who did not submit)
              </Switch>
              <Field.HelperText>
                By default, empty placeholder submissions created via &ldquo;Grade anyway&rdquo; are excluded from CSV
                import, matching ordinary Bulk Assign.
              </Field.HelperText>
            </Field.Root>
          )}

          {fileErrors.length > 0 && (
            <Alert status="error" title="The CSV could not be read">
              {fileErrors.map((message) => (
                <Text key={message}>{message}</Text>
              ))}
            </Alert>
          )}
          {ignoredColumns.length > 0 && (
            <Text fontSize="sm" color="fg.muted">
              Ignored column(s): {ignoredColumns.join(", ")}
            </Text>
          )}
          {stale && (
            <Alert status="warning" title="The rubric changed">
              This preview was made for another rubric. Choose &ldquo;Check again&rdquo; before assigning.
            </Alert>
          )}

          {resolution && (
            <>
              <Text fontSize="sm" role="status">
                {resolution.summary.rows} row(s): {resolution.summary.ready} to assign,{" "}
                {resolution.summary.already_assigned} already assigned, {resolution.summary.duplicate} duplicate,{" "}
                {resolution.summary.stale_assignment} on a superseded submission, {resolution.summary.error} with
                errors.
              </Text>
              {existingUpdateRows.length > 0 && (
                <Alert status="warning" title="Some rows update existing review assignments">
                  <Text fontSize="sm">
                    {existingUpdateRows.length} row(s) add a rubric part to a grader&apos;s existing review assignment
                    on the same submission, which will update that review&apos;s due date
                    {reopenedCount > 0
                      ? ` and reopen ${reopenedCount} completed review(s) so the new part shows as pending`
                      : ""}
                    . Review the Details column before confirming.
                  </Text>
                </Alert>
              )}
              <Box overflowX="auto" maxH="480px" overflowY="auto">
                <Table.Root size="sm" stickyHeader>
                  <Table.Header>
                    <Table.Row>
                      <Table.ColumnHeader>Line</Table.ColumnHeader>
                      <Table.ColumnHeader>Student</Table.ColumnHeader>
                      <Table.ColumnHeader>Grader</Table.ColumnHeader>
                      <Table.ColumnHeader>Rubric part</Table.ColumnHeader>
                      <Table.ColumnHeader>Submission</Table.ColumnHeader>
                      <Table.ColumnHeader>Outcome</Table.ColumnHeader>
                      <Table.ColumnHeader>Details</Table.ColumnHeader>
                    </Table.Row>
                  </Table.Header>
                  <Table.Body>
                    {visibleRows.map((row) => {
                      const badge = rowBadge(row);
                      return (
                        <Table.Row key={row.line}>
                          <Table.Cell>{row.line}</Table.Cell>
                          <Table.Cell>
                            {row.student_email}
                            {row.student_name && (
                              <Text fontSize="xs" color="fg.muted">
                                {row.student_name}
                              </Text>
                            )}
                          </Table.Cell>
                          <Table.Cell>
                            {row.grader_email}
                            {row.grader_name && (
                              <Text fontSize="xs" color="fg.muted">
                                {row.grader_name}
                              </Text>
                            )}
                          </Table.Cell>
                          <Table.Cell>{row.rubric_part_name ?? row.rubric_part ?? "Whole rubric"}</Table.Cell>
                          <Table.Cell>{row.submission_id ?? "—"}</Table.Cell>
                          <Table.Cell>
                            <Badge colorPalette={badge.palette}>{badge.label}</Badge>
                          </Table.Cell>
                          <Table.Cell>
                            {row.errors.map((message) => (
                              <Text key={message} fontSize="xs" color="fg.error">
                                {message}
                              </Text>
                            ))}
                            {row.warnings.map((message) => (
                              <Text
                                key={message}
                                fontSize="xs"
                                color={row.updates_existing_review ? "fg.warning" : "fg.muted"}
                              >
                                {message}
                              </Text>
                            ))}
                          </Table.Cell>
                        </Table.Row>
                      );
                    })}
                  </Table.Body>
                </Table.Root>
              </Box>
              {totalRows > PREVIEW_PAGE_SIZE && (
                <HStack justifyContent="space-between" wrap="wrap" gap={2}>
                  <Text fontSize="xs" color="fg.muted">
                    Showing {pageStart + 1}–{Math.min(pageStart + PREVIEW_PAGE_SIZE, totalRows)} of {totalRows} rows
                    (Page {safePage + 1} of {totalPages})
                  </Text>
                  <HStack gap={2}>
                    <Button
                      size="xs"
                      variant="outline"
                      disabled={safePage === 0}
                      onClick={() => setPage((p) => Math.max(0, p - 1))}
                    >
                      Previous
                    </Button>
                    <Button
                      size="xs"
                      variant="outline"
                      disabled={safePage >= totalPages - 1}
                      onClick={() => setPage((p) => Math.min(totalPages - 1, p + 1))}
                    >
                      Next
                    </Button>
                  </HStack>
                </HStack>
              )}
              <HStack>
                <Button
                  colorPalette="green"
                  onClick={() => void assign()}
                  loading={isAssigning}
                  disabled={resolution.drafts.length === 0 || !dueDate || stale || isResolving}
                >
                  Assign {resolution.drafts.length} review(s)
                </Button>
                {(resolution.summary.error > 0 || resolution.summary.stale_assignment > 0) && (
                  <Text fontSize="sm" color="fg.muted">
                    Rows with errors, and rows whose work is still assigned on a superseded submission, are not
                    assigned. Fix them and import the file again; rows already assigned are left alone.
                  </Text>
                )}
              </HStack>
            </>
          )}
        </VStack>
      </Fieldset.Content>
    </Fieldset.Root>
  );
}
