"use client";

import { Button } from "@/components/ui/button";
import { Field } from "@/components/ui/field";
import { toaster } from "@/components/ui/toaster";
import useAuthState from "@/hooks/useAuthState";
import { useIsGraderOrInstructor } from "@/hooks/useClassProfiles";
import { useIdentity } from "@/hooks/useIdentities";
import { getNotificationManager, type ChatNotificationPreferences } from "@/lib/notifications";
import type { NotificationPreferences } from "@/utils/supabase/DatabaseTypes";
import { Box, Fieldset, Heading, HStack, NativeSelect, Slider, Stack, Switch, Text } from "@chakra-ui/react";
import { useList } from "@refinedev/core";
import { useParams } from "next/navigation";
import { useCallback, useEffect, useRef, useState } from "react";
import { BsBell, BsVolumeUp } from "react-icons/bs";
import { getUserFacingErrorMessage } from "@/lib/studentFacingErrorMessages";
import HelpQueueNotificationOverrides from "./help-queue-notification-overrides";
import { useViewerErrorRole } from "@/hooks/useStaffErrorRole";
import { createClient } from "@/utils/supabase/client";
import type { Database } from "@/utils/supabase/SupabaseTypes";

type HelpSetting = Database["public"]["Enums"]["help_request_creation_notification"];

/** The email settings this form edits. */
type EmailSettings = {
  help_request_creation_notification: HelpSetting;
  regrade_request_notification: HelpSetting;
  discussion_notification: "immediate" | "digest" | "disabled";
  discussion_discord_notification: "all" | "followed_only" | "none";
};
const EMAIL_FIELDS = [
  "help_request_creation_notification",
  "regrade_request_notification",
  "discussion_notification",
  "discussion_discord_notification"
] as const satisfies readonly (keyof EmailSettings)[];

/**
 * What the form shows without a saved value. Staff see the help request and regrade request
 * defaults the database actually applies instead, fetched by the seed effect below.
 */
const DEFAULT_EMAIL_SETTINGS: EmailSettings = {
  help_request_creation_notification: "all",
  regrade_request_notification: "all",
  discussion_notification: "immediate",
  discussion_discord_notification: "all"
};

/**
 * A notification_preferences row as read. help_request_creation_notification and
 * regrade_request_notification are NULL until chosen.
 */
type StoredPreferences = {
  help_request_creation_notification: HelpSetting | null;
  regrade_request_notification: HelpSetting | null;
  discussion_notification: EmailSettings["discussion_notification"] | null;
  discussion_discord_notification: EmailSettings["discussion_discord_notification"] | null;
};

/**
 * Component for managing user notification preferences.
 * Allows users to choose between immediate, digest, or disabled notifications for various features.
 */
export default function NotificationPreferencesPanel({
  initialDiscussionNotification
}: {
  initialDiscussionNotification?: "immediate" | "digest" | "disabled" | null;
}) {
  const errorRole = useViewerErrorRole();
  const { course_id } = useParams();
  const { user } = useAuthState();
  const { identities } = useIdentity();
  const classId = Number(course_id);
  const discordIdentity = identities?.find((identity) => identity.provider === "discord");
  const hasDiscordLinked = !!discordIdentity;

  const [preferences, setPreferences] = useState<EmailSettings>(DEFAULT_EMAIL_SETTINGS);

  const [isLoading, setIsLoading] = useState(false);
  const hasAutoSaved = useRef(false);
  // The email form starts from the saved preferences row and, for staff with no help request or
  // regrade request choice saved, the default the database applies (#1015). It is not shown, so
  // nothing can be edited or saved, until those have loaded ("ready"); if any lookup fails it stays
  // hidden ("error"). The row must come from a fetch made since the form mounted: on reopening the dialog
  // the query cache holds the row from last time, which may predate a change made in another tab.
  // Once ready, the form is not re-seeded by refetches.
  const [formState, setFormState] = useState<"loading" | "ready" | "error">("loading");
  // The settings the form was seeded with, or last saved. Save sends only the fields that differ
  // from these, so a setting the user did not touch here is never written: it cannot overwrite a
  // change made in another tab, and a help request or regrade request setting the user never chose
  // stays unset (NULL) and keeps following the database default.
  const savedSettings = useRef<EmailSettings | null>(null);

  // notification_preferences holds at most one row per user and class.
  const {
    data: existingPreferences,
    isError: preferencesLoadFailed,
    isFetchedAfterMount: preferencesFetched
  } = useList<NotificationPreferences>({
    resource: "notification_preferences",
    filters: [
      { field: "user_id", operator: "eq", value: user?.id },
      { field: "class_id", operator: "eq", value: classId }
    ],
    pagination: { pageSize: 1 },
    queryOptions: {
      enabled: Boolean(user?.id) && Number.isFinite(classId),
      refetchOnMount: "always"
    }
  });

  const handleSave = useCallback(async () => {
    if (!user?.id) {
      toaster.error({
        title: "Error",
        description: "You must be logged in to save preferences"
      });
      return;
    }

    setIsLoading(true);

    try {
      const current = preferences;
      const changed: Partial<Record<(typeof EMAIL_FIELDS)[number], string>> = {};
      for (const field of EMAIL_FIELDS) {
        if (current[field] !== savedSettings.current?.[field]) changed[field] = current[field];
      }

      if (Object.keys(changed).length > 0) {
        // Upsert on (user_id, class_id) writes only the columns sent. An existing row keeps every
        // setting not changed here, and a new row takes the column defaults for the rest, so two
        // tabs' first saves merge instead of the later one replacing the earlier.
        const { error } = await createClient()
          .from("notification_preferences")
          .upsert(
            {
              user_id: user.id,
              class_id: classId,
              ...(changed as Partial<EmailSettings>),
              updated_at: new Date().toISOString()
            },
            { onConflict: "user_id,class_id" }
          );
        if (error) throw error;
      }
      savedSettings.current = current;

      toaster.success({
        title: "Success",
        description: "Notification preferences saved successfully"
      });
    } catch (error) {
      toaster.error({
        title: "Error",
        description: `Failed to save preferences: ${getUserFacingErrorMessage(error, { role: errorRole })}`
      });
    } finally {
      setIsLoading(false);
    }
  }, [user?.id, preferences, classId, errorRole]);

  // The effective role: false for staff viewing the class as a student, who do not see the help
  // request and regrade request settings. They are then never changed, so never sent.
  const isInstructorOrGrader = useIsGraderOrInstructor();

  // Seed the form once, from the saved row and, for a help request or regrade request setting not
  // chosen yet, from the database default.
  useEffect(() => {
    if (formState !== "loading" || !preferencesFetched) return;
    if (preferencesLoadFailed) {
      setFormState("error");
      return;
    }
    const rows = existingPreferences?.data;
    if (rows === undefined) return;

    const row = rows[0] as StoredPreferences | undefined;
    const seed = (help: HelpSetting, regrade: HelpSetting) => {
      const saved: EmailSettings = {
        help_request_creation_notification: help,
        regrade_request_notification: regrade,
        discussion_notification: row?.discussion_notification || DEFAULT_EMAIL_SETTINGS.discussion_notification,
        discussion_discord_notification:
          row?.discussion_discord_notification || DEFAULT_EMAIL_SETTINGS.discussion_discord_notification
      };
      savedSettings.current = saved;
      // A deep link's discussion setting replaces the stored one (and is auto-saved below).
      setPreferences(
        initialDiscussionNotification ? { ...saved, discussion_notification: initialDiscussionNotification } : saved
      );
      setFormState("ready");
    };

    const storedHelp = row?.help_request_creation_notification ?? null;
    const storedRegrade = row?.regrade_request_notification ?? null;
    if ((storedHelp !== null && storedRegrade !== null) || !isInstructorOrGrader || !Number.isFinite(classId)) {
      // Chosen settings, or a viewer who is not shown them (students, and staff viewing as a student).
      seed(
        storedHelp ?? DEFAULT_EMAIL_SETTINGS.help_request_creation_notification,
        storedRegrade ?? DEFAULT_EMAIL_SETTINGS.regrade_request_notification
      );
      return;
    }

    let cancelled = false;
    void (async () => {
      const supabase = createClient();
      // Each setting not chosen yet is shown as the database resolves it.
      const [help, regrade] = await Promise.all([
        storedHelp !== null
          ? { data: storedHelp, error: null }
          : supabase.rpc("get_my_help_request_creation_notification_setting", { p_class_id: classId }),
        storedRegrade !== null
          ? { data: storedRegrade, error: null }
          : supabase.rpc("get_my_regrade_request_notification_setting", { p_class_id: classId })
      ]);
      if (cancelled) return;
      if (help.error || !help.data || regrade.error || !regrade.data) {
        setFormState("error");
        return;
      }
      seed(help.data, regrade.data);
    })();
    return () => {
      cancelled = true;
    };
  }, [
    formState,
    preferencesFetched,
    preferencesLoadFailed,
    existingPreferences,
    initialDiscussionNotification,
    isInstructorOrGrader,
    classId
  ]);

  // Auto-save if initialDiscussionNotification is provided via deep link and differs from the stored value
  useEffect(() => {
    if (
      initialDiscussionNotification &&
      user?.id &&
      formState === "ready" &&
      !hasAutoSaved.current &&
      preferences.discussion_notification === initialDiscussionNotification
    ) {
      hasAutoSaved.current = true;
      if (savedSettings.current?.discussion_notification !== initialDiscussionNotification) {
        handleSave();
      }
    }
  }, [initialDiscussionNotification, user?.id, formState, preferences.discussion_notification, handleSave]);

  // notification_setting_default() in SQL, for help requests only: Discord replaces these emails
  // only where the class has a Discord server to post them in.
  const helpNotChosenDefaultText =
    "Until you choose, the default is None if you have linked Discord and this class has a Discord server, and All otherwise.";
  // regrade_request_notification_setting() in SQL: Discord never posts regrade request comments, so
  // the default is All whatever the Discord status.
  const regradeNotChosenDefaultText = "Until you choose, the default is All.";

  // Chat notification preferences (localStorage-based)
  const [chatPrefs, setChatPrefs] = useState<ChatNotificationPreferences>(() => {
    if (typeof window !== "undefined") {
      return getNotificationManager().getPreferences();
    }
    return {
      soundEnabled: true,
      browserEnabled: true,
      titleFlashEnabled: true,
      faviconBadgeEnabled: true,
      volume: 0.5
    };
  });

  const [browserPermission, setBrowserPermission] = useState<NotificationPermission | "unsupported">("default");

  // Load browser permission state
  useEffect(() => {
    if (typeof window !== "undefined") {
      setBrowserPermission(getNotificationManager().getPermissionState());
    }
  }, []);

  const handleChatPrefChange = useCallback((key: keyof ChatNotificationPreferences, value: boolean | number) => {
    setChatPrefs((prev) => {
      const updated = { ...prev, [key]: value };
      getNotificationManager().setPreferences(updated);
      return updated;
    });
  }, []);

  const handleRequestBrowserPermission = useCallback(async () => {
    const permission = await getNotificationManager().requestPermission();
    setBrowserPermission(permission);
    if (permission === "granted") {
      toaster.success({
        title: "Notifications enabled",
        description: "You will now receive browser notifications for new messages."
      });
    } else if (permission === "denied") {
      toaster.error({
        title: "Notifications blocked",
        description: "Please enable notifications in your browser settings to receive alerts."
      });
    }
  }, []);

  const handleTestNotification = useCallback(() => {
    getNotificationManager().testNotification();
    toaster.info({
      title: "Test notification sent",
      description: "Check your browser for the notification."
    });
  }, []);

  return (
    <Box>
      {/* Office Hours Chat Notifications Section */}
      <Heading size="md" mb={4}>
        Office Hours Chat Notifications
      </Heading>
      <Text fontSize="sm" color="fg.muted" mb={4}>
        These settings control how you&apos;re alerted when you receive new messages in office hours chats. All
        notifications are enabled by default.
      </Text>
      <Fieldset.Root mb={8}>
        <Fieldset.Content>
          <Stack spaceY={4}>
            {/* Browser Notifications */}
            <Box p={4} borderWidth="1px" borderRadius="md" borderColor="border.subtle">
              <HStack justify="space-between" align="start" mb={2}>
                <Box flex={1}>
                  <HStack mb={1}>
                    <BsBell />
                    <Text fontWeight="medium">Browser Notifications</Text>
                  </HStack>
                  <Text fontSize="sm" color="fg.muted">
                    Show desktop notifications even when you&apos;re in a different tab or window.
                  </Text>
                </Box>
                <Switch.Root
                  checked={chatPrefs.browserEnabled}
                  onCheckedChange={(e) => handleChatPrefChange("browserEnabled", e.checked)}
                  disabled={browserPermission === "denied"}
                >
                  <Switch.HiddenInput />
                  <Switch.Control>
                    <Switch.Thumb />
                  </Switch.Control>
                </Switch.Root>
              </HStack>
              {browserPermission === "default" && chatPrefs.browserEnabled && (
                <Button size="sm" colorPalette="blue" variant="outline" onClick={handleRequestBrowserPermission} mt={2}>
                  Enable Browser Notifications
                </Button>
              )}
              {browserPermission === "denied" && (
                <Text fontSize="sm" color="fg.error" mt={2}>
                  Browser notifications are blocked. Please enable them in your browser settings.
                </Text>
              )}
              {browserPermission === "granted" && chatPrefs.browserEnabled && (
                <Text fontSize="sm" color="fg.success" mt={2}>
                  Browser notifications are enabled.
                </Text>
              )}
            </Box>

            {/* Sound Notifications */}
            <Box p={4} borderWidth="1px" borderRadius="md" borderColor="border.subtle">
              <HStack justify="space-between" align="start" mb={2}>
                <Box flex={1}>
                  <HStack mb={1}>
                    <BsVolumeUp />
                    <Text fontWeight="medium">Sound Notifications</Text>
                  </HStack>
                  <Text fontSize="sm" color="fg.muted">
                    Play a sound when you receive a new message.
                  </Text>
                </Box>
                <Switch.Root
                  checked={chatPrefs.soundEnabled}
                  onCheckedChange={(e) => handleChatPrefChange("soundEnabled", e.checked)}
                >
                  <Switch.HiddenInput />
                  <Switch.Control>
                    <Switch.Thumb />
                  </Switch.Control>
                </Switch.Root>
              </HStack>
              {chatPrefs.soundEnabled && (
                <Box mt={3}>
                  <Text fontSize="sm" mb={2}>
                    Volume: {Math.round(chatPrefs.volume * 100)}%
                  </Text>
                  <Slider.Root
                    value={[chatPrefs.volume * 100]}
                    onValueChange={(e) => handleChatPrefChange("volume", e.value[0] / 100)}
                    min={0}
                    max={100}
                    step={10}
                    width="200px"
                  >
                    <Slider.Control>
                      <Slider.Track>
                        <Slider.Range />
                      </Slider.Track>
                      <Slider.Thumb index={0} />
                    </Slider.Control>
                  </Slider.Root>
                </Box>
              )}
            </Box>

            {/* Title Flash */}
            <Box p={4} borderWidth="1px" borderRadius="md" borderColor="border.subtle">
              <HStack justify="space-between" align="center">
                <Box flex={1}>
                  <Text fontWeight="medium" mb={1}>
                    Title Flashing
                  </Text>
                  <Text fontSize="sm" color="fg.muted">
                    Flash the browser tab title when you have unread messages.
                  </Text>
                </Box>
                <Switch.Root
                  checked={chatPrefs.titleFlashEnabled}
                  onCheckedChange={(e) => handleChatPrefChange("titleFlashEnabled", e.checked)}
                >
                  <Switch.HiddenInput />
                  <Switch.Control>
                    <Switch.Thumb />
                  </Switch.Control>
                </Switch.Root>
              </HStack>
            </Box>

            {/* Favicon Badge */}
            <Box p={4} borderWidth="1px" borderRadius="md" borderColor="border.subtle">
              <HStack justify="space-between" align="center">
                <Box flex={1}>
                  <Text fontWeight="medium" mb={1}>
                    Favicon Badge
                  </Text>
                  <Text fontSize="sm" color="fg.muted">
                    Show an unread count badge on the browser tab icon.
                  </Text>
                </Box>
                <Switch.Root
                  checked={chatPrefs.faviconBadgeEnabled}
                  onCheckedChange={(e) => handleChatPrefChange("faviconBadgeEnabled", e.checked)}
                >
                  <Switch.HiddenInput />
                  <Switch.Control>
                    <Switch.Thumb />
                  </Switch.Control>
                </Switch.Root>
              </HStack>
            </Box>

            {/* Test Button */}
            <Button size="sm" variant="outline" onClick={handleTestNotification}>
              Test Notification
            </Button>
          </Stack>
        </Fieldset.Content>
      </Fieldset.Root>

      {/* Email Notification Preferences Section */}
      <Heading size="md" mb={4}>
        Email Notification Preferences
      </Heading>
      {formState === "error" && (
        <Text fontSize="sm" color="fg.error" role="alert">
          Your email notification settings could not be loaded. Close and reopen Notification Settings to try again.
        </Text>
      )}
      {formState === "loading" && (
        <Text fontSize="sm" color="fg.muted">
          Loading your email notification settings...
        </Text>
      )}
      {formState === "ready" && (
        <Fieldset.Root>
          <Fieldset.Content>
            <Stack spaceY={6}>
              <Field
                label="Discussion Board Notifications"
                helperText="Choose how you want to receive email notifications for discussion board activity. Following a topic notifies you of new posts only. Following a post notifies you of all replies to that post."
              >
                <NativeSelect.Root>
                  <NativeSelect.Field
                    value={preferences.discussion_notification || "immediate"}
                    onChange={(e) => {
                      setPreferences((prev) => ({
                        ...prev,
                        discussion_notification: e.target.value as "immediate" | "digest" | "disabled"
                      }));
                    }}
                  >
                    <option value="immediate">
                      Immediate: Receive emails as soon as new posts or replies are made.
                    </option>
                    <option value="digest">Digest: Receive a summary of discussion activity.</option>
                    <option value="disabled">Disabled: No email notifications for discussion board activity.</option>
                  </NativeSelect.Field>
                </NativeSelect.Root>
              </Field>
              {isInstructorOrGrader && (
                <>
                  <Field
                    label="Help Request Creation Notifications"
                    helperText={`Choose how you want to be notified when new help requests are created in your class. ${helpNotChosenDefaultText}`}
                  >
                    <NativeSelect.Root>
                      <NativeSelect.Field
                        value={preferences.help_request_creation_notification}
                        onChange={(e) => {
                          setPreferences((prev) => ({
                            ...prev,
                            help_request_creation_notification: e.target.value as "all" | "only_active_queue" | "none"
                          }));
                        }}
                      >
                        <option value="all">All: Get notified for all help request creations.</option>
                        <option value="only_active_queue">
                          Only active queue: Get notified for help requests in your active queue.
                        </option>
                        <option value="none">None: No notifications for help request creations.</option>
                      </NativeSelect.Field>
                    </NativeSelect.Root>
                  </Field>
                  {user?.id && <HelpQueueNotificationOverrides classId={classId} userId={user.id} />}
                  <Field
                    label="Regrade Request Notifications"
                    helperText={`Choose whether you are notified about new comments on regrade requests you are assigned to or have commented on. ${regradeNotChosenDefaultText}`}
                  >
                    <NativeSelect.Root>
                      <NativeSelect.Field
                        value={preferences.regrade_request_notification || "all"}
                        onChange={(e) => {
                          setPreferences((prev) => ({
                            ...prev,
                            regrade_request_notification: e.target.value as "all" | "none"
                          }));
                        }}
                      >
                        {/* Only notify_regrade_request_participants() reads this setting. The
                            notifications update_regrade_request_status() sends when a request is
                            opened or escalated do not, so the options say nothing about them. */}
                        <option value="all">
                          All: Get a notification and an email when someone else comments on these regrade requests.
                        </option>
                        <option value="none">
                          None: No notifications or emails about new comments. This setting does not affect
                          notifications about opened or escalated requests.
                        </option>
                      </NativeSelect.Field>
                    </NativeSelect.Root>
                  </Field>
                  {hasDiscordLinked && (
                    <Field
                      label="Discussion Discord Notifications"
                      helperText="Control Discord notifications for new discussion threads posted to Discord-linked topics."
                    >
                      <NativeSelect.Root>
                        <NativeSelect.Field
                          value={preferences.discussion_discord_notification || "all"}
                          onChange={(e) => {
                            setPreferences((prev) => ({
                              ...prev,
                              discussion_discord_notification: e.target.value as "all" | "followed_only" | "none"
                            }));
                          }}
                        >
                          <option value="all">All: See Discord messages for all new discussion threads.</option>
                          <option value="followed_only">
                            Followed only: Only see Discord messages for topics you follow.
                          </option>
                          <option value="none">None: Don&apos;t show me Discord notifications for discussions.</option>
                        </NativeSelect.Field>
                      </NativeSelect.Root>
                    </Field>
                  )}
                </>
              )}
            </Stack>
            <Button onClick={handleSave} loading={isLoading} colorPalette="green">
              Save Preferences
            </Button>
          </Fieldset.Content>
        </Fieldset.Root>
      )}
    </Box>
  );
}
