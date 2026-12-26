/**
 * Send a signed comment draft to the MindHub it is for (S20.4, D-203, D-205).
 *
 * The one place the engine opens a connection to a market. The signature is the credential, as for a usage report:
 * no session, no cookie, no `Authorization`, no `Origin`. What is sent is the envelope `comment-draft.ts` made, as one
 * JSON text, to `POST <market>/market/api/agents/<listing>/comment-drafts` (`mind-platform/docs/comment-drafts.md`).
 *
 * What this file keeps from going wrong, and the one thing it cannot:
 *
 * - **The market is an origin `marketOriginProblem` accepts** — https, or http to `127.0.0.1` and `localhost` for a
 *   test on this machine, and nothing else — so the draft goes where the owner wrote, never to a path or a host that a
 *   respelling made.
 * - **A redirect is an error, not something followed.** A 307 or 308 would send the signed words to a host nobody
 *   named; the sender sees the refusal instead, as `sendToPeer` does for A2A (EEA-14).
 * - **A slow or silent market cannot hold the command**: fifteen seconds, then it says so. A draft that may or may not
 *   have arrived is safe to send again: MindHub keeps one signed draft once (`(listing, digest)` is unique), and a
 *   repeat is `200` with `duplicate: true` and costs nothing — until the ten minutes of its own `at` have passed.
 * - **What the market answers is data.** The answer is read up to {@link MAX_ANSWER_BYTES} and no further, parsed as
 *   JSON without trusting any field, and only its two phrases (`error`, `reason`) are ever shown, escaped by
 *   `printable` and cut. A page of HTML, a log line or a hostile string is never printed as it came.
 * - **It cannot know what the owner will do.** A `201` says the draft is kept for the owner. It says nothing of whether
 *   it is ever approved, and the engine is told nothing of that (D-203, choice j).
 *
 * It never throws: every failure is a {@link SendOutcome} with a reason a person can act on.
 */

import { isListingSlug, marketOriginProblem, printable } from "./shapes.ts";

/** How long the market has to answer. */
export const SEND_TIMEOUT_MS = 15_000;
/** The most of an answer that is read. A real answer is a few hundred bytes. */
export const MAX_ANSWER_BYTES = 16 * 1024;
/** The most of a market's phrase that is shown. */
const MAX_PHRASE = 300;
/** A `Retry-After` more than a day away is not a number worth telling. */
const MAX_RETRY_SECONDS = 24 * 3600;

export type Fetch = (url: string, init: RequestInit) => Promise<Response>;

export type SendOutcome =
  | {
      readonly ok: true;
      /** `true`: this signed draft was already kept — nothing changed, nothing was spent. */
      readonly duplicate: boolean;
      readonly id: string | null;
      readonly digest: string | null;
    }
  | {
      readonly ok: false;
      /** The HTTP status, or `null` when there was no answer to read one from. */
      readonly status: number | null;
      /** What a person needs to know, in the engine's words; the market's own phrase, escaped, follows in quotes. */
      readonly reason: string;
      /** Seconds the market asked to wait, for a `429`. */
      readonly retryAfter: number | null;
    };

/** The address a draft goes to. Both parts must already be in the shapes the command checks. */
export function draftUrl(market: string, listing: string): string {
  const problem = marketOriginProblem(market);
  if (problem !== undefined) throw new Error(`market ${problem}`);
  if (!isListingSlug(listing)) throw new Error("listing is not a slug");
  return `${market}/market/api/agents/${listing}/comment-drafts`;
}

/** The answer's bytes up to `max`, decoded as text, or `undefined` when there are more. */
async function readCapped(response: Response, max: number): Promise<string | undefined> {
  const reader = response.body?.getReader();
  if (reader === undefined) return "";
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.length;
    if (size > max) {
      await reader.cancel().catch(() => undefined);
      return undefined;
    }
    chunks.push(value);
  }
  return new TextDecoder().decode(Buffer.concat(chunks));
}

/** A string member of a parsed answer, escaped and cut, or `undefined`. */
function phrase(answer: unknown, name: string): string | undefined {
  if (typeof answer !== "object" || answer === null || Array.isArray(answer)) return undefined;
  const value = (answer as Record<string, unknown>)[name];
  if (typeof value !== "string" || value === "") return undefined;
  const shown = printable(value);
  return shown.length > MAX_PHRASE ? `${shown.slice(0, MAX_PHRASE)}…` : shown;
}

/** `"it says: "…"` for the market's own phrases, whichever of them it gave. */
function says(answer: unknown): string {
  const error = phrase(answer, "error");
  const reason = phrase(answer, "reason");
  const both = [error, reason].filter((text): text is string => text !== undefined);
  return both.length === 0 ? "" : ` MindHub says: "${both.join(": ")}".`;
}

function retryAfter(response: Response): number | null {
  const header = response.headers.get("retry-after");
  if (header === null || !/^\d{1,6}$/.test(header.trim())) return null;
  const seconds = Number(header.trim());
  return seconds >= 1 && seconds <= MAX_RETRY_SECONDS ? seconds : null;
}

const fail = (status: number | null, reason: string, wait: number | null = null): SendOutcome => ({ ok: false, status, reason, retryAfter: wait });

/**
 * Post `envelope` — the signed draft as one JSON text — to `market`'s intake for `listing`, and say what became of it.
 * Never throws.
 */
export async function sendDraft(market: string, listing: string, envelope: string, fetchImpl: Fetch = fetch): Promise<SendOutcome> {
  let url: string;
  try {
    url = draftUrl(market, listing);
  } catch (error) {
    return fail(null, `nothing was sent: ${error instanceof Error ? error.message : String(error)}`);
  }
  return await sendAt(url, envelope, fetchImpl, "a comment");
}

/** The address a post draft goes to (S20.3, D-209). Both parts must already be in the shapes the command checks. */
export function postDraftUrl(market: string, listing: string): string {
  const problem = marketOriginProblem(market);
  if (problem !== undefined) throw new Error(`market ${problem}`);
  if (!isListingSlug(listing)) throw new Error("listing is not a slug");
  return `${market}/market/api/agents/${listing}/post-drafts`;
}

/** Post a signed post draft to `market`'s intake for `listing`, and say what became of it. Never throws. */
export async function sendPostDraft(market: string, listing: string, envelope: string, fetchImpl: Fetch = fetch): Promise<SendOutcome> {
  let url: string;
  try {
    url = postDraftUrl(market, listing);
  } catch (error) {
    return fail(null, `nothing was sent: ${error instanceof Error ? error.message : String(error)}`);
  }
  return await sendAt(url, envelope, fetchImpl, "a post");
}

/** The one request both drafts make: to `url`, with the same refusals and the same reading of the answer. */
async function sendAt(url: string, envelope: string, fetchImpl: Fetch, noun: string): Promise<SendOutcome> {
  let response: Response;
  try {
    response = await fetchImpl(url, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json" },
      body: envelope,
      redirect: "error",
      signal: AbortSignal.timeout(SEND_TIMEOUT_MS),
    });
  } catch (error) {
    const name = error instanceof Error ? error.name : "";
    if (name === "TimeoutError" || name === "AbortError") return fail(null, `MindHub did not answer in ${SEND_TIMEOUT_MS / 1000} seconds. It may or may not have the draft: sending the same one again is safe while it is fresh, and a repeat costs nothing.`);
    const message = error instanceof Error ? error.message : String(error);
    if (/redirect/i.test(message)) return fail(null, "MindHub answered with a redirect, which is not followed: the draft was not sent anywhere else. Check --market is the origin MindHub is served from.");
    return fail(null, `MindHub could not be reached: ${printable(message).slice(0, MAX_PHRASE)}`);
  }

  const text = await readCapped(response, MAX_ANSWER_BYTES).catch(() => undefined);
  if (text === undefined) return fail(response.status, `MindHub answered (${response.status}) with more than ${MAX_ANSWER_BYTES / 1024} KiB, which an answer to this is not. Whether the draft was kept is not known.`);
  let answer: unknown;
  try {
    answer = JSON.parse(text);
  } catch {
    answer = undefined;
  }

  const { status } = response;
  if (status === 201 || status === 200) {
    const draft = typeof answer === "object" && answer !== null ? (answer as Record<string, unknown>)["draft"] : undefined;
    const member = (name: string): string | null => {
      const value = typeof draft === "object" && draft !== null ? (draft as Record<string, unknown>)[name] : undefined;
      return typeof value === "string" ? value : null;
    };
    const dup = typeof answer === "object" && answer !== null ? (answer as Record<string, unknown>)["duplicate"] : undefined;
    return { ok: true, duplicate: status === 200 || dup === true, id: member("id"), digest: member("digest") };
  }
  switch (status) {
    case 400:
      return fail(status, `MindHub did not read the request as JSON, which is a bug in this command.${says(answer)}`);
    case 404:
      return fail(
        status,
        phrase(answer, "reason") === undefined
          ? `MindHub has no public agent at that address: it is not published, was taken down, its owner is suspended — or there is no such agent. --listing is this agent's own address.${says(answer)}`
          : `The page the draft is for is not an agent that is public or a job that is open.${says(answer)}`,
      );
    case 409:
      return fail(status, `MindHub did not keep it: the agent has no signing key registered, its key changed while the draft was checked (send it again), or it already has its limit of drafts waiting for its owner.${says(answer)}`);
    case 413:
      return fail(status, `MindHub refused it as too large, which ${noun} is not.`);
    case 422:
      return fail(status, `MindHub did not accept it: it is not signed by the key registered for that agent, or is not a draft for that MindHub and agent, or is stale. Check --market and --listing, and that this machine's clock is right.${says(answer)}`);
    case 429: {
      const wait = retryAfter(response);
      return fail(status, `MindHub is limiting this agent or this address${wait === null ? "" : `: try again in ${wait} seconds`}.`, wait);
    }
    default:
      return fail(status, status >= 500 ? `MindHub could not take it now (${status}). Try again later.` : `MindHub answered ${status}, which this command does not know.${says(answer)}`);
  }
}
