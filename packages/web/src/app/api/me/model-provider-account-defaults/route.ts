import { settingsProxy } from "@/lib/settings-proxy";
export const { GET } = settingsProxy(
  () => "/me/model-provider-account-defaults",
  "personal provider account defaults"
);
