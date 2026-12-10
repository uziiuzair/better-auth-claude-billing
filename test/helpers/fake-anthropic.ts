/**
 * In-memory imitation of Anthropic's auth host and API host, served from ONE
 * origin by a plain `(req: Request) => Promise<Response>` handler. No test
 * framework imports, so it can later be served over HTTP.
 *
 * `POST /v1/oauth/token` dispatches on `grant_type`: jwt-bearer is the operator
 * exchange (API host); authorization_code / refresh_token is auth-host OAuth.
 *
 * Route names accepted by `fail(route, ...)`:
 *   par              POST /v1/oauth/par
 *   authorize        GET  /oauth/authorize
 *   token.code       POST /v1/oauth/token, grant_type=authorization_code
 *   token.refresh    POST /v1/oauth/token, grant_type=refresh_token
 *   revoke           POST /v1/oauth/revoke
 *   operator         POST /v1/oauth/token, grant_type=jwt-bearer
 *   profiles.create  POST /v1/user_profiles
 *   profiles.get     GET  /v1/user_profiles/:id
 *   profiles.unlink  POST /v1/user_profiles/:id/unlink
 *   messages         POST /v1/messages
 *
 * Failure values:
 *   Response   returned instead of the real handler (handler does not run)
 *   "network"  reject TypeError with cause.code "ECONNREFUSED"; connection never
 *              made, so the call is NOT recorded in `calls`
 *   "drop"     the handler RUNS (side effects happen), then the response is lost:
 *              reject TypeError with no cause code
 *   "timeout"  handler does not run; never resolves until the request's
 *              AbortSignal fires, then rejects with the signal's reason
 *
 * Re-approval on a profile with a live connection (per Anthropic's docs): the
 * code exchange keeps the old connection; with offline_access it answers
 * invalid_grant, billing-only it returns the same connection id.
 */
import { createLocalJWKSet, type JSONWebKeySet, jwtVerify } from "jose";

export const FAKE_ORIGIN = "https://fake-anthropic.test";
export const FAKE_DEFAULTS = {
  clientAssertionAudience: "https://client.example",
  federationAudience: "https://fed.example",
  federationRuleId: "fdrl_abc",
  organizationId: "00000000-0000-0000-0000-000000000000",
};

const CLIENT_ASSERTION_TYPE = "urn:ietf:params:oauth:client-assertion-type:jwt-bearer";
const JWT_BEARER_GRANT = "urn:ietf:params:oauth:grant-type:jwt-bearer";
const BILLING_BETA = "user-profiles-billing-2026-10-01";
const PROFILES_BETA = "user-profiles-search-2026-08-30";
const REFRESH_GRACE_MS = 30_000;
const ACCESS_TTL_S = 3600;
const REFRESH_TTL_S = 365 * 24 * 3600;
const EPOCH = Date.UTC(2026, 11, 10, 12, 0, 0);

export type FailRoute =
  | "par"
  | "authorize"
  | "token.code"
  | "token.refresh"
  | "revoke"
  | "operator"
  | "profiles.create"
  | "profiles.get"
  | "profiles.unlink"
  | "messages";
export type FailValue = Response | "network" | "drop" | "timeout";

export interface RecordedCall {
  method: string;
  url: string;
  route: string;
  // biome-ignore lint/suspicious/noExplicitAny: parsed form or JSON body
  body: any;
  headers: Record<string, string>;
}

interface ParRequest {
  params: Record<string, string>;
  expiresAt: number;
  used: boolean;
  denied: boolean;
}
interface CodeGrant {
  requestUri: string;
  expiresAt: number;
  used: boolean;
}
export type RevokeReason = "revoked_by_admin" | "revoked_by_app_owner";

interface Connection {
  id: string;
  profileId: string;
  offline: boolean;
  revoked: boolean;
  revokedAt?: number;
  revokedReason?: RevokeReason;
  createdAt: number;
}
interface RefreshRecord {
  connectionId: string;
  expiresAt: number;
  usedAt?: number;
  successor?: TokenSet;
}
interface TokenSet {
  access_token: string;
  refresh_token?: string;
}
interface Profile {
  id: string;
  name: string;
  referenceId: string;
}

export interface FakeState {
  profiles: Map<string, Profile>;
  connections: Map<string, Connection>;
  parRequests: Map<string, ParRequest>;
  codes: Map<string, CodeGrant>;
  refreshTokens: Map<string, RefreshRecord>;
  /** access token -> { connectionId, expiresAt } for customer tokens */
  accessTokens: Map<string, { connectionId: string; expiresAt: number }>;
  operatorTokens: Map<string, { expiresAt: number }>;
  usedJtis: Set<string>;
  /** Profiles that answer billed requests with 403 user_profile_not_billable. */
  notBillable: Set<string>;
  /** Billed requests answer 429-style spend-limit error when true. */
  spendLimitReached: boolean;
  /** New connections answer 403 user_profile_billing_not_authorized for this long. */
  connectLagMs: number;
  /** Connection id -> time connected (for connectLagMs). */
  connectedAt: Map<string, number>;
}

export interface FakeAnthropic {
  fetch: (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;
  handler: (req: Request) => Promise<Response>;
  state: FakeState;
  calls: RecordedCall[];
  setJwksSource(getJwks: () => Promise<JSONWebKeySet>): void;
  fail(route: FailRoute | (string & {}), response: FailValue, times?: number): void;
  /** Approve a pushed authorization request; returns the authorization code. */
  approve(requestUri: string): string;
  deny(requestUri: string): void;
  /** Parameters the app pushed for a request_uri (state, redirect_uri, ...). */
  parParams(requestUri: string): Record<string, string>;
  /** Simulates a revocation from Anthropic's side (default: by admin). */
  revokeConnection(id: string, reason?: RevokeReason): void;
  now: () => number;
  advance(ms: number): void;
}

export interface FakeOptions {
  clientAssertionAudience?: string;
  federationAudience?: string;
  federationRuleId?: string;
  organizationId?: string;
}

const rand = (n = 12) =>
  Array.from(crypto.getRandomValues(new Uint8Array(n)), (b) =>
    b.toString(16).padStart(2, "0"),
  ).join("");

const json = (status: number, body: unknown, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", ...headers },
  });
const oauthError = (error: string, description = error, status = 400) =>
  json(status, { error, error_description: description });
const apiError = (status: number, type: string, message = type, errorCode?: string) =>
  json(status, {
    type: "error",
    error: { type, message, ...(errorCode ? { details: { error_code: errorCode } } : {}) },
  });

async function sha256b64url(s: string) {
  const d = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s));
  return btoa(String.fromCharCode(...new Uint8Array(d)))
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
}

export function createFakeAnthropic(opts: FakeOptions = {}): FakeAnthropic {
  const cfg = { ...FAKE_DEFAULTS, ...opts };
  let clock = EPOCH;
  const now = () => clock;
  let getJwks: (() => Promise<JSONWebKeySet>) | undefined;
  const calls: RecordedCall[] = [];
  const failures = new Map<string, Array<{ value: FailValue; left: number }>>();
  const state: FakeState = {
    profiles: new Map(),
    connections: new Map(),
    parRequests: new Map(),
    codes: new Map(),
    refreshTokens: new Map(),
    accessTokens: new Map(),
    operatorTokens: new Map(),
    usedJtis: new Set(),
    notBillable: new Set(),
    spendLimitReached: false,
    connectLagMs: 0,
    connectedAt: new Map(),
  };

  /** Verify a client assertion JWT; returns an error Response or null. */
  async function verifyJwt(jwt: string | undefined, audience: string, bearer = false) {
    const err = (d: string) =>
      bearer ? oauthError("invalid_grant", d) : oauthError("invalid_client", d, 400);
    if (!jwt) return err("missing assertion");
    if (!getJwks) return err("no JWKS registered");
    try {
      const { payload, protectedHeader } = await jwtVerify(
        jwt,
        createLocalJWKSet(await getJwks()),
        {
          audience,
          currentDate: new Date(now()),
        },
      );
      if (!protectedHeader.kid) return err("missing kid");
      if (!payload.iss || !payload.sub || !payload.jti || !payload.exp || !payload.iat)
        return err("missing claims");
      if (payload.exp - payload.iat > 3600) return err("exp too far");
      if (state.usedJtis.has(payload.jti)) return err("jti replay");
      state.usedJtis.add(payload.jti);
      return null;
    } catch (e) {
      return err(`assertion rejected: ${(e as Error).message}`);
    }
  }

  /** Common client authentication on auth-host POSTs. */
  async function authClient(p: Record<string, string>) {
    if (!p.client_id?.startsWith("clid_")) return oauthError("invalid_client", "bad client_id");
    if (p.client_assertion_type !== CLIENT_ASSERTION_TYPE || !p.client_assertion)
      return oauthError("invalid_client", "client_assertion required");
    return verifyJwt(p.client_assertion, cfg.clientAssertionAudience);
  }

  function newTokens(conn: Connection): TokenSet & { expires_in: number } {
    const access = `sk-ant-oat01-cust-${rand()}`;
    state.accessTokens.set(access, {
      connectionId: conn.id,
      expiresAt: now() + ACCESS_TTL_S * 1000,
    });
    const set: TokenSet = { access_token: access };
    if (conn.offline) {
      set.refresh_token = `sk-ant-ort01-${rand()}`;
      state.refreshTokens.set(set.refresh_token, {
        connectionId: conn.id,
        expiresAt: now() + REFRESH_TTL_S * 1000,
      });
    }
    return { ...set, expires_in: ACCESS_TTL_S };
  }

  function revoke(id: string, reason: RevokeReason = "revoked_by_app_owner"): boolean {
    const c = state.connections.get(id);
    if (!c || c.revoked) return false;
    c.revoked = true;
    c.revokedAt = now();
    c.revokedReason = reason;
    return true;
  }
  const tokenBody = (conn: Connection, set: TokenSet, withConnectionId = false) => ({
    token_type: "Bearer",
    access_token: set.access_token,
    expires_in: ACCESS_TTL_S,
    ...(withConnectionId ? { connection_id: conn.id } : {}),
    scope: "workspace:inference",
    ...(set.refresh_token
      ? { refresh_token: set.refresh_token, refresh_token_expires_in: REFRESH_TTL_S }
      : {}),
  });

  // ---- auth host ---------------------------------------------------------

  async function par(p: Record<string, string>) {
    const bad = await authClient(p);
    if (bad) return bad;
    const need = ["redirect_uri", "scope", "state", "code_challenge", "user_profile_id"] as const;
    for (const k of need) if (!p[k]) return oauthError("invalid_request", `${k} required`);
    if (p.response_type !== "code") return oauthError("invalid_request", "response_type=code");
    if (p.code_challenge_method !== "S256")
      return oauthError("invalid_request", "code_challenge_method=S256");
    if (p.connection_type !== "organization_shared" || p.connection_auth_target !== "platform")
      return oauthError("invalid_request", "connection_type/connection_auth_target");
    if (!(p.scope ?? "").split(" ").includes("billing:attribution"))
      return oauthError("invalid_scope", "billing:attribution required");
    if (!state.profiles.has(p.user_profile_id ?? ""))
      return oauthError("invalid_request", "unknown user_profile_id");
    const requestUri = `urn:ietf:params:oauth:request_uri:${rand()}`;
    state.parRequests.set(requestUri, {
      params: p,
      expiresAt: now() + 600_000,
      used: false,
      denied: false,
    });
    return json(201, { request_uri: requestUri, expires_in: 600 });
  }

  function authorize(url: URL) {
    const r = state.parRequests.get(url.searchParams.get("request_uri") ?? "");
    if (
      !r ||
      r.used ||
      r.expiresAt <= now() ||
      r.params.client_id !== url.searchParams.get("client_id")
    )
      return oauthError("invalid_request", "bad request_uri");
    return json(200, { authorize: true, request_uri: url.searchParams.get("request_uri") });
  }

  async function tokenCode(p: Record<string, string>) {
    const bad = await authClient(p);
    if (bad) return bad;
    const grant = state.codes.get(p.code ?? "");
    if (!grant || grant.used || grant.expiresAt <= now())
      return oauthError("invalid_grant", "bad code");
    grant.used = true;
    const r = state.parRequests.get(grant.requestUri);
    if (!r) return oauthError("invalid_grant", "bad code");
    if (p.redirect_uri !== r.params.redirect_uri)
      return oauthError("invalid_grant", "redirect_uri");
    if (!p.code_verifier || (await sha256b64url(p.code_verifier)) !== r.params.code_challenge)
      return oauthError("invalid_grant", "PKCE verification failed");
    // Anthropic's docs: re-approval on a profile that already has a live
    // connection keeps that connection. With offline_access the exchange is
    // refused (invalid_grant); billing-only returns the same connection id
    // with a new access token.
    const existing = connectionState(r.params.user_profile_id as string);
    if (existing) {
      if ((r.params.scope ?? "").split(" ").includes("offline_access"))
        return oauthError("invalid_grant", "the user profile already has a connection");
      return json(200, tokenBody(existing, newTokens({ ...existing, offline: false }), true));
    }
    const conn: Connection = {
      id: `ocon_${rand()}`,
      profileId: r.params.user_profile_id as string,
      offline: (r.params.scope ?? "").split(" ").includes("offline_access"),
      revoked: false,
      createdAt: now(),
    };
    state.connections.set(conn.id, conn);
    state.connectedAt.set(conn.id, now());
    return json(200, tokenBody(conn, newTokens(conn), true));
  }

  async function tokenRefresh(p: Record<string, string>) {
    const bad = await authClient(p);
    if (bad) return bad;
    if (p.scope !== undefined) return oauthError("invalid_request", "scope not allowed on refresh");
    const rec = state.refreshTokens.get(p.refresh_token ?? "");
    const conn = rec && state.connections.get(rec.connectionId);
    if (!rec || !conn || conn.revoked || rec.expiresAt <= now())
      return oauthError("invalid_grant", "refresh token invalid");
    if (rec.successor) {
      if (now() - (rec.usedAt as number) <= REFRESH_GRACE_MS)
        return json(200, tokenBody(conn, rec.successor));
      revoke(conn.id);
      return oauthError("invalid_grant", "refresh token reuse");
    }
    const next = newTokens(conn);
    rec.usedAt = now();
    rec.successor = { access_token: next.access_token, refresh_token: next.refresh_token };
    return json(200, tokenBody(conn, rec.successor));
  }

  async function revokeRoute(p: Record<string, string>) {
    const bad = await authClient(p);
    if (bad) return bad;
    const given = ["connection_id", "user_profile_id", "token"].filter((k) => p[k]);
    if (given.length !== 1)
      return oauthError("invalid_request", "exactly one of connection_id, user_profile_id, token");
    const ids: string[] = [];
    if (p.connection_id) ids.push(p.connection_id);
    else if (p.user_profile_id)
      for (const c of state.connections.values())
        if (c.profileId === p.user_profile_id) ids.push(c.id);
    if (p.token) {
      const id =
        state.refreshTokens.get(p.token)?.connectionId ??
        state.accessTokens.get(p.token)?.connectionId;
      if (id) ids.push(id);
    }
    return json(200, { revoked_connection_ids: ids.filter((i) => revoke(i)) });
  }

  // ---- API host ----------------------------------------------------------

  async function operatorToken(p: Record<string, string>) {
    const bad = await verifyJwt(p.assertion, cfg.federationAudience, true);
    if (bad) return bad;
    if (p.federation_rule_id !== cfg.federationRuleId)
      return oauthError("invalid_request", "unknown federation_rule_id");
    if (p.organization_id !== cfg.organizationId)
      return oauthError("invalid_request", "unknown organization_id");
    const token = `sk-ant-oat01-op-${rand()}`;
    state.operatorTokens.set(token, { expiresAt: now() + ACCESS_TTL_S * 1000 });
    return json(200, { token_type: "Bearer", access_token: token, expires_in: ACCESS_TTL_S });
  }

  function bearerOf(req: Request) {
    return req.headers.get("authorization")?.match(/^Bearer (.+)$/)?.[1];
  }
  function operatorOk(req: Request) {
    const t = state.operatorTokens.get(bearerOf(req) ?? "");
    return !!t && t.expiresAt > now();
  }
  function connectionState(profileId: string) {
    for (const c of state.connections.values())
      if (c.profileId === profileId && !c.revoked) return c;
    return undefined;
  }

  // biome-ignore lint/suspicious/noExplicitAny: parsed JSON body
  function profilesCreate(req: Request, body: any) {
    if (!operatorOk(req)) return apiError(401, "authentication_error");
    if (!body?.name || !body?.external_user_details?.reference_id)
      return apiError(400, "invalid_request_error", "name and external_user_details required");
    const id = `uprof_${rand()}`;
    state.profiles.set(id, {
      id,
      name: body.name,
      referenceId: body.external_user_details.reference_id,
    });
    return json(200, {
      id,
      type: "user_profile",
      name: body.name,
      external_user_details: body.external_user_details,
    });
  }

  function profilesGet(req: Request, url: URL, id: string) {
    if (!operatorOk(req)) return apiError(401, "authentication_error");
    if (!req.headers.get("anthropic-beta")?.split(",").includes(PROFILES_BETA))
      return apiError(400, "invalid_request_error", "missing user-profiles beta header");
    const p = state.profiles.get(id);
    if (!p) return apiError(404, "not_found_error");
    if (!url.searchParams.get("oauth_app_id"))
      return apiError(400, "invalid_request_error", "oauth_app_id required");
    const c = connectionState(id);
    const last = [...state.connections.values()]
      .filter((x) => x.profileId === id && x.revoked)
      .sort((a, b) => (b.revokedAt ?? 0) - (a.revokedAt ?? 0))[0];
    return json(200, {
      id,
      type: "user_profile",
      name: p.name,
      external_user_details: { reference_id: p.referenceId },
      connection_status: { type: c ? "connected" : last ? "disconnected" : "not_connected" },
      last_revoked_at: last?.revokedAt ? new Date(last.revokedAt).toISOString() : null,
      last_revoked_reason: last?.revokedReason ? { type: last.revokedReason } : null,
    });
  }

  // biome-ignore lint/suspicious/noExplicitAny: parsed JSON body
  function profilesUnlink(req: Request, id: string, body: any) {
    if (!operatorOk(req)) return apiError(401, "authentication_error");
    if (!state.profiles.has(id)) return apiError(404, "not_found_error");
    if (!body?.oauth_app_id) return apiError(400, "invalid_request_error", "oauth_app_id required");
    const ids = [...state.connections.values()].filter((c) => c.profileId === id).map((c) => c.id);
    return json(200, { revoked_connection_ids: ids.filter((i) => revoke(i)) });
  }

  // biome-ignore lint/suspicious/noExplicitAny: parsed JSON body
  function messages(req: Request, body: any) {
    const bearer = bearerOf(req);
    if (!bearer) return apiError(401, "authentication_error");
    if (!req.headers.get("anthropic-version"))
      return apiError(400, "invalid_request_error", "anthropic-version required");
    if (req.headers.has("x-api-key"))
      return apiError(400, "invalid_request_error", "x-api-key not allowed");
    const ok = json(200, {
      id: `msg_${rand()}`,
      type: "message",
      role: "assistant",
      model: body?.model ?? "claude-fake",
      content: [{ type: "text", text: "ok" }],
      stop_reason: "end_turn",
      usage: { input_tokens: 1, output_tokens: 1 },
    });
    const cust = state.accessTokens.get(bearer);
    if (cust) {
      const c = state.connections.get(cust.connectionId);
      if (cust.expiresAt <= now() || !c || c.revoked) return apiError(401, "authentication_error");
      if (req.headers.has("anthropic-user-profile-id") || body?.billing_policy)
        return apiError(
          400,
          "invalid_request_error",
          "profile header / billing_policy not allowed",
        );
      return billingGate(c.profileId) ?? ok;
    }
    if (!operatorOk(req)) return apiError(401, "authentication_error");
    if (!req.headers.get("anthropic-beta")?.split(",").includes(BILLING_BETA))
      return apiError(400, "invalid_request_error", "missing billing beta header");
    const pid = req.headers.get("anthropic-user-profile-id");
    if (
      !pid ||
      body?.billing_policy?.type !== "billing_policy" ||
      body.billing_policy.bill_to !== "user_profile"
    )
      return apiError(400, "invalid_request_error", "billing_policy required");
    if (!state.profiles.has(pid)) return apiError(404, "not_found_error", "unknown profile");
    return billingGate(pid) ?? ok;
  }

  function billingGate(profileId: string) {
    const c = connectionState(profileId);
    const lagging = c && now() - (state.connectedAt.get(c.id) ?? 0) < state.connectLagMs;
    if (!c || lagging)
      return apiError(
        403,
        "permission_error",
        "profile is not connected",
        "user_profile_billing_not_authorized",
      );
    if (state.notBillable.has(profileId))
      return apiError(403, "permission_error", "profile not billable", "user_profile_not_billable");
    if (state.spendLimitReached)
      return apiError(
        402,
        "billing_error",
        "spend limit reached",
        "linked_organization_spend_limit_reached",
      );
    return undefined;
  }

  // ---- dispatch ----------------------------------------------------------

  async function parseBody(req: Request) {
    const ct = req.headers.get("content-type") ?? "";
    const text = req.method === "GET" || req.method === "HEAD" ? "" : await req.text();
    if (!text) return undefined;
    if (ct.includes("application/json")) {
      try {
        return JSON.parse(text);
      } catch {
        return text;
      }
    }
    if (ct.includes("application/x-www-form-urlencoded"))
      return Object.fromEntries(new URLSearchParams(text));
    return text;
  }

  function routeOf(req: Request, url: URL, body: Record<string, string> | undefined) {
    const path = url.pathname;
    const m = req.method;
    if (m === "POST" && path === "/v1/oauth/par") return "par";
    if (m === "GET" && path === "/oauth/authorize") return "authorize";
    if (m === "POST" && path === "/v1/oauth/token") {
      const g = body?.grant_type;
      if (g === JWT_BEARER_GRANT) return "operator";
      if (g === "authorization_code") return "token.code";
      if (g === "refresh_token") return "token.refresh";
      return "token.unknown";
    }
    if (m === "POST" && path === "/v1/oauth/revoke") return "revoke";
    if (m === "POST" && path === "/v1/user_profiles") return "profiles.create";
    if (m === "GET" && /^\/v1\/user_profiles\/[^/]+$/.test(path)) return "profiles.get";
    if (m === "POST" && /^\/v1\/user_profiles\/[^/]+\/unlink$/.test(path)) return "profiles.unlink";
    if (m === "POST" && path === "/v1/messages") return "messages";
    return "unknown";
  }

  async function dispatch(
    route: string,
    req: Request,
    url: URL,
    body: Record<string, string>,
  ): Promise<Response> {
    const id = url.pathname.split("/")[3] ?? "";
    switch (route) {
      case "par":
        return par(body ?? {});
      case "authorize":
        return authorize(url);
      case "token.code":
        return tokenCode(body);
      case "token.refresh":
        return tokenRefresh(body);
      case "token.unknown":
        return oauthError("unsupported_grant_type");
      case "revoke":
        return revokeRoute(body ?? {});
      case "operator":
        return operatorToken(body);
      case "profiles.create":
        return profilesCreate(req, body);
      case "profiles.get":
        return profilesGet(req, url, id);
      case "profiles.unlink":
        return profilesUnlink(req, id, body);
      case "messages":
        return messages(req, body);
      default:
        return apiError(404, "not_found_error", `no route ${req.method} ${url.pathname}`);
    }
  }

  function takeFailure(route: string): FailValue | undefined {
    const q = failures.get(route);
    const head = q?.[0];
    if (!q || !head) return undefined;
    if (--head.left <= 0) q.shift();
    return head.value;
  }

  const handler = async (req: Request): Promise<Response> => {
    const url = new URL(req.url);
    const body = await parseBody(req);
    const route = routeOf(req, url, body);
    const failure = takeFailure(route);
    if (failure === "network") {
      throw new TypeError("fetch failed", {
        cause: Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" }),
      });
    }
    calls.push({
      method: req.method,
      url: req.url,
      route,
      body,
      headers: Object.fromEntries([...req.headers].map(([k, v]) => [k.toLowerCase(), v])),
    });
    if (failure === "timeout") {
      return new Promise<Response>((_, reject) => {
        if (req.signal.aborted) return reject(req.signal.reason);
        req.signal.addEventListener("abort", () => reject(req.signal.reason), { once: true });
      });
    }
    if (failure instanceof Response) return failure;
    const res = await dispatch(route, req, url, body);
    if (failure === "drop") throw new TypeError("fetch failed (socket hang up)");
    return res;
  };

  return {
    handler,
    fetch: (input, init) => handler(new Request(input, init)),
    state,
    calls,
    setJwksSource(g) {
      getJwks = g;
    },
    fail(route, response, times = 1) {
      const q = failures.get(route) ?? [];
      q.push({ value: response, left: times });
      failures.set(route, q);
    },
    approve(requestUri) {
      const r = state.parRequests.get(requestUri);
      if (!r || r.used || r.expiresAt <= now()) throw new Error(`bad request_uri ${requestUri}`);
      r.used = true;
      const code = `code_${rand()}`;
      state.codes.set(code, { requestUri, expiresAt: now() + 600_000, used: false });
      return code;
    },
    deny(requestUri) {
      const r = state.parRequests.get(requestUri);
      if (!r) throw new Error(`bad request_uri ${requestUri}`);
      r.used = true;
      r.denied = true;
    },
    parParams(requestUri) {
      const r = state.parRequests.get(requestUri);
      if (!r) throw new Error(`bad request_uri ${requestUri}`);
      return r.params;
    },
    revokeConnection(id, reason = "revoked_by_admin") {
      revoke(id, reason);
    },
    now,
    advance(ms) {
      clock += ms;
    },
  };
}
