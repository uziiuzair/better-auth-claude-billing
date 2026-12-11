/**
 * Typed calls to Anthropic's auth host (form-encoded, client assertion on every
 * POST) and API host (JSON, `anthropic-version` header, operator bearer).
 *
 * Secrets rule: no token, assertion, code verifier or refresh token is ever put
 * in an error message or `cause`. Anthropic's error bodies go into `cause` with
 * every key containing "token", "assertion" or "verifier" removed.
 */
import { ClaudeBillingError } from "../errors";
import { signAssertion } from "../identity/assertion";
import type { IdentityCtx } from "../identity/keys";
import type { ResolvedOptions } from "../options";

/** The slice of a Better Auth endpoint context these calls need. */
export type AnthropicCtx = IdentityCtx;

export const ANTHROPIC_VERSION = "2026-10-21";
export const PROFILES_BETA = "user-profiles-search-2026-08-30";
/** Beta header for requests billed to a linked user profile. */
export const BILLING_BETA = "user-profiles-billing-2026-10-01";
export const SCOPE = "billing:attribution";
export const OFFLINE_SCOPE = "offline_access";
export const CLIENT_ASSERTION_TYPE = "urn:ietf:params:oauth:client-assertion-type:jwt-bearer";
export const JWT_BEARER_GRANT = "urn:ietf:params:oauth:grant-type:jwt-bearer";
/**
 * Read timeout for the refresh call. Hitting it means "no answer": do not
 * resend. Well under the 30 s refresh-lock lease, so a send never outlives it.
 */
export const REFRESH_READ_TIMEOUT_MS = 12_000;

/**
 * Error codes that prove the request never left this machine (no connection
 * was made): undici/Node put them on `err.cause`, Bun on the error itself.
 * Anything else (including Workers, whose fetch errors carry no code) is
 * treated as "might have been sent".
 */
const UNREACHABLE_CODES = new Set([
  // Node / undici
  "ECONNREFUSED",
  "ENOTFOUND",
  "EAI_AGAIN",
  "EHOSTUNREACH",
  "ENETUNREACH",
  "UND_ERR_CONNECT_TIMEOUT",
  // Bun
  "ConnectionRefused",
  "FailedToOpenSocket",
]);

export interface TokenSet {
  accessToken: string;
  expiresIn: number;
  connectionId?: string;
  refreshToken?: string;
  refreshTokenExpiresIn?: number;
}

export type RefreshOutcome =
  | { kind: "ok"; tokens: TokenSet }
  | { kind: "unreachable" }
  | { kind: "retry_later"; retryAfterMs?: number }
  | { kind: "config_error"; code: string }
  | { kind: "maybe_sent" }
  | { kind: "timeout_no_answer" }
  | { kind: "invalid_grant"; suspended: boolean };

export type ProfileStatus = {
  type: "connected" | "disconnected" | "not_connected" | "unknown";
  lastRevokedReason?: string;
  lastRevokedAt?: string;
};

export type RevokeBy = { connectionId: string } | { userProfileId: string } | { token: string };

// ---- helpers ---------------------------------------------------------------

const SECRET_KEY = /token|assertion|verifier/i;

/** Deep copy of `body` without any key that looks like a secret. */
export function redact(body: unknown): unknown {
  if (Array.isArray(body)) return body.map(redact);
  if (body && typeof body === "object") {
    return Object.fromEntries(
      Object.entries(body)
        .filter(([k]) => !SECRET_KEY.test(k))
        .map(([k, v]) => [k, redact(v)]),
    );
  }
  return body;
}

interface Answer {
  status: number;
  headers: Headers;
  /** Parsed JSON, or the raw text when it is not JSON, or undefined when empty. */
  body: unknown;
  json: boolean;
}

async function read(res: Response): Promise<Answer> {
  const text = await res.text().catch(() => "");
  let body: unknown = text || undefined;
  let json = false;
  if (text) {
    try {
      body = JSON.parse(text);
      json = true;
    } catch {}
  }
  return { status: res.status, headers: res.headers, body, json };
}

const obj = (v: unknown): Record<string, unknown> =>
  v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {};

/** OAuth `error`, or the API error shape's `error.type`. */
function errorCodeOf(body: unknown): string | undefined {
  const b = obj(body);
  if (typeof b.error === "string") return b.error;
  const t = obj(b.error).type;
  return typeof t === "string" ? t : undefined;
}

/** Anthropic's own explanation (OAuth `error_description` or API `error.message`), shortened. */
function describe(body: unknown): string | undefined {
  const b = obj(body);
  const d = b.error_description ?? obj(b.error).message;
  if (typeof d !== "string" || !d.trim()) return undefined;
  // Never echo anything that looks like a token or assertion.
  const clean = d.replace(/[A-Za-z0-9_-]{40,}(\.[A-Za-z0-9_-]+)*/g, "[redacted]").trim();
  return clean.length > 200 ? `${clean.slice(0, 200)}…` : clean;
}

function fail(what: string, a: Answer): never {
  const code = errorCodeOf(a.body);
  const detail = a.json ? describe(a.body) : undefined;
  // A non-JSON body could echo our form (refresh token, assertion): never keep it.
  const cause = a.json
    ? { status: a.status, body: redact(a.body) }
    : { status: a.status, contentType: a.headers.get("content-type") ?? undefined };
  // Rate limited: retryable, not a misconfiguration.
  if (a.status >= 400 && a.status < 500 && a.status !== 429) {
    throw new ClaudeBillingError("ANTHROPIC_CONFIG_ERROR", {
      message: `Anthropic rejected ${what} (${a.status}${code ? ` ${code}` : ""})${detail ? `: ${detail}` : ""}`,
      cause,
    });
  }
  throw new ClaudeBillingError("ANTHROPIC_UNAVAILABLE", {
    message: `Anthropic failed ${what} (${a.status}${code ? ` ${code}` : ""})${detail ? `: ${detail}` : ""}`,
    cause,
  });
}

const codeOf = (e: unknown) => {
  const c = obj(e).code;
  return typeof c === "string" ? c : undefined;
};

/** The network error code of a fetch rejection: Bun's own, or undici's `cause`. */
function causeCode(err: unknown): string | undefined {
  return codeOf(err) ?? codeOf(obj(err).cause);
}

/**
 * Did this fetch rejection certainly happen before anything was sent? Every
 * attempt of a happy-eyeballs `AggregateError` must have failed to connect.
 */
function neverSent(err: unknown): boolean {
  const code = causeCode(err);
  if (code && UNREACHABLE_CODES.has(code)) return true;
  const errors = obj(obj(err).cause).errors;
  return (
    Array.isArray(errors) &&
    errors.length > 0 &&
    errors.every((e) => UNREACHABLE_CODES.has(codeOf(e) ?? ""))
  );
}

/** Fetch for everything except refresh: rejections become ANTHROPIC_UNAVAILABLE, no secrets. */
async function send(opts: ResolvedOptions, what: string, url: string, init: RequestInit) {
  let res: Response;
  try {
    // "manual", not "error": workerd rejects "error" without a compatibility flag.
    // A redirect answer is never followed; it fails below like any non-2xx.
    res = await opts.fetch(url, { ...init, redirect: "manual" });
  } catch (err) {
    const code = causeCode(err);
    // Deliberately no `cause`: the original error may echo the request.
    throw new ClaudeBillingError("ANTHROPIC_UNAVAILABLE", {
      message: `Could not reach Anthropic for ${what}${code ? ` (${code})` : ""}`,
    });
  }
  const a = await read(res);
  if (a.status < 200 || a.status >= 300) fail(what, a);
  if (!a.json) {
    throw new ClaudeBillingError("ANTHROPIC_UNAVAILABLE", {
      message: `Anthropic sent an unreadable answer for ${what} (${a.status})`,
    });
  }
  return obj(a.body);
}

async function authForm(
  ctx: AnthropicCtx,
  opts: ResolvedOptions,
  params: Record<string, string>,
): Promise<URLSearchParams> {
  return new URLSearchParams({
    client_id: opts.clientId,
    client_assertion_type: CLIENT_ASSERTION_TYPE,
    client_assertion: await signAssertion(ctx, opts, opts.clientAssertionAudience),
    ...params,
  });
}

const authInit = (form: URLSearchParams): RequestInit => ({
  method: "POST",
  headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" },
  body: form,
});

async function authPost(
  ctx: AnthropicCtx,
  opts: ResolvedOptions,
  what: string,
  path: string,
  params: Record<string, string>,
) {
  const form = await authForm(ctx, opts, params);
  return send(opts, what, `${opts.authHost}${path}`, authInit(form));
}

/** Request to the API host. `bearer` is the operator token when given. */
export function apiRequest(
  opts: ResolvedOptions,
  what: string,
  method: "GET" | "POST",
  path: string,
  p: { bearer?: string; body?: unknown; beta?: string; query?: Record<string, string> } = {},
) {
  const url = new URL(path, opts.apiHost);
  for (const [k, v] of Object.entries(p.query ?? {})) url.searchParams.set(k, v);
  const headers: Record<string, string> = {
    accept: "application/json",
    "anthropic-version": ANTHROPIC_VERSION,
  };
  if (p.bearer) headers.authorization = `Bearer ${p.bearer}`;
  if (p.beta) headers["anthropic-beta"] = p.beta;
  if (p.body !== undefined) headers["content-type"] = "application/json";
  return send(opts, what, url.toString(), {
    method,
    headers,
    body: p.body === undefined ? undefined : JSON.stringify(p.body),
  });
}

const str = (v: unknown) => (typeof v === "string" ? v : undefined);
const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : undefined);

function toTokenSet(b: Record<string, unknown>): TokenSet | undefined {
  const accessToken = str(b.access_token);
  const expiresIn = num(b.expires_in);
  if (!accessToken || expiresIn === undefined) return undefined;
  const t: TokenSet = { accessToken, expiresIn };
  const connectionId = str(b.connection_id);
  const refreshToken = str(b.refresh_token);
  const refreshTokenExpiresIn = num(b.refresh_token_expires_in);
  if (connectionId) t.connectionId = connectionId;
  if (refreshToken) t.refreshToken = refreshToken;
  if (refreshTokenExpiresIn !== undefined) t.refreshTokenExpiresIn = refreshTokenExpiresIn;
  return t;
}

function revokedIds(b: Record<string, unknown>): string[] {
  const ids = b.revoked_connection_ids;
  return Array.isArray(ids) ? ids.filter((i): i is string => typeof i === "string") : [];
}

// ---- auth host -------------------------------------------------------------

export async function pushAuthorizationRequest(
  ctx: AnthropicCtx,
  opts: ResolvedOptions,
  p: {
    redirectUri: string;
    state: string;
    codeChallenge: string;
    userProfileId: string;
    offlineAccess: boolean;
  },
): Promise<{ requestUri: string; expiresIn: number }> {
  const b = await authPost(ctx, opts, "the authorization request", "/v1/oauth/par", {
    response_type: "code",
    redirect_uri: p.redirectUri,
    scope: p.offlineAccess ? `${SCOPE} ${OFFLINE_SCOPE}` : SCOPE,
    state: p.state,
    code_challenge: p.codeChallenge,
    code_challenge_method: "S256",
    connection_type: "organization_shared",
    connection_auth_target: "platform",
    user_profile_id: p.userProfileId,
  });
  const requestUri = str(b.request_uri);
  const expiresIn = num(b.expires_in);
  if (!requestUri || expiresIn === undefined) {
    throw new ClaudeBillingError("ANTHROPIC_UNAVAILABLE", {
      message: "Anthropic's authorization request answer has no request_uri",
    });
  }
  return { requestUri, expiresIn };
}

export function authorizeUrl(o: ResolvedOptions, requestUri: string): string {
  const url = new URL("/oauth/authorize", o.authHost);
  url.searchParams.set("client_id", o.clientId);
  url.searchParams.set("request_uri", requestUri);
  return url.toString();
}

export async function exchangeCode(
  ctx: AnthropicCtx,
  opts: ResolvedOptions,
  p: { code: string; redirectUri: string; codeVerifier: string },
): Promise<TokenSet> {
  const b = await authPost(ctx, opts, "the code exchange", "/v1/oauth/token", {
    grant_type: "authorization_code",
    code: p.code,
    redirect_uri: p.redirectUri,
    code_verifier: p.codeVerifier,
  });
  const t = toTokenSet(b);
  if (!t) {
    throw new ClaudeBillingError("ANTHROPIC_UNAVAILABLE", {
      message: "Anthropic's code exchange answer has no access token",
    });
  }
  return t;
}

function retryAfterMs(h: Headers, now: number): number | undefined {
  const v = h.get("retry-after")?.trim();
  if (!v) return undefined;
  if (/^\d+(\.\d+)?$/.test(v)) return Math.round(Number(v) * 1000);
  const at = Date.parse(v);
  return Number.isNaN(at) ? undefined : Math.max(0, at - now);
}

/**
 * One refresh call, never retried. Returns Anthropic's outcome as data; only
 * local failures (e.g. no signing key) throw.
 */
export async function refreshTokens(
  ctx: AnthropicCtx,
  opts: ResolvedOptions,
  refreshToken: string,
): Promise<RefreshOutcome> {
  const form = await authForm(ctx, opts, {
    grant_type: "refresh_token",
    refresh_token: refreshToken,
  });
  const signal = AbortSignal.timeout(REFRESH_READ_TIMEOUT_MS);
  let a: Answer;
  try {
    const res = await opts.fetch(`${opts.authHost}/v1/oauth/token`, {
      ...authInit(form),
      redirect: "manual",
      signal,
    });
    a = await read(res);
  } catch (err) {
    if (signal.aborted) return { kind: "timeout_no_answer" };
    return neverSent(err) ? { kind: "unreachable" } : { kind: "maybe_sent" };
  }
  // `read` swallows body errors; a body cut off by the timeout is "no answer".
  if (signal.aborted && a.body === undefined) return { kind: "timeout_no_answer" };

  if (a.status >= 200 && a.status < 300) {
    const tokens = a.json ? toTokenSet(obj(a.body)) : undefined;
    // It worked at Anthropic, but we cannot read it: resending inside the grace is safe.
    return tokens ? { kind: "ok", tokens } : { kind: "maybe_sent" };
  }
  const delay = () => {
    const ms = retryAfterMs(a.headers, opts._now());
    return ms === undefined ? {} : { retryAfterMs: ms };
  };
  if (a.status === 429) return { kind: "retry_later", ...delay() };
  if (a.status === 503 && obj(a.body).type === "error" && a.headers.has("retry-after")) {
    return { kind: "retry_later", ...delay() };
  }
  const code = errorCodeOf(a.body);
  // A redirect (3xx, or an opaque redirect with status 0) is never followed: Anthropic
  // answered, so it is not "unreachable". It falls through to maybe_sent below.
  if (a.status >= 400 && a.status < 500) {
    // Anthropic's docs: a suspended organization also answers plain
    // invalid_grant, with nothing in the response to tell it apart.
    if (a.status === 400 && code === "invalid_grant")
      return { kind: "invalid_grant", suspended: false };
    return { kind: "config_error", code: code ?? `http_${a.status}` };
  }
  return { kind: "maybe_sent" };
}

export async function revoke(
  ctx: AnthropicCtx,
  opts: ResolvedOptions,
  by: RevokeBy,
): Promise<string[]> {
  const params: Record<string, string> =
    "connectionId" in by
      ? { connection_id: by.connectionId }
      : "userProfileId" in by
        ? { user_profile_id: by.userProfileId }
        : { token: by.token };
  return revokedIds(await authPost(ctx, opts, "the revocation", "/v1/oauth/revoke", params));
}

// ---- API host (operator token) ---------------------------------------------

const STATUS_TYPES = new Set(["connected", "disconnected", "not_connected"]);

export async function getProfileStatus(
  _ctx: AnthropicCtx,
  opts: ResolvedOptions,
  operatorToken: string,
  profileId: string,
): Promise<ProfileStatus> {
  const b = await apiRequest(
    opts,
    "the profile status check",
    "GET",
    `/v1/user_profiles/${encodeURIComponent(profileId)}`,
    { bearer: operatorToken, beta: PROFILES_BETA, query: { oauth_app_id: opts.clientId } },
  );
  const t = str(obj(b.connection_status).type);
  const out: ProfileStatus = {
    type: t && STATUS_TYPES.has(t) ? (t as ProfileStatus["type"]) : "unknown",
  };
  const reason = str(obj(b.last_revoked_reason).type);
  const at = str(b.last_revoked_at);
  if (reason) out.lastRevokedReason = reason;
  if (at) out.lastRevokedAt = at;
  return out;
}

export async function unlinkProfile(
  _ctx: AnthropicCtx,
  opts: ResolvedOptions,
  operatorToken: string,
  profileId: string,
): Promise<string[]> {
  const b = await apiRequest(
    opts,
    "the unlink",
    "POST",
    `/v1/user_profiles/${encodeURIComponent(profileId)}/unlink`,
    { bearer: operatorToken, beta: PROFILES_BETA, body: { oauth_app_id: opts.clientId } },
  );
  return revokedIds(b);
}
