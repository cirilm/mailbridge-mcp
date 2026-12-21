import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { bin, privatePostgres } from "./private-postgres.js";
import {
  addAccount, due, eventIds, grantFor, harness, iso, jobRow, optIn, reset, respond, TOKEN,
} from "./notification-fixtures.js";

const G = "https://gmail.googleapis.com/gmail/v1/users/me/";
const GRAPH = "https://graph.microsoft.com/v1.0/";
const DELTA = GRAPH + "me/mailFolders/inbox/messages/delta";
const isHistory = (r: { url: URL }) => r.url.href.startsWith(G + "history");
const isProfile = (r: { url: URL }) => r.url.href.startsWith(G + "profile");
const isDelta = (r: { url: URL }) => r.url.pathname.endsWith("/messages/delta");
const added = (...ids: string[]) => ({ messagesAdded: ids.map(id => ({ message: { id, labelIds: ["INBOX"] } })) });

describe.skipIf(!bin)("polling engine over a private PostgreSQL", () => {
  const pool = privatePostgres();
  const db = () => pool();
  beforeAll(async () => { await reset(db()); });
  beforeEach(async () => { await reset(db()); });

  describe("Gmail history", () => {
    async function mailbox(over = {}) {
      await addAccount(db(), "u", "g1", "gmail", "a@example.test");
      const h = harness(db(), { google: undefined, ...over });
      await optIn(h.store, "u", "g1");
      h.net.on(isProfile, () => ({ status: 200, body: { emailAddress: "a@example.test", historyId: "100" } }));
      return h;
    }

    it("baselines silently, then reports only opaque IDs across bounded pages", async () => {
      const h = await mailbox();
      expect(await h.engine.runOnce()).toMatchObject({ claimed: 1, synced: 1, failed: 0 });
      expect(h.net.count(isHistory)).toBe(0);
      expect(await eventIds(db(), "g1")).toEqual([]);
      expect(JSON.parse((await jobRow(db(), "g1")).cursor_value)).toEqual({ v: 1, p: "gmail", h: "100" });

      h.net.on(isHistory, r => r.url.searchParams.get("pageToken") === "p2"
        ? { status: 200, body: { history: [added("m2", "m1")], historyId: "160" } }
        : { status: 200, body: { history: [added("m1")], nextPageToken: "p2", historyId: "150" } });
      await due(db());
      await h.engine.runOnce();
      expect((await eventIds(db(), "g1")).sort()).toEqual(["g1:m1", "g1:m2"]);
      const [first, second] = h.net.seen.filter(isHistory);
      expect(Object.fromEntries(first!.url.searchParams)).toEqual({ startHistoryId: "100", historyTypes: "messageAdded", labelId: "INBOX", maxResults: "100" });
      expect(second!.url.searchParams.get("startHistoryId")).toBe("100");
      expect(first!.auth).toBe("Bearer " + TOKEN);
      expect(JSON.parse((await jobRow(db(), "g1")).cursor_value).h).toBe("160");

      // Identical history again, and an empty one: nothing new, cursor never moves backwards.
      h.net.on(isHistory, () => ({ status: 200, body: { history: [added("m1")], historyId: "155" } }));
      await due(db());
      await h.engine.runOnce();
      expect((await eventIds(db(), "g1")).sort()).toEqual(["g1:m1", "g1:m2"]);
      expect(JSON.parse((await jobRow(db(), "g1")).cursor_value).h).toBe("160");
      expect(h.net.unrouted).toBe(0);
      expect(h.creds.credentialsFor).toHaveBeenCalledWith("u", expect.objectContaining({ accountId: "g1", provider: "gmail" }));
    });

    it("limits requests per cycle and continues with the page token", async () => {
      const h = await mailbox();
      await h.engine.runOnce();
      let n = 0;
      h.net.on(isHistory, () => ({ status: 200, body: { history: [added("p" + ++n)], nextPageToken: "t" + n, historyId: "500" } }));
      await due(db());
      await h.engine.runOnce();
      expect(h.net.count(isHistory)).toBe(8);
      const row = await jobRow(db(), "g1");
      expect(JSON.parse(row.cursor_value)).toEqual({ v: 1, p: "gmail", h: "100", t: "t8" });
      expect(row.due.getTime()).toBeLessThanOrEqual(Date.now() + 1000);
      expect((await eventIds(db(), "g1"))).toHaveLength(8);
    });

    it("splits one oversized history page without losing or repeating IDs", async () => {
      const h = await mailbox();
      await h.engine.runOnce();
      const all = Array.from({ length: 1100 }, (_, i) => "x" + i);
      h.net.on(isHistory, () => ({ status: 200, body: { history: [added(...all.slice(0, 400)), added(...all.slice(400))], historyId: "300" } }));
      await due(db());
      await h.engine.runOnce();
      expect(await eventIds(db(), "g1")).toHaveLength(500);
      expect(JSON.parse((await jobRow(db(), "g1")).cursor_value)).toEqual({ v: 1, p: "gmail", h: "100", s: 500 });
      await due(db());
      await h.engine.runOnce();
      await due(db());
      await h.engine.runOnce();
      const stored = await eventIds(db(), "g1");
      expect([...stored].sort()).toEqual(all.map(id => "g1:" + id).sort());
      expect(JSON.parse((await jobRow(db(), "g1")).cursor_value)).toEqual({ v: 1, p: "gmail", h: "300" });
    });

    it("leaves a page unconsumed when it would overflow the 500 IDs and resumes at that page", async () => {
      const h = await mailbox();
      await h.engine.runOnce();
      const page = (n: number) => added(...Array.from({ length: 300 }, (_, i) => `q${n}-${i}`));
      h.net.on(isHistory, r => {
        const token = r.url.searchParams.get("pageToken");
        return token === "t2" ? { status: 200, body: { history: [page(2)], historyId: "300" } }
          : { status: 200, body: { history: [page(1)], nextPageToken: "t2", historyId: "250" } };
      });
      await due(db());
      await h.engine.runOnce();
      expect(await eventIds(db(), "g1")).toHaveLength(300);
      expect(JSON.parse((await jobRow(db(), "g1")).cursor_value)).toEqual({ v: 1, p: "gmail", h: "100", t: "t2" });
      await due(db());
      await h.engine.runOnce();
      expect(new Set(await eventIds(db(), "g1")).size).toBe(600);
      expect(JSON.parse((await jobRow(db(), "g1")).cursor_value)).toEqual({ v: 1, p: "gmail", h: "300" });
    });

    it("resyncs silently from the profile when history has expired (404)", async () => {
      const h = await mailbox();
      await h.engine.runOnce();
      h.net.on(isHistory, () => ({ status: 404, body: { error: "private" } }));
      h.net.on(isProfile, () => ({ status: 200, body: { historyId: "900" } }));
      await due(db());
      expect(await h.engine.runOnce()).toMatchObject({ synced: 1, failed: 0 });
      expect(JSON.parse((await jobRow(db(), "g1")).cursor_value).h).toBe("900");
      expect(await eventIds(db(), "g1")).toEqual([]);
      expect((await jobRow(db(), "g1")).failures).toBe(0);
    });

    it("keeps the cursor and backs off on provider failure, with safe events only", async () => {
      const h = await mailbox();
      await h.engine.runOnce();
      const before = (await jobRow(db(), "g1")).cursor_value;
      for (const [status, code] of [[500, "provider_error"], [401, "auth_expired"], [429, "rate_limited"]] as const) {
        h.net.on(isHistory, () => ({ status, body: { message: "leak a@example.test" } }));
        await due(db());
        expect(await h.engine.runOnce()).toMatchObject({ failed: 1, synced: 0 });
        expect(h.events.filter(e => e.type === "sync").at(-1)).toEqual({ type: "sync", outcome: "error", provider: "gmail", code });
        await db().query("UPDATE notification_jobs SET due=now()");
      }
      const row = await jobRow(db(), "g1");
      expect(row.cursor_value).toBe(before);
      expect(row.failures).toBe(3);
      expect(JSON.stringify(h.events)).not.toMatch(/example\.test|leak|synthetic|g1/);
    });

    it("rejects an unusable history response without advancing", async () => {
      const h = await mailbox();
      await h.engine.runOnce();
      const before = (await jobRow(db(), "g1")).cursor_value;
      for (const body of [{ historyId: "x" }, { history: "no", historyId: "5" }, { history: [added("bad id!")], historyId: "5" },
        { history: [added("m1")], historyId: "5", nextPageToken: "a b" }, []]) {
        h.net.on(isHistory, () => ({ status: 200, body }));
        await due(db());
        await h.engine.runOnce();
      }
      expect((await jobRow(db(), "g1")).cursor_value).toBe(before);
      expect(await eventIds(db(), "g1")).toEqual([]);
    });

    it("treats a corrupt or foreign cursor as a reset, not an error", async () => {
      const h = await mailbox();
      await h.engine.runOnce();
      await db().query(`UPDATE notification_jobs SET cursor_value='{"v":1,"p":"imap","y":1,"n":2}',due=now()`);
      expect(await h.engine.runOnce()).toMatchObject({ synced: 1, failed: 0 });
      expect(JSON.parse((await jobRow(db(), "g1")).cursor_value)).toEqual({ v: 1, p: "gmail", h: "100" });
    });
  });

  describe("Microsoft Graph delta", () => {
    const base = Date.now();
    async function mailbox(over = {}) {
      await addAccount(db(), "u", "m1", "m365", "b@example.test");
      const h = harness(db(), { graph: undefined, ...over });
      await optIn(h.store, "u", "m1");
      return h;
    }
    const item = (id: string, ageMs = 0) => ({ id, receivedDateTime: iso(Date.now() - ageMs) });
    const deltaLink = (t: string) => DELTA + "?$deltatoken=" + t;
    const nextLink = (t: string) => DELTA + "?$skiptoken=" + t;

    it("baselines silently in a bounded window, then reports only newly received messages", async () => {
      const h = await mailbox();
      h.net.on(isDelta, () => ({ status: 200, body: { value: [item("old", 5000)], "@odata.deltaLink": deltaLink("d1") } }));
      await h.engine.runOnce();
      const first = h.net.seen[0]!;
      expect(first.url.origin + first.url.pathname).toBe(DELTA);
      expect(first.url.searchParams.get("$select")).toBe("id,receivedDateTime");
      expect(first.url.searchParams.get("$filter")).toMatch(/^receivedDateTime ge 20\d\d-\d\d-\d\dT\d\d:\d\d:\d\dZ$/);
      expect(first.headers.Prefer).toBe("odata.maxpagesize=100");
      expect(await eventIds(db(), "m1")).toEqual([]);
      const cursor = JSON.parse((await jobRow(db(), "m1")).cursor_value);
      expect(cursor).toMatchObject({ v: 1, p: "m365", m: "delta", u: deltaLink("d1") });
      // The reference is the moment before the final baseline request, with no skew allowance.
      expect(cursor.b).toBeLessThanOrEqual(Date.now());
      expect(cursor.b).toBeGreaterThanOrEqual(base);

      h.net.on(r => isDelta(r) && r.url.search.includes("skiptoken=s2"), () => ({ status: 200, body: { value: [item("new2")], "@odata.deltaLink": deltaLink("d2") } }));
      h.net.on(r => isDelta(r) && r.url.search.includes("deltatoken=d1"), () => ({ status: 200, body: {
        value: [item("new1"), item("changed-before-baseline", 10 * 60_000), item("ancient", 20 * 24 * 3600_000), { id: "gone", "@removed": { reason: "deleted" } }],
        "@odata.nextLink": nextLink("s2") } }));
      await due(db());
      await h.engine.runOnce();
      expect((await eventIds(db(), "m1")).sort()).toEqual(["m1:new1", "m1:new2"]);
      expect(h.net.seen.at(-1)!.url.href).toBe(nextLink("s2"));
      expect(JSON.parse((await jobRow(db(), "m1")).cursor_value)).toMatchObject({ m: "delta", u: deltaLink("d2") });
      expect(h.net.unrouted).toBe(0);
    });

    it("walks a multi-page baseline silently and continues across cycles", async () => {
      const h = await mailbox();
      let n = 0;
      h.net.on(isDelta, () => ({ status: 200, body: { value: [item("b" + ++n)], "@odata.nextLink": nextLink("n" + n) } }));
      await h.engine.runOnce();
      expect(h.net.count(isDelta)).toBe(8);
      expect(await eventIds(db(), "m1")).toEqual([]);
      const row = await jobRow(db(), "m1");
      expect(JSON.parse(row.cursor_value)).toMatchObject({ m: "base", u: nextLink("n8") });
      // The reference time is fixed by the first baseline request and kept through the continuation.
      const frozen = JSON.parse(row.cursor_value).b as number;
      expect(frozen).toBeGreaterThan(0);
      expect(JSON.parse(row.cursor_value).x).toHaveLength(8);
      h.net.on(isDelta, () => ({ status: 200, body: { value: [item("late")], "@odata.deltaLink": deltaLink("end") } }));
      await due(db());
      await h.engine.runOnce();
      expect(await eventIds(db(), "m1")).toEqual([]);
      expect(JSON.parse((await jobRow(db(), "m1")).cursor_value)).toMatchObject({ m: "delta", u: deltaLink("end"), b: frozen });
    });

    it("leaves a page unconsumed when it would overflow the 500 IDs and resumes at that page", async () => {
      const h = await mailbox();
      h.net.on(isDelta, () => ({ status: 200, body: { value: [], "@odata.deltaLink": deltaLink("d1") } }));
      await h.engine.runOnce();
      const pageOf = (n: number) => Array.from({ length: 100 }, (_, i) => item(`p${n}-${i}`));
      h.net.on(isDelta, r => {
        const token = /skiptoken=s(\d+)/.exec(r.url.search)?.[1];
        const n = token === undefined ? 1 : Number(token) + 1;
        return { status: 200, body: { value: pageOf(n), ...(n < 7 ? { "@odata.nextLink": nextLink("s" + n) } : { "@odata.deltaLink": deltaLink("d2") }) } };
      });
      await due(db());
      await h.engine.runOnce();
      expect(await eventIds(db(), "m1")).toHaveLength(500);
      expect(JSON.parse((await jobRow(db(), "m1")).cursor_value)).toMatchObject({ m: "delta", u: nextLink("s5") });
      await due(db());
      await h.engine.runOnce();
      expect(new Set(await eventIds(db(), "m1")).size).toBe(700);
      expect(JSON.parse((await jobRow(db(), "m1")).cursor_value)).toMatchObject({ u: deltaLink("d2") });
    });

    it("refuses any continuation that is not the exact Graph delta path and never requests it", async () => {
      const h = await mailbox();
      h.net.on(isDelta, () => ({ status: 200, body: { value: [], "@odata.deltaLink": deltaLink("d1") } }));
      await h.engine.runOnce();
      const before = (await jobRow(db(), "m1")).cursor_value;
      const evil = [
        "https://evil.example.test" + "/v1.0/me/mailFolders/inbox/messages/delta?$skiptoken=a",
        "http://graph.microsoft.com/v1.0/me/mailFolders/inbox/messages/delta?$skiptoken=a",
        "https://graph.microsoft.com@evil.example.test/v1.0/me/mailFolders/inbox/messages/delta?$skiptoken=a",
        "https://graph.microsoft.com/v1.0/me/messages?$skiptoken=a", GRAPH + "subscriptions?$skiptoken=a",
        DELTA + "?$skiptoken=a&$deltatoken=b", DELTA, 12,
      ];
      for (const link of evil) {
        h.net.on(isDelta, () => ({ status: 200, body: { value: [item("x")], "@odata.nextLink": link } }));
        await due(db());
        expect(await h.engine.runOnce()).toMatchObject({ failed: 1 });
        await db().query("UPDATE notification_jobs SET due=now()");
      }
      expect(h.net.seen.every(r => r.url.hostname === "graph.microsoft.com" && r.url.protocol === "https:")).toBe(true);
      expect(h.net.seen.every(r => r.url.pathname === "/v1.0/me/mailFolders/inbox/messages/delta")).toBe(true);
      expect((await jobRow(db(), "m1")).cursor_value).toBe(before);
      expect(await eventIds(db(), "m1")).toEqual([]);
      // A stored cursor that was tampered with is a reset, not a request to an arbitrary URL.
      await db().query(`UPDATE notification_jobs SET cursor_value=$1,failures=0,due=now()`, [JSON.stringify({ v: 1, p: "m365", m: "delta", b: 1, u: "https://evil.example.test/v1.0/me/mailFolders/inbox/messages/delta?$deltatoken=a" })]);
      h.net.on(isDelta, () => ({ status: 200, body: { value: [], "@odata.deltaLink": deltaLink("fresh") } }));
      await h.engine.runOnce();
      expect(h.net.seen.every(r => r.url.hostname === "graph.microsoft.com")).toBe(true);
    });

    it("never follows a redirect", async () => {
      const h = await mailbox();
      h.net.on(isDelta, () => new Response(null, { status: 302, headers: { location: "https://evil.example.test/steal" } }));
      expect(await h.engine.runOnce()).toMatchObject({ failed: 1 });
      expect(h.net.seen).toHaveLength(1);
      expect(h.net.seen[0]!.url.hostname).toBe("graph.microsoft.com");
    });

    it("restarts silently when the delta state expired (410)", async () => {
      const h = await mailbox();
      h.net.on(isDelta, () => ({ status: 200, body: { value: [], "@odata.deltaLink": deltaLink("d1") } }));
      await h.engine.runOnce();
      h.net.on(isDelta, r => r.url.search.includes("deltatoken=d1") ? { status: 410, body: { error: { code: "syncStateNotFound" } } }
        : { status: 200, body: { value: [item("existing")], "@odata.deltaLink": deltaLink("d9") } });
      await due(db());
      expect(await h.engine.runOnce()).toMatchObject({ synced: 1, failed: 0 });
      expect(await eventIds(db(), "m1")).toEqual([]);
      expect(JSON.parse((await jobRow(db(), "m1")).cursor_value)).toMatchObject({ u: deltaLink("d9") });
    });

    it("rejects pages that give both or neither continuation, or malformed items", async () => {
      const h = await mailbox();
      for (const body of [{ value: [] }, { value: [], "@odata.deltaLink": deltaLink("a"), "@odata.nextLink": nextLink("b") },
        { value: [{ id: "bad id" }], "@odata.deltaLink": deltaLink("a") }, { value: {}, "@odata.deltaLink": deltaLink("a") },
        { value: new Array(501).fill({ id: "x" }), "@odata.deltaLink": deltaLink("a") }]) {
        h.net.on(isDelta, () => ({ status: 200, body }));
        await db().query("UPDATE notification_jobs SET due=now()");
        expect(await h.engine.runOnce()).toMatchObject({ failed: 1 });
      }
      expect((await jobRow(db(), "m1")).cursor_value).toBeNull();
    });
  });

  describe("IMAP UIDNEXT with UIDVALIDITY", () => {
    function fakeImap(state: { validity: bigint; next: number; uids: number[] }) {
      const search = vi.fn(async (q: { uid: string }) => {
        const [lo, hi] = q.uid.split(":").map(Number);
        return state.uids.filter(u => u >= lo! && u <= hi!);
      });
      const client = {
        connect: vi.fn(async () => undefined), close: vi.fn(), on: vi.fn(),
        mailboxOpen: vi.fn(async (path: string) => ({ path, uidValidity: state.validity, uidNext: state.next, exists: state.uids.length })),
        search,
      };
      return { client, search };
    }
    async function mailbox(state: { validity: bigint; next: number; uids: number[] }) {
      await addAccount(db(), "u", "i1", "imap", "c@example.test");
      const fake = fakeImap(state);
      const h = harness(db(), { google: undefined, graph: undefined,
        imap: { resolve: async () => ["8.8.8.8"], imap: (() => fake.client) as never },
        credentials: { credentialsFor: vi.fn(async () => ({ username: "c@example.test", host: "imap.example.test", imapPassword: "synthetic" })) } });
      await optIn(h.store, "u", "i1");
      return { ...h, ...fake };
    }

    it("baselines at UIDNEXT, then reports new UIDs as opaque read-tool IDs without fetching mail", async () => {
      const state = { validity: 55n, next: 10, uids: [1, 2, 9] };
      const h = await mailbox(state);
      await h.engine.runOnce();
      expect(h.search).not.toHaveBeenCalled();
      expect(JSON.parse((await jobRow(db(), "i1")).cursor_value)).toEqual({ v: 1, p: "imap", y: 55, n: 10 });
      expect(await eventIds(db(), "i1")).toEqual([]);
      state.next = 13; state.uids.push(10, 12);
      await due(db());
      await h.engine.runOnce();
      expect(h.search).toHaveBeenCalledWith({ uid: "10:12", deleted: false }, { uid: true, strict: true });
      expect(h.client.mailboxOpen).toHaveBeenCalledWith("INBOX", { readOnly: true });
      const ids = await eventIds(db(), "i1");
      expect(ids).toHaveLength(2);
      for (const id of ids) expect(id).toMatch(/^i1:i1\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.55\.(10|12)$/);
      expect(JSON.parse((await jobRow(db(), "i1")).cursor_value)).toEqual({ v: 1, p: "imap", y: 55, n: 13 });
      // Nothing new: the cursor stays and no SEARCH is issued.
      h.search.mockClear();
      await due(db());
      await h.engine.runOnce();
      expect(h.search).not.toHaveBeenCalled();
      expect(await eventIds(db(), "i1")).toHaveLength(2);
    });

    it("baselines silently after a UIDVALIDITY change or an impossible cursor", async () => {
      const state = { validity: 55n, next: 5, uids: [1, 2, 3, 4] };
      const h = await mailbox(state);
      await h.engine.runOnce();
      state.validity = 56n; state.next = 3; state.uids = [1, 2];
      await due(db());
      await h.engine.runOnce();
      expect(h.search).not.toHaveBeenCalled();
      expect(JSON.parse((await jobRow(db(), "i1")).cursor_value)).toEqual({ v: 1, p: "imap", y: 56, n: 3 });
      await db().query(`UPDATE notification_jobs SET cursor_value='{"v":1,"p":"imap","y":56,"n":99}',due=now()`);
      await h.engine.runOnce();
      expect(JSON.parse((await jobRow(db(), "i1")).cursor_value)).toEqual({ v: 1, p: "imap", y: 56, n: 3 });
      expect(await eventIds(db(), "i1")).toEqual([]);
    });

    it("pages large arrivals at 500 IDs with continuation", async () => {
      const state = { validity: 7n, next: 1, uids: [] as number[] };
      const h = await mailbox(state);
      await h.engine.runOnce();
      state.next = 1201; state.uids = Array.from({ length: 1200 }, (_, i) => i + 1);
      for (const expected of [500, 1000, 1200]) {
        await due(db());
        await h.engine.runOnce();
        expect(await eventIds(db(), "i1")).toHaveLength(expected);
      }
      expect(JSON.parse((await jobRow(db(), "i1")).cursor_value).n).toBe(1201);
      expect(new Set(await eventIds(db(), "i1")).size).toBe(1200);
    });

    it("fails closed on credentials that differ from the trusted provision", async () => {
      const h = await mailbox({ validity: 1n, next: 2, uids: [] });
      (h.creds.credentialsFor as unknown as { mockImplementation: unknown });
      const bad = harness(db(), { google: undefined, graph: undefined, imap: { resolve: async () => ["8.8.8.8"], imap: (() => h.client) as never },
        credentials: { credentialsFor: vi.fn(async () => ({ username: "c@example.test", host: "evil.example.test", imapPassword: "synthetic" })) } });
      expect(await bad.engine.runOnce()).toMatchObject({ failed: 1 });
      expect(h.client.connect).not.toHaveBeenCalled();
      await db().query("UPDATE notification_jobs SET due=now()");
      const publicOnly = harness(db(), { google: undefined, graph: undefined, imap: { resolve: async () => ["10.0.0.1"], imap: (() => h.client) as never },
        credentials: { credentialsFor: vi.fn(async () => ({ username: "c@example.test", host: "imap.example.test", imapPassword: "synthetic" })) } });
      expect(await publicOnly.engine.runOnce()).toMatchObject({ failed: 1 });
      expect(h.client.connect).not.toHaveBeenCalled();
    });
  });

  describe("owner, lease and cancellation discipline", () => {
    async function gmail(over = {}) {
      await addAccount(db(), "u", "g1", "gmail", "a@example.test");
      const h = harness(db(), { google: undefined, ...over });
      await optIn(h.store, "u", "g1");
      h.net.on(isProfile, () => ({ status: 200, body: { historyId: "100" } }));
      return h;
    }

    it("rechecks after fresh credentials and makes no provider call once the owner changed", async () => {
      const h = await gmail();
      h.creds.credentialsFor.mockImplementation(async () => {
        await db().query("UPDATE users SET disabled_at=now() WHERE user_id='u'");
        return { accessToken: TOKEN };
      });
      expect(await h.engine.runOnce()).toMatchObject({ claimed: 1, failed: 1, synced: 0 });
      expect(h.net.seen).toHaveLength(0);
      expect(h.events.find(e => e.type === "sync")).toMatchObject({ outcome: "error", code: "policy_blocked" });
    });

    it("stops before the next request when opt-in is withdrawn mid-sync", async () => {
      const h = await gmail();
      await h.engine.runOnce();
      let pages = 0;
      h.net.on(isHistory, async () => {
        if (++pages === 1) await h.store.configure(grantFor("u"), "g1", false);
        return { status: 200, body: { history: [added("m" + pages)], nextPageToken: "t", historyId: "200" } };
      });
      await due(db());
      const result = await h.engine.runOnce();
      // The opt-out removed the job while page one was in flight: no second request, nothing committed.
      expect(h.net.count(isHistory)).toBe(1);
      expect(result).toMatchObject({ synced: 0, failed: 1 });
      expect(await eventIds(db(), "g1")).toEqual([]);
      expect((await db().query("SELECT FROM notification_jobs")).rowCount).toBe(0);
    });

    it("loses the lease cleanly: no further requests and nothing committed", async () => {
      const h = await gmail();
      await h.engine.runOnce();
      let pages = 0;
      h.net.on(isHistory, async () => {
        pages++;
        await db().query("UPDATE notification_jobs SET lease_until=now()-interval '1 second'");
        return { status: 200, body: { history: [added("m1")], nextPageToken: "t", historyId: "200" } };
      });
      await due(db());
      expect(await h.engine.runOnce()).toMatchObject({ failed: 1, synced: 0 });
      expect(pages).toBe(1);
      expect(await eventIds(db(), "g1")).toEqual([]);
    });

    it("fences concurrent engines: one claims, one provider request", async () => {
      const a = await gmail();
      const b = harness(db(), { google: undefined });
      b.net.on(isProfile, () => ({ status: 200, body: { historyId: "100" } }));
      const [x, y] = await Promise.all([a.engine.runOnce(), b.engine.runOnce()]);
      expect(x.claimed + y.claimed).toBe(1);
      expect(a.net.count(isProfile) + b.net.count(isProfile)).toBe(1);
    });

    it("aborts promptly on a hung provider and, when cancelled, leaves the lease to expire", async () => {
      const h = await gmail();
      h.net.on(isProfile, () => new Promise<Response>(() => undefined));
      const stop = new AbortController();
      const run = h.engine.runOnce(stop.signal);
      await vi.waitFor(() => expect(h.net.seen).toHaveLength(1));
      stop.abort();
      expect(await run).toMatchObject({ failed: 1 });
      const row = await jobRow(db(), "g1");
      expect(row.failures).toBe(0);
      expect(row.lease).not.toBeNull();
    });

    it("applies a hard per-job deadline and records an ordinary failure", async () => {
      const h = await gmail({ cycleMs: 1000 });
      h.net.on(isProfile, () => new Promise<Response>(() => undefined));
      const started = Date.now();
      expect(await h.engine.runOnce()).toMatchObject({ failed: 1 });
      expect(Date.now() - started).toBeLessThan(4000);
      const row = await jobRow(db(), "g1");
      expect(row.failures).toBe(1);
      expect(row.lease).toBeNull();
      expect(row.due.getTime()).toBeGreaterThan(Date.now() + 10_000);
    });

    it("validates its own settings", () => {
      const h = harness(db());
      for (const bad of [{ cycleMs: 110_000 }, { cycleMs: 10 }, { concurrency: 0 }, { concurrency: 17 }, { tickMs: 1 }, { pruneMs: 1 }]) {
        expect(() => harness(db(), bad), JSON.stringify(bad)).toThrow();
      }
      expect(h.engine).toBeDefined();
    });
  });
});

void respond;
