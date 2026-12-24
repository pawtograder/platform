"use client";

import { TimeZoneModal } from "@/components/TimeZoneModal";
import { useBranding } from "@/components/branding/branding-provider";
import Logo from "@/components/ui/logo";
import {
  DrawerBackdrop,
  DrawerBody,
  DrawerCloseTrigger,
  DrawerContent,
  DrawerHeader,
  DrawerRoot,
  DrawerTitle,
  DrawerTrigger
} from "@/components/ui/drawer";
import Link from "@/components/ui/link";
import SemesterText from "@/components/ui/semesterText";
import { useClassProfiles, useHasCapability, useIsGraderOrInstructor, useIsInstructor } from "@/hooks/useClassProfiles";
import { useCourse } from "@/hooks/useCourseController";
import { COURSE_FEATURES, courseFeatureEnabled } from "@/lib/courseFeatures";
import { Course, CourseWithFeatures } from "@/utils/supabase/DatabaseTypes";
import { Box, Button, Flex, HStack, Menu, Portal, Skeleton, Text, VStack, useBreakpointValue } from "@chakra-ui/react";
import NextLink from "next/link";
import { usePathname } from "next/navigation";
import React, { Fragment, useEffect, useRef } from "react";
import { FaGithub, FaRobot, FaScroll } from "react-icons/fa";
import {
  FiAlertCircle,
  FiBarChart,
  FiBookOpen,
  FiCheckSquare,
  FiClipboard,
  FiClock,
  FiCompass,
  FiFileText,
  FiHash,
  FiKey,
  FiLink,
  FiMenu,
  FiMessageSquare,
  FiSettings,
  FiShield,
  FiSliders,
  FiStar,
  FiUsers
} from "react-icons/fi";
import { MdOutlineMail, MdOutlineSchool, MdOutlineScience } from "react-icons/md";
import { TbCards } from "react-icons/tb";
import { MANAGE_ASSIGNMENTS_CAPABILITIES } from "./manage/course/roles/capabilityCatalog";
import UserMenu from "./UserMenu";
import { NavigationProgressBar } from "@/components/ui/navigation-progress";

const LinkItems = (courseID: number) => [
  { name: "Assignments", icon: FiCompass, student_only: true, target: `/course/${courseID}/assignments` },
  {
    name: "Manage Assignments",
    icon: FiCompass,
    instructors_or_graders_only: true,
    // Shown when the viewer holds any Manage Assignments capability (#1010), the same rule
    // manage/assignments/layout.tsx uses.
    capability: MANAGE_ASSIGNMENTS_CAPABILITIES,
    target: `/course/${courseID}/manage/assignments`
  },
  {
    name: "Discussion",
    icon: FiStar,
    target: `/course/${courseID}/discussion`,
    feature_flag: COURSE_FEATURES.DISCUSSION
  },
  {
    name: "Flashcards",
    icon: TbCards,
    student_only: true,
    target: `/course/${courseID}/flashcards`,
    feature_flag: COURSE_FEATURES.FLASHCARDS
  },
  {
    name: "Office Hours",
    student_only: true,
    icon: FiMessageSquare,
    target: `/course/${courseID}/office-hours`,
    feature_flag: COURSE_FEATURES.OFFICE_HOURS
  },
  {
    name: "Office Hours",
    instructors_or_graders_only: true,
    icon: FiClipboard,
    target: `/course/${courseID}/manage/office-hours`,
    feature_flag: COURSE_FEATURES.OFFICE_HOURS
  },
  {
    name: "Gradebook",
    icon: FiBookOpen,
    student_only: true,
    target: `/course/${courseID}/gradebook`,
    feature_flag: COURSE_FEATURES.GRADEBOOK
  },
  {
    name: "Gradebook",
    icon: FiBookOpen,
    // Shown from the capability tables rather than the app role (#1010), so a Head TA with
    // manage_gradebook can reach the gradebook controls the database lets them use.
    capability: "manage_gradebook",
    target: `/course/${courseID}/manage/gradebook`,
    feature_flag: COURSE_FEATURES.GRADEBOOK
  },
  {
    name: "Surveys",
    icon: FiFileText,
    student_only: true,
    target: `/course/${courseID}/surveys`,
    feature_flag: COURSE_FEATURES.SURVEYS
  },
  {
    name: "Surveys",
    icon: FiFileText,
    instructors_or_graders_only: true,
    target: `/course/${courseID}/manage/surveys`,
    feature_flag: COURSE_FEATURES.SURVEYS
  },
  {
    name: "Polls",
    icon: FiCheckSquare,
    student_only: true,
    target: `/course/${courseID}/polls`,
    feature_flag: COURSE_FEATURES.POLLS
  },
  {
    name: "Polls",
    icon: FiCheckSquare,
    instructors_or_graders_only: true,
    target: `/course/${courseID}/manage/polls`,
    feature_flag: COURSE_FEATURES.POLLS
  },
  {
    name: "Course Settings",
    icon: FiSettings,
    instructors_or_graders_only: true,
    target: `/course/${courseID}/manage/course/`,
    submenu: [
      {
        // Discord and the office hours / events calendars (#745). The route keeps its old name so
        // the Discord install and disconnect redirects, and existing bookmarks, still land here.
        name: "Integrations",
        icon: FiLink,
        instructors_or_graders_only: true,
        target: `/course/${courseID}/manage/discord`
      },
      {
        name: "Enrollments",
        icon: FiUsers,
        // Shown from the capability tables (#1010), so a Head TA with manage_roster can reach the
        // student actions the database lets them use.
        capability: "manage_roster",
        target: `/course/${courseID}/manage/course/enrollments`
      },
      {
        name: "Staff & Roles",
        icon: FiShield,
        instructors_only: true,
        target: `/course/${courseID}/manage/course/roles`
      },
      {
        name: "LMS (LTI) Sync",
        icon: FiUsers,
        instructors_only: true,
        target: `/course/${courseID}/manage/course/lti`
      },
      {
        name: "Feature flags",
        icon: FiSliders,
        instructors_only: true,
        target: `/course/${courseID}/manage/course/feature-flags`
      },
      {
        // Not gated on the gemini-api-key-setup flag: status and removal stay available when setup is off.
        name: "Gemini API Key",
        icon: FiKey,
        instructors_only: true,
        target: `/course/${courseID}/manage/course/gemini-api-key`
      },
      {
        name: "GitHub Templates",
        icon: FaGithub,
        instructors_only: true,
        target: `/course/${courseID}/manage/course/github`
      },
      {
        name: "Class Sections",
        instructors_or_graders_only: true,
        icon: MdOutlineSchool,
        target: `/course/${courseID}/manage/course/class-sections`
      },
      {
        name: "Lab Sections",
        instructors_or_graders_only: true,
        icon: MdOutlineScience,
        target: `/course/${courseID}/manage/course/lab-roster`
      },
      {
        name: "Flashcard Decks",
        icon: TbCards,
        target: `/course/${courseID}/manage/course/flashcard-decks`
      },
      {
        name: "Discussion Topics",
        icon: FiHash,
        instructors_only: true,
        target: `/course/${courseID}/manage/discussion-topics`,
        feature_flag: COURSE_FEATURES.DISCUSSION
      },
      {
        name: "Discussion Engagement",
        icon: FiBarChart,
        instructors_or_graders_only: true,
        target: `/course/${courseID}/manage/discussion-engagement`,
        feature_flag: COURSE_FEATURES.DISCUSSION
      },
      { name: "Grading Conflicts", icon: FiAlertCircle, target: `/course/${courseID}/manage/course/grading-conflicts` },
      {
        name: "Grading Automation",
        capability: "manage_review_assignments",
        icon: FiSliders,
        target: `/course/${courseID}/manage/course/grading-automation`
      },
      {
        name: "Due Date Extensions",
        // Shown from the capability tables (#1010): graders hold grant_extensions by default.
        capability: "grant_extensions",
        icon: FiClock,
        target: `/course/${courseID}/manage/course/due-date-extensions`
      },
      { name: "Audit Log", instructors_only: true, icon: FaScroll, target: `/course/${courseID}/manage/course/audit` },
      {
        name: "Emailer",
        // Shown from the capability tables (#1010), so a Head TA with send_announcements can
        // reach the Emailer the database lets them use.
        capability: "send_announcements",
        icon: MdOutlineMail,
        target: `/course/${courseID}/manage/course/emails`
      },
      {
        name: "Workflow Runs",
        instructors_only: true,
        icon: FaRobot,
        target: `/course/${courseID}/manage/workflow-runs`
      }
    ]
  }
];

function CoursePicker({ currentCourse }: { currentCourse: Course }) {
  const { allOfMyRoles } = useClassProfiles();
  if (allOfMyRoles.length === 1) {
    return <></>;
  }
  const uniqueCourses: Course[] = [];
  allOfMyRoles.forEach((r) => {
    if (r.classes && !uniqueCourses.some((uc) => uc.id === r.classes!.id)) {
      uniqueCourses.push(r.classes);
    }
  });
  const courseSorter = (a: Course, b: Course) => {
    if (a.term && b.term) {
      const ret = b.term - a.term;
      if (ret !== 0) {
        return ret;
      }
    }
    return a.name!.localeCompare(b.name!);
  };
  return (
    <DrawerRoot size="xs" placement="start">
      <DrawerBackdrop />
      <DrawerTrigger asChild>
        <Button variant="ghost" colorPalette="gray" size="sm" aria-label="Open course picker" p={0}>
          <FiMenu />
        </Button>
      </DrawerTrigger>
      <DrawerContent>
        <DrawerHeader>
          <DrawerTitle>Your Courses</DrawerTitle>
        </DrawerHeader>
        <DrawerBody>
          {Array.from(uniqueCourses)
            .sort(courseSorter)
            .map((course) => (
              <Fragment key={course.id}>
                <Link variant={course.id === currentCourse.id ? "underline" : "plain"} href={`/course/${course.id}`}>
                  {course.name}
                </Link>
                <Text fontSize="sm" color="gray.500">
                  <SemesterText semester={course.term} />
                </Text>
              </Fragment>
            ))}
        </DrawerBody>
        <DrawerCloseTrigger />
      </DrawerContent>
    </DrawerRoot>
  );
}

export default function DynamicCourseNav() {
  const pathname = usePathname();
  const courseNavRef = useRef<HTMLDivElement>(null);
  const { role: enrollment } = useClassProfiles();
  const course = useCourse() as CourseWithFeatures;
  const branding = useBranding();

  const isInstructor = useIsInstructor();
  const isInstructorOrGrader = useIsGraderOrInstructor();
  const hasCapability = useHasCapability();
  /**
   * Which responsive twin carries the landmark ids. Only the ids move with the
   * breakpoint — the accessibility tree is left to the CSS `display` split (see
   * the layout comments below). Without this, `#primary-nav` / `#user-menu`
   * resolve to the `display:none` desktop copy on narrow or zoomed viewports,
   * so the native fragment jump behind each skip link (used before hydration
   * attaches SkipNav's onClick, and by bookmarked `…#primary-nav` URLs) lands
   * on nothing — the exact WCAG 2.4.1 failure the skip links exist to prevent.
   */
  const isMdUp = useBreakpointValue({ base: false, md: true }) ?? false;

  useEffect(() => {
    if (courseNavRef.current) {
      const height = courseNavRef.current.offsetHeight;
      document.documentElement.style.setProperty("--nav-height", `${height + 10}px`);
    }
  });

  if (!enrollment) {
    return <Skeleton height="40" width="100%" />;
  }

  // A submenu item with a capability shows only when the viewer holds it, looked up by the
  // item's own capability name, so every capability-gated item uses this one check. Instructors
  // hold every capability; isInstructor keeps their items even if the capability lookup fails,
  // since the provider stops retrying after a few failures.
  const submenuCapabilityAllows = (submenu: object) => {
    const capability = "capability" in submenu ? submenu.capability : undefined;
    if (typeof capability !== "string") return true;
    return hasCapability(capability) || isInstructor;
  };

  const filteredLinks = LinkItems(enrollment.class_id)
    .filter(
      (link) =>
        (!link.instructors_or_graders_only || isInstructorOrGrader) &&
        (!link.student_only || !isInstructorOrGrader) &&
        (!("instructor_only" in link && link.instructor_only) || isInstructor)
    )
    .filter((link) => {
      const capability: string | readonly string[] | undefined = "capability" in link ? link.capability : undefined;
      if (!capability) return true;
      // A list means any one of them is enough. Instructors hold every capability. isInstructor
      // keeps their link even if the capability lookup fails, since the provider stops retrying
      // after a few failures.
      const names = typeof capability === "string" ? [capability] : capability;
      return names.some(hasCapability) || isInstructor;
    })
    .filter((link) => {
      const featureFlag = "feature_flag" in link ? link.feature_flag : undefined;
      if (!featureFlag) return true;
      return courseFeatureEnabled(course.features, featureFlag);
    });

  return (
    <Box
      as="header"
      px={{ base: 2, md: 4 }}
      py={{ base: 2, md: 2 }}
      ref={courseNavRef}
      id="course-nav"
      bg="bg.subtle"
      borderBottomWidth="1px"
      borderBottomColor="border.emphasized"
      position="relative"
    >
      <NavigationProgressBar />
      {/* Mobile Layout. The inactive responsive twin is removed from BOTH the tab order and the
          accessibility tree by its breakpoint display:none — no aria-hidden needed. (A JS-derived
          aria-hidden could disagree with the CSS breakpoint during hydration/resize and hide the
          copy the user is actually seeing.) */}
      <Box display={{ base: "block", md: "none" }}>
        <VStack gap={2} align="stretch">
          {/* Top row: Course picker, logo, course name, user menu. Wraps so the user menu moves
              below the course name when both don't fit at 320px (a long title word plus the
              time zone chip overflowed the page). */}
          <HStack justifyContent="space-between" alignItems="center" flexWrap="wrap">
            <HStack>
              <CoursePicker currentCourse={enrollment.classes} />
              <NextLink href="/course" aria-label={`${branding.name} home`}>
                <Logo width={30} />
              </NextLink>
              <Text fontSize="md" fontWeight="medium">
                <Link variant="plain" href={`/course/${enrollment.class_id}`}>
                  {enrollment.classes.course_title ?? enrollment.classes.name}
                </Link>
              </Text>
            </HStack>
            <Box id={!isMdUp ? "user-menu" : undefined} data-landmark="user-menu">
              <UserMenu />
            </Box>
          </HStack>

          {/* Navigation links - horizontal scroll on mobile */}
          <Box
            as="nav"
            id={!isMdUp ? "primary-nav" : undefined}
            data-landmark="primary-nav"
            aria-label="Course navigation"
            overflowX="auto"
            overflowY="hidden"
            pb={1}
          >
            <HStack gap={1} minWidth="max-content">
              {filteredLinks.map((link) => {
                if (link.submenu) {
                  return (
                    <Box
                      key={link.name}
                      borderBottom={pathname.startsWith(link.target || "#") ? "2px solid" : "none"}
                      borderColor="orange.600"
                      flexShrink={0}
                    >
                      <Menu.Root>
                        <Menu.Trigger asChild>
                          <Button
                            aria-label={`${link.name} menu`}
                            colorPalette="gray"
                            size="xs"
                            fontSize="xs"
                            px={2}
                            py={1}
                            variant="ghost"
                            whiteSpace="nowrap"
                          >
                            <HStack gap={1}>
                              {React.createElement(link.icon, { size: 14 })}
                              <Text>{link.name}</Text>
                            </HStack>
                          </Button>
                        </Menu.Trigger>
                        <Portal>
                          <Menu.Positioner>
                            <Menu.Content>
                              {link.submenu
                                .filter(
                                  (submenu) =>
                                    (!submenu.instructors_only || isInstructor) &&
                                    (!submenu.instructors_or_graders_only || isInstructorOrGrader)
                                )
                                .filter(submenuCapabilityAllows)
                                .filter((submenu) => {
                                  const featureFlag = "feature_flag" in submenu ? submenu.feature_flag : undefined;
                                  if (!featureFlag) return true;
                                  return courseFeatureEnabled(course.features, featureFlag);
                                })
                                .map((submenu) => (
                                  <Menu.Item key={submenu.name} value={submenu.name} asChild>
                                    <NextLink href={submenu.target || "#"}>
                                      {React.createElement(submenu.icon)}
                                      {submenu.name}
                                    </NextLink>
                                  </Menu.Item>
                                ))}
                            </Menu.Content>
                          </Menu.Positioner>
                        </Portal>
                      </Menu.Root>
                    </Box>
                  );
                } else {
                  return (
                    <Box
                      key={link.name}
                      borderBottom={pathname.startsWith(link.target || "#") ? "2px solid" : "none"}
                      borderColor="orange.600"
                      flexShrink={0}
                    >
                      <Button
                        colorPalette="gray"
                        size="xs"
                        fontSize="xs"
                        px={2}
                        py={1}
                        variant="ghost"
                        whiteSpace="nowrap"
                        asChild
                      >
                        <NextLink
                          href={link.target || "#"}
                          aria-current={pathname.startsWith(link.target || "#") ? "page" : undefined}
                        >
                          <HStack gap={1}>
                            {React.createElement(link.icon, { size: 14 })}
                            <Text>{link.name}</Text>
                          </HStack>
                        </NextLink>
                      </Button>
                    </Box>
                  );
                }
              })}
            </HStack>
          </Box>

          <TimeZoneModal />
        </VStack>
      </Box>

      {/* Desktop Layout */}
      {/* Desktop Layout — see the mobile twin's comment for why there's no aria-hidden here. */}
      <Box display={{ base: "none", md: "block" }}>
        <Box width="100%" pt="2">
          {/* Title row: course identity on the left, user-menu chips on the right.
              The chips wrap into stacked lines inside their right-hand block
              (UserMenu uses flexWrap + justifyContent="flex-end") instead of
              forcing the title onto a separate row. */}
          <Flex width="100%" alignItems="flex-start" gap={2}>
            <HStack flexShrink={0}>
              <CoursePicker currentCourse={enrollment.classes} />
              <NextLink href="/course" aria-label={`${branding.name} home`}>
                <Logo width={30} />
              </NextLink>
              <Text fontSize="xl" fontWeight="medium">
                <Link variant="plain" href={`/course/${enrollment.class_id}`}>
                  {enrollment.classes.course_title ?? enrollment.classes.name}
                </Link>
              </Text>
            </HStack>
            <Box id={isMdUp ? "user-menu" : undefined} data-landmark="user-menu" flex="1" minWidth={0}>
              <UserMenu />
            </Box>
          </Flex>
          <HStack
            as="nav"
            // The id follows the active breakpoint (see isMdUp above) so the skip link's native
            // fragment jump lands on the rendered copy; focusLandmark uses data-landmark, which
            // is on both twins, and prefers whichever one is visible.
            id={isMdUp ? "primary-nav" : undefined}
            data-landmark="primary-nav"
            aria-label="Course navigation"
            width="100%"
            mt={2}
            // WCAG 1.4.10: wrap instead of overflowing horizontally when zoomed/narrow.
            flexWrap="wrap"
          >
            {filteredLinks.map((link) => {
              if (link.submenu) {
                return (
                  <Box
                    key={link.name}
                    borderBottom={pathname.startsWith(link.target || "#") ? "3px solid" : "none"}
                    borderColor="orange.600"
                  >
                    <Menu.Root>
                      <Menu.Trigger asChild>
                        {/* Must render a real <button> (WCAG 2.1.1/4.1.2): the previous
                            Button-asChild-Flex chain produced a styled div that keyboard
                            users could not focus or activate, so the submenu never opened. */}
                        <Button
                          aria-label={`${link.name} menu`}
                          colorPalette="gray"
                          size="xs"
                          fontSize="sm"
                          pt="0"
                          variant="ghost"
                        >
                          <HStack>
                            {React.createElement(link.icon)}
                            {link.name}
                          </HStack>
                        </Button>
                      </Menu.Trigger>
                      <Portal>
                        <Menu.Positioner>
                          <Menu.Content>
                            {link.submenu
                              .filter(
                                (submenu) =>
                                  (!submenu.instructors_only || isInstructor) &&
                                  (!submenu.instructors_or_graders_only || isInstructorOrGrader)
                              )
                              .filter(submenuCapabilityAllows)
                              .filter((submenu) => {
                                const featureFlag = "feature_flag" in submenu ? submenu.feature_flag : undefined;
                                if (!featureFlag) return true;
                                return courseFeatureEnabled(course.features, featureFlag);
                              })
                              .map((submenu) => (
                                <Menu.Item key={submenu.name} value={submenu.name} asChild>
                                  <NextLink href={submenu.target || "#"}>
                                    {React.createElement(submenu.icon)}
                                    {submenu.name}
                                  </NextLink>
                                </Menu.Item>
                              ))}
                          </Menu.Content>
                        </Menu.Positioner>
                      </Portal>
                    </Menu.Root>
                  </Box>
                );
              } else {
                return (
                  <Box
                    key={link.name}
                    borderBottom={pathname.startsWith(link.target || "#") ? "3px solid" : "none"}
                    borderColor="orange.600"
                  >
                    <Button colorPalette="gray" size="xs" fontSize="sm" pt="0" variant="ghost" asChild>
                      <NextLink
                        href={link.target || "#"}
                        aria-current={pathname.startsWith(link.target || "#") ? "page" : undefined}
                      >
                        {/* No role="group" here (WCAG 2.4.4 / 4.1.2): `group` does not support
                            accessible-name-from-content, so wrapping the label in it left every
                            desktop nav link with an EMPTY accessible name — screen readers
                            announced them as bare "link". Nothing styles off it (no _groupHover
                            in this file), so it was purely vestigial. */}
                        <Flex align="center">
                          <HStack>
                            {React.createElement(link.icon)}
                            {link.name}
                          </HStack>
                        </Flex>
                      </NextLink>
                    </Button>
                  </Box>
                );
              }
            })}
          </HStack>
        </Box>
      </Box>
    </Box>
  );
}
