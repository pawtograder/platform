# Capabilities and class roles

Status: **In progress** (#1010) · Migrations: `20261027120000_class_roles_and_capabilities.sql`, `20261030120000_protect_class_roles.sql`, `20261106120000_role_capabilities_broadcast.sql`, `20261106140000_assignments_save_by_capability.sql`, `20261108120000_review_assignments_by_capability.sql`, `20261119120000_custom_roles_copy_grader_role.sql`, `20261121160200_repository_status_by_capability.sql`, `20261122110000_gradebook_by_capability.sql`, `20261122110100_gradebook_view_by_capability.sql`, `20261122210300_roster_by_capability.sql`, `20261122210400_class_sections_rename_by_capability.sql`, `20261122210500_enrollments_by_capability.sql`, `20261122210600_groups_by_capability.sql`, `20261123150300_rubrics_by_capability.sql`, `20261123160000_announcements_by_capability.sql`, `20261124130000_flashcards_manage_by_capability.sql`, `20261124130100_surveys_polls_by_capability.sql`, `20261128120000_discussion_by_capability.sql`, `20261207120100_grading_and_release_by_capability.sql`, `20261207120200_regrades_by_capability.sql`, `20261207120300_extensions_by_capability.sql`, `20261208120000_office_hours_by_capability.sql`, `20261225110000_grading_automation_profiles_and_reminders.sql`, `20261226105000_review_assignment_writes_by_capability.sql`

A **capability** is one action, such as `manage_review_assignments`. A **class role** is a bundle
of capabilities in one class. Every class has four default roles (instructor, grader, student,
admin) and may have custom grader roles such as "Head TA". The UI and RLS both decide from these
tables, so a control is shown exactly when the database allows the action.

## What a user holds

In each class, a user holds the capabilities of their own class role (`user_roles.class_role_id`),
and nothing else.

- **Instructors, students and admins** are on their app role's default role.
- **Graders** are on the default grader role, or on a custom role such as "Head TA".
- **A new custom role starts as a copy of the default grader role.** The copy leaves out any
  capability its creator doesn't hold in the class (the service role and migrations copy
  everything). The instructor then turns capabilities on or off. After that the two lists are
  separate: changing the default grader role doesn't change roles made earlier. So a custom role
  can hold more than a plain grader (a Head TA) or less (a course coordinator who doesn't grade).
- **Instructors can edit the default grader role.** The instructor, student and admin roles are fixed.
  The default grader role can't be renamed or deleted.
- Only graders can be on a custom role, and `manage_roles` is never on the grader role or a custom role.

`public.user_class_capabilities()` is the one place that applies this rule. It returns
`(class_id, capability)` for the signed-in user.

Every capability is on the default instructor role, so instructors can do everything and nobody
can be given more than an instructor. A role manager can only add or remove a capability they hold
in that class, on the default grader role or a custom role.

`manage_roles` lets someone create custom roles and choose their capabilities. It does **not**
let them put people on a role: changing `user_roles.class_role_id` still goes through the
instructor-only `user_roles` UPDATE policy. Changing someone's app role or class resets their
class role to the new default, and an update that also sets `class_role_id` is refused, so do it
in two updates.

## Checking a capability in a policy

A policy checks capability X only as

```sql
<the row's class_id> IN (SELECT public.user_class_ids_with_capability('X'))
```

in a policy `TO authenticated`. The helpers can't be run by `anon`, so a policy without
`TO authenticated` also applies to anonymous requests, which then fail with 42501
(`npm run check:function-grants` flags it).

Because every capability is on the default instructor role, this check **replaces**
`authorizeforclassinstructor(...)`; don't OR the two together.

If the table has no `class_id`, find the row's class inside the subquery. For example,
`role_capabilities` reaches it through `class_roles`:

```sql
CREATE POLICY "..." ON public.role_capabilities
  FOR DELETE TO authenticated
  USING (
    role_id IN (
      SELECT cr.id FROM public.class_roles cr
      WHERE cr.class_id IN (SELECT public.user_class_ids_with_capability('manage_roles'))
    )
  );
```

Don't look the capability up yourself by combining `user_privileges` with `role_capabilities` (a
SQL join) inside the policy:

- **The rule should live in one place.** `user_class_capabilities()` decides what a user holds. A
  policy that joins the tables itself has its own copy of that rule, which drifts the next time the
  rule changes (it already changed once: custom roles used to add to the default grader role).
- **It can fail outright.** On the capability tables themselves, the policy reads tables whose own
  policies read back, and Postgres stops with "infinite recursion detected in policy".

It isn't slow. The function takes no per-row argument, so Postgres runs it once per statement
(a hashed subplan), not once per row.

## Checking a capability in an edge function

```ts
await assertUserHasCapabilityOrServiceRole(class_id, "manage_assignments", req.headers.get("Authorization"));
```

`assertUserHasCapabilityOrServiceRole` (in `supabase/functions/_shared/HandlerUtils.ts`) asks the same
`user_class_ids_with_capability()` as the policies, so an edge function and the tables it writes agree.
Like `assertUserIsInstructorOrServiceRole`, which it replaces for an action a capability covers, it
also lets through the service role and an admin of any course. Load the row's class from the database
and filter by it, so a capability in one class can't reach another class's rows.

A CLI command (`supabase/functions/cli/`) has no Authorization header: it runs on the service role
with the caller's user id. Use `assertUserHasClassCapability(userId, class_id, "manage_rubrics")` from
`cli/utils/auth.ts`, which asks the same function on a client minted for that user.

## Adding a capability

Write one migration that:

1. Inserts it into `public.capabilities` with a short description.
2. Adds it to the default **instructor** role in every existing class, and to any other default role
   that should have it. New classes give the instructor role every capability on their own (the
   `CROSS JOIN` in `seed_default_class_roles()`), but existing classes don't, so without this
   instructors in existing classes would be refused.

   **If graders can do the action today, also add it to every custom role.** A custom role is a copy
   of the default grader role made when it was created, so it doesn't pick up a capability added to
   the default grader role later. Without this, a Head TA would lose something every plain grader
   can do. For a capability graders have today:

   ```sql
   INSERT INTO public.role_capabilities (role_id, capability)
   SELECT cr.id, 'my_capability' FROM public.class_roles cr
   WHERE cr.default_for IN ('instructor', 'grader') OR cr.default_for IS NULL
   ON CONFLICT DO NOTHING;
   ```

   For an instructor-only capability, use `WHERE cr.default_for = 'instructor'`.

   Use the query above only if every grader could do the action before. If the old rule was
   conditional (only in some classes, or only for some roles), add the capability only to the roles
   that met it, so no one gains access the old rule denied.

3. Updates `public.seed_default_class_roles()` if a default role other than instructor should get
   it in new classes too. It sets up the default roles when a class is created. For the grader role,
   every #1010 migration that redefines it writes the same list: `moderate_discussion`,
   `grade_submissions`, `handle_regrades`, `grant_extensions`, `help_students`, `manage_flashcards`
   and `run_polls`. The list is joined to `public.capabilities`, so a name from a PR that hasn't
   merged is skipped until its capability exists, and whichever migration runs last keeps every
   other PR's grants. A capability added to the list later goes into every open PR's copy.

Only migrations add capabilities. The app can't write `capabilities`, and of the default roles it can
only change the grader role's capabilities.

## Where instructors manage roles

Course Settings → Staff Roles (`app/course/[course_id]/manage/course/roles/`) is the screen for
everything above. It needs `manage_roles`, so graders see an explanation instead of controls.

The side menu has three pages:

- Create / Edit Role: create a copy of Grader, or pick a role to rename, delete, or edit its capabilities. The default Grader role cannot be renamed or deleted. Roles with active or disabled members cannot be deleted.
- Staff & Roles: the Staff tab lists active graders with a role drop-down. Moving a grader requires an instructor. The Roles tab lists Grader and custom roles with active membership counts and any removed members.
- Roles & Capabilities: pick a role, then toggle capabilities grouped by app area and section. Each info button explains the action and where to find it. Changes save immediately. The selected role is linkable with `?role=<id>`.

The typed catalog in `capabilityCatalog.ts` includes pending capabilities, but shows only rows in the database. Unknown capabilities appear under Other with their database description. `manage_roles` is always hidden. Enrollments shows each grader's staff role using the same live controllers; its Edit Role dialog still changes the app role.

The page reads roles, capabilities and enrollments through course-scoped TableControllers. Role
creation, renames, deletions and capability changes arrive as row updates on the staff channel.
Enrollments share the course controller's `userRolesWithProfiles` cache. Controllers page through
all rows and catch up when the staff channel reconnects.

Updates and deletes ask for the rows they changed, because a policy can refuse those without an
error; the page then reports the change as not saved and puts the control back. A refused insert
fails with an error, so creating a role does not ask for rows back.

## A capability that also decides who can see something

Most capabilities are actions, and any staff member can still see what they saw before. One
exception: **`manage_gradebook` covers the whole staff gradebook**, seeing it as well as changing it.
Without it, a staff member can't open the gradebook page, read other students' gradebook cells,
override a score or use Convert Missing to 0, and the private grades on a student's profile page are
hidden. It is instructor-only by default, so graders on the default grader role don't have the
gradebook until an instructor gives it to their role. Students still see their own released grades.

## Grading and releasing grades

Two capabilities split grading from publishing it (`20261207120100_grading_and_release_by_capability.sql`):

| Capability          | Lets the holder                                                                                                                                                                                                                   | Default roles                                                    |
| ------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------- |
| `grade_submissions` | Apply rubric checks, add comments, and edit or delete their own unreleased comments, while the review is unreleased; mark a review complete while it is unreleased, or released but still incomplete (#843); use Finalize Grading | instructor, grader, and every custom role made before it existed |
| `release_grades`    | Release and unrelease grades (one review, selected submissions, Release all, code walks), and change a released grade: edit any review and its score tweaks, and add, edit or delete any comment or rubric check                  | instructor                                                       |

`grade_submissions` is on the default grader role, so a new custom role copies
it, and `seed_default_class_roles()` puts it on the grader role of a new class. A Head TA who should
fix released grades (#1353) needs `release_grades` turned on, which also gives them Release all.

Both capabilities reach only reviews in the class where they are held. Every comment INSERT policy,
and the WITH CHECK of every comment UPDATE policy, first checks that the comment belongs where it
says it does: its review, if it has one, is a review of the comment's own submission in the
comment's class, and a comment with no review is on a submission of the comment's class. So holding
`release_grades` in one class doesn't let a TA comment on another class's grade, an assignee can't
file a comment under another class, and one rubric check can't change one student's score while
showing on another student's submission. The UPDATE policies leave the check out of USING: rows
written before this change may not match, and whoever may edit such a row can still repair it, but
only into one that matches. A review can't move to another class or submission either (see the
triggers below). Moving a comment from one review to another recomputes both reviews' scores.

The assignee rules don't need either capability: a student on a self-review, or anyone with a review
assignment, can still write that review as before. One exception follows `isLockedByRelease`: a staff
member without `release_grades` can't add a comment or rubric check to a released review, even one
they are assigned to. A student's self-review isn't locked by its release.

Editing or soft-deleting your own comment on a review follows the same split. Someone with
`grade_submissions` can edit their own comments while the review is unreleased; other staff only on a
review they are assigned to; a student only while the review is also incomplete. In every case the
comment itself must be unreleased: a `release_grades` holder can release one comment ahead of its
review, and once a student can see it, only `release_grades` changes it. Unreleasing a review
unreleases its comments, so they can be edited again. Comments with no review are edited as before.

RLS can't compare a row's old and new values, so the UPDATE policy on `submission_reviews` can't tell
a release from any other edit. A `BEFORE UPDATE OF released` trigger
(`submission_reviews_release_needs_capability`) refuses the change for a signed-in user without
`release_grades`. It checks only statements run as `authenticated`, so SECURITY DEFINER functions and
the service role are not affected, while the SECURITY INVOKER release RPCs are. The score tweak works
the same way: the tweak editor is shown only to `release_grades` holders, and
`submission_reviews_tweak_needs_capability` refuses a change to `tweak`, `tweak_note`,
`per_student_tweaks` or `per_student_tweak_notes` from a signed-in user without it, including a
`grade_submissions` holder or an assignee who may write the rest of the review.

#843 lets a grader complete a released review that is still incomplete, and the policy can't tell
that write from one that also changes the score. So `submission_reviews_score_needs_capability`
refuses a change to the score of a released review (`total_score`, `total_autograde_score`,
`individual_scores`, `per_student_grading_totals`, `per_student_grading_shared_base`) from a
signed-in user without `release_grades`; completing it with the score unchanged still works. The
recompute after a comment changes runs as SECURITY DEFINER, so it isn't affected. For the same
reason the trigger also refuses a change to `rubric_part_student_assignments` (which student each
rubric part is graded for) on a released review: the recompute it starts rewrites the per-student
totals, and the trigger can't see that write. So the rubric sidebar offers reassignment on a
released review only to `release_grades` holders. And
`submission_reviews_stay_with_their_submission` refuses any change to a review's `class_id` or
`submission_id` from a signed-in user: the policy checks the old row and the new row each on its
own, so a user with `grade_submissions` in one class and `release_grades` in another could
otherwise move a review into the second class and release it, and the policy never looks at
`submission_id`, which the comment policies trust to be in the review's class. The release, tweak
and score triggers check the class the review was in before the update.

Each comment also has its own `released` flag, and a student sees any released comment on their own
submission. So `submission_comment_release_needs_capability`, a trigger on `submission_comments`,
`submission_file_comments` and `submission_artifact_comments`, refuses `released = true` on a comment
whose review isn't released (by insert, by update, or by moving it onto such a review) for a signed-in
user without `release_grades`. Comments with no review, and comments on a released review, are not
affected. It runs as the caller, so its read of the review goes through RLS. Its `search_path` is
`public`, not empty, because the review SELECT policy a student reaches calls the older
`authorize_for_submission_review()`, which names its tables without a schema. With an empty path a
student would get "relation does not exist" instead of the refusal.

The INSERT policies read `released` from the statement's snapshot, so on their own they can't order
a new comment against a release or unrelease of its review that runs at the same time. On an insert,
the same trigger first locks the review row (`lock_submission_review_for_comment`, SECURITY DEFINER,
for staff of the class and the review's assignees) and then reads the review again. A release or
unrelease then waits for the insert to commit, so its cascade sees the comment, or the insert waits
for it and is refused when the review is now released and the caller is staff without
`release_grades`.

On screen, `useGradingPermissions()` (in `hooks/useGradingPermissions.ts`) gives
`canGradeSubmissions`, `canReleaseGrades` and `isLockedByRelease(released)`; the rubric sidebar, the
annotation menus and popups, and the comment forms use it. `useWritableSubmissionReviews()` decides
which reviews a staff member can write from the same two capabilities. The CLI's
`submissions comments import` and `sync` need `grade_submissions`, and refuse submissions with a
released review unless the caller holds `release_grades`. For a caller without it, each write goes
through `cli_import_submission_comments_batch_unreleased`, which locks the reviews it touches and
checks again in the write's transaction, so a release between the first check and the write is
caught too.

## Review assignments: manage_review_assignments

`manage_review_assignments` covers handing out grading work. It is on the default instructor role
only, so a grader holds it only when an instructor gives it to their role, such as a custom
"Head TA" role. It covers:

- **Seeing and deleting** the class's review assignments and their rubric parts: the
  `review_assignments` SELECT and DELETE policies and the `review_assignment_rubric_parts` SELECT
  policy (`20261108120000_review_assignments_by_capability.sql`). Without it, a grader sees only
  their own review assignments, and can change one only by marking it complete.
- **Creating and editing one review assignment**: Assign Single Review and the edit dialog on
  Grading Assignments, through the `review_assignments` INSERT and UPDATE policies and the
  `review_assignment_rubric_parts` INSERT, UPDATE and DELETE policies
  (`20261226105000_review_assignment_writes_by_capability.sql`). A rubric part row must be in the
  class of its review assignment and use a part of that review assignment's rubric, as
  `bulk_assign_reviews` requires. A direct write also follows the trigger's rules below.
- **Bulk Edit Due Dates and Clear Assignments**: `bulk_update_review_assignment_due_dates`, and
  `clear_unfinished_review_assignments`, which Bulk Assign's Clear Unfinished Assignments also calls
  (`20261226105000`). Both refused anyone but an instructor before. A refusal is 42501;
  `clear_unfinished_review_assignments` reports it in its result's `error_code`.
- **Bulk Assign and Reassign**: the two pages, their links on Grading Assignments, and the
  `bulk_assign_reviews` RPC they call. The RPC required the instructor role until
  `20261225110000_grading_automation_profiles_and_reminders.sql`; it refuses a caller without the
  capability with 42501 (`insufficient_privilege`), reported in its result's `error_code`. The
  CLI's `reviews.assign` calls the same RPC and checks the capability first with
  `assertUserHasClassCapability`.
- **Reading grading conflicts**: the class's `grading_conflicts`, through a SELECT-only policy
  (`20261225110000`), so Bulk Assign and Reassign leave conflicted pairs out of their drafts.
  The pages load only who may not grade whom, but the policy covers whole rows, so holders can
  also read each conflict's free-text reason, for example on the Grading Conflicts page. Without
  the capability, a grader sees only their own conflicts. Adding, changing and deleting conflicts
  don't depend on the capability.
- **Grading automation** (`20261225110000`): the grading profile, assignment policy and reminder
  settings tables, and Run Auto-Assign Now, the coverage counts and clearing tombstones on the
  Auto-Assignment tab. A tombstone is recorded whenever a review assignment is deleted, on any of
  the assignment's rubrics, unless Reassign hands it to another grader or its submission, rubric or
  assignment goes with it, and whether or not the assignment has automation turned on. Automation
  assigns and reads only the grading rubric's, so only those matter. Reviews removed before
  automation is turned on therefore keep those submissions from being assigned until the
  tombstones are cleared.

`get_grading_progress_for_assignment` stays instructor-only. It still calls
`authorizeforclassinstructor`, and the Grading Progress tab that uses it is shown only to
instructors.

In `bulk_assign_reviews` and the auto-assign engine, who can be given work follows
`grade_submissions`, not `manage_review_assignments`: `bulk_assign_reviews` accepts as an assignee
only an active grader or instructor of the class whose class role holds `grade_submissions`, the
engine's pool rule (`_class_review_assignee_profile_ids`), and refuses the whole call with 42501 for
anyone else, before it removes anything. So a "coordinator" role that holds
`manage_review_assignments` without `grade_submissions` can hand out grading but can't assign a
review to itself. Bulk Assign, the CLI and Reassign (for the grader the work moves to) draft only
from such staff; Reassign can still move work away from anyone.

Direct writes follow the same rule, for instructors too. The trigger
`review_assignments_direct_write_rules` (`20261226105000`) puts these rules on direct writes to
`review_assignments` and refuses each with 42501:

- **Class.** An UPDATE can't change `class_id`. Permissive policies are combined per clause, so
  without this an assignee who holds `manage_review_assignments` in another class could move their
  own review assignment there.
- **Target.** An UPDATE can't change the assignment, the submission, the rubric or the submission
  review. To review something else, delete the review assignment and assign a new one.
- **Capability, target and assignee.** An INSERT, or an UPDATE that changes the assignee, needs
  `manage_review_assignments` in the class. The assignee must pass
  `_class_review_assignee_profile_ids` and have no grading conflict with the submission's student or
  a member of its group. The submission and rubric must be the assignment's, and
  `submission_review_id` must be the review of that submission for that rubric, so a self-review
  assignment can't be pointed at the student's grading review. An UPDATE that keeps the assignee
  is not checked again, so a review whose grader has since been disabled can still
  get a new due date.
- **Completion.** A new review assignment can't start out complete. Only the assignee can change
  `completed_at` or `completed_by`, as themselves and without changing the assignee: `completed_by`
  must be empty or one of the caller's own profiles. The review page writes exactly that when an
  assignee marks their review complete. No control on Grading Assignments sets completion, so this
  holds for holders and instructors too.
- **Deadlines.** Without `manage_review_assignments` in the class, an UPDATE can't change
  `due_date`, `hard_deadline` or `release_date`. Before this, a student past a self-review's hard
  deadline could move it while marking the review complete. Late tokens and extensions change these
  columns through SECURITY DEFINER functions.

Holders can otherwise change the remaining columns of their class's review assignments directly:
`due_date`, `hard_deadline`, `release_date` and `max_allowable_late_tokens`. The trigger acts only on
statements a signed-in user sends. SECURITY DEFINER functions such as `bulk_assign_reviews`,
`finalize_submission_early` (which gives a student their self-review) and the completion and
extension functions, the cron engine and the service role are not affected. Assign Single Review and
the edit dialog offer only staff who pass (`reviewAssigneeOptions` in `lib/gradingAutomation.ts`),
and the edit dialog also keeps the current assignee.

`bulk_assign_reviews` also skips, and reports as `skipped_conflicts`, a draft whose assignee has a
grading conflict with the submission's student or a member of its group, using
`_submission_conflicted_grader_profile_ids`, the rule the auto-assign engine applies. When
reassigning, such a submission stays with the grader whose work was being moved.

## Capabilities on the default grader role

Most capabilities are instructor-only by default. Like `grade_submissions`, **`handle_regrades`** is
also on the default grader role and on every custom role, because any grader could resolve a regrade
request before it existed.
It covers resolving a request and commenting on any request as staff. Closing an escalated request
and editing a request's points stay instructor-only (`authorizeforclassinstructor`), so a grader
with `handle_regrades` still can't make the final decision. Every grader and instructor of the class
can read its regrade requests with or without the capability.

Like `handle_regrades`, **`grant_extensions`** is on the default grader role and on every custom
role, because any grader could grant an extension before it existed.
It covers adding, editing and deleting a student's extension on one assignment
(`assignment_due_date_exceptions`) and a student's class-wide extension
(`student_deadline_extensions`). A staff member's extension must have its assignment, student and
group in the row's class, so holding `grant_extensions` in one class doesn't reach another class's
extensions. Gifting late tokens and setting the class's late token allocation
stay instructor-only. Every grader and instructor of the class can read its extensions with or without
the capability, and students still use their own late tokens.

## For the UI: useCapability

```tsx
const canPublish = useCapability("publish_groups");
```

`useCapability` (in `hooks/useClassProfiles.tsx`) reads the same `user_class_capabilities()`, so a
page hides a control exactly when the policy would refuse the action. It returns `false` while
loading and while an instructor is viewing as a student.

Every course page shares one fetch, made by `ClassCapabilitiesProvider` in the course layout. It asks
again when the staff channel says the viewer's own role changed or a role's capabilities changed
(a burst of changes gives one re-ask). Other people's role changes are ignored.

## Emailer: send_announcements

`send_announcements` is the Emailer (Course Settings > Emailer). There is no separate announcements
feature; "Announcements" is only a discussion topic icon. It is on the default instructor role only.

- It covers reading and creating `email_batches` and `emails` (reading too, because the Emailer
  reads a new batch back to get its id), the Emailer menu item, and the Emailer page, which sends
  people without it to the course home page.
- Changing and deleting emails and batches stay instructor-only. The Emailer only creates and
  reads, and neither table records who sent a batch.
- A new email must go to someone enrolled in its class (a `user_roles` row in the same
  class), and its batch must belong to the same class. The `email_notifications()` trigger turns
  each email into a notification for its recipient. This limits the recipient only: Cc and
  Reply-to can be any address, as the Emailer allows.
- Discussion topics are not part of it.

**Pages: hide the button, or send the person away.** A page whose only purpose is one capability's
action sends people without it somewhere useful: its server `layout.tsx` checks
`userHasClassCapability(course_id, "...")` (in `lib/ssrUtils.ts`) and calls `redirect`, as `/new` and
`/edit` do for `manage_assignments` and `/rubric` does for `manage_rubrics`. A page that also shows
things to look at stays open and only hides its action buttons with `useCapability`, as Manage
Groups does for `publish_groups`. Bulk Assign and Reassign use `RequireClassCapability` (in
`components/course/require-class-capability.tsx`) in their layouts instead of a redirect: without
`manage_review_assignments` they show a no-access page that links back to Grading Assignments.

## manage_flashcards

`manage_flashcards` covers creating, editing, deleting and copying flashcard decks and cards
(area 13). Day one, the default instructor role, the default grader role and every existing custom
role hold it, so instructors and default graders keep the management access graders already had. An
instructor can then turn it off for the default grader role or a custom role. Before this capability,
the person who created a deck could still update and delete it and manage its cards without the
staff check; that creator path is gone so the capability is the only rule for those writes. The
create / edit / delete controls follow `useCapability("manage_flashcards")`. The Course Settings
"Flashcard Decks" entry and deck pages remain available to all staff for viewing. Left as views: class members reading decks and cards, students
writing their own progress and interaction logs, and staff reading class-wide progress and logs for
analytics.

CLI `flashcards.copy` requires active instructor or grader access in the source class to read its
decks. It requires `manage_flashcards` only in the target class, through
`assertUserHasClassCapability(userId, targetClass.id, "manage_flashcards")`, the same capability
lookup RLS uses. Source read policies do not require `manage_flashcards`.

## manage_surveys and run_polls

`manage_surveys` covers creating, editing, publishing, closing, deleting and assigning surveys,
plus survey templates (insert/update), survey series writes, and the
`create_survey_assignments` / `soft_delete_survey` / `reorder_surveys_in_series` RPCs (area 11).
Day one, only the default instructor role holds it. Create / publish / close / delete / series
controls follow `useCapability("manage_surveys")`. Left as views or student actions: staff and
student SELECT on surveys, assignments and responses; student response writes; template SELECT;
series SELECT; analytics RPCs. Exception: deleting a survey template stays creator-only, so
`manage_surveys` does not let you delete someone else's template.

`survey_assignments` action policies call `can_manage_survey_in_class` so the parent survey must
belong to the assignment's class and the caller must hold `manage_surveys` there. The helper is
SECURITY DEFINER to avoid RLS recursion with `surveys_select_students`, and the capability check
stops an unrelated signed-in user from learning survey/class membership through `/rpc`.

A survey can reference a series from another class (CLI `surveys.copy` keeps the source
`series_id`). That predates this capability work and is left for a follow-up.

`run_polls` covers creating, editing, opening, closing and deleting live polls, and staff writes
on `live_poll_responses` (area 11). Day one, the default instructor role, the default grader role
and every existing custom role hold it. Create / open / close / delete controls follow
`useCapability("run_polls")`. Left as views or student/anon actions: live and staff SELECT on
`live_polls`, staff SELECT on responses (a grader without `run_polls` can still read responses
and cannot change them), and the anon/student insert path through `can_access_poll_response`.

CLI `surveys.copy` requires active instructor or grader access in the source class and
`manage_surveys` in the target class. The target check uses the caller-scoped capability RPC,
including for dry runs. `assignments.copy` requires instructor access in the target class.

## Groups: publish_groups and manage_groups

Manage Groups uses two capabilities. Both are on the default instructor role only.

- **`publish_groups`**: stage group changes (Create New Group, Bulk Create, Tweak a Group, Edit
  Group, Move Student) and publish them. For now only the screen checks it: a TA with
  `publish_groups` can stage changes and press Publish, but `publish_assignment_group_changes`
  still lets only instructors (and site admins) publish, until #1297 moves it to the capability.
- **`manage_groups`**: changes that save at once, without staging: set a group's mentor, rename a
  group (the `assignment_groups` UPDATE policy; the page has no Rename button), and Copy Groups
  from another assignment (`copy_groups_from_assignment`). A group can't move to another
  assignment or class, for anyone. Copy also turns off the per-row repo
  sync in `sync_repos_after_assignment_group_change` and syncs once at the end; that trigger honors
  the flag for a caller with `manage_groups`.

Anyone enrolled in a class can read that class's group memberships (`assignment_groups_members`).
Before `20261122210600` the policy compared a class to itself, so it let anyone enrolled in any
class read every class's memberships.

## Roster: manage_roster

`manage_roster` covers lab sections, class section names and students on the Enrollments page. It is
on the default instructor role only.

- **Lab sections:** creating, changing and deleting `lab_sections`, `lab_section_meetings` and
  `lab_section_leaders`, and the lab sections page (without it, the page sends you to the lab
  roster). A meeting's lab section, and a leader's profile and lab section, must be in the row's
  class, for everyone.
  A lab section's `sis_crn` stays instructor-only (`guard_lab_section_sis_crn`): SIS sync enrolls
  that SIS section's roster with their SIS roles, so whoever sets it could make people staff. The
  same trigger stops anyone moving a lab section to another class from the API.
- **Class sections:** `update_class_section_name()`. It still changes only the name.
- **Enrollments, students only:** someone with `manage_roster` who isn't an instructor of the class
  can remove a student, change a student's SIS sync override, cancel a pending student invitation,
  and add a student who isn't in the class yet (`enrollments-add`). They can never touch a grader or
  instructor row, change anyone's role or `class_role_id` (their own included), or add or invite a
  grader or instructor. The `guard_roster_manager_update` trigger limits them to `disabled` and
  `sis_sync_opt_out` on a student's `user_roles` row, and to `status` on a student invitation.
- **Instructor-only for now:** creating invitations (the auto-accept trigger can re-enable an
  existing grader or instructor), Edit role, Edit profile, CSV import, Canvas/SIS/LTI sync and admin
  import. Tags are unchanged (any staff).

## Discussion: moderate_discussion

`moderate_discussion` covers moderating the discussion board: pinning, editing other people's posts
and replies, marking an answer, marking a duplicate, moving a post to another topic, revealing or
hiding a poster, and changing who can see a thread. Every grader could do these before, so it is on
the default instructor role, the default grader role and every custom role; an instructor can take
it off a role.

- The `discussion_threads` staff UPDATE policy and `set_discussion_thread_topic`,
  `mark_discussion_thread_duplicate`, `toggle_discussion_thread_author_anonymity` and the staff part
  of `set_discussion_thread_visibility` check it. Authors still edit their own posts and set their
  own thread's visibility.
- The trigger `discussion_threads_guard_moderation` covers what the author rule would otherwise
  allow: only a moderator can pin or unpin, change a post's topic, or create a pinned post; no new
  post can start with an answer; only the question's author or a moderator marks an answer, which
  must be a reply in the same thread that everyone who reads the question can read (public, or
  private only with its thread). For everyone signed in, a post's topic must be in its class,
  and its author can only switch between the same person's named and anonymous profile.
- Moving and visibility, for everyone signed in, moderators included. Signed-in users have no UPDATE
  privilege on `root`, `parent`, `class_id`, `instructors_only` or `draft`; only the database's own
  functions (which run as their owner) change them:
  - a post moves to another thread only through `mark_discussion_thread_duplicate`, which merges only
    public threads, and never to another class;
  - a post's visibility changes only through `set_discussion_thread_visibility` on its thread's root.
    The database works out what a reply inherits when it is saved, not the client: private with a
    private thread, or private on its own under a post that is private on its own or when its author
    asks (the composer doesn't send a visibility). Making a thread private hides its public replies
    and marks them `hidden_with_thread`; making it public again shows only those, so a reply that was
    private before stays private.
  - Locks: a new reply, a visibility change, a merge and a topic move each lock the thread's question
    row first (a merge locks both questions, in id order), so they run one after the other. A reply
    can't land while its thread is being made private and stay public, and two clicks on the
    visibility setting can't cross. The migration sets `lock_timeout` to 10 seconds.
- Reading a private post: staff, its own author and, when the thread's question is private, the
  question's author, only for the replies private with the thread (`hidden_with_thread`,
  `authorize_for_private_discussion_thread()`). Before, anyone with a post in the thread could read
  every private post in it, which a merge could widen. `discussion_private_post_readers()` lists the
  same readers for what the database sends on someone's behalf (reply notifications, unread marks,
  the email digest through `discussion_threads_readable_by()`), so change it with the SELECT policy.
  Realtime follows the same rule: a private row goes to the thread's channel
  (`discussion_thread:<root>`) as its id only, and each viewer's TableController re-reads it under
  the read rule, so it only reaches people who may read it; a question made private sends its id to
  the students' channel, so their lists drop it. Staff get every row in full on the staff channel.
- Counts: `children_count` counts the replies every reader of the question can read (public ones, or
  in a private thread the ones private with it), so it tells nobody about replies they can't read;
  staff see private replies on the thread page. One recount per statement keeps it
  (`recount_discussion_thread_children()`). "N new" counts the viewer's unread marks, and unread marks of
  people who can't read a post are removed (`prune_discussion_thread_read_status()`), including the
  ones made before this migration. Read marks stay, so making the thread public again marks its posts
  new only for the people who hadn't read them.
- The same migration closes older gaps on discussion posts, which aren't capability checks:
  - Mark Duplicate merges only public threads (its list offers only those), keeps a private reply
    private, and has the reply-count trigger recount only the two threads it changed;
  - column privileges keep `created_at`, `likes_count`, `children_count`, `ordinal`, the
    `duplicate_*` fields and `hidden_with_thread` to the database, and the guard sets
    `root_class_id` and `edited_at`;
  - a like goes only on a post the user can see in their class, is made with their named profile,
    can't go on their own post, and can't be moved;
  - a turned-on watch must be on a thread the user can see; reply notifications go only to
    watchers enrolled in the class, and a private reply only to the watchers who can read it;
    new-post notifications skip disabled enrollments; a private post's unread rows go only to the
    people who can read it, and the email digest checks each item's post
    (`discussion_digest_items.comment_id`; an item stored before has none and goes to staff only).
    A digest due with nothing else queued is sent on the next poll;
  - Discord: a private post isn't queued for the class's channel, the hourly stats update skips
    private threads, and the Discord worker re-reads the thread before sending or updating a
    message and drops it unless the thread is still a public question; if it can't read the thread, it
    retries. When a thread that was
    posted is made private, its Discord message is deleted (`delete_message`, queued by
    `queue_discussion_discord_deletes()`). The tracking row stays until the worker has deleted the
    message, and the hourly stats job calls the same function, so a delete that failed or was
    dead-lettered is queued again. When a thread is made public it is posted; when its subject, text
    or shown author changes, its message is updated where it is (also after a topic move or unlink).
    A delete, and the check right after a send, keep a message only if it is the thread's recorded one
    and the thread is public, then queue the thread again (an update, or a post if it is public with
    no message). A failed check is retried as a `delete_message`, never as a second send. Messages
    of threads that were already private when this deployed are deleted once, 15 minutes later, so
    workers that don't know `delete_message` are replaced first;
  - a new reply's parent and thread must be posts the user can see in the reply's class, and its
    root must be the parent's thread (`discussion_threads_guard_reply_target`, which runs as the
    user so the read follows the SELECT policy);
  - error-pin matches leave out private threads and posts of another class, and an error pin's
    thread must be in the pin's class;
  - a discussion topic can't move to another class;
  - `discussion_thread_watcher_cache` (which showed who watches each thread) and
    `discussion_thread_ordinal_counters` (unused, writable by anyone) are dropped;
  - existing replies in private threads were made private and `hidden_with_thread`, so the
    question's author can read them. In a thread where someone other than staff or the question's
    author wrote a private reply, the replies that were already private stay private on their own.
    An existing answer that some of its question's readers can't read was cleared.
- Not part of it: discussion topics' other rules (instructors only), error pins' other rules and AI
  Help (staff tools), posting and follows.

**The default grader role in new classes.** `seed_default_class_roles()` gives the default grader
role every grader capability, listed by name and joined to `capabilities`, so a name that doesn't
exist yet is skipped. When you add a capability graders hold today, add its name to that list,
starting from the latest body of the function: each migration replaces the whole function, so an
older copy would drop the others' names without any error.
