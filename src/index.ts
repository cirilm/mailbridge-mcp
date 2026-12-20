/**
 * Process entry point: reads the environment, connects PostgreSQL and Redis, starts listening.
 * Everything testable lives in `app.ts`; nothing imports this file.
 *
 * Start-up failures print a fixed line, plus the message of a `ConfigError` (which names settings, never values).
 * No error object is ever logged, because connection errors can carry connection strings.
 */
import { Redis } from "ioredis";
import { pino } from "pino";
import { createMailbridgeApp } from "./app.js";
import { ConfigError, loadConfig } from "./config.js";
import { parseMasterKey } from "./crypto/credentials.js";
import { Store } from "./db/store.js";
import { redisLike } from "./oauth/redis.js";

function main(): void {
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
  const store = Store.connect(config.DATABASE_URL);
  const redis = new Redis(config.REDIS_URL, { maxRetriesPerRequest: 2 });
  // Connection errors can carry the connection string, so only a fixed line is logged.
  redis.on("error", () => log.warn("redis connection error"));

  const app = createMailbridgeApp({ config, store, redis: redisLike(redis), masterKey, log });
  // For example a port that is already in use. Fixed line only: no error object is printed.
  app.server.on("error", () => {
    console.error("mailbridge-mcp failed to start: the HTTP server could not listen on PORT");
    process.exit(1);
  });
  app.server.listen(config.PORT, () =>
    log.info({ port: config.PORT, attachmentLinks: app.attachmentLinks }, "mailbridge-mcp listening"),
  );
}

try {
  main();
} catch (err) {
  const reason = err instanceof ConfigError ? err.message : "see the settings documented in README.md";
  console.error(`mailbridge-mcp failed to start: ${reason}`);
  process.exit(1);
}
