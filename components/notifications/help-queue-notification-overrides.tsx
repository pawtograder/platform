"use client";

import { Field } from "@/components/ui/field";
import { toaster } from "@/components/ui/toaster";
import { useViewerErrorRole } from "@/hooks/useStaffErrorRole";
import { getUserFacingErrorMessage } from "@/lib/studentFacingErrorMessages";
import { createClient } from "@/utils/supabase/client";
import type { Database } from "@/utils/supabase/SupabaseTypes";
import { Box, Fieldset, NativeSelect, Stack, Text } from "@chakra-ui/react";
import { useList } from "@refinedev/core";
import { useMemo, useState } from "react";

type HelpRequestCreationNotification = Database["public"]["Enums"]["help_request_creation_notification"];

type QueueRow = { id: number; name: string; is_active: boolean; ordinal: number };
type OverrideRow = { help_queue_id: number; setting: HelpRequestCreationNotification };

/** Value of the "no override" option; the RPC removes the override when it gets no setting. */
const CLASS_WIDE = "";

/**
 * Per-queue help request creation notification overrides (#1015), listed under the class-wide
 * "Help Request Creation Notifications" setting. Each queue's select either follows the class-wide
 * setting or replaces it for that queue. Saved immediately through set_help_queue_notification_override;
 * the database applies the result in create_help_request_notification and the email digest.
 * Demo queues are left out because they never send notifications.
 */
export default function HelpQueueNotificationOverrides({ classId, userId }: { classId: number; userId: string }) {
  const errorRole = useViewerErrorRole();
  // The save in flight, if any. Saves run one at a time: every select is disabled until the current
  // one finishes, so an older choice can never be applied after a newer one. The queue being saved
  // shows the chosen value meanwhile.
  const [saving, setSaving] = useState<{ queueId: number; value: string } | null>(null);

  const queuesQuery = useList<QueueRow>({
    resource: "help_queues",
    meta: { select: "id, name, is_active, ordinal" },
    filters: [
      { field: "class_id", operator: "eq", value: classId },
      { field: "is_demo", operator: "eq", value: false }
    ],
    sorters: [
      { field: "ordinal", order: "asc" },
      { field: "name", order: "asc" }
    ],
    pagination: { mode: "off" },
    queryOptions: { enabled: Number.isFinite(classId), refetchOnMount: "always" }
  });

  const overridesQuery = useList<OverrideRow>({
    resource: "help_queue_notification_overrides",
    meta: { select: "help_queue_id, setting" },
    filters: [
      { field: "user_id", operator: "eq", value: userId },
      { field: "class_id", operator: "eq", value: classId }
    ],
    pagination: { mode: "off" },
    queryOptions: { enabled: Boolean(userId) && Number.isFinite(classId), refetchOnMount: "always" }
  });

  const overrideRows = overridesQuery.data?.data;
  const overrideByQueue = useMemo(() => {
    const map = new Map<number, HelpRequestCreationNotification>();
    for (const row of overrideRows ?? []) map.set(row.help_queue_id, row.setting);
    return map;
  }, [overrideRows]);

  const queues = queuesQuery.data?.data;
  // Both lists must be in before anything is shown: a queue with an override would otherwise read
  // "Class-wide setting" until (or, if the override query failed, instead of) its stored value, and
  // a failed queue query would look like a class with no queues. "In" means fetched since this list
  // mounted: on reopening the dialog the query cache still holds the lists from last time, which
  // may predate a change made in another tab.
  const fetched = queuesQuery.isFetchedAfterMount && overridesQuery.isFetchedAfterMount;
  const loadFailed = fetched && (queuesQuery.isError || overridesQuery.isError);
  const loaded = fetched && queues !== undefined && overrideRows !== undefined;

  const handleChange = async (queue: QueueRow, value: string) => {
    if (saving) return;
    setSaving({ queueId: queue.id, value });
    try {
      const { error } = await createClient().rpc("set_help_queue_notification_override", {
        p_help_queue_id: queue.id,
        // Omitted for "Class-wide setting", which removes the override.
        ...(value === CLASS_WIDE ? {} : { p_setting: value as HelpRequestCreationNotification })
      });
      if (error) throw error;
      // Report Saved only next to a list that shows it. If the reload fails the list is replaced by
      // the load error above, and the toast says the choice was saved but could not be shown.
      const refreshed = await overridesQuery.refetch();
      if (refreshed.isError) {
        toaster.error({
          title: "Error",
          description: `The setting for ${queue.name} was saved, but your per-queue settings could not be reloaded. Close and reopen Notification Settings to see them.`
        });
        return;
      }
      toaster.success({
        title: "Saved",
        description:
          value === CLASS_WIDE
            ? `${queue.name} now follows your class-wide setting.`
            : `Notification setting for ${queue.name} saved.`
      });
    } catch (error) {
      toaster.error({
        title: "Error",
        description: `Failed to save the setting for ${queue.name}: ${getUserFacingErrorMessage(error, { role: errorRole })}`
      });
    } finally {
      setSaving(null);
    }
  };

  return (
    <Box data-testid="help-queue-notification-overrides">
      <Fieldset.Root>
        <Fieldset.Legend fontWeight="medium" fontSize="sm">
          Per-queue overrides
        </Fieldset.Legend>
        <Fieldset.HelperText fontSize="sm" color="fg.muted">
          Choose a different help request notification setting for individual queues. A queue set to Class-wide setting
          follows the setting above. Changes here are saved as soon as you choose them.
        </Fieldset.HelperText>
        <Fieldset.Content>
          {loadFailed ? (
            <Text fontSize="sm" color="fg.error" role="alert">
              Your per-queue settings could not be loaded. Close and reopen Notification Settings to try again.
            </Text>
          ) : !loaded ? (
            <Text fontSize="sm" color="fg.muted">
              Loading queues...
            </Text>
          ) : queues.length === 0 ? (
            <Text fontSize="sm" color="fg.muted">
              This class has no office hours queues.
            </Text>
          ) : (
            <Stack gap={3}>
              {queues.map((queue) => (
                <Field
                  key={queue.id}
                  label={queue.is_active ? queue.name : `${queue.name} (inactive)`}
                  disabled={saving !== null}
                >
                  <NativeSelect.Root size="sm" disabled={saving !== null}>
                    <NativeSelect.Field
                      value={
                        saving?.queueId === queue.id ? saving.value : (overrideByQueue.get(queue.id) ?? CLASS_WIDE)
                      }
                      onChange={(e) => void handleChange(queue, e.target.value)}
                    >
                      <option value={CLASS_WIDE}>Class-wide setting</option>
                      <option value="all">All help requests in this queue</option>
                      <option value="only_active_queue">Only while I am working this queue</option>
                      <option value="none">None for this queue</option>
                    </NativeSelect.Field>
                  </NativeSelect.Root>
                </Field>
              ))}
            </Stack>
          )}
        </Fieldset.Content>
      </Fieldset.Root>
    </Box>
  );
}
