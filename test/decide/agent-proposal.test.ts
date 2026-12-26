/** S5.2 AC1 — level 1 proposes instead of acting (D-045). */

import { describe, expect, test } from "bun:test";
import { extractAsks, PROPOSAL_FENCE, PROPOSE_INSTRUCTION } from "../../src/decide/agent-proposal.ts";
import { asProposal, describeProposal, proposalLine } from "../../src/decide/proposals.ts";
import { subjectId } from "../../src/types.ts";

const block = (body: string) => "```" + PROPOSAL_FENCE + "\n" + body + "\n```";

describe("extractAsks", () => {
  test("every well-formed block is an ask; the prose around it is not", () => {
    const text = [
      "I would rotate the key.",
      block('{"what": "rotate the deploy key", "why": "it is 45 days old", "impact": "orchard-api restarts"}'),
      'Also {"what": "not a block"}',
      block('{"what": " clean /tmp ", "why": "disk", "impact": "none"}'),
    ].join("\n");
    expect(extractAsks(text)).toEqual({
      asks: [
        { what: "rotate the deploy key", why: "it is 45 days old", impact: "orchard-api restarts" },
        { what: "clean /tmp", why: "disk", impact: "none" },
      ],
      unreadable: 0,
    });
  });

  test("a block that is not JSON, misses a field, or is enormous is counted, not filed", () => {
    const text = [
      block("not json"),
      block('{"what": "x", "why": "y"}'),
      block('{"what": "x", "why": "", "impact": "z"}'),
      block(JSON.stringify({ what: "x".repeat(3000), why: "y", impact: "z" })),
      block("null"),
    ].join("\n");
    expect(extractAsks(text)).toEqual({ asks: [], unreadable: 5 });
  });

  test("a block with a task budget asks for a task; a budget a task may not have files nothing (D-215)", () => {
    const text = [
      block('{"what": "sort the receipts", "why": "tax week", "impact": "receipts/", "task": {"turns": 5, "minutes": 20}}'),
      block('{"what": "tidy invoices", "why": "w", "impact": "i", "task": {}}'),
      block('{"what": "big", "why": "w", "impact": "i", "task": {"turns": 500}}'),
      block('{"what": "odd", "why": "w", "impact": "i", "task": {"turns": 2, "backend": "claude"}}'),
      block('{"what": "odd2", "why": "w", "impact": "i", "task": "soon"}'),
      block('{"what": "odd3", "why": "w", "impact": "i", "task": {"minutes": 1.5}}'),
      block('{"what": "with tokens", "why": "w", "impact": "i", "task": {"turns": 1, "minutes": 1, "tokens": 900}}'),
    ].join("\n");
    expect(extractAsks(text)).toEqual({
      asks: [
        { what: "sort the receipts", why: "tax week", impact: "receipts/", task: { turns: 5, minutes: 20, tokens: null } },
        { what: "tidy invoices", why: "w", impact: "i", task: { turns: 12, minutes: 30, tokens: null } },
        { what: "with tokens", why: "w", impact: "i", task: { turns: 1, minutes: 1, tokens: 900 } },
      ],
      unreadable: 4,
    });
    // Filed as the turn files it, the ask is a task proposal with that budget bound into its action.
    const [ask] = extractAsks(text).asks;
    const filed = describeProposal({ id: "p9", subject: subjectId("example"), at: new Date("2026-12-25T00:00:00Z"), ...ask!, filedBy: "agent", fromTurn: "t-9" });
    expect(filed.action).toEqual({ kind: "task", goal: "sort the receipts", turns: 5, minutes: 20, tokens: null });
  });

  test("no block is nothing", () => {
    expect(extractAsks("all good, nothing to do")).toEqual({ asks: [], unreadable: 0 });
  });

  test("the instruction shows the exact fence the reader looks for", () => {
    expect(PROPOSE_INSTRUCTION).toContain("```" + PROPOSAL_FENCE);
    expect(extractAsks(PROPOSE_INSTRUCTION).asks.length).toBe(1);
  });
});

describe("who filed it", () => {
  const base = { id: "p1", subject: subjectId("example"), at: new Date("2026-09-23T00:00:00Z"), what: "w", why: "y", impact: "i" };

  test("a person, by default — and a record from before the field reads as a person's", () => {
    const p = describeProposal(base);
    expect(p.filedBy).toBe("person");
    const { filedBy: _, fromTurn: __, ...old } = p;
    const back = asProposal(old);
    expect(typeof back === "string" ? back : back.filedBy).toBe("person");
  });

  test("the agent, with its turn, round-trips and is marked in the list line", () => {
    const p = describeProposal({ ...base, filedBy: "agent", fromTurn: "t-1" });
    const back = asProposal(JSON.parse(JSON.stringify(p)));
    expect(typeof back === "string" ? back : [back.filedBy, back.fromTurn]).toEqual(["agent", "t-1"]);
    expect(proposalLine(p)).toContain("(filed by the agent)");
    expect(proposalLine(describeProposal(base))).not.toContain("filed by");
  });
});
