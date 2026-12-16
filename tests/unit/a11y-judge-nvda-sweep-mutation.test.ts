/**
 * Unit tests for the sweep-mutation reporting surface added for issue #913
 * (tools/a11y-judge/nvda/report.ts).
 *
 * The defect these guard against is a REPORTING one as much as a driver one.
 * #913 was filed against the app — "NVDA announces all three survey options as
 * checked", WCAG 4.1.2 — when NVDA had reported the state correctly every time:
 * the driver's own `next` sweep is ArrowDown, and in NVDA focus mode an arrow
 * inside a radio group moves AND selects. The run stayed green because the
 * survey lane asserted only `survey_responses.is_submitted === true` and nothing
 * anywhere said the sweep had touched the answers. So a mutation must reach the
 * summary, and it must say which way the answer moved.
 *
 * LOCATION NOTE: this repo's jest config only discovers tests under tests/unit,
 * so the test lives here and imports from tools/ (matching the sibling
 * a11y-judge-report / a11y-judge-evidence tests).
 */
import { describeSweepMutation, renderSummary, type TaskReport } from "../../tools/a11y-judge/nvda/report";
import {
  ACT_LINE_NAMES_A_CONTROL,
  NvdaCommandTimeoutError,
  NvdaHarness,
  type SweepMutation
} from "../../tools/a11y-judge/nvda/nvdaHarness";

function mutation(overrides: Partial<SweepMutation> = {}): SweepMutation {
  return {
    stepIndex: 42,
    command: "next",
    kind: "radio",
    key: "q2_sq_7",
    before: "Just right",
    after: "Too fast",
    leftFocusMode: true,
    restore: "restored|q2_sq_7|Just right",
    restored: true,
    ...overrides
  };
}

function report(overrides: Partial<TaskReport> = {}): TaskReport {
  return {
    id: "survey-taking__survey-complete",
    pageId: "survey-taking",
    taskId: "survey-complete",
    taskKind: "write",
    status: "passed",
    durationMs: 61_000,
    stepCount: 30,
    resyncs: [],
    steps: [],
    ...overrides
  };
}

/**
 * The discriminator retargetActToControl turns on, and the one that took three
 * red lane runs to get right. Both cases below report a bare `label` navigator
 * object, so the object alone cannot tell them apart — only the LINE can.
 */
describe("ACT_LINE_NAMES_A_CONTROL", () => {
  // The defect: NVDA puts the SurveyJS choice's name on a line of its own with
  // no role word, while the control sits on the previous line, nameless. Enter
  // on these lines is a dead key (measured: nothing checked, activeElement BODY).
  it("does not match a bare label-text line — the case that needs retargeting", () => {
    for (const line of ["Just right", "Too slow", "Too fast", "Graphs", "DP", "Systems"]) {
      expect(ACT_LINE_NAMES_A_CONTROL.test(line)).toBe(false);
    }
  });

  // The counter-example that broke office-hours__help-request in run
  // 31273130928: a `label` object too, but the line names its own role and Enter
  // works, so this act must be left alone.
  it("matches a line that announces its own control", () => {
    const lines = [
      "Privacy (Optional), check box, checked, Private requests are only visible to course staff",
      "Just right, radio button, not checked",
      "out of edit, clickable, button, Complete",
      "Reference Assignment (Optional), combo box, collapsed, has auto complete, editable",
      "Reply..., edit, multi line, blank",
      "Sign in with magic link, link"
    ];
    for (const line of lines) expect(ACT_LINE_NAMES_A_CONTROL.test(line)).toBe(true);
  });

  it("tolerates NVDA's spacing of checkbox", () => {
    expect(ACT_LINE_NAMES_A_CONTROL.test("Privacy, checkbox, checked")).toBe(true);
    expect(ACT_LINE_NAMES_A_CONTROL.test("Privacy, check box, checked")).toBe(true);
  });
});

describe("describeSweepMutation", () => {
  it("names the control and both answers, so the reader can see the sweep wrote", () => {
    const line = describeSweepMutation(mutation());
    expect(line).toContain("step 42");
    expect(line).toContain("next");
    expect(line).toContain('"q2_sq_7"');
    expect(line).toContain('"Just right"');
    expect(line).toContain('"Too fast"');
  });

  it("distinguishes a confirmed restore from a failed one", () => {
    expect(describeSweepMutation(mutation())).toContain("restore: confirmed");
    const failed = describeSweepMutation(mutation({ restored: false, restore: "no-element|" }));
    expect(failed).toContain("restore: FAILED");
    expect(failed).toContain("no-element|");
  });

  // "The guard never ran" and "the guard ran and the arrow mutated anyway" are
  // different bugs: only the second means NVDA was still in focus mode after an
  // Escape, so the flag has to survive into the rendered line.
  it("reports whether the pre-emptive exitFocusMode fired", () => {
    expect(describeSweepMutation(mutation({ leftFocusMode: true }))).toContain("left focus mode first: true");
    expect(describeSweepMutation(mutation({ leftFocusMode: false }))).toContain("left focus mode first: false");
  });
});

describe("renderSummary sweep-mutation section", () => {
  it("is absent when no sweep changed anything", () => {
    const summary = renderSummary([report()], {});
    expect(summary).not.toContain("Sweep mutations");
  });

  // The load-bearing case: the task PASSED its predicate, and the mutation is
  // the only thing saying the recorded answer belongs to the driver.
  it("appears for a PASSED task whose sweep changed an answer", () => {
    const summary = renderSummary([report({ sweepMutations: [mutation()] })], {});
    expect(summary).toContain("Sweep mutations");
    expect(summary).toContain("survey-taking__survey-complete");
    expect(summary).toContain('"Just right"');
    expect(summary).toContain('"Too fast"');
    expect(summary).toContain("#913");
  });

  it("lists every mutating step, not just the first", () => {
    const summary = renderSummary(
      [
        report({
          sweepMutations: [
            mutation({ stepIndex: 10, after: "Too fast" }),
            mutation({ stepIndex: 11, command: "previous", before: "Too fast", after: "Too slow" })
          ]
        })
      ],
      {}
    );
    expect(summary).toContain("step 10");
    expect(summary).toContain("step 11");
    expect(summary).toContain("previous");
  });
});

describe("NvdaHarness arrowSweep focus-mode exit cache and timeout handling", () => {
  function makeHarness(options: {
    hostEval: (js: string) => Promise<string>;
    perform?: (cmd: unknown, opts?: unknown) => Promise<void>;
    next?: (opts?: unknown) => Promise<void>;
    act?: (opts?: unknown) => Promise<void>;
  }) {
    const perform = jest.fn(options.perform ?? (async () => {}));
    const next = jest.fn(options.next ?? (async () => {}));
    const act = jest.fn(options.act ?? (async () => {}));
    const harness = new NvdaHarness({ hostEval: options.hostEval });
    const fakeNvda = {
      keyboardCommands: {
        exitFocusMode: { name: "exitFocusMode" },
        moveToNextHeading: { name: "moveToNextHeading" },
        moveToNextFormField: { name: "moveToNextFormField", representation: "F" },
        moveToPreviousFormField: { name: "moveToPreviousFormField", representation: "Shift+F" }
      },
      perform,
      next,
      previous: jest.fn(async () => {}),
      act,
      spokenPhraseLog: jest.fn(async () => ["Just right"]),
      itemTextLog: jest.fn(async () => ["Just right"]),
      itemText: jest.fn(async () => "Just right")
    };
    (harness as unknown as { nvdaInstance: unknown }).nvdaInstance = fakeNvda;
    return { harness, perform, next, act };
  }

  it("caches exitFocusMode only for the same focused element and clears it across non-sweep commands and hops", async () => {
    // Each arrowSweep calls hostEval twice: before (remember=true) and after (remember=false).
    const readings = [
      // 1st next on radio el1: first encounter (sameElement=false) -> exits focus mode
      JSON.stringify({ kind: "radio", key: "q2", value: "Just right", sameElement: false }),
      JSON.stringify({ kind: "radio", key: "q2", value: "Just right", sameElement: true }),
      // 2nd next on same radio el1 (sameElement=true) -> cache hit, no repeat Escape
      JSON.stringify({ kind: "radio", key: "q2", value: "Just right", sameElement: true }),
      JSON.stringify({ kind: "radio", key: "q2", value: "Just right", sameElement: true }),
      // 3rd next on a DIFFERENT radio el2 with the same name/key (sameElement=false) -> must exit focus mode again
      JSON.stringify({ kind: "radio", key: "q2", value: "Just right", sameElement: false }),
      JSON.stringify({ kind: "radio", key: "q2", value: "Just right", sameElement: true }),
      // 4th next after `act` re-activates el2 (sameElement=true, but cache was cleared) -> must exit focus mode again
      JSON.stringify({ kind: "radio", key: "q2", value: "Just right", sameElement: true }),
      JSON.stringify({ kind: "radio", key: "q2", value: "Just right", sameElement: true }),
      // 5th next after `moveToControl` (sameElement=true, but cache was cleared) -> must exit focus mode again
      JSON.stringify({ kind: "radio", key: "q2", value: "Just right", sameElement: true }),
      JSON.stringify({ kind: "radio", key: "q2", value: "Just right", sameElement: true })
    ];
    let idx = 0;
    const { harness, perform, next } = makeHarness({
      hostEval: async () => readings[idx++] ?? ""
    });

    await harness.run("next");
    await harness.run("observe"); // read-only observe must NOT invalidate the cache
    await harness.run("moveToNextHeading"); // browse-only navigation must NOT invalidate the cache
    await harness.run("next");
    // 1 exitFocusMode + 1 moveToNextHeading = 2 perform calls (no repeat exitFocusMode)
    expect(perform).toHaveBeenCalledTimes(2);

    await harness.run("next");
    expect(perform).toHaveBeenCalledTimes(3);

    await harness.run("act");
    await harness.run("next");
    expect(perform).toHaveBeenCalledTimes(4);

    await harness.moveToControl("next");
    // moveToControl itself calls perform once (moveToNextFormField)
    expect(perform).toHaveBeenCalledTimes(5);
    await harness.run("next");
    expect(perform).toHaveBeenCalledTimes(6);
    expect(next).toHaveBeenCalledTimes(5);
  });

  it("captures and restores all selected options on a multiple select", async () => {
    document.body.innerHTML = `
      <select name="topics" multiple>
        <option value="Graphs" selected>Graphs</option>
        <option value="DP" selected>DP</option>
        <option value="Systems">Systems</option>
      </select>
    `;
    const select = document.querySelector<HTMLSelectElement>("select")!;
    select.focus();

    const { harness } = makeHarness({
      hostEval: async (js) => String((0, eval)(js) ?? ""),
      next: async () => {
        // First option stays selected ("Graphs"), but second option changes from DP to Systems.
        select.options[1].selected = false;
        select.options[2].selected = true;
      }
    });

    await harness.run("next");
    const [mut] = harness.takeSweepMutations();
    expect(mut).toMatchObject({
      kind: "value",
      key: "topics",
      before: JSON.stringify(["0:Graphs", "1:DP"]),
      after: JSON.stringify(["0:Graphs", "2:Systems"]),
      restored: true
    });
    expect([...select.options].map((o) => o.selected)).toEqual([true, true, false]);
  });

  it("stops an abandoned readNext sweep after run() times out", async () => {
    jest.useFakeTimers();
    try {
      const deferred: { resolve: ((v: string) => void) | null } = { resolve: null };
      let probeCalls = 0;
      const next = jest.fn(async () => {});
      const perform = jest.fn(async () => {});
      const harness = new NvdaHarness({
        commandTimeoutMs: 500,
        hostEval: () => {
          probeCalls += 1;
          return new Promise<string>((resolve) => {
            deferred.resolve = resolve;
          });
        }
      });
      (harness as unknown as { nvdaInstance: unknown }).nvdaInstance = {
        keyboardCommands: { exitFocusMode: { name: "exitFocusMode" } },
        perform,
        next,
        previous: jest.fn(async () => {}),
        act: jest.fn(async () => {}),
        spokenPhraseLog: jest.fn(async () => []),
        itemTextLog: jest.fn(async () => []),
        itemText: jest.fn(async () => "")
      };

      const runPromise = harness.run("readNext", "3");
      const assertion = expect(runPromise).rejects.toThrow(NvdaCommandTimeoutError);
      await jest.advanceTimersByTimeAsync(600);
      await assertion;

      // Now the hung host probe finally resolves — the invalidated sweep must NOT issue Escape or next().
      deferred.resolve?.(JSON.stringify({ kind: "radio", key: "q2", value: "Just right", sameElement: false }));
      await Promise.resolve();
      await Promise.resolve();
      expect(probeCalls).toBe(1);
      expect(perform).not.toHaveBeenCalled();
      expect(next).not.toHaveBeenCalled();
      expect(harness.takeSweepMutations()).toEqual([]);
    } finally {
      jest.useRealTimers();
    }
  });

  it("checks for sweep mutations and records them even when the arrow gesture rejects", async () => {
    const readings = [
      JSON.stringify({ kind: "radio", key: "q2", value: "Just right", sameElement: false }),
      JSON.stringify({ kind: "radio", key: "q2", value: "Too fast", sameElement: true }),
      "restored|q2|Just right",
      JSON.stringify({ kind: "radio", key: "q2", value: "Just right", sameElement: true })
    ];
    let idx = 0;
    const { harness } = makeHarness({
      hostEval: async () => readings[idx++] ?? "",
      next: async () => {
        throw new Error("guidepup speech capture failed");
      }
    });

    const obs = await harness.run("next");
    expect(obs.error).toContain("guidepup speech capture failed");
    const mutations = harness.takeSweepMutations();
    expect(mutations).toHaveLength(1);
    expect(mutations[0]).toMatchObject({
      command: "next",
      kind: "radio",
      key: "q2",
      before: "Just right",
      after: "Too fast",
      restored: true
    });
  });

  it("restores radio selections via click() and marks DOM-only fallbacks as unconfirmed", async () => {
    // 1. Live jsdom radio group: verify the restore script clicks the target radio
    // so React's click-delegated radio onChange handler fires.
    document.body.innerHTML = `
      <form>
        <input type="radio" name="q2" value="Just right" checked />
        <input type="radio" name="q2" value="Too fast" />
      </form>
    `;
    const radios = [...document.querySelectorAll<HTMLInputElement>('input[type="radio"]')];
    const clickSpy = jest.fn();
    radios[0].addEventListener("click", clickSpy);
    radios[0].focus();

    const { harness } = makeHarness({
      hostEval: async (js) => String((0, eval)(js) ?? ""),
      next: async () => {
        // Simulate focus-mode arrow selecting the next radio option.
        radios[1].checked = true;
      }
    });

    await harness.run("next");
    const [liveMutation] = harness.takeSweepMutations();
    expect(clickSpy).toHaveBeenCalledTimes(1);
    expect(radios[0].checked).toBe(true);
    expect(liveMutation).toMatchObject({
      before: "Just right",
      after: "Too fast",
      restore: "restored|q2|Just right",
      restored: true
    });

    // 2. If click() could not check the target and restore fell back to DOM-only,
    // restored must be reported as false rather than confirmed.
    const fallbackReadings = [
      JSON.stringify({ kind: "radio", key: "q2", value: "Just right", sameElement: false }),
      JSON.stringify({ kind: "radio", key: "q2", value: "Too fast", sameElement: true }),
      "restored-dom-only|q2|Just right",
      JSON.stringify({ kind: "radio", key: "q2", value: "Just right", sameElement: true })
    ];
    let idx = 0;
    const { harness: fallbackHarness } = makeHarness({
      hostEval: async () => fallbackReadings[idx++] ?? ""
    });
    await fallbackHarness.run("next");
    const [fallbackMutation] = fallbackHarness.takeSweepMutations();
    expect(fallbackMutation.restored).toBe(false);
    expect(fallbackMutation.restore).toBe("restored-dom-only|q2|Just right");
  });

  it("does not press Enter a second time when retargetActToControl stands down", async () => {
    let currentSpoken = "Just right";
    const { harness, act, perform } = makeHarness({
      hostEval: async () => "checked:",
      act: async () => {
        // First Enter lands on / announces a control without toggling a radio/checkbox.
        currentSpoken = "Complete, button";
      }
    });
    const fakeNvda = (harness as unknown as { nvdaInstance: Record<string, unknown> }).nvdaInstance;
    fakeNvda.itemText = jest.fn(async () => currentSpoken);
    fakeNvda.spokenPhraseLog = jest.fn(async () => [currentSpoken]);
    fakeNvda.itemTextLog = jest.fn(async () => [currentSpoken]);
    // Pre-populate the cursor check that corroborateCursor would record for this step:
    // bare "label" navigator object, abstained.
    (
      harness as unknown as {
        cursorChecks: Array<{
          stepIndex: number;
          command: string;
          milestone: string;
          reply: string;
          verdict: string;
          objectTokens: string[];
          milestoneTokens: string[];
          overlap: string[];
        }>;
      }
    ).cursorChecks.push({
      stepIndex: 0,
      command: "act",
      milestone: "just right",
      reply: "label",
      verdict: "abstained",
      objectTokens: [],
      milestoneTokens: ["just", "right"],
      overlap: []
    });

    await (
      harness as unknown as { execute: (cmd: string, arg?: string, ctx?: { milestone?: string }) => Promise<void> }
    ).execute("act", undefined, { milestone: "just right" });

    expect(act).toHaveBeenCalledTimes(1);
    expect(perform).not.toHaveBeenCalled();
  });

  it("does not press Enter a second time when moveToControl leaves stale bare-label speech", async () => {
    const { harness, act, perform } = makeHarness({
      hostEval: async () => "checked:",
      perform: async () => {
        throw new Error("quick-nav failed");
      }
    });
    const fakeNvda = (harness as unknown as { nvdaInstance: Record<string, unknown> }).nvdaInstance;
    fakeNvda.itemText = jest.fn(async () => "Just right");
    fakeNvda.spokenPhraseLog = jest.fn(async () => ["Just right"]);
    fakeNvda.itemTextLog = jest.fn(async () => ["Just right"]);
    (
      harness as unknown as {
        cursorChecks: Array<{
          stepIndex: number;
          command: string;
          milestone: string;
          reply: string;
          verdict: string;
          objectTokens: string[];
          milestoneTokens: string[];
          overlap: string[];
        }>;
      }
    ).cursorChecks.push({
      stepIndex: 0,
      command: "act",
      milestone: "just right",
      reply: "label",
      verdict: "abstained",
      objectTokens: [],
      milestoneTokens: ["just", "right"],
      overlap: []
    });

    await (
      harness as unknown as { execute: (cmd: string, arg?: string, ctx?: { milestone?: string }) => Promise<void> }
    ).execute("act", undefined, { milestone: "just right" });

    expect(perform).toHaveBeenCalledTimes(1);
    expect(act).toHaveBeenCalledTimes(1);
  });

  it("scopes radio group detection and restoration by form ownership", async () => {
    // A form-owned radio group and a formless radio group sharing the same name="q2",
    // plus an external input associated with the form via the HTML `form` attribute.
    document.body.innerHTML = `
      <form id="f1">
        <input type="radio" name="q2" value="Form A" checked />
      </form>
      <input type="radio" name="q2" form="f1" value="Form B" />
      <input type="radio" name="q2" value="Loose A" checked />
      <input type="radio" name="q2" value="Loose B" />
    `;
    const allRadios = [...document.querySelectorAll<HTMLInputElement>('input[type="radio"]')];
    const [formA, formB, looseA, looseB] = allRadios;
    expect(formA.form).not.toBeNull();
    expect(formB.form).toBe(formA.form);
    expect(looseA.form).toBeNull();
    looseA.focus();

    const { harness } = makeHarness({
      hostEval: async (js) => String((0, eval)(js) ?? ""),
      next: async () => {
        looseB.checked = true;
      }
    });

    await harness.run("next");
    const [looseMutation] = harness.takeSweepMutations();
    expect(looseMutation).toMatchObject({ before: "Loose A", after: "Loose B", restored: true });
    expect(looseA.checked).toBe(true);
    expect(formA.checked).toBe(true);

    // Now test the form-owned radio group where the mutated member is outside <form> via form="f1".
    formA.focus();
    const { harness: formHarness } = makeHarness({
      hostEval: async (js) => String((0, eval)(js) ?? ""),
      next: async () => {
        formA.checked = false;
        formB.checked = true;
      }
    });
    await formHarness.run("next");
    const [formMutation] = formHarness.takeSweepMutations();
    expect(formMutation).toMatchObject({ before: "Form A", after: "Form B", restored: true });
    expect(formA.checked).toBe(true);
  });

  it("propagates exitFocusMode timeout instead of queueing the arrow behind a hung Escape", async () => {
    jest.useFakeTimers();
    try {
      const { harness, next } = makeHarness({
        hostEval: async () => JSON.stringify({ kind: "radio", key: "q2", value: "Just right", sameElement: false }),
        perform: () => new Promise<void>(() => {}) // never resolves
      });

      const runPromise = harness.run("next");
      // Attach rejection assertion before advancing timers so Node never flags an unhandled rejection.
      const assertion = expect(runPromise).rejects.toThrow(NvdaCommandTimeoutError);
      await jest.advanceTimersByTimeAsync(4_500);
      await assertion;
      expect(next).not.toHaveBeenCalled();
    } finally {
      jest.useRealTimers();
    }
  });
});
