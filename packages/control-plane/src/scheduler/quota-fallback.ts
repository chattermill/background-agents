import { harnessSupportsModel, harnessSupportsProviderAuth } from "@open-inspect/shared/harnesses";
import {
  getSubscriptionProviderForModel,
  isValidModel,
  normalizeModelId,
} from "@open-inspect/shared/models";
import { quotaFallbackSchema, type QuotaFallback } from "@open-inspect/shared/types/automations";
import type { AutomationRow } from "../db/automation-store";
import { ModelPreferencesStore } from "../db/model-preferences";
import type { SqlDatabase } from "../db/sql-database";
import type { SessionModelProviderAuthInput } from "../model-provider-accounts/provider-auth-contracts";
import { ProviderAccountSelectionPolicyError } from "../model-provider-accounts/selection-policy";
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
  automation: Pick<AutomationRow, "model" | "quota_fallback">,
  auth: SessionModelProviderAuthInput[]
): string | null {
  if (!automation.quota_fallback || !isValidModel(automation.model)) return null;
  const provider = getSubscriptionProviderForModel(normalizeModelId(automation.model));
  const primary = auth.find((item) => item.provider === provider);
  if (primary?.authMode !== "provider_account") return null;
  const fallback = quotaFallbackSchema.parse(JSON.parse(automation.quota_fallback));
  return primary.providerAccountId === fallback.accountId ? null : automation.quota_fallback;
}

/** Resolve only the selected backup pin against live policy. Primary pins can be incompatible
 * with the new harness. Never silently substitute an API key or another account. */
export async function resolveQuotaFallbackAuth(
  db: SqlDatabase,
  fallback: QuotaFallback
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
  const auth = await resolveSessionProviderAuth(db, {
    harness,
    unattended: true,
    explicit: { [provider]: { mode: "provider_account", accountId } },
  });
  return auth.map((item) =>
    item.provider === provider ? { ...item, selectionSource: "automation_pin" } : item
  );
}
