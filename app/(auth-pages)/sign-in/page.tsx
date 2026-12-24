import { signInOrSignUpWithEmailAction, signInWithSSOAction } from "@/app/actions";
import { FormMessage, Message } from "@/components/form-message";
import { SubmitButton } from "@/components/ui/submit-button";
import AuthBrandHeader from "@/components/branding/auth-brand-header";
import SsoIcon from "@/components/branding/sso-icon";
import { Box, Container, HStack, Input, Link as ChakraLink, Separator, Stack, Text } from "@chakra-ui/react";
import { isSignupsEnabled } from "@/lib/features";
import { getBranding } from "@/lib/branding";
import { safeRedirectPath } from "@/lib/redirectPath";
import {
  CODER_MANUAL_SIGNOUT_QUERY_PARAM,
  CODER_REVOCATION_FAILED_QUERY_PARAM,
  FORGEJO_MANUAL_SIGNOUT_QUERY_PARAM,
  getSsoSignOutConfig
} from "@/lib/ssoSignOut";

export async function generateMetadata() {
  return {
    title: `Sign in · ${getBranding().name}`
  };
}

type SearchParams = Message & {
  email?: string;
  code?: string;
  redirect?: string;
  sso_coder_signout?: string;
  sso_coder_revoke_failed?: string;
  sso_forgejo_signout?: string;
};
export default async function Login(props: { searchParams: Promise<SearchParams> }) {
  const {
    email,
    redirect: redirectParam,
    [CODER_MANUAL_SIGNOUT_QUERY_PARAM]: coderSignOutHint,
    [CODER_REVOCATION_FAILED_QUERY_PARAM]: coderRevokeFailedHint,
    [FORGEJO_MANUAL_SIGNOUT_QUERY_PARAM]: forgejoSignOutHint,
    ...message
  } = await props.searchParams;
  const redirectSafe = safeRedirectPath(redirectParam);
  const enableSignup = isSignupsEnabled();
  const ssoProviders = getBranding().ssoProviders;
  const ssoSignOutConfig = getSsoSignOutConfig();
  const manualSignOutApps: Array<{ label: string; url: string }> = [];
  if (coderSignOutHint === "1" && ssoSignOutConfig.coderUrl) {
    manualSignOutApps.push({ label: "Coder workspaces", url: ssoSignOutConfig.coderUrl });
  }
  if (forgejoSignOutHint === "1" && ssoSignOutConfig.forgejoUrl) {
    manualSignOutApps.push({ label: "Forgejo", url: ssoSignOutConfig.forgejoUrl });
  }
  const showCoderRevokeFailedNotice = coderRevokeFailedHint === "1" && Boolean(ssoSignOutConfig.coderUrl);
  const showSignOutNotice = manualSignOutApps.length > 0 || showCoderRevokeFailedNotice;

  return (
    <Container maxW="md" py={{ base: "12", md: "24" }}>
      <Stack gap="6">
        <AuthBrandHeader />

        {showSignOutNotice && (
          <Box
            p="3"
            borderRadius="md"
            borderWidth="1px"
            borderColor="border.emphasized"
            bg="bg.subtle"
            textStyle="sm"
            role="status"
          >
            <Stack gap="2">
              {manualSignOutApps.length > 0 && (
                <Text>
                  On a shared computer, also sign out of{" "}
                  {manualSignOutApps.map((app, index) => (
                    <span key={app.label}>
                      {index > 0 && " and "}
                      <ChakraLink href={app.url} target="_blank" rel="noopener noreferrer" textDecoration="underline">
                        {app.label}
                      </ChakraLink>
                    </span>
                  ))}{" "}
                  before leaving.
                </Text>
              )}
              {showCoderRevokeFailedNotice && (
                <Text>
                  Coder could not be reached to confirm server-side session revocation during sign-out. Close any open
                  Coder workspace tabs before leaving a shared computer.
                </Text>
              )}
            </Stack>
          </Box>
        )}

        {ssoProviders.length > 0 && (
          <>
            <Stack gap="3" colorPalette="gray">
              {ssoProviders.map((sso, index) => (
                <form key={`${sso.provider}-${index}`} action={signInWithSSOAction}>
                  {redirectSafe && <input type="hidden" name="redirect" value={redirectSafe} />}
                  <input type="hidden" name="sso_index" value={index} />
                  <SubmitButton
                    variant="outline"
                    width="100%"
                    // SSO labels are deployment-configurable and the default one
                    // ("Continue with Microsoft (Northeastern Login)") is 297px
                    // of nowrap text, which pushed the page past 320px. Let a
                    // long label wrap and the button grow with it (WCAG 1.4.10).
                    whiteSpace="normal"
                    height="auto"
                    minH="10"
                    py="2"
                    aria-label={sso.label}
                    pendingText={
                      <>
                        <SsoIcon name={sso.icon} />
                        Connecting…
                      </>
                    }
                  >
                    <SsoIcon name={sso.icon} />
                    {sso.label}
                  </SubmitButton>
                </form>
              ))}
            </Stack>

            <HStack gap="6" w="100%">
              <Separator flex="1" />
              <Text flexShrink="0" textStyle="sm" color="fg.muted">
                or
              </Text>
              <Separator flex="1" />
            </HStack>
          </>
        )}

        <Stack gap="4">
          <form action={signInOrSignUpWithEmailAction}>
            <FormMessage message={message} />
            <Box>
              <Input name="email" placeholder="name@company.com" aria-label="Sign in email" defaultValue={email} />
              <Input name="password" placeholder="password" type="password" aria-label="Sign in password" />
            </Box>
            {redirectSafe && <input type="hidden" name="redirect" value={redirectSafe} />}
            <Box mt="4">
              <SubmitButton name="action" value="signin" width="100%" pendingText="Signing in…">
                Sign in with email
              </SubmitButton>
            </Box>
            <HStack gap="4" w="100%" mt="4">
              {enableSignup && (
                <SubmitButton variant="outline" name="action" value="signup" flex="1" pendingText="Creating account…">
                  Sign up
                </SubmitButton>
              )}
              <SubmitButton
                variant="outline"
                name="action"
                value="reset-password"
                flex="1"
                pendingText="Sending reset…"
              >
                Forgot password
              </SubmitButton>
            </HStack>
          </form>
        </Stack>
      </Stack>
    </Container>
  );
}
