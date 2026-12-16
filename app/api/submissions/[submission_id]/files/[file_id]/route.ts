import { createServerClient } from "@supabase/ssr";
import { sessionCookieOptions } from "@/utils/channels";
import type { Database } from "@/utils/supabase/SupabaseTypes";
import { cookies } from "next/headers";
import { type NextRequest, NextResponse } from "next/server";

export const dynamic = "force-dynamic";

const NO_STORE_HEADERS = {
  "Cache-Control": "private, no-store, max-age=0",
  "X-Content-Type-Options": "nosniff"
} as const;

/**
 * Authenticated proxy for binary submission files.
 *
 * Used for PrairieTest exam-gated submissions so binary assets (PDFs, images, etc.)
 * are checked against live RLS (`can_student_view_prairietest_exam`, `deny_access`,
 * and storage RLS) on every request without ever minting a lingering signed URL.
 */
export async function GET(
  request: NextRequest,
  context: { params: Promise<{ submission_id: string; file_id: string }> }
) {
  const { submission_id, file_id } = await context.params;
  const submissionId = Number(submission_id);
  const fileId = Number(file_id);
  if (!Number.isInteger(submissionId) || submissionId <= 0 || !Number.isInteger(fileId) || fileId <= 0) {
    return NextResponse.json({ error: "Invalid submission or file ID" }, { status: 400, headers: NO_STORE_HEADERS });
  }

  const cookieStore = await cookies();
  const forwardedHeaderName = (process.env.PRAIRIETEST_IP_HEADER || "x-forwarded-for").trim().toLowerCase();
  const forwardedHeaderValue = request.headers.get(forwardedHeaderName);

  const supabase = createServerClient<Database>(
    process.env.NEXT_PUBLIC_SUPABASE_URL!,
    process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY!,
    {
      ...sessionCookieOptions(),
      global: forwardedHeaderValue ? { headers: { [forwardedHeaderName]: forwardedHeaderValue } } : undefined,
      cookies: {
        getAll() {
          return cookieStore.getAll();
        },
        setAll() {
          // Read-only route handler
        }
      }
    }
  );

  const { data: userData } = await supabase.auth.getUser();
  if (!userData.user) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401, headers: NO_STORE_HEADERS });
  }

  // Enforces submission_files RLS (including hide_submission_until_exam_access & deny_access)
  const { data: fileRow, error: fileError } = await supabase
    .from("submission_files")
    .select("id, submission_id, name, storage_key, mime_type, is_binary, contents")
    .eq("id", fileId)
    .eq("submission_id", submissionId)
    .maybeSingle();

  if (fileError) {
    return NextResponse.json({ error: "Failed to load submission file" }, { status: 500, headers: NO_STORE_HEADERS });
  }
  if (!fileRow) {
    return NextResponse.json({ error: "Not found" }, { status: 404, headers: NO_STORE_HEADERS });
  }

  const filename = fileRow.name.split("/").pop() || "file";
  const safeFilename = filename.replace(/["\\\r\n]/g, "_");
  const isDownload = request.nextUrl.searchParams.get("download") === "1";
  const contentType =
    fileRow.mime_type || (fileRow.is_binary ? "application/octet-stream" : "text/plain; charset=utf-8");
  const normalizedMime = contentType.split(";")[0]?.trim().toLowerCase() ?? "";
  const safeInline =
    !isDownload &&
    (normalizedMime === "application/pdf" ||
      normalizedMime === "image/png" ||
      normalizedMime === "image/jpeg" ||
      normalizedMime === "image/gif" ||
      normalizedMime === "image/webp" ||
      normalizedMime === "text/plain");
  const disposition = `${safeInline ? "inline" : "attachment"}; filename="${safeFilename}"`;
  // Chromium's built-in PDF viewer cannot render inside a `sandbox` CSP directive; use a strict
  // no-script, same-origin-frame CSP for inline PDFs and full `sandbox` for all other content.
  const cspHeader =
    safeInline && normalizedMime === "application/pdf"
      ? "default-src 'none'; object-src 'self'; frame-ancestors 'self'"
      : "default-src 'none'; sandbox";
  const responseHeaders = {
    ...NO_STORE_HEADERS,
    "Content-Security-Policy": cspHeader,
    "Content-Type": contentType,
    "Content-Disposition": disposition
  };

  if (!fileRow.storage_key) {
    if (fileRow.contents == null) {
      return NextResponse.json({ error: "File has no content" }, { status: 404, headers: NO_STORE_HEADERS });
    }
    return new NextResponse(fileRow.contents, {
      status: 200,
      headers: responseHeaders
    });
  }

  // Downloads using the caller's authenticated client so Storage RLS also runs
  const { data: blob, error: downloadError } = await supabase.storage
    .from("submission-files")
    .download(fileRow.storage_key);

  if (downloadError || !blob) {
    return NextResponse.json({ error: "File unavailable" }, { status: 404, headers: NO_STORE_HEADERS });
  }

  // Stream directly from Blob without buffering an extra ArrayBuffer copy in memory
  return new NextResponse(blob.stream(), {
    status: 200,
    headers: {
      ...responseHeaders,
      ...(blob.size > 0 ? { "Content-Length": String(blob.size) } : {})
    }
  });
}
