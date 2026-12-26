/**
 * S18.11 — a proposal that starts a task, queued once when it is approved (D-215).
 *
 * A proposal's action is either one turn (D-153) or, since this file, a task: its goal is the proposal's `what`
 * word for word, and its budget (turns, minutes, tokens) is part of the action, so the approval's digest covers the
 * budget as much as the goal. What is queued is built from the record and from nothing a caller sends.
 *
 * "Approved once = queued once" (D-144) is kept the way a turn keeps it: the approval is claimed with
 * `claimApproval` — one exclusive `link(2)` across processes — naming the new task's id, before the task record is
 * written. Of two queuings started together, one gets the claim and the other is told which task has it.
 *
 * The task is always **queued**, never started here (S18.3): a runner is started by `mind task tick` within the
 * queue's limits, or by a person. It has no browser and no backend of its own: a proposal can ask for the work, not
 * for the reach to do it. It is refused with the approval left unspent when the brake is on, or when it is asked
 * from inside a turn (a turn is never the one that starts a task, review of PR #24).
 */

import type { Claim, Proposal, StoredProposal, TaskBudgetAsked } from "../decide/proposals.ts";
import { boundAction, claimApproval, spendability } from "../decide/proposals.ts";
import { isStopped, type StopEnv } from "../decide/stop.ts";
import type { SubjectId } from "../types.ts";
import { agentAncestor } from "./answer.ts";
import { DEFAULT_APPROVAL_SECONDS, DEFAULT_BUDGET, DEFAULT_STEP_SECONDS, MAX_MINUTES, MAX_TURNS } from "./budget.ts";
import { TASK_SCHEMA, createTask, newTaskId, type TaskRecord } from "./store.ts";

/** The most tokens a task proposal may ask for, as `task new --budget-tokens` allows. */
export const MAX_TASK_TOKENS = 1_000_000_000;

/** Where the task goes: the agent it runs as, and how it was asked for. */
export interface TaskPlace {
  readonly subject: SubjectId;
  /** The agent directory every step's turn runs with; also its working directory. */
  readonly dir: string;
  readonly via: "cli" | "web";
}

/** A budget given as text (`--budget-turns`, …), or why it is not one. Absent ones take the task defaults. */
export function askedBudget(get: (name: "turns" | "minutes" | "tokens") => string | undefined): TaskBudgetAsked | string {
  const whole = (name: "turns" | "minutes" | "tokens", max: number): number | undefined | string => {
    const text = get(name);
    if (text === undefined) return undefined;
    const value = Number(text);
    if (!/^[0-9]+$/.test(text) || !Number.isSafeInteger(value) || value < 1 || value > max) return `--budget-${name} is a whole number from 1 to ${max}`;
    return value;
  };
  const turns = whole("turns", MAX_TURNS);
  const minutes = whole("minutes", MAX_MINUTES);
  const tokens = whole("tokens", MAX_TASK_TOKENS);
  for (const value of [turns, minutes, tokens]) if (typeof value === "string") return value;
  return {
    turns: (turns as number | undefined) ?? DEFAULT_BUDGET.turns,
    minutes: (minutes as number | undefined) ?? DEFAULT_BUDGET.minutes,
    tokens: (tokens as number | undefined) ?? DEFAULT_BUDGET.tokens,
  };
}

/** Why a budget read off a record is not one a task may run with, if it is not. */
function budgetProblem(budget: TaskBudgetAsked): string | undefined {
  if (budget.turns > MAX_TURNS) return `it asks for ${budget.turns} turns, more than a task may have (${MAX_TURNS})`;
  if (budget.minutes > MAX_MINUTES) return `it asks for ${budget.minutes} minutes, more than a task may have (${MAX_MINUTES})`;
  if (budget.tokens !== null && budget.tokens > MAX_TASK_TOKENS) return `it asks for more tokens than a task may have (${MAX_TASK_TOKENS})`;
  return undefined;
}

/** Whether a proposal's approval can queue its task now, and if not, why — nothing is claimed by asking. */
export function queueProblem(proposal: Proposal): string | undefined {
  if (proposal.action.kind !== "task") return "it asks for one turn, not a task — `mind turn --proposal` runs it";
  const state = spendability(proposal);
  if (state.kind === "undecided") return "it has not been answered";
  if (state.kind === "refused") return "it was refused";
  if (state.kind === "spent") return `its approval was already spent, on ${state.turn}: approved once is queued once`;
  const bound = boundAction(proposal);
  if (!bound.ok) return bound.reason;
  if (bound.action.kind !== "task") return "it asks for one turn, not a task";
  return budgetProblem(bound.action);
}

/** The queued task an approved task proposal pays for, built from its bound action alone. */
export function taskFromProposal(proposal: Proposal, place: TaskPlace, id: string, now: Date): TaskRecord | string {
  const problem = queueProblem(proposal);
  if (problem !== undefined) return problem;
  const action = proposal.action as Extract<Proposal["action"], { kind: "task" }>;
  const at = now.toISOString();
  return {
    schema: TASK_SCHEMA,
    id,
    subject: place.subject,
    dir: place.dir,
    cwd: place.dir,
    goal: action.goal,
    createdAt: at,
    via: place.via,
    backend: null,
    model: null,
    operate: 0,
    allow: [],
    budget: { turns: action.turns, minutes: action.minutes, tokens: action.tokens },
    stepSeconds: DEFAULT_STEP_SECONDS,
    approvalSeconds: DEFAULT_APPROVAL_SECONDS,
    status: "queued",
    statusAt: at,
    reason: null,
    plan: null,
    steps: [],
    result: null,
    used: { turns: 0, activeMs: 0, tokens: 0, tokensUnknown: 0 },
    runner: null,
    current: null,
    browser: null,
    notes: [`Queued from proposal ${proposal.id}, approved by ${proposal.decision?.by ?? "a person"} (D-215).`],
    generation: 0,
  };
}

/** What queuing needs from the machine; a test passes its own. */
export interface QueueIo {
  readonly newId: () => string;
  readonly now: () => Date;
  /** The brake (`mind stop`): nothing is queued while it is on. */
  readonly braked: () => Promise<boolean>;
  /** The turn or task runner this runs under, if any: a turn never starts a task. */
  readonly underTurn: () => Promise<string | undefined>;
  readonly claim: (stored: StoredProposal, taskId: string, at: Date) => Promise<Claim>;
  readonly create: (record: TaskRecord) => Promise<void>;
}

/** The machine's own: the brake file, `/proc` for a turn above, the proposal store's claim, the task store. */
export function liveQueueIo(env: StopEnv & Parameters<typeof agentAncestor>[0], subject: SubjectId, tasks: string): QueueIo {
  return {
    newId: newTaskId,
    now: () => new Date(),
    braked: () => isStopped(env),
    underTurn: () => agentAncestor(env, tasks, subject),
    claim: claimApproval,
    create: async (record) => {
      await createTask(tasks, record);
    },
  };
}

export type Queued =
  | { readonly ok: true; readonly task: string }
  /** `spent` says whether the approval was used up: only when the claim was made and the record could not be written. */
  | { readonly ok: false; readonly reason: string; readonly spent: boolean };

/** Queue the task an approved proposal names, once (D-144, D-215). */
export async function queueProposal(stored: StoredProposal, place: TaskPlace, io: QueueIo): Promise<Queued> {
  const id = io.newId();
  const now = io.now();
  const record = taskFromProposal(stored.proposal, place, id, now);
  if (typeof record === "string") return { ok: false, reason: record, spent: false };
  const above = await io.underTurn();
  if (above !== undefined) return { ok: false, reason: `this runs under ${above}; a task is queued by a person, not from inside a turn`, spent: false };
  if (await io.braked()) return { ok: false, reason: "the brake is on (`mind stop`); `mind autonomy resume` releases it", spent: false };
  let claim: Claim;
  try {
    claim = await io.claim(stored, id, now);
  } catch (error) {
    return { ok: false, reason: `the approval could not be marked as spent (${error instanceof Error ? error.message : String(error)}), so nothing was queued`, spent: false };
  }
  if (!claim.ok) return { ok: false, reason: `its approval was already spent, on ${claim.turn}: approved once is queued once`, spent: false };
  try {
    await io.create(record);
  } catch (error) {
    return {
      ok: false,
      reason: `the approval is spent on ${id}, but the task could not be written (${error instanceof Error ? error.message : String(error)}); file the proposal again with --changed to ask anew`,
      spent: true,
    };
  }
  return { ok: true, task: id };
}
