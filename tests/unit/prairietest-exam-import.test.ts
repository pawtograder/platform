/**
 * @jest-environment node
 */

import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import {
  computeResolvedImportDigest,
  countUnicodeCodePoints,
  inferIsBinary,
  inferMimeType,
  inspectManifestFile,
  parseExamManifest
} from "@/cli/commands/submissions/importExam";

describe("CLI submissions import-exam helpers", () => {
  test("parseExamManifest validates version and non-empty students array", () => {
    expect(() => parseExamManifest(null)).toThrow(/JSON object/);
    expect(() => parseExamManifest({ version: 2, students: [] })).toThrow(/Unsupported manifest version/);
    expect(() => parseExamManifest({ version: 1, students: [] })).toThrow(/non-empty students/);
    const valid = parseExamManifest({
      version: 1,
      students: [{ email: "alice@example.com", files: [{ path: "a.java", name: "Exam.java" }] }]
    });
    expect(valid.students).toHaveLength(1);
  });

  test("inferIsBinary respects explicit flag, binary extensions, and NUL bytes", () => {
    expect(inferIsBinary({ path: "x.txt", name: "x.txt", binary: true }, Buffer.from("hello"))).toBe(true);
    expect(inferIsBinary({ path: "x.pdf", name: "x.pdf", binary: false }, Buffer.from("%PDF"))).toBe(false);
    expect(inferIsBinary({ path: "doc.pdf", name: "doc.pdf" }, Buffer.from("%PDF-1.7"))).toBe(true);
    expect(inferIsBinary({ path: "src.java", name: "src.java" }, Buffer.from("class A {}"))).toBe(false);
    expect(inferIsBinary({ path: "blob.dat", name: "blob.dat" }, Buffer.from([1, 2, 0, 4]))).toBe(true);
  });

  test("inferMimeType maps common exam formats", () => {
    expect(inferMimeType("diagram.pdf", true)).toBe("application/pdf");
    expect(inferMimeType("fig.png", true)).toBe("image/png");
    expect(inferMimeType("prompt.md", false)).toBe("text/markdown");
    expect(inferMimeType("Main.java", false)).toBe("text/plain");
    expect(inferMimeType("raw.bin", true)).toBe("application/octet-stream");
  });

  test("countUnicodeCodePoints matches PostgreSQL char_length for supplementary characters (Codex M7)", () => {
    // '😀' is 2 UTF-16 code units (.length === 2) but 1 Unicode code point
    const text = "a😀b🚀c";
    expect(text.length).toBe(7);
    expect(countUnicodeCodePoints(text)).toBe(5);
    expect(countUnicodeCodePoints("")).toBe(0);
    expect(countUnicodeCodePoints("plain ascii")).toBe(11);
  });

  test("computeResolvedImportDigest detects rubric, criterion ID, MIME, metadata, and file changes (Codex H8)", () => {
    const baseFiles = [
      { name: "b.java", is_binary: false, mime_type: "text/plain", sha256: "bbb" },
      { name: "a.java", is_binary: false, mime_type: "text/plain", sha256: "aaa" }
    ];
    const baseKeys = [
      { rubric_criteria_id: 2, content: "key 2", metadata: { line: 10, file: "b.java" } },
      { rubric_criteria_id: 1, content: "key 1", metadata: { file: "a.java", line: 3 } }
    ];
    // Identical regardless of array order or metadata key order
    const d1 = computeResolvedImportDigest(10, baseFiles, baseKeys);
    const d2 = computeResolvedImportDigest(10, [...baseFiles].reverse(), [
      { rubric_criteria_id: 1, content: "key 1", metadata: { line: 3, file: "a.java" } },
      { rubric_criteria_id: 2, content: "key 2", metadata: { file: "b.java", line: 10 } }
    ]);
    expect(d1).toBe(d2);

    // Changing default release rubric changes digest
    const dDiffRubric = computeResolvedImportDigest(11, baseFiles, baseKeys);
    expect(dDiffRubric).not.toBe(d1);

    // Recreated criterion with new ID (even same name/content) changes digest
    const dDiffCrit = computeResolvedImportDigest(10, baseFiles, [
      { rubric_criteria_id: 99, content: "key 2", metadata: { line: 10, file: "b.java" } },
      { rubric_criteria_id: 1, content: "key 1", metadata: { file: "a.java", line: 3 } }
    ]);
    expect(dDiffCrit).not.toBe(d1);

    // MIME-only change changes digest
    const dDiffMime = computeResolvedImportDigest(
      10,
      [
        { name: "b.java", is_binary: false, mime_type: "text/markdown", sha256: "bbb" },
        { name: "a.java", is_binary: false, mime_type: "text/plain", sha256: "aaa" }
      ],
      baseKeys
    );
    expect(dDiffMime).not.toBe(d1);
  });

  test("inspectManifestFile streams text and binary files without retaining buffers (Codex M6 & M7)", async () => {
    const tmpDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "pawto-exam-import-"));
    try {
      const txtPath = path.join(tmpDir, "notes.md");
      await fs.promises.writeFile(txtPath, "\ufeffhello 😀 world", "utf8");
      const txtMeta = await inspectManifestFile({ path: "notes.md", name: "notes.md" }, txtPath);
      expect(txtMeta.is_binary).toBe(false);
      expect(txtMeta.mime_type).toBe("text/markdown");
      // Leading UTF-8 BOM counts as 1 code point (matching fs.readFile("utf8") and PostgreSQL char_length)
      expect(txtMeta.char_length).toBe(14);
      expect(txtMeta.sha256).toMatch(/^[0-9a-f]{64}$/);

      const binPath = path.join(tmpDir, "exam.pdf");
      await fs.promises.writeFile(binPath, Buffer.from([0x25, 0x50, 0x44, 0x46, 0x00, 0x01]));
      const binMeta = await inspectManifestFile({ path: "exam.pdf", name: "exam.pdf" }, binPath);
      expect(binMeta.is_binary).toBe(true);
      expect(binMeta.mime_type).toBe("application/pdf");
      expect(binMeta.file_size).toBe(6);
      expect(binMeta.char_length).toBeUndefined();
    } finally {
      await fs.promises.rm(tmpDir, { recursive: true, force: true });
    }
  });
});
