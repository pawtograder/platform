# ADR: Gradebook ladders, modifiers and categorical scales

Status: accepted, December 2026. Ships as one PR covering the schema migration, recalculation
worker, pure grading-policy solver, and the student and instructor gradebook views.

## Context

Three courses grade on ladders rather than on weighted percentages. CS 4130 (Spring 2027) grades in
bands: 13 Pass requirements, Credit items, Distinction units, an oral check that can lift a Below
Pass exam to Pass, and a letter capped at B after more than four missed sessions. CS 2000 grades on
specifications: 13 skills at Meets, Approaching or Not yet, ten assignment chats averaged after
dropping the lowest two, three pairing sessions weighted 10/45/45, three final-day retakes, a
reflections bonus worth one letter step, and a lab-partner bonus of +5 on the chat average. CS 2100
grades on four rounded-percentage thresholds across 11 rows (Homework, Labs with the lowest 1
dropped, Codewalks, and Exam Topics where each topic keeps the max of two attempts), plus a Lecture
Activity bump (+1 row at ≥ 70%, never bumping an F).

Both fit in today's gradebook as computed columns. `sweep-results-cs4130/config.ts` builds CS 4130
that way, down to a `case_when` that maps bands to letters. Three things did not fit:

- What a score means lived only in render expressions (`customLabel(score, [2, "Verified"; ...])`),
  so nothing but the renderer could tell that 1 on a code walk means "Needs follow-up".
- A blank Distinction item made every column that read it incomplete, so a student on track for B
  saw their band and letter as incomplete all term.
- Nothing could answer the student's real question, "what do I still need for an A-?", because the
  ladder was spread across expressions that compute only the current letter.

The prototype in `sweep-results-cs4130/unified-gradebook-prototype.html` answered that question for
the fifteen CS 4130 personas in `config.ts` and six CS 2000 personas, at Week 9 and in grading
week. It hard-coded each course. This change stores the same information as data and replaces the
two hard-coded solvers with one.

## Decision

**A scale belongs to a column.** `gradebook_columns.scale` holds
`{version: 1, entries: [{value, label, short_label?, tone}]}`. A score shows the entry with the
highest value at or below it, which is what `customLabel` returns for breakpoints listed from
highest to lowest. `inferScaleFromRenderExpression` reads an existing `customLabel` render
expression into a scale, taking each tone from the label's words ("Unmet" is danger, "Needs
follow-up" is warning) before its position, because CS 4130's `customLabel(score, [1, "Unmet"; 0,
"Met so far"])` puts the bad value on top.

**A ladder belongs to a gradebook.** `gradebooks.grading_policy` holds the tiers, from best to
worst, each a letter with requirements. Four requirement kinds cover both courses and the
weighted-percentage case:

| Kind                    | Meaning                                                                                        | Used for                                                                 |
| ----------------------- | ---------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------ |
| `count_at_least`        | at least N targets meet a threshold                                                            | CS 2000 skills at Meets                                                  |
| `count_at_most`         | at most N targets fail; a shared group fails as one slot                                       | CS 4130's 13 Pass slots (the manifest and the memos are one each)        |
| `weighted_avg_at_least` | a weighted percentage average, optionally dropping the lowest K or rounding to nearest percent | CS 2000 chats & pairing; CS 2100 homework, labs, codewalks & exam topics |
| `weighted_sum_at_least` | a sum of points, each term optionally conditional on a threshold                               | CS 4130 Credit and Distinction, where the exam counts +1 and +2          |

Modifiers change the letter the requirements give. `bonus_step` moves it up N tiers, never past
an optional `max_grade` and never lifting out of `fallback_grade` (F). `bonus_dimension` adds to
every requirement sharing a `dimension_id`. Both bonus kinds default to matching `earned_value` by
equality and also accept `earned_op` (`>=` / `>`) and `rounding: "nearest"` for continuous
threshold bonuses like CS 2100's ≥ 70% lecture activity bump (remaining `available` while the
source column is still open and can still reach the threshold). `rescue` lifts one item's score,
such as an exam from Below Pass to Pass, optionally only while no listed item is unmet. `cap`
limits the letter when a column crosses a threshold. Each modifier reads one source column and is
earned, available or forfeited. A shared retake budget limits how many scored items can still
improve, and binds only from an optional `binding_from` date, because CS 2000 reassesses skills all
term and limits retakes only on the final day. CS 2100's "highest of two attempts" per exam topic
maps directly to an `improvable` column (`is_locked: false` until the second attempt closes), whose
worst case preserves Attempt 1 and whose best case rises to 100%.

**The database checks only the envelope.** The CHECK constraints require an object with
`version = 1` and an array (`entries` or `tiers`). `parseColumnScale` and `parseGradingPolicy` in
`lib/gradebookGradingPolicy.ts` validate the rest with zod, including references between parts: a
cap's `max_grade` must be a tier, a budget id must exist, and a dimension bonus must name a
dimension some requirement uses. Additive optional fields within `version: 1` require no migration;
bumping the schema envelope to `version: 2` requires a migration that updates the CHECK constraint.

**The solver is pure, and courses can optionally wire it into their grade of record and exports.**
`evaluateGradingPolicy(policy, columns, values, options)` classifies each item from the column's
closed state (`is_locked || (closes_at !== null && now >= closes_at)`) and the student's value:

| State      | Rule                                        | Best case                    | Worst case    |
| ---------- | ------------------------------------------- | ---------------------------- | ------------- |
| upcoming   | no score, column open                       | full marks                   | zero, or fail |
| improvable | score, column open                          | full marks (uses the budget) | current score |
| locked     | score, column closed                        | current score                | current score |
| missing    | `is_missing`, or no score and column closed | zero, or fail                | zero, or fail |

Each tier is then locked in (met at the worst case), reachable, reachable only through a modifier,
indeterminate (when hidden/unavailable evidence or continuous sampling cannot settle it), or
unreachable because of a cap, a requirement, or the retake budget. Each tier carries
prescriptions with a tone, such as "Pairing: need 99% on the 1 remaining item (for 70%)". Averages
find the smallest whole percent that reaches the target by binary search over 0 to 100, and a
maximum below its target is floored to one decimal, so a maximum of 69.75% shows as 69.7% and
never as "max 70% (need 70%)".

To keep a single source of truth between the ladder students see and exported grades of record:

- A calculated column may call `grading_policy(mode?)` (default `"earned"`; also
  `"highest_reachable"`, `"without_bonuses"`, `"base_highest_reachable"`, `"earned_pre_cap"`),
  returning the canonical numeric grade rank (`F=0..A=11, A+=12` for standard letter ladders,
  `0..N` for custom ladders) and rendered via explicit `render_expression: grading_policy_label(score)`
  (auto-filled in the column dialog when `grading_policy(` is typed). Policy-referenced columns and
  topic attempts are automatically wired into the dependency graph and topological sort.
- Both UI CSV export (**Include grading policy summary**) and CLI export
  (`pawtograder gradebook export --include-policy`) can append `Policy Earned`,
  `Policy Highest Reachable`, `Policy Without Bonuses`, and `Policy Flags` directly alongside the
  exported columns without requiring a separate manually-maintained letter column.

The solver returns three grades. `headlineGrade` uses the earned modifiers, plus the available
ones under `assume_available`. `baseHeadlineGrade` uses no lifting modifier at all. `earnedGrade` is
the floor: every open item at its worst and only earned modifiers. Open caps apply to all three
grades, rescue modifiers check their eligibility even when earned, and bonus stacking never demotes
a tier. With these, a Week 9 CS 2000 student whose pairing no-show caps pairing at 70.7% sees A as
reachable only through the reflections bonus, and an instructor can filter for students whose letter
depends on a modifier.

Two solver invariants keep prescriptions honest:

- `weighted_avg_at_least` rejects `drop_lowest > 0` when term weights differ, because an optimal
  equal-weight drop is well-defined while dropping weighted terms is ambiguous.
- Requirements that share a retake budget count distinct upgradable items (not the sum of individual
  deficits), because one retake lifts an item to its best score and satisfies every requirement on
  it at once. For CS 2000 that is the rule the course already uses: raising a Not yet skill to Meets
  both adds a Meets and removes a Not yet.
- Weighted terms referencing the same slug share one score, counts check attainable `max_score`, and
  hidden or absent evidence leaves affected tiers indeterminate rather than fabricating a pass or
  fail.

**`optional_for_completeness` stops blank optional evidence from making a column incomplete.** When
it is true on a column, a blank, missing or unreleased score there is never recorded in a
dependent column's `incomplete_values`, and neither is anything that column was itself waiting on.
The recalculation worker (`expression/shared.ts`, used by both dependency paths) and the browser
(What-If and the expression tester) apply the same rule, and toggling `optional_for_completeness`
enqueues recalculation of dependent columns in Postgres.

**Groups gain a summary.** `gradebook_column_groups.summary_column_id` names the column a collapsed
group shows, such as a topic standing or a band count, and `collapsed_mode` says what to show:
`auto`, `summary_column`, `counts` or `latest`. A composite foreign key keeps the summary column in
the group's own gradebook, the same form as `group_id` and a topic's standing column. Deleting the
column clears only `summary_column_id`.

**`pin_order` marks the columns a summary view shows first.** It is display only.

### December 2026 Amendment (Scheduled close dates, attempt-derived standings, attempt budgets)

Mapping CS 2000 Spring 2027 (13 skills × 4 window attempts + 1 finals re-attempt budgeted to 2
skills, staggered close dates, 33 classes, 7 practice labs, and no manual locking or absence entry)
added three backwards-compatible refinements:

1. **Columns close on a date (`gradebook_columns.closes_at timestamptz`).** A column is closed when
   `is_locked` is true or `now >= closes_at`. Closed blank cells read as missing (`0`,
   `is_missing: true`, `is_closed: true`) in both the solver and the expression worker (and
   `drop_lowest` treats closed-blank cells as `0` like `mean`, while preserving existing behavior
   for open missing cells). Null-safe expression predicates (`is_scored`, `is_missing`, `is_closed`,
   `is_open`, `is_excused`) let computed bump columns distinguish missed closed classes from open
   upcoming ones without recording absences. An internal `public.gradebook_column_close_queue`
   table with covering index `idx_gradebook_column_close_queue_due_covering` is drained by
   `enqueue_due_closed_gradebook_columns()` inside the existing 1-minute `pg_cron` gradebook worker
   so dependent columns recalculate automatically when `closes_at` passes without writing audit
   noise to `gradebook_columns`. Closed blanks in topic attempt columns or
   `optional_for_completeness` columns do not trigger _Missing work_ triage.
2. **Topic standing (`standing_rule: "best"`) derives solver state from its attempts.** Each attempt
   is `taken` (has score), `available` (open and blank), or `not_taken` (closed and blank). The
   standing's worst case is the best taken attempt (or `0` if none); its best case is full marks
   while any attempt is available (charging a budget only when all remaining available attempts are
   budgeted); and it is missing only when no attempt was taken and none remains available. Locking
   or closing the standing column closes all of its attempts; a manual `score_override` on the
   standing overrides derived attempts. Triage inspects the standing rather than superseded attempts.
3. **Retake budgets over attempt columns.** When every column matched by `budget.target_slugs` is a
   topic attempt column (e.g. `final-skill-*`), attempts already taken consume 1 of `max_upgrades`,
   available targets relied on by the best case consume 1, free open window attempts are always used
   before budgeted attempts, and `binding_from` is ignored. Budgets over plain columns keep their
   original semantics.

**Writes follow `manage_gradebook` and broadcast live.** The new `gradebook_columns` fields fall
under the existing "Gradebook managers can edit columns" policy. The two group fields join `name` in
the column grant under "Gradebook managers can rename groups". `gradebooks` had a table-level UPDATE
grant and no UPDATE policy, so no signed-in user could change a gradebook. That grant is replaced by
a grant on `grading_policy` alone and a policy on `manage_gradebook`, so the new policy cannot be
used to move a gradebook to another class or change its final grade column. Everyone in a class can
read `gradebooks` already, so students read the policy their What-If page evaluates. Updating
`gradebooks.grading_policy` fires an RLS-filtered realtime broadcast so open student and staff
gradebooks refresh immediately without a reload.

**Student and instructor views stay additive and respect grade masking.**

- **Student view:** When a gradebook has a `grading_policy`, the What-If page renders a standing
  summary strip (headline reachable or locked-in letter, earned pre-cap band/guaranteed standing,
  pinned columns), modifier chips (`Assume available` / `Earned only` toggle plus click-to-simulate
  earned/forfeited states), a prescriptive grade ladder listing every tier from top to bottom, and
  either a Topic × Milestone matrix or collapsible milestone/group summaries with scale-aware badges
  (never raw `(1/1)` fractions) and label-aware What-If pickers.
- **Instructor view:** Adds a policy-driven triage bar (`Base top unreachable`, `Modifier-dependent`,
  `Capped`, `Bonus forfeited`, `Rescue eligible`, `Has unmet / danger`, `Needs follow-up / warning`,
  `Missing / closed blank`), horizontally pinned standing columns (which unpin cleanly on narrow
  viewports), sticky group labels, per-column scale distribution headers, a `StudentProgressInspector`
  dialog (`Progress` + `Preview Student View` tabs), and a `GradingPolicyDialog` editor with live
  zod validation and built-in CS 4130 / CS 2000 / CS 2100 templates. Optional
  `grading_policy.instructor_display` (`cell_style`: `"pill" | "tint" | "text"`, `row_style`:
  `"borders" | "clean" | "zebra"`, `show_header_distributions`) lets courses customize instructor
  table styling in JSONB, defaulting to semantic pills on neutral bordered rows so row lines carry
  cleanly across collapsed groups and scaled columns.
- **Grade masking:** When instructor grade obfuscation is active (`useCanShowGradeFor`), the triage
  bar, header scale distributions, and student inspector hide grade-derived summaries until an
  individual student is explicitly revealed.

## Personas

`tests/unit/gradebook-grading-policy.test.ts` runs all fifteen CS 4130 personas, six CS 2000
personas, and five CS 2100 personas across mid-term and final states using
`createCS4130PolicyTemplate`, `createCS2000PolicyTemplate`, and `createCS2100PolicyTemplate`. The
headline grade matches the prototype for every CS 4130 and CS 2000 persona and phase except one. A
cross-check of every tier against the prototype found two differences, both on purpose:

- Omar never sat the final. The prototype treated the unrecorded exam as still open and gave B.
  Here the exam column is closed in grading week, so the blank is missing and fails its Pass
  requirement: C+, as `config.ts` asked ("should fail the exam requirement"). With the exam column
  still open he gets B, with the exam as the one remaining Pass requirement.
- The prototype counted an available lab-partner bonus toward a locked-in tier. Here only earned
  modifiers count toward locked in, so Chloe's A- is reachable through the bonus but not yet locked
  in.

## Consequences

- No existing gradebook changes. Every new column is NULL or false, which is today's behavior,
  until an instructor sets it.
- Courses can either compute their final letter column via `grading_policy("earned")` +
  `grading_policy_label(score)` (single source of truth), export policy columns directly, or keep a
  separate computed letter column alongside the ladder.
- Columns close automatically at `closes_at` (or manually via `is_locked`); when neither is set,
  blank cells stay open/upcoming as before.
- The CS 2000 template is one ladder for both phases. Plain-column retake budgets use `binding_from`,
  while attempt-column budgets (such as `final-skill-*`) limit taken + planned attempts directly.
- High Distinction in CS 4130 is not a tier, because it gives the same letter as Distinction.

## Down path

Run by hand in reverse order:

1. `supabase/migrations/20261222140200_cli_gradebook_ladders_and_scales.down.sql.txt` (restores the
   pre-PR `cli_gradebook_schema_fingerprint_internal` and `cli_gradebook_schema_apply` routines so
   they no longer reference the columns dropped in step 3).
2. `supabase/migrations/20261222140100_gradebook_config_audit.down.sql.txt` (drops the gradebook
   config audit triggers and history RPC; retains the shared `public.audit` table and records).
3. `supabase/migrations/20261222140000_gradebook_ladders_and_scales.down.sql.txt` (drops the new
   columns, close/policy-binding queue tables/triggers/cron hook, policy RPCs, and restores the
   table-level UPDATE grant on `gradebooks`).

Grades are never touched. Columns marked `optional_for_completeness` count as incomplete again at their next recalculation.
