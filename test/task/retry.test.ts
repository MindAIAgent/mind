/** The retry policy (S18.3 follow-up, D-211): four failure kinds, the cap, and repeatability. */

import { describe, expect, test } from "bun:test";
import { aTask } from "./fixture.ts";
import { attemptsOf, diagnose, isRepeatable, MAX_RETRIES } from "../../src/task/retry.ts";

describe("the four kinds", () => {
  test("a transient failure retries itself up to the cap, then goes to a person", () => {
    expect(diagnose({ kind: "transient", repeatable: true, attempts: 1 })).toMatchObject({ retry: true, repair: "none" });
    expect(diagnose({ kind: "transient", repeatable: true, attempts: MAX_RETRIES })).toMatchObject({ retry: true });
    const capped = diagnose({ kind: "transient", repeatable: true, attempts: MAX_RETRIES + 1 });
    expect(capped.retry).toBe(false);
    expect(capped.repair).toBe("owner");
    expect(capped.why).toContain(`retry cap is ${MAX_RETRIES}`);
  });

  test("config waits for its owner; content never retries", () => {
    expect(diagnose({ kind: "config", repeatable: true, attempts: 1 })).toMatchObject({ retry: false, repair: "owner" });
    expect(diagnose({ kind: "content", repeatable: true, attempts: 1 })).toMatchObject({ retry: false, repair: "none" });
  });

  test("a tool failure is for its owner either way, and says when a side effect may exist", () => {
    expect(diagnose({ kind: "tool", repeatable: true, attempts: 1 })).toMatchObject({ retry: false, repair: "owner" });
    const unsafe = diagnose({ kind: "tool", repeatable: false, attempts: 1 });
    expect(unsafe.retry).toBe(false);
    expect(unsafe.why).toContain("side effect");
  });

  test("a transient failure in a task that may have acted is never retried automatically", () => {
    const diagnosis = diagnose({ kind: "transient", repeatable: false, attempts: 1 });
    expect(diagnosis).toMatchObject({ retry: false, repair: "owner" });
    expect(diagnosis.why).toContain("may already have acted");
  });
});

describe("repeatability and attempts", () => {
  test("a plain task is repeatable; a browser task is not once a step has started", () => {
    expect(isRepeatable(aTask({ operate: 0, steps: [] }))).toBe(true);
    expect(isRepeatable(aTask({ operate: 1, steps: [] }))).toBe(true);
    expect(isRepeatable(aTask({ operate: 1, steps: [{ n: 1, kind: "step", startedAt: "2026-10-05T10:00:00.000Z", finishedAt: null, turnId: null, backend: null, exit: null, outcome: null, summary: "", done: false, tokens: null, ms: null, waitedMs: 0 }] }))).toBe(false);
    expect(isRepeatable(aTask({ operate: 2, steps: [{ n: 1, kind: "step", startedAt: "2026-10-05T10:00:00.000Z", finishedAt: null, turnId: null, backend: null, exit: null, outcome: null, summary: "", done: false, tokens: null, ms: null, waitedMs: 0 }] }))).toBe(false);
  });

  test("attempts are the runners that claimed the task", () => {
    expect(attemptsOf(aTask({ generation: 0 }))).toBe(0);
    expect(attemptsOf(aTask({ generation: 2 }))).toBe(2);
  });
});
