import { createServer } from "node:http";
import { once } from "node:events";
import { createHash } from "node:crypto";
import { expect, it, vi } from "vitest";
import { generateKeyPair, exportJWK, SignJWT } from "jose";
import { signupHandler } from "../src/signup.js";
import { IdentityConflict } from "../src/db/identity.js";
import { FakeRedis } from "./oauth-fakes.js";

it("requires a bound single-use state, code, exact redirect, PKCE and signed ID token nonce", async () => {
  const issuer = "https://issuer.example.test", origin = "https://bridge.example.test";
  const {publicKey,privateKey} = await generateKeyPair("RS256");
  let nonce = "", challenge = "", redirect = "";
  const network: typeof fetch = async (url,options) => {
    if (String(url).endsWith("keys")) return Response.json({keys:[{...await exportJWK(publicKey),kid:"one"}]});
    if (String(url).endsWith("token")) {
      const body = new URLSearchParams(String(options?.body));
      challenge = createHash("sha256").update(body.get("code_verifier")!).digest("base64url");
      redirect = body.get("redirect_uri")!;
      const id_token = await new SignJWT({nonce,email:"person@example.test",email_verified:true,
        mailbridge_provider:"google",google_sub:"123"}).setIssuer(issuer).setSubject("s").setAudience("client")
        .setIssuedAt().setExpirationTime("5m").setProtectedHeader({alg:"RS256",kid:"one"}).sign(privateKey);
      return Response.json({id_token,access_token:"synthetic",token_type:"Bearer"});
    }
    return Response.json({issuer,authorization_endpoint:issuer+"/authorize",token_endpoint:issuer+"/token",jwks_uri:issuer+"/keys"});
  };
  const signup = vi.fn(async () => "owner");
  const handler = signupHandler({PUBLIC_URL:origin,AUTH_MODE:"public",OIDC_ISSUER:issuer,OIDC_PROVIDERS:"google",
    GOOGLE_ELIGIBILITY:"all",SIGNUP_ENABLED:"true",SIGNUP_CLIENT_ID:"client",SIGNUP_CLIENT_SECRET:"synthetic",
    QUOTA_PER_MINUTE:"10",PREAUTH_PER_MINUTE:"20",SIGNUP_PER_MINUTE:"2"},new FakeRedis(),{signup},network,async () => true)!;
  const server = createServer(handler).listen(0,"127.0.0.1");
  await once(server,"listening");
  const base = "http://127.0.0.1:"+(server.address() as {port:number}).port;
  async function start(code:string) {
    const r = await fetch(base+"/signup/start",{redirect:"manual"});
    expect(r.status).toBe(302);
    const q = new URL(r.headers.get("location")!).searchParams;
    nonce = q.get("nonce")!;
    expect(q.get("code_challenge_method")).toBe("S256");
    const cookie = r.headers.get("set-cookie")!.split(";")[0]!;
    return { q, call:(suffix="",binding=cookie) => fetch(base+"/signup/callback?state="+q.get("state")+"&code="+code+suffix,
      {headers:{cookie:binding}}).then(r => r.status) };
  }
  try {
    const flow = await start("first");
    expect(await flow.call("&redirect_uri=elsewhere")).toBe(400);
    expect(await flow.call()).toBe(200);
    expect(redirect).toBe(origin+"/signup/callback");
    expect(challenge).toBe(flow.q.get("code_challenge"));
    expect(await flow.call()).toBe(400);
    expect(await (await start("first")).call()).toBe(400);
    expect(await (await start("second")).call("","invalid")).toBe(400);
    const wrong = await start("third");
    nonce = "wrong";
    expect(await wrong.call()).toBe(400);
    expect(await (await start("fourth")).call("&error=denied")).toBe(400);
    expect(signup).toHaveBeenCalledOnce();
    signup.mockRejectedValueOnce(new IdentityConflict());
    expect(await (await start("fifth")).call()).toBe(409);
  } finally { server.close(); }
});
