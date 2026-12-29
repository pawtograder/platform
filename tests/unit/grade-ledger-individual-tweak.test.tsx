/**
 * The Grade page's ledger lists a student's individual (per-student) tweak as its own term, apart
 * from hand grading and the shared tweak, so the breakdown adds up to the total and agrees with the
 * hand-grading section. Before, the individual tweak was folded into "hand grading".
 */
import { render, screen } from "@testing-library/react";
import { ChakraProvider, defaultSystem } from "@chakra-ui/react";
import GradeAdjustments from "@/components/grade/GradeAdjustments";
import GradeLedgerHeader from "@/components/grade/GradeLedgerHeader";
import { gradeLedgerBreakdownFromReview, type HandGradingReviewFields } from "@/lib/rubric/perStudentGradingView";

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

describe("GradeLedgerHeader fed by gradeLedgerBreakdownFromReview (as the Grade page does)", () => {
  const ALICE = "alice";

  function renderLedger(review: HandGradingReviewFields, autograder: number) {
    const ledger = gradeLedgerBreakdownFromReview(review, ALICE, autograder)!;
    renderInChakra(
      <GradeLedgerHeader
        assignmentTitle="HW 1"
        submissionOrdinal={null}
        submittedAt={null}
        released
        total={ledger.total}
        totalPossible={40}
        autoEarned={ledger.auto}
        autoMax={20}
        handContribution={ledger.hand}
        tweak={ledger.tweak}
        individualTweak={ledger.individualTweak}
        hasAutograder
        hasHandGrading
      />
    );
  }

  it("shows a legacy individual_scores slice without an autograder term", () => {
    // Before: a headline of 8 over the breakdown "= 20 autograder + 8 hand grading".
    renderLedger({ total_score: 40, total_autograde_score: 20, tweak: 3, individual_scores: { [ALICE]: 8 } }, 20);
    expect(screen.getByText("8")).toBeInTheDocument();
    expect(screen.queryByText(/autograder \+/)).not.toBeInTheDocument();
  });

  it("counts every per-student tweak when the total falls back to total_score", () => {
    // total_score 18 = 5 autograder + 11 hand grading + 1 adjustment + (2 - 1) individual adjustment.
    renderLedger(
      { total_score: 18, total_autograde_score: 5, tweak: 1, per_student_tweaks: { [ALICE]: 2, bob: -1 } },
      5
    );
    expect(
      screen.getByText("= 5 autograder + 11 hand grading + 1 adjustment + 1 individual adjustment")
    ).toBeInTheDocument();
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
