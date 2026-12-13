/**
 * One progress message per turn: posted in the thread on the turn's first tool
 * call, edited as later tool calls arrive, and settled when the turn ends.
 *
 * Each edit re-reads the turn's tool calls from the control plane, so the only
 * state kept here is the message's ts. The control plane sends at most one
 * tool-call callback every 3 seconds per session, which keeps edits within
 * Slack's guidance for `chat.update` and leaves no two first callbacks racing
 * to post.
 *
 * https://docs.slack.dev/ai/developing-agents#posting-messages
 */

import { createKvCacheStore } from "@open-inspect/shared/cache-store";
import { postMessage, updateMessage } from "@open-inspect/shared/slack";
import type { ToolCallSummary } from "@open-inspect/shared/types/artifacts";
import { z } from "zod";
import { extractAgentResponse } from "../completion/extractor";
import { createLogger } from "../logger";
import { isThreadSessionClosed } from "../sessions/thread-session-store";
import type { Env } from "../types";
import { renderProgress, type TurnOutcome } from "./plan";

const log = createLogger("progress");

/** Long enough to outlive any turn; the entry is only read while its turn runs or settles. */
const PROGRESS_TTL_MS = 2 * 24 * 60 * 60 * 1000;

const progressEntrySchema = z.object({
  ts: z.string().min(1),
  /** The turn has ended: working edits stop. */
  settled: z.literal(true).optional(),
  /** Slack shows how the turn ended. Until then a later settle tries again. */
  finalShown: z.literal(true).optional(),
});
type ProgressEntry = z.infer<typeof progressEntrySchema>;

export interface TurnRef {
  sessionId: string;
  messageId: string;
  channel: string;
  threadTs: string;
  traceId?: string;
}

function progressKey(turn: Pick<TurnRef, "sessionId" | "messageId">): string {
  return `progress:${turn.sessionId}:${turn.messageId}`;
}

async function loadEntry(env: Env, turn: TurnRef): Promise<ProgressEntry | null> {
  const parsed = progressEntrySchema.safeParse(
    await createKvCacheStore(env.SLACK_KV).get(progressKey(turn), "json")
  );
  return parsed.success ? parsed.data : null;
}

async function saveEntry(env: Env, turn: TurnRef, entry: ProgressEntry): Promise<void> {
  await createKvCacheStore(env.SLACK_KV).put(progressKey(turn), JSON.stringify(entry), {
    ttlMs: PROGRESS_TTL_MS,
  });
}

/** Post or edit the turn's progress message from the tool calls made so far. Never throws. */
export async function updateTurnProgress(env: Env, turn: TurnRef): Promise<void> {
  const base = {
    trace_id: turn.traceId,
    session_id: turn.sessionId,
    message_id: turn.messageId,
    channel: turn.channel,
  };
  try {
    if (await isThreadSessionClosed(env, turn.channel, turn.threadTs, turn.sessionId)) return;
    if ((await loadEntry(env, turn))?.settled) return;
    const { toolCalls } = await extractAgentResponse(
      env,
      turn.sessionId,
      turn.messageId,
      turn.channel,
      turn.traceId
    );
    // The turn may have ended while the tool calls were read; never reopen a settled message.
    const entry = await loadEntry(env, turn);
    if (entry?.settled) return;
    const rendered = renderProgress(toolCalls, "working");
    if (entry) {
      const result = await updateMessage(
        env.SLACK_BOT_TOKEN,
        turn.channel,
        entry.ts,
        rendered.text,
        { blocks: rendered.blocks }
      );
      if (!result.ok) log.warn("slack.progress.update", { ...base, slack_error: result.error });
      return;
    }
    const posted = await postMessage(env.SLACK_BOT_TOKEN, turn.channel, rendered.text, {
      thread_ts: turn.threadTs,
      blocks: rendered.blocks,
    });
    if (!posted.ok) {
      log.warn("slack.progress.post", { ...base, slack_error: posted.error });
      return;
    }
    await saveEntry(env, turn, { ts: posted.ts });
    log.info("slack.progress.post", { ...base, outcome: "success" });
  } catch (error) {
    log.warn("slack.progress.update", {
      ...base,
      outcome: "error",
      error: error instanceof Error ? error : new Error(String(error)),
    });
  }
}

/**
 * Show how the turn ended on its progress message, if it has one. A turn that
 * made no tool calls never posted one, and nothing is posted now. Never throws.
 */
export async function settleTurnProgress(
  env: Env,
  turn: TurnRef,
  outcome: Exclude<TurnOutcome, "working">,
  toolCalls?: ToolCallSummary[]
): Promise<void> {
  const base = {
    trace_id: turn.traceId,
    session_id: turn.sessionId,
    message_id: turn.messageId,
    channel: turn.channel,
    turn_outcome: outcome,
  };
  try {
    const entry = await loadEntry(env, turn);
    if (!entry || entry.finalShown) return;
    // Mark first, so an update already reading tool calls does not reopen the message.
    if (!entry.settled) await saveEntry(env, turn, { ...entry, settled: true });
    const calls =
      toolCalls ??
      (await extractAgentResponse(env, turn.sessionId, turn.messageId, turn.channel, turn.traceId))
        .toolCalls;
    const rendered = renderProgress(calls, outcome);
    const result = await updateMessage(env.SLACK_BOT_TOKEN, turn.channel, entry.ts, rendered.text, {
      blocks: rendered.blocks,
    });
    if (!result.ok) {
      log.warn("slack.progress.settle", { ...base, slack_error: result.error });
      return;
    }
    await saveEntry(env, turn, { ts: entry.ts, settled: true, finalShown: true });
  } catch (error) {
    log.warn("slack.progress.settle", {
      ...base,
      outcome: "error",
      error: error instanceof Error ? error : new Error(String(error)),
    });
  }
}
