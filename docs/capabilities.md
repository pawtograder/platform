# Capabilities and class roles

Status: **In progress** (#1010) · Migrations: `20261027120000_class_roles_and_capabilities.sql`, `20261030120000_protect_class_roles.sql`, `20261106120000_role_capabilities_broadcast.sql`, `20261106140000_assignments_save_by_capability.sql`, `20261108120000_review_assignments_by_capability.sql`, `20261119120000_custom_roles_copy_grader_role.sql`, `20261121160200_repository_status_by_capability.sql`, `20261122110000_gradebook_by_capability.sql`, `20261122110100_gradebook_view_by_capability.sql`, `20261122210300_roster_by_capability.sql`, `20261122210400_class_sections_rename_by_capability.sql`, `20261122210500_enrollments_by_capability.sql`, `20261122210600_groups_by_capability.sql`, `20261123150300_rubrics_by_capability.sql`, `20261123160000_announcements_by_capability.sql`, `20261124130000_flashcards_manage_by_capability.sql`, `20261124130100_surveys_polls_by_capability.sql`, `20261128120000_discussion_by_capability.sql`, `20261208120000_office_hours_by_capability.sql`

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
   it in new classes too. It sets up the default roles when a class is created.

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
Groups does for `publish_groups`. `RequireManageReviews` is an older client-side version of the
redirect, used by Bulk Assign and Reassign.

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

## help_students and manage_office_hours

`help_students` covers what staff do to help in office hours (area 10): updating and deleting help
requests (status and assignee), resolving or ending tickets through `finish_help_request`,
escalating through `escalate_help_request`, and reading queue health through `office_hours_queue_health`.
It also covers staff chat messages (`instructors_only`), staff
membership updates, creating moderation records, karma note writes, work-session inserts, joining
and leaving queues (`help_queue_assignments` writes), and creating/editing/deleting help queues.
Day one, the default instructor role, the default grader role and every existing custom role hold
it. Assign / resolve / end / escalate / moderate / karma controls and queue create/edit/delete follow
`useCapability("help_students")`. Helpers and policies that used to call
`authorizeforhelprequeststaff` also keep class admins (the admin role holds no capabilities by
design, so those checks OR the same `user_privileges.role = 'admin'` test the old helper used).

`manage_office_hours` covers instructor-only office hours configuration: help request templates
(insert/update/delete), instructor CRUD on `student_help_activity`, instructor update/delete of
moderation records, deleting (or updating another TA's) work sessions, and updating
`classes.office_hours_health_thresholds`. Day one, only the
default instructor role holds it. Template create/edit/delete and the templates settings page
follow `useCapability` / `useCapabilityOnceLoaded("manage_office_hours")`. Creating a moderation
action is allowed with either capability (matching the INSERT policies), and delete/update of
moderation and work sessions follow `manage_office_hours`. Queue Health Colors inputs and Save Colors
also require it. The classes column allowlist checks each changed column: a custom role with
`manage_office_hours` can update thresholds, but cannot change other class settings. Instructors
also need the capability to update thresholds.

The escalation rules still apply to capability holders and students. An ended (`closed`) ticket
cannot reopen. Direct updates cannot change `escalation_count`, `last_escalated_at`, or
`check_in_expires_at`; only the escalation RPCs update those fields on the caller's behalf.
Students can only change status from `open` or `in_progress` to `resolved`. The student check-in
RPC keeps staging's solo-request rule and locking. The staff dashboard shows health cards and
red-queue alerts only when the feature is enabled and the caller holds `help_students`. It computes
them in the browser from the realtime queue, request and shift tables and does not call
`office_hours_queue_health`. That RPC is still an API of its own, checked separately: the caller
must hold `help_students` in the class.

Starting a shift (Start Working) needs `help_students`. Ending your own open shift does not, so a TA
whose role loses `help_students` can still stop working, and the shift stops counting as staffed.
A work session's request must be in the session's class on UPDATE as well as INSERT.

Left as views or student actions: all office-hours SELECT policies; student create/update of their
own requests; student chat, watchers, receipts and feedback; `authorizeforhelprequeststaff` and
`can_access_help_request` (staff can still read private requests without `help_students`);
video meeting session SELECT and service-role participation writes;
`create_help_request_with_participants` (class membership, not staff-only).

Graders could create and edit help queues and queue assignments before this capability work, so
those writes follow `help_students` rather than `manage_office_hours` (the plan's "configure
queues" row). The team should decide whether queue configuration should move to
`manage_office_hours`, which would take it away from default graders. CLI `help-requests close`
stays instructor-only for the same reason: switching it to `help_students` would give graders a
CLI path they did not have. Starting and ending a video meeting is still authorized by role in the
edge functions, so turning `help_students` off does not stop it; moving those functions to the
capability is left for a follow-up.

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
