/**
 * `mind task` — a goal carried over several ordinary turns (D-154). The store, the loop, the budget, the stop
 * and the views are `src/task/`, on the coverage floor; what is here is parsing, printing and wiring the real
 * world into the runner (the turn child, the brake, the browser).
 */

import { appendFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { isatty } from "node:tty";
import type { KeyObject } from "node:crypto";
import { parseAllowlist } from "../../src/browser/allowlist.ts";
import { MAX_TTL_SECONDS, browserDown, browserOutDir, browserUp } from "../../src/browser/runtime.ts";
import { isStopped } from "../../src/decide/stop.ts";
import { findProposal, proposalsDir, readProposals } from "../../src/decide/proposals.ts";
import { liveQueueIo, queueProposal } from "../../src/task/from-proposal.ts";
import { reasonsIn } from "../../src/decide/sensitive-lang.ts";
import { chosenLanguage } from "../../src/lang.ts";
import { engineCommand } from "../../src/guard/hooks.ts";
import { isKnownBackend, loadSoul } from "../../src/soul/index.ts";
import { isLocalCliId } from "../../src/exec/local-cli.ts";
import { fileHealth, healthPath } from "../../src/exec/health.ts";
import {
  DEFAULT_APPROVAL_SECONDS,
  DEFAULT_BUDGET,
  DEFAULT_TICK_MAX,
  DEFAULT_STEP_SECONDS,
  LOG_FILE,
  MAX_APPROVAL_SECONDS,
  MAX_DEADLINE_HOURS,
  MAX_MINUTES,
  MAX_TURNS,
  usdAmount,
  NOT_ALLOWED_YET,
  VALUE_NOT_SHOWN,
  TASK_SCHEMA,
  approvalsOf,
  type ActionApproval,
  tickChoices,
  guardFactsNow,
  pauseOf,
  readSupervisorStatus,
  statusLines,
  requestPause,
  clearPause,
  parkedByPause,
  browserTaskProblem,
  agentAncestor,
  runnerTaint,
  answerCode,
  answerHeld,
  notDumpable,
  endStepTurn,
  describeHeld,
  watchApprovals,
  createTask,
  listLine,
  listTasks,
  newTaskId,
  readTask,
  writeTask,
  runTask,
  showLines,
  shownStatus,
  spawnStepTurn,
  stopTask,
  summarise,
  taskDirIn,
  tasksDir,
  thisProcess,
  wholeNumber,
  backendReadiness,
  endTaskUnit,
  resumable,
  startRunner,
  runShort,
  termHandler,
  stopRequested,
  MAX_BACKEND_WAIT_MINUTES,
  type Started,
  type TaskRecord,
} from "../../src/task/index.ts";
import { holdsRunner, planTick, type GuardFacts } from "../../src/task/supervisor.ts";
import { readSupervisor, stateFrom, writeSupervisor } from "../../src/task/supervisor-state.ts";
import { letterFor, listDeadLetters, readDeadLetter, removeDeadLetter, requeueProblem, requeued, shouldSetAside, writeDeadLetter } from "../../src/task/dead-letter.ts";
import { GRANTS_DIR, appendGrantEvent, covering, readGrants, type Grant } from "../../src/task/grants.ts";
import { createTaskWorktree, defaultWorktreeRoot, guardedGit, type TaskWorktree } from "../../src/task/worktree.ts";
import { spawnGuarded } from "../../src/spawn.ts";
import { handoffOf, parseGate, type Handoff } from "../../src/task/gate.ts";
import { subjectId, type SubjectId } from "../../src/types.ts";
import { decideDial, dialEnv } from "../dial.ts";
import { parseArgs, report, usageError } from "../shared.ts";
import { planIo } from "../plan-io.ts";
import { DISPATCH_CANDIDATES } from "../../src/dispatch/choose.ts";
import { KIND, appendMeasure, measureOf, readReviews } from "../../src/dispatch/measure.ts";
import { plan as dispatchPlan } from "../../src/dispatch/plan.ts";

const USAGE =
  "usage: mind task new <dir> --subject <id> --goal <text> [--backend a,b] [--model <m>] [--budget-turns <n>] [--budget-minutes <n>] " +
  "[--budget-tokens <n>] [--budget-usd <usd>] [--deadline-hours <n>] [--kind <slug>] [--candidates a,b --from <id,id>  (with --backend auto)] [--worktree <repo> [--worktree-root <dir>] [--base <ref>] [--gate <command>]] [--operate 0|1|2] [--allow <origin>…] [--step-minutes <n>] [--approve-within <minutes>] [--backend-wait-minutes <n>] [--queue | --detach] [--json]\n" +
  "       mind task new <dir> --subject <id> --proposal <approved-task-proposal> [--json]\n" +
  "       mind task list <dir> --subject <id> [--json]\n" +
  "       mind task show <task> <dir> --subject <id> [--json]\n" +
  "       mind task stop <task> <dir> --subject <id> [--json]\n" +
  "       mind task resume <task> <dir> --subject <id> [--detach] [--json]\n" +
  "       mind task run <task> <dir> --subject <id> [--detached]\n" +
  "       mind task approve <task> <approval> <dir> --subject <id> [--json]\n" +
  "       mind task deny <task> <approval> <dir> --subject <id> [--stop] [--json]\n" +
  "       mind task tick <dir> --subject <id> [--max <n>] [--accept-queued] [--dry-run] [--json]\n" +
  "       mind task dead <dir> --subject <id> [--json]\n" +
  "       mind task requeue <id> <dir> --subject <id> [--yes] [--json]\n" +
  "       mind task status <dir> --subject <id> [--json]\n" +
  "       mind task pause <dir> --subject <id> [--json]\n" +
  "       mind task resume-all <dir> --subject <id> [--json]";

/** One flag list per subcommand, so the help and the tree agree on who takes --json (test/cli/json-stdout.test.ts). */
const NEW_BOOLEANS: readonly string[] = ["json", "detach", "queue"];
const LIST_BOOLEANS: readonly string[] = ["json"];
const SHOW_BOOLEANS: readonly string[] = ["json"];
const STOP_BOOLEANS: readonly string[] = ["json"];
const RUN_BOOLEANS: readonly string[] = ["json", "detach", "detached"];
const APPROVE_BOOLEANS: readonly string[] = ["json"];
const DENY_BOOLEANS: readonly string[] = ["json", "stop"];
const TICK_BOOLEANS: readonly string[] = ["json", "dry-run", "accept-queued"];
const STATUS_BOOLEANS: readonly string[] = ["json"];
const PAUSE_BOOLEANS: readonly string[] = ["json"];
const RESUME_ALL_BOOLEANS: readonly string[] = ["json"];

/** Exit codes: 0 done · 1 failed · 3 out of budget · 4 stopped · 5 already running or already ended · 6 parked · 75 left for resume. */
const EXIT: Readonly<Record<string, number>> = { done: 0, failed: 1, budget: 3, stopped: 4, parked: 6 };

function allValues(argv: readonly string[], name: string): string[] {
  const values: string[] = [];
  for (let index = 0; index < argv.length; index++) {
    const token = argv[index]!;
    if (token === `--${name}` && argv[index + 1] !== undefined && !argv[index + 1]!.startsWith("--")) values.push(argv[++index]!);
    else if (token.startsWith(`--${name}=`)) values.push(token.slice(name.length + 3));
  }
  return values.flatMap((value) => value.split(",")).map((value) => value.trim()).filter((value) => value !== "");
}

interface Place {
  readonly dir: string;
  readonly subject: SubjectId;
  readonly tasks: string;
}

async function place(dir: string | undefined, rawSubject: string | undefined): Promise<{ ok: true; place: Place } | { ok: false; code: number }> {
  if (dir === undefined || rawSubject === undefined || rawSubject === "") return { ok: false, code: usageError(USAGE) };
  let subject: SubjectId;
  try {
    subject = subjectId(rawSubject);
  } catch (error) {
    return { ok: false, code: usageError(error instanceof Error ? error.message : String(error)) };
  }
  const tasks = await tasksDir(dialEnv(), subject);
  if (!tasks.ok) {
    console.error(`mind task: ${tasks.reason}`);
    return { ok: false, code: 1 };
  }
  return { ok: true, place: { dir: resolve(dir), subject, tasks: tasks.path } };
}

/** The runner, wired to this machine: the turn child, the brake, the browser. Output to `say`. */
async function carry(record: TaskRecord, where: Place, say: (line: string) => void): Promise<number> {
  const env = dialEnv();
  const taskDir = taskDirIn(where.tasks, record.id);
  const told = new Set<string>();
  // D-156 (reviews of PR #24): the private release key of the task's current container — in this process's
  // memory only; the runner makes itself not dumpable before it starts such a container (`harden`).
  let releaseKey: KeyObject | null = null;
  // Round 4: this runner's own memory of every loosened turn it sees, so a turn that deletes or flips its run
  // record cannot make a claim it wrote look clean (src/task/taint-watch.ts).
  const { tainted, stop: stopWatching } = await runnerTaint(env, record.operate === 2);
  // S22.11: a standing grant answers a held action the way an owner's yes does, through `decideApproval`; the brake
  // switches every grant off at once, and a grant whose file was made while a loosened turn ran is not used.
  const grantsDir = join(dirname(where.tasks), GRANTS_DIR);
  const standing = async (approval: ActionApproval) => {
    if (await isStopped(env)) return undefined;
    const trusted: Grant[] = [];
    for (const entry of await readGrants(grantsDir)) if ((await tainted(entry.createdMs)) === undefined) trusted.push(entry.grant);
    const hit = covering(approval, trusted, where.subject, Date.now());
    if (!hit.covered) return undefined;
    return {
      by: `grant:${hit.grants.map((grant) => grant.id).join("+")}`,
      record: async () => {
        for (const grant of hit.grants) {
          await appendGrantEvent(grantsDir, { event: "use", grant: grant.id, task: approval.task, approval: approval.id, category: grant.category }, new Date());
        }
      },
    };
  };
  // S18.1: SIGTERM is how systemd stops this runner's unit (`task stop`, `mind stop`, a reboot). The step's turn
  // is ended the way `mind stop` ends any turn; then, with a stop asked, the task closes as stopped — with none
  // (the user's manager going down), it is left for `task resume`. Either way the record is written before exit.
  const term = termHandler({
    stopAsked: async () => (await stopRequested(taskDir)) || (await isStopped(env)),
    endTurn: async () => {
      const now = await readTask(where.tasks, where.subject, record.id);
      if (now.ok && now.record.current !== null) await endStepTurn(env, now.record.current, {});
    },
    exit: (code) => process.exit(code),
  });
  process.on("SIGTERM", term.onTerm);
  const outcome = await runTask(record, {
    tasks: where.tasks,
    now: () => new Date(),
    say,
    brake: () => isStopped(env),
    // S18.6: the owner's pause — this runner's step finishes, then it parks instead of starting another.
    paused: async () => (await pauseOf(where.tasks)).paused,
    turn: (current, prompt, n, started) => spawnStepTurn(engineCommand().argv, taskDir, current, prompt, n, started, process.env),
    harden: () => notDumpable(),
    dialOperate: async () => (await decideDial(where.dir, env, where.subject)).effective.operate,
    browserUp: async (current, level) => {
      const up = await browserUp({
        env,
        subject: where.subject,
        allow: current.allow,
        operate: level,
        task: current.id,
        owner: process.pid,
        // D-156: at operate 2 a held action waits this long for the owner's answer; at 1 nothing is ever held.
        approvalWaitSeconds: level === 2 ? current.approvalSeconds : 0,
        ttlSeconds: Math.min(MAX_TTL_SECONDS, Math.max(60, current.budget.minutes * 120 + current.approvalSeconds + 300)),
      });
      if (!up.ok) return { ok: false, reason: up.reason };
      releaseKey = up.releaseKey ?? null;
      return { ok: true, task: up.record.task, port: up.record.port };
    },
    browserDown: async (current) => {
      if (current.browser !== null) await browserDown(env, current.browser.task);
    },
    // D-156: while a step runs, what the container holds is filed and shown, and an answer is released by this
    // runner, which alone holds the key; when the step ends, what it left waiting is released as a no.
    ...(record.operate === 2
      ? {
          watch: async (current: TaskRecord, step: { readonly n: number }, ended: boolean) =>
            releaseKey === null
              ? { waiting: false, waitedMs: 0, notes: [], stop: false }
              : watchApprovals({ taskDir, outDir: browserOutDir(env, where.subject, current.id), task: current.id, step: step.n, now: new Date(), told, key: releaseKey, ended, tainted, standing }),
        }
      : {}),
    endTurn: async (process_) => {
      await endStepTurn(env, process_, {});
    },
    self: thisProcess(),
    stopping: term.stopping,
    leaving: term.leaving,
    // S22.10: a task whose whole named chain is resting waits for it, or is parked until it is back.
    // S22.14: one line of measurement when the task ends, metadata only (src/dispatch/measure.ts).
    measure: async (ended) => {
      const line = measureOf(ended, await readReviews(taskDir));
      if (line !== undefined) await appendMeasure(dirname(where.tasks), line);
    },
    // S22.12 AC2: the repository's own gate decides done, and a green one leaves a handoff for a person to merge.
    gate: async (current) => runGate(current),
    handoff: async (current) => readHandoff(current),
    backendReady: backendReadiness(process.env, undefined, { health: fileHealth(healthPath(dialEnv().home, dialEnv().env)), now: Date.now }),
  }).finally(() => {
    process.off("SIGTERM", term.onTerm);
    term.dispose();
    stopWatching();
  });
  if (!outcome.ok) {
    say(`mind task: ${outcome.reason}`);
    return outcome.code;
  }
  return EXIT[outcome.record.status] ?? 1;
}

/**
 * Start `task run` for this task so that it outlives this process — and, S18.1, whatever started this one: a unit
 * of its own when a user systemd manager answers (`src/task/unit.ts`), else a detached child as before, said once.
 */
async function detach(record: TaskRecord, where: Place): Promise<Started> {
  const runner = [...engineCommand().argv, "task", "run", record.id, where.dir, "--subject", where.subject, "--detached"];
  const started = await startRunner({
    id: record.id,
    taskDir: taskDirIn(where.tasks, record.id),
    cwd: record.cwd,
    runner,
    env: process.env,
    run: runShort,
    plain: () => {
      const child = spawnGuarded(runner, { cwd: record.cwd, detached: true });
      child.unref();
      return child.pid;
    },
  });
  if (started.how === "process") {
    console.error(`mind task: no unit of its own (${started.why}) — the runner is a background process of whatever started it, and ends if that is stopped`);
  }
  return started;
}

const where_ = (started: Started): string =>
  started.how === "unit" ? `unit ${started.unit}${started.pid === null ? "" : `, pid ${started.pid}`}` : started.how === "already" ? `unit ${started.unit}` : `pid ${started.pid}`;

/** Said when the task's unit was alive already: nothing was started, and the exit code is 5 like any "already running". */
function alreadyRunning(id: string, started: Extract<Started, { how: "already" }>): number {
  console.error(`mind task: ${id} is running already (unit ${started.unit}) — nothing was started.`);
  return 5;
}

/**
 * Review of PR #24, round 2: a task is started by a person, not from inside a turn — a turn that started a
 * runner would be that runner's ancestor. Refused, with nothing written.
 */
async function underTurn(where: Place): Promise<number | undefined> {
  const above = await agentAncestor(dialEnv(), where.tasks, where.subject);
  if (above === undefined) return undefined;
  console.error(`mind task: nothing was started — this command runs under ${above}. A task is started by a person (a terminal, the web page or the app), not from inside a turn.`);
  return 4;
}

/** S18.11 (D-215): queue the task an approved proposal names — its goal and budget come from the record alone. */
async function newFromProposal(positional: readonly string[], options: ReadonlyMap<string, string>): Promise<number> {
  const id = options.get("proposal") ?? "";
  if (positional.length !== 1 || id === "" || [...options.keys()].some((key) => !["proposal", "subject", "json", "via", "queue"].includes(key))) {
    return usageError("--proposal <id> takes its goal and budget from the approved record: give the agent directory and --subject, and nothing else");
  }
  const got = await place(positional[0], options.get("subject"));
  if (!got.ok) return got.code;
  const where = got.place;
  const dir = await proposalsDir(dialEnv(), where.subject);
  const stored = dir.ok ? findProposal(await readProposals(dir.path), id) : undefined;
  if (stored === undefined) return usageError(`no proposal ${JSON.stringify(id)} for subject ${where.subject}; \`mind proposal list\` prints what is there`);
  const queued = await queueProposal(stored, { subject: where.subject, dir: where.dir, via: options.get("via") === "web" ? "web" : "cli" }, liveQueueIo(dialEnv(), where.subject, where.tasks));
  if (!queued.ok) {
    console.error(`mind task: nothing was queued — ${queued.reason}`);
    return 4;
  }
  if (options.has("json")) console.log(JSON.stringify({ ok: true, id: queued.task, queued: true, proposal: id }));
  else console.log(queued.task);
  console.error(`mind task: ${queued.task} is queued from proposal ${id} — no runner was started`);
  return 0;
}

async function cmdNew(argv: readonly string[]): Promise<number> {
  const { positional, options } = parseArgs(argv, NEW_BOOLEANS);
  if (options.has("proposal")) return newFromProposal(positional, options);
  if (options.has("queue") && options.has("detach")) return usageError("--queue stores a task without starting it; it cannot be used with --detach");
  const goal = (options.get("goal") ?? "").trim();
  if (positional.length !== 1 || goal === "") return usageError(USAGE);
  if (goal.length > 4000) return usageError("--goal is at most 4000 characters");
  const got = await place(positional[0], options.get("subject"));
  if (!got.ok) return got.code;
  const where = got.place;
  const nested = await underTurn(where);
  if (nested !== undefined) return nested;
  const loaded = await loadSoul(where.dir, where.subject);
  if (!loaded.ok) return report(loaded.issues);

  const turns = wholeNumber(options.get("budget-turns"), "--budget-turns", 1, MAX_TURNS);
  const minutes = wholeNumber(options.get("budget-minutes"), "--budget-minutes", 1, MAX_MINUTES);
  const tokens = wholeNumber(options.get("budget-tokens"), "--budget-tokens", 1, 1_000_000_000);
  // S18.5 (AO-5, AO-6): a money limit, and how long the task may live at all — wall clock, parked time counted.
  const usd = usdAmount(options.get("budget-usd"), "--budget-usd");
  const deadline = wholeNumber(options.get("deadline-hours"), "--deadline-hours", 1, MAX_DEADLINE_HOURS);
  const step = wholeNumber(options.get("step-minutes"), "--step-minutes", 1, 120);
  const approve = wholeNumber(options.get("approve-within"), "--approve-within", 1, MAX_APPROVAL_SECONDS / 60);
  const backendWait = wholeNumber(options.get("backend-wait-minutes"), "--backend-wait-minutes", 1, MAX_BACKEND_WAIT_MINUTES);
  for (const parsed of [turns, minutes, tokens, usd, deadline, step, approve, backendWait]) if (!parsed.ok) return usageError(parsed.reason);
  const operateRaw = options.get("operate") ?? "0";
  if (!["0", "1", "2"].includes(operateRaw)) return usageError("--operate is 0 (no browser), 1 (look) or 2 (act on --allow)");
  const operate = Number(operateRaw) as 0 | 1 | 2;
  // S22.14: what sort of work this is — a slug, so it cannot carry prose — which the measurement table groups by.
  const kind = options.get("kind");
  if (kind !== undefined && !KIND.test(kind)) return usageError("--kind is a short slug like bugfix or docs (lower case, digits and dashes, at most 24 characters)");
  let backend = options.get("backend") ?? null;
  if (backend === "auto") {
    // The order comes from what the measurement says for this kind (S22.14): written into the task's chain once, said
    // aloud with the numbers behind it, and changed by nothing afterwards. `--backend a,b` always overrides.
    if (kind === undefined) return usageError("--backend auto needs --kind: the ranking is per kind of work");
    const candidates = options.has("candidates") ? allValues(argv, "candidates") : [...DISPATCH_CANDIDATES];
    for (const id of candidates) if (!isKnownBackend(id)) return usageError(`unknown backend ${JSON.stringify(id)}`);
    const subjects = [where.subject as string, ...allValues(argv, "from")];
    const ranked = await dispatchPlan({ kind, candidates, subjects, rand: Math.random }, planIo());
    backend = ranked.chain.join(",");
    console.error(`mind task: dispatch for ${kind} — ${ranked.reason}`);
    for (const c of ranked.considered) console.error(`mind task:   ${c.id}  n=${c.n}  ${c.note}`);
  } else if (options.has("candidates") || options.has("from")) {
    return usageError("--candidates and --from go with --backend auto");
  }
  const chain = (backend ?? "").split(",").map((b) => b.trim()).filter((b) => b !== "");
  for (const name of chain) if (!isKnownBackend(name) && !isLocalCliId(name)) return usageError(`unknown backend ${JSON.stringify(name)}`);
  const allowed = allValues(argv, "allow");
  if (operate === 0 && allowed.length > 0) return usageError("--allow is for a task with a browser: give --operate 1 or 2 with it");
  const allow = allowed.length === 0 ? { ok: true as const, origins: [] } : parseAllowlist(allowed);
  if (!allow.ok) return usageError(allow.errors.join("; "));

  const verdict = await decideDial(where.dir, dialEnv(), where.subject);
  if (verdict.effective.stopped) {
    console.error("mind task: nothing was started — the brake is on (`mind stop`); `mind autonomy resume` releases it.");
    return 4;
  }
  // S18.6: the soft kill switch. `--queue` stores a task and starts nothing, so it is still allowed.
  if (!options.has("queue")) {
    const blocked = await pausedHere(where);
    if (blocked !== undefined) return blocked;
  }
  if (operate >= 1) {
    if (allow.origins.length === 0) return usageError("a task with a browser (--operate 1 or 2) needs --allow <origin> for every site it may reach");
    const problem = browserTaskProblem(chain, verdict.effective.operate);
    if (problem !== undefined) {
      console.error(`mind task: nothing was started — ${problem}`);
      return 4;
    }
    if (verdict.effective.operate < operate) {
      console.error(`mind task: the dial's browser level is ${verdict.effective.operate}, below this task's ${operate}: every step gets ${verdict.effective.operate}.`);
    }
  }

  // S22.8 AC3 (D-197): a task that changes a repository gets a worktree of its own, on a branch of its own, made here
  // after the brake was checked and before anything is stored. Its working directory is that worktree.
  const taskId = newTaskId();
  let gate: readonly string[] | undefined;
  if (options.has("gate")) {
    const parsedGate = parseGate(options.get("gate") ?? "");
    if (!parsedGate.ok) return usageError(parsedGate.reason);
    gate = parsedGate.argv;
  }
  let worktree: TaskWorktree | undefined;
  const worktreeRepo = options.get("worktree");
  if (worktreeRepo !== undefined) {
    const repo = resolve(worktreeRepo);
    const root = options.get("worktree-root") ?? defaultWorktreeRoot(repo);
    if (root === undefined) {
      return usageError(`--worktree needs --worktree-root <dir>: ${repo} is not <workspace>/projects/<repo>, so there is no default place for it`);
    }
    const made = await createTaskWorktree({ repo, root: resolve(root), taskId, base: options.get("base") ?? "main" }, guardedGit);
    if (!made.ok) {
      console.error(`mind task: nothing was started — ${made.reason}`);
      return 1;
    }
    worktree = made.worktree;
    console.error(`mind task: ${taskId} works in its own worktree ${worktree.path} on ${worktree.branch} (from ${worktree.base}); it is removed by a person, after the merge`);
  } else if (options.has("worktree-root") || options.has("base") || options.has("gate")) {
    return usageError("--worktree-root, --base and --gate go with --worktree");
  }

  const now = new Date().toISOString();
  const record: TaskRecord = {
    schema: TASK_SCHEMA,
    id: taskId,
    subject: where.subject,
    dir: where.dir,
    cwd: worktree?.path ?? process.cwd(),
    goal,
    createdAt: now,
    via: options.get("via") === "web" ? "web" : "cli",
    backend: chain.length === 0 ? null : chain.join(","),
    ...(kind === undefined ? {} : { kind }),
    model: options.get("model") ?? null,
    operate,
    allow: allow.origins.map((origin) => origin.text),
    budget: {
      turns: turns.ok ? (turns.value ?? DEFAULT_BUDGET.turns) : 0,
      minutes: minutes.ok ? (minutes.value ?? DEFAULT_BUDGET.minutes) : 0,
      tokens: tokens.ok ? (tokens.value ?? null) : null,
      ...(usd.ok && usd.value !== undefined ? { usdMicros: usd.value } : {}),
    },
    stepSeconds: step.ok && step.value !== undefined ? step.value * 60 : DEFAULT_STEP_SECONDS,
    approvalSeconds: approve.ok && approve.value !== undefined ? approve.value * 60 : DEFAULT_APPROVAL_SECONDS,
    status: options.has("queue") ? "queued" : "planning",
    statusAt: now,
    reason: null,
    plan: null,
    steps: [],
    result: null,
    used: { turns: 0, activeMs: 0, tokens: 0, tokensUnknown: 0, usdMicros: 0, usdUnknown: 0 },
    runner: null,
    current: null,
    browser: null,
    notes: [],
    generation: 0,
    ...(backendWait.ok && backendWait.value !== undefined ? { backendWaitMinutes: backendWait.value } : {}),
    ...(deadline.ok && deadline.value !== undefined ? { deadlineHours: deadline.value } : {}),
    ...(worktree === undefined ? {} : { worktree }),
    ...(gate === undefined ? {} : { gate }),
  };
  await createTask(where.tasks, record);

  if (options.has("queue")) {
    if (options.has("json")) console.log(JSON.stringify({ ok: true, id: record.id, queued: true }));
    else {
      console.log(record.id);
      console.error(`mind task: ${record.id} is queued — no runner was started`);
    }
    return 0;
  }

  if (options.has("detach")) {
    const started = await detach(record, where);
    if (started.how === "already") return alreadyRunning(record.id, started);
    if (options.has("json")) {
      console.log(JSON.stringify({ ok: true, id: record.id, detached: true, pid: "pid" in started ? started.pid : null, unit: started.how === "unit" ? started.unit : null }));
    } else {
      console.log(record.id);
      console.error(`mind task: ${record.id} is running in the background (${where_(started)}) — \`mind task show ${record.id} ${where.dir} --subject ${where.subject}\``);
    }
    return 0;
  }
  console.error(`mind task: ${record.id} — ${goal}`);
  const code = await carry(record, where, (line) => console.error(line));
  return printFinal(where, record.id, options.has("json"), code);
}

async function printFinal(where: Place, id: string, json: boolean, code: number): Promise<number> {
  const read = await readTask(where.tasks, where.subject, id);
  if (!read.ok) return code;
  const summary = summarise(read.record);
  if (json) console.log(JSON.stringify(summary));
  else if (summary.result !== null) console.log(summary.result);
  return code;
}

async function cmdRun(argv: readonly string[], resuming: boolean): Promise<number> {
  const { positional, options } = parseArgs(argv, RUN_BOOLEANS);
  if (positional.length !== 2) return usageError(USAGE);
  const got = await place(positional[1], options.get("subject"));
  if (!got.ok) return got.code;
  const where = got.place;
  const nested = await underTurn(where);
  if (nested !== undefined) return nested;
  const read = await readTask(where.tasks, where.subject, positional[0]!);
  if (!read.ok) return usageError(read.reason);
  // S18.6: a runner is a runner, whoever asks for it while the supervisor is paused.
  const blocked = await pausedHere(where);
  if (blocked !== undefined) return blocked;
  if (resuming && !resumable(shownStatus(read.record))) {
    console.error(`mind task: ${read.record.id} is ${shownStatus(read.record)}, not interrupted or parked — nothing to resume.`);
    return 5;
  }
  if (resuming && options.has("detach")) {
    const started = await detach(read.record, where);
    if (started.how === "already") return alreadyRunning(read.record.id, started);
    console.log(read.record.id);
    console.error(`mind task: ${read.record.id} resumes in the background (${where_(started)})`);
    return 0;
  }
  // A detached runner has no one reading its output: every line goes to the task's own log (600).
  const log = `${taskDirIn(where.tasks, read.record.id)}/${LOG_FILE}`;
  const say = options.has("detached")
    ? (line: string) => appendFileSync(log, `${new Date().toISOString()} ${line}\n`, { mode: 0o600 })
    : (line: string) => console.error(line);
  const code = await carry(read.record, where, say);
  return options.has("detached") ? code : printFinal(where, read.record.id, options.has("json"), code);
}

/**
 * S22.10: carry on every task that is interrupted, or parked until a time that has come. Run by the owner's timer; it
 * starts nothing of its own accord and refuses while the brake is on.
 */
/**
 * The machine's facts for the queue's guard (S18.3): the backend is asked only when a queued task needs this machine's
 * model (any other backend's readiness is the runner's own business, S18.2); the disk is read where the tasks live; and
 * the GPU and port are not asked here — `null` is unknown, not bad.
 */
/** The tick's guard facts — one implementation, in `src/task/status.ts`, shared with `task status` (S18.7). */
async function guardNow(records: readonly TaskRecord[], tasks: string): Promise<GuardFacts> {
  return await guardFactsNow(records, tasks, dialEnv().env);
}

async function cmdTick(argv: readonly string[]): Promise<number> {
  const { positional, options } = parseArgs(argv, TICK_BOOLEANS);
  if (positional.length !== 1) return usageError(USAGE);
  const max = wholeNumber(options.get("max"), "--max", 1, 50);
  if (!max.ok) return usageError(max.reason);
  const got = await place(positional[0], options.get("subject"));
  if (!got.ok) return got.code;
  const where = got.place;
  const nested = await underTurn(where);
  if (nested !== undefined) return nested;
  const verdict = await decideDial(where.dir, dialEnv(), where.subject);
  if (verdict.effective.stopped) {
    console.error("mind task: the tick did nothing — the brake is on (`mind stop`); `mind autonomy resume` releases it.");
    return 4;
  }
  const blocked = await pausedHere(where);
  if (blocked !== undefined) return blocked;
  const { records } = await listTasks(where.tasks, where.subject);
  const choices = tickChoices(records, Date.now(), max.value ?? DEFAULT_TICK_MAX);
  const outcomes: { id: string; action: string; why: string }[] = [];
  for (const choice of choices) {
    let action: string = choice.action;
    let why = choice.why;
    if (choice.action === "resume" && !options.has("dry-run")) {
      const record = records.find((entry) => entry.id === choice.id)!;
      const started = await detach(record, where);
      if (started.how === "already") {
        action = "skip";
        why = "a runner is already on it";
      } else {
        action = "resumed";
      }
    } else if (choice.action === "resume") {
      action = "would resume";
    }
    outcomes.push({ id: choice.id, action, why });
  }
  if (options.has("accept-queued")) {
    const guard = await guardNow(records, where.tasks);
    const plan = planTick(records, { brake: false, guard });
    const started: { id: string; why: string }[] = [];
    for (const choice of plan.start) {
      const record = records.find((entry) => entry.id === choice.id)!;
      if (options.has("dry-run")) {
        outcomes.push({ id: choice.id, action: "would accept", why: choice.why });
        continue;
      }
      const began = await detach(record, where);
      if (began.how === "already") {
        outcomes.push({ id: choice.id, action: "skip", why: "a runner is already on it" });
      } else {
        started.push({ id: choice.id, why: choice.why });
        outcomes.push({ id: choice.id, action: "accepted", why: choice.why });
      }
    }
    for (const choice of plan.skip) outcomes.push({ id: choice.id, action: "queued", why: choice.why });
    if (!options.has("dry-run")) {
      await writeSupervisor(where.tasks, stateFrom(plan, started, new Date().toISOString())).catch((error: unknown) => {
        console.error(`mind task: the supervisor's report was not written: ${error instanceof Error ? error.message : String(error)}`);
      });
    }
    // A failed task that will not run again is set aside in the dead letter, once (D-211): the owner reads it, and
    // only a person requeues it (`mind task requeue`).
    if (!options.has("dry-run")) {
      const at = new Date();
      let setAside = 0;
      for (const record of records) {
        if (!shouldSetAside(record)) continue;
        if ((await readDeadLetter(where.tasks, record.id)) !== undefined) continue;
        await writeDeadLetter(where.tasks, letterFor(record, at)).then(() => (setAside += 1)).catch(() => undefined);
      }
      if (setAside > 0) console.error(`mind task: ${setAside} failed task(s) set aside in the dead letter — \`mind task dead\` lists them.`);
    }
  }
  if (options.has("json")) console.log(JSON.stringify({ ok: true, dryRun: options.has("dry-run"), tasks: outcomes }));
  else if (outcomes.length === 0) console.log("nothing to carry on");
  else for (const outcome of outcomes) console.log(`${outcome.id}  ${outcome.action} — ${outcome.why}`);
  return 0;
}

/**
 * S18.7 (AO-1, AO-3, AO-5) — the supervisor as it stands: the last tick (or the silence that replaced it), the
 * pause, how many tasks are running, queued, parked and interrupted, the guard the next tick would apply, and what
 * the tasks have used — with no cap it is compared to. The same object the page's strip is handed.
 */
async function cmdStatus(argv: readonly string[]): Promise<number> {
  const { positional, options } = parseArgs(argv, STATUS_BOOLEANS);
  if (positional.length !== 1) return usageError(USAGE);
  const got = await place(positional[0], options.get("subject"));
  if (!got.ok) return got.code;
  const where = got.place;
  const { records, unreadable } = await listTasks(where.tasks, where.subject);
  const verdict = await decideDial(where.dir, dialEnv(), where.subject);
  const status = await readSupervisorStatus(where.tasks, { records }, {
    tick: await readSupervisor(where.tasks),
    braked: verdict.effective.stopped,
    env: dialEnv().env,
    now: new Date(),
  });
  if (options.has("json")) {
    console.log(JSON.stringify({ ...status, unreadable }));
    return 0;
  }
  for (const bad of unreadable) console.error(`mind task: ${bad}`);
  for (const line of statusLines(where.subject, status)) console.log(line);
  return 0;
}

/**
 * S18.6 (AO-5) — the soft kill switch. What would start work says this while the pause is on, and nothing else
 * happens; `--queue` is the exception, because a queued task starts nothing until a tick takes it.
 */
async function pausedHere(where: Place): Promise<number | undefined> {
  const state = await pauseOf(where.tasks);
  if (!state.paused) return undefined;
  const since = state.at === null ? "" : ` since ${state.at}`;
  const who = state.by === null ? "" : ` (${state.by})`;
  console.error(`mind task: nothing was started — the supervisor is paused${since}${who}; \`mind task resume-all\` starts it again.`);
  return 4;
}

/** Who asked, for the pause's own file: the same words a stop request uses. */
const askedBy = (options: ReadonlyMap<string, string>): string => (options.get("via") === "web" ? "the owner, on the web page" : "the owner, at a terminal");

/** `mind task pause` — a step that is running finishes; no next step, no queued task, no runner of any kind starts. */
async function cmdPause(argv: readonly string[]): Promise<number> {
  const { positional, options } = parseArgs(argv, PAUSE_BOOLEANS);
  if (positional.length !== 1) return usageError(USAGE);
  const got = await place(positional[0], options.get("subject"));
  if (!got.ok) return got.code;
  const where = got.place;
  const was = await pauseOf(where.tasks);
  const state = await requestPause(where.tasks, askedBy(options), new Date());
  // Only a task a runner is holding has a step to finish; a queued one is simply not taken (S18.6).
  const running = (await listTasks(where.tasks, where.subject)).records.filter((record) => holdsRunner(record.status)).length;
  if (options.has("json")) {
    console.log(JSON.stringify({ ok: true, paused: true, since: state.at, by: state.by, alreadyPaused: was.paused, running }));
    return 0;
  }
  if (was.paused) console.log(`paused already${was.at === null ? "" : ` since ${was.at}`}${was.by === null ? "" : ` (${was.by})`} — nothing new was asked`);
  else console.log(`paused — no step starts and no queued task is taken until \`mind task resume-all\``);
  // What a person expects after pressing it: the steps now running finish, and their tasks are set aside.
  if (running > 0) console.error(`mind task: ${running} task(s) are running; each finishes the step it is on, then parks.`);
  return 0;
}

/** `mind task resume-all` — start work again, and carry on the tasks the pause set aside. */
async function cmdResumeAll(argv: readonly string[]): Promise<number> {
  const { positional, options } = parseArgs(argv, RESUME_ALL_BOOLEANS);
  if (positional.length !== 1) return usageError(USAGE);
  const got = await place(positional[0], options.get("subject"));
  if (!got.ok) return got.code;
  const where = got.place;
  const was = await clearPause(where.tasks);
  const { records } = await listTasks(where.tasks, where.subject);
  const aside = records.filter(parkedByPause);
  const outcomes: { id: string; action: string; why: string }[] = [];
  for (const record of aside) {
    const started = await detach(record, where);
    outcomes.push(
      started.how === "already"
        ? { id: record.id, action: "skip", why: "a runner is already on it" }
        : { id: record.id, action: "resumed", why: "it was parked by the pause" },
    );
  }
  const resumed = outcomes.filter((outcome) => outcome.action === "resumed").length;
  if (options.has("json")) {
    console.log(JSON.stringify({ ok: true, wasPaused: was, resumed, tasks: outcomes }));
    return 0;
  }
  console.log(was ? "the pause is released — new steps and queued tasks start again" : "it was not paused; nothing to release");
  if (outcomes.length === 0) console.log("no task was set aside by the pause");
  for (const outcome of outcomes) console.log(`${outcome.id}  ${outcome.action} — ${outcome.why}`);
  return 0;
}


const DEAD_BOOLEANS: readonly string[] = ["json"];

/** `mind task dead` — the tasks a tick will not run again, and why (D-211). */
async function cmdDead(argv: readonly string[]): Promise<number> {
  const { positional, options } = parseArgs(argv, DEAD_BOOLEANS);
  if (positional.length !== 1) return usageError(USAGE);
  const got = await place(positional[0], options.get("subject"));
  if (!got.ok) return got.code;
  const letters = await listDeadLetters(got.place.tasks);
  if (options.has("json")) {
    console.log(JSON.stringify({ dead: letters }));
    return 0;
  }
  if (letters.length === 0) {
    console.log("no dead letters");
    return 0;
  }
  for (const letter of letters) {
    console.log(`${letter.id}  ${letter.kind}  ${letter.attempts} attempt(s)  repair: ${letter.repair} — ${letter.why}`);
  }
  return 0;
}

const REQUEUE_BOOLEANS: readonly string[] = ["json", "yes"];

/** `mind task requeue` — a person puts a set-aside task back in the queue (D-211). It needs `--yes`. */
async function cmdRequeue(argv: readonly string[]): Promise<number> {
  const { positional, options } = parseArgs(argv, REQUEUE_BOOLEANS);
  if (positional.length !== 2) return usageError(USAGE);
  const [id, dir] = positional as [string, string];
  const got = await place(dir, options.get("subject"));
  if (!got.ok) return got.code;
  const read = await readTask(got.place.tasks, got.place.subject, id);
  if (!read.ok) {
    console.error(`mind task: ${read.reason}`);
    return read.missing ? 2 : 1;
  }
  const letter = await readDeadLetter(got.place.tasks, id);
  if (letter === undefined) {
    console.error("mind task: no dead letter for that task — it is not set aside");
    return 2;
  }
  const problem = requeueProblem(letter);
  if (problem !== undefined) {
    console.error(`mind task: not requeued — ${problem}`);
    return 1;
  }
  if (!options.has("yes")) {
    console.log(`would requeue ${id} — run again with --yes: it goes back to the queue with a fresh runner count.`);
    return 0;
  }
  const at = new Date();
  await writeTask(got.place.tasks, requeued(read.record, at));
  await removeDeadLetter(got.place.tasks, id);
  if (options.has("json")) console.log(JSON.stringify({ requeued: id, at: at.toISOString() }));
  else console.log(`${id} requeued — \`mind task tick --accept-queued\` can start it.`);
  return 0;
}

async function cmdList(argv: readonly string[]): Promise<number> {
  const { positional, options } = parseArgs(argv, LIST_BOOLEANS);
  if (positional.length !== 1) return usageError(USAGE);
  const got = await place(positional[0], options.get("subject"));
  if (!got.ok) return got.code;
  const { records, unreadable } = await listTasks(got.place.tasks, got.place.subject);
  const summaries = records.map((record) => summarise(record));
  if (options.has("json")) {
    console.log(JSON.stringify({ tasks: summaries, unreadable }));
    return 0;
  }
  for (const bad of unreadable) console.error(`mind task: ${bad}`);
  if (summaries.length === 0) console.log("no tasks");
  for (const summary of summaries) console.log(listLine(summary));
  return 0;
}

async function cmdShow(argv: readonly string[]): Promise<number> {
  const { positional, options } = parseArgs(argv, SHOW_BOOLEANS);
  if (positional.length !== 2) return usageError(USAGE);
  const got = await place(positional[1], options.get("subject"));
  if (!got.ok) return got.code;
  const read = await readTask(got.place.tasks, got.place.subject, positional[0]!);
  if (!read.ok) {
    console.error(`mind task: ${read.reason}`);
    return read.missing ? 2 : 1;
  }
  const summary = summarise(read.record);
  const approvals = await approvalsOf(dialEnv(), got.place.tasks, read.record, new Date());
  // GL-01: a held action's reasons are English, and carry the Thai meaning only when Thai is chosen.
  const language = chosenLanguage(process.env);
  if (options.has("json")) console.log(JSON.stringify({ ...summary, approvals: approvals.map((a) => ({ ...a, reasons: reasonsIn(a.reasons, language) })) }));
  else {
    for (const line of showLines(summary)) console.log(line);
    if (approvals.length > 0) console.log("  sensitive actions (D-156):");
    for (const a of approvals) {
      console.log(`    ${a.id} — ${a.status === "refused" ? NOT_ALLOWED_YET : a.status}${a.status === "pending" ? ` until ${a.expiresAt}` : ""}: ${describeHeld(a)}`);
      if (a.follows !== null) console.log(`      it follows the yes to: ${describeHeld(a.follows)}`);
      if (a.carriesValue) console.log(`      ${VALUE_NOT_SHOWN}`);
      if (a.status === "pending") console.log(`      \`mind task approve ${summary.id} ${a.id} ${positional[1]} --subject ${got.place.subject}\` · or deny`);
    }
  }
  return 0;
}

async function cmdDecide(argv: readonly string[], verdict: "approve" | "deny"): Promise<number> {
  const { positional, options } = parseArgs(argv, verdict === "approve" ? APPROVE_BOOLEANS : DENY_BOOLEANS);
  if (positional.length !== 3) return usageError(USAGE);
  const got = await place(positional[2], options.get("subject"));
  if (!got.ok) return got.code;
  // Review of PR #24, finding 1: an answer is a person's, at a terminal (or on the web page, behind its key).
  // A script or an agent's shell has a pipe at one end — the same test D-032 uses for `origin`, on all three
  // streams. `script` can fake a terminal, so `answerHeld` also refuses from below a recorded turn or runner.
  if (!(isatty(0) && isatty(1) && isatty(2))) {
    console.error(
      "mind task: nothing was answered — an approval is answered by a person: at a terminal, or with " +
        "Yes / No on the web page. This command was not run at a terminal.",
    );
    return 4;
  }
  const answer = await answerHeld({
    env: dialEnv(),
    tasks: got.place.tasks,
    subject: got.place.subject,
    task: positional[0]!,
    approval: positional[1]!,
    verdict,
    by: "the owner, at a terminal",
    stop: options.has("stop"),
    now: new Date(),
    from: "terminal",
  });
  if (options.has("json")) {
    const language = chosenLanguage(process.env);
    console.log(JSON.stringify(answer.ok ? { ok: true, approval: { ...answer.approval, reasons: reasonsIn(answer.approval.reasons, language) } } : { ok: false, kind: answer.kind, reason: answer.reason }));
  }
  if (!answer.ok) {
    console.error(`mind task: ${answer.reason}`);
    return answerCode(answer).exit;
  }
  console.error(`mind task: ${verdict === "approve" ? "approved — it happens once, now" : "denied — it does not happen, and the task is told"}: ${describeHeld(answer.approval)}`);
  return 0;
}

async function cmdStop(argv: readonly string[]): Promise<number> {
  const { positional, options } = parseArgs(argv, STOP_BOOLEANS);
  if (positional.length !== 2) return usageError(USAGE);
  const got = await place(positional[1], options.get("subject"));
  if (!got.ok) return got.code;
  const stopped = await stopTask(dialEnv(), got.place.tasks, got.place.subject, positional[0]!, {
    now: () => new Date(),
    by: "mind task stop",
    endBrowser: async (task) => {
      await browserDown(dialEnv(), task);
    },
    endUnit: (task) => endTaskUnit(task, runShort, process.env),
  });
  if (!stopped.ok) {
    console.error(`mind task: ${stopped.reason}`);
    return 2;
  }
  const { result } = stopped;
  if (options.has("json")) console.log(JSON.stringify({ ok: true, id: result.id, outcome: result.outcome, status: result.status }));
  else {
    console.log(
      result.outcome === "already-final"
        ? `${result.id} had ended already (${result.status})`
        : result.outcome === "stopped"
          ? `${result.id} stopped${result.turn === null ? "" : " — its step's turn was ended"}`
          : `${result.id} was asked to stop; its runner has not closed it yet`,
    );
    for (const survivor of result.turn?.survivors ?? []) console.log(`  still alive: pid ${survivor.pid} — kill -KILL -${survivor.pgid}`);
  }
  return result.turn !== null && result.turn.survivors.length > 0 ? 1 : 0;
}

export async function cmdTask(argv: readonly string[]): Promise<number> {
  const [sub, ...rest] = argv;
  switch (sub) {
    case "new":
      return cmdNew(rest);
    case "list":
      return cmdList(rest);
    case "show":
      return cmdShow(rest);
    case "stop":
      return cmdStop(rest);
    case "run":
      return cmdRun(rest, false);
    case "resume":
      return cmdRun(rest, true);
    case "tick":
      return cmdTick(rest);
    case "status":
      return cmdStatus(rest);
    case "pause":
      return cmdPause(rest);
    case "resume-all":
      return cmdResumeAll(rest);
    case "dead":
      return cmdDead(rest);
    case "requeue":
      return cmdRequeue(rest);
    case "approve":
      return cmdDecide(rest, "approve");
    case "deny":
      return cmdDecide(rest, "deny");
    default:
      return usageError(USAGE);
  }
}

/** The gate's longest run. A gate that hangs is red, with that said, not a task that never ends. */
const GATE_SECONDS = 900;

/** S22.12 AC2: run the task's gate in its worktree, as a command and arguments (no shell), with a deadline. */
async function runGate(record: TaskRecord): Promise<{ readonly pass: boolean; readonly output: string }> {
  if (record.gate === undefined) return { pass: true, output: "" };
  let child;
  try {
    child = spawnGuarded([...record.gate], { cwd: record.cwd, env: process.env });
  } catch (cause) {
    return { pass: false, output: `the gate could not be started: ${cause instanceof Error ? cause.message.split("\n")[0] : String(cause)}` };
  }
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    child.kill();
  }, GATE_SECONDS * 1000);
  const [stdout, stderr] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text()]);
  await child.exited;
  clearTimeout(timer);
  const output = `${stdout}${stderr === "" ? "" : `\n${stderr}`}`;
  if (timedOut) return { pass: false, output: `the gate ran longer than ${GATE_SECONDS} seconds and was ended.\n${output}` };
  return { pass: child.exitCode === 0, output };
}

/** S22.12 AC2: what git says about the worktree against its base, for the person who will merge it. */
async function readHandoff(record: TaskRecord): Promise<Handoff | undefined> {
  const tree = record.worktree;
  if (tree === undefined || record.gate === undefined) return undefined;
  const stat = await guardedGit(["git", "diff", "--stat", tree.base], tree.path);
  const others = await guardedGit(["git", "ls-files", "--others", "--exclude-standard"], tree.path);
  if (stat.code !== 0) return undefined;
  return handoffOf({
    repo: tree.repo,
    branch: tree.branch,
    base: tree.base,
    gate: record.gate.join(" "),
    at: new Date().toISOString(),
    diffStat: stat.stdout.trim(),
    untracked: others.code === 0 ? others.stdout.split("\n").filter((line) => line !== "") : [],
  });
}
