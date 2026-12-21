import { expect, it, vi } from "vitest";
import { exportJWK, generateKeyPair, SignJWT, UnsecuredJWT } from "jose";
import { authentication, federation, requiredScopes, type AuthEnv } from "../src/auth.js";
import type { Store } from "../src/db/store.js";

export const env: AuthEnv = { PUBLIC_URL:"https://bridge.example.test", AUTH_MODE:"public",
  OIDC_ISSUER:"https://issuer.example.test", OIDC_PROVIDERS:"google", GOOGLE_ELIGIBILITY:"example.test" };
it("binds grants to issuer, immutable upstream identity, resource, signature and time", async () => {
  const {publicKey,privateKey} = await generateKeyPair("RS256");
  const key = {...await exportJWK(publicKey),kid:"one"};
  const network = vi.fn(async (url: any) => Response.json(String(url).endsWith("keys") ? {keys:[key]} :
    {issuer:env.OIDC_ISSUER,jwks_uri:env.OIDC_ISSUER+"/keys"}));
  const resolve = vi.fn(async (id:any) => id.googleSub === "123" ? "owner" : null);
  const grantForToken = vi.fn(async () => null);
  const store = {identities:{resolve},grantForToken} as unknown as Store;
  const auth = authentication({...env,SQL_BEARER_ENABLED:"true"},store,network);
  const now = Math.floor(Date.now()/1000);
  const claims = {iss:env.OIDC_ISSUER,sub:"s",google_sub:"123",hd:"example.test",mailbridge_provider:"google",
    aud:env.PUBLIC_URL+"/mcp",iat:now,exp:now+300,scope:"read"};
  const sign = (p = {}, typ="at+jwt", kid="one") => new SignJWT({...claims,...p})
    .setProtectedHeader({alg:"RS256",typ,kid}).sign(privateKey);
  expect(await auth.authenticate(await sign())).toEqual({userId:"owner",scopes:["read"]});
  for (const p of [{iss:"other"},{aud:"other"},{aud:[claims.aud]},{iat:now+60},{exp:now+601},{iat:undefined},
    {exp:undefined},{iat:now-100,exp:now-10},{nbf:now+60},{hd:"bad.test"},{google_sub:null},{sub:""},{mailbridge_provider:"other"}])
    expect(await auth.authenticate(await sign(p))).toBeNull();
  for (const token of ["bad.jwt.value",await sign({},"JWT"),await sign({},"at+jwt","unknown"),
    new UnsecuredJWT(claims).encode(),await new SignJWT(claims).setProtectedHeader({alg:"HS256",typ:"at+jwt"}).sign(new Uint8Array(32))])
    expect(await auth.authenticate(token)).toBeNull();
  expect(await auth.authenticate(await sign({google_sub:"456"}))).toBe("forbidden");
  expect(network).toHaveBeenCalledTimes(2);
  const restricted = authentication({...env, READ_ONLY_MODE:"true", RESTRICT_M365_MAILBOX_TENANTS:"true",
    MICROSOFT_TENANTS:"11111111-2222-3333-4444-555555555555"}, store, network);
  expect(await restricted.authenticate(await sign({scope:"read send organize connect notify draft"})))
    .toEqual({userId:"owner",scopes:["read","connect"]});
  expect(await restricted.authenticate(await sign({scope:"send"}))).toEqual({userId:"owner",scopes:[]});
  await authentication(env,store).authenticate("opaque");
  expect(grantForToken).not.toHaveBeenCalled();
  await auth.authenticate("opaque");
  expect(grantForToken).toHaveBeenCalledOnce();
});
it("requires explicit eligibility and unambiguous claims", () => {
  for (const p of [{GOOGLE_ELIGIBILITY:undefined},{GOOGLE_ELIGIBILITY:"*.test"},{CLAIM_PROVIDER:"sub"},
    {CLAIM_PROVIDER:"google_sub"},{PUBLIC_URL:"http://localhost"},{OIDC_PROVIDERS:"microsoft"}])
    expect(() => federation({...env,...p})).toThrow();
  const tid = "12345678-1234-1234-1234-123456789abc";
  const policy = federation({...env,GOOGLE_ELIGIBILITY:undefined,OIDC_PROVIDERS:"microsoft",MICROSOFT_TENANTS:tid})!;
  const c = {iss:env.OIDC_ISSUER,sub:"s",mailbridge_provider:"microsoft",microsoft_tid:tid,microsoft_oid:tid};
  expect(policy.identity(c)).toMatchObject({tenantId:tid});
  expect(() => policy.identity({...c,microsoft_tid:tid.replace("1","2")})).toThrow();
  expect(requiredScopes({method:"tools/call",params:{name:"create_draft",arguments:{attachments:[{source_message_id:"m"}]}}}))
    .toEqual(["draft","read"]);
});

it("rejects issuer substitution and insecure key endpoints without contacting them", async () => {
  for (const doc of [{issuer:"https://other.example.test",jwks_uri:"https://other.example.test/keys"},
    {issuer:env.OIDC_ISSUER,jwks_uri:"http://issuer.example.test/keys"}]) {
    const network = vi.fn(async () => Response.json(doc));
    const auth = authentication(env,{} as Store,network);
    expect(await auth.authenticate("invalid.jwt.value")).toBeNull();
    expect(await auth.authenticate("another.jwt.value")).toBeNull();
    expect(network).toHaveBeenCalledOnce();
  }
});
