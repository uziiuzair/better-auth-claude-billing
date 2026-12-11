/**
 * `GET /claude-billing/status` and `POST /claude-billing/unlink`.
 *
 * `onUnlinked` fires exactly once per linked -> not-linked transition: the
 * transition is a conditional update (only from `linked`), and only the caller
 * that wins it runs the hook.
 */
import { createAuthEndpoint, sessionMiddleware } from "better-auth/api";
import { getProfileStatus, revoke, unlinkProfile } from "../anthropic/http";
import { getOperatorToken } from "../anthropic/operator";
import { resolveCustomer } from "../customer";
import { withApiErrors } from "../errors";
import type { ResolvedOptions } from "../options";
import { findLink, type LinkRow, transitionUnlinked } from "../store";

/** Statuses that may still hold a live connection at Anthropic. */
const REVOCABLE = new Set<LinkRow["status"]>(["linked", "suspended", "needs_relink"]);

export const APP_OWNER_REVOKE_REASON = "revoked_by_app_owner";

export interface StatusQuery {
  referenceId?: string;
  refresh?: boolean;
}
export interface UnlinkBody {
  referenceId?: string;
}

/** Minimal Standard Schema: optional `referenceId`, and (query only) boolean `refresh`. */
export function schema<T>(withRefresh: boolean) {
  return {
    "~standard": {
      version: 1 as const,
      vendor: "better-auth-claude-billing",
      types: undefined as unknown as { input: T; output: T },
      validate(value: unknown) {
        const v = (value && typeof value === "object" ? value : {}) as Record<string, unknown>;
        const out: Record<string, unknown> = {};
        if (v.referenceId !== undefined) {
          if (typeof v.referenceId !== "string" || v.referenceId.length === 0) {
            return {
              issues: [
                { message: "referenceId must be a non-empty string", path: ["referenceId"] },
              ],
            };
          }
          out.referenceId = v.referenceId;
        }
        if (withRefresh && v.refresh !== undefined) {
          if (
            v.refresh !== true &&
            v.refresh !== false &&
            v.refresh !== "true" &&
            v.refresh !== "false"
          ) {
            return { issues: [{ message: "refresh must be a boolean", path: ["refresh"] }] };
          }
          out.refresh = v.refresh === true || v.refresh === "true";
        }
        return { value: out as T };
      },
    },
  };
}

const requiredReferenceSchema = {
  "~standard": {
    version: 1 as const,
    vendor: "better-auth-claude-billing",
    types: undefined as unknown as {
      input: { referenceId: string };
      output: { referenceId: string };
    },
    validate(value: unknown) {
      const id = (value as { referenceId?: unknown } | null | undefined)?.referenceId;
      if (typeof id !== "string" || id.length === 0) {
        return {
          issues: [{ message: "referenceId must be a non-empty string", path: ["referenceId"] }],
        };
      }
      return { value: { referenceId: id } };
    },
  },
};

const view = (r: LinkRow | null) => ({
  status: r?.status ?? "not_linked",
  linkedAt: r?.linkedAt ?? null,
  unlinkedAt: r?.unlinkedAt ?? null,
  unlinkReason: r?.unlinkReason ?? null,
});

export interface HookCtx {
  context: { logger: { error: (m: string) => void } };
}

export async function fireUnlinked(
  ctx: HookCtx,
  opts: ResolvedOptions,
  referenceId: string,
  reason: string,
) {
  if (!opts.hooks?.onUnlinked) return;
  try {
    await opts.hooks.onUnlinked({ referenceId, reason });
  } catch (err) {
    ctx.context.logger.error(
      `claudeBilling: onUnlinked hook failed: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}

export type UnlinkResult = { status: "not_linked" | "unlinked" | LinkRow["status"] };

/** Shared by `/unlink` (session customer) and `claudeBillingUnlinkCustomer` (server-named customer). */
async function unlinkReference(
  ctx: Parameters<typeof revoke>[0] & Parameters<typeof findLink>[0] & HookCtx,
  opts: ResolvedOptions,
  referenceId: string,
): Promise<UnlinkResult> {
  const row = await findLink(ctx, referenceId);
  if (!row) return { status: "not_linked" as const };
  if (!REVOCABLE.has(row.status)) {
    // Not linked here, but Anthropic may still hold a connection (a lost
    // code-exchange answer, an unlink recorded only locally). Remove it
    // so the customer can link again. Idempotent; the row is unchanged.
    await unlinkProfile(ctx, opts, await getOperatorToken(ctx, opts), row.userProfileId);
    return { status: row.status };
  }
  // Throws ANTHROPIC_UNAVAILABLE on outage: the row stays linked so the user can retry.
  await revoke(
    ctx,
    opts,
    row.connectionId ? { connectionId: row.connectionId } : { userProfileId: row.userProfileId },
  );
  if (
    await transitionUnlinked(ctx, row.id, APP_OWNER_REVOKE_REASON, {
      at: new Date(opts._now()),
    })
  ) {
    await fireUnlinked(ctx, opts, referenceId, APP_OWNER_REVOKE_REASON);
  }
  return { status: "unlinked" as const };
}

export function manageEndpoints(opts: ResolvedOptions) {
  return {
    claudeBillingStatus: createAuthEndpoint(
      "/claude-billing/status",
      { method: "GET", query: schema<StatusQuery | undefined>(true), use: [sessionMiddleware] },
      withApiErrors(async (ctx) => {
        const customer = await resolveCustomer(
          ctx,
          opts,
          { referenceId: ctx.query?.referenceId },
          "status",
        );
        let row = await findLink(ctx, customer.referenceId);
        // Never linked (profile created, no connection yet): nothing at Anthropic to reconcile with.
        if (!ctx.query?.refresh || !row || (row.status === "not_linked" && !row.linkedAt))
          return ctx.json(view(row));

        const status = await getProfileStatus(
          ctx,
          opts,
          await getOperatorToken(ctx, opts),
          row.userProfileId,
        );
        const at = new Date(opts._now());
        // "connected" and "unknown" keep the local status: only the callback links.
        if (row.status === "linked" && status.type === "disconnected") {
          const reason = status.lastRevokedReason ?? "revoked_by_admin";
          if (await transitionUnlinked(ctx, row.id, reason, { at })) {
            await fireUnlinked(ctx, opts, customer.referenceId, reason);
          }
          row = await findLink(ctx, customer.referenceId);
        } else if (row.status === "linked" && status.type === "not_connected") {
          if (
            await transitionUnlinked(ctx, row.id, "not_connected", { status: "not_linked", at })
          ) {
            await fireUnlinked(ctx, opts, customer.referenceId, "not_connected");
          }
          row = await findLink(ctx, customer.referenceId);
        }
        return ctx.json(view(row));
      }),
    ),

    claudeBillingUnlink: createAuthEndpoint(
      "/claude-billing/unlink",
      { method: "POST", body: schema<UnlinkBody>(false), use: [sessionMiddleware] },
      withApiErrors(async (ctx) => {
        const customer = await resolveCustomer(
          ctx,
          opts,
          { referenceId: ctx.body?.referenceId },
          "unlink",
        );
        return ctx.json(await unlinkReference(ctx, opts, customer.referenceId));
      }),
    ),

    /**
     * Server-only. `auth.api.claudeBillingUnlinkCustomer({ body: { referenceId } })`
     * unlinks the customer trusted server code names, with no session.
     */
    claudeBillingUnlinkCustomer: createAuthEndpoint.serverOnly(
      { method: "POST", body: requiredReferenceSchema },
      withApiErrors(async (ctx) =>
        ctx.json(await unlinkReference(ctx, opts, ctx.body.referenceId)),
      ),
    ),
  };
}
