/**
 * The install instructions name one release, and it is the one this tree calls itself. README and the quickstart said
 * `v0.11.3-alpha` for two months; that tag was never published, so the first command a visitor ran answered 404.
 *
 * What a test here cannot know is whether the release has been published: that is the owner's step, and until it is
 * done the public README is the one of the last release.
 */

import { describe, expect, test } from "bun:test";
import { readFile } from "node:fs/promises";
import { join, resolve } from "node:path";

const ROOT = resolve(import.meta.dir, "..", "..");
const TAG = `v${(JSON.parse(await readFile(join(ROOT, "package.json"), "utf8")) as { version: string }).version}-alpha`;

describe("the release the install instructions name", () => {
  for (const file of ["README.md", "docs/quickstart.md"]) {
    test(`${file}: every download and every pin is ${TAG}`, async () => {
      const text = await readFile(join(ROOT, file), "utf8");
      const named = [
        ...text.matchAll(/releases\/download\/(v[0-9][^/\s`]*)/g),
        ...text.matchAll(/MIND_VERSION=(v[0-9][^\s`]*)/g),
        ...text.matchAll(/^V=(v[0-9]\S*)$/gm),
      ].map((match) => match[1]);
      expect(named.length).toBeGreaterThan(0);
      expect([...new Set(named)]).toEqual([TAG]);
    });
  }

  test("README says which one is the latest, once, and it is that one", async () => {
    const text = await readFile(join(ROOT, "README.md"), "utf8");
    expect(text).toContain(`is the latest release (the tag \`${TAG}\`)`);
    expect(text).toContain(`published as the tag \`${TAG}\`.**`);
  });
});
