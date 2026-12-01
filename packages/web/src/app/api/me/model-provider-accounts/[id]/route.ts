import { providerAccountSettingsProxy, validProviderAccountId } from "@/lib/provider-account-proxy";

type Params = { id: string };
const { DELETE } = providerAccountSettingsProxy<Params>(
  ({ id }) => `/me/model-provider-accounts/${encodeURIComponent(id)}`,
  "personal provider account",
  ({ id }) => validProviderAccountId(id)
);

export { DELETE };
