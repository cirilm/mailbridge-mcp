import type pg from "pg";

/** The pool operations this module uses. A `pg.Pool` in production, a synthetic fake in tests. */
export type PgPool = Pick<pg.Pool, "query" | "connect">;
