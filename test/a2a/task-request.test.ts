/**
 * S18.10 (D-216): a peer's task request is filed as a proposal for a person, and only that.
 *
 * Asked with an invented proposal store (`RequestIo`) for each rule: what the proposal says, the budget's defaults and
 * limits, no repeats (and the peer is not told which kind of repeat), and the cap on one peer's waiting requests. The
 * proposal store's own reading of a peer-filed record is asked too.
 */

import { describe, expect, test } from "bun:test";
import { MAX_PENDING_PER_PEER, fileTaskRequest, type RequestIo } from "../../src/a2a/task-request.ts";
import {
  asProposal,
  decideProposal,
  describeProposal,
  proposalLine,
  type Proposal,
  type ProposalInventory,
} from "../../src/decide/proposals.ts";
import { DEFAULT_BUDGET, MAX_MINUTES, MAX_TURNS } from "../../src/task/budget.ts";
import { MAX_TASK_TOKENS } from "../../src/task/from-proposal.ts";
import { subjectId } from "../../src/types.ts";

const SUBJECT = subjectId("example");
const AT = new Date("2026-12-25T10:00:00Z");

function store(start: Proposal[] = []): RequestIo & { readonly written: Proposal[] } {
  const written: Proposal[] = [];
  let next = 0;
  return {
    written,
    read: async (): Promise<ProposalInventory> => ({ proposals: [...start, ...written].map((proposal) => ({ path: `/p/${proposal.id}.json`, proposal })), unreadable: [] }),
    write: async (proposal) => {
      written.push(proposal);
    },
    newId: () => `id-${++next}`,
    now: () => AT,
  };
}

const ask = (goal: string, why = "", budget: { turns?: number; minutes?: number; tokens?: number } = {}) => ({ goal, why, budget });

describe("filing a peer's task request", () => {
  test("it becomes a task proposal that names the peer, with the budget asked for", async () => {
    const io = store();
    const out = await fileTaskRequest(ask("Sort the receipts", "tax week", { turns: 4, minutes: 15, tokens: 9000 }), "bob", SUBJECT, io);
    expect(out).toEqual({ filed: true, id: "id-1", note: "The task request was filed as a proposal: nothing runs unless a person says yes." });
    const [proposal] = io.written;
    expect(proposal).toMatchObject({ id: "id-1", subject: SUBJECT, what: "Sort the receipts", why: "bob asked over A2A: tax week", filedBy: "peer", fromPeer: "bob", decision: null });
    expect(proposal!.action).toEqual({ kind: "task", goal: "Sort the receipts", turns: 4, minutes: 15, tokens: 9000 });
    expect(proposal!.impact).toBe("A task this agent runs only if you say yes (up to 4 turns, 15 min, 9000 tokens). Nothing runs before.");
    expect(proposal!.at).toBe(AT.toISOString());
  });

  test("an absent budget takes the task defaults, and an absent why says only who asked", async () => {
    const io = store();
    await fileTaskRequest(ask("Tidy the invoices"), "carol", SUBJECT, io);
    expect(io.written[0]!.action).toEqual({ kind: "task", goal: "Tidy the invoices", turns: DEFAULT_BUDGET.turns, minutes: DEFAULT_BUDGET.minutes, tokens: DEFAULT_BUDGET.tokens });
    expect(io.written[0]!.why).toBe("carol asked for this over A2A.");
  });

  test("a budget above what a task may have is not filed", async () => {
    for (const budget of [{ turns: MAX_TURNS + 1 }, { minutes: MAX_MINUTES + 1 }, { tokens: MAX_TASK_TOKENS + 1 }]) {
      const io = store();
      const out = await fileTaskRequest(ask("Too much", "", budget), "bob", SUBJECT, io);
      expect(out).toMatchObject({ filed: false, note: expect.stringContaining(`at most ${MAX_TURNS} turns`) });
      expect(io.written).toEqual([]);
    }
  });

  test("the same goal, waiting or refused, is not filed again, and the peer is not told which", async () => {
    const waiting = describeProposal({ id: "w", subject: SUBJECT, at: AT, what: "Sort the receipts", why: "w", impact: "i" });
    const refused = decideProposal(describeProposal({ id: "r", subject: SUBJECT, at: AT, what: "Delete the old logs", why: "w", impact: "i" }), { outcome: "refused", at: AT.toISOString(), by: "Owner", note: "no" }) as Proposal;
    const io = store([waiting, refused]);
    const notes = [
      await fileTaskRequest(ask("  sort the RECEIPTS "), "bob", SUBJECT, io),
      await fileTaskRequest(ask("Delete the old logs"), "bob", SUBJECT, io),
    ];
    expect(notes).toEqual([
      { filed: false, note: "The task request was not filed again: the owner has this request already." },
      { filed: false, note: "The task request was not filed again: the owner has this request already." },
    ]);
    expect(io.written).toEqual([]);
  });

  test(`one peer has at most ${MAX_PENDING_PER_PEER} requests waiting; another peer is not held back`, async () => {
    const io = store();
    for (let n = 1; n <= MAX_PENDING_PER_PEER; n++) expect((await fileTaskRequest(ask(`job ${n}`), "bob", SUBJECT, io)).filed).toBe(true);
    const over = await fileTaskRequest(ask("one more"), "bob", SUBJECT, io);
    expect(over).toEqual({ filed: false, note: `The task request was not filed: ${MAX_PENDING_PER_PEER} of your requests are still waiting for an answer.` });
    expect((await fileTaskRequest(ask("carol's job"), "carol", SUBJECT, io)).filed).toBe(true);
    expect(io.written).toHaveLength(MAX_PENDING_PER_PEER + 1);
  });
});

describe("a peer-filed record in the proposal store", () => {
  const filed = describeProposal({ id: "p1", subject: SUBJECT, at: AT, what: "Sort the receipts", why: "w", impact: "i", filedBy: "peer", fromPeer: "bob", task: { turns: 2, minutes: 5, tokens: null } });

  test("it reads back with the peer, and its line says who asked", () => {
    expect(asProposal(JSON.parse(JSON.stringify(filed)))).toEqual(filed);
    expect(proposalLine(filed)).toContain("(asked by bob over A2A)");
    expect(proposalLine(filed)).toContain("[task: up to 2 turns, 5 min]");
  });

  test("filed by a peer with no peer named, or a name the peer list would not allow, is not a record", () => {
    const raw = JSON.parse(JSON.stringify(filed)) as Record<string, unknown>;
    const { fromPeer: _, ...nameless } = raw;
    expect(asProposal(nameless)).toBe("filed by a peer, but which peer is missing");
    expect(asProposal({ ...raw, fromPeer: "../bob" })).toBe("filed by a peer, but which peer is missing");
    // A name on a record that a person filed is not believed: only a peer's record names a peer.
    expect(asProposal({ ...raw, filedBy: "person" })).not.toHaveProperty("fromPeer");
    expect(describeProposal({ id: "p2", subject: SUBJECT, at: AT, what: "x", why: "w", impact: "i", fromPeer: "bob" })).not.toHaveProperty("fromPeer");
  });
});
