import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import pg from "pg";
import { afterAll, beforeAll } from "vitest";

export const bin = process.env.MAILBRIDGE_TEST_PG_BIN;

/** Each suite owns its cluster. No TCP, inherited database configuration or shared test data. */
export function privatePostgres(through005 = false) {
  let dir: string;
  let pool: pg.Pool;
  let running = false;
  function run(exe: string, ...args: string[]) {
    execFileSync(join(bin!, exe), args, { env: { PATH: "/usr/bin:/bin", LC_ALL: "C" }, stdio: "pipe" });
  }
  beforeAll(async () => {
    dir = mkdtempSync("/tmp/mailbridge-pg-");
    run("initdb", "-D", dir, "-U", "test", "--auth-local=trust", "--auth-host=reject", "--encoding=UTF8", "--no-sync");
    run("pg_ctl", "-D", dir, "-l", join(dir, "server.log"), "-o", `-k ${dir} -c listen_addresses=''`, "-w", "start");
    running = true;
    run("psql", "-X", "-h", dir, "-d", "postgres", "-U", "test", "-f", "test/approval-migration.sql");
    pool = new pg.Pool({ host: dir, database: "postgres", user: "test", port: 5432, ssl: false });
    for (const migration of ["001_init", "002_approvals", "003_telegram_prompt_claims", "004_telegram_recovery", "005_imap"]) {
      await pool.query(readFileSync("src/db/migrations/" + migration + ".sql", "utf8"));
      await pool.query("INSERT INTO schema_migrations(name) VALUES ($1)", [migration + ".sql"]);
    }
    if (!through005) {
      for (const name of ["006_identities","007_quotas","008_mail"])
        await pool.query(readFileSync("src/db/migrations/"+name+".sql", "utf8"));
    }
  }, 30000);
  afterAll(async () => {
    await pool?.end();
    if (running) run("pg_ctl", "-D", dir, "-m", "fast", "-w", "stop");
    if (dir) rmSync(dir, { recursive: true });
  });
  return () => pool;
}
