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
import { useCreate, useList, useUpdate } from "@refinedev/core";
import { useParams } from "next/navigation";
import { useCallback, useEffect, useRef, useState } from "react";
import { BsBell, BsVolumeUp } from "react-icons/bs";
import { getUserFacingErrorMessage } from "@/lib/studentFacingErrorMessages";
import HelpQueueNotificationOverrides from "./help-queue-notification-overrides";
import { useViewerErrorRole } from "@/hooks/useStaffErrorRole";
import { createClient } from "@/utils/supabase/client";

/** The email settings this form edits. Save writes only the ones the user changed. */
const EMAIL_FIELDS = [
  "help_request_creation_notification",
  "regrade_request_notification",
  "discussion_notification",
  "discussion_discord_notification"
] as const;
type EmailSettings = Pick<
  NotificationPreferences & {
    discussion_notification?: "immediate" | "digest" | "disabled";
    discussion_discord_notification?: "all" | "followed_only" | "none";
  },
  (typeof EMAIL_FIELDS)[number]
>;

function emailSettingsOf(prefs: EmailSettings): EmailSettings {
  return {
    help_request_creation_notification: prefs.help_request_creation_notification,
    regrade_request_notification: prefs.regrade_request_notification || "all",
    discussion_notification: prefs.discussion_notification || "immediate",
    discussion_discord_notification: prefs.discussion_discord_notification || "all"
  };
}

/** What the form shows when there is no saved row (staff also get the database's help request default). */
const DEFAULT_EMAIL_SETTINGS: EmailSettings = {
  help_request_creation_notification: "all",
  regrade_request_notification: "all",
  discussion_notification: "immediate",
  discussion_discord_notification: "all"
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

  const [preferences, setPreferences] = useState<
    NotificationPreferences & {
      discussion_notification?: "immediate" | "digest" | "disabled";
      discussion_discord_notification?: "all" | "followed_only" | "none";
    }
  >({
    /*
     * The table definition requires these fields, so we provide harmless defaults
     * that will be overwritten as soon as real data is loaded.
     */
    id: 0,
    created_at: new Date().toISOString(),
    user_id: user?.id || "",
    class_id: classId,
    ...DEFAULT_EMAIL_SETTINGS,
    updated_at: new Date().toISOString()
  });

  const [isLoading, setIsLoading] = useState(false);
  const hasAutoSaved = useRef(false);
  // The email form starts from the saved preferences row and, for staff with no row, the class-wide
  // help request default the database uses (none with Discord linked, otherwise all). It is not
  // shown, so nothing can be edited or saved, until those have loaded ("ready"); if either lookup
  // fails it stays hidden ("error"). Editing during loading, or guessing the default, let Save
  // write "all" over a muted setting (#1015). The row must come from a fetch made since the form
  // mounted: on reopening the dialog the query cache holds the row from last time, which may
  // predate a change made in another tab. Once ready, the form is not re-seeded by refetches.
  const [formState, setFormState] = useState<"loading" | "ready" | "error">("loading");
  // The settings the form was seeded with, or last saved. Save sends only the fields that differ
  // from these, so a setting the user did not touch here never overwrites one changed in another
  // tab while this form was open.
  const savedSettings = useRef<EmailSettings | null>(null);

  // Fetch existing preferences. The table allows more than one row per user and class; take the
  // latest-saved one, as help_request_creation_notification_setting() does in SQL.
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
    sorters: [
      { field: "updated_at", order: "desc" },
      { field: "id", order: "desc" }
    ],
    pagination: { pageSize: 1 },
    queryOptions: {
      enabled: Boolean(user?.id) && Number.isFinite(classId),
      refetchOnMount: "always"
    }
  });

  const { mutateAsync: createPreferences } = useCreate();
  const { mutateAsync: updatePreferences } = useUpdate();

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
      const current = emailSettingsOf(preferences);
      const changed: Partial<EmailSettings> = {};
      for (const field of EMAIL_FIELDS) {
        if (current[field] !== savedSettings.current?.[field]) {
          Object.assign(changed, { [field]: current[field] });
        }
      }

      let rowId = preferences.id;
      if (!rowId) {
        // No row when the form loaded; another tab may have saved one since. Update that one
        // rather than inserting a second row.
        const { data: latest, error: lookupError } = await createClient()
          .from("notification_preferences")
          .select("id")
          .eq("user_id", user.id)
          .eq("class_id", classId)
          .order("updated_at", { ascending: false })
          .order("id", { ascending: false })
          .limit(1);
        if (lookupError) throw lookupError;
        rowId = latest?.[0]?.id ?? 0;
      }

      if (rowId) {
        if (Object.keys(changed).length > 0) {
          await updatePreferences({
            resource: "notification_preferences",
            id: rowId,
            values: { ...changed, updated_at: new Date().toISOString() }
          });
        }
      } else {
        // A new row stores every setting, as shown in the form.
        const created = await createPreferences({
          resource: "notification_preferences",
          values: { user_id: user.id, class_id: classId, ...current }
        });
        rowId = (created?.data as { id?: number } | undefined)?.id ?? 0;
      }
      savedSettings.current = current;
      // The form is not re-seeded from later fetches, so keep the row's id: the next save then
      // updates it instead of looking it up again.
      if (rowId && rowId !== preferences.id) setPreferences((prev) => ({ ...prev, id: rowId }));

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
  }, [user?.id, preferences, classId, updatePreferences, createPreferences, errorRole]);

  const isInstructorOrGrader = useIsGraderOrInstructor();

  // Seed the form once, from the latest saved row or, without one, from the database default.
  useEffect(() => {
    if (formState !== "loading" || !preferencesFetched) return;
    if (preferencesLoadFailed) {
      setFormState("error");
      return;
    }
    const rows = existingPreferences?.data;
    if (rows === undefined) return;

    const row = rows[0] as
      | (NotificationPreferences & {
          discussion_notification?: "immediate" | "digest" | "disabled";
          discussion_discord_notification?: "all" | "followed_only" | "none";
        })
      | undefined;
    if (row) {
      savedSettings.current = emailSettingsOf(row);
      setPreferences({
        ...row,
        regrade_request_notification: row.regrade_request_notification || "all",
        // A deep link's discussion setting replaces the stored one (and is auto-saved below).
        discussion_notification: initialDiscussionNotification || row.discussion_notification || "immediate",
        discussion_discord_notification: row.discussion_discord_notification || "all"
      });
      setFormState("ready");
      return;
    }

    const withDeepLink = <T extends object>(prev: T) =>
      initialDiscussionNotification ? { ...prev, discussion_notification: initialDiscussionNotification } : prev;

    if (!isInstructorOrGrader || !Number.isFinite(classId)) {
      // Students have no help request setting.
      savedSettings.current = DEFAULT_EMAIL_SETTINGS;
      setPreferences(withDeepLink);
      setFormState("ready");
      return;
    }

    let cancelled = false;
    void (async () => {
      const { data, error } = await createClient().rpc("get_my_help_request_creation_notification_setting", {
        p_class_id: classId
      });
      if (cancelled) return;
      if (error || !data) {
        setFormState("error");
        return;
      }
      savedSettings.current = { ...DEFAULT_EMAIL_SETTINGS, help_request_creation_notification: data };
      setPreferences((prev) => ({ ...withDeepLink(prev), help_request_creation_notification: data }));
      setFormState("ready");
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

  // Auto-save if initialDiscussionNotification is provided via deep link
  useEffect(() => {
    if (
      initialDiscussionNotification &&
      user?.id &&
      formState === "ready" &&
      !hasAutoSaved.current &&
      preferences.discussion_notification === initialDiscussionNotification
    ) {
      // Only auto-save if the value differs from the stored one or if no preferences exist
      if (!preferences.id || savedSettings.current?.discussion_notification !== initialDiscussionNotification) {
        hasAutoSaved.current = true;
        handleSave();
      }
    }
  }, [
    initialDiscussionNotification,
    user?.id,
    formState,
    preferences.id,
    preferences.discussion_notification,
    handleSave
  ]);

  const discordHelperText = hasDiscordLinked
    ? "You have Discord linked. Default is NO email notifications (you'll receive Discord notifications instead)."
    : "If you link Discord, the default will be NO email notifications.";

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
                    helperText={`Choose how you want to be notified when new help requests are created in your class. ${discordHelperText}`}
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
                    helperText={`Choose how you want to be notified about regrade requests. ${discordHelperText}`}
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
                        <option value="all">All: Get notified for all regrade request activity.</option>
                        <option value="none">None: No email notifications for regrade requests.</option>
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
