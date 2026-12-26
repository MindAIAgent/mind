import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { deleteRefusal, installDeleteTripwire, runDeleteCheck, treeTooLarge } from "../../src/exec/delete-tripwire.ts";
import { fenceSupport } from "../../src/exec/fence.ts";
import { BUN } from "../support/bare-path.ts";

const context = { home: "/home/owner", redLines: ["/home/owner/.ssh"], cwd: "/work", real: (path: string) => path, tooMany: (path: string) => path === "/work/large" };
describe("deletion tripwire decision", () => {
  test("protects the owner home, ancestors and red lines", () => {
    for (const path of ["/", "/home", "/home/owner", "/home/owner/.ssh/key"]) expect(deleteRefusal("rm", [path], context)).toBeString();
    expect(deleteRefusal("rm", ["file"], context)).toBeUndefined();
  });
  test("a flag that takes no value never hides the target after it (review finding: `rm -r -f /` was let through)", () => {
    for (const args of [["-r", "-f", "/"], ["-f", "/home/owner"], ["-r", "-f", "/home/owner"], ["-n", "/home/owner/.ssh/key"], ["--recursive", "--force", "/"]]) {
      expect(deleteRefusal("rm", args, context), args.join(" ")).toBeString();
    }
    // The options that DO take a value still do: rsync's --exclude pattern is not a target, shred's -n count is not.
    expect(deleteRefusal("rsync", ["-a", "--delete", "--exclude", "/home", "source", "dest"], context)).toBeUndefined();
    expect(deleteRefusal("shred", ["-n", "3", "file"], context)).toBeUndefined();
    expect(deleteRefusal("shred", ["-n", "3", "/home/owner"], context)).toBeString();
  });
  test("counts expanded arguments and recursive trees", () => {
    expect(deleteRefusal("rm", Array.from({ length: 20 }, (_, i) => `f${i}`), context)).toBeUndefined();
    expect(deleteRefusal("rm", Array.from({ length: 21 }, (_, i) => `f${i}`), context)).toBeString();
    expect(deleteRefusal("rm", ["-rf", "large"], context)).toBeString();
    expect(deleteRefusal("rm", ["large"], context)).toBeUndefined();
  });
  test("checks find and rsync only when they delete", () => {
    expect(deleteRefusal("find", ["/home", "-print"], context)).toBeUndefined();
    expect(deleteRefusal("find", ["/home", "-delete"], context)).toBeString();
    expect(deleteRefusal("find", ["large", "-delete"], context)).toBeString();
    expect(deleteRefusal("find", ["/home", "-execdir", "rm", "{}", ";"], context)).toBeString();
    expect(deleteRefusal("rsync", ["-a", "/home"], context)).toBeUndefined();
    expect(deleteRefusal("rsync", ["-a", "--delete-after", "source", "/home"], context)).toBeString();
    for (const command of ["unlink", "shred", "rmdir"]) expect(deleteRefusal(command, ["/home"], context)).toBeString();
  });
});

describe.skipIf(!fenceSupport().ok)("tripwire through the real fence", () => {
  const scratch: string[] = [];
  afterEach(async () => { for (const path of scratch.splice(0)) await rm(path, { recursive: true, force: true }); });
  test("refuses a large recursive delete and permits a single file", async () => {
    const root = await mkdtemp(join(tmpdir(), "mind-tripwire-test-")); scratch.push(root);
    const canary = join(root, "canary"); await mkdir(canary);
    for (let i = 0; i < 201; i++) await writeFile(join(canary, `file${i}`), "x");
    const single = join(root, "single"); await writeFile(single, "x");
    expect(treeTooLarge(canary)).toBe(true);
    const entry = resolve(import.meta.dir, "../../bin/mind.ts");
    const path = process.env["PATH"] ?? "/usr/bin:/bin";
    const shims = await installDeleteTripwire({ home: join(root, "owner"), redLines: [] }, path, [BUN, "run", entry], tmpdir()); scratch.push(shims);
    const shell = `rm -rf "$1"; result=$?; rm "$2"; exit "$result"`;
    const script = `const p = Bun.spawnSync(["/bin/sh", "-c", ${JSON.stringify(shell)}, "sh", ${JSON.stringify(canary)}, ${JSON.stringify(single)}], {stdout:"inherit", stderr:"inherit"}); process.exit(p.exitCode);`;
    const child = Bun.spawn([BUN, "run", entry, "__fence", "--confine-reads", "--rw", root, "--ro", shims, "--", BUN, "-e", script], {
      cwd: root, env: { ...process.env, PATH: `${shims}:${path}`, MIND_NO_UPDATE_CHECK: "1" }, stdout: "pipe", stderr: "pipe",
    });
    const stderr = await new Response(child.stderr).text();
    expect(await child.exited, stderr).toBe(97);
    expect(stderr).toContain("stop and ask the person");
    expect(existsSync(join(canary, "file0"))).toBe(true);
    expect(existsSync(single)).toBe(false);
  }, 60_000);
});

// The shims run these in a process of their own, where bun's coverage measures nothing: so they are asked here, directly.
describe("the tree inspection and the check, asked directly", () => {
  const roots: string[] = [];
  afterEach(async () => { for (const path of roots.splice(0)) await rm(path, { recursive: true, force: true }); });
  const scratchDir = async (): Promise<string> => { const dir = await mkdtemp(join(tmpdir(), "mind-tripwire-direct-")); roots.push(dir); return dir; };

  test("a small tree is not too large, a missing path is not, and a path that cannot be inspected is", async () => {
    const root = await scratchDir();
    await mkdir(join(root, "small", "sub"), { recursive: true });
    await writeFile(join(root, "small", "a"), "x");
    await writeFile(join(root, "small", "sub", "b"), "x");
    expect(treeTooLarge(join(root, "small"))).toBe(false);
    expect(treeTooLarge(join(root, "small", "a"))).toBe(false);
    // Nothing there: nothing to delete. Below a regular file: it cannot be told apart from a path hiding something, so it stops.
    expect(treeTooLarge(join(root, "missing"))).toBe(false);
    expect(treeTooLarge(join(root, "small", "a", "below-a-file"))).toBe(true);
  });

  function check(argv: string[], cwd: string): { code: number; said: string[] } {
    const said: string[] = [];
    const spy = spyOn(console, "error").mockImplementation((...parts: unknown[]) => { said.push(parts.join(" ")); });
    try { return { code: runDeleteCheck(argv, cwd), said }; } finally { spy.mockRestore(); }
  }
  const config = (home: string): string => JSON.stringify({ home, redLines: [] });

  test("lets an ordinary deletion through without a word", async () => {
    const cwd = await scratchDir();
    expect(check([config("/home/nobody-here"), "rm", "file"], cwd)).toEqual({ code: 0, said: [] });
  });

  test("refuses the owner's home in the tripwire's words, with exit 97", async () => {
    const cwd = await scratchDir();
    const { code, said } = check([config("/home/nobody-here"), "rm", "-rf", "/home/nobody-here"], cwd);
    expect(code).toBe(97);
    expect(said).toHaveLength(1);
    expect(said[0]).toStartWith("mind deletion tripwire: ");
    expect(said[0]).toEndWith("; stop and ask the person before deleting.");
  });

  test("refuses what it cannot read: no configuration, a broken one, a relative home, no command, red lines that are not a list", async () => {
    const cwd = await scratchDir();
    const unreadable = [
      [],
      ["not json", "rm", "file"],
      [config("relative/home"), "rm", "file"],
      [config("/home/nobody-here")],
      [JSON.stringify({ home: "/home/nobody-here", redLines: "/etc" }), "rm", "file"],
    ];
    for (const argv of unreadable) {
      const { code, said } = check(argv, cwd);
      expect([JSON.stringify(argv), code, said]).toEqual([JSON.stringify(argv), 97, ["mind deletion tripwire: could not check the deletion; stop and ask the person."]]);
    }
  });

  test("a failure while writing the shims removes the directory it made, and says so by throwing", async () => {
    const scratch = await scratchDir();
    // `quote` cannot take a value that is not a string, which stops the loop after the directory exists.
    await expect(installDeleteTripwire({ home: "/home/owner", redLines: [] }, process.env["PATH"] ?? "/usr/bin:/bin", [undefined as unknown as string], scratch)).rejects.toThrow();
    expect(await readdir(scratch)).toEqual([]);
  });
});

describe("the shim execs a program the fenced turn can run (#51)", () => {
  test("a PATH entry inside a protected place is passed over for a system one", async () => {
    const scratch = await mkdtemp(join(tmpdir(), "mind-tripwire-shim-"));
    try {
      const home = join(scratch, "home");
      // The shape this machine has: an `rm` of the owner's own under a directory every turn is fenced away from,
      // first on PATH — resolving it there made the shim exec nothing (`Permission denied`, exit 126).
      const guard = join(home, ".claude", "rm-guard", "bin");
      await mkdir(guard, { recursive: true });
      await writeFile(join(guard, "rm"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
      const shims = await installDeleteTripwire(
        { home, redLines: [], protected: [join(home, ".claude")] },
        `${guard}:/usr/bin:/bin`,
        [BUN, "run", "entry"],
        scratch,
      );
      const shim = await Bun.file(join(shims, "rm")).text();
      expect(shim).not.toContain(guard);
      expect(shim).toMatch(/exec '(?:\/usr\/bin|\/bin)\/rm'/);
    } finally {
      await rm(scratch, { recursive: true, force: true });
    }
  });
});
