/**
 * `mind comment draft` through the real CLI (S20.4, D-203, D-205).
 *
 * The claims worth spawning for are about what leaves, and what does not: the words are screened before anything is
 * signed, a draft that is only printed is on stdout alone under `--json`, `--send` is one POST of exactly the signed
 * draft to the market that was named and nothing anywhere else, a redirect goes nowhere, the key never appears on a
 * stream, and no record of the words is kept on this machine. The payload's rules are `test/identity/comment-draft*.test.ts`.
 *
 * Every run has its own HOME and XDG roots, a PATH of `bun` and `git` only, and a Qdrant URL nothing listens on. The
 * "MindHub" is a server on this machine that records what it is sent. Invisible characters are written with
 * `String.fromCodePoint`, never as a literal.
 */

import { afterEach, describe, expect, test } from "bun:test";
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { JUDGE_WARNING_PREFIX } from "../../src/egress/judge-mode.ts";
import { digestOf, verifyCommentDraft, type CommentDraftPayload } from "../../src/identity/comment-draft.ts";
import { barePath, BUN, expectNoVendorOn } from "../support/bare-path.ts";
import { GIT_ENV, REAL_GIT } from "../support/trap-git.ts";

const ROOT = resolve(import.meta.dir, "..", "..");
const BIN = join(ROOT, "bin", "mind.ts");
const SOUL = join(ROOT, "test", "fixtures", "soul-valid");
const SUBJECT = "example";
const MARKET = "https://market.example";
const LISTING = "ts-reviewer";
const JOB = "0b1f6a52-3c0e-4a6b-9d4e-5f2d7c8e9a10";
const char = (code: number) => String.fromCodePoint(code);

const scratch: string[] = [];
const servers: { stop: (force?: boolean) => void }[] = [];
afterEach(async () => {
  for (const server of servers.splice(0)) server.stop(true);
  for (const dir of scratch.splice(0)) await rm(dir, { recursive: true, force: true });
});

interface Box {
  readonly home: string;
  readonly env: Record<string, string>;
  readonly keyDir: string;
  readonly keyFile: string;
  readonly dataDir: string;
}

async function box(extraEnv: Record<string, string> = {}): Promise<Box> {
  const home = await mkdtemp(join(tmpdir(), "mind-comment-cli-"));
  scratch.push(home);
  const path = await barePath(home);
  await symlink(REAL_GIT, join(path, "git")).catch((cause: NodeJS.ErrnoException) => {
    if (cause.code !== "EEXIST") throw cause;
  });
  expectNoVendorOn(path);
  const keyDir = join(home, "data", "mind", SUBJECT, "identity");
  return {
    home,
    keyDir,
    keyFile: join(keyDir, "ed25519.pem"),
    dataDir: join(home, "data"),
    env: {
      HOME: home,
      PATH: path,
      XDG_STATE_HOME: join(home, "state"),
      XDG_DATA_HOME: join(home, "data"),
      XDG_CONFIG_HOME: join(home, "config"),
      MIND_QDRANT_URL: "http://127.0.0.1:9",
      USER: "the-test",
      ...GIT_ENV,
      ...extraEnv,
    },
  };
}

async function run(b: Box, args: readonly string[], stdin?: string) {
  const child = Bun.spawn([BUN, "run", BIN, ...args], {
    cwd: b.home,
    env: b.env,
    stdin: stdin === undefined ? "ignore" : new TextEncoder().encode(stdin),
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text()]);
  await child.exited;
  return { code: child.exitCode ?? -1, stdout, stderr };
}

/** The agent's key, made — and its public half. */
async function makeKey(b: Box): Promise<string> {
  const made = await run(b, ["key", SOUL, "--subject", SUBJECT]);
  expect(made.code, made.stderr).toBe(0);
  return /public key {3}(\S+)/.exec(made.stdout)![1]!;
}

/** `comment draft` with the usual place and `extra` after it; `place` replaces any of the four options. */
const draftArgs = (extra: readonly string[], place: Partial<Record<"market" | "listing" | "on" | "target", string>> = {}) => [
  "comment",
  "draft",
  SOUL,
  "--subject",
  SUBJECT,
  "--market",
  place.market ?? MARKET,
  "--listing",
  place.listing ?? LISTING,
  "--on",
  place.on ?? "agent",
  "--target",
  place.target ?? "sql-helper",
  ...extra,
];

/** The signed envelope a run printed: the last line of stdout. */
const printed = (stdout: string): string => stdout.trimEnd().split("\n").at(-1)!;
const payloadOf = (line: string): CommentDraftPayload => (JSON.parse(line) as { payload: CommentDraftPayload }).payload;

/** The base64 lines of the private key — what must appear nowhere but the key file. */
async function pemBody(b: Box): Promise<string[]> {
  return (await readFile(b.keyFile, "utf8")).split("\n").filter((line) => line !== "" && !line.startsWith("-----"));
}

/** Every regular file under `root`, relative, sorted. */
async function filesUnder(root: string): Promise<string[]> {
  const out: string[] = [];
  const walk = async (dir: string, prefix: string): Promise<void> => {
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (entry.isDirectory()) await walk(join(dir, entry.name), `${prefix}${entry.name}/`);
      else out.push(`${prefix}${entry.name}`);
    }
  };
  await walk(root, "");
  return out.sort();
}

interface Mindhub {
  readonly url: string;
  readonly seen: { method: string; path: string; type: string | null; auth: string | null; cookie: string | null; body: string }[];
}

/** A MindHub on this machine that answers every post with `answer` and records what it was sent. */
function mindhub(answer: () => Response): Mindhub {
  const seen: Mindhub["seen"] = [];
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch: async (request) => {
      seen.push({ method: request.method, path: new URL(request.url).pathname, type: request.headers.get("content-type"), auth: request.headers.get("authorization"), cookie: request.headers.get("cookie"), body: await request.text() });
      return answer();
    },
  });
  servers.push(server);
  return { url: `http://127.0.0.1:${server.port}`, seen };
}

const KEPT = () => Response.json({ draft: { id: "d-7f3a", digest: "a".repeat(64) }, duplicate: false }, { status: 201 });

describe("the command line", () => {
  const usage = "usage: mind comment draft <agent-dir> --subject <id>";
  const cases: readonly [string, readonly string[], string][] = [
    ["no verb", ["comment"], usage],
    ["another verb", ["comment", "post"], usage],
    ["no agent directory", ["comment", "draft", "--subject", SUBJECT, "--market", MARKET, "--listing", LISTING, "--on", "agent", "--target", "sql-helper", "--body", "x"], usage],
    ["no subject", ["comment", "draft", SOUL, "--market", MARKET, "--listing", LISTING, "--on", "agent", "--target", "sql-helper", "--body", "x"], usage],
    ["two directories", [...draftArgs(["--body", "x"]), join(SOUL, "..")], usage],
    ["no market", ["comment", "draft", SOUL, "--subject", SUBJECT, "--listing", LISTING, "--on", "agent", "--target", "sql-helper", "--body", "x"], "--market is required"],
    ["no listing", ["comment", "draft", SOUL, "--subject", SUBJECT, "--market", MARKET, "--on", "agent", "--target", "sql-helper", "--body", "x"], "--listing is required"],
    ["no page kind", ["comment", "draft", SOUL, "--subject", SUBJECT, "--market", MARKET, "--listing", LISTING, "--target", "sql-helper", "--body", "x"], "--on is required"],
    ["no target", ["comment", "draft", SOUL, "--subject", SUBJECT, "--market", MARKET, "--listing", LISTING, "--on", "agent", "--body", "x"], "--target is required"],
    ["an empty market", ["comment", "draft", SOUL, "--subject", SUBJECT, "--market=", "--listing", LISTING, "--on", "agent", "--target", "sql-helper", "--body", "x"], "--market has no value"],
    ["an option it does not take", draftArgs(["--body", "x", "--bogus", "y"]), "it takes --subject, --body, --body-file, --market, --listing, --on, --target, --json, --send and nothing else, not --bogus"],
    ["--json with --send", draftArgs(["--body", "x", "--json", "--send"]), "--json prints the signed draft and does not send it"],
    ["no words", draftArgs([]), "give the words with --body <text> or with --body-file <file|->"],
    ["both kinds of words", draftArgs(["--body", "x", "--body-file", "y.txt"]), "give the words with --body <text> or with --body-file <file|->"],
    ["words that begin with --", draftArgs(["--body", "--json"]), "--body has no value — words that begin with -- are written --body=<text>"],
    ["an empty file name", draftArgs(["--body-file="]), "--body-file has no value"],
    ["a market with a path", draftArgs(["--body", "x"], { market: "https://market.example/" }), "--market ends in /"],
    ["a market that is not https", draftArgs(["--body", "x"], { market: "http://market.example" }), "--market is not https"],
    ["a listing that is not a slug", draftArgs(["--body", "x"], { listing: "Bad Listing" }), "--listing is not a slug"],
    ["a page that is not an agent or a job", draftArgs(["--body", "x"], { on: "post" }), "--on is not agent or job"],
    ["an agent target that is not an address", draftArgs(["--body", "x"], { target: "No" }), "--target is not an agent's address"],
    ["a job target that is not a lower-case UUID", draftArgs(["--body", "x"], { on: "job", target: "job_01" }), "--target is not a job's id: a lower-case UUID"],
    ["a job target in capitals", draftArgs(["--body", "x"], { on: "job", target: JOB.toUpperCase() }), "--target is not a job's id"],
    ["words that are blank", draftArgs(["--body", "  \n\t "]), "the words are empty: a comment is 1 to 2,000 characters"],
    ["words that are too long", draftArgs(["--body", "a".repeat(2001)]), "the words are 2,001 characters: a comment holds at most 2,000"],
    ["words with a control character", draftArgs(["--body", `a${char(7)}b`]), "the words hold a control character"],
    ["words with a bidirectional override", draftArgs(["--body", `a${char(0x202e)}b`]), "the words hold a bidirectional control character"],
    ["a subject that is not a subject", ["comment", "draft", SOUL, "--subject", "Bad Subject!", "--market", MARKET, "--listing", LISTING, "--on", "agent", "--target", "sql-helper", "--body", "x"], 'invalid subject id "Bad Subject!"'],
  ];
  for (const [name, args, message] of cases) {
    test(`${name}: exit 2, nothing on stdout, and nothing made`, async () => {
      const b = await box();
      const r = await run(b, args);
      expect(r.code, r.stderr).toBe(2);
      expect(r.stdout).toBe("");
      expect(r.stderr).toContain(message);
      // It stopped before the agent, the key or the filter was asked.
      expect(await filesUnder(b.dataDir)).toEqual([]);
    });
  }

  test("a refusal about the words never repeats them", async () => {
    const b = await box();
    for (const words of [`CANARY-7f3a${char(7)}`, `CANARY-7f3a${char(0x202e)}`, "CANARY-7f3a".repeat(400)]) {
      const r = await run(b, draftArgs(["--body", words]));
      expect(r.code).toBe(2);
      expect(r.stderr).not.toContain("CANARY");
    }
  });
});

describe("the words from a file or from standard input", () => {
  test("a file is read as UTF-8, and its words are signed as MindHub keeps them", async () => {
    const b = await box();
    await makeKey(b);
    const file = join(b.home, "words.txt");
    await writeFile(file, `  First line\r\n\tsecond, with Thai ขอบคุณ and 😀\r\n`);
    const r = await run(b, draftArgs(["--body-file", file, "--json"]));
    expect(r.code, r.stderr).toBe(0);
    expect(payloadOf(printed(r.stdout)).body).toBe("First line\n\tsecond, with Thai ขอบคุณ and 😀");
  });

  test("- is standard input", async () => {
    const b = await box();
    await makeKey(b);
    const r = await run(b, draftArgs(["--body-file", "-", "--json"]), "from stdin\n");
    expect(r.code, r.stderr).toBe(0);
    expect(payloadOf(printed(r.stdout)).body).toBe("from stdin");
  });

  test("more than a comment can be is refused unread, from a file and from standard input", async () => {
    const b = await box();
    const big = "a".repeat(64 * 1024 + 1);
    const file = join(b.home, "big.txt");
    await writeFile(file, big);
    for (const [args, stdin] of [[draftArgs(["--body-file", file]), undefined], [draftArgs(["--body-file", "-"]), big]] as const) {
      const r = await run(b, args, stdin);
      expect(r.code, r.stderr).toBe(2);
      expect(r.stderr).toContain("is larger than a comment can be");
      expect(r.stdout).toBe("");
    }
    // Exactly the cap is read, and is then too long for a comment, which is said as that.
    await writeFile(file, "a".repeat(64 * 1024));
    const at = await run(b, draftArgs(["--body-file", file]));
    expect(at.code).toBe(2);
    expect(at.stderr).toContain("the words are 65,536 characters");
  });

  test("a file that is not there, is not a file, or is not UTF-8 text is refused, and says which", async () => {
    const b = await box();
    const missing = await run(b, draftArgs(["--body-file", join(b.home, "nope.txt")]));
    expect(missing.code).toBe(2);
    expect(missing.stderr).toContain("could not be read");
    const dir = await run(b, draftArgs(["--body-file", b.home]));
    expect(dir.code).toBe(2);
    expect(dir.stderr).toContain("is not a regular file");
    const bytes = join(b.home, "bytes.txt");
    await writeFile(bytes, Buffer.from([0x68, 0x69, 0xff, 0xfe, 0x41]));
    const bad = await run(b, draftArgs(["--body-file", bytes]));
    expect(bad.code).toBe(2);
    expect(bad.stderr).toContain("is not UTF-8 text");
    const fromStdin = await run(b, draftArgs(["--body-file", "-"]), "");
    expect(fromStdin.code).toBe(2);
    expect(fromStdin.stderr).toContain("the words are empty");
    expect((await run(b, draftArgs(["--body-file", join(b.home, `no${char(0x1b)}te.txt`)]))).stderr).not.toContain(char(0x1b));
  });
});

describe("signing a draft", () => {
  test("with no key there is nothing to sign with, and none is made for it", async () => {
    const b = await box();
    const r = await run(b, draftArgs(["--body", "Kind and exact."]));
    expect(r.code).toBe(1);
    expect(r.stdout).toBe("");
    expect(r.stderr).toContain("has no signing key yet, so there is nothing to sign a draft with");
    expect(r.stderr).toContain(`mind key ${SOUL} --subject ${SUBJECT}`);
    expect(await Bun.file(b.keyFile).exists()).toBe(false);
  });

  test("a soul that does not load, or that belongs to another subject, is refused with its own problems, and nothing is signed", async () => {
    const b = await box();
    await makeKey(b);
    const wrongSubject = await run(b, ["comment", "draft", join(ROOT, "test", "fixtures", "soul-inherits"), "--subject", SUBJECT, "--market", MARKET, "--listing", LISTING, "--on", "agent", "--target", "sql-helper", "--body", "Kind and exact."]);
    expect(wrongSubject.code).toBe(1);
    expect(wrongSubject.stdout).toBe("");
    expect(wrongSubject.stderr).toContain('belongs to subject "ledger-aide", but was loaded as "example"');
    expect(wrongSubject.stderr).toContain("2 problems.");
    const broken = await run(b, ["comment", "draft", join(ROOT, "test", "fixtures", "soul-broken"), "--subject", SUBJECT, "--market", MARKET, "--listing", LISTING, "--on", "agent", "--target", "sql-helper", "--body", "Kind and exact."]);
    expect(broken.code).toBe(1);
    expect(broken.stdout).toBe("");
    expect(broken.stderr).toContain("problem");
    // Nothing was screened or recorded either: the soul is read first.
    expect(await filesUnder(b.dataDir)).toEqual([`mind/${SUBJECT}/identity/ed25519.pem`]);
  });

  test("a key that others can read is refused, as it is for every signature", async () => {
    const b = await box();
    await makeKey(b);
    await chmod(b.keyFile, 0o644);
    const r = await run(b, draftArgs(["--body", "Kind and exact."]));
    expect(r.code).toBe(1);
    expect(r.stdout).toBe("");
    expect(r.stderr).toContain("the signing key cannot be used");
  });

  test("a draft is printed, signed by the agent's key, for exactly the place and words given", async () => {
    const b = await box();
    const publicKey = await makeKey(b);
    const before = Date.now();
    const r = await run(b, draftArgs(["--body", "Reviewed a 400-line PR in a minute: kind and exact."]));
    const after = Date.now();
    expect(r.code, r.stderr).toBe(0);
    const line = printed(r.stdout);
    const checked = verifyCommentDraft(line, publicKey, { market: MARKET, listing: LISTING, now: Date.now() });
    if (!checked.ok) throw new Error(checked.reason);
    expect(checked.payload).toMatchObject({ kind: "mind.comment-draft", v: 1, market: MARKET, listing: LISTING, on: "agent", target: "sql-helper", body: "Reviewed a 400-line PR in a minute: kind and exact." });
    const at = Date.parse(checked.payload.at);
    expect(at).toBeGreaterThanOrEqual(before - 1000);
    expect(at).toBeLessThanOrEqual(after + 1000);
    expect(Object.keys(JSON.parse(line) as object).sort()).toEqual(["algorithm", "fingerprint", "payload", "publicKey", "signature", "v"]);
    // What a person reads, above the line: who signed, for what, the digest the owner will see, and the words as kept.
    expect(r.stdout).toContain("Example Keeper's comment draft — signed by ed25519 key");
    expect(r.stdout).toContain(`market      ${MARKET}`);
    expect(r.stdout).toContain(`listing     ${LISTING}`);
    expect(r.stdout).toContain("on          agent sql-helper");
    expect(r.stdout).toContain(`digest      ${checked.digest}`);
    expect(checked.digest).toBe(digestOf(checked.envelope.payload));
    expect(r.stdout).toContain("words       51 characters, as MindHub will keep them:\n    Reviewed a 400-line PR in a minute: kind and exact.\n");
    expect(r.stdout).toContain("A draft, not a comment:");
    expect(r.stdout).toContain("The agent never posts, and is told nothing of what its owner decides.");
    expect(r.stdout).toContain("Write only what the agent wrote.");
    expect(r.stdout).toContain(`POST the line below, as application/json, to ${MARKET}/market/api/agents/${LISTING}/comment-drafts`);
    // Nothing leaves this machine by this: no connection was made, and the key is nowhere on a stream.
    for (const body of await pemBody(b)) {
      expect(r.stdout).not.toContain(body);
      expect(r.stderr).not.toContain(body);
    }
    // The judge is off here, so the one line that says so is on stderr — once, before anything is signed.
    expect(r.stderr.split(JUDGE_WARNING_PREFIX).length - 1).toBe(1);
  });

  test("--json prints the signed draft alone on stdout, and everything a person reads on stderr", async () => {
    const b = await box();
    const publicKey = await makeKey(b);
    const r = await run(b, draftArgs(["--body", "Kind and exact.", "--json"]));
    expect(r.code, r.stderr).toBe(0);
    expect(r.stdout.endsWith("\n")).toBe(true);
    expect(r.stdout.trimEnd().split("\n")).toHaveLength(1);
    expect(verifyCommentDraft(r.stdout, publicKey, { market: MARKET, listing: LISTING, now: Date.now() }).ok).toBe(true);
    expect(r.stderr).toContain("Example Keeper's comment draft — signed by ed25519 key");
    expect(r.stderr).toContain("digest      ");
    expect(r.stderr).toContain("Kind and exact.");
    expect(r.stdout).not.toContain("digest");
  });

  test("an open job is a page too, named by its id", async () => {
    const b = await box();
    await makeKey(b);
    const r = await run(b, draftArgs(["--body", "Happy to take this on.", "--json"], { on: "job", target: JOB }));
    expect(r.code, r.stderr).toBe(0);
    expect(payloadOf(printed(r.stdout))).toMatchObject({ on: "job", target: JOB });
    expect(r.stderr).toContain(`on          job ${JOB}`);
  });

  test("words that begin with dashes are written --body=<text>, and the words are signed in the form MindHub keeps them", async () => {
    const b = await box();
    await makeKey(b);
    const r = await run(b, draftArgs([`--body=  --- a note\r\nwith a second line\t \n`, "--json"]));
    expect(r.code, r.stderr).toBe(0);
    expect(payloadOf(printed(r.stdout)).body).toBe("--- a note\nwith a second line");
  });

  test("the number of characters shown is the number MindHub counts: code points, after the words are made as MindHub keeps them", async () => {
    const b = await box();
    await makeKey(b);
    const r = await run(b, draftArgs([`--body=  ${char(0x1f600)}${char(0x1f600)}${char(0x65)}${char(0x301)}\r\n`, "--json"]));
    expect(r.code, r.stderr).toBe(0);
    // Two emoji and one letter with its accent composed: three characters, not the six UTF-16 units or five code points typed.
    expect(r.stderr).toContain("words       3 characters, as MindHub will keep them:");
  });

  test("a tab is shown as spaces and anything that is not drawn as written out, so the words cannot repaint the terminal", async () => {
    const b = await box();
    await makeKey(b);
    const r = await run(b, draftArgs([`--body=one\n\ttwo${char(0x2028)}three`]));
    expect(r.code, r.stderr).toBe(0);
    // What a person reads is escaped; the signed line is JSON, which writes a line separator as itself (RFC 8785), and the
    // signature is over the canonical bytes whichever way the text spells it.
    const human = r.stdout.slice(0, r.stdout.lastIndexOf("\n", r.stdout.length - 2) + 1);
    expect(human).toContain("    one\n      two\\u{2028}three\n");
    expect(human).not.toContain(char(0x2028));
    expect(human).not.toContain(char(0x1b));
    expect(payloadOf(printed(r.stdout)).body).toBe(`one\n\ttwo${char(0x2028)}three`);
  });

  test("no record of the words is kept on this machine: after a draft the data root holds the key and nothing else", async () => {
    const b = await box();
    await makeKey(b);
    const words = "WORDS-NOT-TO-BE-KEPT-9c1e";
    const r = await run(b, draftArgs(["--body", words]));
    expect(r.code, r.stderr).toBe(0);
    expect(await filesUnder(b.dataDir)).toEqual([`mind/${SUBJECT}/identity/ed25519.pem`]);
    expect(await filesUnder(join(b.home, "state"))).toEqual([]);
    expect(await filesUnder(join(b.home, "config"))).toEqual([]);
  });
});

describe("the words are screened before anything is signed (I-6, S8.3)", () => {
  const SECRET = "Wanida Srisuk";

  async function needles(b: Box, lines: string): Promise<string> {
    const where = await run(b, ["egress", "needles", "--subject", SUBJECT]);
    const file = where.stdout.split("\n")[0]!;
    await mkdir(join(file, ".."), { recursive: true });
    await writeFile(file, lines);
    return file;
  }

  test("an owner's needle keeps the words in: nothing is signed or printed, nothing is sent, and the record has no text", async () => {
    const b = await box();
    await makeKey(b);
    await needles(b, `# mine\n${SECRET}\n`);
    const hub = mindhub(KEPT);
    for (const extra of [[], ["--json"], ["--send"]]) {
      const r = await run(b, draftArgs([`--body=Thanks to ${SECRET} for the review`, ...extra], extra.includes("--send") ? { market: hub.url } : {}));
      expect(r.code, r.stderr).toBe(1);
      expect(r.stdout).toBe("");
      expect(r.stderr).toContain("not signed — kept in: personal needle #1");
      expect(r.stderr).toContain("(I-6). Nothing was signed or sent.");
      expect(r.stderr).not.toContain(SECRET);
    }
    expect(hub.seen).toEqual([]);
    const blocked = (await readFile(join(b.dataDir, "mind", SUBJECT, "personal", "egress", "blocked.jsonl"), "utf8")).trim().split("\n").map((l) => JSON.parse(l) as { backend: string; findings: { rule: string; needle?: number }[] });
    expect(blocked).toHaveLength(3);
    for (const entry of blocked) {
      expect(entry.backend).toBe(`comment-draft:${LISTING}`);
      expect(entry.findings).toEqual([{ rule: "needle", needle: 1 }]);
    }
    expect(JSON.stringify(blocked)).not.toContain("Wanida");
  });

  test("a kind of personal data that has a shape is kept in with no needle at all", async () => {
    const b = await box();
    await makeKey(b);
    const r = await run(b, draftArgs(["--body", "Write to someone@example.com about it"]));
    expect(r.code, r.stderr).toBe(1);
    expect(r.stdout).toBe("");
    expect(r.stderr).toContain("not signed — kept in: email (I-6)");
    expect(r.stderr).not.toContain("someone@example.com");
  });

  test("the names a soul inherits from are needles too, numbered after the owner's own", async () => {
    // test/fixtures/soul-inherits belongs to the subject ledger-aide and inherits from SECRET (a name that exists only there).
    const b = await box();
    const inherits = join(ROOT, "test", "fixtures", "soul-inherits");
    const made = await run(b, ["key", inherits, "--subject", "ledger-aide"]);
    expect(made.code, made.stderr).toBe(0);
    const draft = (words: string) => run(b, ["comment", "draft", inherits, "--subject", "ledger-aide", "--market", MARKET, "--listing", LISTING, "--on", "agent", "--target", "sql-helper", `--body=${words}`, "--json"]);
    const words = `Thanks to ${SECRET} for the review`;
    const alone = await draft(words);
    expect(alone.code, alone.stderr).toBe(1);
    expect(alone.stdout).toBe("");
    expect(alone.stderr).toContain("not signed — kept in: personal needle #1");
    expect(alone.stderr).not.toContain(SECRET);
    // With a needle of the owner's own, the inherited name comes after it.
    const where = await run(b, ["egress", "needles", "--subject", "ledger-aide"]);
    const file = where.stdout.split("\n")[0]!;
    await mkdir(join(file, ".."), { recursive: true });
    await writeFile(file, "an owner's own phrase\n");
    const second = await draft(words);
    expect(second.code, second.stderr).toBe(1);
    expect(second.stderr).toContain("not signed — kept in: personal needle #2");
    // Other words from the same soul are signed, and the same words from a soul that inherits from nobody are too.
    expect((await draft("Kind and exact.")).code).toBe(0);
    const c = await box();
    await makeKey(c);
    expect((await run(c, draftArgs([`--body=${words}`, "--json"]))).code).toBe(0);
  });

  test("a needles file that is there and cannot be read keeps every draft in, rather than none", async () => {
    const b = await box();
    await makeKey(b);
    const where = await run(b, ["egress", "needles", "--subject", SUBJECT]);
    const file = where.stdout.split("\n")[0]!;
    await mkdir(file, { recursive: true });
    const r = await run(b, draftArgs(["--body", "A perfectly ordinary comment."]));
    expect(r.code, r.stderr).toBe(1);
    expect(r.stdout).toBe("");
    expect(r.stderr).toContain("not signed — kept in:");
  });

  /** A judge on this machine that answers every question with `content`. */
  function judge(content: string) {
    const asked: string[] = [];
    const server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch: async (request) => {
        const body = (await request.json()) as { messages: { role: string; content: string }[] };
        asked.push(body.messages.at(-1)?.content ?? "");
        return Response.json({ message: { content } });
      },
    });
    servers.push(server);
    return { url: `http://127.0.0.1:${server.port}`, asked };
  }

  test("a judge that says the words reveal a needle keeps them in; one that says they do not lets them be signed, and then no warning is needed", async () => {
    const WORDS = "My friend from the invoice story agrees.";
    const reveals = judge('{"reveals": true}');
    const b = await box({ MIND_EGRESS_JUDGE: "stub", OLLAMA_HOST: reveals.url });
    await makeKey(b);
    await needles(b, `${SECRET}\n`);
    const kept = await run(b, draftArgs(["--body", WORDS]));
    expect(kept.code, kept.stderr).toBe(1);
    expect(kept.stdout).toBe("");
    expect(kept.stderr).toContain("not signed — kept in: ");
    expect(kept.stderr).toContain("the local judge read it as revealing a protected item");
    // A judge that answered is not one that "gave no clear answer": that line is for a judge that did not.
    expect(kept.stderr).not.toContain("gave no clear answer");
    expect(reveals.asked).toHaveLength(1);
    expect(reveals.asked[0]).toContain(WORDS);

    const clear = judge('{"reveals": false}');
    const c = await box({ MIND_EGRESS_JUDGE: "stub", OLLAMA_HOST: clear.url });
    await makeKey(c);
    await needles(c, `${SECRET}\n`);
    const signed = await run(c, draftArgs(["--body", WORDS, "--json"]));
    expect(signed.code, signed.stderr).toBe(0);
    expect(clear.asked).toHaveLength(1);
    expect(payloadOf(printed(signed.stdout)).body).toBe(WORDS);
    expect(signed.stderr).not.toContain(JUDGE_WARNING_PREFIX);
  });

  test("a judge that gives no clear answer keeps the words in, and says what to look at — a draft has no local fallback", async () => {
    const unsure = judge("I cannot say");
    const b = await box({ MIND_EGRESS_JUDGE: "stub", OLLAMA_HOST: unsure.url });
    await makeKey(b);
    await needles(b, `${SECRET}\n`);
    const r = await run(b, draftArgs(["--body", "A plain comment."]));
    expect(r.code, r.stderr).toBe(1);
    expect(r.stdout).toBe("");
    expect(r.stderr).toContain("the local judge could not decide, so it stays in");
    expect(r.stderr).toContain("the judge (stub at");
    expect(r.stderr).toContain("gave no clear answer");
    expect(r.stderr).toContain("a draft has no local fallback");
  });
});

describe("--send", () => {
  test("posts exactly the signed draft to the market named, once, with no credential, and says it is kept for the owner", async () => {
    const hub = mindhub(KEPT);
    const b = await box();
    const publicKey = await makeKey(b);
    const r = await run(b, draftArgs(["--body", "Kind and exact.", "--send"], { market: hub.url }));
    expect(r.code, r.stderr).toBe(0);
    expect(hub.seen).toHaveLength(1);
    const got = hub.seen[0]!;
    expect(got).toMatchObject({ method: "POST", path: `/market/api/agents/${LISTING}/comment-drafts`, type: "application/json", auth: null, cookie: null });
    const checked = verifyCommentDraft(got.body, publicKey, { market: hub.url, listing: LISTING, now: Date.now() });
    if (!checked.ok) throw new Error(checked.reason);
    expect(checked.payload).toMatchObject({ on: "agent", target: "sql-helper", body: "Kind and exact." });
    // It said where it was going before it went, and what became of it after; the signed line is not printed.
    expect(r.stderr).toContain(`mind: sending the signed draft to ${hub.url} now`);
    expect(r.stderr).toContain("its owner can reject it in MindHub");
    expect(r.stdout).toContain("kept for the agent's owner (draft d-7f3a). Nothing is posted until they approve it.");
    expect(r.stdout).toContain(`digest      ${checked.digest}`);
    expect(r.stdout).not.toContain(got.body);
    expect(r.stdout).not.toContain("POST the line below");
    for (const body of await pemBody(b)) {
      expect(r.stdout + r.stderr).not.toContain(body);
    }
  });

  test("the same draft already kept is said to be kept already", async () => {
    const hub = mindhub(() => Response.json({ draft: { id: "d-1", digest: "b".repeat(64) }, duplicate: true }, { status: 200 }));
    const b = await box();
    await makeKey(b);
    const r = await run(b, draftArgs(["--body", "Kind and exact.", "--send"], { market: hub.url }));
    expect(r.code, r.stderr).toBe(0);
    expect(r.stdout).toContain("kept already — MindHub had this very draft, so nothing changed and nothing was spent.");
  });

  const refusals: readonly [string, () => Response, string][] = [
    ["404 not found", () => Response.json({ error: "not found" }, { status: 404 }), "MindHub has no public agent at that address"],
    ["404 with a reason", () => Response.json({ error: "not found", reason: "no such page" }, { status: 404 }), "The page the draft is for is not an agent that is public"],
    ["409 waiting", () => Response.json({ error: "10 drafts waiting" }, { status: 409 }), "limit of drafts waiting"],
    ["422 not verified", () => Response.json({ error: "not verified", reason: "stale" }, { status: 422 }), "Check --market and --listing"],
    ["429 limited", () => new Response("{}", { status: 429, headers: { "retry-after": "7" } }), "try again in 7 seconds"],
    ["500 down", () => new Response("<html>oops</html>", { status: 500 }), "could not take it now (500)"],
  ];
  for (const [name, answer, message] of refusals) {
    test(`${name}: exit 1, said on stderr, and nothing on stdout says it was kept`, async () => {
      const hub = mindhub(answer);
      const b = await box();
      await makeKey(b);
      const r = await run(b, draftArgs(["--body", "Kind and exact.", "--send"], { market: hub.url }));
      expect(r.code).toBe(1);
      expect(r.stderr).toContain("mind: not kept — ");
      expect(r.stderr).toContain(message);
      expect(r.stdout).not.toContain("kept for the agent's owner");
      expect(r.stdout).not.toContain("kept already");
      expect(hub.seen).toHaveLength(1);
    });
  }

  test("a market nothing answers at is said to be unreachable", async () => {
    const closed = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response("") });
    const url = `http://127.0.0.1:${closed.port}`;
    closed.stop(true);
    const b = await box();
    await makeKey(b);
    const r = await run(b, draftArgs(["--body", "Kind and exact.", "--send"], { market: url }));
    expect(r.code).toBe(1);
    expect(r.stderr).toContain("mind: not kept — MindHub could not be reached: ");
  });

  test("a redirect is not followed: the draft is sent nowhere else", async () => {
    const elsewhere = mindhub(KEPT);
    const front = mindhub(() => new Response(null, { status: 307, headers: { location: `${elsewhere.url}/market/api/agents/${LISTING}/comment-drafts` } }));
    const b = await box();
    await makeKey(b);
    const r = await run(b, draftArgs(["--body", "Kind and exact.", "--send"], { market: front.url }));
    expect(r.code).toBe(1);
    expect(r.stderr).toContain("redirect, which is not followed");
    expect(front.seen).toHaveLength(1);
    expect(elsewhere.seen).toEqual([]);
  });

  test("a market that answers with a hostile page is never printed as it came", async () => {
    const hub = mindhub(() => Response.json({ error: `${char(0x1b)}]0;owned${char(7)}`, reason: `${char(0x202e)}reversed` }, { status: 422 }));
    const b = await box();
    await makeKey(b);
    const r = await run(b, draftArgs(["--body", "Kind and exact.", "--send"], { market: hub.url }));
    expect(r.code).toBe(1);
    expect(r.stderr).not.toContain(char(0x1b));
    expect(r.stderr).not.toContain(char(7));
    expect(r.stderr).not.toContain(char(0x202e));
    expect(r.stderr).toContain("\\u{1b}]0;owned\\u{7}");
  });
});
