import { parseArgs } from "node:util";
import { fstatSync } from "node:fs";
import pg from "pg";
import { parseMasterKey } from "./crypto/credentials.js";
import { provisionImap } from "./db/provision.js";

async function main() {
  const string = { type: "string" } as const;
  const flag = { type: "boolean" } as const;
  const { values: v } = parseArgs({ options: {
    user: string, address: string, host: string, username: string, override: flag, smtp: string,
    drafts: string, sent: string, append: flag, organize: flag, draft: flag, send: flag, confirm: flag,
  } });
  const { DATABASE_URL, MASTER_KEY, IMAP_ENABLED } = process.env;
  if (!DATABASE_URL || !MASTER_KEY || IMAP_ENABLED !== "true" || !v.user || !v.address || !v.host ||
      process.stdin.isTTY || !fstatSync(0).isFIFO()) throw new Error();
  const key = parseMasterKey(MASTER_KEY);
  let input = "";
  for await (const chunk of process.stdin.setEncoding("utf8")) {
    input += chunk;
    if (input.length > 8194) throw new Error();
  }
  const pool = new pg.Pool({ connectionString: DATABASE_URL, max: 1 });
  pool.on("error", () => {});
  try {
    await provisionImap(pool, key, { ...v, user: v.user, address: v.address, host: v.host }, input.replace(/\r?\n$/, ""));
    console.log("IMAP account created");
  } finally {
    await pool.end();
  }
}

main().catch(() => {
  console.error("IMAP provisioning failed. Check settings, account eligibility and piped password input.");
  process.exitCode = 1;
});
