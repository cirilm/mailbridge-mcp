import { randomBytes } from "node:crypto";
import { describe, expect, it } from "vitest";
import { decryptCredentials, encryptCredentials } from "../src/crypto/credentials.js";

describe("credential encryption", () => {
  const key = randomBytes(32);

  it("round-trips a secret", () => {
    const blob = encryptCredentials(key, "acc_1", { refreshToken: "r-123" });
    expect(decryptCredentials(key, "acc_1", blob)).toEqual({ refreshToken: "r-123" });
  });

  it("refuses a blob moved to another account", () => {
    const blob = encryptCredentials(key, "acc_1", { refreshToken: "r-123" });
    expect(() => decryptCredentials(key, "acc_2", blob)).toThrow();
  });

  it("refuses a wrong master key", () => {
    const blob = encryptCredentials(key, "acc_1", { refreshToken: "r-123" });
    expect(() => decryptCredentials(randomBytes(32), "acc_1", blob)).toThrow();
  });
});
