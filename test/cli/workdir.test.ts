/**
 * `mind workdir check` end to end: the question a turn asks before it sends anything, asked of a folder before a
 * window saves it as a workspace's work folder (D-163, mind-dev #53).
 */

import { afterEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BUN } from "../support/bare-path.ts";

const BIN = join(import.meta.dir, "..", "..", "bin", "mind.ts");
const scratch: string[] = [];
afterEach(async () => {
  for (const dir of scratch.splice(0)) await rm(dir, { recursive: true, force: true });
});

async function home(): Promise<string> {
  const made = await mkdtemp(join(tmpdir(), "mind-workdir-check-"));
  scratch.push(made);
  return made;
}

function check(args: readonly string[], cwd: string, env: Record<string, string>) {
  const child = Bun.spawn([BUN, "run", BIN, "workdir", "check", ...args], {
    cwd,
    env: { HOME: cwd, PATH: process.env["PATH"] ?? "", XDG_STATE_HOME: join(cwd, "state"), XDG_DATA_HOME: join(cwd, "data"), ...env },
    stdout: "pipe",
    stderr: "pipe",
  });
  return child;
}

describe("mind workdir check", () => {
  test("a plain folder may be worked in, and it says so", async () => {
    const made = await home();
    const folder = join(made, "project");
    await mkdir(folder);
    const child = check([folder], made, {});
    const [out, err] = [await new Response(child.stdout).text(), await new Response(child.stderr).text()];
    expect(await child.exited, err).toBe(0);
    expect(out).toContain("a writing turn may start here");
  }, 30_000);

  test("a directory that holds a protected place is refused as well as one inside it", async () => {
    const made = await home();
    const owner = join(made, "owner");
    const xdg = join(made, "xdg"); // outside the home, so what it holds is what the fixed places name
    await mkdir(join(owner, ".secrets"), { recursive: true });
    await mkdir(xdg, { recursive: true });
    const holding = check([owner], owner, { XDG_STATE_HOME: join(xdg, "state"), XDG_DATA_HOME: join(xdg, "data") });
    const why = await new Response(holding.stderr).text();
    expect(await holding.exited).toBe(1);
    // Whichever place comes first in the list — the app's data folder since D-223, or ~/.secrets — the sentence is the
    // engine's own and names one of them.
    expect(why).toMatch(/contains (the desktop app's data folder|~\/\.secrets)/);
    expect(why).toContain("(D-163)");
  }, 30_000);

  test("a folder inside ~/.secrets is refused, and --json says the same in one object", async () => {
    const made = await home();
    const secrets = join(made, ".secrets");
    await mkdir(secrets, { recursive: true });
    await writeFile(join(secrets, "keep"), "x");
    const plain = check([secrets], made, {});
    expect(await plain.exited).toBe(1);
    expect(await new Response(plain.stderr).text()).toContain("lies inside ~/.secrets");
    const json = check([secrets, "--json"], made, {});
    const out = await new Response(json.stdout).text();
    expect(await json.exited).toBe(1);
    const answer = JSON.parse(out) as { folder: string; ok: boolean; reason: string | null };
    expect(answer.ok).toBe(false);
    expect(answer.folder).toBe(secrets);
    expect(answer.reason).toContain("lies inside ~/.secrets");
  }, 30_000);
});
