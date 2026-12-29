"use client";

import { ExamFeatureGate } from "./ExamFeatureGate";

import { createClient } from "@/utils/supabase/client";
import { Box, Button, Heading, HStack, Link, Text, VStack } from "@chakra-ui/react";
import NextLink from "next/link";
import { useParams } from "next/navigation";
import { useEffect, useState } from "react";

function ExamOverviewPageContent() {
  const { course_id, assignment_id } = useParams();
  const courseId = Number(course_id);
  const assignmentId = Number(assignment_id);
  const [status, setStatus] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    const supabase = createClient();
    let active = true;
    (async () => {
      try {
        const { data, error } = await supabase
          .from("exams")
          .select("num_pages")
          .eq("assignment_id", assignmentId)
          .maybeSingle();
        if (!active) return;
        if (error) {
          setStatus("Unable to load exam status");
          return;
        }
        setStatus(
          // exams.status is never moved off 'draft' (nothing writes 'ready'), so it is not shown (#1269).
          data ? `Template configured: ${data.num_pages} page(s).` : "No exam template yet"
        );
      } catch {
        if (active) setStatus("Unable to load exam status");
      } finally {
        if (active) setLoading(false);
      }
    })();
    return () => {
      active = false;
    };
  }, [assignmentId]);

  const base = `/course/${courseId}/manage/assignments/${assignmentId}/exam`;
  return (
    <VStack align="stretch" gap={4} pt={2}>
      <Heading size="md">Exam Grading</Heading>
      <Text color="fg.muted">
        Upload an exam template, label question regions, then upload scanned student exams to OCR, match to students,
        and create submissions for grading.{" "}
        <Link
          href="https://docs.pawtograder.com/staff/assignments/paper-exams"
          target="_blank"
          rel="noopener noreferrer"
          variant="underline"
          color="fg.info"
        >
          Paper exams documentation
        </Link>
        .
      </Text>
      <Box borderWidth="1px" borderRadius="md" p={3}>
        <Text fontSize="sm">{loading ? "Loading…" : status}</Text>
      </Box>
      <HStack>
        <Button asChild colorPalette="green">
          <NextLink href={`${base}/template`}>1. Template &amp; Regions</NextLink>
        </Button>
        <Button asChild variant="outline">
          <NextLink href={`${base}/scans`}>2. Scan &amp; Match</NextLink>
        </Button>
      </HStack>
    </VStack>
  );
}

export default function ExamOverviewPage() {
  return (
    <ExamFeatureGate>
      <ExamOverviewPageContent />
    </ExamFeatureGate>
  );
}
