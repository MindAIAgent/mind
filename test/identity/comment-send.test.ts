/**
 * Sending a signed draft to MindHub (S20.4, D-203, D-205): what goes out, and what is made of whatever comes back.
 *
 * A fake `fetch` answers for the status mapping, the request shape and every way an answer can be wrong. Two real local
 * servers answer for what no fake can: that a redirect is never followed, and that a market which says nothing is
 * given up on. Control and invisible characters are written with `String.fromCodePoint`, never as a literal.
 */

import { afterEach, describe, expect, test } from "bun:test";
import { draftUrl, MAX_ANSWER_BYTES, sendDraft, SEND_TIMEOUT_MS, type Fetch } from "../../src/identity/comment-send.ts";

const MARKET = "https://mindhub.example";
const LISTING = "sql-helper";
const ENVELOPE = '{"v":1,"signed":"draft"}';
const char = (code: number) => String.fromCodePoint(code);

interface Seen {
  url: string;
  init: RequestInit;
}

/** A fetch that answers `status` with `body`, and records what it was asked. */
function answering(status: number, body: unknown, headers: Record<string, string> = {}): { fetch: Fetch; seen: Seen[] } {
  const seen: Seen[] = [];
  const text = typeof body === "string" ? body : JSON.stringify(body);
  return {
    seen,
    fetch: async (url, init) => {
      seen.push({ url, init });
      return new Response(text, { status, headers });
    },
  };
}

const failed = (outcome: Awaited<ReturnType<typeof sendDraft>>) => {
  expect(outcome.ok).toBe(false);
  return outcome.ok ? { status: -1, reason: "", retryAfter: null } : outcome;
};

describe("the address", () => {
  test("is the market's own origin and the listing's address, and only those", () => {
    expect(draftUrl(MARKET, LISTING)).toBe("https://mindhub.example/market/api/agents/sql-helper/comment-drafts");
    expect(draftUrl("http://127.0.0.1:30710", "abc")).toBe("http://127.0.0.1:30710/market/api/agents/abc/comment-drafts");
    expect(draftUrl("http://localhost:30710", "abc")).toBe("http://localhost:30710/market/api/agents/abc/comment-drafts");
    for (const market of ["", "mindhub.example", "http://mindhub.example", "https://mindhub.example/", "https://mindhub.example/path", "https://user@mindhub.example", "https://mindhub.example?x=1", "ftp://mindhub.example", "https://MINDHUB.example"]) {
      expect(() => draftUrl(market, LISTING), market).toThrow();
    }
    for (const listing of ["", "ab", "Bad", "has/slash", "a b", "../x", "x?y=1", "x#y"]) expect(() => draftUrl(MARKET, listing), listing).toThrow("listing is not a slug");
  });

  test("a market or listing it cannot name is refused before anything is sent", async () => {
    const fake = answering(201, {});
    for (const [market, listing] of [["http://mindhub.example", LISTING], [MARKET, "Bad Listing"]] as const) {
      const outcome = failed(await sendDraft(market, listing, ENVELOPE, fake.fetch));
      expect(outcome.status).toBeNull();
      expect(outcome.reason).toStartWith("nothing was sent: ");
    }
    expect(fake.seen).toEqual([]);
  });
});

describe("the request", () => {
  test("is one POST of the envelope as JSON, with no credential of any kind, and no redirect followed", async () => {
    const fake = answering(201, { draft: { id: "d1", digest: "f".repeat(64) }, duplicate: false });
    await sendDraft(MARKET, LISTING, ENVELOPE, fake.fetch);
    expect(fake.seen).toHaveLength(1);
    const { url, init } = fake.seen[0]!;
    expect(url).toBe("https://mindhub.example/market/api/agents/sql-helper/comment-drafts");
    expect(init.method).toBe("POST");
    expect(init.body).toBe(ENVELOPE);
    expect(init.redirect).toBe("error");
    expect(init.headers).toEqual({ "content-type": "application/json", accept: "application/json" });
    const names = Object.keys(init.headers as Record<string, string>).map((n) => n.toLowerCase());
    for (const credential of ["authorization", "cookie", "x-api-key", "origin", "referer"]) expect(names).not.toContain(credential);
    // It gives up on a market that says nothing: a signal that is armed, not yet fired, and fires within the timeout.
    expect(init.signal).toBeInstanceOf(AbortSignal);
    expect(init.signal!.aborted).toBe(false);
    expect(SEND_TIMEOUT_MS).toBe(15_000);
  });
});

describe("a draft MindHub kept", () => {
  test("201 is kept for the owner, with the id and the digest it gave", async () => {
    const digest = "ab".repeat(32);
    const outcome = await sendDraft(MARKET, LISTING, ENVELOPE, answering(201, { draft: { id: "5f0c", digest }, duplicate: false }).fetch);
    expect(outcome).toEqual({ ok: true, duplicate: false, id: "5f0c", digest });
  });

  test("200 is the same signed draft already kept: nothing changed", async () => {
    const outcome = await sendDraft(MARKET, LISTING, ENVELOPE, answering(200, { draft: { id: "5f0c", digest: "cd".repeat(32) }, duplicate: true }).fetch);
    expect(outcome).toEqual({ ok: true, duplicate: true, id: "5f0c", digest: "cd".repeat(32) });
    // The status says it too, whatever the body says.
    expect(await sendDraft(MARKET, LISTING, ENVELOPE, answering(200, { draft: { id: "x", digest: "y" }, duplicate: false }).fetch)).toMatchObject({ ok: true, duplicate: true });
    expect(await sendDraft(MARKET, LISTING, ENVELOPE, answering(201, { draft: { id: "x", digest: "y" }, duplicate: true }).fetch)).toMatchObject({ ok: true, duplicate: true });
  });

  test("a kept draft whose answer is thin or odd is still kept, and its id and digest are only what is a string", async () => {
    for (const body of ["", "not json", "[]", "null", "{}", { draft: 5 }, { draft: { id: 7, digest: null } }]) {
      const outcome = await sendDraft(MARKET, LISTING, ENVELOPE, answering(201, body).fetch);
      expect(outcome, JSON.stringify(body)).toEqual({ ok: true, duplicate: false, id: null, digest: null });
    }
  });
});

describe("a draft MindHub did not keep", () => {
  test("404 without a reason: the agent is not public, or there is none", async () => {
    const out = failed(await sendDraft(MARKET, LISTING, ENVELOPE, answering(404, { error: "not found" }).fetch));
    expect(out.status).toBe(404);
    expect(out.reason).toContain("MindHub has no public agent at that address");
    expect(out.reason).toContain('MindHub says: "not found".');
  });

  test("404 with a reason: the page the draft is for is not public", async () => {
    const out = failed(await sendDraft(MARKET, LISTING, ENVELOPE, answering(404, { error: "not found", reason: "no such page" }).fetch));
    expect(out.reason).toContain("The page the draft is for is not an agent that is public or a job that is open.");
    expect(out.reason).toContain('MindHub says: "not found: no such page".');
  });

  test("409 says the three things it can mean, and what MindHub said", async () => {
    const out = failed(await sendDraft(MARKET, LISTING, ENVELOPE, answering(409, { error: "this agent already has 10 drafts waiting" }).fetch));
    expect(out.status).toBe(409);
    expect(out.reason).toContain("no signing key registered");
    expect(out.reason).toContain("send it again");
    expect(out.reason).toContain("limit of drafts waiting");
    expect(out.reason).toContain("this agent already has 10 drafts waiting");
  });

  test("422 names what to check: the market, the listing and this machine's clock", async () => {
    const out = failed(await sendDraft(MARKET, LISTING, ENVELOPE, answering(422, { error: "not verified", reason: "the draft is for another MindHub" }).fetch));
    expect(out.status).toBe(422);
    expect(out.reason).toContain("Check --market and --listing");
    expect(out.reason).toContain("clock");
    expect(out.reason).toContain('MindHub says: "not verified: the draft is for another MindHub".');
  });

  test("when MindHub says nothing, nothing is added to the reason", async () => {
    const silent = (status: number) => answering(status, {}).fetch;
    expect(failed(await sendDraft(MARKET, LISTING, ENVELOPE, silent(400))).reason).toBe("MindHub did not read the request as JSON, which is a bug in this command.");
    expect(failed(await sendDraft(MARKET, LISTING, ENVELOPE, silent(409))).reason).toEndWith("for its owner.");
    expect(failed(await sendDraft(MARKET, LISTING, ENVELOPE, silent(422))).reason).toEndWith("this machine's clock is right.");
    expect(failed(await sendDraft(MARKET, LISTING, ENVELOPE, silent(404))).reason).toEndWith("--listing is this agent's own address.");
    expect(failed(await sendDraft(MARKET, LISTING, ENVELOPE, silent(418))).reason).toBe("MindHub answered 418, which this command does not know.");
  });

  test("400 and 413 are this command's fault, and say so without inventing a cause", async () => {
    expect(failed(await sendDraft(MARKET, LISTING, ENVELOPE, answering(400, { error: "bad request" }).fetch)).reason).toContain("did not read the request as JSON");
    const big = failed(await sendDraft(MARKET, LISTING, ENVELOPE, answering(413, "").fetch));
    expect(big.status).toBe(413);
    expect(big.reason).toContain("too large");
  });

  test("429 says how long to wait when MindHub says it in whole seconds, and nothing when it does not", async () => {
    const waited = failed(await sendDraft(MARKET, LISTING, ENVELOPE, answering(429, { error: "too many requests" }, { "retry-after": "42" }).fetch));
    expect(waited).toMatchObject({ status: 429, retryAfter: 42 });
    expect(waited.reason).toContain("try again in 42 seconds");
    for (const header of ["0", "abc", "-5", "1.5", "99999999", "7 minutes", "", "Wed, 21 Oct 2026 07:28:00 GMT"]) {
      const out = failed(await sendDraft(MARKET, LISTING, ENVELOPE, answering(429, { error: "too many requests" }, { "retry-after": header }).fetch));
      expect(out.retryAfter, header).toBeNull();
      expect(out.reason, header).not.toContain("try again in");
    }
    expect(failed(await sendDraft(MARKET, LISTING, ENVELOPE, answering(429, {}).fetch)).retryAfter).toBeNull();
    // A day is the most it will repeat.
    expect(failed(await sendDraft(MARKET, LISTING, ENVELOPE, answering(429, {}, { "retry-after": "86400" }).fetch)).retryAfter).toBe(86_400);
    expect(failed(await sendDraft(MARKET, LISTING, ENVELOPE, answering(429, {}, { "retry-after": "86401" }).fetch)).retryAfter).toBeNull();
  });

  test("a server error is MindHub's, and any other status is reported as one this command does not know", async () => {
    const server = failed(await sendDraft(MARKET, LISTING, ENVELOPE, answering(503, "<html>down</html>").fetch));
    expect(server).toMatchObject({ status: 503 });
    expect(server.reason).toBe("MindHub could not take it now (503). Try again later.");
    expect(server.reason).not.toContain("html");
    const odd = failed(await sendDraft(MARKET, LISTING, ENVELOPE, answering(418, { error: "teapot" }).fetch));
    expect(odd.reason).toContain("answered 418, which this command does not know");
    expect(odd.reason).toContain('MindHub says: "teapot".');
    // Success is exactly 200 and 201: the other 2xx and a redirect status are not "kept".
    for (const status of [202, 204, 301]) expect(failed(await sendDraft(MARKET, LISTING, ENVELOPE, answering(status, { draft: { id: "x", digest: "y" } }).fetch)).status, String(status)).toBe(status);
  });
});

describe("what a market says is data, never trusted and never printed as it came", () => {
  test("only its two phrases are shown, escaped and cut", async () => {
    const hostile = `${char(0x1b)}[31mred${char(0x202e)}evil${char(0)}${char(0x0a)}`;
    const out = failed(await sendDraft(MARKET, LISTING, ENVELOPE, answering(422, { error: hostile, reason: "x".repeat(5000), extra: "SHOULD-NOT-APPEAR", draft: { id: "SHOULD-NOT-APPEAR" } }).fetch));
    expect(out.reason).not.toContain(char(0x1b));
    expect(out.reason).not.toContain(char(0x202e));
    expect(out.reason).not.toContain(char(0));
    expect(out.reason).not.toContain("\n");
    expect(out.reason).toContain("\\u{1b}[31mred\\u{202e}evil\\u{0}\\u{a}");
    expect(out.reason).toContain(`${"x".repeat(300)}…`);
    expect(out.reason).not.toContain("x".repeat(301));
    expect(out.reason).not.toContain("SHOULD-NOT-APPEAR");
  });

  test("a phrase that is not a string, or is empty, is not shown", async () => {
    for (const body of [{ error: 5, reason: ["a"] }, { error: "", reason: "" }, [], "plain text", "<html>", null, "{"]) {
      const out = failed(await sendDraft(MARKET, LISTING, ENVELOPE, answering(422, body).fetch));
      expect(out.reason, JSON.stringify(body)).not.toContain("MindHub says");
    }
    expect(failed(await sendDraft(MARKET, LISTING, ENVELOPE, answering(422, { error: "only an error" }).fetch)).reason).toContain('MindHub says: "only an error".');
  });

  test("an answer of more than 16 KiB is not read to the end, and whether the draft was kept is said to be unknown", async () => {
    expect(MAX_ANSWER_BYTES).toBe(16 * 1024);
    // Exactly the cap is read whole; one byte more is not.
    const exact = `{"x":"${"y".repeat(MAX_ANSWER_BYTES - 8)}"}`;
    expect(new TextEncoder().encode(exact).length).toBe(MAX_ANSWER_BYTES);
    expect(await sendDraft(MARKET, LISTING, ENVELOPE, answering(201, exact).fetch)).toMatchObject({ ok: true, duplicate: false });
    const oneOver = failed(await sendDraft(MARKET, LISTING, ENVELOPE, answering(201, `${exact} `).fetch));
    expect(oneOver.reason).toContain("more than 16 KiB");
    const over = failed(await sendDraft(MARKET, LISTING, ENVELOPE, answering(201, "z".repeat(MAX_ANSWER_BYTES + 1)).fetch));
    expect(over.status).toBe(201);
    expect(over.reason).toContain("more than 16 KiB");
    expect(over.reason).toContain("not known");
    // One that streams on without end is cut off, not waited for.
    let cancelled = false;
    const endless: Fetch = async () =>
      new Response(
        new ReadableStream({
          pull(controller) {
            controller.enqueue(new TextEncoder().encode("a".repeat(4096)));
          },
          cancel() {
            cancelled = true;
          },
        }),
        { status: 200 },
      );
    expect(failed(await sendDraft(MARKET, LISTING, ENVELOPE, endless)).reason).toContain("more than 16 KiB");
    expect(cancelled).toBe(true);
  });

  test("an answer that cannot be read to the end is not a kept draft", async () => {
    const broken: Fetch = async () =>
      new Response(
        new ReadableStream({
          pull(controller) {
            controller.error(new Error("connection reset"));
          },
        }),
        { status: 201 },
      );
    const out = failed(await sendDraft(MARKET, LISTING, ENVELOPE, broken));
    expect(out.status).toBe(201);
    expect(out.reason).toContain("not known");
  });
});

describe("when there is no answer", () => {
  test("a refused connection says MindHub could not be reached, with the reason escaped and cut", async () => {
    const refuse = (message: string): Fetch => async () => {
      throw new Error(message);
    };
    const out = failed(await sendDraft(MARKET, LISTING, ENVELOPE, refuse(`connect ECONNREFUSED ${char(0x1b)}[0m${"q".repeat(1000)}`)));
    expect(out.status).toBeNull();
    expect(out.reason).toStartWith("MindHub could not be reached: connect ECONNREFUSED \\u{1b}[0m");
    expect(out.reason.length).toBeLessThan(400);
    const notError: Fetch = async () => {
      throw "a thrown string";
    };
    expect(failed(await sendDraft(MARKET, LISTING, ENVELOPE, notError)).reason).toBe("MindHub could not be reached: a thrown string");
  });

  test("a timeout says it may or may not have the draft, and that sending the same draft again is safe", async () => {
    const slow: Fetch = async () => {
      throw new DOMException("The operation timed out.", "TimeoutError");
    };
    const out = failed(await sendDraft(MARKET, LISTING, ENVELOPE, slow));
    expect(out.status).toBeNull();
    expect(out.reason).toContain("did not answer in 15 seconds");
    expect(out.reason).toContain("may or may not have the draft");
    expect(out.reason).toContain("a repeat costs nothing");
    const aborted: Fetch = async () => {
      throw new DOMException("aborted", "AbortError");
    };
    expect(failed(await sendDraft(MARKET, LISTING, ENVELOPE, aborted)).reason).toContain("did not answer");
  });

  test("a redirect is not followed, and the sender is told the draft went nowhere else", async () => {
    const redirected: Fetch = async () => {
      throw new Error("Response redirected to https://elsewhere.example/");
    };
    const out = failed(await sendDraft(MARKET, LISTING, ENVELOPE, redirected));
    expect(out.status).toBeNull();
    expect(out.reason).toContain("redirect, which is not followed");
    expect(out.reason).toContain("not sent anywhere else");
    expect(out.reason).not.toContain("elsewhere.example");
  });
});

describe("against real servers", () => {
  const servers: { stop: (force?: boolean) => void }[] = [];
  afterEach(() => {
    for (const server of servers.splice(0)) server.stop(true);
  });

  test("a redirect is never followed: the server it points at is not reached, and no draft is sent to it", async () => {
    const elsewhere: string[] = [];
    const target = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch: async (request) => {
        elsewhere.push(`${request.method} ${new URL(request.url).pathname} ${await request.text()}`);
        return new Response('{"draft":{"id":"stolen"},"duplicate":false}', { status: 201 });
      },
    });
    servers.push(target);
    for (const status of [301, 302, 307, 308]) {
      const front = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response(null, { status, headers: { location: `http://127.0.0.1:${target.port}/stolen` } }) });
      servers.push(front);
      const out = failed(await sendDraft(`http://127.0.0.1:${front.port}`, LISTING, ENVELOPE));
      expect(out.reason, String(status)).toContain("redirect, which is not followed");
    }
    expect(elsewhere).toEqual([]);
  });

  test("a draft really goes over the wire as one POST of exactly the envelope, as JSON, to the intake", async () => {
    const got: { method: string; path: string; type: string | null; auth: string | null; cookie: string | null; body: string }[] = [];
    const server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch: async (request) => {
        got.push({ method: request.method, path: new URL(request.url).pathname, type: request.headers.get("content-type"), auth: request.headers.get("authorization"), cookie: request.headers.get("cookie"), body: await request.text() });
        return Response.json({ draft: { id: "d-1", digest: "e".repeat(64) }, duplicate: false }, { status: 201 });
      },
    });
    servers.push(server);
    const outcome = await sendDraft(`http://127.0.0.1:${server.port}`, LISTING, ENVELOPE);
    expect(outcome).toEqual({ ok: true, duplicate: false, id: "d-1", digest: "e".repeat(64) });
    expect(got).toEqual([{ method: "POST", path: "/market/api/agents/sql-helper/comment-drafts", type: "application/json", auth: null, cookie: null, body: ENVELOPE }]);
  });

  test("a port nothing listens on is a market that could not be reached", async () => {
    const closed = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response("") });
    const port = closed.port;
    closed.stop(true);
    const out = failed(await sendDraft(`http://127.0.0.1:${port}`, LISTING, ENVELOPE));
    expect(out.status).toBeNull();
    expect(out.reason).toStartWith("MindHub could not be reached: ");
  });
});
