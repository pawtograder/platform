/**
 * submissions import-exam — atomically provision per-student unique generated exams
 * (code/text/markdown + binary files) and staff-only per-criterion answer keys.
 *
 * Usage:
 *   pawtograder submissions import-exam -c <class> -a <assignment> --manifest manifest.json [--dry-run] [--replace] [--force] [--concurrency 5] [--json]
 *
 * Exit codes:
 *   0 — all manifest students succeeded (created, replaced, skipped, or blocked_active_attempt)
 *   1 — manifest validation errors, upload/publish errors, or indeterminate publish outcomes
 */

import * as crypto from "crypto";
import * as fs from "fs";
import * as path from "path";
import type { Argv } from "yargs";
import { apiCall } from "@/cli/utils/api";
import { CLIError, handleError, logger } from "@/cli/utils/logger";
import { addJsonOption, emitJson, printTable } from "@/cli/utils/output";

export interface ExamManifestFile {
  path: string;
  name: string;
  binary?: boolean;
  mime_type?: string;
}

export interface ExamManifestAnswerKey {
  criterion_id?: number;
  part?: string;
  criterion?: string;
  content: string;
  metadata?: Record<string, unknown>;
}

export interface ExamManifestStudent {
  email?: string;
  profile_id?: string;
  sis_user_id?: number;
  files: ExamManifestFile[];
  answer_keys?: ExamManifestAnswerKey[];
}

export interface ExamManifest {
  version: 1;
  rubric_id?: number;
  students: ExamManifestStudent[];
}

const BINARY_EXTENSIONS = new Set([
  ".pdf",
  ".png",
  ".jpg",
  ".jpeg",
  ".gif",
  ".webp",
  ".bmp",
  ".ico",
  ".zip",
  ".tar",
  ".gz",
  ".bin",
  ".class",
  ".jar",
  ".wasm",
  ".mp3",
  ".mp4",
  ".wav",
  ".docx",
  ".xlsx",
  ".pptx"
]);

export function inferIsBinary(file: ExamManifestFile, sampleBuffer: Buffer): boolean {
  if (typeof file.binary === "boolean") return file.binary;
  const ext = path.extname(file.name || file.path).toLowerCase();
  if (BINARY_EXTENSIONS.has(ext)) return true;
  // Detect NUL bytes in first 8 KB as binary
  const sampleLen = Math.min(sampleBuffer.length, 8192);
  for (let i = 0; i < sampleLen; i++) {
    if (sampleBuffer[i] === 0) return true;
  }
  return false;
}

export function inferMimeType(name: string, isBinary: boolean): string {
  const ext = path.extname(name).toLowerCase();
  switch (ext) {
    case ".pdf":
      return "application/pdf";
    case ".png":
      return "image/png";
    case ".jpg":
    case ".jpeg":
      return "image/jpeg";
    case ".gif":
      return "image/gif";
    case ".webp":
      return "image/webp";
    case ".svg":
      return "image/svg+xml";
    case ".md":
      return "text/markdown";
    case ".json":
      return "application/json";
    default:
      return isBinary ? "application/octet-stream" : "text/plain";
  }
}

/**
 * Counts Unicode code points (matching PostgreSQL `char_length`) without allocating
 * an intermediate character array (Codex M7).
 */
export function countUnicodeCodePoints(text: string): number {
  let count = 0;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff && i + 1 < text.length) {
      const next = text.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        i++;
      }
    }
    count++;
  }
  return count;
}

function canonicalizeJsonValue(value: unknown): unknown {
  if (value === null || typeof value !== "object") return value;
  if (Array.isArray(value)) return value.map(canonicalizeJsonValue);
  const obj = value as Record<string, unknown>;
  const sorted: Record<string, unknown> = {};
  for (const key of Object.keys(obj).sort()) {
    const v = obj[key];
    if (v !== undefined) {
      sorted[key] = canonicalizeJsonValue(v);
    }
  }
  return sorted;
}

/**
 * Computes the canonical resolved import digest matching the server-side computation
 * in `supabase/functions/cli/commands/examImport.ts` (Codex H8).
 */
export function computeResolvedImportDigest(
  rubricId: number,
  files: Array<{ name: string; is_binary: boolean; mime_type: string | null; sha256: string }>,
  resolvedKeys: Array<{ rubric_criteria_id: number; content: string; metadata?: Record<string, unknown> | null }>
): string {
  const canonical = canonicalizeJsonValue({
    version: 2,
    rubric_id: rubricId,
    files: [...files]
      .map((f) => ({
        name: f.name,
        is_binary: f.is_binary,
        mime_type: f.mime_type,
        sha256: f.sha256.toLowerCase()
      }))
      .sort((a, b) => a.name.localeCompare(b.name)),
    answer_keys: [...resolvedKeys]
      .map((k) => ({
        rubric_criteria_id: k.rubric_criteria_id,
        content: k.content,
        metadata: k.metadata ?? null
      }))
      .sort((a, b) => a.rubric_criteria_id - b.rubric_criteria_id)
  });
  return crypto.createHash("sha256").update(JSON.stringify(canonical)).digest("hex");
}

export function parseExamManifest(raw: unknown): ExamManifest {
  if (!raw || typeof raw !== "object") {
    throw new CLIError("Manifest must be a JSON object");
  }
  const obj = raw as Record<string, unknown>;
  if (obj.version !== 1) {
    throw new CLIError(`Unsupported manifest version: ${String(obj.version)} (expected 1)`);
  }
  if (!Array.isArray(obj.students) || obj.students.length === 0) {
    throw new CLIError("Manifest must contain a non-empty students array");
  }
  return raw as ExamManifest;
}

/**
 * Streams a file on disk to compute its byte size, SHA-256 digest, binary classification,
 * and (for non-binary files) exact Unicode code point count without retaining buffers in memory (Codex M6 & M7).
 */
export async function inspectManifestFile(
  file: ExamManifestFile,
  absPath: string
): Promise<{
  absPath: string;
  name: string;
  is_binary: boolean;
  file_size: number;
  char_length?: number;
  mime_type: string;
  sha256: string;
}> {
  const stat = await fs.promises.stat(absPath);
  const fileSize = stat.size;

  // Read first 8 KiB sample for binary detection
  const sampleSize = Math.min(8192, fileSize);
  const sampleBuf = Buffer.alloc(sampleSize);
  if (sampleSize > 0) {
    const fh = await fs.promises.open(absPath, "r");
    try {
      await fh.read(sampleBuf, 0, sampleSize, 0);
    } finally {
      await fh.close();
    }
  }
  const isBinary = inferIsBinary(file, sampleBuf);
  const mimeType = file.mime_type || inferMimeType(file.name, isBinary);

  const hash = crypto.createHash("sha256");
  // ignoreBOM: true matches Node's fs.readFile(..., "utf8") and PostgreSQL char_length (Codex M7)
  const decoder = isBinary ? null : new TextDecoder("utf-8", { fatal: false, ignoreBOM: true });
  let charLength = 0;

  await new Promise<void>((resolve, reject) => {
    const stream = fs.createReadStream(absPath, { highWaterMark: 256 * 1024 });
    stream.on("data", (chunk: string | Buffer) => {
      const buf = typeof chunk === "string" ? Buffer.from(chunk) : chunk;
      hash.update(buf);
      if (decoder) {
        const text = decoder.decode(buf, { stream: true });
        charLength += countUnicodeCodePoints(text);
      }
    });
    stream.on("end", () => {
      if (decoder) {
        const tail = decoder.decode();
        if (tail) charLength += countUnicodeCodePoints(tail);
      }
      resolve();
    });
    stream.on("error", reject);
  });

  return {
    absPath,
    name: file.name,
    is_binary: isBinary,
    file_size: fileSize,
    char_length: isBinary ? undefined : charLength,
    mime_type: mimeType,
    sha256: hash.digest("hex")
  };
}

export function importExamBuilder(yargs: Argv): Argv {
  return addJsonOption(
    yargs
      .option("class", {
        alias: "c",
        describe: "Class ID, slug, or name",
        type: "string",
        demandOption: true
      })
      .option("assignment", {
        alias: "a",
        describe: "Assignment ID or slug",
        type: "string",
        demandOption: true
      })
      .option("manifest", {
        alias: "m",
        describe: "Path to manifest.json",
        type: "string",
        demandOption: true
      })
      .option("dry-run", {
        describe: "Validate manifest and print per-student plan without writing anything",
        type: "boolean",
        default: false
      })
      .option("replace", {
        describe: "Replace existing active submissions whose digest changed",
        type: "boolean",
        default: false
      })
      .option("force", {
        describe: "Allow replacing even if a student has already started/completed an exam attempt",
        type: "boolean",
        default: false
      })
      .option("concurrency", {
        describe: "Maximum concurrent student uploads/publications (default 5)",
        type: "number",
        default: 5
      })
  );
}

interface InspectedStudent {
  manifest: ExamManifestStudent;
  identifier: string;
  files: Array<{
    absPath: string;
    name: string;
    is_binary: boolean;
    file_size: number;
    char_length?: number;
    mime_type: string;
    sha256: string;
  }>;
}

export async function importExamHandler(args: Record<string, unknown>): Promise<void> {
  try {
    const manifestPath = args.manifest as string;
    if (!fs.existsSync(manifestPath)) {
      throw new CLIError(`Manifest not found: ${manifestPath}`);
    }
    const baseDir = path.dirname(path.resolve(manifestPath));
    const manifest = parseExamManifest(JSON.parse(fs.readFileSync(manifestPath, "utf8")));

    // Stream-inspect files without retaining buffers in memory (Codex M6)
    const inspectedStudents: InspectedStudent[] = [];
    for (const student of manifest.students) {
      const identifier =
        student.email ??
        (student.sis_user_id != null ? `sis:${student.sis_user_id}` : (student.profile_id ?? "(unknown)"));
      if (!Array.isArray(student.files) || student.files.length === 0) {
        throw new CLIError(`Student ${identifier} has no files in manifest`);
      }
      const inspectedFiles = [];
      for (const f of student.files) {
        const abs = path.isAbsolute(f.path) ? f.path : path.join(baseDir, f.path);
        if (!fs.existsSync(abs)) {
          throw new CLIError(`File not found for ${identifier}: ${abs}`);
        }
        inspectedFiles.push(await inspectManifestFile(f, abs));
      }
      inspectedStudents.push({ manifest: student, identifier, files: inspectedFiles });
    }

    const dryRun = Boolean(args.dryRun);
    const replace = Boolean(args.replace);
    const force = Boolean(args.force);
    const concurrency = Math.max(1, Math.min(20, Math.floor(Number(args.concurrency) || 5)));

    const prepareRes = await apiCall("submissions.exam.prepare", {
      class: args.class as string,
      assignment: args.assignment as string,
      rubric_id: manifest.rubric_id,
      dry_run: dryRun,
      replace,
      force,
      students: inspectedStudents.map((s) => ({
        email: s.manifest.email,
        profile_id: s.manifest.profile_id,
        sis_user_id: s.manifest.sis_user_id,
        files: s.files.map((f) => ({
          name: f.name,
          is_binary: f.is_binary,
          file_size: f.file_size,
          char_length: f.char_length,
          mime_type: f.mime_type,
          sha256: f.sha256
        })),
        answer_keys: s.manifest.answer_keys ?? []
      }))
    });

    if (dryRun) {
      if (prepareRes.summary.errors > 0) {
        process.exitCode = 1;
      }
      if (emitJson(args, prepareRes)) return;
      logger.step(
        `Dry-run plan for ${prepareRes.assignment.title} (${prepareRes.class.name}) — Rubric: ${prepareRes.rubric.name}`
      );
      printTable(
        ["Student", "Action", "Existing Sub", "Reason"],
        prepareRes.plan.map((p: Record<string, unknown>) => [
          p.identifier as string,
          p.action as string,
          p.existing_submission_id ? String(p.existing_submission_id) : "—",
          (p.reason as string | undefined) ?? ""
        ])
      );
      logger.blank();
      logger.info(
        `Summary: create=${prepareRes.summary.create}, replace=${prepareRes.summary.replace}, skip=${prepareRes.summary.skip}, blocked=${prepareRes.summary.blocked_active_attempt}, errors=${prepareRes.summary.errors}`
      );
      if (prepareRes.summary.missing_enrolled_students_count > 0) {
        logger.warning(
          `${prepareRes.summary.missing_enrolled_students_count} active enrolled student(s) are not in this manifest.`
        );
      }
      return;
    }

    if (prepareRes.summary.errors > 0) {
      // Codex H9: set failure exit status BEFORE emitting JSON
      process.exitCode = 1;
      if (emitJson(args, prepareRes)) return;
      const errItems = prepareRes.plan.filter((p: { action: string }) => p.action === "error");
      for (const item of errItems) {
        logger.error(`${item.identifier}: ${item.reason}`);
      }
      throw new CLIError(
        `Manifest validation failed for ${prepareRes.summary.errors} student(s); nothing was written.`
      );
    }

    interface PlanItem {
      identifier: string;
      profile_id: string;
      action: "create" | "replace" | "skip" | "blocked_active_attempt" | "error";
      reason?: string;
      existing_submission_id?: number | null;
      resolved_import_digest?: string;
      resolved_answer_keys?: Array<{ rubric_criteria_id: number; content: string; metadata?: unknown }>;
      binary_uploads?: Array<{ name: string; storage_key: string; signed_url: string; token: string }>;
    }

    const workQueue: Array<{
      index: number;
      inspected: InspectedStudent;
      planItem: PlanItem;
    }> = [];

    // Pre-allocate full per-student results array so skipped & blocked students are always reported (Codex H9)
    const results: Array<{
      identifier: string;
      profile_id?: string | null;
      status: string;
      submission_id?: number | null;
      reason?: string;
      error?: string;
    }> = new Array(inspectedStudents.length);

    for (let i = 0; i < inspectedStudents.length; i++) {
      const planItem = prepareRes.plan[i] as PlanItem;
      if (planItem.action === "create" || planItem.action === "replace") {
        workQueue.push({ index: i, inspected: inspectedStudents[i], planItem });
      } else {
        results[i] = {
          identifier: inspectedStudents[i].identifier,
          profile_id: planItem.profile_id,
          status: planItem.action === "skip" ? "skipped" : planItem.action,
          submission_id: planItem.existing_submission_id ?? null,
          reason: planItem.reason
        };
      }
    }

    let cursor = 0;

    async function worker() {
      while (cursor < workQueue.length) {
        const idx = cursor++;
        const { index: resultIdx, inspected, planItem } = workQueue[idx];
        const uploadedKeys: string[] = [];
        let publishStarted = false;
        try {
          const binaryMap = new Map<string, { storage_key: string; signed_url: string }>();
          for (const up of planItem.binary_uploads ?? []) {
            binaryMap.set(up.name, up);
          }

          // Read each source file ONCE inside the bounded worker and verify its SHA-256 against
          // the preflight digest BEFORE uploading or publishing (prevents TOCTOU drift between
          // prepare and publish — Codex regression check).
          const verifiedFiles = await Promise.all(
            inspected.files.map(async (f) => {
              const buf = await fs.promises.readFile(f.absPath);
              const actualSha = crypto.createHash("sha256").update(buf).digest("hex");
              if (actualSha !== f.sha256) {
                throw new Error(
                  `File "${f.name}" changed on disk since preflight (expected sha256 ${f.sha256}, got ${actualSha})`
                );
              }
              return { meta: f, buf };
            })
          );

          // Phase 1: upload verified binaries to staging with upsert disabled (Codex M6 & H7)
          for (const { meta: f, buf } of verifiedFiles) {
            if (!f.is_binary) continue;
            const target = binaryMap.get(f.name);
            if (!target) {
              throw new Error(`Missing signed upload URL for binary file ${f.name}`);
            }
            const res = await fetch(target.signed_url, {
              method: "PUT",
              headers: {
                "Content-Type": f.mime_type,
                "x-upsert": "false"
              },
              body: new Uint8Array(buf)
            });
            if (!res.ok) {
              const text = await res.text().catch(() => "");
              throw new Error(`Storage upload failed for ${f.name} (${res.status}): ${text}`);
            }
            uploadedKeys.push(target.storage_key);
          }

          const publishFiles = verifiedFiles.map(({ meta: f, buf }) => ({
            name: f.name,
            is_binary: f.is_binary,
            contents: f.is_binary ? null : buf.toString("utf8"),
            storage_key: f.is_binary ? (binaryMap.get(f.name)?.storage_key ?? null) : null,
            file_size: f.file_size,
            mime_type: f.mime_type
          }));

          // Phase 2: atomic publication RPC using the server-resolved canonical digest (Codex H8)
          publishStarted = true;
          const pubRes = await apiCall("submissions.exam.publish", {
            class: args.class as string,
            assignment: args.assignment as string,
            profile_id: planItem.profile_id,
            import_digest: planItem.resolved_import_digest,
            replace,
            force,
            files: publishFiles,
            answer_keys: planItem.resolved_answer_keys ?? []
          });

          results[resultIdx] = {
            identifier: inspected.identifier,
            profile_id: planItem.profile_id,
            status: pubRes?.status ?? planItem.action,
            submission_id: pubRes?.submission_id ?? null
          };
        } catch (err) {
          // Codex C1:
          // - If failure occurred BEFORE submissions.exam.publish was sent (Phase 1 upload/hash),
          //   no DB transaction is in flight, so staged objects can be cleaned up immediately.
          // - Once submissions.exam.publish has been sent, treat any failure as potentially
          //   indeterminate (e.g. response lost while DB transaction is still executing) and
          //   NEVER delete staged objects immediately — re-running with --dry-run reconciles safely.
          let cleanupNote = "";
          if (!publishStarted && uploadedKeys.length > 0) {
            try {
              await apiCall("submissions.exam.cleanup_staging", {
                class: args.class as string,
                storage_keys: uploadedKeys
              });
            } catch (cleanupErr) {
              cleanupNote = ` (staging cleanup warning: ${cleanupErr instanceof Error ? cleanupErr.message : String(cleanupErr)})`;
            }
          } else if (publishStarted && uploadedKeys.length > 0) {
            cleanupNote =
              " (publication outcome indeterminate — staged binaries retained so an in-flight publish cannot be corrupted; re-run with --dry-run to reconcile)";
          }
          results[resultIdx] = {
            identifier: inspected.identifier,
            profile_id: planItem.profile_id,
            status: publishStarted ? "indeterminate" : "error",
            error: `${err instanceof Error ? err.message : String(err)}${cleanupNote}`
          };
        }
      }
    }

    await Promise.all(Array.from({ length: Math.min(concurrency, Math.max(1, workQueue.length)) }, () => worker()));

    const output = {
      class: prepareRes.class,
      assignment: prepareRes.assignment,
      rubric: prepareRes.rubric,
      summary: {
        created: results.filter((r) => r.status === "created" || r.status === "create").length,
        replaced: results.filter((r) => r.status === "replaced" || r.status === "replace").length,
        published: results.filter(
          (r) => r.status === "created" || r.status === "create" || r.status === "replaced" || r.status === "replace"
        ).length,
        skipped: results.filter((r) => r.status === "skipped" || r.status === "skip").length,
        blocked: results.filter((r) => r.status === "blocked_active_attempt").length,
        indeterminate: results.filter((r) => r.status === "indeterminate").length,
        errors: results.filter((r) => r.status === "error" || r.status === "indeterminate").length,
        missing_enrolled_students_count: prepareRes.summary.missing_enrolled_students_count
      },
      results
    };

    // Codex H9: always set non-zero exit code BEFORE emitting JSON when any student errored or is indeterminate
    if (output.summary.errors > 0) {
      process.exitCode = 1;
    }

    if (emitJson(args, output)) return;
    logger.step(`Imported unique exams for ${prepareRes.assignment.title}`);
    logger.info(
      `Published: ${output.summary.published} (created=${output.summary.created}, replaced=${output.summary.replaced}), Skipped: ${output.summary.skipped}, Blocked: ${output.summary.blocked}, Indeterminate: ${output.summary.indeterminate}, Errors: ${output.summary.errors}`
    );
    for (const r of results.filter((x) => x.status === "error" || x.status === "indeterminate")) {
      logger.error(`${r.identifier}: ${r.error}`);
    }
  } catch (error) {
    handleError(error);
  }
}
