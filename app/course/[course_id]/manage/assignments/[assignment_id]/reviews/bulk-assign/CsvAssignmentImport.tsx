"use client";

import { Alert } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { toaster } from "@/components/ui/toaster";
import { loadCsvResolutionContext } from "@/lib/csvReviewAssignmentContext";
import { describeBulkAssignSkips } from "@/lib/gradingAutomation";
import { getUserFacingErrorMessage } from "@/lib/studentFacingErrorMessages";
import {
  parseAssignmentCsv,
  resolveCsvAssignments,
  type CsvAssignmentRow,
  type CsvResolution,
  type CsvRowStatus
} from "@/supabase/functions/_shared/csvReviewAssignment";
import { createClient } from "@/utils/supabase/client";
import type { Rubric } from "@/utils/supabase/DatabaseTypes";
import type { Json } from "@/utils/supabase/SupabaseTypes";
import { Badge, Box, Field, Fieldset, Heading, HStack, Input, Table, Text, VStack } from "@chakra-ui/react";
import { TZDate } from "@date-fns/tz";
import * as Sentry from "@sentry/nextjs";
import { useCallback, useMemo, useRef, useState } from "react";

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

/** Same drafts, in any order. */
function sameDrafts(a: CsvResolution["drafts"], b: CsvResolution["drafts"]): boolean {
  const key = (d: CsvResolution["drafts"][number]) => `${d.assignee_profile_id}:${d.submission_id}:${d.rubric_part_id}`;
  const left = a.map(key).sort();
  const right = b.map(key).sort();
  return left.length === right.length && left.every((k, i) => k === right[i]);
}

/**
 * CSV import on Bulk Assign Grading: `student_email,grader_email[,rubric_part]` rows, resolved by the
 * resolver `pawtograder reviews assign --csv` uses, previewed row by row, then written through
 * `bulk_assign_reviews`.
 */
export default function CsvAssignmentImport({
  classId,
  assignmentId,
  rubric,
  gradingRoleIds,
  rolesReady,
  timeZone,
  defaultDueDate,
  onAssigned
}: {
  classId: number;
  assignmentId: number;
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
  const [resolution, setResolution] = useState<CsvResolution | null>(null);
  const [resolvedRubricId, setResolvedRubricId] = useState<number | null>(null);
  const [isResolving, setIsResolving] = useState(false);
  const [isAssigning, setIsAssigning] = useState(false);
  const [dueDate, setDueDate] = useState<string>(defaultDueDate);

  const resolve = useCallback(
    async (csvRows: CsvAssignmentRow[]): Promise<CsvResolution | null> => {
      if (!rubric) return null;
      const context = await loadCsvResolutionContext(supabase, {
        classId,
        assignmentId,
        rubricId: rubric.id,
        gradingRoleIds
      });
      return resolveCsvAssignments(csvRows, context);
    },
    [supabase, classId, assignmentId, rubric, gradingRoleIds]
  );

  const preview = useCallback(
    async (csvRows: CsvAssignmentRow[]) => {
      setIsResolving(true);
      try {
        const result = await resolve(csvRows);
        setResolution(result);
        setResolvedRubricId(rubric?.id ?? null);
      } catch (err) {
        Sentry.captureException(err);
        toaster.error({
          title: "Could not check the CSV",
          description: getUserFacingErrorMessage(err)
        });
        setResolution(null);
      } finally {
        setIsResolving(false);
      }
    },
    [resolve, rubric?.id]
  );

  const onFileChange = useCallback(
    async (file: File | undefined) => {
      setResolution(null);
      setRows(null);
      setFileErrors([]);
      setIgnoredColumns([]);
      if (!file) return;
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
      // instructor confirms what is actually written.
      const fresh = await resolve(rows);
      if (!fresh) return;
      if (!sameDrafts(fresh.drafts, resolution.drafts)) {
        setResolution(fresh);
        toaster.create({
          type: "warning",
          title: "The preview changed",
          description:
            "Assignments or enrollments changed since the preview. Review the updated rows and confirm again."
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
        p_due_date: dueDate
      });
      if (error) throw error;
      const result = data as {
        success: boolean;
        error?: string;
        assignments_created?: number;
        assignments_updated?: number;
        skipped_auto_assigned?: number;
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
  }, [rows, resolution, rubric, resolve, supabase, classId, assignmentId, dueDate, onAssigned, preview]);

  const stale = resolution !== null && resolvedRubricId !== (rubric?.id ?? null);

  return (
    <Fieldset.Root borderColor="border.emphasized" borderWidth={1} borderRadius="md" p={2}>
      <Fieldset.Legend>
        <Heading size="md">Import from CSV</Heading>
      </Fieldset.Legend>
      <Fieldset.Content m={0}>
        <VStack align="stretch" gap={2}>
          <Text fontSize="sm" maxW="2xl">
            Assign specific graders to specific students with a CSV whose header row is{" "}
            <code>student_email,grader_email</code>, optionally with a <code>rubric_part</code> column (a part name or
            id from the rubric chosen above; leave it out to assign the whole rubric). A group submission is assigned
            once, even if several of its members are listed. Rows that are already assigned to the same grader are left
            alone, so importing the same file again creates nothing new. The command-line equivalent is{" "}
            <code>pawtograder reviews assign --csv</code>.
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
                onChange={(e) => void onFileChange(e.target.files?.[0])}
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
                    {resolution.rows.map((row) => (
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
                          <Badge colorPalette={STATUS_LABEL[row.status].palette}>
                            {STATUS_LABEL[row.status].label}
                          </Badge>
                        </Table.Cell>
                        <Table.Cell>
                          {row.errors.map((message) => (
                            <Text key={message} fontSize="xs" color="fg.error">
                              {message}
                            </Text>
                          ))}
                          {row.warnings.map((message) => (
                            <Text key={message} fontSize="xs" color="fg.muted">
                              {message}
                            </Text>
                          ))}
                        </Table.Cell>
                      </Table.Row>
                    ))}
                  </Table.Body>
                </Table.Root>
              </Box>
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
