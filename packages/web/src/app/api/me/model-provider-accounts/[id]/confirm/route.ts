import { providerAccountSettingsProxy, validProviderAccountId } from "@/lib/provider-account-proxy";

type Params = { id: string };
const { POST } = providerAccountSettingsProxy<Params>(
  ({ id }) => `/me/model-provider-accounts/${encodeURIComponent(id)}/confirm`,
  "personal provider account confirmation",
  ({ id }) => validProviderAccountId(id)
);

export { POST };
