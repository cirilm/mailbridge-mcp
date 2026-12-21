/** Real loopback MCP and webhook traffic, real grammY and Gmail codecs. Only synthetic provider responses. */
import { generateKeyPair, SignJWT } from "jose";
import { spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { provisionImap } from "../src/db/provision.js";
import { provision } from "../src/db/imap.js";
import type { ImapOptions } from "../src/adapters/imap.js";
import { EventEmitter, once } from "node:events";
import type { AddressInfo } from "node:net";
import type { ApiClientOptions } from "grammy";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { loadConfig } from "../src/config.js";
import { encryptCredentials } from "../src/crypto/credentials.js";
import { Store } from "../src/db/store.js";
import { createRuntimeApp } from "../src/runtime.js";
import { createBindingService } from "../src/telegram/binding.js";
import { finalText } from "../src/telegram/format.js";
import { FakeRedis, MASTER_KEY } from "./oauth-fakes.js";
import { bin, privatePostgres } from "./private-postgres.js";
import { callbackUpdate, OWNER, SECRET, startUpdate } from "./telegram-fakes.js";

// grammY only reads json() on these responses. Its Node transport declares a node-fetch Response.
type BotResponse = Awaited<ReturnType<NonNullable<ApiClientOptions["fetch"]>>>;
const botResult = (value: unknown) => ({ json: async () => value }) as BotResponse;

it("refuses binding issuance with redirected output before opening a database", () => {
  const result = spawnSync(process.execPath, ["--import", "tsx", "src/bind-telegram.ts", "u"], {
    env: { DATABASE_URL: "unused" }, encoding: "utf8",
  });
  expect(result.status).toBe(2);
  expect(result.stdout).toBe("");
  expect(result.stderr).toContain("private terminal");
  expect(result.stderr).not.toContain("unused");
});

it("rejects password options without echoing argv or stdin", () => {
  const result = spawnSync(process.execPath, ["--import", "tsx", "src/provision-imap.ts", "--password", "synthetic-argument"], {
    env: {}, input: "synthetic-input", encoding: "utf8",
  });
  expect(result.status).toBe(1);
  expect(result.stdout).toBe("");
  expect(result.stderr).toContain("IMAP provisioning failed");
  expect(result.stderr).not.toContain("synthetic");
});

describe.skipIf(!bin)("production Telegram wiring on disposable PostgreSQL", () => {
  const database = privatePostgres();
  const cleanup: (() => Promise<void>)[] = [];
  const bearer = randomBytes(32).toString("hex");
  const token = "123:" + randomBytes(26).toString("base64url");
  const chat = { id: Number(OWNER.tg), type: "private" };
  const draft = { account_id: "a", draft_id: "draft1" };

  beforeEach(async () => {
    const pool = database();
    await pool.query("TRUNCATE users,audit_log CASCADE; INSERT INTO users(user_id,email) VALUES ('u','u@example.test')");
    await pool.query("INSERT INTO mcp_tokens(token_hash,user_id,label) VALUES ($1,'u','test')", [createHash("sha256").update(bearer).digest("hex")]);
    const encrypted = encryptCredentials(MASTER_KEY, "a", {
      kind: "oauth2", provider: "gmail", subject: "synthetic", accessToken: "synthetic",
      refreshToken: "synthetic", expiresAt: Date.now() + 3600000,
    });
    await pool.query(`INSERT INTO accounts(user_id,account_id,address,label,credentials,provider,auth_type,send_policy,granted_capabilities)
      VALUES ('u','a','owner@example.test','Work',$1,'gmail','oauth2','confirm','{draft,send}')`, [encrypted]);
  });
  async function stop() {
    for (const close of cleanup.splice(0).reverse()) await close();
  }
  afterEach(stop);

  async function runtime(enabled = true, imapTransport?: ImapOptions, flags: Record<string,string> = {}) {
    const incrementWindow = vi.fn(async (_key: string) => 1);
    const keys = flags.GOOGLE_PUBSUB_ENABLED ? await generateKeyPair("RS256") : undefined;
    const pool = database();
    const log = { warn: vi.fn(), error: vi.fn() };
    const mail = { raw: "", reads: 0, submissions: [] as unknown[], unknown: false };
    const bot = {
      messages: [] as { text: string; chat_id: string; reply_markup?: { inline_keyboard: { callback_data: string }[][] } }[],
      answers: [] as string[], edits: [] as unknown[], failEdit: false, calls: [] as string[],
    };
    const app = createRuntimeApp({
      pool, imapTransport, redis: Object.assign(new FakeRedis(), { incrementWindow }),
      googleJwks: keys && (async () => keys.publicKey), masterKey: MASTER_KEY, log,
      config: loadConfig({
        IMAP_ENABLED: String(!!imapTransport), PUBLIC_URL: "https://mail.example.test", MASTER_KEY: MASTER_KEY.toString("base64"),
        DATABASE_URL: "unused", REDIS_URL: "unused", TELEGRAM_APPROVALS_ENABLED: String(enabled),
        TELEGRAM_BOT_TOKEN: token, TELEGRAM_WEBHOOK_SECRET: SECRET, TELEGRAM_BOT_USERNAME: "BridgeBot", ...flags,
      }),
      async fetchImpl(url, init) {
        const path = new URL(url).pathname;
        if (path === "/token") return Response.json({ token_type: "Bearer", access_token: "fresh", expires_in: 3600,
          scope: "https://www.googleapis.com/auth/gmail.readonly" });
        if (path.endsWith("/profile")) return Response.json({ historyId: "1" });
        if (path.endsWith("/history")) return Response.json({ historyId: "2",
          history: [{ messagesAdded: [{ message: { id: "inboxSecret" } }] }] });
        if (path.endsWith("/labels")) {
          mail.reads++;
          return Response.json({ labels: [{ id: "INBOX", type: "system", name: "Inbox" },
            { id: "Label_1", type: "user", name: "untrusted label" }] });
        }
        if (path.endsWith("/modify")) {
          mail.submissions.push(JSON.parse(String(init.body)));
          if (mail.unknown) throw new Error("lost reply");
          return Response.json({ id: "msg" });
        }
        if (path.endsWith("/drafts") && init.method === "POST") {
          mail.raw = JSON.parse(String(init.body)).message.raw;
          return Response.json({ id: draft.draft_id });
        }
        if (path.endsWith("/drafts/draft1") && init.method === "GET") {
          mail.reads++;
          return Response.json({ id: draft.draft_id, message: { raw: mail.raw } });
        }
        if (path.endsWith("/drafts/send") && init.method === "POST") {
          mail.submissions.push(JSON.parse(String(init.body)));
          if (mail.unknown) throw new Error("simulated lost response");
          return Response.json({ id: "submitted" });
        }
        throw new Error("unexpected mail request");
      },
      async telegramFetch(url, init) {
        const method = new URL(String(url)).pathname.split("/").pop()!;
        bot.calls.push(method);
        const body = JSON.parse(String(init?.body));
        if (method === "answerCallbackQuery") bot.answers.push(body.text);
        if (method === "sendMessage") {
          bot.messages.push(body);
          return botResult({ ok: true, result: { chat, message_id: 98 + bot.messages.length } });
        }
        if (method === "editMessageText") {
          bot.edits.push(body);
          if (bot.failEdit) return botResult({ ok: false, error_code: 503, description: "transient" });
        } else if (method !== "answerCallbackQuery") throw new Error("unexpected bot request");
        return botResult({ ok: true, result: true });
      },
    });
    const server = app.server.listen(0, "127.0.0.1");
    await once(server, "listening");
    cleanup.push(() => new Promise<void>((resolve) => server.close(() => resolve())));
    const base = "http://127.0.0.1:" + (server.address() as AddressInfo).port;
    const client = new Client({ name: "test", version: "1" });
    cleanup.push(() => client.close());
    await client.connect(new StreamableHTTPClientTransport(new URL(base + "/mcp"), {
      requestInit: { headers: { authorization: "Bearer " + bearer } },
    }));
    async function call(name: string, args: Record<string, unknown>) {
      const result = await client.callTool({ name, arguments: args });
      if (!Array.isArray(result.content) || result.content[0]?.type !== "text") throw new Error("Missing tool result");
      return JSON.parse(result.content[0].text);
    }
    async function webhook(update: unknown, secret = SECRET, path = "/telegram/webhook") {
      const res = await fetch(base + path, {
        method: "POST", body: JSON.stringify(update),
        headers: { "content-type": "application/json", ...(secret && { "X-Telegram-Bot-Api-Secret-Token": secret }) },
      });
      await res.text();
      return res.status;
    }
    cleanup.push(async () => { await app.stopNotifications?.(); });
    return { webhook, call, bot, mail, log, client, base, app, incrementWindow, keys };
  }

  const features = { ORGANIZE_ENABLED: "true", NOTIFICATIONS_ENABLED: "true" };
  async function authorizeMail() {
    await database().query(`TRUNCATE tool_quotas;
      UPDATE mcp_tokens SET scopes='{read,notify,organize}';
      UPDATE accounts SET granted_capabilities='{organize}', organize_enabled=true`);
  }

  it("omits optional tools, worker and inbound hints by default", async () => {
    const { client, app, base } = await runtime(false);
    expect((await client.listTools()).tools).toHaveLength(6);
    expect(app.stopNotifications).toBeUndefined();
    for (const path of ["/webhooks/google", "/webhooks/microsoft/" + "a".repeat(32)]) {
      expect((await fetch(base + path, { method: "POST" })).status).toBe(404);
    }
  });

  it("rechecks narrowed grants after refreshing and before recording a mutation", async () => {
    await authorizeMail();
    const expired = encryptCredentials(MASTER_KEY, "a", {
      kind: "oauth2", provider: "gmail", subject: "synthetic", accessToken: "expired",
      refreshToken: "synthetic", expiresAt: Date.now() - 1000,
    });
    await database().query("UPDATE accounts SET credentials=$1", [expired]);
    const { call, mail } = await runtime(false, undefined, {
      ORGANIZE_ENABLED: "true", GOOGLE_CLIENT_ID: "test", GOOGLE_CLIENT_SECRET: "test",
    });
    expect(await call("archive_message", { message_id: "a:msg" })).toMatchObject({ error: "policy_blocked" });
    expect((await database().query("SELECT granted_capabilities FROM accounts")).rows[0].granted_capabilities).toEqual([]);
    expect((await database().query("SELECT FROM organization_attempts")).rowCount).toBe(0);
    expect(mail.reads).toBe(0);
    expect(mail.submissions).toHaveLength(0);
  });

  it("keeps a pending guard when final auditing fails after a successful change", async () => {
    await authorizeMail();
    const { call, mail } = await runtime(false, undefined, { ORGANIZE_ENABLED: "true" });
    const args = { message_id: "a:msg" };
    await database().query("ALTER TABLE audit_log ADD CONSTRAINT refuse_finish CHECK (tool <> 'archive_message' OR result <> 'ok') NOT VALID");
    try {
      expect(await call("archive_message", args)).toEqual({ outcome: "unknown", retry: false });
      expect((await database().query("SELECT outcome FROM organization_attempts")).rows).toEqual([{ outcome: "pending" }]);
      expect(await call("archive_message", args)).toMatchObject({ error: "policy_blocked" });
      expect(mail.submissions).toHaveLength(1);
    } finally { await database().query("ALTER TABLE audit_log DROP CONSTRAINT refuse_finish"); }
  });

  it("uses each request's scopes and owner, and guards ambiguous dispatch across tools", async () => {
    const { call, mail, client } = await runtime(false, undefined, features);
    expect((await client.listTools()).tools).toHaveLength(13);
    const msg = { message_id: "a:msg" };
    await expect(call("archive_message", msg)).rejects.toThrow(/insufficient_scope/);
    await expect(call("enable_notifications", { account_id: "a" })).rejects.toThrow(/insufficient_scope/);
    await authorizeMail();
    await database().query("INSERT INTO users(user_id,email) VALUES('v','v@example.test'); UPDATE mcp_tokens SET user_id='v'");
    expect(await call("archive_message", msg)).toMatchObject({ error: "policy_blocked" });
    expect(await call("enable_notifications", { account_id: "a" })).toMatchObject({ error: "policy_blocked" });
    expect(mail.reads).toBe(0);
    await database().query("UPDATE mcp_tokens SET user_id='u'");
    const list = await call("list_folders", { account_id: "a" });
    expect(list).toMatchObject({ untrusted: true, folders: [{ untrusted: true, writable: true }] });
    const folder_id = list.folders[0].folder_id;
    expect(await call("move_message", { ...msg, folder_id })).toMatchObject({ error: "policy_blocked" });
    expect(await call("modify_labels", { ...msg, add: [folder_id] })).toMatchObject({ message_id: "a:msg" });
    mail.unknown = true;
    expect(await call("archive_message", msg)).toEqual({ outcome: "unknown", retry: false });
    expect(await call("modify_labels", { ...msg, remove: [folder_id] })).toMatchObject({ error: "policy_blocked" });
    expect(mail.submissions).toEqual([{ addLabelIds: ["Label_1"], removeLabelIds: [] }, { addLabelIds: [], removeLabelIds: ["INBOX"] }]);
  });

  it("fails closed on exhausted quota and missing audit storage before dispatch", async () => {
    await authorizeMail();
    const { call, mail } = await runtime(false, undefined, { ...features, QUOTA_PER_MINUTE: "1", PREAUTH_PER_MINUTE: "100" });
    await call("list_folders", { account_id: "a" });
    expect(await call("list_folders", { account_id: "a" })).toMatchObject({ error: "rate_limited" });
    await database().query("ALTER TABLE audit_log ADD CONSTRAINT refuse_pending CHECK (result <> 'pending') NOT VALID");
    try {
      expect(await call("archive_message", { message_id: "a:msg" })).toMatchObject({ error: "internal_error" });
      expect(mail.reads).toBe(1);
      expect(mail.submissions).toHaveLength(0);
      expect((await database().query("SELECT FROM organization_attempts")).rowCount).toBe(0);
    } finally { await database().query("ALTER TABLE audit_log DROP CONSTRAINT refuse_pending"); }
  });

  it.each([false,true])("polls independently, consumes private generic alerts only on opt-in (bot %s)", async enabled => {
    await authorizeMail();
    const pool = database();
    await pool.query("UPDATE users SET telegram_user_id=$1, telegram_chat=$1", [OWNER.tg]);
    const { call, app, bot } = await runtime(enabled, undefined, features);
    const args = { account_id: "a" };
    expect(await call("enable_notifications", { ...args, telegram: true })).toMatchObject(enabled ? { telegram: true } : { error: "policy_blocked" });
    if (!enabled) expect(await call("enable_notifications", args)).toEqual({ enabled: true, telegram: false });
    await pool.query(`UPDATE notification_jobs SET cursor_value='{"v":1,"p":"gmail","h":"1"}',dirty=true,due=now()`);
    await vi.waitFor(async () => {
      expect((await pool.query("SELECT message_id FROM notification_events")).rows).toEqual([{ message_id: "a:inboxSecret" }]);
      if (enabled) expect(bot.messages).toEqual([{ chat_id: OWNER.tg, text: "New mail available." }]);
    }, { timeout: 9000, interval: 100 });
    const page = await call("list_notifications", args);
    expect(page).toMatchObject({ untrusted: true, events: [{ message_id: "a:inboxSecret" }] });
    expect((await call("list_notifications", { ...args, after: page.events[0].event_id })).events).toEqual([]);
    expect(await call("disable_notifications", args)).toEqual({ enabled: false });
    expect((await pool.query("SELECT FROM notification_events")).rowCount).toBe(0);
    expect((await pool.query("SELECT result FROM audit_log WHERE tool='notification_alert' ORDER BY result")).rows)
      .toEqual(enabled ? [{ result: "ok" }, { result: "pending" }] : []);
    await app.stopNotifications!();
    await app.stopNotifications!();
  }, 15000);

  it("limits both private push routes, validates only pending Graph URLs and verifies Google signatures", async () => {
    await authorizeMail();
    const audience = "https://mail.example.test/webhooks/google";
    const serviceAccount = "push@test.gserviceaccount.com";
    const subscription = "projects/test/subscriptions/inbox";
    const { base, app, keys, incrementWindow, log } = await runtime(false, undefined, {
      ...features, TRUSTED_PROXY_HOPS: "1", MICROSOFT_WEBHOOK_ENABLED: "true", M365_CLIENT_ID: "test", M365_CLIENT_SECRET: "test",
      GOOGLE_PUBSUB_ENABLED: "true", GOOGLE_CLIENT_ID: "test", GOOGLE_CLIENT_SECRET: "test",
      GOOGLE_PUBSUB_TOPIC: "projects/test/topics/mail", GOOGLE_PUBSUB_AUDIENCE: audience,
      GOOGLE_PUBSUB_SUBSCRIPTION: subscription, GOOGLE_PUBSUB_SERVICE_ACCOUNT: serviceAccount,
    });
    await app.stopNotifications!();
    const nonce = randomBytes(32).toString("hex");
    const graph = base + "/webhooks/microsoft/" + nonce + "?validationToken=check%2Bme";
    const post = { method: "POST" };
    expect((await fetch(graph, { ...post, headers: { "x-forwarded-for": "192.0.2.1, ::ffff:192.0.2.2" } })).status).toBe(404);
    expect(incrementWindow).toHaveBeenCalledWith("mail-hook:ip:192.0.2.2", 60_000);
    await database().query(`UPDATE accounts SET provider='m365';
      INSERT INTO notification_jobs(user_id,account_id) VALUES('u','a');
      INSERT INTO notification_push(user_id,account_id,provider,address_hash,tenant,resource,state_hash,validation_hash,expires_at)
      VALUES('u','a','m365','hash',gen_random_uuid(),'resource',repeat('a',64),encode(sha256(convert_to('${nonce}','UTF8')),'hex'),now()+interval '1 minute')`);
    const response = await fetch(graph, post);
    expect(response.headers.get("content-type")).toContain("text/plain");
    expect(response.headers.get("x-content-type-options")).toBe("nosniff");
    expect(await response.text()).toBe("check+me");
    expect((await fetch(graph + "&validationToken=other", post)).status).toBe(400);
    expect((await fetch(graph)).status).toBe(405);
    const google = base + "/webhooks/google";
    expect((await fetch(google, post)).status).toBe(401);
    expect((await fetch(google, { ...post, body: "x".repeat(262145) })).status).toBe(413);
    const jwt = await new SignJWT({ email: serviceAccount, email_verified: true }).setProtectedHeader({ alg: "RS256" })
      .setIssuer("accounts.google.com").setAudience(audience).setIssuedAt().setExpirationTime("5m").sign(keys!.privateKey);
    const data = Buffer.from(JSON.stringify({ emailAddress: "owner@example.test" })).toString("base64");
    expect((await fetch(google, { ...post, headers: { authorization: "Bearer " + jwt },
      body: JSON.stringify({ subscription, message: { data } }) })).status).toBe(204);
    incrementWindow.mockResolvedValueOnce(121);
    expect((await fetch(google, post)).status).toBe(429);
    incrementWindow.mockResolvedValueOnce(1).mockResolvedValueOnce(601);
    expect((await fetch(graph, post)).status).toBe(429);
    incrementWindow.mockRejectedValueOnce(new Error(nonce));
    expect((await fetch(graph, post)).status).toBe(503);
    expect(JSON.stringify(log.warn.mock.calls)).not.toContain(nonce);
  });

  function fakeTransport() {
    let source = Buffer.alloc(0);
    const send = vi.fn(); // SMTP accepted DATA but its final reply never arrives.
    const fetchOne = vi.fn(async () => ({
      uid: 3, source, size: source.length, flags: new Set(["\\Draft"]), internalDate: new Date(),
    }));
    const transport: ImapOptions = {
      deadlineMs: 300, resolve: async () => ["93.184.216.34"],
      imap: (() => Object.assign(new EventEmitter(), {
        connect: async () => {}, close() {}, capabilities: new Map([["UIDPLUS", true]]),
        mailboxOpen: async (path: string) => ({ path, uidValidity: 1n, uidNext: 4, exists: 1 }),
        append: async (destination: string, data: Buffer) => {
          source = Buffer.from(data);
          return { destination, uid: 3, uidValidity: 1n };
        },
        fetchOne,
      })) as unknown as ImapOptions["imap"],
      smtp: (() => Object.assign(new EventEmitter(), {
        connect: (done: () => void) => done(), close() {}, send,
        login: (_: unknown, done: (e: null, ok: boolean) => void) => done(null, true),
      })) as unknown as ImapOptions["smtp"],
    };
    return { transport, send, fetchOne };
  }

  const mailbox = { user: "u", address: "Box@example.test", host: "imap.example.test", drafts: "Drafts" };
  it("rejects a failed login before creating records", async () => {
    const { transport } = fakeTransport();
    const login = vi.fn(async () => { throw new Error("synthetic refusal"); });
    const imap = (() => Object.assign(new EventEmitter(), { connect: login, close() {} })) as unknown as ImapOptions["imap"];
    await expect(provisionImap(database(), MASTER_KEY, mailbox, "synthetic", { ...transport, imap }))
      .rejects.toThrow("IMAP provisioning refused");
    expect(login).toHaveBeenCalledOnce();
    expect((await database().query("SELECT FROM accounts WHERE provider='imap'")).rowCount).toBe(0);
  });

  it("binds grants and settings to verified accounts and serializes the four-account limit", async () => {
    const pool = database();
    const { transport } = fakeTransport();
    const create = (input: Parameters<typeof provisionImap>[2]) =>
      provisionImap(pool, MASTER_KEY, input, "synthetic", transport);
    await expect(create({ ...mailbox, username: "alternate" })).rejects.toThrow();
    await expect(create({ ...mailbox, send: true })).rejects.toThrow();
    await expect(create({ ...mailbox, address: "OWNER@example.test" })).rejects.toThrow();
    const id = await create({ ...mailbox, username: "alternate", override: true });
    const store = new Store(pool, true);
    const a = (await store.getAccount("u", id))!;
    expect(a).toMatchObject({ address: "box@example.test", sendPolicy: "draft_only", grantedCapabilities: [] });
    expect(JSON.stringify(a)).not.toContain("alternate");
    expect(provision(a)?.username).toBe("alternate");
    await expect(pool.query("UPDATE imap_provisions SET username_override=false WHERE account_id=$1", [id]))
      .rejects.toMatchObject({ code: "23514" });
    await expect(pool.query("UPDATE imap_provisions SET user_id='other' WHERE account_id=$1", [id]))
      .rejects.toMatchObject({ code: "23503" });
    await expect(pool.query("UPDATE imap_provisions SET host='127.0.0.1' WHERE account_id=$1", [id]))
      .rejects.toMatchObject({ code: "23514" });
    expect(provision({ ...a })).toBeUndefined();
    expect(provision((await new Store(pool).getAccount("u", id))!)).toBeUndefined();
    expect(await store.getAccount("other", id)).toBeNull();
    expect(await store.connectOAuthAccount({ userId: "u", provider: "gmail", address: a.address,
      plan: () => ({ kind: "write", accountId: id, credentials: "unused" }) })).toEqual({ kind: "rejected" });
    await expect(create(mailbox)).rejects.toThrow();
    const results = await Promise.allSettled(Array.from({ length: 6 }, (_, i) =>
      create({ ...mailbox, draft: true, address: i + "@example.test" })));
    expect(results.filter(r => r.status === "fulfilled")).toHaveLength(3);
    expect((await store.listAccounts("u")).filter(provision)).toHaveLength(4);
    await pool.query("UPDATE accounts SET address='changed@example.test' WHERE account_id=$1", [id]);
    expect(provision((await store.getAccount("u", id))!)).toBeUndefined();
    await pool.query("DELETE FROM accounts WHERE account_id=$1", [id]);
    expect((await pool.query("SELECT FROM imap_provisions WHERE account_id=$1", [id])).rowCount).toBe(0);
  });

  it("persists unknown on the IMAP adapter deadline inside the longer approval deadline and never replays", async () => {
    const { transport, send, fetchOne } = fakeTransport();
    const account_id = await provisionImap(database(), MASTER_KEY, {
      ...mailbox, draft: true, send: true, confirm: true, smtp: "smtp.example.test",
    }, "synthetic", transport);
    const disabled = await runtime();
    expect(await disabled.call("search_messages", { account_id })).toMatchObject({ error: "not_implemented" });
    await stop();
    const h = await runtime(true, transport);
    expect(JSON.stringify(await h.call("list_accounts", {}))).not.toContain(mailbox.host);
    const { code } = await createBindingService(database()).issueCode("u");
    await h.webhook(startUpdate("/start " + code, { from: { id: chat.id }, chat }));
    const created = await h.call("create_draft", {
      account_id, to: [{ email: "to@example.test" }], subject: "synthetic", body_text: "review",
    });
    expect(created).toMatchObject({ account_id, draft_id: expect.any(String) });
    const request = { account_id, draft_id: created.draft_id };
    expect(await h.call("send_draft", request)).toMatchObject({ status: "pending" });
    expect(send).not.toHaveBeenCalled();
    const tap = () => h.webhook(callbackUpdate({ data: h.bot.messages[1]!.reply_markup!.inline_keyboard[0]![0]!.callback_data,
      message: { chat, message_id: 100 } }));
    await tap();
    expect(await state()).toMatchObject({ status: "unknown" });
    expect(fetchOne).toHaveBeenCalledTimes(4);
    await tap();
    expect(await h.call("send_draft", { ...request, idempotency_key: "second" })).toMatchObject({ error: "send_unknown" });
    expect(send).toHaveBeenCalledOnce();
  });

  async function pending() {
    const h = await runtime();
    const { call, webhook, bot, client } = h;
    expect((await client.listTools()).tools.some((t) => /bind|telegram/.test(t.name))).toBe(false);
    const { code } = await createBindingService(database()).issueCode("u");
    const start = startUpdate("/start@BridgeBot " + code, { from: { id: chat.id }, chat });
    expect(await webhook(start, "")).toBe(401);
    expect(await webhook(start, "wrong")).toBe(401);
    expect(await webhook(start, SECRET, "/telegram/webhook?secret=x")).toBe(404);
    expect(await webhook(startUpdate("/start " + code, { from: { id: chat.id }, chat: { ...chat, type: "group" } }))).toBe(200);
    expect(bot.calls).toEqual([]);
    expect(await webhook(start)).toBe(200);
    expect(bot.messages[0]?.text).toContain("connected");
    expect((await database().query("SELECT FROM telegram_binding_codes")).rowCount).toBe(0);
    expect(await call("create_draft", {
      account_id: "a", to: [{ email: "to@example.test" }], bcc: [{ email: "hidden@example.test" }],
      subject: "synthetic subject", body_text: "private content",
    })).toMatchObject(draft);
    const result = await call("send_draft", draft);
    expect(result).toEqual({ status: "pending", expires_at: expect.any(Number) });
    expect(await call("send_draft", draft)).toEqual(result);
    expect(bot.messages).toHaveLength(2);
    const prompt = bot.messages[1]!;
    expect(prompt.chat_id).toBe(OWNER.tg);
    expect(prompt.text).toContain("Bcc: 1");
    expect(prompt.text).not.toMatch(/hidden@|private content/);
    const buttons = prompt.reply_markup!.inline_keyboard.flat().map((button) => button.callback_data);
    const id = (await state()).approval_id;
    expect(id).toMatch(/^[a-zA-Z0-9_-]{43}$/);
    expect(buttons).toEqual(["a:" + id, "r:" + id]);
    for (const data of buttons) expect(Buffer.byteLength(data)).toBeLessThanOrEqual(64);
    const tap = (button = 0, message_id = 100) => webhook(callbackUpdate({ data: buttons[button], message: { chat, message_id } }));
    return { ...h, tap, id };
  }

  async function state() {
    return (await database().query(`SELECT approval_id,status,outcome,attempts,finalized_at
      FROM send_intents JOIN telegram_deliveries USING (user_id,approval_id)`)).rows[0];
  }

  it("leaves pending approvals untouched across a read-only restart and still accepts private bindings", async () => {
    const { id } = await pending();
    await stop();
    const before = await state();
    const h = await runtime(true, undefined, { READ_ONLY_MODE: "true" });
    expect(h.app.decisionSink).toBeUndefined();
    for (const data of ["a:" + id, "r:" + id, "a:unknown"]) {
      expect(await h.webhook(callbackUpdate({ data }), "wrong")).toBe(401);
      expect(await h.webhook(callbackUpdate({ data }))).toBe(200);
    }
    expect(h.bot.answers).toEqual(Array(3).fill("This request is not valid."));
    expect(h.bot.edits).toEqual([]);
    expect(h.mail.submissions).toEqual([]);
    expect(await state()).toEqual(before);
    await database().query("INSERT INTO users(user_id,email) VALUES('fresh','fresh@example.test')");
    const { code } = await createBindingService(database()).issueCode("fresh");
    expect(await h.webhook(startUpdate("/start " + code))).toBe(200);
    expect((await database().query("SELECT telegram_chat FROM users WHERE user_id='fresh'")).rows[0].telegram_chat).toBe("3003");
  });

  it("keeps the route absent and sending blocked when disabled", async () => {
    const h = await runtime(false);
    expect(await h.webhook({})).toBe(404);
    expect(JSON.stringify(await h.call("send_draft", draft))).toContain("policy_blocked");
    expect(h.bot.calls).toEqual([]);
    expect(h.mail.reads).toBe(0);
  });

  it("accepts exactly one decision across mixed simultaneous taps on the recorded private message", async () => {
    const h = await pending();
    expect(await h.tap(0, 101)).toBe(200);
    expect(await state()).toMatchObject({ status: "pending", outcome: null });
    expect(await Promise.all(Array.from({ length: 8 }, (_, i) => h.tap(i % 2)))).toEqual(Array(8).fill(200));
    const { status, outcome } = await state();
    expect(["sent", "rejected"]).toContain(status);
    expect(outcome).toBe(status);
    const audit = await database().query("SELECT result FROM audit_log WHERE result IN ('approved','rejected')");
    expect(audit.rows).toEqual([{ result: status === "sent" ? "approved" : "rejected" }]);
    expect(h.mail.submissions).toHaveLength(status === "sent" ? 1 : 0);
    expect(h.bot.edits.length).toBeGreaterThan(0);
    for (const edit of h.bot.edits) expect(edit).toMatchObject({
      chat_id: OWNER.tg, message_id: 100, text: finalText(status, h.id), reply_markup: { inline_keyboard: [] },
    });
    expect(h.log.warn).not.toHaveBeenCalled();
    expect(h.log.error).not.toHaveBeenCalled();
  });

  it("submits unchanged MIME once, skips backoff and repairs the failed edit on restart without a tap", async () => {
    const h = await pending();
    h.bot.failEdit = true;
    const reads = h.mail.reads;
    expect(await h.tap()).toBe(200);
    expect(h.mail.reads).toBe(reads + 1);
    expect(h.mail.submissions).toEqual([{ id: draft.draft_id, message: { raw: h.mail.raw } }]);
    expect(await state()).toMatchObject({ status: "sent", attempts: 1, outcome: null, finalized_at: null });
    expect(h.bot.edits).toHaveLength(1);
    const pool = database();
    await pool.query(`INSERT INTO telegram_binding_codes(code_hash,user_id,created_at,expires_at)
      VALUES (repeat('f',64),'u',now()-interval '2 minutes',now()-interval '1 minute')`);
    expect(await new Store(pool).writes.recover()).toEqual([]);
    expect((await pool.query("SELECT FROM telegram_binding_codes")).rowCount).toBe(0);
    await stop();
    await pool.query("UPDATE telegram_deliveries SET next_attempt_at = clock_timestamp()");
    const restarted = await runtime();
    await vi.waitFor(async () => expect(await state()).toMatchObject({ outcome: "sent", attempts: 2, finalized_at: expect.any(Date) }));
    expect(restarted.bot.calls).toEqual(["editMessageText"]);
    expect(restarted.bot.edits).toEqual(h.bot.edits);
    expect(restarted.mail.submissions).toHaveLength(0);
  });

  it.each(["changed", "unknown", "rejected"])("finalizes %s safely", async (mode) => {
    const h = await pending();
    if (mode === "changed") h.mail.raw = Buffer.from(Buffer.from(h.mail.raw, "base64url").toString().replace("private content", "changed")).toString("base64url");
    h.mail.unknown = mode === "unknown";
    expect(await h.tap(mode === "rejected" ? 1 : 0)).toBe(200);
    const outcome = mode === "rejected" ? "rejected" : "failed";
    expect(await state()).toMatchObject({ status: mode === "unknown" ? "unknown" : outcome, outcome, attempts: 1 });
    expect(h.bot.edits).toEqual([expect.objectContaining({ text: finalText(outcome, h.id) })]);
    if (mode === "unknown") {
      expect(JSON.stringify(await h.call("send_draft", draft))).toContain("send_unknown");
      expect(await new Store(database()).writes.recover()).toEqual([]);
    }
    expect(h.mail.submissions).toHaveLength(mode === "unknown" ? 1 : 0);
  });

  it("expires the exact delivery even when the owner presses Approve", async () => {
    // Age the initial insert using database defaults. The real immutable-deadline trigger stays active.
    const pool = database();
    await pool.query(`ALTER TABLE send_intents
      ALTER COLUMN created_at SET DEFAULT statement_timestamp()-interval '599 seconds',
      ALTER COLUMN expires_at SET DEFAULT statement_timestamp()+interval '1 second'`);
    try {
      const h = await pending();
      await pool.query("SELECT pg_sleep(GREATEST(0,extract(epoch FROM expires_at-clock_timestamp()))) FROM send_intents");
      expect(await h.tap()).toBe(200);
      expect(await state()).toMatchObject({ status: "expired", outcome: "expired" });
      expect(h.bot.edits).toEqual([expect.objectContaining({ text: finalText("expired", h.id) })]);
      expect(h.mail.submissions).toHaveLength(0);
    } finally {
      await pool.query(`ALTER TABLE send_intents ALTER COLUMN created_at SET DEFAULT statement_timestamp(),
        ALTER COLUMN expires_at SET DEFAULT statement_timestamp()+interval '10 minutes'`);
    }
  });
});
