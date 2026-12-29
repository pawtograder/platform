"use client";

import { ReportBlock } from "@/components/bugReport/ReportBlock";
import { GRADEBOOK_WARNING_COLOR, TonePill } from "@/components/gradebook/TonePill";
import { DialogCloseTrigger } from "@/components/ui/dialog";
import PersonName from "@/components/ui/person-name";
import { useCanShowGradeFor } from "@/hooks/useCourseController";
import { useGradebookController, useGradebookTopics, useStudentDetailView } from "@/hooks/useGradebook";
import { GradebookWhatIfProvider } from "@/hooks/useGradebookWhatIf";
import { usePolicyBindingNow } from "@/hooks/useStudentGradebookValues";
import {
  isColumnClosed,
  resolveScaleEntry,
  type GradebookGradingPolicyV1,
  type GradingPolicyEvaluation,
  type TierEvaluation
} from "@/lib/gradebookGradingPolicy";
import {
  gradeTone,
  modifierBadge,
  modifierSectionHeading,
  prescriptionKind,
  tierBadge,
  type StudentTriage
} from "@/lib/gradebookPolicyDisplay";
import type { GradebookColumn } from "@/utils/supabase/DatabaseTypes";
import { Box, chakra, Dialog, Heading, HStack, Portal, SimpleGrid, Tabs, Text, VStack } from "@chakra-ui/react";
import type { ReactNode } from "react";
import { useEffect, useMemo, useState } from "react";
import { WhatIf } from "../../gradebook/whatIf";
import {
  staffStudentValues,
  topicAttemptColumnSets,
  useStudentTriage,
  type GradebookScales
} from "./InstructorTriageBar";

const KIND_COLOR = {
  met: "fg.success",
  need: "fg",
  warn: GRADEBOOK_WARNING_COLOR,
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
  ["topUnreachable", "Cannot reach top grade"],
  ["hasIndeterminate", "Unclear tier"],
  ["bonusDependent", "Relies on bonus / rescue"],
  ["capped", "Capped"],
  ["bonusMissed", "Bonus missed"],
  ["rescueEligible", "Eligible for rescue"],
  ["hasMissingClosed", "Missing work"]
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
    ? evaluation.tiers.find((t) => t.index > target.index && t.status !== "unreachable" && t.status !== "indeterminate")
    : undefined;
  const topGrade = policy.tiers[0]?.grade;
  const flags = FLAG_LABELS.filter(([key]) => evaluation.triageFlags[key]).map(
    ([key, label]): [keyof GradingPolicyEvaluation["triageFlags"], string] => [
      key,
      key === "topUnreachable" && topGrade ? `Cannot reach ${topGrade}` : label
    ]
  );
  return (
    <VStack align="stretch" gap={2}>
      <SimpleGrid columns={{ base: 1, md: 3 }} gap={2}>
        <MiniBox title={evaluation.headlineIndeterminate ? "Confirmed reachable" : "Highest reachable"}>
          <HStack gap={2} flexWrap="wrap">
            <TonePill tone={gradeTone(policy, evaluation.headlineGrade)} size="md">
              {evaluation.headlineGrade}
            </TonePill>
            <Text fontSize="xs" color="fg.muted">
              {evaluation.headlineIndeterminate ? `${evaluation.indeterminateAboveHeadline.join(", ")} unclear · ` : ""}
              without bonuses {evaluation.baseHeadlineGrade} · earned so far {evaluation.earnedGrade}
            </Text>
          </HStack>
          {flags.length > 0 && (
            <HStack gap={1} flexWrap="wrap">
              {flags.map(([key, label]) => (
                <TonePill
                  key={key}
                  tone={key === "rescueEligible" ? "bonus" : key === "hasIndeterminate" ? "neutral" : "warning"}
                  fontSize="2xs"
                >
                  {label}
                </TonePill>
              ))}
            </HStack>
          )}
        </MiniBox>
        <MiniBox title={modifierSectionHeading(policy.modifiers)}>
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
            <Text color={evaluation.headlineIndeterminate ? "fg.muted" : "fg.error"}>
              {evaluation.headlineIndeterminate ? "No tier confirmed reachable." : "No tier is reachable."}
            </Text>
          )}
        </MiniBox>
      </SimpleGrid>
      {fallback && (
        <MiniBox title={`Next tier down: ${fallback.grade}`}>
          <Prescriptions tier={fallback} />
        </MiniBox>
      )}
      {evaluation.unknownSlugs.length > 0 && (
        <Text fontSize="xs" color={GRADEBOOK_WARNING_COLOR}>
          Required evidence is unavailable: {evaluation.unknownSlugs.join(", ")}
        </Text>
      )}
    </VStack>
  );
}

function AttentionItems({
  studentId,
  columns,
  scales,
  epoch
}: {
  studentId: string;
  columns: GradebookColumn[];
  scales: GradebookScales;
  epoch: number;
}) {
  const controller = useGradebookController();
  const topics = useGradebookTopics();
  const bindingNow = usePolicyBindingNow(null, true, columns);
  const { danger, warning, missing } = useMemo(() => {
    const out = { danger: [] as string[], warning: [] as string[], missing: [] as string[] };
    const values = staffStudentValues(controller, studentId);
    const { attemptColumnIds, supersededAttemptColumnIds } = topicAttemptColumnSets(columns, topics);
    const nowMs = bindingNow.getTime();
    for (const c of columns) {
      const v = values.get(c.id);
      if (v?.is_excused) continue;
      if (supersededAttemptColumnIds.has(c.id)) continue;
      const closedBlank = isColumnClosed(c, nowMs) && (v?.score ?? null) === null;
      if (v?.is_missing || (closedBlank && !c.optional_for_completeness && !attemptColumnIds.has(c.id))) {
        out.missing.push(c.name);
        continue;
      }
      const entry = resolveScaleEntry(scales.get(c.id), v?.score ?? null);
      if (entry?.tone === "danger") out.danger.push(`${c.name}: ${entry.label}`);
      else if (entry?.tone === "warning") out.warning.push(`${c.name}: ${entry.label}`);
    }
    return out;
    // The epoch tracks changes to the mutable gradebook controller.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [controller, columns, studentId, scales, epoch, topics, bindingNow]);
  const lists: [string, string[], "danger" | "warning"][] = [
    ["Unmet / needs work", danger, "danger"],
    ["Needs follow-up", warning, "warning"],
    ["Missing", missing, "danger"]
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
                <chakra.li key={item} color={tone === "danger" ? "fg.error" : GRADEBOOK_WARNING_COLOR}>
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
  columns,
  scales
}: {
  studentId: string;
  triage: StudentTriage | undefined;
  policy: GradebookGradingPolicyV1 | null;
  columns: GradebookColumn[];
  scales: GradebookScales;
}) {
  const canShow = useCanShowGradeFor(studentId);
  const controller = useGradebookController();
  const [epoch, setEpoch] = useState(0);
  useEffect(() => {
    if (!canShow) return;
    return controller.subscribeColumnsForStudent(studentId, () => setEpoch((value) => value + 1));
  }, [canShow, controller, studentId]);
  const studentIds = useMemo(() => [studentId], [studentId]);
  const individualTriage = useStudentTriage({
    controller,
    studentIds,
    columns,
    scales,
    policy,
    epoch,
    enabled: canShow && !!policy && !triage
  });
  if (!canShow) return <Text color="fg.muted">Grades are masked for this student.</Text>;
  const evaluation = triage?.evaluation ?? individualTriage.get(studentId)?.evaluation;
  return (
    <Tabs.Root defaultValue="progress" variant="line" lazyMount>
      <Tabs.List>
        <Tabs.Trigger value="progress">Progress</Tabs.Trigger>
        <Tabs.Trigger value="preview">Preview Student View</Tabs.Trigger>
      </Tabs.List>
      <Tabs.Content value="progress">
        <ReportBlock as="div">
          <VStack align="stretch" gap={3}>
            {policy && evaluation ? (
              <PolicyBreakdown policy={policy} evaluation={evaluation} />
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
              <AttentionItems studentId={studentId} columns={columns} scales={scales} epoch={epoch} />
            </Box>
          </VStack>
        </ReportBlock>
      </Tabs.Content>
      <Tabs.Content value="preview">
        <Text fontSize="sm" color="fg.muted" mb={2}>
          Simulate grade changes in the student layout using staff-visible scores. What-If changes here save nothing;
          students see this same layout with only their released columns and scores.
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
  columns,
  scales
}: {
  triage: Map<string, StudentTriage>;
  policy: GradebookGradingPolicyV1 | null;
  columns: GradebookColumn[];
  scales: GradebookScales;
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
                <StudentProgressPanel
                  key={view}
                  studentId={view}
                  triage={triage.get(view)}
                  policy={policy}
                  columns={columns}
                  scales={scales}
                />
              )}
            </Dialog.Body>
          </Dialog.Content>
        </Dialog.Positioner>
      </Portal>
    </Dialog.Root>
  );
}
