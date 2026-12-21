import { expect, it } from "vitest";
import { AdapterError, toAdapterError } from "../src/adapters/errors.js";
import { FakePg } from "./oauth-fakes.js";

it("replaces verified grants with each connection, denying writes on a read-only reconnect", async () => {
  const db = new FakePg();
  db.addUser("u");
  const store = db.store();
  const input = { userId: "u", provider: "gmail", address: "mail@example.test" } as const;
  const write = { kind: "write", accountId: "a", credentials: "synthetic" } as const;
  await store.connectOAuthAccount({ ...input, plan: () => ({ ...write, grantedCapabilities: ["draft", "send"] }) });
  expect((await store.getAccount("u", "a"))?.grantedCapabilities).toEqual(["draft", "send"]);
  expect(await store.getAccount("other", "a")).toBeNull();
  await store.connectOAuthAccount({ ...input, plan: () => write });
  expect((await store.listAccounts("u"))[0]?.grantedCapabilities).toEqual([]);
});

it("keeps write failures fixed and discards provider details", () => {
  for (const code of ["draft_changed", "invalid_draft", "insufficient_scope", "send_unknown"] as const) {
    const error = toAdapterError(new AdapterError(code));
    expect(error.code).toBe(code);
    expect(error.message).toBeTruthy();
    expect(error.cause).toBeUndefined();
    expect(toAdapterError({ code, message: "private" }).code).toBe("provider_error");
  }
});
