import {
  SUBSCRIPTION_PROVIDER_IDS,
  isPersonalProvider,
  type ModelProviderSelections,
  type SubscriptionProviderId,
} from "@open-inspect/shared/types/provider-accounts";
import {
  getHarnessCapabilities,
  harnessSupportsProviderAuth,
  type HarnessId,
} from "@open-inspect/shared/harnesses";
import { ProviderDefaultStore } from "../db/provider-account-defaults";
import { ModelProviderAccountStore } from "../db/model-provider-accounts";
import { ProviderUserDefaultStore } from "../db/provider-account-user-defaults";
import { providerAccountIneligibility } from "../model-provider-accounts/account-lifecycle-policy";
import type { SessionModelProviderAuthInput } from "../model-provider-accounts/provider-auth-contracts";
import type { SqlDatabase } from "../db/sql-database";
import { modelProviderAccountAdapterRegistry } from "../auth/model-provider-account-default-adapters";
import {
  ProviderAccountSelectionPolicy,
  ProviderAccountSelectionPolicyError,
  type ProviderAccountAdapterLookup,
} from "../model-provider-accounts/selection-policy";

interface ProviderAccountResolutionStores {
  defaults: Pick<ProviderDefaultStore, "get">;
  /** Per-user defaults for personal providers; absent means no user has one. */
  userDefaults?: Pick<ProviderUserDefaultStore, "get">;
  accounts: Pick<ModelProviderAccountStore, "getById">;
  adapters: ProviderAccountAdapterLookup;
}

/**
 * Selection source of a personal-provider row with nothing bound on a harness
 * that runs the provider: the harness asks the user to sign in inside the
 * session, and the sandbox saves the result as the owner's account.
 */
export const SIGN_IN_REQUIRED_SELECTION_SOURCE = "sign_in_required";

/**
 * What a provider resolves to when nothing was selected and no default exists.
 * OpenAI and xAI keep the legacy scoped-OAuth path their plugins understand;
 * Anthropic never had one, so it falls back to the API key (the platform key
 * or a user secret), never to a placeholder.
 */
function noSelectionFallback(provider: SubscriptionProviderId): SessionModelProviderAuthInput {
  if (LEGACY_SCOPED_OAUTH_PROVIDERS.has(provider)) {
    return { provider, authMode: "legacy_scoped_oauth", selectionSource: "legacy_fallback" };
  }
  return apiKey(provider, "api_key_fallback");
}

const LEGACY_SCOPED_OAUTH_PROVIDERS: ReadonlySet<SubscriptionProviderId> = new Set([
  "openai",
  "xai",
]);

export interface ProviderAccountResolutionInput {
  explicit?: ModelProviderSelections;
  unattended: boolean;
  /**
   * The session's harness. An installation default only applies where the
   * harness can select a provider account; otherwise the provider resolves
   * to api_key (selectionSource "harness_fallback") rather than binding an
   * account the harness cannot use.
   */
  harness: HarnessId;
  /**
   * The user the session runs as. Personal-provider (Google) accounts resolve
   * only from this user's own accounts; null resolves none.
   */
  ownerUserId?: string | null;
}

function apiKey(
  provider: SubscriptionProviderId,
  selectionSource: string
): SessionModelProviderAuthInput {
  return { provider, authMode: "api_key", selectionSource };
}

function harnessSignIn(
  provider: SubscriptionProviderId,
  selectionSource: string
): SessionModelProviderAuthInput {
  return { provider, authMode: "harness_sign_in", selectionSource };
}

/**
 * Personal providers (Google) never fall back to an API key or an
 * installation default: a session either binds an account its owner
 * connected, or binds nothing and the harness signs in.
 */
async function resolvePersonalProvider(
  provider: SubscriptionProviderId,
  input: ProviderAccountResolutionInput,
  stores: ProviderAccountResolutionStores,
  policy: ProviderAccountSelectionPolicy
): Promise<SessionModelProviderAuthInput> {
  if (!harnessSupportsProviderAuth(input.harness, provider, "provider_account")) {
    return harnessSignIn(provider, "harness_fallback");
  }
  const owner = input.ownerUserId ?? null;
  const explicit = input.explicit?.[provider];
  if (explicit?.mode === "api_key") {
    throw new ProviderAccountSelectionPolicyError(`${provider} has no API-key mode`, 400);
  }
  if (explicit?.mode === "provider_account") {
    // Another user's subscription is never usable, and its existence is not
    // disclosed: ownership is checked before any status that could reveal it.
    const candidate = await stores.accounts.getById(explicit.accountId);
    if (owner === null || candidate?.createdBy !== owner) {
      throw new ProviderAccountSelectionPolicyError(
        `Selected ${provider} provider account was not found`,
        404
      );
    }
    const account = await policy.validateSelection(provider, explicit.accountId);
    return {
      provider,
      authMode: "provider_account",
      providerAccountId: account.id,
      selectionSource: "explicit",
    };
  }

  const defaultAccountId =
    owner === null ? null : ((await stores.userDefaults?.get(owner, provider)) ?? null);
  const account = defaultAccountId ? await stores.accounts.getById(defaultAccountId) : null;
  // A removed, disabled or fenced default sends the user back through sign-in,
  // which updates or replaces the account.
  if (
    !account ||
    account.provider !== provider ||
    account.createdBy !== owner ||
    providerAccountIneligibility(account, "active_use")
  ) {
    return harnessSignIn(provider, SIGN_IN_REQUIRED_SELECTION_SOURCE);
  }
  return {
    provider,
    authMode: "provider_account",
    providerAccountId: account.id,
    selectionSource: "user_default",
  };
}

async function resolveProvider(
  provider: SubscriptionProviderId,
  input: ProviderAccountResolutionInput,
  stores: ProviderAccountResolutionStores,
  policy: ProviderAccountSelectionPolicy
): Promise<SessionModelProviderAuthInput> {
  if (isPersonalProvider(provider)) return resolvePersonalProvider(provider, input, stores, policy);
  // Preserve the complete routing shape without binding unreachable strict-harness accounts.
  const capabilities = getHarnessCapabilities(input.harness);
  if (
    capabilities.selectionPolicy === "strict" &&
    capabilities.providerAuth[provider] === undefined
  ) {
    return apiKey(provider, "harness_fallback");
  }
  const explicit = input.explicit?.[provider];
  if (explicit?.mode === "api_key") return apiKey(provider, "explicit");
  if (explicit?.mode === "provider_account") {
    const account = await policy.validateSelection(provider, explicit.accountId);
    return {
      provider,
      authMode: "provider_account",
      providerAccountId: account.id,
      selectionSource: "explicit",
    };
  }

  const providerDefault = await stores.defaults.get(provider);
  if (!providerDefault) {
    // A strict harness has no legacy scoped-OAuth path; with nothing selected it
    // runs on the API key (platform key or user secret), as Anthropic does.
    if (capabilities.selectionPolicy === "strict") return apiKey(provider, "api_key_fallback");
    return noSelectionFallback(provider);
  }
  if (!harnessSupportsProviderAuth(input.harness, provider, "provider_account")) {
    return apiKey(provider, "harness_fallback");
  }
  if (input.unattended && providerDefault.unattendedMode === "api_key") {
    return apiKey(provider, "unattended_policy");
  }

  const account = await policy.validateDefault(provider, providerDefault.providerAccountId);
  return {
    provider,
    authMode: "provider_account",
    providerAccountId: account.id,
    selectionSource: input.unattended ? "unattended_policy" : "installation_default",
  };
}

export async function resolveProviderAccountSelections(
  input: ProviderAccountResolutionInput,
  stores: ProviderAccountResolutionStores
): Promise<SessionModelProviderAuthInput[]> {
  const policy = new ProviderAccountSelectionPolicy(stores.accounts, stores.adapters);
  return Promise.all(
    SUBSCRIPTION_PROVIDER_IDS.map((provider) => resolveProvider(provider, input, stores, policy))
  );
}

export function resolveSessionProviderAuth(
  db: SqlDatabase,
  input: ProviderAccountResolutionInput
): Promise<SessionModelProviderAuthInput[]> {
  return resolveProviderAccountSelections(input, {
    defaults: new ProviderDefaultStore(db),
    userDefaults: new ProviderUserDefaultStore(db),
    accounts: new ModelProviderAccountStore(db),
    adapters: modelProviderAccountAdapterRegistry,
  });
}

/**
 * A child session inherits its parent's provider auth, except that a
 * personal-provider account (Google) is only ever used by the user who
 * connected it, and an account its owner has not confirmed yet only by the
 * session that signed in. Otherwise the child's row binds nothing and the
 * child's harness asks its user to sign in.
 */
export async function inheritProviderAuthForOwner(
  parentAuth: readonly SessionModelProviderAuthInput[],
  childOwnerUserId: string | null,
  accounts: Pick<ModelProviderAccountStore, "getById">
): Promise<SessionModelProviderAuthInput[]> {
  return Promise.all(
    parentAuth.map(async (auth) => {
      if (!isPersonalProvider(auth.provider) || auth.authMode !== "provider_account") return auth;
      const account = await accounts.getById(auth.providerAccountId);
      // An account still waiting for its owner serves only the session it came from.
      if (
        childOwnerUserId !== null &&
        account?.createdBy === childOwnerUserId &&
        !account.pendingConfirmation
      )
        return auth;
      return harnessSignIn(auth.provider, SIGN_IN_REQUIRED_SELECTION_SOURCE);
    })
  );
}
