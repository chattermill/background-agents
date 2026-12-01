import type { SubscriptionProviderId } from "@open-inspect/shared/types/provider-accounts";
import { describe, expect, it, vi } from "vitest";
import type { ModelProviderAccount } from "../db/model-provider-accounts";
import type { ProviderDefault } from "../db/provider-account-defaults";
import { resolveProviderAccountSelections } from "./provider-account-resolution";

const OPENAI_ACCOUNT_ID = "1".repeat(32);
const XAI_ACCOUNT_ID = "2".repeat(32);
const ANTHROPIC_ACCOUNT_ID = "3".repeat(32);

function account(
  id: string,
  provider: SubscriptionProviderId,
  overrides: Partial<ModelProviderAccount> = {}
): ModelProviderAccount {
  return {
    id,
    provider,
    displayName: provider,
    externalAccountId: null,
    status: "active",
    createdBy: null,
    updatedBy: null,
    lastVerifiedAt: null,
    lastUsedAt: null,
    createdAt: 1,
    updatedAt: 1,
    archivedAt: null,
    ...overrides,
  };
}

function providerDefault(
  provider: SubscriptionProviderId,
  providerAccountId: string,
  unattendedMode: "provider_account" | "api_key" = "provider_account"
): ProviderDefault {
  return {
    provider,
    providerAccountId,
    unattendedMode,
    createdBy: null,
    updatedBy: null,
    createdAt: 1,
    updatedAt: 1,
  };
}

function stores(
  options: {
    defaults?: ProviderDefault[];
    accounts?: ModelProviderAccount[];
    /** `${userId}:${provider}` → account id. */
    userDefaults?: Record<string, string>;
  } = {}
) {
  const defaults = new Map((options.defaults ?? []).map((item) => [item.provider, item]));
  const accounts = new Map((options.accounts ?? []).map((item) => [item.id, item]));
  const userDefaults = options.userDefaults ?? {};
  return {
    defaults: { get: vi.fn(async (provider: "openai" | "xai") => defaults.get(provider) ?? null) },
    userDefaults: {
      get: vi.fn(
        async (userId: string, provider: string) => userDefaults[`${userId}:${provider}`] ?? null
      ),
    },
    accounts: { getById: vi.fn(async (id: string) => accounts.get(id) ?? null) },
    adapters: { get: vi.fn(() => ({})) },
  };
}

describe("Codex connected-account scope", () => {
  it("falls back to the API key with no selection or default, never legacy OAuth", async () => {
    const fallback = await resolveProviderAccountSelections(
      { harness: "codex", unattended: false },
      stores()
    );
    expect(fallback.find((item) => item.provider === "openai")).toEqual({
      provider: "openai",
      authMode: "api_key",
      selectionSource: "api_key_fallback",
    });
    const resolved = await resolveProviderAccountSelections(
      { harness: "codex", unattended: false, explicit: { openai: { mode: "api_key" } } },
      stores()
    );
    expect(resolved[0]).toEqual({
      provider: "openai",
      authMode: "api_key",
      selectionSource: "explicit",
    });
  });
  it("ignores unreachable stale provider selections without validating their accounts", async () => {
    const deps = stores();
    const resolved = await resolveProviderAccountSelections(
      {
        harness: "codex",
        unattended: false,
        explicit: {
          openai: { mode: "api_key" },
          anthropic: { mode: "provider_account", accountId: ANTHROPIC_ACCOUNT_ID },
          xai: { mode: "provider_account", accountId: XAI_ACCOUNT_ID },
        },
      },
      deps
    );
    expect(deps.accounts.getById).not.toHaveBeenCalled();
    expect(resolved).toEqual([
      { provider: "openai", authMode: "api_key", selectionSource: "explicit" },
      { provider: "xai", authMode: "api_key", selectionSource: "harness_fallback" },
      { provider: "anthropic", authMode: "api_key", selectionSource: "harness_fallback" },
      { provider: "google", authMode: "harness_sign_in", selectionSource: "harness_fallback" },
    ]);
  });
  it("binds a connected Settings default and preserves unattended API policy", async () => {
    const deps = stores({
      defaults: [providerDefault("openai", OPENAI_ACCOUNT_ID, "api_key")],
      accounts: [account(OPENAI_ACCOUNT_ID, "openai")],
    });
    const interactive = await resolveProviderAccountSelections(
      { harness: "codex", unattended: false },
      deps
    );
    expect(interactive[0]).toMatchObject({
      authMode: "provider_account",
      providerAccountId: OPENAI_ACCOUNT_ID,
    });
    const unattended = await resolveProviderAccountSelections(
      { harness: "codex", unattended: true },
      deps
    );
    expect(unattended[0]).toEqual({
      provider: "openai",
      authMode: "api_key",
      selectionSource: "unattended_policy",
    });
  });
});

const GOOGLE_ACCOUNT_ID = "4".repeat(32);

describe("personal Google accounts", () => {
  const google = (resolved: Awaited<ReturnType<typeof resolveProviderAccountSelections>>) =>
    resolved.find((item) => item.provider === "google");

  it("binds nothing on Antigravity until the owner has signed in", async () => {
    const resolved = await resolveProviderAccountSelections(
      { harness: "antigravity", unattended: false, ownerUserId: "user-1" },
      stores()
    );
    expect(google(resolved)).toEqual({
      provider: "google",
      authMode: "harness_sign_in",
      selectionSource: "sign_in_required",
    });
  });

  it("binds the owner's own default account", async () => {
    const resolved = await resolveProviderAccountSelections(
      { harness: "antigravity", unattended: true, ownerUserId: "user-1" },
      stores({
        accounts: [account(GOOGLE_ACCOUNT_ID, "google", { createdBy: "user-1" })],
        userDefaults: { "user-1:google": GOOGLE_ACCOUNT_ID },
      })
    );
    expect(google(resolved)).toEqual({
      provider: "google",
      authMode: "provider_account",
      providerAccountId: GOOGLE_ACCOUNT_ID,
      selectionSource: "user_default",
    });
  });

  it("ignores an installation default and never falls back to an API key", async () => {
    const deps = stores({
      defaults: [providerDefault("google", GOOGLE_ACCOUNT_ID)],
      accounts: [account(GOOGLE_ACCOUNT_ID, "google", { createdBy: "user-1" })],
    });
    const resolved = await resolveProviderAccountSelections(
      { harness: "antigravity", unattended: false, ownerUserId: "user-2" },
      deps
    );
    expect(google(resolved)?.authMode).toBe("harness_sign_in");
    expect(deps.defaults.get).not.toHaveBeenCalledWith("google");
  });

  it("sends the owner back through sign-in when the default needs reconnecting", async () => {
    const resolved = await resolveProviderAccountSelections(
      { harness: "antigravity", unattended: false, ownerUserId: "user-1" },
      stores({
        accounts: [
          account(GOOGLE_ACCOUNT_ID, "google", {
            createdBy: "user-1",
            status: "reconnect_required",
          }),
        ],
        userDefaults: { "user-1:google": GOOGLE_ACCOUNT_ID },
      })
    );
    expect(google(resolved)?.authMode).toBe("harness_sign_in");
  });

  it("refuses another user's account as an explicit selection", async () => {
    await expect(
      resolveProviderAccountSelections(
        {
          harness: "antigravity",
          unattended: false,
          ownerUserId: "user-2",
          explicit: { google: { mode: "provider_account", accountId: GOOGLE_ACCOUNT_ID } },
        },
        stores({ accounts: [account(GOOGLE_ACCOUNT_ID, "google", { createdBy: "user-1" })] })
      )
    ).rejects.toMatchObject({ status: 404 });
  });

  it("answers 404 for another user's account even when its status would refuse it", async () => {
    const deps = stores({
      accounts: [account(GOOGLE_ACCOUNT_ID, "google", { createdBy: "user-1", status: "disabled" })],
    });
    await expect(
      resolveProviderAccountSelections(
        {
          harness: "antigravity",
          unattended: false,
          ownerUserId: "user-2",
          explicit: { google: { mode: "provider_account", accountId: GOOGLE_ACCOUNT_ID } },
        },
        deps
      )
    ).rejects.toMatchObject({ status: 404 });
  });

  it("refuses an API-key selection for Google", async () => {
    await expect(
      resolveProviderAccountSelections(
        {
          harness: "antigravity",
          unattended: false,
          ownerUserId: "user-1",
          explicit: { google: { mode: "api_key" } },
        },
        stores()
      )
    ).rejects.toMatchObject({ status: 400 });
  });

  it("binds nothing for Google on harnesses that cannot run it", async () => {
    const resolved = await resolveProviderAccountSelections(
      {
        harness: "opencode",
        unattended: false,
        ownerUserId: "user-1",
        explicit: { google: { mode: "api_key" } },
      },
      stores()
    );
    expect(google(resolved)).toEqual({
      provider: "google",
      authMode: "harness_sign_in",
      selectionSource: "harness_fallback",
    });
  });
});
