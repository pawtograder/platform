"use client";

/**
 * Desk, room and card-reader settings of a testing center. Controlled; `validateDeskSettings` checks
 * the same rules as the database (hidConfigSchema / locationsConfigSchema mirror its CHECKs).
 */
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { parseHidConfig, parseLocations, type TestingCenterRow } from "@/lib/cbtf/display";
import { HID_TERMINATORS, hidConfigSchema, locationsConfigSchema, type HidConfig } from "@/lib/cbtf/schemas";
import { Box, Grid, HStack, Input, NativeSelect, Text, VStack } from "@chakra-ui/react";
import { Plus, Trash2 } from "lucide-react";

export type DeskSettings = {
  check_in_lead_minutes: number;
  allow_late_check_in: boolean;
  photo_idle_clear_seconds: number;
  locations: Array<{ id: string; name: string }>;
  hid: HidConfig;
};

/** An error message, or null when the settings would be accepted. */
export function validateDeskSettings(s: DeskSettings): string | null {
  if (!Number.isInteger(s.check_in_lead_minutes) || s.check_in_lead_minutes < 0 || s.check_in_lead_minutes > 240)
    return "Check-in lead time must be 0–240 minutes";
  if (
    !Number.isInteger(s.photo_idle_clear_seconds) ||
    s.photo_idle_clear_seconds < 10 ||
    s.photo_idle_clear_seconds > 600
  )
    return "Photo idle timeout must be 10–600 seconds";
  const locations = locationsConfigSchema.safeParse(s.locations.map((l) => ({ id: l.id.trim(), name: l.name.trim() })));
  if (!locations.success) return `Rooms: ${locations.error.issues[0]?.message ?? "invalid"}`;
  const hid = hidConfigSchema.safeParse(s.hid);
  if (!hid.success) {
    const issue = hid.error.issues[0];
    return `Card reader: ${issue?.path.join(".") ?? ""} ${issue?.message ?? "invalid"}`.trim();
  }
  return null;
}

function NumberField({
  label,
  value,
  onChange,
  min,
  max,
  help
}: {
  label: string;
  value: number;
  onChange: (v: number) => void;
  min: number;
  max: number;
  help?: string;
}) {
  return (
    <Box>
      <Text fontSize="sm" fontWeight="medium" mb={1}>
        {label}
      </Text>
      <Input
        size="sm"
        type="number"
        aria-label={label}
        min={min}
        max={max}
        value={Number.isFinite(value) ? value : ""}
        onChange={(e) => onChange(e.target.value === "" ? NaN : Number(e.target.value))}
      />
      {help && (
        <Text fontSize="xs" color="fg.muted" mt={1}>
          {help}
        </Text>
      )}
    </Box>
  );
}

function TextField({
  label,
  value,
  onChange,
  help
}: {
  label: string;
  value: string;
  onChange: (v: string) => void;
  help?: string;
}) {
  return (
    <Box>
      <Text fontSize="sm" fontWeight="medium" mb={1}>
        {label}
      </Text>
      <Input size="sm" aria-label={label} value={value} onChange={(e) => onChange(e.target.value)} />
      {help && (
        <Text fontSize="xs" color="fg.muted" mt={1}>
          {help}
        </Text>
      )}
    </Box>
  );
}

export function DeskSettingsForm({ value, onChange }: { value: DeskSettings; onChange: (v: DeskSettings) => void }) {
  const set = <K extends keyof DeskSettings>(key: K, v: DeskSettings[K]) => onChange({ ...value, [key]: v });
  const setHid = <K extends keyof HidConfig>(key: K, v: HidConfig[K]) =>
    onChange({ ...value, hid: { ...value.hid, [key]: v } });

  return (
    <VStack align="stretch" gap={4}>
      <Box>
        <Text fontWeight="semibold" mb={2}>
          Check-in window
        </Text>
        <Grid templateColumns={{ base: "1fr", md: "repeat(3, 1fr)" }} gap={3} alignItems="start">
          <NumberField
            label="Lead time (minutes)"
            value={value.check_in_lead_minutes}
            onChange={(v) => set("check_in_lead_minutes", v)}
            min={0}
            max={240}
            help="How early before session start a student can check in."
          />
          <NumberField
            label="Photo idle timeout (seconds)"
            value={value.photo_idle_clear_seconds}
            onChange={(v) => set("photo_idle_clear_seconds", v)}
            min={10}
            max={600}
            help="The student photo is cleared after this long without activity."
          />
          <Box pt={6}>
            <Checkbox
              checked={value.allow_late_check_in}
              onCheckedChange={(e) => set("allow_late_check_in", e.checked === true)}
            >
              Allow late check-in after the session starts
            </Checkbox>
          </Box>
        </Grid>
      </Box>

      <Box>
        <Text fontWeight="semibold" mb={1}>
          Rooms
        </Text>
        <Text fontSize="xs" color="fg.muted" mb={2}>
          The ID is PrairieTest&apos;s location_id; it drives the desk room filter and wrong-room warnings.
        </Text>
        <VStack align="stretch" gap={2}>
          {value.locations.map((loc, i) => (
            <HStack key={i} gap={2}>
              <Input
                size="sm"
                aria-label={`Room ${i + 1} PrairieTest location id`}
                placeholder="PrairieTest location_id"
                value={loc.id}
                onChange={(e) =>
                  set(
                    "locations",
                    value.locations.map((l, j) => (j === i ? { ...l, id: e.target.value } : l))
                  )
                }
              />
              <Input
                size="sm"
                aria-label={`Room ${i + 1} name`}
                placeholder="Display name, e.g. WVH 102"
                value={loc.name}
                onChange={(e) =>
                  set(
                    "locations",
                    value.locations.map((l, j) => (j === i ? { ...l, name: e.target.value } : l))
                  )
                }
              />
              <Button
                size="sm"
                variant="ghost"
                colorPalette="red"
                aria-label={`Remove room ${i + 1}`}
                onClick={() =>
                  set(
                    "locations",
                    value.locations.filter((_, j) => j !== i)
                  )
                }
              >
                <Trash2 size={14} />
              </Button>
            </HStack>
          ))}
          <Box>
            <Button
              size="xs"
              variant="outline"
              onClick={() => set("locations", [...value.locations, { id: "", name: "" }])}
            >
              <Plus size={14} /> Add room
            </Button>
          </Box>
        </VStack>
      </Box>

      <Box>
        <Text fontWeight="semibold" mb={1}>
          USB card reader
        </Text>
        <Text fontSize="xs" color="fg.muted" mb={2}>
          Keystrokes closer together than the inter-key limit and ending in the terminator count as a card tap.
        </Text>
        <Grid templateColumns={{ base: "1fr", md: "repeat(3, 1fr)" }} gap={3}>
          <NumberField
            label="Min length"
            value={value.hid.min_length}
            onChange={(v) => setHid("min_length", v)}
            min={1}
            max={256}
          />
          <NumberField
            label="Max length"
            value={value.hid.max_length}
            onChange={(v) => setHid("max_length", v)}
            min={1}
            max={256}
          />
          <NumberField
            label="Max inter-key gap (ms)"
            value={value.hid.max_inter_key_ms}
            onChange={(v) => setHid("max_inter_key_ms", v)}
            min={5}
            max={1000}
          />
          <Box>
            <Text fontSize="sm" fontWeight="medium" mb={1}>
              Terminator
            </Text>
            <NativeSelect.Root size="sm">
              <NativeSelect.Field
                aria-label="Terminator"
                value={value.hid.terminator}
                onChange={(e) => setHid("terminator", e.target.value as HidConfig["terminator"])}
              >
                {HID_TERMINATORS.map((t) => (
                  <option key={t} value={t}>
                    {t}
                  </option>
                ))}
              </NativeSelect.Field>
              <NativeSelect.Indicator />
            </NativeSelect.Root>
          </Box>
          <TextField label="Strip prefix" value={value.hid.strip_prefix} onChange={(v) => setHid("strip_prefix", v)} />
          <TextField label="Strip suffix" value={value.hid.strip_suffix} onChange={(v) => setHid("strip_suffix", v)} />
          <NumberField
            label="Duplicate-tap debounce (ms)"
            value={value.hid.debounce_ms}
            onChange={(v) => setHid("debounce_ms", v)}
            min={0}
            max={60000}
          />
        </Grid>
      </Box>
    </VStack>
  );
}

/** Settings from a center row (stored config parsed defensively). */
export function deskSettingsFromCenter(row: TestingCenterRow): DeskSettings {
  return {
    check_in_lead_minutes: row.check_in_lead_minutes,
    allow_late_check_in: row.allow_late_check_in,
    photo_idle_clear_seconds: row.photo_idle_clear_seconds,
    locations: parseLocations(row.locations_config).map((l) => ({ ...l })),
    hid: { ...parseHidConfig(row.hid_config) }
  };
}

/** Rooms as stored: trimmed. */
export function normalizedLocations(s: DeskSettings) {
  return s.locations.map((l) => ({ id: l.id.trim(), name: l.name.trim() }));
}
