import { randomUUID } from "node:crypto";
import type pg from "pg";

/** Input from a trusted verifier. No wire claim names or email-based lookup. */
export type VerifiedIdentity = { issuer: string; subject: string } & (
  | { provider: "google"; googleSub: string }
  | { provider: "microsoft"; tenantId: string; objectId: string }
);

function binding(id: VerifiedIdentity) {
  return [id.issuer, id.subject, id.provider,
    id.provider === "google" ? id.googleSub : null,
    id.provider === "microsoft" ? id.tenantId : null,
    id.provider === "microsoft" ? id.objectId : null];
}

export class IdentityConflict extends Error {
  constructor() { super("Identity already registered"); }
}

export class IdentityStore {
  constructor(private readonly pool: pg.Pool) {}

  async signup(id: VerifiedIdentity, email: string): Promise<string> {
    const userId = randomUUID();
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      await client.query("INSERT INTO users(user_id,email) VALUES ($1,$2)", [userId, email]);
      const result = await client.query(`INSERT INTO identities
        (issuer,subject,provider,google_sub,microsoft_tid,microsoft_oid,user_id)
        VALUES ($1,$2,$3,$4,$5,$6,$7) ON CONFLICT DO NOTHING`, [...binding(id), userId]);
      if (!result.rowCount) throw new IdentityConflict();
      await client.query("COMMIT");
      return userId;
    } catch (error) {
      await client.query("ROLLBACK").catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  }

  async resolve(id: VerifiedIdentity): Promise<string | null> {
    const result = await this.pool.query<{ user_id: string }>(`SELECT user_id FROM identities i JOIN users u USING(user_id)
      WHERE i.issuer=$1 AND i.subject=$2 AND i.provider=$3
        AND i.google_sub IS NOT DISTINCT FROM $4
        AND i.microsoft_tid IS NOT DISTINCT FROM $5 AND i.microsoft_oid IS NOT DISTINCT FROM $6
        AND i.disabled_at IS NULL AND u.disabled_at IS NULL`, binding(id));
    return result.rows[0]?.user_id ?? null;
  }
}

/** Caller already holds the owner lock. Lock even active identities against concurrent disablement. */
export async function identityEnabled(client: pg.PoolClient, userId: string) {
  const result = await client.query("SELECT disabled_at FROM identities WHERE user_id=$1 FOR SHARE", [userId]);
  return !result.rows.length || result.rows[0].disabled_at === null;
}
