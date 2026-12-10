import { betterAuth } from "better-auth";
import { memoryAdapter } from "better-auth/adapters/memory";
import { createLocalJWKSet, decodeProtectedHeader, jwtVerify } from "jose";
import { describe, expect, it } from "vitest";
import { signAssertion } from "../src/identity/assertion";
import { getSigningKey } from "../src/identity/keys";
import { claudeBilling } from "../src/index";
import { resolveOptions } from "../src/options";
import { FAKE_DEFAULTS } from "./helpers/fake-anthropic";
import { makeAuth, validTestOptions } from "./helpers/instance";

const MIN = 60_000;
const HOUR = 60 * MIN;
const BASE = "http://localhost:3000/api/auth";

async function ctxOf(auth: Awaited<ReturnType<typeof makeAuth>>["auth"]) {
  return { context: await auth.$context };
}

describe("built-in identity issuer", () => {
  it("setup returns issuer under baseURL", async () => {
    const { auth } = await makeAuth();
    const res = await auth.api.claudeBillingSetup();
    expect(res.issuer).toBe(`${BASE}/claude-billing`);
    expect(res.jwksUri).toBe(`${BASE}/claude-billing/jwks`);
    expect(res.jwks.keys).toHaveLength(1);
    expect(res.jwks.keys[0]).toMatchObject({ alg: "ES256", use: "sig" });
    expect(res.jwks.keys[0]).not.toHaveProperty("d");
    expect(new Date(res.activeFrom).getTime()).toBeGreaterThan(Date.UTC(2026, 11, 10, 12, 14));

    const custom = betterAuth({
      baseURL: "http://localhost:3000",
      basePath: "/api/v2/auth",
      secret: "test-secret-test-secret-test-secret-1234",
      database: memoryAdapter({ claudeBillingKey: [] }),
      plugins: [claudeBilling(validTestOptions)],
    });
    const r2 = await custom.api.claudeBillingSetup();
    expect(r2.issuer).toBe("http://localhost:3000/api/v2/auth/claude-billing");
  });

  it("setup is idempotent and concurrent first calls agree", async () => {
    const { auth } = await makeAuth();
    const [a, b] = await Promise.all([
      auth.api.claudeBillingSetup(),
      auth.api.claudeBillingSetup(),
    ]);
    expect(a.jwks).toEqual(b.jwks);
    expect(a.issuer).toBe(b.issuer);
    const c = await auth.api.claudeBillingSetup();
    expect(c.jwks).toEqual(a.jwks);
    expect(c.jwks.keys).toHaveLength(1);
  });

  it("openid-configuration jwks_uri points at jwks endpoint", async () => {
    const { auth } = await makeAuth();
    const setup = await auth.api.claudeBillingSetup();
    const res = await auth.handler(
      new Request(`${BASE}/claude-billing/.well-known/openid-configuration`),
    );
    expect(res.status).toBe(200);
    const conf = await res.json();
    expect(conf).toEqual({ issuer: setup.issuer, jwks_uri: setup.jwksUri });
    const jwksRes = await auth.handler(new Request(conf.jwks_uri));
    expect(jwksRes.status).toBe(200);
    expect(await jwksRes.json()).toEqual(setup.jwks);
  });

  it("setup and rotate-key are server-only (HTTP 404)", async () => {
    const { auth } = await makeAuth();
    for (const p of ["setup", "rotate-key"]) {
      const res = await auth.handler(
        new Request(`${BASE}/claude-billing/${p}`, { method: "POST" }),
      );
      expect(res.status).toBe(404);
    }
  });

  it("signing before activeFrom throws ANTHROPIC_CONFIG_ERROR", async () => {
    const { auth, clock } = await makeAuth();
    const ctx = await ctxOf(auth);
    const opts = resolveOptions({ ...validTestOptions, _now: clock.now });
    await auth.api.claudeBillingSetup();
    const err = await signAssertion(ctx, opts, "https://client.example").catch((e) => e);
    expect(err).toMatchObject({ code: "ANTHROPIC_CONFIG_ERROR" });
    expect(err.message).toMatch(/claudeBillingSetup/);
    expect(err.message).toMatch(/15 min/);
    clock.advance(15 * MIN);
    await expect(signAssertion(ctx, opts, "https://client.example")).resolves.toEqual(
      expect.any(String),
    );
  });

  it("signing with no key at all throws ANTHROPIC_CONFIG_ERROR", async () => {
    const { auth, clock } = await makeAuth();
    const opts = resolveOptions({ ...validTestOptions, _now: clock.now });
    await expect(getSigningKey(await ctxOf(auth), opts)).rejects.toMatchObject({
      code: "ANTHROPIC_CONFIG_ERROR",
    });
  });

  it("assertion verifies against JWKS", async () => {
    const { auth, clock } = await makeAuth();
    const ctx = await ctxOf(auth);
    const opts = resolveOptions({ ...validTestOptions, _now: clock.now });
    const { issuer } = await auth.api.claudeBillingSetup();
    clock.advance(15 * MIN);
    const aud = FAKE_DEFAULTS.clientAssertionAudience;
    const a1 = await signAssertion(ctx, opts, aud);
    const a2 = await signAssertion(ctx, opts, aud);
    const jwks = createLocalJWKSet(await auth.api.claudeBillingJwks());
    const v1 = await jwtVerify(a1, jwks, {
      audience: aud,
      issuer,
      currentDate: new Date(clock.now()),
    });
    const v2 = await jwtVerify(a2, jwks, { audience: aud, currentDate: new Date(clock.now()) });
    expect(v1.payload.sub).toBe("better-auth-claude-billing");
    expect(v1.payload.iat).toBe(Math.floor(clock.now() / 1000));
    expect((v1.payload.exp as number) - (v1.payload.iat as number)).toBe(300);
    expect(v1.payload.jti).toEqual(expect.any(String));
    expect(v1.payload.jti).not.toBe(v2.payload.jti);
    expect(v1.protectedHeader.kid).toEqual(expect.any(String));
    expect(v1.protectedHeader.alg).toBe("ES256");
  });

  it("fake Anthropic accepts the plugin's assertions via makeAuth wiring", async () => {
    const { auth, clock, fake } = await makeAuth();
    const ctx = await ctxOf(auth);
    const opts = resolveOptions({ ...validTestOptions, _now: clock.now });
    await auth.api.claudeBillingSetup();
    clock.advance(15 * MIN);
    const assertion = await signAssertion(ctx, opts, FAKE_DEFAULTS.federationAudience);
    const res = await fake.fetch("https://fake-anthropic.test/v1/oauth/token", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
        assertion,
        federation_rule_id: FAKE_DEFAULTS.federationRuleId,
        organization_id: FAKE_DEFAULTS.organizationId,
      }),
    });
    expect(res.status).toBe(200);
  });

  it("RS256 option signs with RS256", async () => {
    const { auth, clock } = await makeAuth({
      identity: { type: "builtin", keyAlgorithm: "RS256" },
    });
    const opts = resolveOptions({
      ...validTestOptions,
      identity: { type: "builtin", keyAlgorithm: "RS256" },
      _now: clock.now,
    });
    const { jwks } = await auth.api.claudeBillingSetup();
    expect(jwks.keys[0]).toMatchObject({ kty: "RSA", alg: "RS256" });
    clock.advance(15 * MIN);
    const jwt = await signAssertion(await ctxOf(auth), opts, "aud");
    expect(decodeProtectedHeader(jwt).alg).toBe("RS256");
  });

  it("rotate keeps old key in JWKS until retiredAt + 2h, signs with old until new active", async () => {
    const { auth, clock } = await makeAuth();
    const ctx = await ctxOf(auth);
    const opts = resolveOptions({ ...validTestOptions, _now: clock.now });
    const setup = await auth.api.claudeBillingSetup();
    const oldKid = setup.jwks.keys[0]?.kid;
    clock.advance(20 * MIN);

    const rotated = await auth.api.claudeBillingRotateKey();
    const newKid = rotated.jwks.keys.find((k) => k.kid !== oldKid)?.kid;
    expect(rotated.jwks.keys.map((k) => k.kid).sort()).toEqual([oldKid, newKid].sort());
    expect(new Date(rotated.activeFrom).getTime()).toBe(clock.now() + 15 * MIN);

    const kidOf = async () =>
      decodeProtectedHeader(await signAssertion(ctx, opts, "aud")).kid as string;
    expect(await kidOf()).toBe(oldKid);
    clock.advance(15 * MIN - 1);
    expect(await kidOf()).toBe(oldKid);
    clock.advance(1); // now === newKey.activeFrom === old.retiredAt
    expect(await kidOf()).toBe(newKid);

    const kids = async () => (await auth.api.claudeBillingJwks()).keys.map((k) => k.kid);
    clock.advance(2 * HOUR - 1);
    expect(await kids()).toContain(oldKid);
    clock.advance(1);
    expect(await kids()).toEqual([newKid]);
  });

  it("custom identity skips public endpoints and uses getAssertion", async () => {
    const calls: string[] = [];
    const identity = {
      type: "custom" as const,
      getAssertion: async ({ audience }: { audience: string }) => {
        calls.push(audience);
        return "custom-jwt";
      },
    };
    const { auth, clock } = await makeAuth({ identity });
    for (const p of ["jwks", ".well-known/openid-configuration"]) {
      const res = await auth.handler(new Request(`${BASE}/claude-billing/${p}`));
      expect(res.status).toBe(404);
    }
    const opts = resolveOptions({ ...validTestOptions, identity, _now: clock.now });
    expect(await signAssertion(await ctxOf(auth), opts, "https://aud")).toBe("custom-jwt");
    expect(calls).toEqual(["https://aud"]);
  });

  it("private key stored encrypted", async () => {
    for (const db of ["memory", "sqlite"] as const) {
      const { auth } = await makeAuth({}, db);
      await auth.api.claudeBillingSetup();
      const ctx = await auth.$context;
      const rows = await ctx.adapter.findMany<{ privateKey: string; publicKey: string }>({
        model: "claudeBillingKey",
      });
      expect(rows).toHaveLength(1);
      const row = rows[0] as { privateKey: string; publicKey: string };
      let parsed: unknown;
      try {
        parsed = JSON.parse(row.privateKey);
      } catch {
        parsed = undefined;
      }
      expect((parsed as { d?: unknown } | undefined)?.d).toBeUndefined();
      expect(row.privateKey).not.toContain('"d"');
      expect(JSON.parse(row.publicKey)).not.toHaveProperty("d");
    }
  });
});
