/** Who a group membership notification says added the member (#1278). */
import { ChakraProvider, defaultSystem } from "@chakra-ui/react";
import { render } from "@testing-library/react";

import NotificationTeaser from "@/components/notifications/notification-teaser";
import type { Notification } from "@/utils/supabase/DatabaseTypes";

let mockNotification: Notification;
jest.mock("@/hooks/useNotifications", () => ({ useNotification: () => mockNotification }));
jest.mock("@/components/ui/markdown", () => ({
  __esModule: true,
  default: ({ children }: { children: string }) => <div>{children}</div>
}));
jest.mock("next/navigation", () => ({
  useParams: () => ({ course_id: "1" }),
  useRouter: () => ({ push: jest.fn() })
}));
jest.mock("@/hooks/useUserProfiles", () => ({ useUserProfile: () => undefined }));

function teaser(overrides: Record<string, unknown>) {
  mockNotification = {
    id: 1,
    class_id: 1,
    viewed_at: null,
    created_at: "2026-12-29T00:00:00Z",
    body: {
      type: "assignment_group_member",
      action: "join",
      added_by: "p-ada",
      added_by_name: "Ada",
      profile_id: "p-grace",
      name: "Grace",
      assignment_id: 2,
      assignment_name: "HW1",
      assignment_group_name: "blue",
      assignment_group_id: 3,
      ...overrides
    }
  } as unknown as Notification;
  const { container } = render(
    <ChakraProvider value={defaultSystem}>
      <NotificationTeaser notification_id={1} markAsRead={jest.fn()} dismiss={jest.fn()} />
    </ChakraProvider>
  );
  return container.textContent;
}

test("names the person who added the member", () => {
  expect(teaser({})).toContain("*(added by Ada)*");
});

test.each([
  ["added_by and the name are null", { added_by: null, added_by_name: null }],
  ["the name is missing", { added_by: null, added_by_name: undefined }],
  ["the name is blank", { added_by_name: " " }]
])("says an administrator when %s", (_label, body) => {
  expect(teaser(body)).toContain("*(added by an administrator)*");
});

test("a leave says nothing about who added the member", () => {
  expect(teaser({ action: "leave", added_by: null, added_by_name: null })).not.toContain("added by");
});
