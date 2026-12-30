"use client";

import { Alert } from "@/components/ui/alert";
import { toaster } from "@/components/ui/toaster";
import { useClassProfiles } from "@/hooks/useClassProfiles";
import { useCourseController, useStudentRoster } from "@/hooks/useCourseController";
import { getScore, useGradebookColumns, useGradebookController } from "@/hooks/useGradebook";
import { createClient } from "@/utils/supabase/client";
import {
  buildAtomicImportPayload,
  buildPreviewRows,
  buildStudentRosterIndex,
  collectInvalidScoreCells,
  describeAtomicImportError,
  makeGradebookColumnSlug,
  numberCsvRows,
  resolveCellScoreDecision,
  resolveStudentRows,
  SupabaseRequestError,
  type AmbiguousStudentMatch,
  type DuplicateStudentRows,
  type ImportPreviewStudent,
  type InvalidScoreCell,
  type PreviewRosterStudent,
  type PreviewRow
} from "@/lib/gradebookCsvImport";
import { GradebookColumn, UserProfile } from "@/utils/supabase/DatabaseTypes";
import { Box, Button, Dialog, HStack, Icon, List, NativeSelect, Portal, Table, Text, VStack } from "@chakra-ui/react";
import * as Sentry from "@sentry/nextjs";
import { parse } from "csv-parse/browser/esm/sync";
import { useCallback, useEffect, useState } from "react";
import { FiUpload } from "react-icons/fi";
import { LuChevronDown, LuChevronRight } from "react-icons/lu";

type ImportJob = {
  rows: string[][]; // Non-blank CSV rows; the first is the header
  rowNumbers: number[]; // 1-based row in the file for each entry of `rows`
  student_identifier_column: number;
  student_identifier_type: "email" | "sid";
  gradebook_columns: {
    name: string;
    idx_in_import: number;
  }[];
  filename: string;
};

type PreviewStudent = ImportPreviewStudent & {
  fullRow: string[]; // Full CSV row data
};

type PreviewCol = {
  name: string;
  isNew: boolean;
  existingCol: GradebookColumn | null;
  students: PreviewStudent[];
  maxScore?: number;
};

type PreviewData = {
  idType: "email" | "sid";
  idCol: number;
  previewCols: PreviewCol[];
  csvHeaders: string[]; // Full CSV headers for display
  duplicates: DuplicateStudentRows[]; // Students on more than one CSV row; the last row is imported
  ambiguous: AmbiguousStudentMatch[]; // Identifiers matching >1 active student; excluded from import
  nonFiniteCells: InvalidScoreCell[]; // Non-finite numeric cells (e.g. 1e309, Infinity); rejected
};

const WARNING_LIST_INITIAL_LIMIT = 10;

export default function ImportGradebookColumns() {
  const courseController = useCourseController();
  const { private_profile_id } = useClassProfiles();

  // State for managing collapsed/expanded sections in preview
  const [expandedSections, setExpandedSections] = useState({
    hasChanges: true,
    noChangesInFile: false,
    notInFile: false,
    noRosterMatch: false
  });
  const [showAllDuplicates, setShowAllDuplicates] = useState(false);
  const [showAllAmbiguous, setShowAllAmbiguous] = useState(false);
  const [showAllNonFinite, setShowAllNonFinite] = useState(false);
  const [importJob, setImportJob] = useState<ImportJob>();
  const [step, setStep] = useState<1 | 2 | 3>(1);
  const gradebookController = useGradebookController();
  const existingColumns = useGradebookColumns();
  // State for mapping
  const [studentIdentifierCol, setStudentIdentifierCol] = useState<number | null>(null);
  const [studentIdentifierType, setStudentIdentifierType] = useState<"email" | "sid">("email");
  const [columnMappings, setColumnMappings] = useState<Record<number, number | "new" | "ignore">>({}); // import col idx -> existing col id or 'new'
  const [autoMatchedColumns, setAutoMatchedColumns] = useState<Set<number>>(new Set()); // Track which columns were auto-matched
  const [newColumnMaxScores, setNewColumnMaxScores] = useState<Record<number, number>>({}); // import col idx -> max score for new columns
  const [previewData, setPreviewData] = useState<PreviewData | null>(null);
  const studentRoster = useStudentRoster();
  const [importing, setImporting] = useState(false);
  const [dialogOpen, setDialogOpen] = useState(false);

  const confirmImport = useCallback(async () => {
    if (!previewData) return;
    setImporting(true);
    const supabase = createClient();
    let payload: ReturnType<typeof buildAtomicImportPayload>;
    try {
      payload = buildAtomicImportPayload({
        columns: previewData.previewCols,
        fileName: importJob?.filename,
        creatorProfileId: private_profile_id,
        timestampIso: new Date().toISOString(),
        generateSlug: (name) => makeGradebookColumnSlug(name, Math.random().toString(36).substring(2, 10))
      });
    } catch (err: unknown) {
      const error = err as Error;
      toaster.error({
        title: "Import failed",
        description: error.message || "Invalid import settings."
      });
      setImporting(false);
      return;
    }

    try {
      const { newColumns, metadataUpdates, scoreUpdates, preservedGradesCount, existingTouchedColumnIds } = payload;
      let createdColumnIds: number[] = [];

      // Run new column creation, existing CSV column external_data updates, and score writes inside
      // one atomic Postgres transaction so any confirmed database error rolls back everything (#1393).
      if (newColumns.length > 0 || metadataUpdates.length > 0 || scoreUpdates.length > 0) {
        const { data, error: rpcError } = await supabase.rpc("import_gradebook_columns_and_scores", {
          p_class_id: gradebookController.class_id,
          p_gradebook_id: gradebookController.gradebook_id,
          p_new_columns: newColumns,
          p_metadata_updates: metadataUpdates,
          p_score_updates: scoreUpdates
        });
        if (rpcError) {
          throw new SupabaseRequestError(rpcError);
        }
        createdColumnIds = data ?? [];
      }

      const touchedGradebookColumnIds = Array.from(new Set([...createdColumnIds, ...existingTouchedColumnIds]));

      // Show warning if grades were preserved
      if (preservedGradesCount > 0) {
        toaster.info({
          title: "Some grades preserved",
          description: `${preservedGradesCount} existing grade(s) were preserved because students had no valid numeric entry in the import for those columns.`
        });
      }

      if (touchedGradebookColumnIds.length > 0) {
        await gradebookController.gradebook_columns.refetchByIds(touchedGradebookColumnIds);
      }
      toaster.success({
        title: "Import successful!",
        description: "Gradebook columns and scores have been imported."
      });
      // Reset all state after successful import
      setImportJob(undefined);
      setStep(1);
      setStudentIdentifierCol(null);
      setStudentIdentifierType("email");
      setColumnMappings({});
      setAutoMatchedColumns(new Set());
      setNewColumnMaxScores({});
      setPreviewData(null);
      setExpandedSections({
        hasChanges: true,
        noChangesInFile: false,
        notInFile: false,
        noRosterMatch: false
      });
      setShowAllDuplicates(false);
      setShowAllAmbiguous(false);
      setShowAllNonFinite(false);
      setDialogOpen(false);
    } catch (err: unknown) {
      const error = err as Error;
      Sentry.captureException(error);
      const { title, description } = describeAtomicImportError(error);
      toaster.error({
        title,
        description
      });
    } finally {
      setImporting(false);
    }
  }, [
    previewData,
    gradebookController.gradebook_id,
    gradebookController.class_id,
    private_profile_id,
    importJob?.filename,
    gradebookController.gradebook_columns
  ]);
  const importFile = useCallback((file: File) => {
    const reader = new FileReader();
    reader.onload = (e) => {
      const csvText = e.target?.result as string;
      // Keep blank lines while parsing so each record's index is its row in the file; the
      // duplicate warning quotes these row numbers.
      const parsedRows: string[][] = parse(csvText, {
        skip_empty_lines: false,
        relax_column_count: true
      });
      const { rows, rowNumbers } = numberCsvRows(parsedRows);

      setImportJob((prev) => ({
        ...prev,
        rows,
        rowNumbers,
        filename: file.name,
        // The following are placeholders; you may want to set them based on UI/logic
        student_identifier_column: 0,
        student_identifier_type: "email",
        gradebook_columns: []
      }));
    };
    reader.readAsText(file);
  }, []);
  useEffect(() => {
    if (step === 2 && importJob && importJob.rows && importJob.rows[0]) {
      const header = importJob.rows[0];
      const emailIdx = header.findIndex((col) => col.trim().toLowerCase() === "email");
      if (emailIdx !== -1) {
        setStudentIdentifierCol(emailIdx);
      }
    }
    // Only run when step or importJob changes
  }, [step, importJob]);

  // Auto-detect exact matches when entering step 2
  useEffect(() => {
    if (step === 2 && importJob && importJob.rows && importJob.rows[0] && existingColumns.length > 0) {
      const header = importJob.rows[0];
      const currentIdCol = studentIdentifierCol;

      // Auto-detect exact matches between CSV columns and existing gradebook columns
      // Default all columns to "ignore" unless they match
      const autoMappings: Record<number, number | "new" | "ignore"> = {};
      const autoMatchedIndices = new Set<number>();
      header.forEach((csvColName, idx) => {
        if (idx === currentIdCol) return; // Skip identifier column

        // Try to find exact match (case-insensitive, trimmed)
        const normalizedCsvName = csvColName.trim();
        const exactMatch = existingColumns.find(
          (ec) => ec.name.trim().toLowerCase() === normalizedCsvName.toLowerCase()
        );

        if (exactMatch) {
          autoMappings[idx] = exactMatch.id;
          autoMatchedIndices.add(idx);
        } else {
          // Default to ignored if no match found
          autoMappings[idx] = "ignore";
        }
      });

      // Only update mappings if current mappings are empty
      // Use a ref-like check by getting current state via a function
      setColumnMappings((currentMappings) => {
        if (Object.keys(currentMappings).length === 0) {
          setAutoMatchedColumns(autoMatchedIndices);
          return autoMappings;
        }
        return currentMappings;
      });
    }
  }, [step, importJob, existingColumns, studentIdentifierCol]);
  return (
    <Dialog.Root
      size={"md"}
      placement={"center"}
      open={dialogOpen}
      onOpenChange={(details) => {
        setDialogOpen(details.open);
        if (!details.open) {
          setImportJob(undefined);
          setStep(1);
          setStudentIdentifierCol(null);
          setStudentIdentifierType("email");
          setColumnMappings({});
          setNewColumnMaxScores({});
          setPreviewData(null);
          setShowAllDuplicates(false);
          setShowAllAmbiguous(false);
          setShowAllNonFinite(false);
          setImporting(false);
        }
      }}
    >
      <Dialog.Trigger asChild>
        <Button variant="outline" size="sm" onClick={() => setDialogOpen(true)}>
          <Icon as={FiUpload} mr={2} /> Import Columns
        </Button>
      </Dialog.Trigger>
      <Portal>
        <Dialog.Backdrop />
        <Dialog.Positioner>
          <Dialog.Content maxW={"100vw"} maxH={"100vh"} overflow={"auto"} width={"fit-content"}>
            <Dialog.Header>
              <Dialog.Title>Import Gradebook Columns</Dialog.Title>
            </Dialog.Header>
            <Dialog.Body>
              <VStack>
                {step === 1 && (
                  <>
                    <Text>Select a CSV file to import gradebook columns.</Text>
                    <input
                      type="file"
                      accept=".csv"
                      onChange={(e) => {
                        const file = e.target.files?.[0];
                        if (file) {
                          importFile(file);
                          setStep(2);
                        }
                      }}
                    />
                  </>
                )}
                {step === 2 && importJob && importJob.rows && importJob.rows.length > 0 && (
                  <>
                    <Text>Map columns from your CSV to gradebook columns.</Text>
                    <VStack align="stretch" gap={2}>
                      <Text fontWeight="bold">Select the student identifier column:</Text>
                      <NativeSelect.Root>
                        <NativeSelect.Field
                          value={studentIdentifierCol ?? ""}
                          onChange={(e) => setStudentIdentifierCol(Number(e.target.value))}
                        >
                          <option value="" disabled>
                            Select column
                          </option>
                          {importJob.rows[0].map((col, idx) => (
                            <option key={idx} value={idx}>
                              {col}
                            </option>
                          ))}
                        </NativeSelect.Field>
                      </NativeSelect.Root>
                      <Text fontWeight="bold">Identifier type:</Text>
                      <NativeSelect.Root>
                        <NativeSelect.Field
                          value={studentIdentifierType}
                          onChange={(e) => setStudentIdentifierType(e.target.value as "email" | "sid")}
                        >
                          <option value="email">Email</option>
                          <option value="sid">Student ID</option>
                        </NativeSelect.Field>
                      </NativeSelect.Root>
                      <Text fontWeight="bold" mt={4}>
                        Map grade columns:
                      </Text>
                      <Box p={3} borderRadius="md" bg="bg.muted" borderWidth="1px" borderColor="border.muted" mb={3}>
                        <VStack align="stretch" gap={1} fontSize="sm">
                          <HStack>
                            <Box
                              w="20px"
                              h="20px"
                              borderRadius="sm"
                              borderWidth="2px"
                              borderColor="border.success"
                              bg="bg.success"
                            />
                            <Text>Will update existing column</Text>
                          </HStack>
                          <HStack>
                            <Box
                              w="20px"
                              h="20px"
                              borderRadius="sm"
                              borderWidth="2px"
                              borderColor="border.info"
                              bg="bg.info"
                            />
                            <Text>Will create new column</Text>
                          </HStack>
                          <HStack>
                            <Box
                              w="20px"
                              h="20px"
                              borderRadius="sm"
                              borderWidth="1px"
                              borderStyle="dashed"
                              borderColor="border.warning"
                              bg="bg.warning"
                            />
                            <Text>Unmapped - needs attention</Text>
                          </HStack>
                          <HStack>
                            <Box
                              w="20px"
                              h="20px"
                              borderRadius="sm"
                              borderWidth="1px"
                              borderColor="border.muted"
                              bg="bg.muted"
                              opacity={0.6}
                            />
                            <Text>Will be ignored</Text>
                          </HStack>
                        </VStack>
                      </Box>
                      <VStack align="stretch" gap={2} mt={2}>
                        {importJob.rows[0].map((col, idx) => {
                          if (idx === studentIdentifierCol) return null;

                          const mapping = columnMappings[idx] ?? "ignore";
                          const isMapped = mapping !== "ignore" && mapping !== undefined;
                          const isIgnored = mapping === "ignore";
                          const isNew = mapping === "new";
                          const isExisting = typeof mapping === "number";

                          // Determine visual styling based on mapping status
                          let borderColor = "border.muted";
                          let bgColor = "transparent";
                          const borderStyle = "solid";
                          let borderWidth = "1px";
                          let opacity = 1;

                          if (isMapped && isExisting) {
                            // Mapped to existing column - success
                            borderColor = "border.success";
                            bgColor = "bg.success";
                            borderWidth = "2px";
                          } else if (isNew) {
                            // Creating new column - info
                            borderColor = "border.info";
                            bgColor = "bg.info";
                            borderWidth = "2px";
                          } else if (isIgnored) {
                            // Ignored - muted with strikethrough
                            borderColor = "border.muted";
                            bgColor = "bg.muted";
                            opacity = 0.6;
                          }

                          const matchedColumn = isExisting ? existingColumns.find((ec) => ec.id === mapping) : null;

                          return (
                            <Box
                              key={idx}
                              p={3}
                              borderRadius="md"
                              borderWidth={borderWidth}
                              borderStyle={borderStyle}
                              borderColor={borderColor}
                              bg={bgColor}
                              opacity={opacity}
                            >
                              <VStack align="stretch" gap={1}>
                                <HStack>
                                  <Text
                                    minW="120px"
                                    fontWeight={isMapped ? "semibold" : "normal"}
                                    textDecoration={isIgnored ? "line-through" : "none"}
                                  >
                                    {col}
                                  </Text>
                                  {isMapped && isExisting && matchedColumn && autoMatchedColumns.has(idx) && (
                                    <Box
                                      px={2}
                                      py={0.5}
                                      borderRadius="sm"
                                      bg="bg.success"
                                      color="fg.success"
                                      fontSize="xs"
                                      fontWeight="medium"
                                    >
                                      ✓ Auto-matched
                                    </Box>
                                  )}
                                  <NativeSelect.Root>
                                    <NativeSelect.Field
                                      value={mapping ?? "ignore"}
                                      onChange={(e) => {
                                        const newMapping =
                                          e.target.value === "new" || e.target.value === "ignore"
                                            ? e.target.value
                                            : Number(e.target.value);
                                        setColumnMappings((m) => ({
                                          ...m,
                                          [idx]: newMapping
                                        }));
                                        // Remove from auto-matched set when user manually changes
                                        setAutoMatchedColumns((prev) => {
                                          const next = new Set(prev);
                                          next.delete(idx);
                                          return next;
                                        });
                                        // Set default max score when selecting "new"
                                        if (e.target.value === "new") {
                                          setNewColumnMaxScores((scores) => ({
                                            ...scores,
                                            [idx]: scores[idx] ?? 100
                                          }));
                                        }
                                      }}
                                    >
                                      <option value="ignore">Ignore column</option>
                                      <option value="new">Create new column</option>
                                      {existingColumns.map((ec) => (
                                        <option key={ec.id} value={ec.id}>
                                          {ec.name}
                                        </option>
                                      ))}
                                    </NativeSelect.Field>
                                  </NativeSelect.Root>
                                </HStack>
                                {isMapped && isExisting && matchedColumn && (
                                  <Text fontSize="sm" color="fg.success" ml="120px">
                                    Will update: <strong>{matchedColumn.name}</strong>
                                  </Text>
                                )}
                                {isNew && (
                                  <>
                                    <Text fontSize="sm" color="fg.info" ml="120px">
                                      Will create new column: <strong>{col}</strong>
                                    </Text>
                                    <HStack ml="120px">
                                      <Text fontSize="sm" color="fg.muted" minW="80px">
                                        Max Score:
                                      </Text>
                                      <input
                                        type="number"
                                        value={newColumnMaxScores[idx] ?? 100}
                                        onChange={(e) => {
                                          const value = Number(e.target.value);
                                          setNewColumnMaxScores((scores) => ({
                                            ...scores,
                                            [idx]: value
                                          }));
                                        }}
                                        style={{
                                          width: "80px",
                                          padding: "4px 8px",
                                          border: "1px solid #ccc",
                                          borderRadius: "4px"
                                        }}
                                        min="0"
                                        step="0.01"
                                      />
                                    </HStack>
                                  </>
                                )}
                                {isIgnored && (
                                  <Text fontSize="sm" color="fg.muted" ml="120px" fontStyle="italic">
                                    Map to an existing column or create a new column
                                  </Text>
                                )}
                              </VStack>
                            </Box>
                          );
                        })}
                      </VStack>
                    </VStack>
                    <HStack mt={4}>
                      <Button onClick={() => setStep(1)} variant="outline" size="sm">
                        Back
                      </Button>
                      <Button
                        colorPalette="green"
                        size="sm"
                        onClick={() => {
                          // Build preview data
                          if (!importJob || !importJob.rows || importJob.rows.length < 2) return;
                          const header = importJob.rows[0];
                          const dataRows = importJob.rows.slice(1);
                          const dataRowNumbers = importJob.rowNumbers.slice(1);
                          // Build a map of identifier -> row
                          const idCol = studentIdentifierCol ?? 0;
                          const idType = studentIdentifierType;
                          // Pre-index active student-only roster entries once so every CSV row resolves
                          // in O(1), disabled enrollments and staff roles are never targeted, and
                          // ambiguous identifiers (>1 active student) are flagged and excluded.
                          const profileNameById = new Map(
                            (studentRoster ?? []).map((profile) => [profile.id, profile.name ?? null])
                          );
                          const rosterIndex = buildStudentRosterIndex(
                            courseController.getRosterWithUserInfo().data.map((r) => ({
                              privateProfileId: r.private_profile_id,
                              role: r.role,
                              disabled: r.disabled,
                              email: r.users.email,
                              sisUserId: r.users.sis_user_id,
                              name: profileNameById.get(r.private_profile_id) ?? null
                            }))
                          );
                          const {
                            rows: studentRows,
                            duplicates,
                            ambiguous
                          } = resolveStudentRows(
                            dataRows,
                            idCol,
                            idType,
                            (identifier) => rosterIndex.resolve(identifier, idType),
                            dataRowNumbers
                          );
                          // Build a list of columns to import (excluding ignored and identifier)
                          const importCols = header
                            .map((col, idx) => ({
                              idx,
                              name: col,
                              mapping: columnMappings[idx]
                            }))
                            .filter((c) => c.idx !== idCol && c.mapping !== "ignore");
                          // For each import col, build preview: new/updated, and for each student, old/new value
                          const previewCols = importCols.map((col) => {
                            let existingCol: GradebookColumn | null = null;
                            if (col.mapping !== "new") {
                              existingCol = existingColumns.find((ec) => ec.id === col.mapping) ?? null;
                            } else {
                              col.name = col.name + ` (Imported ${new Date().toLocaleDateString()})`;
                            }
                            // For each student, get identifier and new value
                            const students = studentRows.map(
                              ({
                                identifier,
                                privateProfileId,
                                row,
                                rowNumber,
                                ambiguous: rowAmbiguous
                              }): PreviewStudent => {
                                const newValue = (row[col.idx] ?? "").trim();
                                let oldValue = null;
                                if (existingCol && privateProfileId) {
                                  const found = gradebookController.getGradebookColumnStudent(
                                    existingCol.id,
                                    privateProfileId
                                  );
                                  oldValue = getScore(found) ?? null;
                                }
                                return {
                                  identifier,
                                  privateProfileId,
                                  oldValue,
                                  newValue,
                                  rowNumber,
                                  ...(rowAmbiguous ? { ambiguous: rowAmbiguous } : {}),
                                  fullRow: row
                                };
                              }
                            );
                            return {
                              name: col.name,
                              isNew: col.mapping === "new",
                              existingCol,
                              students,
                              maxScore: col.mapping === "new" ? (newColumnMaxScores[col.idx] ?? 100) : undefined
                            };
                          });
                          const nonFiniteCells = collectInvalidScoreCells(previewCols).filter(
                            (cell) => cell.reason === "non-finite"
                          );
                          setShowAllDuplicates(false);
                          setShowAllAmbiguous(false);
                          setShowAllNonFinite(false);
                          setPreviewData({
                            idType,
                            idCol,
                            previewCols,
                            csvHeaders: header,
                            duplicates,
                            ambiguous,
                            nonFiniteCells
                          });
                          setStep(3);
                        }}
                      >
                        Preview Import
                      </Button>
                    </HStack>
                  </>
                )}
                {step === 3 && previewData && (
                  <>
                    <Text fontWeight="bold" mb={4}>
                      Preview Changes
                    </Text>
                    {/* Filter out ignored columns for preview */}
                    {(() => {
                      const filteredPreviewCols = previewData.previewCols.filter((col) => col.isNew || col.existingCol);
                      const rosterData = courseController.getRosterWithUserInfo().data;
                      const rosterMap = new Map(
                        rosterData.map((rosterEntry) => [rosterEntry.private_profile_id, rosterEntry])
                      );

                      // Match CSV rows to roster students by the profile id the import writes to, not by
                      // identifier text, so the preview agrees with the import for leading-zero SIDs
                      // and differently cased emails.
                      type RosterInfo = { rosterEntry: (typeof rosterData)[0]; profile: UserProfile };
                      const previewRoster: PreviewRosterStudent<RosterInfo>[] = [];
                      studentRoster?.forEach((profile) => {
                        const rosterEntry = rosterMap.get(profile.id);
                        if (!rosterEntry) return;
                        let identifier: string | null = null;
                        if (previewData.idType === "email") {
                          identifier = rosterEntry.users.email
                            ? String(rosterEntry.users.email).trim().toLowerCase()
                            : null;
                        } else {
                          identifier =
                            rosterEntry.users.sis_user_id != null ? String(rosterEntry.users.sis_user_id).trim() : null;
                        }
                        previewRoster.push({
                          privateProfileId: profile.id,
                          identifier,
                          entry: { rosterEntry, profile }
                        });
                      });
                      type RowData = PreviewRow<PreviewStudent, RosterInfo>;
                      const allRows: RowData[] = buildPreviewRows(previewRoster, filteredPreviewCols);

                      // Segment rows into categories
                      const rowsWithChanges = allRows.filter((r) => r.hasChange && r.roster !== null);
                      const rowsNoChangesInFile = allRows.filter(
                        (r) => !r.hasChange && r.inImport && r.roster !== null
                      );
                      const rowsNotInFile = allRows.filter(
                        (r) =>
                          !r.inImport &&
                          r.roster !== null &&
                          !r.roster.rosterEntry.disabled &&
                          r.roster.rosterEntry.role === "student"
                      );
                      const rowsNoRosterMatch = allRows.filter((r) => r.roster === null);

                      // Sort each category by identifier
                      const sortByIdentifier = (a: RowData, b: RowData) => a.identifier.localeCompare(b.identifier);
                      rowsWithChanges.sort(sortByIdentifier);
                      rowsNoChangesInFile.sort(sortByIdentifier);
                      rowsNotInFile.sort(sortByIdentifier);
                      rowsNoRosterMatch.sort(sortByIdentifier);

                      // Helper to render table rows with consistent column widths
                      const renderTableRows = (rows: RowData[], sectionStartIdx: number) => {
                        return rows.map((rowData, idx) => {
                          const rosterEntry = rowData.roster?.rosterEntry ?? null;
                          const profile = rowData.roster?.profile ?? null;
                          const globalIdx = sectionStartIdx + idx;

                          return (
                            <Table.Row
                              key={`${sectionStartIdx}-${idx}`}
                              bg={
                                !rowData.inImport
                                  ? undefined
                                  : rowData.hasChange
                                    ? "bg.warning"
                                    : globalIdx % 2 === 1
                                      ? "bg.subtle"
                                      : undefined
                              }
                            >
                              <Table.Cell style={{ width: identifierColWidth, minWidth: identifierColWidth }}>
                                <Text truncate title={rowData.identifier}>
                                  {rowData.identifier}
                                </Text>
                              </Table.Cell>
                              <Table.Cell style={{ width: nameColWidth, minWidth: nameColWidth }}>
                                {rowData.ambiguous ? (
                                  <Text
                                    color="fg.error"
                                    fontSize="xs"
                                    truncate
                                    title={`Ambiguous match (${rowData.ambiguous.matchedNames.join(", ")}) — excluded from import`}
                                  >
                                    Ambiguous ({rowData.ambiguous.matchedNames.join(", ")})
                                  </Text>
                                ) : (
                                  <Text truncate title={profile?.name ?? "-"}>
                                    {profile?.name ?? "-"}
                                  </Text>
                                )}
                              </Table.Cell>
                              {previewData.idType === "sid" ? (
                                <Table.Cell style={{ width: emailSidColWidth, minWidth: emailSidColWidth }}>
                                  <Text truncate title={rosterEntry?.users.email ?? "-"}>
                                    {rosterEntry?.users.email ?? "-"}
                                  </Text>
                                </Table.Cell>
                              ) : (
                                <Table.Cell style={{ width: emailSidColWidth, minWidth: emailSidColWidth }}>
                                  <Text
                                    truncate
                                    title={
                                      rosterEntry?.users.sis_user_id != null
                                        ? String(rosterEntry.users.sis_user_id)
                                        : "-"
                                    }
                                  >
                                    {rosterEntry?.users.sis_user_id ?? "-"}
                                  </Text>
                                </Table.Cell>
                              )}
                              {filteredPreviewCols.map((col, colIdx) => {
                                const s = rowData.cells[colIdx];
                                if (!s)
                                  return (
                                    <Table.Cell key={colIdx} style={{ width: gradeColWidth, minWidth: gradeColWidth }}>
                                      -
                                    </Table.Cell>
                                  );

                                if (!s.privateProfileId) {
                                  const rawText = String(s.newValue ?? "").trim();
                                  return (
                                    <Table.Cell key={colIdx} style={{ width: gradeColWidth, minWidth: gradeColWidth }}>
                                      <Text
                                        as="span"
                                        color="fg.muted"
                                        title={
                                          rowData.ambiguous
                                            ? "Excluded from import (ambiguous student identifier)"
                                            : "Skipped (no matching active student on roster)"
                                        }
                                      >
                                        {rawText !== "" ? rawText : "-"}
                                      </Text>
                                    </Table.Cell>
                                  );
                                }

                                // Derive preview cell display from the exact same normalized score decision
                                // that buildAtomicImportPayload / buildScoreUpdates uses.
                                const decision = resolveCellScoreDecision(s.newValue, s.oldValue, col.isNew);

                                if (decision.kind === "change") {
                                  if (decision.oldScore === null) {
                                    return (
                                      <Table.Cell
                                        key={colIdx}
                                        style={{ width: gradeColWidth, minWidth: gradeColWidth }}
                                      >
                                        <Text as="b" color="fg.success">
                                          {decision.numericValue}
                                        </Text>
                                      </Table.Cell>
                                    );
                                  }
                                  return (
                                    <Table.Cell key={colIdx} style={{ width: gradeColWidth, minWidth: gradeColWidth }}>
                                      <s>{decision.oldScore}</s>{" "}
                                      <Text as="b" color="fg.success">
                                        {decision.numericValue}
                                      </Text>
                                    </Table.Cell>
                                  );
                                }

                                if (decision.kind === "invalid") {
                                  const isNonFinite = decision.reason === "non-finite";
                                  return (
                                    <Table.Cell key={colIdx} style={{ width: gradeColWidth, minWidth: gradeColWidth }}>
                                      {decision.oldScore !== null ? decision.oldScore : "-"}{" "}
                                      <Text
                                        as="span"
                                        color={isNonFinite ? "fg.error" : "fg.muted"}
                                        fontSize="xs"
                                        title={
                                          isNonFinite
                                            ? `Rejected non-finite score "${decision.rawValue}"`
                                            : `Ignored non-numeric value "${decision.rawValue}"`
                                        }
                                      >
                                        ({isNonFinite ? "invalid" : "ignored"}: {decision.rawValue})
                                      </Text>
                                    </Table.Cell>
                                  );
                                }

                                return (
                                  <Table.Cell key={colIdx} style={{ width: gradeColWidth, minWidth: gradeColWidth }}>
                                    {decision.oldScore !== null ? decision.oldScore : "-"}
                                  </Table.Cell>
                                );
                              })}
                            </Table.Row>
                          );
                        });
                      };

                      // Track row index across sections for alternating row colors
                      let currentRowIndex = 0;

                      // Define column widths - use fixed widths to prevent email column from expanding
                      const identifierColWidth = "200px";
                      const nameColWidth = "200px";
                      const emailSidColWidth = "150px";
                      const gradeColWidth = "100px";

                      const visibleDuplicates = showAllDuplicates
                        ? previewData.duplicates
                        : previewData.duplicates.slice(0, WARNING_LIST_INITIAL_LIMIT);
                      const visibleAmbiguous = showAllAmbiguous
                        ? previewData.ambiguous
                        : previewData.ambiguous.slice(0, WARNING_LIST_INITIAL_LIMIT);
                      const visibleNonFinite = showAllNonFinite
                        ? previewData.nonFiniteCells
                        : previewData.nonFiniteCells.slice(0, WARNING_LIST_INITIAL_LIMIT);

                      return (
                        <VStack align="stretch" gap={2}>
                          {previewData.ambiguous.length > 0 && (
                            <Alert
                              status="error"
                              data-testid="gradebook-import-ambiguous-warning"
                              title={
                                previewData.ambiguous.length === 1
                                  ? "1 identifier matches multiple active students and will be skipped"
                                  : `${previewData.ambiguous.length} identifiers match multiple active students and will be skipped`
                              }
                            >
                              <Text>
                                These identifiers match more than one active student on the roster, so their grades are
                                excluded from this import to avoid updating the wrong student.
                              </Text>
                              <List.Root ps={4} mt={1}>
                                {visibleAmbiguous.map((a) => (
                                  <List.Item key={`${a.identifier}-${a.rowNumbers[0]}`}>
                                    {a.identifier} (row{a.rowNumbers.length > 1 ? "s" : ""} {a.rowNumbers.join(", ")}):
                                    matches {a.matchedNames.join(", ")}
                                  </List.Item>
                                ))}
                              </List.Root>
                              {previewData.ambiguous.length > WARNING_LIST_INITIAL_LIMIT && (
                                <Button
                                  size="xs"
                                  variant="plain"
                                  mt={1}
                                  aria-expanded={showAllAmbiguous}
                                  onClick={() => setShowAllAmbiguous((prev) => !prev)}
                                >
                                  {showAllAmbiguous
                                    ? "Show fewer"
                                    : `Show all ${previewData.ambiguous.length} ambiguous identifiers`}
                                </Button>
                              )}
                            </Alert>
                          )}
                          {previewData.nonFiniteCells.length > 0 && (
                            <Alert
                              status="error"
                              data-testid="gradebook-import-nonfinite-warning"
                              title={
                                previewData.nonFiniteCells.length === 1
                                  ? "1 non-finite score value was rejected"
                                  : `${previewData.nonFiniteCells.length} non-finite score values were rejected`
                              }
                            >
                              <Text>
                                Score values must be finite numbers. These cells were rejected and will not be imported
                                (any existing grades for those students will be preserved).
                              </Text>
                              <List.Root ps={4} mt={1}>
                                {visibleNonFinite.map((cell, idx) => (
                                  <List.Item key={`${cell.identifier}-${cell.columnName}-${idx}`}>
                                    {cell.identifier}
                                    {cell.rowNumber != null ? ` (row ${cell.rowNumber})` : ""} — {cell.columnName}:{" "}
                                    <code>{cell.rawValue}</code>
                                    {cell.preservedOldScore !== null
                                      ? ` (keeping existing ${cell.preservedOldScore})`
                                      : " (skipped)"}
                                  </List.Item>
                                ))}
                              </List.Root>
                              {previewData.nonFiniteCells.length > WARNING_LIST_INITIAL_LIMIT && (
                                <Button
                                  size="xs"
                                  variant="plain"
                                  mt={1}
                                  aria-expanded={showAllNonFinite}
                                  onClick={() => setShowAllNonFinite((prev) => !prev)}
                                >
                                  {showAllNonFinite
                                    ? "Show fewer"
                                    : `Show all ${previewData.nonFiniteCells.length} rejected scores`}
                                </Button>
                              )}
                            </Alert>
                          )}
                          {previewData.duplicates.length > 0 && (
                            <Alert
                              status="warning"
                              data-testid="gradebook-import-duplicate-warning"
                              title={
                                previewData.duplicates.length === 1
                                  ? "1 identifier appears on more than one row"
                                  : `${previewData.duplicates.length} identifiers appear on more than one row`
                              }
                            >
                              <Text>
                                {previewData.duplicates.some((d) => d.status !== "matched")
                                  ? "For matched students, only the last row is imported for every column and shown in this preview; earlier rows are ignored. Unmatched or ambiguous identifiers listed below are excluded from import. Row 1 is the header."
                                  : "Only the last row for each student is imported, for every column. The other rows are ignored, and this preview shows the values from the last row. Row 1 is the header."}
                              </Text>
                              <List.Root ps={4} mt={1}>
                                {visibleDuplicates.map((d) => (
                                  <List.Item key={d.usedRowNumber}>
                                    {d.identifier}: rows {d.rowNumbers.join(", ")};{" "}
                                    {d.status === "matched"
                                      ? `using row ${d.usedRowNumber}`
                                      : d.status === "ambiguous"
                                        ? "excluded (ambiguous roster match)"
                                        : "skipped (no roster match)"}
                                  </List.Item>
                                ))}
                              </List.Root>
                              {previewData.duplicates.length > WARNING_LIST_INITIAL_LIMIT && (
                                <Button
                                  size="xs"
                                  variant="plain"
                                  mt={1}
                                  aria-expanded={showAllDuplicates}
                                  onClick={() => setShowAllDuplicates((prev) => !prev)}
                                >
                                  {showAllDuplicates
                                    ? "Show fewer"
                                    : `Show all ${previewData.duplicates.length} duplicate students`}
                                </Button>
                              )}
                            </Alert>
                          )}
                          <Box overflowX="auto">
                            <Table.Root width="100%" variant="outline" style={{ tableLayout: "fixed" }}>
                              <Table.Header>
                                <Table.Row>
                                  <Table.ColumnHeader
                                    align="left"
                                    style={{ width: identifierColWidth, minWidth: identifierColWidth }}
                                  >
                                    {previewData.idType === "email" ? "Email" : "Student ID"}
                                  </Table.ColumnHeader>
                                  <Table.ColumnHeader
                                    align="left"
                                    style={{ width: nameColWidth, minWidth: nameColWidth }}
                                  >
                                    Name
                                  </Table.ColumnHeader>
                                  {previewData.idType === "sid" ? (
                                    <Table.ColumnHeader
                                      align="left"
                                      style={{ width: emailSidColWidth, minWidth: emailSidColWidth }}
                                    >
                                      Email
                                    </Table.ColumnHeader>
                                  ) : (
                                    <Table.ColumnHeader
                                      align="left"
                                      style={{ width: emailSidColWidth, minWidth: emailSidColWidth }}
                                    >
                                      Student ID
                                    </Table.ColumnHeader>
                                  )}
                                  {filteredPreviewCols.map((col, colIdx) => (
                                    <Table.ColumnHeader
                                      key={colIdx}
                                      align="left"
                                      style={{ width: gradeColWidth, minWidth: gradeColWidth }}
                                    >
                                      <VStack align="flex-start" gap={1}>
                                        <Text
                                          as="span"
                                          color={col.isNew ? "fg.info" : "fg.success"}
                                          fontWeight="semibold"
                                        >
                                          {col.existingCol ? col.existingCol.name : col.name}
                                        </Text>
                                        {col.existingCol?.score_expression && (
                                          <Text as="span" color="fg.warning" fontSize="xs">
                                            Update will replace any existing score override
                                          </Text>
                                        )}
                                      </VStack>
                                    </Table.ColumnHeader>
                                  ))}
                                </Table.Row>
                              </Table.Header>

                              {/* Section 1: Has changes (always expanded) */}
                              {rowsWithChanges.length > 0 && (
                                <>
                                  <Table.Row
                                    cursor="pointer"
                                    _hover={{ opacity: 0.8 }}
                                    transition="opacity 0.2s"
                                    role="button"
                                    tabIndex={0}
                                    aria-expanded={expandedSections.hasChanges}
                                    onClick={() =>
                                      setExpandedSections((prev) => ({ ...prev, hasChanges: !prev.hasChanges }))
                                    }
                                    onKeyDown={(e) => {
                                      if (e.key === "Enter" || e.key === " ") {
                                        e.preventDefault();
                                        setExpandedSections((prev) => ({ ...prev, hasChanges: !prev.hasChanges }));
                                      }
                                    }}
                                    fontWeight="semibold"
                                    color="fg.success"
                                    bg="bg.subtle"
                                    borderTop="2px solid"
                                    borderColor="border.emphasized"
                                  >
                                    <Table.Cell colSpan={3 + filteredPreviewCols.length}>
                                      <HStack>
                                        <Icon as={expandedSections.hasChanges ? LuChevronDown : LuChevronRight} />
                                        <Text>Has changes ({rowsWithChanges.length})</Text>
                                      </HStack>
                                    </Table.Cell>
                                  </Table.Row>
                                  {expandedSections.hasChanges && (
                                    <Table.Body>
                                      {(() => {
                                        const startIdx = currentRowIndex;
                                        currentRowIndex += rowsWithChanges.length;
                                        return renderTableRows(rowsWithChanges, startIdx);
                                      })()}
                                    </Table.Body>
                                  )}
                                </>
                              )}

                              {/* Section 2: No changes to grades from this file, but in the file (collapsed by default) */}
                              {rowsNoChangesInFile.length > 0 && (
                                <>
                                  <Table.Row
                                    cursor="pointer"
                                    _hover={{ opacity: 0.8 }}
                                    transition="opacity 0.2s"
                                    role="button"
                                    tabIndex={0}
                                    aria-expanded={expandedSections.noChangesInFile}
                                    onClick={() =>
                                      setExpandedSections((prev) => ({
                                        ...prev,
                                        noChangesInFile: !prev.noChangesInFile
                                      }))
                                    }
                                    onKeyDown={(e) => {
                                      if (e.key === "Enter" || e.key === " ") {
                                        e.preventDefault();
                                        setExpandedSections((prev) => ({
                                          ...prev,
                                          noChangesInFile: !prev.noChangesInFile
                                        }));
                                      }
                                    }}
                                    fontWeight="semibold"
                                    color="fg.muted"
                                    bg="bg.subtle"
                                    borderTop="2px solid"
                                    borderColor="border.emphasized"
                                  >
                                    <Table.Cell colSpan={3 + filteredPreviewCols.length}>
                                      <HStack>
                                        <Icon as={expandedSections.noChangesInFile ? LuChevronDown : LuChevronRight} />
                                        <Text>
                                          No changes to grades from this file, but in the file (
                                          {rowsNoChangesInFile.length})
                                        </Text>
                                      </HStack>
                                    </Table.Cell>
                                  </Table.Row>
                                  {expandedSections.noChangesInFile && (
                                    <Table.Body>
                                      {(() => {
                                        const startIdx = currentRowIndex;
                                        currentRowIndex += rowsNoChangesInFile.length;
                                        return renderTableRows(rowsNoChangesInFile, startIdx);
                                      })()}
                                    </Table.Body>
                                  )}
                                </>
                              )}

                              {/* Section 3: Not in this file, but in the class (collapsed by default) */}
                              {rowsNotInFile.length > 0 && (
                                <>
                                  <Table.Row
                                    cursor="pointer"
                                    _hover={{ opacity: 0.8 }}
                                    transition="opacity 0.2s"
                                    role="button"
                                    tabIndex={0}
                                    aria-expanded={expandedSections.notInFile}
                                    onClick={() =>
                                      setExpandedSections((prev) => ({ ...prev, notInFile: !prev.notInFile }))
                                    }
                                    onKeyDown={(e) => {
                                      if (e.key === "Enter" || e.key === " ") {
                                        e.preventDefault();
                                        setExpandedSections((prev) => ({ ...prev, notInFile: !prev.notInFile }));
                                      }
                                    }}
                                    fontWeight="semibold"
                                    color="fg.muted"
                                    bg="bg.subtle"
                                    borderTop="2px solid"
                                    borderColor="border.emphasized"
                                  >
                                    <Table.Cell colSpan={3 + filteredPreviewCols.length}>
                                      <HStack>
                                        <Icon as={expandedSections.notInFile ? LuChevronDown : LuChevronRight} />
                                        <Text>Not in this file, but in the class ({rowsNotInFile.length})</Text>
                                      </HStack>
                                    </Table.Cell>
                                  </Table.Row>
                                  {expandedSections.notInFile && (
                                    <Table.Body>
                                      {(() => {
                                        const startIdx = currentRowIndex;
                                        currentRowIndex += rowsNotInFile.length;
                                        return renderTableRows(rowsNotInFile, startIdx);
                                      })()}
                                    </Table.Body>
                                  )}
                                </>
                              )}

                              {/* Section 4: In the import file but didn&apos;t match to the roster (collapsed by default) */}
                              {rowsNoRosterMatch.length > 0 && (
                                <>
                                  <Table.Row
                                    cursor="pointer"
                                    _hover={{ opacity: 0.8 }}
                                    transition="opacity 0.2s"
                                    role="button"
                                    tabIndex={0}
                                    aria-expanded={expandedSections.noRosterMatch}
                                    onClick={() =>
                                      setExpandedSections((prev) => ({ ...prev, noRosterMatch: !prev.noRosterMatch }))
                                    }
                                    onKeyDown={(e) => {
                                      if (e.key === "Enter" || e.key === " ") {
                                        e.preventDefault();
                                        setExpandedSections((prev) => ({
                                          ...prev,
                                          noRosterMatch: !prev.noRosterMatch
                                        }));
                                      }
                                    }}
                                    fontWeight="semibold"
                                    color="fg.warning"
                                    bg="bg.subtle"
                                    borderTop="2px solid"
                                    borderColor="border.emphasized"
                                  >
                                    <Table.Cell colSpan={3 + filteredPreviewCols.length}>
                                      <HStack>
                                        <Icon as={expandedSections.noRosterMatch ? LuChevronDown : LuChevronRight} />
                                        <Text>
                                          In the import file but didn&apos;t match to the roster (
                                          {rowsNoRosterMatch.length})
                                        </Text>
                                      </HStack>
                                    </Table.Cell>
                                  </Table.Row>
                                  {expandedSections.noRosterMatch && (
                                    <Table.Body>
                                      {(() => {
                                        const startIdx = currentRowIndex;
                                        currentRowIndex += rowsNoRosterMatch.length;
                                        return renderTableRows(rowsNoRosterMatch, startIdx);
                                      })()}
                                    </Table.Body>
                                  )}
                                </>
                              )}
                            </Table.Root>
                          </Box>
                        </VStack>
                      );
                    })()}
                    <HStack mt={4}>
                      <Button onClick={() => setStep(2)} variant="outline" size="sm">
                        Back
                      </Button>
                      <Button colorPalette="green" size="sm" loading={importing} onClick={confirmImport}>
                        Confirm Import
                      </Button>
                    </HStack>
                  </>
                )}
              </VStack>
            </Dialog.Body>
          </Dialog.Content>
        </Dialog.Positioner>
      </Portal>
    </Dialog.Root>
  );
}
