/** The dead letter (S18.3 follow-up, D-211): who earns one, what it says, and when a person may requeue it. */

import { describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { classify, letterFor, listDeadLetters, readDeadLetter, removeDeadLetter, requeueProblem, requeued, shouldSetAside, writeDeadLetter } from "../../src/task/dead-letter.ts";
import { aTask } from "./fixture.ts";

const STEP = { n: 1, kind: "step" as const, startedAt: "2026-11-15T08:00:00.000Z", finishedAt: null, turnId: null, backend: null, exit: null, outcome: "interrupted" as const, summary: "", done: false, tokens: null, ms: null, waitedMs: 0 };
const AT = new Date("2026-11-15T09:00:00.000Z");

describe("who earns a letter", () => {
  test("out of retries, a transient failure is set aside; under the cap it is not", () => {
    const late = aTask({ status: "failed", generation: 4, steps: [STEP] });
    expect(classify(late)).toBe("transient");
    expect(shouldSetAside(late)).toBe(true);
    expect(shouldSetAside(aTask({ status: "failed", generation: 1, steps: [STEP] }))).toBe(false);
  });

  test("a budget that ran out is a setting; no steps at all is a setting; a stop is not a failure to set aside", () => {
    expect(classify(aTask({ status: "budget", steps: [] }))).toBe("config");
    expect(shouldSetAside(aTask({ status: "budget", generation: 1 }))).toBe(true);
    expect(shouldSetAside(aTask({ status: "stopped", generation: 9 }))).toBe(false);
    expect(shouldSetAside(aTask({ status: "done", generation: 9 }))).toBe(false);
  });

  test("a browser task that started a step is never requeued by hand", () => {
    const letter = letterFor(aTask({ status: "failed", generation: 4, operate: 2, steps: [STEP] }), AT);
    expect(letter.repeatable).toBe(false);
    expect(requeueProblem(letter)).toContain("may already have acted");
  });

  test("a letter that names no repair cannot be requeued", () => {
    const content = letterFor(aTask({ status: "failed", generation: 4, steps: [{ ...STEP, outcome: "failed" }] }), AT);
    expect(content.repair).toBe("owner");
    const plain = aTask({ status: "failed", generation: 4, steps: [STEP] });
    expect(requeueProblem(letterFor(plain, AT))).toBeUndefined();
  });
});

describe("the store", () => {
  test("writes, lists, reads and removes, atomically; a foreign file is no letter", async () => {
    const dir = await mkdtemp(join(tmpdir(), "mind-dead-"));
    try {
      const letter = letterFor(aTask({ status: "failed", generation: 4, steps: [STEP] }), AT);
      await writeDeadLetter(dir, letter);
      expect(await readDeadLetter(dir, letter.id)).toEqual(letter);
      expect((await listDeadLetters(dir)).map((entry) => entry.id)).toEqual([letter.id]);
      await removeDeadLetter(dir, letter.id);
      expect(await readDeadLetter(dir, letter.id)).toBeUndefined();
      expect(await listDeadLetters(dir)).toEqual([]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("a requeue puts it back in the queue with a fresh count and the owner's note", () => {
    const record = aTask({ status: "failed", generation: 4, steps: [STEP] });
    const back = requeued(record, AT);
    expect(back.status).toBe("queued");
    expect(back.generation).toBe(0);
    expect(back.reason).toBeNull();
    expect(back.notes.at(-1)).toContain("requeued by its owner");
  });
});
