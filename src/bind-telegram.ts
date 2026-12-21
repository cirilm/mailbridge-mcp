/** Local operator only. Never return binding material through the server, logs or redirected output. */
import { fstatSync } from "node:fs";
import { isatty } from "node:tty";
import pg from "pg";
import { createBindingService } from "./telegram/binding.js";

async function main(): Promise<void> {
  const userId = process.argv[2];
  const connectionString = process.env.DATABASE_URL;
  if (process.argv.length !== 3 || !userId?.trim() || !connectionString || !isatty(0) || !isatty(1) ||
      fstatSync(0).rdev !== fstatSync(1).rdev) {
    process.stderr.write("Usage: node dist/bind-telegram.js <user_id> with DATABASE_URL in a private terminal\n");
    process.exitCode = 2;
    return;
  }
  const pool = new pg.Pool({ connectionString, max: 1, keepAlive: true, connectionTimeoutMillis: 5000 });
  pool.on("error", () => { process.exitCode = 1; });
  try {
    const { code } = await createBindingService(pool).issueCode(userId);
    process.stdout.write(`Send this command to your verified bot in a private chat within ten minutes.\n/start ${code}\n`);
  } finally {
    await pool.end();
  }
}

main().catch(() => {
  process.stderr.write("Could not issue a Telegram binding code. Check the user, binding and database.\n");
  process.exitCode = 1;
});
