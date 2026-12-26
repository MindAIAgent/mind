/**
 * A task's budget (D-154): turns, minutes and tokens — asked before every step, so a runaway task ends at the
 * limit rather than past it.
 *
 * - **turns** — every step's turn counts, the plan included, and a step a crash interrupted too: a turn that may
 *   have reached a backend has been spent.
 * - **minutes** — active time: the wall time of the steps, minus the time a step sat paused on the owner's
 *   answer to a sensitive action (D-156). A task the owner left waiting overnight has not worked overnight.
 * - **tokens** — input + output as each backend counted them (`TurnResult.evidence.usage`). A backend that does
 *   not report makes the count a floor; that is said, not hidden. claude counts its cache reads as input
 *   (~80,000 a turn, measured for D-139), so a token budget for claude is mostly a turn budget.
 *
 * A step that is running when a limit is reached finishes: its turn has its own timeout, which is never longer
 * than the minutes left (plus one approval's wait).
 *
 * ## Money and the deadline (S18.5, AO-5, AO-6)
 *
 * A task may also carry a money limit and a wall-clock deadline. Money is what the runner was told each step's
 * turn cost — the turn's `--json` `cost.usd_micros`, priced by the table in force when that turn began — summed
 * here. A turn with no price is counted as **unknown**, never as 0, so a task under an unknown can be past its
 * limit without knowing; it says so. Nothing here reads the ledger back (D-022).
 *
 * The deadline is wall-clock from `createdAt`, and the time a task sat parked counts: a task the owner left
 * overnight has spent the night of its life, even though those hours are not in the budget's minutes.
 */

import { formatUsd } from "../pricing/cost.ts";
import type { Budget, TaskRecord } from "./store.ts";

export const DEFAULT_BUDGET: Budget = { turns: 12, minutes: 30, tokens: null };
export const MAX_TURNS = 200;
export const MAX_MINUTES = 24 * 60;
export const DEFAULT_STEP_SECONDS = 600;
export const DEFAULT_APPROVAL_SECONDS = 600;
export const MIN_STEP_SECONDS = 30;
export const MAX_APPROVAL_SECONDS = 3600;
/** S18.5: `deadlineHours` when the owner named none — a day, parked time included (AO-5). */
export const DEFAULT_DEADLINE_HOURS = 24;
export const MAX_DEADLINE_HOURS = 24 * 30;
/** S18.5: the most a task's money limit may be — $1,000. */
export const MAX_USD_MICROS = 1_000_000_000;

/** S18.5 (AO-6): what a task may be charged, in US micro-dollars; `null` is no money limit. */
export function usdCap(record: TaskRecord): number | null {
  return record.budget.usdMicros ?? null;
}

/** S18.5 (AO-6): what it has been charged so far, and how many steps had no price (the sum is then a floor). */
export function usdUsed(record: TaskRecord): { readonly micros: number; readonly unknown: number } {
  return { micros: record.used.usdMicros ?? 0, unknown: record.used.usdUnknown ?? 0 };
}

/** Why the budget allows no next step, or `undefined`. */
export function budgetSpent(record: TaskRecord): string | undefined {
  const { budget, used } = record;
  if (used.turns >= budget.turns) return `its budget of ${budget.turns} turn(s) is spent`;
  if (used.activeMs >= budget.minutes * 60_000) return `its budget of ${budget.minutes} minute(s) is spent`;
  if (budget.tokens !== null && used.tokens >= budget.tokens) {
    return `its budget of ${budget.tokens} token(s) is spent (${used.tokens} counted${used.tokensUnknown > 0 ? `, and ${used.tokensUnknown} step(s) reported none` : ""})`;
  }
  const cap = usdCap(record);
  if (cap !== null) {
    const { micros, unknown } = usdUsed(record);
    if (micros >= cap) {
      return `its budget of ${formatUsd(cap)} is spent (${formatUsd(micros)} charged${unknown > 0 ? `, and ${unknown} step(s) had no price` : ""})`;
    }
  }
  return undefined;
}

/**
 * S18.5 (AO-5): whether the task is past its wall-clock deadline — from `createdAt`, parked time included — and
 * the sentence that says so. A task past it starts no further step.
 */
export function deadlinePassed(record: TaskRecord, now: Date): string | undefined {
  const hours = record.deadlineHours ?? DEFAULT_DEADLINE_HOURS;
  const began = Date.parse(record.createdAt);
  if (!Number.isFinite(began)) return undefined;
  const aliveFor = now.getTime() - began;
  if (aliveFor < hours * 3_600_000) return undefined;
  const days = Math.floor(aliveFor / 86_400_000);
  return `its deadline of ${hours} hour(s) passed (it has lived ${days >= 1 ? `${days} day(s)` : `${Math.floor(aliveFor / 3_600_000)} hour(s)`}, counting the time it sat parked)`;
}

/**
 * S18.5: a money limit given as text — dollars and up to six decimals, `0.5`, `2`, `0.001234` — as US
 * micro-dollars, so the limit and the charges are the same integer unit. Refused with the reason, never rounded
 * down to zero.
 */
export function usdAmount(raw: string | undefined, name: string): { ok: true; value: number | undefined } | { ok: false; reason: string } {
  if (raw === undefined) return { ok: true, value: undefined };
  const match = /^([0-9]{1,7})(?:\.([0-9]{1,6}))?$/.exec(raw);
  if (match === null) return { ok: false, reason: `${name} takes dollars, like 0.50 or 2 (at most six decimals)` };
  const whole = Number(match[1]);
  const fraction = Number((match[2] ?? "").padEnd(6, "0"));
  const micros = whole * 1_000_000 + fraction;
  if (micros < 1) return { ok: false, reason: `${name} must be more than $0 — give at least 0.000001` };
  if (micros > MAX_USD_MICROS) return { ok: false, reason: `${name} must be at most ${formatUsd(MAX_USD_MICROS)}` };
  return { ok: true, value: micros };
}

/** A step's turn timeout: its own ceiling or the minutes left, whichever is less — plus one approval's wait. */
export function stepTimeoutMs(record: TaskRecord): number {
  return activeLimitMs(record) + (record.operate >= 2 ? record.approvalSeconds * 1000 * MAX_HOLDS_PER_STEP : 0);
}

/**
 * How many held actions a step's turn has room to wait on. The turn's own timeout is a ceiling the runner
 * cannot move once the turn has started, so it leaves room for this many full waits; the runner ends the turn
 * itself when its *active* time — wall time minus every hold — passes {@link activeLimitMs} (review of PR #24).
 */
export const MAX_HOLDS_PER_STEP = 4;

/** A step's own limit on active time: its ceiling or the minutes left, at least ten seconds. */
export function activeLimitMs(record: TaskRecord): number {
  const left = Math.max(0, record.budget.minutes * 60_000 - record.used.activeMs);
  return Math.max(Math.min(record.stepSeconds * 1000, left), 10_000);
}

/** Parse a positive whole number flag, or say why not. */
export function wholeNumber(raw: string | undefined, name: string, min: number, max: number): { ok: true; value: number | undefined } | { ok: false; reason: string } {
  if (raw === undefined) return { ok: true, value: undefined };
  if (!/^[0-9]{1,9}$/.test(raw)) return { ok: false, reason: `${name} takes a whole number` };
  const value = Number(raw);
  if (value < min || value > max) return { ok: false, reason: `${name} must be ${min}–${max}` };
  return { ok: true, value };
}
