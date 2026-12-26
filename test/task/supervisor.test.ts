/**
 * The supervisor's decision (S18.3, D-210): the caps, the brake, the guard and the browser slot, over records and
 * facts — no systemd, no backend, no clock.
 */

import { describe, expect, test } from "bun:test";
import { readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { aTask } from "./fixture.ts";
import { CAPS, guardProblem, holdsRunner, MIN_DISK_BYTES, MIN_VRAM_BYTES, planTick, usesBrowser, type GuardFacts, type TickFacts } from "../../src/task/supervisor.ts";

const GREEN: GuardFacts = { backendReady: true, vramFreeBytes: MIN_VRAM_BYTES, diskFreeBytes: MIN_DISK_BYTES, portFree: true };
const FACTS: TickFacts = { brake: false, guard: GREEN };

const queued = (id: string, at = "2026-10-05T10:00:00.000Z", more: Parameters<typeof aTask>[0] = {}) => aTask({ id, createdAt: at, status: "queued", ...more });
const running = (id: string, more: Parameters<typeof aTask>[0] = {}) => aTask({ id, status: "running", ...more });

describe("the caps", () => {
  test("two runners at a time, oldest queued first, and the rest wait with the reason", () => {
    const plan = planTick([queued("t-5", "2026-10-05T10:05:00.000Z"), queued("t-1", "2026-10-05T10:01:00.000Z"), queued("t-3", "2026-10-05T10:03:00.000Z")], FACTS);
    expect(plan.start.map((choice) => choice.id)).toEqual(["t-1", "t-3"]);
    expect(plan.skip.map((choice) => choice.id)).toEqual(["t-5"]);
    expect(plan.skip[0]?.why).toContain(`running cap (${CAPS.maxRunning})`);
    expect(plan.refused).toBeNull();
    expect({ running: plan.running, queued: plan.queued }).toEqual({ running: 0, queued: 3 });
  });

  test("a runner holding a task counts against the cap, and only a runner does", () => {
    const records = [running("t-1"), { ...running("t-2"), status: "waiting-backend" as const }, queued("t-3"), { ...queued("t-4"), status: "parked" as const }];
    expect(planTick(records, FACTS).running).toBe(2);
    expect(planTick(records, FACTS).start).toEqual([]);
    expect(planTick(records, FACTS).skip.map((choice) => choice.id)).toEqual(["t-3"]);
  });

  test("one browser task at a time: a queued browser waits while another browser runs, and the next plain task goes", () => {
    const records = [running("t-1", { operate: 2 }), queued("t-2", "2026-10-05T10:02:00.000Z", { operate: 1 }), queued("t-3", "2026-10-05T10:03:00.000Z")];
    const plan = planTick(records, FACTS);
    expect(plan.start.map((choice) => choice.id)).toEqual(["t-3"]);
    expect(plan.skip).toEqual([{ id: "t-2", why: `the browser cap (${CAPS.maxBrowser}) is full` }]);
    expect(plan.browserRunning).toBe(1);
  });
});

describe("what refuses everything", () => {
  test("the brake: nothing starts, and every queued task says why", () => {
    const plan = planTick([queued("t-1", "2026-10-05T10:01:00.000Z")], { ...FACTS, brake: true });
    expect(plan.start).toEqual([]);
    expect(plan.refused).toContain("brake");
    expect(plan.skip[0]?.why).toContain("brake");
  });

  test("the pause (S18.6): the queue keeps its tasks and none of them starts, and the brake still wins the sentence", () => {
    const records = [queued("t-1", "2026-10-05T10:01:00.000Z"), queued("t-2", "2026-10-05T10:02:00.000Z")];
    const paused = planTick(records, { ...FACTS, paused: true });
    expect(paused.start).toEqual([]);
    expect(paused.refused).toContain("paused");
    expect(paused.refused).toContain("resume-all");
    const why = String(paused.refused);
    expect(paused.skip.map((choice) => choice.why)).toEqual([why, why]);
    // Nothing is lost: the queue is still two.
    expect(paused.queued).toBe(2);
    expect(planTick(records, { ...FACTS, paused: true, brake: true }).refused).toContain("brake");
    // Not paused is exactly the old answer.
    expect(planTick(records, { ...FACTS, paused: false }).start.map((choice) => choice.id)).toEqual(["t-1", "t-2"]);
  });

  test("the guard: a backend that did not answer, VRAM, disk or a held port — one reason for all", () => {
    const cases: readonly [GuardFacts, string][] = [
      [{ ...GREEN, backendReady: false }, "readiness"],
      [{ ...GREEN, vramFreeBytes: MIN_VRAM_BYTES - 1 }, "VRAM"],
      [{ ...GREEN, diskFreeBytes: MIN_DISK_BYTES - 1 }, "disk"],
      [{ ...GREEN, portFree: false }, "port"],
    ];
    for (const [guard, phrase] of cases) {
      const plan = planTick([queued("t-1", "2026-10-05T10:01:00.000Z")], { brake: false, guard });
      expect(plan.start).toEqual([]);
      expect(plan.refused).toContain(phrase);
    }
    // A machine with no GPU to ask and no disk reading is not refused for that: the facts are unknown, not bad.
    expect(guardProblem({ ...GREEN, vramFreeBytes: null, diskFreeBytes: null })).toBeNull();
    expect(guardProblem({ ...GREEN, portFree: null })).toBeNull();
    expect(guardProblem(GREEN)).toBeNull();
  });
});

describe("the small predicates", () => {
  test("a runner holds planning, running, waiting and waiting-backend — nothing else", () => {
    for (const status of ["planning", "running", "waiting", "waiting-backend"] as const) expect(holdsRunner(status), status).toBe(true);
    for (const status of ["queued", "parked", "done", "failed", "stopped", "budget"] as const) expect(holdsRunner(status), status).toBe(false);
  });

  test("a browser task is operate 1 or 2", () => {
    expect(usesBrowser({ operate: 0 })).toBe(false);
    expect(usesBrowser({ operate: 1 })).toBe(true);
    expect(usesBrowser({ operate: 2 })).toBe(true);
  });
});

describe("no daily cap exists (AO-5, S18.6 AC3)", () => {
  test("the code that decides a task's limits has no per-day budget to compare against", async () => {
    // AO-5 chose no daily cap: what bounds a task is its own budget (D-154, S18.5), the caps of *concurrency*
    // (S18.3), the deadline and the brake. A day's total is shown by `mind usage` and nowhere turned into a limit.
    // Comments are stripped first, because the decision itself is written in one of them.
    const root = resolve(import.meta.dir, "..", "..");
    for (const file of ["src/task/supervisor.ts", "src/task/budget.ts", "src/task/tick.ts", "src/task/pause.ts", "bin/commands/task.ts"]) {
      const text = (await readFile(join(root, file), "utf8"))
        .replace(/\/\*[\s\S]*?\*\//g, "")
        .replace(/^[ \t]*\/\/.*$/gm, "");
      expect(text, `${file} carries a daily cap`).not.toMatch(/DAILY_[A-Z]|dailyCap|maxPerDay|perDayCap|dailyBudget/);
    }
  });
});
