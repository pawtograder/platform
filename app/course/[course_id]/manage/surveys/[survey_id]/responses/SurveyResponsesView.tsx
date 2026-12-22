"use client";
import { ReportBlock } from "@/components/bugReport/ReportBlock";

import SurveyAnalytics from "@/components/survey/SurveyAnalytics";
import { TimeZoneAwareDate } from "@/components/TimeZoneAwareDate";
import { useClassProfiles } from "@/hooks/useClassProfiles";
import { useSurveyResponses } from "@/hooks/useCourseController";
import type { SurveyAnalyticsConfig } from "@/types/survey-analytics";
import type { Survey, SurveyResponseWithProfile } from "@/types/survey";
import { Badge, Box, Button, Container, Heading, HStack, Icon, Input, Table, Text, VStack } from "@chakra-ui/react";
import { TZDate } from "@date-fns/tz";
import { differenceInDays, differenceInHours, isWithinInterval, parseISO } from "date-fns";
import { formatInTimeZone } from "date-fns-tz";
import { useRouter } from "next/navigation";
import { useCallback, useEffect, useMemo, useState } from "react";
import { FiFilter, FiX } from "react-icons/fi";
import { Model } from "survey-core";

type SurveyResponsesViewProps = {
  courseId: string;
  surveyId: string;
  surveyDbId: string;
  surveyTitle: Survey["title"];
  surveyVersion: number;
  surveyStatus: Survey["status"];
  surveyJson: Survey["json"];
  surveyDueDate: Survey["due_date"];
  initialResponses: SurveyResponseWithProfile[];
  totalStudents: number;
  timezone: string;
  analyticsConfig?: SurveyAnalyticsConfig | null;
  seriesId?: string | null;
};

/**
 * Gets question answer keys and titles from survey JSON in page order for dynamic column headers.
 * Uses `q.getValueName()` so questions configured with `valueName` match their stored response keys,
 * and also records SurveyJS's comment suffix (default `-Comment`) so auxiliary Other/comment keys
 * are recognized as belonging to current questions.
 */
function getOrderedQuestions(surveyJson: Survey["json"]): {
  names: string[];
  titles: Record<string, string>;
  commentKeyByQuestion: Record<string, string>;
  commentTitles: Record<string, string>;
  calculatedNames: string[];
} {
  const names: string[] = [];
  const titles: Record<string, string> = Object.create(null);
  const commentKeyByQuestion: Record<string, string> = Object.create(null);
  const commentTitles: Record<string, string> = Object.create(null);
  const calculatedNames: string[] = [];
  try {
    const survey = new Model(surveyJson);
    const commentSuffix = survey.commentSuffix || "-Comment";
    // getAllQuestions() returns questions page by page, maintaining the survey flow
    survey.getAllQuestions().forEach((q) => {
      const key = q.getValueName() || q.name;
      if (key) {
        const label = q.title || q.name || key;
        if (!Object.prototype.hasOwnProperty.call(titles, key)) {
          names.push(key);
          titles[key] = label;
        } else if (!titles[key].split(" / ").includes(label)) {
          titles[key] = `${titles[key]} / ${label}`;
        }
        const commentKey = `${key}${commentSuffix}`;
        commentKeyByQuestion[key] = commentKey;
        commentTitles[commentKey] = `${titles[key]} (comment)`;
      }
    });
    // Calculated values with includeIntoResult write into model.data without appearing in getAllQuestions().
    survey.calculatedValues?.forEach((cv) => {
      if (cv.includeIntoResult && cv.name && !Object.prototype.hasOwnProperty.call(titles, cv.name)) {
        calculatedNames.push(cv.name);
        titles[cv.name] = cv.name;
      }
    });
  } catch {
    /* ignore */
  }
  return { names, titles, commentKeyByQuestion, commentTitles, calculatedNames };
}

/** Maximum number of non-schema additional response keys rendered as columns in the table. */
export const MAX_RENDERED_ADDITIONAL_RESPONSE_COLUMNS = 50;

type OrderedSurveyQuestions = ReturnType<typeof getOrderedQuestions>;

/**
 * Merges precomputed survey-schema columns with any additional response keys stored in existing
 * responses without reconstructing the SurveyJS `Model` on every response update.
 */
function mergeResponseQuestionColumns(
  ordered: OrderedSurveyQuestions,
  responses: ReadonlyArray<{ response?: unknown }>,
  maxAdditionalColumns: number = MAX_RENDERED_ADDITIONAL_RESPONSE_COLUMNS
): {
  names: string[];
  exportNames: string[];
  titles: Record<string, string>;
  omittedAdditionalCount: number;
} {
  const { names, commentKeyByQuestion, commentTitles, calculatedNames } = ordered;
  const titles: Record<string, string> = { ...ordered.titles };
  const seen = new Set([...names, ...calculatedNames]);
  const presentCommentKeys = new Set<string>();
  const unmatchedNames: string[] = [];
  for (const resp of responses) {
    const answers = resp.response;
    if (answers && typeof answers === "object" && !Array.isArray(answers)) {
      for (const key of Object.keys(answers as Record<string, unknown>)) {
        if (seen.has(key)) continue;
        if (Object.prototype.hasOwnProperty.call(commentTitles, key)) {
          presentCommentKeys.add(key);
          continue;
        }
        seen.add(key);
        unmatchedNames.push(key);
      }
    }
  }

  const orderedNames: string[] = [];
  for (const name of names) {
    orderedNames.push(name);
    const commentKey = commentKeyByQuestion[name];
    if (commentKey && presentCommentKeys.has(commentKey) && !seen.has(commentKey)) {
      seen.add(commentKey);
      orderedNames.push(commentKey);
      titles[commentKey] = commentTitles[commentKey];
    }
  }
  for (const calcName of calculatedNames) {
    orderedNames.push(calcName);
  }

  unmatchedNames.sort((a, b) => a.localeCompare(b));
  for (const key of unmatchedNames) {
    titles[key] = `${key} (additional field)`;
  }
  const boundedCap = Math.max(0, maxAdditionalColumns);
  const renderedAdditional = unmatchedNames.slice(0, boundedCap);
  const omittedAdditionalCount = Math.max(0, unmatchedNames.length - renderedAdditional.length);
  return {
    names: [...orderedNames, ...renderedAdditional],
    exportNames: [...orderedNames, ...unmatchedNames],
    titles,
    omittedAdditionalCount
  };
}

/**
 * Gets question answer keys and titles from the current survey JSON in page order, plus any
 * auxiliary SurveyJS comment keys, calculated result keys, and additional response keys stored
 * in existing responses (e.g. from earlier revisions) so answers remain visible in the table and
 * CSV export without mislabeling current fields.
 *
 * Table rendering (`names`) caps unmatched additional keys at `maxAdditionalColumns` to prevent
 * unbounded DOM rendering from responses with thousands of extra keys; `exportNames` keeps all
 * keys so CSV export retains complete data.
 */
export function getAllResponseQuestionColumns(
  surveyJson: Survey["json"],
  responses: ReadonlyArray<{ response?: unknown }>,
  maxAdditionalColumns: number = MAX_RENDERED_ADDITIONAL_RESPONSE_COLUMNS
): {
  names: string[];
  exportNames: string[];
  titles: Record<string, string>;
  omittedAdditionalCount: number;
} {
  return mergeResponseQuestionColumns(getOrderedQuestions(surveyJson), responses, maxAdditionalColumns);
}

/**
 * Reads an answer key as an own property of the response object so keys like `constructor` or
 * `toString` never resolve to inherited `Object.prototype` methods on responses that omit them.
 */
export function getResponseAnswer(answers: Record<string, unknown> | null | undefined, key: string): unknown {
  if (!answers || typeof answers !== "object" || Array.isArray(answers)) {
    return undefined;
  }
  return Object.prototype.hasOwnProperty.call(answers, key) ? answers[key] : undefined;
}

function getColumnTitle(titles: Record<string, string>, key: string): string {
  return Object.prototype.hasOwnProperty.call(titles, key) ? titles[key] : key;
}

/**
 * Formats response values for display in the table
 */
function formatResponseValue(value: unknown): string {
  if (value === null || value === undefined) {
    return "—";
  }

  if (typeof value === "string") {
    return value;
  }

  if (typeof value === "number" || typeof value === "boolean") {
    return String(value);
  }

  if (Array.isArray(value)) {
    return value.join(", ");
  }

  if (typeof value === "object") {
    // For complex objects, try to extract meaningful data
    const obj = value as Record<string, unknown>;
    if (obj.text && typeof obj.text === "string") return obj.text;
    if (obj.value) return String(obj.value);
    if (obj.name && typeof obj.name === "string") return obj.name;
    if (obj.title && typeof obj.title === "string") return obj.title;

    // If it's a simple object with string values, join them
    const stringValues = Object.values(obj).filter((v) => typeof v === "string");
    if (stringValues.length > 0) {
      return stringValues.join(", ");
    }

    // Last resort: JSON stringify (truncated)
    const jsonStr = JSON.stringify(value);
    return jsonStr.length > 50 ? jsonStr.substring(0, 50) + "..." : jsonStr;
  }

  return String(value);
}

/**
 * Formats response values losslessly for CSV export so structured answers (e.g. dynamic panels,
 * matrices, or nested objects in additional fields) are serialized as JSON rather than truncated
 * or coerced to `[object Object]`.
 */
export function formatResponseValueForCSV(value: unknown): string {
  if (value === null || value === undefined) {
    return "";
  }

  if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") {
    return String(value);
  }

  if (Array.isArray(value)) {
    const allPrimitive = value.every(
      (item) =>
        item === null ||
        item === undefined ||
        typeof item === "string" ||
        typeof item === "number" ||
        typeof item === "boolean"
    );
    if (allPrimitive) {
      return value.map((item) => (item === null || item === undefined ? "" : String(item))).join(", ");
    }
    return JSON.stringify(value);
  }

  if (typeof value === "object") {
    return JSON.stringify(value);
  }

  return String(value);
}

function escapeCSVValue(value: unknown): string {
  if (value === null || value === undefined) {
    return "";
  }

  const stringValue = String(value);

  // Prevent CSV/Excel formula injection (OWASP/CWE-1236)
  // Characters =, +, -, @ at the start can be interpreted as formulas
  const trimmed = stringValue.trimStart();
  if (["=", "+", "-", "@"].includes(trimmed[0] ?? "")) {
    // Leading apostrophe forces text interpretation in spreadsheet applications
    return `"'${stringValue.replace(/"/g, '""')}"`;
  }

  // If string value contains comma, quote, or newline, wrap in quotes and escape internal quotes
  if (stringValue.includes(",") || stringValue.includes('"') || stringValue.includes("\n")) {
    return `"${stringValue.replace(/"/g, '""')}"`;
  }

  return stringValue;
}

export type TimeRemainingDisplay = {
  label: string;
  isUrgentOrPast: boolean;
  isLessThan24Hours: boolean;
};

/**
 * Formats the TIME REMAINING summary card for a survey.
 * Only a survey whose status is actually `"closed"` renders `"Closed"`; a published
 * (or draft) survey past its soft due date renders `"Overdue"`, since students can
 * still submit late responses.
 */
export function getSurveyTimeRemaining(
  surveyStatus: Survey["status"],
  surveyDueDate: Survey["due_date"],
  currentTime: Date
): TimeRemainingDisplay {
  if (surveyStatus === "closed") {
    return { label: "Closed", isUrgentOrPast: true, isLessThan24Hours: false };
  }

  if (!surveyDueDate) {
    return { label: "—", isUrgentOrPast: false, isLessThan24Hours: false };
  }

  const dueDate = new Date(surveyDueDate);
  if (dueDate.getTime() <= currentTime.getTime()) {
    return { label: "Overdue", isUrgentOrPast: true, isLessThan24Hours: false };
  }

  const totalHoursLeft = differenceInHours(dueDate, currentTime);
  const daysLeft = differenceInDays(dueDate, currentTime);
  const hoursLeft = totalHoursLeft % 24;
  const isLessThan24Hours = totalHoursLeft < 24;

  let label: string;
  if (daysLeft > 0) {
    label = `${daysLeft} day${daysLeft !== 1 ? "s" : ""}${hoursLeft > 0 ? `, ${hoursLeft}h` : ""}`;
  } else if (hoursLeft > 0) {
    const minutesLeft = Math.floor((dueDate.getTime() - currentTime.getTime()) / (1000 * 60)) % 60;
    label = `${hoursLeft}h${minutesLeft > 0 ? ` ${minutesLeft}m` : ""}`;
  } else {
    const minutesLeft = Math.floor((dueDate.getTime() - currentTime.getTime()) / (1000 * 60));
    label = minutesLeft > 0 ? `${minutesLeft}m` : "Less than 1m";
  }

  return { label, isUrgentOrPast: false, isLessThan24Hours };
}

export default function SurveyResponsesView({
  courseId,
  surveyDbId,
  surveyTitle,
  surveyVersion,
  surveyStatus,
  surveyJson,
  surveyDueDate,
  initialResponses,
  totalStudents,
  timezone,
  analyticsConfig = null,
  seriesId
}: SurveyResponsesViewProps) {
  const router = useRouter();
  const { private_profile_id } = useClassProfiles();

  // Use the hook for realtime response updates
  const { responses: liveResponses, isLoading: responsesLoading } = useSurveyResponses(surveyDbId);

  // Use live responses if available, otherwise fall back to initial SSR data
  const responses: SurveyResponseWithProfile[] = useMemo(() => {
    if (responsesLoading && initialResponses.length > 0) {
      // While loading, use SSR data
      return initialResponses;
    }
    // Once loaded, use live data (with proper type casting)
    return liveResponses.map((r) => ({
      ...r,
      profiles: r.profiles || { id: r.profile_id, name: null }
    })) as SurveyResponseWithProfile[];
  }, [liveResponses, initialResponses, responsesLoading]);

  // Filter state
  const [dateRangeStart, setDateRangeStart] = useState<string>("");
  const [dateRangeEnd, setDateRangeEnd] = useState<string>("");
  const [selectedQuestions, setSelectedQuestions] = useState<string[]>([]); // Questions to show in table
  const [showFilters, setShowFilters] = useState(false);
  const [anonymousMode, setAnonymousMode] = useState(false);
  const [currentTime, setCurrentTime] = useState(new Date());

  useEffect(() => {
    const interval = setInterval(() => {
      setCurrentTime(new Date());
    }, 60000); // Update every minute

    return () => clearInterval(interval);
  }, []);

  const totalResponses = responses.length;

  // Memoize schema-derived questions separately so realtime response updates do not rebuild SurveyJS Model.
  const orderedSurveyQuestions = useMemo(() => getOrderedQuestions(surveyJson), [surveyJson]);

  // Get dynamic question columns from survey JSON in page order, plus bounded additional response keys
  const {
    names: allQuestionNames,
    exportNames: allExportQuestionNames,
    titles: questionTitles,
    omittedAdditionalCount
  } = useMemo(() => {
    return mergeResponseQuestionColumns(orderedSurveyQuestions, responses);
  }, [orderedSurveyQuestions, responses]);

  const visibleQuestions = useMemo(() => {
    if (selectedQuestions.length === 0) {
      return allQuestionNames;
    }
    const selected = new Set(selectedQuestions);
    return allQuestionNames.filter((name) => selected.has(name));
  }, [allQuestionNames, selectedQuestions]);

  // Filter responses based on active filters
  const filteredResponses = useMemo(() => {
    let filtered = responses;

    // Date range filter
    if (dateRangeStart && dateRangeEnd) {
      try {
        const startDate = parseISO(dateRangeStart);
        const endDate = parseISO(dateRangeEnd);
        filtered = filtered.filter((response) => {
          if (!response.submitted_at) return false;
          const submittedDate = parseISO(response.submitted_at);
          return isWithinInterval(submittedDate, { start: startDate, end: endDate });
        });
      } catch (error) {
        // Error parsing date range
        void error;
      }
    }

    // Deterministic ordering: realtime arrival order is non-deterministic across
    // runs. Sort by student name (then id) so the responses table renders the
    // same way every time — required for visual regression stability.
    return [...filtered].sort((a, b) => {
      const nameA = a.profiles?.name ?? "";
      const nameB = b.profiles?.name ?? "";
      const byName = nameA.localeCompare(nameB);
      if (byName !== 0) return byName;
      return String(a.id).localeCompare(String(b.id));
    });
  }, [responses, dateRangeStart, dateRangeEnd]);

  // Count active filters
  const activeFilterCount = useMemo(() => {
    let count = 0;
    if (dateRangeStart && dateRangeEnd) count++;
    if (selectedQuestions.length > 0) count++;
    if (anonymousMode) count++;
    return count;
  }, [dateRangeStart, dateRangeEnd, selectedQuestions, anonymousMode]);

  // Clear all filters
  const clearAllFilters = useCallback(() => {
    setDateRangeStart("");
    setDateRangeEnd("");
    setSelectedQuestions([]);
    setAnonymousMode(false);
  }, []);

  // Toggle question selection
  const toggleQuestion = useCallback((questionName: string) => {
    setSelectedQuestions((prev) => {
      if (prev.includes(questionName)) {
        return prev.filter((q) => q !== questionName);
      } else {
        return [...prev, questionName];
      }
    });
  }, []);

  const distinctRespondentCount = useMemo(
    () => new Set(filteredResponses.map((r) => r.profile_id)).size,
    [filteredResponses]
  );
  const responseRate = totalStudents > 0 ? ((distinctRespondentCount / totalStudents) * 100).toFixed(0) : 0;

  // Calculate time remaining until deadline
  const {
    label: timeRemaining,
    isUrgentOrPast: isOverdue,
    isLessThan24Hours
  } = getSurveyTimeRemaining(surveyStatus, surveyDueDate, currentTime);

  const exportToCSV = useCallback(() => {
    if (filteredResponses.length === 0) {
      return;
    }

    const headers = [
      "Student Name",
      "Submitted At",
      ...allExportQuestionNames.map((questionName) => getColumnTitle(questionTitles, questionName))
    ];

    const csvRows = filteredResponses.map((response) => {
      const answers = (response.response ?? {}) as Record<string, unknown>;
      const row = [
        response.profiles?.name || "N/A",
        response.submitted_at
          ? formatInTimeZone(new TZDate(response.submitted_at), timezone, "MMM d, yyyy, h:mm a")
          : "—",
        ...allExportQuestionNames.map((questionName) => {
          const value = getResponseAnswer(answers, questionName);
          return formatResponseValueForCSV(value);
        })
      ];
      return row.map(escapeCSVValue).join(",");
    });

    const csvContent = [headers.map(escapeCSVValue).join(","), ...csvRows].join("\n");
    const blob = new Blob([csvContent], { type: "text/csv;charset=utf-8;" });
    const link = document.createElement("a");
    const url = URL.createObjectURL(blob);
    link.setAttribute("href", url);
    link.setAttribute(
      "download",
      `survey-responses-${surveyTitle.replace(/[^a-z0-9]/gi, "_")}-${new Date().toISOString().split("T")[0]}.csv`
    );
    link.style.visibility = "hidden";
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
    URL.revokeObjectURL(url);
  }, [filteredResponses, allExportQuestionNames, questionTitles, surveyTitle, timezone]);

  return (
    <Container py={8} maxW="1200px" my={2}>
      <VStack align="stretch" gap={4} w="100%">
        {/* Title */}
        <Heading size="2xl" color="fg">
          Survey Responses: {surveyTitle}
        </Heading>

        {/* Action Buttons */}
        <HStack justify="space-between" mb={4}>
          <Button
            variant="outline"
            size="sm"
            bg="transparent"
            borderColor="border"
            color="fg"
            _hover={{ bg: "gray.subtle" }}
            onClick={() => router.push(`/course/${courseId}/manage/surveys`)}
          >
            ← Back to Surveys
          </Button>
          <HStack gap={2}>
            <Button
              size="sm"
              variant="outline"
              borderColor="border"
              color="fg"
              _hover={{ bg: "gray.subtle" }}
              onClick={() => setShowFilters(!showFilters)}
            >
              <Icon as={FiFilter} mr={2} />
              Filters
              {activeFilterCount > 0 && (
                <Badge ml={2} colorPalette="blue" bg="blue.solid" color="white" borderRadius="full" px={2}>
                  {activeFilterCount}
                </Badge>
              )}
            </Button>
            <Button
              size="sm"
              variant="solid"
              colorPalette="green"
              bg="green.solid"
              color="white"
              _hover={{ bg: "green.emphasized" }}
              onClick={exportToCSV}
              disabled={filteredResponses.length === 0}
            >
              Export to CSV
            </Button>
          </HStack>
        </HStack>

        {/* Filter Panel */}
        {showFilters && (
          <Box bg="bg.muted" border="1px solid" borderColor="border" borderRadius="lg" p={4} mb={4}>
            <VStack align="stretch" gap={4}>
              <HStack justify="space-between">
                <Text fontWeight="bold" color="fg">
                  Filter Responses
                </Text>
                {activeFilterCount > 0 && (
                  <Button size="sm" variant="ghost" onClick={clearAllFilters}>
                    Clear All
                  </Button>
                )}
              </HStack>

              {/* Date Range Filter */}
              <Box>
                <Text fontSize="sm" fontWeight="medium" color="fg" mb={2}>
                  Date Range
                </Text>
                <HStack gap={2}>
                  <Input
                    type="date"
                    size="sm"
                    value={dateRangeStart}
                    onChange={(e) => setDateRangeStart(e.target.value)}
                    placeholder="Start date"
                  />
                  <Text color="fg">to</Text>
                  <Input
                    type="date"
                    size="sm"
                    value={dateRangeEnd}
                    onChange={(e) => setDateRangeEnd(e.target.value)}
                    placeholder="End date"
                  />
                </HStack>
              </Box>

              {/* Anonymous Mode Toggle */}
              <Box>
                <Text fontSize="sm" fontWeight="medium" color="fg" mb={2}>
                  Anonymous Mode
                </Text>
                <HStack gap={2}>
                  <input
                    type="checkbox"
                    checked={anonymousMode}
                    onChange={() => setAnonymousMode(!anonymousMode)}
                    style={{ cursor: "pointer" }}
                  />
                  <Text fontSize="sm" color="fg">
                    Hide student names and submission times
                  </Text>
                </HStack>
              </Box>

              {/* Filter by Question Columns */}
              {allQuestionNames.length > 0 && (
                <Box>
                  <Text fontSize="sm" fontWeight="medium" color="fg" mb={2}>
                    Show Specific Questions (leave empty to show all)
                  </Text>
                  <VStack align="stretch" gap={2}>
                    {allQuestionNames.map((qName) => (
                      <HStack key={qName} gap={2}>
                        <input
                          type="checkbox"
                          checked={selectedQuestions.includes(qName)}
                          onChange={() => toggleQuestion(qName)}
                          style={{ cursor: "pointer" }}
                        />
                        <Text fontSize="sm" color="fg">
                          {getColumnTitle(questionTitles, qName)}
                        </Text>
                      </HStack>
                    ))}
                  </VStack>
                </Box>
              )}
            </VStack>
          </Box>
        )}

        {/* Active Filters Display */}
        {activeFilterCount > 0 && (
          <HStack gap={2} wrap="wrap" mb={4}>
            {dateRangeStart && dateRangeEnd && (
              <Badge colorPalette="blue" bg="blue.solid" color="white" px={3} py={1} borderRadius="full">
                Date: {dateRangeStart} to {dateRangeEnd}
                <Icon
                  as={FiX}
                  ml={2}
                  cursor="pointer"
                  onClick={() => {
                    setDateRangeStart("");
                    setDateRangeEnd("");
                  }}
                />
              </Badge>
            )}
            {selectedQuestions.length > 0 && (
              <Badge colorPalette="blue" bg="blue.solid" color="white" px={3} py={1} borderRadius="full">
                Showing {selectedQuestions.length} question{selectedQuestions.length !== 1 ? "s" : ""}
                <Icon as={FiX} ml={2} cursor="pointer" onClick={() => setSelectedQuestions([])} />
              </Badge>
            )}
            {anonymousMode && (
              <Badge colorPalette="blue" bg="blue.solid" color="white" px={3} py={1} borderRadius="full">
                Anonymous Mode
                <Icon as={FiX} ml={2} cursor="pointer" onClick={() => setAnonymousMode(false)} />
              </Badge>
            )}
          </HStack>
        )}
      </VStack>

      <Text color="fg" mb={6}>
        Viewing responses for this survey (v{surveyVersion})
      </Text>

      {/* Summary Cards */}
      <HStack gap={4} mb={8} justify="flex-start" wrap="wrap">
        <Box bg="bg.muted" border="1px solid" borderColor="border" borderRadius="lg" p={4} minW="200px" flex="1">
          <Text fontSize="sm" color="fg.muted" mb={1}>
            TOTAL RESPONSES
          </Text>
          <Text fontSize="2xl" fontWeight="bold" color="fg">
            {filteredResponses.length}
            {activeFilterCount > 0 && (
              <Text as="span" fontSize="sm" color="fg.muted" ml={2}>
                / {totalResponses}
              </Text>
            )}
          </Text>
        </Box>
        <Box bg="bg.muted" border="1px solid" borderColor="border" borderRadius="lg" p={4} minW="200px" flex="1">
          <Text fontSize="sm" color="fg.muted" mb={1}>
            RESPONSE RATE
          </Text>
          <Text fontSize="2xl" fontWeight="bold" color="fg">
            {responseRate}%
          </Text>
        </Box>
        <Box bg="bg.muted" border="1px solid" borderColor="border" borderRadius="lg" p={4} minW="200px" flex="1">
          <Text fontSize="sm" color="fg.muted" mb={1}>
            TIME REMAINING
          </Text>
          <Text
            fontSize="2xl"
            fontWeight="bold"
            color={isOverdue ? "red.fg" : isLessThan24Hours ? "orange.fg" : "fg"}
            data-visual-test="transparent"
            data-visual-placeholder="relative-time"
          >
            {timeRemaining}
          </Text>
        </Box>
      </HStack>

      {/* Analytics - compare quantitative values across groups */}
      <SurveyAnalytics
        surveyId={surveyDbId}
        surveyJson={surveyJson}
        analyticsConfig={analyticsConfig}
        classId={Number(courseId)}
        currentUserProfileId={private_profile_id}
        seriesId={seriesId ?? undefined}
        totalStudents={totalStudents}
      />

      {/* Responses Table */}
      {omittedAdditionalCount > 0 && (
        <Text fontSize="sm" color="fg.muted" mb={2}>
          Showing the first {MAX_RENDERED_ADDITIONAL_RESPONSE_COLUMNS} additional response fields in the table (
          {omittedAdditionalCount} more omitted). Export CSV to view all fields.
        </Text>
      )}
      <Box border="1px solid" borderColor="border" borderRadius="lg" overflow="hidden" overflowX="auto">
        <Table.Root variant="outline" size="md">
          <Table.Header>
            <Table.Row bg="bg.subtle">
              {!anonymousMode && (
                <>
                  <Table.ColumnHeader
                    color="fg.muted"
                    fontSize="xs"
                    fontWeight="semibold"
                    textTransform="uppercase"
                    py={3}
                    pl={6}
                  >
                    STUDENT NAME
                  </Table.ColumnHeader>
                  <Table.ColumnHeader
                    color="fg.muted"
                    fontSize="xs"
                    fontWeight="semibold"
                    textTransform="uppercase"
                    py={3}
                  >
                    SUBMITTED AT
                  </Table.ColumnHeader>
                </>
              )}
              {visibleQuestions.map((questionName, index) => (
                <Table.ColumnHeader
                  key={questionName}
                  color="fg.muted"
                  fontSize="xs"
                  fontWeight="semibold"
                  textTransform="uppercase"
                  py={3}
                  pl={anonymousMode && index === 0 ? 6 : undefined}
                  pr={questionName === visibleQuestions[visibleQuestions.length - 1] ? 6 : undefined}
                >
                  {getColumnTitle(questionTitles, questionName)}
                </Table.ColumnHeader>
              ))}
            </Table.Row>
          </Table.Header>
          <Table.Body>
            {filteredResponses.length === 0 ? (
              <Table.Row bg="bg.muted" borderColor="border">
                <Table.Cell colSpan={(anonymousMode ? 0 : 2) + visibleQuestions.length} py={4} textAlign="center">
                  <Text color="fg.muted">
                    {totalResponses === 0
                      ? "Students haven't submitted any responses to this survey."
                      : "No responses match the current filters."}
                  </Text>
                </Table.Cell>
              </Table.Row>
            ) : (
              filteredResponses.map((response) => {
                const answers = (response.response ?? {}) as Record<string, unknown>;
                return (
                  <Table.Row key={response.id} bg="bg.muted" borderColor="border">
                    {!anonymousMode && (
                      <>
                        <Table.Cell py={4} pl={6}>
                          <Text color="fg">{response.profiles?.name || "N/A"}</Text>
                        </Table.Cell>
                        <Table.Cell py={4}>
                          <Text color="fg">
                            {response.submitted_at ? (
                              <TimeZoneAwareDate date={response.submitted_at} format="full" />
                            ) : (
                              "—"
                            )}
                          </Text>
                        </Table.Cell>
                      </>
                    )}
                    {visibleQuestions.map((questionName, index) => (
                      <Table.Cell
                        key={questionName}
                        py={4}
                        pl={anonymousMode && index === 0 ? 6 : undefined}
                        pr={questionName === visibleQuestions[visibleQuestions.length - 1] ? 6 : undefined}
                      >
                        <ReportBlock>
                          <Text color="fg">{formatResponseValue(getResponseAnswer(answers, questionName))}</Text>
                        </ReportBlock>
                      </Table.Cell>
                    ))}
                  </Table.Row>
                );
              })
            )}
          </Table.Body>
        </Table.Root>
      </Box>
    </Container>
  );
}
