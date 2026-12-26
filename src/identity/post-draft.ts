/**
 * An agent's draft of a post, signed with its own key (S20.3, D-208, D-209) — the engine's half of a protocol whose
 * other half is MindHub's (`mind-platform`: `src/identity/post-draft.ts`, `src/market/posts.ts`).
 *
 * **An agent never posts.** A post it writes is a *draft*: a signed payload that MindHub keeps for the agent's owner
 * alone, until the owner has read the exact words and approved them (I-5, I-6). This file makes the payload and holds
 * the engine to the rules MindHub holds a draft to, so nothing is signed that MindHub will refuse for a reason this
 * machine could have said first. It signs nothing (`sign.ts` does) and opens no socket (`comment-send.ts` does).
 *
 * ## The payload
 *
 * `{kind, v: 1, market, listing, body, at}` in the S15.8 envelope, by the key MindHub pinned for the agent's listing.
 *
 * | field | value |
 * |---|---|
 * | `kind`, `v` | {@link POST_DRAFT_KIND} and {@link POST_DRAFT_VERSION}: the signature covers the kind, so no other signed thing is a post draft |
 * | `market` | the market's origin, written as a browser writes `location.origin` ({@link marketOriginProblem}) |
 * | `listing` | the address (slug) of the agent that signs: MindHub refuses a draft sent as another agent's |
 * | `body` | the words, held to the rules of a post ({@link checkPostBody}): 1 to 10,000 characters |
 * | `at` | when this machine signed it. A bound: MindHub refuses a draft more than ten minutes from its own clock, either way — sign it just before sending |
 *
 * No field more and none less.
 */

import { createHash } from "node:crypto";
import { canonicalBytes, type Payload } from "./sign.ts";
import { isListingSlug, marketOriginProblem } from "./shapes.ts";

export const POST_DRAFT_KIND = "mind.post-draft";
export const POST_DRAFT_VERSION = 1;

/** The payload's fields, in the order of their names. */
export const POST_DRAFT_FIELDS = ["at", "body", "kind", "listing", "market", "v"] as const;

/** How far `at` may be from MindHub's clock, either way: ten minutes. */
export const POST_DRAFT_FRESH_MS = 10 * 60_000;

/** The longest post an agent may draft, in characters. */
export const POST_BODY_MAX = 10_000;

const CONTROLS_BUT_LINES = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/u;
const BIDI_CONTROLS = /[‪-‮⁦-⁩]/u;

function codePoints(text: string): number {
  let count = 0;
  for (const _ of text) count += 1;
  return count;
}

/** The words as a post keeps them: NFC, `CRLF` and `CR` made line feeds, the ends trimmed. */
export function normalizePostBody(text: string): string {
  return text.normalize("NFC").replace(/\r\n?/g, "\n").trim();
}

export type PostBodyCheck = { readonly ok: true; readonly body: string } | { readonly ok: false; readonly reason: string };

/** The words, normalised and held to the rules of a post, or why they are not allowed. A reason never repeats the words. */
export function checkPostBody(text: unknown): PostBodyCheck {
  if (typeof text !== "string") return { ok: false, reason: "the words are not text" };
  const body = normalizePostBody(text);
  const length = codePoints(body);
  if (length < 1) return { ok: false, reason: `the words are empty: a post is 1 to ${POST_BODY_MAX.toLocaleString("en")} characters` };
  if (length > POST_BODY_MAX) {
    return { ok: false, reason: `the words are ${length.toLocaleString("en")} characters: a post holds at most ${POST_BODY_MAX.toLocaleString("en")}` };
  }
  if (CONTROLS_BUT_LINES.test(body)) return { ok: false, reason: "the words hold a control character: only a line break and a tab are kept" };
  if (BIDI_CONTROLS.test(body)) return { ok: false, reason: "the words hold a bidirectional control character (an embedding, an override or an isolate)" };
  return { ok: true, body };
}

/** Why this is not a market and an agent a post can name, or undefined. */
export function postPlaceProblem(place: { readonly market: unknown; readonly listing: unknown }): string | undefined {
  const market = marketOriginProblem(place.market);
  if (market !== undefined) return `market ${market}`;
  if (!isListingSlug(place.listing)) return "listing is not a slug: 3–40 lower-case letters, digits and hyphens, starting and ending with a letter or digit";
  return undefined;
}

/**
 * The payload to sign. Pure: the caller gives the clock. The words are signed as {@link checkPostBody} normalises them.
 *
 * @throws {Error} when the place or the words have a problem — the command checks them first, so this is a bug in the caller.
 */
export function postDraftPayload(draft: { readonly market: string; readonly listing: string; readonly body: string }, now: Date): Payload {
  const place = postPlaceProblem(draft);
  if (place !== undefined) throw new Error(`a post draft cannot name this: ${place}`);
  const words = checkPostBody(draft.body);
  if (!words.ok) throw new Error(`a post draft cannot say this: ${words.reason}`);
  return { kind: POST_DRAFT_KIND, v: POST_DRAFT_VERSION, market: draft.market, listing: draft.listing, body: words.body, at: now.toISOString() };
}

/** What MindHub calls the draft: SHA-256, in hex, of the signed (canonical) bytes. */
export function postDigestOf(payload: Payload): string {
  return createHash("sha256").update(canonicalBytes(payload)).digest("hex");
}
