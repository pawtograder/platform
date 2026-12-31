/**
 * #998: the Student/Group cell in both staff regrade tables must center its contents vertically so
 * a one-line name lines up with the taller Open button and the rest of the row.
 */
import fs from "node:fs";
import path from "node:path";
import React from "react";
import { render, screen } from "@testing-library/react";
import { ChakraProvider, defaultSystem } from "@chakra-ui/react";
import { StudentOrGroupCell } from "@/components/regrade-requests/InstructorRegradeTableShared";

function renderCell(props: React.ComponentProps<typeof StudentOrGroupCell>) {
  return render(
    <ChakraProvider value={defaultSystem}>
      <StudentOrGroupCell {...props} />
    </ChakraProvider>
  );
}

describe("StudentOrGroupCell", () => {
  it("centers the name and the Open link vertically", () => {
    renderCell({
      profileName: "Ada Lovelace",
      link: { courseId: 1, assignmentId: 2, submissionId: 3, regradeRequestId: 4 }
    });
    const row = screen.getByText("Ada Lovelace").parentElement as HTMLElement;
    expect(row).toHaveStyle({ alignItems: "center" });
    expect(row).not.toHaveStyle({ alignItems: "flex-start" });
    expect(screen.getByRole("link", { name: /open/i })).toHaveAttribute(
      "href",
      "/course/1/assignments/2/submissions/3/files#regrade-request-4"
    );
  });

  it("renders group members without a link when none is given", () => {
    renderCell({
      assignmentGroupsMembers: [{ profiles: { name: "A" } }, { profiles: { name: "B" } }]
    });
    expect(screen.getByText("Group: A, B")).toBeInTheDocument();
    expect(screen.queryByRole("link")).toBeNull();
  });
});

describe("staff regrade tables", () => {
  const tables = [
    "app/course/[course_id]/manage/regrade-requests/CourseRegradeRequestsTable.tsx",
    "app/course/[course_id]/manage/assignments/[assignment_id]/regrade-requests/RegradeRequestsTable.tsx"
  ];

  it.each(tables)("%s renders the shared centered cell for the Student/Group column", (file) => {
    const source = fs.readFileSync(path.join(process.cwd(), file), "utf8");
    const studentColumnMatch = source.match(/id:\s*"student"[\s\S]*?enableColumnFilter/);
    expect(studentColumnMatch).not.toBeNull();
    const studentColumn = studentColumnMatch![0];
    expect(studentColumn).toContain("<StudentOrGroupCell");
    expect(studentColumn).not.toContain('align="flex-start"');
  });
});
