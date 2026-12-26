/**
 * A press that decides something counts only on a button that has stood where
 * it is for a moment (D-224).
 *
 * The page's lists move by themselves: a card goes once it is answered, a new
 * one comes on top, a question takes its button's place. The second press of a
 * double click, or one already on its way, then lands on a button nobody has
 * read. It did: one double click on "Yes, allow once" allowed two suggestions.
 *
 * So a button that decides is made with `decides`, which names what it
 * decides. Each time the page changes, it notes where those buttons are and
 * since when, and a press before `HOLD_MS` has passed is not taken: nothing
 * happens, and pressing again works. The rule and the time are the desktop
 * app's. "Stop everything" is not one of these buttons: the brake is taken at
 * any time.
 *
 * Plain browser JavaScript kept as a string, so the page stays one file.
 */

export const STILL_JS = String.raw`
// Longer than a double click may take, shorter than a card takes to read.
const HOLD_MS = 700;
let stood = new Map();
// What a button decides and where it is on the page, whatever was scrolled.
function stillPlace(b) {
  let x = 0, y = 0;
  for (let n = b; n; n = n.offsetParent) { x += n.offsetLeft; y += n.offsetTop; }
  return x + "," + y + " " + b.dataset.decides;
}
function noteStill() {
  const now = performance.now(), here = new Map();
  for (const b of document.querySelectorAll("[data-decides]")) {
    if (!b.offsetParent) continue; // not shown, so it is new when it comes back
    const place = stillPlace(b);
    here.set(place, stood.has(place) ? stood.get(place) : now);
  }
  stood = here;
}
function decides(button, what, act) {
  button.dataset.decides = what;
  button.onclick = (e) => {
    e.stopPropagation(); // a card around it may open on a press of its own
    noteStill(); // it may have moved in a way nothing below told of
    if (performance.now() - stood.get(stillPlace(button)) >= HOLD_MS) return act();
  };
}
function watchStill(root) {
  new MutationObserver(noteStill).observe(root, { subtree: true, childList: true, characterData: true, attributes: true, attributeFilter: ["hidden", "class", "style", "data-decides"] });
  new ResizeObserver(noteStill).observe(root);
}
`;
