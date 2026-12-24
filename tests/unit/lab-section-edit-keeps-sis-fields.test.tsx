/**
 * Editing a lab section's time zone must not touch its SIS fields (#986 review). The edit dialog
 * has no input for campus, meeting_times or sis_crn; it used to write all three as NULL on every
 * update, so setting the zone on an imported Oakland section erased its campus and meeting times.
 *
 * TableController.update sends the partial row it is given as the UPDATE body
 * (`.update(row).eq("id", id)`), so a column missing from the payload keeps its stored value.
 */
import { ChakraProvider, defaultSystem } from "@chakra-ui/react";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";

const mockUpdate = jest.fn();
const mockRefetchAll = jest.fn();

jest.mock("next/navigation", () => ({ useParams: () => ({ course_id: "1" }) }));
jest.mock("@/components/ui/toaster", () => ({
  toaster: { error: jest.fn(), success: jest.fn(), create: jest.fn() }
}));
jest.mock("@/hooks/useCourseController", () => ({
  useCourse: () => ({ id: 1, time_zone: "America/New_York" }),
  useCourseController: () => ({
    userRolesWithProfiles: {},
    labSections: { update: (...args: unknown[]) => mockUpdate(...args) },
    labSectionMeetings: { refetchAll: () => mockRefetchAll() }
  })
}));
jest.mock("@/lib/TableController", () => ({ useListTableControllerValues: () => [] }));
jest.mock("@/utils/supabase/client", () => {
  const ok = Promise.resolve({ data: [{ id: "leader-1", name: "Lab Leader" }], error: null });
  const client = {
    from: () => ({
      select: () => ({ in: () => ok }),
      delete: () => ({ eq: () => Promise.resolve({ error: null }) }),
      insert: () => Promise.resolve({ error: null })
    })
  };
  return { createClient: () => client };
});

import {
  CreateLabSectionModal,
  type EditLabSectionData
} from "@/app/course/[course_id]/manage/course/lab-sections/CreateLabSectionModal";

// An SIS-imported section as stored.
const STORED_ROW = {
  id: 7,
  class_id: 1,
  name: "Oakland Lab",
  day_of_week: "monday" as const,
  start_time: "16:00",
  end_time: "17:00",
  time_zone: null,
  meeting_location: "Oakland 101",
  description: null,
  campus: "Oakland",
  meeting_times: "M 4:00-5:00 PM",
  sis_crn: 12345
};

const INITIAL_DATA: EditLabSectionData = {
  id: STORED_ROW.id,
  name: STORED_ROW.name,
  day_of_week: STORED_ROW.day_of_week,
  start_time: STORED_ROW.start_time,
  end_time: STORED_ROW.end_time,
  time_zone: "",
  lab_leader_ids: ["leader-1"],
  meeting_location: STORED_ROW.meeting_location,
  description: "",
  sis_crn: STORED_ROW.sis_crn
};

beforeEach(() => {
  mockUpdate.mockReset().mockResolvedValue({});
  mockRefetchAll.mockReset();
});

test("changing only the time zone keeps the section's campus and meeting times", async () => {
  render(
    <ChakraProvider value={defaultSystem}>
      <CreateLabSectionModal isOpen onClose={jest.fn()} onSuccess={jest.fn()} initialData={INITIAL_DATA} />
    </ChakraProvider>
  );

  const zone = (await screen.findByLabelText("Time Zone")) as HTMLSelectElement;
  // Changing the zone moves this section's lab-based deadlines (#1529 review, item 1).
  expect(screen.getByText(/lab-based assignment deadlines for this section are recalculated/i)).toBeInTheDocument();
  await waitFor(() => expect(zone.value).toBe(""));
  fireEvent.change(zone, { target: { value: "America/Los_Angeles" } });
  fireEvent.click(screen.getByRole("button", { name: "Update" }));

  await waitFor(() => expect(mockUpdate).toHaveBeenCalledTimes(1));
  const [id, payload] = mockUpdate.mock.calls[0];
  expect(id).toBe(7);
  expect(payload).toMatchObject({ time_zone: "America/Los_Angeles", start_time: "16:00", end_time: "17:00" });
  for (const sisField of ["campus", "meeting_times", "sis_crn"]) {
    expect(payload).not.toHaveProperty(sisField);
  }

  // What the row looks like after the UPDATE.
  expect({ ...STORED_ROW, ...payload }).toMatchObject({
    time_zone: "America/Los_Angeles",
    campus: "Oakland",
    meeting_times: "M 4:00-5:00 PM",
    sis_crn: 12345
  });
});
