// The extraction lives with the recalculation code so the CLI and the gradebook-column-inserted
// Edge Function share it with the web editor.
export {
  collectExpressionDependencies,
  dependencyCycleToSelf,
  extractAndValidateExpressionDependencies,
  isReleasedArgumentWarnings,
  type CollectedExpressionDependencies,
  type ExpressionDependencyCandidate,
  type ExpressionDependencyProblem
} from "@/supabase/functions/gradebook-column-recalculate/expression/dependencies";
