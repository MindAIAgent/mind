/**
 * `supervisor.json` (S18.3, D-210) — what the last tick did, where a person and the web console can read it.
 *
 * One file per subject's tasks directory. It is a **report**, not a source of truth: every fact in it is derivable
 * from the task records, and a missing or unreadable file costs nothing but the last tick's summary. Writing it goes
 * through `replaceFile` (write-then-rename), so a crash never leaves half a document.
 */

import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { replaceFile, type TaskRecord } from "./store.ts";
import type { TickPlan } from "./supervisor.ts";

export const SUPERVISOR_FILE = "supervisor.json";
export const SUPERVISOR_SCHEMA = "mind/supervisor@1";

export interface SupervisorChoice {
  readonly id: string;
  readonly why: string;
}

export interface SupervisorState {
  readonly schema: typeof SUPERVISOR_SCHEMA;
  readonly tickedAt: string;
  /** The queued tasks this tick started, and those it left with the reason. */
  readonly started: readonly SupervisorChoice[];
  readonly skipped: readonly SupervisorChoice[];
  readonly running: number;
  readonly browserRunning: number;
  readonly queued: number;
  /** The brake or the guard's reason when nothing was started for that reason. */
  readonly refused: string | null;
}

/** The state a tick writes: the plan, the choices that really started, and the moment. */
export function stateFrom(plan: TickPlan, started: readonly SupervisorChoice[], tickedAt: string): SupervisorState {
  return {
    schema: SUPERVISOR_SCHEMA,
    tickedAt,
    started,
    skipped: plan.skip.map((choice) => ({ id: choice.id, why: choice.why })),
    running: plan.running,
    browserRunning: plan.browserRunning,
    queued: plan.queued,
    refused: plan.refused,
  };
}

/** The last tick's report, or `undefined` when there is none — or it cannot be read as one. Never throws. */
export async function readSupervisor(tasks: string): Promise<SupervisorState | undefined> {
  let text: string;
  try {
    text = await readFile(join(tasks, SUPERVISOR_FILE), "utf8");
  } catch {
    return undefined;
  }
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return undefined;
  }
  if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
  const state = value as Record<string, unknown>;
  const choices = (raw: unknown): SupervisorChoice[] | undefined => {
    if (!Array.isArray(raw)) return undefined;
    const out: SupervisorChoice[] = [];
    for (const entry of raw) {
      if (typeof entry !== "object" || entry === null) return undefined;
      const { id, why } = entry as Record<string, unknown>;
      if (typeof id !== "string" || typeof why !== "string") return undefined;
      out.push({ id, why });
    }
    return out;
  };
  const started = choices(state["started"]);
  const skipped = choices(state["skipped"]);
  const numbers = [state["running"], state["browserRunning"], state["queued"]];
  if (state["schema"] !== SUPERVISOR_SCHEMA || typeof state["tickedAt"] !== "string" || started === undefined || skipped === undefined) return undefined;
  if (!numbers.every((n) => typeof n === "number" && Number.isInteger(n) && n >= 0)) return undefined;
  if (state["refused"] !== null && typeof state["refused"] !== "string") return undefined;
  return { schema: SUPERVISOR_SCHEMA, tickedAt: state["tickedAt"], started, skipped, running: numbers[0] as number, browserRunning: numbers[1] as number, queued: numbers[2] as number, refused: state["refused"] as string | null };
}

/** Write the report, atomically. Throws only if the directory cannot be written. */
export async function writeSupervisor(tasks: string, state: SupervisorState): Promise<void> {
  await replaceFile(join(tasks, SUPERVISOR_FILE), `${JSON.stringify(state, null, 2)}\n`);
}

/** The count a `task list` line or a bar shows: how many of a subject's records are waiting for a runner. */
export const queuedOf = (records: readonly TaskRecord[]): number => records.filter((record) => record.status === "queued").length;
