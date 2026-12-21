/**
 * Regressions for the second C amendment: partial lifecycle failure, a frozen Graph baseline reference with remembered
 * baseline digests, and shutdown before an alert is dispatched. Synthetic data only: no real service, credential or mailbox.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Account } from "../src/adapters/types.js";
import type { Lifecycle, SyncJob } from "../src/db/notifications.js";
import { decodeCursor, encodeCursor, idDigest } from "../src/notifications/cursor.js";
import { graphFetch, GRAPH_RESOURCE, type GraphContext } from "../src/notifications/graph.js";
import { createGraphHookHandler } from "../src/notifications/graph-hook.js";
import { MAX_BASELINE_DIGESTS, MAX_CURSOR_BYTES, MAX_NEW_AGE_MS, MAX_PAGE_REQUESTS } from "../src/notifications/limits.js";
import { PushManager } from "../src/notifications/push.js";
import { bin, privatePostgres } from "./private-postgres.js";
import { addAccount, due, eventIds, FakeNet, harness, hookBase, iso, jobRow, optIn, reset, tenant, TOKEN } from "./notification-fixtures.js";

const GRAPH = "https://graph.microsoft.com/v1.0/";
const DELTA = GRAPH + "me/mailFolders/inbox/messages/delta";
const deltaLink = (t: string) => DELTA + "?$deltatoken=" + t;
const nextLink = (t: string) => DELTA + "?$skiptoken=" + t;
const isDelta = (r: { url: URL }) => r.url.pathname.endsWith("/messages/delta");
const isHistory = (r: { url: URL }) => r.url.href.startsWith("https://gmail.googleapis.com/gmail/v1/users/me/history");
const isProfile = (r: { url: URL }) => r.url.href.startsWith("https://gmail.googleapis.com/gmail/v1/users/me/profile");
const sub = (id: string, m: string) => (r: { method: string; url: URL }) => r.method === m && r.url.href === GRAPH + "subscriptions/" + id;
const isCreate = (r: { method: string; url: URL }) => r.method === "POST" && r.url.href === GRAPH + "subscriptions";
const pause = (ms: number) => new Promise<void>(r => setTimeout(r, ms));
const hour = 3600_000;

// ---------------------------------------------------------------------------
// 1. Lifecycle: only the attempted signal is dropped, unattempted ones are kept
// ---------------------------------------------------------------------------
describe("lifecycle retention after the first failure", () => {
  const account = { accountId: "m1", userId: "u", provider: "m365", address: "b@example.test", label: "b", mailboxType: "own",
    sendPolicy: "disabled", isDefault: true, status: "ok" } as unknown as Account;

  function run(signals: Lifecycle[], routes: { get?: number | "ok" | "gone"; patch?: number | "ok" }) {
    const net = new FakeNet();
    const expiry = (hours: number) => iso(Date.now() + hours * hour);
    const get = routes.get, patch = routes.patch;
    if (get !== undefined) {
      net.on(sub("sub-1", "GET"), () => get === "ok" ? { status: 200, body: { id: "sub-1", expirationDateTime: expiry(60) } }
        : { status: get === "gone" ? 404 : get });
    }
    if (patch !== undefined) {
      net.on(sub("sub-1", "PATCH"), () => patch === "ok" ? { status: 200, body: { id: "sub-1", expirationDateTime: expiry(66) } }
        : { status: patch });
    }
    net.on(isCreate, () => ({ status: 201, body: { id: "sub-2", expirationDateTime: expiry(70) } }));
    const repository = {
      recheck: vi.fn(async (job: SyncJob) => job.account), recheckCleanup: vi.fn(), watch: vi.fn(),
      prepareGraph: vi.fn(async () => undefined), bindGraph: vi.fn(async () => undefined), renewGraph: vi.fn(async () => undefined),
    };
    const push = new PushManager({
      repository: repository as never, credentials: { credentialsFor: async () => ({ accessToken: TOKEN }) },
      graph: { notificationBase: hookBase, tenants: async () => tenant }, fetchImpl: net.fetchImpl,
    });
    const job = { userId: "u", accountId: "m1", lifecycle: signals, account, lease: "l", cursor: null,
      push: { provider: "m365", subscription_id: "sub-1", tenant, resource: GRAPH_RESOURCE, expires_at: new Date(Date.now() + 70 * hour) },
    } as unknown as SyncJob;
    return { net, repository, outcome: push.lifecycle(job, AbortSignal.timeout(10_000)) };
  }
  const gets = (net: FakeNet) => net.count(sub("sub-1", "GET"));
  const patches = (net: FakeNet) => net.count(sub("sub-1", "PATCH"));
  const both: Lifecycle[] = ["reauthorizationRequired", "subscriptionRemoved", "missed"];

  it("keeps the unattempted reauthorization when the first signal fails permanently, without any PATCH", async () => {
    for (const status of [400, 403, 409]) {
      const t = run(both, { get: status, patch: "ok" });
      const out = await t.outcome;
      expect(out.retain, String(status)).toEqual(["reauthorizationRequired"]);
      expect(out).toMatchObject({ handled: true, touched: true });
      expect(out.code).toBeDefined();
      expect(patches(t.net), String(status)).toBe(0);
      expect(gets(t.net)).toBe(1);
      expect(t.net.count(isCreate)).toBe(0);
    }
  });

  it("keeps both signals when the first fails transiently, and never attempts the second", async () => {
    for (const status of [401, 429, 500, 503]) {
      const t = run(both, { get: status, patch: "ok" });
      const out = await t.outcome;
      expect(out.retain.slice().sort(), String(status)).toEqual(["reauthorizationRequired", "subscriptionRemoved"]);
      expect(patches(t.net)).toBe(0);
    }
  });

  it("keeps nothing when the first signal succeeds and the reauthorization then fails permanently", async () => {
    const t = run(both, { get: "ok", patch: 403 });
    const out = await t.outcome;
    expect(out.retain).toEqual([]);
    expect(gets(t.net)).toBe(1);
    expect(patches(t.net)).toBe(1);
    expect(t.repository.renewGraph).toHaveBeenCalledTimes(1); // the removal was repaired before the refusal
    expect(out.code).toBeDefined();
  });

  it("keeps only the reauthorization when the first succeeds and the reauthorization fails transiently", async () => {
    const t = run(both, { get: "ok", patch: 503 });
    const out = await t.outcome;
    expect(out.retain).toEqual(["reauthorizationRequired"]);
    expect(patches(t.net)).toBe(1);
  });

  it("drops a sole permanently failing reauthorization and keeps a sole transient one", async () => {
    const permanent = run(["reauthorizationRequired"], { patch: 403 });
    expect((await permanent.outcome).retain).toEqual([]);
    expect(patches(permanent.net)).toBe(1);
    const transient = run(["reauthorizationRequired"], { patch: 503 });
    expect((await transient.outcome).retain).toEqual(["reauthorizationRequired"]);
    expect(patches(transient.net)).toBe(1);
  });

  it("keeps the single PATCH and the single recreation, and never uses the reauthorize call", async () => {
    // A removed subscription is recreated once and that also satisfies the reauthorization: no PATCH at all.
    const gone = run(both, { get: "gone", patch: "ok" });
    const out = await gone.outcome;
    expect(out.retain).toEqual([]);
    expect(gone.net.count(isCreate)).toBe(1);
    expect(patches(gone.net)).toBe(0);
    expect(out.push?.subscription_id).toBe("sub-2");
    // Removal check succeeds, the renewal PATCH finds it gone: created exactly once.
    const renew = run(both, { get: "ok", patch: 404 });
    expect((await renew.outcome).retain).toEqual([]);
    expect(patches(renew.net)).toBe(1);
    expect(renew.net.count(isCreate)).toBe(1);
    for (const t of [gone, renew]) expect(t.net.seen.some(r => r.url.pathname.endsWith("/reauthorize"))).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// 2. Graph baseline: frozen reference, remembered digests, bounded cursor
// ---------------------------------------------------------------------------
describe("Graph baseline reference and remembered digests", () => {
  const T0 = 1_800_000_000_000;
  const mk = (over: { wait?: number } = {}) => {
    const clock = { t: T0 };
    const net = new FakeNet();
    const ctx: GraphContext = {
      now: () => clock.t, signal: AbortSignal.timeout(30_000), fetchImpl: net.fetchImpl,
      step: { run: async work => { clock.t += over.wait ?? 0; return work({ account: { accountId: "m1" } as Account, creds: { accessToken: TOKEN } }); } },
    };
    const msg = (id: string, at: number) => ({ id, receivedDateTime: iso(at) });
    // Round trip through the real encoder and decoder, as the repository does.
    const next = async (cursor?: Parameters<typeof graphFetch>[1]) => {
      const page = await graphFetch(ctx, cursor);
      const decoded = decodeCursor(page.cursor, "m365");
      expect(decoded, page.cursor.slice(0, 80)).toBeDefined();
      return { page, cursor: decoded! };
    };
    return { clock, net, ctx, msg, next };
  };
  const reply = (net: FakeNet, ...pages: object[]) => {
    let i = 0;
    net.on(isDelta, () => ({ status: 200, body: pages[Math.min(i++, pages.length - 1)] }));
  };

  it("freezes the reference at the first baseline request through every continuation and sync", async () => {
    const t = mk();
    // Eight pages of baseline, so the first sync ends with `more` in baseline mode.
    reply(t.net, ...Array.from({ length: MAX_PAGE_REQUESTS }, (_, i) => ({ value: [], "@odata.nextLink": nextLink("s" + i) })));
    t.net.on(isDelta, () => { t.clock.t += 1000; return undefined as never; });
    const first = await t.next();
    expect(first.page.more).toBe(true);
    expect(first.cursor).toMatchObject({ m: "base", b: T0 });

    t.clock.t += 60_000;
    reply(t.net, { value: [], "@odata.nextLink": nextLink("t1") }, { value: [], "@odata.deltaLink": deltaLink("d1") });
    const second = await t.next(first.cursor);
    expect(second.cursor).toMatchObject({ m: "delta", b: T0, u: deltaLink("d1") });

    t.clock.t += 3_600_000;
    reply(t.net, { value: [], "@odata.deltaLink": deltaLink("d2") });
    const third = await t.next(second.cursor);
    expect(third.cursor).toMatchObject({ m: "delta", b: T0, u: deltaLink("d2") });
    expect(third.page.messageIds).toEqual([]);
  });

  it("suppresses a baseline message received during the credential wait when it is updated, and reports unseen mail", async () => {
    const t = mk({ wait: 300 });
    reply(t.net, { value: [t.msg("old", T0 - 5000), t.msg("during-wait", T0 + 200)], "@odata.deltaLink": deltaLink("d1") });
    const base = await t.next();
    expect(base.page.messageIds).toEqual([]); // baseline never reports
    expect(base.cursor.b).toBe(T0); // read before the wait
    expect(base.cursor.x).toEqual([idDigest("m1:during-wait")]); // only the one at or after the reference
    expect(base.cursor.e).toBeGreaterThanOrEqual(T0 + 300);

    t.clock.t += 120_000;
    reply(t.net, { value: [t.msg("during-wait", T0 + 200), t.msg("old", T0 - 5000), t.msg("arrived-later", T0 + 100_000)],
      "@odata.deltaLink": deltaLink("d2") });
    const delta = await t.next(base.cursor);
    expect(delta.page.messageIds).toEqual(["m1:arrived-later"]);
    expect(delta.cursor.x).toEqual(base.cursor.x); // still remembered for further updates
    // A second update of the same baseline message is still quiet.
    reply(t.net, { value: [t.msg("during-wait", T0 + 200)], "@odata.deltaLink": deltaLink("d3") });
    expect((await t.next(delta.cursor)).page.messageIds).toEqual([]);
  });

  it("reports mail received between the first and final baseline page that the baseline did not contain", async () => {
    const t = mk();
    reply(t.net, { value: [t.msg("seen-mid", T0 + 1500)], "@odata.nextLink": nextLink("s1") },
      { value: [], "@odata.deltaLink": deltaLink("d1") });
    t.net.on(isDelta, () => { t.clock.t += 2000; return undefined as never; });
    const base = await t.next();
    expect(base.cursor.b).toBe(T0);
    // `absent` arrived between the pages but is in no baseline page: delta shows it for the first time.
    reply(t.net, { value: [t.msg("absent", T0 + 1000), t.msg("seen-mid", T0 + 1500)], "@odata.deltaLink": deltaLink("d2") });
    expect((await t.next(base.cursor)).page.messageIds).toEqual(["m1:absent"]);
  });

  it("restarts cleanly on 410: IDs, reference and remembered digests are discarded and nothing leaks into events", async () => {
    const t = mk();
    const stale = { p: "m365" as const, m: "delta" as const, u: deltaLink("old"), b: T0 - 100_000, x: [idDigest("m1:known")], e: T0 - 90_000 };
    let n = 0;
    t.net.on(isDelta, r => {
      n++;
      if (r.url.search.includes("deltatoken=old")) return { status: 200, body: { value: [t.msg("stale", T0)], "@odata.nextLink": nextLink("s2") } };
      if (r.url.search.includes("skiptoken=s2")) { t.clock.t += 5000; return { status: 410, body: {} }; }
      return { status: 200, body: { value: [t.msg("existing", T0 + 5500)], "@odata.deltaLink": deltaLink("fresh") } };
    });
    const out = await t.next(stale);
    expect(n).toBe(3);
    expect(out.page.messageIds).toEqual([]);
    // The restart read its own reference time, later than the expired one, and remembers only its own baseline.
    expect(out.cursor.b).toBe(T0 + 5000);
    expect(out.cursor.x).toEqual([idDigest("m1:existing")]);
    expect(out.cursor.b).not.toBe(stale.b);
    // The digest of the discarded state is not carried over: a message that was "known" is new again after the restart.
    reply(t.net, { value: [t.msg("known", T0 + 9000)], "@odata.deltaLink": deltaLink("d2") });
    t.clock.t += 10_000;
    expect((await t.next(out.cursor)).page.messageIds).toEqual(["m1:known"]);
  });

  it("falls back conservatively when the digests exceed their count, without growing the cursor", async () => {
    const t = mk();
    const count = MAX_BASELINE_DIGESTS + 88;
    const pages = Array.from({ length: Math.ceil(count / 100) }, (_, p) => ({
      value: Array.from({ length: Math.min(100, count - p * 100) }, (_, i) => t.msg("b" + (p * 100 + i), T0 + 10)),
      ...(p === Math.ceil(count / 100) - 1 ? { "@odata.deltaLink": deltaLink("d1") } : { "@odata.nextLink": nextLink("s" + p) }),
    }));
    reply(t.net, ...pages);
    t.net.on(isDelta, () => { t.clock.t += 100; return undefined as never; });
    const base = await t.next();
    expect(base.cursor.x).toBeUndefined();
    expect(base.cursor.e).toBeUndefined();
    // The reference moved up to the newest baseline response, so every baseline message is suppressed...
    expect(base.cursor.b).toBeGreaterThan(T0 + 10);
    expect(Buffer.byteLength(base.page.cursor)).toBeLessThan(MAX_CURSOR_BYTES / 4);
    t.clock.t += 60_000;
    reply(t.net, { value: [t.msg("b3", T0 + 10), t.msg("b" + (count - 1), T0 + 10), t.msg("ambiguous", T0 + 50), t.msg("after", t.clock.t - 1000)],
      "@odata.deltaLink": deltaLink("d2") });
    // ...as is an ambiguous one in between. Mail received afterwards is still reported, and polling keeps working.
    const delta = await t.next(base.cursor);
    expect(delta.page.messageIds).toEqual(["m1:after"]);
    expect(delta.cursor).toMatchObject({ m: "delta", u: deltaLink("d2"), b: base.cursor.b });
  });

  it("falls back when a long continuation URL leaves no room for the digests", async () => {
    const t = mk();
    const count = 480;
    const longLink = deltaLink("a".repeat(8000));
    const pages = Array.from({ length: 5 }, (_, p) => ({
      value: Array.from({ length: 100 }, (_, i) => t.msg("b" + (p * 100 + i), T0 + 10)).slice(0, p === 4 ? count - 400 : 100),
      ...(p === 4 ? { "@odata.deltaLink": longLink } : { "@odata.nextLink": nextLink("s" + p) }),
    }));
    reply(t.net, ...pages);
    t.net.on(isDelta, () => { t.clock.t += 100; return undefined as never; });
    const base = await t.next();
    expect(Buffer.byteLength(base.page.cursor)).toBeLessThanOrEqual(MAX_CURSOR_BYTES);
    expect(base.cursor.x).toBeUndefined();
    expect(base.cursor.b).toBeGreaterThanOrEqual(T0 + 10);
    // The same set with a short URL does fit and is remembered.
    const short = mk();
    reply(short.net, ...pages.map((p, i) => i === 4 ? { ...p, "@odata.deltaLink": deltaLink("d1") } : p));
    expect((await short.next()).cursor.x).toHaveLength(count);
  });

  const ids = (prefix: string, n: number) => Array.from({ length: n }, (_, i) => prefix + i);
  // Overflow must move the reference strictly beyond everything the baseline covered. The reference test is inclusive, so a
  // baseline message received exactly at the new reference would otherwise be reported when delta returns it after an update.
  describe("overflow reference lies strictly beyond the latest covered time", () => {
    /** Answers each delta request in turn: sets the clock, then builds the body. The last step repeats. */
    const script = (t: ReturnType<typeof mk>, steps: { clock: number; body: () => object }[]) => {
      let i = 0;
      t.net.on(isDelta, () => {
        const step = steps[Math.min(i++, steps.length - 1)]!;
        t.clock.t = step.clock;
        return { status: 200, body: step.body() };
      });
    };


    it.each([0, 1000])("513 baseline messages over two pages, the last at the final response time (credential delay %i ms)", async wait => {
      const t = mk({ wait });
      const final = T0 + 4000;
      script(t, [
        { clock: T0 + 2000, body: () => ({ value: ids("p", 500).map(id => t.msg(id, T0 + 10)), "@odata.nextLink": nextLink("s1") }) },
        { clock: final, body: () => ({ value: [...ids("q", 12).map(id => t.msg(id, T0 + 20)), t.msg("edge", final)], "@odata.deltaLink": deltaLink("d1") }) },
      ]);
      const base = await t.next();
      expect(base.page.messageIds).toEqual([]);
      expect(base.cursor.x).toBeUndefined();
      expect(base.cursor.e).toBeUndefined();
      expect(base.cursor.b).toBeGreaterThan(final);
      expect(base.cursor.b).toBe(final + 1); // strictly beyond the message received at exactly the final response time
      // The update of the message received at exactly the final response time is quiet, as is every other baseline message.
      t.clock.t += 60_000;
      const later = t.clock.t - 1000;
      reply(t.net, { value: [t.msg("edge", final), t.msg("p3", T0 + 10), t.msg("q5", T0 + 20), t.msg("newer", later)], "@odata.deltaLink": deltaLink("d2") });
      const delta = await t.next(base.cursor);
      expect(delta.page.messageIds).toEqual(["m1:newer"]); // genuinely newer mail still reports
      expect(delta.cursor).toMatchObject({ m: "delta", b: base.cursor.b });
      // And the one at the next millisecond after the reference is not suppressed.
      reply(t.net, { value: [t.msg("edge", final), t.msg("next-ms", base.cursor.b!)], "@odata.deltaLink": deltaLink("d3") });
      expect((await t.next(delta.cursor)).page.messageIds).toEqual(["m1:next-ms"]);
    });

    it("byte overflow: a long continuation URL, with a message received at the final response time", async () => {
      const t = mk();
      const final = T0 + 3000;
      const longLink = deltaLink("a".repeat(8000));
      script(t, [
        ...[0, 1, 2, 3].map(p => ({ clock: T0 + 500 * (p + 1), body: () => ({ value: ids("r" + p + "_", 100).map(id => t.msg(id, T0 + 10)), "@odata.nextLink": nextLink("s" + p) }) })),
        { clock: final, body: () => ({ value: [...ids("w", 79).map(id => t.msg(id, T0 + 30)), t.msg("edge", final)], "@odata.deltaLink": longLink }) },
      ]);
      const base = await t.next();
      expect(Buffer.byteLength(base.page.cursor)).toBeLessThanOrEqual(MAX_CURSOR_BYTES);
      expect(base.cursor.x).toBeUndefined();
      expect(base.cursor.b).toBe(final + 1);
      // The delta link the engine stored is the long one, so the later syncs still follow it.
      expect(base.cursor.u).toBe(longLink);
      t.clock.t = final + 60_000;
      reply(t.net, { value: [t.msg("edge", final), t.msg("r2_7", T0 + 10), t.msg("newer", final + 30_000)], "@odata.deltaLink": deltaLink("d2") });
      expect((await t.next(base.cursor)).page.messageIds).toEqual(["m1:newer"]);
    });

    it("a receive time ahead of this clock (skew) is covered, whatever the response time says", async () => {
      const t = mk();
      const ahead = T0 + 45_000;
      script(t, [
        { clock: T0 + 1000, body: () => ({ value: ids("p", 500).map(id => t.msg(id, T0 + 10)), "@odata.nextLink": nextLink("s1") }) },
        { clock: T0 + 2000, body: () => ({ value: [...ids("q", 12).map(id => t.msg(id, T0 + 20)), t.msg("skewed", ahead)], "@odata.deltaLink": deltaLink("d1") }) },
      ]);
      const base = await t.next();
      expect(base.cursor.x).toBeUndefined();
      expect(base.cursor.b).toBe(ahead + 1);
      t.clock.t = T0 + 60_000; // the local clock has caught up with the skewed message by now
      reply(t.net, { value: [t.msg("skewed", ahead), t.msg("p9", T0 + 10), t.msg("fresh", ahead + 1000)], "@odata.deltaLink": deltaLink("d2") });
      expect((await t.next(base.cursor)).page.messageIds).toEqual(["m1:fresh"]);
    });

    it("unordered times, a clock that steps back and a continuation never move the reference backwards", async () => {
      const t = mk();
      const peak = T0 + 9000;
      // First sync ends `more` in baseline mode: the newest message is on the first page, then only empty pages.
      script(t, [
        { clock: T0 + 3000, body: () => ({ value: [...ids("c", 199).map(id => t.msg(id, T0 + 40)), t.msg("peak", peak)], "@odata.nextLink": nextLink("s0") }) },
        ...Array.from({ length: MAX_PAGE_REQUESTS - 1 }, (_, i) => ({ clock: T0 + 3500 + i, body: () => ({ value: [], "@odata.nextLink": nextLink("s" + (i + 1)) }) })),
      ]);
      const first = await t.next();
      expect(first.page.more).toBe(true);
      expect(first.cursor).toMatchObject({ m: "base", b: T0, e: peak });
      expect(first.cursor.x).toHaveLength(200);
      // Second sync: the clock was stepped back below the peak, and the later pages hold older messages. 600 digests overflow.
      script(t, [
        { clock: T0 + 500, body: () => ({ value: ids("d", 400).map(id => t.msg(id, T0 + 15)), "@odata.nextLink": nextLink("t1") }) },
        { clock: T0 + 400, body: () => ({ value: [t.msg("early", T0 + 5)], "@odata.deltaLink": deltaLink("d1") }) },
      ]);
      const second = await t.next(first.cursor);
      expect(second.cursor.x).toBeUndefined();
      expect(second.cursor).toMatchObject({ m: "delta", b: peak + 1 });
      t.clock.t = peak + 120_000;
      reply(t.net, { value: [t.msg("peak", peak), t.msg("c7", T0 + 40), t.msg("d9", T0 + 15), t.msg("new", peak + 90_000)], "@odata.deltaLink": deltaLink("d2") });
      expect((await t.next(second.cursor)).page.messageIds).toEqual(["m1:new"]);
    });

    it("keeps the digests, with a monotonic expiry bound, while everything fits", async () => {
      const t = mk();
      script(t, [
        { clock: T0 + 3000, body: () => ({ value: [t.msg("a", T0 + 9000), t.msg("b", T0 + 40)], "@odata.nextLink": nextLink("s0") }) },
        { clock: T0 + 1000, body: () => ({ value: [t.msg("c", T0 + 50)], "@odata.deltaLink": deltaLink("d1") }) },
      ]);
      const base = await t.next();
      expect(base.cursor.b).toBe(T0);
      expect(base.cursor.x).toHaveLength(3);
      expect(base.cursor.e).toBe(T0 + 9000);
    });
  });

  it("ignores extreme future times during overflow, cursor recovery and delta", async () => {
    const t = mk();
    const future = T0 + 365 * 86400_000;
    reply(t.net, { value: ids("p", 500).map(id => t.msg(id, T0)), "@odata.nextLink": nextLink("s1") },
      { value: [...ids("q", 13).map(id => t.msg(id, T0)), t.msg("bad", future)], "@odata.deltaLink": deltaLink("d1") });
    const base = await t.next();
    expect(base.cursor.b).toBe(T0 + 1);
    for (const cursor of [base.cursor, { ...base.cursor, b: future }, { ...base.cursor, x: [idDigest("old")], e: future }]) {
      reply(t.net, { value: [t.msg("bad", future), t.msg("new", T0 + 100)], "@odata.deltaLink": deltaLink("d2") });
      const next = await t.next(cursor);
      expect(next.page.messageIds).toEqual(["m1:new"]);
      expect(next.cursor.e ?? T0).toBe(T0);
    }
  });

  it("prunes digests outside the six-day report horizon, before seven-day database dedup expires", async () => {
    const t = mk();
    reply(t.net, { value: [t.msg("kept", T0 + 5)], "@odata.deltaLink": deltaLink("d1") });
    const base = await t.next();
    expect(base.cursor.x).toHaveLength(1);
    t.clock.t += MAX_NEW_AGE_MS - 60_000;
    reply(t.net, { value: [], "@odata.deltaLink": deltaLink("d2") });
    const near = await t.next(base.cursor);
    expect(near.cursor.x).toHaveLength(1);
    expect(near.cursor.b).toBe(T0);
    t.clock.t += 120_000;
    reply(t.net, { value: [], "@odata.deltaLink": deltaLink("d3") });
    const past = await t.next(near.cursor);
    expect(past.cursor.x).toBeUndefined();
    expect(past.cursor.e).toBeUndefined();
    expect(past.cursor.b).toBe(near.cursor.e! + 1);
    // Everything it covered is also older than the horizon, so it can no longer be reported.
    reply(t.net, { value: [t.msg("kept", T0 + 5)], "@odata.deltaLink": deltaLink("d4") });
    expect((await t.next(past.cursor)).page.messageIds).toEqual([]);
  });

  it("round-trips the cursor and rejects malformed digest lists as a reset", () => {
    const x = [idDigest("m1:a"), idDigest("m1:b")];
    const good = { p: "m365" as const, m: "delta" as const, u: deltaLink("d"), b: 5, x, e: 9 };
    expect(decodeCursor(encodeCursor(good), "m365")).toEqual(good);
    const base = { p: "m365", m: "base", u: nextLink("s"), b: 5, x, e: 9 };
    expect(decodeCursor(JSON.stringify({ v: 1, ...base }), "m365")).toEqual(base);
    expect(decodeCursor(JSON.stringify({ v: 1, ...base, x: undefined, e: undefined }), "m365")).toMatchObject({ m: "base", b: 5 });
    const raw = (over: Record<string, unknown>) => JSON.stringify({ v: 1, ...good, ...over });
    const malformed: Record<string, unknown>[] = [
      { x: "abc" }, { x: [] }, { x: [1] }, { x: [x[0], x[0]] }, { x: ["short"] }, { x: ["../../../../../etc"] }, { x: [x[0] + "A"] },
      { x: x.concat(Array.from({ length: MAX_BASELINE_DIGESTS }, (_, i) => idDigest("z" + i))) },
      { e: undefined }, { e: -1 }, { e: 1.5 }, { e: "9" }, { e: Number.MAX_SAFE_INTEGER + 1 }, { x: undefined }, { b: undefined },
      { y: 1 }, { x: { 0: x[0] } },
    ];
    for (const bad of malformed) expect(decodeCursor(raw(bad), "m365"), JSON.stringify(bad)).toBeUndefined();
    expect(decodeCursor(raw({ x: Array.from({ length: MAX_BASELINE_DIGESTS }, (_, i) => idDigest("z" + i)) }), "m365")?.x).toHaveLength(MAX_BASELINE_DIGESTS);
    // A cursor past the byte limit is refused whatever it holds.
    expect(decodeCursor(raw({ u: deltaLink("a".repeat(MAX_CURSOR_BYTES)) }), "m365")).toBeUndefined();
  });
});

describe("Graph webhook caps", () => {
  const nonce = "n".repeat(43);
  const state = "s".repeat(43);
  const post = (value: unknown[]) => {
    const repository = { pendingGraph: vi.fn(async () => true), wakeGraph: vi.fn(async () => 1) };
    const handle = createGraphHookHandler({ repository });
    return { repository, response: handle({ method: "POST", nonce, contentType: "application/json", body: JSON.stringify({ value }) }) };
  };
  const item = (subscriptionId: string, i: number) => ({ subscriptionId, tenantId: tenant, clientState: state, changeType: "created", resource: "R" + i });

  it("accepts 1000 items and 20 distinct groups, wakes at most 32 times, at least once per group", async () => {
    const groups = Array.from({ length: 20 }, (_, g) => "sub-" + g);
    const items = Array.from({ length: 1000 }, (_, i) => item(groups[i % 20]!, i));
    const t = post(items);
    expect((await t.response).status).toBe(202);
    const calls = t.repository.wakeGraph.mock.calls.map(c => (c as unknown as [{ subscriptionId: string }])[0].subscriptionId);
    expect(calls).toHaveLength(32);
    expect(new Set(calls)).toEqual(new Set(groups)); // every group is woken at least once
  });

  it("refuses more than 1000 items or more than 20 distinct groups, leaving the rest to polling", async () => {
    const tooMany = post(Array.from({ length: 1001 }, (_, i) => item("sub-1", i)));
    expect((await tooMany.response).status).toBe(400);
    const tooDistinct = post(Array.from({ length: 21 }, (_, g) => item("sub-" + g, g)));
    expect((await tooDistinct.response).status).toBe(400);
    expect(tooMany.repository.wakeGraph).not.toHaveBeenCalled();
    expect(tooDistinct.repository.wakeGraph).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// 3. Engine over a private PostgreSQL: baseline never becomes events, alert shutdown
// ---------------------------------------------------------------------------
describe.skipIf(!bin)("notification engine second amendment over a private PostgreSQL", () => {
  const pool = privatePostgres();
  const db = () => pool();
  beforeEach(async () => { await reset(db()); });

  describe("Graph baseline through the store", () => {
    it("never turns baseline messages into events, and suppresses their updates after a credential wait", async () => {
      await addAccount(db(), "u", "m1", "m365", "b@example.test");
      const h = harness(db(), { graph: undefined });
      await optIn(h.store, "u", "m1");
      h.creds.credentialsFor.mockImplementation(async () => { await pause(200); return { accessToken: TOKEN }; });
      // Received while the credentials were being fetched: inside the baseline, after the reference time.
      h.net.on(isDelta, () => ({ status: 200, body: { value: [
        { id: "waiting", receivedDateTime: iso(Date.now() - 20) }, { id: "older", receivedDateTime: iso(Date.now() - 600_000) },
      ], "@odata.deltaLink": deltaLink("d1") } }));
      await h.engine.runOnce();
      expect(await eventIds(db(), "m1")).toEqual([]);
      const cursor = JSON.parse((await jobRow(db(), "m1")).cursor_value);
      expect(cursor.x).toEqual([idDigest("m1:waiting")]);
      expect(JSON.stringify(cursor)).not.toContain("waiting"); // digests only, never the IDs

      const frozen = cursor.b as number;
      h.net.on(isDelta, () => ({ status: 200, body: { value: [
        { id: "waiting", receivedDateTime: iso(frozen + 100) }, { id: "brand-new", receivedDateTime: iso(Date.now()) },
      ], "@odata.deltaLink": deltaLink("d2") } }));
      await due(db());
      await h.engine.runOnce();
      expect(await eventIds(db(), "m1")).toEqual(["m1:brand-new"]);
      expect(JSON.parse((await jobRow(db(), "m1")).cursor_value)).toMatchObject({ b: frozen, x: [idDigest("m1:waiting")] });
    });
  });

  describe("alert shutdown before dispatch", () => {
    async function telegramMailbox(over = {}, gate?: { on: boolean; held: Promise<void>; taken: () => void }) {
      await addAccount(db(), "u", "g1", "gmail", "a@example.test");
      await db().query("UPDATE users SET telegram_user_id='123',telegram_chat='123' WHERE user_id='u'");
      const alert = vi.fn(async (_t: unknown, _s: AbortSignal): Promise<"ok" | "error" | "unknown" | void> => "ok");
      const probe = harness(db(), { google: undefined, graph: undefined });
      const repository = gate ? Object.assign(Object.create(probe.store), {
        takeAlert: async (owner: Parameters<typeof probe.store.takeAlert>[0]) => {
          const chat = await probe.store.takeAlert(owner);
          if (chat && gate.on) { gate.taken(); await gate.held; }
          return chat;
        },
      }) : undefined;
      const h = harness(db(), { google: undefined, graph: undefined, alert, ...(repository ? { repository } : {}), ...over });
      await optIn(h.store, "u", "g1", true);
      h.net.on(isProfile, () => ({ status: 200, body: { historyId: "100" } }));
      await h.engine.runOnce();
      h.net.on(isHistory, () => ({ status: 200, body: { historyId: "110" } }));
      alert.mockClear();
      return { ...h, alert };
    }
    const outcomes = async () => (await db().query("SELECT result FROM audit_log WHERE tool='notification_alert' ORDER BY id")).rows.map(r => r.result);
    const pending = () => db().query("UPDATE notification_jobs SET alert_pending=true,alert_after=now(),due=now()");
    const alertEvents = (events: { type: string }[]) => events.filter(e => e.type === "alert");

    it("sends nothing and records an error when shutdown arrives while the alert is being claimed", async () => {
      let taken!: () => void, release!: () => void;
      const wasTaken = new Promise<void>(r => { taken = r; });
      const held = new Promise<void>(r => { release = r; });
      const gate = { on: false, held, taken };
      const h = await telegramMailbox({}, gate);
      gate.on = true;
      await pending();
      const stop = new AbortController();
      const run = h.engine.runOnce(stop.signal);
      await wasTaken;
      stop.abort();
      release();
      await run;
      expect(h.alert).not.toHaveBeenCalled();
      expect(await outcomes()).toEqual(["pending", "error"]);
      expect(alertEvents(h.events)).toEqual([{ type: "alert", outcome: "error" }]);
      expect((await jobRow(db(), "g1")).alert_pending).toBe(false); // consumed, dropped, never retried
      await due(db());
      await h.engine.runOnce();
      expect(h.alert).not.toHaveBeenCalled();
    });

    it("sends nothing when the abort lands after the check but before the scheduled callback runs", async () => {
      let armed = false;
      const gate = { on: false, taken: () => { armed = true; }, held: Promise.resolve() };
      const h = await telegramMailbox({}, gate);
      gate.on = true;
      await pending();
      const stop = new AbortController();
      const add = EventTarget.prototype.addEventListener;
      const spy = vi.spyOn(EventTarget.prototype, "addEventListener").mockImplementation(function (this: EventTarget, ...args: Parameters<typeof add>) {
        const result = add.apply(this, args);
        // The first abort listener registered for the alert's wait: cancel right there, before the callback is scheduled to run.
        if (armed && this instanceof AbortSignal && this !== stop.signal && args[0] === "abort") { armed = false; stop.abort(); }
        return result;
      });
      try {
        await h.engine.runOnce(stop.signal);
      } finally { spy.mockRestore(); }
      expect(stop.signal.aborted).toBe(true);
      expect(h.alert).not.toHaveBeenCalled();
      expect(await outcomes()).toEqual(["pending", "error"]);
      expect(alertEvents(h.events)).toEqual([{ type: "alert", outcome: "error" }]);
    });

    it("records unknown, once, when the abort comes after dispatch started", async () => {
      const h = await telegramMailbox();
      h.alert.mockImplementation(() => new Promise(() => undefined));
      await pending();
      const stop = new AbortController();
      const run = h.engine.runOnce(stop.signal);
      await vi.waitFor(() => expect(h.alert).toHaveBeenCalledTimes(1), { timeout: 5000 });
      stop.abort();
      await run;
      expect(await outcomes()).toEqual(["pending", "unknown"]);
      expect(alertEvents(h.events)).toEqual([{ type: "alert", outcome: "error" }]);
      expect(h.alert.mock.calls[0]![1].aborted).toBe(true);
      await due(db());
      await h.engine.runOnce();
      expect(h.alert).toHaveBeenCalledTimes(1);
    });

    it("still delivers and records ok on a normal run", async () => {
      const h = await telegramMailbox();
      await pending();
      expect(await h.engine.runOnce()).toMatchObject({ synced: 1, failed: 0 });
      expect(h.alert).toHaveBeenCalledTimes(1);
      expect(h.alert.mock.calls[0]![0]).toEqual({ userId: "u", accountId: "g1", chat: "123" });
      expect(await outcomes()).toEqual(["pending", "ok"]);
      expect(alertEvents(h.events)).toEqual([{ type: "alert", outcome: "ok" }]);
    });
  });
});
