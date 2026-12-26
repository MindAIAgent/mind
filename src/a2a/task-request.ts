/**
 * S18.10 — a peer's request for work becomes a proposal, and only a proposal (D-154, AO-4, D-216).
 *
 * An allowed peer may send a `mind.task-request` data part (`message.ts`). What it asks is never run and never
 * queued here: it is filed as a task proposal (S18.11, D-215) that says which peer asked, and a person's yes is what
 * queues it — once. A plain text message is unchanged: it goes to the inbox and nothing else happens.
 *
 * What a peer can do with this is bounded, because the proposal list is the owner's attention:
 *
 * - **No repeats.** The same goal (`proposalKey`) waiting, or already refused, is not filed again — a refusal is
 *   remembered for peers as it is for the agent (S5.2 AC2). The peer is told only that the owner has it already,
 *   not which: what the owner decided is not the peer's to read.
 * - **A few at a time.** One peer has at most {@link MAX_PENDING_PER_PEER} unanswered requests; past that, a request
 *   goes to the inbox only.
 * - **Within a task's limits.** A budget above what `task new` allows is not filed; an absent part takes the default.
 */

import { blockingProposal, describeProposal, proposalKey, taskBudgetText, type Proposal, type ProposalInventory } from "../decide/proposals.ts";
import { DEFAULT_BUDGET, MAX_MINUTES, MAX_TURNS } from "../task/budget.ts";
import { MAX_TASK_TOKENS } from "../task/from-proposal.ts";
import type { SubjectId } from "../types.ts";
import { parseTaskRequest, TASK_REQUEST_KIND, type TaskRequest } from "./message.ts";

/**
 * The request `mind a2a send --task` sends, from what was typed, or why it is not one — read by the same rule a
 * receiving agent reads it with, so what is sent is what a Mind agent accepts.
 */
export function typedTaskRequest(goal: string, why: string | undefined, get: (name: "turns" | "minutes" | "tokens") => string | undefined): TaskRequest | string {
  const budget: Record<string, number> = {};
  for (const name of ["turns", "minutes", "tokens"] as const) {
    const text = get(name);
    if (text === undefined) continue;
    if (!/^[0-9]+$/.test(text)) return `--budget-${name} is a whole number above zero`;
    budget[name] = Number(text);
  }
  const read = parseTaskRequest({ kind: TASK_REQUEST_KIND, goal, ...(why === undefined ? {} : { why }), ...(Object.keys(budget).length === 0 ? {} : { budget }) });
  return "invalid" in read ? read.invalid.replace("the task request's ", "").replace("the task request needs", "--task needs") : read;
}

/** How many of one peer's requests may wait for an answer at once. */
export const MAX_PENDING_PER_PEER = 5;

/** What filing needs from the machine; a test passes its own. */
export interface RequestIo {
  readonly read: () => Promise<ProposalInventory>;
  readonly write: (proposal: Proposal) => Promise<void>;
  readonly newId: () => string;
  readonly now: () => Date;
}

export type Filed =
  | { readonly filed: true; readonly id: string; readonly note: string }
  | { readonly filed: false; readonly note: string };

/** File a peer's task request as a proposal for a person, or say to the peer why it was not filed. */
export async function fileTaskRequest(request: TaskRequest, peer: string, subject: SubjectId, io: RequestIo): Promise<Filed> {
  const budget = {
    turns: request.budget.turns ?? DEFAULT_BUDGET.turns,
    minutes: request.budget.minutes ?? DEFAULT_BUDGET.minutes,
    tokens: request.budget.tokens ?? DEFAULT_BUDGET.tokens,
  };
  if (budget.turns > MAX_TURNS || budget.minutes > MAX_MINUTES || (budget.tokens !== null && budget.tokens > MAX_TASK_TOKENS)) {
    return { filed: false, note: `The task request was not filed: a task here has at most ${MAX_TURNS} turns, ${MAX_MINUTES} minutes and ${MAX_TASK_TOKENS} tokens.` };
  }
  const inventory = await io.read();
  const waiting = inventory.proposals.filter(({ proposal }) => proposal.filedBy === "peer" && proposal.fromPeer === peer && proposal.decision === null);
  if (waiting.length >= MAX_PENDING_PER_PEER) {
    return { filed: false, note: `The task request was not filed: ${MAX_PENDING_PER_PEER} of your requests are still waiting for an answer.` };
  }
  if (blockingProposal(inventory, proposalKey(request.goal)) !== undefined) {
    return { filed: false, note: "The task request was not filed again: the owner has this request already." };
  }
  const proposal = describeProposal({
    id: io.newId(),
    subject,
    at: io.now(),
    what: request.goal,
    why: request.why === "" ? `${peer} asked for this over A2A.` : `${peer} asked over A2A: ${request.why}`,
    impact: `A task this agent runs only if you say yes (${taskBudgetText(budget)}). Nothing runs before.`,
    filedBy: "peer",
    fromPeer: peer,
    task: budget,
  });
  await io.write(proposal);
  return { filed: true, id: proposal.id, note: "The task request was filed as a proposal: nothing runs unless a person says yes." };
}
