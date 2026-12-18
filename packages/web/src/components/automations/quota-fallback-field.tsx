import {
  HARNESS_IDS,
  getHarnessLabel,
  harnessSupportsModel,
  harnessSupportsProviderAuth,
} from "@open-inspect/shared/harnesses";
import { getSubscriptionProviderForModel, type ModelCategory } from "@open-inspect/shared/models";
import type { QuotaFallback } from "@open-inspect/shared/types/automations";
import type { ModelProviderAccount } from "@open-inspect/shared/types/provider-accounts";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { FieldDescription } from "./automation-form-field";

function optionId(value: QuotaFallback | null) {
  return value ? [value.harness, value.model, value.accountId].join(":") : "off";
}

export function QuotaFallbackField({
  models,
  accounts,
  duplicateAccount,
  value,
  disabled,
  onChange,
}: {
  models: ModelCategory[];
  accounts: ModelProviderAccount[];
  value: QuotaFallback | null;
  disabled: boolean;
  duplicateAccount: boolean;
  onChange(value: QuotaFallback | null): void;
}) {
  const options = accounts
    .filter((account) => account.status === "active" && !account.archivedAt)
    .flatMap((account) =>
      models.flatMap((group) =>
        group.models.flatMap((model) =>
          getSubscriptionProviderForModel(model.id) !== account.provider
            ? []
            : HARNESS_IDS.filter(
                (harness) =>
                  harnessSupportsModel(harness, model.id) &&
                  harnessSupportsProviderAuth(harness, account.provider, "provider_account")
              ).map((harness) => ({
                selection: { harness, model: model.id, accountId: account.id },
                label: `${account.displayName} · ${model.name} · ${getHarnessLabel(harness)}`,
              }))
        )
      )
    );
  const selected = optionId(value);
  return (
    <div className="space-y-2">
      <label htmlFor="quota-fallback" className="text-sm font-medium">
        Subscription fallback
      </label>
      <Select
        value={selected}
        disabled={disabled}
        onValueChange={(id) =>
          onChange(options.find((option) => optionId(option.selection) === id)?.selection ?? null)
        }
      >
        <SelectTrigger id="quota-fallback">
          <SelectValue />
        </SelectTrigger>
        <SelectContent>
          <SelectItem value="off">Off</SelectItem>
          {value && !options.some((option) => optionId(option.selection) === selected) && (
            <SelectItem value={selected} disabled>
              Unavailable · {value.model}
            </SelectItem>
          )}
          {options.map((option) => (
            <SelectItem key={optionId(option.selection)} value={optionId(option.selection)}>
              {option.label}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
      {duplicateAccount && (
        <p role="alert" className="text-sm text-destructive">
          The fallback must use a different subscription from the primary model.
        </p>
      )}
      <FieldDescription>
        Choose a different subscription to retry a scheduled run once when its usage limit is
        reached. The new session starts from the beginning and may repeat earlier actions. API keys
        and manual runs are excluded.
      </FieldDescription>
    </div>
  );
}
