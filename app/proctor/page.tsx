import { requireProctorUser } from "@/lib/cbtf/proctorAccess";
import { Badge, Box, Card, Heading, Stack, Text, VStack } from "@chakra-ui/react";
import Link from "@/components/ui/link";
import { redirect } from "next/navigation";

export const dynamic = "force-dynamic";

export const metadata = { title: "Testing centers" };

/** One enabled center: straight to its desk. Several: a picker. A platform admin with none: setup link. */
export default async function ProctorIndexPage() {
  const { access } = await requireProctorUser("/proctor");
  const enabled = access.centers.filter((c) => c.center.enabled);
  if (enabled.length === 1 && access.centers.length === 1) redirect(`/proctor/${enabled[0].center.id}`);

  if (access.centers.length === 0) {
    return (
      <Card.Root maxW="xl" mx="auto" mt={8}>
        <Card.Body>
          <VStack align="start" gap={3}>
            <Heading size="md">No testing centers yet</Heading>
            <Text color="fg.muted">Create a testing center and assign proctors before using the check-in desk.</Text>
            <Link href="/admin/testing-centers">Manage testing centers</Link>
          </VStack>
        </Card.Body>
      </Card.Root>
    );
  }

  return (
    <VStack align="stretch" gap={4} maxW="3xl" mx="auto" mt={4}>
      <Heading size="lg">Choose a testing center</Heading>
      <Stack gap={3}>
        {access.centers.map(({ center, role }) => (
          <Link key={center.id} href={`/proctor/${center.id}`}>
            <Card.Root p={2} _hover={{ bg: "bg.subtle" }} w="full">
              <Card.Body>
                <Box display="flex" justifyContent="space-between" alignItems="center" gap={2} flexWrap="wrap">
                  <Box>
                    <Card.Title>{center.name}</Card.Title>
                    <Card.Description>
                      {center.slug} · {center.time_zone}
                    </Card.Description>
                  </Box>
                  <Box display="flex" gap={2}>
                    {!center.enabled && <Badge colorPalette="orange">Disabled</Badge>}
                    <Badge variant="subtle">
                      {role === "admin" ? "Platform admin" : role === "center_admin" ? "Center admin" : "Proctor"}
                    </Badge>
                  </Box>
                </Box>
              </Card.Body>
            </Card.Root>
          </Link>
        ))}
      </Stack>
    </VStack>
  );
}
