import type { ComponentProps } from "react";
import { QuotaFallbackField } from "@/components/quota-fallback-field";
import { useProviderAccounts } from "@/hooks/use-provider-accounts";

export function ReviewFallbackField(
  props: Omit<ComponentProps<typeof QuotaFallbackField>, "accounts" | "duplicateAccount">
) {
  const { accounts } = useProviderAccounts();
  if (accounts.length < 2 && !props.value) return null;
  return (
    <div className="mb-4">
      <QuotaFallbackField {...props} accounts={accounts} duplicateAccount={false} />
    </div>
  );
}
