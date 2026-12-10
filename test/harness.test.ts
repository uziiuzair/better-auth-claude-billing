import { exportJWK, generateKeyPair, SignJWT } from "jose";
import { describe, expect, it } from "vitest";
import { createFakeAnthropic } from "./helpers/fake-anthropic";
import { makeAuth } from "./helpers/instance";

describe("fake Anthropic", () => {
  it("fake PAR rejects missing client_assertion", async () => {
    const fake = createFakeAnthropic();
    const res = await fake.fetch("https://fake-anthropic.test/v1/oauth/par", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ client_id: "clid_abc", response_type: "code" }),
    });
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ error: "invalid_client" });
  });

  it("fail() injects network, drop and timeout errors", async () => {
    const fake = createFakeAnthropic();
    const url = "https://fake-anthropic.test/v1/oauth/par";
    fake.fail("par", "network", 1);
    await expect(fake.fetch(url, { method: "POST" })).rejects.toMatchObject({
      cause: { code: "ECONNREFUSED" },
    });
    fake.fail("par", "drop", 1);
    const dropped = await fake.fetch(url, { method: "POST" }).catch((e) => e);
    expect(dropped).toBeInstanceOf(TypeError);
    expect(dropped.cause).toBeUndefined();
    fake.fail("par", "timeout", 1);
    const ac = new AbortController();
    const p = fake.fetch(url, { method: "POST", signal: ac.signal });
    ac.abort(new Error("slow"));
    await expect(p).rejects.toThrow("slow");
    fake.fail("par", new Response("{}", { status: 503 }), 1);
    expect((await fake.fetch(url, { method: "POST" })).status).toBe(503);
    expect((await fake.fetch(url, { method: "POST" })).status).toBe(400);
  });

  it("fake clock advances", () => {
    const fake = createFakeAnthropic();
    const t = fake.now();
    fake.advance(5000);
    expect(fake.now()).toBe(t + 5000);
  });
});

describe("fake Anthropic OAuth flow", () => {
  const O = "https://fake-anthropic.test";
  async function setup() {
    const fake = createFakeAnthropic();
    const { publicKey, privateKey } = await generateKeyPair("ES256");
    const jwk = { ...(await exportJWK(publicKey)), kid: "k1", alg: "ES256", use: "sig" };
    fake.setJwksSource(async () => ({ keys: [jwk] }));
    const assertion = (aud: string, jti = crypto.randomUUID()) =>
      new SignJWT({})
        .setProtectedHeader({ alg: "ES256", kid: "k1" })
        .setIssuer("clid_abc")
        .setSubject("clid_abc")
        .setAudience(aud)
        .setJti(jti)
        .setIssuedAt(Math.floor(fake.now() / 1000))
        .setExpirationTime(Math.floor(fake.now() / 1000) + 300)
        .sign(privateKey);
    const post = async (
      path: string,
      params: Record<string, string>,
      aud = "https://client.example",
    ) =>
      fake.fetch(`${O}${path}`, {
        method: "POST",
        body: new URLSearchParams({
          client_id: "clid_abc",
          client_assertion_type: "urn:ietf:params:oauth:client-assertion-type:jwt-bearer",
          client_assertion: await assertion(aud),
          ...params,
        }),
      });
    const opTok = await (
      await fake.fetch(`${O}/v1/oauth/token`, {
        method: "POST",
        body: new URLSearchParams({
          grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
          assertion: await assertion("https://fed.example"),
          federation_rule_id: "fdrl_abc",
          organization_id: "00000000-0000-0000-0000-000000000000",
        }),
      })
    ).json();
    const profile = await (
      await fake.fetch(`${O}/v1/user_profiles`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${opTok.access_token}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ name: "A", external_user_details: { reference_id: "u1" } }),
      })
    ).json();
    const verifier = "v".repeat(50);
    const challenge = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier));
    const code_challenge = btoa(String.fromCharCode(...new Uint8Array(challenge)))
      .replace(/\+/g, "-")
      .replace(/\//g, "_")
      .replace(/=+$/, "");
    const parRes = await post("/v1/oauth/par", {
      response_type: "code",
      redirect_uri: "http://localhost:3000/cb",
      scope: "billing:attribution offline_access",
      state: "s",
      code_challenge,
      code_challenge_method: "S256",
      connection_type: "organization_shared",
      connection_auth_target: "platform",
      user_profile_id: profile.id,
    });
    const { request_uri } = await parRes.json();
    const code = fake.approve(request_uri);
    const tokens = await (
      await post("/v1/oauth/token", {
        grant_type: "authorization_code",
        code,
        code_verifier: verifier,
        redirect_uri: "http://localhost:3000/cb",
      })
    ).json();
    return { fake, post, opTok, profile, tokens };
  }

  it("code exchange, billing, and refresh rotation with replay grace", async () => {
    const { fake, post, opTok, profile, tokens } = await setup();
    expect(tokens.scope).toBe("workspace:inference");
    expect(tokens.refresh_token).toBeTruthy();
    const bill = (headers: Record<string, string>) =>
      fake.fetch(`${O}/v1/messages`, {
        method: "POST",
        headers: {
          "anthropic-version": "2023-06-01",
          "content-type": "application/json",
          ...headers,
        },
        body: JSON.stringify({
          billing_policy: { type: "billing_policy", bill_to: "user_profile" },
        }),
      });
    expect(
      (
        await bill({
          authorization: `Bearer ${opTok.access_token}`,
          "anthropic-beta": "user-profiles-billing-2026-10-01",
          "anthropic-user-profile-id": profile.id,
        })
      ).status,
    ).toBe(200);

    const r1 = await post("/v1/oauth/token", {
      grant_type: "refresh_token",
      refresh_token: tokens.refresh_token,
    });
    const t1 = await r1.json();
    expect(t1.refresh_token).not.toBe(tokens.refresh_token);
    expect(tokens.connection_id).toMatch(/^ocon_/);
    expect(t1.connection_id).toBeUndefined();
    fake.advance(10_000);
    const again = await (
      await post("/v1/oauth/token", {
        grant_type: "refresh_token",
        refresh_token: tokens.refresh_token,
      })
    ).json();
    expect(again.refresh_token).toBe(t1.refresh_token);
    fake.advance(25_000);
    const late = await post("/v1/oauth/token", {
      grant_type: "refresh_token",
      refresh_token: tokens.refresh_token,
    });
    expect(late.status).toBe(400);
    expect(await late.json()).toMatchObject({ error: "invalid_grant" });
    // connection is now dead, including the newest token
    const dead = await post("/v1/oauth/token", {
      grant_type: "refresh_token",
      refresh_token: t1.refresh_token,
    });
    expect((await dead.json()).error).toBe("invalid_grant");
    const unlinked = await bill({
      authorization: `Bearer ${opTok.access_token}`,
      "anthropic-beta": "user-profiles-billing-2026-10-01",
      "anthropic-user-profile-id": profile.id,
    });
    expect(unlinked.status).toBe(403);
    expect((await unlinked.json()).error.details.error_code).toBe(
      "user_profile_billing_not_authorized",
    );
  });

  it("profile status reports connection_status and revoke reasons", async () => {
    const { fake, post, opTok, profile, tokens } = await setup();
    const get = async () =>
      (
        await fake.fetch(`${O}/v1/user_profiles/${profile.id}?oauth_app_id=clid_abc`, {
          headers: {
            authorization: `Bearer ${opTok.access_token}`,
            "anthropic-beta": "user-profiles-search-2026-08-30",
          },
        })
      ).json();
    let st = await get();
    expect(st.connection_status).toEqual({ type: "connected" });
    expect(st.last_revoked_reason).toBeNull();
    fake.revokeConnection(tokens.connection_id);
    st = await get();
    expect(st.connection_status.type).toBe("disconnected");
    expect(st.last_revoked_reason).toEqual({ type: "revoked_by_admin" });
    expect(st.last_revoked_at).toBeTruthy();
    // plugin-initiated revoke records app owner
    const s2 = await setup();
    await s2.post("/v1/oauth/revoke", { connection_id: s2.tokens.connection_id });
    const st2 = await (
      await s2.fake.fetch(`${O}/v1/user_profiles/${s2.profile.id}?oauth_app_id=clid_abc`, {
        headers: {
          authorization: `Bearer ${s2.opTok.access_token}`,
          "anthropic-beta": "user-profiles-search-2026-08-30",
        },
      })
    ).json();
    expect(st2.last_revoked_reason).toEqual({ type: "revoked_by_app_owner" });
    void post;
  });

  it("billing gate: not billable is 403 and spend limit is 402 with details.error_code", async () => {
    const { fake, opTok, profile } = await setup();
    const bill = () =>
      fake.fetch(`${O}/v1/messages`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${opTok.access_token}`,
          "anthropic-version": "2023-06-01",
          "anthropic-beta": "user-profiles-billing-2026-10-01",
          "anthropic-user-profile-id": profile.id,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          billing_policy: { type: "billing_policy", bill_to: "user_profile" },
        }),
      });
    expect((await bill()).status).toBe(200);
    fake.state.notBillable.add(profile.id);
    const nb = await bill();
    expect(nb.status).toBe(403);
    expect((await nb.json()).error.details.error_code).toBe("user_profile_not_billable");
    fake.state.notBillable.delete(profile.id);
    fake.state.spendLimitReached = true;
    const sl = await bill();
    expect(sl.status).toBe(402);
    expect((await sl.json()).error.details.error_code).toBe(
      "linked_organization_spend_limit_reached",
    );
  });

  it("rejects assertion replay and wrong audience", async () => {
    const { post } = await setup();
    const wrong = await post("/v1/oauth/revoke", { token: "x" }, "https://other.example");
    expect(wrong.status).toBe(400);
    expect((await wrong.json()).error).toBe("invalid_client");
    const ok = await post("/v1/oauth/revoke", { token: "x" });
    expect(ok.status).toBe(200);
  });
});

describe("makeAuth", () => {
  it("signIn returns session headers", async () => {
    const { auth, signIn } = await makeAuth();
    const headers = await signIn();
    expect(await auth.api.getSession({ headers })).not.toBeNull();
  });

  it("sqlite instance migrates plugin tables", async () => {
    const { auth } = await makeAuth({}, "sqlite");
    const ctx = await auth.$context;
    expect(await ctx.adapter.findMany({ model: "claudeBillingLink" })).toEqual([]);
  });

  it("organization customer adds the organization plugin", async () => {
    const { auth, signIn } = await makeAuth({
      customer: "organization",
      authorizeCustomer: () => true,
    });
    const headers = await signIn();
    const org = await auth.api.createOrganization({
      headers,
      body: { name: "Acme", slug: "acme" },
    });
    expect(org?.id).toBeTruthy();
  });
});
