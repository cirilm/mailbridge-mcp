import { beforeEach, describe, expect, it, vi } from "vitest";
import { CredentialService } from "../src/oauth/refresh.js";
import { encryptCredentials } from "../src/crypto/credentials.js";
import { Store } from "../src/db/store.js";
import { createGraphHookHandler } from "../src/notifications/graph-hook.js";
import { GRAPH_RESOURCE } from "../src/notifications/graph.js";
import { CLIENTS, FakeRedis, GOOGLE_TOKEN, MASTER_KEY } from "./oauth-fakes.js";
import { bin, privatePostgres } from "./private-postgres.js";
import {
  addAccount, due, eventIds, FakeNet, grantFor, harness, hookBase, iso, jobRow, optIn, pushRow, reset, tenant, TOKEN, topic,
} from "./notification-fixtures.js";

const G = "https://gmail.googleapis.com/gmail/v1/users/me/";
const GRAPH = "https://graph.microsoft.com/v1.0/";
const DELTA = GRAPH + "me/mailFolders/inbox/messages/delta";
const isHistory = (r: { url: URL }) => r.url.href.startsWith(G + "history");
const isProfile = (r: { url: URL }) => r.url.href.startsWith(G + "profile");
const isWatch = (r: { url: URL }) => r.url.href === G + "watch";
const isStop = (r: { url: URL }) => r.url.href === G + "stop";
const isDelta = (r: { url: URL }) => r.url.pathname.endsWith("/messages/delta");
const isCreate = (r: { method: string; url: URL }) => r.method === "POST" && r.url.href === GRAPH + "subscriptions";
const sub = (id: string, m?: string) => (r: { method: string; url: URL }) => (m === undefined || r.method === m) && r.url.href === GRAPH + "subscriptions/" + id;
const day = 24 * 3600_000;

describe.skipIf(!bin)("push registration lifecycle, cleanup, alerts and loop", () => {
  const pool = privatePostgres();
  const db = () => pool();
  beforeEach(async () => { await reset(db()); });

  describe("Gmail watch", () => {
    async function mailbox(over = {}) {
      await addAccount(db(), "u", "g1", "gmail", "a@example.test");
      const h = harness(db(), over);
      await optIn(h.store, "u", "g1");
      const expiration = Date.now() + 7 * day;
      h.net.on(isProfile, () => ({ status: 200, body: { historyId: "100" } }));
      h.net.on(isHistory, () => ({ status: 200, body: { historyId: "100" } }));
      h.net.on(isWatch, () => ({ status: 200, body: { historyId: "100", expiration: String(expiration) } }));
      return { ...h, expiration };
    }

    it("registers the configured topic and records the ACTUAL expiry", async () => {
      const h = await mailbox();
      await h.engine.runOnce();
      const [watch] = h.net.seen.filter(isWatch);
      expect(watch!.body).toEqual({ topicName: topic, labelIds: ["INBOX"], labelFilterBehavior: "INCLUDE" });
      expect(watch!.method).toBe("POST");
      const row = await pushRow(db(), "g1");
      expect(row).toMatchObject({ provider: "gmail", subscription_id: null });
      expect(row.expires_at.getTime()).toBe(h.expiration);
      expect(h.events).toContainEqual({ type: "push", outcome: "ok", provider: "gmail" });
    });

    it("renews only when the recorded expiry is near", async () => {
      const h = await mailbox();
      await h.engine.runOnce();
      await due(db());
      await h.engine.runOnce();
      expect(h.net.count(isWatch)).toBe(1);
      await db().query("UPDATE notification_push SET expires_at=now()+interval '1 hour'");
      await due(db());
      await h.engine.runOnce();
      expect(h.net.count(isWatch)).toBe(2);
      expect((await pushRow(db(), "g1")).expires_at.getTime()).toBe(h.expiration);
      await db().query("UPDATE notification_push SET expires_at=now()-interval '1 hour'");
      await due(db());
      await h.engine.runOnce();
      expect(h.net.count(isWatch)).toBe(3);
    });

    it("never lets a watch problem block polling, and does not hammer it", async () => {
      const h = await mailbox();
      h.net.on(isWatch, () => ({ status: 500 }));
      await h.engine.runOnce();
      h.net.on(isHistory, () => ({ status: 200, body: { history: [{ messagesAdded: [{ message: { id: "m1", labelIds: ["INBOX"] } }] }], historyId: "120" } }));
      await due(db());
      expect(await h.engine.runOnce()).toMatchObject({ synced: 1, failed: 0 });
      expect(await eventIds(db(), "g1")).toEqual(["g1:m1"]);
      expect(h.net.count(isWatch)).toBe(1);
      expect(h.events).toContainEqual({ type: "push", outcome: "error", provider: "gmail" });
      expect(await pushRow(db(), "g1")).toBeUndefined();
    });

    it("rejects an implausible actual expiry", async () => {
      for (const expiration of [String(Date.now() - 1000), String(Date.now() + 40 * day), "soon", 5, undefined]) {
        await reset(db());
        const h = await mailbox();
        h.net.on(isWatch, () => ({ status: 200, body: { expiration } }));
        await h.engine.runOnce();
        expect(h.net.count(isWatch), String(expiration)).toBe(1);
        expect(await pushRow(db(), "g1"), String(expiration)).toBeUndefined();
        expect(h.events).toContainEqual({ type: "push", outcome: "error", provider: "gmail" });
      }
    });
  });

  describe("Gmail watch cleanup", () => {
    async function twoOwners() {
      await addAccount(db(), "u", "g1", "gmail", "a@example.test");
      await addAccount(db(), "v", "g2", "gmail", "A@example.test");
      const h = harness(db());
      await optIn(h.store, "u", "g1");
      await optIn(h.store, "v", "g2");
      h.net.on(isProfile, () => ({ status: 200, body: { historyId: "100" } }));
      h.net.on(isWatch, () => ({ status: 200, body: { expiration: String(Date.now() + 7 * day) } }));
      h.net.on(isStop, () => ({ status: 204 }));
      await h.engine.runOnce();
      expect(await db().query("SELECT FROM notification_push")).toHaveProperty("rowCount", 2);
      return h;
    }

    it("protects a shared watch until the last matching opt-in is gone", async () => {
      const h = await twoOwners();
      await h.store.configure(grantFor("u"), "g1", false);
      expect(await h.engine.runOnce()).toMatchObject({ cleaned: 0 });
      expect(h.net.count(isStop)).toBe(0);
      expect((await db().query("SELECT FROM notification_cleanup")).rowCount).toBe(1);
      await h.store.configure(grantFor("v"), "g2", false);
      expect(await h.engine.runOnce()).toMatchObject({ cleaned: 2, cleanupFailed: 0 });
      expect(h.net.count(isStop)).toBe(2);
      expect(h.net.seen.filter(isStop).every(r => r.auth === "Bearer " + TOKEN && r.method === "POST")).toBe(true);
      expect((await db().query("SELECT FROM notification_cleanup")).rowCount).toBe(0);
    });

    it("rechecks after credentials and does not stop a watch that became shared again", async () => {
      await addAccount(db(), "u", "g1", "gmail", "a@example.test");
      const h = harness(db());
      await optIn(h.store, "u", "g1");
      h.net.on(isProfile, () => ({ status: 200, body: { historyId: "100" } }));
      h.net.on(isWatch, () => ({ status: 200, body: { expiration: String(Date.now() + 7 * day) } }));
      h.net.on(isStop, () => ({ status: 204 }));
      await h.engine.runOnce();
      await h.store.configure(grantFor("u"), "g1", false);
      h.creds.credentialsFor.mockImplementation(async () => {
        await optIn(h.store, "u", "g1");
        return { accessToken: TOKEN };
      });
      expect(await h.engine.runOnce()).toMatchObject({ cleaned: 0, cleanupFailed: 1 });
      expect(h.net.count(isStop)).toBe(0);
      expect((await db().query("SELECT failures,lease FROM notification_cleanup")).rows[0]).toMatchObject({ failures: 1, lease: null });
    });

    it("backs off a failed removal and keeps the tombstone", async () => {
      await addAccount(db(), "u", "g1", "gmail", "a@example.test");
      const h = harness(db());
      await optIn(h.store, "u", "g1");
      h.net.on(isProfile, () => ({ status: 200, body: { historyId: "100" } }));
      h.net.on(isWatch, () => ({ status: 200, body: { expiration: String(Date.now() + 7 * day) } }));
      await h.engine.runOnce();
      await h.store.configure(grantFor("u"), "g1", false);
      h.net.on(isStop, () => ({ status: 500 }));
      expect(await h.engine.runOnce()).toMatchObject({ cleaned: 0, cleanupFailed: 1 });
      const row = (await db().query("SELECT failures,lease,due>now() AS later FROM notification_cleanup")).rows[0];
      expect(row).toEqual({ failures: 1, lease: null, later: true });
    });
  });

  describe("Graph subscriptions", () => {
    async function mailbox(over = {}) {
      await addAccount(db(), "u", "m1", "m365", "b@example.test");
      const h = harness(db(), over);
      await optIn(h.store, "u", "m1");
      const hook = createGraphHookHandler({ repository: h.store });
      const created: { body: Record<string, string>; nonce: string; validation: Awaited<ReturnType<typeof hook>> }[] = [];
      const subs = { n: 0, last: "", expiry: () => (subs.last = iso(Date.now() + 70 * 3600_000)) };
      h.net.on(isDelta, () => ({ status: 200, body: { value: [], "@odata.deltaLink": DELTA + "?$deltatoken=d1" } }));
      h.net.on(isCreate, async r => {
        const body = r.body as Record<string, string>;
        const nonce = body.notificationUrl!.split("/").at(-1)!;
        const validation = await hook({ method: "POST", nonce, validationToken: "token " + nonce.slice(0, 6) });
        created.push({ body, nonce, validation });
        if (validation.status !== 200) return { status: 400, body: {} };
        return { status: 201, body: { id: "sub-" + ++subs.n, expirationDateTime: subs.expiry(), resource: GRAPH_RESOURCE } };
      });
      const state = () => created.at(-1)!.body.clientState!;
      const binding = (id = "sub-" + subs.n) => ({ tenant, resource: GRAPH_RESOURCE, subscriptionId: id, clientState: state() });
      return { ...h, hook, created, subs, state, binding };
    }
    const notify = (h: Awaited<ReturnType<typeof mailbox>>, extra: Record<string, unknown> = {}, id = "sub-1", state = h.state()) => h.hook({
      method: "POST", nonce: h.created.at(-1)!.nonce, contentType: "application/json",
      body: JSON.stringify({ value: [{ subscriptionId: id, tenantId: tenant, clientState: state, changeType: "created", ...extra }] }),
    });

    it("creates with independent random values, validates while pending only, and binds the ACTUAL expiry", async () => {
      const h = await mailbox();
      await h.engine.runOnce();
      expect(h.created).toHaveLength(1);
      const { body, nonce, validation } = h.created[0]!;
      expect(validation).toMatchObject({ status: 200, body: "token " + nonce.slice(0, 6) });
      expect(body).toMatchObject({ changeType: "created", resource: GRAPH_RESOURCE, latestSupportedTlsVersion: "v1_2" });
      expect(body.notificationUrl).toBe(`${hookBase}/${nonce}`);
      expect(body.lifecycleNotificationUrl).toBe(body.notificationUrl);
      expect(nonce).toMatch(/^[A-Za-z0-9_-]{43}$/);
      expect(body.clientState).toMatch(/^[A-Za-z0-9_-]{43}$/);
      expect(body.clientState).not.toBe(nonce);
      expect(Object.keys(body).sort()).toEqual(["changeType", "clientState", "expirationDateTime", "latestSupportedTlsVersion",
        "lifecycleNotificationUrl", "notificationUrl", "resource"]);
      const asked = Date.parse(body.expirationDateTime!);
      expect(asked - Date.now()).toBeGreaterThan(69 * 3600_000);
      expect(asked - Date.now()).toBeLessThanOrEqual(4200 * 60_000);
      const row = await pushRow(db(), "m1");
      expect(row).toMatchObject({ provider: "m365", subscription_id: "sub-1", tenant, resource: GRAPH_RESOURCE, validation_hash: null });
      expect(row.expires_at.toISOString()).toBe(h.subs.last);
      // Once bound the handshake is closed and the state is required.
      expect((await h.hook({ method: "POST", nonce, validationToken: "again" })).status).toBe(404);
      await h.engine.runOnce();
      await db().query("UPDATE notification_jobs SET dirty=false,due=now()+interval '10 minutes'");
      expect((await notify(h, {}, "sub-1", "x".repeat(43))).status).toBe(202);
      expect((await jobRow(db(), "m1")).dirty).toBe(false);
      expect((await notify(h, { resource: "Users/u/Messages/ABC", encryptedContent: { data: "x" } })).status).toBe(202);
      expect(await jobRow(db(), "m1")).toMatchObject({ dirty: true });
      expect(h.net.count(isCreate)).toBe(1);
    });

    it("renews with the actual expiry and only when due", async () => {
      const h = await mailbox();
      await h.engine.runOnce();
      await due(db());
      await h.engine.runOnce();
      expect(h.net.count(sub("sub-1", "PATCH"))).toBe(0);
      await db().query("UPDATE notification_push SET expires_at=now()+interval '2 hours'");
      const actual = iso(Date.now() + 60 * 3600_000 + 123);
      h.net.on(sub("sub-1", "PATCH"), () => ({ status: 200, body: { id: "sub-1", expirationDateTime: actual } }));
      await due(db());
      await h.engine.runOnce();
      const patch = h.net.seen.find(r => r.method === "PATCH")!;
      expect(Object.keys(patch.body as object)).toEqual(["expirationDateTime"]);
      expect((await pushRow(db(), "m1")).expires_at.toISOString()).toBe(actual);
      await due(db());
      await h.engine.runOnce();
      expect(h.net.count(sub("sub-1", "PATCH"))).toBe(1);
    });

    it("recreates when a renewal finds the subscription gone and cleans up the old one", async () => {
      const h = await mailbox();
      await h.engine.runOnce();
      await db().query("UPDATE notification_push SET expires_at=now()+interval '2 hours'");
      h.net.on(sub("sub-1", "PATCH"), () => ({ status: 404 }));
      h.net.on(sub("sub-1", "DELETE"), () => ({ status: 404 }));
      await due(db());
      expect(await h.engine.runOnce()).toMatchObject({ synced: 1, cleaned: 1 });
      expect((await pushRow(db(), "m1")).subscription_id).toBe("sub-2");
      expect(h.net.count(sub("sub-1", "DELETE"))).toBe(1);
      expect((await db().query("SELECT FROM notification_cleanup")).rowCount).toBe(0);
    });

    it("renews with one PATCH on reauthorization, never POSTs reauthorize, and keeps only the failed signal", async () => {
      const h = await mailbox();
      await h.engine.runOnce();
      const bound = h.binding();
      await h.store.wakeGraph(bound, "r1", "reauthorizationRequired");
      await h.store.wakeGraph(bound, "r2", "missed");
      h.net.seen.length = 0;
      h.net.on(sub("sub-1", "PATCH"), () => ({ status: 500 }));
      // The failing lifecycle call does not stop polling: the page is fetched and committed.
      expect(await h.engine.runOnce()).toMatchObject({ claimed: 1, synced: 1, failed: 0 });
      expect(h.net.count(isDelta)).toBe(1);
      let row = await jobRow(db(), "m1");
      expect(row.claimed_lifecycle).toEqual(["reauthorizationRequired"]);
      expect(row.failures).toBe(0);
      expect(h.events).toContainEqual({ type: "lifecycle", outcome: "error", provider: "m365", code: "provider_error" });

      const actual = iso(Date.now() + 65 * 3600_000);
      h.net.on(sub("sub-1", "PATCH"), () => ({ status: 200, body: { id: "sub-1", expirationDateTime: actual } }));
      h.net.seen.length = 0;
      await db().query("UPDATE notification_jobs SET due=now()");
      expect(await h.engine.runOnce()).toMatchObject({ synced: 1, failed: 0 });
      const order = h.net.seen.map(r => r.method + " " + r.url.pathname);
      expect(order.slice(0, 2)).toEqual(["PATCH /v1.0/subscriptions/sub-1", "GET /v1.0/me/mailFolders/inbox/messages/delta"]);
      expect(h.net.seen.some(r => r.url.pathname.endsWith("/reauthorize"))).toBe(false);
      row = await jobRow(db(), "m1");
      expect(row).toMatchObject({ lifecycle: [], claimed_lifecycle: [], failures: 0 });
      expect((await pushRow(db(), "m1")).expires_at.toISOString()).toBe(actual);
    });

    it("verifies a removal signal against the real subscription, recreating only when it is gone", async () => {
      const h = await mailbox();
      await h.engine.runOnce();
      const actual = iso(Date.now() + 66 * 3600_000);
      await h.store.wakeGraph(h.binding(), "x1", "subscriptionRemoved");
      h.net.on(sub("sub-1", "GET"), () => ({ status: 200, body: { id: "sub-1", expirationDateTime: actual } }));
      await h.engine.runOnce();
      expect(h.net.count(isCreate)).toBe(1);
      expect((await pushRow(db(), "m1")).expires_at.toISOString()).toBe(actual);
      expect((await jobRow(db(), "m1")).lifecycle).toEqual([]);

      await db().query("UPDATE notification_jobs SET due=now()");
      await h.store.wakeGraph(h.binding(), "x2", "subscriptionRemoved");
      await h.store.wakeGraph(h.binding(), "x3", "reauthorizationRequired");
      h.net.on(sub("sub-1", "GET"), () => ({ status: 404 }));
      h.net.on(sub("sub-1", "DELETE"), () => ({ status: 204 }));
      expect(await h.engine.runOnce()).toMatchObject({ synced: 1, failed: 0, cleaned: 1 });
      expect(h.net.count(isCreate)).toBe(2);
      // Recreated, so there is nothing left to reauthorize on the old subscription.
      expect(h.net.seen.some(r => r.url.pathname.endsWith("/reauthorize"))).toBe(false);
      expect((await pushRow(db(), "m1")).subscription_id).toBe("sub-2");
    });

    it("keeps polling when subscription creation fails (soft) and does not retry for a while", async () => {
      const h = await mailbox();
      h.net.on(isCreate, () => ({ status: 400, body: { error: "validation failed" } }));
      await h.engine.runOnce();
      await due(db());
      expect(await h.engine.runOnce()).toMatchObject({ synced: 1, failed: 0 });
      expect(h.net.count(isCreate)).toBe(1);
      expect(h.net.count(isDelta)).toBe(2);
      expect(h.events).toContainEqual({ type: "push", outcome: "error", provider: "m365" });
      // Only a pending, unbound registration is left behind, and it expires by itself.
      expect(await pushRow(db(), "m1")).toMatchObject({ subscription_id: null, state_hash: expect.any(String) });
    });

    it("does not delete a just-created subscription when binding lost the opt-in (recheck rejects)", async () => {
      const h = await mailbox();
      let nonce = "";
      h.net.on(isCreate, async r => {
        nonce = (r.body as Record<string, string>).notificationUrl!.split("/").at(-1)!;
        expect((await h.hook({ method: "POST", nonce, validationToken: "t" })).status).toBe(200);
        await h.store.configure(grantFor("u"), "m1", false);
        return { status: 201, body: { id: "sub-x", expirationDateTime: iso(Date.now() + 66 * 3600_000) } };
      });
      expect(await h.engine.runOnce()).toMatchObject({ failed: 1, synced: 0 });
      expect(h.net.count(sub("sub-x", "DELETE"))).toBe(0);
      expect(await pushRow(db(), "m1")).toBeUndefined();
      expect(await h.store.pendingGraph(nonce)).toBe(false);
    });

    it("removes the remote subscription of an opted-out mailbox through a rechecked tombstone", async () => {
      const h = await mailbox();
      await h.engine.runOnce();
      await h.store.configure(grantFor("u"), "m1", false);
      const tomb = (await db().query("SELECT * FROM notification_cleanup")).rows[0];
      expect(tomb).toMatchObject({ provider: "m365", subscription_id: "sub-1", tenant });
      expect(JSON.stringify(tomb)).not.toContain(h.state());
      h.net.on(sub("sub-1", "DELETE"), () => ({ status: 500 }));
      expect(await h.engine.runOnce()).toMatchObject({ cleaned: 0, cleanupFailed: 1 });
      expect((await db().query("SELECT failures FROM notification_cleanup")).rows[0].failures).toBe(1);
      h.net.on(sub("sub-1", "DELETE"), () => ({ status: 204 }));
      await db().query("UPDATE notification_cleanup SET due=now()");
      expect(await h.engine.runOnce()).toMatchObject({ cleaned: 1 });
      expect((await db().query("SELECT FROM notification_cleanup")).rowCount).toBe(0);
    });
  });

  describe("alerts, prune and the loop", () => {
    async function telegramMailbox(over = {}) {
      await addAccount(db(), "u", "g1", "gmail", "a@example.test");
      await db().query("UPDATE users SET telegram_user_id='123',telegram_chat='123' WHERE user_id='u'");
      const alert = vi.fn(async (_t: unknown, _s: AbortSignal): Promise<"ok" | "error" | "unknown" | void> => "ok");
      const h = harness(db(), { google: undefined, graph: undefined, alert, ...over });
      await optIn(h.store, "u", "g1", true);
      h.net.on(isProfile, () => ({ status: 200, body: { historyId: "100" } }));
      await h.engine.runOnce();
      return { ...h, alert };
    }
    const outcomes = async () => (await db().query("SELECT result FROM audit_log WHERE tool='notification_alert' ORDER BY id")).rows.map(r => r.result);
    const arrival = (h: { net: FakeNet }, id: string) => h.net.on(isHistory, () => ({ status: 200, body: {
      history: [{ messagesAdded: [{ message: { id, labelIds: ["INBOX"] } }] }], historyId: "200" } }));

    it("sends one generic alert to the bound chat and records the outcome", async () => {
      const h = await telegramMailbox();
      expect(h.alert).not.toHaveBeenCalled();
      arrival(h, "m1");
      await due(db());
      await h.engine.runOnce();
      expect(h.alert).toHaveBeenCalledTimes(1);
      const [target, signal] = h.alert.mock.calls[0]!;
      expect(target).toEqual({ userId: "u", accountId: "g1", chat: "123" });
      expect(signal).toBeInstanceOf(AbortSignal);
      expect(JSON.stringify(target)).not.toMatch(/m1|example\.test/);
      expect(await outcomes()).toEqual(["pending", "ok"]);
    });

    it("calls takeAlert after empty successful pages too", async () => {
      const h = await telegramMailbox();
      await db().query("UPDATE notification_jobs SET alert_pending=true,alert_after=now(),due=now()");
      h.net.on(isHistory, () => ({ status: 200, body: { historyId: "110" } }));
      expect(await h.engine.runOnce()).toMatchObject({ synced: 1 });
      expect(await eventIds(db(), "g1")).toEqual([]);
      expect(h.alert).toHaveBeenCalledTimes(1);
      // Throttled for a minute afterwards.
      await db().query("UPDATE notification_jobs SET alert_pending=true,due=now()");
      await h.engine.runOnce();
      expect(h.alert).toHaveBeenCalledTimes(1);
    });

    it("maps callback failures to outcomes and never lets them stop the engine", async () => {
      const h = await telegramMailbox();
      const outcome = async (result: () => Promise<"ok" | "error" | "unknown" | void>) => {
        h.alert.mockImplementationOnce(result);
        await db().query("UPDATE notification_jobs SET alert_pending=true,alert_after=now(),due=now()");
        h.net.on(isHistory, () => ({ status: 200, body: { historyId: "110" } }));
        expect(await h.engine.runOnce()).toMatchObject({ synced: 1 });
      };
      await outcome(async () => { throw new Error("telegram down"); });
      await outcome(async () => "unknown");
      await outcome(async () => undefined);
      await outcome((async () => "weird") as never);
      expect((await outcomes()).filter(r => r !== "pending")).toEqual(["error", "unknown", "ok", "unknown"]);
    });

    it("leaves alerts untouched when no callback is configured", async () => {
      const h = await telegramMailbox({ alert: undefined });
      arrival(h, "m1");
      await due(db());
      await h.engine.runOnce();
      expect((await jobRow(db(), "g1")).alert_pending).toBe(true);
      expect(await outcomes()).toEqual([]);
    });

    it("prunes expired rows with the repository", async () => {
      const h = await telegramMailbox({ pruneMs: 1000 });
      await db().query("INSERT INTO notification_events(user_id,account_id,message_id,expires_at) VALUES('u','g1','old',now()-interval '1 day'),('u','g1','live',now()+interval '1 day')");
      await new Promise(r => setTimeout(r, 1100));
      await h.engine.runOnce();
      expect(await eventIds(db(), "g1")).toEqual(["live"]);
      expect(h.events).toContainEqual({ type: "prune", outcome: "ok" });
    });

    it("runs a cancellable loop that stops cleanly", async () => {
      const h = await telegramMailbox({ tickMs: 100 });
      h.engine.start();
      h.engine.start();
      arrival(h, "m9");
      await due(db());
      await vi.waitFor(async () => expect(await eventIds(db(), "g1")).toEqual(["g1:m9"]), { timeout: 5000 });
      await h.engine.stop();
      const calls = h.net.seen.length;
      await due(db());
      await new Promise(r => setTimeout(r, 400));
      expect(h.net.seen.length).toBe(calls);
      await h.engine.stop();
    });

    it("stops promptly even while a provider call hangs", async () => {
      const h = await telegramMailbox({ tickMs: 100 });
      h.net.on(isHistory, () => new Promise<Response>(() => undefined));
      await due(db());
      h.engine.start();
      await vi.waitFor(() => expect(h.net.count(isHistory)).toBe(1), { timeout: 5000 });
      const started = Date.now();
      await h.engine.stop();
      expect(Date.now() - started).toBeLessThan(2000);
    });
  });

  describe("fresh scoped credentials from the real CredentialService", () => {
    async function seeded() {
      await addAccount(db(), "u", "g1", "gmail", "a@example.test");
      const blob = encryptCredentials(MASTER_KEY, "g1", { kind: "oauth2", provider: "gmail", subject: "sub-1",
        accessToken: "stale-token", refreshToken: "refresh-token", expiresAt: Date.now() - 1000 });
      await db().query("UPDATE accounts SET credentials=$1 WHERE account_id='g1'", [blob]);
      const tokens = new FakeNet();
      tokens.on(r => r.url.href === GOOGLE_TOKEN, () => ({ status: 200, body: { access_token: "fresh-token", expires_in: 3600, token_type: "Bearer",
        scope: "openid https://www.googleapis.com/auth/gmail.readonly" } }));
      const service = new CredentialService({ store: new Store(db()), redis: new FakeRedis(), clients: CLIENTS, masterKey: MASTER_KEY, fetchImpl: tokens.fetchImpl });
      const h = harness(db(), { google: undefined, graph: undefined, credentials: service });
      await optIn(h.store, "u", "g1");
      h.net.on(isProfile, () => ({ status: 200, body: { historyId: "100" } }));
      return { ...h, tokens };
    }

    it("refreshes an expired token and uses the fresh one", async () => {
      const h = await seeded();
      expect(await h.engine.runOnce()).toMatchObject({ synced: 1 });
      expect(h.tokens.count(r => r.url.href === GOOGLE_TOKEN)).toBe(1);
      expect(h.net.seen[0]!.auth).toBe("Bearer fresh-token");
    });

    it("makes no provider call when the owner changed while the token was refreshing", async () => {
      const h = await seeded();
      h.tokens.on(r => r.url.href === GOOGLE_TOKEN, async () => {
        await db().query("UPDATE users SET disabled_at=now() WHERE user_id='u'");
        return { status: 200, body: { access_token: "fresh-token", expires_in: 3600, token_type: "Bearer", scope: "openid https://www.googleapis.com/auth/gmail.readonly" } };
      });
      expect(await h.engine.runOnce()).toMatchObject({ failed: 1 });
      expect(h.tokens.count(r => r.url.href === GOOGLE_TOKEN)).toBe(1);
      expect(h.net.seen).toHaveLength(0);
    });
  });
});
