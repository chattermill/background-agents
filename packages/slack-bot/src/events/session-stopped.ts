/**
 * Slack's native stop button. While a thread's session is `processing`, Slack
 * shows a stop button and sends `agent_session_stopped` when someone clicks it.
 * The bot stops the thread's session as that person, and moves the session
 * out of `processing`, which Slack leaves to the app.
 *
 * https://docs.slack.dev/ai/agent-sessions#stopping
 * https://docs.slack.dev/reference/events/agent_session_stopped
 */

import { postEphemeral } from "@open-inspect/shared/slack";
import { setAgentSessionStatusBestEffort } from "../activity-status";
import { createLogger } from "../logger";
import { enrollActor, stopSession } from "../sessions/control-plane-client";
import { lookupThreadSession } from "../sessions/thread-session-store";
import type { Env } from "../types";
import { resolveSlackActorIdentity } from "../user-identity";

const log = createLogger("session-stopped");

export const AGENT_SESSION_STOPPED_EVENT = "agent_session_stopped";

const FORBIDDEN_NOTICE = "You don't have permission to stop this session.";
const ERROR_NOTICE = "I couldn't stop the session. Try again, or stop it from the web app.";

export async function handleAgentSessionStopped(
  event: { channel: string; thread_ts: string; user: string },
  env: Env,
  traceId: string | undefined
): Promise<void> {
  const { channel, thread_ts: threadTs, user } = event;
  const base = { trace_id: traceId, channel, thread_ts: threadTs, slack_user_id: user };
  const setActive = (sessionId?: string) =>
    setAgentSessionStatusBestEffort(env, channel, threadTs, "active", {
      event: "stopped",
      traceId,
      sessionId,
    });

  const mapping = await lookupThreadSession(env, channel, threadTs);
  if (!mapping || mapping.closed) {
    // Nothing of ours runs here; still clear the indicator the user asked to stop.
    log.info("slack.agent_session_stopped", { ...base, outcome: "no_session" });
    await setActive();
    return;
  }

  const actor = await resolveSlackActorIdentity(env.SLACK_BOT_TOKEN, user);
  const enrollment = await enrollActor(env, actor, traceId);
  const result =
    enrollment === "enrolled"
      ? await stopSession(env, mapping.sessionId, user, traceId)
      : enrollment === "unavailable"
        ? "error"
        : "forbidden";
  log.info("slack.agent_session_stopped", {
    ...base,
    session_id: mapping.sessionId,
    outcome: result,
  });

  if (result === "stopped" || result === "not_found") {
    // The turn's completion settles its progress message as stopped.
    await setActive(mapping.sessionId);
    return;
  }
  // The session keeps running, so it stays `processing`.
  const notice = result === "forbidden" ? FORBIDDEN_NOTICE : ERROR_NOTICE;
  const posted = await postEphemeral(env.SLACK_BOT_TOKEN, channel, user, notice, {
    thread_ts: threadTs,
  }).catch(() => null);
  if (!posted?.ok) {
    log.warn("slack.agent_session_stopped.notice", { ...base, slack_error: posted?.error });
  }
}
