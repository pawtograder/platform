import { ChakraProvider, defaultSystem } from "@chakra-ui/react";
import { render, screen } from "@testing-library/react";
import type { ReactNode } from "react";

jest.mock("@/components/bugReport/ReportBlock", () => ({
  ReportBlock: ({ children }: { children: ReactNode }) => <>{children}</>
}));
jest.mock("@/components/discussion/ErrorPinCallout", () => ({ ErrorPinCallout: () => null }));
jest.mock("@/components/submission-results/TestResultOutput", () => ({ TestResultOutput: () => null }));
jest.mock("@/components/submission-results/GenericBuildError", () => ({ GenericBuildError: () => null }));

import AutograderSection, { type AutograderSectionProps } from "@/components/grade/AutograderSection";

type GraderResults = NonNullable<AutograderSectionProps["graderResults"]>;

function renderSection(results: Partial<GraderResults>) {
  const graderResults = {
    id: 1,
    score: 0,
    max_score: 100,
    errors: null,
    lint_output: "",
    grader_result_tests: [],
    grader_result_output: [],
    ...results
  } as unknown as GraderResults;
  return render(
    <ChakraProvider value={defaultSystem}>
      <AutograderSection
        graderResults={graderResults}
        errorPinMatches={new Map()}
        submissionId={1}
        classId={1}
        assignmentId={1}
      />
    </ChakraProvider>
  );
}

describe("AutograderSection score for a failed run (#1201 review)", () => {
  it("shows Error, not the placeholder 0 / 100, when the run failed", () => {
    renderSection({ errors: { error: "Workflow ended without a grader run" } });
    expect(screen.getByTestId("autograder-section-error")).toHaveTextContent("Error");
    expect(screen.queryByText("0 / 100")).not.toBeInTheDocument();
  });

  it("shows a genuine zero", () => {
    renderSection({ score: 0, max_score: 10, errors: null });
    expect(screen.getByTestId("autograder-section-score")).toHaveTextContent("0 / 10");
    expect(screen.queryByTestId("autograder-section-error")).not.toBeInTheDocument();
  });

  it("shows a score kept with a warning", () => {
    renderSection({ score: 7, max_score: 10, errors: { is_warning: true, message: "Empty run discarded" } });
    expect(screen.getByTestId("autograder-section-score")).toHaveTextContent("7 / 10");
  });
});
