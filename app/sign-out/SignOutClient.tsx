"use client";

import { signOutAction } from "@/app/actions";
import { FormMessage } from "@/components/form-message";
import { SubmitButton } from "@/components/ui/submit-button";
import { Container, Stack, Text } from "@chakra-ui/react";
import { useEffect, useRef } from "react";

export default function SignOutClient({ error }: { error?: string }) {
  const formRef = useRef<HTMLFormElement | null>(null);
  const startedRef = useRef(false);

  useEffect(() => {
    // Do not auto-submit in a loop after a failed sign-out; let the user retry explicitly.
    if (error || startedRef.current) return;
    startedRef.current = true;
    if (formRef.current && typeof formRef.current.requestSubmit === "function") {
      formRef.current.requestSubmit();
    } else {
      void signOutAction();
    }
  }, [error]);

  return (
    <Container maxW="md" py={{ base: "12", md: "24" }}>
      <Stack gap="4" align="center" textAlign="center">
        <Text as="h1" textStyle="xl" fontWeight="semibold">
          {error ? "Sign-out could not be completed" : "Signing out…"}
        </Text>
        <Text textStyle="sm" color="fg.muted">
          {error
            ? "Your Pawtograder session may still be active. Try signing out again."
            : "Finishing sign-out across Pawtograder and connected apps."}
        </Text>
        {error && <FormMessage message={{ error }} />}
        <form ref={formRef} action={signOutAction}>
          <SubmitButton variant="outline" pendingText="Signing out…">
            {error ? "Try signing out again" : "Sign out"}
          </SubmitButton>
        </form>
      </Stack>
    </Container>
  );
}
