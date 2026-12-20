import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { Redis } from "ioredis";
import { pino } from "pino";
import { loadConfig } from "./config.js";
import { parseMasterKey } from "./crypto/credentials.js";
import { Store } from "./db/store.js";
import { createOAuthService } from "./oauth/service.js";
import { redisLike } from "./oauth/redis.js";
import { registerTools, type ToolContext } from "./tools/index.js";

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
const masterKey = parseMasterKey(config.MASTER_KEY);
const store = Store.connect(config.DATABASE_URL);
const redis = new Redis(config.REDIS_URL, { maxRetriesPerRequest: 2 });
// Connection errors can carry the connection string, so only a fixed line is logged.
redis.on("error", () => log.warn("redis connection error"));
const oauth = createOAuthService({ config, store, redis: redisLike(redis), masterKey, log });

function contextFor(userId: string): ToolContext {
  return {
    userId,
    listAccounts: () => store.listAccounts(userId),
    getAccount: (id) => store.getAccount(userId, id),
    // Onboarded OAuth accounts get a refreshed access token (Redis lock + compare-and-swap);
    // access-token-only and IMAP records are returned as stored.
    credentialsFor: (account) => oauth.credentials.credentialsFor(userId, account),
    audit: (e) => store.audit({ userId, ...e }),
  };
}

async function readJson(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > 10 * 1024 * 1024) throw new Error("Request too large");
    chunks.push(chunk as Buffer);
  }
  return chunks.length ? JSON.parse(Buffer.concat(chunks).toString("utf8")) : undefined;
}

async function handleMcp(req: IncomingMessage, res: ServerResponse) {
  // TODO(P3): replace static bearer tokens with OAuth 2.1 (MCP authorization spec).
  const auth = req.headers.authorization ?? "";
  const bearer = auth.startsWith("Bearer ") ? auth.slice(7) : "";
  const userId = bearer ? await store.userForToken(bearer) : null;
  if (!userId) {
    res.writeHead(401, { "WWW-Authenticate": "Bearer" }).end();
    return;
  }

  const server = new McpServer({ name: "mailbridge-mcp", version: "0.1.0" });
  registerTools(server, contextFor(userId));
  const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined }); // stateless
  res.on("close", () => {
    void transport.close();
    void server.close();
  });
  await server.connect(transport);
  await transport.handleRequest(req, res, req.method === "POST" ? await readJson(req) : undefined);
}

const http = createServer((req, res) => {
  const url = new URL(req.url ?? "/", config.PUBLIC_URL);
  if (url.pathname === "/healthz") {
    res.writeHead(200, { "content-type": "text/plain" }).end("ok");
    return;
  }
  if (url.pathname === "/mcp") {
    handleMcp(req, res).catch((err: unknown) => {
      log.error({ err }, "mcp request failed");
      if (!res.headersSent) res.writeHead(500).end();
    });
    return;
  }
  if (url.pathname.startsWith("/oauth/")) {
    oauth
      .handle(req, res)
      .then((handled) => {
        if (!handled && !res.headersSent) res.writeHead(404).end();
      })
      .catch(() => {
        if (!res.headersSent) res.writeHead(500).end();
      });
    return;
  }
  res.writeHead(404).end();
});

http.listen(config.PORT, () => log.info({ port: config.PORT }, "mailbridge-mcp listening"));
