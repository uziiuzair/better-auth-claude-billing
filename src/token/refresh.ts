/**
 * Token mode: a customer's access token, refreshed under a lease lock on the
 * link row so only one refresh per customer runs at a time.
 *
 * Anthropic rotates refresh tokens: each works once, with one repeat allowed
 * within 30 s of its first use. A repeat after that silently revokes the
 * customer's link. So:
 * - the refresh call is never retried automatically, and a token is resent
 *   only once, immediately, after an answer that "might have worked";
 * - every send is recorded on the row (`refreshSends`, `refreshFirstSentAt`)
 *   before it goes out, in the same conditional update that renews the lock,
 *   so no instance sends a token a third time or outside the repeat window;
 * - the new refresh token is persisted before the access token is returned.
 *
 * The lock is a lease plus an owner nonce on the row. Every write made under
 * it requires "owner = our nonce AND lease not run out".
 *
 * Cross-instance limit (v1, out of scope per the design; README notes it):
 * the circuit breaker lives in this process only.
 */
import {
  type AnthropicCtx,
  getProfileStatus,
  type RefreshOutcome,
  refreshTokens,
} from "../anthropic/http";
import { getOperatorToken } from "../anthropic/operator";
import { decryptSecret } from "../crypto";
import { ClaudeBillingError } from "../errors";
import type { ResolvedOptions } from "../options";
import type { HookCtx } from "../routes/manage";
import {
  findLink,
  LINK_MODEL,
  type LinkRow,
  type LinkWhere,
  type LockFields,
  type StoreCtx,
  transitionUnlinked,
  updateTokensWhere,
} from "../store";

/** A cached access token is served while it has more than this left. */
export const ACCESS_TOKEN_MARGIN_MS = 120_000;
/** How long a refresh lock is held before another caller may take it. */
export const REFRESH_LOCK_LEASE_MS = 30_000;
/** How long a caller waits for another holder's refresh. */
export const LOCK_WAIT_MAX_MS = 10_000;
/** The breaker never pauses refreshes longer than this. */
export const BREAKER_CAP_MS = 60_000;
/** Anthropic accepts one repeat of a refresh token within this long of its first use. */
export const REFRESH_REPEAT_GRACE_MS = 30_000;
/** We repeat a refresh token only this soon after its first send (5 s under the grace). */
export const REFRESH_REPEAT_WINDOW_MS = 25_000;
/** A refresh token is sent at most this many times (the first send and one repeat). */
const MAX_SENDS = 2;
const POLL_START_MS = 50;
const POLL_MAX_MS = 500;

/** `reason` given to `onRefreshFailed` (and, for needs_relink, stored as `unlinkReason`). */
export const REFRESH_FAILED_REASONS = {
  invalidGrant: "invalid_grant",
  timeout: "refresh_timeout",
  unconfirmed: "refresh_unconfirmed",
  expired: "refresh_token_expired",
  suspended: "suspended",
} as const;

export type TokenCtx = StoreCtx & AnthropicCtx & HookCtx;

export interface AccessToken {
  accessToken: string;
  expiresAt: Date;
}

// ---- per-instance state ------------------------------------------------------

/**
 * Process-level breaker, global across customers. Opened when a refresh
 * "might have worked"; `pending` is the immediate resend. Closed by a
 * confirmed answer (success or 4xx); otherwise it lapses after 60 s.
 */
interface Breaker {
  openUntil: number;
  pending?: Promise<unknown>;
  closed: boolean;
}
const breakers = new WeakMap<ResolvedOptions, Breaker>();

function openBreaker(opts: ResolvedOptions): Breaker {
  const b: Breaker = { openUntil: opts._now() + BREAKER_CAP_MS, closed: false };
  breakers.set(opts, b);
  return b;
}

function closeBreaker(opts: ResolvedOptions) {
  const b = breakers.get(opts);
  if (!b) return;
  b.closed = true;
  breakers.delete(opts);
}

/**
 * Wait out an open breaker: while the resend is unresolved, wait for it; if it
 * did not close the breaker (or the 60 s cap came first), throw a retryable error.
 */
async function passBreaker(opts: ResolvedOptions): Promise<void> {
  const b = breakers.get(opts);
  if (!b) return;
  const now = opts._now();
  if (b.openUntil <= now) {
    breakers.delete(opts);
    return;
  }
  if (b.pending) {
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([
      b.pending.then(
        () => undefined,
        () => undefined,
      ),
      new Promise((resolve) => {
        timer = setTimeout(resolve, b.openUntil - now);
      }),
    ]);
    clearTimeout(timer);
    if (b.closed) return;
  }
  throw new ClaudeBillingError("ANTHROPIC_UNAVAILABLE", {
    message: "Claude token refreshes are paused after an unconfirmed refresh; try again shortly",
  });
}

// ---- lock ----------------------------------------------------------------------

/**
 * Take the row's refresh lock: one conditional update, `refreshLockUntil < now`
 * -> `now + 30 s` with a fresh owner nonce. Returns the nonce when this caller
 * now holds the lock, else `undefined`.
 */
export async function acquireRefreshLock(
  ctx: StoreCtx,
  id: string,
  now: number,
): Promise<string | undefined> {
  const owner = crypto.randomUUID();
  const count: unknown = await ctx.context.adapter.updateMany({
    model: LINK_MODEL,
    where: [
      { field: "id", value: id },
      { field: "refreshLockUntil", operator: "lt", value: new Date(now) },
    ],
    update: { refreshLockUntil: new Date(now + REFRESH_LOCK_LEASE_MS), refreshLockOwner: owner },
  });
  if (typeof count !== "number") throw new Error(unsupportedAdapter(ctx, typeof count));
  return count === 1 ? owner : undefined;
}

function unsupportedAdapter(ctx: { context: { adapter: unknown } }, got: string): string {
  const adapter = (ctx.context.adapter as { id?: string } | undefined)?.id ?? "unknown";
  return `claudeBilling: token mode needs a database adapter whose updateMany returns the number of rows changed; the "${adapter}" adapter ${got}`;
}

/** Startup check (plugin `init`) for token mode. */
export function assertTokenModeAdapter(ctx: { context: { adapter: unknown } }): void {
  const adapter = ctx.context.adapter as { updateMany?: unknown } | undefined;
  if (typeof adapter?.updateMany !== "function") {
    throw new Error(unsupportedAdapter(ctx, "has no updateMany"));
  }
}

/** The lock is free: no owner, lease at epoch 0. */
const FREE_LOCK = (): LockFields => ({ refreshLockUntil: new Date(0), refreshLockOwner: null });

// ---- helpers -------------------------------------------------------------------

async function decrypt(ctx: StoreCtx, data: string): Promise<string> {
  try {
    return await decryptSecret(ctx, data);
  } catch {
    throw new ClaudeBillingError("ANTHROPIC_CONFIG_ERROR", {
      message: "A stored Claude token could not be decrypted (was the Better Auth secret changed?)",
    });
  }
}

const time = (d: Date | string | null | undefined) =>
  d === null || d === undefined ? undefined : new Date(d).getTime();

/** Only a `linked` row with a refresh token can serve access tokens. */
function usableRow(row: LinkRow | null): LinkRow & { refreshToken: string } {
  if (row?.status === "needs_relink") throw new ClaudeBillingError("NEEDS_RELINK");
  if (row?.status === "suspended") throw new ClaudeBillingError("NOT_BILLABLE");
  if (row?.status !== "linked") throw new ClaudeBillingError("NOT_LINKED");
  // Linked before token mode was turned on: no refresh token to use.
  if (!row.refreshToken) throw new ClaudeBillingError("NEEDS_RELINK");
  return row as LinkRow & { refreshToken: string };
}

async function cached(
  ctx: StoreCtx,
  opts: ResolvedOptions,
  row: LinkRow,
): Promise<AccessToken | undefined> {
  const expiresAt = time(row.accessTokenExpiresAt);
  if (!row.accessToken || expiresAt === undefined) return undefined;
  if (expiresAt - ACCESS_TOKEN_MARGIN_MS <= opts._now()) return undefined;
  return { accessToken: await decrypt(ctx, row.accessToken), expiresAt: new Date(expiresAt) };
}

async function fireRefreshFailed(
  ctx: HookCtx,
  opts: ResolvedOptions,
  event: { referenceId: string; reason: string },
) {
  if (!opts.hooks?.onRefreshFailed) return;
  try {
    await opts.hooks.onRefreshFailed(event);
  } catch (err) {
    ctx.context.logger.error(
      `claudeBilling: onRefreshFailed hook failed: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}

// ---- getAccessToken ------------------------------------------------------------

/**
 * The customer's access token: cached while more than 120 s are left, else
 * refreshed under the row's lock. Callers that find the lock held poll the row
 * for the holder's new token for up to 10 s, then get a retryable error; they
 * never refresh without the lock.
 */
export async function getAccessToken(
  ctx: TokenCtx,
  opts: ResolvedOptions,
  referenceId: string,
): Promise<AccessToken> {
  if (!opts.tokenMode) throw new ClaudeBillingError("TOKEN_MODE_DISABLED");
  let row = usableRow(await findLink(ctx, referenceId));
  const hit = await cached(ctx, opts, row);
  if (hit) return hit;

  const deadline = opts._now() + LOCK_WAIT_MAX_MS;
  let delay = POLL_START_MS;
  for (;;) {
    await passBreaker(opts);
    const owner = await acquireRefreshLock(ctx, row.id, opts._now());
    if (owner) return refreshUnderLock(ctx, opts, referenceId, row.id, owner);
    if (opts._now() >= deadline) {
      throw new ClaudeBillingError("ANTHROPIC_UNAVAILABLE", {
        message:
          "Another refresh of this customer's Claude token is in progress; try again shortly",
      });
    }
    await opts._sleep(delay);
    delay = Math.min(delay * 2, POLL_MAX_MS);
    row = usableRow(await findLink(ctx, referenceId));
    const fresh = await cached(ctx, opts, row);
    if (fresh) return fresh;
  }
}

async function refreshUnderLock(
  ctx: TokenCtx,
  opts: ResolvedOptions,
  referenceId: string,
  id: string,
  owner: string,
): Promise<AccessToken> {
  let held = true;
  /** "We still hold the lock": our nonce, and our lease has not run out. */
  const ownLock = (): LinkWhere => [
    { field: "refreshLockOwner", value: owner },
    { field: "refreshLockUntil", operator: "gt", value: new Date(opts._now()) },
  ];
  const ours = (): LinkWhere => [{ field: "id", value: id }, ...ownLock()];

  /** Give the lock back (with `extra` fields), only while we hold it. */
  const release = async (extra: LockFields = {}) => {
    if (!held) return;
    held = false;
    await ctx.context.adapter.updateMany({
      model: LINK_MODEL,
      where: ours(),
      update: { ...FREE_LOCK(), ...extra },
    });
  };

  const lostLock = () =>
    new ClaudeBillingError("ANTHROPIC_UNAVAILABLE", {
      message: "Another refresh of this customer's Claude token took over; try again shortly",
    });

  /**
   * needs_relink: tokens and send state cleared and the lock released in one
   * update that applies only while we hold the lock; then `onRefreshFailed`.
   */
  const relink = async (row: LinkRow, reason: string): Promise<never> => {
    const changed = await transitionUnlinked(ctx, id, reason, {
      status: "needs_relink",
      at: new Date(opts._now()),
      where: ownLock(),
      update: FREE_LOCK(),
    });
    // Lost the lock: the send state stays on the row for the next holder.
    if (!changed) throw lostLock();
    held = false;
    await fireRefreshFailed(ctx, opts, { referenceId: row.referenceId, reason });
    throw new ClaudeBillingError("NEEDS_RELINK");
  };

  /** The stored refresh token's own expiry has passed. */
  const expired = (row: LinkRow) => {
    const at = time(row.refreshTokenExpiresAt);
    return at !== undefined && at <= opts._now();
  };

  /**
   * The refresh token is dead. A suspended organization answers the same way,
   * so ask for the profile's status: still connected -> `suspended` (keep the
   * refresh token); anything else, or no answer -> `needs_relink`.
   */
  const invalidGrant = async (row: LinkRow, sendState: LockFields): Promise<never> => {
    // Past its own expiry the token is simply dead: not a suspension.
    if (expired(row)) return relink(row, REFRESH_FAILED_REASONS.expired);
    let status: string | undefined;
    try {
      const operatorToken = await getOperatorToken(ctx, opts);
      status = (await getProfileStatus(ctx, opts, operatorToken, row.userProfileId)).type;
    } catch {
      status = undefined;
    }
    if (status !== "connected") return relink(row, REFRESH_FAILED_REASONS.invalidGrant);
    const count = await ctx.context.adapter.updateMany({
      model: LINK_MODEL,
      where: [...ours(), { field: "status", value: "linked" }],
      update: {
        status: "suspended",
        accessToken: null,
        accessTokenExpiresAt: null,
        ...sendState,
        ...FREE_LOCK(),
        updatedAt: new Date(),
      },
    });
    if (count !== 1) throw lostLock();
    held = false;
    await fireRefreshFailed(ctx, opts, {
      referenceId: row.referenceId,
      reason: REFRESH_FAILED_REASONS.suspended,
    });
    throw new ClaudeBillingError("NOT_BILLABLE");
  };

  try {
    // Another holder may have refreshed while we waited for the lock.
    const row = usableRow(await findLink(ctx, referenceId));
    const fresh = await cached(ctx, opts, row);
    if (fresh) return fresh;

    // The stored token's send state, read under the lock (only a holder writes it).
    const priorSends = row.refreshSends ?? 0;
    const priorFirst = time(row.refreshFirstSentAt);
    let sends = priorSends;
    let firstSentAt = priorFirst;
    let sentAt = 0;
    /** This call repeated the token after a "might have worked" answer. */
    let resent = false;
    /** Another send is allowed: never sent, or sent once and still inside the window. */
    const maySend = () =>
      sends === 0 ||
      (sends < MAX_SENDS &&
        firstSentAt !== undefined &&
        opts._now() - firstSentAt <= REFRESH_REPEAT_WINDOW_MS);
    if (!maySend()) {
      // Sending it again could revoke the link at Anthropic. Never do it.
      return await relink(row, REFRESH_FAILED_REASONS.unconfirmed);
    }
    // Past its 1-year expiry: Anthropic would refuse it. Link again, no send.
    if (expired(row)) return await relink(row, REFRESH_FAILED_REASONS.expired);
    const refreshToken = await decrypt(ctx, row.refreshToken);

    /**
     * Before each send, one conditional update: renew our lease to now + 30 s
     * (the read timeout is 12 s) and record the send on the row. `false`: we
     * no longer hold the lock, so nothing may be sent.
     */
    const renewAndRecord = async (): Promise<boolean> => {
      const now = opts._now();
      const first = firstSentAt ?? now;
      const count = await ctx.context.adapter.updateMany({
        model: LINK_MODEL,
        where: ours(),
        update: {
          refreshLockUntil: new Date(now + REFRESH_LOCK_LEASE_MS),
          refreshSends: sends + 1,
          refreshFirstSentAt: new Date(first),
        },
      });
      if (count !== 1) {
        held = false;
        return false;
      }
      sends++;
      firstSentAt = first;
      sentAt = now;
      return true;
    };
    const transmit = () => refreshTokens(ctx, opts, refreshToken);
    /** For an answer that proves the token was not consumed: undo this send's record. */
    const notConsumed = (): LockFields => ({
      refreshSends: priorSends,
      refreshFirstSentAt: priorFirst === undefined ? null : new Date(priorFirst),
    });

    // Nothing sent yet if this fails: the token's state is unchanged.
    if (!(await renewAndRecord())) throw lostLock();
    let out = await transmit();

    if (out.kind === "maybe_sent") {
      /** Send state as it was before the resend (the first send stays recorded). */
      const beforeResend: LockFields = {
        refreshSends: sends,
        refreshFirstSentAt: firstSentAt === undefined ? null : new Date(firstSentAt),
      };
      if (sends < MAX_SENDS) {
        // "Might have worked": resend once, now, while well inside Anthropic's 30 s grace.
        if (!maySend()) return await relink(row, REFRESH_FAILED_REASONS.unconfirmed);
        if (!(await renewAndRecord())) throw lostLock();
        resent = true;
        const breaker = openBreaker(opts);
        const pending = transmit().catch((): RefreshOutcome => ({ kind: "unreachable" }));
        breaker.pending = pending;
        out = await pending;
      }
      // A 4xx is a confirmed answer: Anthropic is answering, close the breaker.
      if (out.kind === "config_error") closeBreaker(opts);
      // Anything but ok / invalid_grant: keep the tokens. A resend that provably
      // never reached Anthropic (unreachable, 429, 503 + retry-after) is not
      // counted, so one repeat is still allowed inside the window; every other
      // send stays recorded.
      if (out.kind !== "ok" && out.kind !== "invalid_grant") {
        const notSent = resent && (out.kind === "unreachable" || out.kind === "retry_later");
        await release(notSent ? beforeResend : {});
        throw new ClaudeBillingError("ANTHROPIC_UNAVAILABLE", {
          message: "Anthropic did not confirm the Claude token refresh; try again shortly",
        });
      }
    }

    switch (out.kind) {
      case "ok": {
        closeBreaker(opts);
        const t = out.tokens;
        const expiresAt = new Date(sentAt + t.expiresIn * 1000);
        let count: number;
        try {
          // One update, only while we hold the lock and the row is linked: new
          // tokens, send state reset and the lock released, before returning.
          count = await updateTokensWhere(
            ctx,
            id,
            [...ownLock(), { field: "status", value: "linked" }],
            {
              accessToken: t.accessToken,
              accessTokenExpiresAt: expiresAt,
              // Absent from the answer: keep the stored refresh token (never null it).
              ...(t.refreshToken
                ? {
                    refreshToken: t.refreshToken,
                    ...(t.refreshTokenExpiresIn !== undefined
                      ? {
                          refreshTokenExpiresAt: new Date(sentAt + t.refreshTokenExpiresIn * 1000),
                        }
                      : {}),
                  }
                : {}),
            },
            { ...FREE_LOCK(), refreshFirstSentAt: null, refreshSends: 0 },
          );
        } catch {
          // Rotated at Anthropic but not stored. The send is recorded on the
          // row, so the old token may only be repeated inside the window.
          // No driver text in the error.
          throw new ClaudeBillingError("ANTHROPIC_UNAVAILABLE", {
            message: "The refreshed Claude token could not be stored; try again shortly",
          });
        }
        // Lost the lock (or the row changed): never overwrite. Same rule.
        if (count !== 1) throw lostLock();
        held = false;
        return { accessToken: t.accessToken, expiresAt };
      }
      case "unreachable":
      case "retry_later":
        // Never reached Anthropic, or refused before use: the send does not count.
        await release(notConsumed());
        throw new ClaudeBillingError("ANTHROPIC_UNAVAILABLE", {
          message: "Anthropic could not refresh the Claude token right now; try again shortly",
        });
      case "config_error":
        closeBreaker(opts);
        await release(notConsumed());
        throw new ClaudeBillingError("ANTHROPIC_CONFIG_ERROR", {
          message: `Anthropic rejected the Claude token refresh (${out.code})`,
        });
      case "timeout_no_answer":
        // No answer: it may have rotated. Never resend; the customer links again.
        return await relink(row, REFRESH_FAILED_REASONS.timeout);
      case "invalid_grant":
        closeBreaker(opts);
        // A refusal of the only send of this call: the token was not consumed,
        // so restore the prior send state. After a resend, the first send may
        // have rotated it: keep what is recorded.
        return await invalidGrant(row, resent ? {} : notConsumed());
    }
  } finally {
    await release().catch(() => undefined);
  }
}

/**
 * Forget a cached access token Anthropic refused (401), so the next call
 * refreshes. Only if it is still the stored one.
 */
export async function dropAccessToken(
  ctx: StoreCtx,
  referenceId: string,
  accessToken: string,
): Promise<void> {
  const row = await findLink(ctx, referenceId);
  if (!row?.accessToken) return;
  if ((await decrypt(ctx, row.accessToken).catch(() => undefined)) !== accessToken) return;
  await ctx.context.adapter.updateMany({
    model: LINK_MODEL,
    where: [
      { field: "id", value: row.id },
      { field: "accessToken", value: row.accessToken },
    ],
    update: { accessToken: null, accessTokenExpiresAt: null },
  });
}
