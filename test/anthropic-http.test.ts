import { inspect } from "node:util";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  ANTHROPIC_VERSION,
  authorizeUrl,
  exchangeCode,
  getProfileStatus,
  pushAuthorizationRequest,
  REFRESH_READ_TIMEOUT_MS,
  refreshTokens,
  revoke,
  unlinkProfile,
} from "../src/anthropic/http";
import { createUserProfile, getOperatorToken } from "../src/anthropic/operator";
import { type ClaudeBillingOptions, resolveOptions } from "../src/options";
import { FAKE_DEFAULTS, FAKE_ORIGIN } from "./helpers/fake-anthropic";
import { makeAuth, validTestOptions } from "./helpers/instance";

const MIN = 60_000;
const CLIENT_ASSERTION_TYPE = "urn:ietf:params:oauth:client-assertion-type:jwt-bearer";
const JWT_BEARER_GRANT = "urn:ietf:params:oauth:grant-type:jwt-bearer";
const PROFILES_BETA = "user-profiles-search-2026-08-30";
const REDIRECT = "http://localhost:3000/api/auth/claude-billing/callback";
const VERIFIER = "verifier-0123456789-0123456789-0123456789-abc";

const json = (status: number, body: unknown, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", ...headers },
  });

async function challengeOf(v: string) {
  const d = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(v));
  return btoa(String.fromCharCode(...new Uint8Array(d)))
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
}

/** A plugin-free ctx + opts wired to the fake, with an active signing key. */
async function setup(extra: Partial<ClaudeBillingOptions> = {}) {
  const env = await makeAuth();
  const ctx = { context: await env.auth.$context };
  const opts = resolveOptions({
    ...validTestOptions,
    fetch: env.fake.fetch,
    authHost: FAKE_ORIGIN,
    apiHost: FAKE_ORIGIN,
    _now: env.fake.now,
    ...extra,
  });
  await env.auth.api.claudeBillingSetup();
  env.clock.advance(15 * MIN);
  return { ...env, ctx, opts };
}

type Env = Awaited<ReturnType<typeof setup>>;

/** Profile -> PAR -> approve -> code exchange. */
async function link(env: Env, offlineAccess = true) {
  const { id } = await createUserProfile(env.ctx, env.opts, { name: "Ada", referenceId: "u1" });
  const { requestUri } = await pushAuthorizationRequest(env.ctx, env.opts, {
    redirectUri: REDIRECT,
    state: "st",
    codeChallenge: await challengeOf(VERIFIER),
    userProfileId: id,
    offlineAccess,
  });
  const code = env.fake.approve(requestUri);
  const tokens = await exchangeCode(env.ctx, env.opts, {
    code,
    redirectUri: REDIRECT,
    codeVerifier: VERIFIER,
  });
  return { profileId: id, tokens };
}

const callsTo = (env: Env, route: string) => env.fake.calls.filter((c) => c.route === route);

afterEach(() => {
  vi.restoreAllMocks();
});

describe("operator token", () => {
  it("exchanges a federation assertion on the API host with JSON body", async () => {
    const env = await setup({ serviceAccountId: "svac_1", workspaceId: "wrkspc_1" });
    const token = await getOperatorToken(env.ctx, env.opts);
    expect(token).toMatch(/^sk-ant-oat01-op-/);
    const [call] = callsTo(env, "operator");
    expect(call?.url).toBe(`${FAKE_ORIGIN}/v1/oauth/token`);
    expect(call?.headers["content-type"]).toContain("application/json");
    expect(call?.headers["anthropic-version"]).toBe(ANTHROPIC_VERSION);
    expect(call?.body).toMatchObject({
      grant_type: JWT_BEARER_GRANT,
      federation_rule_id: FAKE_DEFAULTS.federationRuleId,
      organization_id: FAKE_DEFAULTS.organizationId,
      service_account_id: "svac_1",
      workspace_id: "wrkspc_1",
    });
    expect(typeof call?.body.assertion).toBe("string");
  });

  it("omits optional service_account_id / workspace_id", async () => {
    const env = await setup();
    await getOperatorToken(env.ctx, env.opts);
    const body = callsTo(env, "operator")[0]?.body;
    expect(body).not.toHaveProperty("service_account_id");
    expect(body).not.toHaveProperty("workspace_id");
  });

  it("operator token cached until expires_at - 120 s", async () => {
    const env = await setup();
    const a = await getOperatorToken(env.ctx, env.opts);
    const b = await getOperatorToken(env.ctx, env.opts);
    expect(b).toBe(a);
    expect(callsTo(env, "operator")).toHaveLength(1);
    env.clock.advance(3600_000 - 120_000 - 1);
    expect(await getOperatorToken(env.ctx, env.opts)).toBe(a);
    env.clock.advance(1);
    const c = await getOperatorToken(env.ctx, env.opts);
    expect(c).not.toBe(a);
    expect(callsTo(env, "operator")).toHaveLength(2);
  });

  it("concurrent operator token calls dedupe", async () => {
    const env = await setup();
    const all = await Promise.all([1, 2, 3, 4].map(() => getOperatorToken(env.ctx, env.opts)));
    expect(new Set(all).size).toBe(1);
    expect(callsTo(env, "operator")).toHaveLength(1);
  });

  it("cache is per plugin instance (options object)", async () => {
    const env = await setup();
    const other = resolveOptions({
      ...validTestOptions,
      fetch: env.fake.fetch,
      authHost: FAKE_ORIGIN,
      apiHost: FAKE_ORIGIN,
      _now: env.fake.now,
    });
    const a = await getOperatorToken(env.ctx, env.opts);
    const b = await getOperatorToken(env.ctx, other);
    expect(a).not.toBe(b);
    expect(callsTo(env, "operator")).toHaveLength(2);
  });

  it("a failed exchange is not cached and the next call retries", async () => {
    const env = await setup();
    env.fake.fail("operator", json(500, { type: "error", error: { type: "api_error" } }));
    await expect(getOperatorToken(env.ctx, env.opts)).rejects.toMatchObject({
      code: "ANTHROPIC_UNAVAILABLE",
      status: 503,
    });
    await expect(getOperatorToken(env.ctx, env.opts)).resolves.toMatch(/^sk-ant-oat01-op-/);
  });

  it("4xx from the exchange throws ANTHROPIC_CONFIG_ERROR", async () => {
    const env = await setup({ federationRuleId: "fdrl_wrong" });
    await expect(getOperatorToken(env.ctx, env.opts)).rejects.toMatchObject({
      code: "ANTHROPIC_CONFIG_ERROR",
      status: 500,
    });
  });
});

describe("user profiles", () => {
  it("createUserProfile posts JSON with operator bearer", async () => {
    const env = await setup();
    const { id } = await createUserProfile(env.ctx, env.opts, { name: "Ada", referenceId: "u1" });
    expect(id).toMatch(/^uprof_/);
    const [call] = callsTo(env, "profiles.create");
    expect(call?.headers.authorization).toMatch(/^Bearer sk-ant-oat01-op-/);
    expect(call?.headers["anthropic-version"]).toBe(ANTHROPIC_VERSION);
    expect(call?.body).toEqual({ name: "Ada", external_user_details: { reference_id: "u1" } });
  });

  it("getProfileStatus maps connection_status and revocation fields", async () => {
    const env = await setup();
    const op = await getOperatorToken(env.ctx, env.opts);
    const { id } = await createUserProfile(env.ctx, env.opts, { name: "A", referenceId: "u" });
    expect(await getProfileStatus(env.ctx, env.opts, op, id)).toEqual({ type: "not_connected" });
    const call = callsTo(env, "profiles.get")[0];
    expect(call?.url).toBe(
      `${FAKE_ORIGIN}/v1/user_profiles/${id}?oauth_app_id=${validTestOptions.clientId}`,
    );
    expect(call?.headers["anthropic-beta"]).toBe(PROFILES_BETA);
    expect(call?.headers["anthropic-version"]).toBe(ANTHROPIC_VERSION);

    const env2 = await setup();
    const { profileId, tokens } = await link(env2);
    const op2 = await getOperatorToken(env2.ctx, env2.opts);
    expect(await getProfileStatus(env2.ctx, env2.opts, op2, profileId)).toEqual({
      type: "connected",
    });
    env2.fake.revokeConnection(tokens.connectionId as string, "revoked_by_admin");
    expect(await getProfileStatus(env2.ctx, env2.opts, op2, profileId)).toEqual({
      type: "disconnected",
      lastRevokedReason: "revoked_by_admin",
      lastRevokedAt: new Date(env2.fake.now()).toISOString(),
    });
  });

  it("getProfileStatus treats unknown or null connection_status as unknown", async () => {
    const env = await setup();
    env.fake.fail("profiles.get", json(200, { id: "uprof_x", connection_status: null }));
    expect(await getProfileStatus(env.ctx, env.opts, "op", "uprof_x")).toEqual({
      type: "unknown",
    });
  });

  it("unlinkProfile posts oauth_app_id and returns revoked ids", async () => {
    const env = await setup();
    const { profileId, tokens } = await link(env);
    const op = await getOperatorToken(env.ctx, env.opts);
    expect(await unlinkProfile(env.ctx, env.opts, op, profileId)).toEqual([tokens.connectionId]);
    const [call] = callsTo(env, "profiles.unlink");
    expect(call?.body).toEqual({ oauth_app_id: validTestOptions.clientId });
    expect(call?.headers.authorization).toBe(`Bearer ${op}`);
    expect(call?.headers["anthropic-beta"]).toBe(PROFILES_BETA);
    expect(call?.headers["anthropic-version"]).toBe(ANTHROPIC_VERSION);
  });

  it("404 from profile status throws ANTHROPIC_CONFIG_ERROR with body in cause", async () => {
    const env = await setup();
    const op = await getOperatorToken(env.ctx, env.opts);
    const err = await getProfileStatus(env.ctx, env.opts, op, "uprof_missing").catch((e) => e);
    expect(err).toMatchObject({ code: "ANTHROPIC_CONFIG_ERROR", status: 500 });
    expect(err.cause).toMatchObject({
      status: 404,
      body: { type: "error", error: { type: "not_found_error" } },
    });
  });
});

describe("auth host", () => {
  it("PAR sends exact form fields; offline_access only when asked", async () => {
    const env = await setup();
    const { id } = await createUserProfile(env.ctx, env.opts, { name: "A", referenceId: "u" });
    const p = {
      redirectUri: REDIRECT,
      state: "s1",
      codeChallenge: "cc",
      userProfileId: id,
    };
    const r1 = await pushAuthorizationRequest(env.ctx, env.opts, { ...p, offlineAccess: false });
    expect(r1.requestUri).toMatch(/^urn:ietf:params:oauth:request_uri:/);
    expect(r1.expiresIn).toBe(600);
    await pushAuthorizationRequest(env.ctx, env.opts, { ...p, offlineAccess: true });
    const [c1, c2] = callsTo(env, "par");
    expect(c1?.url).toBe(`${FAKE_ORIGIN}/v1/oauth/par`);
    expect(c1?.headers["content-type"]).toContain("application/x-www-form-urlencoded");
    expect(c1?.headers).not.toHaveProperty("anthropic-version");
    const { client_assertion, ...rest } = c1?.body ?? {};
    expect(typeof client_assertion).toBe("string");
    expect(rest).toEqual({
      client_id: validTestOptions.clientId,
      client_assertion_type: CLIENT_ASSERTION_TYPE,
      response_type: "code",
      redirect_uri: REDIRECT,
      scope: "billing:attribution",
      state: "s1",
      code_challenge: "cc",
      code_challenge_method: "S256",
      connection_type: "organization_shared",
      connection_auth_target: "platform",
      user_profile_id: id,
    });
    expect(c2?.body.scope).toBe("billing:attribution offline_access");
  });

  it("authorizeUrl builds the authorize URL on the auth host", () => {
    const opts = resolveOptions(validTestOptions);
    const url = new URL(authorizeUrl(opts, "urn:ietf:params:oauth:request_uri:abc"));
    expect(url.origin + url.pathname).toBe("https://auth.claude.com/oauth/authorize");
    expect(url.searchParams.get("client_id")).toBe(validTestOptions.clientId);
    expect(url.searchParams.get("request_uri")).toBe("urn:ietf:params:oauth:request_uri:abc");
  });

  it("exchangeCode returns the token set", async () => {
    const env = await setup();
    const { tokens } = await link(env, true);
    expect(tokens).toEqual({
      accessToken: expect.stringMatching(/^sk-ant-oat01-/),
      expiresIn: 3600,
      connectionId: expect.stringMatching(/^ocon_/),
      refreshToken: expect.stringMatching(/^sk-ant-ort01-/),
      refreshTokenExpiresIn: 365 * 24 * 3600,
    });
    const { client_assertion: _a, ...body } = callsTo(env, "token.code")[0]?.body ?? {};
    expect(body).toEqual({
      client_id: validTestOptions.clientId,
      client_assertion_type: CLIENT_ASSERTION_TYPE,
      grant_type: "authorization_code",
      code: expect.stringMatching(/^code_/),
      redirect_uri: REDIRECT,
      code_verifier: VERIFIER,
    });
  });

  it("exchangeCode without offline_access has no refresh token", async () => {
    const env = await setup();
    const { tokens } = await link(env, false);
    expect(tokens.refreshToken).toBeUndefined();
    expect(tokens.refreshTokenExpiresIn).toBeUndefined();
  });

  it("revoke sends exactly one selector and returns revoked ids", async () => {
    const env = await setup();
    const { profileId, tokens } = await link(env);
    expect(
      await revoke(env.ctx, env.opts, { connectionId: tokens.connectionId as string }),
    ).toEqual([tokens.connectionId]);
    expect(await revoke(env.ctx, env.opts, { userProfileId: profileId })).toEqual([]);
    expect(await revoke(env.ctx, env.opts, { token: "sk-ant-ort01-unknown" })).toEqual([]);
    const bodies = callsTo(env, "revoke").map(({ body }) => {
      const { client_assertion: _a, client_assertion_type, client_id, ...rest } = body;
      expect(client_assertion_type).toBe(CLIENT_ASSERTION_TYPE);
      expect(client_id).toBe(validTestOptions.clientId);
      return rest;
    });
    expect(bodies).toEqual([
      { connection_id: tokens.connectionId },
      { user_profile_id: profileId },
      { token: "sk-ant-ort01-unknown" },
    ]);
  });

  it("each auth-host call uses a fresh client assertion", async () => {
    const env = await setup();
    await link(env);
    const assertions = env.fake.calls
      .filter((c) => c.body?.client_assertion)
      .map((c) => c.body.client_assertion);
    expect(assertions.length).toBe(2);
    expect(new Set(assertions).size).toBe(2);
  });
});

describe("refreshTokens", () => {
  async function linked() {
    const env = await setup();
    const { tokens } = await link(env);
    env.fake.calls.length = 0;
    return { env, refresh: tokens.refreshToken as string };
  }

  it("ok: sends grant_type=refresh_token without scope and returns new tokens", async () => {
    const { env, refresh } = await linked();
    const out = await refreshTokens(env.ctx, env.opts, refresh);
    expect(out.kind).toBe("ok");
    if (out.kind !== "ok") throw new Error("unreachable");
    expect(out.tokens.refreshToken).toMatch(/^sk-ant-ort01-/);
    expect(out.tokens.refreshToken).not.toBe(refresh);
    expect(out.tokens.expiresIn).toBe(3600);
    const [call] = env.fake.calls;
    expect(call?.route).toBe("token.refresh");
    expect(call?.body).not.toHaveProperty("scope");
    expect(call?.body).toMatchObject({
      grant_type: "refresh_token",
      refresh_token: refresh,
      client_id: validTestOptions.clientId,
      client_assertion_type: CLIENT_ASSERTION_TYPE,
    });
  });

  it("passes a 12 s read-timeout signal to fetch (well inside the 30 s refresh lock lease)", async () => {
    expect(REFRESH_READ_TIMEOUT_MS).toBe(12_000);
    const { env, refresh } = await linked();
    const spy = vi.spyOn(AbortSignal, "timeout");
    await refreshTokens(env.ctx, env.opts, refresh);
    expect(spy).toHaveBeenCalledWith(12_000);
  });

  it("unreachable (connection refused) -> unreachable", async () => {
    const { env, refresh } = await linked();
    env.fake.fail("token.refresh", "network");
    expect(await refreshTokens(env.ctx, env.opts, refresh)).toEqual({ kind: "unreachable" });
  });

  it.each(["ENOTFOUND", "EAI_AGAIN", "UND_ERR_CONNECT_TIMEOUT"])(
    "unreachable (%s) -> unreachable",
    async (code) => {
      const { env, refresh } = await linked();
      const opts = {
        ...env.opts,
        fetch: async () => {
          throw new TypeError("fetch failed", { cause: Object.assign(new Error(code), { code }) });
        },
      };
      expect(await refreshTokens(env.ctx, opts, refresh)).toEqual({ kind: "unreachable" });
    },
  );

  it.each([
    ["Bun connection refused", { code: "ConnectionRefused" }],
    ["Bun socket not opened", { code: "FailedToOpenSocket" }],
    ["error.code ECONNREFUSED", { code: "ECONNREFUSED" }],
    ["host unreachable in cause", { cause: { code: "EHOSTUNREACH" } }],
    ["network unreachable in cause", { cause: { code: "ENETUNREACH" } }],
    [
      "happy-eyeballs AggregateError",
      { cause: { errors: [{ code: "ECONNREFUSED" }, { code: "ENETUNREACH" }] } },
    ],
  ])("unreachable (%s) -> unreachable", async (_name, shape) => {
    const { env, refresh } = await linked();
    const opts = {
      ...env.opts,
      fetch: async () => {
        throw Object.assign(new Error("Unable to connect"), shape);
      },
    };
    expect(await refreshTokens(env.ctx, opts, refresh)).toEqual({ kind: "unreachable" });
  });

  it.each([
    ["Workers network lost (no code)", {}],
    ["connection reset", { code: "ECONNRESET" }],
    ["Bun connection closed", { code: "ConnectionClosed" }],
    [
      "AggregateError with one ambiguous code",
      { cause: { errors: [{ code: "ECONNREFUSED" }, { code: "ECONNRESET" }] } },
    ],
  ])("ambiguous failure (%s) stays maybe_sent", async (_name, shape) => {
    const { env, refresh } = await linked();
    const opts = {
      ...env.opts,
      fetch: async () => {
        throw Object.assign(new TypeError("Network connection lost."), shape);
      },
    };
    expect(await refreshTokens(env.ctx, opts, refresh)).toEqual({ kind: "maybe_sent" });
  });

  it("429 -> retry_later with retry-after", async () => {
    const { env, refresh } = await linked();
    env.fake.fail(
      "token.refresh",
      json(429, { type: "error", error: { type: "rate_limit_error" } }, { "retry-after": "7" }),
    );
    expect(await refreshTokens(env.ctx, env.opts, refresh)).toEqual({
      kind: "retry_later",
      retryAfterMs: 7000,
    });
  });

  it("429 without retry-after -> retry_later without delay", async () => {
    const { env, refresh } = await linked();
    env.fake.fail("token.refresh", json(429, { error: "slow_down" }));
    expect(await refreshTokens(env.ctx, env.opts, refresh)).toEqual({ kind: "retry_later" });
  });

  it("503 with retry-after and top-level type=error -> retry_later", async () => {
    const { env, refresh } = await linked();
    env.fake.fail(
      "token.refresh",
      json(503, { type: "error", error: { type: "overloaded_error" } }, { "retry-after": "2" }),
    );
    expect(await refreshTokens(env.ctx, env.opts, refresh)).toEqual({
      kind: "retry_later",
      retryAfterMs: 2000,
    });
  });

  it("503 missing either mark -> maybe_sent", async () => {
    const { env, refresh } = await linked();
    env.fake.fail("token.refresh", json(503, { type: "error", error: { type: "x" } }));
    expect(await refreshTokens(env.ctx, env.opts, refresh)).toEqual({ kind: "maybe_sent" });
    env.fake.fail(
      "token.refresh",
      new Response("busy", { status: 503, headers: { "retry-after": "2" } }),
    );
    expect(await refreshTokens(env.ctx, env.opts, refresh)).toEqual({ kind: "maybe_sent" });
  });

  it("other 4xx -> config_error with the OAuth error code", async () => {
    const { env, refresh } = await linked();
    env.fake.fail("token.refresh", json(400, { error: "invalid_client", error_description: "x" }));
    expect(await refreshTokens(env.ctx, env.opts, refresh)).toEqual({
      kind: "config_error",
      code: "invalid_client",
    });
    env.fake.fail("token.refresh", json(401, { error: "unauthorized_client" }));
    expect(await refreshTokens(env.ctx, env.opts, refresh)).toEqual({
      kind: "config_error",
      code: "unauthorized_client",
    });
  });

  it("other 5xx -> maybe_sent", async () => {
    const { env, refresh } = await linked();
    env.fake.fail("token.refresh", json(500, { type: "error", error: { type: "api_error" } }));
    expect(await refreshTokens(env.ctx, env.opts, refresh)).toEqual({ kind: "maybe_sent" });
  });

  it("refreshTokens makes exactly one HTTP call on 5xx", async () => {
    const { env, refresh } = await linked();
    env.fake.fail("token.refresh", json(502, "bad gateway"));
    await refreshTokens(env.ctx, env.opts, refresh);
    expect(env.fake.calls).toHaveLength(1);
  });

  it("drop after send -> maybe_sent (and the refresh happened)", async () => {
    const { env, refresh } = await linked();
    env.fake.fail("token.refresh", "drop");
    expect(await refreshTokens(env.ctx, env.opts, refresh)).toEqual({ kind: "maybe_sent" });
    expect(env.fake.calls).toHaveLength(1);
    // Resending inside the 30 s grace returns the same successor.
    expect((await refreshTokens(env.ctx, env.opts, refresh)).kind).toBe("ok");
  });

  it("read timeout with no answer -> timeout_no_answer", async () => {
    const { env, refresh } = await linked();
    const real = AbortSignal.timeout.bind(AbortSignal);
    vi.spyOn(AbortSignal, "timeout").mockImplementation(() => real(20));
    env.fake.fail("token.refresh", "timeout");
    expect(await refreshTokens(env.ctx, env.opts, refresh)).toEqual({
      kind: "timeout_no_answer",
    });
    expect(env.fake.calls).toHaveLength(1);
  });

  it("invalid_grant -> invalid_grant, suspended false", async () => {
    const { env, refresh } = await linked();
    expect((await refreshTokens(env.ctx, env.opts, refresh)).kind).toBe("ok");
    env.clock.advance(31_000); // past the reuse grace
    expect(await refreshTokens(env.ctx, env.opts, refresh)).toEqual({
      kind: "invalid_grant",
      suspended: false,
    });
  });

  it("invalid_grant on a non-400 status -> config_error", async () => {
    const { env, refresh } = await linked();
    env.fake.fail("token.refresh", json(401, { error: "invalid_grant" }));
    expect(await refreshTokens(env.ctx, env.opts, refresh)).toEqual({
      kind: "config_error",
      code: "invalid_grant",
    });
  });

  it("200 with an unreadable body -> maybe_sent", async () => {
    const { env, refresh } = await linked();
    env.fake.fail("token.refresh", new Response("<html>", { status: 200 }));
    expect(await refreshTokens(env.ctx, env.opts, refresh)).toEqual({ kind: "maybe_sent" });
  });
});

describe("errors", () => {
  it("errors never contain secrets", async () => {
    const env = await setup();
    const secretBody = {
      error: "invalid_request",
      error_description: "nope",
      access_token: "sk-ant-oat01-LEAK",
      refresh_token: "sk-ant-ort01-LEAK",
      nested: { client_assertion: "eyJLEAK", code_verifier: "LEAKVERIFIER", ok: 1 },
    };
    env.fake.fail("token.code", json(400, secretBody));
    const err = await exchangeCode(env.ctx, env.opts, {
      code: "code_x",
      redirectUri: REDIRECT,
      codeVerifier: VERIFIER,
    }).catch((e) => e);
    expect(err).toMatchObject({ code: "ANTHROPIC_CONFIG_ERROR", status: 500 });
    expect(err.cause).toEqual({
      status: 400,
      body: { error: "invalid_request", error_description: "nope", nested: { ok: 1 } },
    });
    const sent = callsTo(env, "token.code")[0]?.body.client_assertion as string;
    const dump = [inspect(err, { depth: 20 }), JSON.stringify(err), String(err), err.stack].join();
    for (const s of ["LEAK", sent, VERIFIER, "client_assertion", "code_verifier"]) {
      expect(dump).not.toContain(s);
    }
  });

  it("network failure throws ANTHROPIC_UNAVAILABLE without secrets", async () => {
    const env = await setup();
    env.fake.fail("par", "network");
    const err = await pushAuthorizationRequest(env.ctx, env.opts, {
      redirectUri: REDIRECT,
      state: "s",
      codeChallenge: "c",
      userProfileId: "uprof_x",
      offlineAccess: false,
    }).catch((e) => e);
    expect(err).toMatchObject({
      name: "ClaudeBillingError",
      code: "ANTHROPIC_UNAVAILABLE",
      status: 503,
    });
    expect(err.cause).toBeUndefined();
  });

  it("5xx throws ANTHROPIC_UNAVAILABLE (503)", async () => {
    const env = await setup();
    env.fake.fail("revoke", json(500, { type: "error", error: { type: "api_error" } }));
    await expect(revoke(env.ctx, env.opts, { connectionId: "ocon_x" })).rejects.toMatchObject({
      code: "ANTHROPIC_UNAVAILABLE",
      status: 503,
    });
  });

  it("429 on a non-refresh call throws ANTHROPIC_UNAVAILABLE (503), not a config error", async () => {
    const env = await setup();
    env.fake.fail(
      "operator",
      json(429, { type: "error", error: { type: "rate_limit_error" } }, { "retry-after": "3" }),
    );
    await expect(getOperatorToken(env.ctx, env.opts)).rejects.toMatchObject({
      code: "ANTHROPIC_UNAVAILABLE",
      status: 503,
    });
    env.fake.fail("revoke", json(429, { error: "rate_limited" }));
    await expect(revoke(env.ctx, env.opts, { connectionId: "ocon_x" })).rejects.toMatchObject({
      code: "ANTHROPIC_UNAVAILABLE",
      status: 503,
    });
  });

  it("a non-JSON error body is never put in cause", async () => {
    const env = await setup();
    const echo = "client_assertion=eyJLEAK&refresh_token=sk-ant-ort01-LEAK";
    env.fake.fail(
      "token.code",
      new Response(echo, { status: 400, headers: { "content-type": "text/plain" } }),
    );
    const err = await exchangeCode(env.ctx, env.opts, {
      code: "code_x",
      redirectUri: REDIRECT,
      codeVerifier: VERIFIER,
    }).catch((e) => e);
    expect(err).toMatchObject({ code: "ANTHROPIC_CONFIG_ERROR", status: 500 });
    expect(err.cause).toEqual({ status: 400, contentType: "text/plain" });
    env.fake.fail("revoke", new Response(echo, { status: 502 }));
    const err2 = await revoke(env.ctx, env.opts, { connectionId: "ocon_x" }).catch((e) => e);
    expect(err2).toMatchObject({ code: "ANTHROPIC_UNAVAILABLE", status: 503 });
    expect(err2.cause).toEqual({ status: 502, contentType: "text/plain;charset=UTF-8" });
    expect(inspect([err, err2], { depth: 20 })).not.toContain("LEAK");
  });

  it("unreadable 2xx answer throws ANTHROPIC_UNAVAILABLE", async () => {
    const env = await setup();
    env.fake.fail("revoke", new Response("<html>", { status: 200 }));
    await expect(revoke(env.ctx, env.opts, { connectionId: "ocon_x" })).rejects.toMatchObject({
      code: "ANTHROPIC_UNAVAILABLE",
      status: 503,
    });
  });
});

describe("redirects are never followed (Workers rejects redirect: error)", () => {
  const redirect = () =>
    new Response(null, { status: 302, headers: { location: "https://evil.test/" } });

  it("every Anthropic call is made with redirect: manual", async () => {
    const env = await setup();
    const inits: (RequestInit | undefined)[] = [];
    const opts = {
      ...env.opts,
      fetch: ((input: RequestInfo | URL, init?: RequestInit) => {
        inits.push(init);
        return env.fake.fetch(input, init);
      }) as typeof fetch,
    };
    const { id } = await createUserProfile(env.ctx, opts, { name: "Ada", referenceId: "u1" });
    await pushAuthorizationRequest(env.ctx, opts, {
      redirectUri: REDIRECT,
      state: "st",
      codeChallenge: await challengeOf(VERIFIER),
      userProfileId: id,
      offlineAccess: true,
    });
    await refreshTokens(env.ctx, opts, "rt_unknown");
    expect(inits.length).toBeGreaterThanOrEqual(3);
    for (const i of inits) expect(i?.redirect).toBe("manual");
  });

  it("a 302 from the auth host fails the call, unfollowed", async () => {
    const env = await setup();
    const { id } = await createUserProfile(env.ctx, env.opts, { name: "Ada", referenceId: "u1" });
    env.fake.fail("par", redirect());
    await expect(
      pushAuthorizationRequest(env.ctx, env.opts, {
        redirectUri: REDIRECT,
        state: "st",
        codeChallenge: await challengeOf(VERIFIER),
        userProfileId: id,
        offlineAccess: true,
      }),
    ).rejects.toMatchObject({
      code: "ANTHROPIC_UNAVAILABLE",
      message: expect.stringContaining("302"),
    });
  });

  it("a 302 on refresh counts as an answer (maybe_sent), not unreachable", async () => {
    const env = await setup();
    env.fake.fail("token.refresh", redirect());
    expect(await refreshTokens(env.ctx, env.opts, "rt_any")).toEqual({ kind: "maybe_sent" });
  });

  it("an opaque redirect (status 0) on refresh is also an answer", async () => {
    const env = await setup();
    const opaque = {
      ...env.opts,
      fetch: (async () => {
        const r = new Response(null, { status: 200 });
        Object.defineProperty(r, "status", { value: 0 });
        Object.defineProperty(r, "type", { value: "opaqueredirect" });
        return r;
      }) as typeof fetch,
    };
    expect(await refreshTokens(env.ctx, opaque, "rt_any")).toEqual({ kind: "maybe_sent" });
  });
});
