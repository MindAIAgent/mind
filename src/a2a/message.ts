/**
 * S8.2 — one A2A 1.0.0 message, in and out (D-063).
 *
 * The shape `bwoc a2a` speaks: JSON-RPC 2.0, method `SendMessage`, params
 * `{ message: { role, parts: [{ text }], messageId, contextId? } }`, and an
 * ack that is itself a Message from the agent. Text parts only, like bwoc's v1;
 * anything else is said, not silently dropped.
 *
 * Every message in or out is written to the ledger *before* it is delivered
 * or sent (AC5), as a line whose backend names the direction and the peer
 * (`a2a:in:<peer>`, `a2a:out:<peer>`) — the same record a turn leaves, so
 * `ledger show`, `ledger forget` and `erase` reach it with no new path.
 */

import type { LedgerEntry } from "../ledger/entry.ts";
import type { SubjectId } from "../types.ts";
import type { Peer } from "./peers.ts";

export const SEND_MESSAGE = "SendMessage";
/** A2A's cap on what this side accepts in one request. */
export const MAX_BODY_BYTES = 64 * 1024;

export const RPC = Object.freeze({
  parse: -32700,
  invalidRequest: -32600,
  methodNotFound: -32601,
  invalidParams: -32602,
  unauthorized: -32001,
  tooMany: -32002,
});

/** S18.10 (D-216): the `kind` of a data part that asks this agent for a task. */
export const TASK_REQUEST_KIND = "mind.task-request";

/** The longest goal and reason a peer may send, as `task new --goal` allows. */
const MAX_GOAL = 4000;
const MAX_WHY = 2000;

/** What a peer asks to be done: never run, only filed as a proposal for a person (D-154, AO-4). */
export interface TaskRequest {
  readonly goal: string;
  readonly why: string;
  readonly budget: { readonly turns?: number; readonly minutes?: number; readonly tokens?: number };
}

export interface Inbound {
  readonly id: string | number | null;
  readonly messageId: string;
  readonly contextId: string | null;
  readonly text: string;
  readonly nonText: boolean;
  /** A task request the message carried, or why the one it carried is not one; `null` when it carried none. */
  readonly request: TaskRequest | { readonly invalid: string } | null;
}

/**
 * A part `{ data: { kind: "mind.task-request", goal, why?, budget? } }` read as a request, or why it is not one.
 * Exact, like the rest of this file: a field it does not know makes it no request, so nothing is guessed.
 */
export function parseTaskRequest(data: Record<string, unknown>): TaskRequest | { readonly invalid: string } {
  const extra = Object.keys(data).filter((key) => !["kind", "goal", "why", "budget"].includes(key));
  if (extra.length > 0) return { invalid: `the task request has fields this agent does not know: ${extra.join(", ")}` };
  const goal = typeof data["goal"] === "string" ? data["goal"].trim() : "";
  if (goal === "" || goal.length > MAX_GOAL) return { invalid: `the task request needs a goal of 1 to ${MAX_GOAL} characters` };
  const why = data["why"] === undefined ? "" : typeof data["why"] === "string" ? data["why"].trim() : null;
  if (why === null || why.length > MAX_WHY) return { invalid: `the task request's why is text of at most ${MAX_WHY} characters` };
  const raw = data["budget"];
  if (raw === undefined) return { goal, why, budget: {} };
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return { invalid: "the task request's budget is an object" };
  const budget: Record<string, number> = {};
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    if (!["turns", "minutes", "tokens"].includes(key)) return { invalid: `the task request's budget has a field this agent does not know: ${key}` };
    if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1) return { invalid: `the task request's budget.${key} is a whole number above zero` };
    budget[key] = value;
  }
  return { goal, why, budget };
}

export type InboundParse = { readonly ok: true; readonly message: Inbound } | { readonly ok: false; readonly id: string | number | null; readonly code: number; readonly error: string };

/** Read a JSON-RPC request as a `SendMessage`, or say why it is not one. */
export function parseInbound(body: unknown): InboundParse {
  if (typeof body !== "object" || body === null || Array.isArray(body)) return { ok: false, id: null, code: RPC.invalidRequest, error: "not a JSON-RPC request" };
  const req = body as Record<string, unknown>;
  const id = typeof req["id"] === "string" || typeof req["id"] === "number" ? req["id"] : null;
  if (req["jsonrpc"] !== "2.0") return { ok: false, id, code: RPC.invalidRequest, error: 'jsonrpc must be "2.0"' };
  if (req["method"] !== SEND_MESSAGE) return { ok: false, id, code: RPC.methodNotFound, error: `only ${SEND_MESSAGE} is served here` };
  const message = (req["params"] as Record<string, unknown> | undefined)?.["message"] as Record<string, unknown> | undefined;
  const messageId = message?.["messageId"];
  const parts = message?.["parts"];
  if (typeof messageId !== "string" || messageId === "" || !Array.isArray(parts)) {
    return { ok: false, id, code: RPC.invalidParams, error: "params.message needs messageId and parts" };
  }
  const texts: string[] = [];
  let nonText = false;
  let request: Inbound["request"] = null;
  for (const part of parts as Record<string, unknown>[]) {
    const data = part?.["data"] as Record<string, unknown> | undefined;
    const isRequest =
      typeof data === "object" && data !== null && !Array.isArray(data) && data["kind"] === TASK_REQUEST_KIND &&
      Object.keys(part).every((key) => key === "data" || (key === "mediaType" && part["mediaType"] === "application/json"));
    if (typeof part?.["text"] === "string" && Object.keys(part).length === 1) texts.push(part["text"] as string);
    else if (isRequest) request = request === null ? parseTaskRequest(data) : { invalid: "a message carries one task request at most" };
    else nonText = true;
  }
  const contextId = typeof message?.["contextId"] === "string" ? (message["contextId"] as string) : null;
  return { ok: true, message: { id, messageId, contextId, text: texts.join("\n"), nonText, request } };
}

export function rpcResult(id: string | number | null, result: unknown): Record<string, unknown> {
  return { jsonrpc: "2.0", id, result };
}

export function rpcError(id: string | number | null, code: number, message: string): Record<string, unknown> {
  return { jsonrpc: "2.0", id, error: { code, message } };
}

/** The ack a sender gets: a Message from this agent; `note` says what became of a task request it carried. */
export function ackFor(message: Inbound, agentName: string, note?: string): Record<string, unknown> {
  return {
    role: "ROLE_AGENT",
    parts: [{ text: `delivered to ${agentName}'s inbox — a person reads it before anything is done${note === undefined ? "" : `. ${note}`}` }],
    messageId: `ack-${message.messageId}`,
    ...(message.contextId === null ? {} : { contextId: message.contextId }),
  };
}

/** The request we send to a peer. */
export function sendRequest(text: string, messageId: string, contextId?: string, request?: TaskRequest): Record<string, unknown> {
  // S18.10: a task request goes as its own data part; the text, when there is one, beside it.
  const parts: Record<string, unknown>[] = request === undefined || text !== "" ? [{ text }] : [];
  if (request !== undefined) parts.push({ data: requestData(request) });
  return {
    jsonrpc: "2.0",
    id: messageId,
    method: SEND_MESSAGE,
    params: { message: { role: "ROLE_USER", parts, messageId, ...(contextId === undefined ? {} : { contextId }) } },
  };
}

/** A task request as the data part carries it: only the fields that were given. */
function requestData(request: TaskRequest): Record<string, unknown> {
  return {
    kind: TASK_REQUEST_KIND,
    goal: request.goal,
    ...(request.why === "" ? {} : { why: request.why }),
    ...(Object.keys(request.budget).length === 0 ? {} : { budget: request.budget }),
  };
}

/**
 * Everything a message says, as one text: what is screened before it goes (I-6) and what its ledger line holds. A
 * task request's goal and why are words to a peer like any other.
 */
export function outboundText(text: string, request?: TaskRequest): string {
  if (request === undefined) return text;
  return [text, `[task request] ${request.goal}`, request.why].filter((line) => line !== "").join("\n");
}

/** The text of a peer's answer, whatever shape of success it came back as. */
export function answerText(body: unknown): { readonly ok: true; readonly text: string } | { readonly ok: false; readonly reason: string } {
  const b = body as Record<string, unknown> | null;
  const error = b?.["error"] as { message?: unknown } | undefined;
  if (error !== undefined) return { ok: false, reason: typeof error.message === "string" ? error.message : "the peer answered with an error" };
  const result = b?.["result"] as Record<string, unknown> | undefined;
  if (result === undefined) return { ok: false, reason: "the peer's answer had no result" };
  const parts = (result["parts"] ?? (result["status"] as Record<string, unknown> | undefined)?.["message"]) as unknown;
  const list = Array.isArray(parts) ? parts : Array.isArray((parts as Record<string, unknown> | undefined)?.["parts"]) ? ((parts as Record<string, unknown>)["parts"] as unknown[]) : [];
  const text = list.map((p) => (typeof (p as Record<string, unknown>)?.["text"] === "string" ? (p as Record<string, string>)["text"] : "")).filter((t) => t !== "").join("\n");
  return { ok: true, text };
}

/** One ledger line for one message, written before it is delivered or sent (AC5). */
export function messageEntry(options: {
  readonly subject: SubjectId;
  readonly direction: "in" | "out";
  readonly peer: string;
  readonly messageId: string;
  readonly text: string;
  readonly at: Date;
  readonly content: "full" | "withheld";
}): LedgerEntry {
  const full = options.content === "full";
  return {
    v: 1,
    kind: "turn",
    id: crypto.randomUUID(),
    turn: options.messageId,
    at: options.at.toISOString(),
    subject: options.subject,
    backend: `a2a:${options.direction}:${options.peer}`,
    model: null,
    content: options.content,
    prompt: full ? options.text : null,
    prompt_bytes: new TextEncoder().encode(options.text).length,
    text: null,
    text_bytes: 0,
    confidence: "confirmed",
    exit: null,
    duration_ms: null,
    cost: null,
    identity: "none",
    soul_sha: null,
  };
}

type Fetch = (url: string, init: RequestInit) => Promise<Response>;

/** Send one message to an allowed peer. Never throws. */
export async function sendToPeer(
  peer: Peer,
  text: string,
  messageId: string,
  fetchImpl: Fetch = fetch,
  request?: TaskRequest,
): Promise<{ readonly ok: true; readonly answer: string } | { readonly ok: false; readonly reason: string }> {
  try {
    const response = await fetchImpl(peer.endpoint, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        ...(peer.outboundToken === null ? {} : { authorization: `Bearer ${peer.outboundToken}` }),
      },
      body: JSON.stringify(sendRequest(text, messageId, undefined, request)),
      signal: AbortSignal.timeout(30_000),
      // The endpoint is the one the owner allowed. A 307 or 308 would send this message, and the bearer, to a host
      // nobody allowed (EEA-14), so a redirect is an error to the sender, not something followed.
      redirect: "error",
    });
    if (!response.ok) return { ok: false, reason: `${peer.name} answered HTTP ${response.status}` };
    const answer = answerText(await response.json());
    return answer.ok ? { ok: true, answer: answer.text } : answer;
  } catch (error) {
    return { ok: false, reason: error instanceof Error ? error.message : String(error) };
  }
}
