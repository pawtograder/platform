/**
 * Auto-extract's page grouping and its progress reporting (#1445).
 *
 * Auto-extract no longer runs inside an HTTP request: exam-async-worker runs it and writes the
 * progress to a job row, which is the only thing the instructor sees while a run that can take
 * minutes is going. Two things have to hold for that display to mean anything.
 *
 * 1. `templateExtractGroupCount` has to agree with how `extractTemplate` actually slices the pages.
 *    The worker records groups_total from the count before the first group settles, so if the two
 *    ever drift the progress reads "3 of 2 done".
 * 2. Progress has to reach `groupsTotal`, including on a run where some group fails. A run that
 *    stops reporting at 1 of 2 and then fails looks stuck, not failed.
 *
 * Run from supabase/functions:  deno test _shared/examVisionTemplateGroups.test.ts
 */
import { assertEquals } from "jsr:@std/assert@^1";
import {
  CompositeExamVisionProvider,
  FakeExamVisionProvider,
  templateExtractGroupCount,
  type PageImage,
  type ProposedTree,
  type TemplateExtractProgress
} from "./examVision.ts";

function pages(n: number): PageImage[] {
  return Array.from({ length: n }, (_, i) => ({
    name: `p${i + 1}.png`,
    bytes: new Uint8Array(),
    width: 1224,
    height: 1584
  }));
}

Deno.test("no pages means no requests", () => {
  assertEquals(templateExtractGroupCount(0), 0);
});

Deno.test("a partial group still costs a request", () => {
  // The 4-page template from #1445 is two groups; an odd page count rounds up rather than
  // dropping the last page.
  assertEquals(templateExtractGroupCount(1), 1);
  assertEquals(templateExtractGroupCount(2), 1);
  assertEquals(templateExtractGroupCount(3), 2);
  assertEquals(templateExtractGroupCount(4), 2);
  assertEquals(templateExtractGroupCount(9), 5);
});

Deno.test("a negative page count is not a negative number of requests", () => {
  // groups_total is written straight into the job row and shown as "x of N"; a negative N would
  // render, not throw.
  assertEquals(templateExtractGroupCount(-3), 0);
});

Deno.test("the count matches the groups extractTemplate actually reports", async () => {
  // The worker writes groups_total from the count and groups_done from the callback. If these
  // two disagreed the progress line would be wrong for every run, so pin them against each other
  // rather than against a hand-written number.
  for (const n of [1, 2, 3, 4, 7, 8]) {
    const seen: TemplateExtractProgress[] = [];
    await new FakeExamVisionProvider().extractTemplate(pages(n), (p) => {
      seen.push(p);
    });
    assertEquals(seen.length, templateExtractGroupCount(n), `group count disagrees for ${n} page(s)`);
    assertEquals(seen.at(-1)?.groupsDone, templateExtractGroupCount(n));
    assertEquals(seen.at(-1)?.groupsTotal, templateExtractGroupCount(n));
  }
});

Deno.test("progress counts up by one and names a real page range", async () => {
  const seen: TemplateExtractProgress[] = [];
  await new FakeExamVisionProvider().extractTemplate(pages(5), (p) => {
    seen.push(p);
  });
  assertEquals(
    seen.map((p) => p.groupsDone),
    [1, 2, 3]
  );
  // The last group of an odd template is one page, and lastPage must not run past the template.
  assertEquals(
    seen.map((p) => [p.firstPage, p.lastPage]),
    [
      [1, 2],
      [3, 4],
      [5, 5]
    ]
  );
});

Deno.test("extraction still succeeds when the progress sink throws", async () => {
  // The sink writes a row to the database. A failed write must not lose a paid extraction, so
  // extractTemplate swallows it.
  const tree = await new FakeExamVisionProvider().extractTemplate(pages(4), () => {
    throw new Error("job row update failed");
  });
  assertEquals(tree, { questions: [], regions: [] });
});

Deno.test("extraction runs with no progress sink at all", async () => {
  // The CLI and any other caller pass no callback.
  const tree = await new FakeExamVisionProvider().extractTemplate(pages(3));
  assertEquals(tree, { questions: [], regions: [] });
});

Deno.test("the composite provider forwards the progress callback to Gemini", async () => {
  // Every deployed environment gets CompositeExamVisionProvider; only tests and the local stack
  // get the fake. The composite used to declare extractTemplate(pages) and call
  // this.gemini.extractTemplate(pages), dropping the callback. That type-checks, because an
  // implementation may take fewer parameters than its interface, and every test above still
  // passed, because the fake invokes the callback itself. Against real Gemini the job row stayed
  // at groups_done 0 for the whole run, so the editor showed no progress and then jumped to done:
  // the one thing the job row exists to show.
  let reached: ((p: TemplateExtractProgress) => void | Promise<void>) | undefined;
  const gemini = {
    extractTemplate(_pages: PageImage[], onProgress?: (p: TemplateExtractProgress) => void | Promise<void>) {
      reached = onProgress;
      return Promise.resolve({ questions: [], regions: [] } as ProposedTree);
    }
  } as unknown as ConstructorParameters<typeof CompositeExamVisionProvider>[1];

  const seen: TemplateExtractProgress[] = [];
  const provider = new CompositeExamVisionProvider(
    {} as unknown as ConstructorParameters<typeof CompositeExamVisionProvider>[0],
    gemini
  );
  await provider.extractTemplate(pages(4), (p) => {
    seen.push(p);
  });

  // The caller's callback has to be the one Gemini received, not undefined and not a wrapper that
  // never fires.
  assertEquals(typeof reached, "function");
  await reached?.({ groupsTotal: 2, groupsDone: 1, firstPage: 1, lastPage: 2, ok: true });
  assertEquals(seen.length, 1);
  assertEquals(seen[0].groupsDone, 1);
});
