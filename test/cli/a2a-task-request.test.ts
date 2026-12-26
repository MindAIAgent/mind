/**
 * S18.10 (D-216) end to end, through the binary: a peer's task request sent to `mind a2a serve` becomes a proposal
 * and nothing else — no task exists until a person says yes, and the yes queues exactly one (S18.11, D-215).
 *
 * Every run gets a temporary `HOME` and state roots and a `PATH` holding only `bun`; the listener is on a free
 * loopback port and is stopped by its own handle. No model is asked and nothing leaves the machine.
 */

import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, readdirSync } from "node:fs";
import { cp, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { TASK_REQUEST_KIND } from "../../src/a2a/message.ts";
import { a2aDirFor, newToken, writePeers, type Peer } from "../../src/a2a/peers.ts";
import { ledgerDir, monthFileName } from "../../src/ledger/store.ts";
import { describeProposal, ensureProposalsDir, readProposals, writeProposal, type Proposal } from "../../src/decide/proposals.ts";
import { subjectId } from "../../src/types.ts";
import { barePath, BUN } from "../support/bare-path.ts";
import { waitFor } from "../support/wait.ts";

const ROOT = join(import.meta.dir, "..", "..");
const BIN = join(ROOT, "bin", "mind.ts");
const SUBJECT = "example";

const scratch: string[] = [];
const children: { kill: (signal: "SIGTERM") => void; exited: Promise<number>; reading: Promise<unknown> }[] = [];
afterEach(async () => {
  for (const child of children.splice(0)) {
    child.kill("SIGTERM");
    await child.exited;
    await child.reading;
  }
  for (const d of scratch.splice(0)) await rm(d, { recursive: true, force: true });
});

async function setup() {
  const home = await mkdtemp(join(tmpdir(), "mind-a2a-task-"));
  scratch.push(home);
  const soul = join(home, "soul");
  await cp(join(ROOT, "test", "fixtures", "soul-valid"), soul, { recursive: true });
  const where = { home, env: { XDG_STATE_HOME: join(home, "state"), XDG_DATA_HOME: join(home, "data") } };
  const env: Record<string, string> = {
    HOME: home,
    PATH: await barePath(home),
    ...where.env,
    MIND_NO_UPDATE_CHECK: "1",
    OLLAMA_HOST: "http://127.0.0.1:1",
    MIND_QDRANT_URL: "http://127.0.0.1:9",
  };
  const run = async (args: readonly string[]) => {
    const child = Bun.spawn([BUN, "run", BIN, ...args], { cwd: ROOT, env, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
    const stdout = await new Response(child.stdout).text();
    const stderr = await new Response(child.stderr).text();
    await child.exited;
    return { code: child.exitCode ?? -1, stdout, stderr };
  };
  const tasks = join(home, "data", "mind", SUBJECT, "personal", "tasks");
  return { home, soul, env, where, run, tasks, subject: subjectId(SUBJECT) };
}

type Setup = Awaited<ReturnType<typeof setup>>;

function collect(stream: ReadableStream<Uint8Array>, into: { text: string }): Promise<void> {
  return (async () => {
    const decoder = new TextDecoder();
    for await (const chunk of stream) into.text += decoder.decode(chunk, { stream: true });
  })();
}

async function serve(t: Setup): Promise<string> {
  const child = Bun.spawn([BUN, "run", BIN, "a2a", "serve", t.soul, "--subject", SUBJECT, "--port", "0"], { cwd: ROOT, env: t.env, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
  const out = { text: "" };
  const err = { text: "" };
  children.push({ kill: (signal) => child.kill(signal), exited: child.exited, reading: Promise.all([collect(child.stdout, out), collect(child.stderr, err)]) });
  const banner = /listening for A2A at (http:\/\/\S+)/;
  await waitFor(() => banner.test(out.text) || child.exitCode !== null);
  const url = banner.exec(out.text)?.[1];
  expect(url, `the listener never said where it listens: ${out.text}${err.text}`).toBeDefined();
  return url!;
}

const asking = (messageId: string, data: Record<string, unknown>) => ({
  jsonrpc: "2.0",
  id: 1,
  method: "SendMessage",
  params: { message: { role: "ROLE_USER", messageId, parts: [{ text: "could you take this on?" }, { data: { kind: TASK_REQUEST_KIND, ...data } }] } },
});

async function ack(url: string, token: string, body: unknown): Promise<string> {
  const response = await fetch(url, { method: "POST", headers: { authorization: `Bearer ${token}` }, body: JSON.stringify(body) });
  const json = (await response.json()) as { result?: { parts: { text: string }[] }; error?: { message: string } };
  expect(json.error).toBeUndefined();
  return json.result!.parts[0]!.text;
}

async function proposals(t: Setup): Promise<Proposal[]> {
  const dir = await ensureProposalsDir(t.where, t.subject);
  if (!dir.ok) throw new Error(dir.reason);
  return (await readProposals(dir.path)).proposals.map((stored) => stored.proposal);
}

describe("a peer asks for a task over A2A (S18.10)", () => {
  test("it is filed as a proposal and nothing runs; the same request waiting is not filed again; the yes queues exactly one task", async () => {
    const t = await setup();
    const bob: Peer = { name: "bob", endpoint: "http://127.0.0.1:9/", inboundToken: newToken(), outboundToken: null, addedBy: "test", addedAt: "2026-12-25T00:00:00Z" };
    await writePeers(a2aDirFor(t.where, t.subject), [bob]);
    const url = await serve(t);

    const first = await ack(url, bob.inboundToken, asking("r-1", { goal: "Sort the receipts folder", why: "tax week", budget: { turns: 4, minutes: 15 } }));
    expect(first).toContain("The task request was filed as a proposal: nothing runs unless a person says yes.");
    expect(existsSync(t.tasks) ? readdirSync(t.tasks) : []).toEqual([]);
    const filed = await proposals(t);
    expect(filed).toHaveLength(1);
    expect(filed[0]).toMatchObject({ what: "Sort the receipts folder", filedBy: "peer", fromPeer: "bob", decision: null, action: { kind: "task", turns: 4, minutes: 15, tokens: null } });
    // The ledger holds what arrived, the request included, in the words an outgoing one is recorded in (AC5).
    const month = await Bun.file(join(ledgerDir(t.where, t.subject), monthFileName(new Date()))).text();
    expect(month).toContain("[task request] Sort the receipts folder");

    // The same goal again while it waits, as a new message: the owner has it already, so it is not filed again.
    const again = await ack(url, bob.inboundToken, asking("r-2", { goal: "sort the receipts folder" }));
    expect(again).toContain("The task request was not filed again: the owner has this request already.");
    // A request it cannot read is said, and not filed.
    const odd = await ack(url, bob.inboundToken, asking("r-3", { goal: "x", run: "now" }));
    expect(odd).toContain("The task request was not filed: the task request has fields this agent does not know: run.");
    expect(await proposals(t)).toHaveLength(1);

    const yes = await t.run(["proposal", "decide", filed[0]!.id, t.soul, "--subject", SUBJECT, "--approve", "--via", "web"]);
    expect(yes.code).toBe(0);
    const task = /Queued as task (t-[0-9a-f]{8})/.exec(yes.stderr)?.[1];
    expect(task, yes.stderr).toBeDefined();
    expect(readdirSync(t.tasks)).toEqual([task!]);
    const record = JSON.parse(await readFile(join(t.tasks, task!, "task.json"), "utf8")) as Record<string, unknown>;
    expect(record).toMatchObject({ status: "queued", goal: "Sort the receipts folder", budget: { turns: 4, minutes: 15, tokens: null } });

    // Once answered yes, asking again is a new question for a new yes — never a second run of the first (D-215).
    const later = await ack(url, bob.inboundToken, asking("r-4", { goal: "Sort the receipts folder" }));
    expect(later).toContain("filed as a proposal");
    expect((await proposals(t)).filter((p) => p.decision === null)).toHaveLength(1);
    expect(readdirSync(t.tasks)).toEqual([task!]);
  }, 60_000);

  test("`mind a2a send --task` asks a peer, and the peer files it as a proposal from the sender", async () => {
    const t = await setup();
    const bob: Peer = { name: "bob", endpoint: "http://127.0.0.1:9/", inboundToken: newToken(), outboundToken: null, addedBy: "test", addedAt: "2026-12-25T00:00:00Z" };
    await writePeers(a2aDirFor(t.where, t.subject), [bob]);
    const url = await serve(t);
    // The agent talks to its own listener as "bob": the endpoint is that listener, the token the one it accepts.
    await writePeers(a2aDirFor(t.where, t.subject), [{ ...bob, endpoint: url, outboundToken: bob.inboundToken }]);
    const usage = await t.run(["a2a", "send", t.soul, "--subject", SUBJECT, "--to", "bob", "--why", "no task"]);
    expect(usage.code).toBe(2);
    const sent = await t.run(["a2a", "send", t.soul, "--subject", SUBJECT, "--to", "bob", "--task", "Water the plants", "--why", "away till Monday", "--budget-turns", "2"]);
    expect(sent.code, sent.stderr).toBe(0);
    expect(sent.stdout).toContain("filed as a proposal");
    const [filed] = await proposals(t);
    expect(filed).toMatchObject({ what: "Water the plants", why: "bob asked over A2A: away till Monday", filedBy: "peer", fromPeer: "bob", action: { kind: "task", turns: 2 } });
  }, 60_000);

  test("a peer's proposal filed again keeps the peer and the task it asked for", async () => {
    const t = await setup();
    const dir = await ensureProposalsDir(t.where, t.subject);
    if (!dir.ok) throw new Error(dir.reason);
    const asked = describeProposal({ id: crypto.randomUUID(), subject: t.subject, at: new Date("2026-12-24T09:00:00Z"), what: "Tidy the invoices", why: "bob asked for this over A2A.", impact: "i", filedBy: "peer", fromPeer: "bob", task: { turns: 2, minutes: 5, tokens: null } });
    // An approval that names no action (D-153): `turn` will not run it, and it may be filed again for a new yes.
    await writeProposal(dir.path, { ...asked, decision: { outcome: "approved", at: "2026-12-24T10:00:00Z", by: "Owner", note: null } });
    const refiled = await t.run(["proposal", "new", t.soul, "--subject", SUBJECT, "--refile", asked.id]);
    expect(refiled.code, refiled.stderr).toBe(0);
    const fresh = (await proposals(t)).find((p) => p.id === refiled.stdout.trim());
    expect(fresh).toMatchObject({ what: "Tidy the invoices", filedBy: "peer", fromPeer: "bob", decision: null, action: { kind: "task", turns: 2, minutes: 5, tokens: null } });
  }, 60_000);
});
