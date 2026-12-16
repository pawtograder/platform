/**
 * CLI exam import commands — atomic two-phase provisioning for PrairieTest unique generated exams.
 *
 *   - submissions.exam.prepare: validates manifest against roster (>1,000 students via pageAll),
 *     rejects grouped students (unique generated exams are strictly per-student), resolves rubric
 *     criteria, computes canonical resolved_import_digest over effective rubric/criteria/files/MIME/SHA256,
 *     computes per-student plan (create | replace | skip | blocked_active_attempt | error), and when
 *     dry_run=false mints collision-free signed upload URLs (`upsert: false`) under
 *     `classes/<class_id>/staging/exam-imports/<import_id>/<profile_id>/<idx>_<uuid>_<leaf>`.
 *   - submissions.exam.publish: invokes `publish_provisioned_exam_submission` as the authenticated
 *     CLI user so staged binary existence/size, submission activation, file rows, answer keys,
 *     and waiting-attempt reconciliation all commit atomically.
 *   - submissions.exam.cleanup_staging: safe cleanup of unreferenced staged blobs ONLY — verifies
 *     against `submission_files` so a timed-out/interrupted publish response can never delete
 *     committed exam binaries, and propagates storage deletion errors.
 */

import type { MCPAuthContext } from "../../_shared/MCPAuth.ts";
import { createAuthenticatedSupabaseClient } from "../../_shared/MCPAuth.ts";
import type { Json } from "../../_shared/SupabaseTypes.d.ts";
import { registerCommand } from "../router.ts";
import { CLICommandError } from "../errors.ts";
import type { CLIResponse } from "../types.ts";
import { getAdminClient } from "../utils/supabase.ts";
import { classSummary, resolveAssignment, resolveClass } from "../utils/resolvers.ts";
import { assertUserCanAccessClass, userHasClassCapability } from "../utils/auth.ts";
import { pageAll } from "../utils/paging.ts";

const MAX_INLINE_CHARS = 5_000_000;
const MAX_BINARY_BYTES = 50 * 1024 * 1024;

interface PrepareFileDescriptor {
  name: string;
  is_binary: boolean;
  file_size: number;
  char_length?: number;
  mime_type?: string | null;
  sha256?: string;
}

interface PrepareAnswerKeyDescriptor {
  criterion_id?: number;
  part?: string;
  criterion?: string;
  content: string;
  metadata?: Json | null;
}

interface PrepareStudentDescriptor {
  email?: string;
  profile_id?: string;
  sis_user_id?: number;
  import_digest?: string;
  files: PrepareFileDescriptor[];
  answer_keys?: PrepareAnswerKeyDescriptor[];
}

interface ExamPrepareParams {
  class?: string | number;
  assignment?: string | number;
  rubric_id?: number;
  import_id?: string;
  dry_run?: boolean;
  replace?: boolean;
  force?: boolean;
  students?: PrepareStudentDescriptor[];
}

interface PublishFileInput {
  name: string;
  is_binary: boolean;
  contents?: string | null;
  storage_key?: string | null;
  file_size: number;
  mime_type?: string | null;
}

interface PublishAnswerKeyInput {
  rubric_criteria_id: number;
  content: string;
  metadata?: Json | null;
}

interface ExamPublishParams {
  class?: string | number;
  assignment?: string | number;
  profile_id?: string;
  import_digest?: string;
  replace?: boolean;
  force?: boolean;
  files?: PublishFileInput[];
  answer_keys?: PublishAnswerKeyInput[];
}

interface ExamCleanupParams {
  class?: string | number;
  storage_keys?: string[];
}

async function assertCanImportExams(userId: string, classId: number): Promise<void> {
  const canPrairieTest = await userHasClassCapability(userId, classId, "manage_prairietest_exams");
  if (canPrairieTest) return;
  const canAssignments = await userHasClassCapability(userId, classId, "manage_assignments");
  if (canAssignments) return;
  throw new CLICommandError("This command requires manage_prairietest_exams or manage_assignments capability", 403);
}

function sanitizeStorageLeaf(name: string): string {
  const normalized = name.replace(/\\/g, "/").replace(/^\/+/, "");
  const parts = normalized.split("/").filter((seg) => seg !== "" && seg !== "." && seg !== "..");
  if (parts.length === 0) {
    throw new CLICommandError(`Invalid logical file name: ${name}`, 400);
  }
  const leaf = parts[parts.length - 1].replace(/[^a-zA-Z0-9._-]/g, "_").slice(0, 80);
  return leaf || "file";
}

function canonicalizeJsonValue(value: unknown): unknown {
  if (value === null || typeof value !== "object") {
    return value;
  }
  if (Array.isArray(value)) {
    return value.map(canonicalizeJsonValue);
  }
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

async function computeResolvedImportDigest(
  rubricId: number,
  files: Array<{ name: string; is_binary: boolean; mime_type: string | null; sha256: string }>,
  resolvedKeys: Array<{ rubric_criteria_id: number; content: string; metadata?: Json | null }>
): Promise<string> {
  const payload = canonicalizeJsonValue({
    version: 2,
    rubric_id: rubricId,
    files: [...files]
      .map((f) => ({
        name: f.name,
        is_binary: f.is_binary,
        mime_type: f.mime_type,
        sha256: f.sha256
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
  const encoded = new TextEncoder().encode(JSON.stringify(payload));
  const hashBuf = await crypto.subtle.digest("SHA-256", encoded);
  return Array.from(new Uint8Array(hashBuf))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

async function handleExamPrepare(ctx: MCPAuthContext, params: ExamPrepareParams): Promise<CLIResponse> {
  if (!params.class) throw new CLICommandError("class is required", 400);
  if (!params.assignment) throw new CLICommandError("assignment is required", 400);
  if (!Array.isArray(params.students) || params.students.length === 0) {
    throw new CLICommandError("students must be a non-empty array", 400);
  }

  const supabase = getAdminClient();
  const classData = await resolveClass(supabase, params.class);
  await assertUserCanAccessClass(supabase, ctx.userId, classData.id);
  await assertCanImportExams(ctx.userId, classData.id);

  const assignment = await resolveAssignment(supabase, classData.id, params.assignment);
  const { data: fullAssignment, error: assignErr } = await supabase
    .from("assignments")
    .select("id, class_id, slug, title, repo_mode")
    .eq("id", assignment.id)
    .single();
  if (assignErr || !fullAssignment) {
    throw new CLICommandError(`Assignment not found: ${assignErr?.message ?? "unknown"}`, 404);
  }
  if (fullAssignment.repo_mode !== "none") {
    throw new CLICommandError(
      `Assignment "${fullAssignment.title}" has repo_mode="${fullAssignment.repo_mode}"; unique exam import requires repo_mode="none".`,
      400
    );
  }

  const { data: examBinding, error: bindingErr } = await supabase
    .from("assignment_prairietest_exams")
    .select("*")
    .eq("assignment_id", assignment.id)
    .maybeSingle();
  if (bindingErr) {
    throw new CLICommandError(`Failed to load PrairieTest exam binding: ${bindingErr.message}`, 500);
  }
  if (!examBinding) {
    throw new CLICommandError(
      `Assignment "${fullAssignment.title}" is not linked to a PrairieTest exam yet. Link it on the PrairieTest Exam management page first.`,
      400
    );
  }

  const targetRubricId = params.rubric_id ?? examBinding.release_rubric_id;
  const { data: rubricRow, error: rubricErr } = await supabase
    .from("rubrics")
    .select("id, name, review_round, assignment_id")
    .eq("id", targetRubricId)
    .eq("assignment_id", assignment.id)
    .maybeSingle();
  if (rubricErr || !rubricRow) {
    throw new CLICommandError(`Rubric #${targetRubricId} does not belong to assignment #${assignment.id}`, 400);
  }

  // Load rubric parts and criteria for resolving answer keys by ID or (part, criterion)
  const [{ data: rubricParts, error: partsErr }, { data: rubricCriteria, error: critErr }] = await Promise.all([
    supabase.from("rubric_parts").select("id, name").eq("rubric_id", targetRubricId),
    supabase.from("rubric_criteria").select("id, name, rubric_part_id").eq("rubric_id", targetRubricId)
  ]);
  if (partsErr || critErr) {
    throw new CLICommandError(`Failed to load rubric criteria: ${partsErr?.message ?? critErr?.message}`, 500);
  }

  const partNameById = new Map<number, string>();
  for (const p of rubricParts ?? []) partNameById.set(p.id, p.name);

  const criteriaById = new Map<number, { id: number; name: string; partName: string }>();
  const criteriaByPair = new Map<string, number[]>();
  const criteriaByName = new Map<string, number[]>();
  for (const c of rubricCriteria ?? []) {
    const partName = partNameById.get(c.rubric_part_id) ?? "";
    criteriaById.set(c.id, { id: c.id, name: c.name, partName });
    const pairKey = `${partName.trim().toLowerCase()}::${c.name.trim().toLowerCase()}`;
    criteriaByPair.set(pairKey, [...(criteriaByPair.get(pairKey) ?? []), c.id]);
    const nameKey = c.name.trim().toLowerCase();
    criteriaByName.set(nameKey, [...(criteriaByName.get(nameKey) ?? []), c.id]);
  }

  // Paginate full active student roster (>1,000 students supported)
  const roster = await pageAll<{
    id: number;
    user_id: string;
    private_profile_id: string;
    users: { email: string | null; sis_user_id: number | null } | null;
  }>(
    () =>
      supabase
        .from("user_roles")
        .select("id, user_id, private_profile_id, users(email, sis_user_id)")
        .eq("class_id", classData.id)
        .eq("role", "student")
        .eq("disabled", false)
        .order("id", { ascending: true }),
    "Failed to load class student roster"
  );

  const profileByEmail = new Map<string, string>();
  const profileBySis = new Map<number, string>();
  const activeProfileSet = new Set<string>();
  const emailByProfile = new Map<string, string | null>();
  for (const r of roster) {
    activeProfileSet.add(r.private_profile_id);
    const email = r.users?.email?.trim().toLowerCase() ?? null;
    emailByProfile.set(r.private_profile_id, email);
    if (email) profileByEmail.set(email, r.private_profile_id);
    if (r.users?.sis_user_id != null) profileBySis.set(r.users.sis_user_id, r.private_profile_id);
  }

  // Paginate existing active submissions, exam attempts, and assignment group memberships (Codex C4)
  const [activeSubs, existingAttempts, groupMemberships] = await Promise.all([
    pageAll<{
      id: number;
      profile_id: string | null;
      assignment_group_id: number | null;
      provisioned_import_digest: string | null;
    }>(
      () =>
        supabase
          .from("submissions")
          .select("id, profile_id, assignment_group_id, provisioned_import_digest")
          .eq("assignment_id", assignment.id)
          .eq("is_active", true)
          .order("id", { ascending: true }),
      "Failed to load existing submissions"
    ),
    pageAll<{
      id: number;
      student_profile_id: string;
      state: string;
    }>(
      () =>
        supabase
          .from("prairietest_exam_attempts")
          .select("id, student_profile_id, state")
          .eq("assignment_id", assignment.id)
          .order("id", { ascending: true }),
      "Failed to load existing exam attempts"
    ),
    pageAll<{
      id: number;
      profile_id: string;
      assignment_group_id: number;
    }>(
      () =>
        supabase
          .from("assignment_groups_members")
          .select("id, profile_id, assignment_group_id")
          .eq("assignment_id", assignment.id)
          .order("id", { ascending: true }),
      "Failed to load assignment group memberships"
    )
  ]);

  const activeSubByProfile = new Map<string, { id: number; digest: string | null }>();
  for (const s of activeSubs) {
    if (s.profile_id && s.assignment_group_id == null) {
      activeSubByProfile.set(s.profile_id, { id: s.id, digest: s.provisioned_import_digest });
    }
  }
  const attemptByProfile = new Map<string, string>();
  for (const a of existingAttempts) {
    attemptByProfile.set(a.student_profile_id, a.state);
  }
  const groupByProfile = new Map<string, number>();
  for (const gm of groupMemberships) {
    groupByProfile.set(gm.profile_id, gm.assignment_group_id);
  }

  const importId = (params.import_id || crypto.randomUUID()).replace(/[^a-zA-Z0-9_-]/g, "_");
  const dryRun = Boolean(params.dry_run);
  const replace = Boolean(params.replace);
  const force = Boolean(params.force);

  const seenProfiles = new Set<string>();
  const allocatedStorageKeys = new Set<string>();
  const plan: Array<{
    identifier: string;
    profile_id: string | null;
    action: "create" | "replace" | "skip" | "blocked_active_attempt" | "error";
    reason?: string;
    existing_submission_id?: number | null;
    resolved_import_digest?: string;
    resolved_answer_keys?: Array<{ rubric_criteria_id: number; content: string; metadata?: Json | null }>;
    binary_uploads?: Array<{ name: string; storage_key: string; signed_url: string; token: string }>;
  }> = [];

  for (const student of params.students) {
    const identifier =
      student.email ??
      (student.sis_user_id != null ? `sis:${student.sis_user_id}` : (student.profile_id ?? "(unknown)"));
    let profileId: string | null = null;
    if (student.profile_id && activeProfileSet.has(student.profile_id)) {
      profileId = student.profile_id;
    } else if (student.email) {
      profileId = profileByEmail.get(student.email.trim().toLowerCase()) ?? null;
    } else if (student.sis_user_id != null) {
      profileId = profileBySis.get(student.sis_user_id) ?? null;
    }

    if (!profileId) {
      plan.push({ identifier, profile_id: null, action: "error", reason: "No active student matched in class roster" });
      continue;
    }
    if (seenProfiles.has(profileId)) {
      plan.push({ identifier, profile_id: profileId, action: "error", reason: "Duplicate student entry in manifest" });
      continue;
    }
    seenProfiles.add(profileId);

    // Reject students in assignment groups (Codex C4: unique generated exams are strictly per-student)
    const groupId = groupByProfile.get(profileId);
    if (groupId != null) {
      plan.push({
        identifier,
        profile_id: profileId,
        action: "error",
        reason: `Student belongs to assignment group #${groupId}; unique generated exams must be provisioned for individual students`
      });
      continue;
    }

    // Validate files
    if (!Array.isArray(student.files) || student.files.length === 0) {
      plan.push({ identifier, profile_id: profileId, action: "error", reason: "Student has no files in manifest" });
      continue;
    }
    const seenNames = new Set<string>();
    let fileValidationError: string | null = null;
    const canonicalFiles: Array<{ name: string; is_binary: boolean; mime_type: string | null; sha256: string }> = [];
    for (const f of student.files) {
      const logicalName = (f.name ?? "").trim();
      if (!logicalName) {
        fileValidationError = "File entry is missing name";
        break;
      }
      if (seenNames.has(logicalName)) {
        fileValidationError = `Duplicate logical filename "${logicalName}"`;
        break;
      }
      seenNames.add(logicalName);
      if (f.is_binary) {
        if (f.file_size > MAX_BINARY_BYTES) {
          fileValidationError = `Binary file "${logicalName}" exceeds 50 MiB (${f.file_size} bytes)`;
          break;
        }
      } else {
        const chars = f.char_length ?? f.file_size;
        if (chars > MAX_INLINE_CHARS) {
          fileValidationError = `Inline file "${logicalName}" exceeds 5,000,000 characters (${chars})`;
          break;
        }
      }
      if (!f.sha256 || !/^[0-9a-f]{64}$/i.test(f.sha256)) {
        fileValidationError = `File "${logicalName}" is missing a valid sha256 digest`;
        break;
      }
      canonicalFiles.push({
        name: logicalName,
        is_binary: Boolean(f.is_binary),
        mime_type: f.mime_type ?? null,
        sha256: f.sha256.toLowerCase()
      });
    }
    if (fileValidationError) {
      plan.push({ identifier, profile_id: profileId, action: "error", reason: fileValidationError });
      continue;
    }

    // Resolve answer keys
    const resolvedKeys: Array<{ rubric_criteria_id: number; content: string; metadata?: Json | null }> = [];
    const seenCriteria = new Set<number>();
    let keyError: string | null = null;
    for (const key of student.answer_keys ?? []) {
      if (!key.content || !key.content.trim()) {
        keyError = "Answer key entry has empty content";
        break;
      }
      let critId: number | null = null;
      if (key.criterion_id != null) {
        if (!criteriaById.has(key.criterion_id)) {
          keyError = `criterion_id ${key.criterion_id} does not exist on rubric #${targetRubricId}`;
          break;
        }
        critId = key.criterion_id;
      } else if (key.criterion) {
        const matches = key.part
          ? (criteriaByPair.get(`${key.part.trim().toLowerCase()}::${key.criterion.trim().toLowerCase()}`) ?? [])
          : (criteriaByName.get(key.criterion.trim().toLowerCase()) ?? []);
        if (matches.length === 0) {
          keyError = `Criterion "${key.part ? `${key.part} / ` : ""}${key.criterion}" not found on rubric #${targetRubricId}`;
          break;
        }
        if (matches.length > 1) {
          keyError = `Criterion "${key.criterion}" is ambiguous (${matches.length} matches); specify "part" or "criterion_id"`;
          break;
        }
        critId = matches[0];
      } else {
        keyError = "Answer key must specify criterion_id or criterion name";
        break;
      }

      if (seenCriteria.has(critId)) {
        keyError = `Duplicate answer key for criterion #${critId}`;
        break;
      }
      seenCriteria.add(critId);
      resolvedKeys.push({
        rubric_criteria_id: critId,
        content: key.content,
        metadata: key.metadata ?? null
      });
    }
    if (keyError) {
      plan.push({ identifier, profile_id: profileId, action: "error", reason: keyError });
      continue;
    }

    // Compute canonical digest over resolved rubric_id, criterion IDs, logical filenames, binary flags,
    // MIME types, content hashes, and canonicalized metadata (Codex H8).
    const resolvedImportDigest = await computeResolvedImportDigest(targetRubricId, canonicalFiles, resolvedKeys);

    const existingSub = activeSubByProfile.get(profileId);
    const attemptState = attemptByProfile.get(profileId);
    const hasStartedAttempt =
      attemptState === "active" ||
      attemptState === "submitted" ||
      attemptState === "expired" ||
      attemptState === "revoked";

    let action: "create" | "replace" | "skip" | "blocked_active_attempt";
    let reason: string | undefined;
    if (!existingSub) {
      action = "create";
    } else if (existingSub.digest && existingSub.digest === resolvedImportDigest) {
      action = "skip";
      reason = "Already imported with identical resolved digest";
    } else if (!replace) {
      action = "skip";
      reason = "Active submission already exists (pass --replace to overwrite)";
    } else if (hasStartedAttempt && !force) {
      action = "blocked_active_attempt";
      reason = `Student attempt is already "${attemptState}" (pass --force to replace)`;
    } else {
      action = "replace";
    }

    const binaryUploads: Array<{ name: string; storage_key: string; signed_url: string; token: string }> = [];
    if (!dryRun && (action === "create" || action === "replace")) {
      for (let fileIdx = 0; fileIdx < student.files.length; fileIdx++) {
        const f = student.files[fileIdx];
        if (!f.is_binary) continue;
        // Collision-free staged object path (Codex H7): opaque UUID + index prevents many-to-one sanitization collisions
        const safeLeaf = sanitizeStorageLeaf(f.name);
        const storageKey = `classes/${classData.id}/staging/exam-imports/${importId}/${profileId}/${fileIdx}_${crypto.randomUUID()}_${safeLeaf}`;
        if (allocatedStorageKeys.has(storageKey)) {
          throw new CLICommandError(`Duplicate staged storage key generated for ${f.name}`, 500);
        }
        allocatedStorageKeys.add(storageKey);

        const { data: signed, error: signErr } = await supabase.storage
          .from("submission-files")
          .createSignedUploadUrl(storageKey, { upsert: false });
        if (signErr || !signed) {
          throw new CLICommandError(`Failed to create signed upload URL for ${f.name}: ${signErr?.message}`, 500);
        }
        binaryUploads.push({
          name: f.name,
          storage_key: storageKey,
          signed_url: signed.signedUrl,
          token: signed.token
        });
      }
    }

    plan.push({
      identifier,
      profile_id: profileId,
      action,
      reason,
      existing_submission_id: existingSub?.id ?? null,
      resolved_import_digest: resolvedImportDigest,
      resolved_answer_keys: resolvedKeys,
      binary_uploads: binaryUploads
    });
  }

  const missingFromManifest = roster
    .filter((r) => !seenProfiles.has(r.private_profile_id))
    .map((r) => emailByProfile.get(r.private_profile_id) ?? r.private_profile_id);

  return {
    success: true,
    data: {
      class: classSummary(classData),
      assignment: { id: fullAssignment.id, slug: fullAssignment.slug, title: fullAssignment.title },
      rubric: { id: rubricRow.id, name: rubricRow.name, review_round: rubricRow.review_round },
      import_id: importId,
      dry_run: dryRun,
      plan,
      summary: {
        total_manifest_students: params.students.length,
        create: plan.filter((p) => p.action === "create").length,
        replace: plan.filter((p) => p.action === "replace").length,
        skip: plan.filter((p) => p.action === "skip").length,
        blocked_active_attempt: plan.filter((p) => p.action === "blocked_active_attempt").length,
        errors: plan.filter((p) => p.action === "error").length,
        missing_enrolled_students_count: missingFromManifest.length,
        missing_enrolled_students_sample: missingFromManifest.slice(0, 20)
      }
    }
  };
}

async function handleExamPublish(ctx: MCPAuthContext, params: ExamPublishParams): Promise<CLIResponse> {
  if (!params.class) throw new CLICommandError("class is required", 400);
  if (!params.assignment) throw new CLICommandError("assignment is required", 400);
  if (!params.profile_id) throw new CLICommandError("profile_id is required", 400);
  if (!params.import_digest) throw new CLICommandError("import_digest is required", 400);

  const supabase = getAdminClient();
  const classData = await resolveClass(supabase, params.class);
  await assertUserCanAccessClass(supabase, ctx.userId, classData.id);
  await assertCanImportExams(ctx.userId, classData.id);

  const assignment = await resolveAssignment(supabase, classData.id, params.assignment);
  const callerClient = await createAuthenticatedSupabaseClient(ctx.userId);

  const { data, error } = await callerClient.rpc("publish_provisioned_exam_submission", {
    p_assignment_id: assignment.id,
    p_profile_id: params.profile_id,
    p_files: (params.files ?? []) as unknown as Json,
    p_answer_keys: (params.answer_keys ?? []) as unknown as Json,
    p_import_digest: params.import_digest,
    p_replace: Boolean(params.replace),
    p_force: Boolean(params.force)
  });

  if (error) {
    throw new CLICommandError(`Failed to publish exam submission: ${error.message}`, 400);
  }

  return {
    success: true,
    data
  };
}

async function handleExamCleanupStaging(ctx: MCPAuthContext, params: ExamCleanupParams): Promise<CLIResponse> {
  if (!params.class) throw new CLICommandError("class is required", 400);
  const supabase = getAdminClient();
  const classData = await resolveClass(supabase, params.class);
  await assertUserCanAccessClass(supabase, ctx.userId, classData.id);
  await assertCanImportExams(ctx.userId, classData.id);

  const expectedPrefix = `classes/${classData.id}/staging/exam-imports/`;
  const validKeys = Array.from(
    new Set((params.storage_keys ?? []).filter((k) => k.startsWith(expectedPrefix) && !k.includes("..")))
  );
  if (validKeys.length === 0) {
    return { success: true, data: { removed: 0, skipped_referenced: 0 } };
  }

  // Codex C1: NEVER delete any staged storage_key that is already referenced by a committed
  // submission_files row (e.g. if publish committed right before an HTTP timeout/disconnect).
  const { data: referencedRows, error: refErr } = await supabase
    .from("submission_files")
    .select("storage_key")
    .eq("class_id", classData.id)
    .in("storage_key", validKeys);
  if (refErr) {
    throw new CLICommandError(`Failed to verify staged keys before cleanup: ${refErr.message}`, 500);
  }

  const referencedSet = new Set(
    (referencedRows ?? []).map((r) => r.storage_key).filter((k): k is string => typeof k === "string")
  );
  const unreferencedKeys = validKeys.filter((k) => !referencedSet.has(k));

  if (unreferencedKeys.length > 0) {
    const { error: removeErr } = await supabase.storage.from("submission-files").remove(unreferencedKeys);
    if (removeErr) {
      throw new CLICommandError(`Failed to remove staged storage objects: ${removeErr.message}`, 500);
    }
  }

  return {
    success: true,
    data: {
      removed: unreferencedKeys.length,
      skipped_referenced: referencedSet.size
    }
  };
}

registerCommand({
  name: "submissions.exam.prepare",
  requiredScope: "cli:write",
  handler: handleExamPrepare
});

registerCommand({
  name: "submissions.exam.publish",
  requiredScope: "cli:write",
  handler: handleExamPublish
});

registerCommand({
  name: "submissions.exam.cleanup_staging",
  requiredScope: "cli:write",
  handler: handleExamCleanupStaging
});
