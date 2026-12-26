/**
 * The Claude Duet adapter (S9.3, D-212): Anthropic's proactive assistant as a chat platform, behind `BotAdapter`.
 *
 * **Assumed wire.** Anthropic's own pages, as read on 2026-12-17, describe no API, webhook or A2A endpoint through
 * which other software can send Duet a message or receive one: Duet reaches its user through its app, its
 * notifications and the user's Claude Code sessions and projects, and it reaches other services through the
 * connectors and plugins the user has added in Claude. Whether Anthropic's terms allow an automated agent to talk
 * to it, who holds the key, and what it costs are the owner's to supply (TBD-OWNER in D-212). This file speaks the
 * shape below, which is ours and is run only against the fake bot server in `test/`; when a real interface exists,
 * this file is the one that changes (S9.1 AC4) and the conformance suite says whether it still holds.
 *
 * - `GET  <origin>/v1/duet/messages` → `{ messages: [{ id, thread: { id }, author: { id }, text }] }`
 * - `POST <origin>/v1/duet/replies`  ← `{ thread_id, text }`
 *
 * Off by default, twice over: nothing registers or imports this adapter, and it has **no default origin** — a caller
 * has to hand it one, so no build of mind can reach a vendor by accident (I-1: nothing depends on it; I-6: the only
 * text that reaches `send` has been through `guardBot`). The token is read from its file on each call, goes in the
 * `Authorization` header and nowhere else, and is never in an error. Duet only answers here: `initiates` is false,
 * and the guard refuses a thread that has not spoken to us.
 */

import { readFile } from "node:fs/promises";
import type { BotAdapter } from "./bot.ts";
import type { ChatMessage, SendResult } from "./chat.ts";

export const CLAUDE_DUET_ID = "claude-duet";

export interface ClaudeDuetOptions {
  /** `https://…` (or loopback http for a fake). There is no default: the address is the owner's to give. */
  readonly origin: string;
  readonly tokenFile: string;
  readonly timeoutMs?: number;
  /** The longest text one reply may carry, in bytes. Whatever the vendor's limit is; 4000 until it is known. */
  readonly maxTextBytes?: number;
}

interface DuetMessage {
  readonly id?: unknown;
  readonly thread?: { readonly id?: unknown };
  readonly author?: { readonly id?: unknown };
  readonly text?: unknown;
}

/** One message as this platform's, or `undefined` when any part of it is missing or not a string. */
function toChatMessage(item: DuetMessage | null | undefined): ChatMessage | undefined {
  const chatId = item?.thread?.id;
  const userId = item?.author?.id;
  const messageId = item?.id;
  const text = item?.text;
  if (typeof chatId !== "string" || typeof userId !== "string" || typeof messageId !== "string") return undefined;
  if (typeof text !== "string" || text === "") return undefined;
  return { platform: CLAUDE_DUET_ID, chatId, userId, messageId, text };
}

export function claudeDuet(options: ClaudeDuetOptions): BotAdapter {
  const timeout = options.timeoutMs ?? 5000;
  const authorization = async (): Promise<Record<string, string>> => ({
    authorization: `Bearer ${(await readFile(options.tokenFile, "utf8")).trim()}`,
  });
  // Only the kind of failure, never the error's message: it may carry a path, a URL or text that was being sent.
  const reasonOf = (error: unknown): string => (error instanceof Error ? error.name : "failed");

  return {
    botId: CLAUDE_DUET_ID,
    platform: CLAUDE_DUET_ID,
    endpointOrigin: options.origin,
    tokenFile: options.tokenFile,
    capabilities: { initiates: false, maxTextBytes: options.maxTextBytes ?? 4000 },

    async poll() {
      try {
        const res = await fetch(`${options.origin}/v1/duet/messages`, { headers: await authorization(), signal: AbortSignal.timeout(timeout) });
        if (!res.ok) return { messages: [], error: `${CLAUDE_DUET_ID} answered ${res.status}` };
        const body = (await res.json()) as { messages?: unknown };
        const messages: ChatMessage[] = [];
        if (Array.isArray(body.messages)) {
          for (const item of body.messages as (DuetMessage | null)[]) {
            const message = toChatMessage(item);
            if (message !== undefined) messages.push(message);
          }
        }
        return { messages };
      } catch (error) {
        return { messages: [], error: `${CLAUDE_DUET_ID} could not be polled (${reasonOf(error)})` };
      }
    },

    async send(chatId: string, text: string): Promise<SendResult> {
      try {
        const res = await fetch(`${options.origin}/v1/duet/replies`, {
          method: "POST",
          headers: { ...(await authorization()), "content-type": "application/json" },
          body: JSON.stringify({ thread_id: chatId, text }),
          signal: AbortSignal.timeout(timeout),
        });
        return res.ok ? { ok: true } : { ok: false, reason: `${CLAUDE_DUET_ID} answered ${res.status}` };
      } catch (error) {
        return { ok: false, reason: `${CLAUDE_DUET_ID} could not be reached (${reasonOf(error)})` };
      }
    },
  };
}
