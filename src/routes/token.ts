/**
 * Token mode endpoints: `POST /claude-billing/access-token` (session's
 * customer) and the server-only `getClaudeBillingAccessToken` (session
 * headers, or a `referenceId` named by trusted server code). Both throw
 * `TOKEN_MODE_DISABLED` unless `tokenMode` is on.
 */
import {
  APIError,
  createAuthEndpoint,
  getSessionFromCtx,
  sessionMiddleware,
} from "better-auth/api";
import { resolveCustomer } from "../customer";
import { ClaudeBillingError, withApiErrors } from "../errors";
import type { ResolvedOptions } from "../options";
import { getAccessToken } from "../token/refresh";
import { schema } from "./manage";

export interface Body {
  referenceId?: string;
}

function requireTokenMode(opts: ResolvedOptions) {
  if (!opts.tokenMode) throw new ClaudeBillingError("TOKEN_MODE_DISABLED");
}

export function tokenEndpoints(opts: ResolvedOptions) {
  return {
    claudeBillingAccessToken: createAuthEndpoint(
      "/claude-billing/access-token",
      { method: "POST", body: schema<Body | undefined>(false), use: [sessionMiddleware] },
      withApiErrors(async (ctx) => {
        requireTokenMode(opts);
        const customer = await resolveCustomer(
          ctx,
          opts,
          { referenceId: ctx.body?.referenceId },
          "access-token",
        );
        const t = await getAccessToken(ctx, opts, customer.referenceId);
        return ctx.json({ accessToken: t.accessToken, expiresAt: t.expiresAt });
      }),
    ),

    /**
     * Server-only. `auth.api.getClaudeBillingAccessToken({ headers })` for the
     * session's customer, or `({ body: { referenceId } })` for the customer
     * trusted server code names. Exactly one of the two.
     */
    getClaudeBillingAccessToken: createAuthEndpoint.serverOnly(
      { method: "POST", body: schema<Body | undefined>(false) },
      withApiErrors(async (ctx) => {
        requireTokenMode(opts);
        const referenceId = ctx.body?.referenceId;
        const hasHeaders = ctx.headers !== undefined;
        if (hasHeaders === (referenceId !== undefined)) {
          throw new APIError("BAD_REQUEST", {
            message: "Pass either headers (session) or body.referenceId, not both or neither",
          });
        }
        let customerId: string;
        if (referenceId !== undefined) {
          customerId = referenceId;
        } else {
          const session = await getSessionFromCtx(ctx);
          const customer = await resolveCustomer(
            { context: { session: session ?? null } },
            opts,
            {},
            "access-token",
          );
          customerId = customer.referenceId;
        }
        const t = await getAccessToken(ctx, opts, customerId);
        return ctx.json({
          referenceId: customerId,
          accessToken: t.accessToken,
          expiresAt: t.expiresAt,
        });
      }),
    ),
  };
}
