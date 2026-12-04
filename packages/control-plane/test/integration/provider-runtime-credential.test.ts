import { TEST_MODELS } from "@open-inspect/shared/models";
import { beforeEach, describe, expect, it } from "vitest";
import { createExecutionContext, env } from "cloudflare:test";
import { ProviderCredentialStore } from "../../src/db/provider-account-credentials";
import { ModelProviderAccountStore } from "../../src/db/model-provider-accounts";
import { SessionIndexStore } from "../../src/db/session-index";
import { validateHarnessAutomationAuth } from "../../src/harness-admission";
import {
  inheritProviderAuthForOwner,
  resolveSessionProviderAuth,
} from "../../src/session/provider-account-resolution";
import { cleanD1Tables } from "./cleanup";
import { initNamedSession, routeRequest, seedSandboxAuth, serviceFetch } from "./helpers";

const ANTHROPIC_ACCOUNT_ID = "a".repeat(32);
const OPENAI_ACCOUNT_ID = "b".repeat(32);
const YEAR_MS = 365 * 24 * 60 * 60 * 1000;

async function seedAnthropicAccount(now: number, expiresAt = now + YEAR_MS) {
  await env.DB.prepare(
    `INSERT INTO model_provider_accounts
      (id, provider, display_name, external_account_id, status, created_at, updated_at)
      VALUES (?, 'anthropic', 'Owner Claude', NULL, 'active', ?, ?)`
  )
    .bind(ANTHROPIC_ACCOUNT_ID, now, now)
    .run();
  await new ProviderCredentialStore(env.DB, env.PROVIDER_ACCOUNTS_ENCRYPTION_KEY!).create({
    providerAccountId: ANTHROPIC_ACCOUNT_ID,
    provider: "anthropic",
    credentialSchemaVersion: 1,
    payload: {
      kind: "setup_token",
      token: "sk-ant-oat01-integration-secret",
      expiresAt,
      scopes: ["user:inference"],
    },
    accessTokenExpiresAt: expiresAt,
    now,
  });
}

function anthropicSessionAuth() {
  return [
    { provider: "openai" as const, authMode: "api_key" as const, selectionSource: "explicit" },
    { provider: "xai" as const, authMode: "api_key" as const, selectionSource: "explicit" },
    {
      provider: "anthropic" as const,
      authMode: "provider_account" as const,
      providerAccountId: ANTHROPIC_ACCOUNT_ID,
      selectionSource: "explicit",
    },
    {
      provider: "google" as const,
      authMode: "harness_sign_in" as const,
      selectionSource: "harness_fallback",
    },
  ];
}

async function fetchRuntimeCredential(
  sessionName: string,
  token: string,
  sandboxId: string,
  provider = "anthropic"
) {
  return routeRequest(
    new Request(
      `http://localhost/sessions/${sessionName}/provider-auth/${provider}/runtime-credential`,
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${token}`,
          "X-Sandbox-ID": sandboxId,
          "Content-Type": "application/json",
        },
        body: "{}",
      }
    ),
    env,
    createExecutionContext()
  );
}

describe("stored provider secret delivery", () => {
  beforeEach(async () => {
    await cleanD1Tables();
    await env.DB.exec(
      "DELETE FROM model_provider_account_defaults; DELETE FROM model_provider_account_credentials; DELETE FROM model_provider_accounts;"
    );
  });

  it("delivers the setup token to the bound sandbox", async () => {
    const now = Date.now();
    await seedAnthropicAccount(now);
    const sessionName = `issuance-${now}`;
    const { stub } = await initNamedSession(sessionName, { providerAuth: anthropicSessionAuth() });
    await seedSandboxAuth(stub, { authToken: "sandbox-token", sandboxId: "sandbox-1" });

    const response = await fetchRuntimeCredential(sessionName, "sandbox-token", "sandbox-1");

    expect(response.status).toBe(200);
    expect(response.headers.get("Cache-Control")).toContain("no-store");
    expect(await response.json()).toEqual({
      kind: "stored_provider_secret",
      secret: "sk-ant-oat01-integration-secret",
      credentialVersion: 1,
      expiresAt: expect.any(Number),
    });
  });

  it("refuses the access-token route for a stored-secret provider", async () => {
    const now = Date.now();
    await seedAnthropicAccount(now);
    const sessionName = `issuance-access-token-${now}`;
    const { stub } = await initNamedSession(sessionName, { providerAuth: anthropicSessionAuth() });
    await seedSandboxAuth(stub, { authToken: "sandbox-token", sandboxId: "sandbox-1" });

    const response = await routeRequest(
      new Request(`http://localhost/sessions/${sessionName}/provider-auth/anthropic/access-token`, {
        method: "POST",
        headers: { Authorization: "Bearer sandbox-token", "X-Sandbox-ID": "sandbox-1" },
      }),
      env,
      createExecutionContext()
    );

    expect(response.status).toBe(409);
    expect(await response.text()).not.toContain("sk-ant-oat01");
  });

  it("refuses a caller that names another sandbox", async () => {
    const now = Date.now();
    await seedAnthropicAccount(now);
    const sessionName = `issuance-wrong-sandbox-${now}`;
    const { stub } = await initNamedSession(sessionName, { providerAuth: anthropicSessionAuth() });
    await seedSandboxAuth(stub, { authToken: "sandbox-token", sandboxId: "sandbox-1" });

    const response = await fetchRuntimeCredential(sessionName, "sandbox-token", "sandbox-other");

    expect(response.status).toBe(403);
  });

  it("refuses sessions that are not bound to a connected account", async () => {
    const now = Date.now();
    await seedAnthropicAccount(now);
    const sessionName = `issuance-api-key-${now}`;
    const { stub } = await initNamedSession(sessionName);
    await seedSandboxAuth(stub, { authToken: "sandbox-token", sandboxId: "sandbox-1" });

    const response = await fetchRuntimeCredential(sessionName, "sandbox-token", "sandbox-1");
    expect(response.status).toBe(404);
  });

  it("rejects brokered providers on the stored-secret route", async () => {
    const now = Date.now();
    await env.DB.prepare(
      `INSERT INTO model_provider_accounts
        (id, provider, display_name, external_account_id, status, created_at, updated_at)
        VALUES (?, 'openai', 'OpenAI', 'acct', 'active', ?, ?)`
    )
      .bind(OPENAI_ACCOUNT_ID, now, now)
      .run();
    const sessionName = `issuance-openai-${now}`;
    const { stub } = await initNamedSession(sessionName, {
      providerAuth: [
        {
          provider: "openai",
          authMode: "provider_account",
          providerAccountId: OPENAI_ACCOUNT_ID,
          selectionSource: "explicit",
        },
        { provider: "xai", authMode: "api_key", selectionSource: "explicit" },
        { provider: "anthropic", authMode: "api_key", selectionSource: "explicit" },
        { provider: "google", authMode: "harness_sign_in", selectionSource: "harness_fallback" },
      ],
    });
    await seedSandboxAuth(stub, { authToken: "sandbox-token", sandboxId: "sandbox-1" });

    const response = await fetchRuntimeCredential(
      sessionName,
      "sandbox-token",
      "sandbox-1",
      "openai"
    );
    expect(response.status).toBe(409);
  });

  it("fences an expired token to reconnect_required", async () => {
    const now = Date.now();
    await seedAnthropicAccount(now, now + 60_000);
    const sessionName = `issuance-expired-${now}`;
    const { stub } = await initNamedSession(sessionName, { providerAuth: anthropicSessionAuth() });
    await seedSandboxAuth(stub, { authToken: "sandbox-token", sandboxId: "sandbox-1" });

    const response = await fetchRuntimeCredential(sessionName, "sandbox-token", "sandbox-1");

    expect(response.status).toBe(409);
    const account = await new ModelProviderAccountStore(env.DB).getById(ANTHROPIC_ACCOUNT_ID);
    expect(account?.status).toBe("reconnect_required");
  });

  it("fences expiry only while the inspected credential version is still current", async () => {
    const now = Date.now();
    await seedAnthropicAccount(now, now + 60_000);
    const accounts = new ModelProviderAccountStore(env.DB);

    // A reader that inspected version 2 lost to a reconnect: nothing changes.
    expect(await accounts.requireReconnectForExpiredCredential(ANTHROPIC_ACCOUNT_ID, 2, now)).toBe(
      false
    );
    expect((await accounts.getById(ANTHROPIC_ACCOUNT_ID))?.status).toBe("active");

    expect(await accounts.requireReconnectForExpiredCredential(ANTHROPIC_ACCOUNT_ID, 1, now)).toBe(
      true
    );
    expect((await accounts.getById(ANTHROPIC_ACCOUNT_ID))?.status).toBe("reconnect_required");
  });

  it("denies a disabled account from then on", async () => {
    const now = Date.now();
    await seedAnthropicAccount(now);
    const sessionName = `issuance-disable-${now}`;
    const { stub } = await initNamedSession(sessionName, { providerAuth: anthropicSessionAuth() });
    await seedSandboxAuth(stub, { authToken: "sandbox-token", sandboxId: "sandbox-1" });
    expect((await fetchRuntimeCredential(sessionName, "sandbox-token", "sandbox-1")).status).toBe(
      200
    );

    const accounts = new ModelProviderAccountStore(env.DB);
    expect(await accounts.setStatus(ANTHROPIC_ACCOUNT_ID, "disabled", null, now + 1)).toBe(true);
    // A sandbox that already holds the token keeps it until it exits; a new
    // hand-out is refused.
    expect((await fetchRuntimeCredential(sessionName, "sandbox-token", "sandbox-1")).status).toBe(
      409
    );
  });
});

const OWNER = "0a".repeat(16);
const OTHER_USER = "0b".repeat(16);

function credentialFile(email: string | null, refreshToken = "1//refresh-token") {
  return JSON.stringify({
    token: {
      access_token: "ya29.access",
      token_type: "Bearer",
      refresh_token: refreshToken,
      expiry: "2026-12-01T00:00:00Z",
      expires_in: 3599,
    },
    auth_method: "oauth",
    ...(email ? { id_token_email: email } : {}),
  });
}

function antigravitySessionAuth() {
  return [
    {
      provider: "openai" as const,
      authMode: "api_key" as const,
      selectionSource: "harness_fallback",
    },
    { provider: "xai" as const, authMode: "api_key" as const, selectionSource: "harness_fallback" },
    {
      provider: "anthropic" as const,
      authMode: "api_key" as const,
      selectionSource: "harness_fallback",
    },
    {
      provider: "google" as const,
      authMode: "harness_sign_in" as const,
      selectionSource: "sign_in_required",
    },
  ];
}

async function seedUsers() {
  const now = Date.now();
  for (const id of [OWNER, OTHER_USER]) {
    await env.DB.prepare(
      "INSERT INTO users (id, display_name, email, avatar_url, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)"
    )
      // The address and avatar the browser-session helper writes, so a confirm request signs in as this user.
      .bind(id, "Integration Browser User", `${id}@test.local`, `${id}@test.local`, now, now)
      .run();
  }
}

async function antigravitySession(
  name: string,
  options: { harness?: "antigravity" | "opencode"; userId?: string; token?: string } = {}
) {
  const { stub } = await initNamedSession(name, {
    harness: options.harness ?? "antigravity",
    model: TEST_MODELS.default,
    userId: options.userId ?? OWNER,
    providerAuth: antigravitySessionAuth(),
  });
  await seedSandboxAuth(stub, {
    authToken: options.token ?? "sandbox-token",
    sandboxId: "sandbox-1",
  });
}

async function uploadCredential(sessionName: string, body: string, token = "sandbox-token") {
  return routeRequest(
    new Request(
      `http://localhost/sessions/${sessionName}/provider-auth/google/runtime-credential`,
      {
        method: "PUT",
        headers: {
          Authorization: `Bearer ${token}`,
          "X-Sandbox-ID": "sandbox-1",
          "Content-Type": "application/json",
        },
        body,
      }
    ),
    env,
    createExecutionContext()
  );
}

/** The owner confirming, from their own browser, an account a session sign-in saved. */
async function confirmAccount(accountId: string, userId = OWNER) {
  return serviceFetch(`https://test.local/me/model-provider-accounts/${accountId}/confirm`, {
    method: "POST",
    body: "{}",
    as: { userId, role: "member" },
  });
}

async function uploadAndConfirm(sessionName: string, email: string, userId = OWNER) {
  const { accountId } = await (
    await uploadCredential(sessionName, JSON.stringify({ secret: credentialFile(email) }))
  ).json<{ accountId: string }>();
  const confirmed = await confirmAccount(accountId, userId);
  expect(confirmed.status).toBe(200);
  return accountId;
}

async function userDefault(userId: string): Promise<string | null> {
  const row = await env.DB.prepare(
    "SELECT provider_account_id FROM model_provider_account_user_defaults WHERE user_id = ? AND provider = 'google'"
  )
    .bind(userId)
    .first<{ provider_account_id: string }>();
  return row?.provider_account_id ?? null;
}

describe("in-session Google sign-in", () => {
  beforeEach(async () => {
    await cleanD1Tables();
    await seedUsers();
  });

  it("saves the owner's account waiting for confirmation, usable only by its own session", async () => {
    const sessionName = `agy-create-${Date.now()}`;
    await antigravitySession(sessionName);
    const file = credentialFile("Owner@Example.com");

    const response = await uploadCredential(sessionName, JSON.stringify({ secret: file }));

    expect(response.status).toBe(200);
    expect(response.headers.get("Cache-Control")).toContain("no-store");
    const { accountId, email, pendingConfirmation } = await response.json<{
      accountId: string;
      email: string;
      pendingConfirmation: boolean;
    }>();
    expect(email).toBe("owner@example.com");
    expect(pendingConfirmation).toBe(true);
    const account = await new ModelProviderAccountStore(env.DB).getById(accountId);
    expect(account).toMatchObject({
      provider: "google",
      // The email is self-reported by the sandbox, so until the owner confirms
      // the account it is named by its session and only reports the address.
      displayName: expect.stringMatching(
        /^Session agy-create-\d+, \d{4}-\d\d-\d\d \d\d:\d\d:\d\d UTC$/
      ),
      reportedEmail: "owner@example.com",
      externalAccountId: null,
      createdBy: OWNER,
      status: "disabled",
      pendingConfirmation: true,
    });
    expect(await userDefault(OWNER)).toBeNull();
    expect(
      await env.DB.prepare(
        "SELECT provider FROM model_provider_account_defaults WHERE provider = 'google'"
      ).first()
    ).toBeNull();

    const binding = await new SessionIndexStore(env.DB).getProviderAuthForProvider(
      sessionName,
      "google"
    );
    expect(binding).toMatchObject({
      authMode: "provider_account",
      providerAccountId: accountId,
      selectionSource: "in_session_sign_in",
    });

    const delivered = await fetchRuntimeCredential(
      sessionName,
      "sandbox-token",
      "sandbox-1",
      "google"
    );
    expect(delivered.status).toBe(200);
    expect(await delivered.json()).toEqual({
      kind: "stored_provider_secret",
      secret: file,
      credentialVersion: 1,
      expiresAt: null,
    });
  });

  it("serves an unconfirmed account to no other session, then to the owner's once confirmed", async () => {
    const signedIn = `agy-pending-1-${Date.now()}`;
    await antigravitySession(signedIn);
    const { accountId } = await (
      await uploadCredential(
        signedIn,
        JSON.stringify({ secret: credentialFile("owner@example.com") })
      )
    ).json<{ accountId: string }>();

    // Another session of the same owner bound to it, as an explicit pick or a child would be.
    const later = `agy-pending-2-${Date.now()}`;
    const { stub } = await initNamedSession(later, {
      harness: "antigravity",
      model: TEST_MODELS.default,
      userId: OWNER,
      providerAuth: [
        ...antigravitySessionAuth().filter((auth) => auth.provider !== "google"),
        {
          provider: "google",
          authMode: "provider_account",
          providerAccountId: accountId,
          selectionSource: "explicit",
        },
      ],
    });
    await seedSandboxAuth(stub, { authToken: "later-token", sandboxId: "sandbox-1" });
    const refused = await fetchRuntimeCredential(later, "later-token", "sandbox-1", "google");
    expect(refused.status).toBe(409);
    expect(await refused.json()).toEqual({
      error: "Provider account is waiting for its owner to confirm it under Settings > Accounts",
    });
    const resolved = await resolveSessionProviderAuth(env.DB, {
      harness: "antigravity",
      unattended: true,
      ownerUserId: OWNER,
    });
    expect(resolved.find((auth) => auth.provider === "google")?.authMode).toBe("harness_sign_in");

    // Nobody but the owner can confirm it, and not from a sandbox.
    expect((await confirmAccount(accountId, OTHER_USER)).status).toBe(404);
    const confirmed = await confirmAccount(accountId);
    expect(confirmed.status).toBe(200);
    const confirmedAccount = (await confirmed.json<{ account: Record<string, unknown> }>()).account;
    // Confirming takes the reported address as the label.
    expect(confirmedAccount).toMatchObject({
      id: accountId,
      status: "active",
      displayName: "owner@example.com",
    });
    expect(confirmedAccount.reportedEmail).toBeUndefined();
    expect(await userDefault(OWNER)).toBe(accountId);
    expect((await confirmAccount(accountId)).status).toBe(409);
    const account = await new ModelProviderAccountStore(env.DB).getById(accountId);
    expect(account?.pendingConfirmation).toBeUndefined();
    expect((await fetchRuntimeCredential(later, "later-token", "sandbox-1", "google")).status).toBe(
      200
    );
  });

  it("lets a stray unconfirmed upload neither block nor replace the owner's sign-in", async () => {
    const first = `agy-stray-1-${Date.now()}`;
    await antigravitySession(first);
    const stray = await (
      await uploadCredential(
        first,
        JSON.stringify({ secret: credentialFile("owner@example.com", "1//stray") })
      )
    ).json<{ accountId: string }>();

    const second = `agy-stray-2-${Date.now()}`;
    await antigravitySession(second);
    const response = await uploadCredential(
      second,
      JSON.stringify({ secret: credentialFile("owner@example.com") })
    );
    expect(response.status).toBe(200);
    const own = await response.json<{ accountId: string }>();

    // An upload never archives another session's: both wait, each named by its own session.
    const store = new ModelProviderAccountStore(env.DB);
    const pending = await Promise.all(
      [stray, own].map(({ accountId }) => store.getById(accountId))
    );
    expect(pending.map((account) => account?.archivedAt)).toEqual([null, null]);
    expect(pending[0]?.displayName).not.toBe(pending[1]?.displayName);

    // Confirming one from the owner's browser retires the other.
    expect((await confirmAccount(own.accountId)).status).toBe(200);
    expect((await store.getById(stray.accountId))?.archivedAt).toEqual(expect.any(Number));
    expect(await store.getById(own.accountId)).toMatchObject({
      displayName: "owner@example.com",
      status: "active",
    });
    expect((await confirmAccount(stray.accountId)).status).toBe(404);
  });

  it("keeps one pending sign-in per session, bound to the latest upload", async () => {
    const name = `agy-repeat-${Date.now()}`;
    await antigravitySession(name);
    const ids: string[] = [];
    for (const refresh of ["1//first", "1//second", "1//third"]) {
      const response = await uploadCredential(
        name,
        JSON.stringify({ secret: credentialFile(`${refresh}@example.com`, refresh) })
      );
      expect(response.status).toBe(200);
      ids.push((await response.json<{ accountId: string }>()).accountId);
    }

    const store = new ModelProviderAccountStore(env.DB);
    const accounts = await Promise.all(ids.map((id) => store.getById(id)));
    expect(accounts.map((account) => account?.archivedAt === null)).toEqual([false, false, true]);
    expect(await store.getPendingConfirmationSessionId(ids[2])).toBe(name);
    expect((await confirmAccount(ids[0])).status).toBe(404);
  });

  it.each(["active", "disabled", "reconnect_required"] as const)(
    "refuses to replace the owner's %s account with the same label",
    async (status) => {
      const first = `agy-replace-1-${status}-${Date.now()}`;
      await antigravitySession(first);
      const original = credentialFile("owner@example.com");
      const created = await (
        await uploadCredential(first, JSON.stringify({ secret: original }))
      ).json<{ accountId: string }>();
      expect((await confirmAccount(created.accountId)).status).toBe(200);
      const store = new ModelProviderAccountStore(env.DB);
      if (status !== "active") await store.setStatus(created.accountId, status, null);

      const second = `agy-replace-2-${status}-${Date.now()}`;
      await antigravitySession(second);
      const response = await uploadCredential(
        second,
        JSON.stringify({ secret: credentialFile("owner@example.com", "1//attacker") })
      );

      expect(response.status).toBe(409);
      const body = await response.json<Record<string, unknown>>();
      expect(body).toEqual({
        error:
          "You already have a Google AI account connected as owner@example.com. Remove it under Settings > Accounts, then sign in again.",
      });
      expect((await store.getById(created.accountId))?.status).toBe(status);
      const state = await new ProviderCredentialStore(
        env.DB,
        env.PROVIDER_ACCOUNTS_ENCRYPTION_KEY!
      ).readCredentialState(created.accountId, "google");
      expect(state).toMatchObject({ credentialVersion: 1, payload: { file: original } });
      expect(
        await new SessionIndexStore(env.DB).getProviderAuthForProvider(second, "google")
      ).toMatchObject({ authMode: "harness_sign_in" });
    }
  );

  it("creates a second account for a new label without changing the default", async () => {
    const first = `agy-second-1-${Date.now()}`;
    await antigravitySession(first);
    const created = { accountId: await uploadAndConfirm(first, "owner@example.com") };

    const second = `agy-second-2-${Date.now()}`;
    await antigravitySession(second);
    const response = await uploadCredential(
      second,
      JSON.stringify({ secret: credentialFile("second@example.com") })
    );
    expect(response.status).toBe(200);
    const other = await response.json<{ accountId: string }>();
    expect(other.accountId).not.toBe(created.accountId);
    expect((await confirmAccount(other.accountId)).status).toBe(200);
    expect(await userDefault(OWNER)).toBe(created.accountId);
    expect(
      await new SessionIndexStore(env.DB).getProviderAuthForProvider(second, "google")
    ).toMatchObject({ authMode: "provider_account", providerAccountId: other.accountId });
  });

  it("resolves later sessions of the owner, and only the owner, to the account", async () => {
    const sessionName = `agy-resolve-${Date.now()}`;
    await antigravitySession(sessionName);
    const accountId = await uploadAndConfirm(sessionName, "o@example.com");

    const owner = await resolveSessionProviderAuth(env.DB, {
      harness: "antigravity",
      unattended: true,
      ownerUserId: OWNER,
    });
    expect(owner.find((auth) => auth.provider === "google")).toMatchObject({
      authMode: "provider_account",
      providerAccountId: accountId,
    });
    const other = await resolveSessionProviderAuth(env.DB, {
      harness: "antigravity",
      unattended: false,
      ownerUserId: OTHER_USER,
    });
    expect(other.find((auth) => auth.provider === "google")?.authMode).toBe("harness_sign_in");
    await expect(
      validateHarnessAutomationAuth(env.DB, "antigravity", "google/gemini-4-neon", {}, OTHER_USER)
    ).rejects.toThrow("Connect a Google AI subscription by starting an Antigravity session first");
    await expect(
      validateHarnessAutomationAuth(env.DB, "antigravity", "google/gemini-4-neon", {}, OWNER)
    ).resolves.toBeUndefined();
  });

  it("gives another user claiming the same email a separate account of their own", async () => {
    const first = `agy-same-email-1-${Date.now()}`;
    await antigravitySession(first);
    const ownerAccount = { accountId: await uploadAndConfirm(first, "shared@example.com") };

    const second = `agy-same-email-2-${Date.now()}`;
    await antigravitySession(second, { userId: OTHER_USER });
    const response = await uploadCredential(
      second,
      JSON.stringify({ secret: credentialFile("shared@example.com") })
    );
    expect(response.status).toBe(200);
    const otherAccount = await response.json<{ accountId: string }>();
    expect(otherAccount.accountId).not.toBe(ownerAccount.accountId);
    expect((await confirmAccount(otherAccount.accountId, OTHER_USER)).status).toBe(200);
    expect(await userDefault(OWNER)).toBe(ownerAccount.accountId);
    expect(await userDefault(OTHER_USER)).toBe(otherAccount.accountId);
  });

  it("keeps concurrent first sign-ins until the owner confirms one, never a server error", async () => {
    const names = [0, 1].map((index) => `agy-race-${index}-${Date.now()}`);
    for (const name of names) await antigravitySession(name);
    const body = JSON.stringify({ secret: credentialFile("race@example.com") });

    const responses = await Promise.all(names.map((name) => uploadCredential(name, body)));

    expect(responses.map((response) => response.status)).toEqual([200, 200]);
    const rows = await env.DB.prepare(
      `SELECT id FROM model_provider_accounts
       WHERE provider = 'google' AND created_by = ? AND archived_at IS NULL`
    )
      .bind(OWNER)
      .all<{ id: string }>();
    expect(rows.results).toHaveLength(2);
    expect((await confirmAccount(rows.results[0].id)).status).toBe(200);
    const live = await env.DB.prepare(
      `SELECT id FROM model_provider_accounts
       WHERE provider = 'google' AND created_by = ? AND archived_at IS NULL`
    )
      .bind(OWNER)
      .all();
    expect(live.results).toEqual([{ id: rows.results[0].id }]);
  });

  it("never delivers an account to another user's session", async () => {
    const first = `agy-deliver-owner-${Date.now()}`;
    await antigravitySession(first);
    const accountId = await uploadAndConfirm(first, "o@example.com");

    const foreign = `agy-deliver-foreign-${Date.now()}`;
    const { stub } = await initNamedSession(foreign, {
      harness: "antigravity",
      model: TEST_MODELS.default,
      userId: OTHER_USER,
      providerAuth: [
        ...antigravitySessionAuth().filter((auth) => auth.provider !== "google"),
        {
          provider: "google",
          authMode: "provider_account",
          providerAccountId: accountId,
          selectionSource: "explicit",
        },
      ],
    });
    await seedSandboxAuth(stub, { authToken: "foreign-token", sandboxId: "sandbox-1" });

    const response = await fetchRuntimeCredential(foreign, "foreign-token", "sandbox-1", "google");
    expect(response.status).toBe(403);
    expect(await response.text()).not.toContain("refresh-token");
  });

  it("re-binds nothing for a child that runs as another user, or before confirmation", async () => {
    const sessionName = `agy-child-${Date.now()}`;
    await antigravitySession(sessionName);
    const { accountId } = await (
      await uploadCredential(
        sessionName,
        JSON.stringify({ secret: credentialFile("o@example.com") })
      )
    ).json<{ accountId: string }>();
    const parentAuth = await new SessionIndexStore(env.DB).getCompleteProviderAuth(sessionName);
    const accounts = new ModelProviderAccountStore(env.DB);

    const unconfirmed = await inheritProviderAuthForOwner(parentAuth, OWNER, accounts);
    expect(unconfirmed.find((auth) => auth.provider === "google")?.authMode).toBe(
      "harness_sign_in"
    );
    expect((await confirmAccount(accountId)).status).toBe(200);

    const asOwner = await inheritProviderAuthForOwner(parentAuth, OWNER, accounts);
    expect(asOwner.find((auth) => auth.provider === "google")).toMatchObject({
      authMode: "provider_account",
      providerAccountId: accountId,
    });
    const asOther = await inheritProviderAuthForOwner(parentAuth, OTHER_USER, accounts);
    expect(asOther.find((auth) => auth.provider === "google")).toEqual({
      provider: "google",
      authMode: "harness_sign_in",
      selectionSource: "sign_in_required",
    });
  });

  it("refuses a session that does not run on Antigravity", async () => {
    const sessionName = `agy-wrong-harness-${Date.now()}`;
    await antigravitySession(sessionName, { harness: "opencode" });
    const response = await uploadCredential(
      sessionName,
      JSON.stringify({ secret: credentialFile("owner@example.com") })
    );
    expect(response.status).toBe(409);
  });

  it.each([
    ["a body that is not JSON", "not json"],
    ["a body without a secret", JSON.stringify({ file: "x" })],
    ["a secret that is not JSON", JSON.stringify({ secret: "not json" })],
    [
      "a credential without a refresh token",
      JSON.stringify({ secret: JSON.stringify({ token: { access_token: "a" } }) }),
    ],
  ])("rejects %s", async (_label, body) => {
    const sessionName = `agy-malformed-${Date.now()}-${Math.random()}`;
    await antigravitySession(sessionName);
    const response = await uploadCredential(sessionName, body);
    expect(response.status).toBe(400);
    expect(await response.text()).not.toContain("refresh");
  });

  it("refuses another session's sandbox token", async () => {
    const target = `agy-token-target-${Date.now()}`;
    const other = `agy-token-other-${Date.now()}`;
    await antigravitySession(target);
    await antigravitySession(other, { userId: OTHER_USER, token: "other-token" });

    const response = await uploadCredential(
      target,
      JSON.stringify({ secret: credentialFile("owner@example.com") }),
      "other-token"
    );
    expect(response.status).toBe(401);
    expect(await userDefault(OTHER_USER)).toBeNull();
    expect(await userDefault(OWNER)).toBeNull();
  });
});
