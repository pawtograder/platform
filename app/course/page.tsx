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
import { Badge, Box, Card, Flex, Heading, Stack, Text, VStack } from "@chakra-ui/react";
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

  // Enabled testing centers this user is assigned to staff. This reads the caller's own
  // testing_center_staff rows (indexed on user_id), not testing_centers: RLS there returns every
  // center to a platform admin, who would then lose the single-course redirect below. Platform
  // admins who are not staff reach /proctor from the admin dashboard.
  const { data: staffRows, error: proctorCentersError } = await supabase
    .from("testing_center_staff")
    .select("testing_center_id, testing_centers!inner(id, name, enabled)")
    .eq("user_id", effectiveUserId)
    .eq("disabled", false)
    .eq("testing_centers.enabled", true);
  if (proctorCentersError) {
    // eslint-disable-next-line no-console -- operational visibility; the course list still renders
    console.error("course picker: testing_center_staff fetch", proctorCentersError.code);
  }
  const proctorCenters = (staffRows ?? [])
    .map((r) => r.testing_centers)
    .filter((c): c is { id: number; name: string; enabled: boolean } => c !== null)
    .sort((x, y) => x.name.localeCompare(y.name));
  const hasProctorAccess = proctorCenters.length > 0;

  // Skip the single-course shortcut for proctors, who would otherwise never see the /proctor entry.
  if (sortedRoles?.length === 1 && !hasProctorAccess) {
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
          {hasProctorAccess && (
            <Box width="100%" maxW="5xl" pt={4}>
              <Link href="/proctor">
                <Card.Root
                  p="4"
                  borderColor="teal.emphasized"
                  borderWidth="1px"
                  _hover={{ bg: "bg.subtle", cursor: "pointer" }}
                  data-testid="cbtf-proctoring-entry"
                >
                  <Card.Body>
                    <Flex justify="space-between" align="center" gap={4} wrap="wrap">
                      <Box>
                        <Card.Title>CBTF Proctoring</Card.Title>
                        <Card.Description>
                          Open the testing center check-in desk
                          {proctorCenters.length === 1 ? ` for ${proctorCenters[0].name}` : ""}.
                        </Card.Description>
                      </Box>
                      <Badge colorPalette="teal" variant="subtle">
                        <Text>
                          {proctorCenters.length} testing center{proctorCenters.length === 1 ? "" : "s"}
                        </Text>
                      </Badge>
                    </Flex>
                  </Card.Body>
                </Card.Root>
              </Link>
            </Box>
          )}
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
