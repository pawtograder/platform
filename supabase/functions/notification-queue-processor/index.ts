import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { createClient, SupabaseClient } from "jsr:@supabase/supabase-js@2";
import type { Database } from "../_shared/SupabaseTypes.d.ts";
import { emailTemplates } from "./emailTemplates.ts";
import {
  allowedDigestPairs,
  decisionFailureKind,
  digestDecisionPairs,
  filterDigestItems,
  isHelpRequestEmailExpired
} from "./helpRequestDigestFilter.ts";
import { classifyArchiveResult, type ArchiveOutcome } from "./queueArchive.ts";
import type { DiscussionThreadNotification, Notification, NotificationEnvelope } from "../_shared/FunctionTypes.d.ts";
import nodemailer from "npm:nodemailer";
import * as Sentry from "npm:@sentry/deno@10.10.0";
import { beginWorkerRun } from "../_shared/workerRun.ts";
import { normalizeEventFingerprint } from "../_shared/SentryFingerprint.ts";
import { sentryIdentity } from "../_shared/SentryContext.ts";
import { resolveEmailTransport, type EmailTransportDecision } from "../_shared/emailTransportConfig.ts";
import { serveWithSentryFlush, waitUntilWithSentryFlush } from "../_shared/SentryInit.ts";
import { REQUEST_SCOPED_AUTH_OPTIONS } from "../_shared/requestScopedAuthOptions.ts";

// Declare EdgeRuntime for type safety
declare const EdgeRuntime: {
  waitUntil(promise: Promise<unknown>): void;
};

if (Deno.env.get("SENTRY_DSN")) {
  Sentry.init({
    beforeSend: normalizeEventFingerprint,
    ...sentryIdentity(),
    dsn: Deno.env.get("SENTRY_DSN")!,
    debug: Deno.env.get("SENTRY_DEBUG") === "true",
    sendDefaultPii: true,
    integrations: [],
    tracesSampleRate: 0,
    ignoreErrors: ["Deno.core.runMicrotasks() is not supported in this environment"]
  });
}

// Guard to prevent multiple concurrent batch handlers per runtime instance
let started = false;

// Resolved once per isolate, not once per email. `envFrom` is one-shot, so the SMTP environment
// cannot change under a running pod — re-reading ~10 env vars and re-walking the decision tree for
// every recipient of a digest fan-out is pure waste.
let cachedEmailTransport: EmailTransportDecision | undefined;
function emailTransport(): EmailTransportDecision {
  cachedEmailTransport ??= resolveEmailTransport((key) => Deno.env.get(key));
  return cachedEmailTransport;
}

/**
 * Latch for the "SMTP_HOST unset and EMAIL_ENABLED unset" report, so a persistent missing Secret
 * reports once per isolate instead of once per 15-second poll. Isolate-scoped on purpose: a fresh
 * pod is a genuinely new occurrence and should report again, which is also what makes the signal
 * track replica restarts rather than uptime. Paired with the transport cache above — since
 * `envFrom` is one-shot, that verdict cannot change under a running pod either.
 */
let reportedMissingSmtpHost = false;

/**
 * Set once an archive has failed while email is explicitly disabled.
 *
 * The digest purge below deletes content permanently, so it must not run while any notification is
 * known to be un-archived. Returning early from the failure branch was not enough on its own: that
 * branch reports work-done, so `runBatchHandler` skips the idle sleep and calls `processBatch`
 * again immediately -- and on that pass the un-archived messages are invisible, because the read
 * that returned them already pushed `vt` an hour out. The batch therefore looks empty, no failure
 * is observed, and the purge ran anyway milliseconds later. The guard has to outlive the iteration
 * that set it.
 *
 * Isolate-scoped, like the SMTP report above, and deliberately never cleared: the messages stay
 * hidden behind their visibility timeout for an hour, so nothing this isolate can observe proves
 * the suppression completed. A fresh pod re-evaluates from scratch.
 */
let suppressionIncomplete = false;

/**
 * Local Inbucket is the one target where internal test addresses SHOULD receive mail.
 *
 * One derivation for every caller. `ignoreTLS` is set only for the Inbucket port, so this is the
 * same signal the old `SMTP_PORT === "54325"` checks used — except that `resolveEmailTransport`
 * TRIMS the value, so a Secret carrying a trailing newline no longer makes two code paths in this
 * file disagree about the same send.
 */
function isInbucketTransport(): boolean {
  const t = emailTransport();
  return t.kind === "ready" && t.ignoreTLS;
}

export type QueueMessage<T> = {
  msg_id: number;
  read_ct: number;
  vt: string;
  enqueued_at: string;
  message: T;
};
export type AssignmentGroupMemberNotification = NotificationEnvelope & {
  type: "assignment_group_member";
  action: "join" | "leave";
  added_by: string | null;
  profile_id: string;
  name: string;
  added_by_name?: string | null;
  assignment_id: number;
  assignment_name: string;
  assignment_group_name: string;
  assignment_group_id: number;
};

export type AssignmentGroupInvitationNotification = NotificationEnvelope & {
  type: "assignment_group_invitations";
  action: "create";
  inviter: string;
  invitee: string;
  inviter_name: string;
  assignment_id: number;
  assignment_name: string;
  assignment_group_name: string;
  assignment_group_id: number;
};

export type AssignmentGroupJoinRequestNotification = NotificationEnvelope & {
  type: "assignment_group_join_request";
  action: "create" | "update";
  status: "pending" | "approved" | "rejected" | "withdrawn";
  requestor: string;
  requestor_name: string;
  assignment_id: number;
  assignment_name: string;
  assignment_group_name: string;
  assignment_group_id: number;
  decision_maker?: string;
  decision_maker_name?: string;
};

export type EmailNotification = NotificationEnvelope & {
  type: "email";
  action: "create";
  subject: string;
  body: string;
  cc_emails: { emails: string[] };
  reply_to?: string;
};

export type CourseEnrollmentNotification = NotificationEnvelope & {
  type: "course_enrollment";
  action: "create";
  course_name: string;
  course_id: number;
  inviter_name: string;
  inviter_email: string;
};

export type RegradeRequestNotification = NotificationEnvelope & {
  type: "regrade_request";
  regrade_request_id: number;
  submission_id: number;
  assignment_id: number;
} & (
    | {
        action: "comment_challenged";
        opened_by: string;
        opened_by_name: string;
      }
    | {
        action: "status_change";
        old_status: string;
        new_status: string;
        updated_by: string;
        updated_by_name: string;
      }
    | {
        action: "escalated";
        old_status: string;
        new_status: string;
        escalated_by: string;
        escalated_by_name: string;
      }
    | {
        action: "new_comment";
        comment_author: string;
        comment_author_name: string;
        comment_id: number;
      }
  );

// Helper function to set up Sentry scope with notification context
function setupSentryScope(scope: Sentry.Scope, notification: QueueMessage<Notification>) {
  scope.setTag("notification_id", notification.message.id);
  scope.setTag("class_id", notification.message.class_id);
  scope.setTag("user_id", notification.message.user_id);
  scope.setContext("notification", {
    msg_id: notification.msg_id,
    notification_id: notification.message.id,
    class_id: notification.message.class_id,
    user_id: notification.message.user_id
  });
}

// Helper function to validate notification body
function validateNotificationBody(
  notification: QueueMessage<Notification>,
  scope: Sentry.Scope
): NotificationEnvelope | null {
  if (!notification.message.body) {
    const error = new Error(`No body found for notification ${notification.message.id}`);
    scope.setContext("error_details", { missing: "notification.message.body" });
    Sentry.captureException(error, scope);
    console.error(`No body found for notification ${notification.message.id}`);
    return null;
  }
  return notification.message.body as NotificationEnvelope;
}

// Helper function to extract CC emails from notification body
function extractCCEmails(body: NotificationEnvelope): string[] {
  const cc_emails: string[] = [];
  if ("cc_emails" in body) {
    const data = body.cc_emails as { emails: string[] };
    data.emails.forEach((email) => cc_emails.push(email));
  }
  return cc_emails;
}

// Helper function to get and validate email template
function getEmailTemplate(body: NotificationEnvelope, scope: Sentry.Scope): { subject: string; body: string } | null {
  let emailTemplate = emailTemplates[body.type as keyof typeof emailTemplates];
  if (!emailTemplate) {
    const error = new Error(`No email template found for notification type ${body.type}`);
    scope.setContext("error_details", { missing_template_type: body.type });
    Sentry.captureException(error, scope);
    console.error(`No email template found for notification type ${body.type}`);
    return null;
  }

  const action = "action" in body ? (body as { action?: unknown }).action : undefined;
  if (action) {
    emailTemplate = emailTemplate[action as keyof typeof emailTemplate];
  } else if (body.type === "discussion_thread") {
    // Default to "reply" for backward compatibility with old notifications
    emailTemplate = emailTemplate["reply" as keyof typeof emailTemplate];
  }

  if (emailTemplate == null || typeof emailTemplate !== "object") {
    const error = new Error(
      `No email template found for type=${body.type} action=${action == null ? "(none)" : String(action)}`
    );
    scope.setContext("error_details", {
      missing_template_for_type: body.type,
      missing_template_for_action: action ?? null
    });
    Sentry.captureException(error, scope);
    console.error(`No email template found for type=${body.type} action=${action == null ? "(none)" : String(action)}`);
    return null;
  }

  if (!("subject" in emailTemplate)) {
    const error = new Error(`No subject found for email template ${body.type}`);
    scope.setContext("error_details", { missing_subject_for_type: body.type });
    Sentry.captureException(error, scope);
    console.error(`No subject found for email template ${body.type}`);
    return null;
  }

  if (!("body" in emailTemplate)) {
    const error = new Error(`No body found for email template ${body.type}`);
    scope.setContext("error_details", { missing_body_for_type: body.type });
    Sentry.captureException(error, scope);
    console.error(`No body found for email template ${body.type}`);
    return null;
  }

  return {
    subject: emailTemplate.subject as string,
    body: emailTemplate.body as string
  };
}

// Helper function to build URLs for email templates
function buildEmailUrls(
  body: NotificationEnvelope,
  classId: number
): {
  course_url: string;
  assignment_url?: string;
  help_queue_url?: string;
  help_request_url?: string;
  thread_url?: string;
  regrade_request_url?: string;
} {
  const course_url = `https://${Deno.env.get("APP_URL")}/course/${classId}`;
  const urls: {
    course_url: string;
    assignment_url?: string;
    help_queue_url?: string;
    help_request_url?: string;
    thread_url?: string;
    regrade_request_url?: string;
  } = { course_url };

  if ("assignment_id" in body) {
    urls.assignment_url = `https://${Deno.env.get("APP_URL")}/course/${classId}/assignments/${body.assignment_id}`;
  }

  if ("help_queue_id" in body) {
    urls.help_queue_url = `https://${Deno.env.get("APP_URL")}/course/${classId}/office-hours/${(body as { help_queue_id: string }).help_queue_id}`;
  }

  if ("help_request_id" in body) {
    urls.help_request_url = `https://${Deno.env.get("APP_URL")}/course/${classId}/office-hours/request/${(body as { help_request_id: string }).help_request_id}`;
  }

  if ("root_thread_id" in body) {
    const d = body as DiscussionThreadNotification;
    const hash =
      d.type === "discussion_thread" &&
      d.action === "marked_duplicate" &&
      d.duplicate_thread_ordinal != null &&
      d.duplicate_thread_ordinal !== undefined
        ? `#post-${d.duplicate_thread_ordinal}`
        : "";
    urls.thread_url = `https://${Deno.env.get("APP_URL")}/course/${classId}/discussion/${body.root_thread_id}${hash}`;
  }

  if ("regrade_request_id" in body) {
    const regradeBody = body as RegradeRequestNotification;
    urls.regrade_request_url = `https://${Deno.env.get("APP_URL")}/course/${classId}/assignments/${regradeBody.assignment_id}/submissions/${regradeBody.submission_id}/files#regrade-request-${regradeBody.regrade_request_id}`;
  }

  return urls;
}

// Helper function to build discussion notification footer with unsubscribe links
function buildDiscussionFooter(body: DiscussionThreadNotification, classId: number, recipientUserId: string): string {
  const appUrl = Deno.env.get("APP_URL");
  const courseUrl = `https://${appUrl}/course/${classId}`;
  const threadUrl = `https://${appUrl}/course/${classId}/discussion/${body.root_thread_id}`;
  const settingsUrl = `https://${appUrl}/course/${classId}`; // UserMenu opens notification settings

  const reason = body.notification_reason || (body.action === "new_post" ? "topic_follow" : "thread_watch");

  let explanation = "";
  const unsubscribeLinks: string[] = [];

  if (reason === "topic_follow") {
    explanation =
      "You received this email because you're following this discussion topic. You'll be notified of new posts in this topic, but not replies to existing posts.";
    if (body.topic_id) {
      unsubscribeLinks.push(`Unfollow topic: https://${appUrl}/course/${classId}/unsubscribe/topic/${body.topic_id}`);
    } else {
      // Fallback if topic_id is missing
      unsubscribeLinks.push(`Manage topic follows: ${courseUrl}/discussion`);
    }
  } else {
    explanation =
      "You received this email because you're following this discussion post. You'll be notified of all replies to this post.";
    unsubscribeLinks.push(
      `Unfollow post: https://${appUrl}/course/${classId}/unsubscribe/thread/${body.root_thread_id}`
    );
  }

  unsubscribeLinks.push(
    `Change notification settings: https://${appUrl}/course/${classId}?openNotificationSettings=true`
  );
  unsubscribeLinks.push(
    `Disable all discussion notifications: https://${appUrl}/course/${classId}?setDiscussionNotification=disabled`
  );

  return `\n\n---\n${explanation}\n\n${unsubscribeLinks.join("\n")}\n\nView post: ${threadUrl}`;
}

// Helper function to build final email content by replacing template variables
function buildEmailContent(
  template: { subject: string; body: string },
  body: NotificationEnvelope,
  courses: { name: string | null; slug: string | null; id: number }[],
  classId: number,
  userRoles: {
    user_id: string;
    class_section: string | null;
    lab_section_id: number | null;
    lab_section_name: string | null;
  }[],
  recipientUserId: string
): { subject: string; body: string } {
  let emailSubject = template.subject;
  let emailBody = template.body;

  // Replace basic template variables
  // For discussion_thread, ensure message_body has fallback for backwards compat
  const bodyForReplace = { ...body } as NotificationEnvelope & { message_body?: string };
  if (body.type === "discussion_thread") {
    const d = body as DiscussionThreadNotification;
    bodyForReplace.message_body = d.message_body ?? d.teaser ?? "";
  }
  const variables = Object.keys(bodyForReplace);
  if ("subject" in bodyForReplace) {
    emailSubject = emailSubject.replaceAll("{subject}", bodyForReplace["subject" as keyof NotificationEnvelope]);
  }
  if ("body" in bodyForReplace) {
    emailBody = emailBody.replaceAll("{body}", bodyForReplace["body" as keyof NotificationEnvelope]);
  }

  for (const variable of variables) {
    const val = bodyForReplace[variable as keyof NotificationEnvelope];
    const strVal = val != null ? String(val) : "";
    emailSubject = emailSubject.replaceAll(`{${variable}}`, strVal);
    emailBody = emailBody.replaceAll(`{${variable}}`, strVal);
  }

  // Replace course information
  const course = courses.find((course) => course.id === classId);
  if (course?.slug) {
    emailBody = emailBody.replaceAll("{course_slug}", course.slug);
    emailSubject = emailSubject.replaceAll("{course_slug}", course.slug);
  }
  if (course?.name) {
    emailBody = emailBody.replaceAll("{course_name}", course.name);
    emailSubject = emailSubject.replaceAll("{course_name}", course.name);
  }

  // Replace URLs
  const urls = buildEmailUrls(body, classId);
  for (const [urlKey, urlValue] of Object.entries(urls)) {
    if (urlValue) {
      emailBody = emailBody.replaceAll(`{${urlKey}}`, urlValue);
      emailSubject = emailSubject.replaceAll(`{${urlKey}}`, urlValue);
    }
  }

  // Replace user-specific template variables
  const userRole = userRoles.find((role) => role.user_id === recipientUserId);
  if (userRole) {
    if (userRole.class_section) {
      emailBody = emailBody.replaceAll("{class_section}", String(userRole.class_section || ""));
      emailSubject = emailSubject.replaceAll("{class_section}", String(userRole.class_section || ""));
    }
    if (userRole.lab_section_name) {
      emailBody = emailBody.replaceAll("{lab_section}", String(userRole.lab_section_name || ""));
      emailSubject = emailSubject.replaceAll("{lab_section}", String(userRole.lab_section_name || ""));
    }
  }

  // Build and add discussion footer for discussion_thread notifications
  if (body.type === "discussion_thread") {
    const discussionBody = body as DiscussionThreadNotification;
    const footer = buildDiscussionFooter(discussionBody, classId, recipientUserId);
    emailBody = emailBody.replaceAll("{notification_footer}", footer);
  } else {
    // Remove footer placeholder if not a discussion notification
    emailBody = emailBody.replaceAll("{notification_footer}", "");
  }

  return { subject: emailSubject, body: emailBody };
}

// Helper function to find valid recipient
// Note: This should only be called for active (non-disabled) users.
// Disabled users should be filtered out before calling this function.
// Returns null if recipient not found - caller should handle this gracefully.
function findRecipient(
  emails: { email: string | null; user_id: string }[],
  notification: QueueMessage<Notification>,
  scope: Sentry.Scope
): { email: string | null; user_id: string } | null {
  const recipient = emails.find((email) => email.user_id === notification.message.user_id);
  if (!recipient) {
    // This should be rare - user passed disabled check but isn't in emails array
    // Don't log here - let the caller decide how to handle (they have more context)
    return null;
  }
  return recipient;
}

// Helper function to check if email is internal test email
function isInternalTestEmail(email: string): boolean {
  return email.toLowerCase().endsWith("@pawtograder.net");
}

// Classify notifications to handle help request digests and discussion digests
function classifyNotification(
  body: NotificationEnvelope,
  userId: string,
  classId: number,
  notificationPreferences?: Map<string, { discussion_notification?: string }>
): "help_request_created" | "discussion_digest" | "skip" | "standard" {
  // Skip system notifications - they should not generate emails
  if (body.type === "system") {
    return "skip";
  }

  if (body.type === "help_request") {
    const action = (body as unknown as { action?: string }).action;
    if (action === "created") {
      // The recipient's help request preferences (per queue, #1015) are checked when the digest is
      // sent, through should_notify_help_request_creation_batch.
      return "help_request_created";
    }
    return "skip";
  }

  if (body.type === "discussion_thread") {
    const prefs = notificationPreferences?.get(`${userId}|${classId}`);
    const discussionPref = prefs?.discussion_notification || "immediate";
    if (discussionPref === "digest") {
      return "discussion_digest";
    }
    if (discussionPref === "disabled") {
      return "skip";
    }
    // immediate - process as standard
    return "standard";
  }

  if ("help_queue_id" in body || "help_request_id" in body) {
    return "skip";
  }
  return "standard";
}

// Helper function to actually send the email
async function sendEmailViaTransporter(
  transporter: nodemailer.Transporter,
  recipient: string,
  subject: string,
  body: string,
  ccEmails: string[],
  replyTo: string | undefined,
  scope: Sentry.Scope
): Promise<boolean> {
  try {
    console.log(`Sending email to ${recipient} with subject ${subject}`);
    // Resolved through the shared helper rather than read straight from the env, so the
    // SMTP_FROM -> SMTP_ADMIN_EMAIL fallback applies here too. Reading SMTP_FROM directly meant
    // mounting the chart's pawtograder-smtp Secret (which carries SMTP_ADMIN_EMAIL, not SMTP_FROM)
    // produced a literal `From: Pawtograder <undefined>` and every send failed at the MTA.
    //
    // Throws rather than falling back to an empty sender: processBatch has already proved the
    // config is ready before it built the transporter, so this cannot fire in practice — and if it
    // somehow did, `From: Pawtograder <>` is the same malformed header in a new costume.
    const resolved = emailTransport();
    if (resolved.kind !== "ready") {
      throw new Error(`Refusing to send: email transport is ${resolved.kind}`);
    }
    const defaultReplyTo = resolved.replyTo;
    await transporter.sendMail({
      from: "Pawtograder <" + resolved.from + ">",
      to: recipient,
      cc: ccEmails,
      replyTo: replyTo ?? defaultReplyTo,
      subject: subject,
      text: body
    });
    return true;
  } catch (error) {
    // No recipient address: Sentry events never carry a person's email. The caller's scope
    // already identifies the recipient by user ID.
    scope.setContext("smtp_error", {
      error_message: error instanceof Error ? error.message : String(error),
      smtp_host: Deno.env.get("SMTP_HOST"),
      smtp_port: Deno.env.get("SMTP_PORT")
    });
    Sentry.captureException(error, scope);
    console.error(`Error sending email: ${error}`);
    return false;
  }
}

// Helper function to archive message from queue
async function archiveMessage(
  adminSupabase: SupabaseClient<Database>,
  msgId: number,
  scope: Sentry.Scope
): Promise<ArchiveOutcome> {
  try {
    // The `error` FIELD, not just a throw. supabase-js resolves RPC failures rather than rejecting,
    // so the try/catch alone never saw them: every archive "succeeded", the disabled-email path
    // logged that it had archived the whole batch and returned work-done, and the messages were
    // still in the queue with vt pushed out an hour. Returning the outcome rather than swallowing it
    // is what lets the caller tell a real suppression from a failed one. The RPC's own result
    // matters too: false means the message was no longer in the queue, so this call archived
    // nothing ("absent", not a failure).
    const { data, error } = await adminSupabase.schema("pgmq_public").rpc("archive", {
      queue_name: "notification_emails",
      message_id: msgId
    });
    if (error) {
      throw error;
    }
    return classifyArchiveResult({ data, error });
  } catch (error) {
    // Clone before annotating. Callers pass long-lived scopes -- runBatchHandler's `scope` lives
    // for the isolate, and `emailScope` spans a whole batch -- so setting `archive_error` on the
    // caller's scope stamped one failed archive onto every later event from the same worker,
    // including unrelated ones from subsequent polling iterations.
    // Same defensive shape the digest paths below use: callers may hand in a scope stand-in
    // without `clone`, and a failed archive must still report rather than throw a TypeError.
    const maybeClonable = scope as unknown as { clone?: () => Sentry.Scope };
    const archiveScope: Sentry.Scope =
      typeof maybeClonable.clone === "function" ? maybeClonable.clone!() : new Sentry.Scope();
    archiveScope.setContext("archive_error", {
      msg_id: msgId,
      error_message: error instanceof Error ? error.message : String(error)
    });
    Sentry.captureException(error, archiveScope);
    console.error(`Failed to archive message ${msgId}: ${error}`);
    return "failed";
  }
}

async function sendEmail(params: {
  adminSupabase: SupabaseClient<Database>;
  transporter: nodemailer.Transporter;
  notification: QueueMessage<Notification>;
  emails: { email: string | null; user_id: string }[];
  courses: { name: string | null; slug: string | null; id: number }[];
  userRoles: {
    user_id: string;
    class_section: string | null;
    lab_section_id: number | null;
    lab_section_name: string | null;
  }[];
  activeUserClassSet: Set<string>;
  scope: Sentry.Scope;
}) {
  const { adminSupabase, transporter, notification, emails, courses, userRoles, activeUserClassSet, scope } = params;

  let emailSent = false;
  let skipReason: string | null = null;

  try {
    // Set up Sentry scope context
    setupSentryScope(scope, notification);

    // Validate notification body
    const body = validateNotificationBody(notification, scope);
    if (!body) {
      skipReason = "invalid_notification_body";
      return;
    }

    // Extract CC emails
    const ccEmails = extractCCEmails(body);

    // Get and validate email template
    const template = getEmailTemplate(body, scope);
    if (!template) {
      skipReason = "invalid_email_template";
      return;
    }

    // CRITICAL: Check if user has an active (non-disabled) role in this specific class BEFORE looking up email
    // This prevents noisy error logs for disabled users
    const userClassKey = `${notification.message.user_id}|${notification.message.class_id}`;
    if (!activeUserClassSet.has(userClassKey)) {
      skipReason = "user_disabled_in_class";
      // Don't log to Sentry - this is expected behavior for disabled users
      return;
    }

    // Find recipient (only called if user is active)
    // Note: filteredEmails should contain this user since they passed the disabled check above
    const recipient = findRecipient(emails, notification, scope);
    if (!recipient || !recipient.email) {
      // This is unexpected - user is active but email not found
      // This could happen if user record doesn't exist or email is null
      skipReason = "no_valid_recipient";
      scope.setContext("missing_email_for_active_user", {
        user_id: notification.message.user_id,
        class_id: notification.message.class_id,
        filtered_emails_count: emails.length
      });
      return;
    }

    // Unless inbucket, skip internal test emails (but still archive them).
    // Read through the resolved transport, not the raw env var: `resolveEmailTransport` TRIMS
    // SMTP_PORT, so a Secret written with a trailing newline made this comparison disagree with the
    // `transport.ignoreTLS` the digest paths use — mail really going to Inbucket while these
    // recipients were skipped and archived unsent.
    if (isInternalTestEmail(recipient.email) && !isInbucketTransport()) {
      skipReason = "internal_test_email";
      return;
    }

    // Build email content
    const emailContent = buildEmailContent(
      template,
      body,
      courses,
      notification.message.class_id,
      userRoles,
      recipient.user_id
    );

    // Add email context to scope
    // No address or subject: Sentry events never carry a person's email, and subjects can
    // include names. The user ID identifies the recipient.
    scope.setContext("email", {
      recipient_user_id: recipient.user_id,
      cc_count: ccEmails.length,
      template_type: body.type
    });

    // Send email via transporter
    emailSent = await sendEmailViaTransporter(
      transporter,
      recipient.email,
      emailContent.subject,
      emailContent.body,
      ccEmails,
      body["reply_to" as keyof NotificationEnvelope],
      scope
    );

    if (!emailSent) {
      skipReason = "smtp_send_failed";
    }
  } catch (error) {
    // Log any unexpected errors with full scope
    scope.setContext("unexpected_error", {
      error_message: error instanceof Error ? error.message : String(error),
      error_stack: error instanceof Error ? error.stack : undefined
    });
    Sentry.captureException(error, scope);
    console.error(`Unexpected error in sendEmail: ${error}`);
    skipReason = "unexpected_error";
  } finally {
    // ALWAYS archive the message, regardless of success or failure
    await archiveMessage(adminSupabase, notification.msg_id, scope);

    // Log to Sentry if email was not sent successfully
    // Skip reporting for expected cases like disabled users (noisy and not actionable)
    if (!emailSent && skipReason !== "user_disabled_in_class") {
      scope.setContext("email_not_sent", {
        reason: skipReason,
        msg_id: notification.msg_id,
        notification_id: notification.message.id,
        class_id: notification.message.class_id,
        user_id: notification.message.user_id
      });
      Sentry.captureMessage(`Email not sent: ${skipReason}`, scope);
    }
  }
}
/**
 * Process a batch of email notifications with proper error handling and batching.
 *
 * This function implements the same pattern as the gradebook batch processor:
 * 1. Reads messages from the queue in batches
 * 2. Processes emails with proper context fetching
 * 3. Archives completed messages
 * 4. Returns whether work was processed for polling decisions
 */
// A digest that failed (its readers couldn't be checked, or the email didn't send) waits this long
// before the next try, instead of being retried on every poll (#1010). Kept per worker; a restart
// just tries sooner.
const DIGEST_RETRY_DELAY_MS = 5 * 60 * 1000;
const digestRetryAt = new Map<string, number>();

export async function processBatch(adminSupabase: ReturnType<typeof createClient<Database>>, scope: Sentry.Scope) {
  // BEFORE the read, deliberately. `read` sets vt = now() + 3600s on everything it returns, so a
  // transport check placed after it buries 100 messages per attempt for an hour: the loop retries
  // after 5s up to maxConsecutiveErrors, `.finally` clears `started`, and the next pg_cron poke
  // restarts the cycle — ~1000 messages/minute made invisible, read_ct climbing without bound.
  // Worse, `pawtograder_notification_emails_queue_size` counts only `vt <= now()`, so the backlog
  // alert added alongside this code would read ~0 for the whole outage.
  //
  // Only the two "we cannot send" verdicts move up here. `explicitly_disabled` still runs after the
  // read, because archiving is what it does and it needs the messages.
  const transportPrecheck = emailTransport();
  if (transportPrecheck.kind === "misconfigured") {
    scope.setTag("email_config", "misconfigured");
    scope.setContext("email_config", { missing: transportPrecheck.missing });
    // One event, not two. This used to also `captureMessage` here before throwing, but the throw
    // is caught by runBatchHandler and captured with this same scope, so a single misconfiguration
    // opened two separately-grouped issues that had to be triaged together. The exception is the
    // one to keep: it carries the tag and context set just above, and it is what actually stops
    // the batch. The message names the variables rather than EMAIL_ENABLED, because
    // `misconfigured` is also reachable with EMAIL_ENABLED unset (a host with no SMTP_FROM, or an
    // unparseable SMTP_PORT), and asserting "EMAIL_ENABLED is set" sends whoever triages it
    // looking for a variable that is not there.
    throw new Error(`Email is enabled but misconfigured: missing ${transportPrecheck.missing.join(", ")}`);
  }
  if (transportPrecheck.kind === "disabled" && transportPrecheck.reason === "no_smtp_host") {
    // Nobody asked for email to be off, the config is simply absent. Leave the queue untouched —
    // envFrom is one-shot, so a pod that started before its SMTP Secret synced reads "no host" for
    // its entire life, and a restart is the fix. The original defect was that this path was SILENT;
    // the fingerprinted message is what closes that, and it collapses months of polling into one
    // issue.
    scope.setTag("email_disabled_reason", transportPrecheck.reason);
    console.warn("Email deferred: SMTP_HOST unset and EMAIL_ENABLED unset; queue left untouched");
    // Latched. This branch returns false, so the loop sleeps 15s and lands right back here for as
    // long as the Secret is missing -- four events a minute per isolate, and the edge tier runs
    // ~12 replicas, so one absent Secret is on the order of 69k events/day. The fingerprint
    // collapses them into a single ISSUE but every event still bills against the quota, which is
    // how an observability budget disappears while the queue is merely deferred. The report is
    // what makes this condition visible at all, so it stays; it just does not need repeating on
    // every idle poll. Console warning above is unlatched and remains the per-poll trace.
    if (!reportedMissingSmtpHost) {
      reportedMissingSmtpHost = true;
      Sentry.withScope((s) => {
        s.setFingerprint(["email-disabled-no-smtp-host"]);
        Sentry.captureMessage("Notification email deferred: SMTP_HOST unset and EMAIL_ENABLED unset", s);
      });
    }
    return false;
  }

  const result = await adminSupabase.schema("pgmq_public").rpc("read", {
    queue_name: "notification_emails",
    sleep_seconds: 3600, // 1 hour
    n: 100 // Process up to 100 emails at once
  });

  if (result.error) {
    Sentry.captureException(result.error, scope);
    console.error("Queue read error:", result.error);
    return false;
  }

  scope.setTag("queue_length", result.data?.length || 0);

  // The `misconfigured` and `no_smtp_host` verdicts were already handled before the read above,
  // so only `explicitly_disabled` and `ready` can reach here.
  //
  // OUTSIDE the non-empty check below, deliberately. A digest item's queue message is archived
  // when the item is materialised, so a pending digest has no message left to read -- and if it
  // is the only remaining work, `read` returns an empty batch. Running the disabled-email path
  // only for a non-empty batch therefore skipped the digest purge in exactly the case it exists
  // to cover, which is what the previous attempt at this fix got wrong. Archiving an empty list
  // is a no-op, so hoisting the whole branch costs nothing and removes the dependency.
  const transport = emailTransport();

  if (transport.kind !== "ready") {
    // Archive ONLY on an explicit EMAIL_ENABLED=false. That is the documented meaning of the
    // switch ("false archives notifications without sending"), the operator chose it, and these
    // messages are the EMAIL fan-out only — the in-app notification already exists. Deferring
    // instead would re-deliver the same messages every 15s forever, driving read_ct and queue
    // depth up without bound.
    const pendingNotifications = (result.data ?? []) as QueueMessage<Notification>[];
    const archiveResults = await Promise.all(
      pendingNotifications.map((n) => archiveMessage(adminSupabase, n.msg_id, scope))
    );
    const archiveFailures = archiveResults.filter((outcome) => outcome === "failed").length;
    if (archiveFailures > 0) {
      // Reported as a failure, not folded into the success log. These messages are still in the
      // queue with vt pushed an hour out, so claiming the batch was suppressed hides a backlog
      // that the queue-size metric cannot see either -- the same invisibility the precheck above
      // exists to avoid. Do NOT purge digest items in this case: the suppression did not fully
      // happen, so discarding the digest content on top of it would lose data twice over.
      suppressionIncomplete = true;
      scope.setTag("archive_failures", String(archiveFailures));
      Sentry.captureMessage(
        `Email suppression incomplete: ${archiveFailures}/${pendingNotifications.length} notification(s) could not be archived`,
        scope
      );
      console.error(
        `Email explicitly disabled, but ${archiveFailures}/${pendingNotifications.length} archive(s) failed; those messages remain queued`
      );
      return true;
    }

    // Discard pending digest items too, not just the queue messages.
    //
    // Digest items are materialised further down this same function, and their queue message is
    // archived at that moment -- so a pending digest has NO message left in the queue. Scoping
    // this purge to the user/class combos present in `notifications` therefore missed almost
    // exactly the rows it was meant to collect: the batch only ever contains users whose
    // messages are still queued, and if a pending digest is the only remaining work the read
    // returns nothing at all and the purge never runs.
    //
    // Unscoped is also the correct semantics, not merely the effective one. EMAIL_ENABLED is a
    // process-wide environment variable, so there is no per-class or per-user disable to respect
    // -- the earlier "one class's disable must not discard another's digest" reasoning described
    // a situation that cannot arise. Every pending digest predates the switch and none of them
    // may be delivered, so all of them go.
    if (suppressionIncomplete) {
      // An earlier poll in this isolate could not archive everything. Those messages are still
      // queued behind their visibility timeout, so the suppression is incomplete and destroying
      // digest content on top of it would lose data twice over.
      scope.setTag("digest_purge", "skipped_incomplete_suppression");
      console.warn("Email explicitly disabled, but an earlier archive failed in this worker; not purging digest items");
      return pendingNotifications.length > 0;
    }

    const { error: purgeError } = await adminSupabase
      .schema("public")
      .from("discussion_digest_items")
      .delete()
      .gte("id", 0);
    if (purgeError) {
      // Reported, not thrown: the archive above already succeeded, and failing the batch here
      // would re-deliver messages that are now gone from the queue. A leftover digest item is
      // the pre-existing behaviour, so this degrades to it rather than to a stuck batch.
      const maybeClonable = scope as unknown as { clone?: () => Sentry.Scope };
      const purgeScope: Sentry.Scope =
        typeof maybeClonable.clone === "function" ? maybeClonable.clone!() : new Sentry.Scope();
      purgeScope.setContext("digest_purge_error", { scope: "all_pending_digest_items" });
      Sentry.captureException(purgeError, purgeScope);
      console.error("Failed to purge pending discussion digest items while email is disabled", purgeError);
    }

    scope.setTag("email_disabled_reason", transport.kind === "disabled" ? transport.reason : transport.kind);
    console.log(
      `Email explicitly disabled; archived ${pendingNotifications.length} notification(s) and purged all pending discussion digest items`
    );
    // Work WAS done whenever there were messages. An empty batch with nothing purged is a
    // genuinely idle poll and must still report false, or the loop never sleeps.
    return pendingNotifications.length > 0;
  }

  const notifications = (result.data ?? []) as QueueMessage<Notification>[];

  // Pending digests are checked on every poll, not only when the queue has messages: a digest item's
  // queue message is archived when the item is stored, so a digest that is the only work left would
  // otherwise wait for an unrelated notification. A user/class pair is due when it has items, was
  // never sent or last sent over an hour ago, and isn't waiting after a failure.
  const { data: digestItemCombos, error: digestCombosError } = await adminSupabase
    .schema("public")
    .from("discussion_digest_items")
    .select("user_id, class_id");
  if (digestCombosError) {
    scope.setContext("digest_combos_fetch_error", { error: digestCombosError.message });
    Sentry.captureException(digestCombosError, scope);
    console.error(`Error fetching digest item combos: ${digestCombosError.message}`);
  }
  const dueDigests = new Map<string, { user_id: string; class_id: number }>();
  if (digestItemCombos?.length) {
    const { data: digestSendTimes, error: sendTimesError } = await adminSupabase
      .schema("public")
      .from("discussion_digest_send_times")
      .select("user_id, class_id, last_sent_at")
      .in("class_id", [...new Set(digestItemCombos.map((c) => c.class_id))]);
    if (sendTimesError) {
      // Without the send times no digest is known to be due; they wait for the next poll.
      Sentry.captureException(sendTimesError, scope);
      console.error(`Error fetching digest send times: ${sendTimesError.message}`);
    } else {
      const lastSentAt = new Map(
        (digestSendTimes ?? []).map((row) => [`${row.user_id}|${row.class_id}`, Date.parse(row.last_sent_at)])
      );
      const now = Date.now();
      for (const { user_id, class_id } of digestItemCombos) {
        const key = `${user_id}|${class_id}`;
        if ((digestRetryAt.get(key) ?? 0) > now) continue;
        digestRetryAt.delete(key);
        if ((lastSentAt.get(key) ?? 0) < now - 60 * 60 * 1000) dueDigests.set(key, { user_id, class_id });
      }
    }
  }
  const digestUserIds = new Set([...dueDigests.values()].map((d) => d.user_id));
  const digestClassIds = new Set([...dueDigests.values()].map((d) => d.class_id));

  if (notifications.length > 0 || dueDigests.size > 0) {
    //Fetch all context: emails and course names, for the queued messages and the due digests
    if (notifications.length > 0) {
      console.log(`Processing these NOTIFICATION IDs: ${notifications.map((msg) => msg.message.id).join(", ")}`);
    }
    const uniqueEmails = new Set<string>();
    notifications.forEach((notification) => {
      uniqueEmails.add(notification.message.user_id);
    });
    const uniqueCourseIds = new Set<number>();
    notifications.forEach((notification) => {
      uniqueCourseIds.add(notification.message.class_id);
    });

    // Merge queue user IDs with digest user IDs
    const allUserIds = new Set([...uniqueEmails, ...digestUserIds]);
    // Merge queue class IDs with digest class IDs
    const allClassIds = new Set([...uniqueCourseIds, ...digestClassIds]);

    const { data: emails, error: emailsError } = await adminSupabase
      .schema("public")
      .from("users")
      .select("email, user_id")
      .in(
        "user_id",
        Array.from(allUserIds).filter((email) => email)
      );
    const { data: courses, error: coursesError } = await adminSupabase
      .schema("public")
      .from("classes")
      .select("name, id, slug")
      .in(
        "id",
        Array.from(allClassIds).filter((id) => id)
      );

    // Fetch user roles with class sections and lab sections
    // CRITICAL: Only fetch active (non-disabled) user roles to prevent sending emails to disabled users
    // Include both queue classes and digest item classes to ensure we have complete active user status
    const { data: userRoles, error: userRolesError } = await adminSupabase
      .schema("public")
      .from("user_roles")
      .select(
        `
        user_id,
        class_id,
        role,
        class_section_id,
        lab_section_id,
        class_sections(name),
        lab_sections(name)
      `
      )
      .in(
        "user_id",
        Array.from(allUserIds).filter((email) => email)
      )
      .in(
        "class_id",
        Array.from(allClassIds).filter((id) => id)
      )
      .eq("disabled", false);

    if (emailsError) {
      scope.setContext("context_fetch_error", { type: "emails", unique_emails_count: uniqueEmails.size });
      Sentry.captureException(emailsError, scope);
      console.error(`Error fetching emails: ${emailsError?.message}`);
      return false;
    }
    if (coursesError) {
      scope.setContext("context_fetch_error", { type: "courses", unique_courses_count: uniqueCourseIds.size });
      Sentry.captureException(coursesError, scope);
      console.error(`Error fetching courses: ${coursesError?.message}`);
      return false;
    }
    if (userRolesError) {
      scope.setContext("context_fetch_error", {
        type: "user_roles",
        unique_emails_count: uniqueEmails.size,
        unique_courses_count: uniqueCourseIds.size
      });
      Sentry.captureException(userRolesError, scope);
      console.error(`Error fetching user roles: ${userRolesError?.message}`);
      return false;
    }

    // Transform user roles data to include section names
    const transformedUserRoles =
      userRoles?.map((role) => ({
        user_id: role.user_id,
        class_section: role.class_sections?.name || null,
        lab_section_id: role.lab_section_id,
        lab_section_name: role.lab_sections?.name || null
      })) || [];

    // Create a Set of active user_id+class_id combinations to filter emails
    // This ensures we only send emails to users who have active (non-disabled) roles in the relevant classes
    const activeUserClassSet = new Set<string>();
    const userRoleMap = new Map<string, string>();
    if (userRoles) {
      for (const role of userRoles) {
        const key = `${role.user_id}|${role.class_id}`;
        activeUserClassSet.add(key);
        userRoleMap.set(key, role.role);
      }
    }

    // Filter emails to only include users who have active roles in any of the relevant classes
    // Include both queue classes and digest item classes
    const filteredEmails =
      emails?.filter((email) => {
        // Check if this user has an active role in any of the relevant classes (queue or digest)
        return Array.from(allClassIds).some((classId) => activeUserClassSet.has(`${email.user_id}|${classId}`));
      }) || [];

    // Fetch notification preferences for discussion digest mode. Help request creation preferences
    // are applied per queue by should_notify_help_request_creation_batch below.
    const { data: notificationPrefs, error: notificationPrefsError } = await adminSupabase
      .schema("public")
      .from("notification_preferences")
      .select("user_id, class_id, discussion_notification")
      .in(
        "user_id",
        Array.from(allUserIds).filter((email) => email)
      )
      .in(
        "class_id",
        Array.from(allClassIds).filter((id) => id)
      );

    if (notificationPrefsError) {
      scope.setContext("context_fetch_error", {
        type: "notification_preferences",
        unique_emails_count: uniqueEmails.size,
        unique_courses_count: uniqueCourseIds.size
      });
      Sentry.captureException(notificationPrefsError, scope);
      console.error(`Error fetching notification preferences: ${notificationPrefsError?.message}`);
      // Continue processing without preferences (will default to immediate)
    }

    // Build map of notification preferences for quick lookup
    const notificationPrefsMap = new Map<string, { discussion_notification?: string }>();
    for (const pref of notificationPrefs || []) {
      const key = `${pref.user_id}|${pref.class_id}`;
      notificationPrefsMap.set(key, {
        discussion_notification: pref.discussion_notification
      });
    }

    const isInbucketEmail = isInbucketTransport();

    // `auth` is omitted entirely when there are no credentials, rather than passed with empty
    // strings. `resolveEmailTransport` deliberately returns `ready` with `user`/`pass` as "" for
    // the credential-free relays it supports -- Inbucket locally, and an IP-allowlisted relay in
    // production -- and an `auth` object present at all makes nodemailer attempt LOGIN. Against a
    // relay that merely ADVERTISES AUTH as optional, that authenticates with an empty username and
    // password instead of sending anonymously, so every message fails.
    const hasSmtpCredentials = Boolean(transport.user) || Boolean(transport.pass);
    const transporter = nodemailer.createTransport({
      pool: true,
      host: transport.host,
      port: transport.port,
      secure: transport.secure,
      requireTLS: transport.requireTLS,
      ignoreTLS: transport.ignoreTLS,
      ...(hasSmtpCredentials ? { auth: { user: transport.user, pass: transport.pass } } : {})
    });

    // Partition notifications for special handling of help request creation and discussion digests
    const helpCreated: QueueMessage<Notification>[] = [];
    const discussionDigest: QueueMessage<Notification>[] = [];
    const standard: QueueMessage<Notification>[] = [];
    for (const n of notifications) {
      const body = n.message.body as NotificationEnvelope | null;
      if (!body) {
        standard.push(n);
        continue;
      }
      const kind = classifyNotification(body, n.message.user_id as string, n.message.class_id, notificationPrefsMap);
      if (kind === "help_request_created") helpCreated.push(n);
      else if (kind === "discussion_digest") discussionDigest.push(n);
      else if (kind === "standard") standard.push(n);
      else {
        // Archive skipped notifications to prevent reprocessing
        await archiveMessage(adminSupabase, n.msg_id, scope);
      }
    }

    // Build batched digests for help request creation per user and class
    type DigestItem = {
      help_request_id: number;
      help_queue_id: number;
      help_queue_name: string;
      creator_name: string;
      request_subject?: string;
      request_body?: string;
      help_request_url?: string;
    };
    // A help request email is worth sending for a short while only (HELP_REQUEST_EMAIL_MAX_AGE_MS).
    // Older messages, whatever kept them in the queue, are archived unsent.
    const nowMs = Date.now();
    const expiredHelp = helpCreated.filter((n) => isHelpRequestEmailExpired(n.enqueued_at, nowMs));
    const freshHelp = helpCreated.filter((n) => !isHelpRequestEmailExpired(n.enqueued_at, nowMs));
    if (expiredHelp.length > 0) {
      const outcomes = await Promise.all(expiredHelp.map((n) => archiveMessage(adminSupabase, n.msg_id, scope)));
      // Only archives this call made: "absent" means another worker already took the message.
      const archivedCount = outcomes.filter((outcome) => outcome === "archived").length;
      if (archivedCount > 0) {
        console.warn(
          `Archived ${archivedCount} help request email(s) unsent: older than the help request email expiry`
        );
      }
    }

    const digests = new Map<string, { user_id: string; class_id: number; items: DigestItem[]; msg_ids: number[] }>();
    for (const n of freshHelp) {
      const body = n.message.body as unknown as NotificationEnvelope & {
        action: string;
        help_request_id: number;
        help_queue_id?: number;
        help_queue_name?: string;
        creator_name?: string;
        request_subject?: string;
        request_body?: string;
      };
      const key = `${n.message.user_id}|${n.message.class_id}`;
      if (!digests.has(key)) {
        digests.set(key, {
          user_id: n.message.user_id as string,
          class_id: n.message.class_id as number,
          items: [],
          msg_ids: []
        });
      }
      const entry = digests.get(key)!;
      if (!entry.items.some((it) => it.help_request_id === body.help_request_id)) {
        const urls = buildEmailUrls(body, n.message.class_id);
        entry.items.push({
          help_request_id: body.help_request_id,
          help_queue_id: body.help_queue_id || 0,
          help_queue_name: body.help_queue_name || "",
          creator_name: body.creator_name || "",
          request_subject: body.request_subject,
          request_body: body.request_body,
          help_request_url: urls.help_request_url
        });
      }
      entry.msg_ids.push(n.msg_id);
    }

    // Helper to find recipient by user_id and class_id
    // Only returns recipient if they have an active (non-disabled) role in that class
    const recipientByUserId = (userId: string, classId: number) => {
      const key = `${userId}|${classId}`;
      if (!activeUserClassSet.has(key)) {
        return null; // User is disabled in this class
      }
      return filteredEmails?.find((e) => e.user_id === userId) || null;
    };

    // Ask the database, at send time, which (user, queue) pairs still want a help request creation
    // notification: the per-queue override, else the class-wide preference, else the default, and
    // for only_active_queue whether the user is working that queue now (#1015). This is the rule
    // create_help_request_notification applied when it created the rows; asking again drops items
    // for anyone who turned notifications off, or stopped working a queue, since then.
    let allowedPairs = new Set<string>();
    let decisionsFailed = false;
    const decisionPairs = digestDecisionPairs(digests.values());
    if (decisionPairs.p_user_ids.length > 0) {
      const askForDecisions = () =>
        adminSupabase.schema("public").rpc("should_notify_help_request_creation_batch", decisionPairs);
      let { data: decisions, error: decisionsError } = await askForDecisions();
      // A transient failure gets one immediate second try. A missing function (PGRST202) does not:
      // it stays missing until the migration runs.
      if (decisionsError && decisionFailureKind(decisionsError) === "transient") {
        ({ data: decisions, error: decisionsError } = await askForDecisions());
      }
      if (decisionsError) {
        decisionsFailed = true;
        // Fail closed: without the decisions a muted queue, or a recipient who is no longer staff,
        // cannot be told apart, so nothing is sent. The messages are not archived: they come back
        // when the read's visibility timeout (one hour) runs out, until they pass the help request
        // email expiry above. Retries are bounded by age, not by read_ct, which also counts failed
        // sends and context fetches.
        const kind = decisionFailureKind(decisionsError);
        const freshMessageCount = freshHelp.length;
        scope.setTag("help_request_digest_decisions_failure", kind);
        scope.setContext("help_request_digest_decisions_error", {
          error: decisionsError.message,
          code: decisionsError.code,
          kind,
          triples_count: decisionPairs.p_user_ids.length,
          left_for_retry: freshMessageCount
        });
        if (kind === "not_deployed") {
          // Functions deployed ahead of the migration that defines the batch function (#1015).
          Sentry.captureMessage(
            "should_notify_help_request_creation_batch is missing: the notification migration has not been applied",
            scope
          );
          console.error(
            `Help request notification decisions unavailable: should_notify_help_request_creation_batch is not deployed (PGRST202); ` +
              `${freshMessageCount} message(s) held until it is, or until they expire`
          );
        } else {
          Sentry.captureException(decisionsError, scope);
          console.error(
            `Error fetching help request notification decisions after a retry: ${decisionsError.message}; ` +
              `${freshMessageCount} message(s) left for the next read`
          );
        }
      } else {
        allowedPairs = allowedDigestPairs(decisions ?? []);
      }
    }

    // Send digests (none when the decisions could not be fetched; see above)
    for (const { user_id, class_id, items, msg_ids } of decisionsFailed ? [] : digests.values()) {
      const recipient = recipientByUserId(user_id, class_id);
      const course = courses?.find((c) => c.id === class_id);
      type MaybeClonableScope = { clone?: () => Sentry.Scope };
      const baseScope = scope as unknown as MaybeClonableScope;
      const emailScope: Sentry.Scope = typeof baseScope.clone === "function" ? baseScope.clone!() : new Sentry.Scope();
      emailScope.setTag("digest", "help_request_created");
      emailScope.setContext("digest_meta", { user_id, class_id, count: items.length });

      if (!recipient || !recipient.email) {
        // User is disabled or has no email - archive and skip
        await Promise.all(msg_ids.map((id) => archiveMessage(adminSupabase, id, emailScope)));
        continue;
      }
      if (isInternalTestEmail(recipient.email) && !isInbucketEmail) {
        await Promise.all(msg_ids.map((id) => archiveMessage(adminSupabase, id, emailScope)));
        continue;
      }

      // Keep only the items whose queue this recipient still wants notifications for.
      const filteredItems = filterDigestItems(user_id, class_id, items, allowedPairs);
      if (filteredItems.length === 0) {
        emailScope.setContext("skip_reason", {
          reason: "help_request_notifications_off_for_queues",
          original_count: items.length
        });
        await Promise.all(msg_ids.map((id) => archiveMessage(adminSupabase, id, emailScope)));
        continue;
      }

      const subject = `${course?.name || "Course"} - Help requests digest (${filteredItems.length})`;
      const lines: string[] = [];
      lines.push(`You have ${filteredItems.length} new help request(s).`);
      lines.push("");
      for (const it of filteredItems) {
        const title = `${it.creator_name || "Student"}: ${it.request_subject || "General"}`;
        const queue = it.help_queue_name ? ` [${it.help_queue_name}]` : "";
        const urlLine = it.help_request_url ? `\n  ${it.help_request_url}` : "";
        lines.push(`- ${title}${queue}${urlLine}`);
      }
      const bodyText = lines.join("\n");

      const sent = await sendEmailViaTransporter(
        transporter,
        recipient.email,
        subject,
        bodyText,
        [],
        undefined,
        emailScope
      );
      if (!sent) {
        emailScope.setContext("email_not_sent", {
          reason: "smtp_send_failed",
          user_id,
          class_id,
          count: filteredItems.length
        });
        Sentry.captureMessage("Digest email not sent", emailScope);
        // do not archive on failed send; allow retry via queue visibility timeout
        continue;
      }

      await Promise.all(msg_ids.map((id) => archiveMessage(adminSupabase, id, emailScope)));
    }

    // Store discussion digest items in database for hourly batching
    // Archive queue messages immediately, but store items for later sending
    for (const n of discussionDigest) {
      const body = n.message.body as DiscussionThreadNotification;
      const urls = buildEmailUrls(body, n.message.class_id);

      // Store digest item in database
      const { error: insertError } = await adminSupabase
        .schema("public")
        .from("discussion_digest_items")
        .insert({
          user_id: n.message.user_id as string,
          class_id: n.message.class_id as number,
          thread_id: body.root_thread_id,
          // The post the item is about, so the digest can check that its reader may read it (#1010)
          comment_id: body.new_comment_id ?? null,
          thread_name: body.thread_name || "Untitled",
          author_name: body.reply_author_name || "Unknown",
          teaser: body.teaser,
          body: body.message_body ?? body.teaser ?? null,
          thread_url: urls.thread_url,
          topic_id: body.topic_id,
          notification_reason: body.notification_reason,
          action: body.action,
          msg_id: n.msg_id
        });

      if (insertError) {
        // If duplicate (same thread_id within same second), that's okay - skip
        if (insertError.code !== "23505") {
          // Not a unique constraint violation - log the error
          scope.setContext("digest_item_insert_error", {
            msg_id: n.msg_id,
            user_id: n.message.user_id,
            class_id: n.message.class_id,
            error: insertError.message
          });
          Sentry.captureException(insertError, scope);
          // Don't archive on failure - allow retry via queue visibility timeout
          continue;
        }
      }

      // Archive the queue message immediately (item is stored in DB)
      type MaybeClonableScope = { clone?: () => Sentry.Scope };
      const baseScope = scope as unknown as MaybeClonableScope;
      const emailScope: Sentry.Scope = typeof baseScope.clone === "function" ? baseScope.clone!() : new Sentry.Scope();
      await archiveMessage(adminSupabase, n.msg_id, emailScope);
    }

    // Send the digests that were due when this poll started
    const retryDigestLater = (user_id: string, class_id: number) =>
      digestRetryAt.set(`${user_id}|${class_id}`, Date.now() + DIGEST_RETRY_DELAY_MS);
    for (const { user_id, class_id } of dueDigests.values()) {
      // Fetch all digest items for this user/class
      const { data: digestItems, error: itemsError } = await adminSupabase
        .schema("public")
        .from("discussion_digest_items")
        .select("*")
        .eq("user_id", user_id)
        .eq("class_id", class_id)
        .order("created_at", { ascending: true });

      if (itemsError || !digestItems || digestItems.length === 0) {
        if (itemsError) {
          scope.setContext("digest_items_fetch_error", {
            user_id,
            class_id,
            error: itemsError.message
          });
          Sentry.captureException(itemsError, scope);
          retryDigestLater(user_id, class_id);
        }
        continue;
      }

      // Defense in depth: a recipient who isn't staff gets only the items they may read now. The
      // database's own read rule decides (discussion_threads_readable_by, #1010): it lets a private
      // question's author read the answers in their thread, which a "no private threads" filter
      // dropped. An item is checked against the post it is about; one stored before #1010 has no
      // comment_id, so it can't be checked and goes to staff only.
      const recipientRole = userRoleMap.get(`${user_id}|${class_id}`);
      let filteredDigestItems = digestItems;
      if (!["instructor", "grader"].includes(recipientRole ?? "")) {
        const postIds = [...new Set(digestItems.flatMap((it) => it.comment_id ?? []))];
        const { data: readable, error: readableError } = await adminSupabase.rpc("discussion_threads_readable_by", {
          p_user_id: user_id,
          p_thread_ids: postIds
        });
        if (readableError) {
          // Send nothing rather than something the reader may not read; the items wait for a retry.
          console.error("Error checking which digest items are readable:", readableError);
          Sentry.captureException(readableError, scope);
          retryDigestLater(user_id, class_id);
          continue;
        }
        const readableIds = new Set((readable ?? []) as number[]);
        filteredDigestItems = digestItems.filter((it) => it.comment_id !== null && readableIds.has(it.comment_id));
      }

      // Claim the fetched items by deleting them before sending (#1010). Two workers poll at once, and
      // only the one whose delete removes the items sends them, so a digest goes out once; items
      // stored after the fetch aren't touched. Items left out above go with them.
      const { data: claimed, error: claimError } = await adminSupabase
        .schema("public")
        .from("discussion_digest_items")
        .delete()
        .in(
          "id",
          digestItems.map((it) => it.id)
        )
        .select("id");
      if (claimError) {
        Sentry.captureException(claimError, scope);
        retryDigestLater(user_id, class_id);
        continue;
      }
      const claimedIds = new Set(claimed.map((c) => c.id));
      filteredDigestItems = filteredDigestItems.filter((it) => claimedIds.has(it.id));
      if (filteredDigestItems.length === 0) continue;

      // Send the digest
      const recipient = recipientByUserId(user_id, class_id);
      const course = courses?.find((c) => c.id === class_id);
      type MaybeClonableScope = { clone?: () => Sentry.Scope };
      const baseScope = scope as unknown as MaybeClonableScope;
      const emailScope: Sentry.Scope = typeof baseScope.clone === "function" ? baseScope.clone!() : new Sentry.Scope();
      emailScope.setTag("digest", "discussion_thread");
      emailScope.setContext("digest_meta", { user_id, class_id, count: filteredDigestItems.length });

      // No active enrollment in the class, no email, or an internal test address: the items can't be
      // sent, so they stay deleted (the old comment said so for a missing email, but the code kept them).
      if (!recipient?.email || (isInternalTestEmail(recipient.email) && !isInbucketEmail)) continue;

      const subject = `${course?.name || "Course"} - Discussion digest (${filteredDigestItems.length})`;
      const lines: string[] = [];
      lines.push(`You have ${filteredDigestItems.length} new discussion notification(s) from the past hour.`);
      lines.push("");

      // Group by notification reason
      const topicFollows = filteredDigestItems.filter((it) => it.notification_reason === "topic_follow");
      const threadWatches = filteredDigestItems.filter((it) => it.notification_reason === "thread_watch");

      if (topicFollows.length > 0) {
        lines.push(`New posts in topics you follow (${topicFollows.length}):`);
        for (const it of topicFollows) {
          const bodyContent = it.body || it.teaser || "";
          const bodyLine = bodyContent ? `\n  ${bodyContent}` : "";
          const urlLine = it.thread_url ? `\n  ${it.thread_url}` : "";
          lines.push(`- ${it.thread_name} by ${it.author_name}${bodyLine}${urlLine}`);
        }
        lines.push("");
      }

      if (threadWatches.length > 0) {
        lines.push(`Replies to posts you follow (${threadWatches.length}):`);
        for (const it of threadWatches) {
          const bodyContent = it.body || it.teaser || "";
          const bodyLine = bodyContent ? `\n  ${bodyContent}` : "";
          const urlLine = it.thread_url ? `\n  ${it.thread_url}` : "";
          lines.push(`- ${it.thread_name} by ${it.author_name}${bodyLine}${urlLine}`);
        }
        lines.push("");
      }

      // Add footer with unsubscribe links
      const appUrl = Deno.env.get("APP_URL");
      const courseUrl = `https://${appUrl}/course/${class_id}`;
      lines.push("---");
      lines.push("You received this hourly digest because you have discussion notifications set to 'digest' mode.");
      lines.push(`Change notification settings: ${courseUrl}`);
      lines.push(`View all discussions: ${courseUrl}/discussion`);

      const bodyText = lines.join("\n");

      const sent = await sendEmailViaTransporter(
        transporter,
        recipient.email,
        subject,
        bodyText,
        [],
        undefined,
        emailScope
      );

      if (sent) {
        // Update last send time
        await adminSupabase.schema("public").from("discussion_digest_send_times").upsert({
          user_id,
          class_id,
          last_sent_at: new Date().toISOString()
        });
      } else {
        emailScope.setContext("email_not_sent", {
          reason: "smtp_send_failed",
          user_id,
          class_id,
          count: digestItems.length
        });
        Sentry.captureMessage("Discussion digest email not sent", emailScope);
        // The claimed items go back for a retry.
        const { error: restoreError } = await adminSupabase
          .schema("public")
          .from("discussion_digest_items")
          .insert(digestItems.filter((it) => claimedIds.has(it.id)).map(({ id: _id, ...item }) => item));
        if (restoreError) Sentry.captureException(restoreError, emailScope);
        retryDigestLater(user_id, class_id);
      }
    }

    // Process standard notifications in parallel
    await Promise.all(
      standard.map((notification) => {
        type MaybeClonableScope = { clone?: () => Sentry.Scope };
        const baseScope = scope as unknown as MaybeClonableScope;
        const emailScope: Sentry.Scope =
          typeof baseScope.clone === "function" ? baseScope.clone!() : new Sentry.Scope();
        emailScope.setTag("msg_id", notification.msg_id);
        return sendEmail({
          adminSupabase,
          transporter,
          notification,
          emails: filteredEmails,
          courses,
          userRoles: transformedUserRoles,
          activeUserClassSet,
          scope: emailScope
        });
      })
    );

    // A poll that only sent digests reports no work, so the loop still sleeps between polls.
    return notifications.length > 0;
  } else {
    // No messages in queue and no digest due
    return false;
  }
}

export async function runBatchHandler() {
  const scope = new Sentry.Scope();
  scope.setTag("function", "notification_queue_processor");

  const adminSupabase = createClient<Database>(
    Deno.env.get("SUPABASE_URL")!,
    Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!,
    { auth: REQUEST_SCOPED_AUTH_OPTIONS }
  );

  let isRunning = true;
  let consecutiveErrors = 0;
  const maxConsecutiveErrors = 5;

  // Handle graceful shutdown
  const controller = new AbortController();
  const shutdownHandler = () => {
    console.log("Received shutdown signal, stopping email batch handler...");
    isRunning = false;
    controller.abort();
  };

  // Listen for termination signals (if supported in edge runtime)
  try {
    Deno.addSignalListener("SIGINT", shutdownHandler);
    Deno.addSignalListener("SIGTERM", shutdownHandler);
  } catch (e) {
    console.error("Error adding signal listeners:", e);
    // Signal listeners might not be available in edge runtime
    console.log("Signal listeners not available in this environment");
  }

  // Leased when Redis is configured, bounded otherwise -- see _shared/workerRun.ts.
  const run = await beginWorkerRun({
    name: "notification_queue_processor",
    scope,
    idleSleepMs: 15000,
    errorSleepMs: 5000
  });
  scope.setTag("worker_run_mode", run.mode);

  try {
    while (isRunning && run.shouldContinue()) {
      await run.heartbeat();
      if (!run.shouldContinue()) break;
      try {
        const hasWork = await processBatch(adminSupabase, scope);
        consecutiveErrors = 0; // Reset error count on successful processing

        // If there was work, check again immediately, otherwise idle
        if (!hasWork) {
          if (!(await run.onIdle())) break;
        }
      } catch (error) {
        consecutiveErrors++;
        scope.setTag("consecutive_errors", consecutiveErrors);
        console.error(`Email batch processing error (${consecutiveErrors}/${maxConsecutiveErrors}):`, error);
        Sentry.captureException(error, scope);

        if (consecutiveErrors >= maxConsecutiveErrors) {
          Sentry.captureMessage("Too many consecutive errors, stopping email batch handler", scope);
          console.error("Too many consecutive errors, stopping email batch handler");
          break;
        }

        await run.onError();
      }
    }
  } finally {
    await run.release();
  }

  console.log("Email batch handler stopped");
}

serveWithSentryFlush((req) => {
  const headers = req.headers;
  const secret = headers.get("x-edge-function-secret");
  const expectedSecret = Deno.env.get("EDGE_FUNCTION_SECRET") || "some-secret-value";
  if (secret !== expectedSecret) {
    // 401, not a bare `new Response(...)`. Response defaults to 200, so a rejected poke read as a
    // healthy worker: pg_cron's net.http_post logged success while no handler ever started and the
    // email queue silently stopped draining. Same shape wrapRequestHandler's catch-all was just
    // fixed for, and the same 401 + WWW-Authenticate the two async workers already return.
    return new Response(JSON.stringify({ error: "Invalid or missing secret" }), {
      status: 401,
      headers: {
        "Content-Type": "application/json",
        "Cache-Control": "no-store",
        "WWW-Authenticate": 'Bearer realm="notification_queue_processor", error="invalid_token"'
      }
    });
  }

  // `started` is a same-isolate short-circuit ONLY, and it is not what bounds concurrency.
  //
  // It was written as though it prevented every pg_cron poke parking another infinite loop. That
  // holds only under `edgeFunctions.policy: per_worker`, where the isolate is reused. Every
  // deployed values file sets `per_request`, so each poke arrives on a FRESH isolate with
  // `started` back to false and this check can never fire. The real bound is in
  // _shared/workerRun.ts: a Redis lease when Redis is configured, and a wall-clock-bounded
  // drain-and-exit when it is not. Both make an accumulating loop impossible; this flag just saves
  // a Redis round-trip when the policy does happen to reuse isolates.
  const already_running = started;
  if (!started) {
    started = true;
    // Reset on exit. runBatchHandler breaks out of its loop after maxConsecutiveErrors, and
    // without this the flag would stay true forever and the worker would never restart even once
    // the underlying fault cleared. That matters much more now that misconfigured SMTP throws.
    waitUntilWithSentryFlush(
      runBatchHandler().finally(() => {
        started = false;
      })
    );
  } else {
    console.log(`[serve] Batch handler already started, skipping`);
  }

  // Return immediately to acknowledge the start request
  return Promise.resolve(
    new Response(
      JSON.stringify({
        message: "Email batch handler started",
        already_running,
        timestamp: new Date().toISOString()
      }),
      {
        headers: { "Content-Type": "application/json" }
      }
    )
  );
});
