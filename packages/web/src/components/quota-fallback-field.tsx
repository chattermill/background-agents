import {
  HARNESS_IDS,
  getHarnessLabel,
  harnessSupportsModel,
  harnessSupportsProviderAuth,
} from "@open-inspect/shared/harnesses";
import { getSubscriptionProviderForModel, type ModelCategory } from "@open-inspect/shared/models";
import type { QuotaFallback } from "@open-inspect/shared/types/provider-accounts";
import type { ModelProviderAccount } from "@open-inspect/shared/types/provider-accounts";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";

function optionId(value: QuotaFallback | null) {
  return value ? [value.harness, value.model, value.accountId].join(":") : "off";
}

export function QuotaFallbackField({
  description,
  models,
  accounts,
  duplicateAccount,
  value,
  disabled,
  onChange,
}: {
  description: string;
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
      <p className="text-xs text-muted-foreground leading-normal">{description}</p>
    </div>
  );
}
