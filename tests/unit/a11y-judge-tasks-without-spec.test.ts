/** A task with no replay spec must be reported, or a run looks complete without it (#916). */
import { loadPlans, tasksWithoutSpec } from "@/tools/a11y-judge/vo/plans";
import { TASKS } from "@/tools/a11y-judge/agent/tasks";

describe("tasksWithoutSpec", () => {
  const plans = loadPlans();

  it("names a task whose spec is missing", () => {
    const removed = plans[0].id;
    expect(tasksWithoutSpec(plans.slice(1))).toContain(removed);
  });

  it("accounts for every defined task", () => {
    expect(plans.length + tasksWithoutSpec(plans).length).toBe(TASKS.length);
  });
});
