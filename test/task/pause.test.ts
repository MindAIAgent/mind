/**
 * S18.6 (AO-5) — the soft kill switch: while the owner's pause is on, a step that is running finishes and nothing
 * new starts; the task parks with the reason that names the pause, and `resume-all` is what lifts it.
 */

import { afterEach, describe, expect, test } from "bun:test";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { clearPause, PAUSE_FILE, PAUSE_PARK_REASON, parkedByPause, pauseOf, requestPause } from "../../src/task/pause.ts";
import { runTask, type RunnerDeps, type StepTurn } from "../../src/task/runner.ts";
import { createTask, readTask, taskDirIn, type TaskRecord } from "../../src/task/store.ts";
import { aTask, cleanup, said, SUBJECT, tempHome } from "./fixture.ts";

const scratch: string[] = [];
afterEach(() => cleanup(scratch));

const SELF = { pid: process.pid, start: 1 };
const stat = (pid: number) => (pid === process.pid ? { startTicks: 1 } : null);
const plan = said({ plan: ["one", "two"] });

function answer(text: string, overrides: Partial<StepTurn> = {}): StepTurn {
  return { code: 0, text, turnId: crypto.randomUUID(), backend: "ollama", tokens: 10, ms: 1000, error: "", ...overrides };
}

/** A runner whose pause answer the test moves, on a clock that is fixed. */
async function setup(record: TaskRecord, script: (prompt: string) => StepTurn) {
  const box = await tempHome(scratch);
  await createTask(box.tasks, record);
  const pauses = { on: false };
  const steps: number[] = [];
  const deps: RunnerDeps = {
    tasks: box.tasks,
    now: () => new Date("2026-10-05T12:00:00Z"),
    say: () => undefined,
    brake: async () => false,
    paused: async () => pauses.on,
    turn: async (_record, prompt, n, onStart) => {
      steps.push(n);
      await onStart({ pid: 4242, start: 9 });
      return script(prompt);
    },
    self: SELF,
    stopping: () => false,
    stat,
    harden: async () => ({ ok: true }),
  };
  const reread = async () => {
    const read = await readTask(box.tasks, SUBJECT, record.id);
    if (!read.ok) throw new Error(read.reason);
    return read.record;
  };
  return { box, deps, pauses, steps, reread };
}

describe("the pause's file (S18.6)", () => {
  test("its existence is the fact, its contents are only a sentence, and asking twice keeps the first author", async () => {
    const box = await tempHome(scratch);
    await mkdir(box.tasks, { recursive: true });
    expect(await pauseOf(box.tasks)).toEqual({ paused: false, by: null, at: null });

    const first = await requestPause(box.tasks, "the owner, at a terminal", new Date("2026-10-05T12:00:00Z"));
    expect(first).toEqual({ by: "the owner, at a terminal", at: "2026-10-05T12:00:00.000Z" });
    expect(await pauseOf(box.tasks)).toEqual({ paused: true, by: "the owner, at a terminal", at: "2026-10-05T12:00:00.000Z" });
    // Idempotent: the second ask does not rewrite who asked first.
    expect(await requestPause(box.tasks, "someone else", new Date("2026-10-05T13:00:00Z"))).toEqual(first);
    expect((await readFile(join(box.tasks, PAUSE_FILE), "utf8"))).toContain("the owner, at a terminal");

    // A file nobody can read still pauses: existence is the fact, the reason for the brake's own reason (src/decide/stop.ts).
    await writeFile(join(box.tasks, PAUSE_FILE), "not json at all");
    expect(await pauseOf(box.tasks)).toEqual({ paused: true, by: null, at: null });

    expect(await clearPause(box.tasks)).toBe(true);
    expect(await pauseOf(box.tasks)).toEqual({ paused: false, by: null, at: null });
    // Clearing what is not there is what was asked already, not an error.
    expect(await clearPause(box.tasks)).toBe(false);
  });

  test("a task the pause set aside is recognised by its reason, and no other parked task is", () => {
    const aside = aTask({ status: "parked", reason: PAUSE_PARK_REASON });
    expect(parkedByPause(aside)).toBe(true);
    expect(parkedByPause(aTask({ status: "parked", reason: "its backend was not ready for 30 min" }))).toBe(false);
    expect(parkedByPause(aTask({ status: "running", reason: PAUSE_PARK_REASON }))).toBe(false);
  });
});

describe("while the supervisor is paused (S18.6, AO-5)", () => {
  test("the step that is running finishes, its task parks with the reason, and no next step starts", async () => {
    const { deps, pauses, steps, reread } = await setup(aTask(), (prompt) => {
      if (prompt.includes("only make the plan")) return answer(plan);
      // The owner presses pause while step 1 runs: the step still finishes, and that is the last one.
      pauses.on = true;
      return answer(said({ done: false, summary: "step 1" }));
    });
    const out = await runTask(aTask(), deps);
    expect(out.ok).toBe(true);
    const record = await reread();
    expect(record.status).toBe("parked");
    expect(record.reason).toBe(PAUSE_PARK_REASON);
    expect(record.steps.map((step) => [step.kind, step.outcome])).toEqual([
      ["plan", "ok"],
      ["step", "ok"],
    ]);
    // The step that was running counted: its turn was spent, and no second one was asked for.
    expect(steps).toEqual([0, 1]);
    expect(record.used.turns).toBe(2);
    expect(record.runner).toBeNull();
    // Parked, not stopped and not budget: `task resume-all` carries it on, `task stop` is the other answer.
    expect(parkedByPause(record)).toBe(true);
  });

  test("a task whose runner starts while the pause is on takes no step at all", async () => {
    const { deps, pauses, steps, reread } = await setup(aTask(), () => answer(plan));
    pauses.on = true;
    await runTask(aTask(), deps);
    const record = await reread();
    expect(record.status).toBe("parked");
    expect(record.reason).toBe(PAUSE_PARK_REASON);
    expect(record.steps).toEqual([]);
    expect(steps).toEqual([]);
    expect(record.used.turns).toBe(0);
  });

  test("released, the task carries on from the step it was parked before", async () => {
    const { deps, pauses, steps, reread } = await setup(aTask({ status: "parked", plan: ["one"], reason: PAUSE_PARK_REASON, generation: 1 }), (prompt) =>
      answer(prompt.includes("only make the plan") ? plan : said({ done: true, summary: "all", result: "42" })),
    );
    // Nothing pauses this time: what `resume-all` leaves behind is a file that is gone.
    pauses.on = false;
    await runTask({ ...aTask({ status: "parked", plan: ["one"], reason: PAUSE_PARK_REASON, generation: 1 }) }, deps);
    const record = await reread();
    expect(record.status).toBe("done");
    expect(record.result).toBe("42");
    expect(steps).toEqual([1]);
    // The reason it was parked is history once it is carried on.
    expect(record.reason).not.toBe(PAUSE_PARK_REASON);
    expect(parkedByPause(record)).toBe(false);
  });

  test("the pause is asked at every step, so one pressed mid-task is obeyed at the next turn", async () => {
    let asked = 0;
    const { deps, reread } = await setup(aTask(), (prompt) => {
      asked += 1;
      return answer(prompt.includes("only make the plan") ? plan : said({ done: false, summary: `step ${asked}` }));
    });
    // Paused after the plan turn only: the plan is asked, then the loop sees the pause and parks.
    const watched: RunnerDeps = { ...deps, paused: async () => asked >= 1 };
    await runTask(aTask(), watched);
    const record = await reread();
    expect(record.status).toBe("parked");
    expect(record.steps.map((step) => step.kind)).toEqual(["plan"]);
  });
});

describe("what the pause leaves in the task directory (S18.6)", () => {
  test("a pause file written by the CLI is what the runner reads, through the same path", async () => {
    const { box, deps, reread } = await setup(aTask(), () => answer(plan));
    await requestPause(box.tasks, "the owner, at a terminal", new Date("2026-10-05T12:00:00Z"));
    const reading: RunnerDeps = { ...deps, paused: async () => (await pauseOf(box.tasks)).paused };
    await runTask(aTask(), reading);
    const record = await reread();
    expect(record.status).toBe("parked");
    expect(record.reason).toBe(PAUSE_PARK_REASON);
    expect(await Bun.file(join(taskDirIn(box.tasks, record.id), "task.json")).exists()).toBe(true);
    // And clearing it is all `resume-all` needs to start work again.
    await clearPause(box.tasks);
    expect((await pauseOf(box.tasks)).paused).toBe(false);
    await rm(join(box.tasks, PAUSE_FILE), { force: true });
  });
});
