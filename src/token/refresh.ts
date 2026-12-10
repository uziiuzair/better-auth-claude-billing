/**
 * Token mode: a customer's access token, refreshed under a lease lock on the
 * link row so only one refresh per customer runs at a time.
 *
 * Anthropic rotates refresh tokens: each works once, with one repeat allowed
 * within 30 s of its first use. A repeat after that silently revokes the
 * customer's link. So:
 * - the refresh call is never retried automatically, and a token is resent
 *   only once, immediately, after an answer that "might have worked";
 * - a token whose refresh was never confirmed is remembered (in memory, per
 *   plugin instance) and never sent again;
 * - the new refresh token is persisted before the access token is returned.
 *
 * Cross-instance limits (v1, out of scope per the design; README notes it):
 * the lock is shared through the database, but the circuit breaker and the
 * record of unconfirmed refresh tokens live in this process only.
 */
import { symmetricDecrypt } from "better-auth/crypto";
import {
  type AnthropicCtx,
  getProfileStatus,
  type RefreshOutcome,
  refreshTokens,
} from "../anthropic/http";
import { getOperatorToken } from "../anthropic/operator";
import { ClaudeBillingError } from "../errors";
import type { ResolvedOptions } from "../options";
import type { HookCtx } from "../routes/manage";
import {
  findLink,
  LINK_MODEL,
  type LinkRow,
  type LinkWhere,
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

/** A refresh token (its stored ciphertext) sent without a confirmed answer. */
interface Unconfirmed {
  refreshToken: string;
  firstSentAt: number;
  sends: number;
}
const unconfirmed = new WeakMap<ResolvedOptions, Map<string, Unconfirmed>>();

function unconfirmedMap(opts: ResolvedOptions): Map<string, Unconfirmed> {
  let m = unconfirmed.get(opts);
  if (!m) {
    m = new Map();
    unconfirmed.set(opts, m);
  }
  return m;
}

/** The link's record, if it is about the refresh token still stored. */
function unconfirmedFor(opts: ResolvedOptions, id: string, cipher: string) {
  const m = unconfirmedMap(opts);
  const rec = m.get(id);
  if (rec && rec.refreshToken !== cipher) {
    m.delete(id);
    return undefined;
  }
  return rec;
}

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
 * -> `now + 30 s`. `true` when this caller now holds it.
 */
export async function acquireRefreshLock(ctx: StoreCtx, id: string, now: number): Promise<boolean> {
  const count: unknown = await ctx.context.adapter.updateMany({
    model: LINK_MODEL,
    where: [
      { field: "id", value: id },
      { field: "refreshLockUntil", operator: "lt", value: new Date(now) },
    ],
    update: { refreshLockUntil: new Date(now + REFRESH_LOCK_LEASE_MS) },
  });
  if (typeof count !== "number") throw new Error(unsupportedAdapter(ctx, typeof count));
  return count === 1;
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

/**
 * "The lock is still our lease": `refreshLockUntil` equals `lease`. Written
 * as `>= lease AND <= lease` because a plain `eq` on a date does not match on
 * every adapter (the memory adapter compares Date objects by identity). Dates
 * are stored to the millisecond, so the range holds exactly one value. A newer
 * holder's lease is always later than ours (it can only take the lock once
 * ours has run out, and sets `now + 30 s`), and a release sets epoch 0, so
 * neither matches.
 */
function leaseIs(lease: number): LinkWhere {
  return [
    { field: "refreshLockUntil", operator: "gte", value: new Date(lease) },
    { field: "refreshLockUntil", operator: "lte", value: new Date(lease) },
  ];
}

// ---- helpers -------------------------------------------------------------------

async function decrypt(ctx: StoreCtx, data: string): Promise<string> {
  try {
    return await symmetricDecrypt({ key: ctx.context.secret, data });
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
    const now = opts._now();
    if (await acquireRefreshLock(ctx, row.id, now)) {
      return refreshUnderLock(ctx, opts, referenceId, row.id, now + REFRESH_LOCK_LEASE_MS);
    }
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
  leaseUntil: number,
): Promise<AccessToken> {
  let lease = leaseUntil;
  let held = true;
  const whileHeld = (): LinkWhere => [{ field: "id", value: id }, ...leaseIs(lease)];

  /** Give the lock back, only if it is still our lease. */
  const release = async () => {
    if (!held) return;
    held = false;
    await ctx.context.adapter.updateMany({
      model: LINK_MODEL,
      where: whileHeld(),
      update: { refreshLockUntil: new Date(0) },
    });
  };

  /**
   * Extend our lease to `now + 30 s` right before a send, so it cannot run out
   * while the call is in flight (the read timeout is 12 s). `false`: the lease
   * is gone (another holder, or the row was reset): do not send.
   */
  const renew = async (): Promise<boolean> => {
    if (!held) return false;
    const now = opts._now();
    const count = await ctx.context.adapter.updateMany({
      model: LINK_MODEL,
      where: whileHeld(),
      update: { refreshLockUntil: new Date(now + REFRESH_LOCK_LEASE_MS) },
    });
    if (count !== 1) {
      held = false;
      return false;
    }
    lease = now + REFRESH_LOCK_LEASE_MS;
    return true;
  };

  const lostLock = () =>
    new ClaudeBillingError("ANTHROPIC_UNAVAILABLE", {
      message: "Another refresh of this customer's Claude token took over; try again shortly",
    });

  /** Never send this refresh token again from this instance. */
  const burn = (cipher: string, firstSentAt: number) =>
    unconfirmedMap(opts).set(id, { refreshToken: cipher, firstSentAt, sends: MAX_SENDS });

  /**
   * needs_relink, tokens cleared and the lock released in one update that only
   * applies while we hold the lock; then `onRefreshFailed` once.
   */
  const relink = async (
    row: LinkRow & { refreshToken: string },
    reason: string,
    firstSentAt: number,
  ): Promise<never> => {
    const changed = await transitionUnlinked(ctx, id, reason, {
      status: "needs_relink",
      at: new Date(opts._now()),
      where: leaseIs(lease),
      update: { refreshLockUntil: new Date(0) },
    });
    if (!changed) {
      burn(row.refreshToken, firstSentAt);
      throw lostLock();
    }
    held = false;
    unconfirmedMap(opts).delete(id);
    await fireRefreshFailed(ctx, opts, { referenceId: row.referenceId, reason });
    throw new ClaudeBillingError("NEEDS_RELINK");
  };

  /**
   * The refresh token is dead. A suspended organization answers the same way,
   * so ask for the profile's status: still connected -> `suspended` (keep the
   * refresh token); anything else, or no answer -> `needs_relink`.
   */
  const invalidGrant = async (
    row: LinkRow & { refreshToken: string },
    firstSentAt: number,
  ): Promise<never> => {
    let status: string | undefined;
    try {
      const operatorToken = await getOperatorToken(ctx, opts);
      status = (await getProfileStatus(ctx, opts, operatorToken, row.userProfileId)).type;
    } catch {
      status = undefined;
    }
    if (status !== "connected")
      return relink(row, REFRESH_FAILED_REASONS.invalidGrant, firstSentAt);
    const count = await ctx.context.adapter.updateMany({
      model: LINK_MODEL,
      where: [...whileHeld(), { field: "status", value: "linked" }],
      update: {
        status: "suspended",
        accessToken: null,
        accessTokenExpiresAt: null,
        refreshLockUntil: new Date(0),
        updatedAt: new Date(),
      },
    });
    if (count !== 1) {
      burn(row.refreshToken, firstSentAt);
      throw lostLock();
    }
    held = false;
    unconfirmedMap(opts).delete(id);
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

    const cipher = row.refreshToken;
    const prior = unconfirmedFor(opts, id, cipher);
    if (
      prior &&
      (prior.sends >= MAX_SENDS || opts._now() - prior.firstSentAt > REFRESH_REPEAT_WINDOW_MS)
    ) {
      // Sending it again could revoke the link at Anthropic. Never do it.
      return await relink(row, REFRESH_FAILED_REASONS.unconfirmed, prior.firstSentAt);
    }
    let firstSentAt = prior?.firstSentAt;
    let sends = prior?.sends ?? 0;
    let sentAt = 0;
    const refreshToken = await decrypt(ctx, cipher);

    /** Remember an unconfirmed send (it may be repeated once, inside the window). */
    const record = () =>
      unconfirmedMap(opts).set(id, {
        refreshToken: cipher,
        firstSentAt: firstSentAt ?? sentAt,
        sends,
      });

    /** One call to Anthropic; the lease must have just been renewed. */
    const transmit = (): Promise<RefreshOutcome> => {
      sentAt = opts._now();
      firstSentAt ??= sentAt;
      sends++;
      return refreshTokens(ctx, opts, refreshToken);
    };

    // Nothing sent yet if this fails: the token's state is unchanged.
    if (!(await renew())) throw lostLock();
    let out = await transmit();

    if (out.kind === "maybe_sent") {
      if (sends < MAX_SENDS) {
        // "Might have worked": resend once, now, while well inside Anthropic's 30 s grace.
        if (opts._now() - (firstSentAt as number) > REFRESH_REPEAT_WINDOW_MS) {
          return await relink(row, REFRESH_FAILED_REASONS.unconfirmed, firstSentAt as number);
        }
        if (!(await renew())) {
          record();
          throw lostLock();
        }
        const breaker = openBreaker(opts);
        const pending = transmit().catch((): RefreshOutcome => ({ kind: "unreachable" }));
        breaker.pending = pending;
        out = await pending;
      }
      // A 4xx is a confirmed answer: Anthropic is answering, close the breaker.
      if (out.kind === "config_error") closeBreaker(opts);
      // Anything but ok / invalid_grant: keep the tokens, remember the send.
      if (out.kind !== "ok" && out.kind !== "invalid_grant") {
        record();
        await release();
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
          // tokens and the lock released, before anything is returned.
          count = await updateTokensWhere(
            ctx,
            id,
            [...leaseIs(lease), { field: "status", value: "linked" }],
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
            { refreshLockUntil: new Date(0) },
          );
        } catch (err) {
          // Rotated at Anthropic but not stored: the old token may only be
          // repeated inside the window, and only if not already repeated.
          record();
          throw err;
        }
        if (count !== 1) {
          // Lost the lock (or the row changed): never overwrite. Same rule.
          record();
          throw lostLock();
        }
        held = false;
        unconfirmedMap(opts).delete(id);
        return { accessToken: t.accessToken, expiresAt };
      }
      case "unreachable":
      case "retry_later":
        await release();
        throw new ClaudeBillingError("ANTHROPIC_UNAVAILABLE", {
          message: "Anthropic could not refresh the Claude token right now; try again shortly",
        });
      case "config_error":
        closeBreaker(opts);
        await release();
        throw new ClaudeBillingError("ANTHROPIC_CONFIG_ERROR", {
          message: `Anthropic rejected the Claude token refresh (${out.code})`,
        });
      case "timeout_no_answer":
        // No answer: it may have rotated. Never resend; the customer links again.
        return await relink(row, REFRESH_FAILED_REASONS.timeout, firstSentAt as number);
      case "invalid_grant":
        closeBreaker(opts);
        return await invalidGrant(row, firstSentAt as number);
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
