/**
 * S18.7 (AO-1, AO-3, AO-5) — the supervisor as a person, the page and the app are shown it.
 *
 * One shape for `mind task status --json` and `GET /api/state.supervisor`, so the strip on the page and the line in
 * a terminal say the same thing (the reason `src/task/view.ts` exists for a task). It is a **report**: every count
 * is derived from the task records, the pause file and the last tick's own report (`supervisor.json`), and a
 * missing one is said as missing rather than shown as zero facts.
 *
 * Two things it says that nothing else does:
 *
 * - **The supervisor is silent** when the last tick is older than {@link SILENT_AFTER_MINUTES}: a timer that was
 *   stopped, a unit that failed, a machine that slept. That is S18.7 AC2, and it is the failure nobody notices when
 *   everything else looks quiet.
 * - **What has been used, and no cap it is compared to** (AO-5): the totals are shown as they are. There is no
 *   daily cap to be near, and the report never implies one.
 *
 * The guard is the tick's own guard (S18.3), asked the same way: the backend is probed only when a queued task needs
 * this machine's model, the disk is read where the tasks live, and the GPU and port are unknown (`null`) rather than
 * bad. A status ask therefore costs one probe at most, not one per task.
 */

import { statfsSync } from "node:fs";
import { needsLocalModel, probeLocalModel, probeTargets, type BackendState } from "./backend-ready.ts";
import { formatUsd } from "../pricing/cost.ts";
import { pauseOf } from "./pause.ts";
import { shownStatus, type ShownStatus, type TaskRecord } from "./store.ts";
import { guardProblem, type GuardFacts } from "./supervisor.ts";

/** A tick older than this is a silent supervisor (S18.7 AC2; the digest's own alert line, S18.8). */
export const SILENT_AFTER_MINUTES = 5;

export interface SupervisorCounts {
  readonly running: number;
  readonly queued: number;
  readonly parked: number;
  /** A status that needs a runner with none alive behind it (S18.1). */
  readonly interrupted: number;
  /** S18.2: waiting for the backend its steps need. */
  readonly waitingBackend: number;
}

/** What the supervisor's tasks have used in all — with no cap it is compared to (AO-5). */
export interface SupervisorUsed {
  readonly turns: number;
  readonly activeMs: number;
  readonly tokens: number;
  readonly tokensUnknown: number;
  readonly usdMicros: number;
  readonly usdUnknown: number;
}

export interface SupervisorStatus {
  /** When it was asked. */
  readonly at: string;
  /** The last tick's own report of when it ran, or `null` when none has. */
  readonly tickedAt: string | null;
  /** Whole minutes since the last tick, or `null` when none has. */
  readonly silentMinutes: number | null;
  /** True when a tick should have run and has not (S18.7 AC2). Never true before the first tick is known. */
  readonly silent: boolean;
  /** S18.6: the pause, with who asked and when, or `null`. */
  readonly paused: { readonly by: string | null; readonly at: string | null } | null;
  readonly counts: SupervisorCounts;
  /** Every task of this subject, as it stands. */
  readonly tasks: number;
  readonly used: SupervisorUsed;
  /** S18.3: the guard the next tick would apply, as facts turned into one sentence (or none). */
  readonly guard: { readonly ok: boolean; readonly problem: string | null };
  /** The brake (`mind stop`), which outranks the pause. */
  readonly braked: boolean;
}

/**
 * The status, purely: records, the last tick's report, the pause, the guard's facts and a clock.
 *
 * @param stat Whether a pid is alive, as {@link shownStatus} takes it — so a task whose runner died reads
 *   `interrupted` here exactly as `task list` reads it.
 */
export function supervisorStatus(
  records: readonly TaskRecord[],
  tick: { readonly tickedAt: string } | undefined,
  pause: { readonly paused: boolean; readonly by: string | null; readonly at: string | null },
  guard: GuardFacts,
  braked: boolean,
  now: Date,
  stat?: Parameters<typeof shownStatus>[1],
): SupervisorStatus {
  const counts: Record<ShownStatus, number> = {
    queued: 0,
    planning: 0,
    running: 0,
    waiting: 0,
    "waiting-backend": 0,
    parked: 0,
    interrupted: 0,
    done: 0,
    failed: 0,
    stopped: 0,
    budget: 0,
  };
  let turns = 0;
  let activeMs = 0;
  let tokens = 0;
  let tokensUnknown = 0;
  let usdMicros = 0;
  let usdUnknown = 0;
  for (const record of records) {
    counts[shownStatus(record, stat, now.getTime())] += 1;
    turns += record.used.turns;
    activeMs += record.used.activeMs;
    tokens += record.used.tokens;
    tokensUnknown += record.used.tokensUnknown;
    usdMicros += record.used.usdMicros ?? 0;
    usdUnknown += record.used.usdUnknown ?? 0;
  }
  const at = now.getTime();
  const tickedAt = tick?.tickedAt ?? null;
  const parsed = tickedAt === null ? Number.NaN : Date.parse(tickedAt);
  const silentMinutes = Number.isFinite(parsed) ? Math.max(0, Math.floor((at - parsed) / 60_000)) : null;
  const problem = guardProblem(guard);
  return {
    at: now.toISOString(),
    tickedAt,
    silentMinutes,
    // A clock that cannot read the tick's own time is not evidence of silence; a minute in the future is not either.
    silent: silentMinutes !== null && silentMinutes >= SILENT_AFTER_MINUTES,
    paused: pause.paused ? { by: pause.by, at: pause.at } : null,
    counts: {
      running: counts.planning + counts.running + counts.waiting,
      queued: counts.queued,
      parked: counts.parked,
      interrupted: counts.interrupted,
      waitingBackend: counts["waiting-backend"],
    },
    tasks: records.length,
    used: { turns, activeMs, tokens, tokensUnknown, usdMicros, usdUnknown },
    guard: { ok: problem === null, problem },
    braked,
  };
}

/**
 * The guard's facts as a status ask can afford them: the same questions the tick asks (`bin/commands/task.ts`), with
 * the backend probed only when a queued task has nowhere to go but this machine's model.
 */
export async function guardFactsNow(
  records: readonly TaskRecord[],
  tasks: string,
  env: Readonly<Record<string, string | undefined>>,
  probe: (targets: { readonly litellm: string; readonly vllm: string | null }) => Promise<BackendState> = (targets) => probeLocalModel(targets),
): Promise<GuardFacts> {
  let backendReady = true;
  if (records.some((record) => record.status === "queued" && needsLocalModel(record))) {
    backendReady = (await probe(probeTargets(env))).ready;
  }
  let diskFreeBytes: number | null = null;
  try {
    const stats = statfsSync(tasks);
    diskFreeBytes = Number(stats.bavail) * Number(stats.bsize);
  } catch {
    diskFreeBytes = null;
  }
  return { backendReady, vramFreeBytes: null, diskFreeBytes, portFree: null };
}

/** The whole status for one subject's tasks directory — what the CLI and the page both read. */
export async function readSupervisorStatus(
  tasks: string,
  subject: { readonly records: readonly TaskRecord[] },
  deps: {
    readonly tick: { readonly tickedAt: string } | undefined;
    readonly braked: boolean;
    readonly env: Readonly<Record<string, string | undefined>>;
    readonly now: Date;
    readonly stat?: Parameters<typeof shownStatus>[1];
  },
): Promise<SupervisorStatus> {
  const [pause, guard] = await Promise.all([pauseOf(tasks), guardFactsNow(subject.records, tasks, deps.env)]);
  return supervisorStatus(subject.records, deps.tick, pause, guard, deps.braked, deps.now, deps.stat);
}

/** One line about the pause, for a strip and for `task status`. */
export function pauseLine(status: SupervisorStatus): string {
  if (status.braked) return "the brake is on (`mind stop`) — nothing runs at all";
  if (status.paused === null) return "not paused";
  const at = status.paused.at === null ? "at an unknown time" : `at ${status.paused.at}`;
  const by = status.paused.by === null ? "" : ` by ${status.paused.by}`;
  return `paused ${at}${by} — \`mind task resume-all\` starts work again`;
}

/** The supervisor's own liveness, in one line: the last tick, or the silence that replaced it. */
export function tickLine(status: SupervisorStatus): string {
  if (status.tickedAt === null) return "no tick has run yet — start one with your timer, or `mind task tick`";
  if (status.silent) {
    return `supervisor silent ${status.silentMinutes} min — the last tick was at ${status.tickedAt}; is its timer running?`;
  }
  return `last tick ${status.tickedAt} (${status.silentMinutes} min ago)`;
}

/** The lines `mind task status` prints, and what the page's strip says in words. No cap is ever named (AO-5). */
export function statusLines(subject: string, status: SupervisorStatus): string[] {
  const c = status.counts;
  const used = status.used;
  const minutes = (used.activeMs / 60_000).toFixed(1);
  const lines = [
    `supervisor  ${subject}  (${status.tasks} task(s) in all)`,
    `  ${tickLine(status)}`,
    `  pause    ${pauseLine(status)}`,
    `  tasks    running ${c.running} · queued ${c.queued} · parked ${c.parked} · interrupted ${c.interrupted} · waiting for backend ${c.waitingBackend}`,
    `  guard    ${status.guard.ok ? "ok" : `refusing: ${status.guard.problem}`}`,
    `  used     ${used.turns} turn(s) · ${minutes} min · ${used.tokens} token(s) · ${formatUsd(used.usdMicros)} — no daily cap (AO-5)`,
  ];
  if (used.tokensUnknown > 0) lines.push(`           ${used.tokensUnknown} step(s) reported no tokens, so that count is a floor`);
  if (used.usdUnknown > 0) lines.push(`           ${used.usdUnknown} step(s) had no price, so the money is a floor`);
  return lines;
}
