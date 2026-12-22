"use client";

import { ReportBlock } from "@/components/bugReport/ReportBlock";
import { DialogCloseTrigger } from "@/components/ui/dialog";
import { useGradebookController } from "@/hooks/useGradebook";
import { getUserFacingErrorMessage } from "@/lib/studentFacingErrorMessages";
import { createClient } from "@/utils/supabase/client";
import type { Json } from "@/utils/supabase/SupabaseTypes";
import { Badge, Box, Button, Code, Dialog, HStack, Icon, Input, Portal, Spinner, Text, VStack } from "@chakra-ui/react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { LuChevronDown, LuChevronRight, LuHistory, LuRefreshCw } from "react-icons/lu";

export type GradebookConfigAuditRow = {
  id: number;
  created_at: string;
  table_name: string;
  user_id: string | null;
  actor_name: string | null;
  old: Json | null;
  new: Json | null;
};

type ScopeFilter = "all" | "gradebooks" | "gradebook_columns" | "gradebook_column_groups" | "gradebook_topics";

const IGNORED_KEYS = new Set(["updated_at", "created_at"]);

export type AuditFieldDiff = {
  field: string;
  before: unknown;
  after: unknown;
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function stableEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (a == null || b == null) return false;
  if (typeof a !== typeof b) return false;
  if (typeof a !== "object") return false;
  return JSON.stringify(a) === JSON.stringify(b);
}

/** Changed keys between an audit row's `old` and `new` snapshots, skipping timestamp-only noise. */
export function diffAuditRow(oldVal: Json | null, newVal: Json | null): AuditFieldDiff[] {
  const oldObj = isRecord(oldVal) ? oldVal : {};
  const newObj = isRecord(newVal) ? newVal : {};
  const keys = new Set([...Object.keys(oldObj), ...Object.keys(newObj)]);
  const diffs: AuditFieldDiff[] = [];
  for (const key of keys) {
    if (IGNORED_KEYS.has(key)) continue;
    const before = oldObj[key];
    const after = newObj[key];
    if (!stableEqual(before, after)) {
      diffs.push({ field: key, before, after });
    }
  }
  return diffs;
}

function operationOf(row: GradebookConfigAuditRow): "Created" | "Updated" | "Deleted" {
  if (row.old == null && row.new != null) return "Created";
  if (row.old != null && row.new == null) return "Deleted";
  return "Updated";
}

function tableLabel(tableName: string): string {
  switch (tableName) {
    case "gradebooks":
      return "Grading Policy";
    case "gradebook_columns":
      return "Column";
    case "gradebook_column_groups":
      return "Group";
    case "gradebook_topics":
      return "Topic";
    default:
      return tableName;
  }
}

function targetSummary(row: GradebookConfigAuditRow): string {
  const snap = isRecord(row.new) ? row.new : isRecord(row.old) ? row.old : null;
  if (!snap) return "Gradebook";
  if (row.table_name === "gradebooks") return "Gradebook settings & policy";
  const name = typeof snap.name === "string" ? snap.name : null;
  const slug = typeof snap.slug === "string" ? snap.slug : null;
  if (name && slug) return `${name} (${slug})`;
  if (name) return name;
  if (slug) return slug;
  return `#${String(snap.id ?? row.id)}`;
}

function formatScalarPreview(value: unknown): string {
  if (value === undefined || value === null) return "none";
  if (typeof value === "boolean" || typeof value === "number") return String(value);
  if (typeof value === "string") {
    return value.length > 64 ? `"${value.slice(0, 61)}…"` : `"${value}"`;
  }
  if (Array.isArray(value)) return `[${value.length} item${value.length === 1 ? "" : "s"}]`;
  return "{…}";
}

function isComplexValue(value: unknown): boolean {
  return value !== null && typeof value === "object";
}

function AuditRowCard({ row }: { row: GradebookConfigAuditRow }) {
  const [expanded, setExpanded] = useState(false);
  const op = operationOf(row);
  const diffs = useMemo(() => diffAuditRow(row.old, row.new), [row.old, row.new]);
  const opColor = op === "Created" ? "green" : op === "Deleted" ? "red" : "blue";
  const timestamp = useMemo(() => {
    const d = new Date(row.created_at);
    return Number.isNaN(d.getTime()) ? row.created_at : d.toLocaleString();
  }, [row.created_at]);

  return (
    <Box p={3} borderWidth="1px" borderColor="border.muted" borderRadius="md" bg="bg.panel">
      <HStack justify="space-between" align="start" gap={2} flexWrap="wrap">
        <HStack gap={2} flexWrap="wrap">
          <Badge colorPalette={opColor} size="sm" variant="subtle">
            {op}
          </Badge>
          <Badge colorPalette="gray" size="sm" variant="outline">
            {tableLabel(row.table_name)}
          </Badge>
          <Text fontSize="sm" fontWeight="semibold">
            {targetSummary(row)}
          </Text>
        </HStack>
        <HStack gap={2} fontSize="xs" color="fg.muted">
          <ReportBlock>
            <Text>{row.actor_name?.trim() || (row.user_id ? "Staff user" : "System")}</Text>
          </ReportBlock>
          <Text aria-hidden="true">·</Text>
          <Text>{timestamp}</Text>
        </HStack>
      </HStack>

      {op === "Updated" && diffs.length > 0 && (
        <VStack align="stretch" gap={1} mt={2}>
          {diffs.map((d) => (
            <HStack key={d.field} gap={1.5} fontSize="xs" flexWrap="wrap">
              <Code fontSize="xs">{d.field}</Code>
              {isComplexValue(d.before) || isComplexValue(d.after) ? (
                <Text color="fg.muted">
                  {formatScalarPreview(d.before)} → {formatScalarPreview(d.after)}
                </Text>
              ) : (
                <Text color="fg.muted">
                  <Code fontSize="2xs" variant="surface">
                    {formatScalarPreview(d.before)}
                  </Code>{" "}
                  →{" "}
                  <Code fontSize="2xs" variant="surface">
                    {formatScalarPreview(d.after)}
                  </Code>
                </Text>
              )}
            </HStack>
          ))}
        </VStack>
      )}

      <Box mt={2}>
        <Button size="2xs" variant="ghost" onClick={() => setExpanded((v) => !v)}>
          <Icon as={expanded ? LuChevronDown : LuChevronRight} mr={1} />
          {expanded ? "Hide JSON snapshot" : "View JSON snapshot"}
        </Button>
        {expanded && (
          <ReportBlock as="div">
            <HStack align="stretch" gap={2} mt={2} flexWrap="wrap">
              {row.old != null && (
                <Box flex="1" minW="240px" p={2} bg="bg.subtle" borderRadius="sm" overflowX="auto" maxH="260px">
                  <Text fontSize="2xs" fontWeight="semibold" color="fg.muted" mb={1}>
                    Before
                  </Text>
                  <Box as="pre" fontSize="2xs" fontFamily="mono" whiteSpace="pre-wrap">
                    {JSON.stringify(row.old, null, 2)}
                  </Box>
                </Box>
              )}
              {row.new != null && (
                <Box flex="1" minW="240px" p={2} bg="bg.subtle" borderRadius="sm" overflowX="auto" maxH="260px">
                  <Text fontSize="2xs" fontWeight="semibold" color="fg.muted" mb={1}>
                    After
                  </Text>
                  <Box as="pre" fontSize="2xs" fontFamily="mono" whiteSpace="pre-wrap">
                    {JSON.stringify(row.new, null, 2)}
                  </Box>
                </Box>
              )}
            </HStack>
          </ReportBlock>
        )}
      </Box>
    </Box>
  );
}

const SCOPE_OPTIONS: { id: ScopeFilter; label: string }[] = [
  { id: "all", label: "All" },
  { id: "gradebooks", label: "Grading Policy" },
  { id: "gradebook_columns", label: "Columns" },
  { id: "gradebook_column_groups", label: "Groups" },
  { id: "gradebook_topics", label: "Topics" }
];

const PAGE_SIZE = 75;

/**
 * Dialog showing audited configuration changes across gradebooks (policy), columns, column groups,
 * and topics for instructors / gradebook managers.
 */
export function GradebookConfigHistoryDialog() {
  const controller = useGradebookController();
  const [open, setOpen] = useState(false);
  const [rows, setRows] = useState<GradebookConfigAuditRow[]>([]);
  const [loading, setLoading] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const [hasMore, setHasMore] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [scope, setScope] = useState<ScopeFilter>("all");
  const [search, setSearch] = useState("");
  const requestIdRef = useRef(0);

  const loadHistory = useCallback(
    async (cursor?: { before: string; beforeId: number }) => {
      const reqId = ++requestIdRef.current;
      if (cursor) setLoadingMore(true);
      else {
        setLoading(true);
        setLoadingMore(false);
      }
      setError(null);
      try {
        const supabase = createClient();
        const { data, error: rpcError } = await supabase.rpc("gradebook_config_audit_history", {
          p_gradebook_id: controller.gradebook_id,
          p_limit: PAGE_SIZE,
          ...(cursor ? { p_before: cursor.before, p_before_id: cursor.beforeId } : {})
        });
        if (reqId !== requestIdRef.current) return;
        if (rpcError) throw rpcError;
        const page = (data ?? []) as GradebookConfigAuditRow[];
        setHasMore(page.length === PAGE_SIZE);
        setRows((prev) => (cursor ? [...prev, ...page] : page));
      } catch (e) {
        if (reqId !== requestIdRef.current) return;
        setError(getUserFacingErrorMessage(e));
      } finally {
        if (reqId === requestIdRef.current) {
          setLoading(false);
          setLoadingMore(false);
        }
      }
    },
    [controller.gradebook_id]
  );

  useEffect(() => {
    if (open) {
      void loadHistory();
    } else {
      requestIdRef.current++;
    }
  }, [open, loadHistory]);

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase();
    return rows.filter((row) => {
      if (scope !== "all" && row.table_name !== scope) return false;
      if (!q) return true;
      const hay = [
        targetSummary(row),
        tableLabel(row.table_name),
        row.actor_name ?? "",
        ...diffAuditRow(row.old, row.new).map((d) => d.field)
      ]
        .join(" ")
        .toLowerCase();
      return hay.includes(q);
    });
  }, [rows, scope, search]);

  return (
    <Dialog.Root open={open} onOpenChange={(d) => setOpen(d.open)} size="xl" scrollBehavior="inside" lazyMount>
      <Dialog.Trigger asChild>
        <Button variant="outline" size="sm">
          <Icon as={LuHistory} mr={2} /> Config History
        </Button>
      </Dialog.Trigger>
      <Portal>
        <Dialog.Backdrop />
        <Dialog.Positioner>
          <Dialog.Content>
            <Dialog.Header>
              <Dialog.Title>Gradebook configuration history</Dialog.Title>
              <DialogCloseTrigger aria-label="Close" />
            </Dialog.Header>
            <Dialog.Body>
              <VStack align="stretch" gap={3}>
                <Text fontSize="sm" color="fg.muted">
                  Audited changes to the grading policy, columns (scales, locking, expressions, pinning), groups, and
                  topics.
                </Text>
                <HStack gap={2} flexWrap="wrap" justify="space-between">
                  <HStack gap={1.5} flexWrap="wrap">
                    {SCOPE_OPTIONS.map((opt) => (
                      <Button
                        key={opt.id}
                        size="xs"
                        borderRadius="full"
                        variant={scope === opt.id ? "solid" : "outline"}
                        colorPalette={scope === opt.id ? "blue" : "gray"}
                        onClick={() => setScope(opt.id)}
                      >
                        {opt.label}
                      </Button>
                    ))}
                  </HStack>
                  <HStack gap={2}>
                    <Input
                      size="xs"
                      w="200px"
                      placeholder="Filter by name, field, actor…"
                      value={search}
                      onChange={(e) => setSearch(e.target.value)}
                      aria-label="Filter configuration history"
                    />
                    <Button
                      size="xs"
                      variant="outline"
                      onClick={() => void loadHistory()}
                      disabled={loading}
                      aria-label="Refresh history"
                    >
                      <Icon as={LuRefreshCw} />
                    </Button>
                  </HStack>
                </HStack>

                {error && (
                  <Text fontSize="sm" color="fg.error">
                    Could not load configuration history: {error}
                  </Text>
                )}

                {loading ? (
                  <HStack justify="center" py={8}>
                    <Spinner size="sm" />
                    <Text fontSize="sm" color="fg.muted">
                      Loading history…
                    </Text>
                  </HStack>
                ) : (
                  <VStack align="stretch" gap={2}>
                    {filtered.length === 0 ? (
                      <Text fontSize="sm" color="fg.muted" py={6} textAlign="center">
                        {hasMore
                          ? `No matching changes in the latest ${rows.length} recorded edits.`
                          : "No matching configuration changes recorded yet."}
                      </Text>
                    ) : (
                      filtered.map((row) => <AuditRowCard key={`${row.id}-${row.created_at}`} row={row} />)
                    )}
                    {hasMore && (
                      <Button
                        size="sm"
                        variant="outline"
                        loading={loadingMore}
                        onClick={() => {
                          const last = rows[rows.length - 1];
                          if (last) void loadHistory({ before: last.created_at, beforeId: last.id });
                        }}
                      >
                        Load older changes
                      </Button>
                    )}
                  </VStack>
                )}
              </VStack>
            </Dialog.Body>
            <Dialog.Footer>
              <Button variant="outline" onClick={() => setOpen(false)}>
                Close
              </Button>
            </Dialog.Footer>
          </Dialog.Content>
        </Dialog.Positioner>
      </Portal>
    </Dialog.Root>
  );
}
