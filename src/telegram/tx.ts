import type pg from "pg";
import { TelegramApprovalError, bounded } from "./errors.js";
import type { PgPool } from "./pg.js";

/** A pooled connection checked out for one short transaction. */
export type Db = pg.PoolClient;

/** Sets the server-side bounds of one transaction. Both lapse with the transaction (`is_local`). */
export const SET_TIMEOUTS = "SELECT set_config('lock_timeout', $1, true), set_config('statement_timeout', $1, true)";

/** Lock and statement timeouts surface as the fixed `timeout`; every other failure is passed on unchanged. */
export function failure(error: unknown): unknown {
  const code = typeof error === "object" && error !== null ? (error as { code?: unknown }).code : undefined;
  return code === "55P03" || code === "57014" ? new TelegramApprovalError("timeout") : error;
}

/** A pooled connection, waiting at most `ms`. A connection that arrives after that is released again. */
export async function connect(pool: PgPool, ms: number): Promise<Db> {
  const pending = pool.connect();
  try {
    return await bounded(pending, ms);
  } catch (error) {
    pending.then((late) => late.release(), () => undefined);
    throw failure(error);
  }
}
