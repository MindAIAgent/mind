/**
 * `mind workdir check <folder> [--agent <agent-dir>] [--json]` — whether a writing turn may be started with this
 * folder as its working directory, and the engine's own reason when it may not (D-163).
 *
 * Read only: it asks `workdirRefusal` the question a turn asks before it sends anything, so a window can refuse a
 * folder with the sentence the turn would have printed, instead of keeping a second copy of the rule that drifts.
 */

import { homedir } from "node:os";
import { resolve } from "node:path";
import { fixedPlaces, protectedPlaces, workdirRefusal } from "../../src/exec/workdir.ts";
import { parseArgs, usageError } from "../shared.ts";

const USAGE = "usage: mind workdir check <folder> [--agent <agent-dir>] [--json]";

export function cmdWorkdir(argv: readonly string[]): number {
  const [sub, ...rest] = argv;
  if (sub !== "check") return usageError(USAGE);
  const { positional, options } = parseArgs(rest, ["json"]);
  const folder = positional[0];
  if (folder === undefined || folder === "" || positional.length > 1) return usageError(USAGE);
  const agent = options.get("agent");
  const home = homedir();
  // Exactly what a turn asks: the agent's own repo is a protected place beside the fixed ones; without an agent,
  // only the fixed ones are asked about.
  const places =
    agent === undefined || agent === "" ? fixedPlaces(home, process.env) : protectedPlaces(resolve(agent), home, process.env);
  const asked = resolve(folder);
  const refusal = workdirRefusal(asked, places);
  if (options.has("json")) {
    console.log(JSON.stringify({ folder: asked, ok: refusal === undefined, reason: refusal ?? null }));
  } else if (refusal === undefined) {
    console.log(`${asked}: a writing turn may start here`);
  } else {
    console.error(`mind: ${refusal}`);
  }
  return refusal === undefined ? 0 : 1;
}
