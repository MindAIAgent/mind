/**
 * Mind, the mascot, is not drawn in this repository (D-221): bemindlabs/mind-app draws it once
 * (`src/design/mascot.ts`) and every Mind keeps copies of the files made there, byte for byte. That is where the drawing
 * itself is held — its face reads at 4.5:1 on its body, only its own colours, still under reduced motion. Held here:
 *
 * - **The copies**: each is the pinned bytes, and the file in a mind-app checkout when one is at hand (`MIND_APP_DIR`, or
 *   `../mind-app` beside this repository).
 * - **The page**: the mark beside the name and beside "Thinking…", the still one in the tab, one drawing for both themes.
 * - **README's hero**: drawn here, around the same Mind; it cannot run or call out, and stands still when asked to.
 *
 * To take a change: `bun run mascot` and `bash scripts/make-icons.sh` in mind-app, commit there, copy the files named
 * below, move the pins, and put the new drawing into `docs/assets/hero.svg`.
 */

import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { MASCOT_MARK_URI, MASCOT_TAB_URI } from "../../src/web/mascot.ts";
import { PAGE_HTML } from "../../src/web/page.ts";

const ROOT = resolve(import.meta.dir, "..", "..");
const GENERATED = join("src", "design", "generated", "mascot");

/** Every copy: where it is here, the file it is of in mind-app, and its SHA-256 as of mind-app 1fe3b68. */
const COPIES = [
  { here: "docs/assets/mascot.svg", there: join(GENERATED, "mind.svg"), sha256: "e5e10c6330114d746a7be50a18ba9e402ae2ec1cb262ddf079aafb68abf3b259" },
  { here: "docs/assets/logo.png", there: join("assets", "web", "icon-512.png"), sha256: "4cfb825c4ac06b64309641715f041a48a8daac5496bc90876f51767d9b310372" },
  { here: "src/web/mascot/mind-mark.svg", there: join(GENERATED, "mind-mark.svg"), sha256: "055ae9e60295bea8271ed68d9def055552f0edf0b242a28979594817c3633fd0" },
  { here: "src/web/mascot/favicon.svg", there: join(GENERATED, "favicon.svg"), sha256: "138207f506e2f71b71d3ccbb6d4b9781587a31a3c968347f2eb88be7df2dcd68" },
] as const;

const bytes = (path: string) => new Uint8Array(readFileSync(path));
const text = (path: string) => readFileSync(join(ROOT, path), "utf8");
const sha256 = (data: Uint8Array) => new Bun.CryptoHasher("sha256").update(data).digest("hex");

describe("the copies of Mind, pinned", () => {
  test("each is the pinned bytes, and nothing else is kept beside the page's", () => {
    for (const copy of COPIES) {
      const actual = sha256(bytes(join(ROOT, copy.here)));
      if (actual !== copy.sha256) throw new Error(`${copy.here} is not the pinned file (sha256 ${actual}). Copy ${copy.there} from mind-app and move the pin; never edit it here.`);
    }
    expect(readdirSync(join(ROOT, "src", "web", "mascot")).sort()).toEqual(["favicon.svg", "mind-mark.svg"]);
  });

  test("against mind-app, when its checkout is at hand: byte for byte", () => {
    const dir = process.env["MIND_APP_DIR"] ?? join(ROOT, "..", "mind-app");
    if (!COPIES.every((copy) => existsSync(join(dir, copy.there)))) {
      console.warn(`mascot: no mind-app checkout with these drawings at ${dir}; checked against the pinned checksums only`);
      return;
    }
    const differ = COPIES.filter((copy) => !Buffer.from(bytes(join(dir, copy.there))).equals(Buffer.from(bytes(join(ROOT, copy.here))))).map((copy) => copy.here);
    if (differ.length > 0) throw new Error(`${differ.join(", ")} differ from mind-app's in ${dir}: copy the files over and move the pins in this test.`);
  });
});

describe("in the page", () => {
  test("the brand is Mind's mark, as decoration, and the tab has the still one", () => {
    const decoded = (uri: string) => Buffer.from(uri.slice("data:image/svg+xml;base64,".length), "base64").toString();
    expect(MASCOT_MARK_URI.startsWith("data:image/svg+xml;base64,")).toBe(true);
    expect(decoded(MASCOT_MARK_URI)).toBe(text("src/web/mascot/mind-mark.svg"));
    expect(decoded(MASCOT_TAB_URI)).toBe(text("src/web/mascot/favicon.svg"));
    expect(PAGE_HTML).toContain(`<img class="logo" src="${MASCOT_MARK_URI}" alt="" aria-hidden="true">`);
    expect(PAGE_HTML).toContain(`<link rel="icon" type="image/svg+xml" href="${MASCOT_TAB_URI}">`);
    expect(text("src/web/mascot/favicon.svg")).not.toContain("animation");
  });

  test("one drawing for the light page and the dark one, and beside “Thinking…” too", () => {
    expect(PAGE_HTML).not.toMatch(/logo-(?:light|dark)/);
    expect(PAGE_HTML.split(MASCOT_MARK_URI)).toHaveLength(2);
    expect(PAGE_HTML).toContain('const mini = el("img"); mini.src = document.querySelector(".logo").src; mini.alt = "";');
  });
});

describe("README's pictures", () => {
  const HERO = text("docs/assets/hero.svg");

  test("the hero shows the same Mind: the drawing is in it, whole and unchanged", () => {
    const mind = text("docs/assets/mascot.svg");
    const drawing = mind.slice(mind.indexOf('<g class="float">'), mind.lastIndexOf("</svg>")).trimEnd();
    expect(drawing.length).toBeGreaterThan(2_000);
    expect(HERO).toContain(drawing);
  });

  test("nothing in it can run or call out, every element is closed, and it says what it is", () => {
    expect(HERO).not.toMatch(/<script|<foreignObject|\shref=|\sxlink:href=|\son[a-z]+=|@import|url\((?!#)/i);
    const open: string[] = [];
    for (const tag of HERO.matchAll(/<(\/?)([a-zA-Z]+)\b[^>]*?(\/?)>/g)) {
      if (tag[3] === "/") continue;
      if (tag[1] === "/") expect(open.pop()).toBe(tag[2]!);
      else open.push(tag[2]!);
    }
    expect(open).toEqual([]);
    expect(HERO).toContain('role="img" aria-labelledby="ht hd"');
  });

  test("everything in it that moves stands still when the system asks for less motion", () => {
    const style = /<style>([\s\S]*?)<\/style>/.exec(HERO)![1]!;
    const still = [...style.matchAll(/@media \(prefers-reduced-motion:reduce\)\{([^{]*)\{animation:none\}/g)].flatMap((rule) => [...rule[1]!.matchAll(/\.([a-z]+)/g)].map((one) => one[1]!));
    const moving = [...style.replace(/@media[^\n]*/g, "").matchAll(/^\.([a-z]+)\{[^}]*animation:/gm)].map((rule) => rule[1]!);
    expect(moving.length).toBeGreaterThan(6);
    expect([...still].sort()).toEqual([...moving].sort());
  });

  test("README shows both, and says what each is for someone who cannot see it", () => {
    const readme = text("README.md");
    for (const file of ["mascot.svg", "hero.svg"]) expect(readme).toMatch(new RegExp(`<img src="docs/assets/${file.replace(".", "\\.")}" alt="[^"]{20,}"`));
    for (const [, path] of readme.matchAll(/(?:src="|\]\()(docs\/assets\/[^")]+)/g)) expect({ path, there: existsSync(join(ROOT, path!)) }).toEqual({ path: path!, there: true });
  });
});
