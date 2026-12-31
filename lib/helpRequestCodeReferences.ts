export type EditableCodeReference = {
  id?: number;
  submission_file_id: number;
  line_number?: number;
};

export type ExistingCodeReference = {
  id: number;
};

export type SubmissionSummary = {
  id: number;
  assignment_id?: number | null;
};

export type HelpRequestCodeReferenceTarget = {
  id: number;
  class_id: number;
  is_private: boolean;
  referenced_submission_id: number | null;
};

export type HelpRequestCodeReferenceStore = {
  updateHelpRequest: (
    id: number,
    patch: { referenced_submission_id?: number | null; is_private?: boolean }
  ) => Promise<unknown>;
  createFileReference: (input: {
    help_request_id: number;
    class_id: number;
    assignment_id: number;
    submission_file_id: number;
    submission_id: number;
    line_number: number | null;
  }) => Promise<unknown>;
  updateFileReference: (id: number, patch: { line_number?: number }) => Promise<unknown>;
  deleteFileReference: (id: number) => Promise<unknown>;
};

export type SaveHelpRequestCodeReferencesParams = {
  request: HelpRequestCodeReferenceTarget;
  currentReferences: ExistingCodeReference[];
  editingReferences: EditableCodeReference[];
  editingBaselineIds: number[];
  editingBaselineSubmissionId: number | null;
  editingSubmissionId: number | null;
  userSubmissions?: SubmissionSummary[];
  store: HelpRequestCodeReferenceStore;
};

export type SaveHelpRequestCodeReferencesResult =
  | { status: "conflict" }
  | { status: "saved"; privacyEscalated: boolean };

/**
 * Persist edits to a help request's referenced submission and file references.
 *
 * Referencing code can only ever escalate privacy (false -> true), never downgrade it.
 * When a public request must become private, `help_requests.is_private = true` is persisted
 * BEFORE any `help_request_file_references` write so:
 *   1. File references are never readable under the public SELECT policy or broadcast on a
 *      still-public ticket.
 *   2. If the privacy update fails, we abort immediately without writing any file references.
 */
export async function saveHelpRequestCodeReferences({
  request,
  currentReferences,
  editingReferences,
  editingBaselineIds,
  editingBaselineSubmissionId,
  editingSubmissionId,
  userSubmissions,
  store
}: SaveHelpRequestCodeReferencesParams): Promise<SaveHelpRequestCodeReferencesResult> {
  // Abort if another participant changed the referenced submission while this editor was open
  // so we don't delete their new references or overwrite their selection.
  if (request.referenced_submission_id !== editingBaselineSubmissionId) {
    return { status: "conflict" };
  }

  // Determine which references to create, update, and delete.
  // When keeping the same submission, compute deletions against the snapshot captured when
  // editing began so references discovered asynchronously by realtime/reconciliation while
  // editing are never accidentally deleted.
  const refsToCreate = editingReferences.filter((ref) => !ref.id);
  const refsToUpdate = editingReferences.filter((ref) => ref.id);
  const submissionChanged = editingSubmissionId !== editingBaselineSubmissionId;
  const baselineIdSet = new Set(editingBaselineIds);
  const refsToDelete = currentReferences.filter(
    (current) =>
      (submissionChanged || baselineIdSet.has(current.id)) &&
      !editingReferences.some((newRef) => newRef.id === current.id)
  );

  // Validate submission metadata before mutating anything so a missing assignment_id never
  // flips a public request private or leaves partial reference writes behind.
  let selectedAssignmentId: number | undefined;
  if (editingSubmissionId !== null && refsToCreate.length > 0) {
    const selectedSubmission = userSubmissions?.find((s) => s.id === editingSubmissionId);
    if (!selectedSubmission?.assignment_id) {
      throw new Error("Assignment ID not found for the selected submission");
    }
    selectedAssignmentId = selectedSubmission.assignment_id;
  }

  // Update the submission reference, and escalate privacy if the new reference set
  // requires it. Referencing code can only ever turn privacy ON.
  //
  // is_private is the student's own setting (the create form forces it on when a
  // submission is referenced, and disables the checkbox), so an edit to the code
  // references must never take it back down. A privacy downgrade is also rejected in
  // the database for non-staff callers by forbid_help_request_privacy_downgrade.
  const hasFileReferences = editingReferences.length > 0;
  const hasSubmissionReference = editingSubmissionId !== null;
  const mustBePrivate = hasFileReferences || hasSubmissionReference;
  const nextIsPrivate = request.is_private || mustBePrivate;
  const privacyEscalated = nextIsPrivate && !request.is_private;
  const hasFileRefWrites =
    refsToDelete.length > 0 || refsToUpdate.length > 0 || (editingSubmissionId !== null && refsToCreate.length > 0);

  if (privacyEscalated && hasFileRefWrites) {
    // Flip is_private = true FIRST (without changing referenced_submission_id yet) before any
    // help_request_file_references write:
    //   1. Non-participants lose SELECT visibility before any file ref row exists.
    //   2. Participants and staff retain write access under authorizeforhelprequestparticipant.
    //   3. If a subsequent file-reference write fails transiently, referenced_submission_id still
    //      matches editingBaselineSubmissionId so the user can retry Save without a false conflict.
    await store.updateHelpRequest(request.id, {
      is_private: true
    });
  } else if (privacyEscalated) {
    // No file-reference writes follow (submission-only reference on a public request), so flip
    // privacy and record referenced_submission_id in a single update.
    await store.updateHelpRequest(request.id, {
      referenced_submission_id: editingSubmissionId,
      is_private: true
    });
  }

  // Delete removed references
  for (const ref of refsToDelete) {
    await store.deleteFileReference(ref.id);
  }

  // Update existing references
  for (const ref of refsToUpdate) {
    if (ref.id) {
      await store.updateFileReference(ref.id, {
        line_number: ref.line_number
      });
    }
  }

  // Create new references (only if we have a submission reference)
  if (editingSubmissionId !== null && selectedAssignmentId !== undefined && refsToCreate.length > 0) {
    for (const ref of refsToCreate) {
      await store.createFileReference({
        help_request_id: request.id,
        class_id: request.class_id,
        assignment_id: selectedAssignmentId,
        submission_file_id: ref.submission_file_id,
        submission_id: editingSubmissionId,
        line_number: ref.line_number ?? null
      });
    }
  }

  if (!privacyEscalated || hasFileRefWrites) {
    // Record referenced_submission_id after file-reference writes succeed. Never resend
    // is_private here so a no-op save cannot trip forbid_help_request_privacy_downgrade or
    // churn privacy broadcasts.
    await store.updateHelpRequest(request.id, {
      referenced_submission_id: editingSubmissionId
    });
  }

  return { status: "saved", privacyEscalated };
}
