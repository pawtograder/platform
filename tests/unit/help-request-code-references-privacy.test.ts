/**
 * @jest-environment node
 *
 * Verifies the privacy-transition write ordering when editing code references on a help request
 * (PR #1562 / #1310):
 *  - When a public request gains a submission or file reference, `help_requests.is_private = true`
 *    must be persisted BEFORE any `help_request_file_references` write runs, closing both the
 *    public SELECT/broadcast exposure window and the partial-failure leak.
 *  - If the privacy update fails, we abort immediately with 0 file reference writes.
 *  - Invalid/missing submission metadata fails before flipping privacy or writing any references.
 *  - Editing or removing code references on an already-private request never sends `is_private`
 *    (cannot downgrade privacy).
 */
import { saveHelpRequestCodeReferences, type HelpRequestCodeReferenceStore } from "@/lib/helpRequestCodeReferences";

describe("saveHelpRequestCodeReferences privacy transition ordering", () => {
  it("persists help_requests.is_private = true BEFORE creating any help_request_file_references", async () => {
    const events: string[] = [];
    const store: HelpRequestCodeReferenceStore = {
      updateHelpRequest: jest.fn(async (id, patch) => {
        events.push(`helpRequests.update(${id}, ${JSON.stringify(patch)})`);
      }),
      createFileReference: jest.fn(async (input) => {
        events.push(`helpRequestFileReferences.create(file=${input.submission_file_id}, line=${input.line_number})`);
      }),
      updateFileReference: jest.fn(async (id, patch) => {
        events.push(`helpRequestFileReferences.update(${id}, ${JSON.stringify(patch)})`);
      }),
      deleteFileReference: jest.fn(async (id) => {
        events.push(`helpRequestFileReferences.delete(${id})`);
      })
    };

    const result = await saveHelpRequestCodeReferences({
      request: {
        id: 42,
        class_id: 7,
        is_private: false,
        referenced_submission_id: null
      },
      currentReferences: [],
      editingReferences: [{ submission_file_id: 501, line_number: 12 }, { submission_file_id: 502 }],
      editingBaselineIds: [],
      editingBaselineSubmissionId: null,
      editingSubmissionId: 100,
      userSubmissions: [{ id: 100, assignment_id: 9 }],
      store
    });

    expect(result).toEqual({ status: "saved", privacyEscalated: true });
    expect(events).toEqual([
      'helpRequests.update(42, {"is_private":true})',
      "helpRequestFileReferences.create(file=501, line=12)",
      "helpRequestFileReferences.create(file=502, line=null)",
      'helpRequests.update(42, {"referenced_submission_id":100})'
    ]);
    expect(store.updateHelpRequest).toHaveBeenCalledTimes(2);
    expect(store.createFileReference).toHaveBeenCalledTimes(2);
    expect(store.createFileReference).toHaveBeenNthCalledWith(1, {
      help_request_id: 42,
      class_id: 7,
      assignment_id: 9,
      submission_file_id: 501,
      submission_id: 100,
      line_number: 12
    });
    expect(store.createFileReference).toHaveBeenNthCalledWith(2, {
      help_request_id: 42,
      class_id: 7,
      assignment_id: 9,
      submission_file_id: 502,
      submission_id: 100,
      line_number: null
    });
  });

  it("aborts with zero file reference writes if flipping is_private = true fails", async () => {
    const store: HelpRequestCodeReferenceStore = {
      updateHelpRequest: jest.fn(async () => {
        throw new Error("RLS update rejected");
      }),
      createFileReference: jest.fn(async () => undefined),
      updateFileReference: jest.fn(async () => undefined),
      deleteFileReference: jest.fn(async () => undefined)
    };

    await expect(
      saveHelpRequestCodeReferences({
        request: {
          id: 42,
          class_id: 7,
          is_private: false,
          referenced_submission_id: null
        },
        currentReferences: [],
        editingReferences: [{ submission_file_id: 501, line_number: 10 }],
        editingBaselineIds: [],
        editingBaselineSubmissionId: null,
        editingSubmissionId: 100,
        userSubmissions: [{ id: 100, assignment_id: 9 }],
        store
      })
    ).rejects.toThrow("RLS update rejected");

    expect(store.updateHelpRequest).toHaveBeenCalledTimes(1);
    expect(store.createFileReference).not.toHaveBeenCalled();
    expect(store.updateFileReference).not.toHaveBeenCalled();
    expect(store.deleteFileReference).not.toHaveBeenCalled();
  });

  it("validates submission assignment_id before flipping is_private or writing references", async () => {
    const store: HelpRequestCodeReferenceStore = {
      updateHelpRequest: jest.fn(async () => undefined),
      createFileReference: jest.fn(async () => undefined),
      updateFileReference: jest.fn(async () => undefined),
      deleteFileReference: jest.fn(async () => undefined)
    };

    await expect(
      saveHelpRequestCodeReferences({
        request: {
          id: 42,
          class_id: 7,
          is_private: false,
          referenced_submission_id: null
        },
        currentReferences: [],
        editingReferences: [{ submission_file_id: 501, line_number: 10 }],
        editingBaselineIds: [],
        editingBaselineSubmissionId: null,
        editingSubmissionId: 100,
        userSubmissions: [{ id: 100, assignment_id: null }],
        store
      })
    ).rejects.toThrow("Assignment ID not found for the selected submission");

    expect(store.updateHelpRequest).not.toHaveBeenCalled();
    expect(store.createFileReference).not.toHaveBeenCalled();
  });

  it("never sends is_private when removing all code references from an already-private request", async () => {
    const store: HelpRequestCodeReferenceStore = {
      updateHelpRequest: jest.fn(async () => undefined),
      createFileReference: jest.fn(async () => undefined),
      updateFileReference: jest.fn(async () => undefined),
      deleteFileReference: jest.fn(async () => undefined)
    };

    const result = await saveHelpRequestCodeReferences({
      request: {
        id: 42,
        class_id: 7,
        is_private: true,
        referenced_submission_id: 100
      },
      currentReferences: [{ id: 11 }],
      editingReferences: [],
      editingBaselineIds: [11],
      editingBaselineSubmissionId: 100,
      editingSubmissionId: null,
      userSubmissions: [{ id: 100, assignment_id: 9 }],
      store
    });

    expect(result).toEqual({ status: "saved", privacyEscalated: false });
    expect(store.deleteFileReference).toHaveBeenCalledWith(11);
    expect(store.updateHelpRequest).toHaveBeenCalledWith(42, {
      referenced_submission_id: null
    });
    const updatePatch = (store.updateHelpRequest as jest.Mock).mock.calls[0][1];
    expect("is_private" in updatePatch).toBe(false);
  });

  it("returns conflict without writing anything if another participant changed referenced_submission_id", async () => {
    const store: HelpRequestCodeReferenceStore = {
      updateHelpRequest: jest.fn(async () => undefined),
      createFileReference: jest.fn(async () => undefined),
      updateFileReference: jest.fn(async () => undefined),
      deleteFileReference: jest.fn(async () => undefined)
    };

    const result = await saveHelpRequestCodeReferences({
      request: {
        id: 42,
        class_id: 7,
        is_private: false,
        referenced_submission_id: 200
      },
      currentReferences: [],
      editingReferences: [{ submission_file_id: 501 }],
      editingBaselineIds: [],
      editingBaselineSubmissionId: null,
      editingSubmissionId: 100,
      userSubmissions: [{ id: 100, assignment_id: 9 }],
      store
    });

    expect(result).toEqual({ status: "conflict" });
    expect(store.updateHelpRequest).not.toHaveBeenCalled();
    expect(store.createFileReference).not.toHaveBeenCalled();
    expect(store.updateFileReference).not.toHaveBeenCalled();
    expect(store.deleteFileReference).not.toHaveBeenCalled();
  });

  it("flips privacy and sets referenced_submission_id in a single update when adding a submission-only reference", async () => {
    const store: HelpRequestCodeReferenceStore = {
      updateHelpRequest: jest.fn(async () => undefined),
      createFileReference: jest.fn(async () => undefined),
      updateFileReference: jest.fn(async () => undefined),
      deleteFileReference: jest.fn(async () => undefined)
    };

    const result = await saveHelpRequestCodeReferences({
      request: {
        id: 42,
        class_id: 7,
        is_private: false,
        referenced_submission_id: null
      },
      currentReferences: [],
      editingReferences: [],
      editingBaselineIds: [],
      editingBaselineSubmissionId: null,
      editingSubmissionId: 100,
      userSubmissions: [{ id: 100, assignment_id: 9 }],
      store
    });

    expect(result).toEqual({ status: "saved", privacyEscalated: true });
    expect(store.updateHelpRequest).toHaveBeenCalledTimes(1);
    expect(store.updateHelpRequest).toHaveBeenCalledWith(42, {
      referenced_submission_id: 100,
      is_private: true
    });
    expect(store.createFileReference).not.toHaveBeenCalled();
  });

  it("remains retryable without a false conflict when a file reference write fails after flipping is_private = true", async () => {
    const requestState = {
      id: 42,
      class_id: 7,
      is_private: false,
      referenced_submission_id: null as number | null
    };
    let shouldFailCreate = true;
    const store: HelpRequestCodeReferenceStore = {
      updateHelpRequest: jest.fn(async (_id, patch) => {
        if (patch.is_private !== undefined) {
          requestState.is_private = patch.is_private;
        }
        if ("referenced_submission_id" in patch) {
          requestState.referenced_submission_id = patch.referenced_submission_id ?? null;
        }
      }),
      createFileReference: jest.fn(async () => {
        if (shouldFailCreate) {
          shouldFailCreate = false;
          throw new Error("Transient file ref write error");
        }
      }),
      updateFileReference: jest.fn(async () => undefined),
      deleteFileReference: jest.fn(async () => undefined)
    };

    // Attempt 1: privacy flips to true, then file reference write fails before referenced_submission_id changes.
    await expect(
      saveHelpRequestCodeReferences({
        request: { ...requestState },
        currentReferences: [],
        editingReferences: [{ submission_file_id: 501, line_number: 12 }],
        editingBaselineIds: [],
        editingBaselineSubmissionId: null,
        editingSubmissionId: 100,
        userSubmissions: [{ id: 100, assignment_id: 9 }],
        store
      })
    ).rejects.toThrow("Transient file ref write error");

    expect(requestState.is_private).toBe(true);
    expect(requestState.referenced_submission_id).toBeNull();

    // Attempt 2: retrying Save with the same editingBaselineSubmissionId succeeds instead of hitting conflict.
    const retryResult = await saveHelpRequestCodeReferences({
      request: { ...requestState },
      currentReferences: [],
      editingReferences: [{ submission_file_id: 501, line_number: 12 }],
      editingBaselineIds: [],
      editingBaselineSubmissionId: null,
      editingSubmissionId: 100,
      userSubmissions: [{ id: 100, assignment_id: 9 }],
      store
    });

    expect(retryResult).toEqual({ status: "saved", privacyEscalated: false });
    expect(requestState.is_private).toBe(true);
    expect(requestState.referenced_submission_id).toBe(100);
    expect(store.createFileReference).toHaveBeenCalledTimes(2);
    expect(store.updateHelpRequest).toHaveBeenNthCalledWith(1, 42, { is_private: true });
    expect(store.updateHelpRequest).toHaveBeenNthCalledWith(2, 42, { referenced_submission_id: 100 });
  });
});
