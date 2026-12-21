import { createHash, randomBytes } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import * as oidc from "openid-client";
import { z } from "zod";
import { federation, secure, type AuthEnv } from "./auth.js";
import { quotaSettings } from "./db/quotas.js";
import { IdentityConflict, type IdentityStore } from "./db/identity.js";
import type { RedisLike } from "./oauth/types.js";

const random = () => randomBytes(32).toString("base64url");
const hash = (value: string) => createHash("sha256").update(value).digest("hex");
const cookie = "__Host-mailbridge-signup";
const ttl = 300_000;

export function signupSettings(env: AuthEnv) {
  if (env.SIGNUP_ENABLED !== "true") return;
  const policy = federation(env);
  if (!policy || !env.SIGNUP_CLIENT_ID?.trim() || !env.SIGNUP_CLIENT_SECRET?.trim() || !quotaSettings(env)?.signup)
    throw new Error("Incomplete signup settings");
  return { ...policy, clientId:env.SIGNUP_CLIENT_ID, secret:env.SIGNUP_CLIENT_SECRET };
}

export function signupHandler(env: AuthEnv, redis: RedisLike, identities: Pick<IdentityStore,"signup">,
  network = fetch, reserve?: () => Promise<boolean>) {
  const settings = signupSettings(env);
  if (!settings) return;
  if (!reserve) throw new Error("Signup requires quotas");
  const {issuer,origin,clientId,secret,identity} = settings;
  const callback = origin + "/signup/callback";
  let config: Promise<oidc.Configuration> | undefined;
  async function discover() {
    const client = await oidc.discovery(new URL(issuer), clientId, secret, undefined, {
      [oidc.customFetch]: (url,options) => network(url,{...options,redirect:"error"} as RequestInit),
      timeout:5, execute:[oidc.enableNonRepudiationChecks],
    });
    const m = client.serverMetadata();
    if (m.issuer !== issuer) throw new Error();
    secure(m.authorization_endpoint);
    secure(m.token_endpoint);
    secure(m.jwks_uri);
    return client;
  }
  function getClient() {
    return config ??= discover().catch(e => { config = undefined; throw e; });
  }
  return async (req: IncomingMessage,res: ServerResponse) => {
    res.setHeader("Cache-Control","no-store");
    res.setHeader("Referrer-Policy","no-referrer");
    const fail = (status = 400) => { res.writeHead(status).end("Registration unavailable"); };
    if (req.method !== "GET") return fail(405);
    try {
      if (req.url === "/signup/start") {
        const client = await getClient();
        const state = random(), nonce = random(), binding = random(), verifier = oidc.randomPKCECodeVerifier();
        const url = oidc.buildAuthorizationUrl(client, { redirect_uri:callback, scope:"openid email", state, nonce,
          code_challenge_method:"S256", code_challenge:await oidc.calculatePKCECodeChallenge(verifier) });
        if (!await redis.setPx("signup:"+hash(state), JSON.stringify({nonce,verifier,binding:hash(binding)}),ttl,true))
          return fail(503);
        res.writeHead(302,{Location:url.href,"Set-Cookie":cookie+"="+binding+"; Secure; HttpOnly; SameSite=Lax; Path=/; Max-Age=300"}).end();
        return;
      }
      if (!req.url?.startsWith("/signup/callback?")) return fail();
      const url = new URL(origin + req.url);
      const q = url.searchParams;
      if (url.hash || [...q.keys()].some(k => !["code","state","iss","error"].includes(k) || q.getAll(k).length !== 1))
        return fail();
      const state = q.get("state");
      if (!state || !/^[\w-]{43}$/.test(state)) return fail();
      const saved = await redis.getDel("signup:"+hash(state));
      const bindings = req.headers.cookie?.split(/;\s*/).filter(v => v.startsWith(cookie+"="));
      if (!saved || bindings?.length !== 1) return fail();
      const record = JSON.parse(saved);
      const code = q.get("code");
      if (record.binding !== hash(bindings[0]!.slice(cookie.length+1)) || !code || q.has("error") ||
          (q.has("iss") && q.get("iss") !== issuer)) return fail();
      res.setHeader("Set-Cookie",cookie+"=; Secure; HttpOnly; SameSite=Lax; Path=/; Max-Age=0");
      if (!await redis.setPx("signup-code:"+hash(code),"1",ttl,true)) return fail();
      const tokens = await oidc.authorizationCodeGrant(await getClient(),url,{
        expectedState:state, expectedNonce:record.nonce, pkceCodeVerifier:record.verifier, idTokenExpected:true,
      });
      const claims = tokens.claims();
      if (!claims || claims.email_verified !== true || !z.email().max(254).safeParse(claims.email).success) return fail();
      const id = identity(claims);
      if (!await reserve()) return fail(429);
      await identities.signup(id,String(claims.email));
      res.writeHead(200,{"content-type":"text/plain"}).end("Registration complete. Return to your MCP client.");
    } catch (e) { fail(e instanceof IdentityConflict ? 409 : 400); }
  };
}
