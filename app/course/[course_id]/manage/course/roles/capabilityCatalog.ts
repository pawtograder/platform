import { capabilityLabel, INSTRUCTOR_ONLY_CAPABILITY } from "@/lib/classRoles";

export const CAPABILITY_AREAS = [
  "Manage Assignments",
  "Gradebook",
  "Office Hours",
  "Discussion",
  "Surveys",
  "Polls",
  "Course Settings"
] as const;
type CapabilityArea = (typeof CAPABILITY_AREAS)[number];
export type CapabilityCopy = { area: CapabilityArea; section: string; label: string; info: string };

// Includes capabilities in pending area PRs. Only database rows are rendered. Each label names the
// page the capability opens, and each info text says what it allows there.
export const CAPABILITY_CATALOG = {
  manage_assignments: {
    area: "Manage Assignments",
    section: "Assignments",
    label: "Manage assignments",
    info: "Allows creating and editing assignments, including their autograder settings, in Manage Assignments. Also allows syncing student repositories on the Repository Status page, and opening the Test Assignment and Test Insights pages."
  },
  manage_rubrics: {
    area: "Manage Assignments",
    section: "Rubrics",
    label: "Configure rubrics",
    info: "Allows creating and editing grading rubrics on the Configure Rubric page."
  },
  manage_groups: {
    area: "Manage Assignments",
    section: "Groups",
    label: "Manage groups",
    info: "Allows assigning group mentors and copying groups from another assignment on the Manage Groups page."
  },
  publish_groups: {
    area: "Manage Assignments",
    section: "Groups",
    label: "Publish groups",
    info: "Allows creating and editing groups and moving students between them on the Manage Groups page. Publishing these changes still requires an instructor."
  },
  manage_review_assignments: {
    area: "Manage Assignments",
    section: "Grading",
    label: "Manage grading assignments",
    info: "Allows creating, editing, deleting and clearing grading assignments on the Grading Assignments page."
  },
  grade_submissions: {
    area: "Manage Assignments",
    section: "Grading",
    label: "Grade submissions",
    info: "Allows grading student submissions with the assignment's rubric, and trying the assignment on the Test Assignment page."
  },
  release_grades: {
    area: "Manage Assignments",
    section: "Grading",
    label: "Release grades",
    info: "Allows releasing and unreleasing grades, and changing a grade after it is released."
  },
  handle_regrades: {
    area: "Manage Assignments",
    section: "Grading",
    label: "Manage regrade requests",
    info: "Allows responding to student regrade requests on the Manage Regrade Requests page."
  },
  grant_extensions: {
    area: "Manage Assignments",
    section: "Grading",
    label: "Manage due date exceptions",
    info: "Allows granting students due date exceptions on the Manage Due Date Exceptions page."
  },
  manage_prairietest_exams: {
    area: "Manage Assignments",
    section: "Exams",
    label: "Manage PrairieTest exams",
    info: "Allows configuring the course's PrairieTest webhook, linking assignments to PrairieTest exams, viewing CBTF sessions and webhook deliveries, managing DAS and manual exam-window overrides, and unfreezing submissions held for an exam."
  },
  manage_student_repositories: {
    area: "Manage Assignments",
    section: "Repository status",
    label: "Manage repository status",
    info: "Allows retrying repository creation and fixing permissions on the Repository Status page. Also allows cleaning up individual repositories, which deletes their submissions and archives the repositories."
  },
  manage_gradebook: {
    area: "Gradebook",
    section: "Grades",
    label: "Manage gradebook",
    info: "Allows viewing the staff Gradebook, creating and arranging columns, importing and releasing grades, and overriding scores. Also shows private grades on student profiles."
  },
  help_students: {
    area: "Office Hours",
    section: "Help requests",
    label: "Help students",
    info: "Allows taking, assigning, resolving and moderating help requests in Office Hours, chatting as staff, managing queues and recording karma notes."
  },
  manage_office_hours: {
    area: "Office Hours",
    section: "Settings",
    label: "Manage office hours",
    info: "Allows creating and editing help request templates and instructor settings in Office Hours."
  },
  moderate_discussion: {
    area: "Discussion",
    section: "Posts",
    label: "Moderate discussion",
    info: "Allows pinning, editing, answering, merging, moving and hiding posts in Discussion."
  },
  send_announcements: {
    area: "Course Settings",
    section: "Emailer",
    label: "Send announcements",
    info: "Allows sending emails to the class from the Emailer page in Course Settings."
  },
  manage_surveys: {
    area: "Surveys",
    section: "Surveys",
    label: "Manage surveys",
    info: "Allows creating, editing, publishing, closing, deleting and assigning surveys on the Surveys page."
  },
  run_polls: {
    area: "Polls",
    section: "Live polls",
    label: "Run polls",
    info: "Allows creating, editing, opening, closing and deleting live polls on the Polls page."
  },
  manage_roster: {
    area: "Course Settings",
    section: "Enrollments and sections",
    label: "Manage enrollments",
    info: "Allows adding, removing and inviting students in Course Settings > Enrollments, managing lab sections and renaming class sections. Changing staff roles still requires an instructor."
  },
  manage_flashcards: {
    area: "Course Settings",
    section: "Flashcard decks",
    label: "Manage flashcard decks",
    info: "Allows creating, editing and deleting decks and cards in Course Settings > Flashcard Decks."
  }
} satisfies Record<string, CapabilityCopy>;

/** The capabilities on the Manage Assignments area. Holding any one shows its tab and pages. */
export const MANAGE_ASSIGNMENTS_CAPABILITIES: readonly string[] = Object.entries(CAPABILITY_CATALOG)
  .filter(([, copy]) => copy.area === "Manage Assignments")
  .map(([name]) => name);

export type CapabilityGroup = {
  area: CapabilityArea | "Other";
  sections: { name: string; capabilities: { name: string; label: string; info: string }[] }[];
};

export function groupCapabilities(rows: readonly { name: string; description: string }[]): CapabilityGroup[] {
  const catalog = new Map<string, CapabilityCopy>(Object.entries(CAPABILITY_CATALOG));
  const groups: CapabilityGroup[] = [];
  for (const area of [...CAPABILITY_AREAS, "Other"] as const) {
    const sections = new Map<string, CapabilityGroup["sections"][number]>();
    // Catalog order keeps related actions together, regardless of database row order.
    const names = [
      ...Object.keys(CAPABILITY_CATALOG),
      ...rows
        .map((row) => row.name)
        .filter((name) => !catalog.has(name))
        .sort()
    ];
    const byName = new Map(rows.map((row) => [row.name, row]));
    for (const name of names) {
      const row = byName.get(name);
      if (!row || name === INSTRUCTOR_ONLY_CAPABILITY) continue;
      const copy = catalog.get(name);
      if ((copy?.area ?? "Other") !== area) continue;
      const sectionName = copy?.section ?? "Other capabilities";
      let section = sections.get(sectionName);
      if (!section) {
        section = { name: sectionName, capabilities: [] };
        sections.set(sectionName, section);
      }
      section.capabilities.push({
        name,
        label: copy?.label ?? capabilityLabel(name),
        info: copy?.info ?? row.description
      });
    }
    if (sections.size) groups.push({ area, sections: [...sections.values()] });
  }
  return groups;
}
