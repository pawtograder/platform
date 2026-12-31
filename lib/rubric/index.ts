export { valOrNull, valOrUndefined } from "@/lib/rubric/nullish";
export {
  getLinkedRubricIdForRound,
  pickPreferredRubricForRound,
  type AssignmentRubricLinks
} from "@/lib/rubric/preferredRubric";
export { rubricCheckDataOrThrow } from "@/lib/rubric/validate";
export {
  HydratedRubricToYamlRubric,
  hydratedRubricChecksToYamlRubric,
  hydratedRubricCriteriaToYamlRubric,
  hydratedRubricPartToYamlRubric
} from "@/lib/rubric/serialize";
export {
  YamlChecksToHydratedChecks,
  YamlCriteriaToHydratedCriteria,
  YamlPartsToHydratedParts,
  YamlRubricToHydratedRubric
} from "@/lib/rubric/parse";
export { findChanges, findUpdatedPropertyNames } from "@/lib/rubric/diff";
export {
  MalformedReferencesError,
  resolveReferences,
  resolveRubricReferencesForSave,
  rubricCheckPathKey,
  serializeReferences
} from "@/lib/rubric/references";
export type {
  DesiredRubricReference,
  ResolveContext,
  ResolvedReference,
  ResolveForSaveOptions,
  ResolveForSaveResult
} from "@/lib/rubric/references";
export {
  computeRubricMaxPoints,
  computeRubricPointsBreakdown,
  hasSplitGradingParts,
  maxPointsForCriterion
} from "@/lib/rubric/points";
export type { AssignToStudentPartSummary, RubricPointsBreakdown } from "@/lib/rubric/points";
export {
  NEGATIVE_POINTS_REJECTED_MESSAGE,
  NEGATIVE_POINTS_WARNING_MESSAGE,
  NegativePointsError,
  normalizePointValue,
  sanitizeHydratedRubricPoints,
  type PointsValidationWarning
} from "@/lib/rubric/pointsSanitize";
export {
  buildSubmissionHref,
  computeDeletionTotals,
  extractActiveItemKeys,
  findRemovedRubricCheckIds,
  formatCommentLocation,
  formatDeletedChecksCsv,
  formatFullDeletionReportMarkdown,
  formatGraderFollowUpMessage,
  formatRegradeDecisionSummary,
  groupDeletionsByGrader,
  parseDeletedRubricChecksReport,
  parseRubricCheckDeletionPreview,
  type DeletedRubricChecksReport,
  type DeletionImpactTotals,
  type GraderFollowUpGroup,
  type GraderFollowUpItem,
  type RubricCheckBareRegradeRequest,
  type RubricCheckCommentApplication,
  type RubricCheckCommentRegrade,
  type RubricCheckCommentType,
  type RubricCheckDeletionImpact,
  type RubricCheckDeletionPreview,
  type RubricSaveWithReportResponse
} from "@/lib/rubric/deletionReport";
