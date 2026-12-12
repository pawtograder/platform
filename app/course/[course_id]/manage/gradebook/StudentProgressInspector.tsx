"use client";

import { ReportBlock } from "@/components/bugReport/ReportBlock";
import { TonePill } from "@/components/gradebook/TonePill";
import { DialogCloseTrigger } from "@/components/ui/dialog";
import PersonName from "@/components/ui/person-name";
import { useGradebookController, useStudentDetailView } from "@/hooks/useGradebook";
import { GradebookWhatIfProvider } from "@/hooks/useGradebookWhatIf";
import {
  resolveScaleEntry,
  type GradebookGradingPolicyV1,
  type GradingPolicyEvaluation,
  type TierEvaluation
} from "@/lib/gradebookGradingPolicy";
import {
  gradeTone,
  modifierBadge,
  prescriptionKind,
  scaleForColumn,
  tierBadge,
  type StudentTriage
} from "@/lib/gradebookPolicyDisplay";
import type { GradebookColumn } from "@/utils/supabase/DatabaseTypes";
import { Box, chakra, Dialog, Heading, HStack, Portal, SimpleGrid, Tabs, Text, VStack } from "@chakra-ui/react";
import type { ReactNode } from "react";
import { useMemo } from "react";
import { WhatIf } from "../../gradebook/whatIf";
import { staffCellValue } from "./InstructorTriageBar";

const KIND_COLOR = {
  met: "fg.success",
  need: "fg",
  warn: "fg.warning",
  danger: "fg.error",
  bonus: "purple.fg"
} as const;

function MiniBox({ title, children }: { title: string; children: ReactNode }) {
  return (
    <VStack
      align="stretch"
      gap={1.5}
      bg="bg.subtle"
      borderWidth="1px"
      borderColor="border.muted"
      borderRadius="md"
      px={3}
      py={2}
      fontSize="sm"
      minW={0}
    >
      <Heading as="h3" fontSize="2xs" textTransform="uppercase" letterSpacing="wider" color="fg.muted">
        {title}
      </Heading>
      {children}
    </VStack>
  );
}

function Prescriptions({ tier }: { tier: TierEvaluation }) {
  return (
    <VStack as="ul" align="start" gap={0.5} listStyleType="none" m={0} p={0}>
      {tier.prescriptions.map((p, i) => (
        <chakra.li key={i} color={KIND_COLOR[prescriptionKind(p.tone)]} fontSize="sm">
          {p.text}
        </chakra.li>
      ))}
    </VStack>
  );
}

const FLAG_LABELS: [keyof GradingPolicyEvaluation["triageFlags"], string][] = [
  ["baseTopUnreachable", "Base top unreachable"],
  ["modifierDependent", "Modifier-dependent"],
  ["capped", "Capped"],
  ["modifierForfeited", "Bonus forfeited"],
  ["rescueAvailable", "Rescue eligible"],
  ["hasMissingClosed", "Missing / closed blank"]
];

function PolicyBreakdown({
  policy,
  evaluation
}: {
  policy: GradebookGradingPolicyV1;
  evaluation: GradingPolicyEvaluation;
}) {
  const definitions = new Map(policy.modifiers.map((m) => [m.id, m]));
  const target = evaluation.tiers.find((t) => t.isHeadline);
  const fallback = target
    ? evaluation.tiers.find((t) => t.index > target.index && t.status !== "unreachable")
    : undefined;
  const flags = FLAG_LABELS.filter(([key]) => evaluation.triageFlags[key]);
  return (
    <VStack align="stretch" gap={2}>
      <SimpleGrid columns={{ base: 1, md: 3 }} gap={2}>
        <MiniBox title="Headline">
          <HStack gap={2} flexWrap="wrap">
            <TonePill tone={gradeTone(policy, evaluation.headlineGrade)} size="md">
              {evaluation.headlineGrade}
            </TonePill>
            <Text fontSize="xs" color="fg.muted">
              base {evaluation.baseHeadlineGrade} · floor {evaluation.earnedGrade}
            </Text>
          </HStack>
          {flags.length > 0 && (
            <HStack gap={1} flexWrap="wrap">
              {flags.map(([key, label]) => (
                <TonePill key={key} tone={key === "rescueAvailable" ? "bonus" : "warning"} fontSize="2xs">
                  {label}
                </TonePill>
              ))}
            </HStack>
          )}
        </MiniBox>
        <MiniBox title="Modifiers">
          {evaluation.modifiers.length === 0 ? (
            <Text color="fg.muted">None</Text>
          ) : (
            evaluation.modifiers.map((m) => {
              const badge = modifierBadge(m, evaluation.projectionMode, definitions.get(m.id));
              return (
                <HStack key={m.id} justify="space-between" gap={2}>
                  <Text truncate title={m.label}>
                    {m.label}
                  </Text>
                  <TonePill tone={badge.tone}>{badge.label}</TonePill>
                </HStack>
              );
            })
          )}
        </MiniBox>
        <MiniBox title={target ? `Target: ${target.grade}` : "Target"}>
          {target ? (
            <>
              <TonePill tone={tierBadge(target, evaluation).tone} alignSelf="start">
                {tierBadge(target, evaluation).label}
              </TonePill>
              <Prescriptions tier={target} />
            </>
          ) : (
            <Text color="fg.error">No tier is reachable.</Text>
          )}
        </MiniBox>
      </SimpleGrid>
      {fallback && (
        <MiniBox title={`Next fallback: ${fallback.grade}`}>
          <Prescriptions tier={fallback} />
        </MiniBox>
      )}
      {evaluation.unknownSlugs.length > 0 && (
        <Text fontSize="xs" color="fg.warning">
          The policy names columns this gradebook does not have: {evaluation.unknownSlugs.join(", ")}
        </Text>
      )}
    </VStack>
  );
}

function AttentionItems({ studentId, columns }: { studentId: string; columns: GradebookColumn[] }) {
  const controller = useGradebookController();
  const { danger, warning, missing } = useMemo(() => {
    const out = { danger: [] as string[], warning: [] as string[], missing: [] as string[] };
    for (const c of columns) {
      const v = staffCellValue(controller, c.id, studentId);
      if (v?.is_missing || (c.is_locked && (v?.score ?? null) === null && !v?.is_excused)) {
        out.missing.push(c.name);
        continue;
      }
      const entry = resolveScaleEntry(scaleForColumn(c), v?.score ?? null);
      if (entry?.tone === "danger") out.danger.push(`${c.name}: ${entry.label}`);
      else if (entry?.tone === "warning") out.warning.push(`${c.name}: ${entry.label}`);
    }
    return out;
  }, [controller, columns, studentId]);
  const lists: [string, string[], "danger" | "warning"][] = [
    ["Unmet / danger", danger, "danger"],
    ["Follow-up / warning", warning, "warning"],
    ["Missing or closed blank", missing, "danger"]
  ];
  return (
    <SimpleGrid columns={{ base: 1, md: 3 }} gap={2}>
      {lists.map(([title, items, tone]) => (
        <MiniBox key={title} title={`${title} (${items.length})`}>
          {items.length === 0 ? (
            <Text color="fg.muted">None</Text>
          ) : (
            <VStack as="ul" align="start" gap={0.5} listStyleType="none" m={0} p={0}>
              {items.map((item) => (
                <chakra.li key={item} color={tone === "danger" ? "fg.error" : "fg.warning"}>
                  {item}
                </chakra.li>
              ))}
            </VStack>
          )}
        </MiniBox>
      ))}
    </SimpleGrid>
  );
}

/** The inspector's content for one student; exported for tests. */
export function StudentProgressPanel({
  studentId,
  triage,
  policy,
  columns
}: {
  studentId: string;
  triage: StudentTriage | undefined;
  policy: GradebookGradingPolicyV1 | null;
  columns: GradebookColumn[];
}) {
  return (
    <Tabs.Root defaultValue="progress" variant="line" lazyMount>
      <Tabs.List>
        <Tabs.Trigger value="progress">Progress</Tabs.Trigger>
        <Tabs.Trigger value="preview">Preview Student View</Tabs.Trigger>
      </Tabs.List>
      <Tabs.Content value="progress">
        <ReportBlock as="div">
          <VStack align="stretch" gap={3}>
            {policy && triage?.evaluation ? (
              <PolicyBreakdown policy={policy} evaluation={triage.evaluation} />
            ) : (
              <Text fontSize="sm" color="fg.muted">
                This gradebook has no grading policy. Add one with the Grading Policy button to see each student&apos;s
                ladder here.
              </Text>
            )}
            <Box>
              <Heading as="h3" size="xs" mb={1.5}>
                Items needing attention
              </Heading>
              <AttentionItems studentId={studentId} columns={columns} />
            </Box>
          </VStack>
        </ReportBlock>
      </Tabs.Content>
      <Tabs.Content value="preview">
        <Text fontSize="sm" color="fg.muted" mb={2}>
          What this student sees. What-If changes here are a simulation and save nothing. Students see only released
          columns and scores.
        </Text>
        <GradebookWhatIfProvider private_profile_id={studentId}>
          <WhatIf private_profile_id={studentId} whatIfEnabled={true} />
        </GradebookWhatIfProvider>
      </Tabs.Content>
    </Tabs.Root>
  );
}

/**
 * Opens when an instructor clicks a student's name: the student's ladder evaluation (headline,
 * base, floor, modifiers, what the target and the next grade down still need), the items that
 * need attention, and a preview of the student's own gradebook page.
 */
export function StudentProgressInspector({
  triage,
  policy,
  columns
}: {
  triage: Map<string, StudentTriage>;
  policy: GradebookGradingPolicyV1 | null;
  columns: GradebookColumn[];
}) {
  const { view, setView } = useStudentDetailView();
  return (
    <Dialog.Root
      open={!!view}
      onOpenChange={(details) => (!details.open ? setView(null) : undefined)}
      lazyMount
      size="xl"
      scrollBehavior="inside"
    >
      <Portal>
        <Dialog.Backdrop />
        <Dialog.Positioner>
          <Dialog.Content>
            <Dialog.Header>
              <Dialog.Title>{view && <PersonName uid={view} size="md" />}</Dialog.Title>
              <DialogCloseTrigger aria-label="Close" />
            </Dialog.Header>
            <Dialog.Body pb={4}>
              {view && (
                <StudentProgressPanel studentId={view} triage={triage.get(view)} policy={policy} columns={columns} />
              )}
            </Dialog.Body>
          </Dialog.Content>
        </Dialog.Positioner>
      </Portal>
    </Dialog.Root>
  );
}
