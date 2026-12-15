/**
 * One progress message per turn: posted in the thread on the turn's first tool
 * call, edited as later tool calls arrive, and settled when the turn ends. A
 * session's first turn is posted by its launch instead, as soon as the session
 * starts, with a "Starting work" step and the session's card under the plan.
 *
 * Tool-call callbacks, the launch and the turn's completion run in separate
 * invocations, in any order, so the turn's state is write-once KV keys rather
 * than one record updated in place (Workers KV allows one write a second per key):
 *
 * - that the launch will post, written as soon as the session accepts the
 *   prompt, so no tool-call update posts a second message meanwhile;
 * - the message's ts and its card, written by the update or launch that posts it;
 * - how the turn ended, written by the first settle, even before any post;
 * - that Slack shows the ending, written once the final edit succeeds.
 *
 * Whichever side runs second applies the ending: a settle edits a posted
 * message, and an update that posted or edited after the turn ended edits its
 * own message to the ending. An update never posts once the turn has ended.
 *
 * https://docs.slack.dev/ai/developing-agents#posting-messages
 */

import { createKvCacheStore } from "@open-inspect/shared/cache-store";
import { ProtectedReadError } from "@open-inspect/shared/completion/extractor";
import { postMessage, updateMessage } from "@open-inspect/shared/slack";
import type { ToolCallSummary } from "@open-inspect/shared/types/artifacts";
import { z } from "zod";
import { fetchToolCalls } from "../completion/extractor";
import { slackRetryDelayMs } from "../activity-status";
import { createLogger } from "../logger";
import { isThreadSessionClosed } from "../sessions/thread-session-store";
import type { Env } from "../types";
import { renderProgress, type SessionCard, type TurnOutcome } from "./plan";

const log = createLogger("progress");

/** Long enough to outlive any turn; the keys are only read while their turn runs or settles. */
const PROGRESS_TTL_MS = 2 * 24 * 60 * 60 * 1000;
/**
 * How long tool-call updates leave the first turn's post to its launch. The
 * launch posts within a second or two; past this, an update posts the plan
 * itself, without the card, rather than show nothing.
 */
const LAUNCH_CLAIM_TTL_MS = 60_000;
/** Wait before reading a settling turn's tool calls a second time. */
const SETTLE_READ_RETRY_DELAY_MS = 1_000;

type EndedOutcome = Exclude<TurnOutcome, "working">;

const cardSchema = z.object({
  sessionUrl: z.string().min(1).optional(),
  notices: z.array(z.string()),
});
// The card is kept with the ts, so every render that finds the message has it.
const postedSchema = z.object({ ts: z.string().min(1), card: cardSchema.optional() });
const endedSchema = z.object({ outcome: z.enum(["done", "failed", "stopped"]) });

export interface TurnRef {
  sessionId: string;
  messageId: string;
  channel: string;
  threadTs: string;
  traceId?: string;
}

type ProgressKey = "launching" | "posted" | "ended" | "shown";

const KEY_PREFIXES: Record<ProgressKey, string> = {
  launching: "progress-launching",
  posted: "progress",
  ended: "progress-ended",
  shown: "progress-shown",
};

function progressKey(turn: Pick<TurnRef, "sessionId" | "messageId">, key: ProgressKey): string {
  return `${KEY_PREFIXES[key]}:${turn.sessionId}:${turn.messageId}`;
}

async function readKey<T>(
  env: Env,
  turn: TurnRef,
  key: ProgressKey,
  schema: z.ZodType<T>
): Promise<T | null> {
  const parsed = schema.safeParse(
    await createKvCacheStore(env.SLACK_KV).get(progressKey(turn, key), "json")
  );
  return parsed.success ? parsed.data : null;
}

async function writeKey(
  env: Env,
  turn: TurnRef,
  key: ProgressKey,
  value: unknown,
  ttlMs = PROGRESS_TTL_MS
): Promise<void> {
  await createKvCacheStore(env.SLACK_KV).put(progressKey(turn, key), JSON.stringify(value), {
    ttlMs,
  });
}

const readPosted = (env: Env, turn: TurnRef) => readKey(env, turn, "posted", postedSchema);

async function readLaunching(env: Env, turn: TurnRef): Promise<boolean> {
  return (await readKey(env, turn, "launching", z.object({}))) !== null;
}

async function readEnded(env: Env, turn: TurnRef): Promise<EndedOutcome | null> {
  return (await readKey(env, turn, "ended", endedSchema))?.outcome ?? null;
}

async function readShown(env: Env, turn: TurnRef): Promise<boolean> {
  return (await readKey(env, turn, "shown", z.object({}))) !== null;
}

function logBase(turn: TurnRef) {
  return {
    trace_id: turn.traceId,
    session_id: turn.sessionId,
    message_id: turn.messageId,
    channel: turn.channel,
  };
}

/** Edit the message to show how the turn ended, and record that Slack shows it. */
async function showEnding(
  env: Env,
  turn: TurnRef,
  ts: string,
  outcome: EndedOutcome,
  toolCalls: ToolCallSummary[],
  card: SessionCard | undefined
): Promise<void> {
  // Both final-edit paths come here: nothing is published in a closed thread.
  if (await isThreadSessionClosed(env, turn.channel, turn.threadTs, turn.sessionId)) return;
  const rendered = renderProgress(toolCalls, outcome, card);
  const edit = () =>
    updateMessage(env.SLACK_BOT_TOKEN, turn.channel, ts, rendered.text, {
      blocks: rendered.blocks,
    });
  // Nothing settles the turn again once its completion is acknowledged, so a
  // refused final edit gets one more try here.
  let result = await edit();
  const retryDelayMs = slackRetryDelayMs(result);
  if (retryDelayMs !== null) {
    await new Promise((resolve) => setTimeout(resolve, retryDelayMs));
    // The thread may have closed during the wait.
    if (await isThreadSessionClosed(env, turn.channel, turn.threadTs, turn.sessionId)) return;
    result = await edit();
  }
  if (!result.ok) {
    log.warn("slack.progress.settle", {
      ...logBase(turn),
      turn_outcome: outcome,
      slack_error: result.error,
    });
    return;
  }
  if (!(await readShown(env, turn))) await writeKey(env, turn, "shown", {});
}

/** Post or edit the turn's progress message from the tool calls made so far. Never throws. */
export async function updateTurnProgress(env: Env, turn: TurnRef): Promise<void> {
  const base = logBase(turn);
  try {
    if (await isThreadSessionClosed(env, turn.channel, turn.threadTs, turn.sessionId)) return;
    if (await readEnded(env, turn)) return;
    const toolCalls = await fetchToolCalls(
      env,
      turn.sessionId,
      turn.messageId,
      turn.channel,
      turn.traceId
    );
    // The turn may have ended while the tool calls were read: then a posted
    // message is the settle's to finish, and no new one is posted.
    if (await readEnded(env, turn)) return;
    const posted = await readPosted(env, turn);
    // The launch posts the first turn's message, card and all.
    if (!posted && (await readLaunching(env, turn))) return;
    const rendered = renderProgress(toolCalls, "working", posted?.card);
    let ts: string;
    if (posted) {
      const result = await updateMessage(
        env.SLACK_BOT_TOKEN,
        turn.channel,
        posted.ts,
        rendered.text,
        { blocks: rendered.blocks }
      );
      if (!result.ok) {
        log.warn("slack.progress.update", { ...base, slack_error: result.error });
        return;
      }
      ts = posted.ts;
    } else {
      const result = await postMessage(env.SLACK_BOT_TOKEN, turn.channel, rendered.text, {
        thread_ts: turn.threadTs,
        blocks: rendered.blocks,
      });
      if (!result.ok) {
        log.warn("slack.progress.post", { ...base, slack_error: result.error });
        return;
      }
      await writeKey(env, turn, "posted", { ts: result.ts });
      log.info("slack.progress.post", { ...base, outcome: "success" });
      ts = result.ts;
    }
    // A settle that ran meanwhile either found no message yet, or edited it
    // before this working edit landed. Either way this message needs the ending.
    const ended = await readEnded(env, turn);
    if (ended) await showEnding(env, turn, ts, ended, toolCalls, posted?.card);
  } catch (error) {
    log.warn("slack.progress.update", {
      ...base,
      outcome: "error",
      error: error instanceof Error ? error : new Error(String(error)),
    });
  }
}

/**
 * Claim the first turn's progress message for the launch, so tool-call updates
 * leave it to `startTurnProgress`. Call it as soon as the prompt is accepted.
 * Never throws.
 */
export async function claimTurnProgress(env: Env, turn: TurnRef): Promise<void> {
  try {
    await writeKey(env, turn, "launching", {}, LAUNCH_CLAIM_TTL_MS);
  } catch (error) {
    log.warn("slack.progress.claim", {
      ...logBase(turn),
      outcome: "error",
      error: error instanceof Error ? error : new Error(String(error)),
    });
  }
}

/**
 * Whether Slack's own response refused the post. A transport failure, a
 * timeout, an unreadable response or a 5xx can follow a post Slack accepted,
 * so it proves nothing.
 */
function isConfirmedRejection(error: string): boolean {
  return (
    !["network_error", "timeout", "cancelled", "delivery_unknown", "invalid_response"].includes(
      error
    ) && !/^http_5\d\d$/.test(error)
  );
}

async function releaseTurnProgress(env: Env, turn: TurnRef): Promise<void> {
  try {
    await createKvCacheStore(env.SLACK_KV).delete(progressKey(turn, "launching"));
  } catch (error) {
    log.warn("slack.progress.claim", {
      ...logBase(turn),
      outcome: "error",
      error: error instanceof Error ? error : new Error(String(error)),
    });
  }
}

/**
 * Read a turn's tool calls for a message that replaces the last one, trying
 * once more on failure. Null when publication was revoked, which leaves the
 * message as it is; an empty list when the read keeps failing.
 */
async function readCallsForReplace(
  env: Env,
  turn: TurnRef,
  logEvent: string
): Promise<ToolCallSummary[] | null> {
  const read = () =>
    fetchToolCalls(env, turn.sessionId, turn.messageId, turn.channel, turn.traceId);
  const denied = (error: unknown) => error instanceof ProtectedReadError && error.kind === "denied";
  return read().catch(async (error: unknown) => {
    if (denied(error)) return null;
    await new Promise((resolve) => setTimeout(resolve, SETTLE_READ_RETRY_DELAY_MS));
    return read().catch((error: unknown): ToolCallSummary[] | null => {
      if (denied(error)) return null;
      log.warn(logEvent, {
        ...logBase(turn),
        outcome: "error",
        error: error instanceof Error ? error : new Error(String(error)),
      });
      return [];
    });
  });
}

/**
 * Post a session's first turn's progress message, with `card` under the plan.
 * It shows the turn's steps so far, or its ending when the turn has already
 * settled. Never throws.
 */
export async function startTurnProgress(env: Env, turn: TurnRef, card: SessionCard): Promise<void> {
  const base = logBase(turn);
  try {
    if (await isThreadSessionClosed(env, turn.channel, turn.threadTs, turn.sessionId)) return;
    // An update posts only once the claim lapses: then its message stands.
    if (await readPosted(env, turn)) return;
    const ended = await readEnded(env, turn);
    const calls = await readCallsForReplace(env, turn, "slack.progress.post");
    if (!calls) {
      log.info("slack.progress.post", { ...base, outcome: "publication_denied" });
      return;
    }
    // The thread may have closed while the tool calls were read.
    if (await isThreadSessionClosed(env, turn.channel, turn.threadTs, turn.sessionId)) return;
    const rendered = renderProgress(calls, ended ?? "working", card);
    const post = () =>
      postMessage(env.SLACK_BOT_TOKEN, turn.channel, rendered.text, {
        thread_ts: turn.threadTs,
        blocks: rendered.blocks,
      });
    // Tool-call updates post nothing while the claim holds, so a refused post
    // gets one more try.
    let result = await post();
    // Only a post Slack refused is tried again: one that may have landed
    // would leave the turn with two plans.
    const retryDelayMs = slackRetryDelayMs(result);
    if (!result.ok && retryDelayMs !== null && isConfirmedRejection(result.error)) {
      await new Promise((resolve) => setTimeout(resolve, retryDelayMs));
      // The thread may have closed during the wait.
      if (await isThreadSessionClosed(env, turn.channel, turn.threadTs, turn.sessionId)) return;
      result = await post();
    }
    if (!result.ok) {
      log.warn("slack.progress.post", { ...base, slack_error: result.error });
      // Hand the post back to tool-call updates once Slack refused it. A post
      // that may have landed keeps the claim until it lapses.
      if (isConfirmedRejection(result.error)) await releaseTurnProgress(env, turn);
      return;
    }
    await writeKey(env, turn, "posted", { ts: result.ts, card });
    log.info("slack.progress.post", { ...base, outcome: "success", first_turn: true });
    if (ended) {
      await writeKey(env, turn, "shown", {});
      return;
    }
    const endedSince = await readEnded(env, turn);
    if (!endedSince) {
      // Updates that arrived while this posted found no message: catch up.
      const latest = await fetchToolCalls(
        env,
        turn.sessionId,
        turn.messageId,
        turn.channel,
        turn.traceId
      ).catch(() => null);
      if (latest && latest.length !== calls.length) await updateTurnProgress(env, turn);
      return;
    }
    // A settle that ran while this posted found no message: show its ending.
    const finalCalls = await readCallsForReplace(env, turn, "slack.progress.post");
    if (finalCalls) await showEnding(env, turn, result.ts, endedSince, finalCalls, card);
  } catch (error) {
    log.warn("slack.progress.post", {
      ...base,
      outcome: "error",
      error: error instanceof Error ? error : new Error(String(error)),
    });
  }
}

/**
 * Record how the turn ended and show it on its progress message. A turn whose
 * message is not posted yet gets the ending from the update or launch posting
 * it; a later turn that made no tool calls never posts one. Safe to call again: a later call
 * retries a final edit Slack refused. Never throws.
 */
export async function settleTurnProgress(
  env: Env,
  turn: TurnRef,
  outcome: EndedOutcome
): Promise<void> {
  const base = { ...logBase(turn), turn_outcome: outcome };
  try {
    if (await readShown(env, turn)) return;
    const recorded = await readEnded(env, turn);
    if (!recorded) await writeKey(env, turn, "ended", { outcome });
    const posted = await readPosted(env, turn);
    if (!posted) return;
    // The final edit replaces the message's last state, so a failed read gets
    // one more try, and then an ending with no steps rather than none at all.
    const calls = await readCallsForReplace(env, turn, "slack.progress.settle");
    if (!calls) {
      log.info("slack.progress.settle", { ...base, outcome: "publication_denied" });
      return;
    }
    await showEnding(env, turn, posted.ts, recorded ?? outcome, calls, posted.card);
  } catch (error) {
    log.warn("slack.progress.settle", {
      ...base,
      outcome: "error",
      error: error instanceof Error ? error : new Error(String(error)),
    });
  }
}
