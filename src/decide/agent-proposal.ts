/**
 * Level 1 means *propose*: the agent says what it would do instead of doing it
 * — S5.2 AC1 (D-045).
 *
 * At level 1 every vendor already runs with its read-only flag, so nothing the
 * model decides to do can happen. What was missing is the other half: the
 * thing it *would* have done going somewhere a person can approve it. This
 * file is that half — the instruction the turn adds to the system prompt, and
 * the reader that turns what came back into proposals for the store S5.2
 * already has.
 *
 * The format is a fenced block with its own language tag, because it survives
 * every backend's markdown and is unambiguous to find: a model that writes
 * JSON in prose has not filed anything.
 *
 * A block may also carry `"task": {"turns": n, "minutes": n}` (S18.11, D-215):
 * the ask is then a task to queue, with that budget, and a person's yes queues
 * it once. This is how a level-1 trigger such as a daily look asks for longer
 * work without starting it. A `task` that is not a budget a task may have makes
 * the block unreadable — filed as nothing, not as a one-turn ask.
 */

import { DEFAULT_BUDGET, MAX_MINUTES, MAX_TURNS } from "../task/budget.ts";
import type { TaskBudgetAsked } from "./proposals.ts";

/** The most tokens a task ask may name (as `task new --budget-tokens`). */
const MAX_TOKENS = 1_000_000_000;

/** The fence's language tag. */
export const PROPOSAL_FENCE = "mind-proposal";

/** Added to the system prompt of a turn at level 1. */
export const PROPOSE_INSTRUCTION = [
  "## Acting level: 1 — propose (Mind)",
  "",
  "You may read and answer, but you cannot change anything: no file is written, no command " +
    "with side effects runs, nothing outside is contacted. If a complete answer would need " +
    "any of those, do not say or imply it was done. Say what you would do, and end your " +
    "answer with one block per action, exactly in this form:",
  "",
  "```" + PROPOSAL_FENCE,
  '{"what": "the action, in one sentence", "why": "the reason", "impact": "what it would change or affect"}',
  "```",
  "",
  'For longer work to be queued as a task rather than done in one turn, add "task": {"turns": 5, "minutes": 20} to the block.',
  "The owner will approve or refuse each one. If nothing needs doing, write no block.",
].join("\n");

/** One action the agent asked for. */
export interface AgentAsk {
  readonly what: string;
  readonly why: string;
  readonly impact: string;
  /** A task to queue with this budget, rather than one turn (D-215). */
  readonly task?: TaskBudgetAsked;
}

/** A block's `task` as a budget, `undefined` when it has none, or `null` when it is not one a task may have. */
function taskOf(raw: unknown): TaskBudgetAsked | undefined | null {
  if (raw === undefined) return undefined;
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return null;
  const fields = raw as Record<string, unknown>;
  if (Object.keys(fields).some((key) => !["turns", "minutes", "tokens"].includes(key))) return null;
  const whole = (key: string, max: number, fallback: number | null): number | null | false => {
    const value = fields[key];
    if (value === undefined) return fallback;
    return typeof value === "number" && Number.isSafeInteger(value) && value >= 1 && value <= max ? value : false;
  };
  const turns = whole("turns", MAX_TURNS, DEFAULT_BUDGET.turns);
  const minutes = whole("minutes", MAX_MINUTES, DEFAULT_BUDGET.minutes);
  const tokens = whole("tokens", MAX_TOKENS, DEFAULT_BUDGET.tokens);
  if (turns === false || minutes === false || tokens === false || turns === null || minutes === null) return null;
  return { turns, minutes, tokens };
}

/** What was found in an answer. */
export interface AgentAsks {
  readonly asks: readonly AgentAsk[];
  /** Blocks with the tag that did not hold three non-empty strings. */
  readonly unreadable: number;
}

/** The longest a field may be; beyond it the block is not a proposal but a dump. */
const FIELD_MAX = 2000;

/** Find every proposal block in an answer. Pure. */
export function extractAsks(text: string): AgentAsks {
  const asks: AgentAsk[] = [];
  let unreadable = 0;
  const fence = new RegExp("```" + PROPOSAL_FENCE + "[ \\t]*\\r?\\n([\\s\\S]*?)```", "g");
  for (const match of text.matchAll(fence)) {
    let raw: unknown;
    try {
      raw = JSON.parse(match[1] ?? "");
    } catch {
      unreadable += 1;
      continue;
    }
    const field = (key: string): string | undefined => {
      const value = (raw as Record<string, unknown> | null)?.[key];
      return typeof value === "string" && value.trim() !== "" && value.length <= FIELD_MAX
        ? value.trim()
        : undefined;
    };
    const what = field("what");
    const why = field("why");
    const impact = field("impact");
    const task = taskOf((raw as Record<string, unknown> | null)?.["task"]);
    if (what === undefined || why === undefined || impact === undefined || task === null) {
      unreadable += 1;
      continue;
    }
    asks.push({ what, why, impact, ...(task === undefined ? {} : { task }) });
  }
  return { asks, unreadable };
}
