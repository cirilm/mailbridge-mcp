/**
 * Configuration: attachment links are closed by default and open only on an explicit, complete and valid setting.
 * Synthetic values only; nothing here reads the real environment.
 */
import { describe, expect, it } from "vitest";
import { ConfigError, attachmentLinkSettings, telegramSettings, loadConfig } from "../src/config.js";

const BASE = {
  PUBLIC_URL: "https://mail.example.test",
  MASTER_KEY: "c3ludGhldGljLW5vdC1hLXJlYWwta2V5LXZhbHVlLTAwMDA=",
  DATABASE_URL: "postgres://synthetic-user:synthetic-pass@db.example.test:5432/synthetic",
  REDIS_URL: "redis://redis.example.test:6379",
};

const S3 = {
  ATTACHMENT_LINKS_ENABLED: "true",
  S3_ENDPOINT: "https://s3.eu-central-1.amazonaws.com",
  S3_BUCKET: "synthetic-bucket",
  S3_REGION: "eu-central-1",
  S3_ACCESS_KEY: "SYNTHETICKEYID",
  S3_SECRET_KEY: "synthetic-secret-key-value",
};

function message(env: NodeJS.ProcessEnv): string {
  try {
    loadConfig({ ...BASE, ...env });
  } catch (err) {
    expect(err).toBeInstanceOf(ConfigError);
    return (err as Error).message;
  }
  throw new Error("expected a failure");
}

describe("attachment links are closed by default", () => {
  it("is disabled with the bare configuration", () => {
    const config = loadConfig(BASE);
    expect(config.ATTACHMENT_LINKS_ENABLED).toBe("false");
    expect(attachmentLinkSettings(config)).toBeUndefined();
  });

  it("stays disabled when the S3 settings of an older env or compose file are present", () => {
    const leftovers = {
      S3_ENDPOINT: "http://minio:9000",
      S3_BUCKET: "mailbridge-attachments",
      S3_ACCESS_KEY: "mailbridge",
      S3_SECRET_KEY: "mailbridge-dev-secret",
    };
    for (const flag of [undefined, "", "false"]) {
      const config = loadConfig({ ...BASE, ...leftovers, ...(flag === undefined ? {} : { ATTACHMENT_LINKS_ENABLED: flag }) });
      expect(attachmentLinkSettings(config)).toBeUndefined();
    }
  });

  it("ignores even garbage S3 and lifetime settings while disabled", () => {
    const config = loadConfig({ ...BASE, S3_ENDPOINT: "not a url", ATTACHMENT_LINK_TTL_SECONDS: "forever", S3_REGION: "??" });
    expect(attachmentLinkSettings(config)).toBeUndefined();
  });

  it.each(["1", "yes", "TRUE", "maybe"])("ignores the invalid leftover S3_FORCE_PATH_STYLE %j while disabled", (value) => {
    for (const flag of [undefined, "false"]) {
      const config = loadConfig({ ...BASE, ...S3, S3_FORCE_PATH_STYLE: value, ATTACHMENT_LINKS_ENABLED: flag ?? "" });
      expect(attachmentLinkSettings(config)).toBeUndefined();
    }
  });

  it.each(["1", "yes", "TRUE", "True", "on", " true"])("refuses to start on the ambiguous flag %j instead of guessing", (value) => {
    expect(message({ ATTACHMENT_LINKS_ENABLED: value })).toContain("ATTACHMENT_LINKS_ENABLED");
  });

  it("has no default bucket, region or endpoint", () => {
    const config = loadConfig(BASE);
    expect(config.S3_BUCKET).toBeUndefined();
    expect(config.S3_REGION).toBeUndefined();
    expect(config.S3_ENDPOINT).toBeUndefined();
  });
});

describe("enabled attachment links", () => {
  it("returns exactly the explicit settings, with the endpoint reduced to its origin and a 300 second default", () => {
    const settings = attachmentLinkSettings(loadConfig({ ...BASE, ...S3 }));
    expect(settings).toEqual({
      endpoint: "https://s3.eu-central-1.amazonaws.com",
      bucket: "synthetic-bucket",
      region: "eu-central-1",
      accessKeyId: "SYNTHETICKEYID",
      secretAccessKey: "synthetic-secret-key-value",
      forcePathStyle: false,
      ttlSeconds: 300,
    });
  });

  it("accepts an explicit lifetime up to 900 and path-style addressing", () => {
    const settings = attachmentLinkSettings(
      loadConfig({ ...BASE, ...S3, ATTACHMENT_LINK_TTL_SECONDS: "900", S3_FORCE_PATH_STYLE: "true", S3_ENDPOINT: "https://objects.example.test/" }),
    );
    expect(settings).toMatchObject({ ttlSeconds: 900, forcePathStyle: true, endpoint: "https://objects.example.test" });
  });

  it.each(["S3_ENDPOINT", "S3_BUCKET", "S3_REGION", "S3_ACCESS_KEY", "S3_SECRET_KEY"])("fails at start when %s is missing", (name) => {
    const env: Record<string, string> = { ...S3 };
    delete env[name];
    const text = message(env);
    expect(text).toContain(name);
    expect(text).not.toContain("synthetic-secret-key-value");
  });

  it("treats an empty value as missing", () => {
    expect(message({ ...S3, S3_REGION: "" })).toContain("S3_REGION");
  });

  it("does not fall back to an AWS region endpoint when the endpoint is missing", () => {
    const env: Record<string, string> = { ...S3 };
    delete env.S3_ENDPOINT;
    expect(message(env)).toContain("S3_ENDPOINT");
  });

  it.each([
    "http://s3.example.test",
    "ftp://s3.example.test",
    "s3.example.test",
    "https://s3.example.test/bucket",
    "https://user:pass@s3.example.test",
    "https://s3.example.test/?x=1",
    "https://s3.example.test/#frag",
  ])("rejects the endpoint %s without echoing it", (endpoint) => {
    const text = message({ ...S3, S3_ENDPOINT: endpoint });
    expect(text).toContain("S3_ENDPOINT");
    expect(text).not.toContain(endpoint);
    expect(text).not.toContain("pass@");
  });

  it.each([
    "https://0123456789abcdef.r2.cloudflarestorage.com",
    "https://account.eu.r2.cloudflarestorage.com",
    "https://pub-abc.r2.dev",
  ])("never accepts Cloudflare R2 (%s)", (endpoint) => {
    expect(message({ ...S3, S3_ENDPOINT: endpoint })).toContain("R2");
  });

  it.each(["0", "901", "1.5", "-1", "abc", "300s", "99999"])("rejects the lifetime %j", (ttl) => {
    expect(message({ ...S3, ATTACHMENT_LINK_TTL_SECONDS: ttl })).toContain("ATTACHMENT_LINK_TTL_SECONDS");
  });

  it.each(["1", "yes", "TRUE", " true", "maybe"])("rejects the ambiguous path-style flag %j when enabled", (value) => {
    const text = message({ ...S3, S3_FORCE_PATH_STYLE: value });
    expect(text).toContain("S3_FORCE_PATH_STYLE");
    if (value === "maybe") expect(text).not.toContain("maybe");
  });

  it("accepts an explicit false and an empty path-style value when enabled", () => {
    expect(attachmentLinkSettings(loadConfig({ ...BASE, ...S3, S3_FORCE_PATH_STYLE: "false" }))?.forcePathStyle).toBe(false);
    expect(attachmentLinkSettings(loadConfig({ ...BASE, ...S3, S3_FORCE_PATH_STYLE: "" }))?.forcePathStyle).toBe(false);
  });

  it("never puts a configured value in any error", () => {
    const text = message({ ...S3, S3_ENDPOINT: "http://secret-host.example.test", S3_SECRET_KEY: "super-secret-value", S3_ACCESS_KEY: "AKIASECRET" });
    for (const value of ["secret-host", "super-secret-value", "AKIASECRET", "synthetic-bucket"]) expect(text).not.toContain(value);
  });
});

describe("Telegram approvals", () => {
  const token = "123:" + "x".repeat(35);
  const secret = "s".repeat(43);
  const enabled = {
    TELEGRAM_APPROVALS_ENABLED: "true",
    TELEGRAM_BOT_TOKEN: token,
    TELEGRAM_WEBHOOK_SECRET: secret,
  };

  it("requires explicit opt-in even when both credentials are present", () => {
    expect(telegramSettings(loadConfig(BASE))).toBeUndefined();
    expect(telegramSettings(loadConfig({ ...BASE, ...enabled, TELEGRAM_APPROVALS_ENABLED: "" }))).toBeUndefined();
    expect(telegramSettings(loadConfig({ ...BASE, ...enabled }))).toMatchObject({ token, webhookSecret: secret });
  });

  it.each([
    { TELEGRAM_APPROVALS_ENABLED: "yes" },
    { TELEGRAM_BOT_TOKEN: "" }, { TELEGRAM_BOT_TOKEN: token + "/bad" },
    { TELEGRAM_WEBHOOK_SECRET: "" }, { TELEGRAM_WEBHOOK_SECRET: secret + "!" },
    { TELEGRAM_WEBHOOK_SECRET: "x".repeat(31) }, { TELEGRAM_WEBHOOK_SECRET: "x".repeat(257) },
    { TELEGRAM_BOT_USERNAME: "@wrong" },
    ...["http://localhost", "https://mail.example.test/path", "https://u@mail.example.test", "https://mail.example.test?x",
      "https://mail.example.test#fragment"].map((PUBLIC_URL) => ({ PUBLIC_URL })),
  ])("rejects malformed configuration without echoing any values, case %#", (override) => {
    const error = message({ ...enabled, ...override });
    expect(error).toContain(Object.keys(override)[0]!);
    for (const value of [token, secret, ...Object.values(override)]) if (value) expect(error).not.toContain(value);
  });

  it("rejects an incomplete pair even without the flag", () => {
    expect(message({ TELEGRAM_BOT_TOKEN: token })).toContain("TELEGRAM_WEBHOOK_SECRET");
    expect(message({ TELEGRAM_WEBHOOK_SECRET: secret })).toContain("TELEGRAM_BOT_TOKEN");
  });
});

it("defaults to unrestricted features and direct connections, and rejects unsafe combinations", () => {
  expect(loadConfig(BASE)).toMatchObject({
    READ_ONLY_MODE: "false", RESTRICT_M365_MAILBOX_TENANTS: "false", TRUSTED_PROXY_HOPS: "0",
  });
  for (const flag of ["ORGANIZE_ENABLED", "NOTIFICATIONS_ENABLED", "GOOGLE_PUBSUB_ENABLED", "MICROSOFT_WEBHOOK_ENABLED"])
    expect(message({ READ_ONLY_MODE: "true", [flag]: "true" })).toContain("READ_ONLY_MODE");
  for (const value of ["", "2", "01", "-1", "true", " 1"])
    expect(message({ TRUSTED_PROXY_HOPS: value })).toContain("TRUSTED_PROXY_HOPS");
  for (const value of [undefined, "", "common", "00000000-0000-0000-0000-000000000000",
    "9188040d-6c67-4c5b-b112-36a304b66dad", "11111111-2222-3333-4444-555555555555,"])
    expect(message({ RESTRICT_M365_MAILBOX_TENANTS: "true", MICROSOFT_TENANTS: value })).toContain("federation");
});
