# Gradebook Ladders, Scales, and Prescriptive Progress (Draft Documentation)

> **Status:** Draft for instructor review (intended for `docs.pawtograder.com` under **Course Staff → Gradebook** and **Students → Gradebook**).
> For architectural rationale and schema details, see [docs/adr/gradebook-ladders-and-scales.md](./adr/gradebook-ladders-and-scales.md).

---

## Part 1: Course Staff Guide

Pawtograder supports specifications grading, mastery/skills grading, band-based grading, and multi-threshold letter-grade tables without requiring students to decode raw point fractions or hand-written expressions.

### Key Concepts

| Concept                       | Where it lives                                       | What it does                                                                                                                                                                                                                                                                  |
| ----------------------------- | ---------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Categorical scale**         | Column `⋮` → **Edit** → **Display & grading policy** | Maps numeric scores to named, color-coded labels (e.g. `2 = Meets Expectations`, `1 = Approaching Expectations`, `0 = Not Approaching`). Students see pills instead of raw fractions and simulate What-If grades by clicking labels.                                          |
| **Hide max score**            | Column `⋮` → **Edit** → **Display & grading policy** | Unchecking **Show the maximum score** hides `(2/2)` or `(1/1)` next to a label so students see just `Meets` or `Verified`.                                                                                                                                                    |
| **Closed (`is_locked`)**      | Column `⋮` → **Edit** → **Display & grading policy** | Marks an item as final. While open, a blank score is treated as **upcoming** work (still reachable in the ladder). Once closed, a blank score counts as **missing** and a graded score cannot improve.                                                                        |
| **Optional for completeness** | Column `⋮` → **Edit** → **Display & grading policy** | Prevents a blank score (such as an optional oral check or extra-credit item) from triggering an _Incomplete_ warning on calculated columns that read it.                                                                                                                      |
| **Pin order**                 | Column `⋮` → **Edit** → **Display & grading policy** | Freezes headline columns (e.g. `Course letter`, `Skills at Meets`, `Lecture Activities`) on the left of the instructor table and pins them at the top of the student gradebook. Lower numbers appear first.                                                                   |
| **Group collapsed display**   | Group header `⋮` → **Summary & collapsed display…**  | Chooses what a collapsed group shows in **both** the student gradebook and the instructor table: a configured **Summary column** (even if it lives outside the group or is pinned), **Status counts** (`4/5 Met`, `6/10 graded`), **Automatic**, or **Latest graded column**. |
| **Grading policy (ladder)**   | Gradebook toolbar → **Grading Policy**               | Declares your course's letter-grade tiers, requirements, modifiers (bonuses, rescues, caps), and retake budgets. **Read-only explanation:** it never overwrites stored scores; it explains them and powers student prescriptions, What-If simulation, and instructor triage.  |

---

### 1. Configuring Column Scales, Locking, Optionality, and Pinning

1. Open **Gradebook** (`/course/<id>/manage/gradebook`).
2. Click the `⋮` menu on a column header → **Edit column**, and expand **Display & grading policy**.
3. **Categorical scale:**
   - Pick a starter preset (e.g., _Met / Not met_, _Verified / Needs follow-up / Unmet_, _Meets / Approaching / Not yet_), import directly from an existing `customLabel(...)` render expression, or add custom rows (`value`, `label`, optional `short_label`, and semantic `tone`: `success`, `warning`, `danger`, `info`, `neutral`).
   - Uncheck **Show the maximum score** when the label itself is the grade.
4. **Closed (`is_locked`):**
   - Leave columns **open** while work is upcoming or still eligible for reassessment (e.g., CS 2000 skills during the semester, or CS 2100 exam topics before Attempt 2).
   - Check **Closed** once grading for that item is final so remaining-capacity math in the grade ladder stops assuming a student can earn 100% on it.
5. **Optional for completeness:**
   - Check this on optional rescue items (like CS 4130's _Final exam: oral check_) or bonus columns so students who do not need them never see _Incomplete_ warnings on dependent calculated columns.
6. **Pin order:**
   - Enter `1`, `2`, etc. to freeze the most important standing columns immediately to the right of Student Name in the instructor table and in the student standing summary.

---

### 2. Organizing Groups, Topics, and Collapsed Summaries

- **Click anywhere on a group or topic header bar** to collapse or expand it (or use **Expand all groups** / **Collapse all groups**).
- Open a group's `⋮` menu → **Summary & collapsed display…** to choose:
  - **Summary column:** Any column in the gradebook (inside the group, outside the group, or pinned). For example, set `Skills at Meets` as the summary column for the `Skills` group, or `Course letter` for `Band and letter`.
  - **When collapsed, show:**
    - **Automatic:** Shows the summary column if set; otherwise shows status counts (for scaled groups) or graded progress (for numeric groups) in ladder/scaled gradebooks.
    - **Summary column:** Always shows the selected summary column in both student and instructor views.
    - **Status counts:** Shows label tallies (e.g., `4/5 Met`, `7/8 Meets · 1 Approaching`) or `6/10 graded` in both views.
    - **Latest graded column:** Shows the most recently graded member column.
- **Topics:** Group recurring assessments across milestones (e.g., _Code walks_, _Assurance manifest_, _Milestone memos_, _Final exam_). When every attempt belongs to a milestone group, students automatically get a compact **Topic × Milestone matrix** alongside a toggle to switch between **By Band / Topics** and **By Milestone / Groups**.

---

### 3. Configuring the Grading Policy Ladder

Click **Grading Policy** in the gradebook toolbar. You can:

1. **Start from a built-in template** (_CS 4130 Band Template_, _CS 2000 Skills + Bonuses Template_, or _CS 2100 Thresholds + Lecture Bump Template_), or paste/edit the JSON directly.
2. **Use the quick display controls** above the editor to set:
   - **Default student projection:** `Assume available` (shows the grade assuming open bonuses/rescues are earned, tagged with `base <grade>`) vs. `Earned only` (shows only earned modifiers until simulated).
   - **Instructor cell style:** `Colored pills`, `Tinted cells`, or `Plain text`.
   - **Instructor row style:** `Subtle borders`, `Zebra stripes`, or `Clean`.
3. **Verify live validation:** The dialog validates the schema as you type and warns if any referenced column slug or glob (e.g., `skill-*`, `hw-*`) does not yet exist in the gradebook.
4. Saving broadcasts immediately to open instructor and student gradebooks.

#### Policy JSON Reference (`version: 1`)

```jsonc
{
  "version": 1,
  "bonus_projection_mode": "assume_available", // or "base_only"
  "fallback_grade": "F",
  "instructor_display": {
    "cell_style": "pill", // "pill" | "tint" | "plain"
    "row_style": "borders" // "borders" | "zebra" | "clean"
  },
  "shared_retake_budgets": [
    {
      "id": "final-retakes",
      "label": "Final-day retakes",
      "target_slugs": ["skill-*"],
      "max_upgrades": 3,
      "binding_from": "2026-12-14" // optional ISO date; omit to bind immediately
    }
  ],
  "modifiers": [
    // +N ladder steps (never lifts fallback_grade / F)
    {
      "id": "lecture-activity-bump",
      "kind": "bonus_step",
      "label": "Lecture activity bump",
      "description": "70% or higher bumps a passing grade up one row.",
      "steps": 1,
      "source_column_slug": "lecture-activities",
      "earned_op": ">=",
      "earned_value": 70,
      "rounding": "nearest"
    },
    // +delta percentage points on a named weighted_avg_at_least dimension
    {
      "id": "lab-partner",
      "kind": "bonus_dimension",
      "label": "Lab partner bonus",
      "target_dimension_id": "chat",
      "delta": 5,
      "source_column_slug": "bonus-lab-partner",
      "earned_value": 1,
      "forfeited_value": 0
    },
    // Rescue: lets a passing rescue column satisfy a failed target column up to a ceiling
    {
      "id": "oral-check",
      "kind": "rescue",
      "label": "Oral check",
      "source_column_slug": "exam-oral",
      "earned_value": 1,
      "forfeited_value": 0,
      "rescues_column_slug": "exam-paper",
      "rescue_score": 1
    },
    // Cap: lowers the final letter to max_grade when trigger condition is met
    {
      "id": "attendance",
      "kind": "cap",
      "label": "Attendance",
      "source_column_slug": "sessions-missed",
      "trigger_op": ">",
      "trigger_value": 4,
      "max_grade": "B",
      "warn_within": 1
    }
  ],
  "tiers": [
    // Ordered best to worst; highest row where ALL requirements pass is the student's grade
    {
      "grade": "A",
      "requirements": [
        {
          "kind": "count_at_least",
          "label": "Skills at Meets",
          "targets": ["skill-*"],
          "threshold": { "op": ">=", "value": 2 },
          "min_count": 12,
          "retake_budget_id": "final-retakes"
        },
        {
          "kind": "weighted_avg_at_least",
          "label": "Labs",
          "items": [{ "slug": "lab-*", "weight": 1 }],
          "drop_lowest": 1,
          "min_pct": 80,
          "rounding": "nearest", // "none" | "nearest"
          "dimension_id": "labs"
        }
      ]
    }
  ]
}
```

Supported requirement `kind` values:

- `count_at_least` — at least `min_count` matching columns satisfy `threshold` (`>=`, `>`, `<=`, `<`, `==`).
- `count_at_most` — at most `max_count` matching columns satisfy `threshold`.
- `weighted_avg_at_least` — weighted average of `items` (with optional `drop_lowest`, `rounding: "nearest"`, and `dimension_id` for `bonus_dimension` modifiers) is `>= min_pct`.
- `column_at_least` — a single column (or best-of group via `rescue`) meets `threshold`.
- `unmet_at_most` — counts unmet requirements across a set of sub-requirements (ideal for band models like CS 4130).

---

### 4. Using Triage Filters and the Student Progress Inspector

When a course has a grading policy or categorical scales, a **Triage** bar appears above the instructor table (hidden automatically while **Mask grades** is active):

- **How triage chips work:** Chips are generated automatically from your policy and column scales—you do not need to configure them separately, and modifier-specific chips only appear when your policy actually uses that modifier kind:
  - **Base top unreachable** — students whose top tier (`A`) is no longer reachable without a lifting modifier.
  - **Modifier-dependent** — students whose headline grade depends on an earned or available bonus/rescue _(shown when the policy defines a bonus or rescue)_.
  - **Capped** — students currently hit by a cap modifier _(shown when the policy defines a cap)_.
  - **Bonus forfeited** — students who have forfeited a bonus _(shown when the policy defines a bonus)_.
  - **Rescue eligible** — students eligible for an open rescue _(shown when the policy defines a rescue)_.
  - **Has unmet / danger** — students with any danger-toned scaled item or failed requirement.
  - **Needs follow-up / warning** — students with any warning-toned item (e.g., _Needs follow-up_, _Approaching_, or a cap warning).
  - **Missing / closed blank** — students with an item marked missing or left blank after being closed.
- **Progress Inspector:** Click any student's name to open a side drawer with:
  - **Progress tab:** Headline grade, guaranteed floor, next fallback tier, active modifiers, items needing attention, and full tier-by-tier prescriptions.
  - **Preview Student View tab:** Renders that student's exact student gradebook view (including their What-If simulator) so staff can answer office-hours questions without guessing what the student sees.

---

### 5. Worked Course Examples

- **CS 2000 (_Introduction to Program Design and Implementation_):** 13 skills on a 3-level scale (_Meets Expectations_ / _Approaching Expectations_ / _Not Approaching_) kept open all term with a 3-skill `shared_retake_budgets` cap binding on the final exam date, 10 assignment chats (`drop_lowest: 2`), and 3 TA pairing sessions weighted `10 / 45 / 45`.
- **CS 2100 (_Program Design and Implementation I_):** Four `weighted_avg_at_least` dimensions (`Homework`, `Labs` with `drop_lowest: 1`, `Codewalks`, and `Exam Topics` kept open until Attempt 2 closes), all with `rounding: "nearest"`, plus a `bonus_step` (`+1` row for `Lecture Activities >= 70%`, never lifting `F`).
- **CS 4130 (_Engineering LLM-Integrated Systems_):** Milestone groups (`M1`–`D6`) + recurring topics (`Code walks`, `Assurance manifest`, `Milestone memos`, `Final exam`), `unmet_at_most` Pass band accounting, Credit / Distinction / High Distinction evidence counts, an optional `oral-check` rescue (`optional_for_completeness: true`), and an `attendance` cap at `B` after 4 missed sessions (`warn_within: 1`).

---

## Part 2: Student Guide

### Reading Your Gradebook

1. **Standing Summary (top strip):**
   - **Best reachable** (or **Locked-in letter** once all items are closed): The highest letter grade you can still earn based on closed work and remaining upcoming items. If your top grade relies on a bonus or rescue, it notes your base grade too (e.g., `A · base A- · w/ bonus`).
   - **Guaranteed:** Your current floor if every remaining open item received its minimum score.
   - **Pinned columns:** Key course metrics your instructor pinned (such as `Course letter`, `Skills at Meets`, or `Lecture Activities`).
2. **Modifiers Bar (bonuses, rescues, caps):**
   - Shows each modifier's live state (`✓ Earned`, `✦ Assumed if done`, `Available`, `✗ Forfeited`, `Active cap`, or `1 left before cap`).
   - Use **Assume available** vs. **Earned only** to toggle whether open bonuses/rescues count toward your headline grade.
   - Click any open modifier chip to simulate earning or forfeiting it—your ladder updates immediately.
3. **Grade Ladder (prescriptive breakdown):**
   - Lists every letter tier from best to worst with its status (**Locked in**, **Reachable**, **✦ Via bonus / rescue**, or **Unreachable**).
   - For reachable tiers, Pawtograder calculates exactly what you still need on remaining open items (for example, _"Pairing: need 99% on the 1 remaining item (for 70%)"_ or _"Needs 1 of 3 final-day retakes"_).
   - For unreachable tiers, it explains which single requirement capped you (for example, _"✗ Exam topics: max 91% (need 93%)"_ or _"✗ Attendance: capped at B (Sessions missed = 6)"_).
4. **Arranging Your Items & Label-Aware What-If:**
   - When your course uses both milestones and recurring topics, switch between **By Band / Topics** (with a compact Topic × Milestone matrix) and **By Milestone / Groups**.
   - Click any item (or its magic-wand button) to run a **What-If** simulation. For categorical columns, pick directly from the label buttons (_Meets_, _Approaching_, _Pass_, etc.) instead of typing a number. Click **Reset What-If** at any time to return to your real grades.
