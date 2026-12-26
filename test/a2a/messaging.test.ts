/** E8 (D-063): peers, messages and the listener — allowlist only, ledger first, nothing run. */

import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ackFor, answerText, messageEntry, outboundText, parseInbound, parseTaskRequest, RPC, sendRequest, sendToPeer, TASK_REQUEST_KIND } from "../../src/a2a/message.ts";
import { typedTaskRequest } from "../../src/a2a/task-request.ts";
import { a2aDirFor, allowPhrase, findPeer, newToken, peerForBearer, peerProblem, readPeers, writePeers, type Peer } from "../../src/a2a/peers.ts";
import { a2aHandler, AGENT_CARD_PATH, startA2A, type A2ADeps } from "../../src/a2a/server.ts";
import { parseLine, formatLine } from "../../src/ledger/entry.ts";
import { subjectId } from "../../src/types.ts";

const scratch: string[] = [];
afterEach(async () => {
  for (const d of scratch.splice(0)) await rm(d, { recursive: true, force: true });
});
const temp = async () => {
  const d = await mkdtemp(join(tmpdir(), "mind-a2a-"));
  scratch.push(d);
  return d;
};

const peer = (name: string, token = newToken()): Peer => ({ name, endpoint: "http://127.0.0.1:9/", inboundToken: token, outboundToken: null, addedBy: "t", addedAt: "2026-09-24T00:00:00Z" });
const rpc = (text: string, messageId = "m1", extra: Record<string, unknown> = {}) => ({
  jsonrpc: "2.0",
  id: 7,
  method: "SendMessage",
  params: { message: { role: "ROLE_USER", parts: [{ text }], messageId, ...extra } },
});

describe("peers (S8.4)", () => {
  test("names and endpoints are checked; a user or password in the URL is refused", () => {
    expect(peerProblem("bob", "http://127.0.0.1:1/")).toBeUndefined();
    expect(peerProblem("Bob", "http://x/")).toContain("lower-case");
    expect(peerProblem("bob", "ftp://x/")).toContain("http or https");
    expect(peerProblem("bob", "http://u:p@x/")).toContain("user or password");
    expect(peerProblem("bob", "nope")).toContain("not a URL");
    expect(allowPhrase("bob")).toBe("allow bob");
  });

  test("the file round-trips at 0600, short tokens are dropped, and a missing file is no peers", async () => {
    const home = await temp();
    const dir = a2aDirFor({ home, env: { XDG_STATE_HOME: join(home, "state") } }, subjectId("example"));
    expect(dir).toBe(join(home, "state", "mind", "a2a", "example"));
    expect(await readPeers(dir)).toEqual([]);
    const bob = peer("bob");
    await writePeers(dir, [bob, { ...peer("weak"), inboundToken: "short" }]);
    expect((await stat(join(dir, "peers.json"))).mode & 0o777).toBe(0o600);
    expect((await readPeers(dir)).map((p) => p.name)).toEqual(["bob"]);
    expect(findPeer(await readPeers(dir), "bob")?.inboundToken).toBe(bob.inboundToken);
  });

  test("a bearer finds its peer; anything else finds nobody", () => {
    const bob = peer("bob");
    const peers = [bob, peer("carol")];
    expect(peerForBearer(peers, `Bearer ${bob.inboundToken}`)?.name).toBe("bob");
    expect(peerForBearer(peers, `bearer ${bob.inboundToken}`)?.name).toBe("bob");
    expect(peerForBearer(peers, null)).toBeUndefined();
    expect(peerForBearer(peers, `Bearer ${bob.inboundToken.slice(1)}`)).toBeUndefined();
    expect(peerForBearer(peers, `Basic ${bob.inboundToken}`)).toBeUndefined();
    expect(newToken()).toMatch(/^[0-9a-f]{64}$/);
  });
});

describe("messages (S8.2)", () => {
  test("a SendMessage is read; a wrong version, method or shape is said", () => {
    const ok = parseInbound(rpc("hello", "m1", { contextId: "c1" }));
    expect(ok).toEqual({ ok: true, message: { id: 7, messageId: "m1", contextId: "c1", text: "hello", nonText: false, request: null } });
    expect(parseInbound({ ...rpc("x"), jsonrpc: "1.0" })).toMatchObject({ ok: false, code: RPC.invalidRequest });
    expect(parseInbound({ ...rpc("x"), method: "GetTask" })).toMatchObject({ ok: false, code: RPC.methodNotFound });
    expect(parseInbound({ jsonrpc: "2.0", id: 1, method: "SendMessage", params: {} })).toMatchObject({ ok: false, code: RPC.invalidParams });
    expect(parseInbound(null)).toMatchObject({ ok: false });
    const mixed = parseInbound({ ...rpc("t"), params: { message: { role: "ROLE_USER", messageId: "m", parts: [{ text: "a" }, { file: { uri: "x" } }] } } });
    expect(mixed.ok && mixed.message.nonText).toBe(true);
  });

  test("ack and request have bwoc's shape; an answer is read from a Message or a Task", () => {
    expect(ackFor({ id: 1, messageId: "m1", contextId: null, text: "", nonText: false, request: null }, "Keeper")).toMatchObject({ role: "ROLE_AGENT", messageId: "ack-m1" });
    expect(sendRequest("hi", "m9")).toEqual({ jsonrpc: "2.0", id: "m9", method: "SendMessage", params: { message: { role: "ROLE_USER", parts: [{ text: "hi" }], messageId: "m9" } } });
    expect(answerText({ result: { parts: [{ text: "got it" }] } })).toEqual({ ok: true, text: "got it" });
    expect(answerText({ result: { status: { message: { parts: [{ text: "working" }] } } } })).toEqual({ ok: true, text: "working" });
    expect(answerText({ error: { message: "nope" } })).toEqual({ ok: false, reason: "nope" });
    expect(answerText({})).toEqual({ ok: false, reason: "the peer's answer had no result" });
  });

  test("a message's ledger line names the direction and the peer, and is a line the ledger reads back", () => {
    const entry = messageEntry({ subject: subjectId("example"), direction: "in", peer: "bob", messageId: "m1", text: "hi", at: new Date("2026-09-24T00:00:00Z"), content: "full" });
    expect(entry.backend).toBe("a2a:in:bob");
    expect(parseLine(formatLine(entry)).ok).toBe(true);
    const withheld = messageEntry({ subject: subjectId("example"), direction: "out", peer: "bob", messageId: "m2", text: "secret", at: new Date(), content: "withheld" });
    expect(withheld.prompt).toBeNull();
    expect(parseLine(formatLine(withheld)).ok).toBe(true);
  });

  test("sending: the bearer only when the peer gave one; a refusal or no answer is a reason", async () => {
    let auth: string | null = "unset";
    const ok = await sendToPeer({ ...peer("bob"), outboundToken: "out" }, "hi", "m1", async (_u, init) => {
      auth = new Headers(init.headers).get("authorization");
      return Response.json({ jsonrpc: "2.0", id: "m1", result: { parts: [{ text: "delivered" }] } });
    });
    expect(ok).toEqual({ ok: true, answer: "delivered" });
    expect(auth).toBe("Bearer out");
    await sendToPeer(peer("bob"), "hi", "m1", async (_u, init) => {
      auth = new Headers(init.headers).get("authorization");
      return Response.json({ result: { parts: [] } });
    });
    expect(auth).toBeNull();
    expect(await sendToPeer(peer("bob"), "hi", "m", async () => new Response("", { status: 503 }))).toEqual({ ok: false, reason: "bob answered HTTP 503" });
    expect((await sendToPeer(peer("bob"), "hi", "m", async () => { throw new Error("offline"); })).ok).toBe(false);
  });
});

describe("the listener", () => {
  const bob = peer("bob");
  function deps(delivered: string[], refused: string[] = [], fail = false): A2ADeps {
    return {
      agentName: "Keeper",
      card: async () => ({ name: "Keeper" }),
      peers: async () => [bob],
      deliver: async (p, m) => {
        if (fail) throw new Error("disk full");
        delivered.push(`${p.name}:${m.text}`);
      },
      refused: (r) => refused.push(r),
    };
  }
  const post = (body: unknown, token?: string) =>
    new Request("http://127.0.0.1/", { method: "POST", body: JSON.stringify(body), headers: token === undefined ? {} : { authorization: `Bearer ${token}` } });

  test("the card is public; everything else needs an allowed peer's token", async () => {
    const delivered: string[] = [];
    const refused: string[] = [];
    const h = a2aHandler(deps(delivered, refused));
    expect(await (await h(new Request(`http://127.0.0.1${AGENT_CARD_PATH}`))).json()).toEqual({ name: "Keeper" });
    const denied = await h(post(rpc("hi")));
    expect(denied.status).toBe(401);
    expect(((await denied.json()) as { error: { code: number } }).error.code).toBe(RPC.unauthorized);
    expect(refused).toHaveLength(1);
    expect(delivered).toEqual([]);
  });

  test("an allowed peer's message is delivered once and acked; a retry of the same id is acked, not delivered twice", async () => {
    const delivered: string[] = [];
    const h = a2aHandler(deps(delivered));
    const first = (await (await h(post(rpc("hello"), bob.inboundToken))).json()) as { result: { messageId: string } };
    expect(first.result.messageId).toBe("ack-m1");
    await h(post(rpc("hello"), bob.inboundToken));
    expect(delivered).toEqual(["bob:hello"]);
  });

  test("a failed delivery is an error to the sender, never an ack; bad JSON, big bodies and other paths are refused", async () => {
    const h = a2aHandler(deps([], [], true));
    const out = (await (await h(post(rpc("x"), bob.inboundToken))).json()) as { error: { message: string } };
    expect(out.error.message).toContain("not delivered: disk full");
    const ok = a2aHandler(deps([]));
    expect(((await (await ok(new Request("http://127.0.0.1/", { method: "POST", body: "{", headers: { authorization: `Bearer ${bob.inboundToken}` } }))).json()) as { error: { code: number } }).error.code).toBe(RPC.parse);
    expect((await ok(new Request("http://127.0.0.1/", { method: "POST", body: "x".repeat(70_000), headers: { authorization: `Bearer ${bob.inboundToken}` } }))).status).toBe(413);
    expect((await ok(new Request("http://127.0.0.1/elsewhere"))).status).toBe(404);
    expect(((await (await ok(post({ jsonrpc: "2.0", id: 1, method: "GetTask" }, bob.inboundToken))).json()) as { error: { code: number } }).error.code).toBe(RPC.methodNotFound);
  });

  test("it listens on loopback by default", async () => {
    const s = startA2A(deps([]), { port: 0 });
    try {
      expect(s.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/$/);
      const res = await fetch(`${s.url.replace(/\/$/, "")}${AGENT_CARD_PATH}`);
      expect(res.status).toBe(200);
    } finally {
      s.stop();
    }
  });
});

describe("task requests (S18.10, D-216)", () => {
  const withParts = (parts: unknown[], messageId = "m1") => ({ jsonrpc: "2.0", id: 9, method: "SendMessage", params: { message: { role: "ROLE_USER", parts, messageId } } });
  const request = (data: Record<string, unknown>) => ({ data: { kind: TASK_REQUEST_KIND, ...data } });

  test("a data part of kind mind.task-request is read as a request, exactly", () => {
    const read = parseInbound(withParts([{ text: "please" }, request({ goal: "  Sort the receipts  ", why: "tax week", budget: { turns: 4 } })]));
    expect(read).toMatchObject({ ok: true, message: { text: "please", nonText: false, request: { goal: "Sort the receipts", why: "tax week", budget: { turns: 4 } } } });
    const json = parseInbound(withParts([{ ...request({ goal: "g" }), mediaType: "application/json" }]));
    expect(json.ok && json.message.request).toEqual({ goal: "g", why: "", budget: {} });
    const other = parseInbound(withParts([{ data: { kind: "something-else" } }, { ...request({ goal: "g" }), mediaType: "text/plain" }]));
    expect(other.ok && [other.message.nonText, other.message.request]).toEqual([true, null]);
    const two = parseInbound(withParts([request({ goal: "a" }), request({ goal: "b" })]));
    expect(two.ok && two.message.request).toEqual({ invalid: "a message carries one task request at most" });
  });

  test("a request with anything it does not know, or out of bounds, says why it is not one", () => {
    const kind = { kind: TASK_REQUEST_KIND };
    expect(parseTaskRequest({ ...kind, goal: "g", run: true })).toEqual({ invalid: "the task request has fields this agent does not know: run" });
    expect(parseTaskRequest({ ...kind, goal: "   " })).toMatchObject({ invalid: expect.stringContaining("goal of 1 to 4000") });
    expect(parseTaskRequest({ ...kind, goal: "x".repeat(4001) })).toMatchObject({ invalid: expect.stringContaining("goal") });
    expect(parseTaskRequest({ ...kind, goal: 7 })).toMatchObject({ invalid: expect.stringContaining("goal") });
    expect(parseTaskRequest({ ...kind, goal: "g", why: 3 })).toMatchObject({ invalid: expect.stringContaining("why") });
    expect(parseTaskRequest({ ...kind, goal: "g", why: "w".repeat(2001) })).toMatchObject({ invalid: expect.stringContaining("why") });
    expect(parseTaskRequest({ ...kind, goal: "g", budget: [1] })).toEqual({ invalid: "the task request's budget is an object" });
    expect(parseTaskRequest({ ...kind, goal: "g", budget: null })).toEqual({ invalid: "the task request's budget is an object" });
    expect(parseTaskRequest({ ...kind, goal: "g", budget: { usd: 5 } })).toMatchObject({ invalid: expect.stringContaining("usd") });
    expect(parseTaskRequest({ ...kind, goal: "g", budget: { turns: 0 } })).toMatchObject({ invalid: expect.stringContaining("budget.turns") });
    expect(parseTaskRequest({ ...kind, goal: "g", budget: { minutes: 1.5 } })).toMatchObject({ invalid: expect.stringContaining("budget.minutes") });
    expect(parseTaskRequest({ ...kind, goal: "g", budget: { turns: 2, minutes: 3, tokens: 9 } })).toEqual({ goal: "g", why: "", budget: { turns: 2, minutes: 3, tokens: 9 } });
  });

  test("the ack carries what became of the request, and a retry of the same id gets the same note without a second delivery", async () => {
    const bob = peer("bob");
    const delivered: string[] = [];
    const h = a2aHandler({
      agentName: "Keeper",
      card: async () => ({ name: "Keeper" }),
      peers: async () => [bob],
      deliver: async (_p, m) => {
        delivered.push(m.messageId);
        return m.request === null ? undefined : "The task request was filed as a proposal: nothing runs unless a person says yes.";
      },
    });
    const post = (body: unknown) => new Request("http://127.0.0.1/", { method: "POST", body: JSON.stringify(body), headers: { authorization: `Bearer ${bob.inboundToken}` } });
    const ack = async (body: unknown) => ((await (await h(post(body))).json()) as { result: { parts: { text: string }[] } }).result.parts[0]!.text;
    const asked = withParts([request({ goal: "Sort the receipts" })], "r1");
    expect(await ack(asked)).toBe("delivered to Keeper's inbox — a person reads it before anything is done. The task request was filed as a proposal: nothing runs unless a person says yes.");
    expect(await ack(asked)).toContain("filed as a proposal");
    expect(await ack(withParts([{ text: "hello" }], "t1"))).toBe("delivered to Keeper's inbox — a person reads it before anything is done");
    expect(delivered).toEqual(["r1", "t1"]);
  });
});

describe("asking a peer for a task (S18.10, D-216)", () => {
  const asked = { goal: "Water the plants", why: "away till Monday", budget: { turns: 2 } };

  test("the request goes as its own data part, with the text beside it when there is one, and reads back as sent", () => {
    const alone = sendRequest("", "m1", undefined, asked) as { params: { message: { parts: unknown[] } } };
    expect(alone.params.message.parts).toEqual([{ data: { kind: TASK_REQUEST_KIND, goal: "Water the plants", why: "away till Monday", budget: { turns: 2 } } }]);
    const read = parseInbound(alone);
    expect(read.ok && read.message.request).toEqual(asked);
    const both = sendRequest("hi", "m2", "c1", { goal: "g", why: "", budget: {} }) as { params: { message: { parts: unknown[]; contextId: string } } };
    expect(both.params.message).toMatchObject({ parts: [{ text: "hi" }, { data: { kind: TASK_REQUEST_KIND, goal: "g" } }], contextId: "c1" });
  });

  test("what is screened and written to the ledger holds the goal and why as well as the text", () => {
    expect(outboundText("hi")).toBe("hi");
    expect(outboundText("", asked)).toBe("[task request] Water the plants\naway till Monday");
    expect(outboundText("hi", { goal: "g", why: "", budget: {} })).toBe("hi\n[task request] g");
  });

  test("what was typed is read by the receiving side's rule", () => {
    const get = (values: Record<string, string>) => (name: "turns" | "minutes" | "tokens") => values[name];
    expect(typedTaskRequest(" Water the plants ", "away", get({ turns: "2", tokens: "900" }))).toEqual({ goal: "Water the plants", why: "away", budget: { turns: 2, tokens: 900 } });
    expect(typedTaskRequest("g", undefined, get({}))).toEqual({ goal: "g", why: "", budget: {} });
    expect(typedTaskRequest("g", undefined, get({ minutes: "1.5" }))).toBe("--budget-minutes is a whole number above zero");
    expect(typedTaskRequest("g", undefined, get({ turns: "0" }))).toBe("budget.turns is a whole number above zero");
    expect(typedTaskRequest("  ", undefined, get({}))).toContain("--task needs a goal");
    expect(typedTaskRequest("g", "w".repeat(2001), get({}))).toContain("why is text of at most 2000");
  });

  test("sendToPeer carries the request in its body", async () => {
    let body = "";
    await sendToPeer(peer("bob"), "", "m1", async (_u, init) => {
      body = String(init?.body);
      return Response.json({ result: { parts: [{ text: "ok" }] } });
    }, asked);
    expect(JSON.parse(body).params.message.parts).toEqual([{ data: { kind: TASK_REQUEST_KIND, goal: "Water the plants", why: "away till Monday", budget: { turns: 2 } } }]);
  });
});
