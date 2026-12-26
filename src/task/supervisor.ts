/**
 * S18.3 (D-164, AO-1..AO-5; D-210) — what a supervisor tick accepts from the queue.
 *
 * The queue, the caps and the guard are **one subject's**: `task new --queue` writes into that subject's tasks
 * directory, and a tick is asked for that subject (`mind tasks tick <dir> --subject <id>`). A machine with two
 * subjects has two queues and two sets of caps; nothing here reaches across them (I-3).
 *
 * This file decides, and only decides: it is pure over the records and the facts it is handed, so the caps, the
 * brake, the guard and the browser slot can be tested without a systemd, a backend or a clock. Starting a runner,
 * claiming the task and writing `supervisor.json` belong to the caller (`bin/commands/tasks.ts`).
 *
 * - **A runner holds a task** while its status is `planning`, `running`, `waiting` (an owner's answer, D-156) or
 *   `waiting-backend` (S18.2). Those count against {@link CAPS}. `queued` does not.
 * - **A browser task is one with `operate` of 1 or more**: it may have a browser container (S17.7), which is the
 *   expensive, shared resource the `maxBrowser` cap protects.
 * - **The brake refuses everything.** `mind stop` is a brake over the whole machine; a tick while it is on starts
 *   nothing, and says so for every task, rather than starting one and stopping it a minute later.
 * - **A guard that is not green refuses everything**, with one reason: a backend that cannot answer, a GPU with less
 *   than 4 GiB free, a disk with less than 20 GiB free, or a port someone else holds. No daily cap exists (AO-5): the
 *   caps below are of *concurrency*, and a task's own budget is what bounds it (D-154, S18.5).
 */

import type { TaskRecord } from "./store.ts";

/** The concurrency caps of S18.3, per subject. */
export const CAPS = { maxRunning: 2, maxBrowser: 1 } as const;

/** The guard's floors (S18.3): 4 GiB of VRAM and 20 GiB of disk free. */
export const MIN_VRAM_BYTES = 4 * 1024 ** 3;
export const MIN_DISK_BYTES = 20 * 1024 ** 3;

/** What a caller learned about the machine before the tick: the guard, as facts rather than as a verdict. */
export interface GuardFacts {
  /** The backend the task would use answered its own readiness probe (S18.2). */
  readonly backendReady: boolean;
  /** Free VRAM in bytes, or `null` when the machine has no GPU to ask. */
  readonly vramFreeBytes: number | null;
  /** Free bytes on the data disk, or `null` when it could not be read. */
  readonly diskFreeBytes: number | null;
  /** The tasks' port (30700–30799 block) was free when asked — `null` when nothing asked it. */
  readonly portFree: boolean | null;
}

/** Why the guard is not green, or `null` when it is. One string, so a tick's report has one reason. */
export function guardProblem(guard: GuardFacts): string | null {
  if (!guard.backendReady) return "the backend did not answer its readiness probe";
  if (guard.vramFreeBytes !== null && guard.vramFreeBytes < MIN_VRAM_BYTES) return `less than ${MIN_VRAM_BYTES / 1024 ** 3} GiB of VRAM is free`;
  if (guard.diskFreeBytes !== null && guard.diskFreeBytes < MIN_DISK_BYTES) return `less than ${MIN_DISK_BYTES / 1024 ** 3} GiB of disk is free`;
  if (guard.portFree === false) return "the tasks' port is held by something else";
  return null;
}

/** What the tick was told about the machine. */
export interface TickFacts {
  /** `mind stop` has been asked (the brake file exists). */
  readonly brake: boolean;
  /** S18.6: the owner paused the supervisor (`mind task pause`): nothing is accepted from the queue. */
  readonly paused?: boolean;
  readonly guard: GuardFacts;
}

/** One task the tick will start, or one it leaves for later, and why. */
export interface Choice {
  readonly id: string;
  readonly why: string;
}

export interface TickPlan {
  /** Tasks to start, oldest first, within the caps. */
  readonly start: readonly Choice[];
  /** Queued tasks the caps or a refusal leave for a later tick. */
  readonly skip: readonly Choice[];
  /** Runners holding a task now, and queued tasks there were — as the tick found them. */
  readonly running: number;
  readonly browserRunning: number;
  readonly queued: number;
  /** Why nothing at all was started, when the brake or the guard refused every task. */
  readonly refused: string | null;
}

/** A runner holds the task in these states (see the module note). */
export function holdsRunner(status: TaskRecord["status"]): boolean {
  return status === "planning" || status === "running" || status === "waiting" || status === "waiting-backend";
}

/** A task that may have a browser container (S17.7): `operate` 1 or 2. */
export function usesBrowser(record: Pick<TaskRecord, "operate">): boolean {
  return record.operate >= 1;
}

/**
 * Decide the tick. `records` is the subject's tasks; only `queued` ones are candidates, oldest first (as
 * `listTasks` sorts newest first, the caller may hand them in any order — this sorts).
 */
export function planTick(records: readonly TaskRecord[], facts: TickFacts, caps: { maxRunning: number; maxBrowser: number } = CAPS): TickPlan {
  const running = records.filter((record) => holdsRunner(record.status));
  const queued = records.filter((record) => record.status === "queued").sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id));
  const browserRunning = running.filter(usesBrowser).length;

  const refuse = (why: string): TickPlan => ({
    start: [],
    skip: queued.map((record) => ({ id: record.id, why })),
    running: running.length,
    browserRunning,
    queued: queued.length,
    refused: why,
  });

  if (facts.brake) return refuse("the brake is on (mind stop): nothing is started");
  // S18.6: the soft kill switch, one layer under the brake — the queue keeps its tasks, none of them starts.
  if (facts.paused === true) return refuse("the supervisor is paused (`mind task resume-all` starts it again): nothing is started");
  const guard = guardProblem(facts.guard);
  if (guard !== null) return refuse(`guard: ${guard}`);

  let slots = Math.max(0, caps.maxRunning - running.length);
  let browserSlots = Math.max(0, caps.maxBrowser - browserRunning);
  const start: Choice[] = [];
  const skip: Choice[] = [];
  for (const record of queued) {
    if (slots === 0) {
      skip.push({ id: record.id, why: `the running cap (${caps.maxRunning}) is full` });
      continue;
    }
    if (usesBrowser(record) && browserSlots === 0) {
      skip.push({ id: record.id, why: `the browser cap (${caps.maxBrowser}) is full` });
      continue;
    }
    start.push({ id: record.id, why: "oldest queued, within the caps" });
    slots -= 1;
    if (usesBrowser(record)) browserSlots -= 1;
  }
  return { start, skip, running: running.length, browserRunning, queued: queued.length, refused: null };
}
