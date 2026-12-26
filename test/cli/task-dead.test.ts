/** `mind task dead` and `mind task requeue` (S18.3, D-211): the real CLI over a temp tree. */

import { afterAll, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createTask, readTask } from "../../src/task/store.ts";
import { letterFor, writeDeadLetter } from "../../src/task/dead-letter.ts";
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

const STEP = { n: 1, kind: "step" as const, startedAt: "2026-11-15T08:00:00.000Z", finishedAt: null, turnId: null, backend: null, exit: null, outcome: "interrupted" as const, summary: "", done: false, tokens: null, ms: null, waitedMs: 0 };

async function world(): Promise<{ env: Record<string, string>; agent: string; tasks: string; id: string }> {
  const home = await mkdtemp(join(tmpdir(), "mind-cli-dead-"));
  scratch.push(home);
  const env = { ...process.env, HOME: home, XDG_STATE_HOME: join(home, "state"), XDG_DATA_HOME: join(home, "data"), NO_COLOR: "1" } as Record<string, string>;
  const tasks = join(home, "data", "mind", SUBJECT, "personal", "tasks");
  const agent = join(home, "agent");
  await mkdir(agent, { recursive: true });
  const record = aTask({ id: "t-0000abc1", status: "failed", generation: 4, steps: [STEP] });
  await createTask(tasks, record);
  await writeDeadLetter(tasks, letterFor(record, new Date("2026-11-15T09:00:00.000Z")));
  return { env, agent, tasks, id: record.id };
}

async function run(env: Record<string, string>, args: readonly string[]): Promise<{ code: number; out: string; err: string }> {
  const child = Bun.spawn([BUN, BIN, ...args], { env, cwd: ROOT, stdout: "pipe", stderr: "pipe" });
  const [out, err, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  return { code, out, err };
}

describe("the dead letter at the CLI", () => {
  test("lists what was set aside, and requeues it only with --yes", async () => {
    const { env, agent, tasks, id } = await world();
    const listed = await run(env, ["task", "dead", agent, "--subject", SUBJECT, "--json"]);
    expect(listed.code).toBe(0);
    expect((JSON.parse(listed.out) as { dead: { id: string }[] }).dead.map((letter) => letter.id)).toEqual([id]);

    const refused = await run(env, ["task", "requeue", id, agent, "--subject", SUBJECT]);
    expect(refused.code).toBe(0);
    expect(refused.out).toContain("--yes");
    const unchanged = await readTask(tasks, SUBJECT, id);
    expect(unchanged.ok && unchanged.record.status).toBe("failed");

    const done = await run(env, ["task", "requeue", id, agent, "--subject", SUBJECT, "--yes"]);
    expect(done.code).toBe(0);
    const back = await readTask(tasks, SUBJECT, id);
    expect(back.ok && back.record.status).toBe("queued");
    expect(back.ok && back.record.generation).toBe(0);
    const after = await run(env, ["task", "dead", agent, "--subject", SUBJECT, "--json"]);
    expect((JSON.parse(after.out) as { dead: unknown[] }).dead).toEqual([]);
  });
});
