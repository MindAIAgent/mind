/**
 * When a task fails, why, whether it may run again, and where it goes (S18.3 follow-up, D-211).
 *
 * A supervisor that starts runners needs an answer for the runner that died: run it again, hand it to a person, or
 * stop trying. This file is that answer as a pure decision over **facts** — what went wrong and whether the task can
 * be safely repeated — so the policy can be tested without a backend, a clock or a disk. The caller records the
 * attempt and writes the dead letter; nothing here writes.
 *
 * ## The four kinds of failure, and what each one earns
 *
 * | kind | what it is | retry | who repairs |
 * |---|---|---|---|
 * | `transient` | the machine: a reboot, a backend that was not ready, a turn cut off mid-step | **yes**, up to {@link MAX_RETRIES} | nobody — it runs again |
 * | `config` | something a person sets: no key, a model or budget that cannot work | no, by itself | its owner, then a manual requeue |
 * | `content` | the task's own goal is refused, or a step did something the policy forbids (I-6) | never | nobody: the goal changes, not the config |
 * | `tool` | a step's action failed after it may already have changed something | only if the task is repeatable | its owner, after checking what it did |
 *
 * ## Repeatable, not merely retryable
 *
 * A task is **repeatable** when running it again cannot repeat a side effect: it has no browser (`operate` 0) or has
 * not started a step yet. A browser task that already ran a step may have clicked something, so it is never repeated
 * automatically, whatever its failure kind — the owner decides, and the dead letter says so.
 *
 * ## The cap
 *
 * `generation` is how many runners have claimed the task (`store.ts`). A retry is allowed while that number is at
 * most {@link MAX_RETRIES}, so a task that keeps dying is tried four times in all — the first run and three retries —
 * and then it is in the dead letter, with the reason, for a person. No retry counts as a step; a task's turns budget
 * is unchanged by a crash.
 */

import type { TaskRecord } from "./store.ts";

/** How many times a transient failure is retried before the task is set aside (1 first run + 3 retries). */
export const MAX_RETRIES = 3;

export type FailureKind = "transient" | "config" | "content" | "tool";

export interface FailureFacts {
  readonly kind: FailureKind;
  /** The task can be run again without repeating a side effect (see the module note). */
  readonly repeatable: boolean;
  /** How many runners have claimed it so far (`generation`). */
  readonly attempts: number;
}

export interface Diagnosis {
  /** Run it again without a person. */
  readonly retry: boolean;
  /** A person has to change something before a requeue can work: the config, or the goal. */
  readonly repair: "owner" | "none";
  /** The dead letter's reason: one line, in words an owner acts on. */
  readonly why: string;
}

/** A task with a browser that has started a step may have acted: it is not repeated automatically. */
export function isRepeatable(record: Pick<TaskRecord, "operate" | "steps">): boolean {
  return record.operate === 0 || record.steps.length === 0;
}

/** The decision for one failure: retry, set aside for the owner, or set aside for good. */
export function diagnose(facts: FailureFacts): Diagnosis {
  const tries = `after ${facts.attempts} run${facts.attempts === 1 ? "" : "s"}`;
  switch (facts.kind) {
    case "transient":
      if (!facts.repeatable) return { retry: false, repair: "owner", why: `the run failed in a way that repeats, and this task may already have acted — check what it did ${tries}` };
      if (facts.attempts > MAX_RETRIES) return { retry: false, repair: "owner", why: `still failing ${tries} (the retry cap is ${MAX_RETRIES}) — a person looks at it` };
      return { retry: true, repair: "none", why: "a transient failure: run it again" };
    case "config":
      return { retry: false, repair: "owner", why: `the task cannot run with this configuration ${tries} — fix it, then requeue` };
    case "content":
      return { retry: false, repair: "none", why: `the goal or a step was refused by policy ${tries} — a retry would refuse the same words` };
    case "tool":
      if (!facts.repeatable) return { retry: false, repair: "owner", why: `a step's action failed after the task may have acted ${tries} — check the side effects before requeueing` };
      return { retry: false, repair: "owner", why: `a step's action failed ${tries} — fix what it needs, then requeue` };
  }
}

/** The attempts a record has had: the runners that claimed it. */
export const attemptsOf = (record: Pick<TaskRecord, "generation">): number => record.generation ?? 0;
