import { decryptCredentials } from "../crypto/credentials.js";
import type { Account } from "../adapters/types.js";
import type { Store } from "../db/store.js";
import { parseOAuthSecret } from "../oauth/types.js";
import { AdapterError } from "../adapters/errors.js";

/** The Microsoft tenant of a mailbox, from a trusted source (never from a push payload). */
export type TenantResolver = (userId: string, account: Account) => Promise<string>;

/**
 * Reads the tenant GUID from the account's own encrypted OAuth record, which onboarding verified. The decrypted record
 * stays inside this function and only the lower-case GUID leaves it.
 */
export function storedTenant(store: Pick<Store, "getEncryptedCredentials">, masterKey: Buffer): TenantResolver {
  return async (userId, account) => {
    const blob = await store.getEncryptedCredentials(userId, account.accountId);
    if (!blob) throw new AdapterError("policy_blocked");
    const secret = parseOAuthSecret(decryptCredentials<unknown>(masterKey, account.accountId, blob));
    if (secret?.provider !== "m365" || !secret.tenant) throw new AdapterError("policy_blocked");
    return secret.tenant.toLowerCase();
  };
}
