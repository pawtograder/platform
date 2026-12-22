# Gradebook Ladders, Categorical Scales, and Prescriptive Progress (Draft Documentation)

> **Status:** Draft for instructor review (intended for `docs.pawtograder.com` under **Course Staff → Gradebook** and **Students → Gradebook**).
> For architectural rationale and schema details, see [docs/adr/gradebook-ladders-and-scales.md](./adr/gradebook-ladders-and-scales.md).

---

## Part 1: Course Staff Guide

Pawtograder supports specifications grading, mastery/skills grading, band-based grading, and multi-threshold letter-grade tables without requiring students to decode raw point fractions or hand-written expressions. Every policy and scale is stored as a versioned JSON document (`GradebookColumnScaleV1` and `GradebookGradingPolicyV1`), so instructors—or a coding agent working on their behalf—can configure courses cleanly via the UI JSON editor or future CLI tooling.

### 1. Mental Model: Grade of Record vs. Grading Policy

| Layer                                   | Where it lives                                                       | What it does                                                                                                                                                                                                                                                                                                                                      |
| --------------------------------------- | -------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Gradebook columns**                   | `gradebook_columns` & `gradebook_column_students`                    | Stores raw scores and calculated columns (your **grade of record**).                                                                                                                                                                                                                                                                              |
| **Column display & lifecycle metadata** | Column `⋮` → **Edit column** → **Display & grading policy**          | Gives numeric scores named categorical labels (`scale`), controls whether `/max` is shown (`show_max_score`), marks items open vs. final (`is_locked`), marks optional items (`optional_for_completeness`), and pins headline columns (`pin_order`).                                                                                              |
| **Groups, topics & collapsed rollups**  | Group/Topic header `⋮` → **Summary & collapsed display…**            | Organizes columns by milestone/category or recurring topic, builds a student **Topic × Milestone / Attempt matrix** automatically, and configures what collapsed headers display in both instructor and student views.                                                                                                                            |
| **Grading policy (ladder + triage)**    | Gradebook toolbar → **Grading Policy** (`gradebooks.grading_policy`) | Declares your letter tiers, requirements, modifiers (bonuses, rescues, caps), retake budgets, display preferences, and optional custom `triage_filters`. **Strictly read-only:** it never mutates stored scores; it explains them and powers student prescriptions, label/numeric What-If, instructor triage, and the Student Progress Inspector. |
| **Configuration audit history**         | Gradebook toolbar → **Config History**                               | Records every `INSERT`, `UPDATE`, and `DELETE` across `gradebooks`, `gradebook_columns`, `gradebook_column_groups`, and `gradebook_topics` in `public.audit` with actor attribution and field-level diffs.                                                                                                                                        |

> **Important:** Calculated columns remain your grade of record. You can run a grading policy alongside your existing calculated final-letter column and compare them at any time.

---

### 2. Configuring Columns (Scales, Locking, Optionality, Pinning)

Open **Gradebook** (`/course/<id>/manage/gradebook`), click `⋮` on any column header → **Edit column**, and open **Display & grading policy**.

#### Categorical Scales (`scale`)

Use a categorical scale whenever a column's stored number represents a named mastery level or status rather than points (e.g., `2 = Meets Expectations`, `1 = Approaching Expectations`, `0 = Not Approaching`, or `1 = Met`, `0 = Not met`).

- **In the UI:** Pick a starter preset, import directly from an existing `customLabel(score, [...])` render expression, or edit rows manually.
- **Hide max score (`show_max_score: false`):** Uncheck **Show the maximum score** when the label itself is the grade so students see `Meets` instead of `Meets (2/2)`.
- **How scores match entries:** Exact numeric match wins; otherwise Pawtograder picks the highest entry with `entry.value <= score` (matching `customLabel` breakpoint semantics). A score below every entry renders without a scale pill.
- **Zero-migration legacy support:** Columns that already use a descending `customLabel(score, [v1, "Label 1"; v2, "Label 2"])` render expression automatically infer a scale and semantic tones until you save an explicit `scale`.

```json
{
  "version": 1,
  "entries": [
    { "value": 2, "label": "Meets Expectations", "short_label": "Meets", "tone": "success" },
    { "value": 1, "label": "Approaching Expectations", "short_label": "Approaching", "tone": "warning" },
    { "value": 0, "label": "Not Approaching", "tone": "danger" }
  ]
}
```

| Field                   | Required | Rules                                                                                                                                                                                          |
| ----------------------- | -------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `version`               | Yes      | Must be `1`.                                                                                                                                                                                   |
| `entries`               | Yes      | Non-empty array with unique finite `value`s (stored/sorted highest first).                                                                                                                     |
| `entries[].value`       | Yes      | Finite number stored in `gradebook_column_students.score`.                                                                                                                                     |
| `entries[].label`       | Yes      | Full label shown in tooltips, What-If buttons, and the Progress Inspector.                                                                                                                     |
| `entries[].short_label` | No       | Compact label for tight table cells and matrix pills (falls back to `label`).                                                                                                                  |
| `entries[].tone`        | Yes      | One of `"success"`, `"warning"`, `"danger"`, `"info"`, `"neutral"`. Drives pill styling and automatic triage flags (`danger` → _Has unmet / danger_, `warning` → _Needs follow-up / warning_). |

#### Open vs. Closed Items (`is_locked` / `closes_at`)

A column is effectively closed when `is_locked || closes_at <= now` (either locked manually or past its scheduled close timestamp). The solver uses this effective closed state together with each student's cell value to classify every column into one of five states:

| Column state (`is_locked \|\| closes_at <= now`) | Student cell        | Solver state   | Meaning in the grade ladder                                                                                                                        |
| ------------------------------------------------ | ------------------- | -------------- | -------------------------------------------------------------------------------------------------------------------------------------------------- |
| Open (`false`)                                   | Blank (no score)    | **Upcoming**   | Can still earn up to `max_score` (or highest scale value) in best-case projections; contributes `0` / minimum to the guaranteed floor.             |
| Open (`false`)                                   | Scored              | **Improvable** | Keeps at least its current score in the guaranteed floor; can improve up to max in best-case projections (subject to any `shared_retake_budgets`). |
| Closed (`true`)                                  | Scored              | **Locked**     | Final—neither improves nor drops.                                                                                                                  |
| Closed (`true`)                                  | Blank               | **Missing**    | Treated as `0` / failed and triggers the _Missing / closed blank_ triage flag (except on topic attempt or `optional_for_completeness` columns).    |
| Any                                              | `is_missing = true` | **Missing**    | Treated as `0` / failed even if the column is still open.                                                                                          |
| Any                                              | `is_excused = true` | **Excused**    | Excluded from counts and weighted averages.                                                                                                        |

> **Tip:** Keep repeatable skills (CS 2000) and multi-attempt exam topics (CS 2100) **open** until their final reassessment closes. Close one-shot assignments, labs, and milestones as soon as grading finishes so students' "best reachable" projections stop assuming 100% on past blank work.

#### Optional for Completeness (`optional_for_completeness`)

Check **Optional for completeness** on items that many students legitimately leave blank—such as an optional rescue oral exam (`exam-oral`) or extra-credit / bonus column. Leaving it blank will no longer trigger an _Incomplete_ warning on calculated columns that depend on it.

#### Pinned Columns (`pin_order`)

Enter a positive integer (`1`, `2`, `3`, …; lower appears first) to freeze key standing columns immediately to the right of **Student Name** in the instructor table and surface them in the student's **Standing Summary** strip at the top of their gradebook.

---

### 3. Organizing Groups, Topics, and Collapsed Summaries

- **Click anywhere on a group or topic header bar** in the instructor table to collapse or expand it (nested buttons like `⋮` stay independent; **Expand all groups** / **Collapse all groups** toggle everything at once).
- Open a group's `⋮` menu → **Summary & collapsed display…** to configure:
  - **Summary column (`summary_column_id`):** Any column in the gradebook—even one living **outside** the group or **pinned** (for example, pointing the `Skills` group at an external `skills-meets` rollup column).
  - **When collapsed, show (`collapsed_mode`):**
    - `auto` (**Automatic**): Shows the topic's `standing_column_id` (if set), else the group's `summary_column_id` (if set), else status counts (for scaled groups) or graded counts (for numeric groups) whenever the gradebook uses a policy or scales; otherwise falls back to the latest graded column.
    - `summary_column` (**Summary column**): Always shows the configured summary column in **both** student and instructor views.
    - `counts` (**Status counts**): Shows label tallies (e.g., `7/8 Meets · 1 Approaching`) for scaled groups or `6/10 graded` for numeric groups in both views.
    - `latest` (**Latest graded column**): Shows the most recently graded member column.
- **Topics & Multi-Attempt Assessments:** Group recurring assessments or multi-attempt exam topics under `gradebook_topics` (with optional `standing_column_id` and `standing_rule: "best" | "latest"`). Store an underlying `gradebook_columns` row for each attempt (`topic_id`, `attempt_number`) even while later attempts are still open/upcoming:
  - Setting `standing_rule = "best"` automatically generates and maintains the standing column's `max(...)` score expression across all attempts.
  - When every attempt of a topic sits inside a stored group and spans 2 or more groups (e.g., `M1`–`D6` milestones for CS 4130, or `Exam Attempt 1` / `Exam Attempt 2` for CS 2100), students automatically get a compact **Topic × Milestone / Attempt matrix** where both scaled and numeric attempt cells can be simulated directly in What-If mode, alongside a **By Band / Topics** vs. **By Milestone / Groups** toggle.

---

### 4. Configuring the Grading Policy (`GradebookGradingPolicyV1`)

Click **Configure** on the triage bar (or **Grading Policy** in the instructor gradebook toolbar) to open the three-tab dialog (**Display & Visibility**, **Triage Filters**, and **Policy & Ladder JSON**).

- **Display & Visibility:** Toggle which student standing summary cards appear (`student_display.show_highest_reachable`, `show_completed_standing`, `show_earned_so_far`), choose the default student projection mode, configure which frozen standing summary columns appear next to Student Name in the instructor table (`instructor_display.summary_columns`: `highest_reachable`, `without_bonuses`, `earned_so_far`, `next_step`), and configure instructor cell style (`pill` / `tint` / `text`), scale pill label length (`short` uses `short_label` / `full`), row style, and header distributions.
- **Starter templates:** Load the built-in CS 4130, CS 2000, or CS 2100 template and customize the JSON.
- **Live validation:** Validates against the exact Zod schema used by the solver and warns immediately if any referenced slug or glob matches zero columns in the gradebook.
- **Live broadcast:** Saving broadcasts immediately to all open instructor and student gradebooks via Realtime and writes an audited snapshot to **Config History**.

#### Complete Top-Level Schema

```jsonc
{
  "version": 1,
  "bonus_projection_mode": "assume_available", // "assume_available" | "base_only"
  "fallback_grade": "F", // optional; default "F"; cannot duplicate a tier grade
  "instructor_display": {
    // optional
    "cell_style": "pill", // "pill" | "tint" | "text" (default "pill")
    "label_style": "short", // "short" (uses short_label when set) | "full" (default "short")
    "row_style": "borders", // "borders" | "clean" | "zebra" (default "borders")
    "show_header_distributions": true, // compact scale distribution in column headers (default true)
    "summary_columns": ["highest_reachable", "next_step"] // frozen standing columns: "highest_reachable" | "without_bonuses" | "earned_so_far" | "next_step" ([] hides all)
  },
  "student_display": {
    // optional
    "show_highest_reachable": true, // show "Highest reachable" card while items are open (default true)
    "show_completed_standing": true, // show "Current standing" once tracked items close (default true)
    "show_earned_so_far": false // opt-in "Earned so far" / band card from graded work alone (default false)
  },
  "triage_filters": [
    /* optional array; omit to auto-derive built-in chips from policy & scales */
  ],
  "shared_retake_budgets": [
    /* optional array */
  ],
  "modifiers": [
    /* required array; use [] when no bonuses/rescues/caps */
  ],
  "tiers": [
    /* required non-empty array, ordered BEST to WORST */
  ]
}
```

#### Slug Patterns (Globs)

Every slug list (`targets`, `items[].slug`, `terms[].slug`, `shared_groups[].slugs`, `target_slugs`, `no_unmet_slugs`) accepts exact column slugs (`"exam-paper"`) or wildcard globs using `*` (`"skill-*"`, `"hw-*"`, `"walk-*"`). Matched columns are deduplicated in gradebook order.

#### Tiers (`tiers[]`)

Tiers are evaluated **from top (best) to bottom (worst)**. The highest tier whose requirements all pass is the student's base tier before lifting modifiers (caps apply after).

| Field          | Required | Description                                                                                     |
| -------------- | -------- | ----------------------------------------------------------------------------------------------- |
| `grade`        | Yes      | Unique letter or label (e.g., `"A"`, `"A-"`, `"B+"`). Must not equal `fallback_grade`.          |
| `band`         | No       | Optional short band label shown beside the grade (e.g., `"Distinction"`, `"Credit"`, `"Pass"`). |
| `description`  | No       | Optional explanatory sentence shown in the ladder.                                              |
| `requirements` | Yes      | Array of requirement objects (all must pass for this tier).                                     |

#### Requirement Kinds (`tiers[].requirements[]`)

1. **`count_at_least`** — At least `min_count` matching columns satisfy `threshold` (`">=" | "==" | "<="`):

   ```json
   {
     "kind": "count_at_least",
     "label": "Skills at Meets Expectations",
     "targets": ["skill-*"],
     "threshold": { "op": ">=", "value": 2 },
     "min_count": 12,
     "retake_budget_id": "final-retakes"
   }
   ```

   Optional `retake_budget_id` charges against a named entry in `shared_retake_budgets`. For plain-column budgets, only upgrades of already-scored open (`improvable`) columns consume retakes—blank open (`upcoming`) columns never consume retakes. For attempt-column budgets (where every `target_slugs` match is a topic attempt column), both already-taken budgeted attempts and blank available budgeted attempts needed by best-case projections consume budget slots.

2. **`count_at_most`** — At most `max_count` matching columns (and/or `shared_groups`) satisfy `threshold`:

   ```json
   {
     "kind": "count_at_most",
     "label": "Pass requirements unmet",
     "targets": ["pass-*", "walk-*", "exam-paper"],
     "shared_groups": [
       { "label": "Assurance manifest", "slugs": ["manifest-*"], "fail_op": "==", "fail_value": 0 },
       { "label": "Milestone memos", "slugs": ["memo-*"], "fail_op": "==", "fail_value": 0 }
     ],
     "threshold": { "op": "==", "value": 0 },
     "max_count": 0,
     "retake_budget_id": "final-retakes"
   }
   ```

   Optional `shared_groups` collapses multiple columns into a **single counted slot** that fails if any member matches `fail_op` (`"==" | "<="`) and `fail_value`.

3. **`weighted_avg_at_least`** — Weighted percentage average (`score / max_score * 100`) ≥ `min_pct`:

   ```json
   {
     "kind": "weighted_avg_at_least",
     "label": "Labs",
     "items": [{ "slug": "lab-*", "weight": 1 }],
     "drop_lowest": 1,
     "min_pct": 80,
     "rounding": "nearest",
     "dimension_id": "labs"
   }
   ```

   - `drop_lowest` (optional integer `>= 0`) requires all `items` to have equal weights.
   - `rounding` is `"none"` (default) or `"nearest"` (rounds to nearest whole percent before comparing).
   - `dimension_id` lets a `bonus_dimension` modifier add points to this dimension.

4. **`weighted_sum_at_least`** — Weighted sum of points ≥ `min_total`:
   ```json
   {
     "kind": "weighted_sum_at_least",
     "label": "Distinction units",
     "terms": [
       { "slug": "dist-*", "points": 1, "when": { "op": "==", "value": 1 } },
       { "slug": "exam-paper", "points": 2, "when": { "op": ">=", "value": 3 } }
     ],
     "min_total": 4,
     "dimension_id": "distinction"
   }
   ```
   When `when` (`{ op: ">=" | "==", value }`) is present, a matching column contributes `points` (else `0`); when omitted, it contributes `score * points`.

#### Shared Retake Budgets (`shared_retake_budgets[]`)

```json
{
  "id": "final-retakes",
  "label": "Final-day retakes",
  "target_slugs": ["skill-*"],
  "max_upgrades": 3,
  "binding_from": "2026-12-14"
}
```

- **Plain-column budgets** (targets are regular or standing columns): `binding_from` (optional ISO date `"YYYY-MM-DD"` or offset datetime `"2026-12-14T00:00:00-05:00"`) controls when the limit binds. Before `binding_from`, regular reassessments are treated as unlimited; from `binding_from` onward (or when omitted), at most `max_upgrades` already-scored open (`improvable`) targets can be upgraded, and blank open (`upcoming`) columns do not consume retakes.
- **Attempt-column budgets** (every column matched by `target_slugs` is a topic attempt column, e.g., `final-skill-*`): the budget **always binds** (even before `binding_from`, which is ignored). It counts both already-taken budgeted attempts and blank available budgeted attempts needed to reach a tier's best case against `max_upgrades` (free open non-budgeted attempts on the same topic are always used before budgeted attempts).

#### Modifiers (`modifiers[]`)

Every modifier has `id` (unique), `label`, optional `description`, and `source_column_slug`.

1. **`bonus_step`** — Lifts a passing grade up by `steps` tier rows (never lifts `fallback_grade` / `F`):

   ```json
   {
     "id": "lecture-activity-bump",
     "kind": "bonus_step",
     "label": "Lecture activity bump",
     "description": "70% or higher on lecture activities bumps a passing grade up one row (not from F).",
     "source_column_slug": "lecture-activities",
     "steps": 1,
     "max_grade": "A",
     "earned_op": ">=",
     "earned_value": 70,
     "rounding": "nearest"
   }
   ```

   `earned_op` defaults to `"=="` (supports `"==" | ">=" | ">"`). Optional `available_value` / `forfeited_value` map explicit categorical states.

2. **`bonus_dimension`** — Adds `delta` points to a named `target_dimension_id`:

   ```json
   {
     "id": "lab-partner",
     "kind": "bonus_dimension",
     "label": "Lab partner bonus",
     "source_column_slug": "bonus-lab-partner",
     "target_dimension_id": "chat",
     "delta": 5,
     "earned_value": 1,
     "forfeited_value": 0
   }
   ```

3. **`rescue`** — Lets a passing `source_column_slug` lift a failed `target_slug` up to `lifts_to_value`:

   ```json
   {
     "id": "oral-check",
     "kind": "rescue",
     "label": "Oral check",
     "source_column_slug": "exam-oral",
     "target_slug": "exam-paper",
     "lifts_from_op": "==",
     "lifts_from_value": 0,
     "lifts_to_value": 1,
     "earned_value": 1,
     "forfeited_value": 0,
     "eligible_when": { "no_unmet_slugs": ["walk-*"], "fail_value": 0 }
   }
   ```

   `lifts_from_op` supports `"<=" | "=="`. Set `optional_for_completeness: true` on `source_column_slug` (`exam-oral`).

4. **`cap`** — Caps the final letter at `max_grade` (applies to headline, base, and guaranteed floor):
   ```json
   {
     "id": "attendance-cap",
     "kind": "cap",
     "label": "Attendance",
     "source_column_slug": "sessions-missed",
     "max_grade": "B",
     "threshold_op": ">",
     "threshold_value": 4,
     "warn_within": 1
   }
   ```
   `threshold_op` supports `">" | ">=" | "<" | "<="`; `warn_within` defaults to `1`.

---

### 5. Instructor Triage Filters, JSON Customization, and Student Progress Inspector

When a gradebook has a grading policy or categorical scales (and **Mask grades** is off), a **Triage** bar appears above the instructor table with live counts.

#### Default Automatic Built-In Chips & Per-Tier `Cannot reach tier…` Selector

When `grading_policy.triage_filters` is omitted, chips are derived automatically and modifier-specific chips hide whenever the policy does not define that kind. In addition, whenever a grading policy is active, an inline **Cannot reach tier…** selector appears in the Triage bar so instructors can immediately filter students who cannot reach **any** tier or band on the ladder (e.g., _Cannot reach B (Pass)_ or _Cannot reach C_) with live counts.

| ID                 | Default Label            | Shown automatically when         | Matches students who…                                                                           |
| ------------------ | ------------------------ | -------------------------------- | ----------------------------------------------------------------------------------------------- |
| `cannot_reach_top` | **Cannot reach `<top>`** | Policy exists                    | Cannot reach `tiers[0]` (even with available bonuses/rescues).                                  |
| `relies_on_bonus`  | **Relies on bonus**      | Policy has `bonus_*` or `rescue` | Rely on an earned or available bonus/rescue for their highest reachable grade.                  |
| `capped`           | **Capped**               | Policy has `cap`                 | Currently trigger a grade cap.                                                                  |
| `bonus_missed`     | **Bonus missed**         | Policy has `bonus_*`             | Have missed a bonus requirement.                                                                |
| `rescue_eligible`  | **Eligible for rescue**  | Policy has `rescue`              | Have an open rescue that applies to a failed/at-risk target.                                    |
| `has_unmet`        | **Has unmet item**       | Always                           | Have any scaled item in `tone: "danger"` or a failed policy requirement.                        |
| `needs_followup`   | **Needs follow-up**      | Always                           | Have any scaled item in `tone: "warning"` or an active cap warning.                             |
| `missing_work`     | **Missing work**         | Always                           | Have any column marked missing or left blank after closing (`is_locked \|\| closes_at <= now`). |

#### Customizing Triage Chips (`grading_policy.triage_filters`)

Click **Configure** on the Triage bar (or open **Grading Policy → Triage Filters**) to toggle built-in chips on/off, insert starter custom chips, or edit `triage_filters` JSON directly (`"All"` is always prepended automatically):

```jsonc
"triage_filters": [
  // Built-in chip (with optional custom label or enabled: false)
  { "kind": "builtin", "id": "cannot_reach_top", "label": "Off track for A" },

  // Custom cannot-reach-tier chip for any grade on the ladder
  { "kind": "cannot_reach", "id": "cannot-reach-b", "grade": "B", "label": "Cannot reach B" },

  // Custom column count predicate (score comparison, status, or scale tone)
  {
    "kind": "column_count",
    "id": "two-unmet-walks",
    "label": "2+ unmet code walks",
    "targets": ["walk-*"],
    "when": { "op": "==", "value": 0 }, // or { "status": "missing" | "blank" | "closed_blank" | "excused" | "scored" } or { "tone": "danger" }
    "min_count": 2                      // provide min_count, max_count, or both
  },

  // Custom grade threshold predicate (metric: "highest_reachable" | "without_bonuses" | "earned_so_far", default "highest_reachable")
  {
    "kind": "grade_at_most",            // or "grade_at_least"
    "id": "highest-c-or-below",
    "label": "Highest reachable C or below",
    "metric": "highest_reachable",
    "grade": "C"
  },

  // Custom bonus / rescue / cap state predicate
  {
    "kind": "modifier_state",
    "id": "oral-available",
    "label": "Oral check available",
    "modifier_id": "oral-check",
    "state": "available"                // "earned" | "available" | "forfeited"
  }
]
```

#### Student Progress Inspector

Click any student's name (or any standing summary cell) in the instructor table to open the side drawer:

- **Progress tab:** Highest reachable grade (with without-bonuses and earned-so-far subtext), next tier down, bonuses/rescues/caps, items needing attention, and full tier-by-tier prescriptions.
- **Preview Student View tab:** Renders the student layout using staff-visible scores (including their Topic matrix and What-If simulator) so staff can explore projections during office hours (note that unreleased or instructor-only scores visible to staff are included in this preview).

---

### 6. Auditing & Configuration History

Every `INSERT`, `UPDATE`, and `DELETE` on `gradebooks` (including `grading_policy` edits), `gradebook_columns` (scales, locking, pinning, expressions, group/topic membership), `gradebook_column_groups`, and `gradebook_topics` is automatically logged to `public.audit`.

Click **Config History** in the gradebook toolbar (available to anyone with `manage_gradebook`) — or run `pawtograder gradebook history -c <class> --scope policy` from the CLI — to:

- Filter changes by scope (**All**, **Grading Policy**, **Columns**, **Groups**, **Topics**) or search by column name, slug, field name, or staff actor.
- Inspect who changed what and when with scalar `before → after` diffs (`is_locked: false → true`, `pin_order: none → 1`, etc.).
- Expand **View JSON snapshot** on any row to compare full before/after JSON payloads (ideal for reviewing or recovering previous `grading_policy` versions).

### 6b. Configuring via the Operator CLI (`@pawtograder/cli`)

Every ladders-and-scales field is also exposed in `pawtograder gradebook` (both declaratively in `schema export|apply` and imperatively):

- **Grading policy:** `pawtograder gradebook policy get|validate|set|clear -c <class>` (supports JSON or YAML files, `--dry-run`, and live unknown-slug checks).
- **Columns:** `columns create|update` accepts `--scale` / `--scale-file` / `--clear-scale`, `--optional-for-completeness`, `--pin-order` / `--unpin`, and `--locked`; bulk close/reopen items with `columns lock|unlock -c <class> hw-*`; filter `columns list` with `--locked`, `--pinned`, `--scaled`, `--optional`.
- **Groups:** `groups create|update` accepts `--summary-column` / `--clear-summary-column` and `--collapsed-mode auto|summary_column|counts|latest`.
- **Declarative sync:** `gradebook schema export` and `gradebook schema apply` round-trip `gradebook.grading_policy`, per-column `scale` / `optional_for_completeness` / `pin_order` / `is_locked`, and per-group `summary_column` / `collapsed_mode` in one atomic transaction.
- **Export:** `gradebook export --render-expressions` resolves categorical `scale` labels server-side even when a column has no custom `render_expression`.

---

### 7. Worked Course Blueprints

- **CS 2000 (_Introduction to Program Design and Implementation_):** 13 skills (`skill-1`..`skill-13`) on a 3-level scale (_Meets Expectations_ / _Approaching Expectations_ / _Not Approaching_; `show_max_score: false`; open all term) with a 3-skill `shared_retake_budgets` cap binding on the final exam date, external pinned summary `skills-meets` set as `Skills` group's `summary_column_id`, 10 assignment chats (`drop_lowest: 2`), and 3 TA pair programming sessions weighted `10 / 45 / 45` (`modifiers: []`).
- **CS 2100 (_Program Design and Implementation I_):** Four `weighted_avg_at_least` dimensions (`hw-*`, `lab-*` with `drop_lowest: 1`, `codewalk-*`, and `topic-*`), all with `rounding: "nearest"`, plus a `bonus_step` (`+1` row for `lecture-activities >= 70%`, never lifting `F`). Each of the 8 Exam Topics is a `gradebook_topics` row (`standing_rule: "best"`, standing column `topic-1`..`topic-8`) backed by two stored attempt columns (`exam-a1-topic-1..8` in `Exam Attempt 1` and `exam-a2-topic-1..8` in `Exam Attempt 2`) created upfront even while open, so students get an interactive **Topic attempts** matrix with numeric What-If.
- **CS 4130 (_Engineering LLM-Integrated Systems_):** Milestone groups (`M1`–`D6`) + recurring topics (`Code walks`, `Assurance manifest`, `Milestone memos`, `Final exam`), `count_at_most` with `shared_groups` for Pass band accounting, `weighted_sum_at_least` for Credit and Distinction units, an optional `oral-check` rescue (`optional_for_completeness: true`), and an `attendance-cap` at `B` after 4 missed sessions (`warn_within: 1`).

---

### 8. Troubleshooting & Common Pitfalls

| Symptom                                                                                           | Likely cause                                                                                                                                                                                                        | Fix                                                                                                                        |
| ------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------- |
| Student still sees `A` as reachable even after missing past homeworks                             | Those columns are still open (neither `is_locked = true` nor `closes_at <= now`, i.e., effective closure `is_locked \|\| closes_at <= now` is false) with blank scores, so the solver treats them as upcoming work. | Mark finished columns **Closed** (`is_locked = true`), set a `closes_at` close timestamp, or mark blank cells **Missing**. |
| Calculated column shows an _Incomplete_ badge for students who didn't take an optional oral check | The optional column is not marked optional for completeness.                                                                                                                                                        | Enable **Optional for completeness** on that column.                                                                       |
| Validation error: _"Dropping the lowest scores requires equal weights"_                           | `weighted_avg_at_least` has `drop_lowest > 0` with unequal item weights.                                                                                                                                            | Use equal weights in a dropped-lowest group, or split differently weighted items into a separate requirement.              |
| Yellow warning in Grading Policy dialog: _"Not in this gradebook: ..."_                           | Typo in a slug/glob or columns haven't been created yet.                                                                                                                                                            | Match the exact column slugs in **Edit column** (e.g., `skill-*` vs. `skills-*`).                                          |
| Student has `F` and earned a `bonus_step`, yet headline grade stays `F`                           | By design, `bonus_step` only lifts a passing tier and never lifts `fallback_grade`.                                                                                                                                 | Expected behavior.                                                                                                         |
| Triage bar is not visible in the instructor table                                                 | **Mask grades** is turned on, or the gradebook has neither a grading policy nor scaled columns.                                                                                                                     | Turn off **Mask grades** (or add a grading policy / column scale).                                                         |

### Simulating & Verifying Draft Configurations via CLI (Read-Only)

Before applying a synthesized or edited gradebook schema or grading policy to a live class, instructors (and coding agents working on their behalf) can confirm every expression, rule-managed topic standing, categorical scale, and letter ladder tier against synthetic student personas or live roster samples without writing anything to the database:

```bash
# 1. Simulate a complete draft schema (cascades calculated columns in topological order + evaluates grading_policy)
pawtograder gradebook schema simulate -c <class> -f draft-gradebook.yml --samples personas.yml

#    Add --trace (or --trace-columns <slug>) for line-by-line expression traces, or --sample 5 to include real students
pawtograder gradebook schema simulate -c <class> -f draft-gradebook.yml --samples personas.yml --trace-columns final-grade --sample 5

# 2. Test a standalone draft grading_policy against synthetic scenarios or real students (with optional --override what-ifs)
pawtograder gradebook policy test -c <class> -f draft-policy.json --samples personas.yml --tiers
pawtograder gradebook policy test -c <class> -f draft-policy.json --sample 10 --override exam-final=2

# 3. Debug a single score or render expression with synthetic inputs, test cases, and line traces
pawtograder gradebook columns test-expression -c <class> \
  --score-expression-file final.expr \
  --override hw-1=90 --override hw-2=missing --trace
pawtograder gradebook columns test-expression -c <class> \
  --score-expression-file final.expr --cases cases.yml
```

Each scenario in `personas.yml` can include an optional `expect:` block (`columns:` and/or `policy:`). `schema simulate`, `policy test`, and `columns test-expression --cases` exit with code `1` on any syntax/dependency error, runtime evaluation error, or failed expectation—making it straightforward to iterate on a gradebook configuration until every sample student matches the syllabus before running `gradebook schema apply`.

---

## Part 2: Student Guide

### Reading Your Gradebook

1. **Standing Summary (top strip):**
   - **Highest reachable** (or **Current standing** once all tracked items are closed, if enabled by your instructor): The highest letter grade you can still earn based on closed work and remaining upcoming items. If your top grade relies on a bonus or rescue, it notes your grade without bonuses too (e.g., `A · A- without bonus · ✦ with bonus`).
   - **Current band / Earned so far** (optional, if enabled by your instructor): Your current standing based on graded work alone.
   - **Pinned columns:** Key course metrics your instructor pinned (such as `Course letter`, `Skills at Meets Expectations`, or `Lecture Activities`).
2. **Bonuses / Rescues & Caps Bar:**
   - Shows each item's live state (`✓ Earned`, `✦ Assumed`, `Available`, `✗ Missed`, `Cap active`, or `1 left before cap`).
   - Use **Include open bonuses** / **Include open rescues** vs. **Earned only** to toggle whether open bonuses/rescues count toward your highest reachable grade.
   - Click any open bonus or rescue pill to simulate earning or missing it—your ladder updates immediately.
3. **Grade Ladder (prescriptive breakdown):**
   - Lists every letter tier from best to worst with its status (**✓ Criteria met**, **Highest reachable / Reachable**, **✦ With bonus / With rescue**, or **Unreachable**).
   - For reachable tiers, Pawtograder calculates exactly what you still need on remaining open items (for example, _"Pair Programming Sessions: need 99% on the 1 remaining item (for 70%)"_ or _"Needs 1 of 3 final-day retakes"_).
   - For unreachable tiers, it explains which requirement blocked it (for example, _"✗ Exam topics: max 91% (need 93%)"_ or _"✗ Attendance: capped at B (Sessions missed = 6)"_).
4. **Arranging Your Items & Interactive What-If:**
   - When your course uses both groups and recurring topics (or multi-attempt exam topics), switch between **By Band / Topics** (with a compact **Recurring requirements** or **Topic attempts** matrix) and **By Milestone / Groups**.
   - Click any cell in the matrix (or any item's What-If control) to simulate grades: categorical columns let you cycle or pick label buttons (_Meets_, _Approaching_, _Pass_, etc.), and numeric attempt cells let you type a simulated score directly and watch your topic standing and letter ladder update live. Click **Reset What-If** at any time to return to your real grades.
