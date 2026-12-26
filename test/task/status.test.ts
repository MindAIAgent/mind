/**
 * S18.7 — the supervisor as it stands: the last tick or the silence that replaced it, the pause, the counts, the
 * guard and what the tasks have used. Pure over records, the tick's report, the pause and the guard's facts; the one
 * thing that touches the machine is {@link guardFactsNow}, and it is handed its probe.
 */

import { afterEach, describe, expect, test } from "bun:test";
import { mkdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { clearPause, requestPause } from "../../src/task/pause.ts";
import { guardFactsNow, readSupervisorStatus, SILENT_AFTER_MINUTES, statusLines, supervisorStatus, tickLine } from "../../src/task/status.ts";
import { MIN_DISK_BYTES, MIN_VRAM_BYTES } from "../../src/task/supervisor.ts";
import { aTask, cleanup, SUBJECT, tempHome } from "./fixture.ts";

const scratch: string[] = [];
afterEach(() => cleanup(scratch));

const NOW = new Date("2026-10-05T12:00:00.000Z");
const GREEN = { backendReady: true, vramFreeBytes: MIN_VRAM_BYTES, diskFreeBytes: MIN_DISK_BYTES, portFree: true };
const NOT_PAUSED = { paused: false, by: null, at: null };
const stat = (pid: number) => (pid === process.pid ? { startTicks: 1 } : null);

describe("the supervisor's status (S18.7)", () => {
  test("counts what is running, queued, parked and interrupted, and sums what the tasks have used", () => {
    const records = [
      aTask({ id: "t-00000001", status: "running", runner: { pid: process.pid, start: 1, since: "2026-10-05T11:00:00Z" }, used: { turns: 3, activeMs: 60_000, tokens: 100, tokensUnknown: 0, usdMicros: 1_000, usdUnknown: 0 } }),
      aTask({ id: "t-00000002", status: "planning", runner: { pid: process.pid, start: 1, since: "2026-10-05T11:00:00Z" }, used: { turns: 1, activeMs: 30_000, tokens: 0, tokensUnknown: 1, usdMicros: 500, usdUnknown: 2 } }),
      aTask({ id: "t-00000003", status: "queued" }),
      aTask({ id: "t-00000004", status: "parked", reason: "its backend was not ready" }),
      // A runner that is gone: `task list` says interrupted, and so does this.
      aTask({ id: "t-00000005", status: "running", generation: 1, runner: { pid: 999_999, start: 1, since: "2026-10-05T11:00:00Z" } }),
      aTask({ id: "t-00000006", status: "waiting-backend", runner: { pid: process.pid, start: 1, since: "2026-10-05T11:00:00Z" } }),
    ];
    const status = supervisorStatus(records, undefined, NOT_PAUSED, GREEN, false, NOW, stat);
    expect(status.counts).toEqual({ running: 2, queued: 1, parked: 1, interrupted: 1, waitingBackend: 1 });
    expect(status.tasks).toBe(6);
    expect(status.used).toEqual({ turns: 4, activeMs: 90_000, tokens: 100, tokensUnknown: 1, usdMicros: 1_500, usdUnknown: 2 });
    expect(status.guard).toEqual({ ok: true, problem: null });
    expect(status.paused).toBeNull();
    expect(status.braked).toBe(false);
  });

  test("the last tick, and the silence that replaces it (AC2)", () => {
    const ticked = supervisorStatus([], { tickedAt: "2026-10-05T11:58:00.000Z" }, NOT_PAUSED, GREEN, false, NOW, stat);
    expect({ at: ticked.tickedAt, minutes: ticked.silentMinutes, silent: ticked.silent }).toEqual({ at: "2026-10-05T11:58:00.000Z", minutes: 2, silent: false });
    expect(tickLine(ticked)).toBe("last tick 2026-10-05T11:58:00.000Z (2 min ago)");

    // Five minutes is the line (SILENT_AFTER_MINUTES): a tick that should have run by now and has not.
    const quiet = supervisorStatus([], { tickedAt: "2026-10-05T11:55:00.000Z" }, NOT_PAUSED, GREEN, false, NOW, stat);
    expect({ minutes: quiet.silentMinutes, silent: quiet.silent }).toEqual({ minutes: SILENT_AFTER_MINUTES, silent: true });
    expect(tickLine(quiet)).toContain("supervisor silent 5 min");
    expect(tickLine(quiet)).toContain("is its timer running?");

    // Never ticked is said as never, not as silence: there is no interval to have missed yet.
    const never = supervisorStatus([], undefined, NOT_PAUSED, GREEN, false, NOW, stat);
    expect({ at: never.tickedAt, minutes: never.silentMinutes, silent: never.silent }).toEqual({ at: null, minutes: null, silent: false });
    expect(tickLine(never)).toContain("no tick has run yet");
    // A report whose time cannot be read is not evidence of silence either.
    expect(supervisorStatus([], { tickedAt: "not a time" }, NOT_PAUSED, GREEN, false, NOW, stat).silent).toBe(false);
  });

  test("the pause, the brake and the guard are each said in words a person can act on", () => {
    const paused = supervisorStatus([], undefined, { paused: true, by: "the owner, on the web page", at: "2026-10-05T11:00:00.000Z" }, GREEN, false, NOW, stat);
    expect(paused.paused).toEqual({ by: "the owner, on the web page", at: "2026-10-05T11:00:00.000Z" });
    expect(statusLines(SUBJECT, paused).join("\n")).toContain("paused at 2026-10-05T11:00:00.000Z by the owner, on the web page");

    // The brake outranks the pause, and the strip says so rather than two contradictory lines.
    const braked = supervisorStatus([], undefined, { paused: true, by: null, at: null }, GREEN, true, NOW, stat);
    expect(statusLines(SUBJECT, braked).join("\n")).toContain("the brake is on (`mind stop`) — nothing runs at all");

    const refused = supervisorStatus([], undefined, NOT_PAUSED, { ...GREEN, diskFreeBytes: MIN_DISK_BYTES - 1 }, false, NOW, stat);
    expect(refused.guard.ok).toBe(false);
    expect(statusLines(SUBJECT, refused).join("\n")).toContain("refusing: less than 20 GiB of disk is free");
  });

  test("what has been used is shown with no cap compared to it, and a floor says it is a floor (AO-5)", () => {
    const status = supervisorStatus(
      [aTask({ used: { turns: 2, activeMs: 90_000, tokens: 10, tokensUnknown: 1, usdMicros: 1_234, usdUnknown: 3 } })],
      { tickedAt: "2026-10-05T11:59:00.000Z" },
      NOT_PAUSED,
      GREEN,
      false,
      NOW,
      stat,
    );
    const text = statusLines(SUBJECT, status).join("\n");
    expect(text).toContain("2 turn(s) · 1.5 min · 10 token(s) · $0.001234 — no daily cap (AO-5)");
    expect(text).toContain("1 step(s) reported no tokens, so that count is a floor");
    expect(text).toContain("3 step(s) had no price, so the money is a floor");
    // Nothing names a limit it is near: AO-5 chose none.
    expect(text.toLowerCase()).not.toContain("cap:");
    expect(text.toLowerCase()).not.toContain("remaining");
  });
});

describe("the guard's facts, as a status ask can afford them", () => {
  test("the backend is probed only when a queued task has nowhere to go but this machine, and disk is read where the tasks live", async () => {
    const box = await tempHome(scratch);
    await mkdir(box.tasks, { recursive: true });
    let asked = 0;
    const probe = async () => {
      asked += 1;
      return { ready: false, reason: "LiteLLM did not answer" } as const;
    };
    // Nothing queued, or a queued task with a cloud step of its own to try: nothing to probe, and green on that count.
    expect((await guardFactsNow([aTask({ backend: "claude" })], box.tasks, {}, probe)).backendReady).toBe(true);
    expect((await guardFactsNow([aTask({ status: "queued", backend: "claude" })], box.tasks, {}, probe)).backendReady).toBe(true);
    expect(asked).toBe(0);
    // A queued task on a local chain: one probe, and what it said.
    const down = await guardFactsNow([aTask({ status: "queued", backend: "claude-local" })], box.tasks, {}, probe);
    expect(asked).toBe(1);
    expect(down.backendReady).toBe(false);
    // Disk is read, and VRAM and port are unknown rather than bad.
    expect(down.diskFreeBytes).toBeGreaterThan(0);
    expect(down.vramFreeBytes).toBeNull();
    expect(down.portFree).toBeNull();
    // A tasks directory that does not exist is `null`, not a failure.
    await rm(box.tasks, { recursive: true, force: true });
    expect((await guardFactsNow([], box.tasks, {})).diskFreeBytes).toBeNull();
  });
});

describe("the whole status for a subject", () => {
  test("it reads the pause file and the tick's report from the tasks directory, and says what it found", async () => {
    const box = await tempHome(scratch);
    await mkdir(box.tasks, { recursive: true });
    await requestPause(box.tasks, "the owner, at a terminal", new Date("2026-10-05T11:30:00Z"));
    const status = await readSupervisorStatus(
      box.tasks,
      { records: [aTask({ status: "queued" })] },
      { tick: { tickedAt: "2026-10-05T11:40:00.000Z" }, braked: false, env: {}, now: NOW },
    );
    expect(status.paused).toEqual({ by: "the owner, at a terminal", at: "2026-10-05T11:30:00.000Z" });
    expect(status.counts.queued).toBe(1);
    expect(status.silent).toBe(true);
    expect(status.silentMinutes).toBe(20);
    await clearPause(box.tasks);
    const released = await readSupervisorStatus(box.tasks, { records: [] }, { tick: undefined, braked: false, env: {}, now: NOW });
    expect(released.paused).toBeNull();
    expect(released.tasks).toBe(0);
    expect(join(box.tasks, "paused.json")).toBeString();
  });
});
