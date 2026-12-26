/**
 * `mind task tick --accept-queued --dry-run` (S18.3): the real CLI reads a subject's queued tasks, applies the
 * caps, and says what it would start — without a runner, a backend or a systemd.
 */

import { afterAll, describe, expect, test } from "bun:test";
import { statfsSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MIN_DISK_BYTES } from "../../src/task/supervisor.ts";
import { createTask } from "../../src/task/store.ts";
import { subjectId } from "../../src/types.ts";
import { BUN } from "../support/bare-path.ts";
import { aTask } from "../task/fixture.ts";

const ROOT = join(import.meta.dir, "..", "..");
const BIN = join(ROOT, "bin", "mind.ts");
const SUBJECT = subjectId("task-test");
const scratch: string[] = [];

afterAll(async () => {
  for (const dir of scratch.splice(0)) await rm(dir, { recursive: true, force: true });
});

/** Free bytes where the tasks live: the tick's guard reads the same figure, and refuses everything below 20 GiB. */
function diskFree(dir: string): number {
  const stats = statfsSync(dir);
  return Number(stats.bavail) * Number(stats.bsize);
}

async function world(count: number): Promise<{ env: Record<string, string>; agent: string; tasks: string }> {
  const home = await mkdtemp(join(tmpdir(), "mind-accept-"));
  scratch.push(home);
  const env = { ...process.env, HOME: home, XDG_STATE_HOME: join(home, "state"), XDG_DATA_HOME: join(home, "data"), NO_COLOR: "1" } as Record<string, string>;
  const tasks = join(home, "data", "mind", SUBJECT, "personal", "tasks");
  const agent = join(home, "agent");
  await (await import("node:fs/promises")).mkdir(agent, { recursive: true });
  for (let i = 1; i <= count; i += 1) {
    // `backend: "claude"` keeps the guard off this machine's model: the tick must not probe anything.
    await createTask(tasks, aTask({ id: `t-0000abc${i}`, status: "queued", backend: "claude", createdAt: `2026-11-15T08:0${i}:00.000Z` }));
  }
  return { env, agent, tasks };
}

async function tick(env: Record<string, string>, agent: string, extra: string[] = []): Promise<{ code: number; json: { tasks: { id: string; action: string }[] } }> {
  const child = Bun.spawn([BUN, BIN, "task", "tick", agent, "--subject", SUBJECT, "--accept-queued", "--dry-run", "--json", ...extra], { env, cwd: ROOT, stdout: "pipe", stderr: "pipe" });
  const [out, code] = await Promise.all([new Response(child.stdout).text(), child.exited]);
  return { code, json: JSON.parse(out) as { tasks: { id: string; action: string }[] } };
}

describe("the queue tick, dry", () => {
  // The guard reads the real disk: a machine with less than 20 GiB free (a GitHub runner has about 14) refuses every
  // task, and says why. Each outcome is checked on the machine it can happen on; the caps themselves, with every guard
  // fact injected, are in test/task/supervisor.test.ts.
  test("accepts the oldest within two runners, and leaves the rest queued with the reason", async () => {
    const { env, agent, tasks } = await world(3);
    const { code, json } = await tick(env, agent);
    expect(code).toBe(0);
    const accepted = json.tasks.filter((task) => task.action === "would accept").map((task) => task.id);
    const waiting = json.tasks.filter((task) => task.action === "queued") as { id: string; action: string; why: string }[];
    if (diskFree(tasks) >= MIN_DISK_BYTES) {
      expect(accepted).toEqual(["t-0000abc1", "t-0000abc2"]);
      expect(waiting.map((task) => task.id)).toEqual(["t-0000abc3"]);
      expect(waiting[0]!.why).toBe("the running cap (2) is full");
    } else {
      expect(accepted).toEqual([]);
      expect(waiting.map((task) => task.id)).toEqual(["t-0000abc1", "t-0000abc2", "t-0000abc3"]);
      for (const task of waiting) expect(task.why).toBe("guard: less than 20 GiB of disk is free");
    }
  });

  test("nothing queued says nothing to carry on", async () => {
    const { env, agent } = await world(0);
    const child = Bun.spawn([BUN, BIN, "task", "tick", agent, "--subject", SUBJECT, "--accept-queued", "--dry-run"], { env, cwd: ROOT, stdout: "pipe", stderr: "pipe" });
    const out = await new Response(child.stdout).text();
    expect(await child.exited).toBe(0);
    expect(out).toContain("nothing to carry on");
  });
});
