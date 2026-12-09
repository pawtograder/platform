"use client";

import { PopoverArrow, PopoverBody, PopoverContent, PopoverRoot, PopoverTrigger } from "@/components/ui/popover";
import { Box, Heading, HStack, IconButton, Switch, Text, VisuallyHidden } from "@chakra-ui/react";
import { FiInfo } from "react-icons/fi";
import type { CapabilityGroup } from "./capabilityCatalog";

/**
 * One switch per capability, grouped by app area and section, each with an "i" button that says
 * what it allows. Used on Roles & Capabilities and in the New role dialog.
 */
export function CapabilitySwitches({
  groups,
  roleName,
  idPrefix,
  isOn,
  isDisabled,
  onChange,
  inDialog = false
}: {
  groups: CapabilityGroup[];
  /** Names the role in each switch's accessible name. */
  roleName: string;
  /** Keeps the info text ids unique when two lists are on the page. */
  idPrefix: string;
  isOn: (capability: string) => boolean;
  isDisabled?: (capability: string) => boolean;
  onChange: (capability: string, turnOn: boolean) => void;
  /** In a dialog the info popover renders inside it, so the dialog's focus trap can reach it. */
  inDialog?: boolean;
}) {
  return (
    <>
      {groups.map((group) => (
        <Box as="section" aria-label={group.area} key={group.area} borderWidth="1px" borderRadius="md" p={4}>
          <Heading as="h3" size="md" mb={4}>
            {group.area}
          </Heading>
          {group.sections.map((section) => (
            <Box as="section" aria-label={section.name} key={section.name} mb={4}>
              <Heading as="h4" size="sm" mb={2}>
                {section.name}
              </Heading>
              {section.capabilities.map((capability) => {
                const infoId = `${idPrefix}-info-${capability.name}`;
                return (
                  <HStack
                    key={capability.name}
                    justify="space-between"
                    py={2}
                    borderBottomWidth="1px"
                    borderColor="border.muted"
                  >
                    <HStack>
                      <Text>{capability.label}</Text>
                      {/* A click-to-open toggletip, not a hover tooltip: it has to work on touch,
                          on click and from a screen reader. */}
                      <PopoverRoot
                        positioning={
                          inDialog
                            ? { placement: "top", strategy: "fixed", hideWhenDetached: true }
                            : { placement: "top" }
                        }
                      >
                        <PopoverTrigger asChild>
                          <IconButton size="2xs" variant="ghost" aria-label={`About ${capability.label}`}>
                            <FiInfo />
                          </IconButton>
                        </PopoverTrigger>
                        <PopoverContent maxW="sm" portalled={!inDialog}>
                          <PopoverArrow />
                          <PopoverBody>
                            <Text fontSize="sm">{capability.info}</Text>
                          </PopoverBody>
                        </PopoverContent>
                      </PopoverRoot>
                      <VisuallyHidden id={infoId}>{capability.info}</VisuallyHidden>
                    </HStack>
                    <Switch.Root
                      checked={isOn(capability.name)}
                      disabled={isDisabled?.(capability.name)}
                      onCheckedChange={(details) => onChange(capability.name, details.checked)}
                    >
                      <Switch.HiddenInput
                        role="switch"
                        aria-label={`${roleName}: ${capability.label}`}
                        aria-describedby={infoId}
                      />
                      <Switch.Control>
                        <Switch.Thumb />
                      </Switch.Control>
                    </Switch.Root>
                  </HStack>
                );
              })}
            </Box>
          ))}
        </Box>
      ))}
    </>
  );
}
