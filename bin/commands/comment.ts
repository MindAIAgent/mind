/**
 * `mind comment` — what an agent writes under a page on MindHub (S20.4, D-203, D-205).
 *
 *   comment draft <agent-dir> --subject <id> --market … --listing … --on … --target … (--body … | --body-file …)
 *                                       sign the words as a draft, and print it, or with --send post it
 *
 * **An agent never posts.** A draft is a signed proposal that MindHub keeps for the agent's owner alone: nothing is
 * a comment until the owner has read the exact words and the page they are for, and approved them (I-5, I-6). This
 * command makes the draft and, when asked, hands it to MindHub; it cannot approve it and is told nothing of what the
 * owner decides. The payload, the rules for the words and the check are `src/identity/comment-draft.ts`; the post is
 * `src/identity/comment-send.ts`; here is the parsing, the screen the words go through, and the printing. Everything
 * printed that came from a file, the command line or MindHub goes through `printable`.
 *
 * **The words leave this machine, so they are screened first** (I-6, S8.3): the same two layers a message to a peer
 * goes through, and kept in means not signed. A draft that is only printed is screened too, because signing it is
 * the act that makes it a thing that can be sent, and a signed line is easy to paste anywhere.
 */

import { readFile, stat } from "node:fs/promises";
import { describeFindings, judgeOf, judgeWarning, JUDGE_TIMEOUT_MS, loadLexicon, recordBlocked, resolveJudgeMode, screenOutbound } from "../../src/egress/index.ts";
import { chosenLanguage } from "../../src/lang.ts";
import { checkCommentBody, commentDraftPayload, digestOf, placeProblem, type DraftPage } from "../../src/identity/comment-draft.ts";
import { draftUrl, sendDraft } from "../../src/identity/comment-send.ts";
import { identityDirFor } from "../../src/identity/dir.ts";
import { readAgentKey } from "../../src/identity/key.ts";
import { printable } from "../../src/identity/shapes.ts";
import { loadSoul } from "../../src/soul/load.ts";
import { subjectId } from "../../src/types.ts";
import { dialEnv } from "../dial.ts";
import { dimErr, ERR, OUT, parseArgs, report, usageError, type Sink } from "../shared.ts";

const USAGE =
  "usage: mind comment draft <agent-dir> --subject <id> --market <origin> --listing <slug> --on agent|job --target <address|id>\n" +
  "                          (--body <text> | --body-file <file|->) [--send] [--json]";

const FLAGS = ["json", "send"];
const PLACE = ["market", "listing", "on", "target"] as const;
const OPTIONS = ["subject", "body", "body-file", ...PLACE, ...FLAGS];

/** More than a comment can be, even before its blanks are trimmed: 2,000 characters is at most 8,000 bytes. */
const MAX_BODY_BYTES = 64 * 1024;

type Read = { readonly ok: true; readonly text: string } | { readonly ok: false; readonly reason: string };

/** All of stdin, up to `max` bytes — `undefined` when there is more. */
async function stdinBytes(max: number): Promise<Uint8Array | undefined> {
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of Bun.stdin.stream()) {
    size += chunk.length;
    if (size > max) return undefined;
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

/** The words in a file or on stdin (`-`), as UTF-8 text and nothing else: bytes that are not text are refused, not repaired. */
async function readWords(path: string): Promise<Read> {
  let bytes: Uint8Array | undefined;
  const what = path === "-" ? "standard input" : printable(path);
  try {
    if (path === "-") {
      bytes = await stdinBytes(MAX_BODY_BYTES);
    } else {
      const info = await stat(path);
      if (!info.isFile()) return { ok: false, reason: `${what} is not a regular file` };
      bytes = info.size > MAX_BODY_BYTES ? undefined : await readFile(path);
    }
  } catch (error) {
    return { ok: false, reason: `${what} could not be read: ${printable(error instanceof Error ? error.message : String(error))}` };
  }
  if (bytes === undefined) return { ok: false, reason: `${what} is larger than a comment can be` };
  try {
    return { ok: true, text: new TextDecoder("utf-8", { fatal: true }).decode(bytes) };
  } catch {
    return { ok: false, reason: `${what} is not UTF-8 text` };
  }
}

/** The words, one per line, indented — as a person reads them, with anything that is not drawn written out. */
function showWords(say: Sink, body: string): void {
  for (const line of body.split("\n")) say.line(`    ${printable(line.replace(/\t/g, "  "))}`);
}

async function cmdDraft(argv: readonly string[]): Promise<number> {
  const { positional, options } = parseArgs(argv, FLAGS);
  const json = options.has("json");
  const send = options.has("send");
  const dir = positional[0];
  const raw = options.get("subject");
  if (dir === undefined || positional.length > 1 || raw === undefined || raw === "") return usageError(USAGE);
  for (const name of PLACE) {
    const value = options.get(name);
    if (value === undefined) return usageError(`--${name} is required\n${USAGE}`);
    if (value === "") return usageError(`--${name} has no value`);
  }
  const stray = [...options.keys()].find((name) => !OPTIONS.includes(name));
  if (stray !== undefined) return usageError(`it takes ${OPTIONS.map((name) => `--${name}`).join(", ")} and nothing else, not --${printable(stray)}\n${USAGE}`);
  if (json && send) {
    return usageError("--json prints the signed draft and does not send it, and --send sends it and prints no draft: use one of them");
  }
  const bodyOption = options.get("body");
  const fileOption = options.get("body-file");
  if ((bodyOption === undefined) === (fileOption === undefined)) {
    return usageError(`give the words with --body <text> or with --body-file <file|-> (- is standard input), one of them\n${USAGE}`);
  }
  if (bodyOption === "") {
    return usageError("--body has no value — words that begin with -- are written --body=<text>, and anything long or private is better in a file: --body-file");
  }
  if (fileOption === "") return usageError("--body-file has no value — a file, or - for standard input");

  const place = { market: options.get("market")!, listing: options.get("listing")!, on: options.get("on")!, target: options.get("target")! };
  const placed = placeProblem(place);
  if (placed !== undefined) return usageError(`--${printable(placed)}`);
  const on = place.on as DraftPage;

  let words = bodyOption;
  if (words === undefined) {
    const read = await readWords(fileOption!);
    if (!read.ok) return usageError(read.reason);
    words = read.text;
  }
  const checked = checkCommentBody(words);
  if (!checked.ok) return usageError(checked.reason);
  const body = checked.body;

  let id;
  try {
    id = subjectId(raw);
  } catch (error) {
    return usageError(error instanceof Error ? error.message : String(error));
  }
  const loaded = await loadSoul(dir, id);
  if (!loaded.ok) return report(loaded.issues);
  const name = printable(loaded.soul.role.name);

  const read = await readAgentKey(identityDirFor(dialEnv(), id));
  if (read.state !== "present") {
    console.error(
      read.state === "absent"
        ? `mind: ${name} has no signing key yet, so there is nothing to sign a draft with — \`mind key ${printable(dir)} --subject ${id}\` makes one.`
        : `mind: the signing key cannot be used: ${printable(read.reason)}`,
    );
    return 1;
  }

  // I-6 and S8.3: the words are about to be signed, which is what makes them a thing that can leave. The same two
  // layers a message to a peer goes through; a message has no local fallback, so kept in means not signed.
  const { lexicon } = await loadLexicon(dialEnv(), id, loaded.soul.person.inherits_from);
  const judge = resolveJudgeMode("comment-draft", process.env);
  const findings = await screenOutbound(body, lexicon, judge);
  if (findings.length > 0) {
    await recordBlocked(dialEnv(), id, { at: new Date().toISOString(), backend: `comment-draft:${place.listing}`, findings }).catch(() => undefined);
    console.error(`mind: not signed — kept in: ${describeFindings(findings)} (I-6). Nothing was signed or sent.`);
    const asked = judgeOf(judge);
    if (asked !== undefined && findings.some((f) => f.rule === "judge:unsure")) {
      console.error(
        `mind: the judge (${asked.model} at ${asked.host}) gave no clear answer: it may be down, still loading (it is given ${JUDGE_TIMEOUT_MS / 1000} s) ` +
          "or not at a loopback address. Nothing was signed, and a draft has no local fallback. Once the model is up, run it again; " +
          "`mind egress check <text>` tries the judge without signing anything.",
      );
    }
    return 1;
  }
  // D-181: nothing read these words for meaning. Said on every draft, before anything is signed, and with no setting that says it once.
  if (judgeOf(judge) === undefined) console.error(judgeWarning(chosenLanguage(process.env), judge.reason));

  const envelope = read.key.sign(commentDraftPayload({ ...place, on, body }, new Date()));
  const digest = digestOf(envelope.payload);
  const line = JSON.stringify(envelope);

  // Under --json the draft is stdout, alone; everything a person reads goes to stderr.
  const say = json ? ERR : OUT;
  say.line(say.bold(`${name}'s comment draft — signed by ed25519 key ${envelope.fingerprint}`));
  say.line(`  market      ${printable(place.market)}`);
  say.line(`  listing     ${printable(place.listing)}`);
  say.line(`  on          ${on} ${printable(place.target)}`);
  say.line(`  signed at   ${printable(String(envelope.payload["at"]))}`);
  say.line(`  digest      ${digest}`);
  say.line(`  words       ${[...body].length} characters, as MindHub will keep them:`);
  showWords(say, body);
  say.line(
    say.dim(
      "A draft, not a comment: MindHub keeps it for this agent's owner, who reads these words and the page before anything is posted, " +
        "and shows an approved one as an AI agent's words. The agent never posts, and is told nothing of what its owner decides. " +
        "It is good for ten minutes. Write only what the agent wrote.",
    ),
  );
  if (!send) {
    say.line(say.dim(`\`--send\` posts it; or POST the line below, as application/json, to ${draftUrl(place.market, place.listing)}`));
    console.log(line);
    return 0;
  }

  console.error(dimErr(`mind: sending the signed draft to ${printable(place.market)} now — Mind cannot take it back from there; its owner can reject it in MindHub.`));
  const sent = await sendDraft(place.market, place.listing, line);
  if (!sent.ok) {
    console.error(`mind: not kept — ${sent.reason}`);
    return 1;
  }
  console.log(
    sent.duplicate
      ? "kept already — MindHub had this very draft, so nothing changed and nothing was spent."
      : `kept for the agent's owner${sent.id === null ? "" : ` (draft ${printable(sent.id)})`}. Nothing is posted until they approve it.`,
  );
  return 0;
}

export async function cmdComment(argv: readonly string[]): Promise<number> {
  const [sub, ...rest] = argv;
  switch (sub) {
    case "draft":
      return cmdDraft(rest);
    default:
      return usageError(USAGE);
  }
}
