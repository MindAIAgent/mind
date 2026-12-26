import { describe, expect, test } from "bun:test";
import { answerGroup, fleetApprovals, liveApprovalsIo, whyOneAtATime, type FleetApprovalsIo } from "../../src/fleet/approvals.ts";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Bot } from "../../src/fleet/roster.ts";
import { carriesValue, heldDigest, type ActionApproval, type HeldDescriptor } from "../../src/task/approvals.ts";

const bot = (id: string): Bot => ({ id, subject: `s-${id}`, home: "claude", spares: [], scope: "worktree", dir: `/agents/${id}` });
const A = bot("coder-a");
const B = bot("coder-b");
let n = 0;

function held(action: HeldDescriptor, task: string, over: Partial<ActionApproval> = {}): ActionApproval {
  n += 1;
  return {
    approvable: true,
    id: `a-0000000${n % 10}-0000-4000-8000-00000000000${n % 10}`,
    action,
    digest: heldDigest(action),
    rules: ["send.form-submit"],
    categories: ["send"],
    reasons: ["it sends a form"],
    filedAt: `2026-12-23T00:00:0${n % 10}.000Z`,
    expiresAt: `2026-12-23T00:10:0${n % 10}.000Z`,
    task,
    step: 1,
    status: "pending",
    decidedAt: null,
    by: null,
    stop: false,
    follows: null,
    carriesValue: carriesValue(action),
    ...over,
  };
}

const submit: HeldDescriptor = { kind: "click", role: "button", text: "Publish", origin: "https://example.org", submits: true };
const typed: HeldDescriptor = { kind: "type", role: "textbox", text: "Message", origin: "https://example.org" };

/** A fleet whose answers are kept, each one through `answer` as the page's own would go. */
function fleet(waiting: Record<string, readonly ActionApproval[]>, refuse: readonly string[] = []) {
  const answered: string[] = [];
  const io: FleetApprovalsIo = {
    waiting: async (b) => waiting[b.id] ?? [],
    answer: async (b, task, id, verdict) => {
      if (refuse.includes(id)) return { ok: false, reason: `approval ${id} was answered already` };
      answered.push(`${b.id}/${task}/${id}/${verdict}`);
      return { ok: true };
    },
  };
  return { io, answered };
}

describe("S22.11 AC3: the fleet page answers identical held actions as one row", () => {
  test("the same action held by two bots' tasks is one row; another action is its own row, soonest to expire first", async () => {
    const one = held(submit, "t-1");
    const two = held(submit, "t-2");
    const other = held({ ...submit, text: "Delete" }, "t-3", { expiresAt: "2026-12-23T00:05:00.000Z" });
    const { io } = fleet({ "coder-a": [one, other], "coder-b": [two] });
    const rows = await fleetApprovals([A, B], io);
    expect(rows.map((r) => [r.count, r.batchable, r.bots])).toEqual([
      [1, true, ["coder-a"]],
      [2, true, ["coder-a", "coder-b"]],
    ]);
    expect(rows[1]!.key).toBe(heldDigest(submit));
    expect(rows[1]!.description).toBe('click "Publish" on https://example.org');
    expect(rows[0]!.expiresAt).toBe("2026-12-23T00:05:00.000Z");
  });

  test("one button answers every one of them, each through the page's own answer", async () => {
    const one = held(submit, "t-1");
    const two = held(submit, "t-2");
    const { io, answered } = fleet({ "coder-a": [one], "coder-b": [two] });
    const out = await answerGroup([A, B], io, heldDigest(submit), "approve");
    expect(out).toEqual({ ok: true, answered: 2, failed: [], message: "2 of 2 approved" });
    expect(answered).toEqual([`coder-a/t-1/${one.id}/approve`, `coder-b/t-2/${two.id}/approve`]);
  });

  test("one that cannot be answered any more is reported, and the rest still go", async () => {
    const one = held(submit, "t-1");
    const two = held(submit, "t-2");
    const { io, answered } = fleet({ "coder-a": [one, two] }, [one.id]);
    const out = await answerGroup([A], io, heldDigest(submit), "deny");
    expect(out.ok && out.answered).toBe(1);
    expect(out.ok && out.failed).toEqual([{ bot: "coder-a", task: "t-1", reason: `approval ${one.id} was answered already` }]);
    expect(out.ok && out.message).toBe("1 of 2 refused; 1 could not be answered");
    expect(answered).toEqual([`coder-a/t-2/${two.id}/deny`]);
  });

  test("a key that does not wait now answers nothing; one already decided is not shown", async () => {
    const done = held(submit, "t-1", { status: "approved" });
    const { io, answered } = fleet({ "coder-a": [done] });
    expect(await fleetApprovals([A], io)).toEqual([]);
    expect(await answerGroup([A], io, heldDigest(submit), "approve")).toEqual({ ok: false, status: 404, message: "nothing with that key waits for an answer now" });
    expect(answered).toEqual([]);
  });
});

describe("S22.11 AC5 (I-6): what is never answered as a batch", () => {
  // The twin of the guard: if `whyOneAtATime` stopped seeing a value, these rows would turn batchable and fail here.
  test("an action that carries a value the agent chose is answered one at a time, never by the batch button", async () => {
    const one = held(typed, "t-1");
    const two = held(typed, "t-2");
    expect(one.carriesValue).toBe(true);
    const { io, answered } = fleet({ "coder-a": [one], "coder-b": [two] });
    const [row] = await fleetApprovals([A, B], io);
    expect([row!.count, row!.batchable, row!.why]).toEqual([2, false, "carries-value"]);
    const out = await answerGroup([A, B], io, heldDigest(typed), "approve");
    expect(out).toEqual({ ok: false, status: 409, message: "not answered as a batch: a value the agent chose goes with it and is not shown, so each is answered on its agent's page (I-6)" });
    expect(answered).toEqual([]);
  });

  test("a credential is never answerable, and a confirm paired with its action is answered beside it", async () => {
    const credential = held(submit, "t-1", { approvable: false });
    expect(whyOneAtATime(credential)).toBe("credential");
    const paired = held(submit, "t-2", { follows: { id: "a-00000000-0000-4000-8000-000000000000", action: submit } });
    expect(whyOneAtATime(paired)).toBe("dialog");
    expect(whyOneAtATime(held(submit, "t-3", { followsId: "a-00000000-0000-4000-8000-000000000000" }))).toBe("dialog");
    // One paired item keeps the whole row one at a time.
    const plain = held(submit, "t-4");
    const { io, answered } = fleet({ "coder-a": [paired, plain] });
    const [row] = await fleetApprovals([A], io);
    expect([row!.batchable, row!.why]).toEqual([false, "dialog"]);
    expect((await answerGroup([A], io, heldDigest(submit), "approve")).ok).toBe(false);
    expect(answered).toEqual([]);
    expect(whyOneAtATime(plain)).toBeNull();
  });
});

describe("the fleet's held actions on this machine", () => {
  test("a bot with no tasks waits on nothing, and an answer for a task it does not have is refused by answerHeld", async () => {
    const home = await mkdtemp(join(tmpdir(), "mind-fleet-approvals-"));
    try {
      const io = liveApprovalsIo(() => ({ home, env: { XDG_STATE_HOME: join(home, "state"), XDG_DATA_HOME: join(home, "data") } }));
      expect(await io.waiting(A)).toEqual([]);
      const out = await io.answer(A, "t-00000001", "a-00000000-0000-4000-8000-000000000000", "approve");
      expect(out.ok).toBe(false);
      expect(await fleetApprovals([A, B], io)).toEqual([]);
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });
});
