import { describe, expect, it, vi } from "vitest";
import { createWebhookHandler } from "../src/telegram/webhook.js";
import { OWNER, SECRET, callbackUpdate, fakeRequest, fakeResponse, harness, makeLog, requestFor } from "./telegram-fakes.js";

const json = { "Content-Type": "application/json" };
const withSecret = { ...json, "X-Telegram-Bot-Api-Secret-Token": SECRET };

function handler(over: Partial<Parameters<typeof createWebhookHandler>[0]> = {}) {
  const handleUpdate = vi.fn(async () => undefined);
  const log = makeLog();
  const webhook = createWebhookHandler({ secret: SECRET, handleUpdate, log, ...over });
  return { webhook, handleUpdate, log };
}

async function call(webhook: ReturnType<typeof handler>["webhook"], opts: Parameters<typeof fakeRequest>[0]) {
  const res = fakeResponse();
  await webhook(fakeRequest(opts), res);
  return res;
}

describe("webhook secret", () => {
  it.each([
    ["missing", json],
    ["wrong", { ...json, "X-Telegram-Bot-Api-Secret-Token": `${SECRET}x` }],
    ["shorter", { ...json, "X-Telegram-Bot-Api-Secret-Token": SECRET.slice(0, -1) }],
    ["empty", { ...json, "X-Telegram-Bot-Api-Secret-Token": "" }],
  ])("rejects a %s secret with 401 before reading the body", async (_name, headers) => {
    const { webhook, handleUpdate } = handler();
    const res = await call(webhook, { headers, body: '{"update_id":1}' });
    expect(res.status).toBe(401);
    expect(handleUpdate).not.toHaveBeenCalled();
  });

  it("accepts the right secret and passes the parsed update through", async () => {
    const { webhook, handleUpdate } = handler();
    const res = await call(webhook, { headers: withSecret, body: '{"update_id":5}' });
    expect(res.status).toBe(200);
    expect(res.body).toBe("{}");
    expect(handleUpdate).toHaveBeenCalledWith({ update_id: 5 });
  });

  it.each(["", "short", "has space ".repeat(5), "ü".repeat(40), "a".repeat(257)])("refuses to start with the weak secret %j", (secret) => {
    expect(() => handler({ secret })).toThrow(/webhook secret/);
  });
});

describe("request bounds", () => {
  it("accepts only POST", async () => {
    const { webhook, handleUpdate } = handler();
    const res = await call(webhook, { method: "GET", headers: withSecret });
    expect(res.status).toBe(405);
    expect(res.headers.Allow).toBe("POST");
    expect(handleUpdate).not.toHaveBeenCalled();
  });

  it("accepts only JSON", async () => {
    const { webhook } = handler();
    expect((await call(webhook, { headers: { ...withSecret, "Content-Type": "text/plain" }, body: "{}" })).status).toBe(415);
    expect((await call(webhook, { headers: { "X-Telegram-Bot-Api-Secret-Token": SECRET }, body: "{}" })).status).toBe(415);
  });

  it("rejects a declared oversized body without reading it", async () => {
    const { webhook, handleUpdate } = handler({ maxBodyBytes: 100 });
    const req = fakeRequest({ headers: { ...withSecret, "Content-Length": "101" }, body: "{}" });
    const res = fakeResponse();
    await webhook(req, res);
    expect(res.status).toBe(413);
    expect(req.destroyed).toBe(true);
    expect(handleUpdate).not.toHaveBeenCalled();
  });

  it("stops reading a streamed body that grows past the limit", async () => {
    const { webhook, handleUpdate } = handler({ maxBodyBytes: 100 });
    const res = await call(webhook, { headers: withSecret, body: ["x".repeat(60), "x".repeat(60)] });
    expect(res.status).toBe(413);
    expect(handleUpdate).not.toHaveBeenCalled();
  });

  it("times out a body that never finishes", async () => {
    const { webhook, handleUpdate } = handler({ bodyTimeoutMs: 20 });
    const res = await call(webhook, { headers: withSecret, stall: true });
    expect(res.status).toBe(408);
    expect(handleUpdate).not.toHaveBeenCalled();
  });

  it("rejects malformed JSON", async () => {
    const { webhook, handleUpdate } = handler();
    expect((await call(webhook, { headers: withSecret, body: "{nope" })).status).toBe(400);
    expect(handleUpdate).not.toHaveBeenCalled();
  });

  it("sheds load above the concurrency cap and recovers", async () => {
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const { webhook } = handler({ maxInFlight: 1, handleUpdate: () => gate });
    const first = call(webhook, { headers: withSecret, body: "{}" });
    await new Promise((r) => setTimeout(r, 5));
    const shed = await call(webhook, { headers: withSecret, body: "{}" });
    expect(shed.status).toBe(503);
    expect(shed.headers["Retry-After"]).toBe("5");
    release();
    expect((await first).status).toBe(200);
    expect((await call(webhook, { headers: withSecret, body: "{}" })).status).toBe(200);
  });

  it("answers 200 and logs a fixed line when the handler throws", async () => {
    const { webhook, log } = handler({
      handleUpdate: async () => {
        throw new Error("synthetic secret detail");
      },
    });
    const res = await call(webhook, { headers: withSecret, body: "{}" });
    expect(res.status).toBe(200);
    expect(log.lines).toEqual(["telegram update handler failed"]);
    expect(JSON.stringify(log.fields)).not.toContain("synthetic");
  });
});

describe("composed through the factory", () => {
  it("handles a verified callback end to end over the webhook", async () => {
    const h = harness();
    await h.tg.channel.requestApproval(requestFor("ap-1"));
    const res = fakeResponse();
    await h.tg.webhook(fakeRequest({ headers: withSecret, body: JSON.stringify(callbackUpdate({ data: "a:ap-1" })) }), res);
    expect(res.status).toBe(200);
    expect(h.sink.calls).toHaveLength(1);
    expect(h.db.intents.get("ap-1")?.status).toBe("approved");
    expect(h.transport.sent).toHaveLength(1);
    expect(OWNER.tg).toBe(h.sink.calls[0]?.telegramUserId);
  });

  it("keeps the in-flight slot while a slow decision is still running past the handling deadline", async () => {
    const h = harness({ handlingTimeoutMs: 20, maxInFlight: 1 });
    await h.tg.channel.requestApproval(requestFor("ap-1"));
    let release: () => void = () => undefined;
    h.sink.onDecision = () => new Promise<void>((resolve) => void (release = resolve));
    const first = fakeResponse();
    const firstDone = h.tg.webhook(fakeRequest({ headers: withSecret, body: JSON.stringify(callbackUpdate({ data: "a:ap-1" })) }), first);
    await new Promise((r) => setTimeout(r, 80));
    // The callback was answered once, but the slow sink is still running, so the slot is still taken.
    expect(h.transport.answers.map((a) => a.text)).toEqual(["Still processing. Check the message in a moment."]);
    expect(first.status).toBe(0);
    const shed = fakeResponse();
    await h.tg.webhook(fakeRequest({ headers: withSecret, body: JSON.stringify(callbackUpdate({ data: "r:ap-1" })) }), shed);
    expect(shed.status).toBe(503);
    release();
    await firstDone;
    expect(first.status).toBe(200);
    expect(h.transport.answers).toHaveLength(1);
    const next = fakeResponse();
    await h.tg.webhook(fakeRequest({ headers: withSecret, body: "{}" }), next);
    expect(next.status).toBe(200);
  });

  it("does nothing for an unauthenticated forged callback", async () => {
    const h = harness();
    await h.tg.channel.requestApproval(requestFor("ap-1"));
    const res = fakeResponse();
    await h.tg.webhook(fakeRequest({ headers: json, body: JSON.stringify(callbackUpdate({ data: "a:ap-1" })) }), res);
    expect(res.status).toBe(401);
    expect(h.sink.calls).toHaveLength(0);
    expect(h.transport.answers).toHaveLength(0);
  });
});
