"use client";

import { Box, Flex, HStack, Link, NativeSelect, Text } from "@chakra-ui/react";
import NextLink from "next/link";
import { useParams, usePathname, useRouter } from "next/navigation";

export type ProctorNavCenter = { id: number; name: string; enabled: boolean; canManage: boolean };

/** One compact row: center switcher, desk/audit/settings links, back to courses. */
export function ProctorNav({ centers, isPlatformAdmin }: { centers: ProctorNavCenter[]; isPlatformAdmin: boolean }) {
  const params = useParams<{ center_id?: string }>();
  const pathname = usePathname();
  const router = useRouter();
  const currentId = params?.center_id ? Number(params.center_id) : null;
  const current = centers.find((c) => c.id === currentId) ?? null;
  const section = pathname?.endsWith("/audit") ? "audit" : pathname?.endsWith("/settings") ? "settings" : "desk";

  const navLink = (href: string, label: string, active: boolean) => (
    <Link
      asChild
      px={2}
      py={1}
      rounded="md"
      fontSize="sm"
      fontWeight={active ? "semibold" : "medium"}
      color={active ? "fg" : "blue.fg"}
      bg={active ? "bg.emphasized" : undefined}
      aria-current={active ? "page" : undefined}
    >
      <NextLink href={href}>{label}</NextLink>
    </Link>
  );

  return (
    <Box as="header" bg="bg" borderBottomWidth="1px" borderColor="border.muted" px={{ base: 2, md: 4 }} py={2}>
      <Flex align="center" justify="space-between" gap={2} wrap="wrap">
        <HStack gap={2} minW={0} wrap="wrap">
          <Text fontWeight="bold" fontSize="sm" whiteSpace="nowrap">
            CBTF Check-In
          </Text>
          {centers.length > 1 ? (
            <NativeSelect.Root size="xs" width="auto">
              <NativeSelect.Field
                aria-label="Testing center"
                value={current ? String(current.id) : ""}
                onChange={(e) => {
                  const id = e.target.value;
                  if (!id) return router.push("/proctor");
                  const suffix = section === "desk" ? "" : `/${section}`;
                  const target = centers.find((c) => String(c.id) === id);
                  router.push(`/proctor/${id}${section === "settings" && !target?.canManage ? "" : suffix}`);
                }}
              >
                <option value="">Choose a center…</option>
                {centers.map((c) => (
                  <option key={c.id} value={c.id}>
                    {c.name}
                    {c.enabled ? "" : " (disabled)"}
                  </option>
                ))}
              </NativeSelect.Field>
              <NativeSelect.Indicator />
            </NativeSelect.Root>
          ) : current ? (
            <Text fontSize="sm" color="fg.muted" truncate>
              {current.name}
            </Text>
          ) : null}
        </HStack>
        <HStack as="nav" aria-label="Proctor navigation" gap={1} wrap="wrap">
          {current && (
            <>
              {navLink(`/proctor/${current.id}`, "Check-In Desk", section === "desk")}
              {navLink(`/proctor/${current.id}/audit`, "Audit", section === "audit")}
              {current.canManage && navLink(`/proctor/${current.id}/settings`, "Settings", section === "settings")}
            </>
          )}
          {isPlatformAdmin && navLink("/admin/testing-centers", "Admin", false)}
          <Link asChild px={2} py={1} fontSize="sm" color="fg.muted">
            <NextLink href="/course">Back to Courses</NextLink>
          </Link>
        </HStack>
      </Flex>
    </Box>
  );
}
