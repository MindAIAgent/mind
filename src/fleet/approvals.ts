/**
 * S22.11 AC3 (D-197) — the fleet page answers held actions in batches. The held actions of every bot's tasks that
 * wait for the owner are read, and identical ones — the same action, so the same digest the container computed — are
 * one row, answered with one button. Each answer in a batch is still one answer: it goes through the page's own way
 * (`answerHeld`, so every check of a single answer holds: no answer while a turn that can run commands is running,
 * the task and the step that asked must still be running, and the claim is made once), task by task.
 *
 * **What is never batched (AC5, I-6).** An action that carries a value — typing, a file, a choice, a key the agent
 * chose — is answered one at a time on its agent's page: the value is never shown, it may be personal data, and
 * personal data leaves only on a yes for that one instance. A credential is never answerable at all (D-160), and a
 * page's confirm paired with the action that opened it (D-159) is answered beside that action. Such a row shows how
 * many wait and why, and no batch button.
 *
 * Metadata only, as the rest of the fleet page: what the action is (`describeHeld`, never a value), where, how many,
 * which bots, and when the first one stops waiting.
 */

import type { Bot } from "./roster.ts";
import type { BrowserEnv } from "../browser/paths.ts";
import { answerHeld } from "../task/answer.ts";
import { describeHeld, type ActionApproval } from "../task/approvals.ts";
import { pendingApprovals } from "../task/screen.ts";
import { tasksDir } from "../task/store.ts";
import { subjectId } from "../types.ts";

/** Why a row is answered one at a time. */
export type OneAtATime = "carries-value" | "credential" | "dialog";

export interface ApprovalGroup {
  /** The held action's digest: the same for the same action, whichever task holds it. */
  readonly key: string;
  readonly description: string;
  readonly count: number;
  readonly bots: readonly string[];
  /** When the first of them stops waiting (no answer by then is a no). */
  readonly expiresAt: string;
  readonly batchable: boolean;
  readonly why: OneAtATime | null;
}

export interface FleetApprovalsIo {
  /** The held actions waiting for an answer in this bot's tasks. */
  readonly waiting: (bot: Bot) => Promise<readonly ActionApproval[]>;
  /** One answer, the way the page answers one (`answerHeld`). */
  readonly answer: (
    bot: Bot,
    task: string,
    id: string,
    verdict: "approve" | "deny",
  ) => Promise<{ readonly ok: true } | { readonly ok: false; readonly reason: string }>;
}

/**
 * The fleet's held actions as they are on this machine: each bot's waiting ones (the newest 50 tasks), and an answer
 * through `answerHeld` from the web, the way the page answers one — `env` is read each time, as the page's own is.
 */
export function liveApprovalsIo(env: () => BrowserEnv): FleetApprovalsIo {
  return {
    waiting: (bot) => pendingApprovals(env(), subjectId(bot.subject), new Date(), 50),
    answer: async (bot, task, approval, verdict) => {
      const owner = subjectId(bot.subject);
      const dir = await tasksDir(env(), owner);
      if (!dir.ok) return { ok: false, reason: dir.reason };
      const out = await answerHeld({ env: env(), tasks: dir.path, subject: owner, task, approval, verdict, by: "the owner, on the fleet page (one of a batch)", stop: false, now: new Date(), from: "web" });
      return out.ok ? { ok: true } : { ok: false, reason: out.reason };
    },
  };
}

export function whyOneAtATime(approval: ActionApproval): OneAtATime | null {
  if (!approval.approvable) return "credential";
  if (approval.carriesValue) return "carries-value";
  if (approval.follows !== null || approval.followsId !== undefined) return "dialog";
  return null;
}

interface Item {
  readonly bot: Bot;
  readonly approval: ActionApproval;
}

async function pending(bots: readonly Bot[], io: FleetApprovalsIo): Promise<Item[]> {
  const out: Item[] = [];
  for (const bot of bots) for (const approval of await io.waiting(bot)) if (approval.status === "pending") out.push({ bot, approval });
  return out;
}

function grouped(items: readonly Item[]): Map<string, Item[]> {
  const groups = new Map<string, Item[]>();
  for (const item of items) groups.set(item.approval.digest, [...(groups.get(item.approval.digest) ?? []), item]);
  return groups;
}

function viewOf(key: string, items: readonly Item[]): ApprovalGroup {
  // The same digest is the same action, so a value goes with all of them or none; a pairing with a confirm is per
  // instance, so one paired item keeps the whole row one at a time.
  const why = items.map((item) => whyOneAtATime(item.approval)).find((reason) => reason !== null) ?? null;
  return {
    key,
    description: describeHeld(items[0]!.approval),
    count: items.length,
    bots: [...new Set(items.map((item) => item.bot.id))].sort(),
    expiresAt: items.map((item) => item.approval.expiresAt).sort()[0]!,
    batchable: why === null,
    why,
  };
}

/** Every row of held actions waiting, the soonest to expire first. */
export async function fleetApprovals(bots: readonly Bot[], io: FleetApprovalsIo): Promise<readonly ApprovalGroup[]> {
  return [...grouped(await pending(bots, io))].map(([key, items]) => viewOf(key, items)).sort((a, b) => a.expiresAt.localeCompare(b.expiresAt));
}

export type BatchResult =
  | { readonly ok: true; readonly answered: number; readonly failed: readonly { readonly bot: string; readonly task: string; readonly reason: string }[]; readonly message: string }
  | { readonly ok: false; readonly status: 404 | 409; readonly message: string };

const ONE_AT_A_TIME: Record<OneAtATime, string> = {
  "carries-value": "a value the agent chose goes with it and is not shown, so each is answered on its agent's page (I-6)",
  credential: "a credential is never entered for you (D-160)",
  dialog: "a page's confirm is answered beside the action that opened it, on its agent's page",
};

/**
 * Answers every held action of one row, as read now (the page sends the row's key and nothing else, so it cannot
 * name an action that is not waiting). Each is one answer through `io.answer`; one that cannot be answered any
 * more (decided a moment before, expired, its task ended) is reported and the others still go.
 */
export async function answerGroup(bots: readonly Bot[], io: FleetApprovalsIo, key: string, verdict: "approve" | "deny"): Promise<BatchResult> {
  const items = grouped(await pending(bots, io)).get(key);
  if (items === undefined) return { ok: false, status: 404, message: "nothing with that key waits for an answer now" };
  const view = viewOf(key, items);
  if (!view.batchable) return { ok: false, status: 409, message: `not answered as a batch: ${ONE_AT_A_TIME[view.why!]}` };
  const failed: { bot: string; task: string; reason: string }[] = [];
  let answered = 0;
  for (const { bot, approval } of items) {
    const out = await io.answer(bot, approval.task, approval.id, verdict);
    if (out.ok) answered += 1;
    else failed.push({ bot: bot.id, task: approval.task, reason: out.reason });
  }
  const said = verdict === "approve" ? "approved" : "refused";
  return { ok: true, answered, failed, message: `${answered} of ${items.length} ${said}${failed.length === 0 ? "" : `; ${failed.length} could not be answered`}` };
}

export { ONE_AT_A_TIME };
