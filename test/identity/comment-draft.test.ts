/**
 * An agent's comment draft, as the engine makes and checks it (S20.4, D-203, D-205): the words' rules, the page it is
 * for, the payload, and the engine's reading of what MindHub's verifier does. The bytes MindHub also pins are
 * `comment-draft-vector.test.ts`; this is the logic around them.
 *
 * Characters that are invisible or are controls are written with `String.fromCodePoint` and never as a literal, so a
 * reader of this file sees what is being tested.
 */

import { describe, expect, test } from "bun:test";
import { createHash, createPrivateKey, generateKeyPairSync, type KeyObject } from "node:crypto";
import {
  checkCommentBody,
  checkCommentDraft,
  COMMENT_BODY_MAX,
  COMMENT_DRAFT_KIND,
  COMMENT_DRAFT_VERSION,
  commentDraftPayload,
  digestOf,
  draftProblem,
  DRAFT_FIELDS,
  DRAFT_FRESH_MS,
  DRAFT_JOB_ID,
  normalizeCommentBody,
  pageProblem,
  placeProblem,
  verifyCommentDraft,
} from "../../src/identity/comment-draft.ts";
import { keyProofPayload, verifyKeyProof } from "../../src/identity/proof.ts";
import { canonicalBytes, signEnvelope, verifyEnvelope } from "../../src/identity/sign.ts";
import { verifyUsageReport } from "../../src/identity/report.ts";

const RFC_SEED = "9d61b19deffd5a60ba844af492ec2cc44449c5697b326919703bac031cae7f60";
const RFC_PUBLIC = "11qYAYKxCrfVS_7TyWQHOg7hcvPapiMlrwIaaPcHURo";
const rfcKey = (): KeyObject =>
  createPrivateKey({ key: Buffer.concat([Buffer.from("302e020100300506032b657004220420", "hex"), Buffer.from(RFC_SEED, "hex")]), format: "der", type: "pkcs8" });

const MARKET = "https://mindhub.example";
const LISTING = "sql-helper";
const JOB = "0b1f6a52-3c0e-4a6b-9d4e-5f2d7c8e9a10";
const AT = new Date("2026-11-09T12:00:00.000Z");
const NOW = AT.getTime();
const HERE = { market: MARKET, listing: LISTING, now: NOW };
const char = (code: number) => String.fromCodePoint(code);
const PLACE = { market: MARKET, listing: LISTING, on: "agent", target: "other-agent" } as const;
const draft = (overrides: Record<string, unknown> = {}) => ({ ...commentDraftPayload({ ...PLACE, body: "Kind and exact." }, AT), ...overrides });
const signed = (payload: Record<string, unknown> = draft(), key: KeyObject = rfcKey()) => JSON.stringify(signEnvelope(payload as never, key));
const refused = (verdict: ReturnType<typeof verifyCommentDraft>): string => {
  expect(verdict.ok).toBe(false);
  return verdict.ok ? "" : verdict.reason;
};

describe("the words of a comment", () => {
  test("are NFC-normalised, with CRLF and CR made line feeds and the ends trimmed", () => {
    expect(normalizeCommentBody(`  a${char(0x65)}${char(0x301)}\r\nb\rc \n`)).toBe("aé\nb\nc");
    expect(normalizeCommentBody("\t\n  ")).toBe("");
    // Normalising is idempotent: what is signed is already what is stored.
    const once = normalizeCommentBody(`x${char(0x65)}${char(0x301)}\r\ny `);
    expect(normalizeCommentBody(once)).toBe(once);
  });

  test("are 1 to 2,000 characters, counted as Unicode code points after normalising", () => {
    expect(checkCommentBody("x")).toEqual({ ok: true, body: "x" });
    expect(checkCommentBody("a".repeat(COMMENT_BODY_MAX)).ok).toBe(true);
    const long = checkCommentBody("a".repeat(COMMENT_BODY_MAX + 1));
    expect(long).toEqual({ ok: false, reason: "the words are 2,001 characters: a comment holds at most 2,000" });
    // An emoji is one character, though two UTF-16 units and four bytes.
    expect(checkCommentBody(char(0x1f600).repeat(COMMENT_BODY_MAX)).ok).toBe(true);
    expect(checkCommentBody(char(0x1f600).repeat(COMMENT_BODY_MAX + 1)).ok).toBe(false);
    // Blanks around them do not count; blanks alone are nothing.
    expect(checkCommentBody(` \n${"a".repeat(COMMENT_BODY_MAX)}\t `).ok).toBe(true);
    expect(checkCommentBody(" \n\t ")).toEqual({ ok: false, reason: "the words are empty: a comment is 1 to 2,000 characters" });
    expect(checkCommentBody("")).toMatchObject({ ok: false });
  });

  test("hold no control character but a line break and a tab, and no bidirectional embedding, override or isolate", () => {
    expect(checkCommentBody("a\tb\nc").ok).toBe(true);
    for (const code of [0x00, 0x07, 0x08, 0x0b, 0x0c, 0x1b, 0x7f, 0x85, 0x9f]) {
      const result = checkCommentBody(`a${char(code)}b`);
      expect(result, `U+${code.toString(16)}`).toEqual({ ok: false, reason: "the words hold a control character: only a line break and a tab are kept" });
    }
    for (const code of [0x202a, 0x202b, 0x202c, 0x202d, 0x202e, 0x2066, 0x2067, 0x2068, 0x2069]) {
      const result = checkCommentBody(`a${char(code)}b`);
      expect(result, `U+${code.toString(16)}`).toEqual({ ok: false, reason: "the words hold a bidirectional control character (an embedding, an override or an isolate)" });
    }
    // The marks that only say which way a letter runs are not those controls.
    expect(checkCommentBody(`a${char(0x200e)}b${char(0x200f)}c${char(0x61c)}d`).ok).toBe(true);
    // A control that is also a blank is trimmed at the ends, before any is looked for — as MindHub does.
    expect(checkCommentBody(`${char(0x0b)}hello${char(0x0c)}`)).toEqual({ ok: true, body: "hello" });
  });

  test("are text, and a refusal never repeats them", () => {
    for (const notText of [undefined, null, 5, true, ["x"], { body: "x" }]) expect(checkCommentBody(notText)).toEqual({ ok: false, reason: "the words are not text" });
    const canary = "CANARY-7f3a-not-for-an-error-message";
    for (const bad of [`${canary}${char(0)}`, `${canary}${char(0x202e)}`, canary.repeat(100)]) {
      const result = checkCommentBody(bad);
      expect(result.ok).toBe(false);
      expect(result.ok ? "" : result.reason).not.toContain("CANARY");
    }
  });
});

describe("the page a draft is for", () => {
  test("an agent is named by its address, as MindHub issues them", () => {
    for (const slug of ["abc", "sql-helper", "a1b", "x".repeat(40), "9lives"]) expect(pageProblem("agent", slug), slug).toBeUndefined();
    for (const slug of ["ab", "x".repeat(41), "Upper-case", "-leading", "trailing-", "has space", "under_score", "dots.in.it", "", "sql/helper"]) {
      expect(pageProblem("agent", slug), slug).toContain("target is not an agent's address");
    }
    for (const notText of [undefined, null, 7, ["abc"]]) expect(pageProblem("agent", notText)).toContain("target is not an agent's address");
  });

  test("a job is named by its id: a lower-case UUID, which is stricter than the id a usage report may name", () => {
    expect(pageProblem("job", JOB)).toBeUndefined();
    expect(DRAFT_JOB_ID.test(JOB)).toBe(true);
    for (const id of [JOB.toUpperCase(), JOB.replaceAll("-", ""), "job_01", "", `${JOB} `, `${JOB}0`, "0b1f6a52-3c0e-4a6b-9d4e-5f2d7c8e9a1g", "sql-helper"]) {
      expect(pageProblem("job", id), id).toBe("target is not a job's id: a lower-case UUID, as MindHub issues it");
    }
    expect(pageProblem("job", 7)).toContain("target is not a job's id");
    // A capital in any one group is enough to refuse it, whichever group it is in.
    const groups = JOB.split("-");
    for (let i = 0; i < groups.length; i++) {
      const one = groups.map((g, j) => (j === i ? g.toUpperCase() : g)).join("-");
      expect(one).not.toBe(JOB);
      expect(pageProblem("job", one), `group ${i + 1}: ${one}`).toContain("target is not a job's id");
    }
  });

  test("is an agent's or a job's, and nothing else", () => {
    for (const on of ["listing", "Agent", "", undefined, null, 1, ["agent"]]) expect(pageProblem(on, "sql-helper"), String(on)).toBe("on is not agent or job");
    // The kind and the address go together: an agent's slug is no job's id, and a job's id (a slug by shape) is an agent's address by shape.
    expect(pageProblem("job", "sql-helper")).toContain("job's id");
  });

  test("a place is the first problem among the market, the listing and the page, said by field", () => {
    expect(placeProblem({ ...PLACE })).toBeUndefined();
    expect(placeProblem({ ...PLACE, market: "https://mindhub.example/" })).toMatch(/^market /);
    expect(placeProblem({ ...PLACE, market: "http://mindhub.example" })).toContain("not https");
    expect(placeProblem({ ...PLACE, market: "http://127.0.0.1:30710" })).toBeUndefined();
    expect(placeProblem({ ...PLACE, listing: "Bad Listing" })).toMatch(/^listing is not a slug/);
    expect(placeProblem({ ...PLACE, on: "post" })).toBe("on is not agent or job");
    expect(placeProblem({ ...PLACE, target: "x" })).toContain("target");
    // The first problem wins, in the order market, listing, page.
    expect(placeProblem({ market: "nope", listing: "Bad", on: "post", target: "x" })).toMatch(/^market /);
    expect(placeProblem({ market: MARKET, listing: "Bad", on: "post", target: "x" })).toMatch(/^listing /);
    expect(placeProblem({ market: undefined, listing: LISTING, on: "agent", target: "other-agent" })).toMatch(/^market /);
  });
});

describe("making a draft", () => {
  test("it has exactly the eight fields, the kind and version, and the clock the caller gave", () => {
    const payload = commentDraftPayload({ ...PLACE, body: "Kind and exact." }, AT);
    expect(payload).toEqual({ kind: COMMENT_DRAFT_KIND, v: COMMENT_DRAFT_VERSION, market: MARKET, listing: LISTING, on: "agent", target: "other-agent", body: "Kind and exact.", at: "2026-11-09T12:00:00.000Z" });
    expect(Object.keys(payload).sort()).toEqual([...DRAFT_FIELDS]);
    expect(COMMENT_DRAFT_KIND).toBe("mind.comment-draft");
    expect(COMMENT_DRAFT_VERSION).toBe(1);
    const job = commentDraftPayload({ ...PLACE, on: "job", target: JOB, body: "Happy to." }, new Date(NOW + 1500));
    expect(job).toMatchObject({ on: "job", target: JOB, at: "2026-11-09T12:00:01.500Z" });
  });

  test("the words are signed in the form MindHub keeps them", () => {
    const payload = commentDraftPayload({ ...PLACE, body: `  one\r\ntwo ${char(0x65)}${char(0x301)}\n` }, AT);
    expect(payload.body).toBe("one\ntwo é");
    expect(normalizeCommentBody(payload.body)).toBe(payload.body);
  });

  test("a place or words it cannot sign are a bug in the caller, said once and never with the words", () => {
    expect(() => commentDraftPayload({ ...PLACE, market: "https://mindhub.example/", body: "x" }, AT)).toThrow(/^a comment draft cannot name this: market /);
    expect(() => commentDraftPayload({ ...PLACE, target: "No" , body: "x" }, AT)).toThrow(/cannot name this: target is not an agent's address/);
    expect(() => commentDraftPayload({ ...PLACE, body: "" }, AT)).toThrow("a comment draft cannot say this: the words are empty");
    expect(() => commentDraftPayload({ ...PLACE, body: `SECRET${char(0)}` }, AT)).toThrow(/^a comment draft cannot say this: the words hold a control character/);
    try {
      commentDraftPayload({ ...PLACE, body: `SECRET${char(0)}` }, AT);
    } catch (error) {
      expect(String(error)).not.toContain("SECRET");
    }
  });

  test("signed by an agent's key it verifies for that key, this market and this listing", () => {
    const key = generateKeyPairSync("ed25519").privateKey;
    const envelope = signEnvelope(draft(), key);
    expect(verifyEnvelope(envelope, envelope.publicKey).ok).toBe(true);
    const checked = verifyCommentDraft(JSON.stringify(envelope), envelope.publicKey, HERE);
    expect(checked).toMatchObject({ ok: true, payload: { kind: COMMENT_DRAFT_KIND, on: "agent", target: "other-agent", body: "Kind and exact." } });
  });
});

describe("the digest", () => {
  test("is SHA-256 of the signed bytes, so a draft is one draft whatever whitespace or order it arrives in", () => {
    const envelope = signEnvelope(draft() as never, rfcKey());
    const expected = createHash("sha256").update(canonicalBytes(envelope.payload)).digest("hex");
    expect(digestOf(envelope.payload)).toBe(expected);
    const compact = checkCommentDraft(JSON.stringify(envelope));
    const pretty = checkCommentDraft(JSON.stringify(envelope, null, 4));
    const reordered = checkCommentDraft(
      JSON.stringify({ signature: envelope.signature, payload: envelope.payload, v: 1, publicKey: envelope.publicKey, fingerprint: envelope.fingerprint, algorithm: "ed25519" }),
    );
    for (const result of [compact, pretty, reordered]) expect(result.ok && result.digest === expected).toBe(true);
  });

  test("is another when the words are", () => {
    const a = checkCommentDraft(signed(draft({ body: "One." })));
    const b = checkCommentDraft(signed(draft({ body: "Two." })));
    expect(a.ok && b.ok && a.digest !== b.digest).toBe(true);
  });
});

describe("what makes a payload a draft", () => {
  const wrongFor: readonly [string, Record<string, unknown> | null, string][] = [
    ["not an object", null, "the payload is not an object"],
    ["another kind", draft({ kind: "mind.key-proof" }), 'the payload is of kind "mind.key-proof", not mind.comment-draft'],
    ["no kind", (({ kind, ...rest }) => rest)(draft()), "the payload is of kind undefined"],
    ["another version", draft({ v: 2 }), "the draft's version 2 is not 1"],
    ["a version spelt as a string", draft({ v: "1" }), 'the draft\'s version "1" is not 1'],
    ["a field more", draft({ extra: "x" }), "exactly the fields at, body, kind, listing, market, on, target, v"],
    ["a field fewer", (({ on, ...rest }) => rest)(draft()), "exactly the fields at, body, kind, listing, market, on, target, v"],
    ["a market that is not an origin", draft({ market: "https://mindhub.example/" }), "market "],
    ["a listing that is not a slug", draft({ listing: "Sql Helper" }), "listing is not a slug"],
    ["a page that is not agent or job", draft({ on: "post" }), "on is not agent or job"],
    ["a job target that is not a lower-case UUID", draft({ on: "job", target: "other-agent" }), "target is not a job's id"],
    ["an agent target that is not a slug", draft({ target: JOB.toUpperCase() }), "target is not an agent's address"],
    ["words that are not text", draft({ body: 5 }), "the words are not text"],
    ["empty words", draft({ body: "" }), "the words are empty"],
    ["words with a control character", draft({ body: `a${char(0x1b)}b` }), "the words hold a control character"],
    ["an instant that is not ISO-8601 UTC", draft({ at: "2026-11-09 12:00" }), "at is not an ISO-8601 UTC instant"],
    ["an instant that is a number", draft({ at: NOW }), "at is not an ISO-8601 UTC instant"],
  ];
  for (const [name, payload, why] of wrongFor) {
    test(`not ${name}`, () => {
      expect(draftProblem(payload)).toContain(why);
    });
  }

  test("the words need not be in their normal form: MindHub normalises them, and the engine reads what MindHub reads", () => {
    expect(draftProblem(draft({ body: "  Kind\r\nand exact.  " }))).toBeUndefined();
    expect(draftProblem(draft())).toBeUndefined();
    expect(draftProblem([])).toBe("the payload is not an object");
    expect(draftProblem("draft")).toBe("the payload is not an object");
  });
});

describe("checking a signed text", () => {
  test("a text that is not JSON, or has a member name twice, is refused before a signature is asked", () => {
    expect(refused(verifyCommentDraft("not json", RFC_PUBLIC, HERE))).toContain("not JSON a signature can be checked over");
    expect(refused(verifyCommentDraft("", RFC_PUBLIC, HERE))).toContain("not JSON");
    const text = signed();
    const twice = text.replace('"v":1,"algorithm"', '"v":1,"v":1,"algorithm"');
    expect(twice).not.toBe(text);
    expect(refused(verifyCommentDraft(twice, RFC_PUBLIC, HERE))).toContain("not JSON a signature can be checked over");
  });

  test("a changed byte, another key, and a key that cannot be used are each refused for that reason", () => {
    const text = signed();
    expect(refused(verifyCommentDraft(text.replace("Kind and exact.", "Kind and exacts"), RFC_PUBLIC, HERE))).toContain("signature does not match");
    const stranger = generateKeyPairSync("ed25519").privateKey;
    const other = signEnvelope(draft() as never, stranger);
    expect(refused(verifyCommentDraft(JSON.stringify(other), RFC_PUBLIC, HERE))).toContain("different key");
    expect(refused(verifyCommentDraft(text, "not-a-key", HERE))).toContain("the key to check against is not usable");
    // The key is asked about first: an unusable key and a text that is no draft are refused for the key, as a key proof is.
    for (const notDraft of ["not json", "{}", signed(draft({ extra: 1 }))]) {
      expect(refused(verifyCommentDraft(notDraft, "not-a-key", HERE)), notDraft.slice(0, 20)).toStartWith("the key to check against is not usable: ");
    }
    // A weak key, one of the points of small order, cannot be pinned.
    expect(refused(verifyCommentDraft(text, Buffer.alloc(32).toString("base64url"), HERE))).toContain("the key to check against is not usable");
  });

  test("signed over a payload with a field more is a valid signature and still not a draft", () => {
    expect(refused(verifyCommentDraft(signed(draft({ extra: 1 })), RFC_PUBLIC, HERE))).toContain("not a comment draft this version reads: a comment draft has exactly the fields");
    expect(refused(verifyCommentDraft(signed(draft({ kind: "mind.comment-draft-2" })), RFC_PUBLIC, HERE))).toContain("not a comment draft this version reads");
  });

  test("it must be for this market and this listing", () => {
    const text = signed();
    expect(verifyCommentDraft(text, RFC_PUBLIC, HERE).ok).toBe(true);
    expect(refused(verifyCommentDraft(text, RFC_PUBLIC, { ...HERE, market: "https://another.example" }))).toBe("it is a draft for another market: https://mindhub.example, not https://another.example");
    expect(refused(verifyCommentDraft(text, RFC_PUBLIC, { ...HERE, listing: "another-agent" }))).toBe("it is a draft for another listing: sql-helper, not another-agent");
  });

  test("it is fresh within ten minutes of the clock either way, and the age is not asked without a clock", () => {
    const text = signed();
    expect(DRAFT_FRESH_MS).toBe(600_000);
    for (const delta of [0, DRAFT_FRESH_MS, -DRAFT_FRESH_MS]) expect(verifyCommentDraft(text, RFC_PUBLIC, { ...HERE, now: NOW + delta }).ok, String(delta)).toBe(true);
    for (const delta of [DRAFT_FRESH_MS + 1, -DRAFT_FRESH_MS - 1, 3_600_000]) {
      expect(refused(verifyCommentDraft(text, RFC_PUBLIC, { ...HERE, now: NOW + delta }))).toBe("it was signed more than 10 minutes from that clock: sign it again");
    }
    expect(verifyCommentDraft(text, RFC_PUBLIC, { market: MARKET, listing: LISTING }).ok).toBe(true);
  });

  test("a draft is no other signed thing, and no other signed thing is a draft", () => {
    // The kind is under the signature, so the same key's key proof is not a draft…
    const proof = JSON.stringify(signEnvelope(keyProofPayload({ market: MARKET, listing: LISTING, nonce: "A".repeat(43) }, AT), rfcKey()));
    expect(refused(verifyCommentDraft(proof, RFC_PUBLIC, HERE))).toContain("not a comment draft this version reads");
    // …and a draft is not a key proof, nor a usage report.
    const text = signed();
    const asProof = verifyKeyProof(text, RFC_PUBLIC, { market: MARKET, listing: LISTING, nonce: "A".repeat(43) });
    expect(asProof.ok).toBe(false);
    expect(asProof.ok ? "" : asProof.reason).toContain("not a key proof");
    expect(verifyUsageReport(text, RFC_PUBLIC).ok).toBe(false);
  });

  test("it never throws, whatever it is handed", () => {
    for (const text of ["{", "[]", "null", "5", '"x"', "{}", '{"v":1}', "\u0000", "🙂", "[".repeat(5000)]) {
      expect(() => checkCommentDraft(text), text.slice(0, 20)).not.toThrow();
      expect(checkCommentDraft(text).ok).toBe(false);
    }
  });
});
