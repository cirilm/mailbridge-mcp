import { expect, it, vi } from "vitest";
import { GmailOrganizationAdapter } from "../src/adapters/gmail-organize.js";
import { M365OrganizationAdapter } from "../src/adapters/m365-organize.js";
import { handle } from "../src/adapters/policy-organize.js";
import type { Account } from "../src/adapters/types.js";

const gmail: Account = {
  userId: "user", accountId: "box", label: "Mailbox", address: "self@example.test", provider: "gmail",
  mailboxType: "own", status: "ok", grantedCapabilities: ["organize"], organizeEnabled: true,
  sendPolicy: "draft_only", isDefault: true,
};
const graph: Account = { ...gmail, provider: "m365" };
const creds = { accessToken: "synthetic" };
const messageId = "box:abc";
const archive = { tool: "archive_message" as const, messageId };
const labels = [
  ...["INBOX", "TRASH", "SPAM", "DRAFT", "SENT", "CHAT", "STARRED", "UNREAD"]
    .map(id => ({ type: "system", id, name: id })),
  { type: "user", id: "Label_1", name: "Team" }, { type: "user", id: "Label_2", name: "Old" },
  { type: "user", id: "Label_3", name: "ＴＲＡＳＨ/Work" },
];

function google(post = async () => Response.json({ id: "abc" }), deadlineMs?: number) {
  const posts: unknown[] = [];
  const state = { labels };
  const fetchImpl = vi.fn(async (url: string, init: RequestInit) => {
    if (init.method === "GET" && url.endsWith("/labels")) return Response.json(state);
    posts.push({ url, body: JSON.parse(String(init.body)), redirect: init.redirect });
    return post();
  });
  return { adapter: new GmailOrganizationAdapter({ fetchImpl, deadlineMs }), posts, state, fetchImpl };
}

it("edits only explicitly selected user labels and archives separately", async () => {
  const { adapter, posts } = google();
  const folders = await adapter.listFolders(gmail, creds);
  expect(folders.map(f => f.name)).toEqual(["Team", "Old"]);
  const change = { tool: "modify_labels" as const, messageId, add: [folders[0]!.id], remove: [folders[1]!.id] };
  expect(await adapter.organize(gmail, creds, change)).toEqual({ outcome: "ok", messageId });
  expect(await adapter.organize(gmail, creds, archive)).toEqual({ outcome: "ok", messageId });
  const target = { url: "https://gmail.googleapis.com/gmail/v1/users/me/messages/abc/modify", redirect: "manual" };
  expect(posts).toEqual([
    { ...target, body: { addLabelIds: ["Label_1"], removeLabelIds: ["Label_2"] } },
    { ...target, body: { addLabelIds: [], removeLabelIds: ["INBOX"] } },
  ]);
});

it("revalidates label ownership, existence, type, conflicts and aliases before dispatch", async () => {
  const { adapter, state, posts } = google();
  const [team] = await adapter.listFolders(gmail, creds);
  const edit = { tool: "modify_labels" as const, messageId, add: [team!.id], remove: [] };
  for (const id of [...labels.filter(l => l.type === "system").map(l => handle(gmail, l.id)),
    handle(gmail, "Label_3"), "Label_1", handle({ ...gmail, userId: "other" }, "Label_1")]) {
    expect(await adapter.organize(gmail, creds, { ...edit, add: [id] })).toEqual({ outcome: "rejected" });
  }
  expect(await adapter.organize(gmail, creds, { ...edit, remove: edit.add })).toEqual({ outcome: "rejected" });
  state.labels = labels.filter(l => l.id !== "Label_1");
  expect(await adapter.organize(gmail, creds, edit)).toEqual({ outcome: "rejected" });
  expect(posts).toEqual([]);
});

it("allows reads without write consent and stops unauthorized mutations before I/O", async () => {
  const { adapter, fetchImpl } = google();
  for (const override of [{ mailboxType: "shared" }, { status: "error" }, { provider: "imap" },
    { organizeEnabled: false }, { grantedCapabilities: ["send"] }]) {
    expect(await adapter.organize({ ...gmail, ...override } as Account, creds, archive)).toEqual({ outcome: "rejected" });
  }
  for (const id of ["other:abc", "box:../x", "abc"]) {
    expect(await adapter.organize(gmail, creds, { ...archive, messageId: id })).toEqual({ outcome: "rejected" });
  }
  expect(await adapter.organize(gmail, creds, archive, AbortSignal.abort())).toEqual({ outcome: "rejected" });
  expect(fetchImpl).not.toHaveBeenCalled();
  expect((await adapter.listFolders({ ...gmail, grantedCapabilities: [] }, creds)).every(f => !f.writable)).toBe(true);
});

it("never retries an uncertain HTTP mutation, including cancellation or a stalled provider", async () => {
  const controller = new AbortController();
  for (const post of [
    async () => Response.json({ id: "abc" }, { status: 202 }),
    async () => Response.json({ id: "wrong" }), async () => new Response(null, { status: 503 }),
    async () => { throw new Error("transport"); }, async () => new Promise<Response>(() => {}),
    async () => { controller.abort(); return Response.json({ id: "abc" }); },
  ]) {
    const { adapter, posts } = google(post, 250);
    expect(await adapter.organize(gmail, creds, archive, controller.signal)).toEqual({ outcome: "unknown" });
    expect(posts).toHaveLength(1);
  }
}, 2000);

const optionalSystem = ["clutter", "conflicts", "conversationhistory", "localfailures",
  "scheduled", "searchfolders", "serverfailures", "syncissues"];

function microsoft(response: object = { id: "new", parentFolderId: "f2" }) {
  const ids = new Map(["msgfolderroot", "inbox", "archive", "deleteditems", "junkemail",
    "recoverableitemsdeletions", "drafts", "outbox", "sentitems", ...optionalSystem].map((key, i) => [key, "f" + i]));
  const folder = (id: string, parentFolderId = "f0", displayName = "Localized", childFolderCount = 0) =>
    ({ id, parentFolderId, displayName, isHidden: false, childFolderCount });
  const state = {
    source: { id: "abc", parentFolderId: "f1", isDraft: false } as object,
    overrides: new Map<string, number | object>(),
    root: [...Array.from(ids.values()).slice(1).map((id, i) => folder(id, "f0", "Localized", i >= 2 ? 1 : 0)), folder("work", "f0", "Work", 1),
      folder("junkEmail"), folder("snoozed"), folder("recoverableItemsPurges"), folder("unsafe", "f0", "Deleted Items")],
    child: [folder("nested", "work", "Team")],
  };
  const posts: unknown[] = [];
  const reads: string[] = [];
  const adapter = new M365OrganizationAdapter({ fetchImpl: async (url, init) => {
    const path = new URL(url).pathname;
    if (init.method === "POST") {
      posts.push({ path, body: JSON.parse(String(init.body)) });
      return Response.json(response);
    }
    reads.push(path);
    if (path.endsWith("/mailFolders")) return Response.json({ value: state.root });
    if (path.endsWith("/work/childFolders")) return Response.json({ value: state.child });
    if (path.endsWith("/messages/abc")) return Response.json(state.source);
    const alias = path.split("/").pop()!;
    const override = state.overrides.get(alias);
    if (typeof override === "number") return new Response(null, { status: override });
    return Response.json(override ?? { id: ids.get(alias) });
  } });
  return { adapter, posts, reads, state, ids };
}

it("excludes resolved Graph system folders, raw aliases and their subtrees, then rechecks ancestry", async () => {
  const { adapter, state, posts, reads, ids } = microsoft({ id: "next", parentFolderId: "nested" });
  const choices = await adapter.listFolders(graph, creds);
  expect(choices.map(f => f.name)).toEqual(["Localized", "Localized", "Work", "Team"]);
  const move = { tool: "move_message" as const, messageId, folderId: choices[3]!.id };
  expect(await adapter.organize(graph, creds, move)).toEqual({ outcome: "ok", messageId: "box:next" });
  state.child[0]!.parentFolderId = "f3";
  expect(await adapter.organize(graph, creds, move)).toEqual({ outcome: "rejected" });
  state.child = [];
  for (const id of [...Array.from(ids.values()).slice(3), "snoozed", "recoverableItemsPurges", "junkEmail", "nested"]) {
    expect(await adapter.organize(graph, creds, { ...move, folderId: handle(graph, id) })).toEqual({ outcome: "rejected" });
  }
  expect(reads.filter(r => r.includes("/childFolders")).every(r => r.endsWith("/work/childFolders"))).toBe(true);
  expect(posts).toEqual([{ path: "/v1.0/me/messages/abc/move", body: { destinationId: "nested" } }]);
});

it("requires a fresh destination-bound Graph ID after archive", async () => {
  const { adapter, posts } = microsoft();
  expect(await adapter.organize(graph, creds, archive)).toEqual({ outcome: "ok", messageId: "box:new" });
  expect(posts).toEqual([{ path: "/v1.0/me/messages/abc/move", body: { destinationId: "f2" } }]);
  for (const response of [{}, { id: "abc", parentFolderId: "f2" }, { id: "new", parentFolderId: "f3" }]) {
    const fake = microsoft(response);
    expect(await fake.adapter.organize(graph, creds, archive)).toEqual({ outcome: "unknown" });
    expect(fake.posts).toHaveLength(1);
  }
});

it("reports a definitive permission refusal without retry", async () => {
  const { adapter, posts } = google(async () => new Response(null, { status: 403 }));
  expect(await adapter.organize(gmail, creds, archive)).toEqual({ outcome: "rejected" });
  expect(posts).toHaveLength(1);
});

it("allows ordinary moves without optional Graph folders and refuses unavailable archive", async () => {
  const { adapter, state, posts, ids } = microsoft({ id: "next", parentFolderId: "work" });
  for (const alias of ["archive", "recoverableitemsdeletions", ...optionalSystem]) {
    state.overrides.set(alias, 404);
    state.root = state.root.filter(f => f.id !== ids.get(alias));
  }
  const choices = await adapter.listFolders(graph, creds);
  expect(choices.map(f => f.name)).toEqual(["Localized", "Work", "Team"]);
  expect(await adapter.organize(graph, creds, archive)).toEqual({ outcome: "rejected" });
  const move = { tool: "move_message" as const, messageId, folderId: handle(graph, "work") };
  expect(await adapter.organize(graph, creds, move)).toEqual({ outcome: "ok", messageId: "box:next" });
  expect(posts).toEqual([{ path: "/v1.0/me/messages/abc/move", body: { destinationId: "work" } }]);
});

it.each(["msgfolderroot", "inbox", "deleteditems", "junkemail", "drafts", "outbox", "sentitems"])(
  "requires Graph folder %s", async alias => {
    const { adapter, state, posts } = microsoft();
    state.overrides.set(alias, 404);
    await expect(adapter.listFolders(graph, creds)).rejects.toMatchObject({ code: "not_found" });
    expect(await adapter.organize(graph, creds, archive)).toEqual({ outcome: "rejected" });
    expect(posts).toEqual([]);
  });

it("fails closed on optional Graph lookup errors, malformed replies and duplicate IDs", async () => {
  for (const result of [401, 403, 429, 500, {}, { id: "../bad" }, { id: "f1" }]) {
    const { adapter, state, posts } = microsoft();
    state.overrides.set("syncissues", result);
    await expect(adapter.listFolders(graph, creds)).rejects.toThrow();
    expect(await adapter.organize(graph, creds, archive)).toEqual({ outcome: "rejected" });
    expect(posts).toEqual([]);
  }
});

it("checks fresh Graph message identity, draft status and accepted source before every move", async () => {
  const { adapter, state, posts, reads } = microsoft();
  const valid = { id: "abc", parentFolderId: "nested", isDraft: false };
  state.source = valid;
  expect((await adapter.organize(graph, creds, archive)).outcome).toBe("ok");
  const invalid = [{ ...valid, id: "other" }, { ...valid, isDraft: true }, { id: "abc", parentFolderId: "f1" },
    ...["f2", "f3", "f9", "missing", "unsafe", "f0"].map(parentFolderId => ({ ...valid, parentFolderId }))];
  for (const source of invalid) {
    state.source = source;
    expect(await adapter.organize(graph, creds, archive)).toEqual({ outcome: "rejected" });
  }
  expect(reads.filter(r => r.endsWith("/messages/abc"))).toHaveLength(invalid.length + 1);
  expect(posts).toHaveLength(1);
});
