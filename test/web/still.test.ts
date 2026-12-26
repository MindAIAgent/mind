/**
 * D-224: a press that decides counts only on a button that has stood where it is for 700 ms. The page's own script is
 * run here (src/web/still.ts, as the page inlines it) against a stand-in for the document and the clock: what a double
 * click does to a card that has just taken another one's place, and what must not get in the way of an ordinary press.
 */

import { describe, expect, test } from "bun:test";
import { PAGE_HTML } from "../../src/web/page.ts";
import { STILL_JS } from "../../src/web/still.ts";

interface Button {
  dataset: Record<string, string>;
  offsetLeft: number;
  offsetTop: number;
  offsetParent: object | null;
  onclick?: (event: { stopPropagation: () => void }) => unknown;
}

function page() {
  let now = 10_000;
  const buttons: Button[] = [];
  const watched: { kind: string; root: unknown; options?: { attributeFilter?: string[]; childList?: boolean } }[] = [];
  let told: () => void = () => {};
  class MutationObserver {
    constructor(callback: () => void) { told = callback; }
    observe(root: unknown, options: object): void { watched.push({ kind: "changes", root, options }); }
  }
  class ResizeObserver {
    observe(root: unknown): void { watched.push({ kind: "size", root }); }
  }
  const document = { querySelectorAll: () => buttons.filter((b) => b.dataset["decides"] !== undefined) };
  const { decides, watchStill } = new Function("document", "performance", "MutationObserver", "ResizeObserver", `${STILL_JS}; return { decides, watchStill };`)(document, { now: () => now }, MutationObserver, ResizeObserver) as {
    decides: (button: Button, what: string, act: () => void) => void;
    watchStill: (root: unknown) => void;
  };
  const pressed: string[] = [];
  let stopped = 0;
  /** A button at a height of the page, inside a card that is itself `inside` far down. */
  const button = (what: string, top: number, inside = 0): Button => {
    const b: Button = { dataset: {}, offsetLeft: 20, offsetTop: top, offsetParent: { offsetLeft: 0, offsetTop: inside, offsetParent: null } };
    decides(b, what, () => void pressed.push(what));
    buttons.push(b);
    return b;
  };
  watchStill("main");
  return {
    button, buttons, pressed, watched, decides,
    changed: (): void => told(),
    after: (ms: number): void => { now += ms; },
    press: (b: Button): void => void b.onclick?.({ stopPropagation: () => void (stopped += 1) }),
    stopped: (): number => stopped,
  };
}

describe("a press that decides (D-224)", () => {
  test("a button that has just come is not pressed; the same button is, once it has stood for 700 ms", () => {
    const p = page();
    const yes = p.button("yes:a", 100);
    p.changed();
    p.press(yes);
    p.after(699);
    p.press(yes);
    expect(p.pressed).toEqual([]);
    p.after(1);
    p.press(yes);
    expect(p.pressed).toEqual(["yes:a"]);
    // A card around the button may open on a press of its own: it never hears of this one, taken or not.
    expect(p.stopped()).toBe(3);
  });

  test("the second press of a double click does not answer the card that moved up into its place", () => {
    const p = page();
    const first = p.button("yes:a", 100);
    p.button("yes:b", 300);
    p.changed();
    p.after(5000);
    p.press(first);
    // The first card is answered and goes; the page draws the list again, and the next card is where the first was.
    p.after(120);
    p.buttons.length = 0;
    const next = p.button("yes:b", 100);
    p.changed();
    p.after(300);
    p.press(next);
    expect(p.pressed).toEqual(["yes:a"]);
    p.after(700);
    p.press(next);
    expect(p.pressed).toEqual(["yes:a", "yes:b"]);
  });

  test("the page draws its lists again every few seconds: a card that stays where it was keeps its time", () => {
    const p = page();
    p.button("yes:a", 100);
    p.changed();
    p.after(650);
    p.buttons.length = 0;
    const again = p.button("yes:a", 100);
    p.changed();
    p.after(100);
    p.press(again);
    expect(p.pressed).toEqual(["yes:a"]);
  });

  test("a button that was moved without anybody telling starts again; one that was hidden is new when it comes back", () => {
    const p = page();
    const yes = p.button("yes:a", 100);
    p.changed();
    p.after(2000);
    yes.offsetParent = { offsetLeft: 0, offsetTop: 60, offsetParent: null };
    p.press(yes);
    expect(p.pressed).toEqual([]);
    p.after(700);
    p.press(yes);
    expect(p.pressed).toEqual(["yes:a"]);
    const place = yes.offsetParent;
    yes.offsetParent = null;
    p.changed();
    yes.offsetParent = place;
    p.changed();
    p.after(699);
    p.press(yes);
    expect(p.pressed).toEqual(["yes:a"]);
  });

  test("a question that takes its button's place is a new one: the press that asked it does not answer it", () => {
    const p = page();
    const all = p.button("fleet-yes:k", 100);
    p.changed();
    p.after(1000);
    p.press(all);
    p.decides(all, "fleet-sure:k", () => void p.pressed.push("sure"));
    p.changed();
    p.after(250);
    p.press(all);
    expect(p.pressed).toEqual(["fleet-yes:k"]);
    p.after(700);
    p.press(all);
    expect(p.pressed).toEqual(["fleet-yes:k", "sure"]);
  });

  test("the page watches what can move a button: what is added, shown, styled or resized", () => {
    const { watched } = page();
    expect(watched.map(({ kind, root }) => [kind, root])).toEqual([["changes", "main"], ["size", "main"]]);
    expect(watched[0]?.options?.childList).toBe(true);
    expect(watched[0]?.options?.attributeFilter).toEqual(["hidden", "class", "style", "data-decides"]);
  });
});

describe("which buttons decide", () => {
  /** The start of the handler that a request is made in: the last `decides(`, `onclick` or function before it. */
  const handlerOf = (request: string): string[] => {
    const found: string[] = [];
    // A command typed into the chat (`/approve 2 …`) is typed, and read as it is typed: it is no press.
    const typed = PAGE_HTML.indexOf("const COMMANDS = [");
    const typedTo = PAGE_HTML.indexOf("\n  ];\n", typed);
    expect(typed > 0 && typedTo > typed).toBe(true);
    for (let at = PAGE_HTML.indexOf(request); at >= 0; at = PAGE_HTML.indexOf(request, at + 1)) {
      if (at > typed && at < typedTo) continue;
      const before = PAGE_HTML.slice(0, at);
      const starts = ["decides(", ".onclick", "function ", "const answer = async", "const go = async"].map((start) => before.lastIndexOf(start));
      found.push(PAGE_HTML.slice(Math.max(...starts), at).slice(0, 24));
    }
    return found;
  };

  test("a yes, a no, a level, a pause, a stop of one task: each request is made from a button that must have stood", () => {
    for (const request of ['"/approve"', '"/refuse"', '"/triage"', '"/api/tasks/pause"', '"/api/tasks/resume-all"', '"/api/persona/decide"', '"/api/distill/decide"', '"/api/autonomy"', 'fleetAct("/api/fleet/approvals"', 'fleetAct("/api/fleet/stop"', '"/resume"', '"/stop"']) {
      const handlers = handlerOf(request);
      expect(handlers.length, request).toBeGreaterThan(0);
      // `bulk`, `answer`, `go` and `wizSave` are functions of their own: the buttons that call them are looked at below.
      for (const handler of handlers) expect(/^(decides\(|function (bulk|wizSave)|const (answer|go) = )/.test(handler), `${request}: ${handler}`).toBe(true);
    }
    for (const call of ['decides($("bulkYes")', 'decides($("bulkNo")', 'decides(y, "claim-yes:"', 'decides(n, "claim-no:"', 'decides(yes, "ask-yes:"', 'decides(no, "ask-no:"', 'decides(stop, "ask-stop:"', 'decides(go, "do:"', 'decides(re, "refile:"', 'if (st.review) decides($("wizNext"), "wiz-save", wizSave);']) expect(PAGE_HTML, call).toContain(call);
  });

  test("the brake is taken at any time: \"Stop everything\" does not wait for a button to have stood", () => {
    const at = PAGE_HTML.indexOf('"/api/stop"');
    expect(at).toBeGreaterThan(0);
    const before = PAGE_HTML.slice(0, at);
    expect(before.lastIndexOf(".onclick")).toBeGreaterThan(before.lastIndexOf("decides("));
  });
});
