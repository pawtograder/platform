# @pawtograder/cli

Command-line tool for [Pawtograder](https://pawtograder.com) course operations: assignments, rubrics, submissions, reviews, help requests, and student repositories.

For instructors and site admins. Every command runs against a Pawtograder deployment over an API token.

## Install

Run it without installing:

```bash
npx @pawtograder/cli --help
```

Or install globally to get the `pawtograder` command:

```bash
npm install -g @pawtograder/cli
pawtograder --help
```

Requires Node.js 20.16 or later.

## Authenticate

Create an API token in the web app under **Settings → API Tokens**. Give it the `cli` scopes (`cli:read` for read commands, `cli:write` for commands that change data), then:

```bash
pawtograder login
```

The token is stored in `~/.pawtograder/credentials.json` with mode `0600`. `pawtograder whoami` shows who you are; `pawtograder logout` deletes the local file.

### Self-hosted deployments

Point `--url` at your deployment's **API gateway origin**, not the web host:

```bash
pawtograder login --url https://api.your-school.edu
```

The web host serves the application; the CLI talks to the `cli` Edge Function behind the API origin. Passing the web host produces an HTML response and the CLI will tell you so.

## Commands

`pawtograder <group> <action>`. Add `--help` to any group or action for its options.

### Reading data

| Command                                                                                                 | Purpose                                                                                                     |
| ------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------- |
| `classes list` / `classes show <id>`                                                                    | Classes your token can see                                                                                  |
| `classes roster -c <class> [--role grader\|instructor\|student]`                                        | Enrollments with private profile id, name, email, role, class section and lab section                       |
| `assignments list` / `assignments show <id>`                                                            | Assignments in a class                                                                                      |
| `submissions list -c <class> -a <assignment>`                                                           | Roster with email, SIS id, active submission and scores                                                     |
| `reviews list -c <class> -a <assignment>`                                                               | Review assignments and completion state                                                                     |
| `discussions list -c <class>`                                                                           | Discussion topics with thread and question counts                                                           |
| `help-requests list -c <class>`                                                                         | Office-hours help queue                                                                                     |
| `rubrics list` / `rubrics export`                                                                       | Rubrics, and YAML export                                                                                    |
| `flashcards list`                                                                                       | Flashcard decks                                                                                             |
| `repos list -c <class> -a <assignment>`                                                                 | Student repositories for an assignment                                                                      |
| `exams list -c <class>`                                                                                 | Paper exams in a class                                                                                      |
| `exams questions -c <class> -a <assignment>`                                                            | Exam questions with their rubric check IDs                                                                  |
| `exams scans status -c <class> --batch <id>`                                                            | A scan batch's state and match counts                                                                       |
| `gradebook info` / `columns` / `groups` / `topics` / `cells` / `policy get\|validate\|test` / `history` | Inspect gradebook structure, scales, grading policy, config history, stats, cells, and test policies        |
| `gradebook export` / `schema export\|simulate`                                                          | Stream-export grades (CSV/JSON/NDJSON), export schema YAML, or simulate draft schemas with sample data      |
| `gradebook columns test-expression` / `validate-expression`                                             | Validate dependencies/cycles and test expressions with `--override`, `--cases`, `--trace`, or live students |
| `gradebook recalc status`                                                                               | Check pending background recalculation counts                                                               |

Every `list` command accepts `--json`, so output can be piped into `jq`:

```bash
pawtograder submissions list -c cs3500-fall-2026 -a hw-1 --json | jq '.submissions[] | select(.total_score == null)'
```

### Changing data

| Command                                   | Purpose                                                                                     |
| ----------------------------------------- | ------------------------------------------------------------------------------------------- |
| `assignments copy` / `assignments delete` | Copy an assignment between classes; delete one                                              |
| `reviews assign`                          | Create review assignments across graders                                                    |
| `help-requests close --id <id>`           | Close or resolve a help request (instructors only)                                          |
| `rubrics import`                          | Import a rubric from YAML                                                                   |
| `flashcards copy` / `surveys copy`        | Copy decks or surveys between classes                                                       |
| `submissions comments import` / `sync`    | Batch comment ingestion                                                                     |
| `submissions artifacts import`            | Import artifact blobs from a manifest                                                       |
| `exams scans upload` / `process`          | Upload a scanned PDF as a batch; start OCR                                                  |
| `exams scans finalize`                    | Create submissions for confirmed matches                                                    |
| `gradebook columns` / `groups` / `topics` | Create, edit, lock/unlock, reorder, release, group (with rollups), and topic-manage columns |
| `gradebook policy set` / `clear`          | Validate, save, or clear the gradebook's grading policy (ladders, modifiers, triage)        |
| `gradebook cells set` / `import`          | Single-cell edits and chunked bulk CSV/JSON/NDJSON score imports                            |
| `gradebook schema apply`                  | Declarative YAML/JSON diff and sync of gradebook structure, scales, and grading policy      |
| `gradebook recalc trigger` / `wait`       | Enqueue recalculations and wait for them to settle                                          |

Commands that write accept `--dry-run` where a preview is meaningful.

### Assigning grading work

`reviews assign` spreads submissions across active graders and instructors, balancing on how much each already holds. It honors `grading_conflicts` and never assigns someone their own submission.

```bash
# Preview a balanced split, one assignment per submission
pawtograder reviews assign -c cs3500-fall-2026 -a hw-1 --due-date 2026-09-15 --dry-run

# One assignment per rubric part instead
pawtograder reviews assign -c cs3500-fall-2026 -a hw-1 --due-date 2026-09-15 --by-part

# Restrict the pool
pawtograder reviews assign -c cs3500-fall-2026 -a hw-1 --due-date 2026-09-15 --grader <profile-id> --grader <profile-id>
```

For allocations the round-robin cannot express, supply them yourself:

```json
[{ "assignee_profile_id": "…", "submission_id": 123, "rubric_part_id": 45 }]
```

```bash
pawtograder reviews assign -c cs3500-fall-2026 -a hw-1 --due-date 2026-09-15 --file drafts.json
```

Re-running is safe: existing assignments are reused rather than duplicated, and work already assigned is left alone. An assignment covering the whole rubric counts as covering each of its parts, so `--by-part` will not re-deal work that someone already holds.

A bare `--due-date` is the **end of that day in the class's time zone** — `2026-09-15` for a New York course means 23:59:59 Eastern, not midnight UTC. Append a time (`2026-09-15T17:00`) for something specific, or pass a timestamp with an offset to bypass the class zone entirely.

Explicit manifests are held to the same rules as the round-robin: a `--file` entry that would assign someone their own submission, or a student they have a `grading_conflicts` entry for, is rejected rather than written.

To build a manifest by hand, `classes roster` lists the `private_profile_id` of every grader and instructor, and `submissions list --json` gives each student's `email`, `sis_id` and `activesubmissionid`:

```bash
pawtograder classes roster -c cs3500-fall-2026 --role grader --json | jq '.roster[] | {email, private_profile_id}'
```

#### Assigning from a CSV of emails

When the pairing comes from somewhere else, such as a spreadsheet of which TA grades which student, pass it as a CSV keyed on emails instead of profile and submission ids:

```csv
student_email,grader_email,rubric_part
alice@example.edu,ta.one@example.edu,
bob@example.edu,ta.two@example.edu,Design
bob@example.edu,ta.one@example.edu,Testing
```

```bash
# Check every row first; nothing is written
pawtograder reviews assign -c cs3500-fall-2026 -a hw-1 --due-date 2026-09-15 --csv graders.csv --dry-run

# Then assign
pawtograder reviews assign -c cs3500-fall-2026 -a hw-1 --due-date 2026-09-15 --csv graders.csv
```

- The header row is required. Column names ignore case and surrounding spaces, and `Student Email`, `student-email` and `student_email` all name the same column. Other columns are ignored and listed in the output.
- `rubric_part` is optional: a part name (case-insensitive), numeric id, or explicit `id:<number>` from the rubric chosen with `--rubric`. Leave it out, or leave a row's value empty, to assign the whole rubric. If a numeric value matches one part by id and another part by name, the row is rejected as ambiguous — use `id:<number>` or an unambiguous part name. A submission takes either one whole-rubric row or part rows, not both.
- A student in a group resolves to the group's active submission. Several members of one group mapped to the same grader produce one assignment; members mapped to different graders for the same work are all reported as errors and none of them is assigned, even when one of those rows also has another error (including a disabled, ineligible, or unresolved grader).
- Manual placeholder stubs ("Grade anyway" empty submissions for students who did not submit) are excluded by default, matching ordinary Bulk Assign. Pass `--include-non-submitters` (or toggle the switch in the Bulk Assign UI) to opt in to assigning them.
- A submission that is not ready to grade is reported as an error, by the same rules `bulk_assign_reviews` applies: files still being ingested, an upload or pull request with no files, an exam scan that is not finalized, or a newer submission still syncing.
- When a CSV row adds a new rubric part to a submission that the same grader already holds another part for, the preview warns that adding the part updates that existing review assignment's due date (and reopens it if it was already completed).
- Each row is reported with its outcome: assigned, duplicate (same work as an earlier row), already assigned (the grader already holds it on the current submission), stale (a review of this work still points at a submission the student has since replaced; delete or reassign it on the assignment's Manage Review Assignments page, then run the file again), or error. An error row lists every problem found, for example an email that matches nobody in the class, a student with no active submission or a dropped enrollment, a grader who is disabled or whose role cannot grade, a `grading_conflicts` entry, a grader who would review their own or their group's submission, or work already held by another grader (use the Reassign page for that).
- Valid rows are assigned atomically with exclusive per-rubric slot-coverage enforcement even when other rows have errors or are stale; the command exits with status 1 if any row failed or was skipped at write time (e.g. a concurrent assignment). Fix the reported rows and run the same file again: rows already assigned are left alone, so re-running never duplicates work.

`--csv` needs a file path; a bare `--csv` is rejected. The CLI sends the file to the server's `reviews.assign_csv` command, so a server too old to support CSV assignment refuses it and nothing is assigned.

The Bulk Assign Grading page has the same import under **Import from CSV**, with a row-by-row preview before anything is written. Both use the same resolver, so a file gives the same result in either place.

### Paper exams

`exams scans` follows the exam's Scans page. The course must have paper exams turned on.

```bash
pawtograder exams scans upload -c cs3500-fall-2026 -a midterm --file scans.pdf --pages-per-exam 2
pawtograder exams scans process -c cs3500-fall-2026 --batch 42
pawtograder exams scans status -c cs3500-fall-2026 --batch 42
# confirm the name matches on the Scans page, then
pawtograder exams scans finalize -c cs3500-fall-2026 --batch 42 --dry-run
pawtograder exams scans finalize -c cs3500-fall-2026 --batch 42
```

`upload` renders the PDF on your machine and refuses a `--pages-per-exam` that does not match the
template before uploading anything. `exams questions` gives the `rubric_check_id` for each question,
for use with `submissions comments import`.

### Gradebook operations

`pawtograder gradebook` requires the `manage_gradebook` capability in the target class (`gradebook features --enable/--disable` requires an instructor role). Destructive or irreversible actions (`columns delete`, `columns unrelease`, `columns convert-missing`, `columns release --release-instructor-only`, `groups delete`, `topics delete`, `policy clear`, `cells set --all-students`, and destructive `schema apply` plans) require `--yes` / `--confirm` unless `--dry-run` is passed.

```bash
# Inspect gradebook, columns (with stats), groups, topics, grading policy, and audit history
pawtograder gradebook info -c cs2100-fall-2026
pawtograder gradebook columns list -c cs2100-fall-2026 --stats
pawtograder gradebook groups list -c cs2100-fall-2026
pawtograder gradebook topics list -c cs2100-fall-2026
pawtograder gradebook policy get -c cs2100-fall-2026 -o policy.json
pawtograder gradebook history -c cs2100-fall-2026 --scope policy

# Manage grading policy, column scales/locking/pinning, and group rollups
pawtograder gradebook policy validate -c cs2100-fall-2026 -f policy.json
pawtograder gradebook policy set -c cs2100-fall-2026 -f policy.json --dry-run
pawtograder gradebook columns lock -c cs2100-fall-2026 hw-1 hw-2
pawtograder gradebook columns update -c cs2100-fall-2026 skill-1 --scale-file skill-scale.json --no-show-max-score
pawtograder gradebook groups update -c cs2100-fall-2026 "Skills" --summary-column skills-meets --collapsed-mode summary_column

# Simulate a draft schema (cascading calculated columns, topic standings, renderers, scales, and grading_policy) before applying
pawtograder gradebook schema simulate -c cs2100-fall-2026 -f draft-gradebook.yml --samples sample-students.yml
pawtograder gradebook schema simulate -c cs2100-fall-2026 -f draft-gradebook.yml --samples sample-students.yml --trace-columns final-grade

# Test a draft grading policy or debug a single expression with synthetic inputs & line traces (read-only)
pawtograder gradebook policy test -c cs2100-fall-2026 -f draft-policy.json --samples sample-students.yml --tiers
pawtograder gradebook columns test-expression -c cs2100-fall-2026 --score-expression-file expr.txt --override hw-1=90 --override hw-2=missing --trace
pawtograder gradebook columns test-expression -c cs2100-fall-2026 --score-expression-file expr.txt --cases expr-cases.yml

# Declarative schema sync (YAML/JSON, including scales, locked/pinned flags, group rollups, and grading_policy)
pawtograder gradebook schema export -c cs2100-fall-2026 -o gradebook.yml
pawtograder gradebook schema apply -c cs2100-spring-2027 -f gradebook.yml --dry-run
pawtograder gradebook schema apply -c cs2100-spring-2027 -f gradebook.yml --wait

# Streaming export (bounded memory for large classes; render expressions and categorical scales evaluated server-side)
pawtograder gradebook export -c cs2100-fall-2026 --format csv --render-expressions -o grades.csv

# Chunked bulk import with dry-run diffing and recalculation settling
pawtograder gradebook import -c cs2100-fall-2026 -f midterm.csv --dry-run
pawtograder gradebook import -c cs2100-fall-2026 -f midterm.csv --wait
```

### Bulk export

`submissions export` and `assessment export` stream large snapshots to a directory. Both gate personally identifying information behind an explicit `--i-understand-pii` flag and default to tokenized identifiers. See `--help` for the identity modes.

### Student repositories

`repos sync-grade-workflow` and `repos copy-after-source-due` run **git on your machine over SSH**, not on the server, so they need a writable `--workdir` and working GitHub SSH access:

```bash
pawtograder repos sync-grade-workflow -c cs3500-fall-2026 -a hw-1 --workdir ~/tmp/sync --dry-run
```

## Environment variables

All optional.

| Variable                      | Effect                                                                                                    |
| ----------------------------- | --------------------------------------------------------------------------------------------------------- |
| `PAWTOGRADER_HTTP_TIMEOUT_MS` | Abort requests after this many milliseconds. Unset means no timeout. Raise it for large artifact imports. |
| `PAWTOGRADER_VERBOSE=1`       | Log each request and its timing to stderr.                                                                |
| `DEBUG=1`                     | Same as above, plus stack traces on unexpected errors.                                                    |

This CLI does not read `.env` files.

## License

GPL-3.0-only. Source: <https://github.com/pawtograder/platform>
