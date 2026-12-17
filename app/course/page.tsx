export const dynamic = "force-dynamic";

import { getBranding } from "@/lib/branding";

export async function generateMetadata() {
  return {
    title: `Your courses · ${getBranding().name}`
  };
}

import Link from "@/components/ui/link";
import { SubmitButton } from "@/components/ui/submit-button";
import { termToTermText } from "@/components/ui/semesterText";
import { fetchUserCoursesWithClasses } from "@/lib/ssr-platform-data";
import { createClient } from "@/utils/supabase/server";
import { Box, Card, Flex, Heading, Stack, VStack } from "@chakra-ui/react";
import { redirect } from "next/navigation";
import { signOutAction } from "../actions";

export default async function ProtectedPage() {
  const supabase = await createClient();
  const branding = getBranding();

  const claims = await supabase.auth.getClaims();

  if (!claims.data?.claims) {
    return redirect("/sign-in?redirect=/course");
  }

  // Prefer the VERIFIED claim over the header. `X-User-ID` is middleware-injected from this same
  // claim on the happy path, so it is redundant here — but preferring it meant any path that
  // failed to strip an inbound header could override a verified identity.
  const userId = claims.data.claims.sub;
  const effectiveUserId = userId;
  const { data: roleRows, error: rolesError } = await fetchUserCoursesWithClasses(supabase, effectiveUserId);
  if (rolesError) {
    // eslint-disable-next-line no-console -- operational visibility when cache layer fails
    console.error("course picker: user_roles fetch", rolesError);
    throw new Error(`Failed to load your courses: ${rolesError}`);
  }

  const sortedRoles = roleRows?.sort((a, b) => {
    if (!a.classes.term || !b.classes.term) {
      return 0;
    }
    return b.classes.term - a.classes.term;
  });

  if (sortedRoles?.length === 1) {
    return redirect(`/course/${sortedRoles[0].classes.id}`);
  }
  return (
    <VStack>
      <Box
        as="header"
        width="100%"
        px={{ base: 4, md: 4 }}
        bg="bg.subtle"
        borderBottomWidth="1px"
        borderBottomColor="border.emphasized"
      >
        <Flex width="100%" height="20" alignItems="center" justifyContent={{ base: "space-between" }}>
          <Box fontSize="2xl" fontWeight="bold" color="colorPalette.fg">
            {branding.name}
          </Box>
          <form action={signOutAction}>
            <SubmitButton pendingText="Signing out…">Sign out</SubmitButton>
          </form>
        </Flex>
      </Box>
      <Box as="main" id="main-content" tabIndex={-1} width="100%" px={{ base: 4, md: 4 }}>
        <VStack>
          <Heading size="xl">Your courses</Heading>
          <Flex>
            <Stack gap="4" direction="row" wrap="wrap">
              {(sortedRoles ?? []).map((role) => (
                <Link key={role.classes.id} href={`/course/${role.classes.id}`}>
                  <Card.Root key={role.classes.id} p="4" w="300px" _hover={{ bg: "bg.subtle", cursor: "pointer" }}>
                    <Card.Body>
                      <Card.Title>
                        {role.classes.name}, {termToTermText(role.classes.term ?? 0)}
                      </Card.Title>
                      <Card.Description>{role.classes.course_title ?? role.classes.name}</Card.Description>
                    </Card.Body>
                  </Card.Root>
                </Link>
              ))}
            </Stack>
          </Flex>
        </VStack>
      </Box>
    </VStack>
  );
}
