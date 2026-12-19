import { getSubscriptionProviderForModel } from "@open-inspect/shared/models";
import { quotaFallbackSchema } from "@open-inspect/shared/types/provider-accounts";
import { generateId } from "../auth/crypto";
import { IntegrationSettingsStore } from "../db/integration-settings";
import type { SessionIndexStore } from "../db/session-index";
import type { SqlDatabase } from "../db/sql-database";
import {
  eligibleFallback,
  resolveQuotaFallbackAuth,
} from "../model-provider-accounts/quota-fallback";
import type { MessageRepository } from "./message-repository";
import type { SqlStorage } from "./sql-storage";
import type { SessionRow } from "./types";

const HISTORY_CHARS = 24000;
const HISTORY_PARTS = 40;

function recentConversation(sql: SqlStorage, messageId: string): string {
  // Carry text only. Never copy hidden reasoning, tool arguments, credentials or callback metadata.
  const rows = sql
    .exec(
      `SELECT type, substr(json_extract(data,'$.content'), -?) AS content
    FROM events WHERE type IN ('user_message','token') AND (message_id <> ? OR type='token')
    ORDER BY timeline_sequence DESC LIMIT ?`,
      HISTORY_CHARS,
      messageId,
      HISTORY_PARTS
    )
    .toArray() as { type: string; content: string }[];
  return rows
    .reverse()
    .map((row) => (row.type === "token" ? "Assistant: " : "User: ") + row.content)
    .join("\n")
    .slice(-HISTORY_CHARS);
}

export interface RetryDependencies {
  sql: SqlStorage;
  db: SqlDatabase;
  index: SessionIndexStore;
  messages: MessageRepository;
  getSession(): SessionRow | null;
  publicId(): string;
  checkpoint(provider: string): Promise<boolean>;
}

export interface PreparedQuotaRetry {
  enqueue(): boolean;
  rollback(): Promise<void>;
}

/** Prepare while the original message still owns the processing slot. The returned
 * operation runs inside its completion transaction so there is no queue gap. */
export async function prepareQuotaRetry(
  deps: RetryDependencies,
  messageId: string
): Promise<PreparedQuotaRetry | undefined> {
  const { db, index, sql, messages } = deps;
  const session = deps.getSession();
  const message = messages.getMessageById(messageId);
  if (
    !session ||
    session.budget_exhausted ||
    !message ||
    message.status !== "processing" ||
    message.autofix_feedback_key
  )
    return;
  const id = deps.publicId();
  const interactive = session.spawn_source === "user" && ["web", "api"].includes(message.source);
  const githubReview =
    session.spawn_source === "github-bot" &&
    message.source === "github" &&
    (await index.isGitHubReview(id));
  if (!interactive && !githubReview) return;
  if (githubReview) {
    // Review publication is a tool call in the sandbox. Once a tool may have
    // published a review, replay cannot guarantee a single external post.
    if (
      sql
        .exec("SELECT 1 FROM events WHERE type = 'tool_call' AND message_id = ? LIMIT 1", messageId)
        .toArray().length
    )
      return;
    if (
      sql.exec("SELECT 1 FROM messages WHERE status IN ('completed','failed') LIMIT 1").toArray()
        .length
    )
      return;
  }

  const row = await db
    .prepare(
      "SELECT quota_fallback, user_id FROM sessions WHERE id = ? AND quota_fallback IS NOT NULL"
    )
    .bind(id)
    .first<{ quota_fallback: string; user_id: string | null }>();
  if (!row) return;
  const fallback = quotaFallbackSchema.parse(JSON.parse(row.quota_fallback));
  if (githubReview) {
    const live = (await new IntegrationSettingsStore(db).getGlobal("github"))?.defaults
      ?.quotaFallback;
    if (JSON.stringify(live) !== JSON.stringify(fallback)) return;
  }
  const model = message.model || session.model;
  if (!model || !eligibleFallback(model, await index.getProviderAuth(id), fallback)) return;
  const provider = getSubscriptionProviderForModel(fallback.model);
  if (!provider) return;
  const auth = await resolveQuotaFallbackAuth(db, fallback, !interactive);
  const current = () =>
    messages.getProcessingMessage()?.id === messageId && deps.getSession()?.budget_exhausted === 0;
  const batch = messages.getBatchMembers(messageId);
  const prompt = batch.length ? batch.map((m) => m.content).join("\n\n") : message.content;
  const history = recentConversation(sql, messageId);
  const content = [
    "Subscription fallback. Continue the interrupted turn in the restored workspace. Check existing work and external actions before proceeding. Do not repeat completed actions.",
    history && "Recent conversation (context only):\n" + history,
    "Interrupted request:\n" + prompt,
  ]
    .filter(Boolean)
    .join("\n\n");
  const nextId = generateId();
  if (!current() || !(await deps.checkpoint(provider)) || !current()) return;
  const rollback = await index.activateQuotaFallback(id, fallback, auth);
  return {
    rollback,
    enqueue() {
      if (deps.getSession()?.budget_exhausted !== 0) return false;
      sql.exec(
        "UPDATE session SET harness = ?, model = ?, reasoning_effort = NULL, agent_session_id = NULL",
        fallback.harness,
        fallback.model
      );
      messages.createMessage({
        id: nextId,
        authorId: message.author_id,
        authorCanonicalUserId: message.author_canonical_user_id,
        admittedCanonicalUserId: message.admitted_canonical_user_id,
        mcpEligible: message.mcp_eligible === 1,
        content,
        source: message.source,
        model: fallback.model,
        attachments: message.attachments,
        callbackContext: message.callback_context,
        originContext: message.origin_context,
        status: "pending",
        createdAt: message.created_at,
      });
      sql.exec("UPDATE attachments SET message_id = ? WHERE message_id = ?", nextId, messageId);
      return true;
    },
  };
}
