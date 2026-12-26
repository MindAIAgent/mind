/**
 * Signed comment drafts, pinned for MindHub's intake (S20.4, D-203, D-205).
 *
 * `test/fixtures/comment-draft-v1.json`, `-job.json` and `-words.json` are exactly what `mind comment draft` signs for the
 * places and words below at the fixed instant below, with RFC 8032's test-1 key (its public key is
 * `test/fixtures/comment-draft-v1.key`, the same key as the key-proof and usage-report vectors). Ed25519 is
 * deterministic, so this test rebuilds each draft and requires the same bytes: a change to the payload, the canonical JSON
 * or the envelope cannot pass quietly — it has to change the fixture, which MindHub then sees.
 *
 * MindHub ports the files and holds its own verifier to what this one does: valid for exactly this key, market and listing
 * within ten minutes of the instant, and refused for another of them, for a changed byte, for a kind that is not a draft
 * and for a respelled number, whose signature still verifies because the canonical bytes are unchanged. The third vector
 * is there for the strings: a line break, a tab, quotes and a backslash, Thai, a character outside the Basic Multilingual
 * Plane, a line separator and `<` and `&` — what a canonicaliser written in another language gets wrong first.
 *
 * `test/fixtures/comment-body-cases-v1.json` is the other half: the words' rules as a table, which MindHub runs against its
 * own `multiLine` and this repository against `checkCommentBody`.
 *
 * To regenerate after a deliberate change: `MIND_WRITE_VECTOR=1 bun test test/identity/comment-draft-vector.test.ts`, then
 * say in the PR what changed, because MindHub's copy has to change with it.
 */

import { describe, expect, test } from "bun:test";
import { createHash, createPrivateKey } from "node:crypto";
import { join, resolve } from "node:path";
import {
  checkCommentBody,
  COMMENT_BODY_MAX,
  COMMENT_DRAFT_KIND,
  commentDraftPayload,
  digestOf,
  DRAFT_FRESH_MS,
  verifyCommentDraft,
  type DraftPlace,
} from "../../src/identity/comment-draft.ts";
import { keyProofPayload } from "../../src/identity/proof.ts";
import { canonicalBytes, signEnvelope, verifyEnvelope } from "../../src/identity/sign.ts";

const FIXTURES = join(resolve(import.meta.dir, "..", ".."), "test", "fixtures");
const KEY = join(FIXTURES, "comment-draft-v1.key");

/** RFC 8032 §7.1, TEST 1 — the seed `sign.test.ts`, `report-vector.test.ts` and `proof-vector.test.ts` pin. */
const RFC_SEED = "9d61b19deffd5a60ba844af492ec2cc44449c5697b326919703bac031cae7f60";
const RFC_PUBLIC = "11qYAYKxCrfVS_7TyWQHOg7hcvPapiMlrwIaaPcHURo";
const rfcKey = () =>
  createPrivateKey({ key: Buffer.concat([Buffer.from("302e020100300506032b657004220420", "hex"), Buffer.from(RFC_SEED, "hex")]), format: "der", type: "pkcs8" });

const MARKET = "https://market.example";
const LISTING = "ts-reviewer";
const AT = new Date("2026-11-09T12:00:00.000Z");
const NOW = AT.getTime();

interface Vector {
  readonly file: string;
  readonly place: DraftPlace;
  readonly body: string;
}

const AGENT: Vector = {
  file: "comment-draft-v1.json",
  place: { market: MARKET, listing: LISTING, on: "agent", target: "sql-helper" },
  body: "Reviewed a 400-line PR in a minute: kind and exact.",
};
const JOB: Vector = {
  file: "comment-draft-v1-job.json",
  place: { market: MARKET, listing: LISTING, on: "job", target: "0b1f6a52-3c0e-4a6b-9d4e-5f2d7c8e9a10" },
  body: "Happy to take this on: I can start with the failing migration.",
};
const WORDS: Vector = {
  file: "comment-draft-v1-words.json",
  place: { market: MARKET, listing: LISTING, on: "agent", target: "sql-helper" },
  body: 'ขอบคุณครับ — "quoted", back\\slash, 100% <b>not markup</b> & more\n\tindented after a tab\n𝄞 😀 é\u2028inside',
};
const VECTORS = [AGENT, JOB, WORDS] as const;

/** As `comment draft --json` prints it: the envelope, one compact line. */
const build = (v: Vector) => `${JSON.stringify(signEnvelope(commentDraftPayload({ ...v.place, body: v.body }, AT), rfcKey()))}\n`;
const path = (v: Vector) => join(FIXTURES, v.file);

describe("the pinned comment drafts (for MindHub's intake)", () => {
  for (const v of VECTORS) {
    test(`${v.file}: this build makes exactly the committed bytes, and they verify for exactly this key, market and listing`, async () => {
      const made = build(v);
      if (process.env["MIND_WRITE_VECTOR"] === "1") {
        await Bun.write(path(v), made);
        await Bun.write(KEY, `${RFC_PUBLIC}\n`);
      }
      const text = await Bun.file(path(v)).text();
      expect(made).toBe(text);
      const key = (await Bun.file(KEY).text()).trim();
      expect(key).toBe(RFC_PUBLIC);
      const checked = verifyCommentDraft(text, key, { market: MARKET, listing: LISTING, now: NOW });
      if (!checked.ok) throw new Error(checked.reason);
      expect(checked.payload).toEqual({ kind: COMMENT_DRAFT_KIND, v: 1, ...v.place, body: v.body, at: "2026-11-09T12:00:00.000Z" });
      expect(text.split("\n")).toHaveLength(2);
      // The payload's members in the order the command writes them; the signature is over their canonical order.
      expect(text).toContain(`"payload":{"kind":"mind.comment-draft","v":1,"market":"${MARKET}","listing":"${LISTING}","on":"${v.place.on}","target":"${v.place.target}","body":`);
      expect(text.endsWith(`,"at":"2026-11-09T12:00:00.000Z"},"signature":"${checked.envelope.signature}"}\n`)).toBe(true);
      // What MindHub calls the draft: SHA-256 of the signed bytes — the same from the text, from the payload and by hand.
      expect(checked.digest).toBe(digestOf(checked.envelope.payload));
      expect(checked.digest).toBe(createHash("sha256").update(canonicalBytes(checked.envelope.payload)).digest("hex"));
      expect(checked.digest).toMatch(/^[0-9a-f]{64}$/);
      DIGESTS.set(v.file, checked.digest);
    });
  }

  test("the digests are pinned: a change to the canonical bytes of any draft is a change here, and MindHub sees it", () => {
    expect(Object.fromEntries(DIGESTS)).toEqual(PINNED_DIGESTS);
  });

  test("any other market, listing, key or instant is refused — a draft of the words is not a key proof, and a changed byte does not verify", async () => {
    const text = await Bun.file(path(AGENT)).text();
    const refusedFor = (why: string, result: ReturnType<typeof verifyCommentDraft>) => {
      expect(result.ok, why).toBe(false);
      return result.ok ? "" : result.reason;
    };
    expect(refusedFor("market", verifyCommentDraft(text, RFC_PUBLIC, { market: "https://other.example", listing: LISTING, now: NOW }))).toContain("another market");
    expect(refusedFor("listing", verifyCommentDraft(text, RFC_PUBLIC, { market: MARKET, listing: "ts-reviewer-2", now: NOW }))).toContain("another listing");
    const stranger = signEnvelope(commentDraftPayload({ ...AGENT.place, body: AGENT.body }, AT), createPrivateKey({ key: Buffer.concat([Buffer.from("302e020100300506032b657004220420", "hex"), Buffer.alloc(32, 7)]), format: "der", type: "pkcs8" }));
    expect(refusedFor("key", verifyCommentDraft(text, stranger.publicKey, { market: MARKET, listing: LISTING, now: NOW }))).toContain("different key");
    expect(refusedFor("changed", verifyCommentDraft(text.replace("kind and exact", "kind and exacts"), RFC_PUBLIC, { market: MARKET, listing: LISTING, now: NOW }))).toContain("signature does not match");
    // Ten minutes either way is fresh, and a second past it is not.
    expect(verifyCommentDraft(text, RFC_PUBLIC, { market: MARKET, listing: LISTING, now: NOW + DRAFT_FRESH_MS }).ok).toBe(true);
    expect(verifyCommentDraft(text, RFC_PUBLIC, { market: MARKET, listing: LISTING, now: NOW - DRAFT_FRESH_MS }).ok).toBe(true);
    expect(refusedFor("stale", verifyCommentDraft(text, RFC_PUBLIC, { market: MARKET, listing: LISTING, now: NOW + DRAFT_FRESH_MS + 1 }))).toContain("sign it again");
    expect(refusedFor("early", verifyCommentDraft(text, RFC_PUBLIC, { market: MARKET, listing: LISTING, now: NOW - DRAFT_FRESH_MS - 1 }))).toContain("sign it again");
    // The signature covers the kind: a key proof signed by the same key is no draft.
    const proof = signEnvelope(keyProofPayload({ market: MARKET, listing: LISTING, nonce: "A".repeat(43) }, AT), rfcKey());
    expect(refusedFor("kind", verifyCommentDraft(JSON.stringify(proof), RFC_PUBLIC, { market: MARKET, listing: LISTING, now: NOW }))).toContain("not a comment draft");
  });

  test("a respelled number is refused although its signature still checks; whitespace and escapes are spellings of the same draft", async () => {
    const text = await Bun.file(path(AGENT)).text();
    const respelled = text.replace('"v":1,"market"', '"v":1.0,"market"');
    expect(respelled).not.toBe(text);
    expect(verifyEnvelope(JSON.parse(respelled), RFC_PUBLIC).ok).toBe(true);
    const result = verifyCommentDraft(respelled, RFC_PUBLIC, { market: MARKET, listing: LISTING, now: NOW });
    expect(result.ok).toBe(false);
    expect(result.ok ? "" : result.reason).toContain("fraction or an exponent");
    // Pretty-printed, and with a letter written as an escape: the same signed draft, and the same digest.
    const pretty = JSON.stringify(JSON.parse(text), null, 4);
    const escaped = text.replace('"body":"Reviewed', '"body":"Revi\\u0065wed');
    expect(escaped).not.toBe(text);
    const plain = verifyCommentDraft(text, RFC_PUBLIC, { market: MARKET, listing: LISTING, now: NOW });
    for (const spelled of [pretty, escaped]) {
      const again = verifyCommentDraft(spelled, RFC_PUBLIC, { market: MARKET, listing: LISTING, now: NOW });
      expect(again.ok && plain.ok && again.digest === plain.digest).toBe(true);
    }
  });
});

describe("the words' rules as a table (read by MindHub's multiLine too)", () => {
  interface Case {
    readonly name: string;
    readonly text?: string;
    readonly unit?: string;
    readonly times?: number;
    readonly prefix?: string;
    readonly suffix?: string;
    readonly ok: boolean;
    readonly body?: string;
    readonly bodyUnit?: string;
  }

  test("every case reads as the table says: the words as kept, or refused", async () => {
    const table = JSON.parse(await Bun.file(join(FIXTURES, "comment-body-cases-v1.json")).text()) as { max: number; cases: Case[] };
    expect(table.max).toBe(COMMENT_BODY_MAX);
    expect(table.cases.length).toBeGreaterThan(30);
    const seen = new Set<string>();
    for (const c of table.cases) {
      expect(seen.has(c.name), `a name is used twice: ${c.name}`).toBe(false);
      seen.add(c.name);
      const text = c.text ?? `${c.prefix ?? ""}${c.unit!.repeat(c.times!)}${c.suffix ?? ""}`;
      const expected = c.bodyUnit !== undefined ? c.bodyUnit.repeat(c.times!) : (c.body ?? text);
      const got = checkCommentBody(text);
      expect(got.ok, c.name).toBe(c.ok);
      if (c.ok) expect(got.ok ? got.body : undefined, c.name).toBe(expected);
    }
  });
});

/** Filled in by the first test, in the order the file runs them, and compared by the next. */
const DIGESTS = new Map<string, string>();
/** SHA-256 of each draft's signed bytes, pinned. */
const PINNED_DIGESTS: Record<string, string> = {
  "comment-draft-v1.json": "8a343982d8e65b7edc06ffd8cf87a71c763b845c0b1e54bd786a98707a00302e",
  "comment-draft-v1-job.json": "ae4d4a08980b0f00790fd245a4f6e23c8f94143d99aa80dbce6b393248bedbd9",
  "comment-draft-v1-words.json": "b706811936306796a5e35fc501b1bec5f3e1c98ef99ca424230aa2a7ab7c53fd",
};
