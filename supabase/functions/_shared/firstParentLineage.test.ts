/** Run from supabase/functions: deno test --no-check _shared/firstParentLineage.test.ts */
import { assertEquals, assertRejects } from "jsr:@std/assert@^1";
import { isFirstParentAncestor } from "./firstParentLineage.ts";

/** An id made of one character. */
const id = (char: string) => char.repeat(40);
const [BASE, HEAD, STUDENT, SYNC, DEV] = ["a", "b", "c", "d", "e"].map(id);
const commit = (sha: string, ...parents: string[]) => ({ sha, parents: parents.map((parent) => ({ sha: parent })) });

/** An Octokit whose every comparison has `data`, and the comparisons it was asked for. */
function comparing(data: unknown) {
  const asked: string[] = [];
  const request = (_route: string, params: { owner: string; repo: string; basehead: string }) => {
    asked.push(`${params.owner}/${params.repo} ${params.basehead}`);
    return data instanceof Error ? Promise.reject(data) : Promise.resolve({ data });
  };
  return { octokit: { request }, asked };
}
const ahead = (...commits: ReturnType<typeof commit>[]) => ({
  status: "ahead",
  total_commits: commits.length,
  commits
});

for (const [what, data, expected] of [
  ["a commit on top", ahead(commit(HEAD, BASE)), true],
  ["the student's own merge of a feature branch", ahead(commit(STUDENT, BASE), commit(HEAD, BASE, STUDENT)), true],
  ["a sync's merge into the branch that had it", ahead(commit(SYNC, BASE), commit(HEAD, BASE, SYNC)), true],
  ["a sync's merge into another branch", ahead(commit(DEV), commit(SYNC, BASE), commit(HEAD, DEV, SYNC)), false],
  [
    "a commit on top of such a merge",
    ahead(commit(DEV), commit(SYNC, BASE), commit(STUDENT, DEV, SYNC), commit(HEAD, STUDENT)),
    false
  ],
  ["a history that diverged", { ...ahead(commit(HEAD, BASE)), status: "diverged" }, false],
  ["a head that is behind", { status: "behind", total_commits: 0, commits: [] }, false],
  ["a comparison that lists only some commits", { ...ahead(commit(HEAD, BASE)), total_commits: 251 }, false],
  ["commits without parents", { status: "ahead", total_commits: 1, commits: [{ sha: HEAD }] }, false],
  ["parents in a circle", ahead(commit(HEAD, STUDENT), commit(STUDENT, HEAD)), false]
] as [string, unknown, boolean][]) {
  Deno.test(`first parents ${expected ? "lead" : "don't lead"} to the base: ${what}`, async () => {
    const { octokit, asked } = comparing(data);
    assertEquals(await isFirstParentAncestor(octokit, "org/repo", BASE, HEAD), expected);
    assertEquals(asked, [`org/repo ${BASE}...${HEAD}`]);
  });
}

Deno.test("the same commit is its own ancestor, a missing one is none, and neither asks GitHub", async () => {
  const { octokit, asked } = comparing(ahead());
  assertEquals(await isFirstParentAncestor(octokit, "org/repo", BASE, BASE.toUpperCase()), true);
  for (const [base, head] of [
    [null, HEAD],
    [BASE, undefined],
    ["", ""]
  ]) {
    assertEquals(await isFirstParentAncestor(octokit, "org/repo", base, head), false);
  }
  assertEquals(asked, []);
});

Deno.test("ids are compared without their case", async () => {
  const { octokit } = comparing(ahead(commit(HEAD.toUpperCase(), BASE.toUpperCase())));
  assertEquals(await isFirstParentAncestor(octokit, "org/repo", BASE, HEAD), true);
});

Deno.test("a commit that the repository doesn't have is no ancestor, and any other failure is thrown", async () => {
  const failing = (status: number) => comparing(Object.assign(new Error("GitHub"), { status })).octokit;
  assertEquals(await isFirstParentAncestor(failing(404), "org/repo", BASE, HEAD), false);
  await assertRejects(() => isFirstParentAncestor(failing(502), "org/repo", BASE, HEAD), Error, "GitHub");
});
