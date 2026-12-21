import { createHash, randomUUID } from "node:crypto";
import { beforeAll, describe, expect, it } from "vitest";
import { IdentityConflict, IdentityStore } from "../src/db/identity.js";
import { migrate } from "../src/db/migrations.js";
import { Store } from "../src/db/store.js";
import { bin, privatePostgres } from "./private-postgres.js";

describe.skipIf(!bin)("identity upgrade from populated 005", () => {
  const database = privatePostgres(true);
  const email = "same@example.test";
  const google = { issuer: "https://issuer.example.test", subject: "one", provider: "google", googleSub: "123" } as const;
  const microsoft = { issuer: google.issuer, subject: "two", provider: "microsoft",
    tenantId: randomUUID(), objectId: randomUUID() } as const;
  const bearer = randomUUID();
  const hash = createHash("sha256").update(bearer).digest("hex");
  let store: IdentityStore;

  beforeAll(async () => {
    const pool = database();
    store = new IdentityStore(pool);
    await pool.query("INSERT INTO users(user_id,email) VALUES ('legacy',$1)", [email]);
    await pool.query("INSERT INTO mcp_tokens(token_hash,user_id,label) VALUES ($1,'legacy','private')", [hash]);
    const clients = await Promise.all([pool.connect(), pool.connect()]);
    try {
      const first = clients[0]!;
      await first.query("CREATE TABLE identities (id int)");
      await expect(migrate(first)).rejects.toMatchObject({ code: "42P07" });
      expect((await first.query("SELECT FROM pg_locks WHERE locktype='advisory' AND pid=pg_backend_pid()")).rowCount).toBe(0);
      await first.query("DROP TABLE identities");
      await Promise.all(clients.map(migrate));
    } finally {
      clients.forEach(c => c.release());
    }
  });

  it("preserves private unlinked users and returns partial grants", async () => {
    const pool = database();
    const tokens = new Store(pool);
    expect((await pool.query("SELECT FROM schema_migrations WHERE name LIKE '006%'")).rowCount).toBe(1);
    expect((await pool.query("SELECT FROM identities WHERE user_id='legacy'")).rowCount).toBe(0);
    expect((await pool.query("SELECT scopes FROM mcp_tokens WHERE user_id='legacy'")).rows[0].scopes)
      .toEqual(["read","connect","draft","send"]);
    expect(await tokens.grantForToken(bearer)).toMatchObject({userId:"legacy"});
    await pool.query("UPDATE users SET disabled_at=now() WHERE user_id='legacy'");
    expect(await tokens.grantForToken(bearer)).toBeNull();
    await pool.query("UPDATE users SET disabled_at=NULL WHERE user_id='legacy'; UPDATE mcp_tokens SET scopes='{read}'");
    expect(await tokens.grantForToken(bearer)).toEqual({userId:"legacy", scopes:["read"]});
    await expect(pool.query("UPDATE mcp_tokens SET scopes='{bad}'")).rejects.toMatchObject({ code: "23514" });
  });

  it("registers independent same-email owners and rolls back duplicate bindings", async () => {
    const pool = database();
    expect(await store.resolve(google)).toBeNull();
    const results = await Promise.allSettled([store.signup(google, email), store.signup(google, email)]);
    expect(results.filter(r => r.status === "fulfilled")).toHaveLength(1);
    const user = await store.resolve(google);
    expect(user).toBeTruthy();
    const other = await store.signup(microsoft, email);
    expect(await store.resolve(microsoft)).toBe(other);
    expect(new Set([user, other, "legacy"]).size).toBe(3);
    for (const id of [{ ...google, subject: "new" }, { ...google, googleSub: "456" },
      { ...microsoft, subject: "new" }, { ...microsoft, tenantId: randomUUID() },
      { ...microsoft, objectId: randomUUID() }, { ...microsoft, subject: google.subject }]) {
      expect(await store.resolve(id)).toBeNull();
      await expect(store.signup(id, email)).rejects.toBeInstanceOf(IdentityConflict);
    }
    expect((await pool.query("SELECT FROM users WHERE email=$1", [email])).rowCount).toBe(3);
    await expect(pool.query("UPDATE identities SET google_sub='changed' WHERE user_id=$1", [user])).rejects.toThrow("immutable");
    await pool.query("UPDATE users SET disabled_at=now() WHERE user_id=$1", [other]);
    expect(await store.resolve(microsoft)).toBeNull();
    const token = randomUUID();
    await pool.query("INSERT INTO mcp_tokens(token_hash,user_id,label) VALUES ($1,$2,'test')",
      [createHash("sha256").update(token).digest("hex"), user]);
    const tokens = new Store(pool);
    expect(await tokens.grantForToken(token)).toMatchObject({userId:user});
    await pool.query("UPDATE identities SET disabled_at=now() WHERE user_id=$1", [user]);
    expect(await store.resolve(google)).toBeNull();
    expect(await tokens.grantForToken(token)).toBeNull();
  });
});
