"use client";

import { GRADEBOOK_WARNING_COLOR } from "@/components/gradebook/TonePill";
import { DialogCloseTrigger } from "@/components/ui/dialog";
import { toaster } from "@/components/ui/toaster";
import {
  useGradebookColumns,
  useGradebookController,
  useGradebookGradingPolicy,
  useGradebookTopics
} from "@/hooks/useGradebook";
import {
  BUILTIN_TRIAGE_FILTER_IDS,
  createCS2000PolicyTemplate,
  createCS2100PolicyTemplate,
  createCS4130PolicyTemplate,
  evaluateGradingPolicy,
  GradebookTriageFilterV1Schema,
  INSTRUCTOR_POLICY_COLUMN_IDS,
  parseGradingPolicy,
  resolveInstructorDisplay,
  resolveStudentDisplay,
  type BuiltinTriageFilterId,
  type GradebookGradingPolicyV1,
  type GradebookInstructorDisplayV1,
  type GradebookTriageFilterV1,
  type InstructorPolicyColumnId
} from "@/lib/gradebookGradingPolicy";
import { builtinTriageLabel, defaultTriageFilterSpecs, policyColumnsFrom } from "@/lib/gradebookPolicyDisplay";
import { getUserFacingErrorMessage } from "@/lib/studentFacingErrorMessages";
import {
  Box,
  Button,
  Checkbox,
  Dialog,
  HStack,
  Icon,
  Link,
  NativeSelect,
  Portal,
  Tabs,
  Text,
  Textarea,
  VStack
} from "@chakra-ui/react";
import { useEffect, useMemo, useState } from "react";
import { LuListChecks } from "react-icons/lu";
import { z } from "zod";

const TEMPLATES: { id: string; label: string; build: () => GradebookGradingPolicyV1 }[] = [
  { id: "cs4130", label: "CS 4130 Band Template", build: createCS4130PolicyTemplate },
  { id: "cs2000", label: "CS 2000 Skills + Bonuses Template", build: () => createCS2000PolicyTemplate() },
  { id: "cs2100", label: "CS 2100 Thresholds + Lecture Bump Template", build: createCS2100PolicyTemplate }
];

const TriageFilterArraySchema = z.array(GradebookTriageFilterV1Schema);

const SUMMARY_COLUMN_META: Record<InstructorPolicyColumnId, { label: string; description: string }> = {
  highest_reachable: {
    label: "Highest reachable",
    description: "Highest reachable letter (or current standing once closed), with bonus/cap indicators."
  },
  without_bonuses: {
    label: "Without bonuses",
    description: "Highest reachable letter without open bonuses or rescues."
  },
  earned_so_far: {
    label: "Earned so far",
    description: "Standing from graded work alone (includes band name when configured)."
  },
  next_step: {
    label: "Next step",
    description: "Target tier status and next actionable requirement (click any cell to open the student inspector)."
  }
};

type Check =
  | { state: "empty" }
  | { state: "invalid"; error: string }
  | { state: "valid"; policy: GradebookGradingPolicyV1; unknownSlugs: string[] };

export type GradingPolicyDialogTab = "display" | "triage" | "policy";

/**
 * Edit `gradebooks.grading_policy` (ladder, modifiers, display options, and optional custom
 * `triage_filters`) as JSON, checked as you type by the same zod schema the student page uses,
 * with starter templates and unknown-slug warnings. Needs manage_gradebook; the database refuses
 * anyone else.
 */
export function GradingPolicyDialog({
  open: controlledOpen,
  onOpenChange,
  initialTab = "policy"
}: {
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
  initialTab?: GradingPolicyDialogTab;
} = {}) {
  const [uncontrolledOpen, setUncontrolledOpen] = useState(false);
  const open = controlledOpen ?? uncontrolledOpen;
  const setOpen = (next: boolean) => {
    setUncontrolledOpen(next);
    onOpenChange?.(next);
  };
  const [activeTab, setActiveTab] = useState<GradingPolicyDialogTab>(initialTab);
  const { raw, error: storedError } = useGradebookGradingPolicy();
  const controller = useGradebookController();
  const columns = useGradebookColumns();
  const topics = useGradebookTopics();
  const [text, setText] = useState("");
  const [triageText, setTriageText] = useState("");
  const [triageParseError, setTriageParseError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    if (open) {
      setActiveTab(initialTab);
      const formatted = raw == null ? "" : JSON.stringify(raw, null, 2);
      setText(formatted);
      const parsed = raw == null ? null : parseGradingPolicy(raw);
      const tf = parsed?.ok && parsed.value ? parsed.value.triage_filters : undefined;
      setTriageText(tf === undefined ? "" : JSON.stringify(tf, null, 2));
      setTriageParseError(null);
    }
    // Load the stored policy each time the dialog opens, not on every realtime tick while editing.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, initialTab]);

  const check: Check = useMemo(() => {
    if (text.trim() === "") return { state: "empty" };
    let json: unknown;
    try {
      json = JSON.parse(text);
    } catch (e) {
      // JSON.parse throws only SyntaxError.
      return { state: "invalid", error: `Not valid JSON: ${(e as SyntaxError).message}` };
    }
    const parsed = parseGradingPolicy(json);
    if (!parsed.ok) return { state: "invalid", error: parsed.error };
    if (!parsed.value) return { state: "empty" };
    const unknownSlugs = evaluateGradingPolicy(parsed.value, policyColumnsFrom(columns), {}, { topics }).unknownSlugs;
    return { state: "valid", policy: parsed.value, unknownSlugs };
  }, [text, columns, topics]);

  const save = async (policy: GradebookGradingPolicyV1 | null) => {
    setSaving(true);
    try {
      await controller.updateGradingPolicy(policy);
      toaster.create({ title: policy ? "Grading policy saved" : "Grading policy removed", type: "success" });
      setOpen(false);
    } catch (e) {
      toaster.error({
        title: "Could not save the grading policy",
        description: getUserFacingErrorMessage(e)
      });
    } finally {
      setSaving(false);
    }
  };

  const applyPolicyUpdate = (updater: (current: GradebookGradingPolicyV1) => GradebookGradingPolicyV1) => {
    if (check.state !== "valid") return;
    const next = updater(check.policy);
    setText(JSON.stringify(next, null, 2));
    setTriageText(next.triage_filters === undefined ? "" : JSON.stringify(next.triage_filters, null, 2));
    setTriageParseError(null);
  };

  const handleTriageJsonChange = (nextRaw: string) => {
    setTriageText(nextRaw);
    if (check.state !== "valid") return;
    if (nextRaw.trim() === "") {
      setTriageParseError(null);
      const { triage_filters: _removed, ...rest } = check.policy;
      setText(JSON.stringify(rest, null, 2));
      return;
    }
    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(nextRaw);
    } catch (e) {
      setTriageParseError(`Not valid JSON: ${(e as SyntaxError).message}`);
      return;
    }
    const arrayCheck = TriageFilterArraySchema.safeParse(parsedJson);
    if (!arrayCheck.success) {
      setTriageParseError(
        arrayCheck.error.issues.map((i) => `${i.path.length ? i.path.join(".") : "(root)"}: ${i.message}`).join("; ")
      );
      return;
    }
    const candidate: GradebookGradingPolicyV1 = { ...check.policy, triage_filters: arrayCheck.data };
    const fullCheck = parseGradingPolicy(candidate);
    if (!fullCheck.ok) {
      setTriageParseError(fullCheck.error);
      return;
    }
    setTriageParseError(null);
    setText(JSON.stringify(candidate, null, 2));
  };

  const validPolicy = check.state === "valid" ? check.policy : null;
  const display = resolveInstructorDisplay(validPolicy);
  const studentDisplay = resolveStudentDisplay(validPolicy);

  const effectiveSpecs: GradebookTriageFilterV1[] = validPolicy
    ? (validPolicy.triage_filters ?? defaultTriageFilterSpecs(validPolicy))
    : [];

  const isBuiltinChecked = (id: BuiltinTriageFilterId): boolean =>
    effectiveSpecs.some((spec) => spec.kind === "builtin" && spec.id === id && spec.enabled !== false);

  const toggleBuiltin = (id: BuiltinTriageFilterId, checked: boolean) => {
    applyPolicyUpdate((p) => {
      const current = [...(p.triage_filters ?? defaultTriageFilterSpecs(p))];
      const existingIdx = current.findIndex((spec) => spec.kind === "builtin" && spec.id === id);
      if (checked) {
        if (existingIdx >= 0) {
          const existing = current[existingIdx];
          if (existing.kind === "builtin") {
            const { enabled: _e, ...rest } = existing;
            current[existingIdx] = rest;
          }
        } else {
          current.push({ kind: "builtin", id });
        }
      } else if (existingIdx >= 0) {
        current.splice(existingIdx, 1);
      }
      return { ...p, triage_filters: current };
    });
  };

  const appendCustomFilter = (kind: "column_count" | "grade_at_most" | "cannot_reach" | "modifier_state") => {
    applyPolicyUpdate((p) => {
      const current = [...(p.triage_filters ?? defaultTriageFilterSpecs(p))];
      const existingIds = new Set(current.map((f) => f.id));
      const uniqueId = (base: string) => {
        if (!existingIds.has(base)) return base;
        let i = 2;
        while (existingIds.has(`${base}-${i}`)) i++;
        return `${base}-${i}`;
      };
      const sampleSlug = columns.find((c) => c.slug)?.slug ?? "item-*";
      if (kind === "column_count") {
        current.push({
          kind: "column_count",
          id: uniqueId("custom-column-count"),
          label: "2+ missing items",
          targets: [sampleSlug],
          when: { status: "missing" },
          min_count: 2
        });
      } else if (kind === "cannot_reach") {
        const targetTier = p.tiers[Math.min(p.tiers.length - 1, Math.floor(p.tiers.length / 2))]?.grade ?? "C";
        current.push({
          kind: "cannot_reach",
          id: uniqueId(`cannot-reach-${targetTier.toLowerCase().replace(/[^a-z0-9]+/g, "-")}`),
          label: `Cannot reach ${targetTier}`,
          grade: targetTier
        });
      } else if (kind === "grade_at_most") {
        const midTier = p.tiers[Math.min(p.tiers.length - 1, Math.floor(p.tiers.length / 2))]?.grade ?? "C";
        current.push({
          kind: "grade_at_most",
          id: uniqueId("highest-at-risk"),
          label: `Highest reachable ${midTier} or below`,
          metric: "highest_reachable",
          grade: midTier
        });
      } else if (p.modifiers.length > 0) {
        const mod = p.modifiers[0];
        current.push({
          kind: "modifier_state",
          id: uniqueId(`mod-${mod.id}`),
          label: `${mod.label} available`,
          modifier_id: mod.id,
          state: "available"
        });
      }
      return { ...p, triage_filters: current };
    });
  };

  return (
    <Dialog.Root open={open} onOpenChange={(d) => setOpen(d.open)} size="lg" scrollBehavior="inside" lazyMount>
      <Dialog.Trigger asChild>
        <Button
          variant="outline"
          size="sm"
          onClick={() => {
            setActiveTab("policy");
            setOpen(true);
          }}
        >
          <Icon as={LuListChecks} mr={2} /> Grading Policy
        </Button>
      </Dialog.Trigger>
      <Portal>
        <Dialog.Backdrop />
        <Dialog.Positioner>
          <Dialog.Content>
            <Dialog.Header>
              <Dialog.Title>Grading policy</Dialog.Title>
              <DialogCloseTrigger aria-label="Close" />
            </Dialog.Header>
            <Dialog.Body>
              <Tabs.Root
                value={activeTab}
                onValueChange={(details) => {
                  const nextTab = details.value as GradingPolicyDialogTab;
                  setActiveTab(nextTab);
                  if (nextTab === "triage" && check.state === "valid") {
                    setTriageText(
                      check.policy.triage_filters === undefined
                        ? ""
                        : JSON.stringify(check.policy.triage_filters, null, 2)
                    );
                    setTriageParseError(null);
                  }
                }}
                size="sm"
              >
                <Tabs.List mb={3}>
                  <Tabs.Trigger value="display">Display &amp; Visibility</Tabs.Trigger>
                  <Tabs.Trigger value="triage">Triage Filters</Tabs.Trigger>
                  <Tabs.Trigger value="policy">Policy &amp; Ladder JSON</Tabs.Trigger>
                </Tabs.List>

                <Tabs.Content value="display">
                  <VStack align="stretch" gap={3}>
                    <Text fontSize="sm" color="fg.muted">
                      Choose which standing summary fields students see and how categorical scale labels render in the
                      instructor gradebook table.
                    </Text>
                    {!validPolicy ? (
                      <Text fontSize="sm" color="fg.warning">
                        Add or fix the grading policy JSON on the Policy &amp; Ladder JSON tab first to configure
                        display and visibility settings.
                      </Text>
                    ) : (
                      <>
                        <VStack
                          align="stretch"
                          gap={2.5}
                          p={3}
                          borderWidth="1px"
                          borderColor="border.muted"
                          borderRadius="md"
                          bg="bg.subtle"
                        >
                          <Text fontSize="xs" fontWeight="semibold" color="fg.muted" textTransform="uppercase">
                            Student standing summary
                          </Text>
                          <Box maxW="320px">
                            <Text fontSize="xs" color="fg.muted" mb={1}>
                              Default student projection
                            </Text>
                            <NativeSelect.Root size="xs">
                              <NativeSelect.Field
                                aria-label="Default student bonus projection"
                                value={validPolicy.bonus_projection_mode}
                                onChange={(e) =>
                                  applyPolicyUpdate((p) => ({
                                    ...p,
                                    bonus_projection_mode: e.target
                                      .value as GradebookGradingPolicyV1["bonus_projection_mode"]
                                  }))
                                }
                              >
                                <option value="assume_available">Include open bonuses &amp; rescues</option>
                                <option value="base_only">Earned only (without open bonuses)</option>
                              </NativeSelect.Field>
                              <NativeSelect.Indicator />
                            </NativeSelect.Root>
                          </Box>
                          <Checkbox.Root
                            size="sm"
                            checked={studentDisplay.show_highest_reachable}
                            onCheckedChange={(d) =>
                              applyPolicyUpdate((p) => ({
                                ...p,
                                student_display: {
                                  ...resolveStudentDisplay(p),
                                  show_highest_reachable: Boolean(d.checked)
                                }
                              }))
                            }
                          >
                            <Checkbox.HiddenInput />
                            <Checkbox.Control />
                            <Checkbox.Label>
                              <Text fontSize="xs" fontWeight="medium">
                                Show &ldquo;Highest reachable&rdquo; grade
                              </Text>
                              <Text fontSize="2xs" color="fg.muted">
                                Displays the highest letter still reachable while tracked items remain open.
                              </Text>
                            </Checkbox.Label>
                          </Checkbox.Root>
                          <Checkbox.Root
                            size="sm"
                            checked={studentDisplay.show_completed_standing}
                            onCheckedChange={(d) =>
                              applyPolicyUpdate((p) => ({
                                ...p,
                                student_display: {
                                  ...resolveStudentDisplay(p),
                                  show_completed_standing: Boolean(d.checked)
                                }
                              }))
                            }
                          >
                            <Checkbox.HiddenInput />
                            <Checkbox.Control />
                            <Checkbox.Label>
                              <Text fontSize="xs" fontWeight="medium">
                                Show &ldquo;Current standing&rdquo; once items close
                              </Text>
                              <Text fontSize="2xs" color="fg.muted">
                                Displays the standing from graded work once all tracked items are closed (subject to
                                course policies).
                              </Text>
                            </Checkbox.Label>
                          </Checkbox.Root>
                          <Checkbox.Root
                            size="sm"
                            checked={studentDisplay.show_earned_so_far}
                            onCheckedChange={(d) =>
                              applyPolicyUpdate((p) => ({
                                ...p,
                                student_display: {
                                  ...resolveStudentDisplay(p),
                                  show_earned_so_far: Boolean(d.checked)
                                }
                              }))
                            }
                          >
                            <Checkbox.HiddenInput />
                            <Checkbox.Control />
                            <Checkbox.Label>
                              <Text fontSize="xs" fontWeight="medium">
                                Show &ldquo;Earned so far&rdquo; / band summary
                              </Text>
                              <Text fontSize="2xs" color="fg.muted">
                                Optional card showing the standing from graded work alone (off by default for non-banded
                                policies).
                              </Text>
                            </Checkbox.Label>
                          </Checkbox.Root>
                        </VStack>

                        <VStack
                          align="stretch"
                          gap={2.5}
                          p={3}
                          borderWidth="1px"
                          borderColor="border.muted"
                          borderRadius="md"
                          bg="bg.subtle"
                        >
                          <Text fontSize="xs" fontWeight="semibold" color="fg.muted" textTransform="uppercase">
                            Instructor gradebook table
                          </Text>
                          <HStack gap={3} flexWrap="wrap">
                            <Box>
                              <Text fontSize="xs" color="fg.muted" mb={1}>
                                Cell style
                              </Text>
                              <NativeSelect.Root size="xs">
                                <NativeSelect.Field
                                  aria-label="Instructor cell style"
                                  value={display.cell_style}
                                  onChange={(e) =>
                                    applyPolicyUpdate((p) => ({
                                      ...p,
                                      instructor_display: {
                                        ...resolveInstructorDisplay(p),
                                        cell_style: e.target.value as GradebookInstructorDisplayV1["cell_style"]
                                      }
                                    }))
                                  }
                                >
                                  <option value="pill">Colored pills</option>
                                  <option value="tint">Tinted cells</option>
                                  <option value="text">Plain text</option>
                                </NativeSelect.Field>
                                <NativeSelect.Indicator />
                              </NativeSelect.Root>
                            </Box>
                            <Box>
                              <Text fontSize="xs" color="fg.muted" mb={1}>
                                Scale pill labels
                              </Text>
                              <NativeSelect.Root size="xs">
                                <NativeSelect.Field
                                  aria-label="Instructor scale label length"
                                  value={display.label_style}
                                  onChange={(e) =>
                                    applyPolicyUpdate((p) => ({
                                      ...p,
                                      instructor_display: {
                                        ...resolveInstructorDisplay(p),
                                        label_style: e.target.value as GradebookInstructorDisplayV1["label_style"]
                                      }
                                    }))
                                  }
                                >
                                  <option value="short">Short labels (uses short_label)</option>
                                  <option value="full">Full labels</option>
                                </NativeSelect.Field>
                                <NativeSelect.Indicator />
                              </NativeSelect.Root>
                            </Box>
                            <Box>
                              <Text fontSize="xs" color="fg.muted" mb={1}>
                                Row style
                              </Text>
                              <NativeSelect.Root size="xs">
                                <NativeSelect.Field
                                  aria-label="Instructor row style"
                                  value={display.row_style}
                                  onChange={(e) =>
                                    applyPolicyUpdate((p) => ({
                                      ...p,
                                      instructor_display: {
                                        ...resolveInstructorDisplay(p),
                                        row_style: e.target.value as GradebookInstructorDisplayV1["row_style"]
                                      }
                                    }))
                                  }
                                >
                                  <option value="borders">Subtle borders</option>
                                  <option value="zebra">Zebra stripes</option>
                                  <option value="clean">Clean</option>
                                </NativeSelect.Field>
                                <NativeSelect.Indicator />
                              </NativeSelect.Root>
                            </Box>
                          </HStack>
                          <Checkbox.Root
                            size="sm"
                            checked={display.show_header_distributions}
                            onCheckedChange={(d) =>
                              applyPolicyUpdate((p) => ({
                                ...p,
                                instructor_display: {
                                  ...resolveInstructorDisplay(p),
                                  show_header_distributions: Boolean(d.checked)
                                }
                              }))
                            }
                          >
                            <Checkbox.HiddenInput />
                            <Checkbox.Control />
                            <Checkbox.Label>
                              <Text fontSize="xs">Show compact scale distribution counts in column headers</Text>
                            </Checkbox.Label>
                          </Checkbox.Root>
                          <Box pt={1} borderTopWidth="1px" borderColor="border.muted">
                            <Text fontSize="xs" fontWeight="semibold" color="fg.muted" mb={1.5}>
                              Standing columns (frozen next to Student Name)
                            </Text>
                            <VStack align="stretch" gap={1.5}>
                              {INSTRUCTOR_POLICY_COLUMN_IDS.map((colId) => {
                                const meta = SUMMARY_COLUMN_META[colId];
                                const checked = display.summary_columns.includes(colId);
                                return (
                                  <Checkbox.Root
                                    key={colId}
                                    size="sm"
                                    checked={checked}
                                    onCheckedChange={(d) =>
                                      applyPolicyUpdate((p) => {
                                        const current = resolveInstructorDisplay(p);
                                        const nextCols = Boolean(d.checked)
                                          ? INSTRUCTOR_POLICY_COLUMN_IDS.filter(
                                              (id) => id === colId || current.summary_columns.includes(id)
                                            )
                                          : current.summary_columns.filter((id) => id !== colId);
                                        return {
                                          ...p,
                                          instructor_display: {
                                            ...current,
                                            summary_columns: nextCols
                                          }
                                        };
                                      })
                                    }
                                  >
                                    <Checkbox.HiddenInput />
                                    <Checkbox.Control />
                                    <Checkbox.Label>
                                      <Text fontSize="xs" fontWeight="medium">
                                        {meta.label}
                                      </Text>
                                      <Text fontSize="2xs" color="fg.muted">
                                        {meta.description}
                                      </Text>
                                    </Checkbox.Label>
                                  </Checkbox.Root>
                                );
                              })}
                            </VStack>
                          </Box>
                        </VStack>
                      </>
                    )}
                  </VStack>
                </Tabs.Content>

                <Tabs.Content value="policy">
                  <VStack align="stretch" gap={3}>
                    <Text fontSize="sm" color="fg.muted">
                      The letter ladder students see on their gradebook page: tiers from best to worst, each with
                      requirements over column slugs (globs like <code>walk-*</code> work), plus bonuses, rescues, caps
                      and retake budgets. It explains your calculated columns; it never changes a grade.{" "}
                      <Link
                        href="https://docs.pawtograder.com/staff/gradebook-policies#grading-policy"
                        target="_blank"
                        rel="noopener noreferrer"
                        color="fg.info"
                        textDecoration="underline"
                      >
                        Read the grading policy documentation
                      </Link>
                    </Text>
                    {storedError && (
                      <Text fontSize="sm" color="fg.error">
                        The stored policy does not validate, so students see no ladder: {storedError}
                      </Text>
                    )}
                    <HStack gap={2} flexWrap="wrap">
                      <Text fontSize="xs" color="fg.muted">
                        Start from:
                      </Text>
                      {TEMPLATES.map((t) => (
                        <Button
                          key={t.id}
                          size="xs"
                          variant="outline"
                          onClick={() => {
                            const next = t.build();
                            setText(JSON.stringify(next, null, 2));
                            setTriageText("");
                            setTriageParseError(null);
                          }}
                        >
                          {t.label}
                        </Button>
                      ))}
                    </HStack>
                    <Textarea
                      aria-label="Grading policy JSON"
                      value={text}
                      onChange={(e) => setText(e.target.value)}
                      fontFamily="mono"
                      fontSize="xs"
                      rows={18}
                      spellCheck={false}
                      placeholder="No grading policy. Start from a template, or paste a policy."
                    />
                  </VStack>
                </Tabs.Content>

                <Tabs.Content value="triage">
                  <VStack align="stretch" gap={3}>
                    <Text fontSize="sm" color="fg.muted">
                      Leave empty to derive triage chips automatically from your policy bonuses, rescues, caps, and
                      column scales, or customize built-in chips and add custom JSON predicates (
                      <code>column_count</code>, <code>cannot_reach</code>, <code>grade_at_most</code>,{" "}
                      <code>grade_at_least</code>, <code>modifier_state</code>). Stored in{" "}
                      <code>grading_policy.triage_filters</code>.{" "}
                      <Link
                        href="https://docs.pawtograder.com/staff/gradebook-policies#triage-filters"
                        target="_blank"
                        rel="noopener noreferrer"
                        color="fg.info"
                        textDecoration="underline"
                      >
                        Triage filter documentation
                      </Link>
                    </Text>
                    {!validPolicy ? (
                      <Text fontSize="sm" color="fg.warning">
                        Add or fix the grading policy JSON on the Policy &amp; Ladder tab first to configure triage
                        filters.
                      </Text>
                    ) : (
                      <>
                        <Box p={2.5} borderWidth="1px" borderColor="border.muted" borderRadius="md" bg="bg.subtle">
                          <HStack justify="space-between" mb={2} flexWrap="wrap" gap={2}>
                            <Text fontSize="xs" fontWeight="semibold" color="fg.muted">
                              Built-in chips {validPolicy.triage_filters === undefined ? "(automatic)" : "(customized)"}
                            </Text>
                            {validPolicy.triage_filters !== undefined && (
                              <Button
                                size="2xs"
                                variant="ghost"
                                onClick={() =>
                                  applyPolicyUpdate((p) => {
                                    const { triage_filters: _removed, ...rest } = p;
                                    return rest;
                                  })
                                }
                              >
                                Reset to automatic
                              </Button>
                            )}
                          </HStack>
                          <HStack gap={3} flexWrap="wrap">
                            {BUILTIN_TRIAGE_FILTER_IDS.map((id) => (
                              <Checkbox.Root
                                key={id}
                                size="xs"
                                checked={isBuiltinChecked(id)}
                                onCheckedChange={(details) => toggleBuiltin(id, details.checked === true)}
                              >
                                <Checkbox.HiddenInput />
                                <Checkbox.Control />
                                <Checkbox.Label fontSize="xs">{builtinTriageLabel(id, validPolicy)}</Checkbox.Label>
                              </Checkbox.Root>
                            ))}
                          </HStack>
                        </Box>

                        <HStack gap={2} flexWrap="wrap">
                          <Text fontSize="xs" color="fg.muted">
                            Add custom filter:
                          </Text>
                          <Button size="xs" variant="outline" onClick={() => appendCustomFilter("column_count")}>
                            + Column count
                          </Button>
                          <Button size="xs" variant="outline" onClick={() => appendCustomFilter("cannot_reach")}>
                            + Cannot reach tier
                          </Button>
                          <Button size="xs" variant="outline" onClick={() => appendCustomFilter("grade_at_most")}>
                            + Grade threshold
                          </Button>
                          {validPolicy.modifiers.length > 0 && (
                            <Button size="xs" variant="outline" onClick={() => appendCustomFilter("modifier_state")}>
                              + Bonus / cap state
                            </Button>
                          )}
                        </HStack>

                        <Textarea
                          aria-label="Triage filters JSON"
                          value={triageText}
                          onChange={(e) => handleTriageJsonChange(e.target.value)}
                          fontFamily="mono"
                          fontSize="xs"
                          rows={12}
                          spellCheck={false}
                          placeholder="Empty = automatic triage chips derived from policy & scales. Paste a JSON array of triage filters to customize."
                        />
                        {triageParseError && (
                          <Text fontSize="sm" color="fg.error">
                            {triageParseError}
                          </Text>
                        )}
                      </>
                    )}
                  </VStack>
                </Tabs.Content>
              </Tabs.Root>

              <Box aria-live="polite" mt={3}>
                {check.state === "invalid" && (
                  <Text fontSize="sm" color="fg.error">
                    {check.error}
                  </Text>
                )}
                {check.state === "valid" && (
                  <VStack align="start" gap={1}>
                    <Text fontSize="sm" color="fg.success">
                      Valid: {check.policy.tiers.length} tiers, {check.policy.modifiers.length} modifiers
                      {check.policy.shared_retake_budgets?.length
                        ? `, ${check.policy.shared_retake_budgets.length} retake budget(s)`
                        : ""}
                      {check.policy.triage_filters !== undefined
                        ? `, ${check.policy.triage_filters.length} custom triage filter(s)`
                        : ""}
                      .
                    </Text>
                    {check.unknownSlugs.length > 0 && (
                      <Text fontSize="sm" color={GRADEBOOK_WARNING_COLOR}>
                        Not in this gradebook: {check.unknownSlugs.join(", ")}. Requirements on them count nothing until
                        columns with these slugs exist.
                      </Text>
                    )}
                  </VStack>
                )}
                {check.state === "empty" && (
                  <Text fontSize="sm" color="fg.muted">
                    Empty: saving removes the policy.
                  </Text>
                )}
              </Box>
            </Dialog.Body>
            <Dialog.Footer>
              {raw != null && (
                <Button variant="ghost" colorPalette="red" mr="auto" onClick={() => save(null)} loading={saving}>
                  Clear policy
                </Button>
              )}
              <Button variant="outline" onClick={() => setOpen(false)} disabled={saving}>
                Cancel
              </Button>
              <Button
                colorPalette="green"
                loading={saving}
                disabled={check.state === "invalid" || triageParseError !== null}
                onClick={() => save(check.state === "valid" ? check.policy : null)}
              >
                Save
              </Button>
            </Dialog.Footer>
          </Dialog.Content>
        </Dialog.Positioner>
      </Portal>
    </Dialog.Root>
  );
}
