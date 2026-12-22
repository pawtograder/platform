"use client";

/**
 * PrairieTest API tokens for one testing center (`/proctor/[center_id]/settings`). PrairieTest's
 * check-in screen calls `prairietest-card-lookup` with one of these to turn a card swipe into a
 * student's email and NUID (docs/cbtf-proctoring/prairietest-card-lookup-api.md).
 *
 * Tokens are created and revoked through `create_testing_center_api_token` /
 * `revoke_testing_center_api_token`; RLS lets center admins and platform admins read the list,
 * without the token hash. The plaintext token is shown once, right after it is created, and kept
 * only in this component's state until the admin dismisses it.
 *
 * "Allow photos in responses" sets the token's `allow_photo`, which lets PrairieTest ask for the
 * student's photo (`include_photo`). It is chosen at creation and cannot be changed later.
 */
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { toaster } from "@/components/ui/toaster";
import { formatTimeInZone } from "@/lib/cbtf/display";
import { getUserFacingErrorMessage } from "@/lib/studentFacingErrorMessages";
import { createClient } from "@/utils/supabase/client";
import { Badge, Box, Code, Flex, HStack, Input, Table, Text, VStack } from "@chakra-ui/react";
import { Check, Copy, KeyRound, Trash2 } from "lucide-react";
import { useCallback, useEffect, useState } from "react";

const TOKEN_COLUMNS =
  "id, label, token_prefix, allowed_cidrs, allow_photo, created_at, last_used_at, revoked_at" as const;

type ApiTokenRow = {
  id: string;
  label: string;
  token_prefix: string;
  allowed_cidrs: unknown[] | null;
  allow_photo: boolean;
  created_at: string;
  last_used_at: string | null;
  revoked_at: string | null;
};

/** Split the CIDR field on commas and whitespace. Postgres validates each network. */
export function parseCidrList(value: string): string[] {
  return value
    .split(/[\s,]+/)
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
}

/** A rough shape check so obvious typos are caught before the RPC; the database has the last word. */
export function looksLikeCidr(value: string): boolean {
  return /^[0-9A-Fa-f:.]+(\/\d{1,3})?$/.test(value);
}

/** Arguments for `create_testing_center_api_token`. Photo access is off unless asked for. */
export function createTokenArgs(centerId: number, label: string, cidrList: string[], allowPhoto: boolean) {
  return {
    p_testing_center_id: centerId,
    p_label: label.trim(),
    p_allowed_cidrs: cidrList.length > 0 ? cidrList : undefined,
    p_allow_photo: allowPhoto
  };
}

const DATE_PATTERN = "MMM d, yyyy h:mm a";

export function ApiTokensManager({ centerId, timeZone }: { centerId: number; timeZone: string }) {
  const [tokens, setTokens] = useState<ApiTokenRow[] | null>(null);
  const [label, setLabel] = useState("");
  const [cidrs, setCidrs] = useState("");
  const [allowPhoto, setAllowPhoto] = useState(false);
  const [creating, setCreating] = useState(false);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [newToken, setNewToken] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);

  const load = useCallback(async () => {
    const { data, error } = await createClient()
      .from("testing_center_api_tokens")
      .select(TOKEN_COLUMNS)
      .eq("testing_center_id", centerId)
      .order("created_at", { ascending: false });
    if (error) {
      toaster.create({
        title: "Could not load API tokens",
        description: getUserFacingErrorMessage(error),
        type: "error"
      });
      setTokens([]);
      return;
    }
    setTokens((data ?? []) as ApiTokenRow[]);
  }, [centerId]);

  useEffect(() => {
    void load();
  }, [load]);

  const cidrList = parseCidrList(cidrs);
  const badCidr = cidrList.find((c) => !looksLikeCidr(c));
  const formError = badCidr
    ? `"${badCidr}" is not an IP address or network (for example 203.0.113.0/24).`
    : cidrList.length > 50
      ? "At most 50 networks."
      : label.trim().length > 100
        ? "The label must be at most 100 characters."
        : null;

  const create = async () => {
    if (!label.trim() || formError) return;
    setCreating(true);
    try {
      const { data, error } = await createClient().rpc(
        "create_testing_center_api_token",
        createTokenArgs(centerId, label, cidrList, allowPhoto)
      );
      if (error) throw error;
      const token = (data as { token?: unknown } | null)?.token;
      if (typeof token !== "string") throw new Error("The server did not return a token.");
      setNewToken(token);
      setCopied(false);
      setLabel("");
      setCidrs("");
      setAllowPhoto(false);
      await load();
    } catch (e) {
      toaster.create({ title: "Could not create API token", description: getUserFacingErrorMessage(e), type: "error" });
    } finally {
      setCreating(false);
    }
  };

  const revoke = async (t: ApiTokenRow) => {
    if (
      !confirm(
        `Revoke "${t.label}" (${t.token_prefix}…)? PrairieTest calls with this token will fail immediately. This cannot be undone.`
      )
    ) {
      return;
    }
    setBusyId(t.id);
    try {
      const { error } = await createClient().rpc("revoke_testing_center_api_token", { p_token_id: t.id });
      if (error) throw error;
      toaster.create({ title: "API token revoked", type: "success" });
      await load();
    } catch (e) {
      toaster.create({ title: "Could not revoke API token", description: getUserFacingErrorMessage(e), type: "error" });
    } finally {
      setBusyId(null);
    }
  };

  const copy = async () => {
    if (!newToken) return;
    try {
      await navigator.clipboard.writeText(newToken);
      setCopied(true);
    } catch {
      toaster.create({ title: "Could not copy. Select the token and copy it by hand.", type: "error" });
    }
  };

  return (
    <VStack align="stretch" gap={3} data-testid="cbtf-api-tokens">
      {newToken && (
        <Box
          borderWidth="1px"
          borderColor="orange.emphasized"
          bg="orange.subtle"
          rounded="md"
          p={3}
          data-testid="cbtf-api-token-created"
        >
          <Text fontWeight="semibold">Copy this token now. It will not be shown again.</Text>
          <Text fontSize="sm" color="fg.muted" mb={2}>
            Send it to PrairieTest over a secure channel. Anyone holding it can look up students by card.
          </Text>
          <HStack gap={2} align="center">
            <Code
              data-testid="cbtf-api-token-value"
              fontSize="sm"
              px={2}
              py={1}
              wordBreak="break-all"
              userSelect="all"
              flex="1"
            >
              {newToken}
            </Code>
            <Button size="sm" variant="outline" onClick={() => void copy()} aria-label="Copy API token">
              {copied ? <Check size={14} /> : <Copy size={14} />} {copied ? "Copied" : "Copy"}
            </Button>
            <Button size="sm" variant="ghost" onClick={() => setNewToken(null)}>
              Done
            </Button>
          </HStack>
        </Box>
      )}

      <form
        onSubmit={(e) => {
          e.preventDefault();
          void create();
        }}
      >
        <Flex gap={2} wrap="wrap" align="flex-start">
          <Input
            size="sm"
            flex="1 1 200px"
            aria-label="Token label"
            placeholder="Label, e.g. PrairieTest production"
            value={label}
            onChange={(e) => setLabel(e.target.value)}
            autoComplete="off"
          />
          <Input
            size="sm"
            flex="2 1 260px"
            aria-label="Allowed networks"
            placeholder="Allowed networks (optional), e.g. 203.0.113.0/24, 2001:db8::/48"
            value={cidrs}
            onChange={(e) => setCidrs(e.target.value)}
            autoComplete="off"
          />
          <Button
            size="sm"
            colorPalette="blue"
            type="submit"
            loading={creating}
            disabled={!label.trim() || !!formError}
          >
            <KeyRound size={14} /> Create token
          </Button>
        </Flex>
        <Box mt={2}>
          <Checkbox
            size="sm"
            checked={allowPhoto}
            onCheckedChange={(e) => setAllowPhoto(e.checked === true)}
            data-testid="cbtf-api-token-allow-photo"
          >
            Allow photos in responses
          </Checkbox>
          <Text fontSize="xs" color={allowPhoto ? "orange.fg" : "fg.muted"} mt={1}>
            Student photos are sensitive: allow them only for a caller that shows them at check-in and does not store
            them.
          </Text>
        </Box>
        {formError && (
          <Text fontSize="sm" color="red.fg" mt={1}>
            {formError}
          </Text>
        )}
      </form>

      {tokens === null ? (
        <Text fontSize="sm" color="fg.muted">
          Loading…
        </Text>
      ) : tokens.length === 0 ? (
        <Text fontSize="sm" color="fg.muted">
          No API tokens yet.
        </Text>
      ) : (
        <Box overflowX="auto">
          <Table.Root size="sm">
            <Table.Header>
              <Table.Row>
                <Table.ColumnHeader>Label</Table.ColumnHeader>
                <Table.ColumnHeader>Token</Table.ColumnHeader>
                <Table.ColumnHeader>Allowed networks</Table.ColumnHeader>
                <Table.ColumnHeader>Photos</Table.ColumnHeader>
                <Table.ColumnHeader>Created</Table.ColumnHeader>
                <Table.ColumnHeader>Last used</Table.ColumnHeader>
                <Table.ColumnHeader>Status</Table.ColumnHeader>
                <Table.ColumnHeader>Actions</Table.ColumnHeader>
              </Table.Row>
            </Table.Header>
            <Table.Body>
              {tokens.map((t) => (
                <Table.Row key={t.id} data-testid="cbtf-api-token-row">
                  <Table.Cell>{t.label}</Table.Cell>
                  <Table.Cell>
                    <Code fontSize="xs">{t.token_prefix}…</Code>
                  </Table.Cell>
                  <Table.Cell>
                    <Text fontSize="xs">
                      {t.allowed_cidrs?.length ? t.allowed_cidrs.map(String).join(", ") : "Any"}
                    </Text>
                  </Table.Cell>
                  <Table.Cell>
                    {t.allow_photo ? (
                      <Badge colorPalette="orange">Allowed</Badge>
                    ) : (
                      <Text fontSize="xs" color="fg.muted">
                        No
                      </Text>
                    )}
                  </Table.Cell>
                  <Table.Cell>
                    <Text fontSize="xs">{formatTimeInZone(t.created_at, timeZone, DATE_PATTERN)}</Text>
                  </Table.Cell>
                  <Table.Cell>
                    <Text fontSize="xs">
                      {t.last_used_at ? formatTimeInZone(t.last_used_at, timeZone, DATE_PATTERN) : "Never"}
                    </Text>
                  </Table.Cell>
                  <Table.Cell>
                    {t.revoked_at ? (
                      <Badge colorPalette="red">Revoked {formatTimeInZone(t.revoked_at, timeZone, DATE_PATTERN)}</Badge>
                    ) : (
                      <Badge colorPalette="green">Active</Badge>
                    )}
                  </Table.Cell>
                  <Table.Cell>
                    {!t.revoked_at && (
                      <Button
                        size="xs"
                        variant="outline"
                        colorPalette="red"
                        loading={busyId === t.id}
                        onClick={() => void revoke(t)}
                        aria-label={`Revoke ${t.label}`}
                      >
                        <Trash2 size={12} /> Revoke
                      </Button>
                    )}
                  </Table.Cell>
                </Table.Row>
              ))}
            </Table.Body>
          </Table.Root>
        </Box>
      )}
    </VStack>
  );
}
