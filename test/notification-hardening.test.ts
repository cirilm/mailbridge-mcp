/** Regressions for the C amendment: claim slots, lifecycle isolation, single-PATCH renewal, baseline, replay, alert bounds. */
import { getEventListeners } from "node:events";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createGraphHookHandler } from "../src/notifications/graph-hook.js";
import { GRAPH_RESOURCE } from "../src/notifications/graph.js";
import { abortableSleep } from "../src/notifications/sleep.js";
import { bin, privatePostgres } from "./private-postgres.js";
import {
  addAccount, due, eventIds, grantFor, harness, hookBase, iso, jobRow, optIn, pushRow, reset, tenant, TOKEN,
} from "./notification-fixtures.js";

const G = "https://gmail.googleapis.com/gmail/v1/users/me/";
const GRAPH = "https://graph.microsoft.com/v1.0/";
const DELTA = GRAPH + "me/mailFolders/inbox/messages/delta";
const isHistory = (r: { url: URL }) => r.url.href.startsWith(G + "history");
const isProfile = (r: { url: URL }) => r.url.href.startsWith(G + "profile");
const isDelta = (r: { url: URL }) => r.url.pathname.endsWith("/messages/delta");
const isCreate = (r: { method: string; url: URL }) => r.method === "POST" && r.url.href === GRAPH + "subscriptions";
const sub = (id: string, m?: string) => (r: { method: string; url: URL }) => (m === undefined || r.method === m) && r.url.href === GRAPH + "subscriptions/" + id;
const isReauthorize = (r: { url: URL }) => r.url.pathname.endsWith("/reauthorize");
const pause = (ms: number) => new Promise<void>(r => setTimeout(r, ms));
const hour = 3600_000;

describe("bounded replay hints per individual Graph notification", () => {
  const nonce = "n".repeat(43);
  const state = "s".repeat(43);
  function hook() {
    const repository = { pendingGraph: vi.fn(async () => true), wakeGraph: vi.fn(async () => 1) };
    const handle = createGraphHookHandler({ repository });
    const post = (resources: string[], over: Record<string, unknown> = {}) => handle({
      method: "POST", nonce, contentType: "application/json",
      body: JSON.stringify({ value: resources.map(resource => ({ subscriptionId: "sub-1", tenantId: tenant, clientState: state,
        changeType: "created", resource, ...over })) }),
    });
    const hints = () => repository.wakeGraph.mock.calls.map(c => (c as unknown as [unknown, string])[1]);
    return { repository, post, hints };
  }

  it("gives each notification the same hint whatever it is batched with or in what order", async () => {
    const h = hook();
    await h.post(["A", "B"]);
    const [a, b] = [...h.hints()].sort();
    h.repository.wakeGraph.mockClear();
    await h.post(["A"]);
    expect(h.hints()).toHaveLength(1);
    const alone = h.hints()[0]!;
    h.repository.wakeGraph.mockClear();
    await h.post(["B", "A", "A"]);
    expect([...h.hints()].sort()).toEqual([a, b]);
    expect(h.hints()).toEqual([a, b]); // deterministic order, so the same calls whatever the arrival order
    expect([a, b]).toContain(alone);
    h.repository.wakeGraph.mockClear();
    await h.post(["C", "A"]);
    expect(h.hints()).toHaveLength(2);
    expect(h.hints()).toContain(alone);
    expect(h.hints().filter(x => x !== alone)[0]).not.toBe(b);
  });

  it("separates event kinds and subscriptions, and bounds repository calls per request", async () => {
    const h = hook();
    await h.post(["A"]);
    await h.post(["A"], { changeType: undefined, lifecycleEvent: "missed" });
    expect(new Set(h.hints()).size).toBe(2);
    h.repository.wakeGraph.mockClear();
    expect((await h.post(Array.from({ length: 400 }, (_, i) => "R" + i))).status).toBe(202);
    expect(h.repository.wakeGraph).toHaveBeenCalledTimes(32);
    expect(new Set(h.hints()).size).toBe(32);
    h.repository.wakeGraph.mockClear();
    // Two groups share the budget round robin, so neither starves the other.
    const many = Array.from({ length: 100 }, (_, i) => ({ subscriptionId: i % 2 ? "sub-2" : "sub-1", tenantId: tenant, clientState: state,
      changeType: "created", resource: "R" + i }));
    await createGraphHookHandler({ repository: h.repository })({ method: "POST", nonce, contentType: "application/json", body: JSON.stringify({ value: many }) });
    const bySub = h.repository.wakeGraph.mock.calls.map(c => (c as unknown as [{ subscriptionId: string }])[0].subscriptionId);
    expect(bySub).toHaveLength(32);
    expect(bySub.filter(x => x === "sub-1")).toHaveLength(16);
  });
});

describe("abortable sleep", () => {
  it("leaves no listener behind after a normal timer, an abort or an already aborted signal", async () => {
    const live = new AbortController();
    for (let i = 0; i < 13; i++) await abortableSleep(5, live.signal);
    expect(getEventListeners(live.signal, "abort")).toHaveLength(0);
    const pending = abortableSleep(60_000, live.signal);
    expect(getEventListeners(live.signal, "abort")).toHaveLength(1);
    live.abort();
    await pending;
    expect(getEventListeners(live.signal, "abort")).toHaveLength(0);
    const started = Date.now();
    await abortableSleep(60_000, live.signal);
    expect(Date.now() - started).toBeLessThan(100);
    expect(getEventListeners(live.signal, "abort")).toHaveLength(0);
  });
});

describe.skipIf(!bin)("notification engine amendment over a private PostgreSQL", () => {
  const pool = privatePostgres();
  const db = () => pool();
  beforeEach(async () => { await reset(db()); });

  async function gmailJobs(n: number) {
    for (let i = 1; i <= n; i++) await addAccount(db(), "u", "g" + i, "gmail", `a${i}@example.test`);
  }
  const optInAll = async (store: Parameters<typeof optIn>[0], n: number) => { for (let i = 1; i <= n; i++) await optIn(store, "u", "g" + i); };

  describe("claim limits, free slots and deadlines", () => {
    it("claims only the requested number, rejects invalid limits and keeps the no-argument form", async () => {
      await gmailJobs(5);
      const h = harness(db(), { google: undefined, graph: undefined }, { batch: 3 });
      await optInAll(h.store, 5);
      expect(h.store.capacity).toBe(3);
      for (const bad of [0, -1, 1.5, 4, NaN, Infinity, "2" as never, null as never]) {
        await expect(h.store.claim(bad), String(bad)).rejects.toThrow();
        await expect(h.store.claimCleanup(bad), String(bad)).rejects.toThrow();
      }
      expect(await h.store.claim(2)).toHaveLength(2);
      expect(await h.store.claim()).toHaveLength(3);
      expect(await h.store.claim()).toHaveLength(0);
      expect(await h.store.claimCleanup()).toEqual([]);
      expect(await h.store.claimCleanup(1)).toEqual([]);
    });

    it("asks for free slots only and starts every claimed job at once", async () => {
      await gmailJobs(5);
      const h = harness(db(), { google: undefined, graph: undefined, concurrency: 2 });
      await optInAll(h.store, 5);
      const asked: number[] = [];
      const claimedAt = new Map<string, number>();
      const startedAt = new Map<string, number>();
      const real = h.store.claim.bind(h.store);
      (h.store as { claim: unknown }).claim = async (limit?: number) => {
        const at = Date.now();
        asked.push(limit!);
        const jobs = await real(limit);
        for (const job of jobs) claimedAt.set(job.accountId, at);
        return jobs;
      };
      h.creds.credentialsFor.mockImplementation(async (_u, account) => {
        if (!startedAt.has(account.accountId)) startedAt.set(account.accountId, Date.now());
        return { accessToken: TOKEN };
      });
      let inflight = 0, most = 0;
      h.net.on(isProfile, async () => {
        most = Math.max(most, ++inflight);
        await pause(150);
        inflight--;
        return { status: 200, body: { historyId: "100" } };
      });
      expect(await h.engine.runOnce()).toMatchObject({ claimed: 5, synced: 5, failed: 0 });
      expect(asked).toEqual([2, 2, 2]); // the last claim finds one job for its two free slots
      expect(most).toBeLessThanOrEqual(2);
      for (const [id, at] of claimedAt) expect(startedAt.get(id)! - at, id).toBeLessThan(120);
    });

    it("never asks for more than the repository batch, even when it is below the concurrency", async () => {
      await gmailJobs(5);
      const h = harness(db(), { google: undefined, graph: undefined, concurrency: 8 }, { batch: 3 });
      await optInAll(h.store, 5);
      const asked: number[] = [];
      const real = h.store.claim.bind(h.store);
      (h.store as { claim: unknown }).claim = async (limit?: number) => { asked.push(limit!); return real(limit); };
      h.net.on(isProfile, () => ({ status: 200, body: { historyId: "100" } }));
      expect(await h.engine.runOnce()).toMatchObject({ claimed: 3, synced: 3, failed: 0 });
      expect(asked).toEqual([3]);
    });

    it("counts the deadline from before the claim, using the injected clock", async () => {
      await gmailJobs(1);
      let skew = 0;
      const h = harness(db(), { google: undefined, graph: undefined, cycleMs: 1000, now: () => Date.now() + skew });
      await optIn(h.store, "u", "g1");
      const real = h.store.claim.bind(h.store);
      (h.store as { claim: unknown }).claim = async (limit?: number) => { const jobs = await real(limit); skew += 900; return jobs; };
      h.net.on(isProfile, () => new Promise<Response>(() => undefined));
      const started = Date.now();
      expect(await h.engine.runOnce()).toMatchObject({ claimed: 1, failed: 1 });
      expect(Date.now() - started).toBeLessThan(700);
      expect(h.net.count(isProfile)).toBe(1);
      expect((await jobRow(db(), "g1")).failures).toBe(1);

      // A claim that already used the whole budget leaves no time for any provider call.
      await db().query("UPDATE notification_jobs SET due=now()");
      h.net.seen.length = 0;
      (h.store as { claim: unknown }).claim = async (limit?: number) => { const jobs = await real(limit); skew += 1500; return jobs; };
      expect(await h.engine.runOnce()).toMatchObject({ claimed: 1, failed: 1 });
      expect(h.net.seen).toHaveLength(0);
    });

    it("keeps the cycle clear of the lease", () => {
      expect(() => harness(db(), { cycleMs: 100_000 })).not.toThrow();
      for (const bad of [{ cycleMs: 100_001 }, { alertMs: 50 }, { alertMs: 61_000 }]) expect(() => harness(db(), bad), JSON.stringify(bad)).toThrow();
    });
  });

  describe("Graph lifecycle isolation and single PATCH renewal", () => {
    async function mailbox(over = {}) {
      await addAccount(db(), "u", "m1", "m365", "b@example.test");
      let tenantValue = tenant;
      const h = harness(db(), { graph: { notificationBase: hookBase, tenants: async () => tenantValue }, ...over });
      await optIn(h.store, "u", "m1");
      const hook = createGraphHookHandler({ repository: h.store });
      const created: { body: Record<string, string>; nonce: string }[] = [];
      const subs = { n: 0, last: "" };
      h.net.on(isDelta, () => ({ status: 200, body: { value: [], "@odata.deltaLink": DELTA + "?$deltatoken=d1" } }));
      h.net.on(isCreate, async r => {
        const body = r.body as Record<string, string>;
        const nonce = body.notificationUrl!.split("/").at(-1)!;
        const validation = await hook({ method: "POST", nonce, validationToken: "token " + nonce.slice(0, 6) });
        created.push({ body, nonce });
        if (validation.status !== 200) return { status: 400, body: {} };
        return { status: 201, body: { id: "sub-" + ++subs.n, expirationDateTime: (subs.last = iso(Date.now() + 70 * hour)), resource: GRAPH_RESOURCE } };
      });
      const state = () => created.at(-1)!.body.clientState!;
      const bind = (id: string) => ({ tenant, resource: GRAPH_RESOURCE, subscriptionId: id, clientState: state() });
      const signal = (event: "reauthorizationRequired" | "subscriptionRemoved" | "missed", id = "sub-1") => h.store.wakeGraph(bind(id), "sig-" + event + "-" + Math.random(), event);
      const post = (resources: string[], id = "sub-1") => hook({ method: "POST", nonce: created.at(-1)!.nonce, contentType: "application/json",
        body: JSON.stringify({ value: resources.map(resource => ({ subscriptionId: id, tenantId: tenant, clientState: state(), changeType: "created", resource })) }) });
      const near = () => db().query("UPDATE notification_push SET expires_at=now()+interval '2 hours'");
      return { ...h, hook, created, subs, state, signal, post, near, setTenant: (t: string) => { tenantValue = t; } };
    }

    it("keeps polling through three lifecycle failures, retries on the normal cadence and recovers", async () => {
      const h = await mailbox();
      await h.engine.runOnce();
      await h.signal("reauthorizationRequired");
      await h.signal("missed");
      h.net.on(sub("sub-1", "PATCH"), () => ({ status: 503 }));
      h.net.seen.length = 0;
      for (let i = 1; i <= 3; i++) {
        await due(db());
        expect(await h.engine.runOnce()).toMatchObject({ claimed: 1, synced: 1, failed: 0 });
        const row = await jobRow(db(), "m1");
        expect(row.claimed_lifecycle).toEqual(["reauthorizationRequired"]);
        expect(row.failures).toBe(0);
        expect(row.due.getTime()).toBeGreaterThan(Date.now() + 25_000);
        expect(h.net.count(sub("sub-1", "PATCH"))).toBe(i);
        expect(h.net.count(isDelta)).toBe(i);
        // Not due yet: nothing is claimed, nothing spins.
        expect(await h.engine.runOnce()).toMatchObject({ claimed: 0 });
      }
      expect(h.events.filter(e => e.type === "lifecycle")).toEqual(Array(3).fill({ type: "lifecycle", outcome: "error", provider: "m365", code: "provider_error" }));
      expect(h.net.seen.some(isReauthorize)).toBe(false);

      const actual = iso(Date.now() + 66 * hour);
      h.net.on(sub("sub-1", "PATCH"), () => ({ status: 200, body: { id: "sub-1", expirationDateTime: actual } }));
      await due(db());
      expect(await h.engine.runOnce()).toMatchObject({ synced: 1, failed: 0 });
      expect(await jobRow(db(), "m1")).toMatchObject({ lifecycle: [], claimed_lifecycle: [], failures: 0 });
      expect((await pushRow(db(), "m1")).expires_at.toISOString()).toBe(actual);
      expect(h.net.count(sub("sub-1", "PATCH"))).toBe(4);
      expect(h.net.seen.some(isReauthorize)).toBe(false);
    });

    it("does not spin the loop on a failing lifecycle call", async () => {
      const h = await mailbox({ tickMs: 100 });
      await h.engine.runOnce();
      await h.signal("reauthorizationRequired");
      h.net.on(sub("sub-1", "PATCH"), () => ({ status: 503 }));
      await due(db());
      h.engine.start();
      await vi.waitFor(() => expect(h.net.count(sub("sub-1", "PATCH"))).toBe(1), { timeout: 5000 });
      await pause(700);
      await h.engine.stop();
      expect(h.net.count(sub("sub-1", "PATCH"))).toBe(1);
    });

    it("never overwrites a signal that arrives while the claimed ones are being handled", async () => {
      const h = await mailbox();
      await h.engine.runOnce();
      await h.signal("reauthorizationRequired");
      h.net.on(sub("sub-1", "PATCH"), async () => { await h.signal("subscriptionRemoved"); return { status: 503 }; });
      expect(await h.engine.runOnce()).toMatchObject({ synced: 1, failed: 0 });
      let row = await jobRow(db(), "m1");
      expect(row.claimed_lifecycle).toEqual(["reauthorizationRequired"]);
      expect(row.lifecycle).toEqual(["subscriptionRemoved"]);
      expect(row.dirty).toBe(true);

      const actual = iso(Date.now() + 66 * hour);
      h.net.on(sub("sub-1", "PATCH"), () => ({ status: 200, body: { id: "sub-1", expirationDateTime: actual } }));
      h.net.on(sub("sub-1", "GET"), () => ({ status: 200, body: { id: "sub-1", expirationDateTime: iso(Date.now() + 65 * hour) } }));
      h.net.seen.length = 0;
      await due(db());
      expect(await h.engine.runOnce()).toMatchObject({ synced: 1, failed: 0 });
      expect(h.net.seen.map(r => r.method).slice(0, 2)).toEqual(["GET", "PATCH"]);
      row = await jobRow(db(), "m1");
      expect(row).toMatchObject({ lifecycle: [], claimed_lifecycle: [] });
    });

    it("drops a signal after a permanent error and keeps one after a transient error", async () => {
      const h = await mailbox();
      await h.engine.runOnce();
      for (const status of [400, 403, 409]) {
        await h.signal("reauthorizationRequired");
        h.net.on(sub("sub-1", "PATCH"), () => ({ status }));
        h.net.seen.length = 0;
        await due(db());
        expect(await h.engine.runOnce(), String(status)).toMatchObject({ synced: 1, failed: 0 });
        expect(await jobRow(db(), "m1"), String(status)).toMatchObject({ claimed_lifecycle: [], lifecycle: [] });
        expect(h.net.count(sub("sub-1", "PATCH")), String(status)).toBe(1);
      }
      for (const status of [401, 429, 500]) {
        await h.signal("reauthorizationRequired");
        h.net.on(sub("sub-1", "PATCH"), () => ({ status }));
        await due(db());
        await h.engine.runOnce();
        expect((await jobRow(db(), "m1")).claimed_lifecycle, String(status)).toEqual(["reauthorizationRequired"]);
        h.net.on(sub("sub-1", "PATCH"), () => ({ status: 200, body: { id: "sub-1", expirationDateTime: iso(Date.now() + 66 * hour) } }));
        await due(db());
        await h.engine.runOnce();
        expect((await jobRow(db(), "m1")).claimed_lifecycle).toEqual([]);
      }
      expect(h.events.filter(e => e.type === "lifecycle" && e.outcome === "error").length).toBe(6);
      expect(JSON.stringify(h.events)).not.toMatch(/sub-1|example\.test/);
    });

    it("classifies an unusable tenant as permanent and a failing creation as transient", async () => {
      const h = await mailbox();
      await h.engine.runOnce();
      h.net.on(sub("sub-1", "GET"), () => ({ status: 404 }));
      h.net.on(sub("sub-1", "DELETE"), () => ({ status: 204 }));
      h.setTenant("not-a-tenant");
      await h.signal("subscriptionRemoved");
      expect(await h.engine.runOnce()).toMatchObject({ synced: 1, failed: 0 });
      expect(await jobRow(db(), "m1")).toMatchObject({ claimed_lifecycle: [], lifecycle: [] });
      expect(h.events).toContainEqual({ type: "lifecycle", outcome: "error", provider: "m365", code: "policy_blocked" });
      expect(h.net.count(isCreate)).toBe(1);

      await reset(db());
      const t = await mailbox();
      await t.engine.runOnce();
      t.net.on(sub("sub-1", "GET"), () => ({ status: 404 }));
      t.net.on(isCreate, () => ({ status: 503 }));
      await t.signal("subscriptionRemoved");
      await due(db());
      expect(await t.engine.runOnce()).toMatchObject({ synced: 1, failed: 0 });
      expect((await jobRow(db(), "m1")).claimed_lifecycle).toEqual(["subscriptionRemoved"]);
    });

    it("recreates once when the renewal finds the subscription gone", async () => {
      const h = await mailbox();
      await h.engine.runOnce();
      await h.signal("reauthorizationRequired");
      h.net.on(sub("sub-1", "PATCH"), () => ({ status: 404 }));
      h.net.on(sub("sub-1", "DELETE"), () => ({ status: 404 }));
      h.net.seen.length = 0;
      await due(db());
      expect(await h.engine.runOnce()).toMatchObject({ synced: 1, failed: 0, cleaned: 1 });
      expect(h.net.count(sub("sub-1", "PATCH"))).toBe(1);
      expect(h.net.count(isCreate)).toBe(1);
      expect((await pushRow(db(), "m1")).subscription_id).toBe("sub-2");
      expect(await jobRow(db(), "m1")).toMatchObject({ claimed_lifecycle: [], lifecycle: [] });
    });

    it("renews a stale near-expiry subscription exactly once on reauthorization", async () => {
      for (const actualHours of [66, 2]) {
        await reset(db());
        const h = await mailbox();
        await h.engine.runOnce();
        await h.near();
        await h.signal("reauthorizationRequired");
        h.net.on(sub("sub-1", "PATCH"), () => ({ status: 200, body: { id: "sub-1", expirationDateTime: iso(Date.now() + actualHours * hour) } }));
        h.net.seen.length = 0;
        await due(db());
        expect(await h.engine.runOnce(), String(actualHours)).toMatchObject({ synced: 1, failed: 0 });
        expect(h.net.count(sub("sub-1", "PATCH")), String(actualHours)).toBe(1);
        expect(h.net.count(isCreate)).toBe(0);
        expect(h.net.seen.some(isReauthorize)).toBe(false);
      }
    });

    it("does not repeat creation from a stale snapshot when a removal replaced a near-expiry subscription", async () => {
      const h = await mailbox();
      await h.engine.runOnce();
      await h.near();
      await h.signal("subscriptionRemoved");
      await h.signal("reauthorizationRequired");
      h.net.on(sub("sub-1", "GET"), () => ({ status: 404 }));
      h.net.on(sub("sub-1", "DELETE"), () => ({ status: 204 }));
      const before = h.net.count(isCreate);
      // A third creation would be refused. The new binding must survive and no further creation may be attempted.
      let posts = 0;
      const create = h.net.routes[0]!;
      h.net.routes.unshift(r => isCreate(r) && ++posts > 1 ? { status: 409, body: {} } : create(r));
      h.net.seen.length = 0;
      await due(db());
      expect(await h.engine.runOnce()).toMatchObject({ synced: 1, failed: 0, cleaned: 1 });
      expect(h.net.count(isCreate) - 0).toBe(1);
      expect(before).toBe(1);
      expect(h.net.count(sub("sub-1", "PATCH"))).toBe(0);
      expect(h.net.seen.some(isReauthorize)).toBe(false);
      const row = await pushRow(db(), "m1");
      expect(row).toMatchObject({ subscription_id: "sub-2" });
      expect(row.expires_at.toISOString()).toBe(h.subs.last);
      for (let i = 0; i < 2; i++) { await due(db()); await h.engine.runOnce(); }
      expect(h.net.count(isCreate)).toBe(1);
      expect((await pushRow(db(), "m1")).subscription_id).toBe("sub-2");
    });

    it("carries a fresh expiry from a surviving subscription into the reconcile, which renews once", async () => {
      const h = await mailbox();
      await h.engine.runOnce();
      await h.signal("subscriptionRemoved");
      const actual = iso(Date.now() + 70 * hour);
      h.net.on(sub("sub-1", "GET"), () => ({ status: 200, body: { id: "sub-1", expirationDateTime: iso(Date.now() + 2 * hour) } }));
      h.net.on(sub("sub-1", "PATCH"), () => ({ status: 200, body: { id: "sub-1", expirationDateTime: actual } }));
      h.net.seen.length = 0;
      await due(db());
      expect(await h.engine.runOnce()).toMatchObject({ synced: 1, failed: 0 });
      expect(h.net.seen.map(r => r.method)).toEqual(["GET", "GET", "PATCH"]); // GET sub, GET delta, PATCH
      expect(h.net.count(isCreate)).toBe(0);
      expect((await pushRow(db(), "m1")).expires_at.toISOString()).toBe(actual);
    });

    it("records a failed page commit and backs off under the same lease", async () => {
      await addAccount(db(), "u", "g1", "gmail", "a@example.test");
      const probe = harness(db(), { google: undefined, graph: undefined });
      let first = true;
      const repository = Object.assign(Object.create(probe.store), {
        complete: async (...args: Parameters<typeof probe.store.complete>) => {
          if (first && args[1]) { first = false; throw new Error("commit failed"); }
          return probe.store.complete(...args);
        },
      });
      const h = harness(db(), { google: undefined, graph: undefined, repository });
      await optIn(h.store, "u", "g1");
      h.net.on(isProfile, () => ({ status: 200, body: { historyId: "100" } }));
      expect(await h.engine.runOnce()).toMatchObject({ claimed: 1, synced: 0, failed: 1 });
      const row = await jobRow(db(), "g1");
      expect(row).toMatchObject({ failures: 1, lease: null, cursor_value: null });
      expect(row.due.getTime()).toBeGreaterThan(Date.now() + 10_000);
    });

    it("validates retained signals and acknowledges the rest atomically", async () => {
      const h = await mailbox();
      await h.engine.runOnce();
      await h.signal("reauthorizationRequired");
      await h.signal("missed");
      const [job] = await h.store.claim();
      expect(job!.lifecycle.slice().sort()).toEqual(["missed", "reauthorizationRequired"]);
      const page = { cursor: JSON.stringify({ v: 1, p: "m365", m: "delta", u: DELTA + "?$deltatoken=d2", b: 1 }), messageIds: [] };
      for (const bad of [["bogus"], ["subscriptionRemoved"], "missed"]) {
        await expect(h.store.complete(job!, page, bad as never), JSON.stringify(bad)).rejects.toThrow();
      }
      await h.signal("subscriptionRemoved");
      await h.store.complete(job!, page, ["reauthorizationRequired"]);
      expect(await jobRow(db(), "m1")).toMatchObject({ claimed_lifecycle: ["reauthorizationRequired"], lifecycle: ["subscriptionRemoved"], lease: null });
      // A failure keeps the whole claimed set whatever is asked, and no option acknowledges everything.
      const [again] = await h.store.claim();
      await h.store.complete(again!, null, ["reauthorizationRequired"]);
      expect((await jobRow(db(), "m1")).claimed_lifecycle.slice().sort()).toEqual(["reauthorizationRequired", "subscriptionRemoved"]);
      await due(db());
      const [last] = await h.store.claim();
      await h.store.complete(last!, page);
      expect(await jobRow(db(), "m1")).toMatchObject({ claimed_lifecycle: [], lifecycle: [] });
    });

    it("suppresses a replay of any subset of notifications, in any order, with a real store", async () => {
      const h = await mailbox();
      await h.engine.runOnce();
      const quiet = () => db().query("UPDATE notification_jobs SET dirty=false,due=now()+interval '10 minutes'");
      const dirty = async () => (await jobRow(db(), "m1")).dirty as boolean;
      await quiet();
      await h.post(["A", "B"]);
      expect(await dirty()).toBe(true);
      for (const replay of [["A"], ["B", "A"], ["A", "B"], ["B"]]) {
        await quiet();
        expect((await h.post(replay)).status).toBe(202);
        expect(await dirty(), replay.join()).toBe(false);
      }
      await quiet();
      await h.post(["B", "C"]);
      expect(await dirty()).toBe(true);
      await quiet();
      await h.post(["C", "A", "B"]);
      expect(await dirty()).toBe(false);
    });
  });

  describe("Graph delta baseline", () => {
    const deltaLink = (t: string) => DELTA + "?$deltatoken=" + t;
    const nextLink = (t: string) => DELTA + "?$skiptoken=" + t;
    const item = (id: string, ageMs = 0) => ({ id, receivedDateTime: iso(Date.now() - ageMs) });
    async function mailbox() {
      await addAccount(db(), "u", "m1", "m365", "b@example.test");
      const h = harness(db(), { graph: undefined });
      await optIn(h.store, "u", "m1");
      return h;
    }

    it("never reports a message received before the baseline when delta returns it again, and still reports new mail", async () => {
      for (const inBaseline of [true, false]) {
        await reset(db());
        const h = await mailbox();
        h.net.on(isDelta, () => ({ status: 200, body: { value: inBaseline ? [item("pre", 60_000)] : [], "@odata.deltaLink": deltaLink("d1") } }));
        await h.engine.runOnce();
        const b = JSON.parse((await jobRow(db(), "m1")).cursor_value).b as number;
        expect(b).toBeGreaterThan(Date.now() - 5000);
        const pre = item("pre", 60_000);
        h.net.on(isDelta, () => ({ status: 200, body: { value: [pre, item("also-pre", 90_000), item("fresh")], "@odata.deltaLink": deltaLink("d2") } }));
        await due(db());
        await h.engine.runOnce();
        expect(await eventIds(db(), "m1"), String(inBaseline)).toEqual(["m1:fresh"]);
      }
    });

    it("discards IDs gathered before a 410 and restarts silently", async () => {
      const h = await mailbox();
      h.net.on(isDelta, () => ({ status: 200, body: { value: [], "@odata.deltaLink": deltaLink("d1") } }));
      await h.engine.runOnce();
      h.net.on(isDelta, r => r.url.search.includes("skiptoken=s2") ? { status: 410, body: { error: { code: "syncStateNotFound" } } }
        : r.url.search.includes("deltatoken=d1") ? { status: 200, body: { value: [item("stale1"), item("stale2")], "@odata.nextLink": nextLink("s2") } }
          : { status: 200, body: { value: [item("existing")], "@odata.deltaLink": deltaLink("d9") } });
      await due(db());
      expect(await h.engine.runOnce()).toMatchObject({ synced: 1, failed: 0 });
      expect(await eventIds(db(), "m1")).toEqual([]);
      expect(JSON.parse((await jobRow(db(), "m1")).cursor_value)).toMatchObject({ m: "delta", u: deltaLink("d9") });
      expect((await jobRow(db(), "m1")).failures).toBe(0);
      // New mail after the restart still works.
      h.net.on(isDelta, () => ({ status: 200, body: { value: [item("after")], "@odata.deltaLink": deltaLink("d10") } }));
      await due(db());
      await h.engine.runOnce();
      expect(await eventIds(db(), "m1")).toEqual(["m1:after"]);
    });
  });

  describe("alert callbacks and shutdown", () => {
    async function telegramMailbox(over = {}) {
      await addAccount(db(), "u", "g1", "gmail", "a@example.test");
      await db().query("UPDATE users SET telegram_user_id='123',telegram_chat='123' WHERE user_id='u'");
      const alert = vi.fn(async (_t: unknown, _s: AbortSignal): Promise<"ok" | "error" | "unknown" | void> => "ok");
      const h = harness(db(), { google: undefined, graph: undefined, alert, ...over });
      await optIn(h.store, "u", "g1", true);
      h.net.on(isProfile, () => ({ status: 200, body: { historyId: "100" } }));
      await h.engine.runOnce();
      h.net.on(isHistory, () => ({ status: 200, body: { historyId: "110" } }));
      return { ...h, alert };
    }
    const outcomes = async () => (await db().query("SELECT result FROM audit_log WHERE tool='notification_alert' ORDER BY id")).rows.map(r => r.result);
    const pending = () => db().query("UPDATE notification_jobs SET alert_pending=true,alert_after=now(),due=now()");

    it("stops waiting for a callback that ignores cancellation and records an unknown outcome without retrying", async () => {
      const h = await telegramMailbox({ alertMs: 300 });
      let late: (() => void) | undefined;
      h.alert.mockImplementation(() => new Promise((_resolve, reject) => { late = () => reject(new Error("late failure")); }));
      await pending();
      const started = Date.now();
      expect(await h.engine.runOnce()).toMatchObject({ synced: 1, failed: 0 });
      expect(Date.now() - started).toBeGreaterThanOrEqual(250);
      expect(Date.now() - started).toBeLessThan(2500);
      expect(await outcomes()).toEqual(["pending", "unknown"]);
      expect(h.events.filter(e => e.type === "alert")).toEqual([{ type: "alert", outcome: "error" }]);
      expect((await jobRow(db(), "g1")).alert_pending).toBe(false);
      late!(); // The abandoned call fails afterwards: nothing may surface or be retried.
      await pause(100);
      expect(h.alert).toHaveBeenCalledTimes(1);
      await due(db());
      await h.engine.runOnce();
      expect(h.alert).toHaveBeenCalledTimes(1);
    });

    it("stops promptly at shutdown while a callback ignores cancellation", async () => {
      const h = await telegramMailbox({ tickMs: 100 });
      h.alert.mockImplementation(() => new Promise(() => undefined));
      await pending();
      h.engine.start();
      await vi.waitFor(() => expect(h.alert).toHaveBeenCalledTimes(1), { timeout: 5000 });
      const started = Date.now();
      await h.engine.stop();
      expect(Date.now() - started).toBeLessThan(1500);
      expect(await outcomes()).toEqual(["pending", "unknown"]);
      expect(h.alert.mock.calls[0]![1].aborted).toBe(true);
    });

    it("does not start an alert once shutdown began and leaves it pending", async () => {
      const h = await telegramMailbox({ tickMs: 100 });
      await pending();
      const stop = new AbortController();
      h.net.on(isHistory, () => { stop.abort(); return { status: 200, body: { historyId: "110" } }; });
      await h.engine.runOnce(stop.signal);
      expect(h.alert).not.toHaveBeenCalled();
      expect((await jobRow(db(), "g1")).alert_pending).toBe(true);
    });

    it("keeps the loop's abort listeners bounded across many ticks", async () => {
      await db().query("DELETE FROM accounts");
      const h = harness(db(), { google: undefined, graph: undefined, tickMs: 100 });
      const net = { added: 0, removed: 0 };
      const add = EventTarget.prototype.addEventListener, remove = EventTarget.prototype.removeEventListener;
      const spyAdd = vi.spyOn(EventTarget.prototype, "addEventListener").mockImplementation(function (this: EventTarget, ...args: Parameters<typeof add>) {
        if (this instanceof AbortSignal && args[0] === "abort") net.added++;
        return add.apply(this, args);
      });
      const spyRemove = vi.spyOn(EventTarget.prototype, "removeEventListener").mockImplementation(function (this: EventTarget, ...args: Parameters<typeof remove>) {
        if (this instanceof AbortSignal && args[0] === "abort") net.removed++;
        return remove.apply(this, args);
      });
      try {
        h.engine.start();
        await pause(1250);
        expect(net.added - net.removed).toBeLessThanOrEqual(2);
        await h.engine.stop();
        expect(net.added).toBeGreaterThanOrEqual(10);
      } finally { spyAdd.mockRestore(); spyRemove.mockRestore(); }
    });
  });
});

void grantFor; void eventIds;
