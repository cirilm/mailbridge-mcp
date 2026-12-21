import { describe, expect, it } from "vitest";
import { createBindingService } from "../src/telegram/binding.js";
import { FakePg, NOW, sha256 } from "./telegram-fakes.js";

const private3003 = { userId: "3003", chatId: "3003", chatType: "private" };

function setup() {
  const db = new FakePg();
  db.addUser("u");
  db.addUser("v");
  return { db, binding: createBindingService(db.pool()) };
}

describe("issueCode", () => {
  it("returns a high-entropy code, stores only its SHA-256 and reports the database expiry in milliseconds", async () => {
    const { db, binding } = setup();
    const { code, expiresAt } = await binding.issueCode("u");
    expect(code).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(expiresAt).toBe(NOW + 600_000);
    const stored = db.codes.get("u");
    expect(stored?.code_hash).toBe(sha256(code));
    expect(JSON.stringify([...db.codes.values()])).not.toContain(code);
  });

  it("replaces any earlier code for the user, and codes differ every time", async () => {
    const { db, binding } = setup();
    const first = await binding.issueCode("u");
    const second = await binding.issueCode("u");
    expect(second.code).not.toBe(first.code);
    expect(db.codes.size).toBe(1);
    expect(await binding.consume(first.code, private3003)).toBe("invalid");
    expect(await binding.consume(second.code, private3003)).toBe("bound");
  });

  it("refuses an unknown user and a user who is already bound", async () => {
    const { db, binding } = setup();
    db.addUser("bound", "5005");
    await expect(binding.issueCode("nobody")).rejects.toMatchObject({ code: "binding_unavailable" });
    await expect(binding.issueCode("bound")).rejects.toMatchObject({ code: "binding_unavailable" });
    expect(db.codes.size).toBe(0);
  });
});

describe("consume", () => {
  it("binds the Telegram ID and the private chat in one transaction and spends the code", async () => {
    const { db, binding } = setup();
    const { code } = await binding.issueCode("u");
    expect(await binding.consume(code, private3003)).toBe("bound");
    expect(db.users.get("u")).toEqual({ telegram_user_id: "3003", telegram_chat: "3003" });
    expect(db.codes.size).toBe(0);
    expect(await binding.consume(code, private3003)).toBe("invalid");
    const sql = db.statements.filter((s) => /binding_codes|UPDATE users/.test(s));
    expect(sql.some((s) => s.startsWith("DELETE FROM telegram_binding_codes WHERE code_hash = $1 AND expires_at > clock_timestamp() RETURNING user_id"))).toBe(true);
  });

  it("overwrites a legacy chat-only value, which never granted anything", async () => {
    const { db, binding } = setup();
    db.addUser("legacy", null, "9");
    const { code } = await binding.issueCode("legacy");
    expect(await binding.consume(code, private3003)).toBe("bound");
    expect(db.users.get("legacy")).toEqual({ telegram_user_id: "3003", telegram_chat: "3003" });
  });

  it("rejects an expired code using the database clock", async () => {
    const { db, binding } = setup();
    const { code } = await binding.issueCode("u");
    db.now += 600_001;
    expect(await binding.consume(code, private3003)).toBe("invalid");
    expect(db.users.get("u")?.telegram_user_id).toBeNull();
  });

  it.each([
    ["a group chat", { userId: "3003", chatId: "-100", chatType: "supergroup" }],
    ["a different chat than the sender", { userId: "3003", chatId: "3004", chatType: "private" }],
    ["a channel", { userId: "3003", chatId: "3003", chatType: "channel" }],
    ["a non-canonical id", { userId: "03003", chatId: "03003", chatType: "private" }],
    ["a non-numeric id", { userId: "abc", chatId: "abc", chatType: "private" }],
  ])("rejects %s without spending the code", async (_name, sender) => {
    const { db, binding } = setup();
    const { code } = await binding.issueCode("u");
    expect(await binding.consume(code, sender)).toBe("invalid");
    expect(db.codes.size).toBe(1);
    expect(db.users.get("u")?.telegram_user_id).toBeNull();
    expect(await binding.consume(code, private3003)).toBe("bound");
  });

  it.each(["", "short", "x".repeat(44), `${"a".repeat(42)}!`])("rejects the malformed code %j before touching the database", async (bad) => {
    const { db, binding } = setup();
    expect(await binding.consume(bad, private3003)).toBe("invalid");
    expect(db.statements).toHaveLength(0);
  });

  it("never rebinds a bound user: the code is spent and the binding is unchanged", async () => {
    const { db, binding } = setup();
    const { code } = await binding.issueCode("u");
    db.users.get("u")!.telegram_user_id = "5005"; // bound after the code was issued
    db.users.get("u")!.telegram_chat = "5005";
    expect(await binding.consume(code, private3003)).toBe("invalid");
    expect(db.users.get("u")?.telegram_user_id).toBe("5005");
    expect(db.codes.size).toBe(0);
  });

  it("never gives one Telegram account to a second user", async () => {
    const { db, binding } = setup();
    db.addUser("taken", "3003");
    const { code } = await binding.issueCode("u");
    expect(await binding.consume(code, private3003)).toBe("invalid");
    expect(db.users.get("u")?.telegram_user_id).toBeNull();
    expect(db.users.get("taken")?.telegram_user_id).toBe("3003");
  });

  it("spends the code of the loser of a concurrent bind: the unique violation undoes only the bind", async () => {
    const { db, binding } = setup();
    const { code } = await binding.issueCode("u");
    db.failOn(/^UPDATE users SET telegram_user_id/, "23505");
    expect(await binding.consume(code, private3003)).toBe("invalid");
    expect(db.codes.size).toBe(0);
    expect(db.users.get("u")?.telegram_user_id).toBeNull();
    expect(db.statements).toContain("SAVEPOINT bind");
    expect(db.statements).toContain("ROLLBACK TO SAVEPOINT bind");
    // The spent code cannot be replayed, by the same Telegram account or any other.
    expect(await binding.consume(code, private3003)).toBe("invalid");
    expect(await binding.consume(code, { userId: "4004", chatId: "4004", chatType: "private" })).toBe("invalid");
    expect(db.users.get("u")?.telegram_user_id).toBeNull();
  });

  it("rolls back and surfaces unexpected database failures", async () => {
    const { db, binding } = setup();
    const { code } = await binding.issueCode("u");
    db.failOn(/^UPDATE users SET telegram_user_id/);
    await expect(binding.consume(code, private3003)).rejects.toThrow();
    expect(db.codes.size).toBe(1);
    expect(await binding.consume(code, private3003)).toBe("bound");
  });
});
