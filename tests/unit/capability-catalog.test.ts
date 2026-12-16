import {
  CAPABILITY_CATALOG,
  groupCapabilities,
  MANAGE_ASSIGNMENTS_CAPABILITIES
} from "@/app/course/[course_id]/manage/course/roles/capabilityCatalog";

const row = (name: string) => ({ name, description: `Description of ${name}` });

test("groups known capabilities by app area and section, in app order", () => {
  const groups = groupCapabilities([
    row("manage_flashcards"),
    row("handle_regrades"),
    row("manage_assignments"),
    row("manage_gradebook")
  ]);
  expect(groups.map((group) => group.area)).toEqual(["Manage Assignments", "Gradebook", "Course Settings"]);
  expect(groups[0].sections.find((section) => section.name === "Grading")?.capabilities[0]).toEqual({
    name: "handle_regrades",
    label: "Manage regrade requests",
    info: CAPABILITY_CATALOG.handle_regrades.info
  });
});

test("keeps unknown database capabilities in Other with their description", () => {
  expect(groupCapabilities([row("future_action")])).toEqual([
    {
      area: "Other",
      sections: [
        {
          name: "Other capabilities",
          capabilities: [{ name: "future_action", label: "Future action", info: "Description of future_action" }]
        }
      ]
    }
  ]);
});

test("never offers manage_roles or capabilities absent from the database", () => {
  expect(groupCapabilities([row("manage_roles")])).toEqual([]);
  expect(groupCapabilities([])).toEqual([]);
  const groups = groupCapabilities(Object.keys(CAPABILITY_CATALOG).map(row));
  expect(groups.flatMap((group) => group.sections.flatMap((section) => section.capabilities))).toHaveLength(
    Object.keys(CAPABILITY_CATALOG).length
  );
});

test("grading assignments sit with the other grading capabilities", () => {
  const groups = groupCapabilities([row("manage_review_assignments"), row("grade_submissions")]);
  expect(groups[0].sections).toEqual([
    {
      name: "Grading",
      capabilities: [
        expect.objectContaining({ name: "manage_review_assignments", label: "Manage grading assignments" }),
        expect.objectContaining({ name: "grade_submissions", label: "Grade submissions" })
      ]
    }
  ]);
});

test("the Manage Assignments tab follows every capability in its area, and only those", () => {
  expect([...MANAGE_ASSIGNMENTS_CAPABILITIES].sort()).toEqual(
    [
      "grade_submissions",
      "grant_extensions",
      "handle_regrades",
      "manage_assignments",
      "manage_groups",
      "manage_prairietest_exams",
      "manage_review_assignments",
      "manage_rubrics",
      "manage_student_repositories",
      "publish_groups",
      "release_grades"
    ].sort()
  );
});
