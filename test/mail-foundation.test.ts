import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { authorize } from "../src/adapters/imap-transport.js";
import { requiredScopes } from "../src/auth.js";
import { loadConfig } from "../src/config.js";
import { NotificationStore } from "../src/db/notifications.js";
import { OrganizationStore } from "../src/db/mail-access.js";
import { Store } from "../src/db/store.js";
import { buildAuthorizeUrl, consentGrants, verifiedWrites, GMAIL_READONLY_SCOPE } from "../src/oauth/providers.js";
import { bin, privatePostgres } from "./private-postgres.js";

const tenant = randomUUID();
const grant = { userId:"u", scopes:["read","notify","organize"] };
const other = { ...grant,userId:"v" };
const config = { enabled:true,google:true,microsoft:true,pollSeconds:60,batch:10 };
const expiry = new Date(Date.now()+3600000);
const change = { tool:"archive_message",messageId:"one" } as const;

it("separates scopes and explicit consent even with overlapping grants", () => {
  const scopes = (name:string) => requiredScopes({method:"tools/call",params:{name}});
  expect(scopes("list_folders")).toEqual(["read"]);
  expect(scopes("modify_labels")).toEqual(["organize"]);
  expect(scopes("list_notifications")).toEqual(["notify","read"]);
  const graph = verifiedWrites("m365",["Mail.ReadWrite","Mail.Send"]);
  expect(consentGrants([],"organize",graph)).toEqual(["organize"]);
  expect(consentGrants([],"draft",graph)).toEqual(["draft"]);
  expect(consentGrants(graph,"draft",graph)).toEqual(["draft","organize"]);
  expect(consentGrants(graph,undefined,graph)).toEqual([]);
  const google = verifiedWrites("gmail",[GMAIL_READONLY_SCOPE,GMAIL_READONLY_SCOPE.replace("readonly","modify")]);
  expect(consentGrants(graph,"organize",google)).toEqual(["organize"]);
  const p = { tenant,clientId:"client",redirectUri:"uri",state:"state",codeChallenge:"proof",access:"organize" } as const;
  expect(buildAuthorizeUrl("gmail",p)).not.toContain("compose");
  expect(buildAuthorizeUrl("gmail",{...p,current:["draft"]})).toMatch(/compose.*modify/);
  expect(buildAuthorizeUrl("m365",p)).not.toContain("Mail.Send");
  expect(buildAuthorizeUrl("m365",{...p,current:["draft","send"]})).toContain("Mail.Send");
});

it("requires explicit transport provisioning independently of draft", () => {
  const account = { ...grant,accountId:"a",provider:"imap",mailboxType:"own",status:"ok",organizeEnabled:true,
    grantedCapabilities:["organize"],isDefault:false,address:"a@example.test",label:"a",sendPolicy:"draft_only" } as const;
  const creds = { username:"a",host:"mail.example.test",imapPassword:"synthetic" };
  expect(() => authorize({},account,creds,"organize")).toThrow();
  expect(() => authorize({provision:()=>creds},account,creds,"organize")).toThrow();
  expect(authorize({provision:()=>({...creds,organize:true})},account,creds,"organize")).toBeTruthy();
});

it("validates polling bounds and independent push settings", () => {
  const env = { PUBLIC_URL:"https://mail.example.test",DATABASE_URL:"test",MASTER_KEY:"test",REDIS_URL:"test" };
  expect(loadConfig(env)).toMatchObject({ORGANIZE_ENABLED:"false",NOTIFICATIONS_ENABLED:"false"});
  for (const bad of [{NOTIFICATION_BATCH:"101"},{NOTIFICATION_POLL_SECONDS:"0"},{GOOGLE_PUBSUB_ENABLED:"true"},
    {MICROSOFT_WEBHOOK_ENABLED:"true",NOTIFICATIONS_ENABLED:"true"}]) expect(()=>loadConfig({...env,...bad})).toThrow();
  const ms = {...env,MICROSOFT_WEBHOOK_ENABLED:"true",NOTIFICATIONS_ENABLED:"true",M365_CLIENT_ID:"id",M365_CLIENT_SECRET:"test"};
  expect(loadConfig(ms).GOOGLE_PUBSUB_ENABLED).toBe("false");
  expect(()=>loadConfig({...ms,PUBLIC_URL:"http://localhost"})).toThrow();
});

describe.skipIf(!bin)("populated 007 upgrade and durable access checks", () => {
  const db = privatePostgres(true);
  let store: NotificationStore;
  const sql = (name:string) => readFileSync("src/db/migrations/"+name+".sql","utf8");
  beforeAll(async () => {
    await db().query(sql("006_identities")+sql("007_quotas"));
    await db().query(`INSERT INTO users(user_id,email) VALUES('u','u@example.test'),('v','v@example.test');
      INSERT INTO accounts(user_id,account_id,address,label,credentials,provider,auth_type,granted_capabilities) VALUES
      ('u','a','a@example.test','A','test','gmail','oauth2','{draft}'),
      ('v','b','a@example.test','B','test','gmail','oauth2','{}'),
      ('u','c','c@example.test','C','test','m365','oauth2','{}');
      INSERT INTO mcp_tokens(token_hash,user_id,label) VALUES('legacy','u','old')`);
    const c = await db().connect();
    try {
      await c.query("BEGIN");
      await c.query("ALTER TABLE accounts ADD CHECK(granted_capabilities <@ ARRAY['draft','send'])");
      await expect(c.query(sql("008_mail"))).rejects.toThrow("Unexpected legacy capability constraint");
    } finally {
      await c.query("ROLLBACK");
      c.release();
    }
    await db().query(sql("008_mail"));
    store = new NotificationStore(db(),config);
  });
  beforeEach(async () => {
    await db().query(`TRUNCATE notification_jobs,notification_cleanup,tool_quotas,identities CASCADE;
      UPDATE accounts SET status='ok'; UPDATE users SET disabled_at=NULL`);
  });
  it("preserves defaults and validates both arrays", async () => {
    await db().query("INSERT INTO mcp_tokens(token_hash,user_id,label) VALUES('new','v','new')");
    for (const r of (await db().query("SELECT scopes FROM mcp_tokens")).rows) expect(r.scopes).toEqual(["read","connect","draft","send"]);
    expect(await new Store(db()).getAccount("u","a")).toMatchObject({organizeEnabled:false,grantedCapabilities:["draft"]});
    await db().query("UPDATE mcp_tokens SET scopes='{organize,notify}'");
    await expect(db().query("UPDATE mcp_tokens SET scopes='{bad}'")).rejects.toMatchObject({code:"23514"});
    await expect(db().query("UPDATE accounts SET granted_capabilities='{bad}'")).rejects.toMatchObject({code:"23514"});
  });
  it("requires policy, owner, scope and grant, pre-audits and blocks uncertain repeats", async () => {
    const org = new OrganizationStore(db(),config);
    await expect(org.begin(grant,"a",change)).rejects.toThrow();
    await db().query("UPDATE accounts SET organize_enabled=true WHERE account_id='a'");
    await expect(org.begin(grant,"a",change)).rejects.toThrow();
    await db().query("UPDATE accounts SET granted_capabilities='{organize,draft}' WHERE account_id='a'");
    await expect(org.begin(other,"a",change)).rejects.toThrow();
    await expect(org.begin({...grant,scopes:["read"]},"a",change)).rejects.toThrow();
    const {account,attempt} = await org.begin(grant,"a",change);
    expect((await db().query("SELECT result FROM audit_log WHERE tool='archive_message'")).rows[0].result).toBe("pending");
    await org.finish(account,attempt,{outcome:"unknown"});
    await expect(org.begin(grant,"a",change)).rejects.toThrow();
    const accounts = new Store(db());
    await accounts.replaceCredentials("u","a","test","next",["organize","send"]);
    const fresh = await accounts.getAccount("u","a");
    expect(fresh?.grantedCapabilities).toEqual(["organize"]);
    expect(fresh?.consentRevision).not.toBe(account.consentRevision);
  });
  it("fences stale leases, deduplicates with expiry and charges scoped quota", async () => {
    await store.configure(grant,"a",true);
    const claimed = (await Promise.all([store.claim(),store.claim()])).flat();
    expect(claimed).toHaveLength(1);
    const [old] = claimed;
    expect(await store.claim()).toEqual([]);
    await db().query("UPDATE notification_jobs SET lease_until=now()");
    const [job] = await store.claim();
    await expect(store.complete(old!,null)).rejects.toThrow();
    const page = {cursor:"one",messageIds:["id","id"],more:true};
    expect(await store.complete(job!,page)).toEqual({count:1,alertPending:false});
    expect((await store.complete((await store.claim())[0]!,page)).count).toBe(0);
    await db().query("UPDATE notification_events SET expires_at=now()");
    expect((await store.complete((await store.claim())[0]!,page)).count).toBe(1);
    const limited = new NotificationStore(db(),{...config,limit:1});
    expect(await limited.list(grant,"a")).toHaveLength(1);
    await expect(limited.list(grant,"a")).rejects.toMatchObject({code:"rate_limited"});
    await expect(store.list(other,"a")).rejects.toThrow();
  });
  it("coalesces Gmail hints across owners without losing in-flight wakeups", async () => {
    await store.configure(grant,"a",true);
    await store.configure(other,"b",true);
    const jobs = await store.claim();
    for (const job of jobs) await store.watch(job,expiry);
    expect(await store.wakeGmail("A@example.test")).toBe(2);
    await store.wakeGmail("a@example.test");
    for (const job of jobs) await store.complete(job,{cursor:"two",messageIds:[]});
    expect((await store.claim()).map(j=>j.cursor)).toEqual(["two","two"]);
    await store.configure(grant,"a",false);
    expect(await store.claimCleanup()).toEqual([]);
    await store.configure(other,"b",false);
    const cleanup = await store.claimCleanup();
    expect(cleanup).toHaveLength(2);
    await store.finishCleanup(cleanup[0]!,true);
  });
  it("rejects disabled owners, identities, revoked opt-ins and reauth", async () => {
    await store.configure(grant,"a",true);
    await db().query("UPDATE users SET disabled_at=now()");
    expect(await store.claim()).toEqual([]);
    await db().query("UPDATE users SET disabled_at=NULL; UPDATE accounts SET status='reauth_required'");
    expect(await store.claim()).toEqual([]);
    await db().query(`UPDATE accounts SET status='ok'; INSERT INTO identities(issuer,subject,user_id,provider,google_sub,disabled_at)
      VALUES('test','subject','u','google','sub',now())`);
    expect(await store.claim()).toEqual([]);
    await db().query("UPDATE identities SET disabled_at=NULL");
    const [job] = await store.claim();
    await db().query("UPDATE identities SET disabled_at=now()");
    await expect(store.complete(job!,null)).rejects.toThrow();
    await db().query("UPDATE identities SET disabled_at=NULL");
    await store.configure(grant,"a",false);
    await expect(store.complete(job!,null)).rejects.toThrow();
  });
  it("requires separate chat consent and consumes coalesced alerts once", async () => {
    await expect(store.configure(grant,"a",true,true)).rejects.toThrow();
    await db().query("UPDATE users SET telegram_user_id='123',telegram_chat='123' WHERE user_id='u'");
    await store.configure(grant,"a",true,true);
    const job = (await store.claim())[0]!;
    await store.complete(job,{cursor:"first",messageIds:["id","id2"],more:true});
    expect(await store.takeAlert(job)).toBe("123");
    expect(await store.takeAlert(job)).toBeUndefined();
    await store.complete((await store.claim())[0]!,{cursor:"next",messageIds:["id3"]});
    await db().query("UPDATE users SET telegram_user_id=NULL,telegram_chat=NULL WHERE user_id='u'");
    expect(await store.takeAlert(job)).toBeUndefined();
  });
  it("binds pending Graph validation and preserves a credential-free tombstone on cascade", async () => {
    await store.configure(grant,"c",true);
    const job = (await store.claim())[0]!;
    const b = { tenant,resource:"resource",subscriptionId:"subscription",clientState:randomUUID() };
    const nonce = randomUUID();
    await store.prepareGraph(job,tenant,b.resource,b.clientState,nonce);
    expect(await store.pendingGraph(nonce)).toBe(true);
    await store.bindGraph(job,b,expiry);
    expect(await store.pendingGraph(nonce)).toBe(false);
    expect(await store.wakeGraph({...b,tenant:randomUUID()})).toBe(0);
    expect(await store.wakeGraph({...b,clientState:randomUUID()})).toBe(0);
    expect(await store.wakeGraph(b)).toBe(1);
    await db().query("DELETE FROM accounts WHERE account_id='c'");
    const rows = (await db().query("SELECT * FROM notification_cleanup")).rows;
    expect(rows[0]).toMatchObject({subscription_id:b.subscriptionId,expires_at:expiry});
    expect(JSON.stringify(rows)).not.toContain(b.clientState);
    expect(await store.claimCleanup()).toEqual([]);
  });
});
