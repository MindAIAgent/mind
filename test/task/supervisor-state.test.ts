/** `supervisor.json` (S18.3, D-210): a report, written atomically, read tolerantly. */

import { describe, expect, test } from "bun:test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { planTick } from "../../src/task/supervisor.ts";
import { readSupervisor, stateFrom, SUPERVISOR_FILE, queuedOf, writeSupervisor } from "../../src/task/supervisor-state.ts";
import { aTask } from "./fixture.ts";

const GREEN = { backendReady: true, vramFreeBytes: null, diskFreeBytes: null, portFree: null };

async function scratch(): Promise<{ dir: string; done: () => Promise<void> }> {
  const dir = await mkdtemp(join(tmpdir(), "mind-supervisor-"));
  return { dir, done: () => rm(dir, { recursive: true, force: true }) };
}

describe("the report", () => {
  test("a plan becomes a state and comes back whole", async () => {
    const { dir, done } = await scratch();
    try {
      const plan = planTick([aTask({ id: "t-1", status: "queued" }), aTask({ id: "t-2", status: "queued" })], { brake: false, guard: GREEN });
      const state = stateFrom(plan, plan.start.map((choice) => ({ id: choice.id, why: choice.why })), "2026-11-15T08:00:00.000Z");
      await writeSupervisor(dir, state);
      expect(JSON.parse(await readFile(join(dir, SUPERVISOR_FILE), "utf8"))).toEqual(state);
      expect(await readSupervisor(dir)).toEqual(state);
    } finally {
      await done();
    }
  });

  test("missing, malformed or foreign files are no report at all", async () => {
    const { dir, done } = await scratch();
    try {
      expect(await readSupervisor(dir)).toBeUndefined();
      await writeFile(join(dir, SUPERVISOR_FILE), "not json");
      expect(await readSupervisor(dir)).toBeUndefined();
      await writeFile(join(dir, SUPERVISOR_FILE), JSON.stringify({ schema: "something/else@2" }));
      expect(await readSupervisor(dir)).toBeUndefined();
      await writeFile(join(dir, SUPERVISOR_FILE), JSON.stringify({ schema: "mind/supervisor@1", tickedAt: "x", started: [], skipped: [], running: -1, browserRunning: 0, queued: 0, refused: null }));
      expect(await readSupervisor(dir)).toBeUndefined();
    } finally {
      await done();
    }
  });

  test("the queued count is the records waiting for a runner", () => {
    expect(queuedOf([aTask({ status: "queued" }), aTask({ id: "t-2", status: "running" }), aTask({ id: "t-3", status: "queued" })])).toBe(2);
  });
});
