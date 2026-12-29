"use client";

import { useWorkspaceStatus } from "@/hooks/useWorkspaceStatus";
import {
  gitProviderLabel,
  inferWorkspaceLinkTarget,
  WORKSPACE_STEPS,
  WorkspaceClient,
  WorkspaceGitProvider,
  WorkspaceLinkTarget,
  WorkspaceState,
  workspaceStepLabel
} from "@/lib/workspaceStatus";
import { Alert, Box, Button, Heading, HStack, Icon, Link, Skeleton, Spinner, Text, VStack } from "@chakra-ui/react";
import { useCallback, useEffect, useRef, useState } from "react";
import { LuCheck, LuCircle, LuCodeXml, LuExternalLink, LuLink, LuRotateCcw, LuX } from "react-icons/lu";

type StepMark = "done" | "running" | "failed" | "pending";

type StepState = Extract<WorkspaceState, { status: "starting" | "ready" | "failed" }>;

function showsSteps(state: WorkspaceState): state is StepState {
  return state.status === "starting" || state.status === "ready" || state.status === "failed";
}

function stepMark(state: StepState, index: number): StepMark {
  if (state.status === "ready") return "done";
  const current = WORKSPACE_STEPS.findIndex((s) => s.id === state.step);
  if (index < current) return "done";
  if (index > current) return "pending";
  return state.status === "failed" ? "failed" : "running";
}

function StepList({ state }: { state: StepState }) {
  return (
    // role="list" keeps list semantics in Safari/VoiceOver, which drops them for `list-style: none`.
    <VStack as="ol" role="list" align="stretch" gap={1} listStyleType="none" m={0} p={0}>
      {WORKSPACE_STEPS.map((step, index) => {
        const mark = stepMark(state, index);
        return (
          <HStack as="li" key={step.id} gap={2} data-step={step.id} data-mark={mark}>
            {mark === "running" ? (
              <Spinner size="xs" />
            ) : (
              <Icon
                as={mark === "done" ? LuCheck : mark === "failed" ? LuX : LuCircle}
                aria-hidden
                color={mark === "done" ? "fg.success" : mark === "failed" ? "fg.error" : "fg.subtle"}
                boxSize={3.5}
              />
            )}
            <Text fontSize="sm" color={mark === "pending" ? "fg.muted" : undefined}>
              {step.label}
              <Text as="span" srOnly>
                {mark === "done"
                  ? " (done)"
                  : mark === "running"
                    ? " (in progress)"
                    : mark === "failed"
                      ? " (failed)"
                      : ""}
              </Text>
            </Text>
          </HStack>
        );
      })}
    </VStack>
  );
}

function linkTargetFor(state: Extract<WorkspaceState, { status: "needs_linking" }>): WorkspaceLinkTarget {
  return inferWorkspaceLinkTarget(state.url, state.linkTarget);
}

function statusText(state: WorkspaceState, providerLabel: string): string {
  switch (state.status) {
    case "not_started":
      return "Your workspace is not running.";
    case "starting":
      return state.restarting
        ? "Restarting your workspace…"
        : `Starting your workspace: ${workspaceStepLabel(state.step)}…`;
    case "ready":
      return "Your workspace is ready.";
    case "failed":
      return `Workspace not ready: ${workspaceStepLabel(state.step)} failed.`;
    case "needs_linking":
      return linkTargetFor(state) === "coder"
        ? "Sign in to Coder with Pawtograder to open your workspace."
        : `Link your ${providerLabel} account to open your workspace.`;
    case "needs_github_link":
      return "Link your GitHub account to open your workspace.";
    case "needs_org_invite":
      return "Accept the course's GitHub organization invitation to open your workspace.";
    case "unavailable":
      return state.message;
    case "account_conflict":
      return "Your workspace can't be opened.";
  }
}

/**
 * The student's Coder workspace for one assignment: open it, watch it start step by step, and only
 * get the editor link once every step has passed.
 */
export function WorkspaceStatus({
  assignmentId,
  client,
  gitProvider = "forgejo"
}: {
  assignmentId: number;
  client: WorkspaceClient;
  /** The assignment's Git host: names the account Coder asks the student to link. */
  gitProvider?: WorkspaceGitProvider;
}) {
  const providerLabel = gitProviderLabel(gitProvider);
  const { state, error, pending, open, reload } = useWorkspaceStatus(client, assignmentId);
  const [linkRecheckNotice, setLinkRecheckNotice] = useState<string | null>(null);
  const cardRef = useRef<HTMLDivElement>(null);
  const statusRef = useRef<HTMLParagraphElement>(null);
  const errorRef = useRef<HTMLParagraphElement>(null);

  // Each state renders a different button, so the one the student pressed unmounts. If that button
  // had focus, move it to the status line before the request starts, so the next Tab reaches the
  // new button or link instead of the page header. When the reply lands, put focus back only if it
  // was lost (it's on <body>), so a student who tabbed elsewhere while waiting stays there. The
  // ready link is never focused on its own, because that change comes from a poll, not the student.
  const restoreFocus = useRef(false);
  const runAndKeepFocus = useCallback((action: () => Promise<unknown>) => {
    const card = cardRef.current;
    if (card && card.contains(document.activeElement)) {
      // Before the first status loads there is no status line, only the error.
      (statusRef.current ?? errorRef.current)?.focus();
      restoreFocus.current = true;
    }
    void action();
  }, []);
  useEffect(() => {
    if (pending || !restoreFocus.current) return;
    restoreFocus.current = false;
    if (!document.activeElement || document.activeElement === document.body) {
      (statusRef.current ?? errorRef.current)?.focus();
    }
  }, [pending, state, error]);

  useEffect(() => {
    if (state?.status !== "needs_linking") {
      setLinkRecheckNotice(null);
    }
  }, [state?.status]);

  const recheckLink = useCallback(async () => {
    if (state?.status !== "needs_linking") return;
    const prevTarget = linkTargetFor(state);
    setLinkRecheckNotice(null);
    const next = await open();
    if (next?.status === "needs_linking") {
      const nextTarget = linkTargetFor(next);
      if (nextTarget === prevTarget) {
        setLinkRecheckNotice(
          nextTarget === "coder"
            ? 'You haven\'t finished signing in to Coder yet. Click "Sign in to Coder" above, complete sign-in in the new tab, then try again.'
            : `Your ${providerLabel} account still isn't linked in Coder. Click "Link ${providerLabel} account" above, complete linking in the new tab, then try again.`
        );
      }
    }
  }, [open, providerLabel, state]);

  const linkTarget = state?.status === "needs_linking" ? linkTargetFor(state) : null;

  // A ready workspace whose last check failed (say, on coming back to the tab after an idle stop)
  // may be gone, so its editor link is hidden until a fresh answer comes back.
  const unconfirmed = state?.status === "ready" && error !== null;

  return (
    <Box ref={cardRef} borderWidth={1} borderColor="bg.emphasized" borderRadius={4} p={4} bg="bg.subtle" maxW="4xl">
      <VStack align="stretch" gap={3}>
        <HStack justify="space-between" align="center" wrap="wrap" gap={2}>
          <Heading size="md">Your workspace</Heading>
          {state?.status !== "account_conflict" && (
            <Link
              href="https://docs.pawtograder.com/students/assignments/cloud-workspaces"
              target="_blank"
              rel="noopener noreferrer"
              fontSize="xs"
              color="fg.muted"
              variant="underline"
            >
              Cloud workspaces guide
              <Icon as={LuExternalLink} boxSize={3} aria-hidden />
            </Link>
          )}
        </HStack>
        {!state ? (
          error ? (
            <HStack>
              <Button
                size="sm"
                colorPalette="blue"
                variant="outline"
                loading={pending}
                onClick={() => runAndKeepFocus(reload)}
              >
                <LuRotateCcw />
                Try again
              </Button>
            </HStack>
          ) : (
            <Skeleton height="80px" />
          )
        ) : (
          <>
            <Text
              ref={statusRef}
              tabIndex={-1}
              fontSize="sm"
              role="status"
              aria-live="polite"
              data-testid="workspace-status"
            >
              {unconfirmed ? "Couldn't check that your workspace is still running." : statusText(state, providerLabel)}
              {"message" in state && (
                // The reason is in the Alert below, which is not a live region, so it is repeated
                // here for screen readers. Otherwise they hear what went wrong but not why.
                <Text as="span" srOnly>
                  {" "}
                  {state.message}
                </Text>
              )}
              {linkRecheckNotice && (
                <Text as="span" srOnly>
                  {" "}
                  {linkRecheckNotice}
                </Text>
              )}
            </Text>
            {showsSteps(state) && <StepList state={state} />}
            {state.status === "failed" && (
              <Alert.Root status="error">
                <Alert.Indicator />
                <Alert.Content>
                  <Alert.Title>{workspaceStepLabel(state.step)} failed</Alert.Title>
                  <Alert.Description>
                    {state.message} Try again, and if it keeps failing, ask your course staff for help.
                  </Alert.Description>
                </Alert.Content>
              </Alert.Root>
            )}
            {state.status === "needs_linking" && (
              <Alert.Root status="info">
                <Alert.Indicator />
                <Alert.Content>
                  <Alert.Title>One-time step</Alert.Title>
                  <Alert.Description>
                    {linkTarget === "coder"
                      ? state.message
                      : `${state.message} Coder needs it to clone your repository and push your work.`}
                  </Alert.Description>
                </Alert.Content>
              </Alert.Root>
            )}
            {state.status === "needs_linking" && linkRecheckNotice && (
              <Alert.Root status="warning" data-testid="workspace-link-recheck-notice">
                <Alert.Indicator />
                <Alert.Content>
                  <Alert.Title>
                    {linkTarget === "coder" ? "Sign-in not completed yet" : "Account not linked yet"}
                  </Alert.Title>
                  <Alert.Description>{linkRecheckNotice}</Alert.Description>
                </Alert.Content>
              </Alert.Root>
            )}
            {state.status === "needs_github_link" && (
              <Alert.Root status="info">
                <Alert.Indicator />
                <Alert.Content>
                  <Alert.Title>GitHub account required</Alert.Title>
                  <Alert.Description>{state.message}</Alert.Description>
                </Alert.Content>
              </Alert.Root>
            )}
            {state.status === "needs_org_invite" && (
              <Alert.Root status="info">
                <Alert.Indicator />
                <Alert.Content>
                  <Alert.Title>GitHub organization invitation pending</Alert.Title>
                  <Alert.Description>{state.message}</Alert.Description>
                </Alert.Content>
              </Alert.Root>
            )}
            {state.status === "account_conflict" && (
              <Alert.Root status="error">
                <Alert.Indicator />
                <Alert.Content>
                  <Alert.Title>Ask your course staff</Alert.Title>
                  <Alert.Description>{state.message}</Alert.Description>
                </Alert.Content>
              </Alert.Root>
            )}
            <HStack flexWrap="wrap">
              {state.status === "not_started" && (
                <Button size="sm" colorPalette="blue" loading={pending} onClick={() => runAndKeepFocus(open)}>
                  <LuCodeXml />
                  Open in Coder
                </Button>
              )}
              {state.status === "starting" && (
                <Button size="sm" colorPalette="blue" disabled>
                  <LuCodeXml />
                  Starting…
                </Button>
              )}
              {unconfirmed && (
                <Button
                  size="sm"
                  colorPalette="blue"
                  variant="outline"
                  loading={pending}
                  onClick={() => runAndKeepFocus(reload)}
                >
                  <LuRotateCcw />
                  Try again
                </Button>
              )}
              {state.status === "ready" && !unconfirmed && (
                <Button size="sm" colorPalette="green" asChild>
                  <a href={state.url} target="_blank" rel="noopener noreferrer">
                    <LuCodeXml />
                    Open in VS Code
                    <Text as="span" srOnly>
                      {" "}
                      (opens in a new tab)
                    </Text>
                  </a>
                </Button>
              )}
              {state.status === "needs_linking" && (
                // A link the student clicks, not a window opened after an await, so no popup
                // blocker gets in the way. The card checks again when the student comes back to
                // this tab.
                <Button size="sm" colorPalette="blue" asChild>
                  <a href={state.url} target="_blank" rel="noopener noreferrer">
                    <LuLink />
                    {linkTarget === "coder" ? "Sign in to Coder" : `Link ${providerLabel} account`}
                    <Text as="span" srOnly>
                      {" "}
                      (opens in a new tab)
                    </Text>
                  </a>
                </Button>
              )}
              {state.status === "needs_linking" && (
                <Button size="sm" variant="outline" loading={pending} onClick={() => runAndKeepFocus(recheckLink)}>
                  {linkTarget === "coder" ? "I've signed in" : "I've linked my account"}
                </Button>
              )}
              {(state.status === "needs_github_link" || state.status === "needs_org_invite") && (
                <Button
                  size="sm"
                  colorPalette="blue"
                  variant="outline"
                  loading={pending}
                  onClick={() => runAndKeepFocus(reload)}
                >
                  <LuRotateCcw />
                  Check again
                </Button>
              )}
              {state.status === "failed" && (
                <Button
                  size="sm"
                  colorPalette="blue"
                  variant="outline"
                  loading={pending}
                  onClick={() => runAndKeepFocus(open)}
                >
                  <LuRotateCcw />
                  Retry
                </Button>
              )}
              {state.status === "failed" && state.step === "clone" && state.url && !error && (
                <Button size="sm" variant="outline" asChild>
                  <a href={state.url} target="_blank" rel="noopener noreferrer">
                    <LuExternalLink />
                    Open workspace
                    <Text as="span" srOnly>
                      {" "}
                      (opens in a new tab)
                    </Text>
                  </a>
                </Button>
              )}
            </HStack>
          </>
        )}
        {error && (
          <Text ref={errorRef} tabIndex={-1} fontSize="sm" color="fg.error" role="alert">
            Could not reach your workspace: {error}
          </Text>
        )}
      </VStack>
    </Box>
  );
}
