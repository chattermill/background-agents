import type { ModelProviderAccountDefault } from "@open-inspect/shared/types/provider-accounts";
import {
  assertModelProviderId,
  type ModelProviderId,
} from "../model-provider-accounts/provider-auth-contracts";
import type { SqlDatabase, SqlStatement } from "./sql-database";

interface UserDefaultRow {
  user_id: string;
  provider: string;
  provider_account_id: string;
  created_at: number;
  updated_at: number;
}

export class ProviderUserDefaultConstraintError extends Error {}

/**
 * Per-user default accounts for personal providers (Google). Unlike the
 * installation-wide `model_provider_account_defaults`, a row here can only
 * name an active account the same user connected, and only that user's
 * sessions read it.
 */
export class ProviderUserDefaultStore {
  constructor(private readonly db: SqlDatabase) {}

  async get(userId: string, provider: ModelProviderId): Promise<string | null> {
    assertModelProviderId(provider);
    const row = await this.db
      .prepare(
        `SELECT provider_account_id FROM model_provider_account_user_defaults
         WHERE user_id = ? AND provider = ?`
      )
      .bind(userId, provider)
      .first<{ provider_account_id: string }>();
    return row?.provider_account_id ?? null;
  }

  /** The user's defaults, in the installation-default response shape. */
  async list(userId: string): Promise<ModelProviderAccountDefault[]> {
    const rows = await this.db
      .prepare(
        `SELECT * FROM model_provider_account_user_defaults WHERE user_id = ? ORDER BY provider`
      )
      .bind(userId)
      .all<UserDefaultRow>();
    return rows.results.map((row) => {
      assertModelProviderId(row.provider);
      return {
        provider: row.provider,
        providerAccountId: row.provider_account_id,
        unattendedMode: "provider_account" as const,
        createdBy: row.user_id,
        updatedBy: row.user_id,
        createdAt: row.created_at,
        updatedAt: row.updated_at,
      };
    });
  }

  /** Point the user's default at an active account that user connected. */
  async set(
    userId: string,
    provider: ModelProviderId,
    providerAccountId: string,
    now = Date.now()
  ): Promise<void> {
    assertModelProviderId(provider);
    const result = await this.db
      .prepare(
        `INSERT INTO model_provider_account_user_defaults
           (user_id, provider, provider_account_id, created_at, updated_at)
         SELECT ?, provider, id, ?, ? FROM model_provider_accounts
         WHERE id = ? AND provider = ? AND created_by = ?
           AND status = 'active' AND archived_at IS NULL
         ON CONFLICT (user_id, provider) DO UPDATE SET
           provider_account_id = excluded.provider_account_id,
           updated_at = excluded.updated_at`
      )
      .bind(userId, now, now, providerAccountId, provider, userId)
      .run();
    if (result.meta.changes === 0) {
      throw new ProviderUserDefaultConstraintError(
        `Default requires an active ${provider} account you connected`
      );
    }
  }

  /** Set the default only when the user has none that still names an active account. */
  bindSetIfMissing(
    userId: string,
    provider: ModelProviderId,
    providerAccountId: string,
    now: number
  ): SqlStatement {
    assertModelProviderId(provider);
    return this.db
      .prepare(
        `INSERT INTO model_provider_account_user_defaults
           (user_id, provider, provider_account_id, created_at, updated_at)
         SELECT ?, provider, id, ?, ? FROM model_provider_accounts
         WHERE id = ? AND provider = ? AND created_by = ?
           AND status = 'active' AND archived_at IS NULL
         ON CONFLICT (user_id, provider) DO UPDATE SET
           provider_account_id = excluded.provider_account_id,
           updated_at = excluded.updated_at
         WHERE NOT EXISTS (
           SELECT 1 FROM model_provider_accounts current
           WHERE current.id = model_provider_account_user_defaults.provider_account_id
             AND current.status = 'active' AND current.archived_at IS NULL
         )`
      )
      .bind(userId, now, now, providerAccountId, provider, userId);
  }

  async remove(userId: string, provider: ModelProviderId): Promise<boolean> {
    assertModelProviderId(provider);
    const result = await this.db
      .prepare(
        "DELETE FROM model_provider_account_user_defaults WHERE user_id = ? AND provider = ?"
      )
      .bind(userId, provider)
      .run();
    return result.meta.changes > 0;
  }

  /** Drop every user default naming an account (it was archived). */
  async removeForAccount(providerAccountId: string): Promise<void> {
    await this.db
      .prepare("DELETE FROM model_provider_account_user_defaults WHERE provider_account_id = ?")
      .bind(providerAccountId)
      .run();
  }
}
