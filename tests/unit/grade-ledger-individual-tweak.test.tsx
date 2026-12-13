/**
 * The Grade page's ledger lists a student's individual (per-student) tweak as its own term, apart
 * from hand grading and the shared tweak, so the breakdown adds up to the total and agrees with the
 * hand-grading section. Before, the individual tweak was folded into "hand grading".
 */
import { render, screen } from "@testing-library/react";
import { ChakraProvider, defaultSystem } from "@chakra-ui/react";
import GradeAdjustments from "@/components/grade/GradeAdjustments";
import GradeLedgerHeader from "@/components/grade/GradeLedgerHeader";

function renderInChakra(ui: React.ReactElement) {
  return render(<ChakraProvider value={defaultSystem}>{ui}</ChakraProvider>);
}

describe("GradeLedgerHeader", () => {
  it("shows the individual adjustment as its own term", () => {
    renderInChakra(
      <GradeLedgerHeader
        assignmentTitle="HW 1"
        submissionOrdinal={null}
        submittedAt={null}
        released
        total={16}
        totalPossible={20}
        autoEarned={5}
        autoMax={5}
        handContribution={8}
        tweak={1}
        individualTweak={2}
        hasAutograder
        hasHandGrading
      />
    );
    expect(
      screen.getByText("= 5 autograder + 8 hand grading + 1 adjustment + 2 individual adjustment")
    ).toBeInTheDocument();
  });

  it("omits the term when there is no individual adjustment", () => {
    renderInChakra(
      <GradeLedgerHeader
        assignmentTitle="HW 1"
        submissionOrdinal={null}
        submittedAt={null}
        released
        total={13}
        totalPossible={20}
        autoEarned={5}
        autoMax={5}
        handContribution={8}
        tweak={0}
        hasAutograder
        hasHandGrading
      />
    );
    expect(screen.getByText("= 5 autograder + 8 hand grading")).toBeInTheDocument();
  });
});

describe("GradeAdjustments", () => {
  it("lists an individual adjustment even when there is no shared one", () => {
    renderInChakra(<GradeAdjustments tweak={0} tweakNote={null} individualTweak={-2} />);
    expect(screen.getByText("Individual adjustment")).toBeInTheDocument();
    expect(screen.getByText("−2")).toBeInTheDocument();
    expect(screen.queryByText("Adjustments")).not.toBeInTheDocument();
  });

  it("lists the shared and individual adjustments separately", () => {
    renderInChakra(<GradeAdjustments tweak={1} tweakNote="Late" individualTweak={2} />);
    expect(screen.getByText("Adjustments")).toBeInTheDocument();
    expect(screen.getByText("+1")).toBeInTheDocument();
    expect(screen.getByText("Individual adjustment")).toBeInTheDocument();
    expect(screen.getByText("+2")).toBeInTheDocument();
  });

  it("renders nothing without any adjustment", () => {
    const { container } = renderInChakra(<GradeAdjustments tweak={0} tweakNote={null} individualTweak={0} />);
    expect(container.textContent).toBe("");
  });
});
