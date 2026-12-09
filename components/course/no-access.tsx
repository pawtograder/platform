"use client";

import { Button } from "@/components/ui/button";
import { Heading, Icon, Text, VStack } from "@chakra-ui/react";
import NextLink from "next/link";
import { useId } from "react";
import { FiLock } from "react-icons/fi";

/**
 * Shown in place of a page the viewer's role can't use, such as a bookmark saved before their role
 * changed. It replaces the page rather than redirecting, so they know why they can't see it.
 */
export function NoAccessPage({ href, linkLabel }: { href: string; linkLabel: string }) {
  // The assignment layout renders its page twice (desktop and mobile), so each copy needs its own id.
  const headingId = useId();
  return (
    <VStack as="section" aria-labelledby={headingId} gap={3} py={12} px={4} textAlign="center">
      <Icon as={FiLock} boxSize={8} color="fg.muted" aria-hidden="true" />
      <Heading as="h1" size="md" id={headingId}>
        You do not have access to this page
      </Heading>
      <Text color="fg.muted">Contact your instructor if you need access.</Text>
      <Button asChild colorPalette="green">
        <NextLink href={href}>{linkLabel}</NextLink>
      </Button>
    </VStack>
  );
}
