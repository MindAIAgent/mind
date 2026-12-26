/**
 * S18.11 (D-215): a proposal that starts a task is queued once when approved, with the goal and budget it asked for.
 *
 * The rule is asked here with an invented machine (`QueueIo`) for each way it can refuse, and once with the real
 * one — the proposal store's `link(2)` claim and the task store — for the case that matters most: two queuings of
 * one approval started together make exactly one task (D-144).
 */

import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  asProposal,
  decideProposal,
  describeProposal,
  ensureProposalsDir,
  readProposals,
  writeProposal,
  type Claim,
  type Proposal,
  type StoredProposal,
} from "../../src/decide/proposals.ts";
import { DEFAULT_BUDGET, MAX_MINUTES, MAX_TURNS } from "../../src/task/budget.ts";
import { askedBudget, liveQueueIo, queueProblem, queueProposal, taskFromProposal, type QueueIo } from "../../src/task/from-proposal.ts";
import { listTasks, tasksDir, type TaskRecord } from "../../src/task/store.ts";
import { subjectId } from "../../src/types.ts";

const SUBJECT = subjectId("example");
const PLACE = { subject: SUBJECT, dir: "/agents/example", via: "web" as const };
const AT = new Date("2026-12-25T10:00:00Z");

const scratch: string[] = [];
afterEach(async () => {
  for (const dir of scratch.splice(0)) await rm(dir, { recursive: true, force: true });
});

/** A task proposal; `null` for one that asks for a turn. */
function asked(what = "Sort the receipts folder", task: { turns: number; minutes: number; tokens: number | null } | null = { turns: 5, minutes: 20, tokens: null }): Proposal {
  return describeProposal({ id: crypto.randomUUID(), subject: SUBJECT, at: AT, what, why: "tax week", impact: "files in receipts/", ...(task === null ? {} : { task }) });
}

function approved(proposal: Proposal): Proposal {
  const decided = decideProposal(proposal, { outcome: "approved", at: AT.toISOString(), by: "Owner", note: null });
  if (typeof decided === "string") throw new Error(decided);
  return decided;
}

function fakeIo(over: Partial<QueueIo> = {}): QueueIo & { readonly made: TaskRecord[] } {
  const made: TaskRecord[] = [];
  return {
    made,
    newId: () => "t-0000abcd",
    now: () => AT,
    braked: async () => false,
    underTurn: async () => undefined,
    claim: async (stored, taskId, at) => ({ ok: true, proposal: { ...stored.proposal, usedByTurn: taskId, usedAt: at.toISOString() } }),
    create: async (record) => {
      made.push(record);
    },
    ...over,
  };
}

const stored = (proposal: Proposal): StoredProposal => ({ path: "/nowhere/p.json", proposal });

describe("a task proposal's record", () => {
  test("its action carries the goal word for word and the budget, and reads back exactly", () => {
    const proposal = asked();
    expect(proposal.action).toEqual({ kind: "task", goal: "Sort the receipts folder", turns: 5, minutes: 20, tokens: null });
    const back = asProposal(JSON.parse(JSON.stringify(proposal)));
    expect(back).toEqual(proposal);
    expect(asked("Sort the receipts folder", { turns: 5, minutes: 21, tokens: null }).actionDigest).not.toBe(proposal.actionDigest);
  });

  test("a record whose task action was edited is not a record", () => {
    const raw = JSON.parse(JSON.stringify(asked())) as Record<string, unknown>;
    const with_ = (action: Record<string, unknown>) => asProposal({ ...raw, action: { kind: "task", goal: "Sort the receipts folder", turns: 5, minutes: 20, tokens: null, ...action } });
    expect(with_({ goal: "Delete the receipts" })).toContain("word for word");
    expect(with_({ turns: 0 })).toContain("whole turns and minutes");
    expect(with_({ minutes: 1.5 })).toContain("whole turns and minutes");
    expect(with_({ tokens: -3 })).toContain("token budget");
    expect(with_({ backend: "claude" })).toContain("fields this version does not know: backend");
    expect(with_({ tokens: 9000 })).toMatchObject({ action: { tokens: 9000 } });
  });
});

describe("a budget given as text", () => {
  test("absent parts take the task defaults, and a bad one says which", () => {
    expect(askedBudget(() => undefined)).toEqual({ turns: DEFAULT_BUDGET.turns, minutes: DEFAULT_BUDGET.minutes, tokens: null });
    const text: Record<string, string> = { turns: "7", tokens: "5000" };
    expect(askedBudget((name) => text[name])).toEqual({ turns: 7, minutes: DEFAULT_BUDGET.minutes, tokens: 5000 });
    expect(askedBudget((name) => (name === "turns" ? "0" : undefined))).toContain("--budget-turns");
    expect(askedBudget((name) => (name === "minutes" ? String(MAX_MINUTES + 1) : undefined))).toContain("--budget-minutes");
    expect(askedBudget((name) => (name === "tokens" ? "1e3" : undefined))).toContain("--budget-tokens");
  });
});

describe("what an approved task proposal queues", () => {
  test("the queued task has the goal and budget of the record, no browser, and names the proposal", () => {
    const record = taskFromProposal(approved(asked()), PLACE, "t-0000abcd", AT);
    if (typeof record === "string") throw new Error(record);
    expect(record).toMatchObject({ id: "t-0000abcd", subject: SUBJECT, dir: "/agents/example", cwd: "/agents/example", goal: "Sort the receipts folder", via: "web", status: "queued", operate: 0, allow: [], backend: null });
    expect(record.budget).toEqual({ turns: 5, minutes: 20, tokens: null });
    expect(record.notes[0]).toContain("approved by Owner");
  });

  test("anything not ready to queue is refused with why, and nothing is claimed by asking", () => {
    expect(queueProblem(approved(asked("Rotate the logs", null)))).toContain("one turn");
    expect(queueProblem(asked())).toContain("not been answered");
    const refused = decideProposal(asked(), { outcome: "refused", at: AT.toISOString(), by: "Owner", note: null }) as Proposal;
    expect(queueProblem(refused)).toContain("refused");
    expect(queueProblem({ ...approved(asked()), usedByTurn: "t-11112222" })).toContain("already spent, on t-11112222");
    // The record changed after the yes: the budget the yes was given for is not the one there now.
    const yes = approved(asked());
    const edited = asProposal({ ...JSON.parse(JSON.stringify(yes)), action: { ...yes.action, turns: 50 } }) as Proposal;
    expect(queueProblem(edited)).toContain("changed after the yes");
    // A budget no task may run with, approved as it stood.
    expect(queueProblem(approved(asked("Too long", { turns: MAX_TURNS + 1, minutes: 5, tokens: null })))).toContain(`${MAX_TURNS + 1} turns`);
    expect(queueProblem(approved(asked("Too slow", { turns: 1, minutes: MAX_MINUTES + 1, tokens: null })))).toContain("minutes");
    expect(queueProblem(approved(asked("Too big", { turns: 1, minutes: 1, tokens: 2_000_000_000 })))).toContain("tokens");
    expect(typeof taskFromProposal(asked(), PLACE, "t-0000abcd", AT)).toBe("string");
  });
});

describe("queuing it", () => {
  test("the claim names the task, and the task is written once", async () => {
    const io = fakeIo();
    const claims: string[] = [];
    const out = await queueProposal(stored(approved(asked())), PLACE, { ...io, claim: async (s, id, at) => (claims.push(id), fakeIo().claim(s, id, at)) });
    expect(out).toEqual({ ok: true, task: "t-0000abcd" });
    expect(claims).toEqual(["t-0000abcd"]);
    expect(io.made.map((r) => r.id)).toEqual(["t-0000abcd"]);
  });

  test("under a turn, with the brake on, or when the claim fails, nothing is queued and the approval is not spent", async () => {
    const yes = stored(approved(asked()));
    const under = fakeIo({ underTurn: async () => "turn 123" });
    expect(await queueProposal(yes, PLACE, under)).toMatchObject({ ok: false, spent: false, reason: expect.stringContaining("not from inside a turn") });
    const braked = fakeIo({ braked: async () => true });
    expect(await queueProposal(yes, PLACE, braked)).toMatchObject({ ok: false, spent: false, reason: expect.stringContaining("brake") });
    const broken = fakeIo({ claim: async () => { throw new Error("no hard links here"); } });
    expect(await queueProposal(yes, PLACE, broken)).toMatchObject({ ok: false, spent: false, reason: expect.stringContaining("no hard links here") });
    const taken = fakeIo({ claim: async (): Promise<Claim> => ({ ok: false, turn: "t-99998888", at: null }) });
    expect(await queueProposal(yes, PLACE, taken)).toMatchObject({ ok: false, spent: false, reason: expect.stringContaining("t-99998888") });
    for (const io of [under, braked, broken, taken]) expect(io.made).toEqual([]);
    expect(await queueProposal(stored(asked()), PLACE, fakeIo())).toMatchObject({ ok: false, spent: false });
  });

  test("a task that cannot be written after the claim says the approval is spent, and on which task", async () => {
    const io = fakeIo({ create: async () => { throw new Error("disk full"); } });
    const out = await queueProposal(stored(approved(asked())), PLACE, io);
    expect(out).toMatchObject({ ok: false, spent: true });
    if (!out.ok) expect(out.reason).toContain("spent on t-0000abcd");
  });

  test("on this machine, two queuings of one approval at once make exactly one task", async () => {
    const home = await mkdtemp(join(tmpdir(), "mind-task-proposal-"));
    scratch.push(home);
    const env = { home, env: { HOME: home, XDG_STATE_HOME: join(home, "state"), XDG_DATA_HOME: join(home, "data") } };
    const dir = await ensureProposalsDir(env, SUBJECT);
    if (!dir.ok) throw new Error(dir.reason);
    await writeProposal(dir.path, approved(asked()));
    const tasks = await tasksDir(env, SUBJECT);
    if (!tasks.ok) throw new Error(tasks.reason);
    const [entry] = (await readProposals(dir.path)).proposals;
    const io = liveQueueIo(env, SUBJECT, tasks.path);
    expect(await io.braked()).toBe(false);
    const both = await Promise.all([queueProposal(entry!, PLACE, io), queueProposal(entry!, PLACE, io)]);
    expect(both.filter((out) => out.ok)).toHaveLength(1);
    const loser = both.find((out) => !out.ok);
    expect(loser).toMatchObject({ ok: false, spent: false, reason: expect.stringContaining("already spent") });
    const listed = await listTasks(tasks.path, SUBJECT);
    expect(listed.records.map((r) => [r.status, r.goal, r.budget])).toEqual([["queued", "Sort the receipts folder", { turns: 5, minutes: 20, tokens: null }]]);
    const after = (await readProposals(dir.path)).proposals[0]!.proposal;
    expect(after.usedByTurn).toBe(listed.records[0]!.id);
    expect(await readdir(tasks.path)).toHaveLength(1);
  });
});
