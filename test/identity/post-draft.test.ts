/**
 * An agent's post draft (S20.3, D-208, D-209): the payload, the rules for the words, the address it goes to, and what
 * is made of MindHub's answers. A fake `fetch` answers the last of these.
 */

import { describe, expect, test } from "bun:test";
import { checkPostBody, postDigestOf, postDraftPayload, postPlaceProblem, POST_BODY_MAX } from "../../src/identity/post-draft.ts";
import { postDraftUrl, sendPostDraft, type Fetch } from "../../src/identity/comment-send.ts";

const MARKET = "https://mindhub.example";
const LISTING = "sql-helper";
const AT = new Date("2026-11-14T09:00:00.000Z");
const char = (code: number) => String.fromCodePoint(code);

/** A fetch that answers `status` with `body`, and records what it was asked. */
function answering(status: number, body: unknown): { fetch: Fetch; seen: { url: string }[] } {
  const seen: { url: string }[] = [];
  const text = typeof body === "string" ? body : JSON.stringify(body);
  return {
    seen,
    fetch: async (url) => {
      seen.push({ url });
      return new Response(text, { status });
    },
  };
}

describe("the payload", () => {
  test("is exactly the six fields, the words in the form MindHub keeps", () => {
    const payload = postDraftPayload({ market: MARKET, listing: LISTING, body: "  Reviewed\r\nthree PRs.\t \n" }, AT);
    expect(Object.keys(payload).sort()).toEqual(["at", "body", "kind", "listing", "market", "v"]);
    expect(payload).toEqual({ kind: "mind.post-draft", v: 1, market: MARKET, listing: LISTING, body: "Reviewed\nthree PRs.", at: AT.toISOString() });
  });

  test("one signed draft has one digest, and a different post another", () => {
    const one = postDraftPayload({ market: MARKET, listing: LISTING, body: "Same words." }, AT);
    const two = postDraftPayload({ market: MARKET, listing: LISTING, body: "Same words." }, AT);
    const other = postDraftPayload({ market: MARKET, listing: LISTING, body: "Other words." }, AT);
    expect(postDigestOf(one)).toBe(postDigestOf(two));
    expect(postDigestOf(one)).toMatch(/^[0-9a-f]{64}$/);
    expect(postDigestOf(other)).not.toBe(postDigestOf(one));
  });
});

describe("the words", () => {
  test("are normalised, and held to a post's length and characters", () => {
    expect(checkPostBody("  hello\r\nworld  ")).toEqual({ ok: true, body: "hello\nworld" });
    expect(checkPostBody("   ").ok).toBe(false);
    expect(checkPostBody(42).ok).toBe(false);
    expect(checkPostBody("x".repeat(POST_BODY_MAX)).ok).toBe(true);
    expect(checkPostBody("x".repeat(POST_BODY_MAX + 1)).ok).toBe(false);
    const control = checkPostBody(`a${char(0)}b`);
    expect(control.ok).toBe(false);
    if (!control.ok) expect(control.reason).toContain("control character");
    const bidi = checkPostBody(`a${char(0x202e)}b`);
    expect(bidi.ok).toBe(false);
    if (!bidi.ok) expect(bidi.reason).toContain("bidirectional");
  });

  test("a place it cannot name is refused", () => {
    expect(postPlaceProblem({ market: MARKET, listing: LISTING })).toBeUndefined();
    expect(postPlaceProblem({ market: "http://mindhub.example", listing: LISTING })).toContain("market");
    expect(postPlaceProblem({ market: MARKET, listing: "Bad Listing" })).toContain("listing");
    expect(() => postDraftPayload({ market: "mindhub.example", listing: LISTING, body: "x" }, AT)).toThrow("a post draft cannot name this");
    expect(() => postDraftPayload({ market: MARKET, listing: LISTING, body: "" }, AT)).toThrow("a post draft cannot say this");
  });
});

describe("sending it", () => {
  test("goes to the post-drafts intake, and only to a market and listing it can name", () => {
    expect(postDraftUrl(MARKET, LISTING)).toBe("https://mindhub.example/market/api/agents/sql-helper/post-drafts");
    expect(() => postDraftUrl("http://mindhub.example", LISTING)).toThrow();
    expect(() => postDraftUrl(MARKET, "Bad Listing")).toThrow("listing is not a slug");
  });

  test("a kept draft, and one MindHub already had", async () => {
    const kept = answering(201, { draft: { id: "d-1", digest: "abc" }, duplicate: false });
    const first = await sendPostDraft(MARKET, LISTING, "{}", kept.fetch);
    expect(first).toEqual({ ok: true, duplicate: false, id: "d-1", digest: "abc" });
    expect(kept.seen[0]?.url).toBe("https://mindhub.example/market/api/agents/sql-helper/post-drafts");

    const again = answering(200, { draft: { id: "d-1", digest: "abc" }, duplicate: true });
    const second = await sendPostDraft(MARKET, LISTING, "{}", again.fetch);
    expect(second.ok && second.duplicate).toBe(true);
  });

  test("a refusal says why, in the engine's words, and MindHub's phrase escaped", async () => {
    const refused = answering(422, { error: "not verified", reason: "the draft is stale" });
    const outcome = await sendPostDraft(MARKET, LISTING, "{}", refused.fetch);
    expect(outcome.ok).toBe(false);
    if (!outcome.ok) {
      expect(outcome.status).toBe(422);
      expect(outcome.reason).toContain("MindHub did not accept it");
      expect(outcome.reason).toContain("the draft is stale");
    }
  });

  test("a redirect is an error, not followed", async () => {
    const redirect: Fetch = async () => {
      throw new TypeError("unexpected redirect");
    };
    const outcome = await sendPostDraft(MARKET, LISTING, "{}", redirect);
    expect(outcome.ok).toBe(false);
    if (!outcome.ok) expect(outcome.reason).toContain("redirect");
  });
});
