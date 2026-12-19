import { env } from "cloudflare:test";
import { ModelProviderAccountStore } from "../../src/db/model-provider-accounts";
import { ModelPreferencesStore } from "../../src/db/model-preferences";
import { IntegrationSettingsStore } from "../../src/db/integration-settings";
import { TEST_MODELS } from "@open-inspect/shared/models";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { GitHubSourceControlProvider } from "../../src/source-control/providers/github-provider";
import { cleanD1Tables } from "./cleanup";
import { serviceFetch } from "./helpers";

const BASE = "https://test.local";
const BOT_ACTOR = "github:1001";
const REPO_ID = 12345;

const REVIEW_CONTEXT = {
  source: "github_review",
  repositoryId: REPO_ID,
  repoOwner: "acme",
  repoName: "web-app",
  headSha: "a".repeat(40),
};

async function createSession(githubReview: boolean, subscription = false): Promise<string> {
  vi.spyOn(GitHubSourceControlProvider.prototype, "checkRepositoryAccess").mockResolvedValue({
    repoId: REPO_ID,
    repoOwner: "acme",
    repoName: "web-app",
    defaultBranch: "main",
  });
  const created = await serviceFetch(`${BASE}/sessions`, {
    service: "github-bot",
    method: "POST",
    actor: BOT_ACTOR,
    body: JSON.stringify({
      title: "GitHub: PR #42",
      model: subscription ? "anthropic/claude-sonnet-5-5" : TEST_MODELS.default,
      ...(subscription ? { harness: "claude" } : {}),
      repoOwner: "acme",
      repoName: "web-app",
      githubReview,
    }),
  });
  expect(created.status).toBe(201);
  return (await created.json<{ sessionId: string }>()).sessionId;
}

function botPrompt(sessionId: string, callbackContext: unknown) {
  return serviceFetch(`${BASE}/sessions/${sessionId}/prompt`, {
    service: "github-bot",
    method: "POST",
    actor: BOT_ACTOR,
    body: JSON.stringify({ content: "review the pull request", source: "github", callbackContext }),
  });
}

describe("github-bot review status callback context", () => {
  beforeEach(() => cleanD1Tables());
  afterEach(() => vi.restoreAllMocks());

  it.each([true, false])(
    "pins the configured backup only on reviews (review %s)",
    async (review) => {
      const accounts = new ModelProviderAccountStore(env.DB);
      const primary = "a".repeat(32);
      const backup = "b".repeat(32);
      await accounts.create({ id: primary, provider: "anthropic", displayName: "Primary" });
      await accounts.create({ id: backup, provider: "xai", displayName: "Backup" });
      await new ModelPreferencesStore(env.DB).applyChanges([
        { modelId: "xai/grok-4.7", enabled: true },
      ]);
      const quotaFallback = {
        model: "xai/grok-4.7",
        harness: "opencode",
        accountId: backup,
      } as const;
      await new IntegrationSettingsStore(env.DB).setGlobal("github", {
        defaults: {
          harness: "claude",
          model: "anthropic/claude-sonnet-5-5",
          providerSelections: { anthropic: { mode: "provider_account", accountId: primary } },
          quotaFallback,
        },
      });
      const sessionId = await createSession(review, true);
      const raw = await env.DB.prepare("SELECT quota_fallback FROM sessions WHERE id=?")
        .bind(sessionId)
        .first<string>("quota_fallback");
      expect(raw ? JSON.parse(raw) : null).toEqual(review ? quotaFallback : null);
    }
  );

  it("accepts the context for the review session's own repository", async () => {
    const sessionId = await createSession(true);

    const response = await botPrompt(sessionId, REVIEW_CONTEXT);

    expect(response.status).toBe(200);
  });

  it("refuses a context naming another repository", async () => {
    const sessionId = await createSession(true);

    const otherName = await botPrompt(sessionId, { ...REVIEW_CONTEXT, repoName: "other" });
    const otherId = await botPrompt(sessionId, { ...REVIEW_CONTEXT, repositoryId: REPO_ID + 1 });

    expect(otherName.status).toBe(403);
    expect(otherId.status).toBe(403);
  });

  it("refuses a context on a session that does not submit a review", async () => {
    const sessionId = await createSession(false);

    const response = await botPrompt(sessionId, REVIEW_CONTEXT);

    expect(response.status).toBe(403);
  });

  it("refuses any other callback context from the github-bot", async () => {
    const sessionId = await createSession(true);

    const response = await botPrompt(sessionId, { source: "slack", channel: "C1", threadTs: "1" });

    expect(response.status).toBe(400);
  });
});
