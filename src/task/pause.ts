/**
 * S18.6 (AO-5) — the soft kill switch: the supervisor's own pause.
 *
 * `mind stop` is a brake over the whole machine: it ends the turns a task could be in. A pause is narrower and
 * gentler, and that is its whole point: **a step that is running finishes**, and nothing new starts after it —
 * no next step of that task, no queued task accepted, no runner started by a tick, and none by `task new`,
 * `task run` or `task resume` (a person who wants one task while paused says `mind task resume-all` first).
 *
 * The fact is **the existence of a file** in the subject's tasks directory, like the brake's, and for the brake's
 * reason: a pause that can be malformed is a pause with a failure mode. `stat` succeeds or it does not. What the
 * file holds — who asked, when — is read for the sentence a person is shown, and a file with nothing readable in
 * it still pauses.
 *
 * Per subject, not per machine: one agent's tasks are its own (I-3), and `personal/tasks/` is where `erase` looks.
 * A task the pause sets aside is `parked` with {@link PAUSE_PARK_REASON}, so `resume-all` knows which ones it was
 * that paused, and a person can see why in `task show`.
 */

import { chmod, mkdir, readFile, unlink } from "node:fs/promises";
import { join } from "node:path";
import { STATE_DIR_MODE } from "../state.ts";
import { replaceFile, type TaskRecord } from "./store.ts";

/** The file that makes the pause so: existence is the fact. */
export const PAUSE_FILE = "paused.json";
export const PAUSE_SCHEMA = "mind/task-pause@1";

/** Why a task parked by the pause says it was parked: `resume-all` finds its own by this sentence. */
export const PAUSE_PARK_REASON = "its owner paused the supervisor — nothing new starts until `mind task resume-all`";

/** Who asked for the pause and when, as far as the file says. */
export interface PauseState {
  readonly by: string | null;
  readonly at: string | null;
}

/** The pause as this tasks directory has it: the file exists, and what it says if it says anything. */
export async function pauseOf(tasks: string): Promise<{ readonly paused: boolean; readonly by: string | null; readonly at: string | null }> {
  let text: string;
  try {
    text = await readFile(join(tasks, PAUSE_FILE), "utf8");
  } catch {
    return { paused: false, by: null, at: null };
  }
  try {
    const value = JSON.parse(text) as Record<string, unknown>;
    return {
      paused: true,
      by: typeof value["by"] === "string" && value["by"] !== "" ? value["by"] : null,
      at: typeof value["at"] === "string" && value["at"] !== "" ? value["at"] : null,
    };
  } catch {
    // Unreadable contents still pause: the existence is the fact (see the module note).
    return { paused: true, by: null, at: null };
  }
}

/** Ask for the pause. Idempotent: asking twice is still one pause, and the file keeps the first ask's author. */
export async function requestPause(tasks: string, by: string, at: Date): Promise<PauseState> {
  const already = await pauseOf(tasks);
  if (already.paused) return { by: already.by, at: already.at };
  // A subject with no task yet has no tasks directory, and the pause is still a thing a person may ask for.
  await mkdir(tasks, { recursive: true, mode: STATE_DIR_MODE });
  await chmod(tasks, STATE_DIR_MODE);
  await replaceFile(join(tasks, PAUSE_FILE), `${JSON.stringify({ schema: PAUSE_SCHEMA, by, at: at.toISOString() }, null, 2)}\n`);
  return { by, at: at.toISOString() };
}

/** Release the pause. A release with nothing paused is not an error — it is already what was asked. */
export async function clearPause(tasks: string): Promise<boolean> {
  const had = (await pauseOf(tasks)).paused;
  try {
    await unlink(join(tasks, PAUSE_FILE));
  } catch (cause) {
    if ((cause as NodeJS.ErrnoException).code !== "ENOENT") throw cause;
  }
  return had;
}

/** Was this task set aside by the pause — the ones `resume-all` carries on? */
export function parkedByPause(record: TaskRecord): boolean {
  return record.status === "parked" && record.reason === PAUSE_PARK_REASON;
}
