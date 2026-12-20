import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { pino } from "pino";
import { loadConfig } from "./config.js";
import { decryptCredentials, parseMasterKey } from "./crypto/credentials.js";
import { Store } from "./db/store.js";
import { registerTools, type ToolContext } from "./tools/index.js";
import type { AdapterCredentials } from "./adapters/types.js";

const config = loadConfig();
const log = pino({
  level: config.LOG_LEVEL,
  redact: ["req.headers.authorization", "*.accessToken", "*.imapPassword", "*.bodyText", "*.bodyHtml"],
});
const masterKey = parseMasterKey(config.MASTER_KEY);
const store = Store.connect(config.DATABASE_URL);

function contextFor(userId: string): ToolContext {
  return {
    userId,
    listAccounts: () => store.listAccounts(userId),
    getAccount: (id) => store.getAccount(userId, id),
    credentialsFor: async (account) => {
      const blob = await store.getEncryptedCredentials(userId, account.accountId);
      if (!blob) throw new Error("Credentials missing");
      // TODO(P0): for OAuth accounts, exchange the refresh token for an access token under a Redis lock.
      return decryptCredentials<AdapterCredentials>(masterKey, account.accountId, blob);
    },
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
  // TODO(P0): /oauth/m365/*, /oauth/gmail/* onboarding routes
  res.writeHead(404).end();
});

http.listen(config.PORT, () => log.info({ port: config.PORT }, "mailbridge-mcp listening"));
