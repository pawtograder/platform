"use client";

import { LoadingRegion } from "@/components/ui/loading-region";
import { SubmissionArtifact } from "@/utils/supabase/DatabaseTypes";
import { createClient } from "@/utils/supabase/client";
import { cropAspect, cropDisplayWidth } from "@/lib/exam/regionMath";
import { Box, Button, Flex, Heading, HStack, Spinner, Text, VStack } from "@chakra-ui/react";
import { useEffect, useMemo, useState } from "react";

type NormRect = { x: number; y: number; width: number; height: number };
type ExamPageRef = { page_number: number; storage_key: string; width: number; height: number };
type ExamQuestionResult = {
  exam_question_id: number;
  /** The instructor's name for the question. Absent in artifacts finalized before #1072. */
  label?: string | null;
  page_number: number;
  region: NormRect;
  ocr_text: string;
  structured_value: unknown;
};
type ExamArtifactData = { format: "exam_v1"; pages: ExamPageRef[]; questions: ExamQuestionResult[] };

/**
 * What to call a question in the grader view (#1072).
 *
 * The heading used to be `Question ${exam_question_id}`, which is a database id: an exam whose
 * questions the instructor named Q1, Q2, Q3 showed up as "Question 38", "Question 39", "Question
 * 40". The artifact now carries the label, so use it.
 *
 * Falls back to the id for two cases that both still happen. `exam_questions.label` is nullable,
 * so an instructor can leave a question unnamed; and artifacts finalized before #1072 have no
 * label at all. Those render exactly as they do today rather than being backfilled, because
 * rewriting a finalized artifact is a decision about what "finalized" means (#1074), not a
 * rename.
 */
export function questionHeading(q: ExamQuestionResult): string {
  const label = q.label?.trim();
  return label ? label : `Question ${q.exam_question_id}`;
}

/**
 * CSS sprite-style crop: show only `region` of the page image.
 *
 * Sized from the region's share of the page width (#1263), so a crop's scale no longer follows how
 * tall a box the instructor drew. `maxWidth: 100%` below still clamps a crop wider than its row,
 * which is the one case where two crops end up at different zooms; `cropDisplayWidth` records why
 * that bound stands.
 *
 * There is no height target any more: the old `height = 120` default fixed the rendered height and
 * let width follow the aspect ratio, which made the zoom a function of how tall a box the
 * instructor happened to draw. This supersedes the note #1138 added about height being a
 * target rather than a guarantee; the prop it described is gone.
 *
 * Width plus aspectRatio is still one driver, not two. Setting width and height independently is
 * what let a clamped crop distort again, which was half of #1073, so a crop the flex row has to
 * clamp still scales down whole and keeps its shape.
 */
function RegionCrop({ url, region, page }: { url: string; region: NormRect; page?: ExamPageRef }) {
  // background-position as a percentage relative to the un-shown remainder
  const posX = region.width < 1 ? (region.x / (1 - region.width)) * 100 : 0;
  const posY = region.height < 1 ? (region.y / (1 - region.height)) * 100 : 0;
  // The crop's true shape needs the page's pixel size: region.width and region.height are
  // fractions of different page dimensions, so their ratio alone stretches every crop.
  const aspect = cropAspect(region, page);
  return (
    <Box
      style={{
        // One driver, not two. width + aspectRatio keeps the shape when the flex row clamps
        // the box; an independent width/height pair re-introduces the distortion at that point.
        width: `${cropDisplayWidth(region)}px`,
        aspectRatio: `${aspect}`,
        maxWidth: "100%",
        backgroundImage: `url("${url}")`,
        backgroundRepeat: "no-repeat",
        backgroundSize: `${region.width > 0 ? 100 / region.width : 100}% ${region.height > 0 ? 100 / region.height : 100}%`,
        backgroundPosition: `${posX}% ${posY}%`,
        borderRadius: "4px"
      }}
      borderWidth="1px"
      borderColor="border.emphasized"
    />
  );
}

export default function ExamSubmissionRenderer({
  artifact,
  checkedQuestionIds,
  onShowRubricCheck
}: {
  artifact: SubmissionArtifact;
  /** Questions that have a rubric check to grade them by. An auto-scored question has none. */
  checkedQuestionIds?: ReadonlySet<number>;
  /** Brings a question's rubric check into view in the grading sidebar (#1268). */
  onShowRubricCheck?: (examQuestionId: number) => void;
}) {
  const data = artifact.data as unknown as ExamArtifactData;
  const [urls, setUrls] = useState<Record<number, string>>({});
  const [loading, setLoading] = useState(true);
  const [showOriginal, setShowOriginal] = useState<Record<number, boolean>>({});

  const pageByNumber = useMemo(() => {
    const m: Record<number, ExamPageRef> = {};
    for (const p of data?.pages ?? []) m[p.page_number] = p;
    return m;
  }, [data]);

  useEffect(() => {
    let mounted = true;
    async function load() {
      const client = createClient();
      const pages = data?.pages ?? [];
      // Sign all page URLs in parallel (was serial — slow first paint for multi-page exams).
      // allSettled, not all: one rejected createSignedUrl (a network blip is enough) used to
      // reject the whole batch, and because load() is neither awaited nor caught, setLoading(false)
      // never ran -- the component span forever on <Spinner /> with an unhandled rejection. The
      // render path already degrades per page with "(page image unavailable)", so dropping the
      // failed pages keeps the rest of the submission readable.
      const signed = await Promise.allSettled(
        pages.map((p) =>
          client.storage
            .from("submission-files")
            .createSignedUrl(p.storage_key, 60 * 60 * 24)
            .then(({ data: s }) => [p.page_number, s?.signedUrl] as const)
        )
      );
      const next: Record<number, string> = {};
      for (const result of signed) {
        if (result.status !== "fulfilled") continue;
        const [pageNumber, url] = result.value;
        if (url) next[pageNumber] = url;
      }
      if (mounted) {
        setUrls(next);
        setLoading(false);
      }
    }
    // Guard the whole load(): anything else that throws in there (an unexpected storage client
    // error) would otherwise strand the spinner in exactly the same way.
    load().catch(() => {
      if (mounted) setLoading(false);
    });
    return () => {
      mounted = false;
    };
  }, [data]);

  if (!data || data.format !== "exam_v1") {
    return <Text color="fg.muted">Unsupported exam artifact.</Text>;
  }
  if (loading) {
    return (
      <LoadingRegion label="Loading exam pages…">
        <Spinner />
      </LoadingRegion>
    );
  }

  return (
    <VStack align="stretch" gap={4}>
      {(data.questions ?? []).map((q, idx) => {
        const url = urls[q.page_number];
        return (
          <Box
            key={`${q.exam_question_id}-${idx}`}
            borderWidth="1px"
            borderColor="border.muted"
            borderRadius="md"
            p={3}
          >
            <HStack justify="space-between" mb={2}>
              <Heading size="sm">{questionHeading(q)}</Heading>
              <HStack gap={2}>
                {onShowRubricCheck && checkedQuestionIds?.has(q.exam_question_id) && (
                  <Button
                    size="xs"
                    variant="outline"
                    aria-label={`Show rubric check for ${questionHeading(q)}`}
                    onClick={() => onShowRubricCheck(q.exam_question_id)}
                  >
                    Show rubric check
                  </Button>
                )}
                <Button size="xs" variant="outline" onClick={() => setShowOriginal((s) => ({ ...s, [idx]: !s[idx] }))}>
                  {showOriginal[idx] ? "Hide original page" : "View original page"}
                </Button>
              </HStack>
            </HStack>
            <Flex gap={4} wrap="wrap" align="flex-start">
              {url ? (
                <RegionCrop url={url} region={q.region} page={pageByNumber[q.page_number]} />
              ) : (
                <Text fontSize="xs" color="fg.muted">
                  (page image unavailable)
                </Text>
              )}
              <Box flex="1" minW="200px">
                <Text fontSize="xs" color="fg.muted" mb={1}>
                  OCR text
                </Text>
                <Box bg="bg.subtle" borderRadius="md" p={2} fontSize="sm" whiteSpace="pre-wrap">
                  {/* Visual tests paint a fixed placeholder over the OCR text: e2e scans are named
                      after per-run storage paths and SIS ids, so the text differs on every run. */}
                  {q.ocr_text ? (
                    <span data-visual-test="transparent">{q.ocr_text}</span>
                  ) : (
                    <Text color="fg.muted">(no text detected)</Text>
                  )}
                </Box>
                {q.structured_value !== undefined &&
                  q.structured_value !== null &&
                  q.structured_value !== q.ocr_text && (
                    <Text fontSize="xs" color="fg.muted" mt={1}>
                      Interpreted:{" "}
                      {String(
                        typeof q.structured_value === "object" ? JSON.stringify(q.structured_value) : q.structured_value
                      )}
                    </Text>
                  )}
              </Box>
            </Flex>
            {showOriginal[idx] && url && (
              <Box mt={3}>
                {/* eslint-disable-next-line @next/next/no-img-element */}
                <img
                  src={url}
                  alt={`Original page ${q.page_number}`}
                  loading="lazy"
                  style={{ maxWidth: "100%", height: "auto", borderRadius: "4px" }}
                />
              </Box>
            )}
          </Box>
        );
      })}
      {(data.questions ?? []).length === 0 && <Text color="fg.muted">No questions were extracted for this exam.</Text>}
      {/* Quick access to all original pages */}
      <Box>
        <Heading size="xs" mb={2}>
          All scanned pages
        </Heading>
        <Flex gap={2} wrap="wrap">
          {(data.pages ?? []).map((p) =>
            urls[p.page_number] ? (
              // eslint-disable-next-line @next/next/no-img-element
              <img
                key={p.page_number}
                src={urls[p.page_number]}
                alt={`Page ${p.page_number}`}
                loading="lazy"
                style={{
                  maxHeight: "160px",
                  borderRadius: "4px",
                  border: "1px solid var(--chakra-colors-border-muted)"
                }}
              />
            ) : null
          )}
          {Object.keys(pageByNumber).length === 0 && <Text color="fg.muted">No pages.</Text>}
        </Flex>
      </Box>
    </VStack>
  );
}
