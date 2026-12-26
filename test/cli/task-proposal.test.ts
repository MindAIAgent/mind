/**
 * S18.11 (D-215), through the commands a person and the web page run: `proposal new --task`, `proposal decide
 * --approve` (the page and the app run it with `--via web`), `task new --proposal`, and a `turn --proposal` that
 * must not spend a task's approval.
 *
 * Nothing here touches the operator's home or reaches a model: a temporary `HOME`, a `PATH` holding only `bun`,
 * and ollama pointed at a port nothing answers. The brake is a file in the temporary state root — `mind stop`
 * itself is never run, since it reaches every agent of this user on the machine.
 */

import { afterEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { stopPath } from "../../src/decide/stop.ts";
import { barePath, BUN, expectNoVendorOn } from "../support/bare-path.ts";

const ROOT = resolve(import.meta.dir, "..", "..");
const BIN = join(ROOT, "bin", "mind.ts");
const SOUL = join(ROOT, "test", "fixtures", "soul-valid");
const SUBJECT = "example";

const scratch: string[] = [];
afterEach(async () => {
  for (const dir of scratch.splice(0)) await rm(dir, { recursive: true, force: true });
});

interface Box {
  readonly home: string;
  readonly env: Record<string, string>;
}

async function sandbox(): Promise<Box> {
  const home = await mkdtemp(join(tmpdir(), "mind-task-proposal-cli-"));
  scratch.push(home);
  const bare = await barePath(home);
  expectNoVendorOn(bare);
  return {
    home,
    env: {
      HOME: home,
      PATH: bare,
      XDG_STATE_HOME: join(home, "state"),
      XDG_DATA_HOME: join(home, "data"),
      CODEX_HOME: join(home, ".codex"),
      OLLAMA_HOST: "http://127.0.0.1:1",
      MIND_QDRANT_URL: "http://127.0.0.1:9",
    },
  };
}

async function run(box: Box, args: readonly string[]) {
  const child = Bun.spawn([BUN, "run", BIN, ...args], { cwd: ROOT, env: box.env, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
  const stdout = await new Response(child.stdout).text();
  const stderr = await new Response(child.stderr).text();
  await child.exited;
  return { code: child.exitCode ?? -1, stdout, stderr };
}

const place = ["--subject", SUBJECT] as const;
const tasksIn = (box: Box) => join(box.home, "data", "mind", SUBJECT, "personal", "tasks");

async function fileTask(box: Box, what: string, budget: readonly string[] = ["--budget-turns", "5", "--budget-minutes", "20"]): Promise<string> {
  const out = await run(box, ["proposal", "new", SOUL, ...place, "--what", what, "--why", "tax week", "--impact", "files in receipts/", "--task", ...budget]);
  expect(out.code).toBe(0);
  return out.stdout.trim();
}

async function taskRecord(box: Box, id: string): Promise<Record<string, unknown>> {
  return JSON.parse(await readFile(join(tasksIn(box), id, "task.json"), "utf8")) as Record<string, unknown>;
}

describe("a proposal that starts a task (S18.11)", () => {
  test("approved through the page's command, it is queued once with the goal and budget it asked for", async () => {
    const box = await sandbox();
    const id = await fileTask(box, "Sort the receipts folder");
    const listed = await run(box, ["proposal", "list", SOUL, ...place]);
    expect(listed.stdout + listed.stderr).toContain("[task: up to 5 turns, 20 min]");

    const yes = await run(box, ["proposal", "decide", id, SOUL, ...place, "--approve", "--via", "web"]);
    expect(yes.code).toBe(0);
    const task = /Queued as task (t-[0-9a-f]{8})/.exec(yes.stderr)?.[1];
    expect(task).toBeDefined();
    expect(await taskRecord(box, task!)).toMatchObject({ status: "queued", goal: "Sort the receipts folder", budget: { turns: 5, minutes: 20, tokens: null }, via: "web", operate: 0 });

    // Approved once is queued once: neither a second queuing nor a turn gets it.
    const again = await run(box, ["task", "new", SOUL, ...place, "--proposal", id]);
    expect(again.code).toBe(4);
    expect(again.stderr).toContain(`already spent, on ${task}`);
    const turn = await run(box, ["turn", SOUL, ...place, "--proposal", id]);
    expect(turn.code).toBe(4);
    expect(await readdir(tasksIn(box))).toEqual([task!]);
  }, 60_000);

  test("with the brake on the yes is kept unspent, a turn may not spend it, and task new --proposal queues it later", async () => {
    const box = await sandbox();
    const brake = stopPath({ home: box.home, env: box.env });
    await mkdir(dirname(brake), { recursive: true });
    await writeFile(brake, "test\n");
    const id = await fileTask(box, "Tidy the invoices", ["--budget-turns", "3"]);
    const yes = await run(box, ["proposal", "decide", id, SOUL, ...place, "--approve"]);
    expect(yes.code).toBe(0);
    expect(yes.stderr).toContain("Approved, but not queued: the brake is on");
    expect(yes.stderr).toContain(`--proposal ${id}\` queues it`);
    await rm(brake);

    const turn = await run(box, ["turn", SOUL, ...place, "--proposal", id]);
    expect(turn.code).toBe(4);
    expect(turn.stderr).toContain("queuing a task, not for one turn");

    const later = await run(box, ["task", "new", SOUL, ...place, "--proposal", id, "--json"]);
    expect(later.code).toBe(0);
    const made = JSON.parse(later.stdout) as { id: string; queued: boolean; proposal: string };
    expect(made).toMatchObject({ queued: true, proposal: id });
    expect(await taskRecord(box, made.id)).toMatchObject({ status: "queued", goal: "Tidy the invoices", budget: { turns: 3, minutes: 30, tokens: null }, via: "cli" });
  }, 60_000);

  test("the queue's outcome is the last line, after any refusals, so the page and the apps keep it", async () => {
    const box = await sandbox();
    for (const what of ["Delete the old logs", "Email the supplier"]) {
      const out = await run(box, ["proposal", "new", SOUL, ...place, "--what", what, "--why", "w", "--impact", "i"]);
      expect((await run(box, ["proposal", "decide", out.stdout.trim(), SOUL, ...place, "--refuse", "--note", "not now"])).code).toBe(0);
    }
    const id = await fileTask(box, "Sort the receipts folder");
    const yes = await run(box, ["proposal", "decide", id, SOUL, ...place, "--approve", "--via", "web"]);
    expect(yes.code).toBe(0);
    expect(yes.stderr).toContain("Delete the old logs");
    expect(yes.stderr.trim().split("\n").pop()).toMatch(/Queued as task t-[0-9a-f]{8}/);
  }, 60_000);

  test("a budget without --task, a bad budget, and task new --proposal with its own goal are usage errors", async () => {
    const box = await sandbox();
    const base = ["proposal", "new", SOUL, ...place, "--what", "x", "--why", "y", "--impact", "z"];
    expect((await run(box, [...base, "--budget-turns", "3"])).code).toBe(2);
    expect((await run(box, [...base, "--task", "--budget-turns", "0"])).code).toBe(2);
    expect((await run(box, ["task", "new", SOUL, ...place, "--proposal", "abc", "--goal", "something else"])).code).toBe(2);
    expect((await run(box, ["task", "new", SOUL, ...place, "--proposal", "no-such-proposal"])).code).toBe(2);
  }, 60_000);
});
