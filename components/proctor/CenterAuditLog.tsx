"use client";

/**
 * Check-in audit log for one center (proctor and above, through RLS on proctor_check_in_events).
 * Filters by action (check-ins, undos and lookups), outcome, method and a date range in the center's
 * time zone. RLS limits a plain proctor to the last 24 hours; center admins see the full history.
 *
 * Every load (a filter change, Refresh, or Load more) takes the next `auditReqGenRef` number, and
 * only the latest one may write rows, so a slow response for old filters cannot land on new ones.
 *
 * `actorNames` starts from the server render. Rows from a later page or filter may name a proctor the
 * page did not know about; those ids go to `resolveCenterActorNames` and the answers are merged in.
 */
import { resolveCenterActorNames } from "@/app/proctor/[center_id]/actions";
import { getUserFacingErrorMessage } from "@/lib/studentFacingErrorMessages";
import { ReportBlock } from "@/components/bugReport/ReportBlock";
import { Button } from "@/components/ui/button";
import { toaster } from "@/components/ui/toaster";
import {
  ACTION_LABELS,
  actorDisplayName,
  CHECK_IN_EVENT_COLUMNS,
  formatNuid,
  formatTimeInZone,
  manualReasonLabel,
  METHOD_LABELS,
  OUTCOME_COLORS,
  startOfDayInZone,
  todayInZone,
  type CheckInEventListRow
} from "@/lib/cbtf/display";
import { createClient } from "@/utils/supabase/client";
import type { Database } from "@/utils/supabase/SupabaseTypes";
import { Badge, Box, Card, Flex, Heading, Input, NativeSelect, Table, Text, VStack } from "@chakra-ui/react";
import { addDays, format, parseISO } from "date-fns";
import { RefreshCw } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";

type Action = Database["public"]["Enums"]["proctor_check_in_action"];
type Method = Database["public"]["Enums"]["proctor_check_in_method"];

const PAGE_SIZE = 100;

function FilterSelect<T extends string>({
  label,
  value,
  onChange,
  options
}: {
  label: string;
  value: T | "";
  onChange: (v: T | "") => void;
  options: Array<{ value: T; label: string }>;
}) {
  return (
    <Box>
      <Text fontSize="xs" fontWeight="medium" mb={1}>
        {label}
      </Text>
      <NativeSelect.Root size="sm" minW="140px">
        <NativeSelect.Field aria-label={label} value={value} onChange={(e) => onChange(e.target.value as T | "")}>
          <option value="">All</option>
          {options.map((o) => (
            <option key={o.value} value={o.value}>
              {o.label}
            </option>
          ))}
        </NativeSelect.Field>
        <NativeSelect.Indicator />
      </NativeSelect.Root>
    </Box>
  );
}

export function CenterAuditLog({
  centerId,
  centerName,
  timeZone,
  actorNames: initialActorNames,
  fullHistory
}: {
  centerId: number;
  centerName: string;
  timeZone: string;
  actorNames: Record<string, string>;
  /** False for a plain proctor, whose RLS only returns the last 24 hours. */
  fullHistory: boolean;
}) {
  const [actorNames, setActorNames] = useState(initialActorNames);
  // Read through a ref so `load` does not change identity (and re-run) when names arrive.
  const actorNamesRef = useRef(actorNames);
  actorNamesRef.current = actorNames;
  /** Ids already sent for resolution, so a name the server cannot resolve is not asked for again. */
  const requestedNamesRef = useRef(new Set<string>());
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const resolveMissingNames = useCallback(
    async (page: CheckInEventListRow[]) => {
      const missing = [
        ...new Set(
          page
            .filter((r) => !r.actor_name_snapshot)
            .map((r) => r.actor_user_id)
            .filter(
              (id): id is string => id !== null && !(id in actorNamesRef.current) && !requestedNamesRef.current.has(id)
            )
        )
      ];
      if (missing.length === 0) return;
      missing.forEach((id) => requestedNamesRef.current.add(id));
      try {
        const names = await resolveCenterActorNames(centerId, missing);
        if (!mountedRef.current) return;
        // Names do not depend on the filters, so a result for a superseded page is still correct.
        if (Object.keys(names).length > 0) setActorNames((prev) => ({ ...prev, ...names }));
      } catch {
        // Let a later page try these ids again; the column shows "—" meanwhile.
        missing.forEach((id) => requestedNamesRef.current.delete(id));
      }
    },
    [centerId]
  );

  const today = todayInZone(timeZone);
  const [action, setAction] = useState<Action | "">("");
  const [outcome, setOutcome] = useState<"success" | "rejected" | "error" | "">("");
  const [method, setMethod] = useState<Method | "">("");
  const [fromDay, setFromDay] = useState(format(addDays(parseISO(today), -6), "yyyy-MM-dd"));
  const [toDay, setToDay] = useState(today);
  const [rows, setRows] = useState<CheckInEventListRow[]>([]);
  const [loading, setLoading] = useState(true);
  const [hasMore, setHasMore] = useState(false);
  const auditReqGenRef = useRef(0);

  const load = useCallback(
    async (offset: number) => {
      const gen = ++auditReqGenRef.current;
      setLoading(true);
      try {
        let q = createClient()
          .from("proctor_check_in_events")
          .select(CHECK_IN_EVENT_COLUMNS)
          .eq("testing_center_id", centerId)
          .order("created_at", { ascending: false })
          .range(offset, offset + PAGE_SIZE - 1);
        if (action) q = q.eq("action", action);
        if (outcome) q = q.eq("outcome", outcome);
        if (method) q = q.eq("method", method);
        if (fromDay) q = q.gte("created_at", startOfDayInZone(fromDay, timeZone));
        if (toDay)
          q = q.lt("created_at", startOfDayInZone(format(addDays(parseISO(toDay), 1), "yyyy-MM-dd"), timeZone));
        const { data, error } = await q;
        if (gen !== auditReqGenRef.current) return; // superseded by a newer load
        if (error) throw error;
        const page = (data ?? []) as CheckInEventListRow[];
        setRows((prev) => (offset === 0 ? page : [...prev, ...page]));
        setHasMore(page.length === PAGE_SIZE);
        void resolveMissingNames(page);
      } catch (e) {
        if (gen !== auditReqGenRef.current) return;
        toaster.create({
          title: "Could not load the audit log",
          description: getUserFacingErrorMessage(e),
          type: "error"
        });
      } finally {
        if (gen === auditReqGenRef.current) setLoading(false);
      }
    },
    [centerId, action, outcome, method, fromDay, toDay, timeZone, resolveMissingNames]
  );

  useEffect(() => {
    void load(0);
  }, [load]);

  return (
    <VStack align="stretch" gap={3}>
      <Flex justify="space-between" align="center" wrap="wrap" gap={2}>
        <Box>
          <Heading size="lg">Check-in audit log</Heading>
          <Text fontSize="sm" color="fg.muted">
            {centerName} · times in {timeZone}
          </Text>
        </Box>
        <Button size="sm" variant="outline" onClick={() => void load(0)} loading={loading}>
          <RefreshCw size={14} /> Refresh
        </Button>
      </Flex>

      {!fullHistory && (
        <Box
          data-testid="cbtf-audit-24h-notice"
          role="note"
          bg="blue.subtle"
          color="blue.fg"
          borderWidth="1px"
          borderColor="blue.muted"
          rounded="md"
          px={3}
          py={2}
          fontSize="sm"
        >
          Showing the last 24 hours of center activity (center admins can view full history).
        </Box>
      )}

      <Card.Root size="sm">
        <Card.Body>
          <Flex gap={3} wrap="wrap" align="flex-end">
            <FilterSelect
              label="Action"
              value={action}
              onChange={setAction}
              options={(Object.keys(ACTION_LABELS) as Action[]).map((a) => ({ value: a, label: ACTION_LABELS[a] }))}
            />
            <FilterSelect
              label="Outcome"
              value={outcome}
              onChange={setOutcome}
              options={[
                { value: "success", label: "Success" },
                { value: "rejected", label: "Rejected" },
                { value: "error", label: "Error" }
              ]}
            />
            <FilterSelect
              label="Method"
              value={method}
              onChange={setMethod}
              options={(Object.keys(METHOD_LABELS) as Method[]).map((m) => ({ value: m, label: METHOD_LABELS[m] }))}
            />
            <Box>
              <Text fontSize="xs" fontWeight="medium" mb={1}>
                From
              </Text>
              <Input
                size="sm"
                type="date"
                aria-label="From date"
                value={fromDay}
                onChange={(e) => setFromDay(e.target.value)}
              />
            </Box>
            <Box>
              <Text fontSize="xs" fontWeight="medium" mb={1}>
                To
              </Text>
              <Input
                size="sm"
                type="date"
                aria-label="To date"
                value={toDay}
                onChange={(e) => setToDay(e.target.value)}
              />
            </Box>
          </Flex>
        </Card.Body>
      </Card.Root>

      <Card.Root>
        <Card.Body p={0} overflowX="auto">
          {!loading && rows.length === 0 ? (
            <Text p={6} textAlign="center" color="fg.muted">
              No events match these filters.
            </Text>
          ) : (
            <Table.Root size="sm" data-testid="cbtf-audit-table">
              <Table.Header>
                <Table.Row>
                  <Table.ColumnHeader>Time</Table.ColumnHeader>
                  <Table.ColumnHeader>Student</Table.ColumnHeader>
                  <Table.ColumnHeader>Exam</Table.ColumnHeader>
                  <Table.ColumnHeader>Seat</Table.ColumnHeader>
                  <Table.ColumnHeader>Action / method</Table.ColumnHeader>
                  <Table.ColumnHeader>Manual reason</Table.ColumnHeader>
                  <Table.ColumnHeader>Note</Table.ColumnHeader>
                  <Table.ColumnHeader>Outcome</Table.ColumnHeader>
                  <Table.ColumnHeader>Proctor</Table.ColumnHeader>
                </Table.Row>
              </Table.Header>
              <Table.Body>
                {rows.map((e) => (
                  <Table.Row key={e.id}>
                    <Table.Cell whiteSpace="nowrap">
                      {formatTimeInZone(e.created_at, timeZone, "MMM d, h:mm:ss a")}
                    </Table.Cell>
                    <Table.Cell>
                      <Text fontWeight="medium">{e.student_display_name ?? "—"}</Text>
                      <Text fontSize="xs" fontFamily="mono" color="fg.muted">
                        {formatNuid(e.student_sis_user_id) ?? ""}
                      </Text>
                      <Text fontSize="xs" color="fg.muted">
                        {e.student_uid ?? ""}
                      </Text>
                    </Table.Cell>
                    <Table.Cell>
                      <Text fontSize="sm">{[e.course_short_name, e.exam_name].filter(Boolean).join(" · ") || "—"}</Text>
                      <Text fontSize="xs" color="fg.muted">
                        {e.location_name ?? ""}
                        {e.is_paper_exam ? " · paper" : ""}
                      </Text>
                    </Table.Cell>
                    <Table.Cell>{e.assigned_seat ?? "—"}</Table.Cell>
                    <Table.Cell>
                      <Text fontSize="sm">{ACTION_LABELS[e.action]}</Text>
                      <Text fontSize="xs" color="fg.muted">
                        {METHOD_LABELS[e.method]}
                      </Text>
                    </Table.Cell>
                    <Table.Cell>
                      <ReportBlock>
                        <Text fontSize="sm">{manualReasonLabel(e.manual_verification_reason) ?? "—"}</Text>
                      </ReportBlock>
                    </Table.Cell>
                    <Table.Cell maxW="240px">
                      <ReportBlock>
                        <Text fontSize="sm" whiteSpace="pre-wrap">
                          {e.proctor_note ?? "—"}
                        </Text>
                      </ReportBlock>
                    </Table.Cell>
                    <Table.Cell>
                      <Badge colorPalette={OUTCOME_COLORS[e.outcome] ?? "gray"}>{e.outcome}</Badge>
                      {e.outcome_code && (
                        <Text fontSize="xs" color="fg.muted">
                          {e.outcome_code}
                        </Text>
                      )}
                    </Table.Cell>
                    <Table.Cell data-testid="cbtf-audit-actor">{actorDisplayName(e, actorNames)}</Table.Cell>
                  </Table.Row>
                ))}
              </Table.Body>
            </Table.Root>
          )}
        </Card.Body>
      </Card.Root>
      {hasMore && (
        <Button variant="outline" onClick={() => void load(rows.length)} loading={loading}>
          Load more
        </Button>
      )}
    </VStack>
  );
}
