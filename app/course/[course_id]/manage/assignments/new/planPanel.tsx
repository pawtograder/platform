"use client";
import type { AssignmentPlan } from "@/lib/assignmentFormPlan";
import { Box, Heading, HStack, Icon, Text, VStack } from "@chakra-ui/react";
import type { ReactNode } from "react";
import { FiCircle, FiSlash } from "react-icons/fi";

/** Card beside the form. Stays in view on wide screens and follows the form on narrow ones. */
export function SidePanel({ children, footer }: { children: ReactNode; footer: ReactNode }) {
  return (
    <Box
      as="aside"
      aria-label="Summary"
      borderWidth="1px"
      borderColor="border"
      bg="bg.panel"
      position={{ base: "static", xl: "sticky" }}
      top={4}
      maxH={{ base: "none", xl: "calc(100vh - 2rem)" }}
      overflowY={{ base: "visible", xl: "auto" }}
    >
      {children}
      <VStack align="stretch" gap={2} p={5} borderTopWidth="1px" borderColor="border">
        {footer}
      </VStack>
    </Box>
  );
}

function PlanList({ title, items, icon }: { title: string; items: string[]; icon: typeof FiCircle }) {
  if (items.length === 0) return null;
  return (
    <Box p={5} borderTopWidth="1px" borderColor="border">
      <Heading as="h4" fontSize="sm" fontWeight="semibold" mb={2.5}>
        {title}
      </Heading>
      <VStack as="ul" align="stretch" gap={2} listStyleType="none">
        {items.map((item) => (
          <HStack as="li" key={item} align="flex-start" gap={2.5}>
            <Icon as={icon} boxSize={3.5} mt="3px" color="fg.muted" aria-hidden="true" />
            <Text fontSize="sm">{item}</Text>
          </HStack>
        ))}
      </VStack>
    </Box>
  );
}

/** What saving this form does, and when the rest follows. */
export function AssignmentPlanSummary({ plan }: { plan: AssignmentPlan }) {
  return (
    <>
      <Box p={5}>
        <Heading as="h3" fontSize="md" fontWeight="semibold" mb={3}>
          What will happen
        </Heading>
        <VStack as="ol" align="stretch" gap={0} listStyleType="none" data-testid="assignment-plan">
          {plan.steps.map((step, i) => (
            <HStack as="li" key={step.id} align="stretch" gap={3}>
              <VStack gap={1} pt="6px" aria-hidden="true">
                <Box boxSize="9px" borderRadius="full" bg="fg" flexShrink={0} />
                {i < plan.steps.length - 1 && <Box w="1px" flex="1" bg="border.emphasized" />}
              </VStack>
              <Box pb={i < plan.steps.length - 1 ? 4 : 0} minW={0}>
                <Text fontSize="sm" fontWeight="semibold">
                  {step.when}
                </Text>
                {step.items.map((item) => (
                  <Text key={item} fontSize="sm" color="fg.muted" overflowWrap="anywhere">
                    {item}
                  </Text>
                ))}
              </Box>
            </HStack>
          ))}
        </VStack>
      </Box>
      <PlanList title="Before release, you'll need to" items={plan.todo} icon={FiCircle} />
      <PlanList title="What won't happen" items={plan.notIncluded} icon={FiSlash} />
    </>
  );
}
