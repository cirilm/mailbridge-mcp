/**
 * Process entry point: reads the environment, connects PostgreSQL and Redis, starts listening.
 * Everything testable lives in `app.ts`; nothing imports this file.
 *
 * Start-up failures print a fixed line, plus the message of a `ConfigError` (which names settings, never values).
 * No error object is ever logged, because connection errors can carry connection strings.
 */
import { startOcr } from "./attachments/ocr-startup.js";
import { Redis } from "ioredis";
import { pino } from "pino";
import pg from "pg";
import { createRuntimeApp } from "./runtime.js";
import { ConfigError, loadConfig } from "./config.js";
import { parseMasterKey } from "./crypto/credentials.js";
import { redisLike } from "./oauth/redis.js";

async function main() {
  const config = loadConfig();
  const log = pino({
    level: config.LOG_LEVEL,
    redact: [
      "req.headers.authorization",
      "req.headers.cookie",
      "*.accessToken",
      "*.refreshToken",
      "*.imapPassword",
      "*.bodyText",
      "*.bodyHtml",
    ],
  });
  let masterKey: Buffer;
  try {
    masterKey = parseMasterKey(config.MASTER_KEY);
  } catch {
    throw new ConfigError("MASTER_KEY must decode to exactly 32 bytes");
  }
  const ocr = config.ocr && await startOcr(config.ocr, message => log.warn(message));
  const pool = new pg.Pool({ connectionString: config.DATABASE_URL, max: 10, keepAlive: true });
  pool.on("error", () => log.warn("postgres connection error"));
  const redis = new Redis(config.REDIS_URL, { maxRetriesPerRequest: 2 });
  // Connection errors can carry the connection string, so only a fixed line is logged.
  redis.on("error", () => log.warn("redis connection error"));

  const app = createRuntimeApp({ config, ocr, pool, redis: redisLike(redis), masterKey, log });
  // For example a port that is already in use. Fixed line only: no error object is printed.
  app.server.on("error", () => {
    console.error("mailbridge-mcp failed to start: the HTTP server could not listen on PORT");
    process.exit(1);
  });
  if (app.stopNotifications) {
    const shutdown = async () => {
      const closed = new Promise<void>(resolve => app.server.close(() => resolve()));
      await Promise.all([closed, app.stopNotifications!()]);
      await pool.end();
      redis.disconnect();
    };
    let closing = false;
    const stop = () => {
      if (closing) return;
      closing = true;
      void shutdown().catch(() => { log.error("shutdown failed"); process.exit(1); });
    };
    process.on("SIGTERM", stop);
    process.on("SIGINT", stop);
  }
  app.server.listen(config.PORT, () =>
    log.info({ port: config.PORT, attachmentLinks: app.attachmentLinks }, "mailbridge-mcp listening"),
  );
}

try {
  await main();
} catch (err) {
  const reason = err instanceof ConfigError ? err.message : "see the settings documented in README.md";
  console.error(`mailbridge-mcp failed to start: ${reason}`);
  process.exit(1);
}
