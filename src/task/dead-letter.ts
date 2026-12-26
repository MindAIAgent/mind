/**
 * The dead letter (S18.3 follow-up, D-211): a task that is not retried again, set aside with why — for a person.
 *
 * A letter is written when a task will not be run again by the supervisor: it used up its retries, its failure has no
 * automatic answer, or it may already have acted. It is a **sidecar file** (`dead/<id>.json` under the subject's tasks
 * directory), not a new task status: the record keeps its own `failed` (or `budget`) status, and a reader that knows
 * nothing of letters still reads the task correctly. Requeueing is a person's act: the letter is removed, the record
 * goes back to `queued`, and its runner count is reset because a human decided — this file enforces the two rules a
 * decision can enforce (the task must be repeatable, and the letter must exist) and records the rest.
 */

import { mkdir, readdir, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { replaceFile, type TaskRecord } from "./store.ts";
import { attemptsOf, diagnose, isRepeatable, MAX_RETRIES, type Diagnosis, type FailureKind } from "./retry.ts";

export const DEAD_DIR = "dead";
export const DEAD_SCHEMA = "mind/dead-letter@1";

export interface DeadLetter {
  readonly schema: typeof DEAD_SCHEMA;
  readonly id: string;
  readonly at: string;
  readonly kind: FailureKind;
  readonly attempts: number;
  readonly repeatable: boolean;
  readonly retry: false;
  readonly repair: Diagnosis["repair"];
  readonly why: string;
}

/**
 * The kind of failure, from what the record shows — conservatively, because the runner records no kind of its own:
 * an interrupted or backend-less step is the machine's; a budget that ran out or a task with no step at all is a
 * setting; anything else is a step's action, which needs its owner. `stopped` is never a letter: the owner stopped it.
 */
export function classify(record: Pick<TaskRecord, "status" | "steps">): FailureKind {
  if (record.status === "budget") return "config";
  const last = [...record.steps].reverse().find((step) => step.outcome !== "no-backend") ?? record.steps.at(-1);
  if (last === undefined) return "config";
  if (last.outcome === "interrupted" || last.outcome === "no-backend") return "transient";
  return "tool";
}

/** The letter for `record`. Whether it earns one is {@link shouldSetAside}'s question (a stop by its owner does not). */
export function letterFor(record: TaskRecord, at: Date): DeadLetter {
  const kind = classify(record);
  const verdict = diagnose({ kind, repeatable: isRepeatable(record), attempts: attemptsOf(record) });
  return {
    schema: DEAD_SCHEMA,
    id: record.id,
    at: at.toISOString(),
    kind,
    attempts: attemptsOf(record),
    repeatable: isRepeatable(record),
    retry: false,
    repair: verdict.repair,
    why: verdict.why,
  };
}

/** A task the supervisor will not run again: final, not stopped, and either out of retries or not retryable. */
export function shouldSetAside(record: TaskRecord): boolean {
  if (record.status !== "failed" && record.status !== "budget") return false;
  const kind = classify(record);
  const verdict = diagnose({ kind, repeatable: isRepeatable(record), attempts: attemptsOf(record) });
  return !verdict.retry;
}

const pathOf = (tasks: string, id: string): string => join(tasks, DEAD_DIR, `${id}.json`);

/** Write the letter atomically. The caller decides that this task earns one ({@link shouldSetAside}). */
export async function writeDeadLetter(tasks: string, letter: DeadLetter): Promise<void> {
  await mkdir(join(tasks, DEAD_DIR), { recursive: true });
  await replaceFile(pathOf(tasks, letter.id), `${JSON.stringify(letter, null, 2)}\n`);
}

/** The letter for `id`, or `undefined` when there is none (or it cannot be read as one). Never throws. */
export async function readDeadLetter(tasks: string, id: string): Promise<DeadLetter | undefined> {
  try {
    return parse(await readFile(pathOf(tasks, id), "utf8"));
  } catch {
    return undefined;
  }
}

/** Every letter, newest first. A file that is not one is skipped, not an error. */
export async function listDeadLetters(tasks: string): Promise<DeadLetter[]> {
  let names: string[];
  try {
    names = await readdir(join(tasks, DEAD_DIR));
  } catch {
    return [];
  }
  const letters: DeadLetter[] = [];
  for (const name of names.filter((entry) => entry.endsWith(".json"))) {
    try {
      const letter = parse(await readFile(join(tasks, DEAD_DIR, name), "utf8"));
      if (letter !== undefined) letters.push(letter);
    } catch {
      // gone or unreadable: not a letter
    }
  }
  return letters.sort((a, b) => b.at.localeCompare(a.at) || a.id.localeCompare(b.id));
}

export async function removeDeadLetter(tasks: string, id: string): Promise<void> {
  await rm(pathOf(tasks, id), { force: true });
}

/** Why a letter may not be requeued by hand, or `undefined` when it may. */
export function requeueProblem(letter: DeadLetter): string | undefined {
  if (!letter.repeatable) return "this task may already have acted (it has a browser and has started a step): check what it did before requeueing";
  if (letter.repair === "none") return `nothing a requeue can fix: ${letter.why}`;
  return undefined;
}

/** What a requeue does to the record: back to the queue, with a fresh runner count, and the owner's act noted. */
export function requeued(record: TaskRecord, at: Date): TaskRecord {
  const note = `requeued by its owner at ${at.toISOString()} after the dead letter (${record.id})`;
  return { ...record, status: "queued", statusAt: at.toISOString(), reason: null, generation: 0, notes: [...record.notes, note] };
}

/** The count of retries a task gets: exported so a reader of a letter can say what the task used. */
export const RETRY_CAP = MAX_RETRIES;

function parse(text: string): DeadLetter | undefined {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return undefined;
  }
  if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
  const letter = value as Record<string, unknown>;
  if (letter["schema"] !== DEAD_SCHEMA || typeof letter["id"] !== "string" || typeof letter["at"] !== "string") return undefined;
  if (typeof letter["why"] !== "string" || typeof letter["kind"] !== "string" || typeof letter["attempts"] !== "number" || typeof letter["repeatable"] !== "boolean") return undefined;
  if (letter["repair"] !== "owner" && letter["repair"] !== "none") return undefined;
  return letter as unknown as DeadLetter;
}
