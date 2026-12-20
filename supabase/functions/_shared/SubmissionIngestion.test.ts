/**
 * Unit test for the unified submission ingestion core (SubmissionIngestion.ts).
 *
 * Builds a small in-memory zip (one text file + one binary file, both under a
 * top-level dir like a GitHub zipball) and runs `ingestSubmissionFilesFromZip`
 * against a thin in-memory fake of the admin Supabase client. Asserts:
 *   - the text file is written inline to submission_files.contents,
 *   - the binary file is uploaded to the submission-files storage bucket at the
 *     expected submission-scoped key, and its submission_files row references it,
 *   - the combined empty-hash matches an independent recomputation,
 *   - the fileFilter restricts ingestion,
 *   - empty detection flips isEmpty when the handout-hash table matches,
 *   - a file whose name carries no extension is classified by its bytes: a
 *     compiled executable goes to storage, a Makefile stays inline.
 *
 * Run from supabase/functions:  deno test _shared/SubmissionIngestion.test.ts
 * (it pulls npm:jszip + npm:unzipper from the global deno cache; no DB needed).
 */
import { assert, assertEquals, assertRejects } from "jsr:@std/assert@^1";
import { Buffer } from "node:buffer";
import { createHash } from "node:crypto";
import JSZip from "npm:jszip@3.10.1";

// SubmissionIngestion.ts imports cloneRepository from GitHubWrapper.ts, which
// constructs an Octokit App at module load and requires a non-empty private key.
// This unit test never calls cloneRepository (it exercises the zip path only),
// but the import still triggers that ctor — so we provide a throwaway, runtime-
// generated RSA key BEFORE the module is imported, then dynamic-import the
// function under test. (Mirrors the dummy-RSA-key approach the e2e harness uses.)
async function generateDummyPkcs8Pem(): Promise<string> {
  const key = await crypto.subtle.generateKey(
    { name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" },
    true,
    ["sign", "verify"]
  );
  const pkcs8 = await crypto.subtle.exportKey("pkcs8", key.privateKey);
  const b64 = btoa(String.fromCharCode(...new Uint8Array(pkcs8)));
  return `-----BEGIN PRIVATE KEY-----\n${b64.match(/.{1,64}/g)!.join("\n")}\n-----END PRIVATE KEY-----\n`;
}
Deno.env.set("GITHUB_PRIVATE_KEY_STRING", await generateDummyPkcs8Pem());
Deno.env.set("GITHUB_APP_ID", "1");

const {
  computeEmptyCheckHashFromZip,
  ingestSubmissionFilesFromZip,
  ingestSubmissionFilesFromRepo,
  collectTextFilesFromZipBuffer,
  ForgejoIngestionNotConfiguredError,
  MAX_SUBMISSION_ZIP_MB,
  SubmissionFileTooLargeError,
  SubmissionTooLargeError
} = await import("./SubmissionIngestion.ts");

// ---- helpers -------------------------------------------------------------

function sha256Hex(buf: Uint8Array): string {
  const h = createHash("sha256");
  h.update(buf);
  return h.digest("hex");
}

function combinedHash(fileHashes: Record<string, string>): string {
  const input = Object.keys(fileHashes)
    .sort()
    .map((n) => `${n}\0${fileHashes[n]}\n`)
    .join("");
  return sha256Hex(Buffer.from(input, "utf-8"));
}

type InsertedFileRow = {
  id?: number;
  submission_id: number;
  name: string;
  profile_id: string | null;
  assignment_group_id: number | null;
  contents: string | null;
  class_id: number;
  is_binary: boolean;
  file_size: number;
  mime_type?: string;
  storage_key?: string;
};

type StorageUpload = { key: string; size: number; contentType?: string; upsert?: boolean };

/**
 * Minimal fake of the admin Supabase client covering exactly the surface
 * SubmissionIngestion uses: submission_files insert/delete, assignment_handout_file_hashes
 * select chain, and storage upload/remove.
 */
function makeFakeSupabase(
  opts: {
    handoutHashesByAssignment?: Map<number, Set<string>>;
    onInsertFile?: (row: InsertedFileRow, insertIndex: number) => { error: { message: string } | null } | void;
  } = {}
) {
  const insertedFiles: InsertedFileRow[] = [];
  const storageUploads: StorageUpload[] = [];
  const removedStorageKeys: string[] = [];
  const handoutHashesByAssignment = opts.handoutHashesByAssignment ?? new Map<number, Set<string>>();
  let nextFileId = 1;
  let insertCount = 0;

  const handoutQuery = {
    _assignmentId: undefined as number | undefined,
    _combinedHash: undefined as string | undefined,
    eq(col: string, val: unknown) {
      if (col === "assignment_id") this._assignmentId = val as number;
      if (col === "combined_hash") this._combinedHash = val as string;
      return this;
    },
    limit() {
      return this;
    },
    // deno-lint-ignore require-await
    async maybeSingle() {
      // Honor BOTH assignment_id and combined_hash: a hash recorded under one assignment must
      // not satisfy a lookup scoped to a different assignment. This catches a regression where
      // ingestSubmissionFilesFromZip queries the handout hashes under the wrong assignment.
      const hashes = this._assignmentId !== undefined ? handoutHashesByAssignment.get(this._assignmentId) : undefined;
      const match = this._combinedHash !== undefined && hashes !== undefined && hashes.has(this._combinedHash);
      // reset for any subsequent use
      this._assignmentId = undefined;
      this._combinedHash = undefined;
      return { data: match ? { id: 1 } : null, error: null };
    }
  };

  const client = {
    from(table: string) {
      if (table === "submission_files") {
        return {
          insert(row: InsertedFileRow) {
            insertCount++;
            const override = opts.onInsertFile?.(row, insertCount);
            if (override?.error) {
              return {
                select: () => Promise.resolve({ data: null, error: override.error }),
                then: (resolve: (v: { data: null; error: { message: string } }) => void) =>
                  Promise.resolve({ data: null, error: override.error! }).then(resolve)
              };
            }
            const id = nextFileId++;
            insertedFiles.push({ ...row, id });
            return {
              select: () => Promise.resolve({ data: [{ id }], error: null }),
              then: (resolve: (v: { data: { id: number }[]; error: null }) => void) =>
                Promise.resolve({ data: [{ id }], error: null }).then(resolve)
            };
          },
          delete() {
            const filters: { submission_id?: number; ids?: number[]; names?: string[] } = {};
            const dq = {
              eq(col: string, val: unknown) {
                if (col === "submission_id") filters.submission_id = val as number;
                return dq;
              },
              in(col: string, vals: unknown[]) {
                if (col === "id") filters.ids = vals as number[];
                if (col === "name") filters.names = vals as string[];
                return dq;
              },
              then(resolve: (v: { error: null }) => void) {
                for (let i = insertedFiles.length - 1; i >= 0; i--) {
                  const f = insertedFiles[i];
                  if (filters.submission_id !== undefined && f.submission_id !== filters.submission_id) continue;
                  if (filters.ids && (f.id === undefined || !filters.ids.includes(f.id))) continue;
                  if (filters.names && !filters.names.includes(f.name)) continue;
                  insertedFiles.splice(i, 1);
                }
                return Promise.resolve({ error: null }).then(resolve);
              }
            };
            return dq;
          }
        };
      }
      if (table === "assignment_handout_file_hashes") {
        return {
          select() {
            return handoutQuery;
          }
        };
      }
      throw new Error(`unexpected table ${table}`);
    },
    storage: {
      from(bucket: string) {
        assertEquals(bucket, "submission-files");
        return {
          // deno-lint-ignore require-await
          async upload(key: string, contents: Buffer, options?: { contentType?: string; upsert?: boolean }) {
            storageUploads.push({
              key,
              size: contents.length,
              contentType: options?.contentType,
              upsert: options?.upsert
            });
            return { error: null };
          },
          // deno-lint-ignore require-await
          async remove(keys: string[]) {
            removedStorageKeys.push(...keys);
            return { error: null };
          }
        };
      }
    }
  };

  return { client, insertedFiles, storageUploads, removedStorageKeys };
}

async function buildZip(entries: Record<string, Uint8Array | string>, topDir = "repo-main"): Promise<Buffer> {
  const zip = new JSZip();
  for (const [path, contents] of Object.entries(entries)) {
    zip.file(`${topDir}/${path}`, contents);
  }
  const out = await zip.generateAsync({ type: "uint8array" });
  return Buffer.from(out);
}

// ---- tests ---------------------------------------------------------------

const TEXT_CONTENTS = "package com.example;\n\npublic class Main {}\n";
// A tiny valid-ish PNG header + bytes (content is opaque to the ingester; it's
// classified binary purely by the .png extension).
const PNG_BYTES = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4, 5, 6, 7, 8]);

Deno.test("ingestSubmissionFilesFromZip: text inline, binary→storage, combined hash", async () => {
  const zipBuffer = await buildZip({
    "src/Main.java": TEXT_CONTENTS,
    "assets/logo.png": PNG_BYTES
  });

  const { client, insertedFiles, storageUploads } = makeFakeSupabase();

  const result = await ingestSubmissionFilesFromZip({
    // deno-lint-ignore no-explicit-any
    adminSupabase: client as any,
    zipBuffer,
    submissionId: 42,
    classId: 7,
    profileId: "profile-abc",
    groupId: null,
    detectEmptyForAssignmentId: 99
  });

  // Two rows written: one text, one binary.
  assertEquals(insertedFiles.length, 2);

  const textRow = insertedFiles.find((r) => r.name === "src/Main.java");
  assert(textRow, "text row should exist");
  assertEquals(textRow!.is_binary, false);
  assertEquals(textRow!.contents, TEXT_CONTENTS);
  assertEquals(textRow!.storage_key, undefined);
  assertEquals(textRow!.submission_id, 42);
  assertEquals(textRow!.class_id, 7);
  assertEquals(textRow!.profile_id, "profile-abc");
  assertEquals(textRow!.file_size, Buffer.from(TEXT_CONTENTS, "utf-8").length);

  const binRow = insertedFiles.find((r) => r.name === "assets/logo.png");
  assert(binRow, "binary row should exist");
  assertEquals(binRow!.is_binary, true);
  assertEquals(binRow!.contents, null);
  assertEquals(binRow!.mime_type, "image/png");
  // Submission-scoped key shape that can_access_submission_storage_path authorizes.
  assertEquals(binRow!.storage_key, "classes/7/profiles/profile-abc/submissions/42/files/assets/logo.png");

  // The binary blob was uploaded to the bucket at the same key.
  assertEquals(storageUploads.length, 1);
  assertEquals(storageUploads[0].key, "classes/7/profiles/profile-abc/submissions/42/files/assets/logo.png");
  assertEquals(storageUploads[0].size, PNG_BYTES.length);
  assertEquals(storageUploads[0].contentType, "image/png");

  // Combined hash matches an independent recomputation over the two files.
  const expected = combinedHash({
    "src/Main.java": sha256Hex(Buffer.from(TEXT_CONTENTS, "utf-8")),
    "assets/logo.png": sha256Hex(Buffer.from(PNG_BYTES))
  });
  assertEquals(result.combinedHash, expected);

  // No handout hash recorded → not empty.
  assertEquals(result.isEmpty, false);
});

Deno.test("ingestSubmissionFilesFromZip: group submissions key on group id", async () => {
  const zipBuffer = await buildZip({ "a.png": PNG_BYTES });
  const { client, insertedFiles } = makeFakeSupabase();

  await ingestSubmissionFilesFromZip({
    // deno-lint-ignore no-explicit-any
    adminSupabase: client as any,
    zipBuffer,
    submissionId: 5,
    classId: 1,
    profileId: null,
    groupId: 88
  });

  assertEquals(insertedFiles.length, 1);
  assertEquals(insertedFiles[0].assignment_group_id, 88);
  assertEquals(insertedFiles[0].profile_id, null);
  // storageProfileKey falls back to the group id when profileId is null.
  assertEquals(insertedFiles[0].storage_key, "classes/1/profiles/88/submissions/5/files/a.png");
});

Deno.test("ingestSubmissionFilesFromZip: fileFilter restricts ingestion", async () => {
  const zipBuffer = await buildZip({
    "keep.java": "keep\n",
    "skip.txt": "skip\n"
  });
  const { client, insertedFiles } = makeFakeSupabase();

  const result = await ingestSubmissionFilesFromZip({
    // deno-lint-ignore no-explicit-any
    adminSupabase: client as any,
    zipBuffer,
    submissionId: 1,
    classId: 1,
    profileId: "p",
    groupId: null,
    fileFilter: (rel) => rel.endsWith(".java")
  });

  assertEquals(insertedFiles.length, 1);
  assertEquals(insertedFiles[0].name, "keep.java");
  // No detectEmptyForAssignmentId → isEmpty is null, but combinedHash still computed.
  assertEquals(result.isEmpty, null);
  assertEquals(result.combinedHash, combinedHash({ "keep.java": sha256Hex(Buffer.from("keep\n", "utf-8")) }));
});

Deno.test("ingestSubmissionFilesFromZip: empty detection flips when handout hash matches", async () => {
  const zipBuffer = await buildZip({ "Main.java": TEXT_CONTENTS });
  const matchingHash = combinedHash({ "Main.java": sha256Hex(Buffer.from(TEXT_CONTENTS, "utf-8")) });

  const { client } = makeFakeSupabase({ handoutHashesByAssignment: new Map([[123, new Set([matchingHash])]]) });

  const result = await ingestSubmissionFilesFromZip({
    // deno-lint-ignore no-explicit-any
    adminSupabase: client as any,
    zipBuffer,
    submissionId: 1,
    classId: 1,
    profileId: "p",
    groupId: null,
    detectEmptyForAssignmentId: 123
  });

  assertEquals(result.combinedHash, matchingHash);
  assertEquals(result.isEmpty, true);
});

Deno.test(
  "ingestSubmissionFilesFromZip: empty detection ignores a hash recorded under a different assignment",
  async () => {
    const zipBuffer = await buildZip({ "Main.java": TEXT_CONTENTS });
    const matchingHash = combinedHash({ "Main.java": sha256Hex(Buffer.from(TEXT_CONTENTS, "utf-8")) });

    // The handout hash is recorded for assignment 999, but ingestion is scoped to assignment 123,
    // so it must NOT be treated as empty — the lookup is assignment-scoped.
    const { client } = makeFakeSupabase({ handoutHashesByAssignment: new Map([[999, new Set([matchingHash])]]) });

    const result = await ingestSubmissionFilesFromZip({
      // deno-lint-ignore no-explicit-any
      adminSupabase: client as any,
      zipBuffer,
      submissionId: 1,
      classId: 1,
      profileId: "p",
      groupId: null,
      detectEmptyForAssignmentId: 123
    });

    assertEquals(result.combinedHash, matchingHash);
    assertEquals(result.isEmpty, false);
  }
);

// emptyHashFilter (#895): the push-direct path stores the WHOLE repo so an
// instructor can hand-grade it, but `assignment_handout_file_hashes` records only
// the configured submissionFiles. Without narrowing the comparison, the two hashes
// cover different file sets and an untouched starter push never reads as empty.
Deno.test("ingestSubmissionFilesFromZip: emptyHashFilter narrows the empty-check hash to matching files", async () => {
  // Whole tree = the graded file plus noise the handout hashes do not cover.
  const zipBuffer = await buildZip({
    "Main.java": TEXT_CONTENTS,
    "README.md": "# instructions\n",
    ".github/workflows/grade.yml.disabled": "on: workflow_dispatch\n"
  });

  // Handout hash covers ONLY Main.java, mirroring submissionFiles: ["**/*.java"].
  const handoutHash = combinedHash({ "Main.java": sha256Hex(Buffer.from(TEXT_CONTENTS, "utf-8")) });
  const { client, insertedFiles } = makeFakeSupabase({
    handoutHashesByAssignment: new Map([[123, new Set([handoutHash])]])
  });

  const result = await ingestSubmissionFilesFromZip({
    // deno-lint-ignore no-explicit-any
    adminSupabase: client as any,
    zipBuffer,
    submissionId: 1,
    classId: 1,
    profileId: "p",
    groupId: null,
    detectEmptyForAssignmentId: 123,
    emptyHashFilter: (name) => name.endsWith(".java")
  });

  // Every file is still stored — the filter affects only the comparison.
  assertEquals(insertedFiles.length, 3);
  // combinedHash still reflects the whole tree, so it differs from the handout's.
  assert(result.combinedHash !== handoutHash, "whole-tree hash should differ from the handout subset hash");
  // ...but the narrowed comparison matches, so the push is correctly seen as empty.
  assertEquals(result.isEmpty, true);
});

Deno.test(
  "ingestSubmissionFilesFromZip: emptyHashFilter still reports non-empty when a graded file changed",
  async () => {
    const zipBuffer = await buildZip({
      "Main.java": TEXT_CONTENTS + "\n// my work\n",
      "README.md": "# instructions\n"
    });

    const handoutHash = combinedHash({ "Main.java": sha256Hex(Buffer.from(TEXT_CONTENTS, "utf-8")) });
    const { client } = makeFakeSupabase({ handoutHashesByAssignment: new Map([[123, new Set([handoutHash])]]) });

    const result = await ingestSubmissionFilesFromZip({
      // deno-lint-ignore no-explicit-any
      adminSupabase: client as any,
      zipBuffer,
      submissionId: 1,
      classId: 1,
      profileId: "p",
      groupId: null,
      detectEmptyForAssignmentId: 123,
      emptyHashFilter: (name) => name.endsWith(".java")
    });

    assertEquals(result.isEmpty, false);
  }
);

Deno.test("ingestSubmissionFilesFromZip: without emptyHashFilter the whole-tree hash is used (unchanged)", async () => {
  const zipBuffer = await buildZip({ "Main.java": TEXT_CONTENTS, "README.md": "# instructions\n" });
  // Recording only the Main.java subset must NOT match when nothing narrows the
  // comparison — this is the pre-existing behavior the filter exists to fix.
  const subsetHash = combinedHash({ "Main.java": sha256Hex(Buffer.from(TEXT_CONTENTS, "utf-8")) });
  const { client } = makeFakeSupabase({ handoutHashesByAssignment: new Map([[123, new Set([subsetHash])]]) });

  const result = await ingestSubmissionFilesFromZip({
    // deno-lint-ignore no-explicit-any
    adminSupabase: client as any,
    zipBuffer,
    submissionId: 1,
    classId: 1,
    profileId: "p",
    groupId: null,
    detectEmptyForAssignmentId: 123
  });

  assertEquals(result.isEmpty, false);
});

// Regression: when the glob set matches NONE of the submitted files, the narrowed hash is
// the hash of the empty set. The handout side records that same constant whenever its own
// tree has no matching file, so a naive comparison reports "identical to the handout" and
// the caller deletes a submission full of real work.
Deno.test("ingestSubmissionFilesFromZip: an emptyHashFilter that matches nothing reports not-empty", async () => {
  const zipBuffer = await buildZip({
    "essay.md": "# a lot of real work\n",
    "notes.txt": "more real work\n"
  });
  // The handout's recorded hash for globs that match nothing in its tree either.
  const emptySetHash = combinedHash({});
  const { client, insertedFiles } = makeFakeSupabase({
    handoutHashesByAssignment: new Map([[123, new Set([emptySetHash])]])
  });

  const result = await ingestSubmissionFilesFromZip({
    // deno-lint-ignore no-explicit-any
    adminSupabase: client as any,
    zipBuffer,
    submissionId: 1,
    classId: 1,
    profileId: "p",
    groupId: null,
    detectEmptyForAssignmentId: 123,
    // Mirrors submissionFiles: ["**/*.java"] on a repo whose work is all markdown.
    emptyHashFilter: (name) => name.endsWith(".java")
  });

  assertEquals(insertedFiles.length, 2);
  assertEquals(result.isEmpty, false);
});

// Regression (prod): a student compiled `mystery.c` and committed the resulting
// executable next to it. `mystery` has no extension, so extension-only detection
// called it text and the ingester sent NUL-laden bytes to
// `submission_files.contents`; Postgres rejected the JSON escape ("unsupported
// Unicode escape sequence"), the rollback tore the submission down, and every
// later push to that repo failed identically.
const ELF_BYTES = new Uint8Array([
  0x7f,
  0x45,
  0x4c,
  0x46, // \x7fELF
  0x02,
  0x01,
  0x01,
  0x00, // 64-bit, little-endian, ELF v1, System V ABI
  0x00,
  0x00,
  0x00,
  0x00,
  0x00,
  0x00,
  0x00,
  0x00, // padding — the NUL run that breaks the text insert
  0x02,
  0x00,
  0x3e,
  0x00 // ET_EXEC, EM_X86_64
]);

Deno.test("ingestSubmissionFilesFromZip: an extensionless binary goes to storage, not contents", async () => {
  const zipBuffer = await buildZip({
    "module-01/mystery.c": "int main(void) { return 0; }\n",
    "module-01/mystery": ELF_BYTES
  });
  const { client, insertedFiles, storageUploads } = makeFakeSupabase();

  const result = await ingestSubmissionFilesFromZip({
    // deno-lint-ignore no-explicit-any
    adminSupabase: client as any,
    zipBuffer,
    submissionId: 42,
    classId: 7,
    profileId: "profile-abc",
    groupId: null
  });

  assertEquals(insertedFiles.length, 2);

  const binRow = insertedFiles.find((r) => r.name === "module-01/mystery");
  assert(binRow, "the executable should still be ingested, as a binary");
  assertEquals(binRow!.is_binary, true);
  assertEquals(binRow!.contents, null);
  // No extension to map, so the generic type.
  assertEquals(binRow!.mime_type, "application/octet-stream");
  assertEquals(binRow!.storage_key, "classes/7/profiles/profile-abc/submissions/42/files/module-01/mystery");
  assertEquals(binRow!.file_size, ELF_BYTES.length);

  assertEquals(storageUploads.length, 1);
  assertEquals(storageUploads[0].key, "classes/7/profiles/profile-abc/submissions/42/files/module-01/mystery");
  assertEquals(storageUploads[0].size, ELF_BYTES.length);

  // The source next to it is unaffected.
  const srcRow = insertedFiles.find((r) => r.name === "module-01/mystery.c");
  assertEquals(srcRow!.is_binary, false);
  assertEquals(srcRow!.contents, "int main(void) { return 0; }\n");

  // The actual failure condition: nothing carrying a NUL reaches `contents`.
  // PostgREST would serialize it as a NUL escape, which Postgres refuses to
  // convert to text.
  for (const row of insertedFiles) {
    assert(!row.contents?.includes("\0"), `row ${row.name} must not carry a NUL in contents`);
  }

  // Hashing is over raw bytes and so is unchanged by the classification.
  assertEquals(
    result.combinedHash,
    combinedHash({
      "module-01/mystery.c": sha256Hex(Buffer.from("int main(void) { return 0; }\n", "utf-8")),
      "module-01/mystery": sha256Hex(Buffer.from(ELF_BYTES))
    })
  );
});

// The other half of the contract: plenty of legitimate source files carry no
// extension, and misrouting them to storage would drop them out of the code
// viewer entirely. Only the bytes decide.
Deno.test("ingestSubmissionFilesFromZip: extensionless TEXT files stay inline", async () => {
  const makefile = "all:\n\tgcc -o mystery mystery.c\n";
  const zipBuffer = await buildZip({ Makefile: makefile, LICENSE: "MIT\n" });
  const { client, insertedFiles, storageUploads } = makeFakeSupabase();

  await ingestSubmissionFilesFromZip({
    // deno-lint-ignore no-explicit-any
    adminSupabase: client as any,
    zipBuffer,
    submissionId: 1,
    classId: 1,
    profileId: "p",
    groupId: null
  });

  assertEquals(storageUploads.length, 0);
  assertEquals(insertedFiles.length, 2);
  for (const row of insertedFiles) {
    assertEquals(row.is_binary, false);
    assertEquals(row.storage_key, undefined);
  }
  assertEquals(insertedFiles.find((r) => r.name === "Makefile")!.contents, makefile);
});

// The PR base-tree side of the same classification. Its output is written to the
// jsonb `pr_base_tree_cache.files`, which rejects a NUL exactly as
// `submission_files.contents` does — and the head side now routes these to
// storage, so keeping one here as pseudo-text would render as a whole-file
// deletion in the diff.
Deno.test("collectTextFilesFromZipBuffer: skips extensionless binaries, keeps extensionless text", async () => {
  const zipBuffer = await buildZip({
    "module-01/mystery.c": "int main(void) { return 0; }\n",
    "module-01/mystery": ELF_BYTES,
    Makefile: "all:\n",
    "assets/logo.png": PNG_BYTES
  });

  const files = await collectTextFilesFromZipBuffer(zipBuffer);

  assertEquals(Object.keys(files).sort(), ["Makefile", "module-01/mystery.c"]);
  for (const [name, contents] of Object.entries(files)) {
    assert(!contents.includes("\0"), `${name} must not carry a NUL`);
  }
});

// ---- Forgejo download --------------------------------------------------------

const FORGEJO = { url: "https://git.example.edu", authorization: "Basic eA==", authSourceId: 3 };

/** Runs `fn` with fetch answering `respond`, and returns the URLs it was asked for. */
async function withFetch(respond: (url: string) => Response, fn: () => Promise<void>): Promise<string[]> {
  const realFetch = globalThis.fetch;
  const urls: string[] = [];
  globalThis.fetch = ((input: string | URL | Request) => {
    urls.push(String(input));
    return Promise.resolve(respond(String(input)));
  }) as typeof fetch;
  try {
    await fn();
  } finally {
    globalThis.fetch = realFetch;
  }
  return urls;
}

Deno.test("ingestSubmissionFilesFromRepo: a Forgejo repository is read from its own archive at the sha", async () => {
  // Forgejo's archive has one top-level directory named after the repository, like GitHub's zipball.
  const zip = await buildZip({ "src/Main.java": TEXT_CONTENTS, "img/logo.png": PNG_BYTES }, "hw1-alex");
  const { client, insertedFiles, storageUploads } = makeFakeSupabase();
  let result: Awaited<ReturnType<typeof ingestSubmissionFilesFromRepo>> | undefined;
  const urls = await withFetch(
    () => new Response(new Uint8Array(zip), { status: 200 }),
    async () => {
      result = await ingestSubmissionFilesFromRepo({
        // deno-lint-ignore no-explicit-any
        adminSupabase: client as any,
        submissionId: 9,
        classId: 10,
        profileId: "student-profile",
        groupId: null,
        repo: "cs101/hw1-alex",
        sha: "d9eb975102fb245857b4b4f7165062854958d9bf",
        gitProvider: "forgejo",
        forgejo: FORGEJO
      });
    }
  );
  assertEquals(urls, [
    "https://git.example.edu/api/v1/repos/cs101/hw1-alex/archive/d9eb975102fb245857b4b4f7165062854958d9bf.zip"
  ]);
  assertEquals(
    insertedFiles.map((f) => [f.name, f.is_binary]),
    [
      ["src/Main.java", false],
      ["img/logo.png", true]
    ]
  );
  assertEquals(storageUploads.length, 1);
  assertEquals(
    result?.combinedHash,
    combinedHash({
      "src/Main.java": sha256Hex(Buffer.from(TEXT_CONTENTS, "utf-8")),
      "img/logo.png": sha256Hex(PNG_BYTES)
    })
  );
});

Deno.test("ingestSubmissionFilesFromRepo: an oversized Forgejo archive is the usual too-large rejection", async () => {
  // Past the limit without holding it: the same 1 MB chunk, over and over, until the reader stops. The
  // limit is the module's own, read from MAX_SUBMISSION_ZIP_MB at import, so a shell that sets it
  // doesn't break the test.
  const chunk = new Uint8Array(1024 * 1024);
  let pulled = 0;
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      pulled++;
      controller.enqueue(chunk);
    }
  });
  const { client, insertedFiles } = makeFakeSupabase();
  await withFetch(
    () => new Response(body, { status: 200 }),
    async () => {
      const error = await assertRejects(
        () =>
          ingestSubmissionFilesFromRepo({
            // deno-lint-ignore no-explicit-any
            adminSupabase: client as any,
            submissionId: 9,
            classId: 10,
            profileId: "student-profile",
            groupId: null,
            repo: "cs101/hw1-alex",
            sha: "d9eb975",
            gitProvider: "forgejo",
            forgejo: FORGEJO
          }),
        SubmissionTooLargeError
      );
      assertEquals(error.kind, "download");
      assertEquals(error.limitMb, MAX_SUBMISSION_ZIP_MB);
      assert(error.observedMb > MAX_SUBMISSION_ZIP_MB, String(error.observedMb));
    }
  );
  assert(pulled < MAX_SUBMISSION_ZIP_MB + 10, `read ${pulled} chunks`);
  assertEquals(insertedFiles, []);
});

Deno.test(
  "ingestSubmissionFilesFromRepo: a Forgejo repository without Forgejo settings fails before any request",
  async () => {
    const { client } = makeFakeSupabase();
    const urls = await withFetch(
      () => new Response("unexpected", { status: 500 }),
      async () => {
        await assertRejects(
          () =>
            ingestSubmissionFilesFromRepo({
              // deno-lint-ignore no-explicit-any
              adminSupabase: client as any,
              submissionId: 9,
              classId: 10,
              profileId: "student-profile",
              groupId: null,
              repo: "cs101/hw1-alex",
              sha: "d9eb975",
              gitProvider: "forgejo",
              forgejo: null
            }),
          ForgejoIngestionNotConfiguredError
        );
      }
    );
    assertEquals(urls, []);
  }
);

Deno.test("ingestSubmissionFilesFromRepo: an archive error status fails the ingestion", async () => {
  const { client } = makeFakeSupabase();
  await withFetch(
    () => new Response("Not Found", { status: 404 }),
    async () => {
      await assertRejects(
        () =>
          ingestSubmissionFilesFromRepo({
            // deno-lint-ignore no-explicit-any
            adminSupabase: client as any,
            submissionId: 9,
            classId: 10,
            profileId: "student-profile",
            groupId: null,
            repo: "cs101/hw1-alex",
            sha: "d9eb975",
            gitProvider: "forgejo",
            forgejo: FORGEJO
          }),
        Error,
        "archive download failed: 404"
      );
    }
  );
});

Deno.test("computeEmptyCheckHashFromZip: computes narrowed hash matching ingestSubmissionFilesFromZip", async () => {
  const zip = new JSZip();
  zip.file("repo-main/src/index.ts", "export const x = 1;\n");
  zip.file("repo-main/README.md", "# starter\n");
  const zipBuf = Buffer.from(await zip.generateAsync({ type: "uint8array" }));

  const hash = await computeEmptyCheckHashFromZip(zipBuf, (p) => p.endsWith(".ts"));
  assertEquals(
    hash,
    combinedHash({
      "src/index.ts": sha256Hex(Buffer.from("export const x = 1;\n", "utf-8"))
    })
  );

  const unmatched = await computeEmptyCheckHashFromZip(zipBuf, (p) => p.endsWith(".java"));
  assertEquals(unmatched, null);
});

Deno.test("computeEmptyCheckHashFromZip: enforces zip, uncompressed, and per-file size limits", async () => {
  const zip = new JSZip();
  zip.file("repo-main/src/index.ts", "const a = 1;\n");
  // Unmatched file that exceeds per-file limit (must still fail because full-tree ingest rejects it).
  zip.file("repo-main/big.bin", new Uint8Array(200));
  const zipBuf = Buffer.from(await zip.generateAsync({ type: "uint8array" }));

  await assertRejects(
    () => computeEmptyCheckHashFromZip(zipBuf, (p) => p.endsWith(".ts"), { maxZipBytes: zipBuf.length - 1 }),
    SubmissionTooLargeError
  );

  await assertRejects(
    () => computeEmptyCheckHashFromZip(zipBuf, (p) => p.endsWith(".ts"), { maxUnzippedBytes: 150 }),
    SubmissionTooLargeError
  );

  await assertRejects(
    () => computeEmptyCheckHashFromZip(zipBuf, (p) => p.endsWith(".ts"), { maxFileBytes: 100 }),
    SubmissionFileTooLargeError
  );
});

Deno.test(
  "ingestSubmissionFilesFromZip: storageAttemptId isolates binary storage keys with upsert=false and scopes rollback by inserted row ID",
  async () => {
    const zipBuffer = await buildZip({
      "assets/logo.png": PNG_BYTES,
      "src/Main.java": TEXT_CONTENTS
    });

    // 1. Happy path: attempt-isolated storage path and upsert=false.
    const happy = makeFakeSupabase();
    const res = await ingestSubmissionFilesFromZip({
      // deno-lint-ignore no-explicit-any
      adminSupabase: happy.client as any,
      zipBuffer,
      submissionId: 42,
      classId: 7,
      profileId: "profile-abc",
      groupId: null,
      storageAttemptId: "run-uuid-123"
    });
    assertEquals(happy.storageUploads.length, 1);
    assertEquals(
      happy.storageUploads[0].key,
      "classes/7/profiles/profile-abc/submissions/42/files/attempts/run-uuid-123/assets/logo.png"
    );
    assertEquals(happy.storageUploads[0].upsert, false);
    assertEquals(res.createdStorageKeys, [
      "classes/7/profiles/profile-abc/submissions/42/files/attempts/run-uuid-123/assets/logo.png"
    ]);
    assertEquals(res.createdFileIds.length, 2);

    // 2. Rollback path: if a successor inserts rows with the SAME filename before rollback executes,
    //    row-ID-scoped rollback removes ONLY this attempt's row ID and attempt storage key, leaving
    //    the successor's row untouched.
    const rollbackFake = makeFakeSupabase({
      onInsertFile(_row, idx) {
        if (idx === 2) {
          // Simulate a successor inserting the same binary filename under a new row ID before error/rollback.
          rollbackFake.insertedFiles.push({
            id: 9999,
            submission_id: 42,
            name: "assets/logo.png",
            profile_id: "profile-abc",
            assignment_group_id: null,
            contents: null,
            class_id: 7,
            is_binary: true,
            file_size: PNG_BYTES.length,
            mime_type: "image/png",
            storage_key: "classes/7/profiles/profile-abc/submissions/42/files/attempts/successor-run/assets/logo.png"
          });
          return { error: { message: "transient text insert error" } };
        }
      }
    });
    await assertRejects(
      () =>
        ingestSubmissionFilesFromZip({
          // deno-lint-ignore no-explicit-any
          adminSupabase: rollbackFake.client as any,
          zipBuffer,
          submissionId: 42,
          classId: 7,
          profileId: "profile-abc",
          groupId: null,
          storageAttemptId: "stale-run"
        }),
      Error,
      "transient text insert error"
    );
    // Stale attempt's row ID (1) and storage key were rolled back, while successor's row (9999) remains!
    assertEquals(rollbackFake.removedStorageKeys, [
      "classes/7/profiles/profile-abc/submissions/42/files/attempts/stale-run/assets/logo.png"
    ]);
    assertEquals(
      rollbackFake.insertedFiles.map((f) => f.id),
      [9999]
    );
  }
);
