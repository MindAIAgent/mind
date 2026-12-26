/**
 * Mind, the mascot, for the page. The drawings are not made here: `src/web/mascot/` holds two files that mind-app
 * generates from its `src/design/mascot.ts` (the one drawing of Mind, D-221), copied byte for byte and never edited;
 * `test/web/mascot.test.ts` holds the copies to the files they came from. The page ships as one program, so they are
 * imported as text and put into it, and nothing is fetched.
 *
 * As `<img>` sources: the page's CSP allows `data:` images, and an `<img>` keeps an SVG's styles to itself. One drawing
 * serves the light page and the dark one, because Mind brings its own colours and stands on nothing.
 */

import FAVICON_SVG from "./mascot/favicon.svg" with { type: "text" };
import MARK_SVG from "./mascot/mind-mark.svg" with { type: "text" };

const dataUri = (svg: string): string => `data:image/svg+xml;base64,${Buffer.from(svg).toString("base64")}`;

/** Beside the name, and beside "Thinking…": it floats and blinks, and stands still when the system asks for less motion. */
export const MASCOT_MARK_URI: string = dataUri(MARK_SVG);
/** The tab's icon: the same drawing, still, and cropped to the drop. */
export const MASCOT_TAB_URI: string = dataUri(FAVICON_SVG);
