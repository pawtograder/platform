/* eslint-disable no-console, @typescript-eslint/no-unused-vars */
/**
 * DatabaseSeedingUtils - A comprehensive database seeding utility for the Pawtograder platform
 *
 * Key Features:
 * - User Recycling: Automatically finds and reuses existing @pawtograder.net users to avoid
 *   hitting auth rate limits and speed up seeding operations
 * - Rate Limiting: Configurable rate limits for different database operations to prevent
 *   overwhelming the database
 * - Performance Tracking: Detailed metrics on insertion rates and performance
 * - Flexible Configuration: Builder pattern for easy configuration of seeding parameters
 *
 * User Recycling:
 * The system looks for existing users with emails matching the pattern:
 * {role}-{uuid}-{RECYCLE_USERS_KEY}-demo@pawtograder.net
 *
 * Where RECYCLE_USERS_KEY defaults to "demo" but can be set via environment variable.
 * This allows multiple test environments to have separate user pools.
 */
import { Database, type Json } from "@/utils/supabase/SupabaseTypes";
import { getSymbolLanguage, parseSymbols } from "@/supabase/functions/_shared/CodeSymbolParser";
import { faker } from "@faker-js/faker";
import { addDays } from "date-fns";
import { webcrypto } from "crypto";
import type {
  CannedAssignment,
  DiscussionThreadFixture,
  FixtureBundle,
  HandoutStrategy,
  HelpRequestFixture,
  PrivatePostFixture
} from "@/scripts/demo/fixtures.types";

import {
  fetchDefaultGradeTargetStudentProfileIdsBatch,
  fetchRubricCheckIdsRequiringTargetStudentProfileIdsBatch
} from "@/lib/rubricCommentTargetStudentProfileId";
import {
  createClass,
  createUserInClass,
  autoGroupClassGradebook,
  supabase,
  TEST_HANDOUT_REPO,
  type TestingUser
} from "../tests/e2e/TestingUtils";
import { Assignment } from "@/utils/supabase/DatabaseTypes";
import { DEFAULT_RATE_LIMITS, RateLimitConfig, RateLimitManager } from "@/tests/generator/GenerationUtils";
import {
  TEAM_COLLABORATION_ANALYTICS_CONFIG,
  TEAM_COLLABORATION_SURVEY
} from "@/tests/fixtures/teamCollaborationSurvey";
import type { QuestionAnalyticsConfig, SurveyAnalyticsConfig } from "@/types/survey-analytics";
import { SURVEYJS_TEMPLATES } from "./surveyTemplates";
import { seedExams, validateExamConfig, type ExamConfig } from "./ExamSeeding";

// Ensure crypto is available globally for Node.js environments
if (typeof globalThis.crypto === "undefined") {
  globalThis.crypto = webcrypto as Crypto;
}

// ============================
// CONFIGURATION INTERFACES
// ============================

export interface RubricConfig {
  minPartsPerAssignment: number;
  maxPartsPerAssignment: number;
  minCriteriaPerPart: number;
  maxCriteriaPerPart: number;
  minChecksPerCriteria: number;
  maxChecksPerCriteria: number;
}

export interface SectionsAndTagsConfig {
  numClassSections: number;
  numLabSections: number;
  numStudentTags: number;
  numGraderTags: number;
}

export interface LabAssignmentConfig {
  numLabAssignments: number;
  minutesDueAfterLab: number;
}

export interface GroupAssignmentConfig {
  numGroupAssignments: number;
  numLabGroupAssignments: number;
  /** When true, form groups once and reuse the same membership across all group assignments */
  reuseGroupsAcrossAssignments?: boolean;
  /** Override group size (e.g. 4 for 3-4 person groups). If unset, uses calculateGroupSize(students). */
  groupSize?: number;
}

export interface HelpRequestConfig {
  numHelpRequests: number;
  minRepliesPerRequest: number;
  maxRepliesPerRequest: number;
  maxMembersPerRequest: number;
}

export interface DiscussionConfig {
  postsPerTopic: number;
  maxRepliesPerPost: number;
  numAdditionalTopics?: number; // Number of additional general discussion topics to create (beyond assignment-specific ones)
}

export interface SurveyConfig {
  numSurveys: number;
  numTemplates: number;
  responseRate: number; // Percentage of students who respond (0-1)
  submissionRate: number; // Percentage of responses that are submitted (0-1)
  linkToGroupAssignments?: boolean; // Create surveys linked to group assignments (only group members respond)
  includeTeamCollaboration?: boolean; // Include the team collaboration survey type in the rotation
  /** When set, first N assignment-linked surveys get 100% responses (all submitted); rest get 0%. */
  completeResponsesForFirstNAssignmentSurveys?: number;
}

export interface SeedingConfiguration {
  numStudents: number;
  numGraders: number;
  numInstructors: number;
  numAssignments: number;
  firstAssignmentDate: Date;
  lastAssignmentDate: Date;
  numManualGradedColumns?: number;
  rubricConfig?: RubricConfig;
  sectionsAndTagsConfig?: SectionsAndTagsConfig;
  labAssignmentConfig?: LabAssignmentConfig;
  groupAssignmentConfig?: GroupAssignmentConfig;
  helpRequestConfig?: HelpRequestConfig;
  discussionConfig?: DiscussionConfig;
  surveyConfig?: SurveyConfig;
  /** Exam and quiz assignments (see examTemplates.ts). Omit to seed none. */
  examConfig?: ExamConfig;
  gradingScheme?: "current" | "specification";
  /** Plant the extra gradebook columns that exercise column groups, first written for the CS 4535
   * column-groups assignment (see createColumnGroupFixtures). Off everywhere except the `cs4535`
   * template. */
  columnGroupFixtures?: boolean;
  className?: string;
  recycleUsers?: boolean; // Whether to recycle existing users with @pawtograder.net emails
  /** Fixed e-mail addresses pinned to the first user of each role created
   * during this seed run. Lets reviewers log in to a freshly-seeded preview
   * with predictable accounts that have already produced realistic
   * submissions / grading data (because they ARE the first instructor /
   * grader / student in the simulation, not a post-hoc bolt-on).
   *
   * The seeder substitutes these emails for the random faker-generated
   * ones at user-creation time; everything downstream — assignments,
   * submissions, grading, discussions — references the same user objects,
   * so the fixed accounts participate fully in the seeded class.
   *
   * Unset roles fall back to the existing faker-generated emails.
   */
  fixedUsers?: {
    instructor?: string;
    grader?: string;
    student?: string;
    admin?: string;
  };
  // -------- Demo-mode opt-ins (all optional; null/undef preserves test behavior) --------
  /** LLM-authored fixture bundle. When set, takes precedence over the
   * hardcoded HELP_REQUEST_TEMPLATES / topicSubjects / questionBodies arrays. */
  demoFixtures?: FixtureBundle;
  /** Per-assignment canned repo configuration. When set, overrides
   * numAssignments and TEST_HANDOUT_REPO. */
  perAssignmentRepos?: CannedAssignment[];
  /** Controls whether handout/solution/student repos are created on GitHub. */
  handoutStrategy?: HandoutStrategy;
  /** Prefix for the class slug. Defaults to `e2e-ignore-` so cleanup scripts find
   * test classes. Demo provisioning passes `demo-` so the slug — which gets baked
   * into every mirrored repo name and any trigger-created student repo at enroll
   * time — doesn't carry the cleanup marker. Must be set before createClass runs. */
  classSlugPrefix?: string;
  /** Source class id whose hand-grading rubrics are copied onto each demo
   * assignment that carries a `sourceAssignmentId` in perAssignmentRepos. When
   * unset, the seeder falls back to its random rubric generator. */
  sourceClassId?: number;
  /** Optional async hook fired right after createClass succeeds, BEFORE createUsers
   * and createAssignments. Receives the class slug + github_org so the demo
   * orchestrator can stage any pre-enrollment work. */
  onAfterClassCreated?: (info: { classId: number; classGithubOrg: string; classSlug: string }) => Promise<void>;
  /** Optional async hook fired after createAssignments + autograder rows are in
   * place but BEFORE createSubmissionsAndGradeSubmissions. Demo provisioning uses
   * this to (a) invoke the platform's `assignment-create-handout-repo` /
   * `assignment-create-solution-repo` so the platform's normal async workflow
   * creates the GitHub repos, then (b) push canned source content into them.
   * release_date is still in the future at this point so no student repos are
   * auto-created yet. */
  onAfterAssignmentsCreated?: (info: { classId: number; classGithubOrg: string; classSlug: string }) => Promise<void>;
  /** Optional async hook fired after submissions + their submission_files have been
   * inserted but BEFORE gradeSubmissions runs. When `skipSubmissions` is true the
   * hook still fires, just with no submissions in flight. */
  onAfterSubmissions?: (classId: number) => Promise<void>;
  /** When true, push every assignment's release_date to `now + 30d` at creation
   * time so the platform's `check_assignment_for_repo_creation` trigger doesn't
   * auto-create per-student repos until the demo orchestrator flips it back. */
  futureReleaseDate?: boolean;
  /** When true, skip createSubmissionsAndGradeSubmissions entirely. Demo
   * provisioning sets this for `real-everything`: per-student submissions land
   * via the platform's webhook flow after Phase C pushes content, not via the
   * seeder's fake-repo loop. */
  skipSubmissions?: boolean;
  /** Pre-existing fleet of users to enroll instead of creating new ones. */
  sharedFleet?: {
    instructors: TestingUser[];
    graders: Array<TestingUser & { hasRealGitHub?: boolean; fleetName?: string }>;
    students: Array<TestingUser & { hasRealGitHub?: boolean; fleetName?: string }>;
  };
}

// Type for submission data items used in grading
export type SubmissionDataItem = {
  submission_id: number;
  assignment: { id: number; due_date: string };
  student?: TestingUser;
  group?: { id: number; name: string; memberCount: number; members: string[] };
  repository_id?: number;
};

// ============================
// USER RECYCLING CONFIGURATION
// ============================

const RECYCLE_USERS_KEY = process.env.RECYCLE_USERS_KEY || "demo";

// ============================
// CONSTANTS FOR DATA GENERATION
// ============================

// Sample help request messages for realistic data
const HELP_REQUEST_TEMPLATES = [
  "My algorithm keeps timing out on large datasets - any optimization tips?",
  "Having trouble with memory management in my implementation",
  "Getting a stack overflow error when recursion depth gets too high",
  "My sorting algorithm works but seems inefficient - suggestions for improvement?",
  "Struggling with edge cases in my binary search implementation",
  "Need help debugging this segmentation fault in my C++ code",
  "My program compiles but gives wrong output for certain test cases",
  "Having issues with concurrent programming - thread safety concerns",
  "My database query is running too slowly, need performance optimization",
  "Getting unexpected behavior with pointer arithmetic",
  "My neural network isn't converging - what hyperparameters should I adjust?",
  "Need help understanding the requirements for the dynamic programming solution",
  "My unit tests are failing intermittently - not sure why",
  "Having trouble with the graph traversal algorithm implementation",
  "My web app crashes under high load - need scalability advice",
  "Getting strange compiler errors that I can't figure out",
  "Need help with debugging this race condition",
  "My machine learning model is overfitting - how to regularize?",
  "Having issues with API integration and error handling",
  "My algorithm works for small inputs but fails for large ones"
];

const HELP_REQUEST_REPLIES = [
  "Have you tried using memoization to optimize your recursive calls?",
  "Consider using a different data structure - maybe a hash table would help?",
  "Try profiling your code to identify the bottleneck",
  "You might want to implement tail recursion optimization",
  "Check if you're creating unnecessary objects in your loop",
  "Have you considered using a more efficient sorting algorithm?",
  "Try adding some debug prints to trace the execution flow",
  "Make sure you're handling boundary conditions correctly",
  "Consider using parallel processing for large datasets",
  "You might need to increase the stack size for deep recursion",
  "Try breaking down the problem into smaller subproblems",
  "Check your loop invariants and termination conditions",
  "Consider using a different approach - maybe iterative instead of recursive?",
  "Make sure you're not accessing memory out of bounds",
  "Try using a debugger to step through your code line by line",
  "Have you tested with edge cases like empty input or single elements?",
  "Consider optimizing your space complexity if time complexity is already good",
  "You might want to use a more appropriate design pattern here",
  "Try caching expensive computations to avoid redundant work",
  "Make sure your algorithm has the correct time complexity"
];

// List of 24 general discussion topic names for classes (non-assignment related)
const GENERAL_DISCUSSION_TOPICS = [
  "Assignments",
  "Logistics",
  "Readings",
  "Memes",
  "Study Groups",
  "Office Hours",
  "Exam Prep",
  "Course Materials",
  "Career Advice",
  "Tech Stack",
  "Best Practices",
  "Debugging Tips",
  "Resource Sharing",
  "Project Ideas",
  "Code Reviews",
  "Algorithms & Data Structures",
  "Industry Trends",
  "Interview Prep",
  "Open Source",
  "Side Projects",
  "Learning Resources",
  "Q&A",
  "Announcements",
  "General Discussion"
];

// SurveyJS survey templates live in ./surveyTemplates so they can be read without a DB env.
export { SURVEYJS_TEMPLATES };

/**
 * Build a complete analytics_config for an arbitrary SurveyJS template by walking
 * its pages/elements and including every named question. We seed this on EVERY
 * survey (not just team-collaboration) so the stored `analytics_config` is never
 * null and always has a `questions` object — the survey analytics view and the
 * AnalyticsConfigEditor both index `analyticsConfig.questions[name]`, and a
 * missing/empty `questions` is what produces the runtime crash
 * "undefined is not an object (evaluating 'a.questions[e.name]')". Every question
 * defaults to includeInAnalytics:true, matching the pre-config "show all numeric
 * questions" behavior.
 */
function buildAnalyticsConfigFromTemplate(template: {
  pages?: Array<{ elements?: Array<{ name?: string; type?: string }> }>;
}): SurveyAnalyticsConfig {
  const questions: Record<string, QuestionAnalyticsConfig> = {};
  for (const page of template.pages ?? []) {
    for (const el of page.elements ?? []) {
      // Skip non-question display elements; include everything else that has a name.
      if (el?.name && el.type !== "html" && el.type !== "expression" && el.type !== "image") {
        questions[el.name] = { includeInAnalytics: true };
      }
    }
  }
  return {
    questions,
    globalSettings: { varianceThreshold: 1.5, nonResponseThreshold: 0.8, trendDeclineCount: 3 }
  };
}

// ============================
// HELPER FUNCTIONS
// ============================

// Helper function to chunk arrays into smaller batches
export function chunkArray<T>(array: T[], chunkSize: number): T[][] {
  const chunks: T[][] = [];
  for (let i = 0; i < array.length; i += chunkSize) {
    chunks.push(array.slice(i, i + chunkSize));
  }
  return chunks;
}

// Get a unique test run prefix for repositories
export function getTestRunPrefix(randomSuffix?: string) {
  const suffix = randomSuffix ?? Math.random().toString(36).substring(2, 6);
  const test_run_batch = new Date().toISOString().split("T")[0] + "#" + suffix;
  const workerIndex = process.env.TEST_WORKER_INDEX || "";
  return `e2e-${test_run_batch}-${workerIndex}`;
}

// Helper function to determine optimal group size for number of students
export function calculateGroupSize(numStudents: number): number {
  // Try to find the best group size that divides evenly
  const possibleSizes = [2, 3, 4, 5];

  for (const size of possibleSizes) {
    if (numStudents % size === 0) {
      return size;
    }
  }

  // If no perfect division, use the size that leaves the smallest remainder
  let bestSize = 2;
  let smallestRemainder = numStudents % 2;

  for (const size of possibleSizes) {
    const remainder = numStudents % size;
    if (remainder < smallestRemainder) {
      smallestRemainder = remainder;
      bestSize = size;
    }
  }

  return bestSize;
}

// Rubric-check visibility values (matches the `rubric_check_student_visibility` enum).
type CheckVisibility = "always" | "if_released" | "if_applied" | "never";

interface SeedRubricCheck {
  name: string;
  ordinal: number;
  points: number;
  is_annotation: boolean;
  is_comment_required: boolean;
  is_required: boolean;
  student_visibility?: CheckVisibility;
  /** Optional per-line annotation cap (only meaningful when is_annotation). */
  max_annotations?: number | null;
  /** File this check is scoped to (a "file-level check"); null/undefined = global. */
  file?: string | null;
  /** Single-pick option list, e.g. a graded dropdown. */
  data?: { options: Array<{ label: string; points: number }> } | null;
}
interface SeedRubricCriterion {
  name: string;
  description: string;
  ordinal: number;
  total_points: number;
  is_additive: boolean;
  is_deduction_only?: boolean;
  min_checks_per_submission?: number | null;
  max_checks_per_submission?: number | null;
  checks: SeedRubricCheck[];
}
interface SeedRubricPart {
  name: string;
  description: string;
  ordinal: number;
  is_individual_grading?: boolean;
  is_assign_to_student?: boolean;
  criteria: SeedRubricCriterion[];
}

// Helper function to generate a grading rubric that deliberately exercises EVERY
// grading style Pawtograder supports, so the hand-grading screenshots show them
// side by side in one rubric (mirrors the shapes in tests/unit/rubric/fixtures/):
//   • additive, multi-level "Met / Partially met / Not met" single-pick criteria
//   • deduction-only criteria with capped per-line annotation checks
//   • multi-option (dropdown) checks and additive checkbox checks
//   • global + file-level checks alongside line-level annotations
// `config` is accepted for backwards-compatibility; the curated archetypes below
// intentionally drive a consistent, screenshot-ready structure. Any extra parts
// requested by config.maxPartsPerAssignment are appended as plain additive parts.
function generateRubricStructure(config: RubricConfig): SeedRubricPart[] {
  const metLevels = (full: number): SeedRubricCheck[] => [
    {
      name: "Met",
      ordinal: 0,
      points: full,
      is_annotation: false,
      is_comment_required: false,
      is_required: false,
      student_visibility: "always"
    },
    {
      name: "Partially met",
      ordinal: 1,
      points: Math.round(full / 2),
      is_annotation: false,
      is_comment_required: false,
      is_required: false,
      student_visibility: "always"
    },
    {
      name: "Not met",
      ordinal: 2,
      points: 0,
      is_annotation: false,
      is_comment_required: false,
      is_required: false,
      student_visibility: "always"
    }
  ];

  // Part 1 — Functional correctness: additive, multi-level, single-pick criteria.
  const correctness: SeedRubricPart = {
    name: "Functional Correctness",
    description: "Does the submission do what the spec requires? Pick one level per criterion.",
    ordinal: 0,
    criteria: [
      {
        name: "Core functionality",
        description: "Primary required behavior is implemented.",
        ordinal: 0,
        total_points: 6,
        is_additive: true,
        is_deduction_only: false,
        min_checks_per_submission: 1,
        max_checks_per_submission: 1,
        checks: metLevels(6)
      },
      {
        name: "Edge cases",
        description: "Handles empty input, boundaries, and error conditions.",
        ordinal: 1,
        total_points: 4,
        is_additive: true,
        is_deduction_only: false,
        min_checks_per_submission: 1,
        max_checks_per_submission: 1,
        checks: metLevels(4)
      },
      {
        name: "Output format",
        description: "Matches the required output format exactly.",
        ordinal: 2,
        total_points: 2,
        is_additive: true,
        is_deduction_only: false,
        min_checks_per_submission: 1,
        max_checks_per_submission: 1,
        checks: metLevels(2)
      }
    ]
  };

  // Part 2 — Code quality: deduction-only with capped, comment-required annotations.
  const codeQuality: SeedRubricPart = {
    name: "Code Quality",
    description: "Starts at full marks; graders deduct for issues found inline.",
    ordinal: 1,
    criteria: [
      {
        name: "Style & cleanliness",
        description: "Readable, idiomatic, DRY code.",
        ordinal: 0,
        total_points: 10,
        is_additive: false,
        is_deduction_only: true,
        min_checks_per_submission: 0,
        max_checks_per_submission: null,
        checks: [
          {
            name: "Inconsistent indentation",
            ordinal: 0,
            points: 1,
            is_annotation: true,
            is_comment_required: true,
            is_required: false,
            student_visibility: "if_applied",
            max_annotations: 3
          },
          {
            name: "Unclear variable name",
            ordinal: 1,
            points: 1,
            is_annotation: true,
            is_comment_required: true,
            is_required: false,
            student_visibility: "if_applied",
            max_annotations: 5
          },
          {
            name: "Duplicated logic",
            ordinal: 2,
            points: 3,
            is_annotation: true,
            is_comment_required: true,
            is_required: false,
            student_visibility: "if_applied",
            max_annotations: 2
          },
          {
            name: "Magic number",
            ordinal: 3,
            points: 2,
            is_annotation: true,
            is_comment_required: true,
            is_required: false,
            student_visibility: "if_applied",
            max_annotations: 4
          }
        ]
      },
      {
        name: "Documentation",
        description: "Comments where they matter; nothing stale.",
        ordinal: 1,
        total_points: 4,
        is_additive: false,
        is_deduction_only: true,
        min_checks_per_submission: 0,
        max_checks_per_submission: null,
        checks: [
          {
            name: "Missing method comment",
            ordinal: 0,
            points: 2,
            is_annotation: true,
            is_comment_required: true,
            is_required: false,
            student_visibility: "if_applied",
            max_annotations: 5
          },
          {
            name: "Outdated / misleading comment",
            ordinal: 1,
            points: 2,
            is_annotation: true,
            is_comment_required: true,
            is_required: false,
            student_visibility: "if_applied",
            max_annotations: 3
          }
        ]
      }
    ]
  };

  // Part 3 — Design: additive, mixing a multi-option dropdown with checkbox checks.
  const design: SeedRubricPart = {
    name: "Design & Architecture",
    description: "Holistic design judgment plus specific engineering practices.",
    ordinal: 2,
    criteria: [
      {
        name: "Overall design quality",
        description: "One holistic rating of the design.",
        ordinal: 0,
        total_points: 5,
        is_additive: true,
        is_deduction_only: false,
        min_checks_per_submission: 1,
        max_checks_per_submission: 1,
        checks: [
          {
            name: "Design rating",
            ordinal: 0,
            points: 5,
            is_annotation: false,
            is_comment_required: false,
            is_required: true,
            student_visibility: "if_released",
            data: {
              options: [
                { label: "Excellent", points: 5 },
                { label: "Good", points: 3 },
                { label: "Adequate", points: 2 },
                { label: "Poor", points: 0 }
              ]
            }
          }
        ]
      },
      {
        name: "Engineering practices",
        description: "Independent checkboxes — check all that apply.",
        ordinal: 1,
        total_points: 6,
        is_additive: true,
        is_deduction_only: false,
        min_checks_per_submission: null,
        max_checks_per_submission: null,
        checks: [
          {
            name: "Appropriate data structures",
            ordinal: 0,
            points: 2,
            is_annotation: false,
            is_comment_required: false,
            is_required: false,
            student_visibility: "if_released"
          },
          {
            name: "Robust error handling",
            ordinal: 1,
            points: 2,
            is_annotation: false,
            is_comment_required: false,
            is_required: false,
            student_visibility: "if_released"
          },
          {
            name: "No unnecessary global state",
            ordinal: 2,
            points: 2,
            is_annotation: false,
            is_comment_required: false,
            is_required: false,
            student_visibility: "if_released"
          }
        ]
      }
    ]
  };

  // Part 4 — Conventions: global + file-level checks alongside a line-level annotation.
  const conventions: SeedRubricPart = {
    name: "Conventions & Submission",
    description: "Submission hygiene — a mix of global, file-level, and inline checks.",
    ordinal: 3,
    criteria: [
      {
        name: "Submission requirements",
        description: "Required artifacts and clean build.",
        ordinal: 0,
        total_points: 5,
        is_additive: true,
        is_deduction_only: false,
        min_checks_per_submission: null,
        max_checks_per_submission: null,
        checks: [
          {
            name: "Compiles without warnings",
            ordinal: 0,
            points: 2,
            is_annotation: false,
            is_comment_required: false,
            is_required: false,
            student_visibility: "if_released",
            file: null
          },
          {
            name: "README present and complete",
            ordinal: 1,
            points: 2,
            is_annotation: false,
            is_comment_required: false,
            is_required: false,
            student_visibility: "if_released",
            file: "README.md"
          },
          {
            name: "No leftover debug output",
            ordinal: 2,
            points: 1,
            is_annotation: true,
            is_comment_required: true,
            is_required: false,
            student_visibility: "if_applied",
            max_annotations: 5
          }
        ]
      }
    ]
  };

  const parts: SeedRubricPart[] = [correctness, codeQuality, design, conventions];

  // Optionally append plain additive parts if a template asks for more breadth.
  // When maxPartsPerAssignment is below the curated base count, trim down instead.
  const maxParts = config.maxPartsPerAssignment ?? parts.length;
  const extraParts = Math.max(0, maxParts - parts.length);
  const extraNames = ["Testing", "Performance", "Documentation Quality", "Robustness"];
  for (let e = 0; e < extraParts && e < extraNames.length; e++) {
    parts.push({
      name: extraNames[e],
      description: `${extraNames[e]} evaluation`,
      ordinal: parts.length,
      criteria: [
        {
          name: extraNames[e],
          description: `${extraNames[e]} assessment`,
          ordinal: 0,
          total_points: 4,
          is_additive: true,
          is_deduction_only: false,
          min_checks_per_submission: 1,
          max_checks_per_submission: 1,
          checks: metLevels(4)
        }
      ]
    });
  }

  return parts.slice(0, maxParts);
}

// Meta-grading rubric: "grade the grading". Single part, single-pick + checkbox criteria.
function generateMetaGradingStructure(): SeedRubricPart[] {
  const levels = (full: number, labels: [string, string, string]): SeedRubricCheck[] => [
    {
      name: labels[0],
      ordinal: 0,
      points: full,
      is_annotation: false,
      is_comment_required: false,
      is_required: false,
      student_visibility: "if_released"
    },
    {
      name: labels[1],
      ordinal: 1,
      points: Math.round(full / 2),
      is_annotation: false,
      is_comment_required: false,
      is_required: false,
      student_visibility: "if_released"
    },
    {
      name: labels[2],
      ordinal: 2,
      points: 0,
      is_annotation: false,
      is_comment_required: false,
      is_required: false,
      student_visibility: "if_released"
    }
  ];
  return [
    {
      name: "Grading Quality",
      description: "A second grader reviews the original grader's work.",
      ordinal: 0,
      criteria: [
        {
          name: "Score accuracy",
          description: "Were points awarded/deducted correctly?",
          ordinal: 0,
          total_points: 5,
          is_additive: true,
          is_deduction_only: false,
          min_checks_per_submission: 1,
          max_checks_per_submission: 1,
          checks: levels(5, ["Fully accurate", "Minor discrepancies", "Major discrepancies"])
        },
        {
          name: "Comment quality",
          description: "Are comments clear and actionable for the student?",
          ordinal: 1,
          total_points: 5,
          is_additive: true,
          is_deduction_only: false,
          min_checks_per_submission: 1,
          max_checks_per_submission: 1,
          checks: levels(5, ["Clear & actionable", "Adequate", "Unhelpful"])
        },
        {
          name: "Rubric adherence",
          description: "Did the grader follow the rubric?",
          ordinal: 2,
          total_points: 4,
          is_additive: true,
          is_deduction_only: false,
          min_checks_per_submission: null,
          max_checks_per_submission: null,
          checks: [
            {
              name: "Applied rubric correctly",
              ordinal: 0,
              points: 2,
              is_annotation: false,
              is_comment_required: false,
              is_required: false,
              student_visibility: "if_released"
            },
            {
              name: "Flagged for instructor follow-up",
              ordinal: 1,
              points: 2,
              is_annotation: false,
              is_comment_required: false,
              is_required: false,
              student_visibility: "if_released"
            }
          ]
        }
      ]
    }
  ];
}

// ---- Criterion-aware grading helpers --------------------------------------
// When applying grades we must respect each criterion's style: pick exactly one
// level for single-pick criteria, deduct (rarely) for deduction-only criteria,
// and check a subset for additive checkbox criteria. Naively applying every
// check would produce nonsensical totals (e.g. negative deduction scores or
// multiple "Met/Not met" levels selected at once).
interface GradingCheck {
  id: number;
  name: string;
  is_annotation: boolean;
  points: number;
  is_required: boolean;
  ordinal: number;
  data: { options?: Array<{ label: string; points: number }> } | null;
}
interface GradingCriterion {
  id: number;
  is_additive: boolean;
  is_deduction_only: boolean;
  min_checks: number | null;
  max_checks: number | null;
  ordinal: number;
  checks: GradingCheck[];
}

// Pick the option (for multi-option checks) or the check's own points.
function pickCheckPoints(check: GradingCheck): { points: number; label?: string } {
  const opts = check.data?.options;
  if (opts && opts.length > 0) {
    // Bias toward the better (earlier) options while keeping every option — including
    // any middle ones like "Adequate" — reachable so the demo exercises all UI states.
    const idx = Math.min(Math.floor(Math.pow(Math.random(), 1.5) * opts.length), opts.length - 1);
    const opt = opts[idx];
    return { points: opt.points, label: opt.label };
  }
  return { points: check.points };
}

// Decide which checks a grader "applies" to one criterion, respecting its style.
function selectAppliedChecks(crit: GradingCriterion): Array<{ check: GradingCheck; points: number; label?: string }> {
  const checks = crit.checks;
  if (checks.length === 0) return [];

  const singlePick = crit.max_checks === 1;
  if (singlePick) {
    const r = Math.random();
    const idx = r < 0.7 ? 0 : r < 0.9 ? Math.min(1, checks.length - 1) : checks.length - 1;
    const check = checks[idx];
    const o = pickCheckPoints(check);
    return [{ check, points: o.points, label: o.label }];
  }

  if (crit.is_deduction_only) {
    const r = Math.random();
    const numDeductions = r < 0.5 ? 0 : r < 0.8 ? 1 : 2; // most submissions lose little/nothing
    if (numDeductions === 0) return [];
    const shuffled = [...checks].sort(() => Math.random() - 0.5).slice(0, Math.min(numDeductions, checks.length));
    return shuffled.map((check) => ({ check, points: check.points }));
  }

  // Additive checkbox criterion: always include required checks, ~60% of the rest.
  const applied = checks.filter((c) => c.is_required || Math.random() < 0.6);
  return applied.map((check) => {
    const o = pickCheckPoints(check);
    return { check, points: o.points, label: o.label };
  });
}

// ---- Autograder test generation (clustered failures for Test Insights) ------
// A realistic per-test suite where specific named tests fail for a reproducible
// cohort of students, so the Test Insights dashboard can cluster failures by
// pattern ("N students failed testBalanceAfterRotation"). Deterministic in the
// submission id so re-seeding is stable and clusters are consistent.
const AUTOGRADER_TESTS: Array<{ name: string; max: number; failRate: number; output: string; assertion: string }> = [
  {
    name: "testInsertAndContains",
    max: 5,
    failRate: 0.05,
    output: "Inserted elements are retrievable.",
    assertion: "expected contains(k) == true"
  },
  {
    name: "testDeleteRebalances",
    max: 5,
    failRate: 0.1,
    output: "Deletion preserves the balance invariant.",
    assertion: "expected |height(L)-height(R)| <= 1"
  },
  {
    name: "testBalanceAfterRotation",
    max: 10,
    failRate: 0.35,
    output: "Height stays within 1.44*log2(n) after rotations.",
    assertion: "expected height <= 17 but was 41 (tree degenerated to a list)"
  },
  {
    name: "testInOrderIterator",
    max: 5,
    failRate: 0.08,
    output: "Iterator yields keys in sorted order.",
    assertion: "expected [1,2,3,4,5] but was [1,3,2,5,4]"
  },
  {
    name: "testEmptyAndSingleton",
    max: 5,
    failRate: 0.04,
    output: "Edge cases: empty tree and single node.",
    assertion: "NullPointerException on empty tree"
  },
  {
    name: "testLargeInputPerformance",
    max: 5,
    failRate: 0.15,
    output: "10^6 operations within the time limit.",
    assertion: "timed out after 10s (expected < 2s)"
  },
  {
    name: "testConcurrentModification",
    max: 5,
    failRate: 0.2,
    output: "Concurrent writers do not corrupt the structure.",
    assertion: "ConcurrentModificationException under 8 threads"
  }
];

// Deterministic [0,1) pseudo-random keyed on two integers (stable across runs).
function seededUnit(a: number, b: number): number {
  const x = Math.sin(a * 127.1 + b * 311.7) * 43758.5453;
  return x - Math.floor(x);
}

interface AutograderTestResult {
  name: string;
  score: number;
  max_score: number;
  output: string;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  extra_data?: any;
}

// Compute the per-test results for one submission (clusters by submission id).
function computeAutograderTests(submissionId: number): AutograderTestResult[] {
  const results: AutograderTestResult[] = AUTOGRADER_TESTS.map((t, i) => {
    const failed = seededUnit(submissionId, i + 1) < t.failRate;
    return {
      name: t.name,
      score: failed ? 0 : t.max,
      max_score: t.max,
      output: failed ? `FAILED: ${t.assertion}\n\n${t.output}` : `PASSED\n\n${t.output}`
    };
  });
  // One opt-in AI-generated hint test (showcases the AI test-hints feature).
  results.push({
    name: "AI Tutor: suggested next step",
    score: 3,
    max_score: 5,
    output: "An AI-generated hint is available for this submission.",
    extra_data: {
      llm: {
        type: "v1",
        prompt:
          "You are an AI CS tutor. The student's balanced-tree implementation fails testBalanceAfterRotation. Without giving the answer, nudge them toward checking their rotation update of subtree heights.",
        model: "gpt-4o-mini",
        account: "e2e_test",
        provider: "openai",
        temperature: 1,
        max_tokens: 120
      }
    }
  });
  return results;
}

// Helper function to define tag types (name/color combinations)
export function defineTagTypes(prefix: string, numTagTypes: number) {
  const tagTypes = [];
  const colors = [
    "#ef4444",
    "#f97316",
    "#eab308",
    "#22c55e",
    "#06b6d4",
    "#3b82f6",
    "#8b5cf6",
    "#ec4899",
    "#6b7280",
    "#f59e0b"
  ];

  for (let i = 1; i <= numTagTypes; i++) {
    const colorIndex = (i - 1) % colors.length;
    tagTypes.push({
      name: `${prefix} ${String(i).padStart(2, "0")}`,
      color: colors[colorIndex]
    });
  }

  return tagTypes;
}

// Helper function to find existing users with @pawtograder.net emails
export async function findExistingPawtograderUsers(): Promise<{
  instructors: TestingUser[];
  graders: TestingUser[];
  students: TestingUser[];
}> {
  // Query public.users for existing @pawtograder.net users
  const { data: existingUsers, error: usersError } = await supabase
    .from("users")
    .select(
      "*, user_roles(role, private_profile_id, public_profile_id, profiles_private:profiles!private_profile_id(name), profiles_public:profiles!public_profile_id(name))"
    )
    .like("email", `%${RECYCLE_USERS_KEY}-demo@pawtograder.net`);

  if (usersError) {
    console.error(`Failed to fetch existing users: ${usersError.message}`);
    throw new Error(`Failed to fetch existing users: ${usersError.message}`);
  }

  const pawtograderUsers = existingUsers;

  if (pawtograderUsers.length === 0) {
    console.log("No existing *demo@pawtograder.net users found");
    return { instructors: [], graders: [], students: [] };
  }

  console.log(`Found ${pawtograderUsers.length} existing *demo@pawtograder.net users`);

  // Convert to TestingUser format
  const convertToTestingUser = (
    user: { user_id: string; email?: string | null },
    userRole: {
      profiles_private?: { name: string | null };
      profiles_public?: { name: string | null };
      private_profile_id: string;
      public_profile_id: string;
    }
  ): TestingUser => ({
    private_profile_name: userRole.profiles_private?.name || "Unknown",
    public_profile_name: userRole.profiles_public?.name || "Unknown",
    email: user.email || "",
    password: process.env.TEST_PASSWORD || "change-it",
    user_id: user.user_id,
    private_profile_id: userRole.private_profile_id,
    public_profile_id: userRole.public_profile_id,
    class_id: -1 // Will be updated when enrolled in class
  });

  const result = { instructors: [] as TestingUser[], graders: [] as TestingUser[], students: [] as TestingUser[] };

  for (const user of pawtograderUsers) {
    if (!user.user_roles || user.user_roles.length === 0) continue;

    const testingUser = convertToTestingUser(user, user.user_roles[0]);

    // Categorize by email pattern (instructor-, grader-, student-)
    if (user.email && user.email.startsWith("instructor-")) {
      result.instructors.push(testingUser);
    } else if (user.email && user.email.startsWith("grader-")) {
      result.graders.push(testingUser);
    } else if (user.email && user.email.startsWith("student-")) {
      result.students.push(testingUser);
    }
  }

  return result;
}

// Helper function to enroll existing users in a class
export async function enrollExistingUserInClass(
  user: TestingUser,
  class_id: number,
  rateLimitManager: RateLimitManager,
  /** Demo-mode personas use non-prefixed emails (e.g. ripley@ripley.cloud);
   * pass the role explicitly in that case. */
  explicitRole?: "student" | "instructor" | "grader"
): Promise<TestingUser> {
  // Recycled demo users historically inherited an email as their profile name.
  // Always assign a fresh synthetic human name so the UI shows real-looking names,
  // not email addresses, and a separate pseudonym for the public (anonymous) profile.
  const privateName = faker.person.fullName();
  const publicName = `${faker.word.adjective()}-${faker.animal.type()}-${faker.number.int({ min: 100, max: 999 })}`;

  const { data: privateProfile, error: privateProfileError } = await rateLimitManager.trackAndLimit("profiles", () =>
    supabase
      .from("profiles")
      .insert({
        name: privateName,
        class_id: class_id,
        is_private_profile: true
      })
      .select("id")
  );

  if (privateProfileError) {
    throw new Error(`Failed to create private profile: ${privateProfileError.message}`);
  }

  // Create new public profile
  const { data: publicProfile, error: publicProfileError } = await rateLimitManager.trackAndLimit("profiles", () =>
    supabase
      .from("profiles")
      .insert({
        name: publicName,
        class_id: class_id,
        is_private_profile: false
      })
      .select("id")
  );

  if (publicProfileError) {
    throw new Error(`Failed to create public profile: ${publicProfileError.message}`);
  }

  // Determine role: caller-provided wins, otherwise infer from email prefix.
  const role: "student" | "instructor" | "grader" =
    explicitRole ??
    (user.email.startsWith("instructor-") ? "instructor" : user.email.startsWith("grader-") ? "grader" : "student");

  // Insert user role with new profiles
  const { error: userRoleError } = await rateLimitManager.trackAndLimit("user_roles", () =>
    supabase
      .from("user_roles")
      .insert({
        user_id: user.user_id,
        role: role,
        class_id: class_id,
        private_profile_id: privateProfile[0].id,
        public_profile_id: publicProfile[0].id
      })
      .select("user_id")
  );

  if (userRoleError) {
    throw new Error(`Failed to create user role: ${userRoleError.message}`);
  }

  // Return updated user with new profile IDs, names, and class_id
  return {
    ...user,
    class_id,
    private_profile_name: privateName,
    public_profile_name: publicName,
    private_profile_id: privateProfile[0].id,
    public_profile_id: publicProfile[0].id
  };
}

// ============================
// DATABASE SEEDER CLASS
// ============================

export class DatabaseSeeder {
  protected rateLimitManager: RateLimitManager;
  protected rateLimits: Record<string, RateLimitConfig>;
  private config: Partial<SeedingConfiguration> = {};
  private repoCounter = 0;

  constructor(customRateLimits?: Record<string, RateLimitConfig>) {
    this.rateLimits = { ...DEFAULT_RATE_LIMITS, ...customRateLimits };
    this.rateLimitManager = new RateLimitManager(this.rateLimits);

    // Set faker seed for reproducible results
    faker.seed(100);
  }

  // Builder pattern methods
  withStudents(count: number): this {
    this.config.numStudents = count;
    return this;
  }

  withGraders(count: number): this {
    this.config.numGraders = count;
    return this;
  }

  withInstructors(count: number): this {
    this.config.numInstructors = count;
    return this;
  }

  withAssignments(count: number): this {
    this.config.numAssignments = count;
    return this;
  }

  withAssignmentDateRange(firstDate: Date, lastDate: Date): this {
    this.config.firstAssignmentDate = firstDate;
    this.config.lastAssignmentDate = lastDate;
    return this;
  }

  withManualGradedColumns(count: number): this {
    this.config.numManualGradedColumns = count;
    return this;
  }

  withRubricConfig(config: RubricConfig): this {
    this.config.rubricConfig = config;
    return this;
  }

  withSectionsAndTags(config: SectionsAndTagsConfig): this {
    this.config.sectionsAndTagsConfig = config;
    return this;
  }

  withLabAssignments(config: LabAssignmentConfig): this {
    this.config.labAssignmentConfig = config;
    return this;
  }

  withGroupAssignments(config: GroupAssignmentConfig): this {
    this.config.groupAssignmentConfig = config;
    return this;
  }

  withHelpRequests(config: HelpRequestConfig): this {
    this.config.helpRequestConfig = config;
    return this;
  }

  withDiscussions(config: DiscussionConfig): this {
    this.config.discussionConfig = config;
    return this;
  }

  withGradingScheme(scheme: "current" | "specification"): this {
    this.config.gradingScheme = scheme;
    return this;
  }

  /** Enable the CS 4535 column-groups gradebook fixtures. See createColumnGroupFixtures. */
  withColumnGroupFixtures(enabled: boolean): this {
    this.config.columnGroupFixtures = enabled;
    return this;
  }

  withClassName(name: string): this {
    this.config.className = name;
    return this;
  }

  /**
   * Pin one or more roles to fixed e-mail addresses. The first user of each
   * provided role is created with the given email instead of a random one,
   * so reviewers can log in with predictable accounts that are fully woven
   * into the seeded class (real submissions, real grading assignments,
   * etc. — not post-hoc bolt-ons).
   */
  withFixedUsers(fixed: { instructor?: string; grader?: string; student?: string; admin?: string }): this {
    this.config.fixedUsers = fixed;
    return this;
  }

  withUserRecycling(enabled: boolean = true): this {
    this.config.recycleUsers = enabled;
    return this;
  }

  withSurveys(config: SurveyConfig): this {
    this.config.surveyConfig = config;
    return this;
  }

  withExams(config: ExamConfig): this {
    // Validate here, not in seedExams, so a bad config fails before the class is created.
    validateExamConfig(config);
    this.config.examConfig = config;
    return this;
  }

  // -------- Demo-mode builders --------
  withDemoFixtures(bundle: FixtureBundle): this {
    this.config.demoFixtures = bundle;
    return this;
  }

  withPerAssignmentRepos(repos: CannedAssignment[]): this {
    this.config.perAssignmentRepos = repos;
    // numAssignments mirrors the manifest length so downstream code that
    // reads config.numAssignments stays consistent.
    this.config.numAssignments = repos.length;
    return this;
  }

  withHandoutStrategy(strategy: HandoutStrategy): this {
    this.config.handoutStrategy = strategy;
    return this;
  }

  withSourceClassId(sourceClassId: number): this {
    this.config.sourceClassId = sourceClassId;
    return this;
  }

  withClassSlugPrefix(prefix: string): this {
    this.config.classSlugPrefix = prefix;
    return this;
  }

  withOnAfterClassCreated(
    hook: (info: { classId: number; classGithubOrg: string; classSlug: string }) => Promise<void>
  ): this {
    this.config.onAfterClassCreated = hook;
    return this;
  }

  withOnAfterAssignmentsCreated(
    hook: (info: { classId: number; classGithubOrg: string; classSlug: string }) => Promise<void>
  ): this {
    this.config.onAfterAssignmentsCreated = hook;
    return this;
  }

  withFutureReleaseDate(value: boolean): this {
    this.config.futureReleaseDate = value;
    return this;
  }

  withSkipSubmissions(value: boolean): this {
    this.config.skipSubmissions = value;
    return this;
  }

  withOnAfterSubmissions(hook: (classId: number) => Promise<void>): this {
    this.config.onAfterSubmissions = hook;
    return this;
  }

  withSharedFleet(fleet: NonNullable<SeedingConfiguration["sharedFleet"]>): this {
    this.config.sharedFleet = fleet;
    // Mirror counts so getCompleteConfiguration validation passes.
    this.config.numInstructors = fleet.instructors.length;
    this.config.numGraders = fleet.graders.length;
    this.config.numStudents = fleet.students.length;
    return this;
  }

  // Method to validate and get complete configuration
  protected getCompleteConfiguration(): SeedingConfiguration {
    // Validate required fields
    if (!this.config.numStudents) throw new Error("Number of students is required");
    if (!this.config.numGraders) throw new Error("Number of graders is required");
    if (!this.config.numInstructors) throw new Error("Number of instructors is required");
    if (!this.config.numAssignments) throw new Error("Number of assignments is required");
    if (!this.config.firstAssignmentDate) throw new Error("First assignment date is required");
    if (!this.config.lastAssignmentDate) throw new Error("Last assignment date is required");

    // Apply defaults
    const defaultRubricConfig: RubricConfig = {
      minPartsPerAssignment: 2,
      maxPartsPerAssignment: 4,
      minCriteriaPerPart: 1,
      maxCriteriaPerPart: 2,
      minChecksPerCriteria: 2,
      maxChecksPerCriteria: 3
    };

    const defaultSectionsAndTagsConfig: SectionsAndTagsConfig = {
      numClassSections: 2,
      numLabSections: 2,
      numStudentTags: 2,
      numGraderTags: 4
    };

    const defaultLabAssignmentConfig: LabAssignmentConfig = {
      numLabAssignments: Math.floor(this.config.numAssignments * 0.3),
      minutesDueAfterLab: 1440
    };

    const effectiveLabConfig = this.config.labAssignmentConfig || defaultLabAssignmentConfig;

    const defaultGroupAssignmentConfig: GroupAssignmentConfig = {
      numGroupAssignments: Math.floor((this.config.numAssignments - effectiveLabConfig.numLabAssignments) * 0.4),
      numLabGroupAssignments: Math.floor(effectiveLabConfig.numLabAssignments * 0.5)
    };

    return {
      numStudents: this.config.numStudents,
      numGraders: this.config.numGraders,
      numInstructors: this.config.numInstructors,
      numAssignments: this.config.numAssignments,
      firstAssignmentDate: this.config.firstAssignmentDate,
      lastAssignmentDate: this.config.lastAssignmentDate,
      numManualGradedColumns: this.config.numManualGradedColumns || 0,
      rubricConfig: this.config.rubricConfig || defaultRubricConfig,
      sectionsAndTagsConfig: this.config.sectionsAndTagsConfig || defaultSectionsAndTagsConfig,
      labAssignmentConfig: this.config.labAssignmentConfig || defaultLabAssignmentConfig,
      groupAssignmentConfig: this.config.groupAssignmentConfig || defaultGroupAssignmentConfig,
      helpRequestConfig: this.config.helpRequestConfig,
      discussionConfig: this.config.discussionConfig,
      surveyConfig: this.config.surveyConfig,
      examConfig: this.config.examConfig,
      gradingScheme: this.config.gradingScheme || "current",
      columnGroupFixtures: this.config.columnGroupFixtures === true,
      className: this.config.className || "Test Class",
      recycleUsers: this.config.recycleUsers !== false, // Default to true unless explicitly disabled
      fixedUsers: this.config.fixedUsers,
      demoFixtures: this.config.demoFixtures,
      perAssignmentRepos: this.config.perAssignmentRepos,
      handoutStrategy: this.config.handoutStrategy,
      sharedFleet: this.config.sharedFleet,
      sourceClassId: this.config.sourceClassId,
      classSlugPrefix: this.config.classSlugPrefix,
      onAfterClassCreated: this.config.onAfterClassCreated,
      onAfterAssignmentsCreated: this.config.onAfterAssignmentsCreated,
      onAfterSubmissions: this.config.onAfterSubmissions,
      futureReleaseDate: this.config.futureReleaseDate,
      skipSubmissions: this.config.skipSubmissions
    };
  }

  // Main seeding method
  async seed(): Promise<{ id: number; name: string }> {
    const config = this.getCompleteConfiguration();

    console.log("🌱 Starting database seeding with DatabaseSeeder...\n");

    // Display rate limiting configuration
    this.displayRateLimitingConfiguration();
    this.displaySeedingConfiguration(config);

    try {
      // Create test class
      const testClass = await createClass({ name: config.className, slugPrefix: config.classSlugPrefix });
      const class_id = testClass.id;
      console.log(`✓ Created test class: ${testClass.name} (ID: ${class_id})`);

      // Pre-users hook: demo provisioning mirrors handout + solution repos here so
      // (a) any user_roles trigger that auto-provisions per-student repos finds a
      // template_repo it can actually read, and (b) createAssignments below writes
      // the already-mirrored demo-org path into the row from the start.
      if (config.onAfterClassCreated) {
        if (!testClass.github_org || !testClass.slug) {
          throw new Error(
            `onAfterClassCreated requires class.github_org and class.slug, got org=${testClass.github_org} slug=${testClass.slug}`
          );
        }
        console.log(`\n🔁 Running post-class-created hook before users + assignments…`);
        await config.onAfterClassCreated({
          classId: class_id,
          classGithubOrg: testClass.github_org,
          classSlug: testClass.slug
        });
      }

      // Create users
      const { instructors, graders, students } = await this.createUsers(config, class_id);

      // Create class structure (sections, tags)
      const { classSections, labSections, studentTagTypes, graderTagTypes } = await this.createClassStructure(
        config,
        class_id,
        instructors,
        graders
      );

      // Assign users to sections and tags
      await this.assignUsersToSectionsAndTags(
        students,
        graders,
        classSections,
        labSections,
        studentTagTypes,
        graderTagTypes,
        class_id,
        instructors[0].user_id
      );

      // Create grader conflicts
      await this.createGraderConflicts(graders, students, class_id, instructors[0].private_profile_id);

      // In demo mode the discussion fixtures need per-assignment topics to
      // already exist, so we defer discussion creation until after assignments
      // and additional topics are seeded.
      const deferDiscussions = Boolean(config.demoFixtures);
      if (config.discussionConfig && !deferDiscussions) {
        await this.createDiscussionThreads(config.discussionConfig, class_id, students, instructors, graders);
      }

      // // Create assignments and submissions
      const { assignments, nextOrdinal } = await this.createAssignments(config, class_id, students, graders);

      // Post-assignments hook: demo provisioning uses this to invoke the platform's
      // assignment-create-handout-repo / assignment-create-solution-repo edge
      // functions and push canned source content into the new repos. At this point
      // release_date is still in the future (withFutureReleaseDate), so the
      // check_assignment_for_repo_creation trigger has NOT fanned out student repos.
      if (config.onAfterAssignmentsCreated) {
        if (!testClass.github_org || !testClass.slug) {
          throw new Error(
            `onAfterAssignmentsCreated requires class.github_org and class.slug, got org=${testClass.github_org} slug=${testClass.slug}`
          );
        }
        console.log(`\n🔁 Running post-assignments hook before submissions…`);
        await config.onAfterAssignmentsCreated({
          classId: class_id,
          classGithubOrg: testClass.github_org,
          classSlug: testClass.slug
        });
      }

      // Create additional discussion topics if configured
      if (config.discussionConfig?.numAdditionalTopics) {
        await this.createAdditionalDiscussionTopics(config.discussionConfig.numAdditionalTopics, class_id, nextOrdinal);
      }

      if (deferDiscussions && config.demoFixtures) {
        await this.createDiscussionsFromFixtures(
          config.demoFixtures.discussions,
          config.demoFixtures.privatePosts,
          class_id,
          students,
          instructors,
          graders
        );
      }

      let submissionData: Awaited<ReturnType<typeof this.createSubmissions>> = [];
      if (config.skipSubmissions) {
        console.log(
          `\n⏭  Skipping createSubmissions / createWorkflow* / gradeSubmissions (skipSubmissions=true). The orchestrator owns these via its own post-submissions hook.`
        );
        if (config.onAfterSubmissions) {
          console.log(`\n🔁 Running post-submissions hook (no seeder-side submissions in flight)…`);
          await config.onAfterSubmissions(class_id);
        }
      } else {
        submissionData = await this.createSubmissions(assignments, students, class_id);

        // Create workflow events and errors for ALL submissions
        await this.createWorkflowEvents(submissionData, class_id);
        await this.createWorkflowErrors(submissionData, class_id);

        if (config.onAfterSubmissions) {
          console.log(`\n🔁 Running post-submissions hook before grading…`);
          await config.onAfterSubmissions(class_id);
        }

        // Grade only the latest submission per assignment per student/group
        const latestSubmissions = this.filterToLatestSubmissions(submissionData);
        console.log(
          `   Filtered from ${submissionData.length} to ${latestSubmissions.length} latest submissions for grading`
        );
        await this.gradeSubmissions(latestSubmissions, graders, students);
        await this.gradeSelfReviews(latestSubmissions, class_id);
        await this.gradeMetaGradingReviews(latestSubmissions, instructors, graders, class_id);
      }

      // const class_id = 208;
      // const { data: testClassData } = await supabase.from("classes").select("*").eq("id", class_id);
      // const testClass = testClassData?.[0];
      // if (!testClass) {
      //   console.error("Test class not found");
      //   return;
      // }

      // const { data: gradersData } = await supabase
      //   .from("user_roles")
      //   .select(
      //     "*, private_profile:profiles!private_profile_id(*),public_profile:profiles!public_profile_id(*),users(email)"
      //   )
      //   .eq("class_id", class_id)
      //   .eq("role", "grader");
      // const graders =
      //   gradersData?.map((grader) => ({
      //     private_profile_id: grader.private_profile.id || "",
      //     public_profile_id: grader.public_profile.id || "",
      //     email: grader.users.email || "",
      //     password: "",
      //     class_id: class_id,
      //     user_id: grader.user_id || "",
      //     private_profile_name: grader.private_profile.name || "",
      //     public_profile_name: grader.public_profile.name || ""
      //   })) || [];
      // const { data: studentsData } = await supabase
      //   .from("user_roles")
      //   .select(
      //     "*, private_profile:profiles!private_profile_id(*),public_profile:profiles!public_profile_id(*),users(email)"
      //   )
      //   .eq("class_id", class_id)
      //   .eq("role", "student");
      // const students =
      //   studentsData?.map((student) => ({
      //     private_profile_id: student.private_profile.id || "",
      //     public_profile_id: student.public_profile.id || "",
      //     private_profile_name: student.private_profile.name || "",
      //     public_profile_name: student.public_profile.name || "",
      //     email: student.users.email || "",
      //     password: "",
      //     class_id: class_id,
      //     user_id: student.user_id || ""
      //   })) || [];
      // const { data: instructorsData } = await supabase
      //   .from("user_roles")
      //   .select(
      //     "*, private_profile:profiles!private_profile_id(*),public_profile:profiles!public_profile_id(*),users(email)"
      //   )
      //   .eq("class_id", class_id)
      //   .eq("role", "instructor");
      // const instructors =
      //   instructorsData?.map((instructor) => ({
      //     private_profile_id: instructor.private_profile.id || "",
      //     public_profile_id: instructor.public_profile.id || "",
      //     email: instructor.users.email || "",
      //     private_profile_name: instructor.private_profile.name || "",
      //     public_profile_name: instructor.public_profile.name || "",
      //     password: "",
      //     class_id: class_id,
      //     user_id: instructor.user_id || ""
      //   })) || [];
      // if (!instructors) {
      //   console.error("Instructors not found");
      //   return;
      // }

      // const { data: submissionData } = await supabase.from("submissions").select("*").eq("class_id", class_id);
      // if (!submissionData) {
      //   console.error("Submissions not found");
      //   return;
      // }
      // const { data: assignments } = await supabase.from("assignments").select("*").eq("class_id", class_id);
      // if (!assignments) {
      //   console.error("Assignments not found");
      //   return;
      // }
      // const submissionWithProfileData: Array<{
      //   submission_id: number;
      //   assignment: { id: number; due_date: string };
      //   student?: TestingUser;
      //   group?: { id: number; name: string; memberCount: number; members: string[] };
      // }> = [];
      // for (const assignment of assignments) {
      //   const thisAssignmentSubmissions = submissionData.filter(
      //     (submission) => submission.assignment_id === assignment.id
      //   );
      //   const { data: groupsWithMembers } = await supabase
      //     .from("assignment_groups")
      //     .select("*, assignment_groups_members(profiles!profile_id(*))")
      //     .eq("assignment_id", assignment.id);
      //   for (const submission of thisAssignmentSubmissions) {
      //     const submissionWithProfile = {
      //       submission_id: submission.id,
      //       assignment: { id: assignment.id, due_date: assignment.due_date },
      //       student: students.find((student) => student.private_profile_id === submission.profile_id),
      //       group:
      //         submission.assignment_group_id &&
      //         groupsWithMembers?.find((group) => group.id === submission.assignment_group_id)
      //           ? {
      //               id: submission.assignment_group_id,
      //               members:
      //                 groupsWithMembers
      //                   .find((group) => group.id === submission.assignment_group_id)
      //                   ?.assignment_groups_members.map((member) => member.profiles.name || "") || [],
      //               memberCount:
      //                 groupsWithMembers.find((group) => group.id === submission.assignment_group_id)
      //                   ?.assignment_groups_members.length || 0,
      //               name: groupsWithMembers.find((group) => group.id === submission.assignment_group_id)?.name || ""
      //             }
      //           : undefined
      //     };
      //     submissionWithProfileData.push(submissionWithProfile);
      //   }
      // }

      // Create extensions and regrade requests
      await this.createExtensionsAndRegradeRequests(submissionData, assignments, graders, class_id);

      // Create gradebook columns
      await this.createGradebookColumns(config, class_id, students, assignments);
      await autoGroupClassGradebook(class_id);

      // Create help requests if configured
      if (config.helpRequestConfig) {
        await this.createHelpRequests(config.helpRequestConfig, class_id, students, instructors, graders);
      }

      // Create surveys if configured
      if (config.surveyConfig) {
        await this.createSurveys(config.surveyConfig, class_id, students, instructors, assignments);
      }

      // Exams and quizzes are their own assignments, with their own submissions and grading.
      if (config.examConfig) {
        const exams = await seedExams({ classId: class_id, students, graders, instructors }, config.examConfig);
        for (const exam of exams.assignments) {
          console.log(`   ${exam.title} [${exam.type}]: assignment ${exam.id}, ${exam.submissions} submissions`);
        }
      }

      // Display final summary
      this.displayFinalSummary(
        { id: testClass.id, name: testClass.name || "Test Class" },
        config,
        assignments,
        submissionData,
        instructors,
        graders,
        students
      );

      return { id: testClass.id, name: testClass.name || config.className || "Demo Class" };
    } catch (error) {
      console.error("❌ Error seeding database:", error);
      throw error;
    } finally {
      // Always show performance summary
      this.rateLimitManager.finalizePerformanceTracking();
      this.rateLimitManager.displayPerformanceSummary(this.rateLimits);
    }
  }

  protected displayRateLimitingConfiguration(): void {
    console.log("⚡ RATE LIMITING CONFIGURATION:");
    console.log(
      "Data Type".padEnd(25) + "Max/sec".padEnd(10) + "Batch".padEnd(8) + "Batches/sec".padEnd(12) + "Description"
    );
    console.log("-".repeat(90));
    Object.entries(this.rateLimits).forEach(([dataType, config]) => {
      const batchSize = config.batchSize ? config.batchSize.toString() : "N/A";
      const batchesPerSec = config.batchSize ? (config.maxInsertsPerSecond / config.batchSize).toFixed(2) : "N/A";

      console.log(
        dataType.padEnd(25) +
          config.maxInsertsPerSecond.toString().padEnd(10) +
          batchSize.padEnd(8) +
          batchesPerSec.padEnd(12) +
          config.description
      );
    });
    console.log("");
  }

  protected displaySeedingConfiguration(config: SeedingConfiguration): void {
    console.log(`📊 SEEDING CONFIGURATION:`);
    console.log(`   Students: ${config.numStudents}`);
    console.log(`   Graders: ${config.numGraders}`);
    console.log(`   Instructors: ${config.numInstructors}`);
    console.log(`   Assignments: ${config.numAssignments}`);
    console.log(`   Lab Assignments: ${config.labAssignmentConfig!.numLabAssignments}`);
    console.log(`   Group Assignments: ${config.groupAssignmentConfig!.numGroupAssignments}`);
    console.log(`   Lab Group Assignments: ${config.groupAssignmentConfig!.numLabGroupAssignments}`);
    console.log(`   Manual Graded Columns: ${config.numManualGradedColumns}`);
    console.log(`   First Assignment: ${config.firstAssignmentDate.toISOString().split("T")[0]}`);
    console.log(`   Last Assignment: ${config.lastAssignmentDate.toISOString().split("T")[0]}`);
    console.log(`   Grading Scheme: ${config.gradingScheme}`);
    console.log(`   Recycle Users: ${config.recycleUsers ? "✓ Enabled" : "✗ Disabled"}`);
    if (config.helpRequestConfig) {
      console.log(`   Help Requests: ${config.helpRequestConfig.numHelpRequests}`);
    }
    if (config.discussionConfig) {
      console.log(`   Discussion Posts per Topic: ${config.discussionConfig.postsPerTopic}`);
    }
    console.log("");
  }

  protected displayFinalSummary(
    testClass: { id: number; name: string },
    config: SeedingConfiguration,
    assignments: Array<{ id: number; title: string }>,
    submissionData: Array<{ submission_id: number }>,
    instructors: TestingUser[],
    graders: TestingUser[],
    students: TestingUser[]
  ): void {
    console.log("\n🎉 Database seeding completed successfully!");
    console.log(`\n📊 Summary:`);
    console.log(`   Class ID: ${testClass.id}`);
    console.log(`   Class Name: ${testClass.name}`);
    console.log(`   Assignments: ${assignments.length}`);
    console.log(`   Students: ${students.length}`);
    console.log(`   Graders: ${graders.length}`);
    console.log(`   Instructors: ${instructors.length}`);
    console.log(`   Submissions: ${submissionData.length}`);
    console.log(`   Grading Scheme: ${config.gradingScheme}`);

    console.log(`\n🔐 Login Credentials:`);
    console.log(`   Instructor: ${instructors[0].email} / ${instructors[0].password}`);
    if (graders.length > 0) {
      console.log(`   Grader: ${graders[0].email} / ${graders[0].password}`);
    }
    if (students.length > 0) {
      console.log(`   Student: ${students[0].email} / ${students[0].password}`);
    }

    console.log(`\n🔗 View the instructor dashboard at: /course/${testClass.id}`);
  }

  // Create users with optional recycling optimization
  private async createUsers(config: SeedingConfiguration, class_id: number) {
    console.log("\n👥 Creating users...");

    // Demo-mode short circuit: when the caller already has a fleet of users
    // (looked up via DemoFleetManager), just enroll them — no auth-user
    // creation, no recycling lookup, no faker names.
    if (config.sharedFleet) {
      console.log(
        `🎬 Demo mode: enrolling shared fleet of ${config.sharedFleet.students.length} students, ${config.sharedFleet.graders.length} graders, ${config.sharedFleet.instructors.length} instructors`
      );
      const instructors = await Promise.all(
        config.sharedFleet.instructors.map((u) =>
          enrollExistingUserInClass(u, class_id, this.rateLimitManager, "instructor")
        )
      );
      const graders = await Promise.all(
        config.sharedFleet.graders.map((u) => enrollExistingUserInClass(u, class_id, this.rateLimitManager, "grader"))
      );
      const students = await Promise.all(
        config.sharedFleet.students.map((u) => enrollExistingUserInClass(u, class_id, this.rateLimitManager, "student"))
      );
      return { instructors, graders, students };
    }

    let existingUsers = {
      instructors: [] as TestingUser[],
      graders: [] as TestingUser[],
      students: [] as TestingUser[]
    };

    // Find existing users first if recycling is enabled
    if (config.recycleUsers) {
      console.log("🔄 Finding existing @pawtograder.net users for recycling...");
      existingUsers = await findExistingPawtograderUsers();
      console.log(
        `Found ${existingUsers.instructors.length} existing instructors, ${existingUsers.graders.length} existing graders, ${existingUsers.students.length} existing students`
      );
    }

    // Process instructors
    console.log(
      `  Processing ${config.numInstructors} instructors (${existingUsers.instructors.length} existing + ${Math.max(0, config.numInstructors - existingUsers.instructors.length)} new)`
    );
    const existingInstructors = await Promise.all(
      existingUsers.instructors
        .slice(0, config.numInstructors)
        .map((user) => enrollExistingUserInClass(user, class_id, this.rateLimitManager))
    );

    const newInstructorsNeeded = Math.max(0, config.numInstructors - existingInstructors.length);
    // When fixedUsers.instructor is set, the first new instructor uses
    // that email (a real-name placeholder kept stable across runs so
    // reviewers can recognise the account in screenshots). All other
    // instructors keep the recyclable faker emails so cleanup scripts
    // can still find them.
    const fixedInstructorEmail = existingInstructors.length === 0 ? config.fixedUsers?.instructor : undefined;
    const newInstructors = await Promise.all(
      Array.from({ length: newInstructorsNeeded }).map(async (_, idx) => {
        const useFixed = idx === 0 && fixedInstructorEmail;
        const name = useFixed ? "Pat Instructor" : faker.person.fullName();
        const uuid = crypto.randomUUID();
        return await createUserInClass({
          role: "instructor",
          class_id,
          name,
          email: useFixed ? fixedInstructorEmail : `instructor-${uuid}-${RECYCLE_USERS_KEY}-demo@pawtograder.net`
        });
      })
    );
    const instructors = [...existingInstructors, ...newInstructors];
    console.log(
      `✓ Using ${existingInstructors.length} existing + created ${newInstructors.length} new instructors = ${instructors.length} total`
    );

    // Process graders
    console.log(
      `  Processing ${config.numGraders} graders (${existingUsers.graders.length} existing + ${Math.max(0, config.numGraders - existingUsers.graders.length)} new)`
    );
    const existingGraders = await Promise.all(
      existingUsers.graders
        .slice(0, config.numGraders)
        .map((user) => enrollExistingUserInClass(user, class_id, this.rateLimitManager))
    );

    const newGradersNeeded = Math.max(0, config.numGraders - existingGraders.length);
    const fixedGraderEmail = existingGraders.length === 0 ? config.fixedUsers?.grader : undefined;
    const newGraders = await Promise.all(
      Array.from({ length: newGradersNeeded }).map(async (_, idx) => {
        const useFixed = idx === 0 && fixedGraderEmail;
        const name = useFixed ? "Sam Grader" : faker.person.fullName();
        const uuid = crypto.randomUUID();
        return await createUserInClass({
          role: "grader",
          class_id,
          name,
          email: useFixed ? fixedGraderEmail : `grader-${uuid}-${RECYCLE_USERS_KEY}-demo@pawtograder.net`
        });
      })
    );
    const graders = [...existingGraders, ...newGraders];

    const existingStudents = await Promise.all(
      existingUsers.students
        .slice(0, config.numStudents)
        .map((user) => enrollExistingUserInClass(user, class_id, this.rateLimitManager))
    );

    const newStudentsNeeded = Math.max(0, config.numStudents - existingStudents.length);
    const fixedStudentEmail = existingStudents.length === 0 ? config.fixedUsers?.student : undefined;
    const newStudents = await Promise.all(
      Array.from({ length: newStudentsNeeded }).map(async (_, idx) => {
        const useFixed = idx === 0 && fixedStudentEmail;
        const name = useFixed ? "Alex Student" : faker.person.fullName();
        const uuid = crypto.randomUUID();
        return await createUserInClass({
          role: "student",
          class_id,
          name,
          email: useFixed ? fixedStudentEmail : `student-${uuid}-${RECYCLE_USERS_KEY}-demo@pawtograder.net`
        });
      })
    );
    const students = [...existingStudents, ...newStudents];
    console.log(
      `✓ Using ${existingStudents.length} existing + created ${newStudents.length} new students = ${students.length} total`
    );

    // Site admin: an `admin` user_role in any class satisfies authorize_for_admin(),
    // so this is the seeded login for the admin portal. Created with a stable
    // email so dev/preview/e2e always have a known admin without manual setup.
    // createUserInClass is idempotent by email, so re-seeds reuse it.
    const admins: TestingUser[] = [];
    if (config.fixedUsers?.admin) {
      admins.push(
        await createUserInClass({ role: "admin", class_id, name: "Site Admin", email: config.fixedUsers.admin })
      );
      console.log(`✓ Ensured site admin ${config.fixedUsers.admin}`);
    }

    return { instructors, graders, students, admins };
  }

  private async createClassStructure(
    config: SeedingConfiguration,
    class_id: number,
    instructors: TestingUser[],
    graders: TestingUser[] = []
  ) {
    console.log("\n🏫 Creating class structure...");

    // Create class sections
    const sectionsData = Array.from({ length: config.sectionsAndTagsConfig!.numClassSections }, (_, i) => ({
      class_id: class_id,
      name: `Section ${String(i + 1).padStart(2, "0")}`
    }));

    console.log(`Creating ${sectionsData.length} class sections`);
    const { data: classSections } = await this.rateLimitManager.trackAndLimit(
      "class_sections",
      () => supabase.from("class_sections").insert(sectionsData).select("id, name"),
      sectionsData.length
    );

    console.log(`Created ${classSections?.length || 0} class sections`);
    // Create lab sections
    const labSectionsData = Array.from({ length: config.sectionsAndTagsConfig!.numLabSections }, (_, i) => ({
      class_id: class_id,
      name: `Lab ${String.fromCharCode(65 + i)}`,
      day_of_week: "monday" as const,
      start_time: "09:00",
      end_time: "10:00"
    }));

    console.log(`Creating ${labSectionsData.length} lab sections`);
    const { data: labSections } = await this.rateLimitManager.trackAndLimit(
      "lab_sections",
      () => supabase.from("lab_sections").insert(labSectionsData).select("id, name"),
      labSectionsData.length
    );

    // Insert lab section leaders into junction table. Lab leaders are TAs (graders)
    // so their grading workload shows up on the per-grader grading-progress dashboard
    // (which only lists role='grader'). Fall back to instructors if no graders exist.
    const labLeaderPool = graders.length > 0 ? graders : instructors;
    if (labSections && labSections.length > 0) {
      const labSectionLeadersData = labSections.map((section, i) => ({
        lab_section_id: section.id,
        profile_id: labLeaderPool[i % labLeaderPool.length].private_profile_id,
        class_id: class_id
      }));
      await this.rateLimitManager.trackAndLimit(
        "lab_section_leaders",
        () => supabase.from("lab_section_leaders").insert(labSectionLeadersData).select(),
        labSectionLeadersData.length
      );
    }

    // Define tag types
    const studentTagTypes = defineTagTypes("Student", config.sectionsAndTagsConfig!.numStudentTags);
    const graderTagTypes = defineTagTypes("Grader", config.sectionsAndTagsConfig!.numGraderTags);

    console.log(`✓ Created ${classSections?.length || 0} class sections and ${labSections?.length || 0} lab sections`);

    return {
      classSections: classSections || [],
      labSections: labSections || [],
      studentTagTypes,
      graderTagTypes
    };
  }

  // Additional placeholder methods would go here...
  // Each method would contain the extracted and adapted logic from the original file

  private async assignUsersToSectionsAndTags(
    students: TestingUser[],
    graders: TestingUser[],
    classSections: Array<{ id: number; name: string }>,
    labSections: Array<{ id: number; name: string }>,
    studentTagTypes: Array<{ name: string; color: string }>,
    graderTagTypes: Array<{ name: string; color: string }>,
    class_id: number,
    creatorId: string
  ) {
    console.log("\n🎯 Assigning users to sections and tags...");

    // Helper function to assign users to sections and tags (in parallel batches)
    const assignUsersToSectionsAndTagsHelper = async (
      users: TestingUser[],
      classSections: Array<{ id: number; name: string }>,
      labSections: Array<{ id: number; name: string }>,
      tagTypes: Array<{ name: string; color: string }>,
      class_id: number,
      userType: "student" | "grader",
      creatorId: string
    ) => {
      const batchSize = this.rateLimits["user_roles"].batchSize || 100;
      const assignments = [];

      for (let i = 0; i < users.length; i += batchSize) {
        const batch = users.slice(i, i + batchSize);
        // Process this batch of users in parallel
        const batchPromises = batch.map(async (user) => {
          // Randomly assign to class section (all users get one)
          const classSection = classSections[Math.floor(Math.random() * classSections.length)];

          // Randomly assign to lab section (students only, ~80% chance)
          let labSection = null;
          if (userType === "student" && Math.random() < 0.8) {
            labSection = labSections[Math.floor(Math.random() * labSections.length)];
          }

          // Update user role with section assignments
          const { error: updateError } = await this.rateLimitManager.trackAndLimit("user_roles", () =>
            supabase
              .from("user_roles")
              .update({
                class_section_id: classSection.id,
                lab_section_id: labSection?.id || null
              })
              .eq("class_id", class_id)
              .eq("private_profile_id", user.private_profile_id)
              .select("id")
          );

          if (updateError) {
            throw new Error(`Failed to assign sections to user: ${updateError.message}`);
          }

          // Randomly assign tags (30-60% chance per tag type)
          const userTags = [];
          for (const tagType of tagTypes) {
            if (Math.random() < 0.3 + Math.random() * 0.3) {
              // 30-60% chance
              // Create a tag record for this user
              const { data: tagData, error: tagError } = await this.rateLimitManager.trackAndLimit("tags", () =>
                supabase
                  .from("tags")
                  .insert({
                    class_id: class_id,
                    name: tagType.name,
                    color: tagType.color,
                    visible: true,
                    profile_id: user.private_profile_id,
                    creator_id: creatorId
                  })
                  .select("id, name, color")
              );

              if (tagError) {
                console.warn(`Failed to create tag ${tagType.name} for user: ${tagError.message}`);
              } else if (tagData && tagData.length > 0) {
                userTags.push(tagData[0]);
              }
            }
          }

          return {
            user: user.email,
            classSection: classSection.name,
            labSection: labSection?.name || null,
            tags: userTags.map((t) => t.name)
          };
        });

        // Wait for all users in this batch to complete
        const batchResults = await Promise.all(batchPromises);
        assignments.push(...batchResults);
      }

      return assignments;
    };

    // Assign users to sections and tags in parallel
    await Promise.all([
      assignUsersToSectionsAndTagsHelper(
        students,
        classSections,
        labSections,
        studentTagTypes,
        class_id,
        "student",
        creatorId
      ),
      assignUsersToSectionsAndTagsHelper(
        graders,
        classSections,
        labSections,
        graderTagTypes,
        class_id,
        "grader",
        creatorId
      )
    ]);
    console.log(`✓ Assigned ${students.length} students and ${graders.length} graders to sections and tags`);
  }

  private async createGraderConflicts(
    graders: TestingUser[],
    students: TestingUser[],
    class_id: number,
    createdByProfileId: string
  ) {
    console.log("\n⚔️ Creating grader conflicts...");

    const conflictPatterns = [2, 3]; // Grader numbers to create conflicts for
    const conflictsToInsert: Array<{
      grader_profile_id: string;
      student_profile_id: string;
      class_id: number;
      reason: string;
      created_by_profile_id: string;
    }> = [];

    // Helper function to get the user number based on their position in the list
    function getUserNumber(user: TestingUser, userList: TestingUser[]): number {
      const index = userList.findIndex((u) => u.private_profile_id === user.private_profile_id);
      return index + 1; // Use 1-based indexing
    }

    // For each conflict pattern (grader numbers 2, 3)
    for (const graderNumber of conflictPatterns) {
      // Find the grader at this position (graderNumber - 1 because we use 1-based indexing)
      const targetGrader = graders[graderNumber - 1];

      if (!targetGrader) {
        console.warn(`⚠️ Could not find grader #${graderNumber}, skipping conflicts for this grader`);
        continue;
      }

      // Find all students whose position numbers are divisible by the grader number
      const conflictedStudents = students.filter((student, studentIndex) => {
        const studentNum = studentIndex + 1; // Use 1-based indexing
        return studentNum % graderNumber === 0;
      });

      console.log(
        `   Grader #${graderNumber} conflicts with ${conflictedStudents.length} students (position divisible by ${graderNumber})`
      );

      // Create conflict records for each conflicted student
      conflictedStudents.forEach((student) => {
        const studentNum = getUserNumber(student, students);
        conflictsToInsert.push({
          grader_profile_id: targetGrader.private_profile_id,
          student_profile_id: student.private_profile_id,
          class_id: class_id,
          reason: `Automated conflict: Grader #${graderNumber} conflicts with Student #${studentNum} (${studentNum} is divisible by ${graderNumber})`,
          created_by_profile_id: createdByProfileId
        });
      });
    }

    if (conflictsToInsert.length === 0) {
      console.log("   No conflicts to insert");
      return;
    }

    // Batch insert all conflicts
    const CONFLICT_BATCH_SIZE = 100;
    const conflictChunks = chunkArray(conflictsToInsert, CONFLICT_BATCH_SIZE);

    console.log(`   Inserting ${conflictsToInsert.length} grader conflicts in ${conflictChunks.length} batches...`);

    await Promise.all(
      conflictChunks.map(async (chunk, index) => {
        const { error: conflictError } = await this.rateLimitManager.trackAndLimit(
          "grading_conflicts",
          () => supabase.from("grading_conflicts").insert(chunk).select("id"),
          chunk.length
        );

        if (conflictError) {
          throw new Error(`Failed to insert grader conflicts (batch ${index + 1}): ${conflictError.message}`);
        }
      })
    );

    console.log(`✓ Created ${conflictsToInsert.length} grader conflicts`);

    // Log summary of conflicts created
    const conflictSummary = conflictPatterns
      .map((graderNum) => {
        const conflicts = conflictsToInsert.filter((c) => c.reason.includes(`Grader #${graderNum}`));
        return `Grader #${graderNum}: ${conflicts.length} conflicts`;
      })
      .join(", ");

    console.log(`   Summary: ${conflictSummary}`);
  }

  protected async createDiscussionThreads(
    config: DiscussionConfig,
    class_id: number,
    students: TestingUser[],
    instructors: TestingUser[],
    graders: TestingUser[]
  ) {
    console.log(`\n💬 Creating discussion threads...`);
    console.log(`   Posts per topic: ${config.postsPerTopic}`);
    console.log(`   Max replies per post: ${config.maxRepliesPerPost}`);

    // Get the discussion topics for this class (auto-created by triggers)
    const { data: discussionTopics, error: topicsError } = await supabase
      .from("discussion_topics")
      .select("*")
      .eq("class_id", class_id)
      .order("ordinal");

    if (topicsError) {
      console.error("Error fetching discussion topics:", topicsError);
      throw topicsError;
    }

    if (!discussionTopics || discussionTopics.length === 0) {
      console.log("No discussion topics found - they should be auto-created by triggers");
      return;
    }

    console.log(
      `Found ${discussionTopics.length} discussion topics: ${discussionTopics.map((t) => t.topic).join(", ")}`
    );

    // All users who can post (students, instructors, graders)
    const allUsers = [...students, ...instructors, ...graders];

    // Question subjects for different topics
    const topicSubjects = {
      Assignments: [
        "Homework 1 clarification needed",
        "Project submission format?",
        "Due date extension request",
        "Grading rubric question",
        "Partner work allowed?",
        "Late submission policy",
        "Assignment requirements unclear",
        "Help with problem 3",
        "Resubmission allowed?",
        "Group work guidelines"
      ],
      Logistics: [
        "Office hours schedule",
        "Exam dates confirmed?",
        "Class cancelled today?",
        "Final exam format",
        "Missing lecture notes",
        "Room change notification",
        "Midterm review session",
        "Course syllabus update",
        "Grade distribution",
        "Contact TA question"
      ],
      Readings: [
        "Chapter 5 discussion",
        "Required vs optional readings",
        "Paper analysis help",
        "Research methodology question",
        "Citation format clarification",
        "Additional resources?",
        "Textbook alternatives",
        "Reading comprehension check",
        "Key concepts summary",
        "Follow-up questions"
      ],
      Memes: [
        "When you finally understand recursion",
        "Debugging at 3am be like...",
        "That feeling when code compiles",
        "Coffee addiction level: programmer",
        "Stack overflow saves the day again",
        "When the semester starts vs ends",
        "Professor vs student expectations",
        "Group project dynamics",
        "Finals week survival guide",
        "Coding bootcamp vs reality"
      ]
    };

    // Bodies for different types of posts
    const questionBodies = [
      "Can someone help me understand this concept? I've been struggling with it for hours.",
      "I'm not sure I understand the requirements correctly. Could someone clarify?",
      "Has anyone else encountered this issue? Looking for advice.",
      "What's the best approach for solving this type of problem?",
      "Can someone point me to relevant resources on this topic?",
      "I'm getting confused by the instructions. Any help would be appreciated.",
      "Quick question about the implementation details...",
      "Not sure if my understanding is correct. Can someone verify?",
      "Looking for study group partners for this topic.",
      "What are the common pitfalls to avoid here?"
    ];

    const replyBodies = [
      "Thanks for asking this! I had the same question.",
      "Great point! I hadn't considered that perspective.",
      "Here's what worked for me in a similar situation...",
      "I think the key is to focus on the fundamentals first.",
      "Actually, I believe there might be another way to approach this.",
      "This helped clarify things for me too!",
      "Good catch - that's an important detail to remember.",
      "I found this resource helpful: [example link]",
      "Building on what others have said...",
      "That makes perfect sense now, thank you!",
      "I had a similar issue and solved it by...",
      "Totally agree with the previous responses.",
      "Just to add to this discussion...",
      "This is exactly what I needed to know!",
      "Another thing to consider is..."
    ];

    // Track created threads for replies
    const createdThreads: Array<{ id: number; topic_id: number; is_question: boolean }> = [];

    // Collect all root threads to insert in batches
    const threadsToInsert: Array<{
      author: string;
      subject: string;
      body: string;
      class_id: number;
      topic_id: number;
      is_question: boolean;
      instructors_only: boolean;
      draft: boolean;
      root_class_id: number;
    }> = [];

    const threadMetadata: Array<{ topic_id: number; is_question: boolean }> = [];

    // Prepare all root posts for each topic
    for (const topic of discussionTopics) {
      const subjectsForTopic = topicSubjects[topic.topic as keyof typeof topicSubjects] || ["General discussion"];

      for (let i = 0; i < config.postsPerTopic; i++) {
        const user = faker.helpers.arrayElement(allUsers);
        const isAnonymous = faker.datatype.boolean(0.3); // 30% chance of anonymous posting
        const isQuestion = faker.datatype.boolean(0.6); // 60% chance of being a question
        const authorId = isAnonymous ? user.public_profile_id : user.private_profile_id;

        const subject = faker.helpers.arrayElement(subjectsForTopic);
        const body = isQuestion
          ? faker.helpers.arrayElement(questionBodies)
          : faker.lorem.paragraphs(faker.number.int({ min: 2, max: 10 }));

        threadsToInsert.push({
          author: authorId,
          subject,
          body,
          class_id,
          topic_id: topic.id,
          is_question: isQuestion,
          instructors_only: false,
          draft: false,
          root_class_id: class_id // Set for root threads
        });

        threadMetadata.push({
          topic_id: topic.id,
          is_question: isQuestion
        });
      }
    }

    // Insert threads in batches (in parallel)
    const threadBatchSize = this.rateLimitManager.batchSizes.discussion_threads;
    const totalBatches = Math.ceil(threadsToInsert.length / threadBatchSize);
    console.log(
      `Inserting ${threadsToInsert.length} root discussion threads in ${totalBatches} parallel batches of ${threadBatchSize}...`
    );

    // Create all batch operations as promises
    const batchPromises: Promise<{
      threads: Array<{ id: number }> | null;
      metadata: Array<{ topic_id: number; is_question: boolean }>;
      batchNumber: number;
    }>[] = [];

    for (let i = 0; i < threadsToInsert.length; i += threadBatchSize) {
      const batch = threadsToInsert.slice(i, i + threadBatchSize);
      const metadataBatch = threadMetadata.slice(i, i + threadBatchSize);
      const batchNumber = Math.floor(i / threadBatchSize) + 1;

      console.log(`   Preparing batch ${batchNumber}/${totalBatches}: ${batch.length} threads`);

      const batchPromise = this.rateLimitManager
        .trackAndLimit(
          "discussion_threads",
          () => supabase.from("discussion_threads").insert(batch).select("id"),
          batch.length
        )
        .then(({ data: threads, error: threadError }) => {
          if (threadError) {
            console.error(`Error creating discussion thread batch ${batchNumber}:`, threadError);
            throw new Error(`Failed to create discussion thread batch ${batchNumber}: ${threadError.message}`);
          }
          return { threads, metadata: metadataBatch, batchNumber };
        });

      batchPromises.push(batchPromise);
    }

    // Execute all batches in parallel and collect results
    console.log(`Executing ${batchPromises.length} batches in parallel...`);
    const batchResults = await Promise.all(batchPromises);

    // Process results in order to maintain consistent thread ordering
    batchResults
      .sort((a, b) => a.batchNumber - b.batchNumber)
      .forEach(({ threads, metadata }) => {
        if (threads) {
          threads.forEach((thread, index) => {
            createdThreads.push({
              id: thread.id,
              topic_id: metadata[index].topic_id,
              is_question: metadata[index].is_question
            });
          });
        }
      });

    console.log(`✓ Created ${createdThreads.length} root discussion threads`);

    // Create replies to the root posts in batches
    const repliesToInsert: Array<{
      author: string;
      subject: string;
      body: string;
      class_id: number;
      topic_id: number;
      parent: number;
      root: number;
      is_question: boolean;
      instructors_only: boolean;
      draft: boolean;
    }> = [];
    const potentialAnswers: Array<{ rootThreadId: number; replyIndex: number }> = [];

    // First, collect all replies that need to be inserted
    for (const rootThread of createdThreads) {
      const numReplies = faker.number.int({ min: 1, max: config.maxRepliesPerPost });

      for (let i = 0; i < numReplies; i++) {
        const user = faker.helpers.arrayElement(allUsers);
        const isAnonymous = faker.datatype.boolean(0.25); // 25% chance of anonymous replies
        const authorId = isAnonymous ? user.public_profile_id : user.private_profile_id;

        const body = faker.helpers.arrayElement(replyBodies);

        repliesToInsert.push({
          author: authorId,
          subject: "Re: Discussion Reply",
          body,
          class_id,
          topic_id: rootThread.topic_id,
          parent: rootThread.id,
          root: rootThread.id,
          is_question: false, // Replies are typically not questions
          instructors_only: false,
          draft: false
          // root_class_id stays null for non-root threads
        });

        // Track which replies could potentially become answers (30% chance for questions)
        if (rootThread.is_question && faker.datatype.boolean(0.3)) {
          potentialAnswers.push({
            rootThreadId: rootThread.id,
            replyIndex: repliesToInsert.length - 1 // Index of the reply we just added
          });
        }
      }
    }

    // Insert replies in batches (in parallel)
    const insertedReplies: Array<{ id: number }> = [];
    const replyBatchSize = this.rateLimitManager.batchSizes.discussion_threads;
    const totalReplyBatches = Math.ceil(repliesToInsert.length / replyBatchSize);
    console.log(
      `Inserting ${repliesToInsert.length} replies in ${totalReplyBatches} parallel batches of ${replyBatchSize}...`
    );

    // Create all batch operations as promises
    const replyBatchPromises: Promise<{ replies: Array<{ id: number }> | null; batchNumber: number }>[] = [];

    for (let i = 0; i < repliesToInsert.length; i += replyBatchSize) {
      const batch = repliesToInsert.slice(i, i + replyBatchSize);
      const batchNumber = Math.floor(i / replyBatchSize) + 1;

      const batchPromise = this.rateLimitManager
        .trackAndLimit(
          "discussion_threads",
          () => supabase.from("discussion_threads").insert(batch).select("id"),
          batch.length
        )
        .then(({ data: batchReplies, error: batchError }) => {
          if (batchError) {
            console.error(`Error inserting batch ${batchNumber}/${totalReplyBatches}:`, batchError);
            throw new Error(`Failed to insert batch ${batchNumber}: ${batchError.message}`);
          }
          return { replies: batchReplies, batchNumber };
        });

      replyBatchPromises.push(batchPromise);
    }

    // Execute all batches in parallel and collect results
    console.log(`Executing ${replyBatchPromises.length} reply batches in parallel...`);
    const replyBatchResults = await Promise.all(replyBatchPromises);

    // Process results in order to maintain consistent reply ordering
    replyBatchResults
      .sort((a, b) => a.batchNumber - b.batchNumber)
      .forEach(({ replies }) => {
        if (replies) {
          insertedReplies.push(...replies);
        }
      });

    // Mark some replies as answers for question threads
    for (const { rootThreadId, replyIndex } of potentialAnswers) {
      if (replyIndex < insertedReplies.length) {
        const replyId = insertedReplies[replyIndex].id;
        await supabase.from("discussion_threads").update({ answer: replyId }).eq("id", rootThreadId);
      }
    }

    const totalReplies = insertedReplies.length;

    console.log(`✓ Created ${totalReplies} replies to discussion threads`);
    console.log(`✓ Discussion threads seeding completed`);
  }

  /**
   * Demo-mode discussion seeding: drives from LLM-authored fixtures rather
   * than the hardcoded topicSubjects / questionBodies arrays. Topics are
   * matched by name (for general topics) or assignment slug (for
   * per-assignment topics). Posts whose topic can't be matched fall back to
   * the first general topic with a warning.
   */
  protected async createDiscussionsFromFixtures(
    threads: DiscussionThreadFixture[],
    privatePosts: PrivatePostFixture[],
    class_id: number,
    students: TestingUser[],
    instructors: TestingUser[],
    graders: TestingUser[]
  ) {
    console.log(
      `\n💬 Demo: seeding ${threads.length} discussion threads + ${privatePosts.length} private posts from fixtures…`
    );

    const { data: discussionTopics, error: topicsError } = await supabase
      .from("discussion_topics")
      .select("id, topic, assignment_id, assignments(slug)")
      .eq("class_id", class_id)
      .order("ordinal");

    if (topicsError) throw new Error(`Failed to load discussion topics: ${topicsError.message}`);
    if (!discussionTopics || discussionTopics.length === 0) {
      console.warn("⚠ No discussion topics exist for demo fixtures; skipping.");
      return;
    }

    // Build name→topic_id lookup. Match by slug for per-assignment topics
    // (so fixtures can use the canned assignment slug), and by topic name
    // for general topics.
    const topicByKey = new Map<string, number>();
    for (const t of discussionTopics) {
      topicByKey.set(t.topic.toLowerCase(), t.id);
      // Per-assignment topics also indexed by their slug.
      const linkedAssignment = (t as unknown as { assignments?: { slug?: string } | null }).assignments;
      if (linkedAssignment?.slug) {
        topicByKey.set(linkedAssignment.slug.toLowerCase(), t.id);
      }
    }

    const fallbackTopicId = discussionTopics[0].id;
    const resolveTopic = (key: string): number => topicByKey.get(key.toLowerCase()) ?? fallbackTopicId;

    const studentInstructorPool = [...students, ...instructors, ...graders];
    const staffPool = [...instructors, ...graders];

    if (studentInstructorPool.length === 0) {
      console.warn("⚠ No users to author discussion posts; skipping.");
      return;
    }

    const pickAuthor = (pool: TestingUser[]) => pool[Math.floor(Math.random() * pool.length)];

    type RootInsert = {
      author: string;
      subject: string;
      body: string;
      class_id: number;
      topic_id: number;
      is_question: boolean;
      instructors_only: boolean;
      draft: boolean;
      root_class_id: number;
    };
    type ReplyInsert = Omit<RootInsert, "root_class_id"> & { parent: number; root: number };

    const rootInserts: RootInsert[] = [];
    type ThreadPlan = {
      isPrivate: boolean;
      replies: Array<{ body: string; authorId: string; isAnswer: boolean; instructorsOnly: boolean }>;
    };
    const plans: ThreadPlan[] = [];

    // Public + private threads share a code path; private posts are flagged
    // instructors_only=true at the root and on every reply. Both sides are
    // normalized to DiscussionThreadFixture so the loop below can be typed.
    const publicRoots: Array<{ isPrivate: false; thread: DiscussionThreadFixture }> = threads.map((t) => ({
      isPrivate: false,
      thread: t
    }));
    const privateRoots: Array<{ isPrivate: true; thread: DiscussionThreadFixture }> = privatePosts.map((p) => ({
      isPrivate: true,
      thread: {
        topic: p.topic,
        subject: p.subject,
        body: p.body,
        isQuestion: false,
        anonymous: false,
        replies: p.replies.map((r) => ({
          body: r.body,
          isInstructorReply: true,
          anonymous: false
        }))
      }
    }));
    const allRoots: Array<{ isPrivate: boolean; thread: DiscussionThreadFixture }> = [...publicRoots, ...privateRoots];

    for (const { isPrivate, thread } of allRoots) {
      const topicId = resolveTopic(thread.topic);
      const authorPool = isPrivate ? staffPool : studentInstructorPool;
      if (authorPool.length === 0) continue;
      const author = pickAuthor(authorPool);
      const authorId = thread.anonymous ? author.public_profile_id : author.private_profile_id;

      rootInserts.push({
        author: authorId,
        subject: thread.subject,
        body: thread.body,
        class_id,
        topic_id: topicId,
        is_question: thread.isQuestion,
        instructors_only: isPrivate,
        draft: false,
        root_class_id: class_id
      });

      const replyPlan: ThreadPlan["replies"] = thread.replies.map((r) => {
        const replyPool = r.isInstructorReply ? staffPool : studentInstructorPool;
        const replyAuthor = pickAuthor(replyPool.length > 0 ? replyPool : studentInstructorPool);
        const replyAuthorId = r.anonymous ? replyAuthor.public_profile_id : replyAuthor.private_profile_id;
        return {
          body: r.body,
          authorId: replyAuthorId,
          isAnswer: !!r.isAnswer && thread.isQuestion,
          instructorsOnly: isPrivate
        };
      });

      plans.push({ isPrivate, replies: replyPlan });
    }

    if (rootInserts.length === 0) {
      console.log("   No fixture root threads to insert.");
      return;
    }

    // Insert root threads in batches to respect the discussion_threads rate limit.
    const batchSize = this.rateLimitManager.batchSizes.discussion_threads;
    const rootIds: number[] = [];
    for (let i = 0; i < rootInserts.length; i += batchSize) {
      const slice = rootInserts.slice(i, i + batchSize);
      const { data, error } = await this.rateLimitManager.trackAndLimit(
        "discussion_threads",
        () => supabase.from("discussion_threads").insert(slice).select("id"),
        slice.length
      );
      if (error || !data) throw new Error(`Failed to insert demo discussion roots: ${error?.message}`);
      rootIds.push(...data.map((d) => d.id));
    }

    console.log(`   ✓ Inserted ${rootIds.length} root threads from fixtures`);

    // Build reply inserts now that we have root ids.
    const replyInserts: Array<ReplyInsert & { _rootIndex: number; _isAnswer: boolean }> = [];
    plans.forEach((plan, i) => {
      const rootId = rootIds[i];
      const topicId = rootInserts[i].topic_id;
      for (const r of plan.replies) {
        replyInserts.push({
          _rootIndex: i,
          _isAnswer: r.isAnswer,
          author: r.authorId,
          subject: "Re: " + rootInserts[i].subject,
          body: r.body,
          class_id,
          topic_id: topicId,
          parent: rootId,
          root: rootId,
          is_question: false,
          instructors_only: r.instructorsOnly,
          draft: false
        });
      }
    });

    if (replyInserts.length === 0) {
      console.log("   No fixture replies to insert.");
      return;
    }

    const insertedReplyIds: number[] = [];
    const answerMap: Array<{ rootThreadId: number; replyId: number }> = [];
    for (let i = 0; i < replyInserts.length; i += batchSize) {
      const slice = replyInserts.slice(i, i + batchSize);
      // strip the bookkeeping fields before inserting
      const payload = slice.map(({ _rootIndex: _r, _isAnswer: _a, ...rest }) => rest);
      const { data, error } = await this.rateLimitManager.trackAndLimit(
        "discussion_threads",
        () => supabase.from("discussion_threads").insert(payload).select("id"),
        payload.length
      );
      if (error || !data) throw new Error(`Failed to insert demo discussion replies: ${error?.message}`);
      data.forEach((row, idx) => {
        const meta = slice[idx];
        insertedReplyIds.push(row.id);
        if (meta._isAnswer) {
          answerMap.push({ rootThreadId: rootIds[meta._rootIndex], replyId: row.id });
        }
      });
    }

    console.log(
      `   ✓ Inserted ${insertedReplyIds.length} replies from fixtures (${answerMap.length} accepted answers)`
    );

    // Mark accepted answers.
    for (const { rootThreadId, replyId } of answerMap) {
      await supabase.from("discussion_threads").update({ answer: replyId }).eq("id", rootThreadId);
    }
  }

  protected async createAdditionalDiscussionTopics(
    numTopics: number,
    class_id: number,
    startingOrdinal: number
  ): Promise<void> {
    if (numTopics <= 0) {
      return;
    }

    console.log(`\n💬 Creating ${numTopics} additional discussion topics...`);

    const topicColors = ["red", "orange", "yellow", "green", "teal", "blue", "cyan", "purple", "pink", "gray"];
    const topicDescriptions: Record<string, string> = {
      Assignments: "Questions and notes about assignments.",
      Logistics: "Anything else about the class",
      Readings: "Follow-ups and discussion of assigned and optional readings",
      Memes: "#random",
      "Study Groups": "Find study partners and organize study sessions",
      "Office Hours": "Questions and discussions about office hours",
      "Exam Prep": "Share study strategies and exam preparation tips",
      "Course Materials": "Discussion about textbooks, slides, and other course materials",
      "Career Advice": "Career guidance and professional development discussions",
      "Tech Stack": "Discussions about technologies and tools used in the course",
      "Best Practices": "Share and discuss coding best practices",
      "Debugging Tips": "Tips and tricks for debugging code",
      "Resource Sharing": "Share useful resources, tutorials, and learning materials",
      "Project Ideas": "Brainstorm and discuss project ideas",
      "Code Reviews": "Request and provide code review feedback",
      "Algorithms & Data Structures": "Deep dive into algorithms and data structures",
      "Industry Trends": "Discuss current trends and developments in the industry",
      "Interview Prep": "Share interview experiences and preparation strategies",
      "Open Source": "Discuss open source contributions and projects",
      "Side Projects": "Share and discuss personal side projects",
      "Learning Resources": "Recommend and discuss learning resources",
      "Q&A": "General questions and answers",
      Announcements: "Important announcements and updates",
      "General Discussion": "General class-related discussions"
    };

    let currentOrdinal = startingOrdinal;
    let createdCount = 0;

    for (let i = 0; i < numTopics; i++) {
      const topicIndex = i % GENERAL_DISCUSSION_TOPICS.length;
      const topicName = GENERAL_DISCUSSION_TOPICS[topicIndex];
      const topicDescription = topicDescriptions[topicName] || `Discussion about ${topicName}`;
      const topicColor = topicColors[currentOrdinal % topicColors.length];

      // If we're looping, add a number suffix to make topics unique
      const displayName =
        i >= GENERAL_DISCUSSION_TOPICS.length
          ? `${topicName} ${Math.floor(i / GENERAL_DISCUSSION_TOPICS.length) + 1}`
          : topicName;

      const { error: topicError } = await supabase.from("discussion_topics").insert({
        class_id: class_id,
        topic: displayName,
        description: topicDescription,
        color: topicColor,
        assignment_id: null, // These are general topics, not assignment-specific
        ordinal: currentOrdinal,
        default_follow: false
      });

      if (topicError) {
        console.warn(`⚠ Failed to create discussion topic "${displayName}": ${topicError.message}`);
      } else {
        createdCount++;
        currentOrdinal++;
      }
    }

    console.log(`✓ Created ${createdCount} additional discussion topics`);
  }

  private async createAssignments(
    config: SeedingConfiguration,
    class_id: number,
    students: TestingUser[],
    graders: TestingUser[] = []
  ): Promise<{
    assignments: Array<{
      id: number;
      title: string;
      due_date: string;
      groups?: Array<{ id: number; name: string; memberCount: number; members: string[] }>;
    }>;
    nextOrdinal: number;
  }> {
    const assignments: Array<{
      id: number;
      title: string;
      due_date: string;
      groups?: Array<{ id: number; name: string; memberCount: number; members: string[] }>;
    }> = [];

    // Calculate time distribution
    const timeRange = config.lastAssignmentDate.getTime() - config.firstAssignmentDate.getTime();
    const timeStep = timeRange / (config.numAssignments - 1);

    // Calculate group size for group assignments
    const groupSize = config.groupAssignmentConfig?.groupSize ?? calculateGroupSize(students.length);

    // Get the maximum ordinal from existing discussion topics to determine starting ordinal
    const { data: existingTopics, error: topicsError } = await supabase
      .from("discussion_topics")
      .select("ordinal")
      .eq("class_id", class_id)
      .order("ordinal", { ascending: false })
      .limit(1);

    let nextOrdinal = 1;
    if (!topicsError && existingTopics && existingTopics.length > 0) {
      nextOrdinal = existingTopics[0].ordinal + 1;
    }

    // Track assignment indices
    let labAssignmentIdx = 1;
    let assignmentIdx = 1;
    let labsCreated = 0;
    let regularAssignmentsCreated = 0;

    console.log(
      `   Creating ${config.numAssignments} assignments over ${Math.ceil(timeRange / (1000 * 60 * 60 * 24))} days`
    );
    console.log(`   Lab assignments: ${config.labAssignmentConfig!.numLabAssignments}`);
    console.log(`   Group assignments: ${config.groupAssignmentConfig!.numGroupAssignments}`);
    console.log(`   Lab group assignments: ${config.groupAssignmentConfig!.numLabGroupAssignments}`);

    // Form groups once and reuse across all group assignments when configured
    let sharedGroupMembership: string[][] | null = null;
    if (config.groupAssignmentConfig?.reuseGroupsAcrossAssignments) {
      sharedGroupMembership = this.formGroupMembership(students, groupSize);
      console.log(`   Formed ${sharedGroupMembership.length} shared groups (reused across assignments)`);
    } else if (config.perAssignmentRepos && students.length > 0) {
      // Demo mode: the fleet is small (typically ripley/orion/paws). For any
      // canned group assignment, put every enrolled real-fleet student in the
      // SAME group so the visiting instructor sees them collaborating.
      sharedGroupMembership = [students.map((s) => s.private_profile_id)];
      console.log(`   Demo mode: single shared group of ${students.length} students for any group assignment`);
    }

    // Demo mode: anchor demo dates to "now - 8 weeks" so weeksFromStart=1 lands
    // recently in the past (i.e. the demo class looks alive without due dates
    // far in the future for the visiting instructor).
    const demoStartDate = config.perAssignmentRepos
      ? addDays(new Date(), -7 * Math.max(...config.perAssignmentRepos.map((a) => a.weeksFromStart), 1))
      : null;

    for (let i = 0; i < config.numAssignments; i++) {
      const canned = config.perAssignmentRepos?.[i];

      let assignmentDate: Date;
      if (canned && demoStartDate) {
        assignmentDate = addDays(demoStartDate, 7 * canned.weeksFromStart);
      } else {
        assignmentDate = new Date(config.firstAssignmentDate.getTime() + timeStep * i);
      }

      // Determine assignment type
      let isLabAssignment: boolean;
      if (canned) {
        isLabAssignment = canned.isLab;
        if (isLabAssignment) labsCreated++;
        else regularAssignmentsCreated++;
      } else {
        const shouldCreateLab = i % 2 === 0;
        const canCreateLab = labsCreated < config.labAssignmentConfig!.numLabAssignments;
        const canCreateRegularAssignment =
          regularAssignmentsCreated < config.numAssignments - config.labAssignmentConfig!.numLabAssignments;

        if (shouldCreateLab && canCreateLab) {
          isLabAssignment = true;
          labsCreated++;
        } else if (!shouldCreateLab && canCreateRegularAssignment) {
          isLabAssignment = false;
          regularAssignmentsCreated++;
        } else if (canCreateLab) {
          isLabAssignment = true;
          labsCreated++;
        } else {
          isLabAssignment = false;
          regularAssignmentsCreated++;
        }
      }

      // Canned assignments carry their own group_config (mirrored from the source
      // class). Test-mode (non-canned) assignments fall back to the numeric
      // group/lab-group quotas in groupAssignmentConfig.
      //
      // We treat "both" like "groups" here only for the purpose of *creating
      // assignment groups* (a "both" assignment still needs groups to exist). The
      // stored group_config below is preserved as "both" via `canned?.groupConfig`.
      // NOTE: createSubmissions does not yet generate mixed individual+group
      // submissions for "both"; this is unreachable today (no canned assignment
      // uses "both", and the demo path skips submission generation entirely via
      // withSkipSubmissions). Revisit createSubmissions if a "both" canned
      // assignment is ever added.
      const cannedIsGroup = canned?.groupConfig === "groups" || canned?.groupConfig === "both";
      const isGroupAssignment = canned ? cannedIsGroup : i < config.groupAssignmentConfig!.numGroupAssignments;
      const isLabGroupAssignment = canned
        ? cannedIsGroup && isLabAssignment
        : isLabAssignment && i < config.groupAssignmentConfig!.numLabGroupAssignments;

      const groupConfig: "individual" | "groups" | "both" =
        canned?.groupConfig ?? (isGroupAssignment || isLabGroupAssignment ? "groups" : "individual");

      const name = canned ? canned.title : isLabAssignment ? `Lab ${labAssignmentIdx}` : `Assignment ${assignmentIdx}`;
      if (!canned) {
        if (isLabAssignment) {
          labAssignmentIdx++;
        } else {
          assignmentIdx++;
        }
      }

      // Create self review setting first
      const { data: selfReviewSettingData, error: selfReviewSettingError } = await supabase
        .from("assignment_self_review_settings")
        .insert({
          class_id: class_id,
          enabled: true,
          deadline_offset: 2,
          allow_early: true
        })
        .select("id")
        .single();

      if (selfReviewSettingError) {
        throw new Error(`Failed to create self review setting: ${selfReviewSettingError.message}`);
      }

      const title = canned ? name : name + (groupConfig !== "individual" ? " (Group)" : "");
      const ourAssignmentIdx = isLabAssignment ? labAssignmentIdx - 1 : assignmentIdx - 1;
      const slug = canned
        ? canned.slug
        : isLabAssignment
          ? `lab-${ourAssignmentIdx}`
          : `assignment-${ourAssignmentIdx}`;
      const templateRepo = canned ? canned.handoutRepo : TEST_HANDOUT_REPO;
      const totalPoints = canned ? canned.points : 100;
      const autograderPoints = canned ? canned.autograderPoints : 20;

      // Create assignment
      const { data: insertedAssignmentData, error: assignmentError } = await this.rateLimitManager.trackAndLimit(
        "assignments",
        () =>
          supabase
            .from("assignments")
            .insert({
              title: title,
              description: canned
                ? `Canned demo assignment: ${title}`
                : "This is an enhanced test assignment with diverse rubric structure",
              // When futureReleaseDate is set, push due_date well past release_date
              // so end-to-end submissions made through the platform's webhook flow
              // after Phase B don't get rejected as late. Default (test) path keeps
              // the spread-out canned dates.
              due_date: (config.futureReleaseDate ? addDays(new Date(), 60) : assignmentDate).toISOString(),
              minutes_due_after_lab: isLabAssignment ? config.labAssignmentConfig!.minutesDueAfterLab : undefined,
              template_repo: templateRepo,
              autograder_points: autograderPoints,
              total_points: totalPoints,
              max_late_tokens: 10,
              // When the orchestrator wants to gate per-student repo creation behind
              // the check_assignment_for_repo_creation trigger, write release_date in
              // the future. The orchestrator flips it back to the past once handout +
              // solution repos exist.
              release_date: (config.futureReleaseDate
                ? addDays(new Date(), 30)
                : addDays(new Date(), -1)
              ).toISOString(),
              class_id: class_id,
              // The seeder creates (or skips) repositories itself -- the demo orchestrator calls the
              // assignment-create-*-repo functions synchronously -- so opt out of the server-side
              // setup the insert would otherwise queue, which would race those calls.
              skip_repo_setup: true,
              slug,
              group_config: groupConfig,
              allow_not_graded_submissions: false,
              self_review_setting_id: selfReviewSettingData.id,
              max_group_size: 6,
              // Demo path only: reject empty / no-op submissions so the platform's
              // autograder-create-submission gate filters out pushes that match the
              // handout exactly. Keeps the Phase D count poll accurate (one row per
              // real student push, not one per platform-emitted scaffolding push).
              ...(config.futureReleaseDate ? { permit_empty_submissions: false } : {}),
              // When futureReleaseDate, the group-formation deadline also has to land
              // before due_date (still future) so groups stay editable in the demo UI.
              group_formation_deadline: (config.futureReleaseDate
                ? addDays(new Date(), 45)
                : addDays(new Date(), -1)
              ).toISOString()
            })
            .select("id")
      );
      //If we have a LOT of students, just wait extra... gradebook columns are a lot of work!
      if (students.length > 500) {
        await new Promise((resolve) => setTimeout(resolve, 10000));
      }

      if (assignmentError) {
        throw new Error(`Failed to create assignment: ${assignmentError.message}`);
      }

      const { data: assignmentData, error: assignmentDataError } = await supabase
        .from("assignments")
        .select("*")
        .eq("id", insertedAssignmentData[0].id)
        .single();

      if (assignmentDataError || !assignmentData) {
        throw new Error(`Failed to fetch assignment data: ${assignmentDataError?.message || "No data returned"}`);
      }

      // Update autograder config
      await supabase
        .from("autograder")
        .update({
          grader_repo: canned ? canned.solutionRepo : "pawtograder-playground/test-e2e-java-solution",
          grader_commit_sha: canned
            ? canned.graderCommitSha
            : "76ece6af6a251346596fcc71181a86599faf0fe3be0f85c532ff20c2f0939177",
          config: { submissionFiles: { files: ["**/*.java", "**/*.py", "**/*.arr", "**/*.ts"], testFiles: [] } }
        })
        .eq("id", assignmentData.id);

      // Create rubric structure. When this assignment is canned and points at a
      // sourceAssignmentId, copy the real hand-grading rubric tree from there
      // instead of generating a random one. The seeder later grades against the
      // copied rubric, so this must happen before gradeSubmissions.
      if (this.config.sourceClassId && canned?.sourceAssignmentId) {
        const { copyAllRubricsForAssignment } = await import("@/scripts/demo/copyRubrics");
        await copyAllRubricsForAssignment(supabase, this.config.sourceClassId, canned.sourceAssignmentId, {
          id: assignmentData.id,
          class_id: assignmentData.class_id,
          grading_rubric_id: assignmentData.grading_rubric_id,
          self_review_rubric_id: assignmentData.self_review_rubric_id,
          meta_grading_rubric_id: assignmentData.meta_grading_rubric_id
        });
      } else {
        await this.createRubricForAssignment(assignmentData, config.rubricConfig!);
      }

      // Create assignment groups for group assignments
      let groups: Array<{ id: number; name: string; memberCount: number; members: string[] }> = [];
      if (isGroupAssignment || isLabGroupAssignment) {
        if (sharedGroupMembership) {
          groups = await this.createAssignmentGroupsFromMembership(
            assignmentData.id,
            class_id,
            sharedGroupMembership,
            graders
          );
        } else {
          groups = await this.createAssignmentGroups(assignmentData.id, class_id, students, groupSize, graders);
        }
      }

      const assignmentResult = {
        id: assignmentData.id,
        title: assignmentData.title,
        due_date: assignmentData.due_date,
        groups: groups.length > 0 ? groups : undefined
      };

      assignments.push(assignmentResult);

      // Create a discussion topic for this assignment
      const topicName = `${title} Discussion`;
      const topicDescription = `Questions and discussions about ${title}`;
      const topicColors = ["red", "orange", "yellow", "green", "teal", "blue", "cyan", "purple", "pink", "gray"];
      const topicColor = topicColors[(nextOrdinal - 1) % topicColors.length];

      const { error: topicError } = await supabase.from("discussion_topics").insert({
        class_id: class_id,
        topic: topicName,
        description: topicDescription,
        color: topicColor,
        assignment_id: assignmentData.id,
        ordinal: nextOrdinal,
        default_follow: false
      });

      if (topicError) {
        console.warn(`⚠ Failed to create discussion topic for ${title}: ${topicError.message}`);
      } else {
        nextOrdinal++;
      }

      console.log(`✓ Created ${title}${groups.length > 0 ? ` with ${groups.length} groups` : ""}`);
    }

    console.log(`✓ Created ${assignments.length} assignments total`);
    return { assignments, nextOrdinal };
  }

  protected async createSubmissions(
    assignments: Array<{
      id: number;
      title: string;
      due_date: string;
      groups?: Array<{ id: number; name: string; memberCount: number; members: string[] }>;
    }>,
    students: TestingUser[],
    class_id: number
  ): Promise<
    Array<{
      submission_id: number;
      assignment: { id: number; due_date: string };
      student?: TestingUser;
      group?: { id: number; name: string; memberCount: number; members: string[] };
      repository_id?: number;
    }>
  > {
    console.log("\n📝 Creating submissions...");

    const now = new Date();
    const submissionsToCreate: Array<{
      assignment: {
        id: number;
        due_date: string;
        title: string;
        groups?: Array<{ id: number; name: string; memberCount: number; members: string[] }>;
      };
      student?: TestingUser;
      group?: { id: number; name: string; memberCount: number; members: string[] };
      isRecentlyDue: boolean;
    }> = [];

    // Generate submissions for each assignment
    assignments.forEach((assignment) => {
      const isRecentlyDue = new Date(assignment.due_date) < now;

      if (assignment.groups && assignment.groups.length > 0) {
        // Group assignment - every group submits (1-3 submissions per assignment)
        assignment.groups.forEach((group) => {
          if (Math.random() < 1.0) {
            const numSubmissions = Math.floor(Math.random() * 3) + 1; // 1-3 submissions
            for (let i = 0; i < numSubmissions; i++) {
              submissionsToCreate.push({
                assignment: { ...assignment },
                group,
                isRecentlyDue
              });
            }
          }
        });
      } else {
        // Individual assignment - every student submits, with 1-4 submissions per student
        students.forEach((student) => {
          if (Math.random() < 1.0) {
            const numSubmissions = Math.floor(Math.random() * 4) + 1; // 1-4 submissions per student
            for (let i = 0; i < numSubmissions; i++) {
              submissionsToCreate.push({
                assignment: { ...assignment },
                student,
                isRecentlyDue
              });
            }
          }
        });
      }
    });

    console.log(`   Prepared ${submissionsToCreate.length} submissions for batch creation`);

    // Batch create all submissions
    const createdSubmissions = await this.batchCreateSubmissions(submissionsToCreate, class_id);
    console.log(`✓ Created ${createdSubmissions.length} submissions`);

    return createdSubmissions;
  }

  protected async createWorkflowEvents(submissionData: Array<SubmissionDataItem>, class_id: number) {
    console.log("\n⚡ Creating workflow events...");

    if (submissionData.length === 0) {
      console.log("   No submissions to create workflow events for");
      return;
    }

    console.log(`   Creating workflow events for ${submissionData.length} submissions`);

    const workflowEventsToCreate: Array<{
      workflow_run_id: number;
      repository_name: string;
      class_id: number;
      workflow_name: string;
      workflow_path: string;
      head_sha: string;
      head_branch: string;
      run_number: number;
      repository_id: number | null;
      run_attempt: number;
      actor_login: string;
      triggering_actor_login: string;
      pull_requests: null;
      event_type: string;
      status: string;
      conclusion: string | null;
      created_at: string;
      started_at: string;
      updated_at: string;
      run_started_at: string;
      run_updated_at: string;
      payload: unknown;
    }> = [];

    const now = new Date();

    for (const submission of submissionData) {
      if (!submission.repository_id) {
        console.warn(`Skipping submission ${submission.submission_id} - no repository_id`);
        continue;
      }

      // Create 1-3 workflow runs per submission (representing multiple attempts)
      const numRuns = Math.floor(Math.random() * 3) + 1;

      for (let runIndex = 0; runIndex < numRuns; runIndex++) {
        const workflowRunId = 1000000 + submission.submission_id * 10 + runIndex;
        const runNumber = runIndex + 1;
        const runAttempt = 1;

        // Generate realistic repository name based on submission
        const repositoryName = `student-repo-${submission.submission_id}`;
        const headSha = `abc123${submission.submission_id.toString().padStart(6, "0")}${runIndex.toString()}ef`;
        const actorLogin = submission.student?.email.split("@")[0] || `group-${submission.group?.id}`;

        // Create realistic timing patterns
        const submissionAge =
          Math.abs(now.getTime() - new Date(submission.assignment.due_date).getTime()) / (1000 * 60 * 60 * 24); // days

        let baseQueueTime: number;
        let baseRunTime: number;

        if (submissionAge < 1) {
          // Very recent - fast processing (last 24 hours)
          baseQueueTime = 15 + Math.random() * 45; // 15-60 seconds
          baseRunTime = 45 + Math.random() * 75; // 45-120 seconds
        } else if (submissionAge < 7) {
          // Recent week - moderate processing
          baseQueueTime = 30 + Math.random() * 120; // 30-150 seconds
          baseRunTime = 60 + Math.random() * 120; // 60-180 seconds
        } else if (submissionAge < 30) {
          // Last month - varied processing
          baseQueueTime = 60 + Math.random() * 300; // 1-6 minutes
          baseRunTime = 90 + Math.random() * 210; // 90-300 seconds
        } else {
          // Older - potentially slower processing
          baseQueueTime = 120 + Math.random() * 600; // 2-12 minutes
          baseRunTime = 120 + Math.random() * 480; // 2-10 minutes
        }

        // Add some variance for retry attempts
        if (runIndex > 0) {
          baseQueueTime *= 1 + runIndex * 0.3; // Subsequent runs take longer to queue
          baseRunTime *= 0.8 + Math.random() * 0.4; // But might run faster/slower
        }

        const queueTimeSeconds = Math.round(baseQueueTime);
        const runTimeSeconds = Math.round(baseRunTime);

        // Calculate realistic timestamps
        const dueDate = new Date(submission.assignment.due_date);
        const submissionTime = new Date(dueDate.getTime() - Math.random() * 24 * 60 * 60 * 1000); // Up to 24h before due
        const requestedAt = new Date(submissionTime.getTime() + runIndex * 10 * 60 * 1000); // 10 minutes between attempts
        const inProgressAt = new Date(requestedAt.getTime() + queueTimeSeconds * 1000);
        const completedAt = new Date(inProgressAt.getTime() + runTimeSeconds * 1000);

        // Determine final outcome based on patterns
        const isCompleted = Math.random() < 0.95; // 95% completion rate
        const isSuccess = isCompleted && Math.random() < 0.85; // 85% success rate when completed

        // Create base workflow event data
        const baseWorkflowEvent = {
          workflow_run_id: workflowRunId,
          repository_name: repositoryName,
          class_id: class_id,
          workflow_name: "Grade Assignment",
          workflow_path: ".github/workflows/grade.yml",
          head_sha: headSha,
          head_branch: "main",
          run_number: runNumber,
          repository_id: submission.repository_id,
          run_attempt: runAttempt,
          actor_login: actorLogin,
          triggering_actor_login: actorLogin,
          pull_requests: null
        };

        // ALWAYS create events in chronological order: queued → in_progress → completed (if completed)

        // 1. QUEUED/REQUESTED event
        workflowEventsToCreate.push({
          ...baseWorkflowEvent,
          event_type: "requested",
          status: "queued",
          conclusion: null,
          created_at: requestedAt.toISOString(),
          started_at: requestedAt.toISOString(),
          updated_at: requestedAt.toISOString(),
          run_started_at: requestedAt.toISOString(),
          run_updated_at: requestedAt.toISOString(),
          payload: {
            action: "requested",
            workflow_run: {
              id: workflowRunId,
              status: "queued",
              conclusion: null
            }
          }
        });

        // 2. IN_PROGRESS event
        workflowEventsToCreate.push({
          ...baseWorkflowEvent,
          event_type: "in_progress",
          status: "in_progress",
          conclusion: null,
          created_at: requestedAt.toISOString(),
          started_at: inProgressAt.toISOString(),
          updated_at: inProgressAt.toISOString(),
          run_started_at: inProgressAt.toISOString(),
          run_updated_at: inProgressAt.toISOString(),
          payload: {
            action: "in_progress",
            workflow_run: {
              id: workflowRunId,
              status: "in_progress",
              conclusion: null
            }
          }
        });

        // 3. COMPLETED event (if the workflow completed)
        if (isCompleted) {
          const finalConclusion = isSuccess ? "success" : "failure";
          workflowEventsToCreate.push({
            ...baseWorkflowEvent,
            event_type: "completed",
            status: "completed",
            conclusion: finalConclusion,
            created_at: requestedAt.toISOString(),
            started_at: inProgressAt.toISOString(),
            updated_at: completedAt.toISOString(),
            run_started_at: inProgressAt.toISOString(),
            run_updated_at: completedAt.toISOString(),
            payload: {
              action: "completed",
              workflow_run: {
                id: workflowRunId,
                status: "completed",
                conclusion: finalConclusion
              }
            }
          });
        }
      }
    }

    // Batch insert workflow events
    if (workflowEventsToCreate.length > 0) {
      const BATCH_SIZE = this.rateLimits["workflow_events"].batchSize || 1;
      const chunks = chunkArray(workflowEventsToCreate, BATCH_SIZE);

      for (let i = 0; i < chunks.length; i++) {
        const chunk = chunks[i];
        await this.rateLimitManager.trackAndLimit(
          "workflow_events",
          () =>
            supabase
              .from("workflow_events")
              .insert(chunk as unknown as Database["public"]["Tables"]["workflow_events"]["Insert"][])
              .select("id"),
          chunk.length
        );

        console.log(`   ✓ Created batch ${i + 1}/${chunks.length} (${chunk.length} events)`);
      }

      console.log(`   ✓ Created ${workflowEventsToCreate.length} workflow events total`);

      // Log statistics
      const completedEvents = workflowEventsToCreate.filter((e) => e.status === "completed");
      const successRate =
        completedEvents.length > 0
          ? completedEvents.filter((e) => e.conclusion === "success").length / completedEvents.length
          : 0;

      console.log(`   Statistics: ${completedEvents.length} completed, success: ${Math.round(successRate * 100)}%`);
    }
  }

  protected async createWorkflowErrors(
    submissionData: Array<{
      submission_id: number;
      assignment: { id: number; due_date: string };
      student?: TestingUser;
      group?: { id: number; name: string; memberCount: number; members: string[] };
      repository_id?: number;
    }>,
    class_id: number
  ) {
    console.log("\n🚨 Creating workflow errors...");

    // Select 20% of submissions to have errors
    const submissionsWithErrors = submissionData
      .filter(() => Math.random() < 0.2)
      .slice(0, Math.floor(submissionData.length * 0.2));

    if (submissionsWithErrors.length === 0) {
      console.log("   No submissions selected for workflow errors");
      return;
    }

    console.log(`   Creating errors for ${submissionsWithErrors.length} submissions (20% of ${submissionData.length})`);

    // Define clever and deterministic error messages
    const userVisibleErrors = [
      "Submission is late by 2 hours - late penalty applied",
      "Missing required file: README.md - please add documentation",
      "File size exceeds limit: main.java is 15MB, max allowed is 10MB",
      "Invalid file format: .docx files not allowed, use .txt or .md",
      "Compilation failed: syntax error on line 42 in Calculator.java",
      "Missing dependencies: package.json not found in submission",
      "Test timeout: unit tests took longer than 30 seconds to complete",
      "Memory limit exceeded: program used 2GB, limit is 1GB",
      "Duplicate submission detected: previous submission at 14:32 will be used",
      "Branch mismatch: submitted from 'develop' branch, expected 'main'",
      "Commit message too short: minimum 10 characters required",
      "Binary files detected: .exe files are not allowed in submissions",
      "Plagiarism check failed: 85% similarity with another submission",
      "Missing unit tests: no test files found in src/test/ directory",
      "Code quality issue: cyclomatic complexity exceeds threshold",
      "Forbidden keyword usage: 'System.exit()' not allowed in submissions",
      "File encoding error: non-UTF-8 characters detected in source code",
      "Missing required method: 'main()' method not found in entry class",
      "Import restrictions violated: java.io.File package not permitted",
      "Submission format error: expected .zip file, received .rar"
    ];

    const securityErrors = [
      "Security scan failed: potential SQL injection vulnerability detected",
      "Unsafe file operations: direct file system access not permitted",
      "Network access violation: HTTP requests blocked in sandbox environment",
      "Privilege escalation attempt: sudo commands detected in script",
      "Malicious pattern found: base64 encoded payload in comments",
      "Cryptographic weakness: hardcoded encryption keys discovered",
      "Path traversal vulnerability: '../' sequences found in file operations",
      "Command injection risk: user input directly passed to shell",
      "Buffer overflow potential: unsafe string operations detected",
      "Cross-site scripting vector: unescaped user data in HTML output",
      "Deserialization vulnerability: unsafe object deserialization found",
      "Information disclosure: database credentials exposed in code",
      "Insecure random generation: predictable seed values used",
      "Authentication bypass: hardcoded admin credentials detected",
      "Race condition vulnerability: unsynchronized shared resource access"
    ];

    const instructorConfigErrors = [
      "Instructor action required: update autograder timeout to 45 seconds",
      "Configuration mismatch: expected Java 11, but runner uses Java 8",
      "Grading rubric incomplete: missing criteria for code style section",
      "Test suite outdated: unit tests need update for new requirements",
      "Resource allocation error: increase memory limit to 2GB for this assignment",
      "Docker image misconfigured: missing required build tools in container",
      "Assignment template error: starter code has compilation errors",
      "Deadline configuration issue: due date conflicts with university holiday",
      "GitHub webhook failure: repository permissions need instructor review",
      "Plagiarism detector offline: manual review required for submissions",
      "Grade export blocked: Canvas integration credentials expired",
      "Autograder script error: contact TA to fix grading pipeline issue",
      "Class repository locked: instructor needs to update access permissions",
      "Feedback template missing: add comment templates for common issues",
      "Extension policy undefined: set clear rules for late submission handling"
    ];

    // Create workflow errors using repository_id reference
    const workflowErrorsToCreate: {
      submission_id: number;
      class_id: number;
      repository_id: number;
      name: string;
      run_number: number;
      run_attempt: number;
      data: { type: string };
      is_private: boolean;
      created_at: string;
    }[] = [];

    for (const submission of submissionsWithErrors) {
      // Skip submissions without repository_id
      if (!submission.repository_id) {
        console.warn(`Skipping submission ${submission.submission_id} - no repository_id`);
        continue;
      }

      const runAttempt = 1;
      const runNumber = Math.floor(Math.random() * 100) + 1;

      // Generate 1-5 errors per submission
      const numErrors = Math.floor(Math.random() * 5) + 1;

      for (let i = 0; i < numErrors; i++) {
        // Use submission ID and error index to deterministically select error type
        const errorTypeIndex = (submission.submission_id + i) % 3;
        let errorMessage: string;
        let isPrivate: boolean;
        let errorType: string;

        if (errorTypeIndex === 0) {
          // User visible error
          const messageIndex = (submission.submission_id + i) % userVisibleErrors.length;
          errorMessage = userVisibleErrors[messageIndex];
          isPrivate = Math.random() < 0.3; // 30% chance to be private
          errorType = "user_visible_error";
        } else if (errorTypeIndex === 1) {
          // Security error (always private)
          const messageIndex = (submission.submission_id + i) % securityErrors.length;
          errorMessage = securityErrors[messageIndex];
          isPrivate = true;
          errorType = "security_error";
        } else {
          // Instructor config error
          const messageIndex = (submission.submission_id + i) % instructorConfigErrors.length;
          errorMessage = instructorConfigErrors[messageIndex];
          isPrivate = Math.random() < 0.5; // 50% chance to be private
          errorType = "config_error";
        }

        workflowErrorsToCreate.push({
          submission_id: submission.submission_id,
          class_id: class_id,
          repository_id: submission.repository_id,
          run_number: runNumber,
          run_attempt: runAttempt,
          name: errorMessage,
          data: { type: errorType },
          is_private: isPrivate,
          created_at: new Date(Date.now() - Math.random() * 86400000 * 7).toISOString()
        });
      }
    }

    // Batch insert workflow errors
    if (workflowErrorsToCreate.length > 0) {
      const BATCH_SIZE = this.rateLimits["workflow_run_error"].batchSize || 100;
      const chunks = chunkArray(workflowErrorsToCreate, BATCH_SIZE);

      for (let i = 0; i < chunks.length; i++) {
        const chunk = chunks[i];
        const { error: workflowErrorsError } = await this.rateLimitManager.trackAndLimit(
          "workflow_run_error",
          () => supabase.from("workflow_run_error").insert(chunk).select("id"),
          chunk.length
        );

        if (workflowErrorsError) {
          throw new Error(`Failed to create workflow errors: ${workflowErrorsError.message}`);
        }
      }

      console.log(`   ✓ Created ${workflowErrorsToCreate.length} workflow errors`);

      // Log breakdown by type
      const userVisibleCount = workflowErrorsToCreate.filter((e) => e.data.type === "user_visible_error").length;
      const securityCount = workflowErrorsToCreate.filter((e) => e.data.type === "security_error").length;
      const configCount = workflowErrorsToCreate.filter((e) => e.data.type === "config_error").length;
      const privateCount = workflowErrorsToCreate.filter((e) => e.is_private).length;

      console.log(
        `   Error breakdown: ${userVisibleCount} user-visible, ${securityCount} security, ${configCount} config`
      );
      console.log(
        `   Privacy breakdown: ${privateCount} private, ${workflowErrorsToCreate.length - privateCount} public`
      );
    }
  }

  /**
   * Helper function to batch queries to submissions table to avoid query length limits
   */
  private async batchQuerySubmissions(
    submissionIds: number[],
    batchSize: number = 100
  ): Promise<Array<{ id: number; grading_review_id: number | null }>> {
    if (submissionIds.length === 0) return [];

    const results: Array<{ id: number; grading_review_id: number | null }> = [];

    // Process IDs in batches
    for (let i = 0; i < submissionIds.length; i += batchSize) {
      const batch = submissionIds.slice(i, i + batchSize);

      const { data, error } = await supabase.from("submissions").select("id, grading_review_id").in("id", batch);

      if (error) {
        throw new Error(`Failed to query submissions: ${error.message}`);
      }

      if (data) {
        results.push(...data);
      }
    }

    return results;
  }

  /**
   * Helper function to batch queries to submission_reviews table to avoid query length limits
   */
  private async batchQuerySubmissionReviews(
    reviewIds: number[],
    batchSize: number = 100
  ): Promise<Array<{ id: number; submission_id: number; rubric_id: number; class_id: number }>> {
    if (reviewIds.length === 0) return [];

    const results: Array<{ id: number; submission_id: number; rubric_id: number; class_id: number }> = [];

    // Process IDs in batches
    for (let i = 0; i < reviewIds.length; i += batchSize) {
      const batch = reviewIds.slice(i, i + batchSize);

      const { data, error } = await supabase
        .from("submission_reviews")
        .select("id, submission_id, rubric_id, class_id")
        .in("id", batch);

      if (error) {
        throw new Error(`Failed to query submission_reviews: ${error.message}`);
      }

      if (data) {
        results.push(...data);
      }
    }

    return results;
  }

  /**
   * Filters submission data to only include the latest submission per assignment per student/group.
   * This ensures we only grade the most recent submission for each assignment.
   */
  protected filterToLatestSubmissions(submissionData: Array<SubmissionDataItem>): Array<SubmissionDataItem> {
    // Group submissions by assignment and student/group
    const submissionsByAssignmentAndProfile = new Map<string, Array<SubmissionDataItem>>();

    submissionData.forEach((submission) => {
      // Create a unique key for each assignment + student/group combination
      const profileKey = submission.group
        ? `assignment_${submission.assignment.id}_group_${submission.group.id}`
        : `assignment_${submission.assignment.id}_profile_${submission.student?.private_profile_id}`;

      if (!submissionsByAssignmentAndProfile.has(profileKey)) {
        submissionsByAssignmentAndProfile.set(profileKey, []);
      }
      submissionsByAssignmentAndProfile.get(profileKey)!.push(submission);
    });

    // For each group, keep only the submission with the highest submission_id (latest)
    const latestSubmissions: Array<{
      submission_id: number;
      assignment: { id: number; due_date: string };
      student?: TestingUser;
      group?: { id: number; name: string; memberCount: number; members: string[] };
      repository_id?: number;
    }> = [];

    submissionsByAssignmentAndProfile.forEach((submissions) => {
      if (submissions.length > 0) {
        // Sort by submission_id in descending order and take the first (highest ID = latest)
        const latestSubmission = submissions.sort((a, b) => b.submission_id - a.submission_id)[0];
        latestSubmissions.push(latestSubmission);
      }
    });

    return latestSubmissions;
  }

  /**
   * Public entry point for hand-grading the real (platform-webhook-created)
   * submissions in a demo class. The seeder normally calls `gradeSubmissions`
   * against its own batchCreateSubmissions output; with `withSkipSubmissions(true)`
   * we skip that path and rely on the platform's own autograder pipeline to
   * produce `submissions` rows. This method:
   *   1. Pulls every non-empty submission for `class_id`
   *   2. Maps them back to the enrolled fleet via `submissions.profile_id`
   *   3. Runs the same protected `gradeSubmissions` + `createExtensionsAndRegradeRequests`
   *      the test path runs, just over real submissions instead of fake ones.
   * Safe to call inside an onAfterSubmissions hook — `this.config.sharedFleet`
   * has its `private_profile_id`s filled in by then.
   */
  public async gradeRealSubmissionsForDemo(class_id: number): Promise<void> {
    const config = this.getCompleteConfiguration();
    const fleet = config.sharedFleet;
    if (!fleet) {
      console.warn("⏭  gradeRealSubmissionsForDemo: no sharedFleet configured; skipping");
      return;
    }

    const { data: rawSubs, error: sErr } = await supabase
      .from("submissions")
      .select("id, profile_id, assignment_group_id, assignment_id, created_at, is_empty_submission")
      .eq("class_id", class_id);
    if (sErr) throw new Error(`gradeRealSubmissionsForDemo fetch submissions: ${sErr.message}`);
    const subs = (rawSubs ?? []).filter((s) => !s.is_empty_submission);
    if (subs.length === 0) {
      console.warn("⏭  gradeRealSubmissionsForDemo: no non-empty submissions to grade");
      return;
    }

    const { data: assignments, error: aErr } = await supabase
      .from("assignments")
      .select("id, title, due_date")
      .eq("class_id", class_id);
    if (aErr || !assignments) throw new Error(`gradeRealSubmissionsForDemo fetch assignments: ${aErr?.message}`);
    const assignmentById = new Map(assignments.map((a) => [a.id, a]));

    // enrollExistingUserInClass returns a NEW TestingUser with private_profile_id
    // filled in — it does NOT mutate config.sharedFleet.students. So
    // fleet.students[i].private_profile_id is the original "" placeholder, not
    // the real id. Look up the real ids from user_roles by user_id (which the
    // fleet objects DO carry correctly).
    const fleetUserIds = fleet.students.map((s) => s.user_id).filter((id): id is string => !!id);
    const { data: roleRows, error: roleErr } = await supabase
      .from("user_roles")
      .select("user_id, private_profile_id")
      .eq("class_id", class_id)
      .in("user_id", fleetUserIds);
    if (roleErr) throw new Error(`gradeRealSubmissionsForDemo fetch user_roles: ${roleErr.message}`);

    const profileIdByUserId = new Map((roleRows ?? []).map((r) => [r.user_id, r.private_profile_id] as const));
    const studentsWithProfiles: TestingUser[] = fleet.students
      .map((s) => {
        const pid = profileIdByUserId.get(s.user_id);
        return pid ? { ...s, private_profile_id: pid, class_id } : null;
      })
      .filter((s): s is TestingUser => s !== null);
    const studentByProfileId = new Map<string, TestingUser>(
      studentsWithProfiles.map((s) => [s.private_profile_id, s] as const)
    );

    // Do the same for graders so gradeSubmissions can attribute reviews properly.
    const graderUserIds = fleet.graders.map((g) => g.user_id).filter((id): id is string => !!id);
    const { data: graderRoleRows, error: graderRoleErr } = await supabase
      .from("user_roles")
      .select("user_id, private_profile_id")
      .eq("class_id", class_id)
      .in("user_id", graderUserIds);
    if (graderRoleErr) throw new Error(`gradeRealSubmissionsForDemo fetch grader user_roles: ${graderRoleErr.message}`);
    const graderProfileByUserId = new Map(
      (graderRoleRows ?? []).map((r) => [r.user_id, r.private_profile_id] as const)
    );
    const gradersWithProfiles: TestingUser[] = fleet.graders
      .map((g) => {
        const pid = graderProfileByUserId.get(g.user_id);
        return pid ? { ...g, private_profile_id: pid, class_id } : null;
      })
      .filter((g): g is TestingUser => g !== null);

    // Group assignments produce submissions with assignment_group_id set and
    // profile_id null. Without this lookup they'd all fall into the
    // "unmapped profile" bucket and never get hand-graded. Map each group to its
    // name + member profile_ids so we can emit a group-backed SubmissionDataItem.
    const groupIds = [
      ...new Set((subs ?? []).map((s) => s.assignment_group_id).filter((id): id is number => id != null))
    ];
    const groupInfoById = new Map<number, { id: number; name: string; members: string[] }>();
    if (groupIds.length > 0) {
      const { data: groupRows, error: groupErr } = await supabase
        .from("assignment_groups")
        .select("id, name")
        .in("id", groupIds);
      if (groupErr) throw new Error(`gradeRealSubmissionsForDemo fetch assignment_groups: ${groupErr.message}`);
      const { data: memberRows, error: memberErr } = await supabase
        .from("assignment_groups_members")
        .select("assignment_group_id, profile_id")
        .in("assignment_group_id", groupIds);
      if (memberErr)
        throw new Error(`gradeRealSubmissionsForDemo fetch assignment_groups_members: ${memberErr.message}`);
      const membersByGroup = new Map<number, string[]>();
      for (const m of memberRows ?? []) {
        if (!membersByGroup.has(m.assignment_group_id)) membersByGroup.set(m.assignment_group_id, []);
        membersByGroup.get(m.assignment_group_id)!.push(m.profile_id);
      }
      for (const g of groupRows ?? []) {
        groupInfoById.set(g.id, { id: g.id, name: g.name, members: membersByGroup.get(g.id) ?? [] });
      }
    }

    const submissionData: SubmissionDataItem[] = [];
    let unmappedProfiles = 0;
    let unmappedAssignments = 0;
    let unmappedGroups = 0;
    for (const s of subs) {
      if (!s.assignment_id) continue;
      const assignment = assignmentById.get(s.assignment_id);
      if (!assignment) {
        unmappedAssignments++;
        continue;
      }
      if (s.assignment_group_id != null) {
        // Group-backed submission.
        const group = groupInfoById.get(s.assignment_group_id);
        if (!group || group.members.length === 0) {
          unmappedGroups++;
          continue;
        }
        submissionData.push({
          submission_id: s.id,
          assignment: { id: assignment.id, due_date: assignment.due_date },
          group: { id: group.id, name: group.name, memberCount: group.members.length, members: group.members }
        });
        continue;
      }
      if (!s.profile_id) continue;
      const student = studentByProfileId.get(s.profile_id);
      if (!student) {
        unmappedProfiles++;
        continue;
      }
      submissionData.push({
        submission_id: s.id,
        assignment: { id: assignment.id, due_date: assignment.due_date },
        student
      });
    }
    if (unmappedAssignments > 0)
      console.warn(`   ⚠ ${unmappedAssignments} submissions had no matching assignment row`);
    if (unmappedProfiles > 0)
      console.warn(`   ⚠ ${unmappedProfiles} submissions belonged to a profile_id not in the demo fleet`);
    if (unmappedGroups > 0)
      console.warn(`   ⚠ ${unmappedGroups} group submissions had no resolvable group membership`);

    if (submissionData.length === 0) {
      console.warn("⏭  gradeRealSubmissionsForDemo: nothing to grade after mapping");
      return;
    }

    const latestSubmissions = this.filterToLatestSubmissions(submissionData);
    console.log(
      `📊 Hand-grading ${latestSubmissions.length} real submissions (filtered from ${submissionData.length})`
    );
    await this.gradeSubmissions(latestSubmissions, gradersWithProfiles, studentsWithProfiles);

    console.log(`⏰ Setting up extensions + regrade requests on real submissions`);
    await this.createExtensionsAndRegradeRequests(
      submissionData,
      assignments.map((a) => ({ id: a.id, title: a.title })),
      gradersWithProfiles,
      class_id
    );
  }

  protected async gradeSubmissions(
    submissionData: Array<SubmissionDataItem>,
    graders: TestingUser[],
    _students: TestingUser[]
  ) {
    console.log("\n📊 Grading submissions...");

    if (submissionData.length === 0) return;

    // Get all submission review IDs (batched to avoid query length limits)
    const submissionIds = submissionData.map((s: SubmissionDataItem) => s.submission_id);
    const submissionReviews = await this.batchQuerySubmissions(submissionIds);

    const reviewsToProcess = submissionReviews?.filter((s) => s.grading_review_id) || [];
    if (reviewsToProcess.length === 0) return;

    // Get all submission review details (batched to avoid query length limits)
    const reviewIds = reviewsToProcess.map((s) => s.grading_review_id).filter((id): id is number => id !== null);
    const reviewInfo = await this.batchQuerySubmissionReviews(reviewIds);

    // Group reviews by rubric_id to batch fetch rubric checks
    const reviewsByRubric = new Map<
      number,
      Array<{ id: number; submission_id: number; rubric_id: number; class_id: number }>
    >();
    reviewInfo?.forEach((review) => {
      if (!reviewsByRubric.has(review.rubric_id)) {
        reviewsByRubric.set(review.rubric_id, []);
      }
      reviewsByRubric.get(review.rubric_id)!.push(review);
    });

    // Get all rubric checks (with their criterion metadata) for all rubrics in parallel
    const rubricCheckQueries = Array.from(reviewsByRubric.keys()).map((rubricId) =>
      supabase
        .from("rubric_checks")
        .select(
          `
          id, name, is_annotation, points, is_required, file, data, student_visibility, max_annotations, ordinal,
          rubric_criteria!inner(id, rubric_id, is_additive, is_deduction_only, min_checks_per_submission, max_checks_per_submission, ordinal)
        `
        )
        .eq("rubric_criteria.rubric_id", rubricId)
    );

    const rubricCheckResults = await Promise.all(rubricCheckQueries);
    // Flat check-id list per rubric (used to resolve individual-grading target checks)
    const rubricChecksMap = new Map<number, Array<{ id: number }>>();
    // Checks grouped by criterion per rubric (used for criterion-aware grading)
    const rubricCriteriaMap = new Map<number, GradingCriterion[]>();

    rubricCheckResults.forEach((result, index) => {
      const rubricId = Array.from(reviewsByRubric.keys())[index];
      if (!result.data) return;
      rubricChecksMap.set(
        rubricId,
        result.data.map((c) => ({ id: c.id }))
      );
      const byCriterion = new Map<number, GradingCriterion>();
      for (const row of result.data) {
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const crit = (row as any).rubric_criteria;
        if (!byCriterion.has(crit.id)) {
          byCriterion.set(crit.id, {
            id: crit.id,
            is_additive: crit.is_additive,
            is_deduction_only: crit.is_deduction_only ?? false,
            min_checks: crit.min_checks_per_submission,
            max_checks: crit.max_checks_per_submission,
            ordinal: Number(crit.ordinal ?? 0),
            checks: []
          });
        }
        byCriterion.get(crit.id)!.checks.push({
          id: row.id,
          name: row.name,
          is_annotation: row.is_annotation,
          points: Number(row.points ?? 0),
          is_required: row.is_required,
          ordinal: Number(row.ordinal ?? 0),
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          data: (row as any).data ?? null
        });
      }
      const criteria = [...byCriterion.values()].sort((a, b) => a.ordinal - b.ordinal);
      criteria.forEach((c) => c.checks.sort((a, b) => a.ordinal - b.ordinal));
      rubricCriteriaMap.set(rubricId, criteria);
    });

    const rubricIdToCheckIds = new Map<number, number[]>(
      [...rubricChecksMap.entries()].map(([rubricId, checks]) => [rubricId, checks.map((c) => c.id)])
    );

    const [individualChecksByRubric, { data: submissionFiles }] = await Promise.all([
      fetchRubricCheckIdsRequiringTargetStudentProfileIdsBatch(supabase, rubricIdToCheckIds),
      supabase.from("submission_files").select("id, name, submission_id").in("submission_id", submissionIds)
    ]);

    const submissionIdsForDefaultTarget = [
      ...new Set(
        (reviewInfo ?? [])
          .filter((r) => (individualChecksByRubric.get(r.rubric_id)?.size ?? 0) > 0)
          .map((r) => r.submission_id)
      )
    ];

    // Resolve per-submission default grading targets in small chunks. The shared
    // helper issues a single `.in(assignment_group_id, ...)` query for the whole
    // batch; at scale that exceeds PostgREST's 1000-row cap and silently drops
    // some groups' members, yielding null targets. Chunking keeps each query well
    // under the cap so individual-grading checks always resolve a member.
    const defaultTargetBySubmission = new Map<number, string | null>();
    for (const targetChunk of chunkArray(submissionIdsForDefaultTarget, 100)) {
      const chunkResult = await fetchDefaultGradeTargetStudentProfileIdsBatch(supabase, targetChunk);
      for (const [submissionId, target] of chunkResult) {
        defaultTargetBySubmission.set(submissionId, target);
      }
    }

    // Fetch all group members per submission so individual-grading targets round-
    // robin across the group, and so is_assign_to_student parts can be assigned.
    // (For individual / non-group submissions the array contains the sole profile.)
    const groupMembersBySubmission = new Map<number, string[]>();
    {
      const { data: subRows } = await supabase
        .from("submissions")
        .select("id, profile_id, assignment_group_id, assignment_id")
        .in("id", submissionIds);
      const groupIds = [
        ...new Set((subRows ?? []).map((s) => s.assignment_group_id).filter((id): id is number => id != null))
      ];
      type MemberRow = { assignment_group_id: number; assignment_id: number; profile_id: string };
      const membersByGroup = new Map<string, string[]>();
      if (groupIds.length > 0) {
        for (const groupChunk of chunkArray(groupIds, 100)) {
          const { data: members } = await supabase
            .from("assignment_groups_members")
            .select("assignment_group_id, assignment_id, profile_id")
            .in("assignment_group_id", groupChunk);
          for (const m of (members ?? []) as MemberRow[]) {
            const key = `${m.assignment_group_id}:${m.assignment_id}`;
            const bucket = membersByGroup.get(key) ?? [];
            bucket.push(m.profile_id);
            membersByGroup.set(key, bucket);
          }
        }
        // Sort so round-robin is deterministic per submission.
        for (const arr of membersByGroup.values()) arr.sort((a, b) => a.localeCompare(b));
      }
      for (const s of subRows ?? []) {
        if (s.assignment_group_id == null) {
          groupMembersBySubmission.set(s.id, s.profile_id ? [s.profile_id] : []);
        } else {
          const key = `${s.assignment_group_id}:${s.assignment_id}`;
          groupMembersBySubmission.set(s.id, membersByGroup.get(key) ?? []);
        }
      }
    }

    // Per-rubric list of parts marked is_assign_to_student. For each review whose
    // rubric has any such parts, we'll seed `submission_reviews.rubric_part_student_assignments`
    // mapping partId → a chosen group member so the submissionreviewrecompute trigger
    // can produce `individual_scores`.
    const assignToStudentPartsByRubric = new Map<number, number[]>();
    {
      const rubricIds = [...rubricChecksMap.keys()];
      if (rubricIds.length > 0) {
        const { data: parts } = await supabase
          .from("rubric_parts")
          .select("id, rubric_id, is_assign_to_student")
          .in("rubric_id", rubricIds);
        for (const p of parts ?? []) {
          if (!p.is_assign_to_student) continue;
          const arr = assignToStudentPartsByRubric.get(p.rubric_id) ?? [];
          arr.push(p.id);
          assignToStudentPartsByRubric.set(p.rubric_id, arr);
        }
      }
    }

    const submissionFilesMap = new Map<number, Array<{ id: number; name: string; submission_id: number }>>();
    submissionFiles?.forEach((file) => {
      if (!submissionFilesMap.has(file.submission_id)) {
        submissionFilesMap.set(file.submission_id, []);
      }
      submissionFilesMap.get(file.submission_id)!.push(file);
    });

    // Prepare all grading data
    const submissionComments: Array<{
      submission_id: number;
      author: string;
      comment: string;
      points: number;
      class_id: number;
      released: boolean;
      rubric_check_id: number;
      submission_review_id: number;
    }> = [];
    const submissionFileComments: Array<{
      submission_id: number;
      submission_file_id: number;
      author: string;
      comment: string;
      points: number;
      line: number;
      class_id: number;
      released: boolean;
      rubric_check_id: number;
      submission_review_id: number;
    }> = [];
    const reviewUpdates = new Map<
      number,
      {
        grader: string;
        released: boolean;
        completed_by: string | null;
        completed_at: string | null;
        rubric_part_student_assignments?: Record<number, string>;
      }
    >();

    // Resolve the grading assignee (group mentor / lab leader / random grader) for
    // each submission, give every assignment its own completion target (50–100%),
    // and collect the grading review_assignments the per-TA dashboard reads.
    const classId = (reviewInfo && reviewInfo.length > 0 ? reviewInfo[0].class_id : 0) as number;
    const assigneeBySubmission = await this.resolveGradingAssignees(submissionData, classId, graders);
    const assignmentIdBySubmission = new Map<number, number>();
    const dueDateBySubmission = new Map<number, string>();
    for (const item of submissionData) {
      assignmentIdBySubmission.set(item.submission_id, item.assignment.id);
      dueDateBySubmission.set(item.submission_id, item.assignment.due_date);
    }
    const completionFractionByAssignment = new Map<number, number>();
    const fallbackGraderId = () => graders[Math.floor(Math.random() * graders.length)].private_profile_id;
    const nowIso = new Date().toISOString();
    const reviewAssignmentInserts: Array<{
      class_id: number;
      assignment_id: number;
      submission_id: number;
      submission_review_id: number;
      rubric_id: number;
      assignee_profile_id: string;
      due_date: string;
      release_date: string | null;
      completed_at: string | null;
      completed_by: string | null;
      max_allowable_late_tokens: number;
      hard_deadline: boolean;
    }> = [];

    for (const review of reviewInfo || []) {
      const assignmentId = assignmentIdBySubmission.get(review.submission_id);
      const fracKey = assignmentId ?? -1;
      if (!completionFractionByAssignment.has(fracKey)) {
        completionFractionByAssignment.set(fracKey, 0.5 + Math.random() * 0.5); // 50%–100%
      }
      const isCompleted = Math.random() < completionFractionByAssignment.get(fracKey)!;
      const assigneeProfileId = assigneeBySubmission.get(review.submission_id) ?? fallbackGraderId();
      const criteria = rubricCriteriaMap.get(review.rubric_id) || [];
      const files = submissionFilesMap.get(review.submission_id) || [];

      // Round-robin individual-grading targets across the group's members so each
      // member owns a share of the individual-grading checks. A group with
      // [ripley, orion, paws] means check 0 → ripley, check 1 → orion, check 2 →
      // paws, check 3 → ripley, etc. For individual submissions this collapses to
      // the lone submitter; if no members resolve, fall back to the default target.
      const groupMembers = groupMembersBySubmission.get(review.submission_id) ?? [];
      let individualTargetCursor = 0;
      const pickIndividualTarget = (): string | null => {
        if (groupMembers.length === 0) return defaultTargetBySubmission.get(review.submission_id) ?? null;
        const t = groupMembers[individualTargetCursor % groupMembers.length];
        individualTargetCursor++;
        return t;
      };

      if (isCompleted) {
        // Apply checks criterion-by-criterion, respecting each criterion's style
        // (single-pick level, deduction-only, or additive checkboxes). Per-check
        // points are stored as-is; the submission_review total is recomputed by a
        // DB trigger that knows how to add/deduct based on the criterion type.
        for (const crit of criteria) {
          for (const { check, points, label } of selectAppliedChecks(crit)) {
            const individualSet = individualChecksByRubric.get(review.rubric_id);
            const needsIndividualTarget = individualSet?.has(check.id) === true;
            let targetField: { target_student_profile_id: string } | Record<string, never> = {};
            if (needsIndividualTarget) {
              const targetProfile = pickIndividualTarget();
              if (targetProfile == null) {
                // Individual-grading checks require a target student; if one can't be
                // resolved (e.g. a group submission with no members), skip the check
                // rather than failing the whole seed — the DB would reject it anyway.
                continue;
              }
              targetField = { target_student_profile_id: targetProfile };
            }

            const suffix = label ? ` — ${label}` : "";

            if (check.is_annotation && files.length > 0) {
              // Create submission file comment (line-level annotation)
              const file = files[Math.floor(Math.random() * files.length)];
              const lineNumber = Math.floor(Math.random() * 12) + 1;

              submissionFileComments.push({
                submission_id: review.submission_id,
                submission_file_id: file.id,
                author: assigneeProfileId,
                comment: `${check.name}${suffix}`,
                points,
                line: lineNumber,
                class_id: review.class_id,
                released: true,
                rubric_check_id: check.id,
                submission_review_id: review.id,
                ...targetField
              });
            } else {
              // Create submission comment (criterion-level / global comment)
              submissionComments.push({
                submission_id: review.submission_id,
                author: assigneeProfileId,
                comment: `${check.name}${suffix}`,
                points,
                class_id: review.class_id,
                released: true,
                rubric_check_id: check.id,
                submission_review_id: review.id,
                ...targetField
              });
            }
          }
        }
      }

      // For each is_assign_to_student part on this rubric, pick a group member to
      // own that part. The trigger submissionreviewrecompute reads
      // submission_reviews.rubric_part_student_assignments and turns it into
      // submission_reviews.individual_scores, which is what the UI shows.
      const assignToParts = assignToStudentPartsByRubric.get(review.rubric_id) ?? [];
      let rubric_part_student_assignments: Record<number, string> | undefined;
      if (assignToParts.length > 0 && groupMembers.length > 0) {
        rubric_part_student_assignments = {};
        for (let i = 0; i < assignToParts.length; i++) {
          rubric_part_student_assignments[assignToParts[i]] = groupMembers[i % groupMembers.length];
        }
      }

      reviewUpdates.set(review.id, {
        grader: assigneeProfileId,
        released: isCompleted,
        completed_by: isCompleted ? assigneeProfileId : null,
        completed_at: isCompleted ? nowIso : null,
        ...(rubric_part_student_assignments ? { rubric_part_student_assignments } : {})
      });

      // One grading review_assignment per grading review (assignee = the grader).
      if (assignmentId != null) {
        reviewAssignmentInserts.push({
          class_id: review.class_id,
          assignment_id: assignmentId,
          submission_id: review.submission_id,
          submission_review_id: review.id,
          rubric_id: review.rubric_id,
          assignee_profile_id: assigneeProfileId,
          due_date: dueDateBySubmission.get(review.submission_id) ?? new Date(Date.now() + 7 * 864e5).toISOString(),
          release_date: null,
          completed_at: isCompleted ? nowIso : null,
          completed_by: isCompleted ? assigneeProfileId : null,
          max_allowable_late_tokens: 0,
          hard_deadline: false
        });
      }
    }

    // Batch insert comments sequentially in chunks of 50
    const COMMENT_BATCH_SIZE = this.rateLimits["submission_comments"].batchSize || 1;

    console.log(`   Preparing submission comments batch ${submissionComments.length} comments`);
    if (submissionComments.length > 0) {
      const commentChunks = chunkArray(submissionComments, COMMENT_BATCH_SIZE);

      for (let index = 0; index < commentChunks.length; index++) {
        const chunk = commentChunks[index];
        const { error: commentsError } = await this.rateLimitManager.trackAndLimit(
          "submission_comments",
          () => supabase.from("submission_comments").insert(chunk).select("id"),
          chunk.length
        );

        if (commentsError) {
          throw new Error(`Failed to batch create submission comments (batch ${index + 1}): ${commentsError.message}`);
        }
      }
    }

    console.log(`   Preparing submission file comments batch ${submissionFileComments.length} comments`);
    if (submissionFileComments.length > 0) {
      const batchSize = this.rateLimits["submission_file_comments"].batchSize || 50;
      const fileCommentChunks = chunkArray(submissionFileComments, batchSize);

      for (let index = 0; index < fileCommentChunks.length; index++) {
        const chunk = fileCommentChunks[index];
        const { error: fileCommentsError } = await this.rateLimitManager.trackAndLimit(
          "submission_file_comments",
          () => supabase.from("submission_file_comments").insert(chunk).select("id"),
          chunk.length
        );

        if (fileCommentsError) {
          throw new Error(
            `Failed to batch create submission file comments (batch ${index + 1}): ${fileCommentsError.message}`
          );
        }
      }
    }

    // Batch update reviews in parallel chunks (Supabase doesn't support bulk updates)
    const UPDATE_BATCH_SIZE = 5; // Smaller batch size for concurrent operations
    const reviewUpdateEntries = Array.from(reviewUpdates.entries());
    const updateChunks = chunkArray(reviewUpdateEntries, UPDATE_BATCH_SIZE);

    await Promise.all(
      updateChunks.map(async (chunk, chunkIndex) => {
        const updatePromises = chunk.map(([reviewId, updateData]) =>
          this.rateLimitManager.trackAndLimit("submission_reviews", () =>
            supabase.from("submission_reviews").update(updateData).eq("id", reviewId).select("id")
          )
        );

        const updateResults = await Promise.all(updatePromises);
        const updateErrors = updateResults.filter((result) => result.error);

        if (updateErrors.length > 0) {
          console.error(
            "Update errors:",
            updateErrors.map((e) => ({ error: e.error, data: e.data }))
          );
          console.error("Sample update data:", chunk[0][1]);
          throw new Error(
            `Failed to update ${updateErrors.length} submission reviews in batch ${chunkIndex + 1}: ${updateErrors[0].error?.message}`
          );
        }
      })
    );

    // Insert the grading review_assignments (assignee → submission). Direct inserts
    // with completed_at already set avoid firing the completion-cascade triggers.
    if (reviewAssignmentInserts.length > 0) {
      let raCompleted = 0;
      for (const chunk of chunkArray(reviewAssignmentInserts, 200)) {
        const { error: raError } = await supabase.from("review_assignments").insert(chunk).select("id");
        if (raError) {
          throw new Error(`Failed to insert grading review assignments: ${raError.message}`);
        }
        raCompleted += chunk.filter((r) => r.completed_at != null).length;
      }
      console.log(`   Created ${reviewAssignmentInserts.length} grading review assignments (${raCompleted} completed)`);
    }

    console.log(`✓ Processed grading for ${reviewsToProcess.length} submissions`);
    console.log(`   Created ${submissionComments.length} submission comments`);
    console.log(`   Created ${submissionFileComments.length} submission file comments`);
    return submissionComments;
  }

  /** Resolve the grading assignee for each submission: group→mentor, lab→lab leader, else random grader. */
  private async resolveGradingAssignees(
    latestSubmissions: Array<SubmissionDataItem>,
    classId: number,
    graders: TestingUser[]
  ): Promise<Map<number, string>> {
    const result = new Map<number, string>();
    if (graders.length === 0) return result;
    const randomGraderId = () => graders[Math.floor(Math.random() * graders.length)].private_profile_id;

    // assignment id -> slug (lab assignments are slugged "lab-*")
    const { data: asgs } = await supabase.from("assignments").select("id, slug").eq("class_id", classId);
    const slugByAssignment = new Map<number, string>((asgs ?? []).map((a) => [a.id, a.slug ?? ""]));

    // lab section -> a lab leader profile id
    const { data: leaders } = await supabase
      .from("lab_section_leaders")
      .select("lab_section_id, profile_id")
      .eq("class_id", classId);
    const leaderByLabSection = new Map<number, string>();
    for (const l of leaders ?? []) {
      if (!leaderByLabSection.has(l.lab_section_id)) leaderByLabSection.set(l.lab_section_id, l.profile_id);
    }

    // student private profile -> lab section id
    const { data: roles } = await supabase
      .from("user_roles")
      .select("private_profile_id, lab_section_id")
      .eq("class_id", classId)
      .eq("role", "student");
    const labSectionByStudent = new Map<string, number | null>();
    for (const r of roles ?? []) labSectionByStudent.set(r.private_profile_id, r.lab_section_id);

    // group id -> mentor profile id
    const groupIds = [...new Set(latestSubmissions.filter((s) => s.group).map((s) => s.group!.id))];
    const mentorByGroup = new Map<number, string | null>();
    for (const chunk of chunkArray(groupIds, 200)) {
      const { data: groups } = await supabase.from("assignment_groups").select("id, mentor_profile_id").in("id", chunk);
      for (const g of groups ?? []) mentorByGroup.set(g.id, g.mentor_profile_id);
    }

    for (const item of latestSubmissions) {
      let assignee: string | undefined;
      if (item.group) {
        // Group submissions → the group's mentor.
        assignee = mentorByGroup.get(item.group.id) ?? undefined;
      } else if (item.student) {
        const slug = slugByAssignment.get(item.assignment.id) ?? "";
        if (slug.startsWith("lab-")) {
          // Individual lab submissions → the student's lab section leader.
          const labSectionId = labSectionByStudent.get(item.student.private_profile_id);
          if (labSectionId != null) assignee = leaderByLabSection.get(labSectionId);
        }
      }
      // Everything else (regular individual assignments) → a random grader.
      result.set(item.submission_id, assignee ?? randomGraderId());
    }
    return result;
  }

  /** Fetch rubric checks grouped by criterion for the given rubric ids. */
  private async fetchCriteriaForRubrics(rubricIds: number[]): Promise<Map<number, GradingCriterion[]>> {
    const unique = [...new Set(rubricIds)];
    const results = await Promise.all(
      unique.map((rid) =>
        supabase
          .from("rubric_checks")
          .select(
            `id, name, is_annotation, points, is_required, ordinal, data,
             rubric_criteria!inner(id, rubric_id, is_additive, is_deduction_only, min_checks_per_submission, max_checks_per_submission, ordinal)`
          )
          .eq("rubric_criteria.rubric_id", rid)
      )
    );
    const map = new Map<number, GradingCriterion[]>();
    results.forEach((res, i) => {
      const rid = unique[i];
      if (!res.data) {
        map.set(rid, []);
        return;
      }
      const byCriterion = new Map<number, GradingCriterion>();
      for (const row of res.data) {
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const c = (row as any).rubric_criteria;
        if (!byCriterion.has(c.id)) {
          byCriterion.set(c.id, {
            id: c.id,
            is_additive: c.is_additive,
            is_deduction_only: c.is_deduction_only ?? false,
            min_checks: c.min_checks_per_submission,
            max_checks: c.max_checks_per_submission,
            ordinal: Number(c.ordinal ?? 0),
            checks: []
          });
        }
        byCriterion.get(c.id)!.checks.push({
          id: row.id,
          name: row.name,
          is_annotation: row.is_annotation,
          points: Number(row.points ?? 0),
          is_required: row.is_required,
          ordinal: Number(row.ordinal ?? 0),
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          data: (row as any).data ?? null
        });
      }
      const crits = [...byCriterion.values()].sort((a, b) => a.ordinal - b.ordinal);
      crits.forEach((c) => c.checks.sort((a, b) => a.ordinal - b.ordinal));
      map.set(rid, crits);
    });
    return map;
  }

  /** Fetch submission_review rows of a given review round for the given submissions. */
  private async fetchReviewsByRound(
    submissionIds: number[],
    reviewRound: "self-review" | "meta-grading-review"
  ): Promise<Array<{ id: number; submission_id: number; rubric_id: number; class_id: number }>> {
    const chunks = chunkArray(submissionIds, 200);
    const all: Array<{ id: number; submission_id: number; rubric_id: number; class_id: number }> = [];
    for (const chunk of chunks) {
      const { data, error } = await supabase
        .from("submission_reviews")
        .select("id, submission_id, rubric_id, class_id, rubrics!inner(review_round)")
        .in("submission_id", chunk)
        .eq("rubrics.review_round", reviewRound);
      if (error) throw new Error(`Failed to fetch ${reviewRound} reviews: ${error.message}`);
      for (const r of data ?? []) {
        if (r.rubric_id != null) {
          all.push({ id: r.id, submission_id: r.submission_id!, rubric_id: r.rubric_id, class_id: r.class_id });
        }
      }
    }
    return all;
  }

  /** Shared: apply checks to a set of auxiliary (self- or meta-grading) reviews. */
  private async applyAuxiliaryReviews(params: {
    label: string;
    reviewRound: "self-review" | "meta-grading-review";
    latestSubmissions: Array<SubmissionDataItem>;
    class_id: number;
    authorFor: (submissionId: number) => string | undefined;
    completionRate: number;
  }): Promise<void> {
    const { label, reviewRound, latestSubmissions, class_id, authorFor, completionRate } = params;
    const submissionIds = latestSubmissions.map((s) => s.submission_id);
    if (submissionIds.length === 0) return;

    console.log(`\n📝 Grading ${label}...`);
    const reviews = await this.fetchReviewsByRound(submissionIds, reviewRound);
    if (reviews.length === 0) {
      console.log(`   No ${label} rows found`);
      return;
    }
    const criteriaMap = await this.fetchCriteriaForRubrics(reviews.map((r) => r.rubric_id));

    const submissionComments: Array<{
      submission_id: number;
      author: string;
      comment: string;
      points: number;
      class_id: number;
      released: boolean;
      rubric_check_id: number;
      submission_review_id: number;
    }> = [];
    const reviewUpdates = new Map<
      number,
      { grader: string; released: boolean; completed_by: string; completed_at: string }
    >();

    for (const review of reviews) {
      if (Math.random() > completionRate) continue;
      const author = authorFor(review.submission_id);
      if (!author) continue;
      for (const crit of criteriaMap.get(review.rubric_id) ?? []) {
        for (const { check, points, label: optLabel } of selectAppliedChecks(crit)) {
          const suffix = optLabel ? ` — ${optLabel}` : "";
          submissionComments.push({
            submission_id: review.submission_id,
            author,
            comment: `${check.name}${suffix}`,
            points,
            class_id,
            released: true,
            rubric_check_id: check.id,
            submission_review_id: review.id
          });
        }
      }
      const now = new Date().toISOString();
      reviewUpdates.set(review.id, { grader: author, released: true, completed_by: author, completed_at: now });
    }

    if (submissionComments.length > 0) {
      const batchSize = this.rateLimits["submission_comments"].batchSize || 50;
      for (const chunk of chunkArray(submissionComments, batchSize)) {
        const { error } = await this.rateLimitManager.trackAndLimit(
          "submission_comments",
          () => supabase.from("submission_comments").insert(chunk).select("id"),
          chunk.length
        );
        if (error) throw new Error(`Failed to insert ${label} comments: ${error.message}`);
      }
    }

    const updateEntries = Array.from(reviewUpdates.entries());
    for (const chunk of chunkArray(updateEntries, 5)) {
      await Promise.all(
        chunk.map(([reviewId, updateData]) =>
          this.rateLimitManager.trackAndLimit("submission_reviews", () =>
            supabase.from("submission_reviews").update(updateData).eq("id", reviewId).select("id")
          )
        )
      );
    }

    console.log(
      `   ✓ Completed ${reviewUpdates.size}/${reviews.length} ${label} (${submissionComments.length} comments)`
    );
  }

  /** Students self-assess their own latest submission (~65% participation). */
  protected async gradeSelfReviews(latestSubmissions: Array<SubmissionDataItem>, class_id: number) {
    const ownerBySubmission = new Map<number, string>();
    for (const s of latestSubmissions) {
      const owner = s.student?.private_profile_id ?? s.group?.members?.[0];
      if (owner) ownerBySubmission.set(s.submission_id, owner);
    }
    await this.applyAuxiliaryReviews({
      label: "student self-reviews",
      reviewRound: "self-review",
      latestSubmissions,
      class_id,
      authorFor: (submissionId) => ownerBySubmission.get(submissionId),
      completionRate: 0.65
    });
  }

  /** A second grader meta-grades a subset (~20%) of submissions ("grade the grading"). */
  protected async gradeMetaGradingReviews(
    latestSubmissions: Array<SubmissionDataItem>,
    instructors: TestingUser[],
    graders: TestingUser[],
    class_id: number
  ) {
    const metaGraders = [...instructors, ...graders.slice(0, Math.max(1, Math.floor(graders.length / 4)))];
    if (metaGraders.length === 0) return;

    // Meta-grading ("grade the grading") only makes sense once the primary grading
    // review is finished. Resolve each submission's completed primary grader so we
    // can (a) skip submissions whose primary review isn't done and (b) never assign
    // a grader to meta-grade their own review.
    const submissionIds = latestSubmissions.map((s) => s.submission_id);
    const submissionRows = await this.batchQuerySubmissions(submissionIds);
    const submissionByGradingReviewId = new Map<number, number>();
    for (const row of submissionRows) {
      if (row.grading_review_id) submissionByGradingReviewId.set(row.grading_review_id, row.id);
    }

    const primaryGraderBySubmission = new Map<number, string>();
    for (const chunk of chunkArray([...submissionByGradingReviewId.keys()], 200)) {
      const { data, error } = await supabase.from("submission_reviews").select("id, completed_by").in("id", chunk);
      if (error) throw new Error(`Failed to fetch primary reviews for meta-grading: ${error.message}`);
      for (const r of data ?? []) {
        const submissionId = submissionByGradingReviewId.get(r.id);
        // completed_by is only set once the primary grading review is complete.
        if (submissionId != null && r.completed_by) {
          primaryGraderBySubmission.set(submissionId, r.completed_by);
        }
      }
    }

    const eligibleSubmissions = latestSubmissions.filter((s) => primaryGraderBySubmission.has(s.submission_id));
    if (eligibleSubmissions.length === 0) {
      console.log("   No completed primary reviews to meta-grade");
      return;
    }

    await this.applyAuxiliaryReviews({
      label: "meta-grading reviews",
      reviewRound: "meta-grading-review",
      latestSubmissions: eligibleSubmissions,
      class_id,
      authorFor: (submissionId) => {
        const primaryGrader = primaryGraderBySubmission.get(submissionId);
        const eligible = metaGraders.filter((g) => g.private_profile_id !== primaryGrader);
        const pool = eligible.length > 0 ? eligible : metaGraders;
        return pool[Math.floor(Math.random() * pool.length)].private_profile_id;
      },
      completionRate: 0.2
    });
  }

  protected async createExtensionsAndRegradeRequests(
    submissionData: Array<{
      submission_id: number;
      assignment: { id: number; due_date: string };
      student?: TestingUser;
      group?: { id: number; name: string; memberCount: number; members: string[] };
    }>,
    _assignments: Array<{ id: number; title: string }>,
    graders: TestingUser[],
    class_id: number
  ) {
    console.log("\n⏰ Creating extensions and regrade requests...");

    // Pick students who will get extensions (10% of submissions)
    console.log("   Selecting submissions for extensions...");
    const submissionsForExtensions = new Set<number>();
    const numSubmissionsForExtensions = Math.floor(submissionData.length * 0.1); // 10% of submissions get extensions
    const shuffledSubmissions = [...submissionData].sort(() => Math.random() - 0.5);

    for (let i = 0; i < Math.min(numSubmissionsForExtensions, shuffledSubmissions.length); i++) {
      submissionsForExtensions.add(shuffledSubmissions[i].submission_id);
    }
    console.log(`   ✓ Selected ${submissionsForExtensions.size} submissions for extensions`);

    // Create due date exceptions (extensions) for selected submissions
    console.log("   Creating due date extensions...");

    // First, create array of all extension data to insert
    const extensionsToInsert = submissionData
      .filter(({ submission_id, student }) => student && submissionsForExtensions.has(submission_id))
      .map(({ assignment, student }) => ({
        assignment_id: assignment.id,
        student_id: student!.private_profile_id,
        class_id: class_id,
        hours: Math.floor(5000 / 60), // Convert minutes to hours
        creator_id: student!.private_profile_id,
        note: "Automatically granted extension for testing purposes"
      }));

    // Insert extensions in batches of 100
    const batchSize = this.rateLimits["assignment_due_date_exceptions"].batchSize || 100;
    for (let i = 0; i < extensionsToInsert.length; i += batchSize) {
      const batch = extensionsToInsert.slice(i, i + batchSize);

      await this.rateLimitManager.trackAndLimit("assignment_due_date_exceptions", () =>
        supabase.from("assignment_due_date_exceptions").insert(batch).select("id")
      );
    }

    console.log(`   ✓ Created ${extensionsToInsert.length} due date extensions`);

    // Create regrade requests for 20% of submissions at random
    console.log("   Creating regrade requests...");
    const statuses: Array<"opened" | "resolved" | "closed"> = ["opened", "resolved", "closed"];

    const numRegradeRequests = Math.max(Math.max(1, Math.floor(submissionData.length * 0.2)), 1000);
    // Shuffle the submissionData array and take first N items
    const shuffledSubmissionsForRegrades = submissionData
      .map((value) => ({ value, sort: Math.random() }))
      .sort((a, b) => a.sort - b.sort)
      .map(({ value }) => value)
      .slice(0, numRegradeRequests);

    // First, fetch existing comments for all submissions that we want to create regrade requests for
    const submissionIds = shuffledSubmissionsForRegrades.map(({ submission_id }) => submission_id);

    const comments = await supabase.from("submission_comments").select("*").in("submission_id", submissionIds);
    const submissionComments = comments.data || [];
    // Group comments by submission_id for easy lookup
    const commentsBySubmission = submissionComments.reduce(
      (acc, comment) => {
        if (!acc[comment.submission_id]) {
          acc[comment.submission_id] = [];
        }
        acc[comment.submission_id].push(comment);
        return acc;
      },
      {} as Record<number, Array<(typeof submissionComments)[number]>>
    );

    // Collect all regrade request data for batch insert
    const regradeRequestsData: Array<{
      submission_id: number;
      assignment_id: number;
      assignee: string;
      created_by: string;
      class_id: number;
      status: "opened" | "resolved" | "closed";
      resolved_at: string | null;
      resolved_by: string | null;
      submission_comment_id: number;
      initial_points: number | null;
      resolved_points: number | null;
      closed_points: number | null;
    }> = [];
    for (const { submission_id, assignment, student, group } of shuffledSubmissionsForRegrades) {
      const status = statuses[Math.floor(Math.random() * statuses.length)];
      const grader = graders[Math.floor(Math.random() * graders.length)];

      if (!student && !group) {
        console.log("No student or group found for submission", submission_id);
        continue;
      }

      // Get existing comments for this submission
      const submissionComments = commentsBySubmission[submission_id];
      if (!submissionComments || submissionComments.length === 0) {
        console.log(`No existing comments found for submission ${submission_id}, skipping regrade request`);
        continue;
      }

      // Randomly select one of the existing comments
      const selectedComment = submissionComments[Math.floor(Math.random() * submissionComments.length)];

      // Add regrade request data to batch
      regradeRequestsData.push({
        submission_id: submission_id,
        assignment_id: assignment.id,
        assignee: grader.private_profile_id,
        created_by: student ? student.private_profile_id : group ? group.members[0] : "",
        class_id: class_id,
        status: status,
        resolved_at: status !== "opened" ? new Date().toISOString() : null,
        resolved_by: status !== "opened" ? grader.private_profile_id : null,
        submission_comment_id: selectedComment.id, // Reference existing comment
        initial_points: selectedComment.points,
        resolved_points: status === "resolved" || status === "closed" ? Math.floor(Math.random() * 100) : null,
        closed_points: status === "closed" ? Math.floor(Math.random() * 100) : null
      });
    }

    // Perform batch insert if we have data
    if (regradeRequestsData.length > 0) {
      const BATCH_SIZE = this.rateLimits["submission_regrade_requests"].batchSize || 1;
      const regradeChunks = chunkArray(regradeRequestsData, BATCH_SIZE);

      console.log(`   Processing ${regradeRequestsData.length} regrade requests in ${regradeChunks.length} batches...`);

      for (let i = 0; i < regradeChunks.length; i++) {
        const chunk = regradeChunks[i];
        const { error: regradeError } = await this.rateLimitManager.trackAndLimit(
          "submission_regrade_requests",
          () => supabase.from("submission_regrade_requests").insert(chunk).select("id"),
          chunk.length
        );

        if (regradeError) {
          console.error(
            `Failed to insert regrade requests batch ${i + 1}/${regradeChunks.length}: ${regradeError.message}`
          );
          return;
        }
      }
    }

    console.log(`   ✓ Created ${regradeRequestsData.length} regrade requests`);

    // Log summary
    const openedCount = Math.round(regradeRequestsData.length * 0.33); // Approximate since we use random status
    const resolvedCount = Math.round(regradeRequestsData.length * 0.33);
    const closedCount = regradeRequestsData.length - openedCount - resolvedCount;
    console.log(`   Status breakdown: ~${openedCount} opened, ~${resolvedCount} resolved, ~${closedCount} closed`);
  }

  protected async createGradebookColumns(
    config: SeedingConfiguration,
    class_id: number,
    students: TestingUser[],
    assignments: Array<{ id: number; title: string }>
  ) {
    console.log(`\n📊 Creating gradebook columns using ${config.gradingScheme} scheme...`);

    if (config.gradingScheme === "specification") {
      await this.createSpecificationGradingColumns(class_id, students, assignments);
    } else {
      await this.createCurrentGradingColumns(class_id, students, config.numManualGradedColumns || 0);
    }

    if (config.columnGroupFixtures) {
      await this.createColumnGroupFixtures(class_id, students);
    }
  }

  // Helper method to create specification grading scheme columns
  private async createSpecificationGradingColumns(
    class_id: number,
    students: TestingUser[],
    assignments: Array<{ id: number; title: string }>
  ) {
    console.log("   Creating specification grading scheme columns...");

    // Create skill columns (12 skills)
    const skillColumns = [];
    for (let i = 1; i <= 12; i++) {
      const skillColumn = await this.createGradebookColumn({
        class_id,
        name: `Skill #${i}`,
        description: `Score for skill #${i}`,
        slug: `skill-${i}`,
        max_score: 2,
        sort_order: 1 + i
      });

      // Update render expression separately
      await supabase
        .from("gradebook_columns")
        .update({ render_expression: 'customLabel(score,[2,"Meets";1,"Approach";0,"Not"])' })
        .eq("id", skillColumn.id);
      skillColumns.push(skillColumn);
    }

    // Create expectation level columns
    const skillColumnIds = skillColumns.map((col) => col.id);
    await this.createGradebookColumn({
      class_id,
      name: "Skills Meeting Expectations",
      description: "Total number of skills at meets expectations level",
      slug: "meets-expectations",
      score_expression: 'countif(gradebook_columns("skill-*"), f(x) = x.score == 2)',
      max_score: 12,
      dependencies: { gradebook_columns: skillColumnIds },
      sort_order: 14
    });

    await this.createGradebookColumn({
      class_id,
      name: "Skills Approaching Expectations",
      description: "Total number of skills at approaching expectations level",
      slug: "approaching-expectations",
      score_expression: 'countif(gradebook_columns("skill-*"), f(x) = x.score == 1)',
      max_score: 12,
      dependencies: { gradebook_columns: skillColumnIds },
      sort_order: 15
    });

    await this.createGradebookColumn({
      class_id,
      name: "Skills Not Meeting Expectations",
      description: "Total number of skills at does not meet expectations level",
      slug: "does-not-meet-expectations",
      score_expression: 'countif(gradebook_columns("skill-*"), f(x) = not x.is_missing and x.score == 0)',
      max_score: 12,
      dependencies: { gradebook_columns: skillColumnIds },
      sort_order: 16
    });

    await this.createGradebookColumn({
      class_id,
      name: "Total Labs",
      description: "Total number of labs",
      slug: "total-labs",
      score_expression: "countif(gradebook_columns('assignment-lab-*'), f(x) = not x.is_missing and x.score>0)",
      max_score: 10
    });

    await this.createGradebookColumn({
      class_id,
      name: "Average HW",
      description: "Average of all (non-lab) homework assignments",
      // Non-lab assignments are slugged `assignment-assignment-*` by the assignment→column trigger.
      slug: "average.hw",
      score_expression: "mean(gradebook_columns('assignment-assignment-*'))",
      max_score: 100,
      sort_order: 17
    });

    // Drop-lowest: average the lab scores after dropping the lowest two.
    await this.createGradebookColumn({
      class_id,
      name: "Labs (drop lowest 2)",
      description: "Average of lab scores after dropping each student's two lowest labs",
      slug: "labs-drop-lowest",
      score_expression: "mean(drop_lowest(gradebook_columns('assignment-lab-*'), 2))",
      max_score: 100,
      sort_order: 18
    });

    // Instructor-only column: hidden from students (e.g. a manual curve adjustment).
    await this.createGradebookColumn({
      class_id,
      name: "Curve Adjustment (instructor-only)",
      description: "Manual curve points applied by the instructor. Hidden from students until released.",
      slug: "curve-adjustment",
      max_score: 5,
      instructor_only: true,
      sort_order: 19
    });

    // A released, frozen snapshot column students can already see.
    const midtermColumn = await this.createGradebookColumn({
      class_id,
      name: "Midterm Standing (released)",
      description: "Snapshot of standing at the midterm, released to students.",
      slug: "midterm-standing",
      score_expression: 'countif(gradebook_columns("skill-*"), f(x) = x.score == 2)',
      max_score: 12,
      released: true,
      sort_order: 20
    });
    await supabase
      .from("gradebook_columns")
      .update({ render_expression: 'customLabel(score,[8,"On track";5,"At risk";0,"Off track"])' })
      .eq("id", midtermColumn.id);

    // Create final grade column
    const finalColumn = await this.createGradebookColumn({
      class_id,
      name: "Final Score",
      description: `Grades will be primarily assigned by achievement levels of the course Skills, with required grade thresholds on HW for each letter grade, and + (other than A) given for participation in 8 or more out of 10 labs, - given for participating in fewer than 6 out of ten labs.
Grade | Skills Needed | HW Needed
-- | -- | --
A | Meets expectations on 10+/12, Approaching expectations on remainder | 85% or better
B | Meets expectations on 8+/12, Approaching expectations on remainder | 75% or better
C | Meets expectations on 5+/12, Approaching expectations on remainder | 65% or better
D | Approaching expectations or better on 9+/12 | 55% or better`,
      slug: "final",
      score_expression: `CriteriaA = gradebook_columns("meets-expectations") >= 10 and gradebook_columns("does-not-meet-expectations") == 0 and gradebook_columns("average.hw") >= 85
CriteriaB = gradebook_columns("meets-expectations") >= 8 and gradebook_columns("does-not-meet-expectations") == 0 and gradebook_columns("average.hw") >= 75
CriteriaC = gradebook_columns("meets-expectations") >= 5 and gradebook_columns("does-not-meet-expectations") == 0 and gradebook_columns("average.hw") >= 65
CriteriaD = gradebook_columns("approaching-expectations") >= 9 and gradebook_columns("does-not-meet-expectations") == 0 and gradebook_columns("average.hw") >= 55
CriteriaPlus = gradebook_columns("total-labs") >= 8
CriteriaMinus = gradebook_columns("total-labs") < 6
letter = case_when([CriteriaA, 95;
CriteriaB, 85;
CriteriaC, 75;
CriteriaD, 65;
true, 0])
mod = case_when([CriteriaPlus, 3;
CriteriaMinus, -3;
true, 0])
final = max(letter + mod, 0)
final;`,
      max_score: 100,
      sort_order: 34
    });

    // Update render expression separately
    await supabase.from("gradebook_columns").update({ render_expression: "letter(score)" }).eq("id", finalColumn.id);

    // Set scores for skill columns using specified distribution
    console.log("   Setting skill column scores...");
    const shuffledStudents = [...students].sort(() => Math.random() - 0.5);
    const excellent = shuffledStudents.slice(0, Math.floor(students.length * 0.9)); // 90%
    const good = shuffledStudents.slice(Math.floor(students.length * 0.9), Math.floor(students.length * 0.95)); // 5%

    for (let i = 0; i < skillColumns.length; i++) {
      const skillColumn = skillColumns[i];

      // Create custom score distribution for this skill
      const customScores = students.map((student, index) => {
        const studentCategory =
          index < excellent.length ? "excellent" : index < excellent.length + good.length ? "good" : "random";

        if (studentCategory === "excellent") {
          // 90% of students: 10+ skills at 2, none at 0
          if (i < 10) {
            return Math.random() < 0.9 ? 2 : 1; // First 10 skills: mostly 2s, some 1s
          } else {
            return Math.random() < 0.7 ? 2 : 1; // Remaining 2 skills: mix of 1s and 2s
          }
        } else if (studentCategory === "good") {
          // 5% of students: 8-9 skills at 2, none at 0
          if (i < 8) {
            return Math.random() < 0.85 ? 2 : 1; // First 8 skills: mostly 2s, some 1s
          } else if (i < 10) {
            return Math.random() < 0.5 ? 2 : 1; // Skills 9-10: mix of 1s and 2s
          } else {
            return Math.random() < 0.3 ? 2 : 1; // Remaining skills: mostly 1s
          }
        } else {
          // 5% of students: completely random distribution
          return [0, 1, 2][Math.floor(Math.random() * 3)];
        }
      });

      // Set custom scores for this skill column
      await this.setCustomGradebookColumnScores({
        class_id,
        gradebook_column_id: skillColumn.id,
        students,
        customScores
      });

      const avgScore = customScores.reduce((sum, s) => sum + s, 0) / customScores.length;
      console.log(`   ✓ Set ${skillColumn.name} scores: avg=${avgScore.toFixed(2)}`);
    }

    console.log(`   ✓ Created specification grading scheme with ${skillColumns.length} skills and aggregate columns`);
  }

  /**
   * Extra gradebook columns that exercise column groups. They began as the gradebook for the
   * CS 4535 "gradebook column groups" onboarding assignment, written when grouping was derived at
   * render time from the slug prefix plus a contiguity check on sort_order. Groups are now stored
   * (gradebook_column_groups, docs/adr/gradebook-column-groups-and-topics.md), and seed() runs the
   * same auto-group a course gets when an instructor turns groups on. So a seeded class shows the
   * stored groups with the auto-group corrections applied: the quiz-3 hole no longer splits the
   * quizzes, and "Ai" becomes "AI Usage Logs". Turn the gradebook-column-groups feature off for
   * the class to see the slug-guessed layout these columns were designed to break.
   *
   * The stock templates show neither real groups nor the heuristic going wrong.
   * createAssignments alternates labs and non-labs, so `assignment-lab-*` and
   * `assignment-assignment-*` columns interleave and each one lands in
   * a group of one; `skill-*` is the only multi-column group a seeded gradebook has ever had.
   *
   * What this adds:
   *   - exam-1..3        a third real family, so there is something worth collapsing
   *   - quiz-1,2,4,5     a family with a hole in sort_order where quiz-3 used to be. The slug
   *                      heuristic renders it as two groups, both titled "Quiz"
   *   - attendance       no "-" in the slug, so it is its own group of one
   *   - ai-usage-log-*   a family the heuristic titles "Ai"
   *   - assignment-final two slug parts, so it misses the assignment special case (which wants
   *                      three) and files under "Assignment" rather than "Final"
   *
   * It then renumbers sort_order across the whole gradebook. The layout has to be identical on
   * every run, because the assignment is graded on a backfill and a backfill can't be checked
   * against a gradebook that reshuffles (the SQL harnesses in tests/manual pin the same layout);
   * the renumber is also what clusters the lab and
   * assignment columns the assignment trigger created interleaved.
   *
   * quiz-3 is created and then deleted the same way the gradebook UI deletes a column (scores
   * first, then the column) rather than being skipped, so the hole in sort_order is one the
   * product can actually produce. Nothing here is a column an instructor couldn't have made.
   */
  private async createColumnGroupFixtures(class_id: number, students: TestingUser[]) {
    console.log("   Creating column-group fixtures (CS 4535 onboarding assignment)...");

    const scoreTargets: Array<{ id: number; averageScore: number; maxScore: number }> = [];

    for (const i of [1, 2, 3]) {
      const col = await this.createGradebookColumn({
        class_id,
        name: `Exam ${i}`,
        description: `Exam ${i}, graded on paper and entered by hand`,
        slug: `exam-${i}`,
        max_score: 100
      });
      scoreTargets.push({ id: col.id, averageScore: 78, maxScore: 100 });
    }

    // quiz-3 exists for now; it is deleted below to leave the gap in sort_order.
    for (const i of [1, 2, 3, 4, 5]) {
      await this.createGradebookColumn({
        class_id,
        name: `Quiz ${i}`,
        description: `Weekly quiz ${i}`,
        slug: `quiz-${i}`,
        max_score: 10
      });
    }

    const attendance = await this.createGradebookColumn({
      class_id,
      name: "Attendance",
      description: "Share of class sessions attended",
      slug: "attendance",
      max_score: 25
    });
    scoreTargets.push({ id: attendance.id, averageScore: 21, maxScore: 25 });

    for (const i of [1, 2]) {
      const col = await this.createGradebookColumn({
        class_id,
        name: `AI Usage Log ${i}`,
        description: `Reflection on agent use for milestone ${i}`,
        slug: `ai-usage-log-${i}`,
        max_score: 5
      });
      scoreTargets.push({ id: col.id, averageScore: 4.2, maxScore: 5 });
    }

    const finalProject = await this.createGradebookColumn({
      class_id,
      name: "Final Project",
      description: "Team project, graded from the studio rubric",
      slug: "assignment-final",
      max_score: 100
    });
    scoreTargets.push({ id: finalProject.id, averageScore: 83, maxScore: 100 });

    await this.renumberGradebookColumnsForGrouping(class_id);
    await this.deleteGradebookColumnBySlug(class_id, "quiz-3");

    // Quiz scores are set after the delete so quiz-3 never gets any (the delete path has to
    // clear gradebook_column_students first, and there is no reason to make it do more work).
    const { data: quizColumns } = await supabase
      .from("gradebook_columns")
      .select("id")
      .eq("class_id", class_id)
      .like("slug", "quiz-%");
    for (const col of quizColumns ?? []) {
      scoreTargets.push({ id: col.id, averageScore: 8, maxScore: 10 });
    }

    for (const target of scoreTargets) {
      await this.setGradebookColumnScores({
        class_id,
        gradebook_column_id: target.id,
        students,
        averageScore: target.averageScore,
        standardDeviation: target.maxScore / 8,
        maxScore: target.maxScore
      });
    }

    const { data: layout } = await supabase
      .from("gradebook_columns")
      .select("slug, sort_order")
      .eq("class_id", class_id)
      .order("sort_order", { ascending: true });
    console.log(`   ✓ Column-group fixtures in place. Layout (${layout?.length ?? 0} columns):`);
    console.log(`     ${(layout ?? []).map((c) => `${c.sort_order}:${c.slug}`).join(" ")}`);
  }

  /**
   * Give every column in a class a deterministic sort_order, grouping each slug family together.
   *
   * Assignment-backed columns arrive in whatever order createAssignments made them, which
   * interleaves labs and homework, and the columns the grading-scheme helpers add carry
   * hard-coded sort_orders that collide with those. The result is stable within one run and
   * different across runs, which is no use to an assignment graded on a backfill.
   *
   * The rewrite goes one column at a time rather than in bulk because
   * gradebook_columns_enforce_sort_order treats an UPDATE of sort_order as a move: it opens a
   * slot at the target and closes the gap left behind. Placing columns in order means each one
   * moves down into a position below every column already placed, which is the case that
   * trigger handles correctly.
   */
  private async renumberGradebookColumnsForGrouping(class_id: number) {
    const { data: columns, error } = await supabase
      .from("gradebook_columns")
      .select("id, slug, sort_order")
      .eq("class_id", class_id);
    if (error || !columns) {
      throw new Error(`Failed to read gradebook columns for class ${class_id}: ${error?.message}`);
    }

    // Families in the left-to-right order an instructor would read them. Anything unmatched
    // (code-walk columns, say) sorts to the end and keeps its relative order.
    const families: Array<(slug: string) => boolean> = [
      (slug) => /^assignment-lab-\d+$/.test(slug),
      (slug) => /^assignment-assignment-\d+$/.test(slug),
      (slug) => /^exam-\d+$/.test(slug),
      (slug) => /^quiz-\d+$/.test(slug),
      (slug) => /^skill-\d+$/.test(slug),
      (slug) => ["meets-expectations", "approaching-expectations", "does-not-meet-expectations"].includes(slug),
      (slug) => ["average.hw", "labs-drop-lowest", "total-labs"].includes(slug),
      (slug) => ["curve-adjustment", "midterm-standing"].includes(slug),
      (slug) => slug === "attendance",
      (slug) => /^ai-usage-log-\d+$/.test(slug),
      (slug) => slug === "assignment-final",
      (slug) => slug === "final"
    ];
    const familyRank = (slug: string) => {
      const index = families.findIndex((matches) => matches(slug));
      return index === -1 ? families.length : index;
    };
    const trailingNumber = (slug: string) => {
      const match = slug.match(/-(\d+)$/);
      return match ? Number(match[1]) : Number.MAX_SAFE_INTEGER;
    };

    const ordered = [...columns].sort((a, b) => {
      const slugA = a.slug ?? "";
      const slugB = b.slug ?? "";
      return (
        familyRank(slugA) - familyRank(slugB) ||
        trailingNumber(slugA) - trailingNumber(slugB) ||
        (a.sort_order ?? 0) - (b.sort_order ?? 0) ||
        a.id - b.id
      );
    });

    for (const [position, column] of ordered.entries()) {
      const { data: current } = await supabase
        .from("gradebook_columns")
        .select("sort_order")
        .eq("id", column.id)
        .single();
      if (current?.sort_order === position) continue;
      const { error: updateError } = await supabase
        .from("gradebook_columns")
        .update({ sort_order: position })
        .eq("id", column.id);
      if (updateError) {
        throw new Error(`Failed to set sort_order ${position} on column ${column.slug}: ${updateError.message}`);
      }
    }
  }

  /**
   * Delete one column the way the gradebook UI does it: clear the per-student score rows the
   * insert trigger created, then the column itself. Nothing closes the hole this leaves in
   * sort_order, which is the point — that hole is what fragments the group after it.
   */
  private async deleteGradebookColumnBySlug(class_id: number, slug: string) {
    const { data: column, error } = await supabase
      .from("gradebook_columns")
      .select("id")
      .eq("class_id", class_id)
      .eq("slug", slug)
      .single();
    if (error || !column) {
      throw new Error(`Cannot delete gradebook column ${slug} in class ${class_id}: ${error?.message}`);
    }

    const { error: scoresError } = await supabase
      .from("gradebook_column_students")
      .delete()
      .eq("gradebook_column_id", column.id);
    if (scoresError) {
      throw new Error(`Failed to clear scores for gradebook column ${slug}: ${scoresError.message}`);
    }

    const { error: deleteError } = await supabase.from("gradebook_columns").delete().eq("id", column.id);
    if (deleteError) {
      throw new Error(`Failed to delete gradebook column ${slug}: ${deleteError.message}`);
    }
    console.log(`   ✓ Deleted ${slug}, leaving a gap in sort_order`);
  }

  // Helper method to create current grading scheme columns
  private async createCurrentGradingColumns(class_id: number, students: TestingUser[], numManualGradedColumns: number) {
    console.log("   Creating current grading scheme columns...");

    // Create manual graded columns if specified
    const manualGradedColumns: Array<{
      id: number;
      name: string;
      slug: string;
      max_score: number | null;
      score_expression: string | null;
    }> = [];

    if (numManualGradedColumns > 0) {
      console.log(`   Creating ${numManualGradedColumns} manual graded columns...`);

      for (let i = 1; i <= numManualGradedColumns; i++) {
        const columnName = `Manual Grade ${i}`;
        const columnSlug = `manual-grade-${i}`;

        const manualColumn = await this.createGradebookColumn({
          class_id,
          name: columnName,
          description: `Manual grading column ${i}`,
          slug: columnSlug,
          max_score: 100,
          sort_order: 1000 + i
        });

        manualGradedColumns.push(manualColumn);
      }

      console.log(`   ✓ Created ${manualGradedColumns.length} manual graded columns`);
    }

    const participationColumn = await this.createGradebookColumn({
      class_id,
      name: "Participation",
      description: "Overall class participation score",
      slug: "participation",
      max_score: 100,
      sort_order: 1000
    });

    await this.createGradebookColumn({
      class_id,
      name: "Average HW",
      description: "Average of all homework assignments",
      slug: "average.hw",
      score_expression: "mean(gradebook_columns('assignment-assignment-*'))",
      max_score: 100,
      sort_order: 2
    });

    await this.createGradebookColumn({
      class_id,
      name: "Average Lab Assignments",
      description: "Average of all lab assignments",
      slug: "average-lab-assignments",
      score_expression: "mean(gradebook_columns('assignment-lab-*'))",
      max_score: 100,
      sort_order: 3
    });

    await this.createGradebookColumn({
      class_id,
      name: "Final Grade",
      description: "Calculated final grade",
      slug: "final-grade",
      score_expression:
        "gradebook_columns('average-lab-assignments') * 0.4 + gradebook_columns('average-assignments') * 0.5 + gradebook_columns('participation') * 0.1",
      max_score: 100,
      sort_order: 999
    });

    console.log(
      `   ✓ Created ${4 + manualGradedColumns.length} gradebook columns (${4} standard + ${manualGradedColumns.length} manual)`
    );

    // Set scores for the participation column using normal distribution
    console.log("   Setting scores for gradebook columns...");
    const participationStats = await this.setGradebookColumnScores({
      class_id,
      gradebook_column_id: participationColumn.id,
      students,
      averageScore: 85,
      standardDeviation: 12,
      maxScore: 100
    });
    console.log(
      `   ✓ Set participation scores: avg=${participationStats.averageActual}, min=${participationStats.minScore}, max=${participationStats.maxScore}`
    );

    // Set scores for manual graded columns using normal distribution
    if (manualGradedColumns.length > 0) {
      console.log("   Setting scores for manual graded columns...");
      for (const manualColumn of manualGradedColumns) {
        const manualStats = await this.setGradebookColumnScores({
          class_id,
          gradebook_column_id: manualColumn.id,
          students,
          averageScore: 80 + Math.random() * 20, // Random average between 80-100
          standardDeviation: 10 + Math.random() * 10, // Random deviation between 10-20
          maxScore: 100
        });
        console.log(
          `\n   ✓ Set ${manualColumn.name} scores: avg=${manualStats.averageActual}, min=${manualStats.minScore}, max=${manualStats.maxScore}`
        );
      }
    }

    return manualGradedColumns;
  }

  // Helper method to create a gradebook column
  private async createGradebookColumn({
    class_id,
    name,
    description,
    slug,
    max_score,
    score_expression,
    dependencies,
    released = false,
    instructor_only = false,
    sort_order
  }: {
    class_id: number;
    name: string;
    description?: string;
    slug: string;
    max_score?: number;
    score_expression?: string;
    dependencies?: { assignments?: number[]; gradebook_columns?: number[] };
    released?: boolean;
    instructor_only?: boolean;
    sort_order?: number;
  }): Promise<{
    id: number;
    name: string;
    slug: string;
    max_score: number | null;
    score_expression: string | null;
  }> {
    // Get the gradebook for this class
    const { data: gradebook, error: gradebookError } = await supabase
      .from("gradebooks")
      .select("id")
      .eq("class_id", class_id)
      .single();

    if (gradebookError || !gradebook) {
      throw new Error(`Failed to find gradebook for class ${class_id}: ${gradebookError?.message}`);
    }

    // Create the gradebook column
    const { data: column, error: columnError } = await this.rateLimitManager.trackAndLimit("gradebook_columns", () =>
      supabase
        .from("gradebook_columns")
        .insert({
          class_id,
          gradebook_id: gradebook.id,
          name,
          description,
          slug,
          max_score,
          score_expression,
          dependencies,
          released,
          instructor_only,
          sort_order
        })
        .select("id, name, slug, max_score, score_expression")
    );
    console.log("Column inserted");
    if (columnError) {
      throw new Error(`Failed to create gradebook column ${name}: ${columnError.message}`);
    }

    return column[0];
  }

  // Helper method to set custom scores for students in a gradebook column
  private async setCustomGradebookColumnScores({
    class_id,
    gradebook_column_id,
    students,
    customScores
  }: {
    class_id: number;
    gradebook_column_id: number;
    students: TestingUser[];
    customScores: number[];
  }): Promise<void> {
    // Get the gradebook_id for this class
    const { data: gradebook, error: gradebookError } = await supabase
      .from("gradebooks")
      .select("id")
      .eq("class_id", class_id)
      .single();

    if (gradebookError || !gradebook) {
      throw new Error(`Failed to find gradebook for class ${class_id}: ${gradebookError?.message}`);
    }

    // Get existing gradebook column student records
    const existingRecords: { id: number; student_id: string }[] = [];
    let page = 0;
    const pageSize = 500;

    while (true) {
      const { data: pageData, error: fetchError } = await this.rateLimitManager.trackAndLimit(
        "gradebook_column_students",
        () =>
          supabase
            .from("gradebook_column_students")
            .select("id, student_id")
            .eq("gradebook_column_id", gradebook_column_id)
            .eq("is_private", true)
            .range(page * pageSize, (page + 1) * pageSize - 1)
      );

      if (fetchError) {
        throw new Error(`Failed to fetch existing gradebook column students: ${fetchError.message}`);
      }

      if (!pageData || pageData.length === 0) {
        break;
      }

      existingRecords.push(...pageData);

      // If we got less than the page size, we've reached the end
      if (pageData.length < pageSize) {
        break;
      }

      page++;
    }

    if (!existingRecords || existingRecords.length === 0) {
      throw new Error(`No existing gradebook column student records found for column ${gradebook_column_id}`);
    }

    const updatePromises = students.map(async (student, index) => {
      const existingRecord = existingRecords.find((record) => record.student_id === student.private_profile_id);
      if (!existingRecord) {
        console.warn(`No gradebook column student record found for student ${student.email}`);
        return;
      }

      const { error: updateError } = await this.rateLimitManager.trackAndLimit("gradebook_column_students", () =>
        supabase
          .from("gradebook_column_students")
          .update({ score: customScores[index] })
          .eq("id", existingRecord.id)
          .select("id")
      );

      if (updateError) {
        throw new Error(`Failed to update score for student ${student.email}: ${updateError.message}`);
      }
    });

    await Promise.all(updatePromises);
  }

  // Helper method to set scores for students in a gradebook column using normal distribution
  private async setGradebookColumnScores({
    class_id,
    gradebook_column_id,
    students,
    averageScore,
    standardDeviation = 15,
    maxScore = 100
  }: {
    class_id: number;
    gradebook_column_id: number;
    students: TestingUser[];
    averageScore: number;
    standardDeviation?: number;
    maxScore?: number;
  }): Promise<{
    updatedCount: number;
    averageActual: number;
    minScore: number;
    maxScore: number;
  }> {
    // Generate scores using normal distribution
    const scores = students.map(() => {
      // Generate normal distribution using Box-Muller transform
      const u1 = Math.random();
      const u2 = Math.random();
      const z0 = Math.sqrt(-2.0 * Math.log(u1)) * Math.cos(2.0 * Math.PI * u2);

      // Apply to our distribution
      let score = averageScore + z0 * standardDeviation;

      // Clamp to valid range (0 to maxScore)
      score = Math.max(0, Math.min(maxScore, score));

      return Math.round(score * 100) / 100; // Round to 2 decimal places
    });

    // Get the gradebook_id for this class
    const { data: gradebook, error: gradebookError } = await supabase
      .from("gradebooks")
      .select("id")
      .eq("class_id", class_id)
      .single();

    if (gradebookError || !gradebook) {
      throw new Error(`Failed to find gradebook for class ${class_id}: ${gradebookError?.message}`);
    }

    // Get existing gradebook column student records
    const { data: existingRecords, error: fetchError } = await supabase
      .from("gradebook_column_students")
      .select("id, student_id")
      .eq("gradebook_column_id", gradebook_column_id)
      .eq("is_private", true);

    if (fetchError) {
      throw new Error(`Failed to fetch existing gradebook column students: ${fetchError.message}`);
    }

    if (!existingRecords || existingRecords.length === 0) {
      throw new Error(`No existing gradebook column student records found for column ${gradebook_column_id}`);
    }

    // Update scores for each student individually
    const updatePromises = students.map(async (student, index) => {
      const existingRecord = existingRecords.find((record) => record.student_id === student.private_profile_id);
      if (!existingRecord) {
        console.warn(`No gradebook column student record found for student ${student.email}`);
        return;
      }

      const { error: updateError } = await this.rateLimitManager.trackAndLimit("gradebook_column_students", () =>
        supabase
          .from("gradebook_column_students")
          .update({ score: scores[index] })
          .eq("id", existingRecord.id)
          .select("id")
      );

      if (updateError) {
        throw new Error(`Failed to update score for student ${student.email}: ${updateError.message}`);
      }
    });

    await Promise.all(updatePromises);

    // Calculate statistics
    const actualAverage = scores.reduce((sum, score) => sum + score, 0) / scores.length;
    const minScore = Math.min(...scores);
    const maxActualScore = Math.max(...scores);

    return {
      updatedCount: students.length,
      averageActual: Math.round(actualAverage * 100) / 100,
      minScore: Math.round(minScore * 100) / 100,
      maxScore: Math.round(maxActualScore * 100) / 100
    };
  }

  protected async createHelpRequests(
    config: HelpRequestConfig,
    class_id: number,
    students: TestingUser[],
    instructors: TestingUser[],
    graders: TestingUser[]
  ) {
    const fixtures = this.config.demoFixtures?.helpRequests;
    if (fixtures && fixtures.length > 0) {
      await this.createHelpRequestsFromFixtures(fixtures, class_id, students, instructors, graders);
      return;
    }
    console.log(`\n🆘 Creating ${config.numHelpRequests} help requests...`);

    // First, create a help queue if it doesn't exist
    const { data: existingQueue } = await supabase.from("help_queues").select("id").eq("class_id", class_id).single();

    let queueId: number;
    if (existingQueue) {
      queueId = existingQueue.id;
    } else {
      const { data: queueData, error: queueError } = await supabase
        .from("help_queues")
        .insert({
          class_id: class_id,
          name: "Office Hours",
          description: "General office hours help queue",
          depth: 1,
          queue_type: "video"
        })
        .select("id")
        .single();

      if (queueError) {
        throw new Error(`Failed to create help queue: ${queueError.message}`);
      }
      queueId = queueData.id;
    }

    // Pull a pool of real submissions (with a file) so help requests can reference
    // the student's code + assignment — "the queue knows about the student's code".
    const { data: submissionPool } = await supabase
      .from("submissions")
      .select("id, assignment_id, profile_id, assignment_group_id, submission_files(id)")
      .eq("class_id", class_id)
      .not("assignment_id", "is", null)
      .limit(400);
    const linkableSubmissions = (submissionPool ?? []).filter((s) => s.assignment_id != null);
    type LinkableSubmission = (typeof linkableSubmissions)[number];

    // Map each student to the groups they belong to so a help request can only ever
    // reference the requester's own code (their individual or group submissions),
    // never an unrelated student's work.
    const { data: groupMemberships } = await supabase
      .from("assignment_groups_members")
      .select("profile_id, assignment_group_id")
      .eq("class_id", class_id);
    const groupIdsByProfile = new Map<string, Set<number>>();
    for (const m of groupMemberships ?? []) {
      if (m.profile_id == null || m.assignment_group_id == null) continue;
      if (!groupIdsByProfile.has(m.profile_id)) groupIdsByProfile.set(m.profile_id, new Set());
      groupIdsByProfile.get(m.profile_id)!.add(m.assignment_group_id);
    }

    const pickSubmission = (creatorProfileId: string): LinkableSubmission | null => {
      const groupIds = groupIdsByProfile.get(creatorProfileId);
      const candidates = linkableSubmissions.filter(
        (s) =>
          s.profile_id === creatorProfileId || (s.assignment_group_id != null && groupIds?.has(s.assignment_group_id))
      );
      return candidates.length > 0 ? candidates[Math.floor(Math.random() * candidates.length)] : null;
    };

    // Create help requests in batches
    const BATCH_SIZE = 50;
    const helpRequestBatches = chunkArray(
      Array.from({ length: config.numHelpRequests }, (_, i) => i),
      BATCH_SIZE
    );

    let totalCreated = 0;
    let totalResolved = 0;
    let globalIndex = 0; // Track global index across batches

    // Helper function to generate skewed duration (1-40 minutes, skewed toward shorter times)
    const generateSkewedDurationMinutes = (): number => {
      // Use power function to skew toward lower values (0-1 range)
      const skewed = Math.pow(Math.random(), 2);
      // Scale to 1-40 minutes
      return Math.floor(skewed * 39) + 1;
    };

    for (const batch of helpRequestBatches) {
      console.log(
        `  Creating help requests batch ${helpRequestBatches.indexOf(batch) + 1}/${helpRequestBatches.length}...`
      );

      const batchPromises = batch.map(async () => {
        // Determine if this request should be resolved (exactly half)
        const isResolved = globalIndex < Math.floor(config.numHelpRequests / 2);
        globalIndex++;

        // Select a random student as the creator
        const creator = students[Math.floor(Math.random() * students.length)];
        const isPrivate = Math.random() < 0.3; // 30% chance of being private
        const status = isResolved ? "resolved" : "open";

        // Select a random help request template
        const messageTemplate = HELP_REQUEST_TEMPLATES[Math.floor(Math.random() * HELP_REQUEST_TEMPLATES.length)];

        // For resolved requests, select a random TA (grader) to resolve it
        const resolver = isResolved && graders.length > 0 ? graders[Math.floor(Math.random() * graders.length)] : null;

        // Calculate resolved_at timestamp (reused for work sessions)
        const resolvedAt = isResolved ? new Date(Date.now() - Math.random() * 7 * 24 * 60 * 60 * 1000) : null;

        // ~60% of requests reference the requester's own submission + code.
        const linkedSubmission = Math.random() < 0.6 ? pickSubmission(creator.private_profile_id) : null;

        // Create the help request
        const { data: helpRequestData, error: helpRequestError } = await this.rateLimitManager.trackAndLimit(
          "help_requests",
          () =>
            supabase
              .from("help_requests")
              .insert({
                class_id: class_id,
                help_queue: queueId,
                request: messageTemplate,
                is_private: isPrivate,
                status: status,
                created_by: creator.private_profile_id,
                assignee: isResolved && resolver ? resolver.private_profile_id : null,
                resolved_by: isResolved && resolver ? resolver.private_profile_id : null,
                resolved_at: resolvedAt ? resolvedAt.toISOString() : null,
                referenced_submission_id: linkedSubmission ? linkedSubmission.id : null
              })
              .select("id")
        );

        if (helpRequestError) {
          throw new Error(`Failed to create help request: ${helpRequestError.message}`);
        }

        const helpRequestId = helpRequestData[0].id;

        // Attach a file/line reference so staff see the failing code before they say hello.
        if (linkedSubmission) {
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          const files = (linkedSubmission as any).submission_files as Array<{ id: number }> | undefined;
          const fileId = files && files.length > 0 ? files[0].id : null;
          await this.rateLimitManager.trackAndLimit("help_request_students", () =>
            supabase
              .from("help_request_file_references")
              .insert({
                help_request_id: helpRequestId,
                class_id: class_id,
                assignment_id: linkedSubmission.assignment_id,
                submission_id: linkedSubmission.id,
                submission_file_id: fileId,
                line_number: fileId ? Math.floor(Math.random() * 40) + 1 : null
              })
              .select("id")
          );
        }

        // Add the creator as a member
        await this.rateLimitManager.trackAndLimit("help_request_students", () =>
          supabase
            .from("help_request_students")
            .insert({
              help_request_id: helpRequestId,
              profile_id: creator.private_profile_id,
              class_id: class_id
            })
            .select("id")
        );

        // Add additional members (1 to maxMembersPerRequest total members)
        const numMembers = Math.floor(Math.random() * config.maxMembersPerRequest) + 1;
        const additionalMembers = Math.min(numMembers - 1, students.length - 1); // -1 because creator is already added

        if (additionalMembers > 0) {
          const availableStudents = students.filter((s) => s.private_profile_id !== creator.private_profile_id);
          const selectedMembers = availableStudents.sort(() => Math.random() - 0.5).slice(0, additionalMembers);

          const memberInserts = selectedMembers.map((student) => ({
            help_request_id: helpRequestId,
            profile_id: student.private_profile_id,
            class_id: class_id
          }));

          if (memberInserts.length > 0) {
            await this.rateLimitManager.trackAndLimit(
              "help_request_students",
              () => supabase.from("help_request_students").insert(memberInserts).select("id"),
              memberInserts.length
            );
          }
        }

        // Create replies (messages)
        const numReplies =
          Math.floor(Math.random() * (config.maxRepliesPerRequest - config.minRepliesPerRequest + 1)) +
          config.minRepliesPerRequest;

        if (numReplies > 0) {
          const allParticipants = [creator, ...instructors];
          const messageInserts: Array<{
            help_request_id: number;
            author: string;
            message: string;
            class_id: number;
            instructors_only: boolean;
            created_at: string;
          }> = [];

          for (let i = 0; i < numReplies; i++) {
            const isFromInstructor = Math.random() < 0.4; // 40% chance message is from instructor
            const sender = isFromInstructor
              ? instructors[Math.floor(Math.random() * instructors.length)]
              : allParticipants[Math.floor(Math.random() * allParticipants.length)];

            const replyTemplate = HELP_REQUEST_REPLIES[Math.floor(Math.random() * HELP_REQUEST_REPLIES.length)];
            const messageTime = new Date(Date.now() - Math.random() * 7 * 24 * 60 * 60 * 1000); // Random time in last 7 days

            messageInserts.push({
              help_request_id: helpRequestId,
              author: sender.private_profile_id,
              message: replyTemplate,
              class_id: class_id,
              instructors_only: isPrivate && Math.random() < 0.2, // 20% of private request messages are instructor-only
              created_at: messageTime.toISOString()
            });
          }

          if (messageInserts.length > 0) {
            await this.rateLimitManager.trackAndLimit(
              "help_request_messages",
              () => supabase.from("help_request_messages").insert(messageInserts).select("id"),
              messageInserts.length
            );
          }
        }

        // Create work sessions for resolved requests
        if (isResolved && graders.length > 0 && resolvedAt) {
          // Create 1-3 work sessions
          const numWorkSessions = Math.floor(Math.random() * 3) + 1; // 1, 2, or 3

          const workSessionInserts: Array<{
            help_request_id: number;
            class_id: number;
            ta_profile_id: string;
            started_at: string;
            ended_at: string;
          }> = [];

          // Generate work sessions, working backwards from resolved_at
          let currentTime = new Date(resolvedAt);

          for (let i = 0; i < numWorkSessions; i++) {
            // Select a random TA (grader)
            const ta = graders[Math.floor(Math.random() * graders.length)];

            // Generate skewed duration (1-40 minutes, skewed toward shorter)
            const durationMinutes = generateSkewedDurationMinutes();
            const durationMs = durationMinutes * 60 * 1000;

            // Set ended_at to current time, started_at to duration before that
            const endedAt = new Date(currentTime);
            const startedAt = new Date(currentTime.getTime() - durationMs);

            workSessionInserts.push({
              help_request_id: helpRequestId,
              class_id: class_id,
              ta_profile_id: ta.private_profile_id,
              started_at: startedAt.toISOString(),
              ended_at: endedAt.toISOString()
            });

            // Move current time back by duration + some gap (5-30 minutes) for next session
            const gapMinutes = Math.floor(Math.random() * 25) + 5;
            currentTime = new Date(currentTime.getTime() - durationMs - gapMinutes * 60 * 1000);
          }

          // Insert work sessions (reverse order so earliest is first)
          if (workSessionInserts.length > 0) {
            // Reverse to insert in chronological order (earliest first)
            workSessionInserts.reverse();
            await this.rateLimitManager.trackAndLimit(
              "help_request_work_sessions",
              () => supabase.from("help_request_work_sessions").insert(workSessionInserts).select("id"),
              workSessionInserts.length
            );
          }
        }

        if (isResolved) {
          totalResolved++;
        }
        totalCreated++;
      });

      await Promise.all(batchPromises);
    }

    console.log(
      `✓ Created ${totalCreated} help requests (${totalResolved} resolved/closed, ${totalCreated - totalResolved} open)`
    );
  }

  /**
   * Demo-mode help-request seeding. Drives request bodies, replies,
   * resolution status, and work-session duration directly from the LLM
   * fixture entries. Always writes to a single demo office-hours queue.
   */
  protected async createHelpRequestsFromFixtures(
    fixtures: HelpRequestFixture[],
    class_id: number,
    students: TestingUser[],
    instructors: TestingUser[],
    graders: TestingUser[]
  ) {
    console.log(`\n🆘 Demo: seeding ${fixtures.length} help requests from fixtures…`);
    if (students.length === 0) {
      console.warn("⚠ No students to author help requests; skipping.");
      return;
    }

    // Reuse or create the OH queue (mirrors the non-fixture path).
    const { data: existingQueue } = await supabase.from("help_queues").select("id").eq("class_id", class_id).single();
    let queueId: number;
    if (existingQueue) {
      queueId = existingQueue.id;
    } else {
      const { data: queueData, error: queueError } = await supabase
        .from("help_queues")
        .insert({
          class_id: class_id,
          name: "Office Hours",
          description: "Demo office hours queue",
          depth: 1,
          queue_type: "video"
        })
        .select("id")
        .single();
      if (queueError) throw new Error(`Failed to create help queue: ${queueError.message}`);
      queueId = queueData.id;
    }

    const pickRandom = <T>(arr: T[]): T => arr[Math.floor(Math.random() * arr.length)];

    let resolvedCount = 0;
    for (const fixture of fixtures) {
      const creator = pickRandom(students);
      const resolver = fixture.resolved && graders.length > 0 ? pickRandom(graders) : null;
      const resolvedAt = fixture.resolved ? new Date(Date.now() - Math.random() * 7 * 24 * 60 * 60 * 1000) : null;

      const { data: helpRequestData, error: helpRequestError } = await this.rateLimitManager.trackAndLimit(
        "help_requests",
        () =>
          supabase
            .from("help_requests")
            .insert({
              class_id,
              help_queue: queueId,
              request: fixture.request,
              is_private: fixture.isPrivate,
              status: fixture.resolved ? "resolved" : "open",
              created_by: creator.private_profile_id,
              assignee: resolver?.private_profile_id ?? null,
              resolved_by: resolver?.private_profile_id ?? null,
              resolved_at: resolvedAt?.toISOString() ?? null
            })
            .select("id")
      );
      if (helpRequestError || !helpRequestData?.[0]) {
        throw new Error(`Failed to create demo help request: ${helpRequestError?.message}`);
      }
      const helpRequestId = helpRequestData[0].id;

      // Creator is always a member.
      await this.rateLimitManager.trackAndLimit("help_request_students", () =>
        supabase
          .from("help_request_students")
          .insert({ help_request_id: helpRequestId, profile_id: creator.private_profile_id, class_id })
          .select("id")
      );

      // Replies — alternate between staff (instructor/grader) and the creator.
      if (fixture.replies.length > 0) {
        const messageInserts = fixture.replies.map((r) => {
          const staffPool = [...instructors, ...graders];
          const senderPool = r.isFromInstructor && staffPool.length > 0 ? staffPool : [creator];
          const sender = pickRandom(senderPool);
          return {
            help_request_id: helpRequestId,
            author: sender.private_profile_id,
            message: r.message,
            class_id,
            instructors_only: r.instructorsOnly ?? false,
            created_at: new Date(Date.now() - Math.random() * 7 * 24 * 60 * 60 * 1000).toISOString()
          };
        });
        await this.rateLimitManager.trackAndLimit(
          "help_request_messages",
          () => supabase.from("help_request_messages").insert(messageInserts).select("id"),
          messageInserts.length
        );
      }

      // Work session — for resolved requests, attribute the time to the
      // resolver grader using the fixture-specified duration.
      if (fixture.resolved && resolver && resolvedAt) {
        const durationMs = Math.max(1, fixture.durationMinutes) * 60 * 1000;
        const endedAt = resolvedAt;
        const startedAt = new Date(endedAt.getTime() - durationMs);
        await this.rateLimitManager.trackAndLimit("help_request_work_sessions", () =>
          supabase
            .from("help_request_work_sessions")
            .insert({
              help_request_id: helpRequestId,
              class_id,
              ta_profile_id: resolver.private_profile_id,
              started_at: startedAt.toISOString(),
              ended_at: endedAt.toISOString()
            })
            .select("id")
        );
        resolvedCount++;
      }
    }

    console.log(`✓ Demo: created ${fixtures.length} help requests (${resolvedCount} resolved)`);
  }

  // Helper method to create rubric structure for an assignment
  /** Insert a list of rubric parts (with criteria + checks) into a single rubric. */
  private async insertRubricParts(parts: SeedRubricPart[], rubricId: number, assignment: Assignment) {
    await Promise.all(
      parts.map(async (partTemplate) => {
        const { data: partData, error: partError } = await this.rateLimitManager.trackAndLimit("rubric_parts", () =>
          supabase
            .from("rubric_parts")
            .insert({
              class_id: assignment.class_id,
              name: partTemplate.name,
              description: partTemplate.description,
              ordinal: partTemplate.ordinal,
              rubric_id: rubricId,
              assignment_id: assignment.id,
              is_individual_grading: partTemplate.is_individual_grading ?? false,
              is_assign_to_student: partTemplate.is_assign_to_student ?? false
            })
            .select("id")
        );

        if (partError || !partData || partData.length === 0) {
          throw new Error(`Failed to create rubric part: ${partError?.message || "No data returned"}`);
        }

        const partId = partData[0].id;

        for (const criteriaTemplate of partTemplate.criteria) {
          const { data: criteriaData, error: criteriaError } = await this.rateLimitManager.trackAndLimit(
            "rubric_criteria",
            () =>
              supabase
                .from("rubric_criteria")
                .insert({
                  class_id: assignment.class_id,
                  name: criteriaTemplate.name,
                  description: criteriaTemplate.description,
                  ordinal: criteriaTemplate.ordinal,
                  total_points: criteriaTemplate.total_points,
                  is_additive: criteriaTemplate.is_additive,
                  is_deduction_only: criteriaTemplate.is_deduction_only ?? false,
                  min_checks_per_submission: criteriaTemplate.min_checks_per_submission ?? null,
                  max_checks_per_submission: criteriaTemplate.max_checks_per_submission ?? null,
                  rubric_part_id: partId,
                  rubric_id: rubricId,
                  assignment_id: assignment.id
                })
                .select("id")
          );

          if (criteriaError || !criteriaData || criteriaData.length === 0) {
            throw new Error(`Failed to create rubric criteria: ${criteriaError?.message || "No data returned"}`);
          }

          const criteriaId = criteriaData[0].id;

          for (const checkTemplate of criteriaTemplate.checks) {
            await this.rateLimitManager.trackAndLimit("rubric_checks", () =>
              supabase
                .from("rubric_checks")
                .insert({
                  class_id: assignment.class_id,
                  rubric_criteria_id: criteriaId,
                  name: checkTemplate.name,
                  description: `${checkTemplate.name}`,
                  ordinal: checkTemplate.ordinal,
                  points: checkTemplate.points,
                  is_annotation: checkTemplate.is_annotation,
                  is_comment_required: checkTemplate.is_comment_required,
                  is_required: checkTemplate.is_required,
                  student_visibility: checkTemplate.student_visibility ?? "always",
                  max_annotations: checkTemplate.max_annotations ?? null,
                  file: checkTemplate.file ?? null,
                  data: checkTemplate.data ?? null,
                  assignment_id: assignment.id,
                  rubric_id: rubricId
                })
                .select("id")
            );
          }
        }
      })
    );
  }

  private async createRubricForAssignment(assignment: Assignment, rubricConfig: RubricConfig) {
    const gradingParts = generateRubricStructure(rubricConfig);

    // For group assignments, grade the first part per-member so the hand-grading
    // view shows per-member scoring within a single group submission.
    const isGroupAssignment = (assignment as { group_config?: string | null }).group_config !== "individual";
    if (isGroupAssignment && gradingParts.length > 0) {
      gradingParts[0].is_individual_grading = true;
    }

    // Self-review rubric (student self-assessment) — single multi-level criterion.
    const selfReviewParts: SeedRubricPart[] = [
      {
        name: "Self Review",
        description: "Student self-assessment",
        ordinal: 0,
        criteria: [
          {
            name: "Self Assessment",
            description: "How well did you complete this assignment?",
            ordinal: 0,
            total_points: 10,
            is_additive: true,
            is_deduction_only: false,
            min_checks_per_submission: 1,
            max_checks_per_submission: 1,
            checks: [
              {
                name: "Excellent",
                ordinal: 0,
                points: 10,
                is_annotation: false,
                is_comment_required: true,
                is_required: false,
                student_visibility: "always"
              },
              {
                name: "Good",
                ordinal: 1,
                points: 8,
                is_annotation: false,
                is_comment_required: true,
                is_required: false,
                student_visibility: "always"
              },
              {
                name: "Satisfactory",
                ordinal: 2,
                points: 6,
                is_annotation: false,
                is_comment_required: true,
                is_required: false,
                student_visibility: "always"
              },
              {
                name: "Needs Work",
                ordinal: 3,
                points: 4,
                is_annotation: false,
                is_comment_required: true,
                is_required: false,
                student_visibility: "always"
              }
            ]
          }
        ]
      }
    ];

    const inserts: Array<Promise<void>> = [];
    if (assignment.grading_rubric_id) {
      inserts.push(this.insertRubricParts(gradingParts, assignment.grading_rubric_id, assignment));
    }
    if (assignment.self_review_rubric_id) {
      inserts.push(this.insertRubricParts(selfReviewParts, assignment.self_review_rubric_id, assignment));
    }

    // Create a meta-grading rubric and attach it to the assignment. Doing this
    // before submissions are created means the submission-insert hook will
    // auto-create a meta-grading review row for every submission.
    const { data: metaRubricData, error: metaRubricError } = await supabase
      .from("rubrics")
      .insert({
        class_id: assignment.class_id,
        name: "Meta-Grading Rubric",
        description: "Grade the grading: a second grader reviews the original grader's work.",
        review_round: "meta-grading-review",
        assignment_id: assignment.id,
        is_private: false
      })
      .select("id")
      .single();

    if (metaRubricError || !metaRubricData) {
      throw new Error(`Failed to create meta-grading rubric: ${metaRubricError?.message || "No data returned"}`);
    }

    const { error: assignmentUpdateError } = await supabase
      .from("assignments")
      .update({ meta_grading_rubric_id: metaRubricData.id })
      .eq("id", assignment.id);
    if (assignmentUpdateError) {
      throw new Error(`Failed to attach meta-grading rubric: ${assignmentUpdateError.message}`);
    }

    inserts.push(this.insertRubricParts(generateMetaGradingStructure(), metaRubricData.id, assignment));

    await Promise.all(inserts);
  }

  /** Form group membership once (shuffle + partition). Returns array of arrays of profile_ids. */
  private formGroupMembership(students: TestingUser[], groupSize: number): string[][] {
    const numGroups = Math.ceil(students.length / groupSize);
    const shuffled = [...students].sort(() => Math.random() - 0.5);
    const membership: string[][] = [];
    for (let i = 0; i < numGroups; i++) {
      const groupStudents = shuffled.slice(i * groupSize, (i + 1) * groupSize);
      if (groupStudents.length > 0) {
        membership.push(groupStudents.map((s) => s.private_profile_id));
      }
    }
    return membership;
  }

  /** Create assignment groups from a pre-formed membership structure (reuse across assignments). */
  private async createAssignmentGroupsFromMembership(
    assignment_id: number,
    class_id: number,
    membership: string[][],
    graders: TestingUser[] = []
  ): Promise<Array<{ id: number; name: string; memberCount: number; members: string[] }>> {
    const groups: Array<{ id: number; name: string; memberCount: number; members: string[] }> = [];

    const createdGroups = await Promise.all(
      membership.map(async (memberProfileIds, i) => {
        if (memberProfileIds.length === 0) return null;

        const mentorProfileId = graders.length > 0 ? graders[i % graders.length].private_profile_id : null;

        const { data: groupData, error: groupError } = await this.rateLimitManager.trackAndLimit(
          "assignment_groups",
          () =>
            supabase
              .from("assignment_groups")
              .insert({
                assignment_id,
                class_id,
                // No space in the name: the platform derives the GitHub repo name as
                // `${slug}-group-${name}` WITHOUT sanitizing, and GitHub repo names
                // can't contain spaces — "Group 1" → "...-group-Group 1" fails repo
                // creation. Numeric suffix also avoids unique(lower(name), assignment_id)
                // collisions from repeating letters at large group counts.
                name: `Group-${i + 1}`,
                mentor_profile_id: mentorProfileId
              })
              .select("id, name")
        );

        if (groupError || !groupData || groupData.length === 0) {
          throw new Error(`Failed to create assignment group: ${groupError?.message || "No data returned"}`);
        }

        const group = groupData[0];
        const memberInserts = memberProfileIds.map((profileId) => ({
          assignment_group_id: group.id,
          profile_id: profileId,
          assignment_id,
          class_id,
          added_by: memberProfileIds[0]
        }));

        if (memberInserts.length > 0) {
          await this.rateLimitManager.trackAndLimit(
            "assignment_groups_members",
            () => supabase.from("assignment_groups_members").insert(memberInserts).select("*"),
            memberInserts.length
          );
        }

        return {
          id: group.id,
          name: group.name,
          memberCount: memberProfileIds.length,
          members: memberProfileIds
        };
      })
    );

    groups.push(...createdGroups.filter((group): group is NonNullable<typeof group> => group !== null));
    return groups;
  }

  // Helper method to create assignment groups
  private async createAssignmentGroups(
    assignment_id: number,
    class_id: number,
    students: TestingUser[],
    groupSize: number,
    graders: TestingUser[] = []
  ): Promise<Array<{ id: number; name: string; memberCount: number; members: string[] }>> {
    const groups: Array<{ id: number; name: string; memberCount: number; members: string[] }> = [];
    const numGroups = Math.ceil(students.length / groupSize);

    // Shuffle students for random group assignment
    const shuffledStudents = [...students].sort(() => Math.random() - 0.5);

    const createdGroups = await Promise.all(
      Array.from({ length: numGroups }).map(async (_, i) => {
        const groupStudents = shuffledStudents.slice(i * groupSize, (i + 1) * groupSize);

        if (groupStudents.length === 0) return null;

        // Assign a mentor (grader) to each group - round-robin if we have graders
        const mentorProfileId = graders.length > 0 ? graders[i % graders.length].private_profile_id : null;

        // Create the group
        const { data: groupData, error: groupError } = await this.rateLimitManager.trackAndLimit(
          "assignment_groups",
          () =>
            supabase
              .from("assignment_groups")
              .insert({
                assignment_id: assignment_id,
                class_id: class_id,
                // Space-free: repo name is `${slug}-group-${name}` unsanitized, and
                // GitHub repo names can't contain spaces.
                name: `Group-${i + 1}`,
                mentor_profile_id: mentorProfileId
              })
              .select("id, name")
        );

        if (groupError || !groupData || groupData.length === 0) {
          throw new Error(`Failed to create assignment group: ${groupError?.message || "No data returned"}`);
        }

        const group = groupData[0];

        // Add members to the group
        const memberInserts = groupStudents.map((student) => ({
          assignment_group_id: group.id,
          profile_id: student.private_profile_id,
          assignment_id: assignment_id,
          class_id: class_id,
          added_by: student.private_profile_id
        }));

        if (memberInserts.length > 0) {
          await this.rateLimitManager.trackAndLimit(
            "assignment_groups_members",
            () => supabase.from("assignment_groups_members").insert(memberInserts).select("*"),
            memberInserts.length
          );
        }

        return {
          id: group.id,
          name: group.name,
          memberCount: groupStudents.length,
          members: groupStudents.map((s) => s.private_profile_id)
        };
      })
    );

    // Filter out null results and add to groups array
    groups.push(...createdGroups.filter((group): group is NonNullable<typeof group> => group !== null));

    return groups;
  }

  // Helper method to batch create submissions with repositories and files
  private async batchCreateSubmissions(
    submissionsToCreate: Array<{
      assignment: {
        id: number;
        due_date: string;
        title: string;
        groups?: Array<{ id: number; name: string; memberCount: number; members: string[] }>;
      };
      student?: TestingUser;
      group?: { id: number; name: string; memberCount: number; members: string[] };
      isRecentlyDue: boolean;
    }>,
    class_id: number
  ): Promise<
    Array<{
      submission_id: number;
      assignment: { id: number; due_date: string };
      student?: TestingUser;
      group?: { id: number; name: string; memberCount: number; members: string[] };
      repository_id?: number;
    }>
  > {
    if (submissionsToCreate.length === 0) {
      return [];
    }

    const test_run_prefix = getTestRunPrefix();
    const startingRepoCounter = this.repoCounter;

    // Mirror production: each submission is its own transaction chain, matching the
    // shape of `repo push → check_run → submission insert → file → grader_result
    // → grader_result_tests` that a real autograder workflow produces. Concurrency
    // is bounded by the per-table Bottleneck rate limiters, so we can fan all
    // submissions out in parallel without recreating the large-batch deadlocks the
    // previous chunked path produced under contention.
    console.log(`   Processing ${submissionsToCreate.length} submissions per-row in parallel...`);

    // A multi-file, multi-language submission with real cross-file references, so seeded submissions
    // exercise the grading viewer's cross-file "go to definition" (Java/Python/TypeScript). Each
    // language has an entrypoint that references a symbol defined in a sibling file via a valid
    // class/module path.
    const sampleSubmissionFiles: { name: string; contents: string }[] = [
      {
        name: "com/pawtograder/example/java/Entrypoint.java",
        contents: `package com.pawtograder.example.java;

public class Entrypoint {
    public static void main(String[] args) {
        Greeter greeter = new Greeter();
        System.out.println(greeter.getMessage());

        MathHelper helper = new MathHelper();
        System.out.println(helper.doMath(2, 3));
    }
}
`
      },
      {
        name: "com/pawtograder/example/java/Greeter.java",
        contents: `package com.pawtograder.example.java;

/** Produces the greeting shown at startup. */
public class Greeter {
    public String getMessage() {
        return "Hello, World!";
    }
}
`
      },
      {
        name: "com/pawtograder/example/java/MathHelper.java",
        contents: `package com.pawtograder.example.java;

public class MathHelper {
    /**
     * Takes two integers and returns their sum.
     *
     * @param a the first integer
     * @param b the second integer
     * @return the sum of a and b
     */
    public int doMath(int a, int b) {
        return a + b;
    }
}
`
      },
      {
        name: "calculator.py",
        contents: `from mathutils import add, Calculator


def main():
    calc = Calculator()
    total = add(2, 3)
    print(calc.describe(total))


if __name__ == "__main__":
    main()
`
      },
      {
        name: "mathutils.py",
        contents: `def add(a, b):
    return a + b


class Calculator:
    def describe(self, value):
        return f"Result: {value}"
`
      },
      {
        name: "app.ts",
        contents: `import { Circle, Shape } from "./shapes";

const shapes: Shape[] = [new Circle(2)];

export function totalArea(items: Shape[]): number {
  return items.reduce((sum, shape) => sum + shape.area(), 0);
}

console.log(totalArea(shapes));
`
      },
      {
        name: "shapes.ts",
        contents: `export interface Shape {
  area(): number;
}

export class Circle implements Shape {
  constructor(private radius: number) {}

  area(): number {
    return Math.PI * this.radius * this.radius;
  }
}
`
      }
    ];

    // Pre-parse the (identical-across-submissions) files once so each submission only needs to
    // upsert the symbol-index rows. Mirrors what the index-submission edge function does at ingestion.
    const sampleFileSymbolsByName = new Map(
      sampleSubmissionFiles
        .map((f) => ({ name: f.name, language: getSymbolLanguage(f.name) }))
        .filter((x): x is { name: string; language: NonNullable<ReturnType<typeof getSymbolLanguage>> } => {
          return x.language !== null;
        })
        .map((x) => {
          const file = sampleSubmissionFiles.find((f) => f.name === x.name)!;
          return [x.name, { language: x.language, symbols: parseSymbols(file.contents, file.name) }] as const;
        })
    );

    const submissionResults = await Promise.all(
      submissionsToCreate.map(async (item, index) => {
        const studentProfileId = item.student?.private_profile_id;
        const groupId = item.group?.id;
        const repoName = `not-actually/repository-${test_run_prefix}-${startingRepoCounter + index}`;

        // 1. repository
        const { data: repoData, error: repoErr } = await this.rateLimitManager.trackAndLimit(
          "repositories",
          () =>
            supabase
              .from("repositories")
              .insert({
                assignment_id: item.assignment.id,
                repository: repoName,
                class_id,
                profile_id: studentProfileId,
                assignment_group_id: groupId,
                synced_handout_sha: "none"
              })
              .select("id"),
          1
        );
        const repoId = repoData?.[0]?.id;
        if (repoErr || repoId === undefined) {
          throw new Error(`Failed to create repository for submission ${index + 1}: ${repoErr?.message ?? "no row"}`);
        }

        // 2. repository_check_run
        const { data: checkRunData, error: checkRunErr } = await this.rateLimitManager.trackAndLimit(
          "repository_check_runs",
          () =>
            supabase
              .from("repository_check_runs")
              .insert({
                class_id,
                repository_id: repoId,
                check_run_id: 1,
                status: "{}",
                sha: "none",
                commit_message: "none"
              })
              .select("id"),
          1
        );
        const checkRunId = checkRunData?.[0]?.id;
        if (checkRunErr || checkRunId === undefined) {
          throw new Error(
            `Failed to create repository_check_run for submission ${index + 1}: ${checkRunErr?.message ?? "no row"}`
          );
        }

        // 3. submission
        const { data: submissionData, error: submissionErr } = await this.rateLimitManager.trackAndLimit(
          "submissions",
          () =>
            supabase
              .from("submissions")
              .insert({
                assignment_id: item.assignment.id,
                profile_id: studentProfileId,
                assignment_group_id: groupId,
                sha: "none",
                repository: repoName,
                run_attempt: 1,
                run_number: 1,
                class_id,
                repository_check_run_id: checkRunId,
                repository_id: repoId
              })
              .select("id"),
          1
        );
        const submissionId = submissionData?.[0]?.id;
        if (submissionErr || submissionId === undefined) {
          throw new Error(`Failed to create submission ${index + 1}: ${submissionErr?.message ?? "no row"}`);
        }

        // 4. submission_files (multi-file, multi-language so go-to-definition is exercisable)
        const { data: fileRows, error: fileErr } = await this.rateLimitManager.trackAndLimit(
          "submission_files",
          () =>
            supabase
              .from("submission_files")
              .insert(
                sampleSubmissionFiles.map((f) => ({
                  name: f.name,
                  contents: f.contents,
                  class_id,
                  submission_id: submissionId,
                  profile_id: studentProfileId,
                  assignment_group_id: groupId
                }))
              )
              .select("id, name"),
          sampleSubmissionFiles.length
        );
        if (fileErr) {
          throw new Error(`Failed to create submission_files for submission ${index + 1}: ${fileErr.message}`);
        }

        // 4b. Build the code-symbol index for those files so cross-file "go to definition" works in
        // the grading viewer right after seeding (the autograder path does this at real ingestion).
        const indexRows: Database["public"]["Tables"]["submission_file_symbol_index"]["Insert"][] = [];
        for (const row of fileRows ?? []) {
          const parsed = sampleFileSymbolsByName.get(row.name);
          if (!parsed) continue;
          indexRows.push({
            submission_file_id: row.id,
            submission_id: submissionId,
            class_id,
            profile_id: studentProfileId,
            assignment_group_id: groupId,
            language: parsed.language,
            symbols: parsed.symbols as unknown as Json
          });
        }
        if (indexRows.length > 0) {
          const { error: indexErr } = await this.rateLimitManager.trackAndLimit(
            "submission_file_symbol_index",
            () =>
              supabase
                .from("submission_file_symbol_index")
                .upsert(indexRows, { onConflict: "submission_file_id" })
                .select("submission_file_id"),
            indexRows.length
          );
          if (indexErr) {
            throw new Error(`Failed to index submission_files for submission ${index + 1}: ${indexErr.message}`);
          }
        }

        // Clustered autograder results for this submission so the parent
        // grader_results score matches its child tests and failures cluster by
        // name (deterministic in the submission id) for the Test Insights dashboard.
        const tests = computeAutograderTests(submissionId);
        const score = tests.reduce((sum, t) => sum + t.score, 0);
        const max_score = tests.reduce((sum, t) => sum + t.max_score, 0);

        // 5. grader_result
        const { data: graderResultData, error: graderResultErr } = await this.rateLimitManager.trackAndLimit(
          "grader_results",
          () =>
            supabase
              .from("grader_results")
              .insert({
                submission_id: submissionId,
                score,
                class_id,
                profile_id: studentProfileId,
                assignment_group_id: groupId,
                lint_passed: true,
                lint_output: "no lint output",
                lint_output_format: "markdown",
                max_score
              })
              .select("id"),
          1
        );
        const graderResultId = graderResultData?.[0]?.id;
        if (graderResultErr || graderResultId === undefined) {
          throw new Error(
            `Failed to create grader_result for submission ${index + 1}: ${graderResultErr?.message ?? "no row"}`
          );
        }

        // 6. grader_result_tests (functional tests + one AI-hint test, scoped to
        //    this submission only — mirrors a single autograder run inserting its
        //    own test rows in one transaction). submission_id is set so the Test
        //    Insights RPCs (get_test_statistics_for_assignment / _common_test_errors_
        //    for_assignment / _submissions_to_full_marks), which INNER JOIN
        //    submissions, populate their dashboard panels.
        const testInserts = tests.map((t) => ({
          score: t.score,
          max_score: t.max_score,
          name: t.name,
          name_format: "text",
          output: t.output,
          output_format: "markdown",
          class_id,
          student_id: studentProfileId,
          assignment_group_id: groupId,
          grader_result_id: graderResultId,
          submission_id: submissionId,
          is_released: true,
          ...(t.extra_data ? { extra_data: t.extra_data } : {})
        }));
        const { error: testsErr } = await this.rateLimitManager.trackAndLimit(
          "grader_result_tests",
          () => supabase.from("grader_result_tests").insert(testInserts).select("id"),
          testInserts.length
        );
        if (testsErr) {
          throw new Error(`Failed to create grader_result_tests for submission ${index + 1}: ${testsErr.message}`);
        }

        return {
          submission_id: submissionId,
          assignment: { id: item.assignment.id, due_date: item.assignment.due_date },
          student: item.student,
          group: item.group,
          repository_id: repoId
        };
      })
    );

    this.repoCounter += submissionsToCreate.length;
    return submissionResults;
  }

  protected async createSurveys(
    config: SurveyConfig,
    class_id: number,
    students: TestingUser[],
    instructors: TestingUser[],
    assignments: Array<{
      id: number;
      title: string;
      due_date: string;
      groups?: Array<{ id: number; name: string; memberCount: number; members: string[] }>;
    }> = []
  ) {
    console.log(`\n📋 Creating surveys...`);

    // First, create survey templates
    const templates = await this.createSurveyTemplates(config, class_id, instructors);
    console.log(`   ✓ Created ${templates.length} survey templates`);

    const surveys: Array<{
      id: string;
      survey_id: string;
      status: string;
      title: string;
      assignment_id?: number;
      groupMembersByAssignment?: Map<number, string[]>;
    }> = [];

    // Create assignment-linked team collaboration surveys if configured
    const groupAssignments = assignments.filter((a) => a.groups && a.groups.length > 0);
    let teamCollabSeriesId: string | null = null;
    if (config.linkToGroupAssignments && groupAssignments.length > 0 && config.includeTeamCollaboration !== false) {
      const instructor = instructors[0];
      const { data: seriesData, error: seriesError } = await supabase
        .from("survey_series")
        .insert({
          class_id: class_id,
          name: "Weekly Team Collaboration",
          description: "Weekly surveys to track team dynamics and identify struggling teams",
          created_by: instructor.private_profile_id
        })
        .select("id")
        .single();
      if (seriesError) {
        console.warn(`   ⚠ Could not create survey series: ${seriesError.message}`);
      } else if (seriesData) {
        teamCollabSeriesId = seriesData.id;
        console.log(`   ✓ Created survey series: "Weekly Team Collaboration"`);
      }
    }

    if (config.linkToGroupAssignments && groupAssignments.length > 0 && config.includeTeamCollaboration !== false) {
      const teamCollabTemplate = SURVEYJS_TEMPLATES.teamCollaboration;
      let weekNumber = 1;
      for (const assignment of groupAssignments) {
        const instructor = instructors[Math.floor(Math.random() * instructors.length)];
        const groupMembers = new Set<string>();
        for (const group of assignment.groups!) {
          for (const memberId of group.members) {
            groupMembers.add(memberId);
          }
        }

        const surveyData = {
          class_id: class_id,
          created_by: instructor.private_profile_id,
          assigned_to_all: false,
          title: `Week ${weekNumber} Team Collaboration Survey`,
          description: teamCollabTemplate.description,
          json: teamCollabTemplate,
          status: "published" as const,
          allow_response_editing: Math.random() < 0.5,
          assignment_id: assignment.id,
          due_date: addDays(new Date(), Math.floor(Math.random() * 14) + 5).toISOString(),
          version: 1,
          series_id: teamCollabSeriesId,
          series_ordinal: weekNumber,
          analytics_config: TEAM_COLLABORATION_ANALYTICS_CONFIG
        };

        const { data: surveyResult, error: surveyError } = await this.rateLimitManager.trackAndLimit("surveys", () =>
          supabase.from("surveys").insert(surveyData).select("id, survey_id, status, title")
        );

        if (surveyError) {
          throw new Error(`Failed to create assignment-linked survey: ${surveyError.message}`);
        }

        // Create survey_assignments for each group member (required when assigned_to_all is false)
        const assignmentInserts = Array.from(groupMembers).map((profileId) => ({
          survey_id: surveyResult[0].id,
          profile_id: profileId,
          class_id: class_id
        }));
        if (assignmentInserts.length > 0) {
          const { error: assignError } = await this.rateLimitManager.trackAndLimit(
            "survey_assignments",
            () => supabase.from("survey_assignments").insert(assignmentInserts).select("id"),
            assignmentInserts.length
          );
          if (assignError) {
            throw new Error(`Failed to assign survey to group members: ${assignError.message}`);
          }
        }

        surveys.push({
          ...surveyResult[0],
          assignment_id: assignment.id,
          groupMembersByAssignment: new Map([[assignment.id, Array.from(groupMembers)]])
        });
        console.log(
          `   ✓ Created assignment-linked survey: "${surveyResult[0].title}" (Week ${weekNumber}, linked to assignment ${assignment.id}, ${groupMembers.size} group members)`
        );
        weekNumber++;
      }
    }

    // Create regular (non-linked) surveys. When team collaboration is enabled,
    // put it FIRST so it's guaranteed to be created even at small numSurveys —
    // teamCollaboration is otherwise the last key in SURVEYJS_TEMPLATES and the
    // i % length rotation would never reach it for e.g. numSurveys=5 (8 templates),
    // leaving the demo with no TCRS at all. When the linked path already created
    // team-collaboration surveys (linkToGroupAssignments), don't duplicate it here.
    const alreadyHasTeamCollab = surveys.length > 0;
    const otherTypes = Object.keys(SURVEYJS_TEMPLATES).filter((k) => k !== "teamCollaboration");
    const surveyTypes =
      config.includeTeamCollaboration !== false && !alreadyHasTeamCollab
        ? ["teamCollaboration", ...otherTypes]
        : otherTypes;
    const remaining = Math.max(0, config.numSurveys - surveys.length);

    for (let i = 0; i < remaining; i++) {
      const instructor = instructors[Math.floor(Math.random() * instructors.length)];
      const surveyType = surveyTypes[i % surveyTypes.length] as keyof typeof SURVEYJS_TEMPLATES;
      const template = SURVEYJS_TEMPLATES[surveyType];

      // Determine survey status (70% published, 20% draft, 10% closed)
      const statusRoll = Math.random();
      const status = statusRoll < 0.7 ? "published" : statusRoll < 0.9 ? "draft" : "closed";

      // Always seed a well-formed analytics_config (never null, always with a
      // `questions` object) so the analytics view + AnalyticsConfigEditor can't
      // hit "undefined is not an object (evaluating 'a.questions[e.name]')".
      // Team collaboration uses the curated config (alert thresholds etc.);
      // every other survey gets one derived from its own template questions.
      const analyticsConfig =
        surveyType === "teamCollaboration"
          ? TEAM_COLLABORATION_ANALYTICS_CONFIG
          : buildAnalyticsConfigFromTemplate(template);
      const surveyData = {
        class_id: class_id,
        created_by: instructor.private_profile_id,
        title:
          `${template.title} ${i > surveyTypes.length - 1 ? `#${Math.floor(i / surveyTypes.length) + 1}` : ""}`.trim(),
        description: template.description,
        json: template, // Store the entire SurveyJS template
        status: status as "draft" | "published" | "closed",
        allow_response_editing: Math.random() < 0.7, // 70% allow editing
        due_date: status === "published" ? addDays(new Date(), Math.floor(Math.random() * 30) + 7).toISOString() : null,
        version: 1,
        analytics_config: analyticsConfig
      };

      const { data: surveyResult, error: surveyError } = await this.rateLimitManager.trackAndLimit("surveys", () =>
        supabase.from("surveys").insert(surveyData).select("id, survey_id, status, title")
      );

      if (surveyError) {
        throw new Error(`Failed to create survey: ${surveyError.message}`);
      }

      surveys.push(surveyResult[0]);
      console.log(`   ✓ Created survey: "${surveyResult[0].title}" (${surveyResult[0].status})`);
    }

    // Create responses for published surveys
    const publishedSurveys = surveys.filter((s) => s.status === "published");
    if (publishedSurveys.length > 0) {
      await this.createSurveyResponses(
        publishedSurveys,
        students,
        class_id,
        config.responseRate,
        config.submissionRate,
        config.completeResponsesForFirstNAssignmentSurveys
      );
    }

    console.log(`✓ Created ${surveys.length} surveys with responses`);
  }

  private async createSurveyTemplates(config: SurveyConfig, class_id: number, instructors: TestingUser[]) {
    console.log(`   Creating ${config.numTemplates} survey templates...`);

    const templates = [];
    const surveyTypes = Object.keys(SURVEYJS_TEMPLATES);

    for (let i = 0; i < config.numTemplates; i++) {
      const instructor = instructors[Math.floor(Math.random() * instructors.length)];
      const surveyType = surveyTypes[i % surveyTypes.length] as keyof typeof SURVEYJS_TEMPLATES;
      const template = SURVEYJS_TEMPLATES[surveyType];

      const templateData = {
        class_id: class_id,
        created_by: instructor.private_profile_id,
        title: `${template.title} Template`,
        description: `Reusable template: ${template.description}`,
        template: template, // Store the full SurveyJS template
        scope: "course" as const,
        version: 1
      };

      const { data: templateResult, error: templateError } = await this.rateLimitManager.trackAndLimit(
        "survey_templates",
        () => supabase.from("survey_templates").insert(templateData).select("id, title")
      );

      if (templateError) {
        throw new Error(`Failed to create survey template: ${templateError.message}`);
      }

      templates.push(templateResult[0]);
    }

    return templates;
  }

  private async createSurveyResponses(
    surveys: Array<{
      id: string;
      survey_id: string;
      status: string;
      title: string;
      assignment_id?: number;
      groupMembersByAssignment?: Map<number, string[]>;
    }>,
    students: TestingUser[],
    class_id: number,
    responseRate: number,
    submissionRate: number,
    completeResponsesForFirstNAssignmentSurveys?: number
  ) {
    console.log(`   Creating survey responses...`);

    const responsesToCreate: Array<{
      survey_id: string;
      profile_id: string;
      response: Json;
      is_submitted: boolean;
      submitted_at: string | null;
    }> = [];

    let assignmentLinkedIndex = 0;

    for (const survey of surveys) {
      // Get the survey JSON to generate appropriate responses
      const { data: surveyData } = await supabase.from("surveys").select("json").eq("id", survey.id).single();

      if (!surveyData || !surveyData.json) continue;

      const surveyJson = surveyData.json as {
        pages: Array<{ elements: Array<{ name?: string; type?: string; choices?: unknown[] }> }>;
      };
      const allElements = surveyJson.pages.flatMap((page) => page.elements || []);

      // For assignment-linked surveys, only group members can respond
      let eligibleStudents: TestingUser[];
      if (survey.assignment_id && survey.groupMembersByAssignment) {
        const memberIds = survey.groupMembersByAssignment.get(survey.assignment_id) || [];
        const memberIdSet = new Set(memberIds);
        eligibleStudents = students.filter((s) => memberIdSet.has(s.private_profile_id));
      } else {
        eligibleStudents = students;
      }

      // Apply completeResponsesForFirstNAssignmentSurveys: first N get 100%/100%, rest get 0%
      let effectiveResponseRate = responseRate;
      let effectiveSubmissionRate = submissionRate;
      if (survey.assignment_id && completeResponsesForFirstNAssignmentSurveys !== undefined) {
        if (assignmentLinkedIndex < completeResponsesForFirstNAssignmentSurveys) {
          effectiveResponseRate = 1;
          effectiveSubmissionRate = 1;
        } else {
          effectiveResponseRate = 0; // Skip responses for this survey
        }
        assignmentLinkedIndex++;
      }

      // Determine which eligible students respond (based on effectiveResponseRate)
      const respondingStudents =
        effectiveResponseRate >= 1
          ? eligibleStudents
          : eligibleStudents.filter(() => Math.random() < effectiveResponseRate);

      for (const student of respondingStudents) {
        const isSubmitted = effectiveSubmissionRate >= 1 || Math.random() < effectiveSubmissionRate;
        const responseData: Record<string, unknown> = {};

        // Generate responses for each question element
        allElements.forEach((element) => {
          if (!element.name) return;
          responseData[element.name] = this.generateSurveyJSResponse(element);
        });

        responsesToCreate.push({
          survey_id: survey.id,
          profile_id: student.private_profile_id,
          response: responseData as Json,
          is_submitted: isSubmitted,
          submitted_at: isSubmitted ? new Date().toISOString() : null
        });
      }
    }

    // Batch insert responses
    if (responsesToCreate.length > 0) {
      const BATCH_SIZE = this.rateLimits["survey_responses"]?.batchSize || 100;
      const chunks = chunkArray(responsesToCreate, BATCH_SIZE);

      for (const chunk of chunks) {
        const { error: responseError } = await this.rateLimitManager.trackAndLimit(
          "survey_responses",
          () => supabase.from("survey_responses").insert(chunk).select("id"),
          chunk.length
        );

        if (responseError) {
          throw new Error(`Failed to create survey responses: ${responseError.message}`);
        }
      }

      const submittedCount = responsesToCreate.filter((r) => r.is_submitted).length;
      console.log(`   ✓ Created ${responsesToCreate.length} responses (${submittedCount} submitted)`);
    }
  }

  private generateSurveyJSResponse(element: any): any {
    const freeform = this.config.demoFixtures?.surveyFreeform;
    const pickFreeform = () =>
      freeform && freeform.length > 0 ? freeform[Math.floor(Math.random() * freeform.length)] : null;

    switch (element.type) {
      case "rating": {
        const min = element.rateMin || 1;
        const max = element.rateMax || 5;
        const step = element.rateStep || 1;
        const range = (max - min) / step;
        return min + Math.floor(Math.random() * (range + 1)) * step;
      }

      case "radiogroup":
      case "dropdown": {
        const choices = element.choices || [];
        if (choices.length === 0) return null;
        const selected = choices[Math.floor(Math.random() * choices.length)];
        // Handle both { value, text } objects and plain string/number choices
        return typeof selected === "object" && selected !== null && "value" in selected ? selected.value : selected;
      }

      case "checkbox": {
        const checkboxChoices = element.choices || [];
        if (checkboxChoices.length === 0) return [];
        // Select 1-3 random options
        const numSelections = Math.floor(Math.random() * Math.min(3, checkboxChoices.length)) + 1;
        const selected = faker.helpers.arrayElements(checkboxChoices, numSelections);
        // Handle both { value, text } objects and plain string/number choices
        return selected.map((s: unknown) =>
          typeof s === "object" && s !== null && "value" in s ? (s as { value: unknown }).value : s
        );
      }

      case "boolean":
        return Math.random() < 0.5;

      case "text":
        return pickFreeform() ?? faker.lorem.sentence();

      case "comment": {
        const rows = element.rows || 3;
        return pickFreeform() ?? faker.lorem.paragraphs(Math.min(rows, Math.floor(Math.random() * 2) + 1));
      }

      default:
        return null;
    }
  }
}

// ============================
// USAGE EXAMPLES
// ============================

/**
 * Example usage of DatabaseSeeder with user recycling enabled (default):
 *
 * const seeder = new DatabaseSeeder()
 *   .withStudents(100)
 *   .withGraders(10)
 *   .withInstructors(3)
 *   .withAssignments(8)
 *   .withAssignmentDateRange(
 *     new Date('2024-01-15'),
 *     new Date('2024-05-15')
 *   )
 *   .withUserRecycling(true) // This is the default
 *   .withClassName("CS 2500 - Fundamentals of Computer Science");
 *
 * await seeder.seed();
 *
 * Example usage with user recycling disabled:
 *
 * const seeder = new DatabaseSeeder()
 *   .withStudents(50)
 *   .withGraders(5)
 *   .withInstructors(2)
 *   .withAssignments(5)
 *   .withAssignmentDateRange(
 *     new Date('2024-01-15'),
 *     new Date('2024-03-15')
 *   )
 *   .withUserRecycling(false) // Force creation of new users
 *   .withClassName("Test Class - No Recycling");
 *
 * await seeder.seed();
 */
