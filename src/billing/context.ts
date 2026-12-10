/**
 * Operator-mode billing: the server-only `getClaudeBillingContext` endpoint
 * (headers, profile id and `billing_policy` for one billed request) and
 * `handleClaudeBillingError` (maps Anthropic's billing errors, updates the link
 * and fires hooks).
 *
 * The user profile billed is always read from the customer's link row. The
 * customer comes from the session, or from `referenceId` named by trusted
 * server code (the endpoint is server-only, never mounted over HTTP).
 */
import type { AuthContext } from "better-auth";
import { APIError, createAuthEndpoint, getSessionFromCtx } from "better-auth/api";
import { ANTHROPIC_VERSION, BILLING_BETA } from "../anthropic/http";
import { getOperatorToken } from "../anthropic/operator";
import { resolveCustomer } from "../customer";
import { ClaudeBillingError, type ClaudeBillingErrorCode, withApiErrors } from "../errors";
import type { ResolvedOptions } from "../options";
import { fireUnlinked, type HookCtx, schema } from "../routes/manage";
import { findLink, type LinkRow, type StoreCtx, transitionUnlinked } from "../store";

/** Anthropic needs ~10 s to propagate a new link; ignore "not authorized" this long after it. */
export const BILLING_NOT_AUTHORIZED_GRACE_MS = 15_000;
export const BILLING_NOT_AUTHORIZED_REASON = "billing_not_authorized";

export const BILLING_POLICY = Object.freeze({
  type: "billing_policy",
  bill_to: "user_profile",
} as const);

export interface BillingContext {
  referenceId: string;
  /** `uprof_...`, from the link row. */
  userProfileId: string;
  operatorToken: string;
  /** `authorization`, `anthropic-version`, `anthropic-beta`, `anthropic-user-profile-id`. */
  headers: Record<string, string>;
  billingPolicy: { type: "billing_policy"; bill_to: "user_profile" };
}

/** Resolved options, attached to the plugin object so `auth`-level helpers find them. */
export const CLAUDE_BILLING_OPTIONS: unique symbol = Symbol.for(
  "better-auth-claude-billing.options",
);

/** Anything with Better Auth's `$context` (the object `betterAuth()` returns). */
export interface ClaudeBillingAuthLike {
  $context: Promise<unknown>;
}

type PluginCtx = StoreCtx & HookCtx & { context: AuthContext };

/** The auth instance's context and this plugin's resolved options. */
export async function pluginContext(
  auth: ClaudeBillingAuthLike,
): Promise<{ ctx: PluginCtx; opts: ResolvedOptions }> {
  const context = (await auth.$context) as AuthContext;
  const plugin = context.options.plugins?.find((p) => p.id === "claudeBilling") as
    | { [CLAUDE_BILLING_OPTIONS]?: ResolvedOptions }
    | undefined;
  const opts = plugin?.[CLAUDE_BILLING_OPTIONS];
  if (!opts) throw new Error("claudeBilling: the plugin is not installed on this auth instance");
  return { ctx: { context }, opts };
}

function contextFor(row: LinkRow, operatorToken: string): BillingContext {
  return {
    referenceId: row.referenceId,
    userProfileId: row.userProfileId,
    operatorToken,
    headers: {
      authorization: `Bearer ${operatorToken}`,
      "anthropic-version": ANTHROPIC_VERSION,
      "anthropic-beta": BILLING_BETA,
      "anthropic-user-profile-id": row.userProfileId,
    },
    billingPolicy: { ...BILLING_POLICY },
  };
}

/** Only a `linked` row can be billed. */
function requireLinked(row: LinkRow | null): LinkRow {
  if (row?.status === "linked") return row;
  if (row?.status === "needs_relink") throw new ClaudeBillingError("NEEDS_RELINK");
  if (row?.status === "suspended") throw new ClaudeBillingError("NOT_BILLABLE");
  throw new ClaudeBillingError("NOT_LINKED");
}

export function billingEndpoints(opts: ResolvedOptions) {
  return {
    /**
     * Server-only. `auth.api.getClaudeBillingContext({ headers })` bills the
     * session's customer; `({ body: { referenceId } })` bills the customer that
     * trusted server code names. Exactly one of the two.
     */
    getClaudeBillingContext: createAuthEndpoint.serverOnly(
      { method: "POST", body: schema<{ referenceId?: string } | undefined>(false) },
      withApiErrors(async (ctx) => {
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
            "bill",
          );
          customerId = customer.referenceId;
        }
        const row = requireLinked(await findLink(ctx, customerId));
        const token = await getOperatorToken(ctx, opts);
        return ctx.json(contextFor(row, token));
      }),
    ),
  };
}

// ---- errors ----------------------------------------------------------------

const BILLING_ERRORS: Record<string, ClaudeBillingErrorCode> = {
  user_profile_billing_not_authorized: "BILLING_NOT_AUTHORIZED",
  user_profile_not_billable: "NOT_BILLABLE",
  linked_organization_spend_limit_reached: "SPEND_LIMIT_REACHED",
};

const obj = (v: unknown): Record<string, unknown> =>
  v && typeof v === "object" ? (v as Record<string, unknown>) : {};

/**
 * `error.details.error_code` from an SDK `APIError` (its `errorCode`, or its
 * `error` = the response body) or from a response body object.
 */
export function billingErrorCode(error: unknown): string | undefined {
  const e = obj(error);
  if (typeof e.errorCode === "string") return e.errorCode;
  for (const body of [e.error, error]) {
    const code = obj(obj(obj(body).error).details).error_code;
    if (typeof code === "string") return code;
  }
  return undefined;
}

async function fireBillingError(
  ctx: HookCtx,
  opts: ResolvedOptions,
  event: { referenceId: string; code: ClaudeBillingErrorCode; errorCode: string },
) {
  if (!opts.hooks?.onBillingError) return;
  try {
    await opts.hooks.onBillingError(event);
  } catch (err) {
    ctx.context.logger.error(
      `claudeBilling: onBillingError hook failed: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}

/**
 * Map a failed billed request's error to a plugin error, update the link and
 * fire hooks. `user_profile_billing_not_authorized` unlinks the customer
 * (reason `billing_not_authorized`, `onUnlinked` once), except within 15 s of
 * `linkedAt`, when Anthropic may not have seen the new link yet. Returns
 * `undefined` for errors that are not billing errors.
 */
export async function handleClaudeBillingError(
  auth: ClaudeBillingAuthLike,
  error: unknown,
  referenceId: string,
): Promise<ClaudeBillingError | undefined> {
  const errorCode = billingErrorCode(error);
  const code = errorCode === undefined ? undefined : BILLING_ERRORS[errorCode];
  if (!errorCode || !code) return undefined;
  const { ctx, opts } = await pluginContext(auth);

  if (code === "BILLING_NOT_AUTHORIZED") {
    const row = await findLink(ctx, referenceId);
    const now = opts._now();
    const linkedAt = row?.linkedAt ? new Date(row.linkedAt).getTime() : undefined;
    const inGrace = linkedAt !== undefined && now - linkedAt < BILLING_NOT_AUTHORIZED_GRACE_MS;
    if (
      row &&
      !inGrace &&
      (await transitionUnlinked(ctx, row.id, BILLING_NOT_AUTHORIZED_REASON, { at: new Date(now) }))
    ) {
      await fireUnlinked(ctx, opts, referenceId, BILLING_NOT_AUTHORIZED_REASON);
    }
  }
  await fireBillingError(ctx, opts, { referenceId, code, errorCode });
  return new ClaudeBillingError(code);
}
