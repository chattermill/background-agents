import { env } from "cloudflare:test";
import { beforeEach, expect, it, vi } from "vitest";
import { ModelPreferencesStore } from "../../src/db/model-preferences";
import { ModelProviderAccountStore } from "../../src/db/model-provider-accounts";
import { IntegrationSettingsStore } from "../../src/db/integration-settings";
import { SessionIndexStore } from "../../src/db/session-index";
import { cleanD1Tables } from "./cleanup";
import { componentsOf, runInSessionDO } from "./session-do-access";
import { initNamedSession, queryDO, seedMessage, waitForSandboxStatus } from "./helpers";

const primary = "a".repeat(32);
const backup = "b".repeat(32);
const fallback = { harness: "opencode", model: "xai/grok-4.7", accountId: backup } as const;
let id: string;

beforeEach(async () => {
  await cleanD1Tables();
  id = crypto.randomUUID();
});

async function setup(githubReview = false) {
  const accounts = new ModelProviderAccountStore(env.DB);
  await accounts.create({ id: primary, provider: "anthropic", displayName: "Primary" });
  await accounts.create({ id: backup, provider: "xai", displayName: "Backup" });
  await new ModelPreferencesStore(env.DB).applyChanges([
    { modelId: fallback.model, enabled: true },
  ]);
  const { stub } = await initNamedSession(id, {
    githubReview,
    spawnSource: githubReview ? "github-bot" : "user",
    harness: "claude",
    model: "anthropic/claude-sonnet-5-5",
    providerAuth: [
      {
        provider: "anthropic",
        authMode: "provider_account",
        providerAccountId: primary,
        selectionSource: "explicit",
      },
    ],
  });
  await waitForSandboxStatus(stub, "failed");
  await env.DB.prepare("UPDATE sessions SET quota_fallback=? WHERE id=?")
    .bind(JSON.stringify(fallback), id)
    .run();
  const [author] = await queryDO<{ id: string }>(stub, "SELECT id FROM participants LIMIT 1");
  await seedMessage(stub, {
    id: "original",
    authorId: author!.id,
    content: "Finish the task",
    source: githubReview ? "github" : "web",
    status: "processing",
    createdAt: Date.now(),
  });
  await queryDO(
    stub,
    "INSERT INTO events (id,type,data,message_id,created_at,timeline_sequence) VALUES ('history','token',?,'previous',1,1)",
    JSON.stringify({ content: "Earlier reply" })
  );
  return { stub, accounts };
}

const event = {
  type: "execution_complete" as const,
  messageId: "original",
  success: false,
  error: "Anthropic subscription limit reached (five_hour). 429",
  sandboxId: "sandbox",
  timestamp: Date.now() / 1000,
};

it.each(["saved", "missing", "revoked", "unrelated"])(
  "switches only on eligible quota failure with a saved workspace (%s)",
  async (scenario) => {
    const { stub, accounts } = await setup();
    if (scenario === "revoked") await accounts.archive(backup, null);
    const calls = await runInSessionDO(stub, async (instance) => {
      const { lifecycleManager, messageQueue, sandboxEventProcessor } = componentsOf(instance);
      const checkpoint = vi.fn(async () => scenario === "saved");
      lifecycleManager.checkpointForFallback = checkpoint;
      messageQueue.processMessageQueue = vi.fn(async () => {});
      const failure =
        scenario === "unrelated" ? { ...event, error: "429 Too Many Requests" } : event;
      await Promise.all([
        sandboxEventProcessor.processSandboxEvent(failure),
        sandboxEventProcessor.processSandboxEvent(failure),
      ]);
      return checkpoint.mock.calls.length;
    });
    expect(calls).toBe(["saved", "missing"].includes(scenario) ? 1 : 0);
    const queued = await queryDO<{ id: string; content: string }>(
      stub,
      "SELECT id,content FROM messages WHERE status='pending'"
    );
    const index = new SessionIndexStore(env.DB);
    if (scenario !== "saved") {
      expect(queued).toHaveLength(0);
      expect(await index.getProviderAuth(id)).toMatchObject([{ providerAccountId: primary }]);
      return;
    }
    expect(queued).toHaveLength(1);
    expect(queued[0]!.content).toContain("Earlier reply");
    expect(queued[0]!.content).toContain("Finish the task");
    expect(await index.getProviderAuth(id)).toMatchObject([{ providerAccountId: backup }]);
    expect(await queryDO(stub, "SELECT harness,model FROM session")).toMatchObject([
      { harness: fallback.harness, model: fallback.model },
    ]);
    await queryDO(stub, "UPDATE messages SET status='processing' WHERE id=?", queued[0]!.id);
    await runInSessionDO(stub, async (instance) => {
      await componentsOf(instance).sandboxEventProcessor.processSandboxEvent({
        ...event,
        messageId: queued[0]!.id,
      });
    });
    expect(await queryDO(stub, "SELECT id FROM messages WHERE status='pending'")).toHaveLength(0);
  }
);

it.each(["before-tools", "possible-post", "withdrawn"])(
  "keeps the original review callback and avoids duplicate posts (%s)",
  async (scenario) => {
    const { stub } = await setup(true);
    const settings = new IntegrationSettingsStore(env.DB);
    await settings.setGlobal("github", { defaults: { quotaFallback: fallback } });
    if (scenario === "withdrawn") await settings.setGlobal("github", { defaults: {} });
    if (scenario === "possible-post")
      await queryDO(
        stub,
        "INSERT INTO events (id,type,data,message_id,created_at,timeline_sequence) VALUES ('call','tool_call','{}','original',2,2)"
      );
    const context = JSON.stringify({ source: "github_review", headSha: "c".repeat(40) });
    await queryDO(stub, "UPDATE messages SET callback_context=?", context);
    const delivered = await runInSessionDO(stub, async (instance) => {
      const { lifecycleManager, messageQueue, sandboxEventProcessor, callbackService } =
        componentsOf(instance);
      lifecycleManager.checkpointForFallback = async () => true;
      messageQueue.processMessageQueue = vi.fn(async () => {});
      const notify = vi.spyOn(callbackService, "notifyComplete").mockResolvedValue(undefined);
      await sandboxEventProcessor.processSandboxEvent(event);
      return notify.mock.calls.length;
    });
    const queued = await queryDO(
      stub,
      "SELECT source,callback_context FROM messages WHERE status='pending'"
    );
    if (scenario === "before-tools") {
      expect(delivered).toBe(0);
      expect(queued).toEqual([{ source: "github", callback_context: context }]);
    } else expect(queued).toHaveLength(0);
  }
);

it.each(["stop", "budget"])(
  "restores the original pins when %s prevents enqueue",
  async (scenario) => {
    const { stub } = await setup();
    const snapshot = async () => ({
      session: await env.DB.prepare(
        "SELECT harness, model, reasoning_effort, quota_fallback FROM sessions WHERE id=?"
      )
        .bind(id)
        .first(),
      pins: (
        await env.DB.prepare(
          "SELECT * FROM session_model_provider_auth WHERE session_id=? ORDER BY provider"
        )
          .bind(id)
          .all()
      ).results,
      local: await queryDO(
        stub,
        "SELECT harness, model, reasoning_effort, agent_session_id FROM session"
      ),
    });
    const before = await snapshot();
    const activated = await runInSessionDO(stub, async (instance, state) => {
      const { lifecycleManager, messageQueue, sandboxEventProcessor } = componentsOf(instance);
      lifecycleManager.checkpointForFallback = async () => true;
      messageQueue.processMessageQueue = vi.fn(async () => {});
      const activate = SessionIndexStore.prototype.activateQuotaFallback;
      const spy = vi
        .spyOn(SessionIndexStore.prototype, "activateQuotaFallback")
        .mockImplementationOnce(async function (this: SessionIndexStore, ...args) {
          const rollback = await activate.apply(this, args);
          if (scenario === "stop")
            state.storage.sql.exec("UPDATE messages SET status='failed' WHERE id='original'");
          else state.storage.sql.exec("UPDATE session SET budget_exhausted=1");
          return rollback;
        });
      try {
        await sandboxEventProcessor.processSandboxEvent(event);
        return spy.mock.calls.length;
      } finally {
        spy.mockRestore();
      }
    });
    expect(activated).toBe(1);
    expect(await snapshot()).toEqual(before);
    expect(await queryDO(stub, "SELECT id FROM messages WHERE status='pending'")).toHaveLength(0);
  }
);
