import { FIELD_LABELS, SETTINGS_ROW_FIELDS, summarizeInvalidFields } from "@/lib/assignmentFormErrors";

describe("summarizeInvalidFields", () => {
  it("returns no names and no rows for an empty list", () => {
    expect(summarizeInvalidFields([])).toEqual({ names: [], rows: [] });
  });

  it("names fields by their label on the form, and falls back to the raw key", () => {
    expect(summarizeInvalidFields(["title", "due_date", "slug", "some_unmapped_field"]).names).toEqual([
      "Title",
      "Due",
      "Short name",
      "some_unmapped_field"
    ]);
  });

  it("lists every settings row that has to open to show an invalid field", () => {
    expect(summarizeInvalidFields(["title", "protect_required_reviewers", "max_late_tokens"]).rows).toEqual([
      "late",
      "branch"
    ]);
    expect(summarizeInvalidFields(["title", "slug", "due_date"]).rows).toEqual([]);
  });

  it("puts each field in at most one row", () => {
    const all = Object.values(SETTINGS_ROW_FIELDS).flat();
    expect(new Set(all).size).toBe(all.length);
  });

  it("has a label for every field with a validation rule inside a row", () => {
    for (const key of ["max_late_tokens", "protect_required_reviewers", "deadline_offset", "source_assignment_id"]) {
      expect(FIELD_LABELS[key]).toBeTruthy();
    }
  });
});
