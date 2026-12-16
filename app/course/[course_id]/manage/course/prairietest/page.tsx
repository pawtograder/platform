"use client";

import { ReportBlock } from "@/components/bugReport/ReportBlock";
import { Alert } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { toaster } from "@/components/ui/toaster";
import { createClient } from "@/utils/supabase/client";
import type { Database } from "@/utils/supabase/SupabaseTypes";
import {
  Badge,
  Box,
  CardBody,
  CardHeader,
  CardRoot,
  CardTitle,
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
import { useParams } from "next/navigation";
import { useCallback, useEffect, useMemo, useState } from "react";

type WebhookEventRow = Database["public"]["Tables"]["prairietest_webhook_events"]["Row"];

interface ConfigStatus {
  configured: boolean;
  webhook_token: string | null;
  enabled: boolean;
  updated_at?: string | null;
}

function parseConfigStatus(raw: unknown): ConfigStatus {
  if (!raw || typeof raw !== "object") {
    return { configured: false, webhook_token: null, enabled: false };
  }
  const obj = raw as Record<string, unknown>;
  return {
    configured: Boolean(obj.configured),
    webhook_token: typeof obj.webhook_token === "string" ? obj.webhook_token : null,
    enabled: Boolean(obj.enabled),
    updated_at: typeof obj.updated_at === "string" ? obj.updated_at : null
  };
}

function statusBadgePalette(status: string): string {
  switch (status) {
    case "applied":
      return "green";
    case "duplicate":
    case "ignored_stale":
      return "gray";
    case "unmatched_exam":
    case "unmatched_user":
      return "orange";
    case "missing_submission":
    case "error":
      return "red";
    default:
      return "gray";
  }
}

export default function CoursePrairieTestPage() {
  const { course_id } = useParams();
  const classId = Number.parseInt(course_id as string, 10);

  const [status, setStatus] = useState<ConfigStatus | null>(null);
  const [events, setEvents] = useState<WebhookEventRow[]>([]);
  const [statusFilter, setStatusFilter] = useState<string>("all");
  const [expandedEventId, setExpandedEventId] = useState<number | null>(null);
  const [secretInput, setSecretInput] = useState("");
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);

  const load = useCallback(async () => {
    if (!Number.isFinite(classId)) return;
    setLoading(true);
    const supabase = createClient();
    const [{ data: statusData, error: statusError }, { data: eventsData, error: eventsError }] = await Promise.all([
      supabase.rpc("get_course_prairietest_config_status", { p_class_id: classId }),
      supabase
        .from("prairietest_webhook_events")
        .select("*")
        .eq("class_id", classId)
        .order("received_at", { ascending: false })
        .limit(100)
    ]);

    if (statusError) {
      toaster.error({ title: "Failed to load PrairieTest configuration", description: statusError.message });
    } else {
      setStatus(parseConfigStatus(statusData));
    }

    if (eventsError) {
      toaster.error({ title: "Failed to load webhook deliveries", description: eventsError.message });
    } else {
      setEvents(eventsData ?? []);
    }
    setLoading(false);
  }, [classId]);

  useEffect(() => {
    void load();
  }, [load]);

  const webhookUrl = useMemo(() => {
    if (!status?.webhook_token) return null;
    const base = (process.env.NEXT_PUBLIC_SUPABASE_URL || "").replace(/\/$/, "");
    return `${base}/functions/v1/prairietest-webhook/${status.webhook_token}`;
  }, [status?.webhook_token]);

  const filteredEvents = useMemo(() => {
    if (statusFilter === "all") return events;
    return events.filter((e) => e.status === statusFilter);
  }, [events, statusFilter]);

  const handleSaveSecret = async (e: React.FormEvent) => {
    e.preventDefault();
    const trimmed = secretInput.trim();
    if (!trimmed) {
      toaster.error({ title: "Secret required", description: "Paste the shared webhook secret from PrairieTest." });
      return;
    }
    setSaving(true);
    try {
      const supabase = createClient();
      const { error } = await supabase.rpc("set_course_prairietest_webhook_secret", {
        p_class_id: classId,
        p_secret: trimmed
      });
      if (error) {
        toaster.error({ title: "Failed to save webhook secret", description: error.message });
      } else {
        toaster.success({ title: "PrairieTest webhook secret saved" });
        await load();
      }
    } finally {
      setSecretInput("");
      setSaving(false);
    }
  };

  const handleClearSecret = async () => {
    if (!window.confirm("Remove this course's PrairieTest webhook secret? Incoming webhooks will be rejected (401).")) {
      return;
    }
    setSaving(true);
    try {
      const supabase = createClient();
      const { error } = await supabase.rpc("clear_course_prairietest_webhook_secret", { p_class_id: classId });
      if (error) {
        toaster.error({ title: "Failed to clear webhook secret", description: error.message });
      } else {
        toaster.success({ title: "PrairieTest webhook secret removed" });
        await load();
      }
    } finally {
      setSaving(false);
    }
  };

  const handleGenerateToken = async () => {
    setSaving(true);
    try {
      const supabase = createClient();
      const { error } = await supabase.rpc("rotate_course_prairietest_webhook_token", { p_class_id: classId });
      if (error) {
        toaster.error({ title: "Failed to generate webhook URL", description: error.message });
      } else {
        toaster.success({
          title: "Webhook URL generated",
          description: "Copy this URL into PrairieTest, then paste the signing secret PrairieTest gives you below."
        });
        await load();
      }
    } finally {
      setSaving(false);
    }
  };

  const handleRotateToken = async () => {
    if (
      !window.confirm(
        "Rotate this course's webhook URL token? You will need to update the URL in PrairieTest immediately."
      )
    ) {
      return;
    }
    setSaving(true);
    try {
      const supabase = createClient();
      const { error } = await supabase.rpc("rotate_course_prairietest_webhook_token", { p_class_id: classId });
      if (error) {
        toaster.error({ title: "Failed to rotate webhook URL", description: error.message });
      } else {
        toaster.success({ title: "Webhook URL rotated" });
        await load();
      }
    } finally {
      setSaving(false);
    }
  };

  const handleToggleEnabled = async (nextEnabled: boolean) => {
    setSaving(true);
    try {
      const supabase = createClient();
      const { error } = await supabase
        .from("course_prairietest_configs")
        .update({ enabled: nextEnabled })
        .eq("class_id", classId);
      if (error) {
        toaster.error({ title: "Failed to update PrairieTest status", description: error.message });
      } else {
        toaster.success({ title: nextEnabled ? "PrairieTest webhook enabled" : "PrairieTest webhook paused" });
        await load();
      }
    } finally {
      setSaving(false);
    }
  };

  const handleCopyUrl = async () => {
    if (!webhookUrl) return;
    try {
      await navigator.clipboard.writeText(webhookUrl);
      toaster.success({ title: "Webhook URL copied to clipboard" });
    } catch {
      toaster.error({ title: "Copy failed", description: "Select and copy the URL manually." });
    }
  };

  return (
    <Container maxW="5xl" py={6}>
      <VStack align="stretch" gap={6}>
        <Box>
          <Heading size="lg">PrairieTest CBTF Integration</Heading>
          <Text color="fg.muted" fontSize="sm" mt={1}>
            Configure this course&apos;s PrairieTest LMS webhook to gate proctored self-reviews and unique generated
            exams inside the CBTF.
          </Text>
        </Box>

        {loading && !status ? (
          <Flex justify="center" py={10}>
            <Spinner />
          </Flex>
        ) : (
          <>
            <CardRoot>
              <CardHeader>
                <Flex justify="space-between" align="center" flexWrap="wrap" gap={3}>
                  <CardTitle>Webhook Endpoint &amp; Secret</CardTitle>
                  <HStack gap={2}>
                    <Badge colorPalette={status?.configured ? "green" : webhookUrl ? "orange" : "gray"}>
                      {status?.configured ? "Secret configured" : webhookUrl ? "Waiting for secret" : "Not configured"}
                    </Badge>
                    {status?.webhook_token && (
                      <Switch.Root
                        checked={status.enabled}
                        disabled={saving}
                        onCheckedChange={(d) => void handleToggleEnabled(Boolean(d.checked))}
                      >
                        <Switch.HiddenInput />
                        <Switch.Control>
                          <Switch.Thumb />
                        </Switch.Control>
                        <Switch.Label fontSize="sm">{status.enabled ? "Enabled" : "Paused"}</Switch.Label>
                      </Switch.Root>
                    )}
                  </HStack>
                </Flex>
              </CardHeader>
              <CardBody>
                <VStack align="stretch" gap={5}>
                  <Box>
                    <Text fontWeight="medium" fontSize="sm" mb={1}>
                      Step 1 — Per-Course Webhook URL
                    </Text>
                    {webhookUrl ? (
                      <HStack gap={2} flexWrap="wrap">
                        <Code p={2} borderRadius="md" fontSize="xs" wordBreak="break-all" flex="1">
                          {webhookUrl}
                        </Code>
                        <Button size="sm" variant="outline" onClick={() => void handleCopyUrl()}>
                          Copy URL
                        </Button>
                        <Button size="sm" variant="outline" loading={saving} onClick={() => void handleRotateToken()}>
                          Rotate URL
                        </Button>
                      </HStack>
                    ) : (
                      <VStack align="start" gap={2}>
                        <Alert
                          status="info"
                          title="Generate this course's webhook URL first, paste it into PrairieTest, and then enter the shared secret PrairieTest generates in Step 2 below."
                        />
                        <Button
                          size="sm"
                          colorPalette="blue"
                          loading={saving}
                          onClick={() => void handleGenerateToken()}
                        >
                          Generate Webhook URL
                        </Button>
                      </VStack>
                    )}
                    <Text fontSize="xs" color="fg.muted" mt={1}>
                      Paste this URL into PrairieTest&apos;s LMS integration settings for this course. Requests are
                      verified via the <Code fontSize="xs">PrairieTest-Signature</Code> HMAC-SHA256 header.
                    </Text>
                  </Box>

                  <Box as="form" onSubmit={handleSaveSecret}>
                    <VStack align="stretch" gap={3}>
                      <Field.Root>
                        <Field.Label>
                          Step 2 —{" "}
                          {status?.configured ? "Replace Webhook Shared Secret" : "Paste PrairieTest Shared Secret"}
                        </Field.Label>
                        <Input
                          type="password"
                          autoComplete="off"
                          placeholder="Paste the signing secret generated by PrairieTest…"
                          value={secretInput}
                          onChange={(e) => setSecretInput(e.target.value)}
                        />
                        <Field.HelperText>
                          After you save the Webhook URL above in PrairieTest, PrairieTest displays a signing secret.
                          Paste it here — it is stored write-only in Supabase Vault and never displayed again.
                        </Field.HelperText>
                      </Field.Root>
                      <HStack gap={2}>
                        <Button type="submit" colorPalette="blue" size="sm" loading={saving}>
                          Save Secret
                        </Button>
                        {status?.configured && (
                          <Button
                            type="button"
                            colorPalette="red"
                            variant="outline"
                            size="sm"
                            loading={saving}
                            onClick={() => void handleClearSecret()}
                          >
                            Remove Secret
                          </Button>
                        )}
                      </HStack>
                    </VStack>
                  </Box>
                </VStack>
              </CardBody>
            </CardRoot>

            <CardRoot>
              <CardHeader>
                <Flex justify="space-between" align="center" flexWrap="wrap" gap={3}>
                  <Box>
                    <CardTitle>Recent Webhook Deliveries</CardTitle>
                    <Text fontSize="xs" color="fg.muted">
                      Last 100 events received for this course (retained 90 days).
                    </Text>
                  </Box>
                  <HStack gap={2}>
                    <NativeSelectRoot size="sm" w="200px">
                      <NativeSelectField value={statusFilter} onChange={(e) => setStatusFilter(e.target.value)}>
                        <option value="all">All statuses ({events.length})</option>
                        <option value="applied">Applied</option>
                        <option value="missing_submission">Missing submission</option>
                        <option value="unmatched_user">Unmatched user</option>
                        <option value="unmatched_exam">Unmatched exam</option>
                        <option value="duplicate">Duplicate</option>
                        <option value="ignored_stale">Ignored (stale)</option>
                        <option value="error">Error</option>
                      </NativeSelectField>
                    </NativeSelectRoot>
                    <Button size="sm" variant="outline" loading={loading} onClick={() => void load()}>
                      Refresh
                    </Button>
                  </HStack>
                </Flex>
              </CardHeader>
              <CardBody>
                {filteredEvents.length === 0 ? (
                  <Text fontSize="sm" color="fg.muted">
                    No webhook deliveries recorded yet.
                  </Text>
                ) : (
                  <Box overflowX="auto">
                    <Table.Root size="sm" variant="outline">
                      <Table.Header>
                        <Table.Row>
                          <Table.ColumnHeader>Received</Table.ColumnHeader>
                          <Table.ColumnHeader>Type</Table.ColumnHeader>
                          <Table.ColumnHeader>Status</Table.ColumnHeader>
                          <Table.ColumnHeader>Detail</Table.ColumnHeader>
                          <Table.ColumnHeader>Payload</Table.ColumnHeader>
                        </Table.Row>
                      </Table.Header>
                      <Table.Body>
                        {filteredEvents.map((ev) => (
                          <Table.Row key={ev.id}>
                            <Table.Cell whiteSpace="nowrap" fontSize="xs">
                              {new Date(ev.received_at).toLocaleString()}
                            </Table.Cell>
                            <Table.Cell>
                              <Code fontSize="xs">{ev.event_name}</Code>
                            </Table.Cell>
                            <Table.Cell>
                              <Badge colorPalette={statusBadgePalette(ev.status)}>{ev.status}</Badge>
                            </Table.Cell>
                            <Table.Cell fontSize="xs" maxW="xs">
                              <ReportBlock>{ev.detail ?? "—"}</ReportBlock>
                            </Table.Cell>
                            <Table.Cell>
                              <Button
                                size="xs"
                                variant="ghost"
                                onClick={() => setExpandedEventId(expandedEventId === ev.id ? null : ev.id)}
                              >
                                {expandedEventId === ev.id ? "Hide" : "Inspect"}
                              </Button>
                              {expandedEventId === ev.id && (
                                <ReportBlock>
                                  <Box
                                    as="pre"
                                    mt={2}
                                    p={2}
                                    bg="bg.subtle"
                                    borderRadius="md"
                                    fontSize="xs"
                                    maxW="md"
                                    overflowX="auto"
                                  >
                                    {JSON.stringify(ev.payload, null, 2)}
                                  </Box>
                                </ReportBlock>
                              )}
                            </Table.Cell>
                          </Table.Row>
                        ))}
                      </Table.Body>
                    </Table.Root>
                  </Box>
                )}
              </CardBody>
            </CardRoot>
          </>
        )}
      </VStack>
    </Container>
  );
}
