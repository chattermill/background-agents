import { z } from "zod";
import {
  ProviderCredentialError,
  ProviderIdentityError,
  ProviderRefreshError,
  type ModelProviderAccountAdapter,
  type ProviderConnectionResult,
  type ProviderRefreshResult,
} from "./model-provider-account-adapters";

/** Upper bound on the credential file the sandbox uploads after sign-in. */
export const ANTIGRAVITY_CREDENTIAL_MAX_BYTES = 16 * 1024;

/**
 * Credential schema v1: the Antigravity CLI's saved credential file, exactly
 * as the CLI wrote it. Only the harness reads it; the control plane stores it
 * encrypted and returns it to the same user's later sessions unchanged. The
 * CLI refreshes its own access tokens, and Google refresh tokens do not
 * rotate, so the stored file never needs rewriting here.
 */
const credentialSchema = z.object({
  kind: z.literal("antigravity_credentials"),
  file: z.string().min(1).max(ANTIGRAVITY_CREDENTIAL_MAX_BYTES),
  /** `id_token_email` from the file, when the CLI recorded one. */
  email: z.string().min(1).optional(),
});

export type GoogleProviderCredential = z.infer<typeof credentialSchema>;

/** The parts of the credential file the control plane checks; everything else passes through. */
const credentialFileSchema = z.looseObject({
  token: z.looseObject({ refresh_token: z.string().trim().min(1) }),
  id_token_email: z.string().optional(),
});

export interface ParsedAntigravityCredentialFile {
  credential: GoogleProviderCredential;
  /**
   * Lowercased Google account email, or null when the file names none. The
   * sandbox reports it, so it is a label within one owner's accounts, never an
   * identity across users.
   */
  email: string | null;
}

/**
 * Validate the credential file the sandbox uploaded. Returns null when it is
 * not a JSON object carrying a refresh token. Never includes the file in an
 * error, since it is a secret.
 */
export function parseAntigravityCredentialFile(
  file: string
): ParsedAntigravityCredentialFile | null {
  let raw: unknown;
  try {
    raw = JSON.parse(file);
  } catch {
    return null;
  }
  const parsed = credentialFileSchema.safeParse(raw);
  if (!parsed.success) return null;
  const email = parsed.data.id_token_email?.trim().toLowerCase() || null;
  return {
    credential: {
      kind: "antigravity_credentials",
      file,
      ...(email ? { email } : {}),
    },
    email,
  };
}

const SIGN_IN_ONLY_MESSAGE =
  "Google accounts are connected by signing in from an Antigravity session";

/**
 * Google AI subscriptions, used only by the Antigravity harness. Accounts are
 * created by the sandbox after an in-session sign-in, never from Settings,
 * and the runtime receives the stored credential file itself.
 */
export class GoogleModelProviderAccountAdapter implements ModelProviderAccountAdapter<
  GoogleProviderCredential,
  never
> {
  readonly provider = "google" as const;
  readonly credentialSchemaVersion = 1;
  readonly refreshBufferMs = 0;
  /** Nothing to call: only the harness may use the credential. */
  readonly supportsVerification = false;
  readonly runtimeCredentialKind = "stored_provider_secret" as const;

  parseConnectInput(_input: unknown): never {
    throw new ProviderCredentialError(SIGN_IN_ONLY_MESSAGE);
  }

  async connect(_input: never): Promise<ProviderConnectionResult<GoogleProviderCredential>> {
    throw new ProviderCredentialError(SIGN_IN_ONLY_MESSAGE);
  }

  parseCredential(payload: unknown, schemaVersion: number): GoogleProviderCredential {
    if (schemaVersion !== this.credentialSchemaVersion) {
      throw new ProviderCredentialError(
        `Unsupported Google credential schema version: ${schemaVersion}`
      );
    }
    const result = credentialSchema.safeParse(payload);
    if (!result.success) throw new ProviderCredentialError("Invalid Google provider credential");
    return result.data;
  }

  /**
   * The control plane never exchanges the refresh token: using Antigravity
   * credentials outside the harness is not allowed. The harness refreshes.
   */
  async refresh(
    _credential: GoogleProviderCredential
  ): Promise<ProviderRefreshResult<GoogleProviderCredential>> {
    throw new ProviderRefreshError(
      "Google credentials are refreshed by the Antigravity harness, not the control plane",
      "retry_safe"
    );
  }

  cachedAccess(_credential: GoogleProviderCredential) {
    return null;
  }

  validateReconnectInputIdentity(_input: never, _expected: string | null): void {
    throw new ProviderIdentityError(SIGN_IN_ONLY_MESSAGE);
  }

  runtimeMetadata(_credential: GoogleProviderCredential, _externalAccountId: string | null) {
    return {};
  }

  validateExternalIdentity(actual: string | undefined, expected: string | null): void {
    if (actual && expected && actual !== expected) {
      throw new ProviderIdentityError("Google account identity did not match");
    }
  }

  storedRuntimeSecret(credential: GoogleProviderCredential) {
    // The file carries its own access-token expiry, which the harness handles.
    return { secret: credential.file, expiresAt: null };
  }
}
