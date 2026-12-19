import { harnessSupportsModel, harnessSupportsProviderAuth } from "@open-inspect/shared/harnesses";
import {
  getSubscriptionProviderForModel,
  isValidModel,
  normalizeModelId,
} from "@open-inspect/shared/models";
import { type QuotaFallback } from "@open-inspect/shared/types/provider-accounts";
import { ModelPreferencesStore } from "../db/model-preferences";
import type { SqlDatabase } from "../db/sql-database";
import type { SessionModelProviderAuthInput } from "./provider-auth-contracts";
import { ProviderAccountSelectionPolicyError } from "./selection-policy";
import { resolveSessionProviderAuth } from "../session/provider-account-resolution";

/** Terminal subscription errors only. A generic 429, context limit or early warning is insufficient. */
export function subscriptionExhausted(error: string): boolean {
  const detail = error.trim();
  if (
    /^Anthropic subscription limit reached \((five_hour|seven_day(_opus|_sonnet)?)\)/i.test(detail)
  )
    return true;
  if (/^OpenAI usage limit reached\b/i.test(detail)) return true;
  // Older runtimes forward the provider's own message without a window identifier.
  const limit = detail.match(/^you(?:['’]ve| have) (?:hit|reached) your (.*)$/i)?.[1];
  return (
    !!limit &&
    (/^(weekly|5[- ]hour|usage) limit\b/i.test(limit) ||
      /^(claude |session |plan )?limit\b.*\bresets?\b/i.test(limit))
  );
}

/** A primary API key or the fallback account itself must never arm the retry. */
export function eligibleFallback(
  model: string,
  auth: readonly SessionModelProviderAuthInput[],
  fallback: QuotaFallback | null | undefined
): QuotaFallback | null {
  if (!fallback || !isValidModel(model)) return null;
  const provider = getSubscriptionProviderForModel(normalizeModelId(model));
  const primary = auth.find((item) => item.provider === provider);
  return primary?.authMode === "provider_account" &&
    primary.providerAccountId &&
    primary.providerAccountId !== fallback.accountId
    ? fallback
    : null;
}

/** Resolve only the selected backup pin against live policy. Primary pins can be incompatible
 * with the new harness. Never silently substitute an API key or another account. */
export async function resolveQuotaFallbackAuth(
  db: SqlDatabase,
  fallback: QuotaFallback,
  unattended: boolean
): Promise<SessionModelProviderAuthInput[]> {
  const { model, harness, accountId } = fallback;
  const enabled = await new ModelPreferencesStore(db).getEnabledModels();
  const provider = enabled.some((id) => id === model)
    ? getSubscriptionProviderForModel(model)
    : null;
  if (
    !provider ||
    !harnessSupportsModel(harness, model) ||
    !harnessSupportsProviderAuth(harness, provider, "provider_account")
  ) {
    throw new ProviderAccountSelectionPolicyError(
      "Choose an enabled fallback model and a harness supporting its subscription",
      400
    );
  }
  return resolveSessionProviderAuth(db, {
    harness,
    unattended,
    explicit: { [provider]: { mode: "provider_account", accountId } },
  });
}
