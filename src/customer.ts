/**
 * Which customer a request acts for. `user` mode is always the session user;
 * `organization` mode takes `referenceId` (or the active organization) and asks
 * the app's `authorizeCustomer`. Nothing else from the request is trusted.
 */
import { ClaudeBillingError } from "./errors";
import type { ClaudeBillingAction, ResolvedOptions } from "./options";
import type { Customer } from "./store";

export type CustomerAction = Exclude<ClaudeBillingAction, "bill">;

/** The slice of an endpoint context with a session (after `sessionMiddleware`). */
export interface SessionCtx {
  context: {
    // biome-ignore lint/suspicious/noExplicitAny: Better Auth user/session shapes vary per app
    session: { user: any; session: any } | null;
  };
}

export async function resolveCustomer(
  ctx: SessionCtx,
  opts: ResolvedOptions,
  input: { referenceId?: string },
  action: CustomerAction,
): Promise<Customer> {
  const s = ctx.context.session;
  const userId: unknown = s?.user?.id;
  if (!s || typeof userId !== "string") {
    throw new ClaudeBillingError("CUSTOMER_NOT_AUTHORIZED", { status: 401 });
  }
  if (opts.customer === "user") {
    return { referenceId: userId, referenceType: "user", userId };
  }
  const referenceId = input.referenceId ?? s.session?.activeOrganizationId;
  if (typeof referenceId !== "string" || referenceId.length === 0) {
    throw new ClaudeBillingError("CUSTOMER_NOT_AUTHORIZED", {
      message: "No organization given and no active organization",
    });
  }
  const allowed = await opts.authorizeCustomer?.({
    user: s.user,
    session: s.session,
    referenceId,
    action,
  });
  if (allowed !== true) throw new ClaudeBillingError("CUSTOMER_NOT_AUTHORIZED");
  return { referenceId, referenceType: "organization", userId };
}
