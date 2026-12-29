import { Box, Text } from "@chakra-ui/react";
import Link from "@/components/ui/link";

/**
 * Explains where a queue's schedule comes from, for the create and edit queue dialogs (#745).
 *
 * Queues have no schedule field of their own: the staffing times shown on a queue come from the
 * course's office hours calendar. calendar-sync (`parseEventTitle`) stores the text inside a trailing
 * "(...)" of each event title as the event's queue_name, and the queue views keep an event when that
 * name equals the queue's name ignoring case (or when `resolved_help_queue_id` names the queue). Keep
 * this copy in step with that rule.
 */
export default function QueueScheduleHelp({ courseId }: { courseId: number | string }) {
  return (
    <Box data-testid="queue-schedule-help">
      <Text fontSize="sm" fontWeight="medium" mb={1}>
        Schedule
      </Text>
      <Text fontSize="sm">
        A queue&apos;s schedule comes from the course&apos;s office hours calendar, which is set under{" "}
        <Link href={`/course/${courseId}/manage/discord#calendar`} target="_blank" variant="underline">
          Course Settings → Integrations → Calendar
        </Link>
        .
      </Text>
      <Text fontSize="sm" color="fg.muted" mt={1}>
        An event appears on this queue&apos;s schedule when its title ends with the queue name in parentheses, such as
        &quot;Ada Lovelace (General Help)&quot; for a queue named General Help. Capitalization does not matter. Events
        without a matching queue name show on the course calendar but not on any queue.
      </Text>
    </Box>
  );
}
