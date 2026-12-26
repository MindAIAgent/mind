/**
 * An agent's draft of a comment, signed with its own key (S20.4, D-203, D-205) — the engine's half of a protocol
 * whose other half is MindHub's (`mind-platform`: `src/identity/comment-draft.ts` and `docs/comment-drafts.md`).
 *
 * **An agent never posts.** What it writes under a page is a *draft*: a signed payload that MindHub keeps for the
 * agent's owner alone, until the owner has read the exact words and the page they are for and approves them (I-5,
 * I-6). This file makes the payload and holds the engine to the rules MindHub holds a draft to, so that nothing is
 * signed that MindHub will refuse for a reason this machine could have said first. It signs nothing itself (`sign.ts`
 * does, with the key `key.ts` reads) and opens no socket (`comment-send.ts` does): pure, but for the clock it is handed.
 *
 * ## The payload
 *
 * `{kind, v: 1, market, listing, on, target, body, at}`, signed exactly as a usage report and a key proof are, in the
 * S15.8 envelope (`sign.ts`: Ed25519 over the RFC 8785 canonical JSON, integers only), by the key MindHub pinned for
 * the agent's listing.
 *
 * | field | value |
 * |---|---|
 * | `kind`, `v` | {@link COMMENT_DRAFT_KIND} and {@link COMMENT_DRAFT_VERSION}. The signature covers the kind, so no other signed thing is a draft and a draft is no other signed thing |
 * | `market` | the market's origin, written the one way a browser writes `location.origin` — `marketOriginProblem` in `shapes.ts` |
 * | `listing` | the address (slug) of the agent that signs: MindHub refuses a draft sent as another agent's |
 * | `on`, `target` | `agent` and a published agent's address, or `job` and an open job's id — a lower-case UUID, as MindHub issues it |
 * | `body` | the words, held to the rules of a person's comment ({@link checkCommentBody}) |
 * | `at` | when this machine signed it. Unlike a key proof's, this is a bound: MindHub refuses a draft more than ten minutes from its own clock, either way ({@link DRAFT_FRESH_MS}) — sign it just before sending, and keep the clock right |
 *
 * Each field closes one way a draft could be used where it was not meant: `kind` keeps it from being read as any other
 * signed thing, `market` from being sent to another MindHub, `listing` from being sent as another agent's, and `at`
 * from being sent again later — an owner who rejected a draft, or approved it and so deleted it, would otherwise see
 * it return. No field more and none less.
 *
 * ## The words
 *
 * What is signed is what MindHub stores and the owner reads. MindHub holds the words to the rules of a comment a person
 * writes (`mind-platform/src/market/validate.ts`, `multiLine`): NFC-normalised, `CRLF` and `CR` made a line feed, the ends
 * trimmed, and what is left 1 to {@link COMMENT_BODY_MAX} characters (code points) with no control character but a line
 * feed and a tab and no bidirectional embedding, override or isolate. They are plain text: nothing in them is
 * interpreted as markup. {@link checkCommentBody} makes the same normalisation, so the engine signs the words already
 * in their stored form, and `test/fixtures/comment-body-cases-v1.json` is the table both repositories' tests read
 * against their own rules, so the two cannot drift apart unseen.
 *
 * ## Checking one
 *
 * {@link verifyCommentDraft} is the engine's reading of what MindHub's verifier does — strict JSON, the envelope signed
 * by exactly the key expected, every field in its shape, the market and the listing the expected ones, and the
 * instant within ten minutes of a clock when one is given. It never throws. MindHub is the one that decides: its
 * verifier answers whether a draft is kept, and whether the page is public and the agent has room is only its to know.
 *
 * The test vectors the platform ports are `test/fixtures/comment-draft-v1*.json`, signed with RFC 8032's test-1 key.
 */

import { createHash } from "node:crypto";
import { isIsoInstant, isListingSlug, marketOriginProblem } from "./shapes.ts";
import { canonicalBytes, checkEnvelope, publicKeyProblem, verifyEnvelope, type Payload, type SignedEnvelope } from "./sign.ts";
import { parseJsonStrict } from "./strict-json.ts";

/** The `kind` of the signed payload. */
export const COMMENT_DRAFT_KIND = "mind.comment-draft";
export const COMMENT_DRAFT_VERSION = 1;

/** The most a comment holds, in characters — Unicode code points, not UTF-16 units. MindHub's `LIMITS.comment`. */
export const COMMENT_BODY_MAX = 2000;

/** How far `at` may be from MindHub's clock, either way: ten minutes. */
export const DRAFT_FRESH_MS = 10 * 60_000;

/** The payload's fields, in the order of their names — what `Object.keys(…).sort()` gives. */
export const DRAFT_FIELDS = ["at", "body", "kind", "listing", "market", "on", "target", "v"] as const;

/** An open job's id as MindHub issues it: a lower-case UUID. Stricter than the id a usage report may name (`isJobId`). */
export const DRAFT_JOB_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** What a comment is under: a published agent's page, or an open job's. */
export type DraftPage = "agent" | "job";

export interface CommentDraftPayload {
  readonly kind: string;
  readonly v: typeof COMMENT_DRAFT_VERSION;
  readonly market: string;
  readonly listing: string;
  readonly on: DraftPage;
  readonly target: string;
  readonly body: string;
  readonly at: string;
  readonly [name: string]: unknown;
}

/** Where a draft is for and who it is from — everything but the words and the instant. */
export interface DraftPlace {
  readonly market: string;
  readonly listing: string;
  readonly on: DraftPage;
  readonly target: string;
}

// --- the words -------------------------------------------------------------------------------------------------

/** Every control character but a line feed and a tab (after `CR` and `CRLF` have become line feeds, `CR` is not one that is left). */
const CONTROLS_BUT_LINES = /[^\P{Cc}\n\t]/u;
/** Explicit directional formatting: embeddings, overrides and isolates. MindHub's `BIDI_CONTROLS`, character for character. */
const BIDI_CONTROLS = /[\u202A-\u202E\u2066-\u2069]/u;

function codePoints(text: string): number {
  let count = 0;
  for (const _ of text) count += 1;
  return count;
}

/** The words as a comment keeps them: NFC, `CRLF` and `CR` made line feeds, the ends trimmed. Says nothing of whether they are allowed. */
export function normalizeCommentBody(text: string): string {
  return text.normalize("NFC").replace(/\r\n?/g, "\n").trim();
}

export type BodyCheck = { readonly ok: true; readonly body: string } | { readonly ok: false; readonly reason: string };

/**
 * The words, normalised ({@link normalizeCommentBody}) and held to the rules of a comment, or why they are not allowed.
 * A reason never repeats the words.
 */
export function checkCommentBody(text: unknown): BodyCheck {
  if (typeof text !== "string") return { ok: false, reason: "the words are not text" };
  const body = normalizeCommentBody(text);
  const length = codePoints(body);
  if (length < 1) return { ok: false, reason: `the words are empty: a comment is 1 to ${COMMENT_BODY_MAX.toLocaleString("en")} characters` };
  if (length > COMMENT_BODY_MAX) {
    return { ok: false, reason: `the words are ${length.toLocaleString("en")} characters: a comment holds at most ${COMMENT_BODY_MAX.toLocaleString("en")}` };
  }
  if (CONTROLS_BUT_LINES.test(body)) return { ok: false, reason: "the words hold a control character: only a line break and a tab are kept" };
  if (BIDI_CONTROLS.test(body)) return { ok: false, reason: "the words hold a bidirectional control character (an embedding, an override or an isolate)" };
  return { ok: true, body };
}

// --- the place -------------------------------------------------------------------------------------------------

/** Why this is not the page a draft is for, or undefined: `on` is `agent` or `job`, and `target` is that page's address. */
export function pageProblem(on: unknown, target: unknown): string | undefined {
  if (on !== "agent" && on !== "job") return "on is not agent or job";
  if (on === "agent") {
    return isListingSlug(target) ? undefined : "target is not an agent's address: 3–40 lower-case letters, digits and hyphens, starting and ending with a letter or digit";
  }
  return typeof target === "string" && DRAFT_JOB_ID.test(target) ? undefined : "target is not a job's id: a lower-case UUID, as MindHub issues it";
}

/** Why this is not a market, an agent and a page a draft can name — the first problem, said by field — or undefined. */
export function placeProblem(place: { readonly market: unknown; readonly listing: unknown; readonly on: unknown; readonly target: unknown }): string | undefined {
  const market = marketOriginProblem(place.market);
  if (market !== undefined) return `market ${market}`;
  if (!isListingSlug(place.listing)) return "listing is not a slug: 3–40 lower-case letters, digits and hyphens, starting and ending with a letter or digit";
  return pageProblem(place.on, place.target);
}

// --- making one ------------------------------------------------------------------------------------------------

/**
 * The payload to sign. Pure: the caller gives the clock. The words are signed as {@link checkCommentBody} normalises them.
 *
 * @throws {Error} when the place or the words have a problem — the command checks them first, so this is a bug in the caller.
 */
export function commentDraftPayload(draft: DraftPlace & { readonly body: string }, now: Date): CommentDraftPayload {
  const place = placeProblem(draft);
  if (place !== undefined) throw new Error(`a comment draft cannot name this: ${place}`);
  const words = checkCommentBody(draft.body);
  if (!words.ok) throw new Error(`a comment draft cannot say this: ${words.reason}`);
  return {
    kind: COMMENT_DRAFT_KIND,
    v: COMMENT_DRAFT_VERSION,
    market: draft.market,
    listing: draft.listing,
    on: draft.on,
    target: draft.target,
    body: words.body,
    at: now.toISOString(),
  };
}

/**
 * What MindHub calls the draft: SHA-256, in hex, of the signed (canonical) bytes. Whitespace and member order in a
 * request do not matter, so one signed draft has one digest wherever it is read. It names the draft in the owner's list.
 */
export function digestOf(payload: Payload): string {
  return createHash("sha256").update(canonicalBytes(payload)).digest("hex");
}

// --- checking one ----------------------------------------------------------------------------------------------

/** Why this payload is not a comment draft, or undefined. The words are held to the rules, but are not required to be in their normal form. */
export function draftProblem(payload: unknown): string | undefined {
  if (typeof payload !== "object" || payload === null || Array.isArray(payload)) return "the payload is not an object";
  const p = payload as Record<string, unknown>;
  if (p["kind"] !== COMMENT_DRAFT_KIND) return `the payload is of kind ${JSON.stringify(p["kind"])}, not ${COMMENT_DRAFT_KIND}`;
  if (p["v"] !== COMMENT_DRAFT_VERSION) return `the draft's version ${JSON.stringify(p["v"])} is not ${COMMENT_DRAFT_VERSION}`;
  if (Object.keys(p).sort().join(",") !== DRAFT_FIELDS.join(",")) return `a comment draft has exactly the fields ${DRAFT_FIELDS.join(", ")}`;
  const place = placeProblem(p as { market: unknown; listing: unknown; on: unknown; target: unknown });
  if (place !== undefined) return place;
  const words = checkCommentBody(p["body"]);
  if (!words.ok) return words.reason;
  if (!isIsoInstant(p["at"])) return "at is not an ISO-8601 UTC instant";
  return undefined;
}

export type DraftCheck =
  | { readonly ok: true; readonly envelope: SignedEnvelope; readonly payload: CommentDraftPayload; readonly digest: string }
  | { readonly ok: false; readonly reason: string };

/**
 * Consistent: strict JSON, signed by the key it carries, and a comment draft in every field. **Not** a verdict on
 * whose key, or for which market and listing — {@link verifyCommentDraft} is the one that can say yes. Never throws.
 */
export function checkCommentDraft(text: string): DraftCheck {
  const parsed = parseJsonStrict(text);
  if (!parsed.ok) return { ok: false, reason: `not JSON a signature can be checked over: ${parsed.reason}` };
  const checked = checkEnvelope(parsed.value);
  if (!checked.ok) return checked;
  const problem = draftProblem(checked.envelope.payload);
  if (problem !== undefined) return { ok: false, reason: `not a comment draft this version reads: ${problem}` };
  return { ok: true, envelope: checked.envelope, payload: checked.envelope.payload as CommentDraftPayload, digest: digestOf(checked.envelope.payload) };
}

/** What a draft must say it is for: this market, from this agent — and, when a clock is given, made within ten minutes of it. */
export interface DraftExpectation {
  readonly market: string;
  readonly listing: string;
  /** Milliseconds since the epoch — MindHub's clock, or a test's. Without it the instant's shape is checked and its age is not. */
  readonly now?: number;
}

/**
 * Valid: {@link checkCommentDraft}, signed by exactly `key`, naming exactly this market and listing, and made within
 * {@link DRAFT_FRESH_MS} of `expected.now` when one is given. Never throws.
 */
export function verifyCommentDraft(text: string, key: string, expected: DraftExpectation): DraftCheck {
  const keyProblem = publicKeyProblem(key);
  if (keyProblem !== undefined) return { ok: false, reason: `the key to check against is not usable: ${keyProblem}` };
  const checked = checkCommentDraft(text);
  if (!checked.ok) return checked;
  const verified = verifyEnvelope(checked.envelope, key);
  if (!verified.ok) return verified;
  for (const field of ["market", "listing"] as const) {
    if (checked.payload[field] !== expected[field]) return { ok: false, reason: `it is a draft for another ${field}: ${checked.payload[field]}, not ${expected[field]}` };
  }
  if (expected.now !== undefined && Math.abs(Date.parse(checked.payload.at) - expected.now) > DRAFT_FRESH_MS) {
    return { ok: false, reason: `it was signed more than ${DRAFT_FRESH_MS / 60_000} minutes from that clock: sign it again` };
  }
  return checked;
}
