"use client";

import { useAssignmentController } from "@/hooks/useAssignment";
import { useHasCapability, useIsGraderOrInstructor, useIsInstructor } from "@/hooks/useClassProfiles";
import { useCourse } from "@/hooks/useCourseController";
import { COURSE_FEATURES, courseFeatureEnabled, type CourseFeatureName } from "@/lib/courseFeatures";
import { CourseWithFeatures } from "@/utils/supabase/DatabaseTypes";
import { Box, Button, Flex, Heading, HStack, VStack } from "@chakra-ui/react";
import { Tooltip } from "@/components/ui/tooltip";
import { Select } from "chakra-react-select";
import { hasRubricUnsavedChangesFlag, RUBRIC_UNSAVED_CHANGES_WARNING_MESSAGE } from "@/lib/rubricUnsavedChanges";
import NextLink from "next/link";
import { useParams, usePathname, useRouter } from "next/navigation";
import React, { useCallback } from "react";
import {
  FaCalendar,
  FaChartBar,
  FaCode,
  FaEdit,
  FaHome,
  FaPen,
  FaPlay,
  FaPooStorm,
  FaQuestionCircle,
  FaSearch,
  FaShieldAlt,
  FaUsers,
  FaFileAlt
} from "react-icons/fa";
import DeleteAssignmentButton from "./deleteAssignmentButton";

export type AssignmentType = "code" | "quiz" | "exam" | "survey";

// `types` restricts an item to certain assignment types; omit it to show for all types.
// `repoOnly` marks tools that need a git repository, so they are disabled (desktop) or
// omitted (mobile) when the assignment's repo_mode is "none"/"no_submission".
type NavItem = {
  label: string;
  href: string;
  icon: React.ComponentType;
  instructorsOnly?: boolean | "graderOrInstructor";
  types?: AssignmentType[];
  repoOnly?: boolean;
  // Hides the entry unless this course feature is on. Read through
  // courseFeatureEnabled, so a course with no entry falls back to the
  // feature's own default rather than being treated as enabled.
  feature?: CourseFeatureName;
  // Shows the item from the capability tables instead of the app role (#1010). A list means any
  // one of them is enough. The page itself checks the same capability in its layout.
  capability?: string | readonly string[];
};

const LinkItems = (courseId: number, assignmentId: number): NavItem[] => [
  { label: "Assignment Home", href: `/course/${courseId}/manage/assignments/${assignmentId}`, icon: FaHome },
  {
    label: "Edit Assignment",
    href: `/course/${courseId}/manage/assignments/${assignmentId}/edit`,
    icon: FaEdit,
    // Shown from the capability tables rather than the app role (#1010).
    capability: "manage_assignments"
  },
  {
    label: "Configure Autograder",
    href: `/course/${courseId}/manage/assignments/${assignmentId}/autograder`,
    icon: FaCode,
    instructorsOnly: true,
    types: ["code"]
  },
  {
    label: "Quiz (Questions & Grading)",
    href: `/course/${courseId}/manage/assignments/${assignmentId}/quiz`,
    icon: FaQuestionCircle,
    instructorsOnly: true,
    types: ["quiz"]
  },
  {
    label: "Configure Rubric",
    href: `/course/${courseId}/manage/assignments/${assignmentId}/rubric`,
    icon: FaPen,
    capability: "manage_rubrics"
  },
  {
    label: "PrairieTest Exam",
    href: `/course/${courseId}/manage/assignments/${assignmentId}/prairietest`,
    icon: FaShieldAlt,
    capability: "manage_prairietest_exams",
    types: ["code"]
  },
  {
    label: "Test Assignment",
    href: `/course/${courseId}/manage/assignments/${assignmentId}/test`,
    icon: FaPlay,
    capability: ["manage_assignments", "grade_submissions"],
    types: ["code"]
  },
  {
    label: "Exam (Scan & OCR)",
    href: `/course/${courseId}/manage/assignments/${assignmentId}/exam`,
    icon: FaFileAlt,
    instructorsOnly: "graderOrInstructor",
    types: ["exam"],
    feature: COURSE_FEATURES.EXAMS
  },
  {
    label: "Repository Status",
    href: `/course/${courseId}/manage/assignments/${assignmentId}/repositories`,
    icon: FaCode,
    // Same rule as the page: manage_assignments covers its Sync button.
    capability: ["manage_student_repositories", "manage_assignments"],
    types: ["code"],
    repoOnly: true
  },
  {
    label: "Rerun Autograder",
    href: `/course/${courseId}/manage/assignments/${assignmentId}/rerun-autograder`,
    icon: FaPooStorm,
    instructorsOnly: true,
    types: ["code"],
    repoOnly: true
  },
  {
    label: "Manage Due Date Exceptions",
    href: `/course/${courseId}/manage/assignments/${assignmentId}/due-date-exceptions`,
    // Readable by all staff; the actions on the page need grant_extensions.
    icon: FaCalendar
  },
  {
    label: "Grading Assignments",
    href: `/course/${courseId}/manage/assignments/${assignmentId}/reviews`,
    icon: FaSearch,
    // Graders without manage_review_assignments see their own assignments here, read-only.
    instructorsOnly: "graderOrInstructor",
    types: ["code", "quiz", "exam"]
  },
  {
    label: "Manage Groups",
    href: `/course/${courseId}/manage/assignments/${assignmentId}/groups`,
    icon: FaUsers,
    // Readable by all staff; editing needs manage_groups and publishing publish_groups.
    instructorsOnly: "graderOrInstructor",
    types: ["code"]
  },
  {
    label: "Manage Regrade Requests",
    href: `/course/${courseId}/manage/assignments/${assignmentId}/regrade-requests`,
    icon: FaPooStorm,
    capability: "handle_regrades"
  },
  {
    label: "Security Audit",
    href: `/course/${courseId}/manage/assignments/${assignmentId}/security`,
    icon: FaShieldAlt,
    instructorsOnly: true,
    types: ["code"],
    repoOnly: true
  },
  {
    label: "Test Insights",
    href: `/course/${courseId}/manage/assignments/${assignmentId}/test-insights`,
    icon: FaChartBar,
    capability: "manage_assignments",
    types: ["code"],
    repoOnly: true
  }
];

/**
 * Client component for assignment management navigation and interactive UI
 */
export function ManageAssignmentNav({
  children,
  assignmentTitle,
  assignmentType = "code"
}: {
  children: React.ReactNode;
  assignmentTitle: string | null | undefined;
  assignmentType?: AssignmentType;
}) {
  const { course_id, assignment_id } = useParams();
  const isInstructor = useIsInstructor();
  const isGraderOrInstructor = useIsGraderOrInstructor();
  const hasCapability = useHasCapability();
  const pathname = usePathname();
  const router = useRouter();
  const { assignment } = useAssignmentController();
  const course = useCourse() as CourseWithFeatures;
  const courseFeatures = course?.features;
  // Repo-only tools (repository status, rerun autograder, test insights,
  // security audit) don't apply when there's no git repository.
  const noRepo = assignment?.repo_mode === "none" || assignment?.repo_mode === "no_submission";

  const filteredLinkItems = React.useMemo(
    () =>
      LinkItems(parseInt(course_id as string), parseInt(assignment_id as string))
        .filter((item) => !item.types || item.types.includes(assignmentType))
        .filter((item) => {
          if (item.capability) {
            const names: readonly string[] = typeof item.capability === "string" ? [item.capability] : item.capability;
            // Instructors hold every capability; isInstructor keeps their items if the lookup fails.
            return names.some(hasCapability) || isInstructor;
          }
          if (!item.instructorsOnly) return true;
          if (item.instructorsOnly === "graderOrInstructor") return isGraderOrInstructor;
          return isInstructor;
        })
        .filter((item) => !item.feature || courseFeatureEnabled(courseFeatures, item.feature)),
    [course_id, assignment_id, isGraderOrInstructor, isInstructor, hasCapability, assignmentType, courseFeatures]
  );
  // Mobile <Select> can't show disabled options, so omit repo-only items there.
  const selectOptions = React.useMemo(
    () =>
      filteredLinkItems
        .filter((item) => !(noRepo && item.repoOnly))
        .map((item) => ({ label: item.label, value: item.href })),
    [filteredLinkItems, noRepo]
  );
  const selectedOption = React.useMemo(() => {
    // Longest-prefix match so nested sub-routes reflect the parent nav entry.
    const match = selectOptions
      .filter((o) => pathname === o.value || pathname.startsWith(o.value + "/"))
      .reduce<(typeof selectOptions)[number] | null>((a, b) => (a && a.value.length >= b.value.length ? a : b), null);
    return match ?? null;
  }, [selectOptions, pathname]);
  const confirmRubricNavigation = useCallback(
    (nextHref: string) => {
      if (!pathname.includes("/rubric")) return true;
      if (pathname === nextHref) return true;
      if (!hasRubricUnsavedChangesFlag(String(assignment_id))) return true;
      return window.confirm(RUBRIC_UNSAVED_CHANGES_WARNING_MESSAGE);
    },
    [assignment_id, pathname]
  );

  return (
    <>
      <Flex pt={4} display={{ base: "none", lg: "flex" }}>
        <Box as="nav" aria-label="Assignment management" w="xs" pr={2} flex={0}>
          <VStack align="flex-start">
            {filteredLinkItems.map((item, _idx, arr) => {
              // Exact match wins; otherwise longest-prefix so nested sub-routes
              // (e.g. .../rubric/criteria/123) still highlight their parent entry.
              const longestPrefixHref = arr
                .map((i) => i.href)
                .filter((h) => pathname === h || pathname.startsWith(h + "/"))
                .reduce((a, b) => (b.length > a.length ? b : a), "");
              const isActive = pathname === item.href || item.href === longestPrefixHref;
              // Repo-only tools are shown but disabled for no-repository assignments.
              if (noRepo && item.repoOnly) {
                return (
                  <Tooltip key={item.label} content="Not applicable for assignments without a repository">
                    <Button
                      variant="ghost"
                      w="100%"
                      size="xs"
                      pt="0"
                      fontSize="sm"
                      justifyContent="flex-start"
                      disabled
                    >
                      <HStack textAlign="left" w="100%" justify="flex-start">
                        {React.createElement(item.icon)}
                        {item.label}
                      </HStack>
                    </Button>
                  </Tooltip>
                );
              }
              return (
                <Button
                  key={item.label}
                  variant={isActive ? "solid" : "ghost"}
                  w="100%"
                  size="xs"
                  pt="0"
                  fontSize="sm"
                  justifyContent="flex-start"
                  asChild
                >
                  <NextLink href={item.href} aria-current={isActive ? "page" : undefined}>
                    <HStack textAlign="left" w="100%" justify="flex-start">
                      {React.createElement(item.icon)}
                      {item.label}
                    </HStack>
                  </NextLink>
                </Button>
              );
            })}
            {isInstructor && (
              <DeleteAssignmentButton
                assignmentId={Number.parseInt(assignment_id as string)}
                courseId={Number.parseInt(course_id as string)}
              />
            )}
          </VStack>
        </Box>
        <Box borderColor="border.muted" borderWidth="2px" borderRadius="md" p={4} flexGrow={1} minWidth="0">
          <Heading size="lg">Assignment: {assignmentTitle || "Loading..."}</Heading>
          <Box>{children}</Box>
        </Box>
      </Flex>
      <Flex display={{ base: "flex", lg: "none" }} flexDir={"column"}>
        <Box as="nav" aria-label="Assignment management" width="100%" marginTop="5">
          <Heading size="md" id="manage-assignment-mobile-nav-heading">
            Select assignment page
          </Heading>
          <Select
            aria-labelledby="manage-assignment-mobile-nav-heading"
            onChange={(e) => {
              if (e) {
                if (!confirmRubricNavigation(e.value)) return;
                router.push(e.value);
              }
            }}
            value={selectedOption}
            options={selectOptions}
          />
        </Box>
        <Box mt={4} borderColor="border.muted" borderWidth="2px" borderRadius="md" p={2}>
          <Heading size="lg">Assignment: {assignmentTitle || "Loading..."}</Heading>
          <Box>{children}</Box>
        </Box>
      </Flex>
    </>
  );
}
