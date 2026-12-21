import { createHash, randomBytes } from "node:crypto";
import type { TelegramBindingService } from "./approval.js";
import { TELEGRAM_ID, TelegramApprovalError, isUniqueViolation } from "./errors.js";
import type { PgPool } from "./pg.js";

/** 32 random bytes as base64url: 43 characters, valid in a `/start` deep-link payload. */
export const BINDING_CODE = /^[A-Za-z0-9_-]{43}$/;

function hashCode(code: string): string {
  return createHash("sha256").update(code).digest("hex");
}

/**
 * Private, one-use, expiring binding of a MailBridge user to the Telegram account that opens the link.
 *
 * Only the SHA-256 of the high-entropy code is stored, and a new code replaces any earlier one for the user.
 * Consuming deletes the code and binds `telegram_user_id` and `telegram_chat` in one transaction, only for a
 * private chat whose sender and chat identifiers are equal. A user who is already bound, or a Telegram
 * account that is bound to another user, is never rebound; the code is still spent so it cannot be replayed.
 * That includes the loser of a race for the same Telegram account: the bind runs under a savepoint, so the
 * unique violation undoes only the bind while the code deletion still commits. Expiry is judged by the
 * database clock. The legacy chat column alone never authorizes anything.
 */
export function createBindingService(pool: PgPool): TelegramBindingService {
  return {
    async issueCode(userId) {
      if (typeof userId !== "string" || userId === "") throw new TelegramApprovalError("invalid_request");
      const code = randomBytes(32).toString("base64url");
      const r = await pool.query<{ expires_ms: string }>(
        `INSERT INTO telegram_binding_codes (code_hash, user_id, created_at, expires_at)
         SELECT $2, u.user_id, t.n, t.n + interval '10 minutes'
         FROM users u, (SELECT clock_timestamp() AS n) t
         WHERE u.user_id = $1 AND u.telegram_user_id IS NULL
         ON CONFLICT (user_id) DO UPDATE
           SET code_hash = EXCLUDED.code_hash, created_at = EXCLUDED.created_at, expires_at = EXCLUDED.expires_at
         RETURNING (extract(epoch FROM expires_at) * 1000)::bigint AS expires_ms`,
        [userId, hashCode(code)],
      );
      const row = r.rows[0];
      if (row === undefined) throw new TelegramApprovalError("binding_unavailable");
      return { code, expiresAt: Number(row.expires_ms) };
    },

    async consume(code, sender) {
      if (typeof code !== "string" || !BINDING_CODE.test(code)) return "invalid";
      if (
        sender.chatType !== "private" ||
        !TELEGRAM_ID.test(sender.userId) ||
        sender.userId !== sender.chatId
      ) {
        return "invalid";
      }
      const client = await pool.connect();
      try {
        await client.query("BEGIN");
        const spent = await client.query<{ user_id: string }>(
          "DELETE FROM telegram_binding_codes WHERE code_hash = $1 AND expires_at > clock_timestamp() RETURNING user_id",
          [hashCode(code)],
        );
        const userId = spent.rows[0]?.user_id;
        if (userId === undefined) {
          await client.query("ROLLBACK");
          return "invalid";
        }
        // A concurrent bind of the same Telegram account makes this statement wait for the other transaction
        // and then fail with a unique violation. Undo only the bind, so the code stays spent either way.
        await client.query("SAVEPOINT bind");
        let outcome: "bound" | "invalid";
        try {
          const bound = await client.query(
            `UPDATE users SET telegram_user_id = $2, telegram_chat = $2
             WHERE user_id = $1 AND telegram_user_id IS NULL
               AND NOT EXISTS (SELECT 1 FROM users o WHERE o.telegram_user_id = $2)`,
            [userId, sender.userId],
          );
          outcome = bound.rowCount === 1 ? "bound" : "invalid";
        } catch (error) {
          if (!isUniqueViolation(error)) throw error;
          await client.query("ROLLBACK TO SAVEPOINT bind");
          outcome = "invalid";
        }
        await client.query("COMMIT");
        return outcome;
      } catch (error) {
        try {
          await client.query("ROLLBACK");
        } catch {
          // The connection is already unusable; releasing it below discards it.
        }
        throw error;
      } finally {
        client.release();
      }
    },
  };
}
