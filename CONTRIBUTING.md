# Contributing to Pawtograder

## Working with agents

Most changes to Pawtograder are written with an agent, and that's fine. This section covers what the person opening the PR still owns. It applies to every contributor, and to reviewers as much as authors. The checks an agent runs before it opens or updates a PR are in [`AGENTS.md`](./AGENTS.md#before-you-open-or-update-a-pull-request).

### 1. Every claim in your PR is yours

- "Tests pass" means you ran them on this branch, and the PR shows the command and the result.
- "No new type errors" means you ran `npx tsc --noEmit` on this branch.
- If the PR cites users, TAs or interviews, link the notes.
- If an agent reviewed your change, say so, and link or paste what it found. That covers the code. A person still reviews the rest (section 6).

A claim is **checked** when you can show the command you or an agent ran, or the page you clicked through, and what it returned.

### 2. Look outside your own PR

- Before you pick a migration version, check the newest one on `staging` and the migrations in every open PR. [`supabase/migrations/AGENTS.md`](./supabase/migrations/AGENTS.md) has a command that lists collisions.
- If your PR touches a migration, a table, an RLS policy or a shared file that another open PR also touches, comment on that PR and link yours.
- Merge `staging` into your branch and keep CI green. A red build isn't something your reviewer should have to work around.

### 3. Answer in words

- A review thread is **answered** when you reply on it: either the commit that fixes it, or why you won't change it. A silent push isn't an answer, and neither is resolving the thread without a reply.
- If you requested changes, come back after the author replies. Approve, or say what's still open.
- Authors and reviewers both answer within 48 hours. For a reviewer, the review request is the question, and the clock starts when the PR is marked ready for review, not while it's a draft. "I need a day on this one" counts as an answer. If 48 hours pass with no answer, ping the person on Discord.
- **A reply to a person is yours.** Your agent can reply to bot reviewers (CodeRabbit, Codex) on its own: fix the finding, or say why not. For a human reviewer, an agent can draft the reply, and can post it once you've read and approved the text. Never make a reviewer the first person to read your agent's words.
- If you promise something by a date and it slips, say so on the thread.
- Re-request a review only after you've pushed a fix or replied on every open thread.

### 4. Size it for a person

- Design your PR so a reviewer can do their part (section 6) in about 20 minutes. How you get there is for you and your reviewer to work out: a stack, a design discussion before the code, or a walkthrough. A picture is worth a thousand words. If you expect a change to run long, raise it with your reviewer before you open the PR, and note what you agreed in the description.
- Splitting has costs too: every PR runs CI, needs its own description and review round, and has to be rebased when the one below it changes. Don't break a change into a string of tiny PRs to get under 20 minutes. Each PR in a stack should make sense on its own.
- If your PR is stacked, say which PR it sits on and which commits are new. Or base it on that PR's branch, so the diff shows only yours.
- Write the description for the human part of the review: the overall shape of the change and its architectural decisions, how you read the requirements, and, for a UI change, screenshots or a preview. A decision someone will need after the PR closes goes in a file in the repo.
- Draft means not ready. Mark the PR ready when you want a review, and don't leave a draft sitting for weeks.

### 5. Talk before you change someone else's work

- If your agent's output changes a teammate's design or reopens a decision that was already made, talk to that person first. If it can't wait, open the PR now, tag them, and say how to revert it.
- Check your agent's output yourself before anyone else reads it. Don't ask teammates to run it through their agents.
- Design proposals go in a PR against the design doc, where they can be reviewed line by line, not as a PDF in chat.

### 6. Who reviews what

- Rely on agents for code-level issues: correctness, tests, types, error handling and style. Rely on people for what an agent can't judge: the architecture, the UX, and whether the PR reads the requirements the way its users meant them.
- Start every review with an Agent line: what the agent covered, and what you looked at yourself. For example: "Agent: `/code-review` covered the code; I reproduced finding 1 and dropped 3. I checked the schema design and clicked through the regrade flow on staging." A small review needs only a few words, such as "Agent: none."

### 7. If writing doesn't settle it, talk

- If a reviewer's concern is still open after one round of written replies, take it to a short conversation, in person or on a call. Do it within two working days, and keep it to about 15 minutes.
- In that conversation, the author shows the reviewer that the change follows these conventions: what they checked and how, which other PRs it touches, and why it's the size it is.
- Afterwards, the author posts a two- or three-line summary on the thread: what was agreed, and what changes.
- Either way the time is well spent. If the author can show it, the reviewer learns how they did it. If they can't, the author learns what was missing.
