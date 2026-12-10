/**
 * `POST /claude-billing/link` (PAR + PKCE) and `GET /claude-billing/callback`.
 *
 * Pending state lives in Better Auth's verification table under
 * `claude-billing:<state>` and is consumed atomically on first read. The plugin
 * enforces the 10-minute lifetime itself (against `opts._now`); the stored row
 * lives twice as long so a late callback still learns its callback URLs and
 * gets a proper error redirect instead of the `/` fallback.
 */
import { APIError, createAuthEndpoint, sessionMiddleware } from "better-auth/api";
import { authorizeUrl, exchangeCode, pushAuthorizationRequest } from "../anthropic/http";
import { resolveCustomer } from "../customer";
import { ClaudeBillingError, type ClaudeBillingErrorCode, withApiErrors } from "../errors";
import type { ResolvedOptions } from "../options";
import { type Customer, ensureLinkRow, findLink, markLinked } from "../store";

/** RFC 9207 issuer Anthropic puts on every authorization response. */
export const CALLBACK_ISSUER = "https://identity.anthropic.com/users";
export const LINK_STATE_TTL_MS = 10 * 60_000;
const STATE_PREFIX = "claude-billing:";

interface PendingLink {
  codeVerifier: string;
  referenceId: string;
  referenceType: Customer["referenceType"];
  callbackURL: string;
  errorCallbackURL?: string;
  userId: string;
  /** Plugin-clock expiry (ms). */
  expiresAt: number;
}

function base64url(bytes: Uint8Array): string {
  return btoa(String.fromCharCode(...bytes))
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
}

const randomToken = () => base64url(crypto.getRandomValues(new Uint8Array(32)));

async function codeChallenge(verifier: string): Promise<string> {
  const d = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier));
  return base64url(new Uint8Array(d));
}

/** `redirect_uri`: Better Auth's baseURL (which includes basePath) + redirectPath. */
export function redirectUri(ctx: { context: { baseURL: string } }, opts: ResolvedOptions): string {
  return new URL(`${ctx.context.baseURL.replace(/\/+$/, "")}${opts.redirectPath}`).toString();
}

/** `url` with `error=code` added to its query; relative URLs stay relative. */
export function withErrorParam(url: string, code: ClaudeBillingErrorCode): string {
  const absolute = /^[a-z][a-z0-9+.-]*:/i.test(url);
  const u = new URL(url, "http://relative.invalid");
  u.searchParams.set("error", code);
  return absolute ? u.toString() : `${u.pathname}${u.search}${u.hash}`;
}

export interface LinkBody {
  callbackURL: string;
  errorCallbackURL?: string;
  referenceId?: string;
}

/** Minimal Standard Schema for the `/link` body (no validation library needed). */
const linkBody = {
  "~standard": {
    version: 1 as const,
    vendor: "better-auth-claude-billing",
    types: undefined as unknown as { input: LinkBody; output: LinkBody },
    validate(value: unknown) {
      const v = (value && typeof value === "object" ? value : {}) as Record<string, unknown>;
      const issues: { message: string; path: string[] }[] = [];
      const check = (k: keyof LinkBody, required: boolean) => {
        const x = v[k];
        if (x === undefined && !required) return;
        if (typeof x !== "string" || x.length === 0) {
          issues.push({ message: `${k} must be a non-empty string`, path: [k] });
        }
      };
      check("callbackURL", true);
      check("errorCallbackURL", false);
      check("referenceId", false);
      if (issues.length) return { issues };
      const out: LinkBody = { callbackURL: v.callbackURL as string };
      if (v.errorCallbackURL !== undefined) out.errorCallbackURL = v.errorCallbackURL as string;
      if (v.referenceId !== undefined) out.referenceId = v.referenceId as string;
      return { value: out };
    },
  },
};

/** Anthropic's (or the OAuth `error` param's) code to a plugin error code. */
function callbackErrorCode(oauthError: string): ClaudeBillingErrorCode {
  if (oauthError === "access_denied") return "LINK_DENIED";
  if (oauthError === "temporarily_unavailable" || oauthError === "server_error") {
    return "ANTHROPIC_UNAVAILABLE";
  }
  return "ANTHROPIC_CONFIG_ERROR";
}

/** Did Anthropic reject the PAR because the profile already has a connection? */
function isAlreadyLinked(err: ClaudeBillingError): boolean {
  const body = (err.cause as { body?: unknown } | undefined)?.body;
  const b = (body && typeof body === "object" ? body : {}) as Record<string, unknown>;
  const e = (b.error && typeof b.error === "object" ? b.error : {}) as Record<string, unknown>;
  const details = (e.details && typeof e.details === "object" ? e.details : {}) as Record<
    string,
    unknown
  >;
  return [b.error, e.type, details.error_code].includes("user_profile_already_linked");
}

async function defaultProfileName(
  // biome-ignore lint/suspicious/noExplicitAny: Better Auth context
  ctx: { context: { adapter: any } },
  // biome-ignore lint/suspicious/noExplicitAny: Better Auth user shapes vary per app
  user: any,
  customer: Customer,
): Promise<string> {
  if (customer.referenceType === "organization") {
    const org = await ctx.context.adapter
      .findOne({ model: "organization", where: [{ field: "id", value: customer.referenceId }] })
      .catch(() => null);
    if (typeof org?.name === "string" && org.name) return org.name;
    return customer.referenceId;
  }
  return user?.name || user?.email || customer.referenceId;
}

export function linkEndpoints(opts: ResolvedOptions) {
  return {
    claudeBillingLink: createAuthEndpoint(
      "/claude-billing/link",
      { method: "POST", body: linkBody, use: [sessionMiddleware] },
      withApiErrors(async (ctx) => {
        const { callbackURL, errorCallbackURL, referenceId } = ctx.body;
        if (!ctx.context.isTrustedOrigin(callbackURL, { allowRelativePaths: true })) {
          throw new APIError("BAD_REQUEST", {
            code: "INVALID_CALLBACK_URL",
            message: "Invalid callbackURL",
          });
        }
        if (
          errorCallbackURL &&
          !ctx.context.isTrustedOrigin(errorCallbackURL, { allowRelativePaths: true })
        ) {
          throw new APIError("BAD_REQUEST", {
            code: "INVALID_ERROR_CALLBACK_URL",
            message: "Invalid errorCallbackURL",
          });
        }

        const customer = await resolveCustomer(ctx, opts, { referenceId }, "link");
        const { user, session } = ctx.context.session;
        const name = opts.profileName
          ? opts.profileName({ ...customer, user, session })
          : await defaultProfileName(ctx, user, customer);
        const row = await ensureLinkRow(ctx, opts, customer, name);
        if (row.status === "linked") throw new ClaudeBillingError("ALREADY_LINKED");

        const state = randomToken();
        const codeVerifier = randomToken();
        let requestUri: string;
        try {
          ({ requestUri } = await pushAuthorizationRequest(ctx, opts, {
            redirectUri: redirectUri(ctx, opts),
            state,
            codeChallenge: await codeChallenge(codeVerifier),
            userProfileId: row.userProfileId,
            offlineAccess: opts.tokenMode,
          }));
        } catch (err) {
          if (err instanceof ClaudeBillingError && isAlreadyLinked(err)) {
            throw new ClaudeBillingError("ALREADY_LINKED");
          }
          throw err;
        }

        const pending: PendingLink = {
          codeVerifier,
          referenceId: customer.referenceId,
          referenceType: customer.referenceType,
          callbackURL,
          ...(errorCallbackURL ? { errorCallbackURL } : {}),
          userId: customer.userId,
          expiresAt: opts._now() + LINK_STATE_TTL_MS,
        };
        await ctx.context.internalAdapter.createVerificationValue({
          identifier: STATE_PREFIX + state,
          value: JSON.stringify(pending),
          // Better Auth expires rows on the wall clock; see the file comment.
          expiresAt: new Date(Date.now() + 2 * LINK_STATE_TTL_MS),
        });
        return ctx.json({ url: authorizeUrl(opts, requestUri) });
      }),
    ),

    claudeBillingCallback: createAuthEndpoint(
      opts.redirectPath,
      { method: "GET" },
      withApiErrors(async (ctx) => {
        const q = (ctx.query ?? {}) as Record<string, unknown>;
        const param = (k: string) => (typeof q[k] === "string" ? (q[k] as string) : undefined);
        const fallback = new URL("/", ctx.context.baseURL).toString();

        const state = param("state");
        const consumed = state
          ? await ctx.context.internalAdapter.consumeVerificationValue(STATE_PREFIX + state)
          : null;
        let pending: PendingLink | undefined;
        try {
          pending = consumed ? (JSON.parse(consumed.value) as PendingLink) : undefined;
        } catch {}
        if (!pending) throw ctx.redirect(withErrorParam(fallback, "LINK_STATE_INVALID"));

        const p = pending;
        const fail = (code: ClaudeBillingErrorCode) =>
          ctx.redirect(withErrorParam(p.errorCallbackURL ?? p.callbackURL, code));

        if (!(p.expiresAt > opts._now())) throw fail("LINK_STATE_INVALID");
        // RFC 9207: check the issuer before trusting anything else, errors included.
        if (param("iss") !== CALLBACK_ISSUER) throw fail("LINK_STATE_INVALID");
        const oauthError = param("error");
        if (oauthError) throw fail(callbackErrorCode(oauthError));
        const code = param("code");
        if (!code) throw fail("LINK_STATE_INVALID");

        const row = await findLink(ctx, p.referenceId);
        if (!row) throw fail("LINK_STATE_INVALID");
        if (row.status === "linked") throw fail("ALREADY_LINKED");

        let connectionId: string | null = null;
        try {
          const now = opts._now();
          const tokens = await exchangeCode(ctx, opts, {
            code,
            redirectUri: redirectUri(ctx, opts),
            codeVerifier: p.codeVerifier,
          });
          connectionId = tokens.connectionId ?? null;
          await markLinked(ctx, row.id, {
            connectionId,
            linkedByUserId: p.userId,
            linkedAt: new Date(now),
            ...(opts.tokenMode
              ? {
                  tokens: {
                    refreshToken: tokens.refreshToken ?? null,
                    refreshTokenExpiresAt:
                      tokens.refreshTokenExpiresIn !== undefined
                        ? new Date(now + tokens.refreshTokenExpiresIn * 1000)
                        : null,
                    accessToken: tokens.accessToken,
                    accessTokenExpiresAt: new Date(now + tokens.expiresIn * 1000),
                  },
                }
              : {}),
          });
        } catch (err) {
          if (err instanceof ClaudeBillingError) throw fail(err.code);
          throw err;
        }

        if (opts.hooks?.onLinked) {
          try {
            await opts.hooks.onLinked({
              referenceId: p.referenceId,
              referenceType: p.referenceType,
              userProfileId: row.userProfileId,
              connectionId,
            });
          } catch (err) {
            ctx.context.logger.error(
              `claudeBilling: onLinked hook failed: ${err instanceof Error ? err.message : String(err)}`,
            );
          }
        }
        throw ctx.redirect(p.callbackURL);
      }),
    ),
  };
}
