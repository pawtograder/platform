"use client";

import { GRADEBOOK_WARNING_COLOR } from "@/components/gradebook/TonePill";
import { DialogCloseTrigger } from "@/components/ui/dialog";
import { getUserFacingErrorMessage } from "@/lib/studentFacingErrorMessages";
import { toaster } from "@/components/ui/toaster";
import { useGradebookController, useGradebookColumns, useGradebookGradingPolicy } from "@/hooks/useGradebook";
import {
  createCS2000PolicyTemplate,
  createCS2100PolicyTemplate,
  createCS4130PolicyTemplate,
  evaluateGradingPolicy,
  parseGradingPolicy,
  type GradebookGradingPolicyV1
} from "@/lib/gradebookGradingPolicy";
import { policyColumnsFrom } from "@/lib/gradebookPolicyDisplay";
import { Box, Button, Dialog, HStack, Icon, Portal, Text, Textarea, VStack } from "@chakra-ui/react";
import { useEffect, useMemo, useState } from "react";
import { LuListChecks } from "react-icons/lu";

const TEMPLATES: { id: string; label: string; build: () => GradebookGradingPolicyV1 }[] = [
  { id: "cs4130", label: "CS 4130 Band Template", build: createCS4130PolicyTemplate },
  { id: "cs2000", label: "CS 2000 Skills + Bonuses Template", build: () => createCS2000PolicyTemplate() },
  { id: "cs2100", label: "CS 2100 Thresholds + Lecture Bump Template", build: createCS2100PolicyTemplate }
];

type Check =
  | { state: "empty" }
  | { state: "invalid"; error: string }
  | { state: "valid"; policy: GradebookGradingPolicyV1; unknownSlugs: string[] };

/**
 * Edit `gradebooks.grading_policy` as JSON, checked as you type by the same zod schema the
 * student page uses, with starter templates and the slugs the policy names that this gradebook
 * lacks. Needs manage_gradebook; the database refuses anyone else.
 */
export function GradingPolicyDialog() {
  const [open, setOpen] = useState(false);
  const { raw, error: storedError } = useGradebookGradingPolicy();
  const controller = useGradebookController();
  const columns = useGradebookColumns();
  const [text, setText] = useState("");
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    if (open) setText(raw == null ? "" : JSON.stringify(raw, null, 2));
    // Load the stored policy each time the dialog opens, not on every realtime tick while editing.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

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
    const unknownSlugs = evaluateGradingPolicy(parsed.value, policyColumnsFrom(columns), {}).unknownSlugs;
    return { state: "valid", policy: parsed.value, unknownSlugs };
  }, [text, columns]);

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

  return (
    <Dialog.Root open={open} onOpenChange={(d) => setOpen(d.open)} size="lg" scrollBehavior="inside" lazyMount>
      <Dialog.Trigger asChild>
        <Button variant="outline" size="sm">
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
              <VStack align="stretch" gap={3}>
                <Text fontSize="sm" color="fg.muted">
                  The letter ladder students see on their gradebook page: tiers from best to worst, each with
                  requirements over column slugs (globs like <code>walk-*</code> work), plus bonuses, rescues, caps and
                  retake budgets. It explains your calculated columns; it never changes a grade.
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
                      onClick={() => setText(JSON.stringify(t.build(), null, 2))}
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
                <Box aria-live="polite">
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
                        .
                      </Text>
                      {check.unknownSlugs.length > 0 && (
                        <Text fontSize="sm" color={GRADEBOOK_WARNING_COLOR}>
                          Not in this gradebook: {check.unknownSlugs.join(", ")}. Requirements on them count nothing
                          until columns with these slugs exist.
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
              </VStack>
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
                disabled={check.state === "invalid"}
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
