/**
 * #985: `useRubricCheckInstances` returns a union of file, artifact, and submission comments.
 * Both `<RubricCheckComment>` call sites in `rubric-sidebar.tsx` must derive `comment_type`
 * from the comment shape so artifact-backed regrade requests look up `submission_artifact_comments`
 * and render their `#regrade-request-<id>` anchor.
 */
import fs from "node:fs";
import path from "node:path";
import React from "react";
import { ChakraProvider, defaultSystem } from "@chakra-ui/react";
import { render } from "@testing-library/react";
import type {
  SubmissionArtifactComment,
  SubmissionComments,
  SubmissionFileComment
} from "@/utils/supabase/DatabaseTypes";

const mockUseSubmissionCommentByType = jest.fn();

jest.mock("next/navigation", () => ({
  usePathname: () => "/course/7/assignments/42/submissions/99/files",
  useSearchParams: () => new URLSearchParams()
}));
jest.mock("@/components/ui/markdown", () => ({ __esModule: true, default: () => null }));
jest.mock("@/components/ui/message-input", () => ({ __esModule: true, default: () => null }));
jest.mock("@/components/ui/regrade-request-wrapper", () => ({
  __esModule: true,
  default: ({ children }: { children: React.ReactNode }) => <div>{children}</div>
}));
jest.mock("@/components/ui/toaster", () => ({ toaster: { error: jest.fn(), success: jest.fn(), create: jest.fn() } }));
jest.mock("@/hooks/useSubmission", () => ({
  useSubmissionCommentByType: (...args: unknown[]) => mockUseSubmissionCommentByType(...args),
  useSubmissionController: () => ({
    submission_comments: { update: jest.fn(), delete: jest.fn() },
    submission_file_comments: { update: jest.fn(), delete: jest.fn() },
    submission_artifact_comments: { update: jest.fn(), delete: jest.fn() }
  }),
  useSubmissionMaybe: () => ({
    id: 99,
    submission_artifacts: [{ id: 17, name: "report.pdf" }],
    submission_files: []
  }),
  useSubmissionReviewOrGradingReview: () => ({ id: 88, rubric_id: 1, completed_at: null, released: true })
}));
jest.mock("@/hooks/useAssignment", () => ({
  useAssignmentData: () => ({ self_review_rubric_id: null }),
  useRubricById: () => ({ id: 1, review_round: "grading-review" }),
  useMyReviewAssignments: () => []
}));
jest.mock("@/hooks/useSubmissionReview", () => ({
  useStaffSelfReviewEditLock: () => ({ isLocked: false })
}));
jest.mock("@/hooks/useClassProfiles", () => ({
  useClassProfiles: () => ({ private_profile_id: "grader-1", public_profile_id: "grader-pub-1" }),
  useCapability: () => true,
  useIsGraderOrInstructor: () => true,
  useIsInstructor: () => true,
  useIsStudent: () => false
}));
jest.mock("@/hooks/useStaffErrorRole", () => ({
  useViewerErrorRole: () => "instructor"
}));
jest.mock("@/hooks/useUserProfiles", () => ({
  useUserProfile: () => ({ name: "Grader" })
}));
jest.mock("@/hooks/useScrollToHashTarget", () => ({
  useScrollToHashTarget: jest.fn()
}));

import { getRubricCheckCommentType, RubricCheckComment } from "@/components/ui/rubric-sidebar";

describe("getRubricCheckCommentType", () => {
  it('returns "artifact" for submission_artifact_comments rows', () => {
    const artifactComment = { id: 10, submission_artifact_id: 17 } as SubmissionArtifactComment;
    expect(getRubricCheckCommentType(artifactComment)).toBe("artifact");
  });

  it('returns "file" for submission_file_comments rows', () => {
    const fileComment = { id: 11, submission_file_id: 22, line: 5 } as SubmissionFileComment;
    expect(getRubricCheckCommentType(fileComment)).toBe("file");
  });

  it('returns "submission" for submission_comments rows', () => {
    const submissionComment = { id: 12, submission_id: 99 } as SubmissionComments;
    expect(getRubricCheckCommentType(submissionComment)).toBe("submission");
  });
});

describe("RubricCheckComment artifact regrade anchor", () => {
  beforeEach(() => {
    mockUseSubmissionCommentByType.mockReset();
  });

  it('looks up artifact comments with comment_type="artifact" and mounts #regrade-request-<id>', () => {
    const artifactComment = {
      id: 901,
      submission_artifact_id: 17,
      submission_review_id: 88,
      regrade_request_id: 555,
      author: "grader-1",
      comment: "Check figure 2",
      points: -2,
      released: true,
      created_at: "2026-12-01T00:00:00Z"
    } as unknown as SubmissionArtifactComment;

    mockUseSubmissionCommentByType.mockImplementation((id: number, type: string) =>
      id === 901 && type === "artifact" ? artifactComment : undefined
    );

    const commentType = getRubricCheckCommentType(artifactComment);
    expect(commentType).toBe("artifact");

    const { container } = render(
      <ChakraProvider value={defaultSystem}>
        <RubricCheckComment comment_id={artifactComment.id} comment_type={commentType} />
      </ChakraProvider>
    );

    expect(mockUseSubmissionCommentByType).toHaveBeenCalledWith(901, "artifact");
    expect(container.querySelector("#regrade-request-555")).not.toBeNull();
  });

  it("derives comment_type dynamically at every RubricCheckComment call site in rubric-sidebar.tsx", () => {
    const source = fs.readFileSync(path.join(process.cwd(), "components/ui/rubric-sidebar.tsx"), "utf8");
    expect(source).not.toMatch(/<RubricCheckComment[\s\S]*?comment_type="(?:file|submission)"/);
    expect(source.match(/getRubricCheckCommentType\(comment\)/g)?.length).toBe(2);
  });
});
