/**
 * Integration tests through the real server wiring (`createMailbridgeApp`): a real loopback HTTP server, the real
 * OAuth routes, token refresh, tool layer and Gmail / Graph adapters, driven by a real MCP client over streamable
 * HTTP. Only the collaborators are synthetic: an in-memory Redis, an in-memory PostgreSQL, one fake `fetch` that
 * plays Google and Microsoft, and a fake S3 transport. The only sockets opened are loopback ones; no real
 * credential, mailbox, bucket or provider is involved.
 */
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createMailbridgeApp, type AppDeps } from "../src/app.js";
import { createS3AttachmentStorage, type S3AttachmentStorageConfig } from "../src/attachments/s3.js";
import type { AttachmentStorage } from "../src/attachments/storage.js";
import { ConfigError, loadConfig, type S3LinkSettings } from "../src/config.js";
import { decryptCredentials, encryptCredentials } from "../src/crypto/credentials.js";
import type { OAuthSecret } from "../src/oauth/types.js";
import {
  CLIENTS,
  FakePg,
  FakeRedis,
  GOOGLE_TOKEN,
  GRAPH_ID,
  MASTER_KEY,
  MS_TOKEN,
  ORIGIN,
  TENANT,
  begin,
  callbackPath,
  jsonResponse,
  network,
  providerHandler,
  type Req,
  type Server_,
} from "./oauth-fakes.js";

const BEARER = "synthetic-mcp-bearer-user-1";
const OTHER_BEARER = "synthetic-mcp-bearer-user-2";
const GMAIL_ID = "18f0a1b2c3d4e5f6";
const ATT_ID = "ATT1";
const ATT_BYTES = Buffer.from("synthetic attachment text\n", "utf8");
const GMAIL = "https://gmail.googleapis.com";
const GRAPH = "https://graph.microsoft.com";
const SCOPES = "openid https://www.googleapis.com/auth/gmail.readonly";

type Json = Record<string, unknown>;

// ---------------------------------------------------------------------------
// Fake S3: a transport for the real S3 client, so nothing is sent anywhere
// ---------------------------------------------------------------------------

interface CapturedS3 {
  method: string;
  hostname: string;
  path: string;
  headers: Record<string, string>;
  body: unknown;
}

function fakeS3(captured: CapturedS3[]): S3AttachmentStorageConfig["requestHandler"] {
  const handler = {
    metadata: { handlerProtocol: "http/1.1" },
    async handle(request: CapturedS3, options?: { abortSignal?: AbortSignal }) {
      if (options?.abortSignal?.aborted === true) throw Object.assign(new Error("aborted"), { name: "AbortError" });
      captured.push({ method: request.method, hostname: request.hostname, path: request.path, headers: { ...request.headers }, body: request.body });
      return { response: { statusCode: 200, headers: {}, body: undefined } };
    },
    updateHttpClientConfig(): void {},
    httpHandlerConfigs(): Record<string, never> {
      return {};
    },
    destroy(): void {},
  };
  return handler as unknown as S3AttachmentStorageConfig["requestHandler"];
}

// ---------------------------------------------------------------------------
// Synthetic providers
// ---------------------------------------------------------------------------

const header = (name: string, value: string) => ({ name, value });

function gmailMessage(format: string | null): Json {
  const base = {
    id: GMAIL_ID,
    threadId: "t1",
    labelIds: ["INBOX"],
    snippet: "A snippet",
    internalDate: String(Date.parse("2026-03-05T10:00:00.000Z")),
  };
  const headers = [header("From", "Alice <alice@example.test>"), header("To", "bob@example.test"), header("Subject", "Quarterly report")];
  if (format !== "full") return { ...base, payload: { mimeType: "multipart/mixed", headers } };
  return {
    ...base,
    payload: {
      mimeType: "multipart/mixed",
      headers,
      parts: [
        {
          mimeType: "text/plain",
          filename: "",
          headers: [header("Content-Type", "text/plain; charset=UTF-8")],
          body: { size: 5, data: Buffer.from("Hello").toString("base64url") },
        },
        {
          mimeType: "text/plain",
          filename: "notes.txt",
          headers: [header("Content-Type", "text/plain"), header("Content-Disposition", 'attachment; filename="notes.txt"')],
          body: { attachmentId: ATT_ID, size: ATT_BYTES.length },
        },
      ],
    },
  };
}

function graphMessage(): Json {
  return {
    id: "AAMkMessage1=",
    conversationId: "AAQkConversation=",
    parentFolderId: "AAMkFolder=",
    from: { emailAddress: { name: "Alex", address: "alex@corp.example.test" } },
    toRecipients: [{ emailAddress: { address: "bob@corp.example.test" } }],
    receivedDateTime: "2026-03-05T10:00:00Z",
    sentDateTime: "2026-03-05T10:00:00Z",
    subject: "Graph subject",
    bodyPreview: "Preview",
    hasAttachments: false,
    isRead: false,
  };
}

interface Behaviour {
  /** What the Google token endpoint answers to `grant_type=refresh_token`. */
  googleRefresh: "ok" | "invalid_grant";
}

function providers(behaviour: Behaviour) {
  const refreshScope = SCOPES;
  return providerHandler({
    // The first access token lives 60 seconds, which is inside the refresh margin: the first use must refresh.
    [GOOGLE_TOKEN]: (req: Req) => {
      if (req.form?.grant_type === "refresh_token") {
        return behaviour.googleRefresh === "invalid_grant"
          ? jsonResponse({ error: "invalid_grant", error_description: "SECRET-PROVIDER-TEXT" }, 400)
          : jsonResponse({ access_token: "g-access-2", expires_in: 3600, token_type: "Bearer", scope: refreshScope });
      }
      return jsonResponse({ access_token: "g-access-1", refresh_token: "g-refresh-1", expires_in: 60, token_type: "Bearer", scope: SCOPES });
    },
    [MS_TOKEN]: (req: Req) =>
      req.form?.grant_type === "refresh_token"
        ? jsonResponse({ access_token: "m-access-2", refresh_token: "m-refresh-2", expires_in: 3600, token_type: "Bearer", scope: "Mail.Read User.Read" })
        : jsonResponse({ access_token: "m-access-1", refresh_token: "m-refresh-1", expires_in: 60, token_type: "Bearer", scope: "Mail.Read User.Read profile openid email" }),
    [`${GMAIL}/gmail/v1/users/me/messages`]: (req: Req) => {
      const url = new URL(req.url);
      const path = url.pathname.replace("/gmail/v1/users/me", "");
      if (path === "/messages") return jsonResponse({ messages: [{ id: GMAIL_ID, threadId: "t1" }] });
      if (path === `/messages/${GMAIL_ID}`) return jsonResponse(gmailMessage(url.searchParams.get("format")));
      if (path === `/messages/${GMAIL_ID}/attachments/${ATT_ID}`) {
        return jsonResponse({ size: ATT_BYTES.length, data: ATT_BYTES.toString("base64url") });
      }
      return new Response("unexpected", { status: 500 });
    },
    [`${GRAPH}/v1.0/me/messages`]: () => jsonResponse({ value: [graphMessage()] }),
  });
}

// ---------------------------------------------------------------------------
// Running application
// ---------------------------------------------------------------------------

const cleanups: (() => Promise<void>)[] = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  vi.restoreAllMocks();
});

const ENABLED = {
  ATTACHMENT_LINKS_ENABLED: "true",
  S3_ENDPOINT: "https://s3.eu-central-1.amazonaws.com",
  S3_BUCKET: "synthetic-bucket",
  S3_REGION: "eu-central-1",
  S3_ACCESS_KEY: "SYNTHETICKEYID",
  S3_SECRET_KEY: "synthetic-secret-key-value",
};

/** What an older compose or env file set. It must never be enough to turn link mode on. */
const LEFTOVER = {
  S3_ENDPOINT: "http://minio:9000",
  S3_BUCKET: "mailbridge-attachments",
  S3_ACCESS_KEY: "mailbridge",
  S3_SECRET_KEY: "mailbridge-dev-secret",
};

interface StartOptions {
  env?: Record<string, string>;
  behaviour?: Partial<Behaviour>;
  /** Wraps the real S3 factory around the fake transport (default) or replaces it. */
  createStorage?: AppDeps["createStorage"];
}

async function start(options: StartOptions = {}) {
  const pg = new FakePg();
  pg.addUser("user-1");
  pg.addUser("user-2");
  pg.addToken(BEARER, "user-1");
  pg.addToken(OTHER_BEARER, "user-2");
  const redis = new FakeRedis();
  const behaviour: Behaviour = { googleRefresh: "ok", ...options.behaviour };
  const net = network(providers(behaviour));
  const s3: CapturedS3[] = [];
  const logs: { level: string; fields: Record<string, unknown>; msg: string }[] = [];
  const storageSettings: S3LinkSettings[] = [];

  const config = loadConfig({
    PUBLIC_URL: ORIGIN,
    MASTER_KEY: MASTER_KEY.toString("base64"),
    DATABASE_URL: "postgres://synthetic:synthetic@db.example.test/synthetic",
    REDIS_URL: "redis://redis.example.test",
    GOOGLE_CLIENT_ID: CLIENTS.gmail.clientId,
    GOOGLE_CLIENT_SECRET: CLIENTS.gmail.clientSecret,
    M365_CLIENT_ID: CLIENTS.m365.clientId,
    M365_CLIENT_SECRET: CLIENTS.m365.clientSecret,
    ...options.env,
  });
  const createStorage =
    options.createStorage ??
    ((settings: S3LinkSettings): AttachmentStorage => {
      storageSettings.push(settings);
      return createS3AttachmentStorage({
        bucket: settings.bucket,
        region: settings.region,
        endpoint: settings.endpoint,
        accessKeyId: settings.accessKeyId,
        secretAccessKey: settings.secretAccessKey,
        forcePathStyle: settings.forcePathStyle,
        requestHandler: fakeS3(s3),
      });
    });
  const createStorageSpy = vi.fn(createStorage);

  const app = createMailbridgeApp({
    config,
    store: pg.store(),
    redis,
    masterKey: MASTER_KEY,
    log: { warn: (fields, msg) => logs.push({ level: "warn", fields, msg }), error: (fields, msg) => logs.push({ level: "error", fields, msg }) },
    fetchImpl: net.fetchImpl,
    createStorage: createStorageSpy,
  });
  expect(app.server.listening).toBe(false);
  await new Promise<void>((resolve) => app.server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`;
  const server: Server = app.server;
  cleanups.push(
    () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  );

  /** The browser side of onboarding, against the real routes. */
  const browser: Server_ = {
    base,
    close: async () => undefined,
    call: (path: string, init: RequestInit = {}) => fetch(base + path, { redirect: "manual", ...init }),
  };

  async function connectMailbox(provider: "gmail" | "m365") {
    const b = await begin(browser, provider, { bearer: BEARER });
    const res = await browser.call(callbackPath(provider, b), { headers: { cookie: b.cookie } });
    return { begun: b, res, html: await res.text() };
  }

  async function mcp(bearer = BEARER) {
    const transport = new StreamableHTTPClientTransport(new URL(`${base}/mcp`), { requestInit: { headers: { authorization: `Bearer ${bearer}` } } });
    const client = new Client({ name: "wiring-test", version: "0.0.0" });
    await client.connect(transport);
    cleanups.push(() => client.close());
    async function call(name: string, args: Json = {}) {
      const result = await client.callTool({ name, arguments: args });
      const content = Array.isArray(result.content) ? result.content : [];
      const first: unknown = content[0];
      const text = typeof first === "object" && first !== null && "text" in first && typeof first.text === "string" ? first.text : "";
      return { isError: result.isError === true, text, data: JSON.parse(text) as Json };
    }
    return { client, call };
  }

  // Mail reads only: the identity lookups during onboarding (`/profile`, `/me?...`) are not counted.
  const mailboxRequests = () =>
    net.requests.filter((r) => r.url.startsWith(`${GMAIL}/gmail/v1/users/me/messages`) || r.url.startsWith(`${GRAPH}/v1.0/me/messages`));
  const tokenRequests = () => net.requests.filter((r) => r.url === GOOGLE_TOKEN || r.url === MS_TOKEN);

  return { app, pg, redis, net, s3, logs, base, browser, behaviour, createStorage: createStorageSpy, storageSettings, connectMailbox, mcp, mailboxRequests, tokenRequests };
}

type Running = Awaited<ReturnType<typeof start>>;

function secretOf(run: Running, accountId: string): OAuthSecret {
  return decryptCredentials<OAuthSecret>(MASTER_KEY, accountId, run.pg.row(accountId)?.credentials ?? "");
}

function onlyAccountId(run: Running): string {
  expect(run.pg.accounts).toHaveLength(1);
  return run.pg.accounts[0]?.account_id ?? "";
}

// ---------------------------------------------------------------------------
// Onboarding, refresh and a real tool call
// ---------------------------------------------------------------------------

describe("Gmail: start, launch, callback, refresh, tool call", () => {
  it("onboards through the real routes, refreshes on first use and reads mail with the refreshed token", async () => {
    const run = await start();

    const { begun, res, html } = await run.connectMailbox("gmail");
    // The launch URL stayed on this server and the provider redirect asks for read-only access only.
    expect(new URL(begun.launchUrl).origin).toBe(ORIGIN);
    expect(begun.location.origin + begun.location.pathname).toBe("https://accounts.google.com/o/oauth2/v2/auth");
    expect(begun.location.searchParams.get("scope")).toContain("gmail.readonly");
    expect(begun.location.searchParams.get("scope")).not.toMatch(/gmail\.(modify|send|compose)|mail\.google\.com|Mail\.ReadWrite|Mail\.Send/);
    expect(begun.location.searchParams.get("redirect_uri")).toBe(`${ORIGIN}/oauth/gmail/callback`);
    expect(begun.location.searchParams.get("code_challenge_method")).toBe("S256");
    expect(res.status).toBe(200);
    expect(html).toContain("Mailbox connected");

    const accountId = onlyAccountId(run);
    expect(run.pg.row(accountId)).toMatchObject({ user_id: "user-1", provider: "gmail", mailbox_type: "own", send_policy: "draft_only", status: "ok", is_default: true });
    expect(secretOf(run, accountId)).toMatchObject({ kind: "oauth2", provider: "gmail", accessToken: "g-access-1", refreshToken: "g-refresh-1" });
    expect(run.tokenRequests()).toHaveLength(1);

    const { call } = await run.mcp();
    const accounts = await call("list_accounts");
    expect(accounts.data).toEqual([expect.objectContaining({ account_id: accountId, provider: "gmail", address: "alice@example.test", status: "ok", send_policy: "draft_only" })]);

    const search = await call("search_messages", { query: "report" });
    expect(search.isError).toBe(false);
    expect((search.data.messages as Json[]).map((m) => m.message_id)).toEqual([`${accountId}:${GMAIL_ID}`]);

    // The first token was inside the refresh margin: one refresh, persisted, and only the new token reached Gmail.
    const refreshes = run.tokenRequests().filter((r) => r.form?.grant_type === "refresh_token");
    expect(refreshes).toHaveLength(1);
    expect(secretOf(run, accountId)).toMatchObject({ accessToken: "g-access-2", refreshToken: "g-refresh-1" });
    const gmail = run.mailboxRequests();
    expect(gmail.length).toBeGreaterThan(0);
    for (const r of gmail) {
      expect(r.method).toBe("GET");
      expect(r.headers.authorization).toBe("Bearer g-access-2");
    }
    expect(run.redis.keys("mailbridge:oauth:refresh:")).toEqual([]);
    expect(run.pg.audits.map((a) => a[2])).toContain("search_messages");
    expect(JSON.stringify(run.logs)).not.toMatch(/g-access|g-refresh|SECRET/);
  });

  it("refreshes once for concurrent tool calls and then serves the stored token", async () => {
    const run = await start();
    await run.connectMailbox("gmail");
    const { call } = await run.mcp();
    const results = await Promise.all([call("search_messages", {}), call("search_messages", {}), call("search_messages", {})]);
    for (const r of results) expect(r.isError).toBe(false);
    expect(run.tokenRequests().filter((r) => r.form?.grant_type === "refresh_token")).toHaveLength(1);
    await call("search_messages", {});
    expect(run.tokenRequests().filter((r) => r.form?.grant_type === "refresh_token")).toHaveLength(1);
  });

  it("serves legacy access-token-only accounts exactly as before, without any OAuth call", async () => {
    const run = await start();
    run.pg.seed({ account_id: "legacy-1", user_id: "user-1", provider: "gmail", address: "legacy@example.test", credentials: encryptCredentials(MASTER_KEY, "legacy-1", { accessToken: "legacy-token" }), is_default: true, auth_type: "access_token" });
    const { call } = await run.mcp();
    const search = await call("search_messages", {});
    expect(search.isError).toBe(false);
    expect(run.mailboxRequests().every((r) => r.headers.authorization === "Bearer legacy-token")).toBe(true);
    expect(run.tokenRequests()).toEqual([]);
    expect(run.redis.keys()).toEqual([]);
  });
});

describe("Microsoft 365: start, launch, callback, refresh, tool call", () => {
  it("onboards with a tenant GUID, refreshes and reads through Graph", async () => {
    const run = await start();
    const { begun, res } = await run.connectMailbox("m365");
    expect(begun.location.hostname).toBe("login.microsoftonline.com");
    expect(begun.location.pathname).toBe(`/${TENANT}/oauth2/v2.0/authorize`);
    expect(begun.location.searchParams.get("scope")).toContain("Mail.Read");
    expect(begun.location.searchParams.get("scope")).not.toMatch(/ReadWrite|Mail\.Send/);
    expect(res.status).toBe(200);

    const accountId = onlyAccountId(run);
    expect(run.pg.row(accountId)).toMatchObject({ provider: "m365", mailbox_type: "own", status: "ok" });
    expect(secretOf(run, accountId)).toMatchObject({ provider: "m365", tenant: TENANT, subject: `${TENANT}:${GRAPH_ID}` });

    const { call } = await run.mcp();
    const search = await call("search_messages", {});
    expect(search.isError).toBe(false);
    expect((search.data.messages as Json[])[0]).toMatchObject({ subject: "Graph subject" });
    const graph = run.mailboxRequests();
    expect(graph.length).toBeGreaterThan(0);
    expect(graph.every((r) => r.headers.authorization === "Bearer m-access-2")).toBe(true);
    expect(run.tokenRequests().filter((r) => r.url === MS_TOKEN && r.form?.grant_type === "refresh_token")).toHaveLength(1);
  });

  it("refuses a tenant that is not a GUID", async () => {
    const run = await start();
    const res = await run.browser.call("/oauth/m365/start", {
      method: "POST",
      headers: { authorization: `Bearer ${BEARER}`, "content-type": "application/json" },
      body: JSON.stringify({ tenant: "common" }),
    });
    expect(res.status).toBe(400);
    expect(run.redis.keys()).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// Authentication
// ---------------------------------------------------------------------------

describe("authentication", () => {
  it("rejects OAuth start and MCP calls without a valid bearer, and starts nothing", async () => {
    const run = await start();
    for (const authorization of [undefined, "Bearer wrong", "Basic abc", `bearer ${BEARER}`]) {
      const headers: Record<string, string> = { "content-type": "application/json" };
      if (authorization !== undefined) headers.authorization = authorization;
      const start_ = await run.browser.call("/oauth/gmail/start", { method: "POST", headers });
      expect(start_.status).toBe(401);
      const mcp = await run.browser.call("/mcp", { method: "POST", headers: { ...headers, accept: "application/json, text/event-stream" }, body: "{}" });
      expect(mcp.status).toBe(401);
    }
    expect(run.redis.keys()).toEqual([]);
    expect(run.net.requests).toEqual([]);
  });

  it("keeps one user's mailbox invisible to another user", async () => {
    const run = await start();
    await run.connectMailbox("gmail");
    const accountId = onlyAccountId(run);
    const other = await run.mcp(OTHER_BEARER);
    expect((await other.call("list_accounts")).data).toEqual([]);
    const search = await other.call("search_messages", { account_id: accountId });
    expect(search).toMatchObject({ isError: true, data: { error: "not_found" } });
    expect(run.mailboxRequests()).toEqual([]);
  });

  it("answers health checks and unknown paths without touching any collaborator", async () => {
    const run = await start();
    expect((await run.browser.call("/healthz")).status).toBe(200);
    expect((await run.browser.call("/nothing")).status).toBe(404);
    expect((await run.browser.call("/oauth/gmail/unknown")).status).toBe(404);
    expect(run.net.requests).toEqual([]);
    expect(run.pg.statements).toEqual([]);
  });

  it("logs a fixed line, never the error, when a request fails inside the server", async () => {
    const run = await start();
    run.pg.failNext = /mcp_tokens/;
    const res = await run.browser.call("/mcp", { method: "POST", headers: { authorization: `Bearer ${BEARER}`, "content-type": "application/json", accept: "application/json, text/event-stream" }, body: "{}" });
    expect(res.status).toBe(500);
    expect(run.logs).toEqual([{ level: "error", fields: {}, msg: "mcp request failed" }]);
    expect(JSON.stringify(run.logs)).not.toContain("synthetic database failure");
  });
});

// ---------------------------------------------------------------------------
// Fail-closed: status, provider and ownership mismatches
// ---------------------------------------------------------------------------

describe("fail closed", () => {
  const live = (provider: "gmail" | "m365", over: Partial<OAuthSecret> = {}): OAuthSecret =>
    ({
      kind: "oauth2",
      provider,
      subject: provider === "gmail" ? "1234567890" : `${TENANT}:${GRAPH_ID}`,
      ...(provider === "m365" ? { tenant: TENANT } : {}),
      accessToken: "stored-access-token",
      refreshToken: "stored-refresh-token",
      expiresAt: Date.now() + 3_600_000,
      ...over,
    }) as OAuthSecret;

  it.each([
    ["a Gmail record on a Microsoft 365 account", "gmail", "m365"],
    ["a Microsoft 365 record on a Gmail account", "m365", "gmail"],
  ] as const)("refuses %s before any token is used, even when it is still valid", async (_name, recordProvider, rowProvider) => {
    const run = await start();
    run.pg.seed({ account_id: "acc-x", user_id: "user-1", provider: rowProvider, address: "x@example.test", credentials: encryptCredentials(MASTER_KEY, "acc-x", live(recordProvider)), is_default: true });
    const { call } = await run.mcp();
    const search = await call("search_messages", {});
    expect(search.isError).toBe(true);
    expect(search.text).not.toContain("stored-");
    expect(run.net.requests).toEqual([]);
    expect(run.redis.keys()).toEqual([]);
  });

  it("refuses an OAuth record on a shared mailbox row", async () => {
    const run = await start();
    run.pg.seed({ account_id: "acc-s", user_id: "user-1", provider: "m365", address: "shared@example.test", mailbox_type: "shared", credentials: encryptCredentials(MASTER_KEY, "acc-s", live("m365")), is_default: true });
    const { call } = await run.mcp();
    const search = await call("search_messages", {});
    expect(search.isError).toBe(true);
    expect(run.net.requests).toEqual([]);
  });

  it("answers auth_expired without any provider call while the account needs reauthorization", async () => {
    const run = await start();
    run.pg.seed({
      account_id: "acc-r",
      user_id: "user-1",
      provider: "gmail",
      address: "r@example.test",
      status: "reauth_required",
      credentials: encryptCredentials(MASTER_KEY, "acc-r", live("gmail", { expiresAt: Date.now() - 1000 })),
      is_default: true,
    });
    const { call } = await run.mcp();
    expect((await call("list_accounts")).data).toEqual([expect.objectContaining({ status: "reauth_required" })]);
    const search = await call("search_messages", {});
    expect(search).toMatchObject({ isError: true, data: { error: "auth_expired" } });
    expect(run.net.requests).toEqual([]);
  });

  it("marks the account on invalid_grant, hides provider text, and recovers after a reconnect", async () => {
    const run = await start({ behaviour: { googleRefresh: "invalid_grant" } });
    await run.connectMailbox("gmail");
    const accountId = onlyAccountId(run);
    const { call } = await run.mcp();

    const failed = await call("search_messages", {});
    expect(failed).toMatchObject({ isError: true, data: { error: "auth_expired" } });
    expect(failed.text).not.toContain("SECRET-PROVIDER-TEXT");
    expect(run.pg.row(accountId)?.status).toBe("reauth_required");
    expect(run.mailboxRequests()).toEqual([]);

    // Marked accounts are not tried again.
    const requestsBefore = run.net.requests.length;
    expect(await call("search_messages", {})).toMatchObject({ isError: true, data: { error: "auth_expired" } });
    expect(run.net.requests.length).toBe(requestsBefore);

    // Reconnecting the same mailbox keeps the account and clears the status.
    run.behaviour.googleRefresh = "ok";
    const again = await run.connectMailbox("gmail");
    expect(again.res.status).toBe(200);
    expect(run.pg.accounts).toHaveLength(1);
    expect(run.pg.row(accountId)).toMatchObject({ status: "ok" });
    const search = await call("search_messages", {});
    expect(search.isError).toBe(false);
    expect(secretOf(run, accountId).accessToken).toBe("g-access-2");
    expect(JSON.stringify(run.logs)).not.toContain("SECRET-PROVIDER-TEXT");
  });

  it("refuses to reconnect over an account of another provider", async () => {
    const run = await start();
    run.pg.seed({ account_id: "acc-m", user_id: "user-1", provider: "m365", address: "alice@example.test", credentials: encryptCredentials(MASTER_KEY, "acc-m", live("m365")), is_default: true });
    const before = run.pg.row("acc-m")?.credentials;
    const { res } = await run.connectMailbox("gmail");
    expect(res.status).toBe(409);
    expect(run.pg.row("acc-m")?.credentials).toBe(before);
  });
});

// ---------------------------------------------------------------------------
// Attachment links: closed by default, explicit opt-in
// ---------------------------------------------------------------------------

async function firstMessage(run: Running) {
  const { call, client } = await run.mcp();
  const search = await call("search_messages", {});
  const messageId = (search.data.messages as Json[])[0]?.message_id as string;
  return { call, client, messageId };
}

describe("attachment links are closed by default", () => {
  it.each([
    ["no S3 settings", {}],
    ["the leftover compose and env settings", LEFTOVER],
    ["the leftover settings and an explicit false", { ...LEFTOVER, ATTACHMENT_LINKS_ENABLED: "false" }],
    ["every setting except the flag", Object.fromEntries(Object.entries(ENABLED).filter(([k]) => k !== "ATTACHMENT_LINKS_ENABLED"))],
  ])("refuses link mode, builds no storage and fetches nothing with %s", async (_name, env) => {
    const run = await start({ env });
    expect(run.app.attachmentLinks).toBe(false);
    await run.connectMailbox("gmail");
    const { call, client, messageId } = await firstMessage(run);

    const tools = await client.listTools();
    const description = tools.tools.find((t) => t.name === "get_attachment")?.description ?? "";
    expect(description).toContain("not enabled");
    expect(tools.tools.find((t) => t.name === "get_attachment")?.annotations?.readOnlyHint).toBe(true);

    const before = run.net.requests.length;
    const link = await call("get_attachment", { message_id: messageId, attachment_id: ATT_ID, mode: "link" });
    expect(link).toMatchObject({ isError: true, data: { error: "link_unavailable" } });
    // Refused before any attachment was requested from the provider.
    expect(run.net.requests.length).toBe(before);
    expect(run.createStorage).not.toHaveBeenCalled();
    expect(run.s3).toEqual([]);
  });

  it("still serves text and base64 attachments without storage", async () => {
    const run = await start();
    await run.connectMailbox("gmail");
    const { call, messageId } = await firstMessage(run);
    const text = await call("get_attachment", { message_id: messageId, attachment_id: ATT_ID, mode: "text" });
    expect(text.data).toMatchObject({ text: "synthetic attachment text\n", filename: "notes.txt", untrusted: true, truncated: false });
    const b64 = await call("get_attachment", { message_id: messageId, attachment_id: ATT_ID, mode: "base64" });
    expect(Buffer.from(b64.data.content_base64 as string, "base64")).toEqual(ATT_BYTES);
    // Limits: text is cut to max_bytes, base64 refuses more than max_bytes.
    expect((await call("get_attachment", { message_id: messageId, attachment_id: ATT_ID, mode: "text", max_bytes: 9 })).data).toMatchObject({ text: "synthetic", truncated: true });
    expect((await call("get_attachment", { message_id: messageId, attachment_id: ATT_ID, mode: "base64", max_bytes: 5 })).data).toMatchObject({ error: "too_large" });
    expect(run.createStorage).not.toHaveBeenCalled();
    expect(run.s3).toEqual([]);
  });
});

describe("attachment links, explicitly enabled", () => {
  it("uploads privately and returns a short-lived link, using only the explicit settings", async () => {
    const run = await start({ env: ENABLED });
    expect(run.app.attachmentLinks).toBe(true);
    expect(run.storageSettings).toEqual([
      { endpoint: "https://s3.eu-central-1.amazonaws.com", bucket: "synthetic-bucket", region: "eu-central-1", accessKeyId: "SYNTHETICKEYID", secretAccessKey: "synthetic-secret-key-value", forcePathStyle: false, ttlSeconds: 300 },
    ]);
    await run.connectMailbox("gmail");
    const { call, client, messageId } = await firstMessage(run);
    expect((await client.listTools()).tools.find((t) => t.name === "get_attachment")?.annotations?.readOnlyHint).toBe(false);

    const link = await call("get_attachment", { message_id: messageId, attachment_id: ATT_ID, mode: "link" });
    expect(link.isError).toBe(false);
    expect(link.data).toMatchObject({ filename: "notes.txt", mime_type: "text/plain", size_bytes: ATT_BYTES.length, mode: "link", expires_in_seconds: 300, untrusted: true });

    const url = new URL(link.data.download_url as string);
    expect(url.protocol).toBe("https:");
    expect(url.hostname).toBe("synthetic-bucket.s3.eu-central-1.amazonaws.com");
    expect(url.pathname).toMatch(/^\/attachments\/[0-9a-f]{32}\/[0-9a-f]{32}\/[A-Za-z0-9_-]{43}$/);
    expect(url.searchParams.get("X-Amz-Expires")).toBe("300");
    expect(url.searchParams.get("response-content-disposition")).toBe("attachment");
    expect(url.search).not.toContain("synthetic-secret-key-value");
    expect(url.href).not.toContain("notes");

    // One private upload: opaque type, forced download, no file name, the exact bytes.
    expect(run.s3).toHaveLength(1);
    const put = run.s3[0];
    expect(put?.method).toBe("PUT");
    expect(put?.hostname).toBe("synthetic-bucket.s3.eu-central-1.amazonaws.com");
    expect(put?.path).toBe(url.pathname);
    expect(put?.headers["content-type"] ?? put?.headers["Content-Type"]).toBe("application/octet-stream");
    expect(put?.headers["content-disposition"] ?? put?.headers["Content-Disposition"]).toBe("attachment");
    expect(JSON.stringify(put?.headers)).not.toContain("notes");
    expect(Buffer.from(put?.body as Uint8Array)).toEqual(ATT_BYTES);

    expect(run.pg.audits.find((a) => a[2] === "get_attachment" && a[3] === "ok:link")).toBeDefined();
    expect(JSON.stringify(run.pg.audits)).not.toContain("X-Amz");
    expect(JSON.stringify(run.logs)).not.toMatch(/X-Amz|synthetic-secret-key-value/);
  });

  it("allows a lifetime up to 900 seconds and carries it into the link", async () => {
    const run = await start({ env: { ...ENABLED, ATTACHMENT_LINK_TTL_SECONDS: "900" } });
    await run.connectMailbox("gmail");
    const { call, messageId } = await firstMessage(run);
    const link = await call("get_attachment", { message_id: messageId, attachment_id: ATT_ID, mode: "link" });
    expect(link.data).toMatchObject({ expires_in_seconds: 900 });
    expect(new URL(link.data.download_url as string).searchParams.get("X-Amz-Expires")).toBe("900");
  });

  it("uploads nothing when the attachment is larger than max_bytes", async () => {
    const run = await start({ env: ENABLED });
    await run.connectMailbox("gmail");
    const { call, messageId } = await firstMessage(run);
    const link = await call("get_attachment", { message_id: messageId, attachment_id: ATT_ID, mode: "link", max_bytes: 5 });
    expect(link).toMatchObject({ isError: true, data: { error: "too_large" } });
    expect(run.s3).toEqual([]);
  });

  it("does not fetch or upload anything for another user's message", async () => {
    const run = await start({ env: ENABLED });
    await run.connectMailbox("gmail");
    const { messageId } = await firstMessage(run);
    const other = await run.mcp(OTHER_BEARER);
    const before = run.net.requests.length;
    const link = await other.call("get_attachment", { message_id: messageId, attachment_id: ATT_ID, mode: "link" });
    expect(link).toMatchObject({ isError: true, data: { error: "not_found" } });
    expect(run.net.requests.length).toBe(before);
    expect(run.s3).toEqual([]);
  });
});

describe("start-up validation", () => {
  const valid = () =>
    loadConfig({
      PUBLIC_URL: ORIGIN,
      MASTER_KEY: MASTER_KEY.toString("base64"),
      DATABASE_URL: "postgres://synthetic:synthetic@db.example.test/synthetic",
      REDIS_URL: "redis://redis.example.test",
      ...ENABLED,
    });
  const deps = (config: ReturnType<typeof valid>, over: Partial<AppDeps> = {}): AppDeps => {
    const pg = new FakePg();
    return {
      config,
      store: pg.store(),
      redis: new FakeRedis(),
      masterKey: MASTER_KEY,
      log: { warn: () => undefined, error: () => undefined },
      ...over,
    };
  };

  it("creates the application without listening, connecting or building storage while links are off", () => {
    const createStorage = vi.fn();
    const app = createMailbridgeApp(deps({ ...valid(), ATTACHMENT_LINKS_ENABLED: "false" }, { createStorage }));
    expect(app.server.listening).toBe(false);
    expect(app.attachmentLinks).toBe(false);
    expect(createStorage).not.toHaveBeenCalled();
  });

  it("builds the real S3 storage from explicit settings without opening a connection", () => {
    const app = createMailbridgeApp(deps(valid()));
    expect(app.attachmentLinks).toBe(true);
    expect(app.server.listening).toBe(false);
  });

  it.each(["S3_ENDPOINT", "S3_BUCKET", "S3_REGION", "S3_ACCESS_KEY", "S3_SECRET_KEY"] as const)("fails with a sanitized error when %s is missing", (name) => {
    const createStorage = vi.fn();
    const config = { ...valid(), [name]: undefined };
    let error: unknown;
    try {
      createMailbridgeApp(deps(config, { createStorage }));
    } catch (err) {
      error = err;
    }
    expect(error).toBeInstanceOf(ConfigError);
    expect((error as Error).message).toContain(name);
    expect((error as Error).message).not.toContain("synthetic-secret-key-value");
    expect(createStorage).not.toHaveBeenCalled();
  });

  it("fails with a sanitized error for a non-HTTPS or R2 endpoint, before any storage is built", () => {
    for (const endpoint of ["http://s3.example.test", "https://abc.r2.cloudflarestorage.com"]) {
      const createStorage = vi.fn();
      expect(() => createMailbridgeApp(deps({ ...valid(), S3_ENDPOINT: endpoint }, { createStorage }))).toThrow(ConfigError);
      expect(createStorage).not.toHaveBeenCalled();
    }
  });

  it("does not leak the storage factory's error text, and rejects a bad lifetime or storage object", () => {
    const leaky = (): never => {
      throw new Error("boom synthetic-secret-key-value https://secret-host.example.test");
    };
    let error: unknown;
    try {
      createMailbridgeApp(deps(valid(), { createStorage: leaky }));
    } catch (err) {
      error = err;
    }
    expect((error as Error).message).toContain("Invalid attachment link configuration");
    for (const secret of ["synthetic-secret-key-value", "secret-host", "boom"]) expect((error as Error).message).not.toContain(secret);

    expect(() => createMailbridgeApp(deps({ ...valid(), ATTACHMENT_LINK_TTL_SECONDS: "901" }))).toThrow(ConfigError);
    expect(() => createMailbridgeApp(deps(valid(), { createStorage: () => ({}) as AttachmentStorage }))).toThrow("storage is incomplete");
  });
});

it("enforces public metadata, scope boundaries and socket limits before dispatch", async () => {
  const store = new (await import("../src/db/store.js")).Store(new FakePg().pool(),false,5);
  vi.spyOn(store,"pruneQuotas").mockResolvedValue();
  const lookup = vi.spyOn(store,"grantForToken").mockResolvedValue({userId:"u",scopes:["draft"]});
  const incrementWindow = vi.fn(async (_key:string) => 1);
  const log = {warn:vi.fn(),error:vi.fn()};
  const app = createMailbridgeApp({store,redis:Object.assign(new FakeRedis(),{incrementWindow}),log,
    masterKey:MASTER_KEY,config:{PUBLIC_URL:ORIGIN,AUTH_MODE:"public",OIDC_ISSUER:"https://issuer.example.test",
      OIDC_PROVIDERS:"google",GOOGLE_ELIGIBILITY:"all",SQL_BEARER_ENABLED:"true",PREAUTH_PER_MINUTE:"50",
      QUOTA_PER_MINUTE:"5",ATTACHMENT_LINKS_ENABLED:"false"}});
  await new Promise<void>(resolve => app.server.listen(0,"127.0.0.1",resolve));
  const base = "http://127.0.0.1:"+(app.server.address() as AddressInfo).port;
  const post = (body:unknown,path="/mcp") => fetch(base+path,{method:"POST",body:JSON.stringify(body),
    headers:{authorization:"Bearer "+BEARER,"x-forwarded-for":"192.0.2.1","content-type":"application/json"}});
  try {
    for (const suffix of ["","/mcp"])
      expect(await (await fetch(base+"/.well-known/oauth-protected-resource"+suffix)).json()).toMatchObject({resource:ORIGIN+"/mcp",scopes_supported:["read","draft","send","connect"]});
    expect((await fetch(base+"/mcp")).headers.get("www-authenticate")).toContain("resource_metadata");
    expect((await post([])).status).toBe(400);
    for (const name of ["list_accounts","search_messages","get_message","get_attachment","send_draft","create_draft"]) {
      const r = await post({method:"tools/call",params:{name,arguments:{forward_message_id:"m"}}});
      expect(r.status).toBe(403);
      expect(await r.json()).toEqual({error:"insufficient_scope"});
    }
    expect((await post({},"/oauth/gmail/start")).status).toBe(403);
    lookup.mockClear();
    incrementWindow.mockResolvedValueOnce(51).mockRejectedValueOnce(new Error(BEARER));
    expect((await post({})).status).toBe(429);
    expect((await post({})).status).toBe(503);
    expect(lookup).not.toHaveBeenCalled();
    expect(new Set(incrementWindow.mock.calls.map(([key]) => key))).toEqual(new Set(["preauth:127.0.0.1"]));
    expect(JSON.stringify([log.warn.mock.calls,log.error.mock.calls])).not.toContain(BEARER);
  } finally { app.server.close(); }
});

it("limits discovery and calls even with a broad SQL token, and uses the trusted ingress for quotas", async () => {
  const store = new (await import("../src/db/store.js")).Store(new FakePg().pool(), false, 5);
  vi.spyOn(store, "pruneQuotas").mockResolvedValue();
  vi.spyOn(store, "grantForToken").mockResolvedValue({ userId: "u", scopes: ["read","draft","send","connect","organize","notify"] });
  const incrementWindow = vi.fn(async (_key: string) => 1);
  const app = createMailbridgeApp({ store, redis: Object.assign(new FakeRedis(), { incrementWindow }),
    log: { warn: vi.fn(), error: vi.fn() }, masterKey: MASTER_KEY,
    config: { PUBLIC_URL: ORIGIN, AUTH_MODE: "public", OIDC_ISSUER: "https://issuer.example.test",
      OIDC_PROVIDERS: "google", GOOGLE_ELIGIBILITY: "all", SQL_BEARER_ENABLED: "true", PREAUTH_PER_MINUTE: "50",
      QUOTA_PER_MINUTE: "5", ATTACHMENT_LINKS_ENABLED: "false", READ_ONLY_MODE: "true", TRUSTED_PROXY_HOPS: "1" } });
  await new Promise<void>(resolve => app.server.listen(0, "127.0.0.1", resolve));
  const base = "http://127.0.0.1:" + (app.server.address() as AddressInfo).port;
  const client = new Client({ name: "test", version: "1" });
  try {
    expect(await (await fetch(base + "/.well-known/oauth-protected-resource")).json())
      .toMatchObject({ scopes_supported: ["read","connect"] });
    const headers = { authorization: "Bearer " + BEARER, "x-forwarded-for": "192.0.2.1, ::ffff:192.0.2.2" };
    await client.connect(new StreamableHTTPClientTransport(new URL(base + "/mcp"), { requestInit: { headers } }));
    expect((await client.listTools()).tools.map(t => t.name).sort())
      .toEqual(["get_attachment", "get_message", "list_accounts", "search_messages"]);
    for (const name of ["create_draft","send_draft","move_message","archive_message","modify_labels",
      "enable_notifications","disable_notifications","list_notifications"]) {
      const response = await fetch(base + "/mcp", { method:"POST", headers,
        body: JSON.stringify({ method:"tools/call", params:{ name } }) });
      expect(response.status).toBe(403);
    }
    expect(incrementWindow).toHaveBeenCalledWith("preauth:192.0.2.2", 60_000);
  } finally { await client.close(); app.server.close(); }
});

it("wires mailbox restrictions independently from sign-in, while preserving read onboarding", async () => {
  const run = await start({ env: { READ_ONLY_MODE: "true", RESTRICT_M365_MAILBOX_TENANTS: "true",
    MICROSOFT_TENANTS: TENANT } });
  const startMicrosoft = (data: Json) => run.browser.call("/oauth/m365/start", { method: "POST",
    headers: { authorization: "Bearer " + BEARER, "content-type": "application/json" }, body: JSON.stringify(data) });
  expect((await startMicrosoft({ tenant: GRAPH_ID })).status).toBe(403);
  expect((await startMicrosoft({ tenant: TENANT, account_id: "a", write_access: "send" })).status).toBe(403);
  expect((await run.connectMailbox("m365")).res.status).toBe(200);
  expect((await run.connectMailbox("gmail")).res.status).toBe(200);
  const { call } = await run.mcp();
  expect((await call("list_accounts")).data).toHaveLength(2);
});

it.each([
  ["public", "true"], ["public", "false"], ["private", "true"], ["private", "false"],
] as const)("applies MCP upload and GET limits in %s mode with READ_ONLY_MODE=%s", async (mode, readOnly) => {
  const restricted = mode === "public" && readOnly === "true";
  const store = new (await import("../src/db/store.js")).Store(new FakePg().pool(), false, 5);
  vi.spyOn(store, "pruneQuotas").mockResolvedValue();
  vi.spyOn(store, "grantForToken").mockResolvedValue({ userId: "u", scopes: ["read"] });
  vi.spyOn(store, "reserve").mockResolvedValue(true);
  const list = vi.spyOn(store, "listAccounts").mockResolvedValue([]);
  const app = createMailbridgeApp({
    store, redis: Object.assign(new FakeRedis(), { incrementWindow: async () => 1 }),
    log: { warn: vi.fn(), error: vi.fn() }, masterKey: MASTER_KEY,
    config: { PUBLIC_URL: ORIGIN, AUTH_MODE: mode, READ_ONLY_MODE: readOnly, ATTACHMENT_LINKS_ENABLED: "false",
      ...(mode === "public" && { OIDC_ISSUER: "https://issuer.example.test", OIDC_PROVIDERS: "google",
        GOOGLE_ELIGIBILITY: "all", SQL_BEARER_ENABLED: "true", PREAUTH_PER_MINUTE: "50", QUOTA_PER_MINUTE: "5" }) },
  });
  await new Promise<void>(resolve => app.server.listen(0, "127.0.0.1", resolve));
  const url = "http://127.0.0.1:" + (app.server.address() as AddressInfo).port + "/mcp";
  const headers = { authorization: "Bearer " + BEARER, accept: "application/json, text/event-stream",
    "content-type": "application/json" };
  const max = 256 * 1024;
  const rpc = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "list_accounts" } });
  const exact = rpc.padEnd(max);
  try {
    expect((await fetch(url)).status).toBe(401);
    const get = await fetch(url, { headers: { ...headers, accept: "text/event-stream" }, signal: AbortSignal.timeout(3000) });
    expect(get.status).toBe(restricted ? 405 : 200);
    if (restricted) expect(get.headers.get("allow")).toBe("POST");
    await get.body?.cancel();

    for (const body of [exact, exact + " "]) {
      const response = await fetch(url, { method: "POST", headers, body });
      if (restricted && body.length > max) {
        expect(response.status).toBe(413);
        expect(await response.text()).toBe("");
      } else {
        expect(response.status).toBe(200);
        expect(response.headers.get("content-type")).toContain("text/event-stream");
        expect(await response.text()).toContain('"result"');
      }
    }
    expect(list).toHaveBeenCalledTimes(restricted ? 1 : 2);
    if (!restricted) return;

    // Leave the upload unfinished. A declared oversize request needs no body, and
    // chunked requests must stop at the first byte over the limit without waiting for EOF.
    const { request } = await import("node:http");
    for (const declared of [true, false]) {
      await new Promise<void>((resolve, reject) => {
        const req = request(url, { method: "POST", headers: { ...headers,
          ...(declared ? { "content-length": max + 1 } : { "transfer-encoding": "chunked" }) } }, res => {
          const chunks: Buffer[] = [];
          res.on("data", chunk => chunks.push(chunk));
          res.on("end", () => {
            req.destroy();
            if (res.statusCode === 413 && !chunks.length && res.headers.connection === "close") resolve();
            else reject(new Error("Expected an empty 413 response with connection close"));
          });
        });
        req.on("error", reject);
        req.setTimeout(3000, () => req.destroy(new Error("Upload was not rejected promptly")));
        req.flushHeaders();
        if (!declared) {
          req.write(exact.slice(0, max / 2));
          req.write(exact.slice(max / 2));
          req.write(" ");
        }
      });
    }
    expect(list).toHaveBeenCalledTimes(1);
  } finally {
    app.server.closeAllConnections();
    app.server.close();
  }
});
